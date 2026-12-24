// The root's own stack after a fiber has run. V8 keeps one "central stack" size per isolate, and
// every fiber start set it to a fiber's (fibers.cc, SetFiberStackLimit): a thread with a deeper
// JS stack then crashed on a garbage collection or a throw deep in its own stack. Cases:
//   main      the main thread; run with --stack-size above a fiber's 1 MiB of JS stack
//   worker    a worker's thread (4 MB of stack by default; argv[3]: resourceLimits.stackSizeMb)
//   in-fiber  GC, throw and wasm deep in a fiber's own stack
// All need --expose-gc. Each reports how deep it went and what worked there.
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { caseName, report } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

// A module without JSPI: imports m.g: () -> i32, exports h() which returns g().
const wasmBytes = new Uint8Array([
	0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 2, 7, 1, 1, 109, 1, 103,
	0, 0, 3, 2, 1, 0, 7, 5, 1, 1, 104, 0, 1, 10, 6, 1, 4, 0, 16, 0, 11,
]);
const callsJs = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {
	m: { g: () => new Array(100).fill(1).length },
}).exports.h;

/**
 * Calls `leaf` under `n` frames. Eight values stay live across the recursive call, so a frame is
 * about as large in optimised code as in the interpreter, and a depth is a number of bytes.
 */
function descend(n, leaf) {
	const a = n + 1;
	const b = n + 2;
	const c = n + 3;
	const d = n + 4;
	const e = n + 5;
	const f = n + 6;
	const g = n + 7;
	const h = n + 8;
	const below = n === 0 ? leaf() : descend(n - 1, leaf);
	return below + a + b + c + d + e + f + g + h - 8 * n - 36;
}

/** The largest `n` that descend() takes without a RangeError. */
function maxDepth() {
	const fits = (n) => {
		try {
			descend(n, () => 0);
			return true;
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			return false;
		}
	};
	let low = 1;
	let high = 2;
	while (fits(high)) {
		low = high;
		high *= 2;
	}
	while (high - low > 1) {
		const middle = Math.floor((low + high) / 2);
		if (fits(middle)) low = middle;
		else high = middle;
	}
	return low;
}

async function deepInOwnStack() {
	// Twice: the second time descend() is optimised, as it is below.
	maxDepth();
	const max = maxDepth();

	await Fiber.run(() => Fiber.await(Promise.resolve()));

	// Half of the thread's JS stack: far beyond a fiber's, with room for a frame size that
	// changed since it was measured.
	const depth = Math.floor(max / 2);
	const collected = descend(depth, () => {
		globalThis.gc();
		return 0;
	});
	const caught = descend(depth, () => {
		try {
			throw new Error("deep");
		} catch {
			return 0;
		}
	});
	// After a throw that deep, V8 took the thread to be on a wasm stack: the next call from wasm
	// into JS crashed (Node 24).
	const wasm = callsJs();
	const wasmDeep = descend(depth, callsJs);

	return { max, depth, collected, caught, wasm, wasmDeep };
}

/** The same inside a fiber, after other fibers ran. */
async function deepInFiber() {
	await Fiber.run(() => Fiber.await(Promise.resolve()));
	return Fiber.run(() => {
		maxDepth();
		const max = maxDepth();
		Fiber.await(Promise.resolve());
		const depth = Math.floor(max / 2);
		const collected = descend(depth, () => {
			globalThis.gc();
			return 0;
		});
		const caught = descend(depth, () => {
			try {
				throw new Error("deep");
			} catch {
				return 0;
			}
		});
		const wasm = callsJs();
		const wasmDeep = descend(depth, callsJs);
		return { max, depth, collected, caught, wasm, wasmDeep };
	});
}

if (!isMainThread) {
	parentPort.postMessage(await deepInOwnStack());
} else if (caseName === "main") {
	await report(await deepInOwnStack());
} else if (caseName === "in-fiber") {
	await report(await deepInFiber());
} else if (caseName === "worker") {
	const stackSizeMb = process.argv[3] ? Number(process.argv[3]) : undefined;
	const worker = new Worker(new URL(import.meta.url), {
		argv: [caseName],
		workerData: { role: "worker" },
		...(stackSizeMb ? { resourceLimits: { stackSizeMb } } : {}),
	});
	const exited = new Promise((resolve) => worker.once("exit", resolve));
	const result = await new Promise((resolve, reject) => {
		worker.once("message", resolve);
		worker.once("error", reject);
		exited.then((code) => reject(new Error(`the worker exited with ${code}`)));
	});
	await report({ ...result, exitCode: await exited });
} else {
	throw new Error(`unknown case ${caseName}`);
}
