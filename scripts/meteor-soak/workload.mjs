// The soak's client side: connections, lanes (one kind of operation each, checked end to end)
// and the per-lane bookkeeping. Every lane sends a unique token and checks that the answer
// carries that token, this connection's user and this connection's id, plus the lane's own
// expectations. A lane throws SoakFailure for a wrong answer; the driver decides whether an
// error is a failure or (during a reload) an expected disruption.
import { randomBytes } from "node:crypto";
import {
	ConnectionLost,
	DdpClient,
	MethodError,
	Timeout,
	withDeadline,
} from "./ddp.mjs";

export class SoakFailure extends Error {
	constructor(message) {
		super(message);
		this.name = "SoakFailure";
	}
}

/** A server restart can look like any of these: a lost socket, a proxy 503, a cut response. */
export const isDisruption = (error) =>
	error instanceof ConnectionLost ||
	error?.name === "ConnectionLost" ||
	error?.name === "HttpDisruption" ||
	error?.name === "TimeoutError" ||
	(error instanceof TypeError && /fetch failed|terminated/.test(error.message));

const CALL_MS = 20_000;
let seq = 0;
export const newToken = (lane) =>
	`${lane}-${(++seq).toString(36)}-${randomBytes(4).toString("hex")}`;
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const rand = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));

function expect(condition, message) {
	if (!condition) throw new SoakFailure(message);
}

export class Recorder {
	constructor() {
		this.lanes = new Map();
		this.failures = [];
		this.disruptions = 0;
	}

	lane(name) {
		let entry = this.lanes.get(name);
		if (!entry) {
			entry = {
				ok: 0,
				failed: 0,
				disrupted: 0,
				skipped: 0,
				latencies: [],
				seen: 0,
			};
			this.lanes.set(name, entry);
		}
		return entry;
	}

	ok(name, ms) {
		const entry = this.lane(name);
		entry.ok++;
		entry.seen++;
		// Reservoir sample of latencies, bounded for multi-hour runs.
		if (entry.latencies.length < 4000) entry.latencies.push(ms);
		else {
			const j = Math.floor(Math.random() * entry.seen);
			if (j < 4000) entry.latencies[j] = ms;
		}
	}

	fail(name, token, error) {
		this.lane(name).failed++;
		if (this.failures.length < 50)
			this.failures.push({
				at: new Date().toISOString(),
				lane: name,
				token,
				error: `${error?.name ?? "Error"}: ${error?.message ?? error}`,
			});
	}

	skipped(name) {
		this.lane(name).skipped++;
	}

	disrupted(name) {
		this.lane(name).disrupted++;
		this.disruptions++;
	}
}

/** One DDP connection, logged in as a user (or anonymous), shared by several loops. */
export class Conn {
	constructor(env, username) {
		this.env = env;
		this.username = username;
		this.client = null;
		this.locks = new Set();
		this.resumeToken = null;
		this.reconnects = 0;
		this.streamArrivals = [];
		// pubUnblock: this connection's board publications call this.unblock() before their
		// lookup (the legacy ordering). Meteor then leaks the publication's invocation into the
		// connection's later methods; the background lane attributes exactly that, on these
		// connections only, to Meteor.
		this.pubUnblock = false;
		this.pubTokens = new Set();
	}

	/** Remembers this connection's unblocking board publications (the last 500). */
	notePublication(token) {
		this.pubTokens.add(token);
		if (this.pubTokens.size > 500)
			this.pubTokens.delete(this.pubTokens.values().next().value);
	}

	get userId() {
		return this.username ? this.env.users.get(this.username) : null;
	}

	async open() {
		const client = new DdpClient(this.env.wsUrl, {
			onMessage: (c, msg) => this.onMessage(c, msg),
		});
		try {
			await client.connect();
			if (this.username) {
				const resume = this.resumeToken !== null;
				const result = resume
					? await withDeadline(
							client.loginWithToken(this.resumeToken),
							CALL_MS,
							"resume login",
						)
					: await withDeadline(
							client.loginWithPassword(
								this.username,
								this.env.password,
								this.env.loginOptions,
							),
							CALL_MS,
							"password login",
						);
				// The first login fixes the user's id; every later login must give the same one.
				const known = this.env.users.get(this.username);
				if (known !== undefined && known !== result.id)
					throw new SoakFailure(
						`login as ${this.username} gave user ${result.id}, before ${known}`,
					);
				this.env.users.set(this.username, result.id);
				this.resumeToken = result.token;
				this.lastLogin = resume ? "resume" : "password";
				this.env.noteLogin(client.session);
			}
		} catch (error) {
			client.close(); // no half-open connection is left behind
			throw error;
		}
		this.client = client;
		return this;
	}

	/**
	 * Reconnects after a lost connection (only where disruptions are expected). Retries only
	 * transport failures; a refused login or a wrong user fails at once.
	 */
	ensure(until = Date.now() + 180_000) {
		if (this.client?.open) return Promise.resolve();
		// Several loops may notice the lost connection at once: one reconnect for all.
		this.reconnecting ??= (async () => {
			for (;;) {
				try {
					await this.open();
					this.reconnects++;
					return;
				} catch (error) {
					const transport =
						isDisruption(error) ||
						error instanceof Timeout ||
						error?.name === "ConnectionLost";
					if (!transport || Date.now() > until) throw error;
					await sleep(1000);
				}
			}
		})().finally(() => {
			this.reconnecting = null;
		});
		return this.reconnecting;
	}

	onMessage(client, msg) {
		if (msg.msg === "added" && msg.collection === "soak_stream")
			this.streamArrivals.push({ id: msg.id, ...msg.fields });
		// Documents of the private publications must be this user's boards: checked by id and by
		// the merged owner field, on every added and changed message (with or without owner).
		if (
			(msg.msg === "added" || msg.msg === "changed") &&
			(msg.collection === "soak_boards" || msg.collection === "soak_manual")
		) {
			const doc = client.docs(msg.collection).get(msg.id) ?? msg.fields;
			const mine =
				typeof msg.id === "string" &&
				msg.id.startsWith(`board-${this.username}-`) &&
				doc?.owner === this.userId;
			if (!mine)
				this.env.onViolation(
					`${msg.collection} ${msg.id} (owner ${doc?.owner}) sent to ${this.username} (${this.userId})`,
				);
		}
	}

	call(method, ...params) {
		return withDeadline(this.client.call(method, ...params), CALL_MS, method);
	}

	callWithin(ms, method, ...params) {
		return withDeadline(this.client.call(method, ...params), ms, method);
	}

	/** Checks the identity fields every soak method returns. */
	ident(result, token, what) {
		expect(
			result?.token === token,
			`${what}: token ${result?.token} != ${token}`,
		);
		expect(
			result.userId === this.userId,
			`${what}: userId ${result.userId} != ${this.userId}`,
		);
		expect(
			result.connId === this.client.session,
			`${what}: connection ${result.connId} != ${this.client.session}`,
		);
		return result;
	}
}

async function httpJson(env, path, ms = CALL_MS) {
	const response = await fetch(`${env.httpUrl}${path}`, {
		signal: AbortSignal.timeout(ms),
	});
	const text = await response.text();
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		// Only meteor run's proxy, answering for an app that is down, counts as a disruption
		// (and only inside a restart window): a 503 with exactly its "Unexpected error." text.
		// Any other non-JSON answer (a malformed 200, an HTML 500 from the app) is a failure.
		if (response.status === 503 && text === "Unexpected error.")
			throw Object.assign(
				new Error("meteor run's proxy: the app is down (503)"),
				{
					name: "HttpDisruption",
				},
			);
		throw new SoakFailure(
			`HTTP ${response.status} without JSON: ${text.slice(0, 80)}`,
		);
	}
	return { status: response.status, body };
}

async function expectMethodError(promise, check, what) {
	try {
		await promise;
	} catch (error) {
		if (!(error instanceof MethodError)) throw error;
		check(error.ddp);
		return;
	}
	throw new SoakFailure(`${what}: no error`);
}

const boardPrice = (b) => Math.round((b + 1) * 121) / 100;
const FETCH_MODES = [
	"ok",
	"nodeFetch",
	"chunked",
	"503",
	"malformed",
	"timeout",
];

function checkFetch(result, token, mode) {
	const what = `fetch ${mode}`;
	switch (mode) {
		case "ok":
		case "nodeFetch":
			expect(
				result.status === 200 && result.body?.token === token,
				`${what}: ${JSON.stringify(result)}`,
			);
			break;
		case "chunked":
			expect(
				result.status === 200 &&
					result.body?.token === token &&
					result.body.parts === 5,
				`${what}: ${JSON.stringify(result).slice(0, 200)}`,
			);
			break;
		case "503":
			expect(
				result.status === 503 && result.body?.token === token,
				`${what}: ${JSON.stringify(result)}`,
			);
			break;
		case "malformed":
			expect(
				result.status === 200 && result.error === "SyntaxError",
				`${what}: ${JSON.stringify(result)}`,
			);
			break;
		case "timeout":
			expect(
				result.error === "TimeoutError",
				`${what}: ${JSON.stringify(result)}`,
			);
			break;
	}
}

const ERROR_KINDS = [
	"meteorBefore",
	"meteorAfter",
	"plainBefore",
	"plainAfter",
	"wrappedReject",
	"duplicateKey",
	"checkFail",
	"deniedPub",
];

export const REFUSALS = {
	outsideFiber: { code: "ERR_FIBER_AWAIT_OUTSIDE_FIBER", wrapped: true },
	asyncScope: { code: "ERR_FIBER_AWAIT_IN_ASYNC_SCOPE", wrapped: true },
	vm: { code: "ERR_FIBER_AWAIT_IN_VM", wrapped: true },
	inspector: { code: "ERR_FIBER_AWAIT_IN_MICROTASKS_SCOPE", wrapped: true },
	runReturnedPromise: { code: "ERR_FIBER_RUN_RETURNED_PROMISE" },
	runReturnedPromiseLate: {
		code: "ERR_FIBER_RUN_RETURNED_PROMISE",
		handled: true,
	},
	lateReject: { code: "ERR_FIBER_AWAIT_IN_ASYNC_SCOPE", handled: true },
	requireInProgress: { code: "ERR_FIBER_REQUIRE_IN_PROGRESS" },
	stackSizeLocked: { code: "ERR_FIBER_STACK_SIZE_LOCKED" },
};
let refusalTurn = 0;
let refusalBusy = false;

// Boards being stamped right now. Meteor may coalesce quick successive changes of one document
// (the oplog driver fetches the latest version), so only one operation stamps a board at a time
// and then waits for the publication to show its stamp.
const stamping = new Set();

/** Stamps a free board of the user and waits until the subscription shows the stamp. */
async function bumpAndWait(conn, sub, docs, stamp, what) {
	const free = [0, 1, 2, 3]
		.map((b) => `board-${conn.username}-${b}`)
		.filter((id) => !stamping.has(id));
	if (free.length === 0) return;
	const target = pick(free);
	stamping.add(target);
	try {
		conn.ident(
			await conn.call("soak.boardBump", stamp, target),
			stamp,
			"boardBump",
		);
		await sub.until(() => docs.get(target)?.stamp === stamp, CALL_MS, what);
	} finally {
		stamping.delete(target);
	}
}

/** Lanes: weight in the mix, whether anonymous connections run it, and the operation. */
export const LANES = {
	crud: {
		weight: 16,
		async run({ conn, token, env }) {
			const value = rand(1, 1e6);
			const r = conn.ident(
				await conn.call("soak.crud", token, { value }),
				token,
				"crud",
			);
			expect(r.rev === 1 && r.value === value, `crud: ${JSON.stringify(r)}`);
			env.counts.crudOk++;
			env.counts.ledgerSinceClear++;
		},
	},

	context: {
		weight: 12,
		anon: true,
		async run({ conn, token }) {
			conn.ident(await conn.call("soak.context", token), token, "context");
		},
	},

	wrap: {
		weight: 6,
		anon: true,
		async run({ conn, token }) {
			const b = rand(0, 3);
			const owner = conn.username ?? "soak0";
			const r = conn.ident(
				await conn.call("soak.wrap", token, `board-${owner}-${b}`),
				token,
				"wrap",
			);
			expect(
				r.price === boardPrice(b),
				`wrap price ${r.price} != ${boardPrice(b)}`,
			);
		},
	},

	http: {
		weight: 8,
		anon: true,
		async run({ conn, token, env }) {
			const user = conn.username ?? "soak1";
			const { status, body } = await httpJson(
				env,
				`/soak/http/crud?token=${token}&user=${user}`,
			);
			expect(
				status === 200 && body.token === token && body.owner === `http:${user}`,
				`http crud: ${status} ${JSON.stringify(body)}`,
			);
			expect(body.price === boardPrice(1), `http price ${body.price}`);
			env.counts.httpCrudOk++;
			env.counts.ledgerSinceClear++;
		},
	},

	fetch: {
		weight: 6,
		anon: true,
		async run({ conn, token, env }) {
			const mode = pick(FETCH_MODES);
			if (Math.random() < 0.5) {
				const r = conn.ident(
					await conn.call("soak.fetch", token, mode),
					token,
					"fetch",
				);
				checkFetch(r, token, mode);
			} else {
				const { status, body } = await httpJson(
					env,
					`/soak/http/fetch?token=${token}&mode=${mode}`,
				);
				expect(
					status === 200 && body.token === token,
					`http fetch: ${status} ${JSON.stringify(body)}`,
				);
				checkFetch(body, token, mode);
			}
		},
	},

	errors: {
		weight: 4,
		anon: true,
		async run({ conn, token }) {
			const kind = pick(conn.username ? ERROR_KINDS : ERROR_KINDS.slice(0, -1));
			if (kind === "deniedPub") {
				const sub = conn.client.subscribe("soak.denied", token);
				const { error, lost } = await withDeadline(
					sub.stopped,
					CALL_MS,
					"denied sub",
				);
				if (lost) throw error;
				expect(
					error?.error === "soak-denied" && error.reason === token,
					`denied publication: ${JSON.stringify(error)}`,
				);
			} else {
				await expectMethodError(
					conn.call("soak.errors", token, kind),
					(e) => {
						if (kind.startsWith("meteor") || kind === "wrappedReject")
							expect(
								e.error === "soak-expected" &&
									e.reason === kind &&
									e.details?.token === token,
								`errors ${kind}: ${JSON.stringify(e)}`,
							);
						else if (kind === "checkFail")
							expect(
								e.error === 400 && e.reason === "Match failed",
								`errors ${kind}: ${JSON.stringify(e)}`,
							);
						else
							expect(
								e.error === 500 && e.reason === "Internal server error",
								`errors ${kind} (must be sanitised): ${JSON.stringify(e)}`,
							);
					},
					`errors ${kind}`,
				);
				const t2 = `${token}:f`;
				const f = conn.ident(
					await conn.call("soak.finallyCount", t2, token),
					t2,
					"finallyCount",
				);
				expect(f.n === 1, `errors ${kind}: finally ran ${f.n} times`);
				expect(
					f.thrown === kind,
					`errors ${kind}: the server threw ${f.thrown} (only the planned error may pass)`,
				);
			}
			// The same connection keeps working.
			const t3 = `${token}:p`;
			conn.ident(await conn.call("soak.ping", t3), t3, "ping after error");
		},
	},

	unblock: {
		weight: 3,
		async run({ conn, token }) {
			const slow = `${token}:slow`;
			const fast = `${token}:fast`;
			if (Math.random() < 0.6) {
				const [a, b] = await Promise.all([
					conn.call("soak.unblockSlow", slow),
					conn.call("soak.unblockFast", fast, slow),
				]);
				conn.ident(a, slow, "unblock slow");
				conn.ident(b, fast, "unblock fast");
			} else {
				const [a, b] = await Promise.all([
					conn.call("soak.blockSlow", slow),
					conn.call("soak.blockFast", fast, slow),
				]);
				conn.ident(a, slow, "block slow");
				conn.ident(b, fast, "block fast");
			}
		},
	},

	background: {
		weight: 4,
		async run({ conn, token, env }) {
			const r = conn.ident(
				await conn.call("soak.background", token),
				token,
				"background",
			);
			const until = Date.now() + 15_000;
			for (;;) {
				const t2 = `${token}:j${rand(0, 1e6)}`;
				const j = conn.ident(
					await conn.call("soak.jobs", t2, r.jobs),
					t2,
					"jobs",
				);
				if (j.found.length === r.jobs.length) {
					// Meteor timers run outside any method or publication: at the callback's entry,
					// before its fiber's first suspension and after it, Meteor.userId() must throw
					// and no invocation may be current. The one exception: on connections whose
					// board publications unblock (pubUnblock), Meteor may have leaked such a
					// publication into the method that scheduled the job, and the server reports
					// which one (methodPublication). Then every snapshot of that job must show
					// exactly that publication, with this connection's user, and nothing else;
					// it is counted as the Meteor issue. Any other publication or user fails.
					const leak = r.methodPublication;
					const leakAllowed =
						leak === null || (conn.pubUnblock && conn.pubTokens.has(leak));
					expect(
						leakAllowed,
						`background: the method ran with publication ${leak}, not one of this connection's unblocking publications`,
					);
					const expectedUser =
						leak === null ? "<outside invocation>" : conn.userId;
					const asExpected = (snap) =>
						snap?.method === null &&
						snap.publication === leak &&
						snap.userId === expectedUser;
					for (const job of j.found)
						expect(
							job.runs === 1 &&
								job.owner === conn.userId &&
								job.tenant === token &&
								job.alsToken === token &&
								job.inFiberAtEntry === false &&
								asExpected(job.entry) &&
								asExpected(job.before) &&
								asExpected(job.after) &&
								job.userIdInTimer === expectedUser &&
								job.before.job === job._id &&
								job.after.job === job._id,
							`background job (method publication ${leak}): ${JSON.stringify(job)}`,
						);
					if (leak !== null) env.counts.meteorPublicationLeakShared++;
					return;
				}
				if (Date.now() > until)
					throw new SoakFailure(
						`background: jobs ${JSON.stringify(j.found)} after 15 s`,
					);
				await sleep(50);
			}
		},
	},

	fanout: {
		weight: 3,
		anon: true,
		async run({ conn, token }) {
			const width = rand(2, 4);
			const depth = rand(2, 3);
			const fail = Math.random() < 0.3;
			const failAt = fail ? `r${".1".repeat(depth)}` : null;
			const r = conn.ident(
				await conn.call("soak.fanout", token, width, depth, failAt),
				token,
				"fanout",
			);
			const expected = width ** depth - (fail ? 1 : 0);
			expect(
				r.sum === expected && r.leaves === expected,
				`fanout ${r.sum}/${r.leaves} != ${expected}`,
			);
		},
	},

	calls: {
		weight: 4,
		anon: true,
		async run({ conn, token }) {
			const r = conn.ident(
				await conn.call("soak.calls", token),
				token,
				"calls",
			);
			expect(
				r.inner.connId === conn.client.session,
				"Meteor.callAsync: other connection",
			);
			expect(
				r.echo.connId !== conn.client.session,
				"DDP.connect: same connection id",
			);
		},
	},

	email: {
		weight: 2,
		anon: true,
		async run({ conn, token }) {
			const r = conn.ident(
				await conn.call("soak.email", token),
				token,
				"email",
			);
			expect(r.n === 1, `email delivered ${r.n} times`);
		},
	},

	board: {
		weight: 5,
		lock: "board",
		async run({ conn, token, noChurn, env }) {
			const client = conn.client;
			if (conn.pubUnblock) conn.notePublication(token);
			const sub = client.subscribe("soak.board", token, conn.pubUnblock);
			if (!noChurn && Math.random() < 0.15) {
				// Churn during setup: stop before ready.
				const { error, lost } = await withDeadline(
					sub.stop(),
					CALL_MS,
					"board unsub",
				);
				if (lost) throw error;
				expect(!error, `board: stop gave ${JSON.stringify(error)}`);
				await sleep(20);
				const left = client.docs("soak_boards").size;
				expect(left === 0, `board: ${left} documents after an early stop`);
				return "churn"; // recorded apart: it does not cover the full cycle
			}
			await withDeadline(sub.ready, CALL_MS, "board ready");
			const mine = [0, 1, 2, 3].map((b) => `board-${conn.username}-${b}`);
			const docs = client.docs("soak_boards");
			expect(
				mine.every((id) => docs.get(id)?.owner === conn.userId),
				`board: documents at ready ${JSON.stringify([...docs.keys()])}`,
			);
			expect(docs.size === 4, `board: ${docs.size} documents`);
			await bumpAndWait(conn, sub, docs, `${token}:b`, "board changed");
			const { error, lost } = await withDeadline(
				sub.stop(),
				CALL_MS,
				"board unsub",
			);
			if (lost) throw error;
			expect(!error, `board: stop gave ${JSON.stringify(error)}`);
			expect(docs.size === 0, `board: ${docs.size} documents left after nosub`);
			// A full cycle (ready, stamp, nosub) of a publication that unblocked first.
			if (conn.pubUnblock) env.counts.boardUnblockFirst++;
		},
	},

	manual: {
		weight: 3,
		lock: "manual",
		async run({ conn, token, noChurn }) {
			const client = conn.client;
			const mode = pick(["changes", "observe"]);
			const sub = client.subscribe("soak.manual", token, mode);
			const docs = client.docs("soak_manual");
			if (!noChurn && Math.random() < 0.2) {
				const { error, lost } = await withDeadline(
					sub.stop(),
					CALL_MS,
					"manual unsub",
				);
				if (lost) throw error;
				expect(!error, `manual: stop gave ${JSON.stringify(error)}`);
				await sleep(50);
				expect(
					docs.size === 0,
					`manual: ${docs.size} documents after an early stop`,
				);
				return "churn";
			}
			await withDeadline(sub.ready, CALL_MS, "manual ready");
			expect(
				docs.size === 4,
				`manual ${mode}: ${docs.size} documents at ready`,
			);
			await sub.until(
				() => [...docs.values()].every((d) => d.enriched === conn.username),
				CALL_MS,
				"manual enrichment",
			);
			await bumpAndWait(conn, sub, docs, `${token}:m`, "manual changed");
			const { error, lost } = await withDeadline(
				sub.stop(),
				CALL_MS,
				"manual unsub",
			);
			if (lost) throw error;
			expect(!error, `manual: stop gave ${JSON.stringify(error)}`);
			expect(
				docs.size === 0,
				`manual: ${docs.size} documents left after nosub`,
			);
		},
	},

	stream: {
		weight: 2,
		anon: true,
		async run({ conn, token }) {
			const r = conn.ident(
				await conn.call("soak.stream", token, 5),
				token,
				"stream",
			);
			expect(r.n === 5, `stream: ${r.n} events`);
		},
	},

	streamPub: {
		weight: 2,
		lock: "streamPub",
		async run({ conn, token }) {
			const client = conn.client;
			conn.streamArrivals = [];
			const sub = client.subscribe("soak.streamPub", token);
			await withDeadline(sub.ready, CALL_MS, "stream publication ready");
			const t2 = `${token}:e`;
			conn.ident(await conn.call("soak.emit", t2, token, 5), t2, "emit");
			// Events in the order they arrived: a change stream delivers inserts in order.
			const tagged = () => conn.streamArrivals.filter((d) => d.tag === token);
			await sub.until(
				() => tagged().length >= 5,
				CALL_MS,
				"stream publication events",
			);
			await sleep(50); // a duplicate or extra event would arrive meanwhile
			const seqs = tagged()
				.map((d) => d.seq)
				.join();
			expect(seqs === "0,1,2,3,4", `stream publication: ${seqs}`);
			expect(
				conn.streamArrivals.length === 5,
				`stream publication: ${conn.streamArrivals.length} events on this connection`,
			);
			const { error, lost } = await withDeadline(
				sub.stop(),
				CALL_MS,
				"stream unsub",
			);
			if (lost) throw error;
			expect(!error, `stream publication stop: ${JSON.stringify(error)}`);
			// Nothing more may have arrived up to the nosub.
			expect(
				conn.streamArrivals.length === 5,
				`stream publication: ${conn.streamArrivals.length} events by the nosub`,
			);
			const t3 = `${token}:c`;
			conn.ident(
				await conn.call("soak.cleanupEvents", t3, token),
				t3,
				"cleanupEvents",
			);
		},
	},

	worker: {
		weight: 2,
		anon: true,
		async run({ conn, token }) {
			const n = rand(5, 20);
			const r = conn.ident(
				await conn.call("soak.worker", token, n),
				token,
				"worker",
			);
			expect(
				r.stats.fibersCreated ===
					r.stats.live + r.stats.pooled + r.stats.released,
				"worker stats identity",
			);
		},
	},

	refusal: {
		weight: 1,
		async run({ conn, token, env }) {
			if (refusalBusy) return "skipped";
			refusalBusy = true;
			try {
				const names = Object.keys(REFUSALS);
				const kind = names[refusalTurn++ % names.length];
				const spec = REFUSALS[kind];
				const r = conn.ident(
					await conn.call("soak.refusal", token, kind),
					token,
					`refusal ${kind}`,
				);
				if (r.skipped) return "skipped";
				expect(
					r.code === spec.code,
					`refusal ${kind}: code ${r.code} != ${spec.code}`,
				);
				expect(
					r.after === "ok",
					`refusal ${kind}: fiber did not suspend afterwards`,
				);
				if (spec.wrapped)
					expect(
						r.underlying === 0,
						`refusal ${kind}: wrapped function ran ${r.underlying} times`,
					);
				if (spec.handled) {
					// The server waits for the late rejection to reach the handler.
					const t2 = `${token}:h`;
					const h = conn.ident(
						await conn.call("soak.refusalHandled", t2, token),
						t2,
						"refusalHandled",
					);
					expect(
						h.handled[spec.code] === 1 && Object.keys(h.handled).length === 1,
						`refusal ${kind}: handler got ${JSON.stringify(h.handled)}`,
					);
				}
				const t3 = `${token}:p`;
				conn.ident(await conn.call("soak.ping", t3), t3, "ping after refusal");
				env.counts.refusalKinds.add(kind);
			} finally {
				refusalBusy = false;
			}
		},
	},

	process: {
		weight: 1,
		anon: true,
		async run({ token, env }) {
			const mode = pick(["inside", "outside", "rejection", "exception"]);
			const { status, body } = await httpJson(
				env,
				`/soak/process?id=${token}&mode=${mode}`,
			);
			expect(
				status === 200 && body.count === 1,
				`process ${mode}: ${JSON.stringify(body)}`,
			);
			expect(
				body.listeners[0] === 1 && body.listeners[1] === 1,
				`process ${mode}: listeners ${body.listeners}`,
			);
			expect(body.inFiber === false, `process ${mode}: route ran in a fiber`);
			if (mode === "inside" || mode === "outside")
				expect(
					body.inFiberAtEntry === (mode === "inside"),
					`process ${mode}: listener inFiber ${body.inFiberAtEntry}`,
				);
		},
	},

	// The known Meteor ddp-server leak (test/meteor-soak/README.md), kept away from the other
	// lanes: a fresh connection logs in once, subscribes to a publication that calls
	// this.unblock() and calls a method right away; the method's timer callback reports what it
	// sees. Seeing the publication counts as the Meteor issue (a warning); any other user fails.
	meteorUnblockLeak: {
		weight: 1,
		async run({ conn, token, env }) {
			const probe = new Conn(env, conn.username);
			probe.resumeToken = conn.resumeToken;
			await probe.open();
			try {
				const sub = probe.client.subscribe("soak.boardUnblock", token);
				const t2 = `${token}:m`;
				const r = probe.ident(
					await probe.call("soak.leakProbe", t2),
					t2,
					"leakProbe",
				);
				await withDeadline(sub.ready, CALL_MS, "unblocking publication ready");
				const seen = r.seen;
				expect(
					seen.method === null &&
						(seen.userId === "<outside invocation>" ||
							(seen.userId === probe.userId && seen.publication === token)),
					`meteorUnblockLeak: the timer saw ${JSON.stringify(seen)}`,
				);
				if (seen.publication === token) env.counts.meteorPublicationLeak++;
				else env.counts.meteorPublicationClean++;
			} finally {
				probe.client.close();
			}
		},
	},

	login: {
		weight: 1,
		async run({ conn, token, env }) {
			const client = new DdpClient(env.wsUrl);
			try {
				await client.connect();
				const roll = Math.random();
				if (roll < 0.1) {
					await expectMethodError(
						withDeadline(
							client.loginWithPassword(
								"soakblocked",
								env.password,
								env.loginOptions,
							),
							CALL_MS,
							"blocked login",
						),
						(e) =>
							expect(e.error === 403, `blocked login: ${JSON.stringify(e)}`),
						"blocked login",
					);
					env.noteRejected(client.session);
					return;
				}
				if (roll < 0.3)
					await withDeadline(
						client.loginWithPassword(
							conn.username,
							env.password,
							env.loginOptions,
						),
						CALL_MS,
						"login",
					);
				else
					await withDeadline(
						client.loginWithToken(conn.resumeToken),
						CALL_MS,
						"resume",
					);
				env.noteLogin(client.session);
				expect(
					client.userId === conn.userId,
					`login: user ${client.userId} != ${conn.userId}`,
				);
				const r = await withDeadline(
					client.call("soak.whoami", token),
					CALL_MS,
					"whoami",
				);
				expect(
					r.token === token &&
						r.userId === conn.userId &&
						r.connId === client.session &&
						r.username === conn.username,
					`whoami: ${JSON.stringify(r)}`,
				);
			} finally {
				client.close();
			}
		},
	},
};

export function pickLane(lanes, anon) {
	const choices = lanes.filter((name) => !anon || LANES[name].anon);
	if (choices.length === 0) return null;
	const total = choices.reduce((sum, name) => sum + LANES[name].weight, 0);
	let roll = Math.random() * total;
	for (const name of choices) {
		roll -= LANES[name].weight;
		if (roll < 0) return name;
	}
	return choices[choices.length - 1];
}

/**
 * Runs one operation of a lane and records it. Returns "ok", "skipped" (the lane had nothing to
 * do: its lock was busy, a probe was in use), "disrupted" (a lost connection or timeout while
 * tolerate() says disruptions are expected) or "failed".
 */
export async function runOp(
	env,
	conn,
	lane,
	{ tolerate = () => false, noChurn = false } = {},
) {
	const spec = LANES[lane];
	if (spec.lock) {
		if (conn.locks.has(spec.lock)) {
			env.recorder.skipped(lane);
			return "skipped";
		}
		conn.locks.add(spec.lock);
	}
	const token = newToken(lane);
	const started = performance.now();
	try {
		const result = await spec.run({ conn, token, env, noChurn });
		if (result === "skipped") {
			env.recorder.skipped(lane);
			return "skipped";
		}
		if (result === "churn") {
			env.recorder.ok(`${lane}:churn`, performance.now() - started);
			return "ok";
		}
		env.recorder.ok(lane, performance.now() - started);
		return "ok";
	} catch (error) {
		if (tolerate() && (isDisruption(error) || error instanceof Timeout)) {
			env.recorder.disrupted(lane);
			return "disrupted";
		}
		env.recorder.fail(lane, token, error);
		return "failed";
	} finally {
		if (spec.lock) conn.locks.delete(spec.lock);
	}
}
