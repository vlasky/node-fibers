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
	console.log("smoke ok");
})().catch((e) => {
	console.error(e);
	process.exit(1);
});
