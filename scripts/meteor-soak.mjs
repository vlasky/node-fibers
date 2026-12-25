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
//     --short                a quick local check: 3 minutes (runs of 5 minutes or less always
//                            use the short phases)
//     --scenarios <list>     comma list of core,reload,shutdown (default all three)
//     --lanes <list>         comma list of core lanes to run (default all)
//     --reloads <n>          reload cycles (default 6, short 3)
//     --pool-size <n>        Fiber.setPoolSize() in the server before the first fiber
//     --port <n>             meteor run port (default 3999; Mongo takes port + 1)
//     --server <file>        use this file as server/main.js (fault-injection checks)
//     --app <dir>            reuse an existing app directory (development of the soak itself)
//     --report <file>        also write the results as JSON (rewritten after every drain, and
//                            on interruption, so a cut-off run still leaves its results)
//     --max-minutes <n>      stop the whole run after this many minutes (setup included), with
//                            the results so far and a failure: CI sets it below the step's
//                            timeout so that the report is always written
//     --help                 this text
import { execFile, spawn, spawnSync } from "node:child_process";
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
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ConnectionLost, DdpClient, withDeadline } from "./meteor-soak/ddp.mjs";
import { memoryVerdict } from "./meteor-soak/memory.mjs";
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
		"max-minutes": { type: "string" },
		help: { type: "boolean", default: false },
	},
});
if (opts.help) {
	const header = readFileSync(fileURLToPath(import.meta.url), "utf8")
		.split("\n")
		.filter((line) => line.startsWith("//"))
		.map((line) => line.replace(/^\/\/ ?/, ""));
	console.log(
		header
			.slice(0, header.findIndex((l) => l.trim().startsWith("--help")) + 1)
			.join("\n"),
	);
	process.exit(0);
}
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
	if (!Object.hasOwn(LANES, name)) throw new Error(`unknown lane ${name}`);
if (opts.lanes && !scenarios.includes("core"))
	console.warn(
		"--lanes selects core lanes; the core scenario is not selected, so it is ignored",
	);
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
if (
	opts["pool-size"] !== undefined &&
	!(
		Number.isInteger(Number(opts["pool-size"])) &&
		Number(opts["pool-size"]) >= 0
	)
)
	throw new Error(
		`--pool-size must be a whole number, 0 or more (got ${opts["pool-size"]})`,
	);
if (!Number.isInteger(port) || port < 1 || port > 65534)
	throw new Error(`--port must be a port number (got ${opts.port})`);
const windows = process.platform === "win32";
const MiB = 1024 * 1024;

// Phase lengths scale with the run; short runs are an indicative check only. Runs of 5 minutes
// or less use the short phases, so that they still get a burst and two drains.
const minute = 60_000;
const coreMs = minutes * minute;
const quick = short || minutes <= 5;
const plan = {
	warmupMs: quick
		? Math.min(45_000, coreMs * 0.5)
		: Math.min(30 * minute, Math.max(3 * minute, coreMs * 0.15)),
	drainEveryMs: quick
		? 40_000
		: Math.min(30 * minute, Math.max(3 * minute, coreMs / 6)),
	burstEveryMs: quick
		? Math.min(30_000, coreMs * 0.3)
		: Math.min(10 * minute, Math.max(90_000, coreMs / 12)),
	// The long cohort keeps its 5-45 s waits in every run without --short.
	// (capped at a sixth of the core scenario, so that a 1-minute run still gets its bursts)
	longMs: short
		? [2_000, 8_000]
		: [5_000, Math.min(45_000, Math.max(8_000, coreMs / 6))],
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
		let data = null;
		try {
			data = m[1] === "failed" ? null : JSON.parse(m[2]);
		} catch {
			fail(`unreadable shutdown line: ${line}`);
		}
		if (m[1] === "begin") seen.shutdownBegin = data;
		else if (m[1] === "done") seen.shutdownDone = data;
		// Ignored only when the server confirmed the teardown (then Mongo stopping under the
		// graceful path is expected); otherwise a failed graceful shutdown fails the run.
		else if (!(tearingDown && teardownAck))
			fail(`graceful shutdown failed: ${m[2]}`);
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
	launcherPid = server.pid;
	setTimeout(recordOwned, 2000).unref();
	ownershipTimer = setInterval(recordOwned, 15_000);
	ownershipTimer.unref();
	// One partial-line buffer per stream: interleaved chunks of stdout and stderr must not
	// splice lines together.
	const reader = (stream) => {
		let buffer = "";
		stream.setEncoding("utf8");
		stream.on("data", (d) => {
			buffer += d;
			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop();
			for (const line of lines) onLine(line);
		});
		stream.on("end", () => {
			if (buffer) onLine(buffer);
		});
	};
	reader(server.stdout);
	reader(server.stderr);
	server.on("exit", (code) => {
		if (!stopping) fail(`meteor run exited (${code})`);
	});
}

let stopping = false;
let ownershipTimer = null;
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
 * All processes: pid, parent pid, start time and the raw command line (whitespace inside it
 * kept); null when the list could not be read.
 */
async function processList() {
	// Asynchronous, with a timeout, so that a slow process query (CIM on a busy Windows runner)
	// never blocks the driver's sockets and timers.
	const run = (command, args, env) =>
		new Promise((resolve) => {
			execFile(
				command,
				args,
				{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000, env },
				(error, stdout) => resolve(error ? null : stdout),
			);
		});
	if (windows) {
		const out = await run("powershell", [
			"-NoProfile",
			"-Command",
			"Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{n='Start';e={$_.CreationDate.ToString('o')}},CommandLine | ConvertTo-Json -Compress",
		]);
		if (out === null) return null;
		try {
			return [].concat(JSON.parse(out)).map((p) => ({
				pid: p.ProcessId,
				ppid: p.ParentProcessId,
				start: String(p.Start ?? ""),
				command: p.CommandLine ?? "",
			}));
		} catch {
			return null;
		}
	}
	const out = await run("ps", ["-axo", "pid=,ppid=,lstart=,command="], {
		...process.env,
		LC_ALL: "C",
	});
	if (out === null) return null;
	const list = [];
	for (const line of out.split("\n")) {
		const m = line.match(
			/^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/,
		);
		if (m)
			list.push({
				pid: Number(m[1]),
				ppid: Number(m[2]),
				start: m[3],
				command: m[4],
			});
	}
	return list;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The app path as a whole path component: /tmp/x/app matches /tmp/x/app/... but not
// /tmp/x/app-backup.
const appPathPattern = new RegExp(
	`${escapeRegExp(app)}(?=$|[\\\\/\\s"'])`,
	windows ? "i" : "",
);
const serverPattern = /[\\/]\.meteor[\\/]local[\\/]build[\\/]main\.js/;
const mongodPattern = /mongod/;

// Processes this driver started (meteor run) and their descendants, recorded while they are
// alive, with their start time: a pid seen again later only counts as ours if it is still the
// same process. Recorded right after the start, every 15 s while the app runs, after every
// reload and before cleanup.
const owned = new Map();
let launcherPid = null;
let recording = Promise.resolve();

function recordOwned() {
	recording = recording.then(async () => {
		if (launcherPid === null) return;
		const list = await processList();
		if (!list) return;
		const byPid = new Map(list.map((p) => [p.pid, p]));
		// A recorded pid that is now another process (pid reuse) is forgotten.
		for (const [pid, rec] of owned)
			if (byPid.has(pid) && byPid.get(pid).start !== rec.start)
				owned.delete(pid);
		const launcher = byPid.get(launcherPid);
		// The launcher counts only while it is our own child.
		if (launcher && launcher.ppid === process.pid && !owned.has(launcherPid))
			owned.set(launcherPid, {
				start: launcher.start,
				command: launcher.command,
			});
		for (let grew = true; grew; ) {
			grew = false;
			for (const p of list) {
				if (owned.has(p.pid)) continue;
				const parent = owned.get(p.ppid);
				// The parent must be alive now and still the process we recorded.
				if (parent && byPid.get(p.ppid)?.start === parent.start) {
					owned.set(p.pid, { start: p.start, command: p.command });
					grew = true;
				}
			}
		}
	});
	return recording;
}

/**
 * This app's processes. ours: recorded as descendants of our meteor run (same pid and start
 * time now) and naming the app directory as a whole path component in their raw command line;
 * only these may be killed. strangers: others naming the app directory; suspicious: those of
 * the strangers that are a server or a mongod of this app directory (a process this run started
 * but could not record, say): never killed, but they fail the run if they outlive it. Also all
 * live descendants of our meteor run, for counting servers. Null if the list is unreadable.
 */
async function appProcesses() {
	const list = await processList();
	if (!list) return null;
	const own = new Set([process.pid, process.ppid]);
	const alive = (p) => owned.get(p.pid)?.start === p.start;
	const naming = list.filter(
		(p) => !own.has(p.pid) && appPathPattern.test(p.command),
	);
	const ours = naming.filter(alive);
	ours.strangers = naming.filter((p) => !alive(p));
	ours.suspicious = ours.strangers.filter(
		(p) => serverPattern.test(p.command) || mongodPattern.test(p.command),
	);
	ours.descendants = list.filter((p) => !own.has(p.pid) && alive(p));
	return ours;
}

/**
 * The app's server processes (node .meteor/local/build/main.js), read-only: those naming the
 * app directory, ours or not, and our meteor run's descendants running a server whatever their
 * command line says. Null if unknown.
 */
async function serverProcesses() {
	const list = await appProcesses();
	if (!list) return null;
	const found = new Map();
	for (const p of [...list, ...list.strangers, ...list.descendants])
		if (serverPattern.test(p.command)) found.set(p.pid, p);
	return [...found.values()];
}

// ---- stats -------------------------------------------------------------------------------

async function stats(query = "", ms = 10_000) {
	const response = await fetch(`${httpUrl}/soak/stats${query}`, {
		signal: AbortSignal.timeout(ms),
	});
	if (!response.ok) throw new Error(`/soak/stats ${response.status}`);
	const body = await response.json();
	if (server && body?.bootId) lastBootId = body.bootId; // the server we started answers here
	return body;
}
let lastBootId = null;

/** Throws unless nothing listens on the port (meteor run's) and the next one (Mongo's). */
async function checkPortsFree() {
	// meteor run starts no Mongo of its own when MONGO_URL is set.
	for (const p of process.env.MONGO_URL ? [port] : [port, port + 1])
		for (const host of ["127.0.0.1", "0.0.0.0"])
			await new Promise((ok, fail) => {
				const probe = createServer();
				probe.once("error", (error) =>
					fail(
						new Error(
							`port ${p} is in use on ${host} (${error.code}): pick another --port`,
						),
					),
				);
				probe.listen({ port: p, host, exclusive: true }, () => probe.close(ok));
			});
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
		meteorPublicationLeak: 0,
		meteorPublicationClean: 0,
		meteorPublicationLeakShared: 0,
		boardUnblockFirst: 0,
		ledgerSinceClear: 0,
		refusalKinds: new Set(),
	},
	// Successful logins and refused ones by connection id since the last drain, compared with
	// the server's onLogin / validateLoginAttempt records.
	loginsByConn: new Map(),
	rejectedByConn: new Map(),
	noteLogin(session) {
		env.loginsByConn.set(session, (env.loginsByConn.get(session) ?? 0) + 1);
	},
	noteRejected(session) {
		env.rejectedByConn.set(session, (env.rejectedByConn.get(session) ?? 0) + 1);
	},
	recorder,
	onViolation: (message) => fail(`client saw: ${message}`),
};

// ---- core scenario -----------------------------------------------------------------------

let admitting = true;
let inFlight = 0;
// The stall clock starts when the core scenario admits load and advances only on completed
// operations (not on skips or failures).
let lastProgress = Date.now();

async function guarded(promise) {
	inFlight++;
	try {
		return await promise;
	} finally {
		inFlight--;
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
		if (status === "ok") lastProgress = Date.now();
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
						checkParked(r, ms, performance.now() - t0, "long");
					})(),
				);
				recorder.ok("long", performance.now() - t0);
				lastProgress = Date.now();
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

/**
 * A parked method must really have waited: an early resume must not pass for the requested
 * time. Node runs a timer relative to the event loop's cached time, which lags while the loop is
 * busy (a burst starting hundreds of fibers), so a timer can fire tens of milliseconds early by
 * Date.now(); a resume that skipped the wait would come back at once.
 */
function checkParked(r, ms, clientMs, what) {
	if (!(r.elapsed >= ms * 0.75 && clientMs >= ms * 0.75))
		throw new Error(
			`${what}: asked to wait ${ms} ms, the server waited ${r.elapsed} ms, the call took ${Math.round(clientMs)} ms`,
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
			const sent = performance.now();
			return conn.callWithin(60_000, "soak.long", t, 1500).then((r) => {
				conn.ident(r, t, "burst long");
				checkParked(r, 1500, performance.now() - sent, "burst long");
			});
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

/**
 * Worker problems in an idle sample: exactly 3 workers, every one answering, consistent, at
 * its expected pool size, with no refused await, and none still retiring (a retired worker
 * must have finished exiting before the server counts as idle).
 */
function workerProblems(s) {
	const problems = [];
	const active = s.workers.filter((w) => !w.retiring);
	if (active.length !== 3)
		problems.push(`${active.length} workers instead of 3`);
	for (const w of s.workers) {
		if (w.retiring)
			problems.push(
				`worker ${w.id} still retiring (${w.retiredForMs ?? "?"} ms after the exit request)`,
			);
		if (w.timeout) {
			problems.push(`worker ${w.id} does not answer`);
			continue;
		}
		if (
			w.fibersCreated !== w.live + w.pooled + w.released ||
			w.pooled > w.poolSize ||
			w.poolSize !== w.expectedPool ||
			w.refused !== 0
		)
			problems.push(`worker ${w.id} stats ${JSON.stringify(w)}`);
	}
	return problems;
}

/** Idle: no live fiber, nothing pending, every worker idle and consistent. */
function idleProblems(s) {
	const problems = workerProblems(s);
	if (s.stats.live !== 0) problems.push(`live ${s.stats.live}`);
	const busy = Object.entries(s.pending).filter(([, n]) => n !== 0);
	if (busy.length)
		problems.push(`pending ${JSON.stringify(Object.fromEntries(busy))}`);
	for (const w of s.workers)
		if (!w.timeout && w.live !== 0)
			problems.push(`worker ${w.id} live ${w.live}`);
	return problems;
}

/**
 * Stops admission, waits for in-flight operations, pauses the server's own background work
 * (the pause also waits for a tick already running), then requires three consecutive idle
 * samples, polled from outside any fiber. Returns the last of them, or null after a failure.
 */
async function settle(where, settleMs) {
	const t0 = Date.now();
	while (inFlight > 0 && Date.now() - t0 < settleMs && !aborted)
		await sleep(100);
	if (inFlight > 0) {
		fail(
			`${where}: ${inFlight} operations still unanswered after ${settleMs / 1000} s (stall)`,
		);
		return null;
	}
	const paused = await admin("pause=1");
	if (paused?.paused !== true) {
		fail(
			`${where}: the server did not confirm the pause (${JSON.stringify(paused)})`,
		);
		return null;
	}
	let good = 0;
	let s;
	let problems = [];
	const until = Date.now() + 60_000;
	while (good < 3 && Date.now() < until && !aborted) {
		s = await stats("?workers=1");
		checkServerState(s, where);
		problems = idleProblems(s);
		good = problems.length === 0 ? good + 1 : 0;
		if (good < 3) await sleep(1000);
	}
	if (good < 3) {
		fail(`${where}: not idle within 60 s: ${problems.join("; ")}`);
		return null;
	}
	return { s, settleMs: Date.now() - t0 };
}

/**
 * A sample after a forced GC, with the server still idle. Only a worker that does not answer
 * (a slow machine) is retried, up to three attempts a second apart; any other problem, such as
 * inconsistent stats, fails at once.
 */
async function memorySample(where) {
	for (let attempt = 1; !aborted; attempt++) {
		const g = await stats("?gc=1&workers=1");
		checkServerState(g, where);
		const problems = idleProblems(g);
		if (g.gcAvailable && g.gcRuns === 0)
			problems.push("the forced GC did not run");
		if (problems.length === 0) return g;
		const onlyTimeouts = problems.every((p) => /does not answer$/.test(p));
		if (!onlyTimeouts || attempt === 3) {
			fail(`${where}: not idle after a forced GC: ${problems.join("; ")}`);
			return null;
		}
		await sleep(1000);
	}
	return null;
}

/** Logins and refusals per connection: the client's record must equal the server's. */
function compareLogins(where, s) {
	const diff = (mine, theirs, what) => {
		const keys = new Set([...mine.keys(), ...Object.keys(theirs)]);
		for (const key of keys)
			if ((mine.get(key) ?? 0) !== (theirs[key] ?? 0))
				fail(
					`${where}: ${what} on connection ${key}: client ${mine.get(key) ?? 0}, server ${theirs[key] ?? 0}`,
				);
	};
	diff(env.loginsByConn, s.loginsByConn, "logins (onLogin)");
	diff(
		env.rejectedByConn,
		s.rejectedByConn,
		"refused logins (validateLoginAttempt)",
	);
}

/** Starts the next accounting window: the ledger and the per-connection login records. */
async function clearAccounting() {
	await admin("clearLedger=1&clearLogins=1");
	env.counts.ledgerSinceClear = 0;
	env.loginsByConn.clear();
	env.rejectedByConn.clear();
}

async function drain(index, phase) {
	admitting = false;
	const settled = await settle(`drain ${index}`, plan.longMs[1] + 30_000);
	if (!settled) return;
	const { settleMs } = settled;
	// Exactly-once accounting (exact only while no operation failed half-way), from a sample
	// taken after a forced GC, so that nothing late escapes it; the records are then cleared and
	// memory is sampled after another GC, so their growth with the login rate is not counted.
	const s = await memorySample(`drain ${index}`);
	if (!s) return;
	if (recorder.failures.length === 0) {
		const expected = env.counts.crudOk + env.counts.httpCrudOk;
		if (s.crudCounter !== expected)
			fail(
				`drain ${index}: shared counter ${s.crudCounter} != ${expected} acknowledged writes`,
			);
		if (s.ledgerCount !== env.counts.ledgerSinceClear)
			fail(
				`drain ${index}: ${s.ledgerCount} ledger entries for ${env.counts.ledgerSinceClear} acknowledged writes`,
			);
		compareLogins(`drain ${index}`, s);
	}
	await clearAccounting();
	const g = await memorySample(`drain ${index}`);
	if (!g) return;
	drains.push({
		index,
		phase,
		atMs: Date.now() - coreStartedAt,
		settleMs,
		live: g.stats.live,
		fibersCreated: g.stats.fibersCreated,
		liveHighWater: g.liveHighWater,
		pooled: g.stats.pooled,
		released: g.stats.released,
		switches: g.stats.switches,
		poolSize: g.stats.poolSize,
		heapUsed: g.memory.heapUsed,
		rss: g.memory.rss,
		external: g.memory.external,
		arrayBuffers: g.memory.arrayBuffers,
		gcRuns: g.gcRuns,
		workers: g.workers.map((w) => ({
			id: w.id,
			created: w.fibersCreated,
			poolSize: w.poolSize,
		})),
	});
	const d = drains.at(-1);
	log(
		`drain ${index} (${phase}): live ${d.live}, created ${d.fibersCreated}, high-water ${d.liveHighWater}, pooled ${d.pooled}, released ${d.released}, heap ${(d.heapUsed / MiB).toFixed(1)} MiB, rss ${(d.rss / MiB).toFixed(1)} MiB, settled in ${(d.settleMs / 1000).toFixed(1)} s`,
	);
	writeReport("running");
	await resume();
	admitting = true;
}

/** Resumes the server's background work. */
async function resume() {
	await admin("pause=0");
}

let coreStartedAt = 0;

async function openConns() {
	const conns = [];
	for (let u = 0; u < plan.users; u++)
		for (let k = 0; k < plan.connsPerUser; k++)
			conns.push(new Conn(env, `soak${u}`));
	for (let a = 0; a < plan.anonConns; a++) conns.push(new Conn(env, null));
	// The last user's connections use board publications that unblock first (see Conn).
	for (const conn of conns)
		if (conn.username === `soak${plan.users - 1}`) conn.pubUnblock = true;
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
	lastProgress = coreStartedAt;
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

/** Memory after the warm-up, judged by scripts/meteor-soak/memory.mjs (unit-tested). */
function memoryChecks() {
	const base = drains.findIndex((d) => d.phase === "warm-up end");
	const series = base < 0 ? [] : drains.slice(base);
	for (const c of memoryVerdict(series, {
		enforcedAfterMs: plan.memoryEnforcedAfterMs,
	}))
		check(c.name, c.ok, c.detail, { indicative: c.indicative });
}

/**
 * Finished fibers are reused, so fibersCreated is the high-water mark of live fibers however
 * many operations ran. The server samples live just before every suspension (when concurrency
 * is highest) and reports the highest value seen: at every drain fibersCreated may exceed that
 * by at most max(32, 10%) (fibers that finish without suspending are not sampled). Fibers
 * stranded by a reuse defect make fibersCreated grow beyond any concurrency actually reached.
 */
function reuseVerdict({ peak, burstPeak }) {
	const last = drains.at(-1);
	if (!last) return;
	const worst = drains
		.map((d) => ({
			d,
			excess: d.fibersCreated - d.liveHighWater,
			slack: Math.max(32, Math.round(d.liveHighWater * 0.1)),
		}))
		.sort((a, b) => b.excess - b.slack - (a.excess - a.slack))[0];
	check(
		"fibersCreated stays at the live high-water mark",
		worst.excess <= worst.slack,
		`worst at drain ${worst.d.index}: ${worst.d.fibersCreated} created, highest live seen ${worst.d.liveHighWater} (allowed +${worst.slack}); bursts peaked at ${burstPeak ?? "-"}, heartbeats at ${peak ?? "-"}`,
	);
	const observed = Math.max(last.liveHighWater, burstPeak ?? 0);
	if (observed > last.poolSize)
		check(
			"stacks released beyond the pool",
			last.released > 0,
			`released ${last.released}, pool ${last.poolSize}, peak ${observed}`,
		);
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
	if (laneNames.includes("board"))
		check(
			"board publications that unblock before their lookup ran",
			env.counts.boardUnblockFirst > 0,
			`${env.counts.boardUnblockFirst} on soak${plan.users - 1}'s connections`,
		);
}

// ---- reload scenario ---------------------------------------------------------------------

async function reloadScenario() {
	log(`reload: ${reloads} cycles of file edits under load`);
	const conns = [
		new Conn(env, "soak0"),
		new Conn(env, "soak1"),
		new Conn(env, null),
	];
	conns[1].pubUnblock = true; // its board publications unblock first, through the reloads too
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
				const status = await guarded(runOp(env, conn, lane, { tolerate }));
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
			const sessions = conns.map((c) => c.client?.session);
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
			// One 120 s deadline from the new server's readiness: the loops finishing their
			// reconnects and the recovery checks both count against it.
			const until = Date.now() + 120_000;
			while (loopsBusy > 0 && Date.now() < until) await sleep(50);
			if (loopsBusy > 0)
				fail(
					`reload ${cycle}: the load loops did not finish within 120 s of the restart`,
				);
			for (const [k, conn] of conns.entries()) {
				let recovered = false;
				while (!recovered && !aborted && Date.now() < until) {
					try {
						// A connection that still answers on its old session was not restarted
						// with the server: drop it, so recovery proves a new session.
						if (conn.client?.open && conn.client.session === sessions[k]) {
							await sleep(200);
							if (conn.client.open) conn.client.close();
						}
						await conn.ensure(until);
						if (conn.client.session === sessions[k]) {
							fail(
								`reload ${cycle}: ${conn.username ?? "anonymous"} kept its old session`,
							);
							break;
						}
						if (conn.username && conn.lastLogin !== "resume") {
							fail(
								`reload ${cycle}: ${conn.username} logged in again without its resume token`,
							);
							break;
						}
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
		await recordOwned();
		const procs = await serverProcesses();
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
		// Keep the load going for a while on the new server, then check that it leaked
		// nothing: the loops pause, and the server must settle to no live fiber and nothing
		// pending, as at the core scenario's drains.
		await sleep(quick ? 5000 : 20_000);
		loopsPaused = true;
		// The deadline covers a board cycle in flight (four stages of at most 20 s), and the
		// server is checked after a forced GC as at the drains.
		const settled = await settle(`reload ${cycle} leak check`, 80_000);
		if (settled && (await memorySample(`reload ${cycle} leak check`))) {
			await clearAccounting();
			await resume();
		}
		loopsPaused = false;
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
	// With the server's own background work paused, exactly the 10 parked methods and the
	// change-stream consumer are live: any other live fiber is a leak.
	await admin("pause=1");
	const s = await waitForServer(
		(x) => x.pending.long === 10 && x.pending.streamFibers === 1,
		30_000,
		"parked fibers",
	);
	check(
		"shutdown: exactly the parked fibers live before the exit",
		s.stats.live === 11,
		`live ${s.stats.live}, expected 10 long methods + 1 change-stream consumer`,
	);
	const trigger = windows ? "http" : "SIGTERM";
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
		`shutdown: the ${trigger} handler started with exactly the parked fibers live`,
		seen.shutdownBegin?.how === trigger &&
			seen.shutdownBegin.long === 10 &&
			seen.shutdownBegin.streamFibers === 1 &&
			seen.shutdownBegin.live === 11,
		`${JSON.stringify(seen.shutdownBegin)}${windows ? " (Windows has no SIGTERM to send: an HTTP route calls the same handler)" : ""}`,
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
	const servers = await serverProcesses();
	check(
		"shutdown: no server process left",
		servers?.length === 0,
		JSON.stringify(servers ?? "could not list processes"),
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
	writeReport(verdict);
	return verdict;
}

/** The JSON report; written after every drain and on interruption too ("running"). */
function writeReport(verdict) {
	if (!opts.report) return;
	try {
		writeFileSync(
			opts.report,
			JSON.stringify(
				{
					release,
					package: opts.package,
					platform: `${process.platform}-${process.arch}`,
					minutes,
					poolSize: opts["pool-size"] ?? "default",
					scenarios,
					elapsedMinutes: (Date.now() - startedAt) / minute,
					lanes: Object.fromEntries(recorder.lanes),
					drains,
					checks,
					failures,
					operationFailures: recorder.failures,
					counts: { ...env.counts, refusalKinds: [...env.counts.refusalKinds] },
					verdict,
				},
				(key, value) => (key === "latencies" ? undefined : value),
				2,
			),
		);
		// Only the last write counts: an earlier one that failed was rewritten since.
		reportWriteError = null;
	} catch (error) {
		reportWriteError = error.message;
		console.error(
			`could not write the report ${opts.report}: ${error.message}`,
		);
	}
}
let reportWriteError = null;

// ---- main --------------------------------------------------------------------------------

process.on("unhandledRejection", (error) => {
	fail(`driver: unhandled rejection ${error?.stack ?? error}`);
});

let upstream;
let extra = {};
let accountsFallback = null;
let cleaning = null;
let teardownAck = false;

/** Stops the app and its Mongo, checks nothing is left, removes the app. Runs once. */
function cleanup() {
	cleaning ??= (async () => {
		tearingDown = true;
		expectExit = true;
		if (ownershipTimer) clearInterval(ownershipTimer);
		await recordOwned();
		// Mongo stops together with the server: ask the server to exit at once on SIGTERM
		// instead of running its graceful path, which waits for Mongo. Only a server this driver
		// started, and only with the boot id the driver last saw from it: the server accepts the
		// request only for its own boot id (no Mongo access involved, so it answers quickly).
		if (server && lastBootId) {
			try {
				const r = await fetch(
					`${httpUrl}/soak/admin?teardown=1&bootId=${encodeURIComponent(lastBootId)}`,
					{ signal: AbortSignal.timeout(5000) },
				).then((res) => res.json());
				teardownAck = r?.teardown === true;
			} catch {}
			log(
				`teardown ${teardownAck ? "confirmed by" : "not confirmed by"} server ${lastBootId}`,
			);
		}
		if (server) stopMeteor();
		upstream?.close();
		if (server && server.exitCode === null && server.signalCode === null)
			await Promise.race([
				new Promise((ok) => server.once("close", ok)),
				sleep(20_000),
			]);
		await sleep(2000);
		let left = await appProcesses();
		if (left === null) fail("cleanup: could not list processes");
		else {
			if (left.strangers.length)
				console.log(
					`left alone (they name the app directory but were not started by this run): ${left.strangers.map((p) => `${p.pid} ${p.command.slice(0, 100)}`).join("; ")}`,
				);
			// A server or mongod of this app directory that this run cannot prove it started is
			// not killed, but it must not outlive the run either.
			if (left.suspicious.length)
				fail(
					`cleanup: a server or mongod of the app directory is still running, not identified as this run's (not killed): ${left.suspicious.map((p) => `${p.pid} ${p.command.slice(0, 100)}`).join("; ")}`,
				);
			if (left.length > 0) {
				// The tree kill above should have ended everything; a sweep is a finding too.
				sweptAfterStop = left.map((p) => `${p.pid} ${p.command.slice(0, 100)}`);
				console.log(
					`killing leftover processes of this run: ${sweptAfterStop.join("; ")}`,
				);
				for (const p of left) {
					try {
						// Only the process itself, never a tree: its children are checked on their own.
						if (windows)
							spawnSync("taskkill", ["/pid", String(p.pid), "/F"], {
								stdio: "ignore",
							});
						else process.kill(p.pid, "SIGKILL");
					} catch {}
				}
				await sleep(2000);
				left = await appProcesses();
				if (left === null)
					fail("cleanup: could not list processes after the sweep");
				else if (left.length)
					fail(
						`cleanup: processes survived: ${left.map((p) => p.pid).join(", ")}`,
					);
			}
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
	})();
	return cleaning;
}
let sweptAfterStop = null;

if (opts["max-minutes"] !== undefined) {
	const limit = Number(opts["max-minutes"]);
	if (!(limit > 0))
		throw new Error(
			`--max-minutes must be a number above 0 (got ${opts["max-minutes"]})`,
		);
	setTimeout(() => {
		fail(`driver: the run reached --max-minutes ${limit}`);
		writeReport("time limit");
		cleanup().finally(() => {
			summary(extra);
			process.exit(1);
		});
	}, limit * minute).unref();
}

// Interrupted (Ctrl-C, a cancelled or timed-out job): keep the results so far, stop the app
// and its Mongo, then leave. A second signal waits for the same cleanup.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
	process.on(signal, () => {
		fail(`driver: interrupted by ${signal}`);
		writeReport("interrupted");
		cleanup().finally(() => {
			writeReport("interrupted");
			process.exit(130);
		});
	});

try {
	// First, before touching any app directory: the ports must be free.
	await checkPortsFree();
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
	const expectedPool =
		opts["pool-size"] !== undefined ? Number(opts["pool-size"]) : 120;
	check(
		"the server runs with the requested pool size",
		s.stats.poolSize === expectedPool,
		`poolSize ${s.stats.poolSize}, requested ${opts["pool-size"] ?? "default (120)"}`,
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
			memoryChecks();
			reuseVerdict(extra);
			coverageVerdict();
		}
		check(
			"known Meteor ddp-server unblock leak on the unblocking connections (Meteor issue, not fibers)",
			env.counts.meteorPublicationLeakShared === 0,
			`${env.counts.meteorPublicationLeakShared} background jobs on soak${plan.users - 1}'s connections saw one of that connection's own unblocking publications`,
			{ indicative: true },
		);
		if (laneNames.includes("meteorUnblockLeak")) {
			const seen = env.counts.meteorPublicationLeak;
			const total = seen + env.counts.meteorPublicationClean;
			check(
				"known Meteor ddp-server unblock leak (Meteor issue, not fibers)",
				seen === 0,
				`${seen} of ${total} meteorUnblockLeak probes saw the publication's invocation in a later method's timer callback`,
				{ indicative: true },
			);
		}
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
check(
	"cleanup: meteor run stopped all its processes",
	sweptAfterStop === null,
	sweptAfterStop
		? `swept: ${sweptAfterStop.join("; ")}`
		: "nothing left to sweep",
	{ indicative: true },
);
const verdict = summary(extra);
if (verdict !== "PASS" && tail.length > 0)
	console.log(`\nlast server output:\n${tail.slice(-40).join("\n")}`);
// A requested report that could not be written fails the run: the job would keep a stale one.
if (reportWriteError)
	console.error(
		`meteor-soak ${release}: FAIL (the report could not be written)`,
	);
process.exit(verdict === "PASS" && !reportWriteError ? 0 : 1);
