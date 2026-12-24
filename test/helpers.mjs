// Shared by every test/*.test.mjs (never by fixtures: they import ./report.mjs).
//
// Importing this file:
// - checks that dist/ and the native binary are not older than their sources;
// - registers beforeEach/afterEach hooks that check every test cleaned up after itself:
//   stats().live is back to its value before the test, the stats() invariant holds, and every
//   object registered with track() was garbage collected.
//
// Assertions: node:assert is a contract (the README promises it). observed.* is for what the
// README doesn't promise (message text, interleaving, exact counters); its failures say so.

import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";

export { caseName, errorReport, report, sleep } from "./report.mjs";

export const testDir = dirname(fileURLToPath(import.meta.url));
export const rootDir = dirname(testDir);

// --- Stale build check -------------------------------------------------------------------------

function newestMtime(dir) {
	let newest = 0;
	for (const entry of readdirSync(dir, {
		withFileTypes: true,
		recursive: true,
	})) {
		if (entry.isFile()) {
			newest = Math.max(
				newest,
				statSync(join(entry.parentPath, entry.name)).mtimeMs,
			);
		}
	}
	return newest;
}

/** The binary src/binding.ts loads: the prebuild for this Node's ABI if present. */
export const binaryPath = (() => {
	const prebuilt = join(
		rootDir,
		"prebuilds",
		`${process.platform}-${process.arch}`,
		`node-${process.versions.modules}`,
		"fibers.node",
	);
	return existsSync(prebuilt)
		? prebuilt
		: join(rootDir, "build", "Release", "fibers.node");
})();

function checkBuild() {
	const dist = join(rootDir, "dist", "index.js");
	const prebuilt = binaryPath.includes(`${join(rootDir, "prebuilds")}`);
	const fix = prebuilt
		? "run `pnpm run prebuilds` (or delete prebuilds/)"
		: "run `pnpm run build`";

	if (
		!existsSync(dist) ||
		statSync(dist).mtimeMs < newestMtime(join(rootDir, "src"))
	) {
		throw new Error(
			`dist/index.js is missing or older than src/: run \`pnpm run build\` first`,
		);
	}

	if (
		!existsSync(binaryPath) ||
		statSync(binaryPath).mtimeMs < newestMtime(join(rootDir, "native"))
	) {
		throw new Error(
			`${binaryPath} is missing or older than native/: ${fix} first`,
		);
	}
}

// FIBERS_TEST_INSTALLED=1: the tests run inside an installed package (CI's Windows install check),
// which has no src/.
if (process.env.FIBERS_TEST_INSTALLED !== "1") {
	checkBuild();
}

const { Fiber } = await import("../dist/index.js");

export { Fiber };

// --- Cleanup check ------------------------------------------------------------------------------

let tracked = [];
let liveBefore = 0;

/**
 * Registers `object` for the current test: after the test it must have been garbage collected.
 * Call it on what a fiber's function captured and on the value a fiber returned.
 */
export function track(object, label) {
	tracked.push({ ref: new WeakRef(object), label });
	return object;
}

beforeEach(() => {
	tracked = [];
	liveBefore = Fiber.stats().live;
});

afterEach(async () => {
	await assertCleanedUp();
});

export async function assertCleanedUp() {
	const stats = Fiber.stats();
	assert.equal(
		stats.live,
		liveBefore,
		`cleanup: ${stats.live - liveBefore} fiber(s) still live after the test`,
	);
	assert.equal(
		stats.fibersCreated,
		stats.live + stats.pooled + stats.released,
		`cleanup: stats() invariant fibersCreated === live + pooled + released broken: ${JSON.stringify(stats)}`,
	);

	if (tracked.length === 0) {
		return;
	}

	if (typeof globalThis.gc !== "function") {
		throw new Error("track() needs --expose-gc (pnpm test passes it)");
	}

	// Up to 20 major GCs, with timers and the event loop turning in between (a vm context, for
	// one, is freed only after weak callbacks have run): passes as soon as everything is gone.
	for (let attempt = 0; attempt < 20; attempt++) {
		await globalThis.gc({ type: "major", execution: "async" });
		await new Promise(setImmediate);
		await new Promise((resolve) => setTimeout(resolve, attempt < 10 ? 0 : 10));
		if (tracked.every(({ ref }) => ref.deref() === undefined)) {
			tracked = [];
			return;
		}
	}

	const alive = tracked
		.filter(({ ref }) => ref.deref() !== undefined)
		.map(({ label }) => label);
	tracked = [];
	assert.fail(
		`cleanup: still reachable after the test (a leak): ${alive.join(", ")}`,
	);
}

// --- Errors -------------------------------------------------------------------------------------

function firstFrame(stack) {
	return String(stack)
		.split("\n")
		.find((line) => /^\s+at /.test(line));
}

function checkFrom(stack, from) {
	const frame = firstFrame(stack);
	const pattern = new RegExp(
		`^\\s+at (async )?(new )?([\\w$<>.]+\\.)?${from.replace(/[$]/g, "\\$&")} `,
	);
	assert.match(
		frame ?? "(no frames)",
		pattern,
		`the stack should start at ${from}:\n${stack}`,
	);
}

/**
 * Calls `fnOrPromise` (awaiting what it returns) or awaits it, and checks what it throws:
 * `code` (undefined: must have no code), the class `name`, and that the stack starts at the
 * function named `from` (the README: "a stack trace that starts at your call"). Returns the error.
 */
export async function expectError(fnOrPromise, { code, name, from }) {
	let error;
	let threw = false;

	try {
		if (typeof fnOrPromise === "function") {
			const result = fnOrPromise();
			if (result && typeof result.then === "function") {
				await result;
			}
		} else {
			await fnOrPromise;
		}
	} catch (caught) {
		threw = true;
		error = caught;
	}

	assert.ok(
		threw,
		`expected an error with code ${code}, but nothing was thrown`,
	);
	assert.equal(error?.code, code, `error code (message: ${error?.message})`);
	if (name !== undefined) {
		assert.equal(error?.name, name, `error class (message: ${error?.message})`);
	}
	if (from !== undefined) {
		checkFrom(error?.stack, from);
	}

	return error;
}

/**
 * The same checks as expectError, on what a fixture reported with errorReport(error). `report`
 * is that report, or `{ error: undefined }` when the fixture caught nothing.
 */
export function expectReported(report, { code, name, from }) {
	const error = report?.error;
	assert.ok(
		error,
		`expected a reported error with code ${code}, got ${JSON.stringify(report)}`,
	);
	assert.equal(error.code, code, `error code (message: ${error.message})`);
	if (name !== undefined) {
		assert.equal(error.name, name, `error class (message: ${error.message})`);
	}
	if (from !== undefined) {
		checkFrom(error.stack, from);
	}

	return error;
}

// --- Observed assertions ------------------------------------------------------------------------

const OBSERVED = "OBSERVED, not promised by the README:";

export const observed = {
	equal(actual, expected, message = "") {
		assert.equal(actual, expected, `${OBSERVED} ${message}`);
	},
	deepEqual(actual, expected, message = "") {
		assert.deepEqual(actual, expected, `${OBSERVED} ${message}`);
	},
	match(actual, pattern, message = "") {
		assert.match(actual, pattern, `${OBSERVED} ${message}`);
	},
};

// --- Child processes ----------------------------------------------------------------------------

/** Extra flags for every child, set by scripts/test-stress.mjs. */
const stressFlags = (process.env.FIBERS_TEST_STRESS_FLAGS ?? "")
	.split(" ")
	.filter(Boolean);

/**
 * Runs `test/<fixture>` in a child process with `args` after the case name. Resolves with
 * `{ code, signal, stdout, stderr, reports }`; `reports` is every value the child sent with
 * report(). Under test:stress the stress flags are added (unless `stress: false`) and the
 * timeout is 10 times longer.
 *
 * `beforeRun(child, firstReport)`: the fixture reports once and waits (waitForContinue()); this
 * runs, then the child gets "continue". That first report is not in `reports`.
 */
export function runChild(
	fixture,
	{
		caseName: childCase,
		args = [],
		flags = [],
		env = {},
		timeout = 30_000,
		beforeRun,
		execPath,
		stress = true,
	} = {},
) {
	const useStress = stress && stressFlags.length > 0;
	const limit = useStress ? timeout * 10 : timeout;
	const childEnv = { ...process.env, ...env };
	delete childEnv.NODE_TEST_CONTEXT;
	delete childEnv.FIBERS_TEST_STRESS_FLAGS;
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete childEnv[key];
	}

	const child = fork(
		join(testDir, fixture),
		childCase === undefined ? args : [childCase, ...args],
		{
			execArgv: [...flags, ...(useStress ? stressFlags : [])],
			env: childEnv,
			execPath,
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		},
	);

	let stdout = "";
	let stderr = "";
	const reports = [];
	let waitingForFirst = beforeRun !== undefined;

	child.stdout.setEncoding("utf8").on("data", (data) => {
		stdout += data;
	});
	child.stderr.setEncoding("utf8").on("data", (data) => {
		stderr += data;
	});

	return new Promise((resolve, reject) => {
		// After a kill, reject only once the child has exited (so cleanup does not race its
		// executable on Windows), or after 5 s if it never reports an exit.
		let failure;
		const killAndReject = (error) => {
			failure = error;
			child.kill("SIGKILL");
			setTimeout(() => reject(error), 5000).unref();
		};
		const timer = setTimeout(() => {
			killAndReject(
				new Error(
					`${fixture} ${childCase ?? ""}: no exit after ${limit} ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
				),
			);
		}, limit);

		child.on("message", (message) => {
			if (waitingForFirst) {
				waitingForFirst = false;
				Promise.resolve()
					.then(() => beforeRun(child, message))
					.then(
						() => child.connected && child.send("continue"),
						(error) => {
							clearTimeout(timer);
							killAndReject(error);
						},
					);
				return;
			}
			reports.push(message);
		});

		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});

		child.on("exit", (code, signal) => {
			// Windows has no signals: a crash is an exit code. Map the ones a crash here ends with
			// to the signal it would be on Linux and macOS.
			if (process.platform === "win32" && signal === null) {
				const crash = windowsCrashSignals.get(code);
				if (crash !== undefined) {
					signal = crash;
					code = null;
				}
			}
			clearTimeout(timer);
			if (failure !== undefined) {
				reject(failure);
				return;
			}
			// Let the last stdout/stderr chunks arrive.
			setImmediate(() => resolve({ code, signal, stdout, stderr, reports }));
		});
	});
}

// Exit codes of crashed Windows processes (NTSTATUS, as Node reports them) and the signal of the
// same crash on Linux and macOS.
const windowsCrashSignals = new Map([
	[0x80000003, "SIGTRAP"], // STATUS_BREAKPOINT: V8's fatal error (int3)
	[0x40000015, "SIGABRT"], // STATUS_FATAL_APP_EXIT: abort() with an error report
	[0xc0000409, "SIGABRT"], // STATUS_STACK_BUFFER_OVERRUN: __fastfail, also abort()
	[0xc0000005, "SIGSEGV"], // STATUS_ACCESS_VIOLATION
	[0xc00000fd, "SIGSEGV"], // STATUS_STACK_OVERFLOW
	[0xc000001d, "SIGILL"], // STATUS_ILLEGAL_INSTRUCTION
]);

/** Asserts a child exited with code 0 and no signal; shows its output otherwise. */
export function assertCleanExit(result, label = "child") {
	assert.equal(
		result.signal,
		null,
		`${label} was killed by ${result.signal}\nstderr:\n${result.stderr}`,
	);
	assert.equal(
		result.code,
		0,
		`${label} exited with ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
	);
}

// --- Small things -------------------------------------------------------------------------------

/** 24 or 26. */
export const nodeMajor = Number(process.versions.node.split(".")[0]);

const tmpDirs = [];

/** A new temporary directory, removed after the file's tests. */
export function tmpDir() {
	const dir = mkdtempSync(join(tmpdir(), "fibers-test-"));
	tmpDirs.push(dir);
	return dir;
}

// Windows refuses to delete a just-exited child's executable for a moment (the kernel is still
// tearing down its image), so cleanup retries with real backoff. Not rmSync's own retries: before
// Node 24.21 and 26.8 it does not retry Windows "permission denied" (nodejs/node#64698), and its
// Windows delay is in the wrong unit. Up to ~10 s, then the error stands: a directory still locked
// by then means a leaked handle or child process.
const retriedCleanupCodes = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);

after(async () => {
	const failures = [];
	for (const dir of tmpDirs) {
		for (let attempt = 1; ; attempt++) {
			try {
				await rm(dir, { recursive: true, force: true });
				break;
			} catch (error) {
				if (!retriedCleanupCodes.has(error.code) || attempt === 15) {
					failures.push(error);
					break;
				}
				await new Promise((done) =>
					setTimeout(done, Math.min(100 * attempt, 1000)),
				);
			}
		}
	}
	if (failures.length > 0) {
		throw new AggregateError(
			failures,
			`temporary directories of ${process.argv[1]} could not be removed: ${failures
				.map((error) => `${error.code} ${error.path}`)
				.join(", ")}`,
		);
	}
});
