// README: Environment variables. Each in a child, which reads it when the package loads.
import "./helpers.mjs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertCleanExit, runChild } from "./helpers.mjs";

const FIXTURE = "fixture-env.mjs";

describe("environment variables", () => {
	test("FIBERS_WASM_CODE_GC=1: fetch() while fibers are suspended aborts the process", async () => {
		const result = await runChild(FIXTURE, {
			caseName: "fetch-while-suspended",
			flags: ["--expose-gc", "--wasm-sync-tier-up"],
			env: { FIBERS_WASM_CODE_GC: "1" },
		});
		// The documented effect. V8's fatal error path picks the signal (SIGTRAP on Node 24.22
		// and 26.13), so any signal counts.
		assert.notEqual(
			result.signal,
			null,
			`killed by a signal (exit ${result.code})\nstderr:\n${result.stderr}`,
		);
	});

	test("without it, the same fetch() calls work", async () => {
		const result = await runChild(FIXTURE, {
			caseName: "fetch-while-suspended",
			flags: ["--expose-gc", "--wasm-sync-tier-up"],
			env: { FIBERS_WASM_CODE_GC: undefined },
		});
		assertCleanExit(result, "fetch-while-suspended");
		assert.deepEqual(result.reports, [{ allRight: true }]);
	});

	test("FIBERS_NO_CHECKS=1: loading and a run/await round trip work", async () => {
		const result = await runChild(FIXTURE, {
			caseName: "round-trip",
			env: { FIBERS_NO_CHECKS: "1" },
		});
		assertCleanExit(result, "round-trip");
		assert.deepEqual(result.reports, [{ value: 42 }]);
	});

	test("FIBERS_ALLOW_UNKNOWN_TLS=1: loading works on a supported Node", async () => {
		// Where it matters, a node binary with unknown thread-locals, can't be produced in CI:
		// this only checks that the variable doesn't break a normal load.
		const result = await runChild(FIXTURE, {
			caseName: "round-trip",
			env: { FIBERS_ALLOW_UNKNOWN_TLS: "1" },
		});
		assertCleanExit(result, "round-trip");
		assert.deepEqual(result.reports, [{ value: 42 }]);
	});
});
