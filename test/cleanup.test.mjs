// Cleanup beyond the afterEach check in helpers.mjs (which does the asserting: every test here
// calls track() on what its fibers captured), and the /proc/self/maps check in a child
// (README Limits: memory per fiber, stacks keep their address).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import vm from "node:vm";
import {
	assertCleanExit,
	Fiber,
	observed,
	runChild,
	sleep,
	track,
} from "./helpers.mjs";

describe("cleanup", () => {
	test("after a fiber throws", async () => {
		const captured = track({ big: new Array(1000).fill(1) }, "captured by fn");
		await assert.rejects(
			Fiber.run(() => {
				Fiber.await(sleep(1));
				throw new Error(`failed with ${captured.big.length}`);
			}),
			/failed with 1000/,
		);
	});

	// Two tests: the refusal itself, and (with the promise tracked) that nothing keeps the
	// refused promise or what the fiber captured.
	const refusedAwait = async (refused, captured) =>
		Fiber.run(() => {
			try {
				vm.runInNewContext("Fiber.await(refused)", { Fiber, refused });
				return "not refused";
			} catch (error) {
				Fiber.await(sleep(1));
				return `${error.code} ${captured.big.length}`;
			}
		});

	test("a refused await in vm code throws ERR_FIBER_AWAIT_IN_VM, and the fiber goes on", async () => {
		const code = await refusedAwait(sleep(5, "late"), {
			big: new Array(1000).fill(1),
		});
		assert.equal(code, "ERR_FIBER_AWAIT_IN_VM 1000");
		await sleep(10);
	});

	test("after a refused await", async () => {
		const captured = track({ big: new Array(1000).fill(1) }, "captured by fn");
		const refused = track(sleep(5, "late"), "the refused promise");
		assert.equal(
			await refusedAwait(refused, captured),
			"ERR_FIBER_AWAIT_IN_VM 1000",
		);
		await sleep(10);
	});

	test("after 10,000 short fibers", async () => {
		for (let batch = 0; batch < 10; batch++) {
			const runs = [];
			for (let i = 0; i < 1000; i++) {
				const captured = track({ i }, `captured by fiber ${batch * 1000 + i}`);
				runs.push(
					Fiber.run(() =>
						track(
							{ value: Fiber.await(sleep(0, captured.i)) },
							"returned value",
						),
					),
				);
			}
			await Promise.all(runs);
		}
	});

	test("stack mappings keep their address and released stacks hold no memory (child, /proc/self/maps)", {
		skip: process.platform !== "linux",
	}, async () => {
		const result = await runChild("fixture-cleanup.mjs", { caseName: "maps" });
		assertCleanExit(result);
		const [first, finished, reused] = result.reports;

		assert.equal(
			first.stacks,
			16,
			`one stack per live fiber\n${first.diagnosis}`,
		);
		assert.equal(first.guarded, 16, "each with its guard pages below it");
		if (first.hugePages) {
			assert.equal(
				first.noHugePages,
				16,
				"no stack may get a transparent huge page",
			);
		}

		assert.equal(finished.stats.released, 12);
		assert.equal(finished.stats.pooled, 4);
		assert.equal(finished.covered, 16, "no stack was unmapped");
		assert.equal(finished.pooledStacks, 4);
		assert.equal(
			finished.releasedNoAccess,
			12,
			"released stacks are inaccessible",
		);
		assert.equal(
			finished.releasedRssKb,
			0,
			"released stacks hold no resident memory",
		);
		assert.ok(
			finished.mappings <= first.mappings,
			`the mapping count must not grow (${first.mappings} -> ${finished.mappings})`,
		);

		assert.equal(reused.stacks, 16);
		assert.equal(
			reused.inOldRanges,
			16,
			"reused fibers run on the same stacks",
		);
		assert.equal(reused.fibersCreated, 16);
		if (first.hugePages) {
			assert.equal(
				reused.noHugePages,
				16,
				"reused stacks may not get a transparent huge page either",
			);
		}
		observed.equal(
			reused.mappings,
			first.mappings,
			"mapping count after reuse",
		);
	});
});
