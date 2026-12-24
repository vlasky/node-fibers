// TEMPORARY diagnostic (to be removed): does the refused promise of a vm-refused Fiber.await stay
// reachable after GC, and does the same happen without fibers? Prints counts per variant.
const vm = require("node:vm");
const path = require("node:path");
const { Fiber } = require(path.join(__dirname, "..", "dist", "index.cjs"));
const sleep = (ms, v) => new Promise((r) => setTimeout(r, ms, v));

async function collected(ref) {
	for (let i = 0; i < 10; i++) {
		await globalThis.gc({ type: "major", execution: "async" });
		await new Promise(setImmediate);
		if (ref.deref() === undefined) return true;
	}
	return false;
}

const variants = {
	"fiber+vm refused await": async () => {
		const refused = sleep(5, "late");
		const ref = new WeakRef(refused);
		await Fiber.run(() => {
			try {
				vm.runInNewContext("Fiber.await(refused)", { Fiber, refused });
			} catch {
				Fiber.await(sleep(1));
			}
		});
		await sleep(10);
		return ref;
	},
	"fiber+vm refused await, wait 100 ms": async () => {
		const refused = sleep(5, "late");
		const ref = new WeakRef(refused);
		await Fiber.run(() => {
			try {
				vm.runInNewContext("Fiber.await(refused)", { Fiber, refused });
			} catch {
				Fiber.await(sleep(1));
			}
		});
		await sleep(100);
		return ref;
	},
	"fiber+vm throw, no await": async () => {
		const refused = sleep(5, "late");
		const ref = new WeakRef(refused);
		await Fiber.run(() => {
			try {
				vm.runInNewContext("refused.then(() => {}); throw new Error('x')", {
					refused,
				});
			} catch {
				Fiber.await(sleep(1));
			}
		});
		await sleep(10);
		return ref;
	},
	"no fiber: vm throw": async () => {
		const refused = sleep(5, "late");
		const ref = new WeakRef(refused);
		try {
			vm.runInNewContext("refused.then(() => {}); throw new Error('x')", {
				refused,
			});
		} catch {}
		await sleep(10);
		return ref;
	},
	"no fiber: refused await outside a fiber, in vm": async () => {
		const refused = sleep(5, "late");
		const ref = new WeakRef(refused);
		try {
			vm.runInNewContext("Fiber.await(refused)", { Fiber, refused });
		} catch {}
		await sleep(10);
		return ref;
	},
};

(async () => {
	const runs = Number(process.argv[2] ?? 20);
	for (const [name, f] of Object.entries(variants)) {
		let kept = 0;
		for (let i = 0; i < runs; i++) {
			const ref = await f();
			if (!(await collected(ref))) kept++;
		}
		console.log(
			`${process.version} ${name}: still reachable after GC in ${kept} of ${runs}`,
		);
	}
})();
