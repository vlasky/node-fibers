#!/usr/bin/env node
// A short workout of the built package with the running node: CI runs it with every node.exe in
// the Windows thread-local table against the shipped prebuild of its ABI. Loads dist/index.cjs
// (which loads prebuilds/ or build/Release/), then: suspend and resume, interleaved fibers, a GC
// and a throw inside a fiber, AsyncLocalStorage across a switch, Fiber.stats, and a stack-release
// cycle. Prints one line and exits 0 on success; exits 1 with the first failure otherwise.
//   node --expose-gc scripts/fiber-workout.cjs

const assert = require("node:assert/strict");
const { AsyncLocalStorage } = require("node:async_hooks");
const path = require("node:path");

const { Fiber } = require(path.join(__dirname, "..", "dist", "index.cjs"));
const tick = (value) => new Promise((resolve) => setImmediate(resolve, value));

async function main() {
	if (typeof globalThis.gc !== "function")
		throw new Error("run with --expose-gc");

	// Suspend and resume.
	assert.equal(await Fiber.run(() => Fiber.await(tick(1)) + 1), 2);

	// Several fibers interleaved.
	const order = [];
	const results = await Promise.all(
		[0, 1, 2, 3, 4].map((i) =>
			Fiber.run(() => {
				let sum = 0;
				for (let step = 0; step < 5; step++) {
					order.push(i);
					sum += Fiber.await(tick(i));
				}
				return sum;
			}),
		),
	);
	assert.deepEqual(results, [0, 5, 10, 15, 20]);
	assert.notDeepEqual(order, [...order].sort(), "the fibers interleaved");

	// A GC, a throw and catch, inside a fiber.
	const caught = await Fiber.run(() => {
		const kept = { big: new Array(10_000).fill(7) };
		Fiber.await(tick());
		globalThis.gc();
		try {
			throw new Error("inside");
		} catch (error) {
			return `${error.message} ${kept.big[9_999]}`;
		}
	});
	assert.equal(caught, "inside 7");
	await assert.rejects(
		Fiber.run(() => {
			Fiber.await(tick());
			throw new RangeError("escapes");
		}),
		/escapes/,
	);

	// AsyncLocalStorage across a switch.
	const als = new AsyncLocalStorage();
	const stores = await Promise.all(
		["a", "b"].map((name) =>
			als.run(name, () =>
				Fiber.run(() => {
					Fiber.await(tick());
					return als.getStore();
				}),
			),
		),
	);
	assert.deepEqual(stores, ["a", "b"]);

	// A stack-release cycle: finished fibers release their stacks and are reused.
	Fiber.setPoolSize(0);
	const depth = () => {
		let d = 0;
		const f = () => {
			d++;
			f();
		};
		try {
			f();
		} catch {}
		return d;
	};
	const fresh = await Fiber.run(depth);
	const afterFirst = Fiber.stats();
	const reused = await Fiber.run(() => {
		Fiber.await(tick());
		return depth();
	});
	const stats = Fiber.stats();
	assert.ok(afterFirst.released >= 1, "a stack was released");
	assert.equal(
		stats.fibersCreated,
		afterFirst.fibersCreated,
		"a released fiber was reused",
	);
	assert.ok(
		Math.abs(reused - fresh) <= fresh * 0.05,
		`depth ${reused} vs ${fresh}`,
	);

	// Fiber.stats sanity.
	assert.equal(stats.live, 0);
	assert.equal(stats.fibersCreated, stats.live + stats.pooled + stats.released);
	assert.ok(stats.switches > 0);

	const layout = Fiber._tlsLayout().split("\n").filter(Boolean).length;
	console.log(
		`workout ok: ${process.version}, ${layout} thread-locals, ${stats.fibersCreated} fibers, ${stats.switches} switches`,
	);
}

main().catch((error) => {
	console.error(
		`workout FAILED on ${process.version}: ${error?.stack ?? error}`,
	);
	process.exit(1);
});
