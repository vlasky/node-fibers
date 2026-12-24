// The native core that src/index.ts builds Fiber.run / Fiber.await on:
//   start(fn)          runs fn in a new fiber now, until it suspends or ends
//   suspend(register)  checks that this fiber may suspend, calls register(id, generation) and
//                      suspends; resume(id, generation) (once, from anywhere) continues it
//   inFiber()
// A fiber starts once, runs until fn returns or throws, and is never cancelled or restarted.
// Switch() runs a fiber's coroutine, Suspend() runs the coroutine that started or resumed it,
// RunFiber() is the entry point of a new fiber and finishes its coroutine (which goes back to the
// pool).
//
// "Modern V8 / Node" below: the switch exits the isolate completely, each fiber has its own
// AsyncLocalStorage context, suspending is refused where Node's shared state would break,
// TerminateExecution in a fiber reaches its caller, and suspended fibers are ended when the
// environment shuts down.
//
// Derived from node-fibers' src/fibers.cc (laverdet/node-fibers, MIT, see LICENSE).
#include <node.h>
#include <v8.h>

#include <cstring>
#include <unordered_map>
#include <vector>

#include "coroutine.h"
#include "tls.h"

using namespace v8;

namespace {

// --- Modern V8 / Node --------------------------------------------------------------------------

#if V8_MAJOR_VERSION >= 14
using CpedType = Data;
Local<CpedType> GetCped(Isolate* isolate) { return isolate->GetContinuationPreservedEmbedderDataV2(); }
void SetCped(Isolate* isolate, Local<CpedType> v) { isolate->SetContinuationPreservedEmbedderDataV2(v); }
#else
using CpedType = Value;
Local<CpedType> GetCped(Isolate* isolate) { return isolate->GetContinuationPreservedEmbedderData(); }
void SetCped(Isolate* isolate, Local<CpedType> v) { isolate->SetContinuationPreservedEmbedderData(v); }
#endif

Local<String> NewLatin1String(Isolate* isolate, const char* string) {
	return String::NewFromOneByte(isolate, reinterpret_cast<const uint8_t*>(string)).ToLocalChecked();
}

using ErrorConstructor = Local<Value> (*)(Local<String>, Local<Value>);

void ThrowCoded(Isolate* isolate, Local<String> message, const char* code,
	ErrorConstructor make = Exception::Error) {
	Local<Object> error = make(message, Local<Value>()).As<Object>();
	error->Set(isolate->GetCurrentContext(), NewLatin1String(isolate, "code"), NewLatin1String(isolate, code)).Check();
	isolate->ThrowException(error);
}

void ThrowCoded(Isolate* isolate, const char* message, const char* code,
	ErrorConstructor make = Exception::Error) {
	ThrowCoded(isolate, NewLatin1String(isolate, message), code, make);
}

// Also in src/errors.ts (OUTSIDE_FIBER_MESSAGE): both "outside a fiber" errors are the same.
constexpr const char* kOutsideFiberMessage =
	"Fiber.await and Fiber.wrap'd functions can only be called inside Fiber.run";

#define THROW(x, m) return (void)isolate->ThrowException(x(NewLatin1String(isolate, m)))

// The part of every fiber stack that JS may not use, for the C++ frames below it (V8 runtime
// functions, RegExp compilation, Node bindings). The JS stack limit of each fiber is its stack's
// bottom plus this, independent of --stack-size.
constexpr size_t kCppStackReserve = 1024 * 1024;

// What V8 gets as the size of every thread's stack below its stack start (see
// SetFiberStackLimit): larger than any stack, smaller than any stack's address.
#if defined(__APPLE__)
// macOS arm64: stacks live far lower than on Linux (the main thread's near 6 GiB), so 2^36 would
// wrap below zero. User addresses start at 4 GiB (__PAGEZERO, and node's image above it); V8
// subtracts this plus a 40 KiB margin from a stack start. Fiber stacks are at most 1 GiB + 1 MiB.
// Known limit (spike): a worker with resourceLimits.stackSizeMb above 4096 that recurses deeper
// than 4 GiB after a fiber ran aborts on Node 26 (IsOnCentralStack). No constant satisfies both
// bounds for unlimited worker stacks; Linux has the same limit at 64 GiB.
constexpr size_t kCentralStackSize = size_t{1} << 32;
#elif defined(_WIN32)
// Windows x64: thread and fiber stacks can sit anywhere in the user address space, also below
// 1 GiB (an executable without high-entropy ASLR), where a constant large enough for every stack
// wrapped V8's lower bound below zero and aborted on a garbage collection in a fiber. So the size
// is derived per JS thread from its own stack and the fiber stack size, and every stack is
// checked to lie high enough (Coroutine::central_stack_size, coroutine.cc).
#else
constexpr size_t kCentralStackSize = size_t{1} << 36;
#endif

/**
 * Sets the JS stack limit of the running fiber.
 *
 * Isolate::SetStackLimit also stores (the thread's stack start - limit) in the isolate, as the
 * size of "the central stack": V8 keeps one value for the isolate, not one per thread. A garbage
 * collection or a throw then CHECKs that the stack position is within that distance (plus a
 * margin) of the stack start of the running thread (Isolate::IsOnCentralStack, V8 13.6 and
 * 14.6). A fiber's own distance is too small for a thread with a deeper JS stack: a worker (4 MB
 * by default) or the main thread with --stack-size. After the first fiber, deep recursion there
 * aborted the process ("Check failed: IsOnCentralStack()").
 *
 * So V8 computes that size from a stack start far above the limit (ExchangeStackStart swaps the
 * stack start V8 has cached for this thread for the call, and puts it back after): every position
 * on every stack of this isolate is then on "the central stack". V8 uses the value for nothing else. The
 * stack switching of JSPI, which the check is for, is off (src/guards/jspi.ts).
 */
void SetFiberStackLimit(Isolate* isolate, uintptr_t limit) {
#if defined(_WIN32)
	const size_t kCentralStackSize = Coroutine::central_stack_size();
#endif
	void* stack_start = fibers::ExchangeStackStart(reinterpret_cast<void*>(limit + kCentralStackSize));
	isolate->SetStackLimit(limit);
	fibers::ExchangeStackStart(stack_start);
}

// Set by a fiber that was ended by TerminateExecution (process.exit(), worker.terminate()) for
// the coroutine it finishes into, which then re-raises the termination.
thread_local bool tl_terminate_pending = false;
thread_local double tl_switches = 0;

/**
 * Hands control to `target` and returns when someone hands it back. Node enters the isolate
 * more than once, and V8 keeps the entered isolate in thread-locals that tls.cc must find empty,
 * so exit it completely before the Unlocker. AsyncLocalStorage's context (V8's "continuation
 * preserved embedder data") is one slot per isolate: keep ours on this stack while we are
 * suspended.
 */
void ReleaseAndRun(Isolate* isolate, Coroutine& target) {
	HandleScope scope(isolate);
	Global<CpedType> cped(isolate, GetCped(isolate));
	int depth = 0;
	while (isolate->IsCurrent()) {
		isolate->Exit();
		++depth;
	}
	fibers::CheckTlsAfterExit();
	++tl_switches;
	{
		Unlocker unlocker(isolate);  // archives this V8 "thread" (handle scopes, JS frames, ...)
		target.run();
	}
	for (int ii = 0; ii < depth; ++ii) {
		isolate->Enter();
	}
	SetCped(isolate, cped.Get(isolate));
	if (tl_terminate_pending) {
		tl_terminate_pending = false;
		isolate->TerminateExecution();
	}
}

// V8's Isolate::Iterate visits the isolate-wide AsyncLocalStorage slot once per archived thread
// (each suspended fiber is one) and corrupts it. Hold the value aside during every GC.
struct CpedGcGuard {
	Global<CpedType> saved;
	bool active = false;
	static void Prologue(Isolate* isolate, GCType, GCCallbackFlags, void* data) {
		CpedGcGuard* guard = static_cast<CpedGcGuard*>(data);
		if (guard->active) return;
		HandleScope scope(isolate);
		guard->saved.Reset(isolate, GetCped(isolate));
		SetCped(isolate, Undefined(isolate));
		guard->active = true;
	}
	static void Epilogue(Isolate* isolate, GCType, GCCallbackFlags, void* data) {
		CpedGcGuard* guard = static_cast<CpedGcGuard*>(data);
		if (!guard->active) return;
		HandleScope scope(isolate);
		SetCped(isolate, guard->saved.Get(isolate));
		guard->saved.Reset();
		guard->active = false;
	}
};

// --- Fiber ------------------------------------------------------------------------------------

struct Fiber {
	Isolate* isolate;
	double id;
	Global<Function> fn;
	Global<Context> context;
	Global<CpedType> initial_cped;  // AsyncLocalStorage context of the start() caller
	Coroutine* coroutine = nullptr;
	Coroutine* entry = nullptr;  // who started or last resumed it: control goes back there
	bool suspended = false;
	double generation = 0;  // which suspend() a resume function belongs to
	bool aborting = false;  // environment teardown: end it with TerminateExecution
	// Node's async ids and V8's microtasks-scope depth when the fiber last got control.
	double base_async_id = 0;
	double base_trigger_id = 0;
	int base_microtasks_depth = 0;
};

// Per JS thread.
struct ThreadData {
	Isolate* isolate = nullptr;
	Fiber* current = nullptr;
	std::unordered_map<double, Fiber*> fibers;  // started, not finished
	double next_id = 1;
	CpedGcGuard* cped_guard = nullptr;
};
thread_local ThreadData* tl_data = nullptr;
// What the function of a fiber that just ended threw, for whoever switched to it.
thread_local Global<Value> tl_exception;

void RecordScopeBase(Fiber& fiber) {
	fiber.base_async_id = node::AsyncHooksGetExecutionAsyncId(fiber.isolate);
	fiber.base_trigger_id = node::AsyncHooksGetTriggerAsyncId(fiber.isolate);
	fiber.base_microtasks_depth = MicrotasksScope::GetCurrentDepth(fiber.isolate);
}

/**
 * Suspending must not leave state behind that is shared with whoever runs next: Node's async-id
 * stack, and V8's microtasks scope while the inspector runs code.
 */
bool CheckCanSuspend(Fiber& fiber) {
	Isolate* isolate = fiber.isolate;
	if (node::AsyncHooksGetExecutionAsyncId(isolate) != fiber.base_async_id ||
		node::AsyncHooksGetTriggerAsyncId(isolate) != fiber.base_trigger_id) {
		ThrowCoded(isolate,
			"Fiber.await cannot suspend a fiber inside an async_hooks scope "
			"(AsyncResource.runInAsyncScope, AsyncResource.bind, EventEmitterAsyncResource): "
			"Node's async-id stack is shared by all fibers and the process would abort. Call "
			"Fiber.await outside the scope.",
			"ERR_FIBER_AWAIT_IN_ASYNC_SCOPE");
		return false;
	}
	if (MicrotasksScope::GetCurrentDepth(isolate) > fiber.base_microtasks_depth) {
		ThrowCoded(isolate,
			"Fiber.await cannot suspend inside code run by the inspector (inspector.Session#post "
			"'Runtime.evaluate' or 'Runtime.callFunctionOn', DevTools console): V8 runs no promise "
			"reactions until that code returns, so the fiber could never resume",
			"ERR_FIBER_AWAIT_IN_MICROTASKS_SCOPE");
		return false;
	}
	return true;
}

/**
 * Runs `fiber` (from the start or where it suspended) until it suspends or ends, then rethrows
 * what its function threw if it ended that way. `fiber` may be gone afterwards.
 */
void Switch(Isolate* isolate, Fiber* fiber) {
	fiber->entry = &Coroutine::current();
	Fiber* last = tl_data->current;
	tl_data->current = fiber;
	ReleaseAndRun(isolate, *fiber->coroutine);
	tl_data->current = last;
	if (!tl_exception.IsEmpty()) {
		Local<Value> exception = tl_exception.Get(isolate);
		tl_exception.Reset();
		isolate->ThrowException(exception);
	}
}

/**
 * The entry point of a new fiber, on its own stack.
 */
void RunFiber(void* data) {
	Fiber* fiber = static_cast<Fiber*>(data);
	Isolate* isolate = fiber->isolate;
	Coroutine* entry;
	Coroutine* coroutine;

	// New C scope so that the stack-allocated objects are destroyed before Coroutine::finish,
	// which does not return until the coroutine is reused for another fiber.
	{
		// A new V8 "thread", or the one this pooled coroutine had before.
		Locker locker(isolate);
		Isolate::Scope isolate_scope(isolate);
		// Its JS stack limit comes from its own stack. V8 archives and restores it with the rest of
		// the thread's state at every switch.
		SetFiberStackLimit(isolate, reinterpret_cast<uintptr_t>(Coroutine::current().bottom()) + kCppStackReserve);
		HandleScope scope(isolate);
		SetCped(isolate, fiber->initial_cped.Get(isolate));
		fiber->initial_cped.Reset();

		TryCatch try_catch(isolate);
		Local<Context> context = fiber->context.Get(isolate);
		Context::Scope context_scope(context);
		RecordScopeBase(*fiber);
		// Its result is ignored; src/index.ts passes values through the promise of Fiber.run.
		MaybeLocal<Value> result = fiber->fn.Get(isolate)->Call(context, Undefined(isolate), 0, nullptr);
		(void)result;

		if (try_catch.HasTerminated()) {
			// process.exit(), worker.terminate(), a vm timeout, or the environment shutting down.
			if (fiber->aborting) {
				isolate->CancelTerminateExecution();
			} else {
				tl_terminate_pending = true;
			}
		} else if (try_catch.HasCaught()) {
			tl_exception.Reset(isolate, try_catch.Exception());
		}

		entry = fiber->entry;
		coroutine = fiber->coroutine;
		tl_data->fibers.erase(fiber->id);
		delete fiber;
	}

	// Beyond the pool size the coroutine releases its stack's pages (coroutine.cc). V8's data for
	// this thread stays: the stack keeps its address, so the stack limit V8 stored for the thread
	// id still fits it when the coroutine is reused. (Windows: the stack is freed and the reused
	// coroutine gets a new one; SetFiberStackLimit above replaces the stored limit before any JS.)
	coroutine->finish(*entry, Coroutine::finishing_releases_stack());
}

/**
 * start(fn): runs `fn` in a new fiber until it suspends or ends. Throws what `fn` throws before
 * its first suspend.
 */
void Start(const FunctionCallbackInfo<Value>& args) {
	Isolate* isolate = args.GetIsolate();
	if (args.Length() != 1 || !args[0]->IsFunction()) {
		THROW(Exception::TypeError, "start() expects a function");
	}
	if (tl_data == nullptr) {
		THROW(Exception::Error, "fibers: this thread's environment has shut down");
	}
	Fiber* fiber = new Fiber();
	fiber->isolate = isolate;
	fiber->coroutine = Coroutine::create_fiber(RunFiber, fiber);
	if (fiber->coroutine == nullptr) {
		delete fiber;
		return ThrowCoded(isolate, "fibers: could not allocate a fiber stack", "ERR_FIBER_STACK_ALLOC",
			Exception::RangeError);
	}
	fiber->id = tl_data->next_id++;
	fiber->fn.Reset(isolate, args[0].As<Function>());
	fiber->context.Reset(isolate, isolate->GetCurrentContext());
	fiber->initial_cped.Reset(isolate, GetCped(isolate));
	tl_data->fibers.emplace(fiber->id, fiber);
	Switch(isolate, fiber);
}

/**
 * resume(id, generation): continues the fiber at the suspend() that passed these numbers to its
 * register function. Throws if the fiber is not suspended there (resumed already, or ended).
 */
void Resume(const FunctionCallbackInfo<Value>& args) {
	Isolate* isolate = args.GetIsolate();
	if (args.Length() != 2 || !args[0]->IsNumber() || !args[1]->IsNumber()) {
		THROW(Exception::TypeError, "resume() expects an id and a generation");
	}
	double id = args[0].As<Number>()->Value();
	double generation = args[1].As<Number>()->Value();
	Fiber* fiber = nullptr;
	if (tl_data != nullptr) {
		auto it = tl_data->fibers.find(id);
		if (it != tl_data->fibers.end()) fiber = it->second;
	}
	if (fiber == nullptr || !fiber->suspended || fiber->generation != generation) {
		THROW(Exception::Error, "fibers: resume() called for a fiber that is not waiting for it");
	}
	Switch(isolate, fiber);
}

/**
 * The environment is shutting down and this fiber is being ended (Teardown). TerminateExecution
 * only requests an interrupt, which V8 handles at the next function entry or loop back edge of
 * the JS that called us; optimised code can run a long way before either. Returning true tells
 * src/index.ts to wait for the termination, so that the caller of Fiber.await never runs on with
 * a value that was not awaited. (JS can't be entered from here to force it: Node disallows that
 * while it frees the environment.)
 */
void EndFiber(const FunctionCallbackInfo<Value>& args) {
	args.GetIsolate()->TerminateExecution();
	args.GetReturnValue().Set(true);
}

/**
 * suspend(register): suspends the current fiber after calling register(id, generation). Returns
 * when resume(id, generation) is called. Creates no objects: Fiber.await calls it a lot. Throws
 * (without suspending) outside a fiber, where suspending is refused, or when register throws.
 * Returns true when the fiber is being ended instead (see EndFiber), nothing otherwise.
 */
void Suspend(const FunctionCallbackInfo<Value>& args) {
	Isolate* isolate = args.GetIsolate();
	if (tl_data == nullptr || tl_data->current == nullptr) {
		return ThrowCoded(isolate, kOutsideFiberMessage, "ERR_FIBER_AWAIT_OUTSIDE_FIBER");
	}
	Fiber& fiber = *tl_data->current;
	if (fiber.aborting) {
		return EndFiber(args);
	} else if (args.Length() != 1 || !args[0]->IsFunction()) {
		THROW(Exception::TypeError, "suspend() expects a function");
	} else if (!CheckCanSuspend(fiber)) {
		return;
	}

	Local<Context> context = isolate->GetCurrentContext();
	fiber.generation += 1;
	Local<Value> argv[2] = {Number::New(isolate, fiber.id), Number::New(isolate, fiber.generation)};
	if (args[0].As<Function>()->Call(context, Undefined(isolate), 2, argv).IsEmpty()) {
		return;  // register threw: don't suspend
	}

	// Back to whoever started or last resumed this fiber.
	fiber.suspended = true;
	ReleaseAndRun(isolate, *fiber.entry);
	fiber.suspended = false;

	if (fiber.aborting) {
		return EndFiber(args);
	}
	RecordScopeBase(fiber);
}

/**
 * checkSuspend(): throws what suspend() would throw where suspending is refused, without
 * suspending. Outside a fiber it does nothing (src/index.ts checks that). Fiber.wrap calls it
 * before the wrapped function starts its work. Returns true when the fiber is being ended (see
 * EndFiber), nothing otherwise.
 */
void CheckSuspend(const FunctionCallbackInfo<Value>& args) {
	if (tl_data == nullptr || tl_data->current == nullptr) {
		return;
	}
	Fiber& fiber = *tl_data->current;
	if (fiber.aborting) {
		return EndFiber(args);
	}
	CheckCanSuspend(fiber);
}

void InFiber(const FunctionCallbackInfo<Value>& args) {
	args.GetReturnValue().Set(tl_data != nullptr && tl_data->current != nullptr);
}

/**
 * Environment teardown (process exit, worker end): end the suspended fibers with
 * TerminateExecution (their finally blocks don't run) so that V8 releases their threads, then
 * free the coroutines.
 */
void Teardown(void* arg) {
	ThreadData* data = static_cast<ThreadData*>(arg);
	Isolate* isolate = data->isolate;
	if (!data->fibers.empty()) {
		Locker locker(isolate);
		Isolate::Scope isolate_scope(isolate);
		HandleScope scope(isolate);
		std::vector<Fiber*> parked;
		for (auto& entry : data->fibers) {
			if (entry.second->suspended) parked.push_back(entry.second);
		}
		for (Fiber* fiber : parked) {
			fiber->aborting = true;
			Switch(isolate, fiber);
		}
		tl_exception.Reset();
	}
	Coroutine::shutdown();
	if (data->cped_guard != nullptr) {
		isolate->RemoveGCPrologueCallback(CpedGcGuard::Prologue, data->cped_guard);
		isolate->RemoveGCEpilogueCallback(CpedGcGuard::Epilogue, data->cped_guard);
		delete data->cped_guard;
	}
	if (tl_data == data) {
		tl_data = nullptr;
	}
	delete data;
}

/**
 * Sets up this JS thread.
 */
void Init(Isolate* isolate) {
	if (tl_data != nullptr) {
		return;
	}
	ThreadData* data = new ThreadData();
	data->isolate = isolate;

	// V8's wasm code GC aborts with archived threads ("archived threads in combination with wasm
	// not supported"), and every suspended fiber is one: fetch() (undici runs its parser in wasm)
	// with suspended fibers aborted. Wasm code memory is then not reclaimed.
	const char* wasm_gc = getenv("FIBERS_WASM_CODE_GC");
	if (wasm_gc == nullptr || strcmp(wasm_gc, "1") != 0) {
		V8::SetFlagsFromString("--no-wasm-code-gc");
	}
	data->cped_guard = new CpedGcGuard();
	isolate->AddGCPrologueCallback(CpedGcGuard::Prologue, data->cped_guard);
	isolate->AddGCEpilogueCallback(CpedGcGuard::Epilogue, data->cped_guard);

	node::AddEnvironmentCleanupHook(isolate, Teardown, data);
	tl_data = data;
}

// --- Configuration and diagnostics -------------------------------------------------------------

// Fiber.setStackSize accepts 2 MiB to 1 GiB. JS may use all of a stack but the reserve, so a
// runaway recursion in one fiber touches that much memory before its RangeError.
constexpr double kMinStackSize = 2.0 * kCppStackReserve;
constexpr double kMaxStackSize = 1024.0 * 1024 * 1024;

void SetStackSize(const FunctionCallbackInfo<Value>& args) {
	Isolate* isolate = args.GetIsolate();
	double bytes = args[0]->NumberValue(isolate->GetCurrentContext()).FromMaybe(0);
	// Also false for NaN. Without the upper bound, the conversion below wrapped around.
	if (!(bytes >= kMinStackSize && bytes <= kMaxStackSize)) {
		THROW(Exception::RangeError, "Fiber.setStackSize: must be between 2 MiB and 1 GiB");
	}
	if (!Coroutine::set_stack_size(static_cast<unsigned int>(bytes / sizeof(void*)))) {
		return ThrowCoded(isolate, "Fiber.setStackSize: call it before the first Fiber.run",
			"ERR_FIBER_STACK_SIZE_LOCKED");
	}
}

void SetPoolSize(const FunctionCallbackInfo<Value>& args) {
	Isolate* isolate = args.GetIsolate();
	double size = args[0]->NumberValue(isolate->GetCurrentContext()).FromMaybe(-1);
	if (!(size >= 0)) {
		THROW(Exception::RangeError, "Fiber.setPoolSize: expects a number >= 0");
	}
	Coroutine::pool_size = size > 1e9 ? 1000000000 : static_cast<size_t>(size);
}

void Stats(const FunctionCallbackInfo<Value>& args) {
	Isolate* isolate = args.GetIsolate();
	Local<Context> context = isolate->GetCurrentContext();
	Local<Object> out = Object::New(isolate);
	auto set = [&](const char* key, double value) {
		out->Set(context, NewLatin1String(isolate, key), Number::New(isolate, value)).Check();
	};
	set("live", tl_data ? static_cast<double>(tl_data->fibers.size()) : 0);
	set("fibersCreated", static_cast<double>(Coroutine::coroutines_created()));
	set("pooled", static_cast<double>(Coroutine::pooled()));
	set("released", static_cast<double>(Coroutine::released()));
	set("poolSize", static_cast<double>(Coroutine::pool_size));
	set("stackSize", static_cast<double>(Coroutine::stack_size_bytes()));
	set("switches", tl_switches);
	// Tests only (Windows, FIBERS_TEST_FAIL set): whether this thread is a Windows fiber.
	int is_fiber = Coroutine::test_thread_is_fiber();
	if (is_fiber >= 0) {
		out->Set(context, NewLatin1String(isolate, "threadIsFiber"), Boolean::New(isolate, is_fiber == 1)).Check();
	}
	args.GetReturnValue().Set(out);
}

void TlsLayout(const FunctionCallbackInfo<Value>& args) {
	const std::string& report = fibers::TlsReport();
	args.GetReturnValue().Set(String::NewFromUtf8(args.GetIsolate(), report.data(),
		NewStringType::kNormal, static_cast<int>(report.size())).ToLocalChecked());
}

}  // namespace

NODE_MODULE_INIT(/* exports, module, context */) {
	Isolate* isolate = Isolate::GetCurrent();
	if (!Locker::IsLocked(isolate)) {
		return ThrowCoded(isolate, "fibers: the isolate is not locked with v8::Locker (unexpected embedder)",
			"ERR_FIBER_UNSUPPORTED_NODE");
	}
	// Unknown thread-locals, a stripped binary, an unexpected TLS layout, a failed self-check: all
	// mean this node binary can't be used, so they share one code; the message says which.
	std::string error = Coroutine::init(isolate);
	if (!error.empty()) {
		error = "fibers: " + error;
		return ThrowCoded(isolate, String::NewFromUtf8(isolate, error.c_str()).ToLocalChecked(),
			"ERR_FIBER_UNSUPPORTED_NODE");
	}
	Init(isolate);
	auto set = [&](const char* name, FunctionCallback fn) {
		exports->Set(context, NewLatin1String(isolate, name), Function::New(context, fn).ToLocalChecked()).Check();
	};
	set("start", Start);
	set("suspend", Suspend);
	set("resume", Resume);
	set("checkSuspend", CheckSuspend);
	set("inFiber", InFiber);
	set("setStackSize", SetStackSize);
	set("setPoolSize", SetPoolSize);
	set("stats", Stats);
	set("tlsLayout", TlsLayout);
}
