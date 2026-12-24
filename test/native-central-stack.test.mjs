// Past crash: after the first fiber, a thread with more JS stack than a fiber (a worker, or the
// main thread with --stack-size) aborted with "Check failed: IsOnCentralStack()" on a garbage
// collection (Node 24 and 26) or a throw (Node 26) deep in its own stack; on Node 24 a throw
// there made the next call from wasm into JS crash. See SetFiberStackLimit in native/fibers.cc.
//
// Calibration (Node 24.21.0 and 26.13.1, 2026-11-27): against the native core of 0.1.0 both
// tests fail, with the child killed by SIGTRAP.
import "./helpers.mjs";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { assertCleanExit, runChild, tmpDir } from "./helpers.mjs";

const FIXTURE = "fixture-native-central-stack.mjs";

// A fiber gets 1 MiB of JS stack, and V8 allowed 40 KB below that.
const BEYOND_A_FIBER = 1.2 * 1024 * 1024;

function checkDeep({ max, depth, collected, caught, wasm, wasmDeep }, kb) {
	assert.deepEqual(
		{ collected, caught, wasm, wasmDeep },
		{ collected: 0, caught: 0, wasm: 100, wasmDeep: 100 },
	);
	// The frames of descend() take the whole stack at `max`, so `depth` is this many bytes down.
	const bytesDown = (depth / max) * kb * 1024;
	assert.ok(
		bytesDown > BEYOND_A_FIBER,
		`went ${Math.round(bytesDown / 1024)} KB down (depth ${depth} of ${max}), beyond a fiber's stack`,
	);
}

describe("native: a deeper stack than a fiber's still works after a fiber ran", () => {
	test("the main thread with --stack-size=4000: GC, throw and wasm deep in its stack", async () => {
		const result = await runChild(FIXTURE, {
			caseName: "main",
			flags: ["--expose-gc", "--stack-size=4000"],
		});
		assertCleanExit(result, "main");
		checkDeep(result.reports[0], 4000);
	});

	test("a worker: GC, throw and wasm deep in its stack", async () => {
		const result = await runChild(FIXTURE, {
			caseName: "worker",
			flags: ["--expose-gc"],
		});
		assertCleanExit(result, "worker");
		const [{ exitCode, ...deep }] = result.reports;
		assert.equal(exitCode, 0);
		// A worker has 4 MB of stack, less 192 KB that Node keeps.
		checkDeep(deep, 4 * 1024 - 192);
	});
});

describe("native: V8's central-stack check with other stack sizes and addresses", () => {
	test("a worker with resourceLimits.stackSizeMb 64: GC, throw and wasm deep in its stack", async () => {
		const result = await runChild(FIXTURE, {
			caseName: "worker",
			args: ["64"],
			flags: ["--expose-gc"],
			timeout: 120_000,
			// 64 MiB of recursion several times: too slow under --deopt-every-n-times.
			stress: false,
		});
		assertCleanExit(result, "worker");
		const [{ exitCode, ...deep }] = result.reports;
		assert.equal(exitCode, 0);
		checkDeep(deep, 64 * 1024 - 192);
	});

	test("in a fiber: GC, throw and wasm deep in its own stack", async () => {
		const result = await runChild(FIXTURE, {
			caseName: "in-fiber",
			flags: ["--expose-gc"],
		});
		assertCleanExit(result, "in-fiber");
		const { collected, caught, wasm, wasmDeep } = result.reports[0];
		assert.deepEqual(
			{ collected, caught, wasm, wasmDeep },
			{ collected: 0, caught: 0, wasm: 100, wasmDeep: 100 },
		);
	});

	// Windows: without high-entropy ASLR, stacks sit below 2 GiB (the main thread's near 14 MiB,
	// fiber stacks near 1 GiB on GitHub's runners). A fixed central-stack size of 2 GiB wrapped
	// V8's lower bound below zero there, and a garbage collection in a fiber aborted the process
	// (IsOnCentralStack). Calibration (24 Dec 2026, Node 24.24.0 and 26.15.1): killed by SIGTRAP
	// with that constant.
	test("Windows, node.exe without high-entropy ASLR: in a fiber and in the main thread", {
		skip: process.platform !== "win32",
	}, async () => {
		const buf = readFileSync(process.execPath);
		const pe = buf.readUInt32LE(0x3c);
		const dllCharacteristics = pe + 4 + 20 + 70;
		const HIGH_ENTROPY_VA = 0x20;
		assert.ok(
			buf.readUInt16LE(dllCharacteristics) & HIGH_ENTROPY_VA,
			"node.exe opts in",
		);
		buf.writeUInt16LE(
			buf.readUInt16LE(dllCharacteristics) & ~HIGH_ENTROPY_VA,
			dllCharacteristics,
		);
		const node = join(tmpDir(), "node.exe");
		writeFileSync(node, buf);
		for (const [caseName, flags] of [
			["in-fiber", ["--expose-gc"]],
			["main", ["--expose-gc", "--stack-size=4000"]],
		]) {
			const result = await runChild(FIXTURE, {
				caseName,
				flags,
				execPath: node,
				timeout: 120_000,
			});
			assertCleanExit(result, caseName);
			const { collected, caught } = result.reports[0];
			assert.deepEqual({ collected, caught }, { collected: 0, caught: 0 });
		}
	});
});
