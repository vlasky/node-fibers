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
#include <intrin.h>
#include <cstdio>
#include <cstdlib>
#else
#include <sys/mman.h>
#endif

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

Coroutine& Coroutine::current() {
	if (!tl.current) {
		tl.current = new Coroutine;
	}
	return *tl.current;
}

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

// First entry of a new fiber: measure its stack (the TEB's stack fields now describe it), go
// back to the creator, and from the next switch on run the trampoline.
void __stdcall Coroutine::fiber_proc(void* that) {
	Coroutine* self = static_cast<Coroutine*>(that);
	// TEB: NT_TIB.StackBase (+0x08) and DeallocationStack (+0x1478), what
	// GetCurrentThreadStackLimits returns (Windows 8+; node-gyp targets Windows 7 headers).
	uintptr_t high = __readgsqword(0x08);
	uintptr_t low = __readgsqword(0x1478);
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
	if (IsThreadAFiber()) {
		fiber_handle = GetCurrentFiber();
	} else {
		fiber_handle = ConvertThreadToFiberEx(NULL, FIBER_FLAG_FLOAT_SWITCH);
		converted = true;
	}
}

Coroutine::Coroutine(entry_t& entry, void* arg) :
	entry(entry),
	arg(arg) {
	stack.sptr = NULL;
	stack.ssze = 0;
}

Coroutine::~Coroutine() {
	if (fiber_handle != NULL && !converted) {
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
	Coroutine* coro = new Coroutine(*entry, arg);
	if (!coro->allocate_stack()) {
		delete coro;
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
// SPIKE: the fiber's stack comes from CreateFiberEx (reserved, committed as it grows through
// its guard page). Its range is measured from inside the fiber on a first switch.
bool Coroutine::allocate_stack() {
	(void)Coroutine::current();  // this thread is a fiber
	fiber_handle = CreateFiberEx(0, stack_size * sizeof(void*), FIBER_FLAG_FLOAT_SWITCH,
		reinterpret_cast<LPFIBER_START_ROUTINE>(&Coroutine::fiber_proc), this);
	if (fiber_handle == NULL) {
		return false;
	}
	tl_probe_return = GetCurrentFiber();
	SwitchToFiber(fiber_handle);
	tl_probe_return = NULL;
	if (getenv("FIBERS_SPIKE_STACKS") != NULL) {  // SPIKE diagnostics
		fprintf(stderr, "fibers: fiber stack %p-%p; thread stack %p-%p\n", stack.sptr,
			static_cast<char*>(stack.sptr) + stack.ssze, reinterpret_cast<void*>(__readgsqword(0x1478)),
			reinterpret_cast<void*>(__readgsqword(0x08)));
	}
	return stack.sptr != NULL;
}

void Coroutine::start_context() {}

// SPIKE: a finished coroutine stays parked in finish() (a Windows fiber cannot be restarted
// without a new fiber, which would move the stack). Release decommits everything below the
// parked frames and puts a guard page under what is kept, as for a fresh thread stack. The
// fiber's saved TEB StackLimit still names the old, deeper limit; finish() corrects it when the
// coroutine is resumed (__chkstk trusts StackLimit and would skip probing the guard page).
void Coroutine::release_stack() {
	const uintptr_t kPage = 4096;
	uintptr_t lo = reinterpret_cast<uintptr_t>(stack.sptr);
	uintptr_t keep = (reinterpret_cast<uintptr_t>(parked_sp) - 32 * 1024) & ~(kPage - 1);
	// The bottom pages of the reservation are never committed (stack overflow area).
	if (keep <= lo + 4 * kPage) {
		return;
	}
	if (!VirtualFree(reinterpret_cast<void*>(lo), keep - kPage - lo, MEM_DECOMMIT)) {
		return;
	}
	if (VirtualAlloc(reinterpret_cast<void*>(keep - kPage), kPage, MEM_COMMIT,
			PAGE_READWRITE | PAGE_GUARD) == NULL) {
		return;
	}
	resume_limit = reinterpret_cast<void*>(keep);
}

// The stack grows back through its guard page; nothing to do until it runs.
bool Coroutine::reacquire_stack() {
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
#if defined(_WIN32)
	volatile char here = 0;
	parked_sp = const_cast<char*>(&here);
#endif
	this->transfer(next);
#if defined(_WIN32)
	if (resume_limit != NULL) {
		__writegsqword(0x10, reinterpret_cast<uintptr_t>(resume_limit));  // NT_TIB.StackLimit
		resume_limit = NULL;
	}
#endif
	// Reused with its stack: continues in trampoline(), which calls entry again. (After its pages
	// were released it never comes back here: reacquire_stack() restarts it at trampoline().)
}

void* Coroutine::bottom() const {
	return stack.sptr;
}

void* Coroutine::top() const {
	return static_cast<char*>(stack.sptr) + stack.ssze;
}
