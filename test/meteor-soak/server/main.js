// Server side of the Meteor soak test (scripts/meteor-soak.mjs copies it into a fresh app as
// server/main.js). It is written the way a Meteor 1.x/2.x app moved to Meteor 3 with
// @vlasky/fibers would be: methods, publications, HTTP handlers, hooks and timers start a fiber
// with Fiber.run and call synchronous helpers built with Fiber.wrap on Meteor's async APIs.
//
// Every operation carries a unique token from the client. The server checks its identity
// (Meteor.userId(), this.userId, this.connection.id, a Meteor.EnvironmentVariable and an
// AsyncLocalStorage store) before and after each suspension and returns what it saw; the client
// checks that against what it knows. A mismatch is a violation: logged as SOAK_VIOLATION,
// counted in /soak/stats and returned to the client as a "soak-violation" error.
//
// /soak/stats answers outside any fiber, so its Fiber.stats() sees the idle state between
// operations. The driver pauses the server's own background work (/soak/admin?pause=1) before
// it samples a drain.

import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { createHash } from "node:crypto";
import { Session as InspectorSession } from "node:inspector";
import Module, { createRequire } from "node:module";
import { join } from "node:path";
import vm from "node:vm";
import { Worker } from "node:worker_threads";
import { Fiber } from "@vlasky/fibers";
import { Accounts } from "meteor/accounts-base";
import { check, Match } from "meteor/check";
import { DDP } from "meteor/ddp";
import { Email } from "meteor/email";
import { Meteor } from "meteor/meteor";
import { Mongo } from "meteor/mongo";
import { Random } from "meteor/random";
import { WebApp } from "meteor/webapp";
import { GENERATION } from "./generation.js";

const settings = Meteor.settings.soak ?? {};
const bootId = Random.id();
const startedAt = Date.now();
const als = new AsyncLocalStorage();
const Tenant = new Meteor.EnvironmentVariable();

const Docs = new Mongo.Collection("soak_docs");
const Boards = new Mongo.Collection("soak_boards");
const Counters = new Mongo.Collection("soak_counters");
const Jobs = new Mongo.Collection("soak_jobs");
const Events = new Mongo.Collection("soak_events");
const Marks = new Mongo.Collection("soak_marks");
// One document per acknowledged write (crud lane, HTTP crud): a duplicate effect would be a
// duplicate key, and the count must match the client's acknowledgements at every drain.
const Ledger = new Mongo.Collection("soak_ledger");

// ---- bookkeeping -------------------------------------------------------------------------

const counters = {
	violations: 0,
	unhandledRejections: 0,
	uncaughtExceptions: 0,
	refusedUnexpected: 0,
	backgroundFailures: 0,
	expectedMethodErrorsLogged: 0,
	cleanupErrors: 0,
	workerUnexpectedExits: 0,
	workerRetireProblems: 0,
	refusalDuplicates: 0,
	unexpectedErrors: 0,
	contextChanged: 0,
	timerRanTwice: 0,
};
const recentViolations = [];
const pending = {
	background: 0,
	enrich: 0,
	observers: 0,
	streams: 0,
	streamFibers: 0,
	long: 0,
	housekeeping: 0,
	workerJobs: 0,
};
const hooks = {
	createUser: 0,
	validateLogin: 0,
	validateRejected: 0,
	onLogin: 0,
	onLoginFailure: 0,
	loginConnMismatch: 0,
};
const finallyCounts = new Map();
const jobRuns = new Map();
const errorSeen = new Map();
const refusalHandled = new Map();
const refusalChecked = new Set();
const processAcks = new Map();
const emails = new Map();
let paused = false;
let housekeepingTicks = 0;

function violation(where, token, problems) {
	counters.violations++;
	const text = `${where} [${token}]: ${problems.join("; ")}`;
	recentViolations.push(text);
	if (recentViolations.length > 20) recentViolations.shift();
	console.log(`SOAK_VIOLATION ${text}`);
	throw new Meteor.Error("soak-violation", text);
}

function assertThat(condition, where, token, problem) {
	if (!condition) violation(where, token, [problem]);
}

// The context a fiber runs in: its Meteor invocations, both context tokens and the job scope.
const contextKey = () => [
	DDP._CurrentMethodInvocation.get(),
	DDP._CurrentPublicationInvocation.get(),
	Tenant.get(),
	als.getStore(),
	jobAls.getStore(),
	Fiber.inFiber(),
];

function contextUnchanged(name, before) {
	const after = contextKey();
	const changed = [
		"method invocation",
		"publication invocation",
		"EnvironmentVariable",
		"AsyncLocalStorage",
		"job scope",
		"inFiber",
	].filter((_, i) => after[i] !== before[i]);
	if (changed.length === 0) return;
	counters.contextChanged++;
	const text = `context changed across a suspension in ${name}: ${changed.join(", ")}`;
	console.log(`SOAK_VIOLATION ${text}`);
	throw new Meteor.Error("soak-violation", text);
}

/**
 * Fiber.wrap, plus a check that the fiber resumes in exactly the context it suspended in, so a
 * wrong context that is restored before the method returns is still caught.
 */
// The highest live count seen just before a suspension (when concurrency is highest):
// fibersCreated must stay close to it, since finished fibers are reused.
let liveHighWater = 0;
function noteLive() {
	const { live } = Fiber.stats();
	if (live > liveHighWater) liveHighWater = live;
}

function checkedWrap(fn, name) {
	const wrapped = Fiber.wrap(fn);
	return function (...args) {
		noteLive();
		const before = contextKey();
		let out;
		try {
			out = wrapped.apply(this, args);
		} catch (error) {
			contextUnchanged(name, before);
			throw error;
		}
		contextUnchanged(name, before);
		return out;
	};
}

const wait = checkedWrap(
	(ms, value) => new Promise((ok) => setTimeout(ok, ms, value)),
	"wait",
);
const rand = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));

const jobAls = new AsyncLocalStorage();
const describeInvocation = (invocation) =>
	invocation
		? (invocation.soakToken ??
			`unnamed ${invocation._name ?? ""} on ${invocation.connection?.id}`)
		: null;
function contextSnapshot() {
	return {
		method: describeInvocation(DDP._CurrentMethodInvocation.get()),
		publication: describeInvocation(DDP._CurrentPublicationInvocation.get()),
		endpoint: Accounts._CurrentEndpointInvocation?.get() ? "set" : null,
		job: jobAls.getStore() ?? null,
		userId: currentUserId(),
	};
}

function currentUserId() {
	try {
		return Meteor.userId();
	} catch {
		return "<outside invocation>";
	}
}

/**
 * Identity checks around every suspension: the Meteor invocation the fiber runs in, the user
 * and connection it belongs to, and both context tokens.
 */
function verify(where, token, invocation, expect, current) {
	const problems = [];
	const userId = currentUserId();
	if (userId !== expect.userId)
		problems.push(`Meteor.userId() ${userId} != ${expect.userId}`);
	if (invocation.userId !== expect.userId)
		problems.push(`this.userId ${invocation.userId} != ${expect.userId}`);
	const connId = invocation.connection?.id ?? null;
	if (connId !== expect.connId)
		problems.push(`this.connection.id ${connId} != ${expect.connId}`);
	if (current && current.get() !== invocation)
		problems.push("the current invocation is another one");
	if (Tenant.get() !== token)
		problems.push(`EnvironmentVariable ${Tenant.get()} != ${token}`);
	if (als.getStore()?.token !== token)
		problems.push(`AsyncLocalStorage ${als.getStore()?.token} != ${token}`);
	if (!Fiber.inFiber()) problems.push("not in a fiber");
	if (problems.length > 0) violation(where, token, problems);
}

const plannedError = (error, token) =>
	error?.soakExpected === token ||
	(error instanceof Meteor.Error && /^soak-/.test(String(error.error)));

/** An exception nobody planned: logged (which fails the run) with where it happened. */
function unexpectedError(where, token, error) {
	counters.unexpectedErrors++;
	console.log(
		`SOAK_VIOLATION unexpected exception in ${where} [${token}]: ${error?.code ?? ""} ${error?.stack ?? error}`,
	);
}

/** Runs fn in a fiber inside the token's EnvironmentVariable and AsyncLocalStorage scopes. */
function inContext(token, fn) {
	return Tenant.withValue(token, () => als.run({ token }, () => Fiber.run(fn)));
}

/**
 * The legacy method shape: a plain function that starts a fiber and returns its promise.
 * fn(token, expect, ...args) runs in the fiber with `this` the method invocation.
 */
function legacyMethods(defs) {
	const methods = {};
	for (const [name, def] of Object.entries(defs)) {
		const { fn, unblock = false } =
			typeof def === "function" ? { fn: def } : def;
		methods[name] = function (token, ...args) {
			check(token, String);
			this.soakToken = token;
			if (unblock) this.unblock();
			const expect = {
				userId: this.userId,
				connId: this.connection?.id ?? null,
			};
			return inContext(token, () => {
				verify(
					`${name} entry`,
					token,
					this,
					expect,
					DDP._CurrentMethodInvocation,
				);
				let out;
				try {
					out = fn.call(this, token, expect, ...args);
				} catch (error) {
					// The identity must hold after a throw too, and only planned failures (the
					// errors lane's, soak-* Meteor.Errors) may leave a method.
					verify(
						`${name} after a throw`,
						token,
						this,
						expect,
						DDP._CurrentMethodInvocation,
					);
					if (!plannedError(error, token)) unexpectedError(name, token, error);
					throw error;
				}
				verify(
					`${name} exit`,
					token,
					this,
					expect,
					DDP._CurrentMethodInvocation,
				);
				return out;
			});
		};
	}
	Meteor.methods(methods);
}

// ---- synchronous collection layer (what replaced fibers-era sync Mongo calls) -------------

class SyncCollection {
	constructor(collection) {
		this.collection = collection;
		this.calls = 0;
	}
}
const syncImpl = {
	findOne(selector, options) {
		this.calls++;
		return this.collection.findOneAsync(selector, options);
	},
	insert(doc) {
		this.calls++;
		return this.collection.insertAsync(doc);
	},
	update(selector, modifier, options) {
		this.calls++;
		return this.collection.updateAsync(selector, modifier, options);
	},
	upsert(selector, modifier) {
		this.calls++;
		return this.collection.upsertAsync(selector, modifier);
	},
	remove(selector) {
		this.calls++;
		return this.collection.removeAsync(selector);
	},
	fetch(selector, options) {
		this.calls++;
		return this.collection.find(selector, options).fetchAsync();
	},
	count(selector) {
		this.calls++;
		return this.collection.find(selector).countAsync();
	},
};
for (const [name, impl] of Object.entries(syncImpl))
	SyncCollection.prototype[name] = checkedWrap(impl, `collection.${name}`);

const SyncDocs = new SyncCollection(Docs);
const SyncBoards = new SyncCollection(Boards);
const SyncCounters = new SyncCollection(Counters);
const SyncJobs = new SyncCollection(Jobs);
const SyncEvents = new SyncCollection(Events);
const SyncUsers = new SyncCollection(Meteor.users);
const SyncMarks = new SyncCollection(Marks);
const SyncLedger = new SyncCollection(Ledger);

// Shared code, as it would be written once for client and server.
function priceFor(repo, id) {
	const doc = repo.findOne({ _id: id });
	return doc ? Math.round(doc.n * 121) / 100 : null;
}

const callMethod = checkedWrap(
	(name, ...args) => Meteor.callAsync(name, ...args),
	"callMethod",
);
// Node's own fetch (undici, which parses HTTP with wasm). The app leaves out Meteor's `fetch`
// package on purpose: its export is assigned to the global `fetch`, replacing Node's with
// node-fetch for the whole server. node-fetch, the library behind that package, is covered by
// the "nodeFetch" mode instead.
const nodeFetch = require("node-fetch");
const syncFetch = checkedWrap(
	(url, options) => globalThis.fetch(url, options),
	"syncFetch",
);
const syncNodeFetch = checkedWrap(
	(url, options) => (nodeFetch.default ?? nodeFetch)(url, options),
	"syncNodeFetch",
);
const syncJson = checkedWrap((response) => response.json(), "syncJson");
const syncText = checkedWrap((response) => response.text(), "syncText");
const sendEmail = checkedWrap(
	(options) => Email.sendAsync(options),
	"sendEmail",
);
const createUser = checkedWrap(
	(options) => Accounts.createUserAsync(options),
	"createUser",
);
const setPassword = checkedWrap(
	(userId, password, options) =>
		Accounts.setPasswordAsync(userId, password, options),
	"setPassword",
);

// ---- accounts and hooks ------------------------------------------------------------------

const PASSWORD = settings.password ?? "soak-password";
const userCount = settings.users ?? 6;

Accounts.onCreateUser((_options, user) =>
	Fiber.run(() => {
		hooks.createUser++;
		wait(1);
		const existing = SyncUsers.count({ username: user.username });
		if (existing !== 0) throw new Meteor.Error("soak-duplicate-user");
		return { ...user, profile: { soakTag: `tag-${user.username}` } };
	}),
);

Accounts.validateLoginAttempt((attempt) =>
	Fiber.run(() => {
		hooks.validateLogin++;
		if (!attempt.allowed) return false;
		const user = attempt.user && SyncUsers.findOne({ _id: attempt.user._id });
		wait(rand(0, 3));
		if (user?.username === "soakblocked") {
			hooks.validateRejected++;
			countPerConnection(rejectedByConn, attempt.connection?.id);
			return false;
		}
		return true;
	}),
);

Accounts.onLogin((info) =>
	Fiber.run(() => {
		const connId = DDP._CurrentMethodInvocation.get()?.connection?.id;
		wait(rand(0, 3));
		const user = SyncUsers.findOne({ _id: info.user._id });
		const after = DDP._CurrentMethodInvocation.get()?.connection?.id;
		if (
			!user?.profile?.soakTag ||
			connId !== info.connection?.id ||
			after !== connId
		) {
			hooks.loginConnMismatch++;
			counters.violations++;
			console.log(
				`SOAK_VIOLATION onLogin: tag ${user?.profile?.soakTag} connection ${connId} ${after} ${info.connection?.id}`,
			);
		}
		hooks.onLogin++;
		countPerConnection(loginsByConn, info.connection?.id);
	}),
);

// Logins and refusals per connection id, compared with the client's own record at drains
// (then cleared): totals alone could hide a duplicate for one login and a miss for another.
const loginsByConn = new Map();
const rejectedByConn = new Map();
function countPerConnection(map, connId) {
	map.set(String(connId), (map.get(String(connId)) ?? 0) + 1);
}

Accounts.onLoginFailure(() => {
	hooks.onLoginFailure++;
});

// ---- email without a mail server: a custom transport records every message ---------------

Email.customTransport = (options) => {
	emails.set(options.subject, (emails.get(options.subject) ?? 0) + 1);
};

// ---- startup -----------------------------------------------------------------------------

let ready = false;
let replicaSet = null;
let selfConnection;

Meteor.startup(async () => {
	await Fiber.run(() => {
		if (settings.poolSize !== undefined) Fiber.setPoolSize(settings.poolSize);
		for (let i = 0; i < userCount; i++) ensureUser(`soak${i}`);
		ensureUser("soakblocked");
		const users = SyncUsers.fetch(
			{ username: /^soak/ },
			{ fields: { username: 1 } },
		);
		for (const user of users) {
			for (let b = 0; b < 4; b++) {
				SyncBoards.upsert(
					{ _id: `board-${user.username}-${b}` },
					{ $set: { owner: user._id, n: b + 1 } },
				);
			}
		}
		SyncCounters.upsert({ _id: "crud" }, { $set: { n: 0 } });
		SyncEvents.remove({});
		SyncJobs.remove({});
		SyncLedger.remove({});
		const hello = Fiber.await(Docs.rawDatabase().admin().command({ hello: 1 }));
		replicaSet = hello.setName ?? null;
	});
	selfConnection = DDP.connect(Meteor.absoluteUrl());
	startWorkers();
	Meteor.setInterval(housekeeping, 1000);
	ready = true;
	console.log(
		`SOAK_READY ${JSON.stringify({ bootId, generation: GENERATION, node: process.version, pid: process.pid, replicaSet, gc: typeof global.gc === "function" })}`,
	);
});

// accounts-password, or where it cannot be installed (Meteor 3.5/3.6 compile its argon2 on
// Windows, which fails on GitHub's runners) accounts-base with a login handler of its own: the
// same hooks (onCreateUser, validateLoginAttempt, onLogin) and resume logins either way.
const passwordAccounts = Boolean(Package["accounts-password"]);
const insertUserDoc = checkedWrap(
	(options, user) => Accounts.insertUserDoc(options, user),
	"insertUserDoc",
);
const passwordDigest = createHash("sha256").update(PASSWORD).digest("hex");
if (!passwordAccounts)
	Accounts.registerLoginHandler("soak", (options) =>
		Fiber.run(() => {
			if (options.soakUser === undefined) return undefined;
			const user = SyncUsers.findOne({ username: options.soakUser });
			if (!user || options.soakSecret !== passwordDigest)
				return { error: new Meteor.Error(403, "Something went wrong.") };
			return { userId: user._id };
		}),
	);

function ensureUser(username) {
	const user = SyncUsers.findOne({ username });
	if (!passwordAccounts) {
		if (!user) insertUserDoc({}, { username });
		return;
	}
	// A reused app keeps its users: give them this run's password.
	if (user) setPassword(user._id, PASSWORD, { logout: false });
	else createUser({ username, password: PASSWORD });
}

function housekeeping() {
	if (paused) return;
	pending.housekeeping++;
	Fiber.run(() => {
		SyncCounters.findOne({ _id: "crud" });
		housekeepingTicks++;
	})
		.catch((error) => {
			counters.backgroundFailures++;
			console.log(`SOAK_VIOLATION housekeeping: ${error.message}`);
		})
		.finally(() => pending.housekeeping--);
}

// ---- process listeners -------------------------------------------------------------------

function onSoakEvent(event) {
	const entry = processAcks.get(event.id) ?? { count: 0 };
	processAcks.set(event.id, entry);
	const handle = () => {
		wait(rand(0, 3));
		entry.count++;
		entry.inFiberAtEntry = event.inFiberAtEntry;
	};
	event.inFiberAtEntry = Fiber.inFiber();
	if (Fiber.inFiber()) handle();
	else
		entry.promise = Fiber.run(handle).catch((error) => {
			entry.error = error.message;
		});
}
process.on("soak-event", onSoakEvent);

process.on("unhandledRejection", (reason) => {
	if (reason?.soakProbe) {
		const entry = processAcks.get(reason.soakProbe) ?? { count: 0 };
		processAcks.set(reason.soakProbe, entry);
		entry.promise = Fiber.run(() => {
			wait(1);
			entry.count++;
		});
		return;
	}
	counters.unhandledRejections++;
	console.log(`SOAK_UNHANDLED_REJECTION ${reason?.stack ?? reason}`);
});

process.on("uncaughtException", (error) => {
	if (error?.soakProbe) {
		const entry = processAcks.get(error.soakProbe) ?? { count: 0 };
		processAcks.set(error.soakProbe, entry);
		entry.promise = Fiber.run(() => {
			wait(1);
			entry.count++;
		});
		return;
	}
	counters.uncaughtExceptions++;
	console.log(`SOAK_UNCAUGHT_EXCEPTION ${error?.stack ?? error}`);
});

Fiber.setRefusedAwaitHandler((reason, refusal) => {
	if (reason?.soakProbe) {
		if (refusalChecked.has(reason.soakProbe)) {
			// The client already checked this probe's callbacks: a second one is a duplicate.
			counters.refusalDuplicates++;
			console.log(
				`SOAK_VIOLATION refused-await handler called again for ${reason.soakProbe}`,
			);
			return;
		}
		const key = `${reason.soakProbe}:${refusal?.code}`;
		refusalHandled.set(key, (refusalHandled.get(key) ?? 0) + 1);
		return;
	}
	counters.refusedUnexpected++;
	console.log(
		`SOAK_REFUSED_UNEXPECTED ${refusal?.code} ${reason?.stack ?? reason}`,
	);
});

// Expected method failures (plain Errors, duplicate keys, Match failures thrown by the errors
// lane) are logged by Meteor with their stacks: count those instead of flooding the log.
const originalDebug = Meteor._debug;
let droppedLast = false;
Meteor._debug = function (...args) {
	const first = typeof args[0] === "string" ? args[0] : "";
	// Only the errors lane's planned failures (marked SOAK_EXPECTED) are dropped, and the
	// "Sanitized and reported" message Meteor prints right after each of them.
	if (
		args.some((a) => typeof a === "string" && a.includes("SOAK_EXPECTED")) ||
		(droppedLast && first.startsWith("Sanitized and reported to the client as"))
	) {
		droppedLast = !first.startsWith("Sanitized");
		counters.expectedMethodErrorsLogged++;
		return;
	}
	droppedLast = false;
	return originalDebug.apply(this, args);
};

// ---- graceful shutdown -------------------------------------------------------------------

let shuttingDown = false;
function gracefulShutdown(how) {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(
		`SOAK_SHUTDOWN begin ${JSON.stringify({ how, live: Fiber.stats().live, long: pending.long, streamFibers: pending.streamFibers })}`,
	);
	Fiber.run(() => {
		SyncMarks.upsert(
			{ _id: `shutdown-${bootId}` },
			{ $set: { at: Date.now(), how } },
		);
		wait(50);
		return SyncMarks.findOne({ _id: `shutdown-${bootId}` });
	}).then(
		(mark) => {
			// Exit only once the line is written: a pipe write can be cut off by process.exit().
			process.stdout.write(
				`SOAK_SHUTDOWN done ${JSON.stringify({ marked: mark?.how === how, live: Fiber.stats().live })}\n`,
				() => process.exit(0),
			);
		},
		(error) => {
			process.stdout.write(`SOAK_SHUTDOWN failed ${error.stack}\n`, () =>
				process.exit(3),
			);
		},
	);
}
// When the driver tears the app down it stops Mongo at the same time: then exit at once
// instead of waiting for Mongo in the graceful path (/soak/admin?teardown=1).
let teardown = false;
process.on("SIGTERM", () => {
	if (teardown) process.exit(0);
	gracefulShutdown("SIGTERM");
});

// ---- methods -----------------------------------------------------------------------------

legacyMethods({
	"soak.ping"(token, expect) {
		wait(0);
		return { token, ...expect };
	},

	"soak.echo"(token, expect) {
		wait(rand(0, 2));
		return { token, ...expect };
	},

	"soak.inner"(token, expect, outerToken) {
		// Called from soak.calls: the caller's scopes are visible before inContext replaced them.
		wait(rand(0, 2));
		return { token, outerToken, ...expect };
	},

	"soak.crud"(token, expect, args) {
		check(args, { value: Number });
		const { userId } = expect;
		SyncDocs.insert({ _id: token, owner: userId, value: args.value, rev: 0 });
		let doc = SyncDocs.findOne({ _id: token });
		assertThat(
			doc?.owner === userId,
			"crud insert",
			token,
			`owner ${doc?.owner}`,
		);
		SyncDocs.update(
			{ _id: token },
			{ $inc: { rev: 1 }, $set: { twice: args.value * 2 } },
		);
		wait(rand(0, 10));
		doc = SyncDocs.findOne({ _id: token });
		assertThat(
			doc?.rev === 1 && doc.twice === args.value * 2 && doc.owner === userId,
			"crud update",
			token,
			`doc ${JSON.stringify(doc)}`,
		);
		const mine = SyncDocs.fetch({ owner: userId }, { limit: 50 });
		assertThat(
			mine.every((d) => d.owner === userId),
			"crud fetch",
			token,
			"another user's document",
		);
		assertThat(
			mine.some((d) => d._id === token),
			"crud fetch",
			token,
			"own document missing",
		);
		SyncCounters.update({ _id: "crud" }, { $inc: { n: 1 } });
		SyncLedger.insert({ _id: token });
		SyncDocs.remove({ _id: token });
		assertThat(
			!SyncDocs.findOne({ _id: token }),
			"crud remove",
			token,
			"still there",
		);
		return { token, ...expect, rev: doc.rev, value: doc.value };
	},

	"soak.context"(token, expect) {
		const recheck = (where) =>
			verify(where, token, this, expect, DDP._CurrentMethodInvocation);
		wait(rand(0, 5));
		recheck("context after timer");
		SyncBoards.findOne({ owner: expect.userId });
		recheck("context after mongo");
		const rejection = new Error(`rejected-${token}`);
		let caught = null;
		try {
			Fiber.await(Promise.reject(rejection));
		} catch (error) {
			caught = error;
		}
		assertThat(
			caught === rejection,
			"context reject",
			token,
			`caught ${caught}`,
		);
		recheck("context after rejection");
		const inner = `${token}:inner`;
		Tenant.withValue(inner, () =>
			als.run({ token: inner }, () => {
				wait(rand(0, 3));
				assertThat(
					Tenant.get() === inner,
					"context nested",
					token,
					`${Tenant.get()}`,
				);
				assertThat(
					als.getStore()?.token === inner,
					"context nested als",
					token,
					"lost",
				);
			}),
		);
		recheck("context after nested scope");
		const unwind = new Error("unwind");
		let unwound = null;
		try {
			Tenant.withValue(inner, () => {
				wait(1);
				throw unwind;
			});
		} catch (error) {
			unwound = error;
		}
		assertThat(
			unwound === unwind,
			"context unwind",
			token,
			`caught ${unwound}`,
		);
		recheck("context after throw in nested scope");
		// Large short-lived allocations so that collections happen while fibers are parked.
		const junk = Array.from({ length: 2000 }, (_, i) => ({ i, token }));
		wait(rand(0, 3));
		assertThat(junk[1999].token === token, "context junk", token, "corrupted");
		recheck("context after allocation");
		return { token, ...expect };
	},

	"soak.wrap"(token, expect, boardId) {
		const before = SyncBoards.calls;
		const price = priceFor(SyncBoards, boardId);
		assertThat(
			SyncBoards.calls - before >= 1,
			"wrap calls",
			token,
			"no underlying call",
		);
		const immediate = Fiber.wrap((x) => x * 2)(21);
		assertThat(immediate === 42, "wrap immediate", token, `${immediate}`);
		const receiver = {
			tag: token,
			get: Fiber.wrap(function (delay) {
				return new Promise((ok) => setTimeout(ok, delay, this.tag));
			}),
		};
		assertThat(
			receiver.get(rand(0, 3)) === token,
			"wrap receiver",
			token,
			"lost this",
		);
		let underlying = 0;
		const failing = Fiber.wrap(() => {
			underlying++;
			return Promise.reject(new Meteor.Error("wrapped", token));
		});
		try {
			failing();
			violation("wrap reject", token, ["no throw"]);
		} catch (error) {
			assertThat(
				error.reason === token,
				"wrap reject",
				token,
				`${error.reason}`,
			);
		}
		assertThat(
			underlying === 1,
			"wrap reject",
			token,
			`${underlying} underlying calls`,
		);
		return { token, ...expect, price };
	},

	"soak.boardBump"(token, expect, boardId) {
		const board = SyncBoards.findOne({ _id: boardId });
		assertThat(
			board?.owner === expect.userId,
			"boardBump",
			token,
			`owner ${board?.owner}`,
		);
		SyncBoards.update({ _id: boardId }, { $set: { stamp: token } });
		return { token, ...expect };
	},

	"soak.errors"(token, expect, kind) {
		// Every planned failure is marked (soakExpected, and SOAK_EXPECTED in its message, which
		// the log filter looks for). The method wrapper treats any other exception as a
		// violation, so an unexpected error (an ERR_FIBER_* after a resume, say) cannot pass for
		// the planned one just because Meteor sanitises both to the same 500.
		const plain = () =>
			Object.assign(new Error(`SOAK_EXPECTED ${kind} ${token}`), {
				soakExpected: token,
			});
		try {
			switch (kind) {
				case "meteorBefore":
					throw new Meteor.Error("soak-expected", kind, { token });
				case "meteorAfter":
					wait(rand(0, 3));
					SyncBoards.findOne({ owner: expect.userId });
					throw new Meteor.Error("soak-expected", kind, { token });
				case "plainBefore":
					throw plain();
				case "plainAfter":
					wait(rand(0, 3));
					throw plain();
				case "wrappedReject":
					checkedWrap(
						() =>
							Promise.reject(
								new Meteor.Error("soak-expected", kind, { token }),
							),
						"rejecting helper",
					)();
					break;
				case "duplicateKey":
					SyncMarks.insert({ _id: `dup-${token}` });
					try {
						SyncMarks.insert({ _id: `dup-${token}` });
					} catch (error) {
						if (error.code !== 11000) throw error;
						throw Object.assign(
							new Error(`SOAK_EXPECTED duplicateKey ${token}: ${error.code}`),
							{ soakExpected: token },
						);
					} finally {
						SyncMarks.remove({ _id: `dup-${token}` });
					}
					break;
				case "checkFail":
					wait(1);
					try {
						check(kind, Number);
					} catch (error) {
						if (error.errorType !== "Match.Error") throw error;
						error.message = `SOAK_EXPECTED checkFail ${token}: ${error.message}`;
						error.stack = `${error.message}\n${String(error.stack).split("\n").slice(1).join("\n")}`;
						error.soakExpected = token;
						throw error;
					}
					break;
				default:
					throw new Meteor.Error("soak-bad-kind", kind);
			}
			errorSeen.set(token, "returned");
			return { token, unexpected: "returned" };
		} catch (error) {
			const planned =
				error.soakExpected === token ||
				(error.error === "soak-expected" && error.details?.token === token);
			errorSeen.set(
				token,
				planned ? kind : `unexpected ${error.code ?? error.name}`,
			);
			throw error;
		} finally {
			finallyCounts.set(token, (finallyCounts.get(token) ?? 0) + 1);
		}
	},

	"soak.finallyCount"(token, expect, of) {
		const n = finallyCounts.get(of) ?? 0;
		const thrown = errorSeen.get(of) ?? null;
		finallyCounts.delete(of);
		errorSeen.delete(of);
		return { token, ...expect, n, thrown };
	},

	"soak.unblockSlow": {
		unblock: true,
		fn(token, expect) {
			const gate = gates.get(token) ?? makeGate(token);
			const released = Fiber.await(
				Promise.race([
					gate.promise,
					new Promise((ok) => setTimeout(ok, 10_000, false)),
				]),
			);
			gates.delete(token);
			assertThat(
				released === true,
				"unblock",
				token,
				"the fast call never ran while this one waited",
			);
			return { token, ...expect };
		},
	},

	"soak.unblockFast"(token, expect, slowToken) {
		const gate = gates.get(slowToken);
		assertThat(
			gate !== undefined,
			"unblock fast",
			token,
			"slow call not waiting",
		);
		gate.release(true);
		return { token, ...expect };
	},

	"soak.blockSlow"(token, expect) {
		blocking.set(token, "entered");
		wait(rand(20, 60));
		blocking.set(token, "exited");
		return { token, ...expect };
	},

	"soak.blockFast"(token, expect, slowToken) {
		const state = blocking.get(slowToken);
		blocking.delete(slowToken);
		assertThat(
			state === "exited",
			"blocking order",
			token,
			`slow call ${state}`,
		);
		return { token, ...expect };
	},

	"soak.background"(token, expect) {
		const owner = expect.userId;
		// The publication invocation this method itself runs with: null, unless Meteor leaked
		// one into it (an unblocking publication of the connection). Its timer callbacks may
		// show exactly that one and no other.
		const methodPublication = describeInvocation(
			DDP._CurrentPublicationInvocation.get(),
		);
		const jobs = [`${token}-defer`, `${token}-timeout`];
		const job = (id) => () => {
			const inFiberAtEntry = Fiber.inFiber();
			const entry = contextSnapshot();
			// Each callback must run once: a second run, even after the client has checked and
			// removed the job record, is a violation. The last 2000 job ids are kept (about two
			// minutes of jobs), a bounded history so that it does not show up as heap growth.
			const runs = (jobRuns.get(id) ?? 0) + 1;
			jobRuns.set(id, runs);
			if (jobRuns.size > 2000) jobRuns.delete(jobRuns.keys().next().value);
			if (runs > 1) {
				counters.timerRanTwice++;
				console.log(`SOAK_VIOLATION timer callback ${id} ran ${runs} times`);
			}
			pending.background++;
			// jobAls marks this callback's own context: if a resumed fiber ran in another
			// context, the snapshots show whose.
			jobAls
				.run(id, () =>
					Fiber.run(() => {
						const before = contextSnapshot();
						wait(rand(0, 5));
						const after = contextSnapshot();
						SyncJobs.upsert(
							{ _id: id },
							{
								$inc: { runs: 1 },
								$set: {
									owner,
									tenant: Tenant.get(),
									alsToken: als.getStore()?.token,
									inFiberAtEntry,
									userIdInTimer: currentUserId(),
									entry,
									before,
									after,
								},
							},
						);
					}),
				)
				.catch((error) => {
					counters.backgroundFailures++;
					console.log(`SOAK_VIOLATION background ${id}: ${error.message}`);
				})
				.finally(() => pending.background--);
		};
		Meteor.defer(job(jobs[0]));
		Meteor.setTimeout(job(jobs[1]), rand(10, 100));
		return { token, ...expect, jobs, methodPublication };
	},

	"soak.jobs"(token, expect, ids) {
		const found = SyncJobs.fetch({ _id: { $in: ids } });
		if (found.length === ids.length) SyncJobs.remove({ _id: { $in: ids } });
		return { token, ...expect, found };
	},

	"soak.long": {
		unblock: true,
		fn(token, expect, ms) {
			pending.long++;
			try {
				const seed = createHash("sha256").update(token).digest();
				const buffer = Buffer.alloc(64 * 1024);
				for (let i = 0; i < buffer.length; i++)
					buffer[i] = seed[i % 32] ^ (i & 0xff);
				const graph = {
					token,
					list: Array.from({ length: 200 }, (_, i) => `${token}-${i}`),
				};
				const started = performance.now(); // monotonic: immune to clock steps
				wait(ms);
				const elapsed = Math.round(performance.now() - started);
				let ok = graph.token === token && graph.list[199] === `${token}-199`;
				for (let i = 0; ok && i < buffer.length; i++)
					ok = buffer[i] === (seed[i % 32] ^ (i & 0xff));
				assertThat(ok, "long", token, "stack-held data changed while parked");
				return { token, ...expect, ms, elapsed };
			} finally {
				pending.long--;
			}
		},
	},

	"soak.burst": {
		unblock: true,
		fn(token, expect, n) {
			let open;
			const gate = new Promise((ok) => {
				open = ok;
			});
			let started = 0;
			let peak = 0;
			const children = Array.from({ length: n }, (_, i) =>
				Fiber.run(() => {
					started++;
					if (started === n) {
						peak = Fiber.stats().live;
						open();
					}
					const mine = `${token}/${i}`;
					noteLive();
					Fiber.await(gate);
					wait(rand(0, 20));
					assertThat(
						Tenant.get() === token,
						"burst child",
						token,
						"lost context",
					);
					return mine;
				}),
			);
			const results = Fiber.await(Promise.all(children));
			assertThat(
				results.every((r, i) => r === `${token}/${i}`),
				"burst",
				token,
				"a child returned another child's value",
			);
			return { token, ...expect, n, peak };
		},
	},

	"soak.fanout"(token, expect, width, depth, failAt) {
		let leaves = 0;
		// mine: the EnvironmentVariable value this node runs with (the token at the root).
		const node = (path, level, mine) => {
			const sentinel = { path, token };
			if (level === depth) {
				wait(rand(0, 8));
				assertThat(
					sentinel.path === path,
					"fanout leaf",
					token,
					"stack data changed",
				);
				if (path === failAt) throw new Error(`fanout-fail ${path}`);
				leaves++;
				return 1;
			}
			const kids = Array.from({ length: width }, (_, i) =>
				Fiber.run(() => {
					const childValue = `${token}/${path}.${i}`;
					assertThat(
						Tenant.get() === mine,
						"fanout child",
						token,
						"parent context missing",
					);
					return Tenant.withValue(childValue, () => {
						const r = node(`${path}.${i}`, level + 1, childValue);
						assertThat(
							Tenant.get() === childValue,
							"fanout child",
							token,
							"child context lost",
						);
						return r;
					});
				}),
			);
			const settled = Fiber.await(Promise.allSettled(kids));
			assertThat(
				Tenant.get() === mine,
				"fanout parent",
				token,
				"child context leaked",
			);
			assertThat(
				sentinel.path === path,
				"fanout node",
				token,
				"stack data changed",
			);
			return settled.reduce(
				(sum, r) => sum + (r.status === "fulfilled" ? r.value : 0),
				0,
			);
		};
		const sum = node("r", 0, token);
		return { token, ...expect, sum, leaves };
	},

	"soak.calls"(token, expect) {
		const inner = callMethod("soak.inner", `${token}:i`, token);
		assertThat(
			inner.token === `${token}:i` &&
				inner.userId === expect.userId &&
				inner.connId === expect.connId,
			"Meteor.callAsync",
			token,
			JSON.stringify(inner),
		);
		const echo = Fiber.await(
			selfConnection.callAsync("soak.echo", `${token}:s2s`),
		);
		assertThat(
			echo.token === `${token}:s2s` &&
				echo.userId === null &&
				echo.connId !== expect.connId,
			"DDP.connect self",
			token,
			JSON.stringify(echo),
		);
		return { token, ...expect, inner, echo };
	},

	"soak.email"(token, expect) {
		const user = expect.userId && SyncUsers.findOne({ _id: expect.userId });
		sendEmail({
			to: `${user?.username ?? "anonymous"}@example.invalid`,
			from: "soak@example.invalid",
			subject: token,
			text: `soak ${token}`,
		});
		const n = emails.get(token);
		emails.delete(token);
		return { token, ...expect, n };
	},

	"soak.fetch"(token, expect, mode) {
		return { token, ...expect, ...outboundFetch(token, mode) };
	},

	"soak.stream"(token, expect, n) {
		const stream = Events.rawCollection().watch([
			{ $match: { operationType: "insert", "fullDocument.tag": token } },
		]);
		pending.streams++;
		const tags = [];
		let dangling;
		try {
			Fiber.await(stream.tryNext()); // opens the cursor before the writes
			for (let i = 0; i < n; i++) SyncEvents.insert({ tag: token, seq: i });
			for (let i = 0; i < n; i++) {
				const next = stream.next();
				const event = Fiber.await(
					Promise.race([
						next,
						new Promise((ok) => setTimeout(ok, 10_000, null)),
					]),
				);
				assertThat(
					event !== null,
					"change stream",
					token,
					`event ${i} not delivered`,
				);
				tags.push(event.fullDocument.seq);
			}
			// A bounded wait that times out: nothing more is written.
			dangling = stream.next();
			dangling.catch(() => {});
			const none = Fiber.await(
				Promise.race([
					dangling,
					new Promise((ok) => setTimeout(ok, 200, "timeout")),
				]),
			);
			assertThat(
				none === "timeout",
				"change stream",
				token,
				"unexpected extra event",
			);
		} finally {
			Fiber.await(stream.close());
			pending.streams--;
			SyncEvents.remove({ tag: token });
		}
		assertThat(
			tags.join() === Array.from({ length: n }, (_, i) => i).join(),
			"change stream order",
			token,
			tags.join(),
		);
		return { token, ...expect, n: tags.length };
	},

	"soak.emit"(token, expect, tag, n) {
		for (let i = 0; i < n; i++) SyncEvents.insert({ tag, seq: i });
		return { token, ...expect };
	},

	"soak.cleanupEvents"(token, expect, tag) {
		SyncEvents.remove({ tag });
		return { token, ...expect };
	},

	"soak.worker"(token, expect, n) {
		const result = Fiber.await(runWorkerJob({ token, n, ms: rand(1, 30) }));
		assertThat(
			result.token === token &&
				result.results.length === n &&
				result.results.every((r, i) => r === `${token}/${i}`),
			"worker",
			token,
			JSON.stringify(result).slice(0, 200),
		);
		return { token, ...expect, worker: result.worker, stats: result.stats };
	},

	"soak.refusal"(token, expect, kind) {
		return { token, ...expect, ...refusalProbe(token, kind) };
	},

	"soak.refusalHandled"(token, expect, of) {
		// Wait (up to 3 s) for the late rejection to reach the handler, then close the probe:
		// a later call of the handler for it counts as a duplicate.
		const keys = () =>
			[...refusalHandled.keys()].filter((k) => k.startsWith(`${of}:`));
		for (let i = 0; i < 150 && keys().length === 0; i++) wait(20);
		refusalChecked.add(of);
		// The last 20,000 checked probes are kept (about 1.5 MiB once full, so the history does
		// not keep growing the heap over hours); a duplicate callback arriving after 20,000
		// further probes would no longer be recognised.
		if (refusalChecked.size > 20_000)
			refusalChecked.delete(refusalChecked.values().next().value);
		const out = {};
		for (const key of keys()) {
			out[key.slice(of.length + 1)] = refusalHandled.get(key);
			refusalHandled.delete(key);
		}
		return { token, ...expect, handled: out };
	},

	"soak.leakProbe"(token, expect) {
		// What a Meteor timer callback of this method sees (meteorUnblockLeak lane).
		const seen = Fiber.await(
			new Promise((ok) => Meteor.defer(() => ok(contextSnapshot()))),
		);
		return { token, ...expect, seen };
	},

	"soak.whoami"(token, expect) {
		const user = expect.userId && SyncUsers.findOne({ _id: expect.userId });
		return { token, ...expect, username: user?.username ?? null };
	},
});

const gates = new Map();
const blocking = new Map();
function makeGate(token) {
	let release;
	const promise = new Promise((ok) => {
		release = ok;
	});
	const gate = { promise, release };
	gates.set(token, gate);
	return gate;
}
// ---- outbound fetch ----------------------------------------------------------------------

function outboundFetch(token, mode) {
	const base = settings.upstream;
	const q = `token=${encodeURIComponent(token)}`;
	switch (mode) {
		case "ok": {
			const res = syncFetch(`${base}/echo?${q}&delay=${rand(0, 50)}`);
			return { status: res.status, body: syncJson(res) };
		}
		case "nodeFetch": {
			const res = syncNodeFetch(`${base}/echo?${q}&delay=${rand(0, 20)}`);
			return { status: res.status, body: syncJson(res) };
		}
		case "chunked": {
			const res = syncFetch(`${base}/chunked?${q}`);
			return { status: res.status, body: syncJson(res) };
		}
		case "503": {
			const res = syncFetch(`${base}/status503?${q}`);
			return { status: res.status, body: syncJson(res) };
		}
		case "malformed": {
			const res = syncFetch(`${base}/malformed?${q}`);
			try {
				syncJson(res);
				return { status: res.status, error: null };
			} catch (error) {
				return { status: res.status, error: error.name };
			}
		}
		case "timeout": {
			try {
				const res = syncFetch(`${base}/stall?${q}`, {
					signal: AbortSignal.timeout(300),
				});
				return { status: res.status, error: null, text: syncText(res) };
			} catch (error) {
				return { error: error.name };
			}
		}
		default:
			throw new Meteor.Error("soak-bad-mode", mode);
	}
}

// ---- refusal probes, from real Meteor code paths -----------------------------------------

let probeCalls = 0;
const wrappedProbe = Fiber.wrap(() => {
	probeCalls++;
	return Promise.resolve(1);
});
globalThis.__soakInspectorProbe = () => {
	try {
		wrappedProbe();
		return "suspended";
	} catch (error) {
		return error.code;
	}
};
globalThis.__soakFiber = Fiber;
let requireProbeBusy = false;

function postSync(session, method, params) {
	let out;
	session.post(method, params, (error, result) => {
		out = error ?? result;
	});
	return out;
}

function refusalProbe(token, kind) {
	const before = probeCalls;
	let code;
	const codeOf = (fn) => {
		try {
			fn();
			return "no error";
		} catch (error) {
			return error.code ?? error.name;
		}
	};
	switch (kind) {
		case "outsideFiber":
			code = Fiber.await(
				new Promise((ok) =>
					Meteor.setTimeout(() => ok(codeOf(() => wrappedProbe())), 1),
				),
			);
			break;
		case "asyncScope":
			code = new AsyncResource("soak-probe").runInAsyncScope(() =>
				codeOf(() => wrappedProbe()),
			);
			break;
		case "vm": {
			const box = { f: wrappedProbe, out: null };
			vm.runInNewContext(
				"try { f(); out = 'no error' } catch (e) { out = e.code }",
				box,
			);
			code = box.out;
			break;
		}
		case "inspector": {
			const session = new InspectorSession();
			session.connect();
			try {
				const result = postSync(session, "Runtime.evaluate", {
					expression: "globalThis.__soakInspectorProbe()",
					returnByValue: true,
				});
				code = result?.result?.value;
			} finally {
				session.disconnect();
			}
			break;
		}
		case "runReturnedPromise":
			code = Fiber.await(
				Fiber.run(async () => 1).then(
					() => "resolved",
					(e) => e.code,
				),
			);
			break;
		case "runReturnedPromiseLate":
			code = Fiber.await(
				Fiber.run(() => {
					wait(1);
					const p = new Promise((_, reject) =>
						setTimeout(
							reject,
							5,
							Object.assign(new Error("late"), { soakProbe: token }),
						),
					);
					return p;
				}).then(
					() => "resolved",
					(e) => e.code,
				),
			);
			break;
		case "lateReject":
			code = new AsyncResource("soak-probe").runInAsyncScope(() =>
				codeOf(() =>
					Fiber.await(
						new Promise((_, reject) =>
							setTimeout(
								reject,
								5,
								Object.assign(new Error("late"), { soakProbe: token }),
							),
						),
					),
				),
			);
			break;
		case "requireInProgress": {
			if (requireProbeBusy) return { skipped: true };
			requireProbeBusy = true;
			try {
				const req = createRequire(
					join(settings.appDir, ".soak", "probe-slow.cjs"),
				);
				// The cache key is the resolved (real) path: on macOS the temp directory is a
				// symlink, on Windows it may be a short 8.3 name.
				const file = req.resolve("./probe-slow.cjs");
				delete req.cache[file];
				const first = Fiber.run(() => req(file));
				// The first fiber is now waiting in the module's top level.
				code = codeOf(() => req(file));
				const exports = Fiber.await(first);
				assertThat(
					exports?.value === "probe-loaded",
					"require probe",
					token,
					JSON.stringify(exports),
				);
				delete req.cache[file];
			} finally {
				requireProbeBusy = false;
			}
			break;
		}
		case "stackSizeLocked":
			code = codeOf(() => Fiber.setStackSize(Fiber.stats().stackSize * 2));
			break;
		default:
			throw new Meteor.Error("soak-bad-kind", kind);
	}
	const underlying = probeCalls - before;
	// The fiber still suspends normally afterwards.
	const after = wait(1, "ok");
	return { code, underlying, after };
}

// ---- publications ------------------------------------------------------------------------

function verifyPub(where, token, sub, expect) {
	verify(where, token, sub, expect, DDP._CurrentPublicationInvocation);
}

Meteor.publish("soak.board", function (token, unblockFirst = false) {
	check(token, String);
	check(unblockFirst, Boolean);
	this.soakToken = token;
	if (!this.userId) throw new Meteor.Error("soak-denied", "login required");
	// unblockFirst: this.unblock() before the lookup and its suspension, as legacy publications
	// do. Only the connections marked for it ask for this, since Meteor's ddp-server then leaks
	// this publication's invocation into later methods of the connection
	// (test/meteor-soak/README.md); the client attributes that on those connections only.
	if (unblockFirst) this.unblock();
	const expect = { userId: this.userId, connId: this.connection?.id ?? null };
	return inContext(token, () => {
		verifyPub("board entry", token, this, expect);
		const user = SyncUsers.findOne(
			{ _id: this.userId },
			{ fields: { username: 1 } },
		);
		wait(rand(0, 10));
		verifyPub("board after wait", token, this, expect);
		const price = priceFor(SyncBoards, `board-${user.username}-0`);
		assertThat(price !== null, "board price", token, "own board missing");
		return Boards.find(
			{ owner: this.userId },
			{ fields: { owner: 1, n: 1, stamp: 1 } },
		);
	});
});

// The board publication with this.unblock(), only for the meteorUnblockLeak lane.
Meteor.publish("soak.boardUnblock", function (token) {
	check(token, String);
	this.soakToken = token;
	if (!this.userId) throw new Meteor.Error("soak-denied", "login required");
	const expect = { userId: this.userId, connId: this.connection?.id ?? null };
	return inContext(token, () => {
		// Wait first, so that the lane's method is already queued when unblock() runs: that is
		// when Meteor processes it inside this publication's context.
		wait(20);
		this.unblock();
		verifyPub("boardUnblock after wait", token, this, expect);
		return Boards.find({ owner: this.userId }, { fields: { owner: 1, n: 1 } });
	});
});

Meteor.publish("soak.denied", (token) => {
	check(token, String);
	return inContext(token, () => {
		wait(rand(0, 5));
		throw new Meteor.Error("soak-denied", token);
	});
});

const SyncObserve = {
	changes: checkedWrap(
		(cursor, callbacks) => cursor.observeChangesAsync(callbacks),
		"observeChangesAsync",
	),
	observe: checkedWrap(
		(cursor, callbacks) => cursor.observeAsync(callbacks),
		"observeAsync",
	),
};

Meteor.publish("soak.manual", function (token, mode) {
	check(token, String);
	this.soakToken = token;
	check(mode, Match.OneOf("changes", "observe"));
	const sub = this;
	if (!sub.userId) throw new Meteor.Error("soak-denied", "login required");
	const expect = { userId: sub.userId, connId: sub.connection?.id ?? null };
	return inContext(token, () => {
		verifyPub("manual entry", token, sub, expect);
		const enrich = (id, owner) => {
			pending.enrich++;
			Fiber.run(() => {
				const user = SyncUsers.findOne(
					{ _id: owner },
					{ fields: { username: 1 } },
				);
				wait(rand(0, 5));
				sub.changed("soak_manual", id, { enriched: user?.username ?? null });
			})
				.catch((error) => {
					counters.backgroundFailures++;
					console.log(`SOAK_VIOLATION manual enrich: ${error.message}`);
				})
				.finally(() => pending.enrich--);
		};
		const cursor = Boards.find(
			{ owner: sub.userId },
			{ fields: { owner: 1, n: 1, stamp: 1 } },
		);
		let handle;
		if (mode === "changes") {
			handle = SyncObserve.changes(cursor, {
				added(id, fields) {
					sub.added("soak_manual", id, { ...fields, enriched: false });
					enrich(id, fields.owner);
				},
				changed(id, fields) {
					sub.changed("soak_manual", id, fields);
				},
				removed(id) {
					sub.removed("soak_manual", id);
				},
			});
		} else {
			handle = SyncObserve.observe(cursor, {
				added(doc) {
					const { _id, ...fields } = doc;
					sub.added("soak_manual", _id, { ...fields, enriched: false });
					enrich(_id, doc.owner);
				},
				changed(doc) {
					const { _id, ...fields } = doc;
					sub.changed("soak_manual", _id, fields);
				},
				removed(doc) {
					sub.removed("soak_manual", doc._id);
				},
			});
		}
		pending.observers++;
		let stopped = false;
		sub.onStop(() => {
			if (stopped) return;
			stopped = true;
			// stop() may be asynchronous: the observer counts as open until it has finished.
			Promise.resolve()
				.then(() => handle.stop())
				.catch((error) => {
					counters.cleanupErrors++;
					console.log(`SOAK_VIOLATION observer stop: ${error.stack}`);
				})
				.finally(() => pending.observers--);
		});
		verifyPub("manual after observe", token, sub, expect);
		sub.ready();
	});
});

Meteor.publish("soak.streamPub", function (token) {
	check(token, String);
	this.soakToken = token;
	const stream = Events.rawCollection().watch([
		{ $match: { operationType: "insert", "fullDocument.tag": token } },
	]);
	pending.streams++;
	let stopped = false;
	this.onStop(() => {
		stopped = true;
		// The stream counts as open until close() has finished; the consumer fiber is counted
		// separately (streamFibers) and must end once the close makes next() settle.
		stream
			.close()
			.catch((error) => {
				counters.cleanupErrors++;
				console.log(`SOAK_VIOLATION change stream close: ${error.stack}`);
			})
			.finally(() => pending.streams--);
	});
	pending.streamFibers++;
	inContext(token, () => {
		Fiber.await(stream.tryNext());
		if (!stopped) this.ready();
		while (!stopped) {
			let event;
			try {
				event = Fiber.await(stream.next());
			} catch (error) {
				if (stopped) break;
				throw error;
			}
			if (!event) break;
			assertThat(
				Tenant.get() === token,
				"stream consumer",
				token,
				"lost context",
			);
			const doc = event.fullDocument;
			this.added("soak_stream", String(doc._id), {
				tag: doc.tag,
				seq: doc.seq,
			});
		}
	})
		.catch((error) => {
			if (!stopped) {
				counters.backgroundFailures++;
				console.log(`SOAK_VIOLATION stream consumer: ${error.message}`);
			}
		})
		.finally(() => {
			pending.streamFibers--;
		});
});

// ---- worker threads ----------------------------------------------------------------------

const fibersEntry = Object.keys(Module._cache).find((k) =>
	/[\\/]@vlasky[\\/]fibers[\\/]dist[\\/]index\.cjs$/.test(k),
);
const workers = [];
const workerJobs = new Map();
let workerSeq = 0;
let workerJobSeq = 0;
const workerLog = {
	created: 0,
	recycled: 0,
	terminatedParked: 0,
	poolMismatch: 0,
	exits: [],
};

function spawnWorker(poolSize) {
	const id = ++workerSeq;
	const mainStats = Fiber.stats();
	const worker = new Worker(join(settings.appDir, ".soak", "worker.cjs"), {
		workerData: { fibersEntry, id, poolSize },
	});
	const entry = {
		id,
		worker,
		jobs: 0,
		ready: null,
		stats: null,
		busy: 0,
		retiring: false,
		expectExit: false,
		expectedPool: poolSize ?? mainStats.poolSize,
		statsWaiters: new Map(),
	};
	entry.ready = new Promise((ok, fail) => {
		worker.once("message", (msg) => {
			if (msg.type !== "ready")
				return fail(new Error(`worker said ${msg.type}`));
			entry.stats = msg.stats;
			// A new worker starts with the creating thread's pool size; the stack size is
			// process-wide.
			if (
				msg.initialPoolSize !== mainStats.poolSize ||
				msg.stats.stackSize !== mainStats.stackSize
			)
				workerLog.poolMismatch++;
			ok();
		});
		worker.once("error", fail);
	});
	entry.ready.catch(() => {});
	worker.on("message", (msg) => {
		if (msg.type === "result" || msg.type === "error") {
			const job = workerJobs.get(msg.jobId);
			if (!job) return;
			workerJobs.delete(msg.jobId);
			entry.busy--;
			entry.stats = msg.stats ?? entry.stats;
			if (msg.type === "result")
				job.resolve({ ...msg.result, worker: id, stats: msg.stats });
			else job.reject(new Error(msg.message));
		} else if (msg.type === "stats") {
			entry.stats = msg.stats;
			entry.statsWaiters.get(msg.reqId)?.(msg.stats);
			entry.statsWaiters.delete(msg.reqId);
		} else if (msg.type === "parked") {
			entry.parkedWaiter?.(msg);
		}
	});
	worker.on("error", (error) => {
		console.log(`SOAK_VIOLATION worker ${id} error: ${error.stack}`);
		counters.violations++;
	});
	worker.on("exit", (code) => {
		// A retired worker leaves with process.exit(0), a terminated one with code 1.
		if (entry.expectExit !== code) {
			counters.workerUnexpectedExits++;
			console.log(
				`SOAK_VIOLATION worker ${id} exited unexpectedly with ${code} (expected ${entry.expectExit})`,
			);
		}
		workerLog.exits.push({ id, code });
		if (workerLog.exits.length > 20) workerLog.exits.shift();
		for (const [jobId, job] of workerJobs)
			if (job.workerId === id) {
				workerJobs.delete(jobId);
				job.reject(new Error(`worker ${id} exited with ${code}`));
			}
		const i = workers.indexOf(entry);
		if (i >= 0) workers.splice(i, 1);
	});
	workerLog.created++;
	return entry;
}

function startWorkers() {
	const count = settings.workers ?? 3;
	for (let i = 0; i < count; i++)
		workers.push(spawnWorker(i === 0 ? 8 : undefined));
}

function postJob(entry, job) {
	const jobId = ++workerJobSeq;
	entry.busy++;
	entry.jobs++;
	return new Promise((resolve, reject) => {
		workerJobs.set(jobId, { resolve, reject, workerId: entry.id });
		entry.worker.postMessage({ type: "job", jobId, ...job });
	});
}

function runWorkerJob(job) {
	const live = workers.filter((w) => !w.retiring);
	const entry = live[Math.floor(Math.random() * live.length)];
	if (!entry) return Promise.reject(new Error("no worker"));
	pending.workerJobs++;
	return entry.ready
		.then(() => postJob(entry, job))
		.finally(() => {
			pending.workerJobs--;
			// Recycle a worker after a number of jobs, gracefully once it is idle.
			if (entry.jobs >= 40 && !entry.retiring) recycle(entry);
		});
}

let statsRequestSeq = 0;
function requestStats(entry, ms = 5000) {
	return new Promise((ok) => {
		const reqId = ++statsRequestSeq;
		const timer = setTimeout(() => {
			entry.statsWaiters.delete(reqId);
			ok(null);
		}, ms);
		entry.statsWaiters.set(reqId, (stats) => {
			clearTimeout(timer);
			ok(stats);
		});
		entry.worker.postMessage({ type: "stats", reqId });
	});
}

/** A worker is replaced after a number of jobs: once idle, its final state is checked. */
function recycle(entry) {
	entry.retiring = true;
	workerLog.recycled++;
	workers.push(spawnWorker());
	const done = async () => {
		if (entry.busy > 0) return setTimeout(done, 50);
		const st = await requestStats(entry);
		if (
			st?.live !== 0 ||
			st.fibersCreated !== st.live + st.pooled + st.released ||
			st.refused !== 0 ||
			st.poolSize !== entry.expectedPool
		) {
			counters.workerRetireProblems++;
			console.log(
				`SOAK_VIOLATION retiring worker ${entry.id}: ${JSON.stringify(st)}`,
			);
		}
		entry.expectExit = 0;
		entry.retiredAt = Date.now();
		entry.worker.postMessage({ type: "exit" });
	};
	done();
}

/** Starts a worker, parks fibers in it and terminates it while they wait. */
function terminateParkedWorker() {
	const entry = spawnWorker();
	return entry.ready.then(async () => {
		const parked = new Promise((ok) => {
			entry.parkedWaiter = ok;
		});
		const job = postJob(entry, {
			token: `parked-${entry.id}`,
			n: 5,
			ms: 60_000,
			park: true,
		});
		job.catch(() => {});
		// The worker answers once all five fibers wait.
		const { live } = await parked;
		entry.expectExit = 1;
		const code = await entry.worker.terminate();
		workerLog.terminatedParked++;
		return { parkedLive: live, exitCode: code };
	});
}

function workerStats() {
	return Promise.all(
		workers.map(async (entry) => {
			const st = await requestStats(entry);
			return st
				? {
						...st,
						id: entry.id,
						retiring: entry.retiring,
						retiredForMs: entry.retiredAt ? Date.now() - entry.retiredAt : null,
						expectedPool: entry.expectedPool,
					}
				: {
						id: entry.id,
						timeout: true,
						retiring: entry.retiring,
						retiredForMs: entry.retiredAt ? Date.now() - entry.retiredAt : null,
					};
		}),
	);
}

// ---- HTTP --------------------------------------------------------------------------------

function sendJson(res, status, body) {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

function httpRoute(path, handler) {
	WebApp.handlers.get(path, async (req, res) => {
		const token = String(req.query.token ?? "");
		try {
			const body = await inContext(token, () => {
				const before = { tenant: Tenant.get(), als: als.getStore()?.token };
				const out = handler(token, req.query);
				assertThat(
					Tenant.get() === token &&
						als.getStore()?.token === token &&
						before.tenant === token,
					`http ${path}`,
					token,
					`context ${Tenant.get()} ${als.getStore()?.token}`,
				);
				return out;
			});
			sendJson(res, 200, { token, ...body });
		} catch (error) {
			sendJson(res, error.error === "soak-violation" ? 409 : 500, {
				token,
				error: error.error ?? error.name,
				reason: error.reason ?? error.message,
			});
		}
	});
}

httpRoute("/soak/http/crud", (token, query) => {
	const owner = `http:${query.user}`;
	SyncDocs.insert({ _id: token, owner, value: 1, rev: 0 });
	wait(rand(0, 5));
	const doc = SyncDocs.findOne({ _id: token });
	assertThat(doc?.owner === owner, "http crud", token, `owner ${doc?.owner}`);
	const price = priceFor(SyncBoards, `board-${query.user}-1`);
	SyncCounters.update({ _id: "crud" }, { $inc: { n: 1 } });
	SyncLedger.insert({ _id: token });
	SyncDocs.remove({ _id: token });
	return { owner, price };
});

httpRoute("/soak/http/fetch", (token, query) =>
	outboundFetch(token, String(query.mode)),
);

WebApp.handlers.get("/soak/process", async (req, res) => {
	const id = String(req.query.id);
	const mode = String(req.query.mode);
	const listenersBefore = process.listenerCount("soak-event");
	if (mode === "inside")
		await Fiber.run(() => process.emit("soak-event", { id }));
	else if (mode === "outside") process.emit("soak-event", { id });
	else if (mode === "rejection")
		Promise.reject(
			Object.assign(new Error("soak probe rejection"), { soakProbe: id }),
		);
	else if (mode === "exception")
		setImmediate(() => {
			throw Object.assign(new Error("soak probe exception"), { soakProbe: id });
		});
	const deadline = Date.now() + 5000;
	while (
		!processAcks.get(id)?.promise &&
		processAcks.get(id)?.count !== 1 &&
		Date.now() < deadline
	)
		await new Promise((ok) => setTimeout(ok, 5));
	await processAcks.get(id)?.promise;
	const entry = processAcks.get(id);
	processAcks.delete(id);
	sendJson(res, 200, {
		id,
		count: entry?.count ?? 0,
		inFiberAtEntry: entry?.inFiberAtEntry,
		error: entry?.error,
		listeners: [listenersBefore, process.listenerCount("soak-event")],
		inFiber: Fiber.inFiber(),
	});
});

WebApp.handlers.get("/soak/stats", async (req, res) => {
	const inFiber = Fiber.inFiber();
	let gcRuns = 0;
	if (req.query.gc && typeof global.gc === "function") {
		for (let i = 0; i < 3; i++) {
			global.gc();
			gcRuns++;
			await new Promise((ok) => setImmediate(ok));
		}
	}
	const stats = Fiber.stats();
	const counter = await Counters.findOneAsync({ _id: "crud" });
	const ledgerCount = await Ledger.find().countAsync();
	sendJson(res, 200, {
		ready,
		bootId,
		pid: process.pid,
		generation: GENERATION,
		uptimeMs: Date.now() - startedAt,
		node: process.version,
		inFiber,
		gcRuns,
		gcAvailable: typeof global.gc === "function",
		stats,
		memory: process.memoryUsage(),
		counters,
		recentViolations,
		pending,
		hooks,
		loginsByConn: Object.fromEntries(loginsByConn),
		rejectedByConn: Object.fromEntries(rejectedByConn),
		housekeepingTicks,
		crudCounter: counter?.n ?? null,
		liveHighWater,
		ledgerCount,
		listeners: process.listenerCount("soak-event"),
		replicaSet,
		accounts: passwordAccounts ? "password" : "base",
		settingsNonce: Meteor.settings.soak?.nonce ?? null,
		workers: req.query.workers ? await workerStats() : undefined,
		workerLog,
		paused,
	});
});

WebApp.handlers.get("/soak/admin", async (req, res) => {
	if (req.query.pause !== undefined) paused = req.query.pause === "1";
	// Pausing also waits for a housekeeping tick already running, so that the samples taken
	// next see only the soak's own fibers.
	for (let i = 0; paused && pending.housekeeping > 0 && i < 500; i++)
		await new Promise((ok) => setTimeout(ok, 10));
	if (req.query.resetLiveHighWater) liveHighWater = 0;
	// Only for the server the driver means: it sends the boot id it knows.
	if (req.query.teardown && req.query.bootId === bootId) teardown = true;
	if (req.query.clearLogins) {
		loginsByConn.clear();
		rejectedByConn.clear();
	}
	if (req.query.clearLedger) await Ledger.removeAsync({});
	if (req.query.terminateParkedWorker) {
		try {
			return sendJson(res, 200, await terminateParkedWorker());
		} catch (error) {
			return sendJson(res, 500, { error: error.message });
		}
	}
	if (req.query.shutdown) {
		sendJson(res, 200, { shuttingDown: true });
		return setTimeout(() => gracefulShutdown("http"), 50);
	}
	sendJson(res, 200, { paused, teardown });
});
