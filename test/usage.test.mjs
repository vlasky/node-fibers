// The README's code examples (the intro, Usage, and the setRefusedAwaitHandler example), run.
//
// Each example is copied here as text. A test first checks that the copy still appears verbatim
// in README.md (the text between the code fences is a substring of the README), so a changed
// example fails until its copy here is updated. It then runs the copy as the body of an async
// function. Names the example takes from its surroundings are passed in as parameters:
// - `import` lines are dropped; what they import is passed in (`Fiber`, `readFile`);
// - `fetch` is the real fetch, pointed at a local HTTP server instead of example.com;
// - `collection` (a MongoDB collection) returns a product after a short delay;
// - `app` (an Express app) records the route, which the test then calls with a fake request;
// - `ids` is a list of product ids;
// - `logger` records its calls.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Fiber, rootDir, sleep, tmpDir } from "./helpers.mjs";

const readme = readFileSync(join(rootDir, "README.md"), "utf8");
const AsyncFunction = (async () => {}).constructor;

/** Checks that `code` is in the README, then runs it with `names` bound to `values`. */
function runExample(code, names, values, epilogue) {
	assert.ok(
		readme.includes(code),
		"this example no longer appears verbatim in README.md: update the copy in usage.test.mjs",
	);
	const body = code
		.split("\n")
		.filter((line) => !line.startsWith("import "))
		.join("\n");
	return new AsyncFunction(...names, `${body}\n${epilogue ?? ""}`)(...values);
}

const introExample = `import { Fiber } from "@vlasky/fibers";
import { readFile } from "node:fs/promises";

const readText = Fiber.wrap(readFile); // looks synchronous, doesn't block the thread

function loadConfig(path) {
	// a plain function, no async/await
	return JSON.parse(readText(path, "utf8"));
}

const config = await Fiber.run(() => loadConfig("config.json"));`;

const runExampleCode = `const user = await Fiber.run(() => {
	const response = Fiber.await(fetch("https://example.com/user/1"));
	if (!response.ok) throw new Error(\`HTTP \${response.status}\`);
	return Fiber.await(response.json());
});`;

const wrapExample = `// shared code: written synchronously, runs as-is on the client
function priceFor(Products, id) {
	const product = Products.findOne({ _id: id });
	return product.price * 1.21;
}

// server: the same interface, backed by the async MongoDB driver
const Products = {
	findOne: Fiber.wrap((query) => collection.findOne(query)),
};

app.get("/price/:id", async (req, res) => {
	res.json(await Fiber.run(() => priceFor(Products, req.params.id)));
});`;

const concurrencyExample = `const results = await Promise.all(ids.map((id) => Fiber.run(() => priceFor(Products, id))));`;

const refusedAwaitExample = `Fiber.setRefusedAwaitHandler((reason, refusal) => {
	logger.warn({ reason, refusal }, "rejected promise of a refused Fiber.await");
});`;

const collection = {
	findOne: async (query) => {
		await sleep(1);
		return { _id: query._id, price: 100 };
	},
};

function fakeApp() {
	const routes = new Map();
	return {
		routes,
		get(path, handler) {
			routes.set(path, handler);
		},
	};
}

describe("README examples", () => {
	test("intro: loadConfig reads config.json through Fiber.wrap(readFile)", async () => {
		const dir = tmpDir();
		writeFileSync(join(dir, "config.json"), JSON.stringify({ port: 8080 }));
		const cwd = process.cwd();
		process.chdir(dir);
		try {
			const config = await runExample(
				introExample,
				["Fiber", "readFile"],
				[Fiber, readFile],
				"return config;",
			);
			assert.deepEqual(config, { port: 8080 });
		} finally {
			process.chdir(cwd);
		}
	});

	test("Usage, Run synchronous code in a fiber: fetch and parse a user", async () => {
		const server = createServer((req, res) => {
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ path: req.url, name: "user 1" }));
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const local = `http://127.0.0.1:${server.address().port}`;
		const localFetch = (url, init) =>
			fetch(`${local}${new URL(url).pathname}`, init);

		try {
			const user = await runExample(
				runExampleCode,
				["Fiber", "fetch"],
				[Fiber, localFetch],
				"return user;",
			);
			assert.deepEqual(user, { path: "/user/1", name: "user 1" });
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});

	test("Usage, Wrap async APIs once and Concurrency: priceFor through a wrapped findOne", async () => {
		const app = fakeApp();
		const { priceFor, Products } = await runExample(
			wrapExample,
			["Fiber", "collection", "app"],
			[Fiber, collection, app],
			"return { priceFor, Products };",
		);

		const handler = app.routes.get("/price/:id");
		let sent;
		await handler(
			{ params: { id: "p1" } },
			{ json: (value) => (sent = value) },
		);
		assert.equal(sent, 100 * 1.21);

		const results = await runExample(
			concurrencyExample,
			["Fiber", "ids", "priceFor", "Products"],
			[Fiber, ["a", "b", "c"], priceFor, Products],
			"return results;",
		);
		assert.deepEqual(results, [100 * 1.21, 100 * 1.21, 100 * 1.21]);
	});

	test("API, Fiber.setRefusedAwaitHandler: the handler logs both errors", async () => {
		const warnings = [];
		const logger = { warn: (...args) => warnings.push(args) };
		try {
			await runExample(
				refusedAwaitExample,
				["Fiber", "logger"],
				[Fiber, logger],
			);

			const reason = new Error("rejected later");
			let rejectLater;
			const promise = new Promise((_, reject) => {
				rejectLater = reject;
			});
			let refusal;
			try {
				Fiber.await(promise);
			} catch (error) {
				refusal = error;
			}
			rejectLater(reason);
			await sleep(1);

			assert.equal(warnings.length, 1);
			assert.equal(warnings[0][0].reason, reason);
			assert.equal(warnings[0][0].refusal, refusal);
		} finally {
			Fiber.setRefusedAwaitHandler(undefined);
		}
	});
});
