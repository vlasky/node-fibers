// Soak test of the package inside a real Meteor app under sustained load (run by
// .github/workflows/meteor-smoke.yml with mode "soak", or by hand). It creates an app with the
// given Meteor release, installs the package with `meteor npm install`, copies in
// test/meteor-soak/ and runs it with `meteor run`, then drives it from this process with DDP
// clients (Node's WebSocket) and HTTP requests. Scenarios, run in this order:
//
//   core      sustained mixed load for --minutes, every lane at once (see LANES in
//             scripts/meteor-soak/workload.mjs), with bursts above the 120-fiber pool, a cohort
//             of long-parked fibers and periodic drains that check Fiber.stats() and memory
//   reload    server and client file edits under load (`meteor run` rebuilds and restarts)
//   shutdown  SIGTERM (Windows: an HTTP route) with fibers parked; graceful exit required
//
//   node scripts/meteor-soak.mjs <meteor release> [options]
//     --package <spec>       package to install (default @vlasky/fibers@latest)
//     --minutes <n>          length of the core scenario (default 30)
//     --short                a quick local check: 3 minutes, shorter phases
//     --scenarios <list>     comma list of core,reload,shutdown (default all three)
//     --lanes <list>         comma list of core lanes to run (default all)
//     --reloads <n>          reload cycles (default 6, short 3)
//     --pool-size <n>        Fiber.setPoolSize() in the server before the first fiber
//     --port <n>             meteor run port (default 3999; Mongo takes port + 1)
//     --server <file>        use this file as server/main.js (fault-injection checks)
//     --app <dir>            reuse an existing app directory (development of the soak itself)
//     --report <file>        also write the results as JSON
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ConnectionLost, DdpClient, withDeadline } from "./meteor-soak/ddp.mjs";
import { startUpstream } from "./meteor-soak/upstream.mjs";
import {
	Conn,
	LANES,
	newToken,
	pickLane,
	REFUSALS,
	Recorder,
	runOp,
} from "./meteor-soak/workload.mjs";

const { values: opts, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		package: { type: "string", default: "@vlasky/fibers@latest" },
		minutes: { type: "string" },
		short: { type: "boolean", default: false },
		scenarios: { type: "string", default: "core,reload,shutdown" },
		lanes: { type: "string" },
		reloads: { type: "string" },
		"pool-size": { type: "string" },
		port: { type: "string", default: "3999" },
		server: { type: "string" },
		app: { type: "string" },
		report: { type: "string" },
	},
});
const release = positionals[0];
if (!release) {
	console.error(
		"usage: node scripts/meteor-soak.mjs <meteor release> [options]",
	);
	process.exit(2);
}
const short = opts.short;
const minutes = Number(opts.minutes ?? (short ? 3 : 30));
const scenarios = opts.scenarios.split(",").map((s) => s.trim());
const laneNames = opts.lanes
	? opts.lanes.split(",").map((s) => s.trim())
	: Object.keys(LANES);
for (const name of laneNames)
	if (!LANES[name]) throw new Error(`unknown lane ${name}`);
for (const name of scenarios)
	if (!["core", "reload", "shutdown"].includes(name))
		throw new Error(`unknown scenario ${name}`);
const reloads = Number(opts.reloads ?? (short ? 3 : 6));
const port = Number(opts.port);
if (!Number.isFinite(minutes) || minutes < 1)
	throw new Error(
		`--minutes must be a number, at least 1 (got ${opts.minutes})`,
	);
if (
	scenarios.includes("reload") &&
	!(Number.isInteger(reloads) && reloads >= 1)
)
	throw new Error(
		`--reloads must be a whole number, at least 1 (got ${opts.reloads})`,
	);
if (!Number.isInteger(port) || port < 1 || port > 65534)
	throw new Error(`--port must be a port number (got ${opts.port})`);
const windows = process.platform === "win32";
const MiB = 1024 * 1024;

// Phase lengths scale with the run; short runs are an indicative check only.
const minute = 60_000;
const coreMs = minutes * minute;
const plan = {
	warmupMs: short
		? 45_000
		: Math.min(30 * minute, Math.max(3 * minute, coreMs * 0.15)),
	drainEveryMs: short
		? 40_000
		: Math.min(30 * minute, Math.max(3 * minute, coreMs / 6)),
	burstEveryMs: short
		? 30_000
		: Math.min(10 * minute, Math.max(90_000, coreMs / 12)),
	longMs: short ? [2_000, 8_000] : [5_000, 45_000],
	longCohort: short ? 4 : 8,
	users: 6,
	connsPerUser: 2,
	anonConns: 2,
	loopsPerConn: 2,
	thinkMs: [2, 30],
	serverBurst: 250,
	clientBurst: 150,
	memoryEnforcedAfterMs: 20 * minute,
};

const here = fileURLToPath(new URL(".", import.meta.url));
const soakDir = join(here, "..", "test", "meteor-soak");
// Real paths: process command lines and module paths show them (macOS's temp directory is a
// symlink; Windows may give a short 8.3 name).
const work = opts.app
	? null
	: realpathSync.native(mkdtempSync(join(tmpdir(), "fibers-soak-")));
const app = opts.app ? realpathSync.native(opts.app) : join(work, "app");
const httpUrl = `http://localhost:${port}`;
const wsUrl = `ws://localhost:${port}/websocket`;
const startedAt = Date.now();
const elapsed = () => `${((Date.now() - startedAt) / minute).toFixed(1)}m`;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const log = (...args) => console.log(`[soak ${elapsed()}]`, ...args);

// ---- results -----------------------------------------------------------------------------

const recorder = new Recorder();
const checks = []; // { name, ok, detail, indicative }
const drains = [];
const failures = [];
let aborted = false;

function fail(message) {
	if (failures.length < 100) failures.push(`[${elapsed()}] ${message}`);
	if (!aborted) log(`FAIL: ${message}`);
	aborted = true;
}

function check(name, ok, detail, { indicative = false } = {}) {
	checks.push({ name, ok, detail, indicative });
	if (!ok && !indicative) fail(`${name}: ${detail}`);
	return ok;
}

// ---- the app -----------------------------------------------------------------------------

// meteor is a .bat on Windows, run through cmd.exe: quote arguments that need it (a tarball
// path with spaces, a URL with &).
const winQuote = (arg) =>
	/[\s&|<>^"()%!]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
const meteorCommand = (args) => `meteor ${args.map(winQuote).join(" ")}`;

function meteor(args, cwd) {
	console.log(`$ meteor ${args.join(" ")}`);
	const result = spawnSync(
		windows ? meteorCommand(args) : "meteor",
		windows ? [] : args,
		{
			cwd,
			stdio: "inherit",
			shell: windows,
		},
	);
	if (result.status !== 0)
		throw new Error(`meteor ${args.join(" ")} exited with ${result.status}`);
}

function installSoakFiles() {
	mkdirSync(join(app, "server"), { recursive: true });
	mkdirSync(join(app, "client"), { recursive: true });
	mkdirSync(join(app, ".soak"), { recursive: true });
	copyFileSync(
		opts.server ?? join(soakDir, "server", "main.js"),
		join(app, "server", "main.js"),
	);
	copyFileSync(
		join(soakDir, "server", "generation.js"),
		join(app, "server", "generation.js"),
	);
	copyFileSync(
		join(soakDir, "client", "main.js"),
		join(app, "client", "main.js"),
	);
	copyFileSync(join(soakDir, "worker.cjs"), join(app, ".soak", "worker.cjs"));
	copyFileSync(
		join(soakDir, "probe-slow.cjs"),
		join(app, ".soak", "probe-slow.cjs"),
	);
}

const password = `pw-${randomBytes(6).toString("hex")}`;
const nonce = randomBytes(8).toString("hex");

function writeSettings(upstreamUrl) {
	const soak = {
		nonce,
		password,
		users: plan.users,
		upstream: upstreamUrl,
		appDir: app,
		workers: 3,
	};
	if (opts["pool-size"] !== undefined)
		soak.poolSize = Number(opts["pool-size"]);
	writeFileSync(
		join(app, ".soak", "settings.json"),
		JSON.stringify({ soak }, null, 2),
	);
}

// ---- meteor run and its log --------------------------------------------------------------

let server;
let tail = [];
const seen = {
	exitedCode: null,
	exitedSignal: null,
	shutdownBegin: null,
	shutdownDone: null,
};
let expectExit = false;
let tearingDown = false;
const crashPatterns = [
	/ERR_FIBER_/,
	/Segmentation fault|Abort trap|FATAL ERROR|Check failed|Illegal instruction|Bus error/,
];
const fatalPatterns = [
	/ERR_FIBER_/,
	/SOAK_VIOLATION/,
	/SOAK_UNHANDLED_REJECTION/,
	/SOAK_UNCAUGHT_EXCEPTION/,
	/SOAK_REFUSED_UNEXPECTED/,
	/Errors prevented startup/,
	/Your application has errors/,
	/Segmentation fault|Abort trap|FATAL ERROR|Check failed|Illegal instruction|Bus error/,
];

function onLine(line) {
	tail.push(line);
	if (tail.length > 300) tail = tail.slice(-200);
	console.log(`[meteor] ${line}`);
	let m = line.match(/Exited with code: (\d+)/);
	if (m) {
		seen.exitedCode = Number(m[1]);
		if (!expectExit) fail(`the server exited with code ${m[1]}`);
	}
	m = line.match(/Exited from signal: (\w+)/);
	if (m) {
		seen.exitedSignal = m[1];
		// Stopping the app sends SIGTERM (or SIGKILL); any other signal is a crash.
		if (!tearingDown || !/^SIG(TERM|KILL|INT)$/.test(m[1]))
			fail(`the server died from signal ${m[1]}`);
	}
	if (/Your application is crashing/.test(line) && !expectExit)
		fail("the server is crashing");
	m = line.match(/SOAK_SHUTDOWN (begin|done|failed) ?(.*)/);
	if (m) {
		if (m[1] === "begin") seen.shutdownBegin = JSON.parse(m[2]);
		else if (m[1] === "done") seen.shutdownDone = JSON.parse(m[2]);
		else fail(`graceful shutdown failed: ${m[2]}`);
	}
	// While the driver tears the app down, Mongo goes away under the server: only crashes and
	// fibers errors count then.
	for (const pattern of tearingDown ? crashPatterns : fatalPatterns)
		if (pattern.test(line)) fail(`server log: ${line.trim()}`);
}

function startMeteor() {
	const args = [
		"run",
		"--port",
		String(port),
		"--settings",
		join(".soak", "settings.json"),
	];
	console.log(`$ meteor ${args.join(" ")}`);
	server = spawn(
		windows ? meteorCommand(args) : "meteor",
		windows ? [] : args,
		{
			cwd: app,
			shell: windows,
			detached: !windows,
			env: { ...process.env, SERVER_NODE_OPTIONS: "--expose-gc" },
		},
	);
	let buffer = "";
	const onData = (d) => {
		buffer += d;
		const lines = buffer.split(/\r?\n/);
		buffer = lines.pop();
		for (const line of lines) onLine(line);
	};
	server.stdout.on("data", onData);
	server.stderr.on("data", onData);
	server.on("exit", (code) => {
		if (!stopping) fail(`meteor run exited (${code})`);
	});
}

let stopping = false;
function stopMeteor() {
	stopping = true;
	if (!server) return;
	if (windows)
		spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"], {
			stdio: "ignore",
		});
	else {
		try {
			process.kill(-server.pid, "SIGTERM");
		} catch {}
	}
}

/**
 * Processes still running from the app directory (server, mongod, the meteor tool), without
 * this driver. Null when the process list could not be read.
 */
function appProcesses() {
	const own = new Set([process.pid, process.ppid]);
	if (windows) {
		const r = spawnSync(
			"powershell",
			[
				"-NoProfile",
				"-Command",
				"Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
			],
			{ encoding: "utf8" },
		);
		if (r.status !== 0) return null;
		let list;
		try {
			list = JSON.parse(r.stdout);
		} catch {
			return null;
		}
		return []
			.concat(list)
			.filter((p) => p.CommandLine?.includes(app) && !own.has(p.ProcessId))
			.map((p) => ({ pid: p.ProcessId, command: p.CommandLine }));
	}
	const r = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
	if (r.status !== 0) return null;
	return r.stdout
		.split("\n")
		.filter((l) => l.includes(app))
		.map((l) => {
			const [pid, ...rest] = l.trim().split(/\s+/);
			return { pid: Number(pid), command: rest.join(" ") };
		})
		.filter((p) => !own.has(p.pid));
}

/** The app's server processes (node .meteor/local/build/main.js); null if unknown. */
function serverProcesses() {
	const list = appProcesses();
	return list?.filter((p) =>
		/[\\/]\.meteor[\\/]local[\\/]build[\\/]main\.js/.test(p.command),
	);
}

// ---- stats -------------------------------------------------------------------------------

async function stats(query = "", ms = 10_000) {
	const response = await fetch(`${httpUrl}/soak/stats${query}`, {
		signal: AbortSignal.timeout(ms),
	});
	if (!response.ok) throw new Error(`/soak/stats ${response.status}`);
	return response.json();
}

async function admin(query) {
	const response = await fetch(`${httpUrl}/soak/admin?${query}`, {
		signal: AbortSignal.timeout(90_000),
	});
	return response.json();
}

let bootId = null;
function checkServerState(s, where) {
	const st = s.stats;
	if (st.fibersCreated !== st.live + st.pooled + st.released)
		fail(
			`${where}: fibersCreated ${st.fibersCreated} != live ${st.live} + pooled ${st.pooled} + released ${st.released}`,
		);
	if (st.pooled > st.poolSize)
		fail(`${where}: pooled ${st.pooled} > poolSize ${st.poolSize}`);
	if (s.inFiber) fail(`${where}: /soak/stats ran inside a fiber`);
	for (const [name, n] of Object.entries(s.counters))
		if (name !== "expectedMethodErrorsLogged" && n !== 0)
			fail(
				`${where}: server counter ${name} = ${n} (${s.recentViolations.join(" | ")})`,
			);
	if (s.listeners !== 1) fail(`${where}: ${s.listeners} soak-event listeners`);
	if (s.workerLog.poolMismatch !== 0)
		fail(`${where}: a worker did not inherit the pool size or stack size`);
	if (bootId && s.bootId !== bootId)
		fail(`${where}: the server restarted (boot ${bootId} -> ${s.bootId})`);
}

async function waitForServer(predicate, ms, what) {
	const until = Date.now() + ms;
	let last;
	while (Date.now() < until && !aborted) {
		try {
			last = await stats("", 5000);
			if (last.ready && predicate(last)) return last;
		} catch {}
		await sleep(1000);
	}
	throw new Error(
		`${what}: not within ${ms / 1000} s (last ${JSON.stringify(last?.stats ?? null)})`,
	);
}

// ---- the environment shared with the lanes ----------------------------------------------

const env = {
	wsUrl,
	httpUrl,
	password,
	users: new Map(),
	loginOptions: {},
	counts: {
		crudOk: 0,
		httpCrudOk: 0,
		loginOk: 0,
		blockedOk: 0,
		meteorPublicationLeak: 0,
		ledgerSinceClear: 0,
		refusalKinds: new Set(),
	},
	recorder,
	onViolation: (message) => fail(`client saw: ${message}`),
};

// ---- core scenario -----------------------------------------------------------------------

let admitting = true;
let inFlight = 0;
let lastProgress = Date.now();

async function guarded(promise) {
	inFlight++;
	try {
		return await promise;
	} finally {
		inFlight--;
		lastProgress = Date.now();
	}
}

async function loop(conn, lanes, stopAt) {
	while (!aborted && Date.now() < stopAt) {
		if (!admitting) {
			await sleep(100);
			continue;
		}
		const lane = pickLane(lanes, !conn.username);
		if (!lane) return; // no lane in the selection runs anonymously
		const status = await guarded(runOp(env, conn, lane));
		if (status === "failed") {
			const last = recorder.failures.at(-1);
			fail(`lane ${lane}: ${last?.error} (token ${last?.token})`);
		}
		await sleep(
			plan.thinkMs[0] + Math.random() * (plan.thinkMs[1] - plan.thinkMs[0]),
		);
	}
}

async function longCohort(conns, stopAt) {
	const named = conns.filter((c) => c.username);
	const worker = async (i) => {
		while (!aborted && Date.now() < stopAt) {
			if (!admitting) {
				await sleep(200);
				continue;
			}
			const conn = named[i % named.length];
			const ms =
				plan.longMs[0] +
				Math.floor(Math.random() * (plan.longMs[1] - plan.longMs[0]));
			const token = newToken("long");
			const t0 = performance.now();
			try {
				await guarded(
					(async () => {
						const r = await conn.callWithin(
							ms + 20_000,
							"soak.long",
							token,
							ms,
						);
						conn.ident(r, token, "long");
					})(),
				);
				recorder.ok("long", performance.now() - t0);
			} catch (error) {
				recorder.fail("long", token, error);
				fail(`lane long: ${error.message}`);
			}
		}
	};
	await Promise.all(
		Array.from({ length: plan.longCohort }, (_, i) => worker(i)),
	);
}

async function burst(conns) {
	const named = conns.filter((c) => c.username);
	const t0 = performance.now();
	const token = newToken("burst");
	try {
		const serverSide = named[0].callWithin(
			60_000,
			"soak.burst",
			token,
			plan.serverBurst,
		);
		const clientSide = Array.from({ length: plan.clientBurst }, (_, i) => {
			const conn = named[i % named.length];
			const t = `${token}:${i}`;
			return conn
				.callWithin(60_000, "soak.long", t, 1500)
				.then((r) => conn.ident(r, t, "burst long"));
		});
		const parked = admin("terminateParkedWorker=1");
		const [w, r] = await guarded(
			Promise.all([parked, serverSide, ...clientSide]),
		);
		named[0].ident(r, token, "burst");
		if (r.peak < plan.serverBurst)
			throw new Error(`burst peak live ${r.peak} < ${plan.serverBurst}`);
		if (w.parkedLive !== 5 || w.exitCode !== 1)
			throw new Error(
				`worker terminated with parked fibers: ${JSON.stringify(w)}`,
			);
		recorder.ok("burst", performance.now() - t0);
		return r.peak;
	} catch (error) {
		recorder.fail("burst", token, error);
		fail(`burst: ${error.message}`);
		return 0;
	}
}

async function drain(index, phase) {
	admitting = false;
	const t0 = Date.now();
	const settleMs = plan.longMs[1] + 30_000;
	while (inFlight > 0 && Date.now() - t0 < settleMs && !aborted)
		await sleep(100);
	if (inFlight > 0) {
		fail(
			`drain ${index}: ${inFlight} operations still unanswered after ${settleMs / 1000} s (stall)`,
		);
		return;
	}
	await admin("pause=1");
	// Three consecutive idle samples, polled from outside any fiber.
	let good = 0;
	let s;
	const until = Date.now() + 60_000;
	while (good < 3 && Date.now() < until && !aborted) {
		s = await stats("?workers=1");
		checkServerState(s, `drain ${index}`);
		const idle =
			s.stats.live === 0 &&
			Object.values(s.pending).every((n) => n === 0) &&
			s.workers.every((w) => !w.timeout && w.live === 0);
		good = idle ? good + 1 : 0;
		if (good < 3) await sleep(1000);
	}
	if (good < 3) {
		fail(
			`drain ${index}: not idle within 60 s: live ${s?.stats.live}, pending ${JSON.stringify(s?.pending)}, workers ${JSON.stringify(s?.workers?.map((w) => w.live))}`,
		);
		return;
	}
	const active = s.workers.filter((w) => !w.retiring);
	if (active.length !== 3)
		fail(`drain ${index}: ${active.length} workers instead of 3`);
	for (const w of s.workers)
		if (
			w.timeout ||
			w.fibersCreated !== w.live + w.pooled + w.released ||
			w.pooled > w.poolSize ||
			w.poolSize !== w.expectedPool ||
			w.refused !== 0
		)
			fail(`drain ${index}: worker ${w.id} stats ${JSON.stringify(w)}`);
	const g = await stats("?gc=1");
	checkServerState(g, `drain ${index}`);
	// Exactly-once accounting of acknowledged writes and login hooks (exact only while no
	// operation failed half-way).
	if (recorder.failures.length === 0) {
		const expected = env.counts.crudOk + env.counts.httpCrudOk;
		if (g.crudCounter !== expected)
			fail(
				`drain ${index}: shared counter ${g.crudCounter} != ${expected} acknowledged writes`,
			);
		if (g.ledgerCount !== env.counts.ledgerSinceClear)
			fail(
				`drain ${index}: ${g.ledgerCount} ledger entries for ${env.counts.ledgerSinceClear} acknowledged writes`,
			);
		if (g.hooks.onLogin !== env.counts.loginOk)
			fail(
				`drain ${index}: onLogin ran ${g.hooks.onLogin} times for ${env.counts.loginOk} logins`,
			);
		if (g.hooks.validateRejected !== env.counts.blockedOk)
			fail(
				`drain ${index}: validateLoginAttempt rejected ${g.hooks.validateRejected}, expected ${env.counts.blockedOk}`,
			);
	}
	drains.push({
		index,
		phase,
		atMs: Date.now() - coreStartedAt,
		settleMs: Date.now() - t0,
		live: g.stats.live,
		fibersCreated: g.stats.fibersCreated,
		pooled: g.stats.pooled,
		released: g.stats.released,
		switches: g.stats.switches,
		poolSize: g.stats.poolSize,
		heapUsed: g.memory.heapUsed,
		rss: g.memory.rss,
		external: g.memory.external,
		arrayBuffers: g.memory.arrayBuffers,
		gcRuns: g.gcRuns,
		workers: s.workers.map((w) => ({
			id: w.id,
			created: w.fibersCreated,
			poolSize: w.poolSize,
		})),
	});
	const d = drains.at(-1);
	log(
		`drain ${index} (${phase}): live ${d.live}, created ${d.fibersCreated}, pooled ${d.pooled}, released ${d.released}, heap ${(d.heapUsed / MiB).toFixed(1)} MiB, rss ${(d.rss / MiB).toFixed(1)} MiB, settled in ${(d.settleMs / 1000).toFixed(1)} s`,
	);
	await admin("pause=0&clearLedger=1");
	env.counts.ledgerSinceClear = 0;
	admitting = true;
}

let coreStartedAt = 0;

async function openConns() {
	const conns = [];
	for (let u = 0; u < plan.users; u++)
		for (let k = 0; k < plan.connsPerUser; k++)
			conns.push(new Conn(env, `soak${u}`));
	for (let a = 0; a < plan.anonConns; a++) conns.push(new Conn(env, null));
	// The first connection of each user logs in with the password, the others resume.
	for (const conn of conns) {
		const first = conns.find(
			(c) => c.username === conn.username && c.resumeToken,
		);
		if (first) conn.resumeToken = first.resumeToken;
		await conn.open();
	}
	return conns;
}

async function core() {
	log(`core: ${minutes} min, lanes ${laneNames.join(",")}`);
	const conns = await openConns();
	coreStartedAt = Date.now();
	const stopAt = coreStartedAt + coreMs;
	const loops = [];
	for (const conn of conns)
		for (let i = 0; i < plan.loopsPerConn; i++)
			loops.push(loop(conn, laneNames, stopAt));
	loops.push(longCohort(conns, stopAt));

	// Heartbeat: a stats sample every 5 s, which must answer within 5 s.
	let misses = 0;
	let peak = 0;
	const heartbeat = (async () => {
		while (!aborted && Date.now() < stopAt) {
			try {
				const s = await stats("", 5000);
				checkServerState(s, "heartbeat");
				misses = 0;
				peak = Math.max(peak, s.stats.live);
			} catch (error) {
				if (++misses >= 3)
					fail(
						`heartbeat: /soak/stats did not answer 3 times (${error.message})`,
					);
			}
			if (admitting && Date.now() - lastProgress > 60_000)
				fail("no operation completed for 60 s (stall)");
			await sleep(5000);
		}
	})();

	// Schedule: bursts and drains; the first burst falls inside the warm-up.
	let nextBurst =
		coreStartedAt + Math.min(plan.burstEveryMs, plan.warmupMs / 2);
	let nextDrain = coreStartedAt + plan.warmupMs;
	let drainIndex = 0;
	let burstPeak = 0;
	while (!aborted && Date.now() < stopAt) {
		const now = Date.now();
		if (now >= nextBurst) {
			nextBurst = now + plan.burstEveryMs;
			if (admitting) burstPeak = Math.max(burstPeak, await burst(conns));
		} else if (now >= nextDrain) {
			nextDrain = now + plan.drainEveryMs;
			await drain(++drainIndex, drainIndex === 1 ? "warm-up end" : "measured");
		}
		await sleep(250);
	}
	await Promise.all(loops);
	await heartbeat;
	if (!aborted) await drain(++drainIndex, "final");
	for (const conn of conns) conn.client?.close();
	return { peak, burstPeak };
}

function slopePerHour(points) {
	const n = points.length;
	if (n < 2) return 0;
	const mx = points.reduce((s, p) => s + p.x, 0) / n;
	const my = points.reduce((s, p) => s + p.y, 0) / n;
	let num = 0;
	let den = 0;
	for (const p of points) {
		num += (p.x - mx) * (p.y - my);
		den += (p.x - mx) ** 2;
	}
	return den === 0 ? 0 : (num / den) * 3_600_000;
}

function memoryVerdict() {
	const base = drains.find((d) => d.phase === "warm-up end");
	if (!base || drains.length < 3) {
		check("memory", true, `only ${drains.length} drains: not assessed`, {
			indicative: true,
		});
		return;
	}
	const last = drains.at(-1);
	const spanMs = last.atMs - base.atMs;
	const indicative = spanMs < plan.memoryEnforcedAfterMs;
	const series = drains.filter((d) => d.atMs >= base.atMs);
	const third = Math.max(1, Math.floor(series.length / 3));
	const persistent = (key) =>
		Math.min(...series.slice(-third).map((d) => d[key])) >
		Math.max(...series.slice(0, third).map((d) => d[key]));
	for (const [key, floor, share] of [
		["heapUsed", 16 * MiB, 0.1],
		["rss", 64 * MiB, 0.15],
	]) {
		const growth = last[key] - base[key];
		const limit = Math.max(floor, base[key] * share);
		const slope = slopePerHour(series.map((d) => ({ x: d.atMs, y: d[key] })));
		const ok = !(growth > limit && persistent(key));
		check(
			`memory ${key}`,
			ok,
			`${(base[key] / MiB).toFixed(1)} -> ${(last[key] / MiB).toFixed(1)} MiB over ${(spanMs / minute).toFixed(1)} min (growth ${(growth / MiB).toFixed(1)} MiB, limit ${(limit / MiB).toFixed(1)} MiB, slope ${(slope / MiB).toFixed(1)} MiB/h)${indicative ? ", indicative only (measured window under 20 min)" : ""}`,
			{ indicative },
		);
	}
}

/**
 * Finished fibers are reused, so fibersCreated is the high-water mark of live fibers, however
 * many operations ran: it must stay near the highest concurrency observed (bursts, heartbeat
 * samples), and once the bursts have set the peak it must level off.
 */
function reuseVerdict({ peak, burstPeak }) {
	const last = drains.at(-1);
	if (!last) return;
	const observed = Math.max(peak ?? 0, burstPeak ?? 0);
	const bound = Math.round(observed * 1.5) + 64;
	check(
		"fibersCreated stays near the peak concurrency",
		last.fibersCreated <= bound,
		`${last.fibersCreated} created, highest live observed ${observed} (bound ${bound})`,
	);
	const poolSize = drains.at(-1).poolSize;
	if (observed > poolSize)
		check(
			"stacks released beyond the pool",
			last.released > 0,
			`released ${last.released}, pool ${poolSize}, peak above ${observed}`,
		);
	const base = drains.find((d) => d.phase === "warm-up end");
	const half = drains[Math.floor(drains.length / 2)];
	if (base && drains.length >= 5) {
		const spanMs = last.atMs - base.atMs;
		const grew = last.fibersCreated - half.fibersCreated;
		const allowed = Math.max(32, Math.round(half.fibersCreated * 0.1));
		check(
			"fibersCreated levels off",
			grew <= allowed,
			`${half.fibersCreated} at drain ${half.index} -> ${last.fibersCreated} (allowed +${allowed})${spanMs < plan.memoryEnforcedAfterMs ? ", indicative only (measured window under 20 min)" : ""}`,
			{ indicative: spanMs < plan.memoryEnforcedAfterMs },
		);
	}
}

/** A pass needs real coverage: every selected lane, every refusal, bursts and drains. */
function coverageVerdict() {
	const missing = [...laneNames, "long", "burst"].filter(
		(name) => (recorder.lanes.get(name)?.ok ?? 0) === 0,
	);
	check(
		"every lane completed operations",
		missing.length === 0,
		missing.length
			? `none completed: ${missing.join(", ")}`
			: `${laneNames.length + 2} lanes`,
	);
	if (laneNames.includes("refusal")) {
		const kinds = Object.keys(REFUSALS).filter(
			(k) => !env.counts.refusalKinds.has(k),
		);
		check(
			"every refusal probe passed at least once",
			kinds.length === 0,
			kinds.length
				? `never passed: ${kinds.join(", ")}`
				: `${Object.keys(REFUSALS).length} probes`,
		);
	}
	check("drains", drains.length >= 2, `${drains.length} drains`);
}

// ---- reload scenario ---------------------------------------------------------------------

async function reloadScenario() {
	log(`reload: ${reloads} cycles of file edits under load`);
	const conns = [
		new Conn(env, "soak0"),
		new Conn(env, "soak1"),
		new Conn(env, null),
	];
	for (const conn of conns) await conn.open();
	let stop = false;
	// Lost connections and timeouts are expected only between a server edit and the recovery
	// check after it; everywhere else they fail the run.
	let restarting = false;
	let loopsPaused = false;
	let loopsBusy = 0;
	const tolerate = () => restarting;
	const lanes = ["crud", "context", "http", "calls", "board"];
	const loops = conns.map(async (conn) => {
		while (!stop && !aborted) {
			if (loopsPaused) {
				await sleep(50);
				continue;
			}
			loopsBusy++;
			try {
				if (!conn.client?.open) {
					if (!restarting) {
						fail(
							`reload: ${conn.username ?? "anonymous"} lost its connection outside a restart`,
						);
						return;
					}
					await conn.ensure();
				}
				const lane = pickLane(lanes, !conn.username);
				const status = await runOp(env, conn, lane, { tolerate });
				if (status === "failed")
					fail(`reload lane ${lane}: ${recorder.failures.at(-1)?.error}`);
			} catch (error) {
				fail(`reload: reconnect failed: ${error.message}`);
			} finally {
				loopsBusy--;
			}
			await sleep(20);
		}
	});
	let s0 = await stats();
	bootId = s0.bootId;
	for (let cycle = 1; cycle <= reloads && !aborted; cycle++) {
		const clientEdit = cycle % 3 === 0;
		const t0 = Date.now();
		if (clientEdit) {
			// Autoupdate: a client-only edit changes the published client version, and the
			// server keeps running (bootId stays pinned, so a restart fails the checks).
			const watcher = new DdpClient(wsUrl);
			try {
				await watcher.connect();
				const versions = watcher.subscribe("meteor_autoupdate_clientVersions");
				await withDeadline(versions.ready, 30_000, "autoupdate subscription");
				const docs = watcher.docs("meteor_autoupdate_clientVersions");
				const versionKey = () => JSON.stringify([...docs.entries()]);
				const before = versionKey();
				writeFileSync(
					join(app, "client", "main.js"),
					`export const CLIENT_GENERATION = ${cycle};\n`,
				);
				await versions.until(
					() => versionKey() !== before,
					120_000,
					"client version change",
				);
			} catch (error) {
				fail(`reload ${cycle}: ${error.message}`);
				break;
			} finally {
				watcher.close();
			}
		} else {
			restarting = true;
			bootId = null;
			writeFileSync(
				join(app, "server", "generation.js"),
				`export const GENERATION = ${cycle};\n`,
			);
			try {
				s0 = await waitForServer(
					(x) => x.generation === cycle && x.bootId !== s0.bootId,
					240_000,
					`reload ${cycle}: restarted server`,
				);
				bootId = s0.bootId;
			} catch (error) {
				fail(error.message);
				break;
			}
			// Recovery: with the other loops paused, every connection reconnects and logs in
			// again with its resume token (same user id), gets a full board subscription with
			// its own documents, and runs an identity-checked call.
			loopsPaused = true;
			while (loopsBusy > 0) await sleep(50);
			const until = Date.now() + 120_000;
			for (const conn of conns) {
				let recovered = false;
				while (!recovered && !aborted && Date.now() < until) {
					try {
						await conn.ensure();
						// A lost connection just after the restart is still possible: such
						// operations count as disrupted and are retried; anything else fails.
						const always = () => true;
						const first = await runOp(
							env,
							conn,
							conn.username ? "board" : "context",
							{
								noChurn: true,
								tolerate: always,
							},
						);
						const second =
							first === "ok"
								? await runOp(env, conn, "context", { tolerate: always })
								: first;
						if (first === "failed" || second === "failed") {
							fail(
								`reload ${cycle}: recovery: ${recorder.failures.at(-1)?.error}`,
							);
							break;
						}
						recovered = first === "ok" && second === "ok";
						if (!recovered) await sleep(500);
					} catch (error) {
						fail(`reload ${cycle}: reconnect: ${error.message}`);
						break;
					}
				}
				if (!recovered && !aborted)
					fail(
						`reload ${cycle}: ${conn.username ?? "anonymous"} did not recover in 120 s`,
					);
			}
			restarting = false;
			loopsPaused = false;
		}
		const s = await stats("?workers=1");
		checkServerState(s, `reload ${cycle}`);
		const procs = serverProcesses();
		check(
			`reload ${cycle}: one server process`,
			procs?.length === 1,
			procs
				? `${procs.length}: ${procs.map((p) => p.pid).join(",")}`
				: "could not list processes",
		);
		const responsive = s.workers.filter((w) => !w.timeout && !w.retiring);
		check(
			`reload ${cycle}: workers up`,
			responsive.length === 3,
			`${responsive.length} responsive workers`,
		);
		if (clientEdit)
			check(
				`reload ${cycle} (client edit) keeps the server`,
				s.bootId === s0.bootId,
				`boot ${s0.bootId} -> ${s.bootId}`,
			);
		// Keep the load going for a while on the new server before the next edit.
		await sleep(short ? 5000 : 20_000);
		log(
			`reload ${cycle} (${clientEdit ? "client" : "server"} edit) recovered in ${((Date.now() - t0) / 1000).toFixed(1)} s, boot ${s.bootId}`,
		);
	}
	stop = true;
	await Promise.all(loops);
	for (const conn of conns) conn.client?.close();
}

// ---- shutdown scenario -------------------------------------------------------------------

async function shutdownScenario() {
	log("shutdown: graceful exit with fibers parked");
	const conns = [new Conn(env, "soak2"), new Conn(env, "soak3")];
	for (const conn of conns) await conn.open();
	const parked = Array.from({ length: 10 }, (_, i) =>
		conns[i % 2].client
			.call("soak.long", newToken("park"), 120_000)
			.catch((e) => e),
	);
	const sub = conns[0].client.subscribe(
		"soak.streamPub",
		newToken("parkstream"),
	);
	await withDeadline(sub.ready, 30_000, "parked stream publication");
	const s = await waitForServer(
		(x) => x.pending.long === 10,
		30_000,
		"parked fibers",
	);
	// meteor run also sends SIGTERM to the old server on each reload: only this exit counts.
	seen.shutdownBegin = null;
	seen.shutdownDone = null;
	expectExit = true;
	if (windows) await admin("shutdown=1");
	else process.kill(s.pid, "SIGTERM");
	const until = Date.now() + 60_000;
	while (
		seen.exitedCode === null &&
		seen.exitedSignal === null &&
		Date.now() < until
	)
		await sleep(250);
	check(
		"shutdown: handler started with fibers parked",
		seen.shutdownBegin?.long === 10 &&
			seen.shutdownBegin.streamFibers >= 1 &&
			seen.shutdownBegin.live >= 11,
		JSON.stringify(seen.shutdownBegin),
	);
	check(
		"shutdown: cleanup fiber finished",
		seen.shutdownDone?.marked === true,
		JSON.stringify(seen.shutdownDone),
	);
	check(
		"shutdown: exit code 0",
		seen.exitedCode === 0,
		`code ${seen.exitedCode}, signal ${seen.exitedSignal}`,
	);
	const results = await withDeadline(
		Promise.all(parked),
		30_000,
		"parked calls after the exit",
	).catch((error) => [error]);
	check(
		"shutdown: parked calls ended by the disconnect",
		results.every(
			(r) => r instanceof ConnectionLost || r?.name === "ConnectionLost",
		),
		results.map((r) => r?.name ?? typeof r).join(","),
	);
	await sleep(2000);
	check(
		"shutdown: no server process left",
		serverProcesses()?.length === 0,
		JSON.stringify(serverProcesses() ?? "could not list processes"),
	);
}

// ---- summary -----------------------------------------------------------------------------

function percentile(sorted, p) {
	if (sorted.length === 0) return 0;
	return sorted[
		Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
	];
}

function table(rows, headers) {
	const widths = headers.map((h, i) =>
		Math.max(h.length, ...rows.map((r) => String(r[i]).length)),
	);
	const line = (cells) =>
		cells.map((c, i) => String(c).padStart(widths[i])).join("  ");
	return [
		line(headers),
		line(widths.map((w) => "-".repeat(w))),
		...rows.map(line),
	].join("\n");
}

function summary(extra) {
	const laneRows = [...recorder.lanes.entries()]
		.sort((a, b) => b[1].ok - a[1].ok)
		.map(([name, e]) => {
			const sorted = [...e.latencies].sort((a, b) => a - b);
			return [
				name,
				e.ok,
				e.failed,
				e.disrupted,
				e.skipped,
				percentile(sorted, 50).toFixed(0),
				percentile(sorted, 99).toFixed(0),
				(sorted.at(-1) ?? 0).toFixed(0),
			];
		});
	const total = [...recorder.lanes.values()].reduce((s, e) => s + e.ok, 0);
	console.log(
		`\n==== Meteor soak ${release}, ${opts.package}, ${process.platform}-${process.arch} ====`,
	);
	console.log(
		`scenarios ${scenarios.join(",")}${scenarios.includes("core") ? `; core ${minutes} min` : ""}; ${total} operations; peak live seen ${extra.peak ?? "-"}; burst peak ${extra.burstPeak ?? "-"}`,
	);
	console.log(
		`\nOperations by lane (latency ms)\n${table(laneRows, ["lane", "ok", "failed", "disrupted", "skipped", "p50", "p99", "max"])}`,
	);
	if (drains.length > 0) {
		const rows = drains.map((d) => [
			d.index,
			d.phase,
			(d.atMs / minute).toFixed(1),
			d.live,
			d.fibersCreated,
			d.pooled,
			d.released,
			(d.heapUsed / MiB).toFixed(1),
			(d.rss / MiB).toFixed(1),
			(d.external / MiB).toFixed(1),
			d.gcRuns,
		]);
		console.log(
			`\nDrains (after settling; memory after forced GC)\n${table(rows, ["#", "phase", "min", "live", "created", "pooled", "released", "heap MiB", "rss MiB", "ext MiB", "gc"])}`,
		);
	}
	if (checks.length > 0) {
		console.log("\nChecks");
		for (const c of checks)
			console.log(
				`  ${c.ok ? "ok  " : c.indicative ? "warn" : "FAIL"}  ${c.name}: ${c.detail}`,
			);
	}
	if (recorder.failures.length > 0) {
		console.log("\nFailed operations (first 50)");
		for (const f of recorder.failures)
			console.log(`  ${f.at} ${f.lane} ${f.token}: ${f.error}`);
	}
	if (failures.length > 0) {
		console.log("\nFailures");
		for (const f of failures) console.log(`  ${f}`);
	}
	const verdict = failures.length === 0 ? "PASS" : "FAIL";
	console.log(`\nmeteor-soak ${release}: ${verdict}`);
	if (opts.report)
		writeFileSync(
			opts.report,
			JSON.stringify(
				{
					release,
					package: opts.package,
					platform: `${process.platform}-${process.arch}`,
					minutes,
					scenarios,
					lanes: Object.fromEntries(recorder.lanes),
					drains,
					checks,
					failures,
					operationFailures: recorder.failures,
					counts: env.counts,
					verdict,
				},
				(key, value) => (key === "latencies" ? undefined : value),
				2,
			),
		);
	return verdict;
}

// ---- main --------------------------------------------------------------------------------

process.on("unhandledRejection", (error) => {
	fail(`driver: unhandled rejection ${error?.stack ?? error}`);
});

let upstream;
let extra = {};
let accountsFallback = null;
let cleanedUp = false;

async function cleanup() {
	if (cleanedUp) return;
	cleanedUp = true;
	tearingDown = true;
	expectExit = true;
	stopMeteor();
	upstream?.close();
	// Wait for meteor run to exit and its output to end.
	if (server && server.exitCode === null && server.signalCode === null)
		await Promise.race([
			new Promise((ok) => server.once("close", ok)),
			sleep(20_000),
		]);
	await sleep(2000);
	let left = appProcesses();
	if (left === null) fail("cleanup: could not list processes");
	else if (left.length > 0) {
		console.log(
			`killing leftover processes: ${left.map((p) => `${p.pid} ${p.command.slice(0, 80)}`).join("; ")}`,
		);
		for (const p of left) {
			try {
				if (windows)
					spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], {
						stdio: "ignore",
					});
				else process.kill(p.pid, "SIGKILL");
			} catch {}
		}
		await sleep(2000);
		left = appProcesses();
		if (left?.length)
			fail(`cleanup: processes survived: ${left.map((p) => p.pid).join(", ")}`);
	}
	if (work) {
		try {
			rmSync(work, {
				recursive: true,
				force: true,
				maxRetries: 5,
				retryDelay: 1000,
			});
		} catch (error) {
			console.warn(`could not remove ${work}: ${error.message}`);
		}
	}
}

// Interrupted (Ctrl-C, a cancelled job): stop the app and its Mongo before leaving.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
	process.on(signal, () => {
		fail(`driver: interrupted by ${signal}`);
		cleanup().finally(() => process.exit(130));
	});

try {
	if (!opts.app) {
		meteor(["create", "--release", release, "--bare", "app"], work);
		const packages = ["mongo", "webapp", "email", "check", "ddp", "random"];
		try {
			meteor(["add", ...packages, "accounts-password"], app);
		} catch (error) {
			// Meteor 3.5/3.6 compile accounts-password's argon2 when it is added on Windows,
			// which fails on GitHub's runners (Meteor's node-gyp does not know Visual Studio
			// 2026; Meteor 3.5.2 misses cross-env). Fall back to accounts-base with the app's
			// own login handler, and say so in the results.
			if (!windows) throw error;
			accountsFallback = error.message;
			meteor(["add", ...packages, "accounts-base"], app);
		}
		// node-fetch 2: the library behind Meteor's fetch package (see the server's fetch notes).
		meteor(
			[
				"npm",
				"install",
				opts.package,
				"node-fetch@2",
				"--no-audit",
				"--no-fund",
			],
			app,
		);
	}
	const pkg = join(app, "node_modules", "@vlasky", "fibers");
	log(
		`installed @vlasky/fibers ${JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version}${existsSync(join(pkg, "build")) ? " (compiled)" : " (prebuild)"}`,
	);
	installSoakFiles();
	upstream = await startUpstream();
	writeSettings(upstream.url);
	startMeteor();
	const s = await waitForServer(() => true, 15 * minute, "server start");
	bootId = s.bootId;
	log(
		`server ${s.node} pid ${s.pid}, replica set ${s.replicaSet}, gc ${s.gcAvailable}, pool ${s.stats.poolSize}`,
	);
	env.loginOptions = { secretLogin: s.accounts === "base" };
	check(
		"accounts-password installed",
		s.accounts === "password",
		s.accounts === "password"
			? "logins use accounts-password"
			: `accounts-base with the app's login handler instead (${accountsFallback ?? "accounts-password missing"})`,
		{ indicative: true },
	);
	check(
		"Meteor.settings reach the server",
		s.settingsNonce === nonce,
		`nonce ${s.settingsNonce}`,
	);
	check(
		"local Mongo is a replica set (change streams)",
		s.replicaSet !== null,
		`setName ${s.replicaSet}`,
	);
	check(
		"server has gc() for drain samples",
		s.gcAvailable,
		"SERVER_NODE_OPTIONS=--expose-gc",
		{ indicative: true },
	);
	check(
		"accounts onCreateUser ran in fibers",
		s.hooks.createUser >= plan.users + 1 || opts.app !== undefined,
		`${s.hooks.createUser} users created`,
	);
	if (!aborted && scenarios.includes("core")) {
		extra = await core();
		if (!aborted) {
			memoryVerdict();
			reuseVerdict(extra);
			coverageVerdict();
		}
		check(
			"known Meteor ddp-server unblock leak (Meteor issue, not fibers): publication invocation seen in later timer callbacks",
			env.counts.meteorPublicationLeak === 0,
			`${env.counts.meteorPublicationLeak} timer callbacks saw Meteor.userId() of their own user through it`,
			{ indicative: true },
		);
	}
	if (!aborted && scenarios.includes("reload")) await reloadScenario();
	if (!aborted && scenarios.includes("shutdown")) await shutdownScenario();
} catch (error) {
	fail(`driver: ${error.stack ?? error.message}`);
} finally {
	await cleanup();
}
// The verdict comes last: after the server stopped, its output was read to the end and the
// leftover-process check ran, so late failures count.
const verdict = summary(extra);
if (verdict !== "PASS" && tail.length > 0)
	console.log(`\nlast server output:\n${tail.slice(-40).join("\n")}`);
process.exit(verdict === "PASS" ? 0 : 1);
