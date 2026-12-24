// See tls.h.
#include "tls.h"

#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <intrin.h>
#include "win_tls_table.h"
#else
#include <cxxabi.h>
#include <fcntl.h>
#include <unistd.h>
#endif
#if defined(_WIN32)
// (above)
#elif defined(__APPLE__)
#include <mach-o/dyld.h>
#include <mach-o/loader.h>
#include <mach-o/nlist.h>
#else
#include <elf.h>
#include <link.h>
#endif

#include <cstdio>
#include <cstdlib>
#include <algorithm>
#include <cstring>
#include <memory>
#include <mutex>
#include <unordered_map>

namespace fibers {

namespace {

struct Rule {
  const char* name;  // demangled; a trailing '*' means prefix match
  TlsClass cls;
  TlsRole role;
  const char* why;
  bool added_for_node26 = false;  // documentation: first seen in Node 26
};

// Every TLS symbol of the executable must match one rule, else loading is
// refused. Evidence for each class: V8 13.6.233.17 (Node 24) and 14.6
// (Node 26) sources, cited in each rule below.
const Rule kRules[] = {
    // --- V8: the identity of the "thread" (swap) ---------------------------
    {"v8::internal::(anonymous namespace)::thread_id", TlsClass::kSwap,
     TlsRole::kThreadId,
     "ThreadId::Current(): Locker/ThreadManager ownership, archived thread "
     "state and PerIsolateThreadData are keyed by it; 0 = assign a new id"},
    {"v8::base::(anonymous namespace)::thread_stack_start", TlsClass::kSwap,
     TlsRole::kStackStart,
     "base::Stack::GetStackStart() cache: StackGuard JS limit for a new "
     "thread, heap::base::Stack start (cppgc conservative stack scan) set by "
     "Isolate::Enter, wasm central-stack view"},
    {"v8::internal::(anonymous namespace)::current_per_thread_assert_data",
     TlsClass::kSwap, TlsRole::kAssertData,
     "PerThreadAssertScope bits (Disallow/AllowHeapAllocation, ...): scoped "
     "per stack"},
    {"v8::internal::wasm::(anonymous namespace)::current_code_refs_scope",
     TlsClass::kSwap, TlsRole::kNone,
     "WasmCodeRefScope chain: linked list of scopes on the current stack"},
    // --- V8: set by Isolate::Enter / Exit (SetIsolateThreadLocals) ---------
    {"v8::internal::g_current_isolate_", TlsClass::kEnterManaged,
     TlsRole::kCurrentIsolate, "Isolate::SetIsolateThreadLocals"},
    {"v8::internal::g_current_per_isolate_thread_data_",
     TlsClass::kEnterManaged, TlsRole::kNone,
     "Isolate::SetIsolateThreadLocals"},
    {"v8::internal::(anonymous namespace)::current_marking_barrier",
     TlsClass::kEnterManaged, TlsRole::kNone,
     "WriteBarrier::SetForThread from SetIsolateThreadLocals"},
    // --- V8: must be empty at a switch -------------------------------------
    {"v8::internal::g_current_local_heap_", TlsClass::kEnterManaged,
     TlsRole::kNone,
     "V8 13.6: only background LocalHeaps set it (null on the JS thread); "
     "V8 14.6: also SetIsolateThreadLocals (main thread LocalHeap). Null "
     "after a full Exit in both"},
    {"v8::internal::(anonymous namespace)::pending_layout_change_object_address",
     TlsClass::kMustBeZero, TlsRole::kNone,
     "between NotifyObjectLayoutChange and the end of the change, no JS"},
    {"v8::internal::trap_handler::g_thread_in_wasm_code", TlsClass::kMustBeZero,
     TlsRole::kNone, "set only while wasm code runs; we are in C++"},
    {"v8::internal::trap_handler::TrapHandlerGuard::is_active_",
     TlsClass::kMustBeZero, TlsRole::kNone,
     "set only inside the trap handler (signal handler)", true},
    {"v8::internal::(anonymous namespace)::tls_singleton_taken",
     TlsClass::kMustBeZero, TlsRole::kNone,
     "assembler buffer in use (code generation), no JS"},
    {"v8::internal::(anonymous namespace)::tls_singleton_storage",
     TlsClass::kLeave, TlsRole::kNone, "buffer, guarded by tls_singleton_taken"},
    {"v8::base::ContextualVariable<v8::internal::compiler::turboshaft::*",
     TlsClass::kMustBeZero, TlsRole::kNone,
     "Turboshaft compile-time scopes (Tracing, TypeInferenceReducerArgs)"},
    {"v8::internal::maglev::thread_graph_labeller", TlsClass::kMustBeZero,
     TlsRole::kNone, "Maglev graph printing scope during compilation", true},
    {"v8::internal::wasm::wasm_traces_object", TlsClass::kLeave, TlsRole::kNone,
     "LeakyObject for wasm memory tracing (testing flags only)", true},
    {"v8::base::OS::GetCurrentThreadId()::id", TlsClass::kLeave, TlsRole::kNone,
     "OS thread id cache: still the same OS thread"},
    {"guard variable for v8::base::OS::GetCurrentThreadId()::id",
     TlsClass::kLeave, TlsRole::kNone, "init guard"},
    // --- Node ---------------------------------------------------------------
    {"node::crypto::root_cert_store", TlsClass::kLeave, TlsRole::kNone,
     "per OS thread root cert store: same OS thread, which is what Node "
     "expects (approach B had to route TLS to the root thread)"},
    {"node::crypto::root_certs_from_users", TlsClass::kLeave, TlsRole::kNone,
     "same"},
    {"node::crypto::has_cleanup_hook", TlsClass::kLeave, TlsRole::kNone,
     "same"},
    {"node::thread_local_modpending", TlsClass::kMustBeZero, TlsRole::kNone,
     "set between dlopen and module registration, no JS"},
    {"node::is_retrieving_js_stacktrace", TlsClass::kSwap, TlsRole::kNone,
     "recursion guard while printing a fatal error's JS stack"},
    {"node::is_in_uncaught_exception", TlsClass::kSwap, TlsRole::kNone,
     "recursion guard around 'uncaughtException' handlers, which run JS "
     "that could park"},
    {"node::handle_cleanup_depth", TlsClass::kLeave, TlsRole::kNone,
     "set by the root during Environment::CleanupHandles; fibers resumed "
     "there run inside it", true},
    {"node::InitializePrimordials(*", TlsClass::kLeave, TlsRole::kNone,
     "per thread BuiltinLoader cache"},
    {"guard variable for node::InitializePrimordials(*", TlsClass::kLeave,
     TlsRole::kNone, "init guard"},
    {"__tls_guard", TlsClass::kLeave, TlsRole::kNone,
     "compiler TLS init guard"},
    // --- third-party libraries without JS callbacks --------------------------
    {"absl::*", TlsClass::kLeave, TlsRole::kNone, "Abseil caches"},
    {"guard variable for absl::*", TlsClass::kLeave, TlsRole::kNone, ""},
    {"lexer::*", TlsClass::kLeave, TlsRole::kNone, "parser error slots"},
    {"spdlog::*", TlsClass::kLeave, TlsRole::kNone, "logging context"},
    {"guard variable for spdlog::*", TlsClass::kLeave, TlsRole::kNone, ""},
    {"std::*", TlsClass::kLeave, TlsRole::kNone,
     "Rust std (temporal_rs) thread state; no JS callbacks"},
#if defined(_WIN32)
    // --- Windows only ---------------------------------------------------------
    // CodeView leaves some names unqualified; scripts/win-tls-from-pdb.mjs then
    // prefixes them with the module that owns them ("<library>!<object>::"), and
    // names bytes without a symbol record "<module>::(unnamed)" or "guard
    // variable for <variable>".
    {"libcmt!tlssup::(unnamed)", TlsClass::kLeave, TlsRole::kNone,
     "MSVC CRT tlssup.c: _tls_start / _tls_end, the template's bounds, never "
     "accessed"},
    {"libcmt!thread_safe_statics::_Init_thread_epoch", TlsClass::kLeave,
     TlsRole::kNone,
     "MSVC CRT thread_safe_statics.cpp: the epoch of magic statics this OS "
     "thread has seen initialised; all fibers run on that thread"},
    {"libcmt!tlsdyn::__tls_guard", TlsClass::kLeave, TlsRole::kNone,
     "MSVC CRT tlsdyn.cpp: this OS thread's dynamic TLS initialisers ran"},
    {"libcmt!tlsdtor::dtor_list", TlsClass::kLeave, TlsRole::kNone,
     "MSVC CRT tlsdtor.cpp: thread_local destructors to run at OS thread exit"},
    {"libcmt!tlsdtor::dtor_list_head", TlsClass::kLeave, TlsRole::kNone, "same"},
    {"libuv!core::uv__crt_assert_enabled", TlsClass::kLeave, TlsRole::kNone,
     "libuv src/win/core.c: CRT assertion dialogs off around a call (debug "
     "CRT only); no JS in between"},
    {"v8_libbase!platform::id", TlsClass::kLeave, TlsRole::kNone,
     "v8::base::OS::GetCurrentThreadId()::id: OS thread id cache, still the "
     "same OS thread"},
    {"guard variable for v8_libbase!platform::id", TlsClass::kLeave,
     TlsRole::kNone, "init guard"},
    {"libnode!environment::builtin_loader", TlsClass::kLeave, TlsRole::kNone,
     "node::InitializePrimordials()::builtin_loader: per thread BuiltinLoader "
     "cache (Node 24 releases whose node library was not built with LTO)"},
    {"guard variable for libnode!environment::builtin_loader", TlsClass::kLeave,
     TlsRole::kNone, "init guard"},
    {"node_base!environment::builtin_loader", TlsClass::kLeave, TlsRole::kNone,
     "node::InitializePrimordials()::builtin_loader: per thread BuiltinLoader "
     "cache"},
    {"guard variable for node_base!environment::builtin_loader",
     TlsClass::kLeave, TlsRole::kNone, "init guard"},
    {"liblief!logging::context", TlsClass::kLeave, TlsRole::kNone,
     "spdlog::mdc::get_context()::context (spdlog/mdc.h, LIEF logging): "
     "logging context map, no JS callbacks"},
    {"guard variable for liblief!logging::context", TlsClass::kLeave,
     TlsRole::kNone, "init guard"},
    {"abseil!*", TlsClass::kLeave, TlsRole::kNone,
     "Abseil caches (raw_hash_set seed and counter, sysinfo, thread "
     "identity), as absl::* above"},
    {"guard variable for abseil!*", TlsClass::kLeave, TlsRole::kNone, ""},
    {"node_crates!std-*", TlsClass::kLeave, TlsRole::kNone,
     "Rust std (temporal_rs), as std::* above"},
#endif
};

bool Matches(const char* pattern, const std::string& name) {
  size_t n = strlen(pattern);
  if (n > 0 && pattern[n - 1] == '*') return name.compare(0, n - 1, pattern, n - 1) == 0;
  return name == pattern;
}

#if !defined(_WIN32)
std::string Demangle(const char* sym) {
  int status = 0;
  char* d = abi::__cxa_demangle(sym, nullptr, nullptr, &status);
  if (status != 0 || d == nullptr) {
    // LTO-split symbols (Rust std in Node 26): "<mangled>.0" -> retry without.
    const char* dot = strrchr(sym, '.');
    if (dot != nullptr && dot != sym) return Demangle(std::string(sym, dot).c_str());
    return sym;
  }
  std::string out(d);
  free(d);
  return out;
}
#endif


#if defined(_WIN32)
// --- Windows x64 (PE/COFF + PDB) ---------------------------------------------
//
// node.exe has no symbol table: the names and offsets of its thread-locals come
// from its PDB, at build time (native/win_tls_table.h, generated from
// native/win-tls/*.json by scripts/win-tls-table.mjs). The table is keyed by
// node.exe's CodeView GUID and age and checked against its TLS template size, so
// an unknown build is refused; FIBERS_ALLOW_UNKNOWN_TLS cannot admit one, since
// nothing is known about its layout. Implicit TLS of the executable: its
// variables live in a per-thread block that the loader allocates from the TLS
// template; its address on the running thread is
// ((void**)TEB->ThreadLocalStoragePointer)[_tls_index]. All fibers of a JS
// thread run on one OS thread, so the block does not change between fibers.
DWORD g_tls_index = 0;
uint32_t g_template_size = 0;

// The in-memory image of node.exe, every read bounds-checked against SizeOfImage.
struct Image {
  const char* base = nullptr;
  uint64_t size = 0;
  bool Has(uint64_t rva, uint64_t len) const {
    return rva <= size && len <= size - rva;
  }
  template <typename T>
  const T* At(uint64_t rva) const {
    return Has(rva, sizeof(T)) ? reinterpret_cast<const T*>(base + rva) : nullptr;
  }
};

}  // namespace

char* ThreadPointer() {
  void** slots = reinterpret_cast<void**>(__readgsqword(0x58));  // TEB.ThreadLocalStoragePointer
  return static_cast<char*>(slots[g_tls_index]);
}

TlsLayout DiscoverTls() {
  TlsLayout out;
  Image img;
  img.base = reinterpret_cast<const char*>(GetModuleHandleW(nullptr));
  if (img.base == nullptr) {
    out.error = "cannot find node.exe's image";
    return out;
  }
  img.size = sizeof(IMAGE_DOS_HEADER);
  const auto* dos = img.At<IMAGE_DOS_HEADER>(0);
  if (dos->e_magic != IMAGE_DOS_SIGNATURE || dos->e_lfanew <= 0 || dos->e_lfanew > 0x10000) {
    out.error = "node.exe's image has no valid DOS header";
    return out;
  }
  // The headers are mapped: read SizeOfImage from them, then check everything against it.
  const auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS64*>(img.base + dos->e_lfanew);
  if (nt->Signature != IMAGE_NT_SIGNATURE || nt->FileHeader.Machine != IMAGE_FILE_MACHINE_AMD64 ||
      nt->OptionalHeader.Magic != IMAGE_NT_OPTIONAL_HDR64_MAGIC) {
    out.error = "node.exe is not an x64 PE32+ image";
    return out;
  }
  img.size = nt->OptionalHeader.SizeOfImage;
  if (!img.Has(dos->e_lfanew, sizeof(IMAGE_NT_HEADERS64)) ||
      nt->OptionalHeader.NumberOfRvaAndSizes <= IMAGE_DIRECTORY_ENTRY_TLS) {
    out.error = "node.exe's PE headers are malformed";
    return out;
  }

  // CodeView (RSDS) record: GUID and age of the matching PDB.
  const IMAGE_DATA_DIRECTORY& dbg = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_DEBUG];
  char guid[40] = "";
  uint32_t age = 0;
  if (!img.Has(dbg.VirtualAddress, dbg.Size) || dbg.Size % sizeof(IMAGE_DEBUG_DIRECTORY) != 0) {
    out.error = "node.exe's debug directory is malformed";
    return out;
  }
  for (uint32_t i = 0; dbg.VirtualAddress != 0 && i < dbg.Size / sizeof(IMAGE_DEBUG_DIRECTORY);
       i++) {
    const auto* d = img.At<IMAGE_DEBUG_DIRECTORY>(dbg.VirtualAddress + i * sizeof(IMAGE_DEBUG_DIRECTORY));
    if (d->Type != IMAGE_DEBUG_TYPE_CODEVIEW) continue;
    if (d->SizeOfData < 24 || !img.Has(d->AddressOfRawData, d->SizeOfData)) {
      out.error = "node.exe's CodeView record is malformed";
      return out;
    }
    const char* cv = img.base + d->AddressOfRawData;
    if (memcmp(cv, "RSDS", 4) != 0) continue;
    if (guid[0] != '\0') {
      out.error = "node.exe has more than one CodeView record";
      return out;
    }
    GUID g;
    memcpy(&g, cv + 4, sizeof g);
    memcpy(&age, cv + 20, 4);
    snprintf(guid, sizeof guid, "%08lX-%04X-%04X-%02X%02X-%02X%02X%02X%02X%02X%02X",
             static_cast<unsigned long>(g.Data1), g.Data2, g.Data3, g.Data4[0], g.Data4[1],
             g.Data4[2], g.Data4[3], g.Data4[4], g.Data4[5], g.Data4[6], g.Data4[7]);
  }
  if (guid[0] == '\0') {
    out.error = "node.exe has no CodeView (PDB) record, so its build can't be identified";
    return out;
  }

  // TLS directory: the template's size, and the index of node.exe's TLS block.
  const IMAGE_DATA_DIRECTORY& tlsd = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_TLS];
  const auto* tls = tlsd.VirtualAddress != 0 && tlsd.Size >= sizeof(IMAGE_TLS_DIRECTORY64)
                        ? img.At<IMAGE_TLS_DIRECTORY64>(tlsd.VirtualAddress)
                        : nullptr;
  const uint64_t image_base = reinterpret_cast<uint64_t>(img.base);
  if (tls == nullptr || tls->StartAddressOfRawData < image_base ||
      tls->EndAddressOfRawData < tls->StartAddressOfRawData ||
      !img.Has(tls->StartAddressOfRawData - image_base,
               tls->EndAddressOfRawData - tls->StartAddressOfRawData) ||
      tls->AddressOfIndex < image_base || !img.Has(tls->AddressOfIndex - image_base, sizeof(DWORD))) {
    out.error = "node.exe has no valid TLS directory";
    return out;
  }
  const uint64_t raw_size = tls->EndAddressOfRawData - tls->StartAddressOfRawData;
  g_tls_index = *reinterpret_cast<const DWORD*>(tls->AddressOfIndex);
  void** slots = reinterpret_cast<void**>(__readgsqword(0x58));
  if (slots == nullptr || slots[g_tls_index] == nullptr) {
    out.error = "node.exe's TLS block is missing on this thread";
    return out;
  }

  for (const win::Refused& r : win::kRefused) {
    if (r.guid != nullptr && strcmp(r.guid, guid) == 0 && r.age == age) {
      out.error = std::string("this node.exe (PDB GUID ") + guid + ", age " +
                  std::to_string(age) + ") is " + r.reason +
                  ", so its thread-locals are unknown. Use the node.exe from that release's "
                  "zip or MSI installer, or another release.";
      return out;
    }
  }
  const win::Build* build = nullptr;
  for (const win::Build& b : win::kBuilds) {
    if (strcmp(b.guid, guid) == 0 && b.age == age) build = &b;
  }
  if (build == nullptr) {
    char m[512];
    snprintf(m, sizeof m,
             "this node.exe (PDB GUID %s, age %u) is not a build fibers knows. On Windows "
             "fibers knows the thread-locals of the official node.exe builds it was released "
             "with (from their PDBs): a newer Node release needs a newer fibers, and custom "
             "builds are not supported",
             guid, age);
    out.error = m;
    return out;
  }
  if (build->raw_size != raw_size || build->zero_fill != tls->SizeOfZeroFill) {
    char m[256];
    snprintf(m, sizeof m,
             "node.exe's TLS template is %llu + %lu bytes, fibers' table (%s) says %u + %u",
             static_cast<unsigned long long>(raw_size),
             static_cast<unsigned long>(tls->SizeOfZeroFill), build->version, build->raw_size,
             build->zero_fill);
    out.error = m;
    return out;
  }
  g_template_size = build->raw_size + build->zero_fill;
  uint64_t end = 0;
  for (size_t i = 0; i < build->count; i++) {
    const win::TlsEntry& e = build->vars[i];
    // Only the CRT's 1-byte _tls_end marker (classified leave) may sit just past the template.
    const bool end_marker = strcmp(e.name, "libcmt!tlssup::(unnamed)") == 0 &&
                            e.offset == g_template_size && e.size == 1;
    if (e.size == 0 || e.offset < end ||
        (e.offset + uint64_t{e.size} > g_template_size && !end_marker)) {
      out.error = std::string("fibers' thread-local table is inconsistent at ") + e.name;
      return out;
    }
    end = e.offset + uint64_t{e.size};
    TlsVar v;
    v.name = e.name;
    v.size = e.size;
    v.tp_offset = e.offset;
    bool matched = false;
    for (const Rule& r : kRules) {
      if (Matches(r.name, v.name)) {
        v.cls = r.cls;
        v.role = r.role;
        v.why = r.why;
        matched = true;
        break;
      }
    }
    if (!matched) out.unknown.push_back(v.name);
    out.vars.push_back(v);
  }
  return out;
}

#elif defined(__APPLE__)
// --- macOS (Mach-O) ----------------------------------------------------------
//
// Every `thread_local` of an image has a descriptor in its S_THREAD_LOCAL_VARIABLES
// section (__DATA,__thread_vars) whose first word is a thunk: thunk(descriptor)
// returns the variable's address on the calling thread. dyld allocates one block
// per image and thread, laid out like the image's template (__thread_data +
// __thread_bss), so the variables keep the same distance from each other on
// every thread. The rest of the descriptor is dyld's business: its layout
// changed (macOS 15's dyld packs key, offset and a pointer to the initial
// content differently from the documented { thunk, key, offset }), so only the
// thunk is used.
//
// The "thread pointer" here is the address of the lowest variable on this thread
// (the start of the block), and tp_offset is a variable's distance from it,
// measured on the thread that loads the addon and verified on every JS thread
// (VerifyThreadBlock). All fibers of a JS thread run on one OS thread, so the
// block does not change between fibers.
//
// Mach-O symbols have no size. Each variable's initial storage in the template
// has a "<symbol>$tlv$init" symbol; a variable's size is the distance from its
// own to the next one (or to the end of the template), which may include
// padding. Swapping or checking that padding is harmless; roles with a known
// size are trimmed to it. The measured block layout must match the template
// (checked per variable).
struct TlvDescriptor {
  void* (*thunk)(TlvDescriptor*);
};
// Size of a descriptor in __thread_vars: { thunk, key, offset } in the SDK's
// mach-o/loader.h, and still 3 words with macOS 15's repacked fields.
constexpr uint64_t kTlvStride = 3 * sizeof(void*);

TlvDescriptor* g_base_desc = nullptr;  // the lowest variable
struct NamedDesc {
  TlvDescriptor* desc;
  intptr_t offset;
};
std::vector<NamedDesc> g_named_descs;

char* Resolve(TlvDescriptor* d) { return static_cast<char*>(d->thunk(d)); }

size_t RoleSize(TlsRole role) {
  switch (role) {
    case TlsRole::kThreadId: return 4;
    case TlsRole::kStackStart: return 8;
    case TlsRole::kAssertData: return 4;
    case TlsRole::kCurrentIsolate: return 8;
    case TlsRole::kNone: return 0;
  }
  return 0;
}

}  // namespace

char* ThreadPointer() { return Resolve(g_base_desc); }

// Every variable at its measured distance from the block start on this thread.
std::string VerifyThreadBlock() {
  char* base = ThreadPointer();
  for (const NamedDesc& n : g_named_descs) {
    if (Resolve(n.desc) != base + n.offset) {
      return "thread-local layout differs on this thread from the thread that loaded fibers";
    }
  }
  return "";
}

TlsLayout DiscoverTls() {
  TlsLayout out;
  const mach_header_64* header = nullptr;
  intptr_t slide = 0;
  for (uint32_t i = 0; i < _dyld_image_count(); i++) {
    auto* h = reinterpret_cast<const mach_header_64*>(_dyld_get_image_header(i));
    if (h != nullptr && h->magic == MH_MAGIC_64 && h->filetype == MH_EXECUTE) {
      header = h;
      slide = _dyld_get_image_vmaddr_slide(i);
      break;
    }
  }
  if (header == nullptr) {
    out.error = "cannot find the main executable's Mach-O header";
    return out;
  }

  const segment_command_64* linkedit = nullptr;
  const symtab_command* symtab = nullptr;
  const section_64* tlv_vars = nullptr;
  uint32_t tlv_vars_ordinal = 0;  // 1-based section number, as in nlist::n_sect
  uint64_t template_end = 0;
  std::vector<uint32_t> template_ordinals;
  uint32_t ordinal = 0;
  auto* lc = reinterpret_cast<const load_command*>(header + 1);
  for (uint32_t i = 0; i < header->ncmds; i++) {
    if (lc->cmd == LC_SEGMENT_64) {
      auto* seg = reinterpret_cast<const segment_command_64*>(lc);
      if (strncmp(seg->segname, SEG_LINKEDIT, sizeof seg->segname) == 0) linkedit = seg;
      auto* sect = reinterpret_cast<const section_64*>(seg + 1);
      for (uint32_t j = 0; j < seg->nsects; j++, sect++) {
        ordinal++;
        uint32_t type = sect->flags & SECTION_TYPE;
        if (type == S_THREAD_LOCAL_VARIABLES) {
          if (tlv_vars != nullptr) {
            out.error = "the executable has more than one thread-local variables section";
            return out;
          }
          tlv_vars = sect;
          tlv_vars_ordinal = ordinal;
        } else if (type == S_THREAD_LOCAL_REGULAR || type == S_THREAD_LOCAL_ZEROFILL) {
          template_ordinals.push_back(ordinal);
          template_end = std::max<uint64_t>(template_end, sect->addr + sect->size);
        }
      }
    } else if (lc->cmd == LC_SYMTAB) {
      symtab = reinterpret_cast<const symtab_command*>(lc);
    }
    lc = reinterpret_cast<const load_command*>(reinterpret_cast<const char*>(lc) + lc->cmdsize);
  }
  if (tlv_vars == nullptr || template_end == 0) {
    out.error = "the executable has no thread-local variables";
    return out;
  }
  if (symtab == nullptr || linkedit == nullptr || symtab->nsyms == 0) {
    out.error =
        "the node executable has no symbol table (stripped binary); fibers "
        "needs it to find V8's thread-locals";
    return out;
  }

  // The symbol table is mapped with __LINKEDIT.
  const char* linkedit_base =
      reinterpret_cast<const char*>(linkedit->vmaddr + slide - linkedit->fileoff);
  auto* syms = reinterpret_cast<const nlist_64*>(linkedit_base + symtab->symoff);
  const char* strings = linkedit_base + symtab->stroff;
  const uint64_t vars_start = tlv_vars->addr + slide;
  const uint64_t vars_end = vars_start + tlv_vars->size;
  struct Found {
    const char* raw;
    TlvDescriptor* desc;
    char* addr;
  };
  std::vector<Found> found;
  // Every storage chunk of the template has a "<descriptor symbol>$tlv$init"
  // symbol, also chunks whose descriptor the linker dropped (duplicate
  // template instantiations): their addresses are the size boundaries.
  // Descriptor symbol -> template addresses. Duplicate instantiations (Turboshaft's
  // ContextualVariable) leave several chunks with the same name; the descriptor uses
  // the one at its measured offset.
  std::unordered_map<std::string, std::vector<uint64_t>> init_addr;
  std::vector<uint64_t> bounds;
  const std::string kInitSuffix = "$tlv$init";
  for (uint32_t i = 0; i < symtab->nsyms; i++) {
    const nlist_64& s = syms[i];
    if ((s.n_type & N_STAB) != 0 || (s.n_type & N_TYPE) != N_SECT ||
        s.n_un.n_strx >= symtab->strsize) {
      continue;
    }
    if (std::find(template_ordinals.begin(), template_ordinals.end(), s.n_sect) !=
        template_ordinals.end()) {
      std::string name = strings + s.n_un.n_strx;
      if (name.size() > kInitSuffix.size() &&
          name.compare(name.size() - kInitSuffix.size(), kInitSuffix.size(), kInitSuffix) == 0) {
        init_addr[name.substr(0, name.size() - kInitSuffix.size())].push_back(s.n_value);
      }
      bounds.push_back(s.n_value);
      continue;
    }
    if (s.n_sect != tlv_vars_ordinal) continue;
    uint64_t addr = s.n_value + slide;
    // Descriptors are 3 words; a symbol inside one would make Resolve() call its
    // second word.
    if (addr < vars_start || addr >= vars_end || (addr - vars_start) % kTlvStride != 0) {
      out.error = "a thread-local symbol does not point at a descriptor";
      return out;
    }
    auto* desc = reinterpret_cast<TlvDescriptor*>(addr);
    found.push_back({strings + s.n_un.n_strx, desc, Resolve(desc)});
  }
  // Every descriptor must be named: an unnamed one would be neither classified
  // nor reported as unknown (on Linux every STT_TLS symbol is checked).
  if (tlv_vars->size % kTlvStride != 0) {
    out.error = "the thread-local descriptor section is not a whole number of descriptors";
    return out;
  }
  {
    std::vector<TlvDescriptor*> named;
    for (const Found& f : found) named.push_back(f.desc);
    std::sort(named.begin(), named.end());
    named.erase(std::unique(named.begin(), named.end()), named.end());
    if (!found.empty() && named.size() != tlv_vars->size / kTlvStride) {
      out.error =
          "the node executable's symbol table names only some of its thread-local "
          "variables (partly stripped binary); fibers needs all of them";
      return out;
    }
  }
  if (found.empty()) {
    out.error =
        "the node executable's symbol table has no thread-local variables "
        "(stripped binary); fibers needs them";
    return out;
  }

  char* lo = found[0].addr;
  size_t lo_index = 0;
  for (size_t i = 0; i < found.size(); i++) {
    if (found[i].addr < lo) {
      lo = found[i].addr;
      lo_index = i;
    }
  }
  std::sort(bounds.begin(), bounds.end());
  bounds.erase(std::unique(bounds.begin(), bounds.end()), bounds.end());
  if (init_addr.empty()) {
    out.error =
        "the node executable has no local thread-local symbols (stripped binary); "
        "fibers needs them to find V8's thread-locals";
    return out;
  }
  // Template address of the block start: from any variable with one $tlv$init
  // candidate (duplicate names, as Turboshaft's, can't anchor the layout).
  uint64_t lo_template = 0;
  bool anchored = false;
  for (const Found& f : found) {
    auto it = init_addr.find(f.raw);
    if (it != init_addr.end() && it->second.size() == 1) {
      lo_template = it->second[0] - static_cast<uint64_t>(f.addr - lo);
      anchored = true;
      break;
    }
  }
  if (!anchored) {
    out.error = "no uniquely named thread-local to anchor the TLS template";
    return out;
  }
  std::vector<size_t> sizes;
  size_t unique_checked = 0;
  for (const Found& f : found) {
    auto it = init_addr.find(f.raw);
    if (it == init_addr.end()) {
      out.error = std::string("no $tlv$init symbol for the thread-local ") + f.raw;
      return out;
    }
    // The block is laid out like the template.
    uint64_t want = lo_template + static_cast<uint64_t>(f.addr - lo);
    if (std::find(it->second.begin(), it->second.end(), want) == it->second.end()) {
      out.error = std::string("the thread-local ") + f.raw +
                  " is not where the TLS template puts it";
      return out;
    }
    if (it->second.size() == 1) unique_checked++;
    auto next = std::upper_bound(bounds.begin(), bounds.end(), want);
    sizes.push_back((next == bounds.end() ? template_end : *next) - want);
  }
  // The match proves the layout only through variables with one candidate.
  if (unique_checked < found.size() / 2) {
    out.error = "too few uniquely named thread-locals to verify the TLS layout";
    return out;
  }

  g_base_desc = found[lo_index].desc;
  for (size_t fi = 0; fi < found.size(); fi++) {
    const Found& f = found[fi];
    const char* raw = f.raw;
    if (raw[0] == '_') raw++;  // Mach-O C symbol prefix
    TlsVar v;
    v.name = Demangle(raw);
    v.size = sizes[fi];
    v.tp_offset = f.addr - lo;
    bool matched = false;
    for (const Rule& r : kRules) {
      if (Matches(r.name, v.name)) {
        v.cls = r.cls;
        v.role = r.role;
        v.why = r.why;
        matched = true;
        break;
      }
    }
    size_t want = RoleSize(v.role);
    if (want != 0 && v.size >= want) v.size = want;
    bool dup = false;
    for (auto& e : out.vars) {
      if (e.name == v.name && e.tp_offset == v.tp_offset) dup = true;
    }
    if (dup) continue;
    g_named_descs.push_back({f.desc, v.tp_offset});
    if (!matched) out.unknown.push_back(v.name);
    out.vars.push_back(v);
  }
  return out;
}


#else  // Linux (ELF)

bool PRead(int fd, void* buf, size_t len, off_t off) {
  char* p = static_cast<char*>(buf);
  while (len > 0) {
    ssize_t r = pread(fd, p, len, off);
    if (r <= 0) return false;
    p += r;
    len -= r;
    off += r;
  }
  return true;
}

struct TlsModuleInfo {
  bool found = false;
  void* tls_data = nullptr;  // this thread's TLS block of the executable
  size_t memsz = 0, align = 0;
};

int FindMainTls(struct dl_phdr_info* info, size_t, void* data) {
  auto* out = static_cast<TlsModuleInfo*>(data);
  if (info->dlpi_tls_modid != 1) return 0;
  out->found = true;
  out->tls_data = info->dlpi_tls_data;
  for (int i = 0; i < info->dlpi_phnum; i++) {
    if (info->dlpi_phdr[i].p_type == PT_TLS) {
      out->memsz = info->dlpi_phdr[i].p_memsz;
      out->align = info->dlpi_phdr[i].p_align;
    }
  }
  return 1;
}

}  // namespace

TlsLayout DiscoverTls() {
  TlsLayout out;
  TlsModuleInfo mod;
  dl_iterate_phdr(FindMainTls, &mod);
  if (!mod.found || mod.tls_data == nullptr) {
    out.error = "the executable has no TLS block (dl_iterate_phdr modid 1)";
    return out;
  }
  char* tp = ThreadPointer();
  // Cross-check with the x86-64 variant II formula: the executable's block
  // ends at the thread pointer.
  size_t align = mod.align ? mod.align : 1;
  size_t rounded = (mod.memsz + align - 1) / align * align;
  if (static_cast<char*>(mod.tls_data) != tp - rounded) {
    out.error = "the executable's TLS block is not where TLS variant II puts it";
    return out;
  }

  int fd = open("/proc/self/exe", O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    out.error = "cannot open /proc/self/exe";
    return out;
  }
  std::unique_ptr<int, void (*)(int*)> closer(&fd, [](int* f) { close(*f); });
  Elf64_Ehdr eh;
  if (!PRead(fd, &eh, sizeof eh, 0) || memcmp(eh.e_ident, ELFMAG, SELFMAG) != 0 ||
      eh.e_ident[EI_CLASS] != ELFCLASS64 || eh.e_machine != EM_X86_64) {
    out.error = "/proc/self/exe is not an x86-64 ELF64 file";
    return out;
  }
  std::vector<Elf64_Shdr> sh(eh.e_shnum);
  if (!PRead(fd, sh.data(), sizeof(Elf64_Shdr) * eh.e_shnum, eh.e_shoff)) {
    out.error = "cannot read section headers";
    return out;
  }
  const Elf64_Shdr* symtab = nullptr;
  for (auto& s : sh) {
    if (s.sh_type == SHT_SYMTAB) symtab = &s;
  }
  if (symtab == nullptr) {
    out.error =
        "the node executable has no .symtab (stripped binary); fibers "
        "needs it to find V8's thread-locals";
    return out;
  }
  if (symtab->sh_link >= sh.size()) {
    out.error = ".symtab has no string table";
    return out;
  }
  const Elf64_Shdr& strtab = sh[symtab->sh_link];
  std::vector<char> strings(strtab.sh_size);
  if (!PRead(fd, strings.data(), strings.size(), strtab.sh_offset)) {
    out.error = "cannot read .strtab";
    return out;
  }
  strings.push_back('\0');
  size_t count = symtab->sh_size / sizeof(Elf64_Sym);
  // Read in chunks: .symtab of node is ~10-20 MB.
  const size_t kChunk = 65536;
  std::vector<Elf64_Sym> buf(kChunk);
  for (size_t base = 0; base < count; base += kChunk) {
    size_t n = std::min(kChunk, count - base);
    if (!PRead(fd, buf.data(), n * sizeof(Elf64_Sym),
               symtab->sh_offset + base * sizeof(Elf64_Sym))) {
      out.error = "cannot read .symtab";
      return out;
    }
    for (size_t i = 0; i < n; i++) {
      const Elf64_Sym& s = buf[i];
      if (ELF64_ST_TYPE(s.st_info) != STT_TLS || s.st_shndx == SHN_UNDEF) continue;
      if (s.st_name >= strings.size()) continue;
      TlsVar v;
      v.name = Demangle(&strings[s.st_name]);
      v.size = s.st_size;
      v.tp_offset = (static_cast<char*>(mod.tls_data) + s.st_value) - tp;
      bool matched = false;
      for (const Rule& r : kRules) {
        if (Matches(r.name, v.name)) {
          v.cls = r.cls;
          v.role = r.role;
          v.why = r.why;
          matched = true;
          break;
        }
      }
      bool dup = false;
      for (auto& e : out.vars) {
        if (e.name == v.name && e.tp_offset == v.tp_offset) dup = true;
      }
      if (dup) continue;
      if (!matched) out.unknown.push_back(v.name);
      out.vars.push_back(v);
    }
  }
  return out;
}
#endif

// ---------------------------------------------------------------------------
// Swapping and checking (process-wide layout, computed once).
// ---------------------------------------------------------------------------
namespace {

[[noreturn]] void Fatal(const std::string& msg) {
  fprintf(stderr, "fibers: FATAL: %s\n", msg.c_str());
  fflush(stderr);
  abort();
}

bool EnvFlag(const char* name) {
  const char* e = getenv(name);
  return e != nullptr && strcmp(e, "1") == 0;
}

// ---------------------------------------------------------------------------
// Thread-local layout (process-wide, computed once).
// ---------------------------------------------------------------------------
struct SwapSlot {
  intptr_t tp_offset;
  size_t size;
  size_t image_offset;
  TlsRole role;
};
struct CheckSlot {
  intptr_t tp_offset;
  size_t size;
  const char* name;
};

std::vector<SwapSlot> g_swap;
std::vector<CheckSlot> g_must_be_zero;   // checked before every switch
std::vector<CheckSlot> g_enter_managed;  // checked after a full Exit
intptr_t g_current_isolate_offset = 0;
intptr_t g_stack_start_offset = 0;
intptr_t g_thread_id_offset = 0;
uint8_t g_assert_data_initial[8];
bool g_skip_checks = false;  // FIBERS_NO_CHECKS=1 (diagnostics only)
std::string g_layout_report;

bool AllZero(const char* p, size_t n) {
  for (size_t i = 0; i < n; i++)
    if (p[i] != 0) return false;
  return true;
}

// The name of the first non-empty variable, or nullptr.
const char* FirstNonZero(const std::vector<CheckSlot>& slots) {
  char* tp = ThreadPointer();
  for (const CheckSlot& c : slots) {
    if (!AllZero(tp + c.tp_offset, c.size)) return c.name;
  }
  return nullptr;
}

void CheckBeforeSwitchImpl() {
  if (g_skip_checks) return;
  if (const char* bad = FirstNonZero(g_must_be_zero)) {
    Fatal(std::string("thread-local '") + bad +
          "' is not empty at a fiber switch; V8 state that fibers cannot "
          "move between fibers");
  }
}

void CheckAfterExitImpl() {
  if (g_skip_checks) return;
  if (const char* bad = FirstNonZero(g_enter_managed)) {
    Fatal(std::string("thread-local '") + bad +
          "' is still set after the isolate was fully exited");
  }
}

const char* ClassName(TlsClass c) {
  switch (c) {
    case TlsClass::kSwap: return "swap";
    case TlsClass::kEnterManaged: return "enter-managed";
    case TlsClass::kMustBeZero: return "must-be-zero";
    case TlsClass::kLeave: return "leave";
  }
  return "?";
}

// Builds the layout once per process. Returns an error message or "".
std::string SetUpLayout() {
  static std::once_flag once;
  static std::string error;
  std::call_once(once, [] {
    g_skip_checks = EnvFlag("FIBERS_NO_CHECKS");
    TlsLayout layout = DiscoverTls();
    if (!layout.error.empty()) {
      error = layout.error;
      return;
    }
    for (const TlsVar& v : layout.vars) {
      char line[512];
      snprintf(line, sizeof line, "%-14s %+6ld %3zu %s\n", ClassName(v.cls),
               static_cast<long>(v.tp_offset), v.size, v.name.c_str());
      g_layout_report += line;
    }
    if (!layout.unknown.empty() && !EnvFlag("FIBERS_ALLOW_UNKNOWN_TLS")) {
      error = "refusing to load: this node binary has thread-local variables "
              "that fibers does not know: ";
      for (size_t i = 0; i < layout.unknown.size(); i++) {
        if (i) error += ", ";
        error += layout.unknown[i];
      }
      error += ". They must be classified in native/tls.cc (swap / must-be-zero "
               "/ leave) after reading their V8/Node source.";
      return;
    }
    size_t image_off = 0;
    int isolates = 0, tids = 0, stacks = 0, assert_datas = 0;
    for (const TlsVar& v : layout.vars) {
      // Expected sizes, so that a type change in V8 is noticed.
      size_t want = v.role == TlsRole::kThreadId         ? 4
                    : v.role == TlsRole::kStackStart     ? 8
                    : v.role == TlsRole::kAssertData     ? 4
                    : v.role == TlsRole::kCurrentIsolate ? 8
                                                         : 0;
      if (want != 0 && v.size != want) {
        error = "unexpected size of the thread-local " + v.name;
        return;
      }
      if (v.cls != TlsClass::kLeave && v.size > 16) {
        error = "unexpectedly large swapped/checked thread-local " + v.name;
        return;
      }
      if (v.role == TlsRole::kCurrentIsolate) {
        g_current_isolate_offset = v.tp_offset;
        isolates++;
      }
      if (v.role == TlsRole::kThreadId) {
        g_thread_id_offset = v.tp_offset;
        tids++;
      }
      if (v.role == TlsRole::kStackStart) {
        g_stack_start_offset = v.tp_offset;
        stacks++;
      }
      if (v.role == TlsRole::kAssertData) assert_datas++;
      switch (v.cls) {
        case TlsClass::kSwap:
          if (image_off + v.size > kTlsImageSize) {
            error = "too many swapped thread-locals";
            return;
          }
          if (v.role == TlsRole::kAssertData) {
            memcpy(g_assert_data_initial, ThreadPointer() + v.tp_offset, v.size);
          }
          g_swap.push_back({v.tp_offset, v.size, image_off, v.role});
          image_off += (v.size + 7) & ~size_t{7};
          break;
        case TlsClass::kEnterManaged:
          g_enter_managed.push_back({v.tp_offset, v.size, strdup(v.name.c_str())});
          break;
        case TlsClass::kMustBeZero:
          g_must_be_zero.push_back({v.tp_offset, v.size, strdup(v.name.c_str())});
          break;
        case TlsClass::kLeave:
          break;
      }
    }
    if (isolates == 0 || tids == 0 || stacks == 0) {
      error = "g_current_isolate_, thread_id or thread_stack_start not found "
              "in the node executable's .symtab";
      return;
    }
    // The names are those of file-local variables: a second variable with one
    // of them (in another file of V8) would get the same rule, and be
    // swapped and initialised as if it were the first.
    if (isolates > 1 || tids > 1 || stacks > 1 || assert_datas > 1) {
      error = "more than one thread-local named g_current_isolate_, "
              "thread_id, thread_stack_start or "
              "current_per_thread_assert_data in the node executable";
      return;
    }
  });
  return error;
}

// Runs on every JS thread that loads the addon: the computed address of
// g_current_isolate_ must hold the isolate this thread runs, and the
// must-be-zero variables must be zero while JS runs.
std::string SelfCheck(void* isolate) {
#if defined(__APPLE__)
  std::string block = VerifyThreadBlock();
  if (!block.empty()) return "self-check failed: " + block;
#endif
  void* seen;
  memcpy(&seen, ThreadPointer() + g_current_isolate_offset, sizeof seen);
  if (seen != isolate) {
    char m[256];
    snprintf(m, sizeof m,
             "self-check failed: the computed g_current_isolate_ holds %p, "
             "v8::Isolate::GetCurrent() is %p",
             seen, isolate);
    return m;
  }
  if (const char* bad = FirstNonZero(g_must_be_zero)) {
    return std::string("self-check failed: '") + bad +
           "' is not empty while JS runs";
  }
#if defined(_WIN32)
  // Two more variables whose values are known here: V8 gave this thread an id
  // (the Locker held during load needs one), and its cached stack start, once
  // computed, is the top of this thread's stack.
  int32_t thread_id;
  memcpy(&thread_id, ThreadPointer() + g_thread_id_offset, sizeof thread_id);
  if (thread_id <= 0) {
    return "self-check failed: the computed V8 thread id is " + std::to_string(thread_id);
  }
  uintptr_t stack_start;
  memcpy(&stack_start, ThreadPointer() + g_stack_start_offset, sizeof stack_start);
  using GetStackLimits = void(WINAPI*)(PULONG_PTR, PULONG_PTR);
  auto get_limits = reinterpret_cast<GetStackLimits>(reinterpret_cast<void*>(
      GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "GetCurrentThreadStackLimits")));
  ULONG_PTR low = 0, high = 0;
  if (get_limits != nullptr) get_limits(&low, &high);
  if (stack_start != 0 && (stack_start <= low || stack_start > high)) {
    char m[256];
    snprintf(m, sizeof m,
             "self-check failed: the computed V8 stack start %p is not on this thread's stack "
             "(%p-%p)",
             reinterpret_cast<void*>(stack_start), reinterpret_cast<void*>(low),
             reinterpret_cast<void*>(high));
    return m;
  }
#endif
  return "";
}

}  // namespace

std::string InitTls(void* isolate) {
  std::string error = SetUpLayout();
  return error.empty() ? SelfCheck(isolate) : error;
}

const std::string& TlsReport() { return g_layout_report; }

void SaveTls(TlsImage* image) {
  char* tp = ThreadPointer();
  for (const SwapSlot& s : g_swap) memcpy(image->bytes + s.image_offset, tp + s.tp_offset, s.size);
}

void LoadTls(const TlsImage* image) {
  char* tp = ThreadPointer();
  for (const SwapSlot& s : g_swap) memcpy(tp + s.tp_offset, image->bytes + s.image_offset, s.size);
}

void InitTls(TlsImage* image, void* stack_top) {
  for (const SwapSlot& s : g_swap) {
    uint8_t* p = image->bytes + s.image_offset;
    memset(p, 0, s.size);
    if (s.role == TlsRole::kStackStart) memcpy(p, &stack_top, sizeof stack_top);
    if (s.role == TlsRole::kAssertData) memcpy(p, g_assert_data_initial, s.size);
  }
}

void SetTlsStackStart(TlsImage* image, void* stack_top) {
  for (const SwapSlot& s : g_swap) {
    if (s.role == TlsRole::kStackStart) {
      memcpy(image->bytes + s.image_offset, &stack_top, sizeof stack_top);
    }
  }
}

void* ExchangeStackStart(void* stack_start) {
  char* slot = ThreadPointer() + g_stack_start_offset;
  void* previous;
  memcpy(&previous, slot, sizeof previous);
  memcpy(slot, &stack_start, sizeof stack_start);
  return previous;
}

void CheckTlsBeforeSwitch() { CheckBeforeSwitchImpl(); }
void CheckTlsAfterExit() { CheckAfterExitImpl(); }

}  // namespace fibers
