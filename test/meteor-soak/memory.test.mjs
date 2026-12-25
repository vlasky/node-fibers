// Unit test of the Meteor soak's memory verdict (scripts/meteor-soak/memory.mjs):
//   node --test test/meteor-soak/memory.test.mjs
// Synthetic five-hour series (ten drains 30 minutes apart, from a review of the verdict) and
// series recorded by 25-minute soak runs of Meteor 3.6.4, one clean and one with a planted heap
// leak (about 45 MiB/h). Values in MiB.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { memoryVerdict } from "../../scripts/meteor-soak/memory.mjs";

const MiB = 1024 * 1024;
const HALF_HOUR = 30 * 60_000;

/** Drains from heap and RSS values in MiB, 30 minutes apart unless times are given. */
function drains(heap, rss, times) {
	return heap.map((h, i) => ({
		atMs: times ? times[i] : i * HALF_HOUR,
		heapUsed: h * MiB,
		rss: (Array.isArray(rss) ? rss[i] : rss) * MiB,
		gcRuns: 3,
	}));
}

const verdict = (series) =>
	Object.fromEntries(memoryVerdict(series).map((c) => [c.name, c]));
const flat = (n, v) => Array.from({ length: n }, () => v);

describe("memory verdict, synthetic five-hour series", () => {
	test("steady RSS leak 400 -> 490 MiB fails", () => {
		const v = verdict(
			drains(flat(10, 120), [400, 410, 420, 430, 440, 450, 460, 470, 480, 490]),
		);
		assert.equal(v["memory rss"].ok, false, v["memory rss"].detail);
		assert.equal(v["memory rss"].indicative, false);
		assert.equal(v["memory heapUsed"].ok, true);
	});

	test("late heap leak fails", () => {
		const v = verdict(
			drains([120, 120, 120, 120, 120, 120, 121, 123, 129, 142], 400),
		);
		assert.equal(v["memory heapUsed"].ok, false, v["memory heapUsed"].detail);
	});

	test("bounded cache warming that levels off passes", () => {
		const v = verdict(
			drains([120, 119, 120, 123, 125, 128, 130, 133, 135, 135], 400),
		);
		assert.equal(v["memory heapUsed"].ok, true, v["memory heapUsed"].detail);
	});

	test("steady heap leak of 10 MiB/h fails", () => {
		const v = verdict(
			drains([120, 125, 130, 135, 140, 145, 150, 155, 160, 165], 400),
		);
		assert.equal(v["memory heapUsed"].ok, false, v["memory heapUsed"].detail);
	});

	// From a second review of the verdict.
	test("continuing heap leak with a quieter final hour fails", () => {
		const v = verdict(
			drains([120, 122.5, 125, 127.5, 130, 132.5, 135, 138.7, 140, 141.3], 400),
		);
		assert.equal(v["memory heapUsed"].ok, false, v["memory heapUsed"].detail);
	});

	test("continuing RSS leak that slows midway fails", () => {
		const v = verdict(
			drains(flat(10, 120), [400, 416, 432, 448, 464, 480, 487, 494, 501, 508]),
		);
		assert.equal(v["memory rss"].ok, false, v["memory rss"].detail);
	});

	test("one final 5 MiB heap allocation after nine flat drains passes", () => {
		const v = verdict(drains([...flat(9, 120), 125], 400));
		assert.equal(v["memory heapUsed"].ok, true, v["memory heapUsed"].detail);
	});

	test("bounded RSS cache that levels off passes", () => {
		const v = verdict(
			drains(flat(10, 120), [400, 400, 400, 400, 400, 415, 445, 470, 470, 470]),
		);
		assert.equal(v["memory rss"].ok, true, v["memory rss"].detail);
	});

	test("flat heap with RSS noise of +-60 MiB passes", () => {
		const v = verdict(
			drains(
				[120, 120.4, 119.8, 120.2, 120.5, 120.1, 120.3, 120.6, 120.2, 120.4],
				[150, 230, 140, 210, 180, 260, 150, 220, 170, 240],
			),
		);
		assert.equal(v["memory heapUsed"].ok, true, v["memory heapUsed"].detail);
		assert.equal(v["memory rss"].ok, true, v["memory rss"].detail);
	});
});

describe("memory verdict, recorded 25-minute runs (Meteor 3.6.4)", () => {
	// Drains after the warm-up; the last one is the final drain, seconds after the one before.
	test("clean run passes", () => {
		const v = verdict(
			drains(
				[60.05, 60.76, 61.16, 61.92, 62.23, 62.33, 62.32],
				[141.4, 142.1, 134.8, 135.2, 134.6, 136.5, 179.0],
				[257091, 504794, 759907, 1016927, 1267581, 1518418, 1520791],
			),
		);
		assert.equal(v["memory heapUsed"].ok, true, v["memory heapUsed"].detail);
		assert.equal(v["memory rss"].ok, true, v["memory rss"].detail);
		assert.equal(v["memory heapUsed"].indicative, false);
	});

	test("planted heap leak fails", () => {
		const v = verdict(
			drains(
				[62.91, 66.13, 69.32, 72.77, 75.83, 78.38, 78.4],
				[137.4, 143.0, 148.0, 151.8, 148.8, 152.5, 195.4],
				[267905, 510627, 760217, 1013694, 1267925, 1507379, 1509774],
			),
		);
		assert.equal(v["memory heapUsed"].ok, false, v["memory heapUsed"].detail);
		assert.equal(v["memory heapUsed"].indicative, false);
	});
});

describe("memory verdict, enforcement", () => {
	test("a final drain seconds after the last one keeps the window's length", () => {
		// 4.2 ... 24.1 min and a final drain at 24.6 min: a 20.4-minute window, enforced.
		const times = [4.2, 8.2, 12.2, 16.2, 20.2, 24.1, 24.6].map(
			(m) => m * 60_000,
		);
		const v = verdict(drains([60, 63, 66, 69, 72, 75, 75.1], 140, times));
		assert.equal(
			v["memory heapUsed"].indicative,
			false,
			v["memory heapUsed"].detail,
		);
		assert.equal(v["memory heapUsed"].ok, false, v["memory heapUsed"].detail);
	});

	test("short windows and missing GCs are indicative", () => {
		const short = drains(
			[60, 61, 62, 63, 64],
			140,
			[0, 60_000, 120_000, 180_000, 240_000],
		);
		assert.equal(memoryVerdict(short)[0].indicative, true);
		const noGc = drains(flat(10, 120), 400).map((d) => ({ ...d, gcRuns: 0 }));
		assert.equal(memoryVerdict(noGc)[0].indicative, true);
	});
});
