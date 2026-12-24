// Cases for env.test.mjs; the test sets the environment variable.
import http from "node:http";
import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

switch (caseName) {
	case "round-trip": {
		const value = await Fiber.run(() => Fiber.await(sleep(1, 41)) + 1);
		await report({ value });
		break;
	}

	case "fetch-while-suspended": {
		// fetch() runs undici's HTTP parser in WebAssembly. With V8's wasm code GC on, it aborts
		// the process while fibers are suspended. The parked fibers stay suspended until every
		// fetch has settled (a fixed sleep could end first on a slow runner), and the test runs
		// with --wasm-sync-tier-up so that the parser's tier-up, which triggers the wasm code
		// GC, happens during the fetches instead of on a background thread at an arbitrary time
		// (--expose-gc for the GCs).
		const server = http.createServer((req, res) =>
			setTimeout(() => res.end(req.url.slice(1)), Math.random() * 5),
		);
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${server.address().port}/`;
		const gate = Promise.withResolvers();
		const parked = Array.from({ length: 20 }, () =>
			Fiber.run(() => Fiber.await(gate.promise)),
		);
		const results = await Promise.all(
			Array.from({ length: 100 }, (_, i) =>
				Fiber.run(() => {
					const response = Fiber.await(fetch(base + i));
					const text = Fiber.await(response.text());
					if (i % 10 === 0) globalThis.gc();
					return Number(text) === i;
				}),
			),
		);
		gate.resolve();
		await Promise.all(parked);
		server.close();
		await report({ allRight: results.every(Boolean) });
		break;
	}

	default:
		throw new Error(`unknown case ${caseName}`);
}
