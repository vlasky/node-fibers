// Loads the native core (see native/), once per process.

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join as joinPath } from "node:path";
import { codedError } from "./errors.ts";
import type { FiberStats } from "./types.ts";
import { unknownWindowsBuild } from "./windows-build.ts";

/**
 * `true`: the environment is shutting down and the native core has asked V8 to terminate this
 * fiber. The caller must not go on (see waitForTermination in index.ts).
 */
export type FiberEnding = true | undefined;

export interface Binding {
	/** Runs `fn` in a new fiber now, until it suspends or ends. */
	start(fn: () => void): void;
	/**
	 * Calls `register(id, generation)` and suspends the current fiber until
	 * `resume(id, generation)` is called. Returns `true` when it did not wait because the fiber
	 * is being ended (see `FiberEnding`).
	 */
	suspend(register: (id: number, generation: number) => void): FiberEnding;
	/** Continues the fiber at the suspend() that got these numbers (once). */
	resume(id: number, generation: number): void;
	/**
	 * Throws what suspend() would throw where suspending is refused; nothing outside a fiber.
	 * Returns `true` when the fiber is being ended (see `FiberEnding`).
	 */
	checkSuspend(): FiberEnding;
	inFiber(): boolean;
	setStackSize(bytes: number): void;
	setPoolSize(count: number): void;
	stats(): FiberStats;
	tlsLayout(): string;
}

// One copy per process: two copies would each swap V8's thread-locals and guard
// AsyncLocalStorage on their own.
const loadedKey = Symbol.for("fibers.loaded");
const loadedFrom = (globalThis as Record<symbol, unknown>)[loadedKey];

if (loadedFrom !== undefined) {
	throw codedError(
		new Error(
			`fibers is already loaded from ${String(loadedFrom)}; a second copy ` +
				`(${import.meta.filename}) in the same process is not supported. Make sure only one ` +
				"copy is installed (npm ls @vlasky/fibers @mrwinston/fibers).",
		),
		"ERR_FIBER_ALREADY_LOADED",
	);
}

// glibc only on Linux (not musl, e.g. Alpine): the prebuilt binaries and the thread-local layout
// assume it.
const musl =
	process.platform === "linux" &&
	!(process.report.getReport() as { header?: { glibcVersionRuntime?: string } })
		.header?.glibcVersionRuntime;
const supported =
	(process.platform === "linux" && process.arch === "x64" && !musl) ||
	(process.platform === "darwin" && process.arch === "arm64") ||
	(process.platform === "win32" && process.arch === "x64");

if (!supported) {
	throw codedError(
		new Error(
			`fibers supports x64 Linux (glibc), arm64 macOS and x64 Windows only (this is ${process.platform}-${process.arch}${musl ? " with musl" : ""})`,
		),
		"ERR_FIBER_UNSUPPORTED_PLATFORM",
	);
}

const prebuilt = joinPath(
	import.meta.dirname,
	"..",
	"prebuilds",
	`${process.platform}-${process.arch}`,
	`node-${process.versions.modules}`,
	"fibers.node",
);

const built = joinPath(
	import.meta.dirname,
	"..",
	"build",
	"Release",
	"fibers.node",
);

if (
	process.platform === "win32" &&
	!existsSync(prebuilt) &&
	!existsSync(built)
) {
	// Nothing was built because no binary could load with this node.exe (scripts/install.mjs).
	const why = unknownWindowsBuild(
		joinPath(import.meta.dirname, "..", "native", "win_tls_table.h"),
	);
	if (why !== undefined) {
		throw codedError(
			new Error(
				`fibers: ${why}. A newer Node release needs a newer fibers; custom builds are not supported.`,
			),
			"ERR_FIBER_UNSUPPORTED_NODE",
		);
	}
}

if (!existsSync(prebuilt) && !existsSync(built)) {
	// No prebuilt binary for this Node, and none built: the install's build failed (on macOS and
	// Windows the install still succeeds then, see scripts/install.mjs), the install script did not run
	// (pnpm and Yarn skip unapproved build scripts, --ignore-scripts), or Node changed since.
	throw codedError(
		new Error(
			`fibers has no native binary for ${process.platform}-${process.arch}, Node ` +
				`${process.version} (ABI ${process.versions.modules}): there is no prebuilt one for ` +
				"this Node version, and none was built (the install script failed, was skipped, or " +
				"ran under another Node version). Build it with npm rebuild @vlasky/fibers (Meteor: " +
				"meteor npm rebuild @vlasky/fibers; pnpm: pnpm approve-builds, then pnpm rebuild; " +
				"Yarn: dependenciesMeta built: true). It " +
				"needs a C++ toolchain: on macOS xcode-select --install, on Linux g++, make, " +
				"python3, on Windows Python and Visual Studio Build Tools with the Desktop " +
				"development with C++ workload.",
		),
		"ERR_FIBER_NOT_BUILT",
	);
}

export const binding: Binding = createRequire(import.meta.url)(
	existsSync(prebuilt) ? prebuilt : built,
);

Object.defineProperty(globalThis, loadedKey, { value: import.meta.filename });
