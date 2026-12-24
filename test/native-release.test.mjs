// Released stacks keep their address, V8 thread ids are reused, and the CPU profiler holds no
// dangling pointer after a fiber's stack is released (README Limits: "Stacks keep their
// address").
//
// Not calibrated: checks that the scenario works.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertCleanExit, observed, runChild } from "./helpers.mjs";

const fixture = "fixture-native-release.mjs";

describe("native: released stacks", () => {
	test("a fiber on a reused released stack recurses as deep as on a fresh one", async () => {
		const result = await runChild(fixture, { caseName: "reuse-released" });
		assertCleanExit(result);
		const [{ fresh, reused, first, second }] = result.reports;
		assert.ok(first.released >= 1, "the first fiber's stack was released");
		assert.equal(
			second.fibersCreated,
			first.fibersCreated,
			"the second fiber reused the released coroutine",
		);
		assert.ok(
			Math.abs(reused - fresh) <= fresh * 0.05,
			`recursion depth ${reused} on a reused stack vs ${fresh} on a fresh one`,
		);
	});

	test("poolSize 0: 20 rounds of 50 fibers create at most 50 coroutines", async () => {
		const result = await runChild(fixture, { caseName: "rounds" });
		assertCleanExit(result);
		const [{ created, stats }] = result.reports;
		assert.ok(created <= 50, `created ${created}`);
		assert.equal(stats.pooled, 0);
		assert.equal(stats.released, stats.fibersCreated);
	});

	test("20 rounds of 500 fibers reuse coroutines (at most 1000 created)", async () => {
		const result = await runChild(fixture, { caseName: "ids" });
		assertCleanExit(result);
		const [{ stats }] = result.reports;
		assert.ok(stats.fibersCreated <= 1000, `created ${stats.fibersCreated}`);
		assert.equal(stats.live, 0);
	});

	test("a CPU profile started in a fiber whose stack is released keeps sampling", async () => {
		const result = await runChild(fixture, { caseName: "profile" });
		assertCleanExit(result);
		const [{ released, samples, nodes }] = result.reports;
		assert.ok(released >= 1, "the starting fiber's stack was released");
		// With V8's thread data discarded on release, the sampler lost the thread: ~2 samples. A
		// working sampler takes ~240 in the 300 ms of busy fibers on an Apple Silicon Mac or on
		// Linux, but only ~60 on GitHub's virtualised macOS runners, so the bound sits between.
		observed.equal(
			samples > 20,
			true,
			`samples after the starting fiber's stack was released: ${samples} (${nodes} nodes)`,
		);
	});
	test("a released fiber that used little stack, reused for deep recursion, reaches the same limits", async () => {
		const result = await runChild(fixture, { caseName: "shallow-deep" });
		assertCleanExit(result);
		const [{ fresh, first, second, shallow, after }] = result.reports;
		assert.ok(shallow.released >= 1, "the shallow fiber's stack was released");
		assert.equal(after.fibersCreated, shallow.fibersCreated, "reused, not new");
		for (const reused of [first, second]) {
			assert.equal(reused.clone, fresh.clone);
			assert.equal(reused.regexp, fresh.regexp);
			assert.ok(
				Math.abs(reused.js - fresh.js) <= fresh.js * 0.05,
				`recursion depth ${reused.js} on a reused coroutine vs ${fresh.js} on a fresh one`,
			);
		}
	});

	test("Windows: released stacks give their commit charge back", {
		skip: process.platform !== "win32",
	}, async () => {
		const result = await runChild(fixture, {
			caseName: "memory",
			flags: ["--expose-gc"],
			timeout: 120_000,
		});
		assertCleanExit(result);
		const [{ baseline, suspended, released, stats }] = result.reports;
		const mib = (n) => Math.round(n / 1024 / 1024);
		assert.equal(
			stats.released,
			stats.fibersCreated,
			"every coroutine released",
		);
		// 100 fibers with about 900 KiB of stack each: some 90 MiB while suspended.
		observed.equal(
			suspended - baseline > 50 * 1024 * 1024,
			true,
			`commit charge grew ${mib(suspended - baseline)} MiB with 100 deep fibers`,
		);
		assert.ok(
			released - baseline < (suspended - baseline) / 2,
			`after release: ${mib(released)} MiB, suspended ${mib(suspended)} MiB, baseline ${mib(baseline)} MiB`,
		);
	});
});
