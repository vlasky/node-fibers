// Wasm code GC turned off while fibers are suspended (native/fibers.cc, Init).
//
// Calibration (2026-11-24, FIBERS_WASM_CODE_GC=1 turns the workaround off without a rebuild):
// with 1 round (100 fetches + 10 wasm compilations while 20 fibers are suspended) the fixture
// was killed in 10 of 10 runs on Node 26.13.1 and 10 of 10 on Node 24.22.3 (SIGTRAP: V8's
// fatal error traps, it does not call abort()). The test runs 3 rounds.

import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCleanExit, observed, runChild } from "./helpers.mjs";

test("fetch() and wasm compilation with suspended fibers and GCs", async () => {
	const result = await runChild("fixture-native-wasm-gc.mjs", {
		caseName: "fetch",
		args: ["3"],
		// The tier-up that triggers wasm code GC happens synchronously, while fibers are
		// suspended, instead of on a background thread.
		flags: ["--expose-gc", "--wasm-sync-tier-up"],
		env: { FIBERS_WASM_CODE_GC: undefined },
	});
	assertCleanExit(result);
	assert.deepEqual(result.reports, [{ fetched: 300, compiled: 30 }]);
});

test("with FIBERS_WASM_CODE_GC=1 the documented abort happens", async () => {
	const result = await runChild("fixture-native-wasm-gc.mjs", {
		caseName: "fetch",
		args: ["3"],
		// The tier-up that triggers wasm code GC happens synchronously, while fibers are
		// suspended, instead of on a background thread.
		flags: ["--expose-gc", "--wasm-sync-tier-up"],
		env: { FIBERS_WASM_CODE_GC: "1" },
	});
	// The README: "fetch() while fibers are suspended then aborts the process". Which signal is
	// V8's choice.
	assert.notEqual(
		result.signal,
		null,
		`expected the process to be killed by a signal, got exit ${result.code}`,
	);
	assert.deepEqual(result.reports, []);
	observed.equal(result.signal, "SIGTRAP", "the signal of V8's fatal error");
});
