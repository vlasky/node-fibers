// A small DDP client for the Meteor soak test, on Node's global WebSocket (Node 22+).
// It speaks DDP version 1 over Meteor's raw WebSocket endpoint (/websocket): connect,
// ping/pong, method/result/updated, sub/ready/nosub/unsub and added/changed/removed. Documents
// are kept per collection, merged as the server sends them (Meteor's mergebox already merges
// across subscriptions of one connection). Values are EJSON as JSON; the soak avoids types that
// would need decoding.
import { createHash } from "node:crypto";

export class ConnectionLost extends Error {
	constructor(message = "connection lost") {
		super(message);
		this.name = "ConnectionLost";
	}
}

export class Timeout extends Error {
	constructor(message) {
		super(message);
		this.name = "Timeout";
	}
}

/** Rejects with Timeout after ms unless promise settles first. */
export function withDeadline(promise, ms, what) {
	let timer;
	return Promise.race([
		promise,
		new Promise((_, reject) => {
			timer = setTimeout(
				() => reject(new Timeout(`${what}: no answer within ${ms} ms`)),
				ms,
			);
		}),
	]).finally(() => clearTimeout(timer));
}

export class MethodError extends Error {
	constructor(error) {
		super(
			`${error?.error}: ${error?.reason ?? error?.message ?? "method error"}`,
		);
		this.name = "MethodError";
		this.ddp = error;
	}
}

let nextClientId = 1;

export class DdpClient {
	constructor(url, { onMessage } = {}) {
		this.url = url;
		this.onMessage = onMessage;
		this.name = `c${nextClientId++}`;
		this.nextId = 1;
		this.pending = new Map();
		this.subs = new Map();
		this.collections = new Map();
		this.open = false;
		this.session = null;
		this.userId = null;
	}

	connect(timeoutMs = 20_000) {
		return withDeadline(
			new Promise((resolve, reject) => {
				const ws = new WebSocket(this.url);
				this.ws = ws;
				let connected = false;
				ws.addEventListener("open", () => {
					ws.send(
						JSON.stringify({ msg: "connect", version: "1", support: ["1"] }),
					);
				});
				ws.addEventListener("message", (event) => {
					let msg;
					try {
						msg = JSON.parse(event.data);
					} catch {
						return;
					}
					if (msg.msg === "connected") {
						connected = true;
						this.open = true;
						this.session = msg.session;
						resolve(this);
						return;
					}
					if (msg.msg === "failed") {
						reject(new Error(`DDP version refused: ${msg.version}`));
						return;
					}
					this.handle(msg);
				});
				ws.addEventListener("error", () => {
					if (!connected) reject(new ConnectionLost("WebSocket error"));
				});
				ws.addEventListener("close", () => {
					this.open = false;
					if (!connected) reject(new ConnectionLost("closed before connect"));
					this.failAll(new ConnectionLost());
				});
			}),
			timeoutMs,
			`DDP connect ${this.url}`,
		);
	}

	failAll(error) {
		for (const { reject } of this.pending.values()) reject(error);
		this.pending.clear();
		for (const sub of this.subs.values()) sub.fail(error);
		this.subs.clear();
	}

	send(msg) {
		if (!this.open) throw new ConnectionLost("not connected");
		this.ws.send(JSON.stringify(msg));
	}

	handle(msg) {
		switch (msg.msg) {
			case "ping":
				this.send(msg.id ? { msg: "pong", id: msg.id } : { msg: "pong" });
				return;
			case "result": {
				const call = this.pending.get(msg.id);
				if (!call) return;
				this.pending.delete(msg.id);
				if (msg.error) call.reject(new MethodError(msg.error));
				else call.resolve(msg.result);
				return;
			}
			case "added":
			case "changed":
			case "removed": {
				let docs = this.collections.get(msg.collection);
				if (!docs) {
					docs = new Map();
					this.collections.set(msg.collection, docs);
				}
				if (msg.msg === "added") docs.set(msg.id, { ...msg.fields });
				else if (msg.msg === "changed") {
					const doc = docs.get(msg.id) ?? {};
					Object.assign(doc, msg.fields);
					for (const key of msg.cleared ?? []) delete doc[key];
					docs.set(msg.id, doc);
				} else docs.delete(msg.id);
				this.onMessage?.(this, msg);
				for (const sub of this.subs.values()) sub.notify(msg);
				return;
			}
			case "ready":
				for (const id of msg.subs) this.subs.get(id)?.markReady();
				return;
			case "nosub": {
				const sub = this.subs.get(msg.id);
				if (sub) {
					this.subs.delete(msg.id);
					sub.markStopped(msg.error);
				}
				return;
			}
			default:
				this.onMessage?.(this, msg);
		}
	}

	/** Sends a method call; resolves with its result, rejects with MethodError or ConnectionLost. */
	call(method, ...params) {
		const id = String(this.nextId++);
		const promise = new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
		});
		try {
			this.send({ msg: "method", method, params, id });
		} catch (error) {
			this.pending.delete(id);
			return Promise.reject(error);
		}
		return promise;
	}

	subscribe(name, ...params) {
		const id = `s${this.nextId++}`;
		const sub = new Subscription(this, id, name);
		this.subs.set(id, sub);
		try {
			this.send({ msg: "sub", id, name, params });
		} catch (error) {
			this.subs.delete(id);
			sub.fail(error);
		}
		return sub;
	}

	/** The live document map of a collection (the same Map as documents arrive later). */
	docs(collection) {
		let docs = this.collections.get(collection);
		if (!docs) {
			docs = new Map();
			this.collections.set(collection, docs);
		}
		return docs;
	}

	/**
	 * Logs in with accounts-password, or (secretLogin) with the soak app's own login handler,
	 * used where accounts-password cannot be installed.
	 */
	async loginWithPassword(username, password, { secretLogin = false } = {}) {
		const digest = createHash("sha256").update(password).digest("hex");
		const result = await this.call(
			"login",
			secretLogin
				? { soakUser: username, soakSecret: digest }
				: { user: { username }, password: { digest, algorithm: "sha-256" } },
		);
		this.userId = result.id;
		this.resumeToken = result.token;
		return result;
	}

	async loginWithToken(token) {
		const result = await this.call("login", { resume: token });
		this.userId = result.id;
		this.resumeToken = result.token;
		return result;
	}

	close() {
		this.open = false;
		try {
			this.ws?.close();
		} catch {}
		this.failAll(new ConnectionLost("closed by client"));
	}
}

class Subscription {
	constructor(client, id, name) {
		this.client = client;
		this.id = id;
		this.name = name;
		this.isReady = false;
		this.stoppedWith = undefined;
		this.waiters = [];
		this.ready = new Promise((resolve, reject) => {
			this.resolveReady = resolve;
			this.rejectReady = reject;
		});
		this.stopped = new Promise((resolve) => {
			this.resolveStopped = resolve;
		});
		// Nobody may wait for readiness of a subscription stopped during setup.
		this.ready.catch(() => {});
	}

	markReady() {
		this.isReady = true;
		this.resolveReady();
	}

	markStopped(error) {
		this.stoppedWith = { error };
		if (!this.isReady)
			this.rejectReady(
				error ? new MethodError(error) : new Error("stopped before ready"),
			);
		this.resolveStopped({ error });
		this.notify(null);
	}

	fail(error) {
		this.stoppedWith = { error, lost: true };
		this.rejectReady(error);
		this.resolveStopped({ error, lost: true });
		this.notify(null);
	}

	/** Resolves when predicate() holds, checked after every document message. */
	until(predicate, ms, what) {
		if (predicate()) return Promise.resolve();
		// Already ended: no message will come to re-check the predicate.
		if (this.stoppedWith?.lost) return Promise.reject(this.stoppedWith.error);
		let waiter;
		const promise = new Promise((resolve, reject) => {
			waiter = { predicate, resolve, reject };
			this.waiters.push(waiter);
		});
		return withDeadline(promise, ms, what).finally(() => {
			this.waiters = this.waiters.filter((w) => w !== waiter);
		});
	}

	notify(_msg) {
		for (const waiter of [...this.waiters]) {
			let done = false;
			try {
				done = waiter.predicate();
			} catch (error) {
				waiter.reject(error);
				continue;
			}
			if (done) waiter.resolve();
			else if (this.stoppedWith?.lost) waiter.reject(this.stoppedWith.error);
		}
	}

	stop() {
		try {
			this.client.send({ msg: "unsub", id: this.id });
		} catch {}
		return this.stopped;
	}
}
