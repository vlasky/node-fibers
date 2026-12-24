{
  'targets': [{
    'target_name': 'fibers',
    'sources': ['native/fibers.cc', 'native/coroutine.cc', 'native/tls.cc', 'native/libcoro/coro.c'],
    # libcoro's hand-written x86-64 switch, and a 64 KiB guard region under every stack
    # (node-fibers: one page).
    'defines': ['CORO_ASM', 'CORO_GUARDPAGES=16'],
    'conditions': [
      ['not ((OS == "linux" and target_arch == "x64") or (OS == "mac" and target_arch == "arm64") or (OS == "win" and target_arch == "x64"))',
        {'type': 'none', 'sources': []}],
      # Windows x64: Windows fibers (CreateFiberEx / SwitchToFiber) instead of libcoro.
      ['OS == "win"', {
        'sources!': ['native/libcoro/coro.c'],
        'defines!': ['CORO_ASM', 'CORO_GUARDPAGES=16'],
        'defines': ['_CRT_SECURE_NO_WARNINGS', '_CRT_NONSTDC_NO_DEPRECATE'],
        'msvs_settings': {
          'VCCLCompilerTool': {
            'AdditionalOptions': ['/std:c++20', '/W3'],
            # Node's common.gypi passes its own PGO profile to addons when node was built with
            # one (enable_pgo_use, e.g. Node 24.24.0): a clang flag that cl ignores, unquoted, so
            # a build directory with spaces in its path splits it into source file names.
            'AdditionalOptions!': ['-fprofile-use=$(SolutionDir)node.profdata'],
          },
          'VCLinkerTool': {
            'AdditionalOptions!': ['-fprofile-use=$(SolutionDir)node.profdata'],
          },
        },
      }],
      # macOS arm64: 16 KiB pages, so 4 guard pages keep the 64 KiB guard region.
      ['OS == "mac" and target_arch == "arm64"', {
        'defines!': ['CORO_GUARDPAGES=16'],
        'defines': ['CORO_GUARDPAGES=4'],
        'xcode_settings': {
          'OTHER_CFLAGS': ['-fstack-protector-strong'],
          # Replaces OTHER_CFLAGS for C++ files, so the protector flag is repeated.
          'OTHER_CPLUSPLUSFLAGS': ['-fstack-protector-strong', '-Wall', '-Wno-unused-parameter',
                                   '-Wno-cast-function-type'],
        },
      }],
    ],
    # -fcf-protection=none: a compiler that turns CET on by default (Ubuntu's does) would mark the
    # addon as fit for shadow stacks, which switching stacks by hand is not. Without the mark,
    # glibc switches shadow stacks off when it loads the addon, or refuses to load it.
    'cflags': ['-fstack-protector-strong', '-fcf-protection=none'],
    'cflags_c': ['-std=gnu11', '-O2'],
    'cflags_cc': ['-O2', '-Wall', '-Wno-unused-parameter', '-Wno-cast-function-type', '-std=gnu++20'],
    'ldflags': ['-Wl,-z,relro,-z,now', '-Wl,-z,noexecstack'],
  }],
}
