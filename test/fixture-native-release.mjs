// Finished fibers beyond the pool size release their stack's pages but keep the stack's address
// and their V8 thread data (thread ids are reused). Cases:
//   reuse-released  poolSize 0: a fiber on a reused released stack recurses as deep as on a
//                   fresh one (V8's stored stack limit still fits the stack)
//   rounds          poolSize 0: 20 rounds of 50 fibers create at most 50 coroutines
//   ids             default pool: 20 rounds of 500 fibers create at most 1000 coroutines
//   profile         poolSize 0: a CPU profile started inside a fiber whose stack is then
//                   released keeps sampling while other fibers reuse that coroutine
//   shallow-deep    poolSize 0: a fiber that used almost no stack is released, then its
//                   coroutine runs deep JS recursion, deep C++ recursion (structuredClone) and a
//                   regexp to their limits, twice
//   memory          Windows: commit charge of 100 fibers with deep stacks, while suspended and
//                   after their stacks were released
import { execFileSync } from "node:child_process";
import inspector from "node:inspector/promises";
import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

function depth() {
	let d = 0;
	const f = () => {
		d++;
		f();
	};
	try {
		f();
	} catch {}
	return d;
}

if (caseName === "reuse-released") {
	Fiber.setPoolSize(0);
	const fresh = await Fiber.run(depth);
	const first = Fiber.stats();
	const reused = await Fiber.run(depth);
	const second = Fiber.stats();
	await report({ fresh, reused, first, second });
} else if (caseName === "rounds") {
	Fiber.setPoolSize(0);
	const before = Fiber.stats().fibersCreated;
	for (let round = 0; round < 20; round++) {
		await Promise.all(
			Array.from({ length: 50 }, (_, i) =>
				Fiber.run(() => Fiber.await(sleep(1, i))),
			),
		);
	}
	const stats = Fiber.stats();
	await report({ created: stats.fibersCreated - before, stats });
} else if (caseName === "ids") {
	for (let round = 0; round < 20; round++) {
		await Promise.all(
			Array.from({ length: 500 }, () => Fiber.run(() => Fiber.await(sleep(1)))),
		);
	}
	await report({ stats: Fiber.stats() });
} else if (caseName === "profile") {
	Fiber.setPoolSize(0);
	const session = new inspector.Session();
	session.connect();
	await session.post("Profiler.enable");
	await Fiber.run(() => {
		Fiber.await(session.post("Profiler.start"));
		return 1;
	});
	const afterStart = Fiber.stats();
	for (let i = 0; i < 10; i++) {
		await Fiber.run(() => {
			let x = 0;
			const t = Date.now();
			while (Date.now() - t < 30) x += Math.sqrt(t);
			return x;
		});
	}
	const { profile } = await session.post("Profiler.stop");
	session.disconnect();
	await report({
		released: afterStart.released,
		samples: profile.samples.length,
		nodes: profile.nodes.length,
	});
} else if (caseName === "shallow-deep") {
	Fiber.setPoolSize(0);
	const deepWork = () => {
		const js = depth();
		// structuredClone serialises recursively in C++, with a stack check of its own.
		let nested = {};
		for (let i = 0; i < 200_000; i++) nested = { nested };
		let clone;
		try {
			structuredClone(nested);
			clone = "ok";
		} catch (error) {
			clone = error.name;
		}
		const regexp = /^(a|ab)*c$/.test(`${"ab".repeat(20_000)}c`);
		return { js, clone, regexp };
	};
	const fresh = await Fiber.run(deepWork);
	await Fiber.run(() => 1);
	const shallow = Fiber.stats();
	const first = await Fiber.run(deepWork);
	const second = await Fiber.run(deepWork);
	await report({ fresh, first, second, shallow, after: Fiber.stats() });
} else if (caseName === "memory") {
	// PrivateMemorySize64: the process's commit charge (private bytes).
	const committed = () =>
		Number(
			execFileSync(
				"powershell.exe",
				[
					"-NoProfile",
					"-Command",
					`(Get-Process -Id ${process.pid}).PrivateMemorySize64`,
				],
				{ encoding: "utf8" },
			).trim(),
		);
	Fiber.setPoolSize(0);
	// About 900 KiB of each fiber's stack.
	const deep = (n) => (n === 0 ? 0 : 1 + deep(n - 1));
	await Fiber.run(() => deep(1000));
	globalThis.gc?.();
	const baseline = committed();
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const fibers = Array.from({ length: 100 }, () =>
		Fiber.run(() => {
			let d = 0;
			try {
				d = deep(9000);
			} catch {}
			Fiber.await(gate);
			return d;
		}),
	);
	await sleep(50);
	const suspended = committed();
	release();
	await Promise.all(fibers);
	globalThis.gc?.();
	const released = committed();
	await report({ baseline, suspended, released, stats: Fiber.stats() });
}
