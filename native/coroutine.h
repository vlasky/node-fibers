// Coroutines on libcoro stacks, one pool per JS thread (main thread, each worker).
// fls_data holds the coroutine's V8 thread-locals (tls.h), swapped on every transfer.
// Derived from node-fibers' src/coroutine.h (laverdet/node-fibers, MIT, see LICENSE).
#pragma once

#include <node.h>
#include <stdlib.h>
#include <string>
#if !defined(_WIN32)
#include "libcoro/coro.h"
#endif
#include "tls.h"

class Coroutine {
	public:
		typedef void(entry_t)(void*);

	private:
#if defined(_WIN32)
		// SPIKE: a Windows fiber (CreateFiberEx), which keeps the TEB's stack fields
		// (StackBase/StackLimit/DeallocationStack) in step with the running stack.
		void* fiber_handle = nullptr;
		bool converted = false;  // the thread's own fiber: we called ConvertThreadToFiber
		struct { void* sptr; size_t ssze; } stack;  // reserved range of the fiber stack
		char* parked_sp = nullptr;      // a stack address in finish(), while parked there
		void* resume_limit = nullptr;   // TEB StackLimit to set when resumed after release
		static void __stdcall fiber_proc(void* that);
#else
		coro_context context;
		coro_stack stack;
#endif
		fibers::TlsImage fls_data;
		entry_t* entry;
		void* arg;

		~Coroutine();

		/**
		 * Constructor for currently running "fiber". This is really just original thread, but we
		 * need a way to get back into the main thread after yielding to a fiber. Basically this
		 * shouldn't be called from anywhere.
		 */
		Coroutine();

		/**
		 * This constructor will actually create a new fiber context. Execution does not begin
		 * until you call run() for the first time.
		 */
		Coroutine(entry_t& entry, void* arg);

		/**
		 * Resets the context of this coroutine from the start. Used to recyle old coroutines.
		 */
		void reset(entry_t* entry, void* arg);

		static void trampoline(void* that);
		void transfer(Coroutine& next);
		bool allocate_stack();
		void start_context();
		void release_stack();
		bool reacquire_stack();

	public:
		// Per JS thread. src/index.ts gives a new worker the value of the thread that created it.
		static thread_local size_t pool_size;

		/**
		 * Returns the currently-running fiber.
		 */
		static Coroutine& current();

		/**
		 * Create a new fiber.
		 */
		static Coroutine* create_fiber(entry_t* entry, void* arg = NULL);

		/**
		 * Initialize the library on this JS thread. Returns an error message, or "" when fibers
		 * can run here.
		 */
		static std::string init(v8::Isolate* isolate);

		/**
		 * Frees this JS thread's pooled coroutines (environment teardown, all fibers finished).
		 */
		static void shutdown();

		/**
		 * Set the size of coroutines created by this library. Since coroutines are pooled the stack
		 * size is global instead of per-coroutine. Stack is measured in sizeof(void*), so
		 * set_stack_size(128) -> 512 bytes or 1kb. Returns false (and changes nothing) once a
		 * coroutine was created in this process: pooled stacks keep their size.
		 */
		static bool set_stack_size(unsigned int size);

		/**
		 * The stack size of coroutines created by this library, in bytes (process-wide).
		 */
		static size_t stack_size_bytes();

		/**
		 * Get the number of coroutines that have been created (on this JS thread).
		 */
		static size_t coroutines_created();

		/**
		 * Number of finished coroutines waiting for reuse (on this JS thread).
		 */
		static size_t pooled();

		/**
		 * Start or resume execution in this fiber. Note there is no explicit yield() function,
		 * you must manually run another fiber.
		 */
		void run();

		/**
		 * Whether the coroutine that finishes next releases its stack's pages (the pool of
		 * finished coroutines that keep their pages is full). Its stack keeps its address.
		 */
		static bool finishing_releases_stack();

		/**
		 * Number of finished coroutines whose stack pages were released, waiting for reuse (on
		 * this JS thread).
		 */
		static size_t released();

		/**
		 * Finish this coroutine.. This will halt execution of this coroutine and resume execution
		 * of `next`. If you do not call this function, and instead just return from `entry` the
		 * application will exit. This function may or may not actually return. `release_stack`
		 * (finishing_releases_stack()) releases its stack's pages once control is on `next`.
		 */
		void finish(Coroutine& next, bool release_stack);

		/**
		 * Returns address of the lowest usable byte in this Coroutine's stack.
		 */
		void* bottom() const;

		/**
		 * Returns the address just above this Coroutine's stack (where it starts).
		 */
		void* top() const;
};
