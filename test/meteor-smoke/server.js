import { Fiber } from "@vlasky/fibers";
import { Meteor } from "meteor/meteor";
import { Mongo } from "meteor/mongo";
import { WebApp } from "meteor/webapp";

const required = require("@vlasky/fibers");
const Items = new Mongo.Collection("items");

Meteor.startup(async () => {
	const sum = await Fiber.run(() => {
		const a = Fiber.await(new Promise((ok) => setTimeout(() => ok(20), 20)));
		const b = Fiber.await(Promise.resolve(22));
		return a + b;
	});
	// Meteor APIs (Mongo, Meteor's environment) inside a fiber, several fibers interleaved.
	const counts = await Promise.all(
		[1, 2, 3].map((n) =>
			Fiber.run(() => {
				Fiber.await(Items.insertAsync({ n, at: new Date() }));
				return Fiber.await(Items.find({ n }).countAsync());
			}),
		),
	);
	const userId = await Fiber.run(() => {
		try {
			return Meteor.userId?.() ?? "no-accounts";
		} catch (e) {
			return `outside-method: ${e.message.slice(0, 40)}`;
		}
	});
	console.log(
		"FIBERS_SMOKE startup",
		JSON.stringify({
			sum,
			counts,
			sameModule: required.Fiber === Fiber,
			node: process.version,
			userId,
			stats: Fiber.stats(),
		}),
	);
});

WebApp.handlers.get("/fibers", async (_req, res) => {
	const value = await Fiber.run(() => {
		const doc = Fiber.await(Items.findOneAsync({ n: 2 }));
		return `${doc.n}-${Fiber.await(new Promise((ok) => setImmediate(() => ok("ok"))))}`;
	});
	res.end(`FIBERS ${value}`);
});
