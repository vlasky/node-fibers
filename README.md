# @vlasky/fibers

Fibers for **stock Node.js 24 and 26** on **x64 Linux**, **arm64 macOS** (Apple Silicon) and
**x64 Windows**. Call promise-returning code from a plain
synchronous function: only the calling fiber waits, while the event loop and every other fiber
keep running.

```js
import { Fiber } from "@vlasky/fibers";
import { readFile } from "node:fs/promises";

const readText = Fiber.wrap(readFile); // looks synchronous, doesn't block the thread

function loadConfig(path) {
	// a plain function, no async/await
	return JSON.parse(readText(path, "utf8"));
}

const config = await Fiber.run(() => loadConfig("config.json"));
```

> [!WARNING]
> **Alpha.** Read [Limits](#limits) before using this in production. Prefer `async`/`await`
> wherever you can. Use fibers only where synchronous code, such as code shared between client
> and server, has to call async code.

The native core is derived from [node-fibers](https://github.com/laverdet/node-fibers), which no
longer works on current Node.js. It needs no patched Node: it runs on the official binaries.

This package is a fork of [`@mrwinston/fibers`](https://github.com/mister-winston/node-fibers)
that adds arm64 macOS and x64 Windows, so that Mac and Windows developers can run locally the same
fibers code their servers run on Linux. Changes are offered upstream. The two packages must not be loaded in the same process
(on the same JS thread the second throws `ERR_FIBER_ALREADY_LOADED`): an app and its dependencies
must use one or the other.

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Usage](#usage)
- [API](#api)
- [Where `Fiber.await` throws](#where-fiberawait-throws)
- [Error codes](#error-codes)
- [Limits](#limits)
- [Upgrading Node.js](#upgrading-nodejs)
- [Environment variables](#environment-variables)
- [How it works](#how-it-works)
- [Performance](#performance)
- [Development](#development)
- [License](#license)

## Requirements

- **Node.js 24 or 26.** Prebuilt binaries ship for both. Other versions build from source on
  install, and load only if their thread-local variables are known (see
  [Upgrading Node.js](#upgrading-nodejs)).
- **x64 Linux with glibc 2.34 or later** (Debian 12, Ubuntu 22.04, RHEL 9, Amazon Linux 2023,
  or later), **arm64 macOS 13.5 or later** (tested on macOS 15), or **x64 Windows 10 or later**
  (tested on Windows Server 2022 and 2025). Not Linux on arm64, musl (Alpine), Intel Macs
  (including x64 Node under Rosetta) or Windows on arm64 (x64 Node under emulation is untested).
- **Windows: an official `node.exe` that fibers knows.** `node.exe` has no symbol table, so fibers
  carries a table of the thread-locals of every official x64 build of Node.js 24 and 26 released
  before it, generated from the builds' published debug symbols (PDB) and identified by the
  build's PDB GUID. What is checked is the build's identity: the PDB GUID and age recorded in
  `node.exe` and the size of its TLS template. Any `node.exe` whose identity is not in the table
  refuses to load with `ERR_FIBER_UNSUPPORTED_NODE`: a release newer than this version of fibers
  (see [Upgrading Node.js](#upgrading-nodejs)), a custom build, Electron.
  `FIBERS_ALLOW_UNKNOWN_TLS` can't admit one. A file patched without rebuilding it (for example
  with different header flags) keeps its identity and is not detected. The `node.exe`
  of an official release's zip, 7z or MSI works, and so does an installer that unpacks one
  unchanged (version managers were not checked one by one); the `node.exe` that Meteor 3.5.2
  (Node 24.15.0), 3.6.3 (26.15.0) and 3.6.4 (26.15.1) bundle are official builds. One official
  file is refused: the standalone `win-x64/node.exe` of Node 26.15.0 is a
  different build from the `node.exe` in that release's zip, 7z and MSI, and its PDB was never
  published ([nodejs/build#4591](https://github.com/nodejs/build/issues/4591)); use the zip or the
  MSI of 26.15.0, or another release.
- **Linux and macOS: an unstripped `node` executable.** The addon reads the binary's symbol table. Official
  builds, nvm/fnm/Volta downloads and the `node` that Meteor 3.5 and 3.6 bundle have it. Some
  distribution packages strip it, and the addon then refuses to load with
  `ERR_FIBER_UNSUPPORTED_NODE`. On macOS, `strip -x` gives that error too; a full `strip` also
  removes the exports that every native addon needs, so the process crashes when it loads one.
- **No CET shadow stacks.** A node built with shadow stacks (SHSTK) breaks any stack switching.
  On Windows the official `node.exe` does not opt in to hardware-enforced stack protection (CET
  shadow stacks) or Control Flow Guard, so Windows does not enforce them by default; if a policy
  enforces either on `node.exe`, the addon refuses to load (`ERR_FIBER_UNSUPPORTED_NODE`): it is not
  tested with them.

## Install

```sh
npm install @vlasky/fibers
# or: pnpm add @vlasky/fibers / yarn add @vlasky/fibers / meteor npm install @vlasky/fibers
```

On Node 24 and 26 the install uses the prebuilt binary and compiles nothing, on Linux, macOS and
Windows. On other versions it compiles with node-gyp, which needs `g++`, `make` and `python3` on
Linux, Xcode's command line tools on macOS (`xcode-select --install`), and Python and Visual
Studio's Build Tools with the "Desktop development with C++" workload on Windows. On Windows the
install builds nothing for a `node.exe` that fibers does not know (see
[Requirements](#requirements)): no binary could load there. An explicit `npm rebuild` or
`pnpm rebuild` then fails; under Yarn, which sets nothing that tells a rebuild from an install,
it succeeds without building.

The build runs from the package's install script. pnpm 10 and Yarn 4 skip dependencies' install
scripts until you allow them, which matters only on Node versions without a prebuilt binary:
allow it with `pnpm approve-builds` (or `onlyBuiltDependencies` / `strictDepBuilds` settings), or
in Yarn with `dependenciesMeta: { "@vlasky/fibers": { built: true } }`.

On macOS and Windows a failed build does not fail the install: many apps run fibers only in
production on Linux, and their developers' machines need not have a compiler. The install prints
a warning, and
importing the package throws `ERR_FIBER_NOT_BUILT` until it is built (`npm rebuild
@vlasky/fibers`).

Fibers only works on x64 Linux, arm64 macOS and x64 Windows, but the package installs on every
platform. This
lets an app that also runs elsewhere list it as a dependency. On any other platform the install
succeeds without building anything, and the package does not work there: importing it throws
`ERR_FIBER_UNSUPPORTED_PLATFORM`.

The package is CommonJS with an ES module entry that re-exports it, so `import` and `require`
load the same copy. Only one copy may be loaded per process; a second copy loaded on the same JS
thread throws `ERR_FIBER_ALREADY_LOADED`. That includes `@mrwinston/fibers`, the package this one
is forked from (check with `npm ls @vlasky/fibers @mrwinston/fibers`).

## Usage

### Run synchronous code in a fiber

`Fiber.run(fn)` starts a fiber and returns a promise of `fn`'s result. Inside the fiber,
`Fiber.await(promise)` suspends only that fiber until the promise settles. It returns the value
or throws the rejection:

```js
const user = await Fiber.run(() => {
	const response = Fiber.await(fetch("https://example.com/user/1"));
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return Fiber.await(response.json());
});
```

`fn` must be a plain function. If it returns a promise (an `async` function, for example), the
promise from `Fiber.run` rejects with `ERR_FIBER_RUN_RETURNED_PROMISE`.

### Wrap async APIs once, call them synchronously

`Fiber.wrap(fn)` turns a promise-returning function into one that suspends the calling fiber.
This is the usual way to give shared synchronous code a server-side implementation:

```js
// shared code: written synchronously, runs as-is on the client
function priceFor(Products, id) {
	const product = Products.findOne({ _id: id });
	return product.price * 1.21;
}

// server: the same interface, backed by the async MongoDB driver
const Products = {
	findOne: Fiber.wrap((query) => collection.findOne(query)),
};

app.get("/price/:id", async (req, res) => {
	res.json(await Fiber.run(() => priceFor(Products, req.params.id)));
});
```

A wrapped function keeps `this`. Called outside a fiber, or anywhere `Fiber.await` would throw,
it throws **before** calling `fn`, so the work never starts unawaited.

### Concurrency

Each fiber suspends on its own, so many requests can wait at once on one thread:

```js
const results = await Promise.all(ids.map((id) => Fiber.run(() => priceFor(Products, id))));
```

A fiber can start other fibers (`Fiber.run` inside a fiber), and await them with
`Fiber.await(Fiber.run(...))`.

### AsyncLocalStorage, workers and custom promises

- Each fiber has its own AsyncLocalStorage context. A fiber starts in the context of its
  `Fiber.run` caller and keeps it across awaits.
- Works in worker threads. Each thread has its own fibers, pool, pool size and refused-await
  handler. A new worker starts with the pool size of the thread that created it. The stack size
  is one setting for the whole process.
- `Fiber.run` and `Fiber.await` use the engine's `Promise`, even when the global `Promise` was
  replaced (bluebird and similar).

### Modules with top-level await

When `require()` runs in a fiber, the module's top level may use `Fiber.await`. While it is
suspended there, `require()` of that module (or of a module still requiring it) from another
fiber or the root throws `ERR_FIBER_REQUIRE_IN_PROGRESS`, instead of returning half-initialized
exports. Require shared modules before the fibers that use them start. `import` is not affected:
it evaluates modules outside fibers.

## API

All functions are static methods of `Fiber`. TypeScript types are included.

### `Fiber.run<T>(fn: () => T): Promise<T>`

Runs `fn` in a new fiber. `fn` runs synchronously up to its first `Fiber.await`. The promise
resolves with `fn`'s return value or rejects with what it throws. Rejects with
`ERR_FIBER_RUN_RETURNED_PROMISE` if `fn` returns a promise. Rejects with a `RangeError` with
code `ERR_FIBER_STACK_ALLOC` if no stack can be mapped.

### `Fiber.await<T>(value: T | PromiseLike<T>): T`

Inside a fiber: suspends the fiber until `value` (a promise, thenable or plain value) settles,
then returns its value or throws its rejection. Outside a fiber
(`ERR_FIBER_AWAIT_OUTSIDE_FIBER`), and in the places listed under
[Where `Fiber.await` throws](#where-fiberawait-throws), it throws without suspending.

### `Fiber.wrap<A, R>(fn: (...args: A) => R | PromiseLike<R>): (...args: A) => R`

Returns a synchronous version of `fn` for use inside fibers. It is equivalent to
`(...args) => Fiber.await(fn(...args))`, but it checks first whether it may suspend, and throws
before calling `fn` if not.

### `Fiber.inFiber(): boolean`

Whether the caller is running inside a fiber.

### `Fiber.stats(): FiberStats`

Counters for the current JS thread:

| field           | meaning                                                                      |
| --------------- | ---------------------------------------------------------------------------- |
| `live`          | fibers started and not finished                                              |
| `fibersCreated` | fibers created so far (finished ones are reused)                             |
| `pooled`        | finished fibers that kept their stack memory, ready for reuse                |
| `released`      | finished fibers whose stack memory was released (beyond the pool size)       |
| `poolSize`      | the current pool size (see `setPoolSize`)                                    |
| `stackSize`     | the fiber stack size in bytes, the same in every thread (see `setStackSize`) |
| `switches`      | switches between fibers since the addon loaded                               |

### `Fiber.setStackSize(bytes: number): void`

Sets the stack size of fibers created afterwards. Default and minimum: 2 MiB; maximum: 1 GiB.
JS gets all but 1 MiB, which is kept for C++ frames, so by default a fiber can recurse about as
deep as the main thread. A runaway recursion uses that much memory before its `RangeError`.
Node's `--stack-size` does not apply to fibers. Call it before the first `Fiber.run` in the
process; afterwards it throws `ERR_FIBER_STACK_SIZE_LOCKED`.

### `Fiber.setPoolSize(count: number): void`

How many finished fibers keep their stack memory for fast reuse. Default: 120. Finished fibers
beyond that release their stack's pages back to the OS (on Windows, the whole stack). Set per JS thread; a worker starts with
the value of the thread that created it.

### `Fiber.setRefusedAwaitHandler(handler?: (reason, refusal) => unknown): void`

When `Fiber.await` throws instead of suspending, nobody waits for its promise. If that promise
later rejects, `handler(reason, refusal)` receives the rejection and the error the refused await
threw, for example to log both. By default (or with `undefined`) the rejection is ignored, so it
can't crash the process as an unhandled rejection. The same goes for a promise that `fn` returns
to `Fiber.run` (`ERR_FIBER_RUN_RETURNED_PROMISE`): nobody waits for it either, and if it rejects
the handler gets that rejection, with an `ERR_FIBER_RUN_RETURNED_PROMISE` error as `refusal`.
Whatever the handler throws does become an unhandled rejection. Set per JS thread.

```js
Fiber.setRefusedAwaitHandler((reason, refusal) => {
	logger.warn({ reason, refusal }, "rejected promise of a refused Fiber.await");
});
```

## Where `Fiber.await` throws

Besides outside a fiber, `Fiber.await` (and every `Fiber.wrap`'d function) throws instead of
suspending in places where suspending would corrupt state shared with other fibers:

| where                                                                                                                                      | `code`                                |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| inside an `AsyncResource` scope the fiber entered itself (`runInAsyncScope`, `bind`, `EventEmitterAsyncResource`)                         | `ERR_FIBER_AWAIT_IN_ASYNC_SCOPE`      |
| inside JS run by the inspector (`Session#post("Runtime.evaluate")`, the DevTools console)                                                  | `ERR_FIBER_AWAIT_IN_MICROTASKS_SCOPE` |
| inside code that `vm` evaluates (`vm.runIn*Context`, `vm.Script#runIn*Context`, `vm.SourceTextModule#evaluate`)                            | `ERR_FIBER_AWAIT_IN_VM`               |

What still works with vm: awaiting before or after the vm call, and in a fiber that the vm code
starts itself (`Fiber.run` inside the vm code), which has its own stack.

<details>
<summary>How the vm check works, and what it doesn't cover</summary>

Loading the package wraps `vm.Script.prototype.runInContext` and `.runInThisContext` (every
`vm.runIn*` goes through them) and `vm.Module.prototype.evaluate` (with
`--experimental-vm-modules`). The wrappers count evaluations in progress on the current fiber,
and `Fiber.await` compares the count with 0, at no measurable cost.

Not covered:

- references to those methods taken before the package was loaded;
- functions that belong to a vm context but are called outside a vm evaluation (from
  `vm.compileFunction`, or created by vm code and called later). These run as plain calls of
  the fiber.

Why vm is refused: a vm call is a synchronous step of its caller. With `timeout` or
`breakOnSigint`, Node's watchdog terminates whatever JS runs when it fires, and a fiber
suspended inside past the timeout aborted the process.

</details>

## Error codes

Errors from this package carry a `code` and a stack trace that starts at your call of
`Fiber.run`, `Fiber.await`, a `Fiber.wrap`'d function or `Fiber.set*`. The exceptions are
`ERR_FIBER_RUN_RETURNED_PROMISE` when `fn` returns a promise only after it first suspended (that
error shows the async callers of `Fiber.run`), and the load-time codes, which are thrown by the
`import` or `require` of the package.

| code                                  | thrown by                         | meaning                                                                      |
| ------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------- |
| `ERR_FIBER_RUN_RETURNED_PROMISE`      | `Fiber.run` (rejection)           | `fn` returned a promise; pass a synchronous function                         |
| `ERR_FIBER_AWAIT_IN_ASYNC_SCOPE`      | `Fiber.await`, wrapped functions  | see [Where `Fiber.await` throws](#where-fiberawait-throws)                   |
| `ERR_FIBER_AWAIT_IN_MICROTASKS_SCOPE` | `Fiber.await`, wrapped functions  | same                                                                         |
| `ERR_FIBER_AWAIT_IN_VM`               | `Fiber.await`, wrapped functions  | same                                                                         |
| `ERR_FIBER_REQUIRE_IN_PROGRESS`       | `require()`                       | another fiber is still evaluating that module (see [Modules with top-level await](#modules-with-top-level-await)) |
| `ERR_FIBER_AWAIT_OUTSIDE_FIBER`       | `Fiber.await`, wrapped functions  | called outside `Fiber.run`                                                   |
| `ERR_FIBER_STACK_SIZE_LOCKED`         | `Fiber.setStackSize`              | called after the first `Fiber.run` in the process                            |
| `ERR_FIBER_STACK_ALLOC`               | `Fiber.run` (`RangeError`)        | no memory could be mapped for a fiber stack (Windows: or the thread could not become a fiber) |
| `ERR_FIBER_ALREADY_LOADED`            | `import` / `require`              | another copy of the package is already loaded in this process                |
| `ERR_FIBER_UNSUPPORTED_PLATFORM`      | `import` / `require`              | not x64 Linux, arm64 macOS or x64 Windows                                    |
| `ERR_FIBER_NOT_BUILT`                 | `import` / `require`              | no native binary: no prebuilt one for this Node, and the install's build failed (see [Install](#install)) |
| `ERR_FIBER_UNSUPPORTED_NODE`          | `import` / `require`              | this `node` binary can't be used: stripped, unknown thread-locals, an unexpected layout, or (Windows) a `node.exe` build fibers does not know; the message says which |

Errors for invalid arguments (`TypeError`, `RangeError`) have no code.

## Limits

- **A fiber always runs to completion.** It can't be cancelled or restarted. A fiber that awaits
  a promise that never settles stays suspended until its thread ends, with its stack and
  everything it references; the garbage collector can't free it.
- **Memory per fiber.** Each live fiber reserves 2 MiB of virtual memory and 2 memory mappings.
  On Linux, with the default `vm.max_map_count` (65530), about 30,000 fibers can be suspended at
  once. macOS has no such limit: over 100,000 suspended fibers were tested. There is no
  concurrency cap; beyond that, `Fiber.run` rejects with a `RangeError`. Windows has no mapping
  limit, but no overcommit either: the stack pages a suspended fiber has used count against the
  system's commit limit (a new fiber commits 16 KiB, and its stack grows as it is used).
- **Linux and macOS: stacks keep their address.** Beyond `poolSize`, finished fibers release
  their memory (RSS and commit charge go back), but their address range and mappings stay until
  the thread ends, so the mapping count stays at its peak. About 15 KB per peak-concurrent fiber
  also stays inside V8. Stacks are kept because V8 stores per-thread data, including the stack
  limit, for each fiber; moving a stack would require discarding that data, which breaks the CPU
  profiler. On Windows a released fiber's stack is freed completely (address range and
  fiber-local storage too), and a fiber reusing it gets a new stack; V8's per-thread data stays,
  and its stack limit is replaced before the fiber runs any JS.
- **Windows: fiber-local storage is per fiber.** Each fiber is a Windows fiber, and Windows keeps
  fiber-local storage (`FlsAlloc`) per fiber, while thread-local storage (`thread_local`,
  `TlsAlloc`) stays per thread. Native addons that keep per-thread state in fiber-local storage
  see a separate copy in each fiber, and the C runtime keeps some per-thread data (`errno`,
  `strtok` state) there, allocated once per fiber that uses it and freed with the fiber's stack.
  The thread becomes a fiber at its first `Fiber.run` and is converted back when its environment
  shuts down; a thread that something else already converted refuses to load the addon.
- **Process exit.** Suspended fibers end without running their `finally` blocks.
- **CPU profiles** don't include samples taken while a fiber runs.
- **Wasm code memory is not reclaimed.** The addon turns on `--no-wasm-code-gc`, because V8
  aborts once `fetch()` (which uses wasm) runs while fibers are suspended. See
  `FIBERS_WASM_CODE_GC` below.
- **No JSPI.** Loading the package removes `WebAssembly.promising` and `WebAssembly.Suspending`
  (JavaScript Promise Integration), so code that checks for them does what it does on an engine
  without JSPI. Other WebAssembly keeps working. During a garbage collection V8 scans the stacks
  of JSPI once for every suspended fiber, which moves the objects on them more than once and
  crashes the process. `vm` contexts lose the two functions too, before code first runs in them.
  This includes contexts made before the package was loaded: such a context loses them the first
  time it is passed to `vm.runInContext` (or `Script#runInContext`), to `vm.compileFunction` as
  `parsingContext`, or as the `context` of a new `vm.SourceTextModule` or `vm.SyntheticModule`
  (or a module of it is evaluated). Not covered: references to the functions taken before the
  package was loaded, and a context made before loading that is used after loading only from
  outside vm: by calling functions its code created before loading, or through its global object
  (a context made with `vm.constants.DONT_CONTEXTIFY`).
- **C++ state across a suspending callback.** When C++ calls JS that suspends (a `toJSON` or
  getter that awaits, for example), other fibers run while that C++ frame waits. Suspending
  inside `JSON.stringify`, `JSON.parse` revivers, `v8.serialize`, `structuredClone`, proxy traps
  and `require(esm)` is tested with many fibers at once. While one fiber is suspended inside
  `Error.prepareStackTrace`, other fibers get the default stack format.
- **Very large worker stacks.** In a worker created with `resourceLimits.stackSizeMb` above 4096
  (macOS) or 65536 (Linux), a garbage collection or a throw deeper than that, after a fiber has
  run in the worker, aborts the process (`Check failed: IsOnCentralStack()`) instead of throwing a
  `RangeError`. Windows has no such limit: the size is derived from each thread's own stack. A
  stack too low in the address space for V8's check (within that size of address 0) makes
  `Fiber.run` reject with `ERR_FIBER_STACK_ALLOC` instead.
- **macOS: thread-local sizes.** Mach-O symbols carry no sizes, so on macOS the addon can't
  notice that a new V8 widened one of the thread-locals it swaps (Linux refuses to load then).
  This is one more reason to test a Node.js upgrade (see below).

## Upgrading Node.js

The addon swaps V8's internal thread-local variables per fiber, and checks at load time that it
knows every thread-local of the running `node` binary. A new Node.js version can add some. The
addon then **refuses to load**, on purpose, with `ERR_FIBER_UNSUPPORTED_NODE` and a message
such as:

```
refusing to load: this node binary has thread-local variables that fibers does not know: ...
```

It needs a new release of this package that classifies them; test a Node.js upgrade before
deploying it.

On Windows every new Node.js release, even a patch release without new thread-locals, needs a
release of this package whose table includes its `node.exe` (see
[Requirements](#requirements)); until then the addon refuses to load with a message that says
the build is unknown. A daily job generates the table entries of new official releases from
their published PDBs, tests them, and proposes the update for review; expect a lag of a few days
after a Node.js release, longer if the release adds a thread-local. Keep Windows machines on a
Node.js version this package lists (`native/win-tls/` in the package) until it is updated. `node -e "import('@vlasky/fibers').then(m => console.log(m.Fiber._tlsLayout()))"`
prints how the running binary's thread-locals are handled.

## Environment variables

| variable                     | effect                                                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `FIBERS_WASM_CODE_GC=1`      | Keeps V8's wasm code GC on. Reclaims wasm code memory, but `fetch()` while fibers are suspended then aborts the process. |
| `FIBERS_ALLOW_UNKNOWN_TLS=1` | Loads despite unknown thread-locals. For diagnosis only; never in production.                                          |
| `FIBERS_NO_CHECKS=1`         | Skips the safety checks done at every switch.                                                                          |
| `FIBERS_TEST_FAIL`           | Windows, tests only: `convert` or `create:N` makes converting the thread to a fiber, or the N-th fiber creation, fail. |

## How it works

Every fiber runs on the JS thread's own OS thread, on its own stack (from
[libcoro](http://software.schmorp.de/pkg/libcoro.html), as in node-fibers; on Windows a Windows
fiber, `CreateFiberEx` / `SwitchToFiber`, which keeps the thread's stack bounds in step). Switching fibers
releases V8 with `v8::Unlocker` and re-acquires it with `v8::Locker`, so V8 treats each fiber as
a separate thread.

V8 keeps the identity of the current thread (its thread id, stack start and a few scope
variables) in C++ `thread_local` variables, which no API reaches. The addon finds every
thread-local of the `node` executable through its symbol table, classifies each one by name,
and saves and restores the per-fiber ones at every switch. On Linux it reads the ELF symbol
table, and a variable's address is a fixed offset from the thread pointer. On macOS it reads the
main image's Mach-O symbol table in memory; addresses come from each variable's TLV descriptor
(dyld's per-thread block) and sizes from the template symbols (`$tlv$init`), since Mach-O symbols
carry none. On Windows `node.exe` has no symbol table: the names, offsets and sizes come from a
table compiled into the addon (`native/win_tls_table.h`), generated from the official builds'
PDBs by `scripts/win-tls-from-pdb.mjs` and keyed by the PDB GUID and age in `node.exe`, checked
against the size of its TLS template; addresses are offsets in `node.exe`'s TLS block, the same
for every fiber of a thread. Either way, loading is refused if a variable is unknown or the
layout is unexpected:

| class                   | variables                                                                                                                         | at a switch                          |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| swap                    | V8 `thread_id`, `thread_stack_start`, assert-scope bits, wasm code-ref scope, Node's `is_in_uncaught_exception` / `is_retrieving_js_stacktrace` | saved and restored per fiber         |
| set by `Isolate::Enter` | `g_current_isolate_`, per-isolate thread data, marking barrier, local heap                                                        | must be empty after a full exit      |
| must be zero            | compiler, wasm trap handler, layout-change and `dlopen` scopes                                                                    | checked                              |
| leave                   | OS-thread caches, certificate store, library state                                                                                | untouched (same OS thread)           |

Other details:

- Finished fibers are reused, never deleted. Each keeps the V8 thread id it got first, because
  V8 hands ids out from a process-wide counter and aborts after 2^31.
- Each fiber's JS stack limit comes from its own stack, not from `--stack-size`.
- AsyncLocalStorage's context is saved per fiber, and `TerminateExecution` inside a fiber is
  passed on to its caller. Suspended fibers are ended when the environment shuts down.

| file                      | contents                                                                         |
| ------------------------- | -------------------------------------------------------------------------------- |
| `native/libcoro/`         | libcoro, as vendored by node-fibers: stack allocation, the x86-64 switch and an arm64 switch for macOS |
| `native/coroutine.{h,cc}` | coroutines on libcoro stacks: pool, `transfer`, `finish`                         |
| `native/fibers.cc`        | the native core: `start`, `suspend`, `resume`, Node/V8 integration               |
| `native/tls.{h,cc}`       | finds, checks and swaps V8's thread-locals; cites the V8 source behind each rule |
| `native/win-tls/`         | the thread-local layout of each official Windows `node.exe`, from its PDB        |
| `native/win_tls_table.h`  | generated from `native/win-tls/` (`scripts/win-tls-table.mjs`)                   |
| `src/`                    | the `Fiber` API on top of the native core, and the vm/JSPI/`require` guards      |

## Performance

Measured upstream on x64 Linux, Node 26.13.1, 16 CPUs (results vary ±20% between runs; the
benchmark script is not part of this repository):

|                                                           | fibers            | async/await   |
| --------------------------------------------------------- | ----------------- | ------------- |
| `Fiber.await` of a resolved value                         | 1.05–1.14 µs      | 0.04 µs       |
| `Fiber.run(() => 1)`                                      | 1.5 µs            | 0.1–0.2 µs    |
| 1024 fibers awaiting `setImmediate`, per await            | 2.7–2.9 µs        | 0.3–0.5 µs    |
| 500 workers (CPU + 1 ms timer + `setImmediate`), 2 s      | 76–87k ops/s      | 95–120k ops/s |
| same: event-loop lag p99 / 5 ms ping delay p95            | 8–10 / 6.6–7.8 ms | 5–8 / 3–7 ms  |

The cost of a switch does not grow with the number of suspended fibers.

## Development

Needs pnpm, and `g++`, `make` and `python3` on Linux, Xcode's command line tools on macOS, or
Python and Visual Studio's Build Tools (Desktop development with C++) on Windows.

```sh
pnpm install
pnpm run build                    # typecheck, dist/ (tsdown), build/Release/fibers.node
pnpm run prebuilds                # prebuilds/<platform>-<arch>/node-{137,147}/ for Node 24 and 26 (via fnm)
pnpm test                         # the test suite (needs pnpm run build first)
pnpm run test:stress              # the suite under 3 GC/JIT stress settings, as on release tags
```

The tests are in `test/`. Each `<subject>.test.mjs` runs with `node --test` and imports
`helpers.mjs`, which fails the file if the build is older than its sources and checks after
every test that no fiber is left live and nothing the test registered with `track()` leaked.
Plain `node:assert` assertions check what this README promises; `observed.*` assertions check
details it doesn't (message text, exact counters), and say so when they fail. Anything that
needs its own Node flags, stack size, resource limit or environment variable, or that may crash
or exit, runs in a child process: `runChild("fixture-<subject>.mjs", { caseName, flags, env })`
starts `test/fixture-<subject>.mjs`, which sends its results back with `report()`.
The install-from-source test runs on Windows, or elsewhere with `FIBERS_TEST_SOURCE_BUILD=1`.
`readme.test.mjs` checks that every error code in the source is in this README and tested, and
that every API heading has a test.

CI (GitHub Actions, `.github/workflows/ci.yml`) runs the suite on Node 24 and 26 on x64 Linux, x64
Windows and arm64 macOS for every push and pull request, and the stress pass on `v*` tags. Windows
uses the newest Node 24 and 26 releases in the thread-local table, not the newest releases (a
release not in the table would fail every run). On `v*` tags the Windows prebuilt binary of each
ABI is also loaded by every `node.exe` of its major in the table, one after another in one job per
ABI, each running `scripts/fiber-workout.cjs`; the full suite and the stress pass run with the
newest 24.x and 26.x and with the newest release of each distinct thread-local layout; and the
packed tarball is installed and tested from the installed package. GitHub's hosted
macOS runners are often unavailable, so on branches and pull requests macOS is a separate,
best-effort check (`.github/workflows/macos.yml`), and on `v*` tags the macOS jobs run on a
maintainer's self-hosted Mac (label `fibers-release`), which pull requests never reach. It builds the
prebuilt binaries on Ubuntu 22.04, macOS and Windows Server 2022, and `scripts/check-prebuilds.mjs`
fails the run if they need a newer glibc, libstdc++, macOS or Windows than
[Requirements](#requirements) names, or (Windows) import anything beyond `kernel32.dll` and the
delay-loaded `node.exe`.

The Windows table: `scripts/win-tls-from-pdb.mjs --version vX.Y.Z` downloads a release's zip,
`node_pdb.zip` (or `node_pdb.7z`) and standalone `node.exe`, checks each against the release's
`SHASUMS256.txt` (and, with `--keyring`, that file's signature against the Node.js release keys,
as CI does), and writes `native/win-tls/vX.Y.Z.json`; it needs `llvm-pdbutil`, and stops on
anything it can't account for (unparsed output, an unresolvable size, bytes of the TLS template
that no record names and no reviewed rule explains). `scripts/win-tls-table.mjs` then regenerates
`native/win_tls_table.h`. `.github/workflows/win-tls.yml` regenerates every committed entry when
the generator or the data change (CI compares, never overwrites), and runs the daily update: new
releases are generated, tested on Windows and proposed as a pull request from the branch
`win-tls/update`; a failure opens an issue with the logs. Pushing a
`v*` tag that matches `package.json`'s version stages the release on npm through trusted
publishing, with provenance; it becomes public once a maintainer approves it
(`npm stage approve`).

## License

MIT; see [LICENSE](LICENSE). This package is a fork of
[`@mrwinston/fibers`](https://github.com/mister-winston/node-fibers) (MIT), which adds the
promise-based API and the thread-local handling for current Node.js. The native code is derived from
[node-fibers](https://github.com/laverdet/node-fibers) (MIT, Copyright 2011 Marcel Laverdet).
`native/libcoro/` is libcoro by Marc Alexander Lehmann, under the BSD 2-clause license or GPL 2+ (see
`native/libcoro/LICENSE`).
