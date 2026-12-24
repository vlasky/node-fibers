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
		// A Windows fiber (CreateFiberEx), which keeps the TEB's stack fields in step with the
		// running stack. The root (the thread's own fiber) has converted = true when fibers
		// converted the thread (ConvertThreadToFiberEx) and must convert it back at shutdown.
		void* fiber_handle = nullptr;
		bool converted = false;
		struct { void* sptr; size_t ssze; } stack;  // the fiber stack's reserved range
		static void __stdcall fiber_proc(void* that);
		static Coroutine* make_root();
		static void undo_root();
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
		 * finished coroutines that keep their pages is full). Its stack keeps its address (Windows:
		 * the stack is freed, and the coroutine gets a new one when reused).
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
		 * Windows: the "central stack" size for V8 on this JS thread (see SetFiberStackLimit in
		 * fibers.cc), larger than its own stack and every fiber stack, and smaller than any of
		 * their addresses (checked). 0 elsewhere.
		 */
		static size_t central_stack_size();

		/**
		 * Windows, with FIBERS_TEST_FAIL set (tests only): 1 if this thread is a Windows fiber,
		 * else 0. -1 otherwise.
		 */
		static int test_thread_is_fiber();

		/**
		 * Returns address of the lowest usable byte in this Coroutine's stack.
		 */
		void* bottom() const;

		/**
		 * Returns the address just above this Coroutine's stack (where it starts).
		 */
		void* top() const;
};
