// SPIKE: prints fiber and thread stack ranges (FIBERS_SPIKE_STACKS=1) on the main thread and
// in a worker, to check kCentralStackSize against real Windows stack addresses.
const { Fiber } = require("../dist/index.cjs");
const { Worker, isMainThread } = require("node:worker_threads");
Promise.all([1, 2, 3].map(() => Fiber.run(() => 1))).then(() => {
	if (isMainThread) new Worker(__filename);
});
