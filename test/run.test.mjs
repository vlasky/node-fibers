// Fiber.run (README: API, Fiber.run; Usage, Run synchronous code in a fiber).

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { describe, test } from "node:test";
import {
	assertCleanExit,
	expectError,
	Fiber,
	observed,
	runChild,
	sleep,
	track,
} from "./helpers.mjs";

describe("Fiber.run", () => {
	test("resolves with fn's value", async () => {
		const value = track({ answer: 42 }, "returned value");
		assert.equal(await Fiber.run(() => value), value);
		assert.equal(
			await Fiber.run(() => Fiber.await(sleep(1, 41)) + 1),
			42,
			"also after an await",
		);
	});

	test("rejects with what fn throws, the same object", async () => {
		const early = new Error("before the first await");
		const late = new TypeError("after an await");

		await assert.rejects(
			Fiber.run(() => {
				throw early;
			}),
			(error) => error === early,
		);
		await assert.rejects(
			Fiber.run(() => {
				Fiber.await(sleep(1));
				throw late;
			}),
			(error) => error === late,
		);
	});

	test("fn runs synchronously up to its first Fiber.await", async () => {
		const log = [];
		const done = Fiber.run(() => {
			log.push("fn before await");
			Fiber.await(sleep(1));
			log.push("fn after await");
		});
		log.push("after Fiber.run");
		await done;

		assert.deepEqual(log, [
			"fn before await",
			"after Fiber.run",
			"fn after await",
		]);
	});

	test("three fibers wait at once", async () => {
		const liveBefore = Fiber.stats().live;
		const runs = [0, 1, 2].map((i) =>
			Fiber.run(() => Fiber.await(sleep(30, i))),
		);

		assert.equal(
			Fiber.stats().live,
			liveBefore + 3,
			"all three are suspended before any timer fires",
		);
		assert.deepEqual(await Promise.all(runs), [0, 1, 2]);
	});

	test("nested Fiber.run inside a fiber", async () => {
		const value = await Fiber.run(() => {
			const inner = Fiber.run(() => Fiber.await(sleep(5, "inner")));
			return `outer+${Fiber.await(inner)}`;
		});
		assert.equal(value, "outer+inner");
	});

	test("a nested fiber resumes on its own, not through its parent", async () => {
		const log = [];
		let releaseInner;
		let releaseOuter;
		const innerGate = new Promise((resolve) => {
			releaseInner = resolve;
		});
		const outerGate = new Promise((resolve) => {
			releaseOuter = resolve;
		});

		let inner;
		const outer = Fiber.run(() => {
			inner = Fiber.run(() => {
				log.push("inner 1");
				Fiber.await(innerGate);
				log.push("inner 2");
			});
			log.push("outer 1");
			Fiber.await(outerGate);
			log.push("outer 2");
		});

		releaseInner();
		await inner;
		log.push("main");
		releaseOuter();
		await outer;

		observed.deepEqual(log, [
			"inner 1",
			"outer 1",
			"inner 2",
			"main",
			"outer 2",
		]);
	});

	test("1,000 fibers at once", async () => {
		const runs = [];
		for (let i = 0; i < 1000; i++) {
			runs.push(Fiber.run(() => Fiber.await(sleep(10, i))));
		}
		const results = await Promise.all(runs);
		assert.ok(results.every((value, i) => value === i));
	});

	test("a deep JS stack between Fiber.run and Fiber.await", async () => {
		function recurse(n) {
			return n === 0 ? Fiber.await(sleep(1, "bottom")) : recurse(n - 1);
		}
		assert.equal(await Fiber.run(() => recurse(500)), "bottom");
	});

	test("finally blocks run after an await", async () => {
		const log = [];
		await Fiber.run(() => {
			try {
				log.push("try");
				Fiber.await(sleep(1));
				log.push("after await");
			} finally {
				log.push("finally");
			}
		});
		assert.deepEqual(log, ["try", "after await", "finally"]);
	});

	test("Fiber.await in an Array#map callback", async () => {
		const value = await Fiber.run(() =>
			[1, 2, 3].map((x) => Fiber.await(sleep(1, x * 2))),
		);
		assert.deepEqual(value, [2, 4, 6]);
	});

	test("C++ builtins and Node bindings inside a fiber", async () => {
		const value = await Fiber.run(() => {
			const json = JSON.stringify({ x: [1, 2, 3] });
			const time = process.hrtime.bigint();
			const joined = "a,b,c".split(",").join("-");
			Fiber.await(sleep(1));
			const match = /(\d+)-(\d+)/.exec("12-34");
			return [json, typeof time, joined, match[2]];
		});
		assert.deepEqual(value, ['{"x":[1,2,3]}', "bigint", "a-b-c", "34"]);
	});

	test("suspending in JS called by C++ (a JSON.parse reviver)", async () => {
		const value = await Fiber.run(() =>
			JSON.parse('{"a":1,"b":[1,2]}', (key, v) =>
				key === "a" ? Fiber.await(sleep(1, 2)) : v,
			),
		);
		assert.deepEqual(value, { a: 2, b: [1, 2] });
	});

	test("objects held only by suspended fibers survive GC", async () => {
		const runs = [];
		for (let i = 0; i < 50; i++) {
			runs.push(
				Fiber.run(() => {
					const local = { i, payload: new Array(1000).fill(i) };
					Fiber.await(sleep(20));
					return local.payload[999] === i && local.i === i;
				}),
			);
		}
		await sleep(5);
		globalThis.gc();
		globalThis.gc({ type: "minor" });
		assert.ok((await Promise.all(runs)).every(Boolean));
	});

	test("GC started from inside a fiber", async () => {
		const value = await Fiber.run(() => {
			const keep = { x: "kept" };
			let junk = [];
			for (let i = 0; i < 2e5; i++) junk.push({ i });
			globalThis.gc();
			junk = null;
			Fiber.await(sleep(1));
			globalThis.gc();
			return keep.x;
		});
		assert.equal(value, "kept");
	});

	test("unbounded recursion in a fiber throws RangeError", async () => {
		const name = await Fiber.run(() => {
			const recurse = (n) => recurse(n + 1) + 1;
			try {
				recurse(0);
				return "no overflow";
			} catch (error) {
				return error.constructor.name;
			}
		});
		assert.equal(name, "RangeError");
	});

	test("a child process started from a fiber", async () => {
		const stdout = await Fiber.run(() =>
			Fiber.await(
				new Promise((resolve, reject) =>
					execFile(
						process.platform === "win32" ? process.execPath : "/bin/echo",
						process.platform === "win32"
							? ["-e", "process.stdout.write('pass\\n')"]
							: ["pass"],
						(error, out) => (error ? reject(error) : resolve(out)),
					),
				),
			),
		);
		assert.equal(stdout, "pass\n");
	});

	test("process.title set inside a fiber", async () => {
		const title = process.title;
		try {
			await Fiber.run(() => {
				process.title = "fibers-title";
			});
			observed.equal(process.title, "fibers-title");
		} finally {
			process.title = title;
		}
	});

	test("not a function: TypeError from Fiber.run", async () => {
		const error = await expectError(
			function callRunWithNumber() {
				return Fiber.run(42);
			},
			{ code: undefined, name: "TypeError", from: "callRunWithNumber" },
		);
		observed.equal(error.message, "Fiber.run expects a function");
	});

	test("an async function: ERR_FIBER_RUN_RETURNED_PROMISE before fn runs", async () => {
		let ran = false;
		const error = await expectError(
			function callRunWithAsync() {
				return Fiber.run(async () => {
					ran = true;
				});
			},
			{
				code: "ERR_FIBER_RUN_RETURNED_PROMISE",
				name: "TypeError",
				from: "callRunWithAsync",
			},
		);
		assert.equal(ran, false, "fn must not run");
		observed.equal(
			error.message,
			"Function argument to Fiber.run should not return a Promise",
		);
	});

	test("fn returns a thenable before its first await: ERR_FIBER_RUN_RETURNED_PROMISE at the caller", async () => {
		await expectError(
			function callRunReturningThenable() {
				// biome-ignore lint/suspicious/noThenProperty: fn returns a thenable on purpose
				return Fiber.run(() => ({ then() {} }));
			},
			{
				code: "ERR_FIBER_RUN_RETURNED_PROMISE",
				name: "TypeError",
				from: "callRunReturningThenable",
			},
		);
		await expectError(
			function callRunReturningPromise() {
				return Fiber.run(() => Promise.resolve(1));
			},
			{
				code: "ERR_FIBER_RUN_RETURNED_PROMISE",
				name: "TypeError",
				from: "callRunReturningPromise",
			},
		);
	});

	test("fn returns a thenable after its first await: same code", async () => {
		await expectError(
			Fiber.run(() => {
				Fiber.await(sleep(1));
				return Promise.resolve(1);
			}),
			{ code: "ERR_FIBER_RUN_RETURNED_PROMISE", name: "TypeError" },
		);
	});

	test("an error escaping a fiber that nobody handles is an unhandled rejection (child)", async () => {
		const result = await runChild("fixture-run.mjs", { caseName: "unhandled" });
		assertCleanExit(result);
		assert.deepEqual(result.reports, [
			{ unhandled: ["after await", "sync"], value: 42, live: 0 },
		]);
	});

	test("an unhandled error from a fiber ends the process, like an async function's (child)", async () => {
		const result = await runChild("fixture-run.mjs", {
			caseName: "unhandled-default",
		});
		assert.equal(result.code, 1, result.stderr);
		assert.match(result.stderr, /escaped from a fiber/);
	});

	test("fn returns a thenable after its first await: the stack shows the async caller of Fiber.run", async () => {
		async function asyncCallerOfRun() {
			return await Fiber.run(() => {
				Fiber.await(sleep(1));
				return Promise.resolve(1);
			});
		}

		const error = await expectError(asyncCallerOfRun(), {
			code: "ERR_FIBER_RUN_RETURNED_PROMISE",
			name: "TypeError",
		});
		assert.match(error.stack, /\n\s+at async asyncCallerOfRun /);
	});

	test("an error fn throws keeps the stack of where it was created", async () => {
		function userThrows() {
			throw new SyntaxError("from the user");
		}

		await expectError(
			Fiber.run(() => {
				Fiber.await(sleep(1));
				userThrows();
			}),
			{ code: undefined, name: "SyntaxError", from: "userThrows" },
		);
	});
});
