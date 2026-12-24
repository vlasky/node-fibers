// Worker thread of the Meteor soak (copied to <app>/.soak/). Loads the same copy of
// @vlasky/fibers as the main thread and runs jobs of concurrent fibers, each checking its own
// AsyncLocalStorage token and stack-held data across suspensions.
const { parentPort, workerData } = require("node:worker_threads");
const { AsyncLocalStorage } = require("node:async_hooks");
const { Fiber } = require(workerData.fibersEntry);

const initialPoolSize = Fiber.stats().poolSize;
if (workerData.poolSize !== undefined) Fiber.setPoolSize(workerData.poolSize);
let refused = 0;
Fiber.setRefusedAwaitHandler(() => {
	refused++;
});
const als = new AsyncLocalStorage();
const wait = Fiber.wrap((ms) => new Promise((ok) => setTimeout(ok, ms)));

// park: every fiber waits the full ms (the main thread terminates the worker meanwhile).
function job({ token, n, ms, park }) {
	return Promise.all(
		Array.from({ length: n }, (_, i) =>
			als.run({ token, i }, () =>
				Fiber.run(() => {
					const local = {
						token,
						i,
						list: Array.from({ length: 50 }, (_, k) => k + i),
					};
					wait(park ? ms : Math.floor(Math.random() * ms));
					wait(1);
					const store = als.getStore();
					if (store?.token !== token || store.i !== i)
						throw new Error(
							`worker context ${JSON.stringify(store)} for ${token}/${i}`,
						);
					if (local.list[49] !== 49 + i)
						throw new Error("worker stack data changed");
					return `${token}/${i}`;
				}),
			),
		),
	).then((results) => ({ token, results }));
}

const stats = () => ({ ...Fiber.stats(), refused, id: workerData.id });

parentPort.on("message", (msg) => {
	if (msg.type === "job") {
		const running = job(msg);
		// Each Fiber.run has run up to its first wait by now.
		if (msg.park)
			parentPort.postMessage({
				type: "parked",
				jobId: msg.jobId,
				live: Fiber.stats().live,
			});
		running.then(
			(result) =>
				parentPort.postMessage({
					type: "result",
					jobId: msg.jobId,
					result,
					stats: stats(),
				}),
			(error) =>
				parentPort.postMessage({
					type: "error",
					jobId: msg.jobId,
					message: error.message,
					stats: stats(),
				}),
		);
	} else if (msg.type === "stats")
		parentPort.postMessage({ type: "stats", reqId: msg.reqId, stats: stats() });
	else if (msg.type === "exit") process.exit(0);
});
parentPort.postMessage({ type: "ready", initialPoolSize, stats: stats() });
