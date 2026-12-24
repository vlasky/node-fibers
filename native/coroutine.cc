// See coroutine.h. Derived from node-fibers' src/coroutine.cc (laverdet/node-fibers, MIT).
//
// - transfer() saves and loads V8's thread-locals (tls.cc) around the libcoro switch.
// - State is per JS thread (thread_local), so fibers work in workers.
// - coro_create is serialized: libcoro passes its arguments to the new stack through
//   process-wide statics.
// - Finished coroutines are never deleted: each keeps the V8 thread id it got the first time
//   (the last transfer of finish() saves it in fls_data), so V8's thread ids are reused. V8
//   hands them out from a process-wide counter and dies after 2^31; reusing them bounds the
//   number by the peak number of live fibers.
// - Up to pool_size finished coroutines keep their stack (parked in finish(), resumed there when
//   reused). Beyond that, a finished coroutine releases its stack's pages: they are replaced by
//   an inaccessible, uncommitted mapping at the same address (memory and commit charge go back;
//   address space and the mapping stay). Reused, it makes the range writable again and starts
//   from trampoline(). A coroutine's stack never moves, so V8's data for its thread id (the
//   stack limit that StackGuard stored, PerIsolateThreadData) stays valid and is never
//   discarded: DiscardThreadSpecificMetadata would leave V8's CpuSampler with a dangling
//   pointer to it.
// - Windows: each coroutine is a Windows fiber (CreateFiberEx / SwitchToFiber) instead of a
//   libcoro context, so the TEB's stack bounds always describe the running stack. The thread
//   becomes a fiber at its first Fiber.run (and goes back at shutdown). Releasing a finished
//   coroutine's stack deletes its fiber (stack and fiber-local storage); reused, it gets a new
//   fiber whose stack is elsewhere, and keeps its V8 thread id (reacquire_stack).
#include "coroutine.h"
#include <assert.h>
#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <cstdlib>
#include <cstring>
#else
#include <sys/mman.h>
#endif

#include <algorithm>
#include <atomic>
#include <mutex>
#include <vector>
using namespace std;

namespace {
struct ThreadState {
	Coroutine* current = NULL;
	vector<Coroutine*> fiber_pool;  // finished, with a stack (parked in finish())
	vector<Coroutine*> released;    // finished, stack pages released (same address)
	vector<Coroutine*> all;  // every coroutine created on this thread (freed at shutdown)
	Coroutine* release_me = NULL;
#if defined(_WIN32)
	Coroutine* root = NULL;  // the thread's own fiber, once fibers converted the thread
#endif
};
thread_local ThreadState tl;

// In sizeof(void*). 2 MiB: 1 MiB for JS (about the main thread's default depth), 1 MiB kept for
// C++ frames (see RunFiber in fibers.cc).
size_t stack_size = 2 * 1024 * 1024 / sizeof(void*);
std::mutex coro_create_mutex;
std::atomic<bool> any_created{false};
}

thread_local size_t Coroutine::pool_size = 120;

/**
 * Coroutine class definition
 */
#if defined(_WIN32)
namespace {
// GetCurrentThreadStackLimits (Windows 8+): the running fiber's stack reservation, also inside a
// fiber. Looked up at run time: node-gyp builds against older Windows headers.
using GetStackLimits = void(WINAPI*)(PULONG_PTR low, PULONG_PTR high);
GetStackLimits get_stack_limits = NULL;

// Fault injection for the tests (FIBERS_TEST_FAIL, Windows only): "convert" makes converting a
// thread to a fiber fail, "create:N" the N-th CreateFiberEx of the process (1-based).
bool fail_convert = false;
long fail_create_at = 0;
std::atomic<long> creates{0};

// The commit of a new fiber stack (the rest is reserved and committed as the stack grows),
// instead of node.exe's header default.
constexpr SIZE_T kStackCommit = 16 * 1024;
constexpr size_t kMiB = 1024 * 1024;
// What V8 adds below the central stack size (kStackLimitSlackForDeoptimizationInBytes and other
// slack, a few KiB in V8 13.6 and 14.6), with room to spare.
constexpr size_t kCentralStackSlack = kMiB;

// This JS thread's central stack size (central_stack_size()), set with the root.
thread_local size_t tl_central_stack_size = 0;

// The most a fiber stack's reservation can span: Windows rounds the requested size up to its
// allocation granularity.
size_t fiber_span_limit() {
	return (stack_size * sizeof(void*) + kMiB - 1) / kMiB * kMiB + kMiB;
}

// A stack whose start (top) is this high or higher can be one of V8's central stacks.
bool high_enough(void* top) {
	return reinterpret_cast<uintptr_t>(top) > tl_central_stack_size + kCentralStackSlack;
}
}  // namespace

// Process mitigation policies fibers is not tested with: hardware-enforced stack protection (CET
// shadow stacks; Windows switches shadow stacks with fibers, but that was not tested) and Control
// Flow Guard. The official node.exe opts in to neither (no CETCOMPAT, no GUARD_CF), so they are
// on only if a policy forces them. Returns an error message, or "".
static std::string check_mitigation_policies() {
	using GetPolicy = BOOL(WINAPI*)(HANDLE, int, PVOID, SIZE_T);
	auto get_policy = reinterpret_cast<GetPolicy>(reinterpret_cast<void*>(
		GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "GetProcessMitigationPolicy")));
	if (get_policy == NULL) {
		return "";
	}
	// PROCESS_MITIGATION_POLICY values and the first flag of each policy's structure.
	const int kControlFlowGuardPolicy = 7;   // EnableControlFlowGuard
	const int kUserShadowStackPolicy = 15;  // EnableUserShadowStack
	DWORD flags = 0;
	if (get_policy(GetCurrentProcess(), kUserShadowStackPolicy, &flags, sizeof flags) &&
		(flags & 1) != 0) {
		return "hardware-enforced stack protection (CET shadow stacks) is on for this process; "
			   "fibers is not tested with it";
	}
	flags = 0;
	if (get_policy(GetCurrentProcess(), kControlFlowGuardPolicy, &flags, sizeof flags) &&
		(flags & 1) != 0) {
		return "Control Flow Guard is on for this process; fibers is not tested with it";
	}
	return "";
}

std::string Coroutine::init(v8::Isolate* isolate) {
	static std::once_flag once;
	std::call_once(once, [] {
		get_stack_limits = reinterpret_cast<GetStackLimits>(reinterpret_cast<void*>(
			GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "GetCurrentThreadStackLimits")));
		const char* fail = getenv("FIBERS_TEST_FAIL");
		if (fail != NULL) {
			fail_convert = strcmp(fail, "convert") == 0;
			if (strncmp(fail, "create:", 7) == 0) fail_create_at = atol(fail + 7);
		}
	});
	if (get_stack_limits == NULL) {
		return "GetCurrentThreadStackLimits is missing (Windows 8 or later is needed)";
	}
	std::string policy = check_mitigation_policies();
	if (!policy.empty()) {
		return policy;
	}
	// Another component converted this thread to a fiber: fibers would share the thread's fiber
	// with it and could not convert it back at shutdown. Not supported.
	if (tl.root == NULL && IsThreadAFiber()) {
		return "this thread is already a Windows fiber (converted by the embedder or another addon)";
	}
	return fibers::InitTls(isolate);
}

// Ends every coroutine of this JS thread (all finished: Teardown in fibers.cc ended the suspended
// ones), then the root: the thread is converted back if fibers converted it. Runs on the root.
void Coroutine::shutdown() {
	for (Coroutine* coro : tl.all) {
		delete coro;
	}
	tl.all.clear();
	tl.fiber_pool.clear();
	tl.released.clear();
	tl.release_me = NULL;
	// The root has its own field: reached off the root (not expected), tl.current could name a
	// coroutine freed above. Then the thread stays converted and the root is kept.
	if (tl.root != NULL && tl.root->fiber_handle == GetCurrentFiber()) {
		undo_root();
	}
}

// The thread's own fiber, converted here; NULL if that fails or the thread is already a fiber.
// Also sets this JS thread's central stack size, which must fit below the thread's stack.
Coroutine* Coroutine::make_root() {
	if (IsThreadAFiber() || fail_convert) {
		return NULL;
	}
	void* handle = ConvertThreadToFiberEx(NULL, FIBER_FLAG_FLOAT_SWITCH);
	if (handle == NULL) {
		return NULL;
	}
	Coroutine* root = new Coroutine;
	root->fiber_handle = handle;
	root->converted = true;
	ULONG_PTR low = 0, high = 0;
	get_stack_limits(&low, &high);
	root->stack.sptr = reinterpret_cast<void*>(low);
	root->stack.ssze = high - low;
	tl_central_stack_size = std::max(root->stack.ssze, fiber_span_limit()) + kMiB;
	if (!high_enough(root->top())) {
		(void)ConvertFiberToThread();
		delete root;
		tl_central_stack_size = 0;
		return NULL;
	}
	return root;
}

// Converts the thread back and frees the root. Only on the root, with no other coroutine left.
void Coroutine::undo_root() {
	if (tl.root->converted) {
		(void)ConvertFiberToThread();
	}
	delete tl.root;
	tl.root = NULL;
	tl.current = NULL;
	tl_central_stack_size = 0;
}

size_t Coroutine::central_stack_size() {
	return tl_central_stack_size;
}

int Coroutine::test_thread_is_fiber() {
	return getenv("FIBERS_TEST_FAIL") != NULL ? (IsThreadAFiber() ? 1 : 0) : -1;
}

Coroutine& Coroutine::current() {
	assert(tl.current != NULL);  // create_fiber() made the root
	return *tl.current;
}
#else
std::string Coroutine::init(v8::Isolate* isolate) {
	return fibers::InitTls(isolate);
}

void Coroutine::shutdown() {
	for (Coroutine* coro : tl.all) {
		delete coro;
	}
	tl.all.clear();
	tl.fiber_pool.clear();
	tl.released.clear();
	tl.release_me = NULL;
}

size_t Coroutine::central_stack_size() {
	return 0;
}

int Coroutine::test_thread_is_fiber() {
	return -1;
}

Coroutine& Coroutine::current() {
	if (!tl.current) {
		tl.current = new Coroutine;
	}
	return *tl.current;
}
#endif

bool Coroutine::set_stack_size(unsigned int size) {
	if (any_created.load()) {
		return false;
	}
	stack_size = size;
	return true;
}

size_t Coroutine::stack_size_bytes() {
	return stack_size * sizeof(void*);
}

size_t Coroutine::coroutines_created() {
	return tl.all.size();
}

size_t Coroutine::pooled() {
	return tl.fiber_pool.size();
}

size_t Coroutine::released() {
	return tl.released.size();
}

bool Coroutine::finishing_releases_stack() {
	return tl.fiber_pool.size() >= pool_size;
}

void Coroutine::trampoline(void* that) {
	while (true) {
		static_cast<Coroutine*>(that)->entry(const_cast<void*>(static_cast<Coroutine*>(that)->arg));
	}
}

#if defined(_WIN32)
namespace {
// The fiber that created a new fiber, while the new one measures its stack.
thread_local void* tl_probe_return = NULL;
}

// First entry of a new fiber: measure its stack, go back to the creator, and from the next switch
// on run the trampoline.
void __stdcall Coroutine::fiber_proc(void* that) {
	Coroutine* self = static_cast<Coroutine*>(that);
	ULONG_PTR low = 0, high = 0;
	get_stack_limits(&low, &high);
	self->stack.sptr = reinterpret_cast<void*>(low);
	self->stack.ssze = high - low;
	SwitchToFiber(tl_probe_return);
	trampoline(that);
}

Coroutine::Coroutine() :
	entry(NULL),
	arg(NULL) {
	stack.sptr = NULL;
	stack.ssze = 0;
}

Coroutine::Coroutine(entry_t& entry, void* arg) :
	entry(entry),
	arg(arg) {
	stack.sptr = NULL;
	stack.ssze = 0;
}

// Never the running fiber: DeleteFiber on it would end the thread.
Coroutine::~Coroutine() {
	if (fiber_handle != NULL && !converted && fiber_handle != GetCurrentFiber()) {
		DeleteFiber(fiber_handle);
	}
}

#else
Coroutine::Coroutine() :
	entry(NULL),
	arg(NULL) {
	stack.sptr = NULL;
	coro_create(&context, NULL, NULL, NULL, 0);
}

Coroutine::Coroutine(entry_t& entry, void* arg) :
	entry(entry),
	arg(arg) {
	stack.sptr = NULL;
}

Coroutine::~Coroutine() {
	if (stack.sptr) {
		coro_stack_free(&stack);
	}
	(void)coro_destroy(&context);
}

#endif

Coroutine* Coroutine::create_fiber(entry_t* entry, void* arg) {
	if (!tl.fiber_pool.empty()) {
		Coroutine* fiber = tl.fiber_pool.back();
		tl.fiber_pool.pop_back();
		fiber->reset(entry, arg);
		return fiber;
	}
	if (!tl.released.empty()) {
		// Keeps its V8 thread id and its stack's address; starts from the trampoline.
		Coroutine* fiber = tl.released.back();
		if (!fiber->reacquire_stack()) {
			return NULL;
		}
		tl.released.pop_back();
		fiber->reset(entry, arg);
		return fiber;
	}
	any_created.store(true);
#if defined(_WIN32)
	if (tl.root == NULL) {
		tl.root = tl.current = make_root();
		if (tl.root == NULL) {
			return NULL;
		}
	}
#endif
	Coroutine* coro = new Coroutine(*entry, arg);
	if (!coro->allocate_stack()) {
		delete coro;
#if defined(_WIN32)
		// The first fiber of this thread failed: leave the thread as it was.
		if (tl.all.empty() && tl.current == tl.root) {
			undo_root();
		}
#endif
		return NULL;
	}
	fibers::InitTls(&coro->fls_data, coro->top());
	tl.all.push_back(coro);
	return coro;
}

// A stack is touched a few pages at a time, from the top. With transparent huge pages set to
// "always" (the default of several distributions), the first page fault in a stack that happens
// to start on a 2 MiB boundary gets a whole huge page: 2 MiB of memory for a fiber that needs a
// few KiB. With the default stack size, 1 stack in 32 starts on such a boundary. The call fails
// where the kernel has no huge pages, which is fine.
#if !defined(_WIN32)
static void no_huge_pages(coro_stack& stack) {
#ifdef MADV_NOHUGEPAGE  // Linux only; macOS has no transparent huge pages
	(void)madvise(stack.sptr, stack.ssze, MADV_NOHUGEPAGE);
#endif
}
#endif

#if defined(_WIN32)
// A new Windows fiber: its stack is reserved, kStackCommit of it committed, and the rest committed
// as it grows through its guard page. Its range is measured from inside the fiber on a first
// switch. Fails if Windows can't create it, or if it lies too low in the address space for V8's
// central-stack check (high_enough).
bool Coroutine::allocate_stack() {
	if (fail_create_at != 0 && ++creates == fail_create_at) {
		return false;
	}
	fiber_handle = CreateFiberEx(kStackCommit, stack_size * sizeof(void*), FIBER_FLAG_FLOAT_SWITCH,
		reinterpret_cast<LPFIBER_START_ROUTINE>(&Coroutine::fiber_proc), this);
	if (fiber_handle == NULL) {
		return false;
	}
	tl_probe_return = GetCurrentFiber();
	SwitchToFiber(fiber_handle);
	tl_probe_return = NULL;
	if (stack.sptr == NULL || stack.ssze > fiber_span_limit() || !high_enough(top())) {
		DeleteFiber(fiber_handle);
		fiber_handle = NULL;
		stack.sptr = NULL;
		stack.ssze = 0;
		return false;
	}
	return true;
}

void Coroutine::start_context() {}

// Frees the fiber of a finished coroutine (not the running one: it parked itself in finish()) and
// with it its stack and its fiber-local storage. The coroutine keeps its V8 thread id; reused, it
// gets a new fiber and stack (reacquire_stack).
void Coroutine::release_stack() {
	assert(fiber_handle != GetCurrentFiber());
	DeleteFiber(fiber_handle);
	fiber_handle = NULL;
	stack.sptr = NULL;
	stack.ssze = 0;
}

// A new fiber for a released coroutine. Its stack is elsewhere, so V8's cached stack start in the
// coroutine's saved thread-locals moves to the new top. V8's other state for the thread id (the
// stack limit StackGuard stored when the coroutine's last Locker ended) is replaced by RunFiber's
// SetFiberStackLimit before any stack check: Locker (ThreadManager::RestoreThread -> InitThread)
// and Isolate::Enter compare no stack position with it (V8 13.6 and 14.6, v8threads.cc,
// stack-guard.cc, isolate.cc). Fails (stays released) if no fiber can be created.
bool Coroutine::reacquire_stack() {
	if (!allocate_stack()) {
		return false;
	}
	fibers::SetTlsStackStart(&fls_data, top());
	return true;
}
#else
// A new stack, with a context that starts at trampoline().
bool Coroutine::allocate_stack() {
	if (!coro_stack_alloc(&stack, stack_size)) {
		stack.sptr = NULL;
		return false;
	}
	no_huge_pages(stack);
	start_context();
	return true;
}

void Coroutine::start_context() {
	std::lock_guard<std::mutex> lock(coro_create_mutex);
	coro_create(&context, trampoline, this, stack.sptr, stack.ssze);
}

// Gives the pages of a finished coroutine's stack (not the current one) back to the OS: a fresh
// inaccessible mapping replaces them, which also drops the commit charge. The guard pages below
// are inaccessible too, so the kernel can merge both into one mapping. On failure the pages stay:
// the stack is still usable, it just keeps its memory.
void Coroutine::release_stack() {
	void* p = mmap(stack.sptr, stack.ssze, PROT_NONE,
		MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED | MAP_NORESERVE, -1, 0);
	if (p == MAP_FAILED) {
#ifdef MADV_FREE_REUSABLE  // macOS: MADV_DONTNEED does not give the pages back
		(void)madvise(stack.sptr, stack.ssze, MADV_FREE_REUSABLE);
#else
		(void)madvise(stack.sptr, stack.ssze, MADV_DONTNEED);
#endif
	}
}

// Makes a released stack usable again (zero-filled pages, faulted in as they are touched) and
// restarts its context at trampoline(). Fails (stack stays released) when the kernel refuses:
// commit limit, or vm.max_map_count, since the range splits off the guard again.
bool Coroutine::reacquire_stack() {
	if (mprotect(stack.sptr, stack.ssze, PROT_READ | PROT_WRITE) != 0) {
		return false;
	}
#ifdef MADV_FREE_REUSE
	// macOS: undoes MADV_FREE_REUSABLE if release_stack() had to fall back to it (page
	// accounting); harmless after the usual fresh mapping.
	(void)madvise(stack.sptr, stack.ssze, MADV_FREE_REUSE);
#endif
	// release_stack() replaced the mapping, and its advice with it.
	no_huge_pages(stack);
	start_context();
	return true;
}

#endif

void Coroutine::reset(entry_t* entry, void* arg) {
	assert(entry != NULL);
	this->entry = entry;
	this->arg = arg;
}

void Coroutine::transfer(Coroutine& next) {
	assert(this != &next);
	fibers::CheckTlsBeforeSwitch();
	fibers::SaveTls(&fls_data);
	fibers::LoadTls(&next.fls_data);
	tl.current = &next;
#if defined(_WIN32)
	SwitchToFiber(next.fiber_handle);
#else
	coro_transfer(&context, &next.context);
#endif
	tl.current = this;
}

void Coroutine::run() {
	Coroutine& current = Coroutine::current();
	assert(!tl.release_me);
	assert(&current != this);
	current.transfer(*this);

	if (tl.release_me) {
		// A coroutine finished beyond the pool size: release its stack's pages. Not from inside
		// finish(), which runs on that stack.
		Coroutine* coro = tl.release_me;
		tl.release_me = NULL;
		coro->release_stack();
	}
}

void Coroutine::finish(Coroutine& next, bool release_stack) {
	{
		assert(&next != this);
		assert(&current() == this);
		if (release_stack) {
			assert(tl.release_me == NULL);
			tl.released.push_back(this);
			tl.release_me = this;
		} else {
			tl.fiber_pool.push_back(this);
		}
	}
	this->transfer(next);
	// Reused with its stack: continues in trampoline(), which calls entry again. (After its pages
	// were released it never comes back here: reacquire_stack() restarts it at trampoline().)
}

void* Coroutine::bottom() const {
	return stack.sptr;
}

void* Coroutine::top() const {
	return static_cast<char*>(stack.sptr) + stack.ssze;
}
