// Fixture for native-wasm-gc.test.mjs (run with --expose-gc). Argument after the case: rounds.
//
// fetch() runs undici's HTTP parser in WebAssembly. V8's wasm code GC aborts with archived
// threads, and every suspended fiber is one, so the addon turns it off (--no-wasm-code-gc,
// native/fibers.cc) unless FIBERS_WASM_CODE_GC=1. This fetches from many fibers and compiles
// wasm modules while other fibers are suspended, with GCs in between.

import http from "node:http";
import { report } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

const ROUNDS = Number(process.argv[3] ?? 3);

// (module (func (export "f") (result i32) i32.const 42))
const wasmBytes = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00,
	0x01, 0x7f, 0x03, 0x02, 0x01, 0x00, 0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x00,
	0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x2a, 0x0b,
]);

const server = http.createServer((req, res) =>
	setTimeout(() => res.end(req.url.slice(1)), Math.random() * 5),
);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/`;

let fetched = 0;
let compiled = 0;

for (let round = 0; round < ROUNDS; round++) {
	// Suspended until every fetch of the round has settled (not a fixed sleep, which could end
	// first on a slow runner).
	const gate = Promise.withResolvers();
	const parked = Array.from({ length: 20 }, () =>
		Fiber.run(() => Fiber.await(gate.promise)),
	);
	const results = await Promise.all(
		Array.from({ length: 100 }, (_, i) =>
			Fiber.run(() => {
				const response = Fiber.await(fetch(base + i));
				const text = Fiber.await(response.text());
				if (i % 10 === 0) {
					const module = Fiber.await(WebAssembly.compile(wasmBytes));
					const instance = new WebAssembly.Instance(module);
					if (instance.exports.f() === 42) compiled++;
					globalThis.gc();
				}
				return Number(text) === i;
			}),
		),
	);
	fetched += results.filter(Boolean).length;
	gate.resolve();
	await Promise.all(parked);
}

server.close();
await report({ fetched, compiled });
