// README: Error codes, for the codes that have no other test file: ERR_FIBER_REQUIRE_IN_PROGRESS
// (Modules with top-level await) and ERR_FIBER_STACK_ALLOC. Elsewhere:
// ERR_FIBER_RUN_RETURNED_PROMISE in run.test.mjs, ERR_FIBER_AWAIT_OUTSIDE_FIBER in await and
// wrap, ERR_FIBER_STACK_SIZE_LOCKED in stack-size, the load-time codes in load, the
// ERR_FIBER_AWAIT_IN_* codes in where-await-throws.
import "./helpers.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { after, before, describe, test } from "node:test";
import {
	assertCleanExit,
	expectError,
	expectReported,
	Fiber,
	observed,
	runChild,
	sleep,
} from "./helpers.mjs";

const requireHere = createRequire(import.meta.url);

before(() => {
	globalThis.__fibersTest = { Fiber, sleep };
});

after(() => {
	delete globalThis.__fibersTest;
});

/** Requires `file` fresh (out of the require cache). */
function forget(file) {
	delete requireHere.cache[requireHere.resolve(file)];
}

describe("ERR_FIBER_REQUIRE_IN_PROGRESS", () => {
	const CODE = "ERR_FIBER_REQUIRE_IN_PROGRESS";

	test("require() of a CommonJS module another fiber is evaluating", async () => {
		const file = "./fixture-mod-slow.cjs";
		forget(file);
		const loader = Fiber.run(() => requireHere(file));

		function requireWhileLoading() {
			return requireHere(file);
		}
		const error = await expectError(Fiber.run(requireWhileLoading), {
			code: CODE,
			name: "Error",
			from: "requireWhileLoading",
		});
		observed.match(error.message, /fixture-mod-slow\.cjs/);

		assert.equal(
			(await loader).done,
			true,
			"the loading fiber gets the whole module",
		);
		assert.equal(
			requireHere(file).done,
			true,
			"a later require gets the whole module",
		);
	});

	test("the root's require() meanwhile is refused too", async () => {
		const file = "./fixture-mod-slow.cjs";
		forget(file);
		const loader = Fiber.run(() => requireHere(file));

		function requireFromRoot() {
			return requireHere(file);
		}
		await expectError(requireFromRoot, {
			code: CODE,
			name: "Error",
			from: "requireFromRoot",
		});
		await loader;
	});

	test("require(esm) of a module another fiber is evaluating", async () => {
		const file = "./fixture-mod-slow.mjs";
		const loader = Fiber.run(() => requireHere(file));

		function requireEsmWhileLoading() {
			return requireHere(file);
		}
		await expectError(Fiber.run(requireEsmWhileLoading), {
			code: CODE,
			name: "Error",
			from: "requireEsmWhileLoading",
		});
		assert.equal((await loader).done, true);
	});

	test("a circular require inside one fiber is allowed", async () => {
		forget("./fixture-mod-circular-a.cjs");
		forget("./fixture-mod-circular-b.cjs");
		const a = await Fiber.run(() =>
			requireHere("./fixture-mod-circular-a.cjs"),
		);
		assert.equal(a.a, "a");
		assert.equal(a.seenByB, "a", "b got a's partial exports");
	});
});

describe("ERR_FIBER_STACK_ALLOC", () => {
	// Linux only: needs prlimit --as and /proc/self/status (macOS does not enforce RLIMIT_AS).
	test("Fiber.run rejects with a RangeError when no fiber stack can be mapped", {
		skip: process.platform !== "linux",
	}, async () => {
		const result = await runChild("fixture-error-codes.mjs", {
			caseName: "stack-alloc",
			timeout: 60_000,
			beforeRun(child, { vmSize }) {
				// Half a stack over one more 512 MiB stack (fixture): the second new stack fails,
				// and ~256 MiB stays free for V8's heap and glibc's malloc arenas.
				const limit = vmSize + 768 * 1024 * 1024;
				execFileSync("prlimit", [
					`--pid=${child.pid}`,
					`--as=${limit}:${limit}`,
				]);
			},
		});
		assertCleanExit(result, "stack-alloc");
		const [failure, { afterwards }] = result.reports;
		expectReported(failure, {
			code: "ERR_FIBER_STACK_ALLOC",
			name: "RangeError",
			from: "startOne",
		});
		assert.ok(
			failure.startedBefore >= 2,
			`the pooled stack and one newly mapped stack were used before it (started ${failure.startedBefore})`,
		);
		observed.equal(
			failure.error.message,
			"fibers: could not allocate a fiber stack",
		);
		assert.equal(
			afterwards,
			42,
			"after the fibers finish, a new Fiber.run succeeds",
		);
	});
	// Windows: fault injection (FIBERS_TEST_FAIL, README: Environment variables), since Windows
	// can't limit a process's address space.
	const windowsOnly = { skip: process.platform !== "win32" };

	test(
		"Windows: Fiber.run rejects when no new fiber can be created, and the next succeeds",
		windowsOnly,
		async () => {
			const result = await runChild("fixture-error-codes.mjs", {
				caseName: "win-fail-create",
				env: { FIBERS_TEST_FAIL: "create:2" },
			});
			assertCleanExit(result, "win-fail-create");
			const [failure] = result.reports;
			expectReported(failure, {
				code: "ERR_FIBER_STACK_ALLOC",
				name: "RangeError",
			});
			assert.equal(failure.first, 3);
			assert.equal(failure.third, 3);
			assert.equal(failure.stats.live, 0);
		},
	);

	test(
		"Windows: a released coroutine whose new stack can't be created stays released",
		windowsOnly,
		async () => {
			const result = await runChild("fixture-error-codes.mjs", {
				caseName: "win-fail-reuse",
				env: { FIBERS_TEST_FAIL: "create:2" },
			});
			assertCleanExit(result, "win-fail-reuse");
			const [failure] = result.reports;
			expectReported(failure, {
				code: "ERR_FIBER_STACK_ALLOC",
				name: "RangeError",
			});
			assert.equal(failure.before.released, 1);
			assert.equal(
				failure.between.released,
				1,
				"still released after the failure",
			);
			assert.equal(failure.value, 3);
			assert.equal(
				failure.after.fibersCreated,
				failure.before.fibersCreated,
				"the next Fiber.run reused that coroutine",
			);
		},
	);

	test(
		"Windows: when the first fiber can't be created, the thread is left as it was and the next Fiber.run works",
		windowsOnly,
		async () => {
			const result = await runChild("fixture-error-codes.mjs", {
				caseName: "win-fail-first",
				env: { FIBERS_TEST_FAIL: "create:1" },
			});
			assertCleanExit(result, "win-fail-first");
			const [failure] = result.reports;
			expectReported(failure, {
				code: "ERR_FIBER_STACK_ALLOC",
				name: "RangeError",
			});
			assert.equal(
				failure.before,
				false,
				"not a fiber before the first Fiber.run",
			);
			assert.equal(failure.afterFailure, false, "the conversion was undone");
			assert.equal(failure.afterSuccess, true);
			assert.equal(failure.value, 2);
			assert.equal(failure.stats.fibersCreated, 1);
		},
	);

	test(
		"Windows: Fiber.run rejects when the thread can't become a fiber",
		windowsOnly,
		async () => {
			const result = await runChild("fixture-error-codes.mjs", {
				caseName: "win-fail-convert",
				env: { FIBERS_TEST_FAIL: "convert" },
			});
			assertCleanExit(result, "win-fail-convert");
			const [failure] = result.reports;
			expectReported(failure, {
				code: "ERR_FIBER_STACK_ALLOC",
				name: "RangeError",
			});
			assert.equal(failure.stats.live, 0);
		},
	);
});
