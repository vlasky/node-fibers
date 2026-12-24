// SPIKE: smoke test for Windows CI. Prints the thread-local classification and runs a few fibers.
const { Fiber } = require("../dist/index.cjs");
console.log(Fiber._tlsLayout());
const sleep = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
(async () => {
	const v = await Fiber.run(() => Fiber.await(sleep(10, 42)));
	console.log("await ->", v);
	const all = await Promise.all(
		Array.from({ length: 50 }, (_, i) =>
			Fiber.run(() => {
				let s = 0;
				for (let k = 0; k < 5; k++) s += Fiber.await(sleep(1, i));
				return s;
			}),
		),
	);
	console.log(
		"50 fibers ->",
		all.reduce((a, b) => a + b, 0),
	);
	const depth = await Fiber.run(() => {
		let d = 0;
		const f = () => {
			d++;
			f();
		};
		try {
			f();
		} catch (e) {
			return `${d} (${e.constructor.name})`;
		}
	});
	console.log("recursion depth in a fiber:", depth);
	console.log("stats", Fiber.stats());

	// Released stacks give their memory back: 100 fibers each touch ~800 KiB of stack and wait;
	// with a pool size of 0 every finished fiber's stack is released.
	Fiber.setPoolSize(0);
	const mb = () => Math.round(process.memoryUsage().rss / 2 ** 20);
	const before = mb();
	let release;
	const gate = new Promise((r) => {
		release = r;
	});
	let peak = 0;
	const deep = (n) => (n === 0 ? Fiber.await(gate) : deep(n - 1) + 0);
	const runs = Array.from({ length: 100 }, () => Fiber.run(() => deep(6000)));
	await sleep(200);
	peak = mb();
	release(1);
	await Promise.all(runs);
	await sleep(50);
	console.log(
		`rss MiB: before ${before}, 100 deep fibers parked ${peak}, after release ${mb()}`,
		Fiber.stats(),
	);
	// Reused released stacks still work and recurse as deep.
	const again = await Promise.all(
		Array.from({ length: 100 }, () => Fiber.run(() => deep(6000))).concat([
			sleep(100).then(() => release(1)),
		]),
	);
	console.log("reused released stacks:", again.length - 1, Fiber.stats());
	console.log("smoke ok");
})().catch((e) => {
	console.error(e);
	process.exit(1);
});
