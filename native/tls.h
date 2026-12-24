// V8's thread-locals. For V8 to treat every fiber as its own thread, each fiber
// needs its own thread id, stack start and a few scope variables. V8 keeps them
// in C++ thread_locals (since commit dacc2fee0f, Node 16), which no API exposes.
// This file finds them in the node executable's ELF .symtab, checks that it
// knows every one of them, and saves / loads the ones that make up a V8
// "thread".
//
// Discovery:
// Finds every TLS symbol of the running executable through its ELF .symtab,
// classifies it by (demangled) name, and computes its offset from the thread
// pointer. Main-executable TLS on x86-64 is static TLS (TLS variant II, local-
// exec model), so the offset from %fs:0 is the same on every OS thread.
// macOS reads the main image's Mach-O symbol table in memory; Windows, whose
// node.exe has no symbol table, uses a table generated from the official
// builds' PDBs (see tls.cc).
#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace fibers {

enum class TlsClass {
  // Per logical thread: saved/restored on every switch.
  kSwap,
  // Managed by Isolate::Enter/Exit: must be zero after the isolate has been
  // fully exited (checked on every switch).
  kEnterManaged,
  // Must be zero whenever a fiber switch happens (compiler / wasm / GC-internal
  // scopes that never span a call into JS). Checked on every switch.
  kMustBeZero,
  // Per OS thread and not tied to the V8 "thread" identity: left alone.
  kLeave,
};

// What a swapped variable is, so a new fiber gets the right initial value.
enum class TlsRole {
  kNone,
  kThreadId,         // v8::internal::(anon)::thread_id -> 0 (fresh id)
  kStackStart,       // v8::base::(anon)::thread_stack_start -> fiber stack top
  kAssertData,       // current_per_thread_assert_data -> value seen at load
  kCurrentIsolate,   // g_current_isolate_ (self-check)
};

struct TlsVar {
  std::string name;  // demangled
  size_t size = 0;
  intptr_t tp_offset = 0;  // address = thread pointer + tp_offset
  TlsClass cls = TlsClass::kLeave;
  TlsRole role = TlsRole::kNone;
  const char* why = "";
};

struct TlsLayout {
  std::vector<TlsVar> vars;
  std::vector<std::string> unknown;  // names no rule matched (load refused)
  std::string error;                 // non-empty: discovery failed
};

// Reads the executable's symbol table once (Linux: /proc/self/exe; macOS: the
// in-memory LC_SYMTAB of the main image). Must run on a thread that has entered the
// isolate (for the self-check done by the caller).
TlsLayout DiscoverTls();

// --- Used by coroutine.cc and fibers.cc ------------------------------------

// The swapped thread-locals of one coroutine.
constexpr size_t kTlsImageSize = 64;
struct TlsImage {
  alignas(8) uint8_t bytes[kTlsImageSize] = {};
};

// Once per JS thread at load, with the isolate entered: classifies the
// thread-locals (once per process) and self-checks them on this thread.
// Returns an error message, or "" when fibers can run here.
std::string InitTls(void* isolate);
// The classification, one line per variable (diagnostics).
const std::string& TlsReport();

void SaveTls(TlsImage* image);
void LoadTls(const TlsImage* image);
// The image of a V8 thread that has not started yet: thread id 0 (V8 assigns
// one at its first Locker), stack start = top of its stack (V8 derives the JS
// stack limit and the conservative stack scan range from it), empty scopes.
void InitTls(TlsImage* image, void* stack_top);

// A coroutine that got a new stack keeps its V8 thread id (and the rest of the
// image); only its stack start moves to the new stack's top.
void SetTlsStackStart(TlsImage* image, void* stack_top);
// Sets the stack start V8 has cached for the running thread (the variable
// with role kStackStart, not an image) and returns the value it had.
void* ExchangeStackStart(void* stack_start);
// Fatal if a "must be zero" variable is set (a compiler / GC / wasm scope
// that can't move between fibers); call before every switch.
void CheckTlsBeforeSwitch();
// Fatal if Isolate::Enter state is still set after the isolate was exited
// completely; call after the full Exit, before the Unlocker.
void CheckTlsAfterExit();

// The base address that every TlsVar::tp_offset is relative to, on the calling
// OS thread.
#if defined(__APPLE__) || defined(_WIN32)
// Windows: node.exe's TLS block on this thread,
// ((void**)TEB->ThreadLocalStoragePointer)[_tls_index].
// Mach-O: thread-locals live in a per-thread block that dyld allocates (one
// pthread key per image), not at a fixed offset from the thread pointer. The
// base is this thread's block of the executable (see tls.cc).
char* ThreadPointer();
#else
inline char* ThreadPointer() {
  char* tp;
  asm volatile("mov %%fs:0, %0" : "=r"(tp));
  return tp;
}
#endif

}  // namespace fibers
