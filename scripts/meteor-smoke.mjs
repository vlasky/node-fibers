// Smoke test of the package inside a real Meteor app (run by .github/workflows/meteor-smoke.yml,
// or by hand): creates an app with the given Meteor release, installs the package with
// `meteor npm install`, starts it with `meteor run` and checks the output of
// test/meteor-smoke/server.js and its HTTP route.
//
//   node scripts/meteor-smoke.mjs <meteor release> [package spec] [port]
//
// The package spec defaults to @vlasky/fibers@latest (what Meteor users get from npm).
import { spawn, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [release, spec = "@vlasky/fibers@latest", port = "3999"] =
	process.argv.slice(2);
if (!release) {
	console.error(
		"usage: node scripts/meteor-smoke.mjs <meteor release> [package spec] [port]",
	);
	process.exit(2);
}
const windows = process.platform === "win32";
const serverCode = fileURLToPath(
	new URL("../test/meteor-smoke/server.js", import.meta.url),
);
const work = mkdtempSync(join(tmpdir(), "fibers-meteor-"));
const app = join(work, "app");

function fail(message) {
	throw new Error(message);
}

// meteor is a .bat on Windows: run it through the shell.
function meteor(args, cwd) {
	console.log(`$ meteor ${args.join(" ")}`);
	const result = spawnSync(
		windows ? `meteor ${args.join(" ")}` : "meteor",
		windows ? [] : args,
		{
			cwd,
			stdio: "inherit",
			shell: windows,
		},
	);
	if (result.status !== 0)
		fail(`meteor ${args.join(" ")} exited with ${result.status}`);
}

process.on("uncaughtException", (error) => {
	console.error(`meteor-smoke ${release}: FAIL: ${error.message}`);
	process.exit(1);
});
meteor(["create", "--release", release, "--bare", "app"], work);
meteor(["add", "mongo", "webapp"], app);
meteor(["npm", "install", spec, "--no-audit", "--no-fund"], app);
const pkg = join(app, "node_modules", "@vlasky", "fibers");
if (existsSync(join(pkg, "build")))
	fail("the package was compiled; a prebuild was expected");
console.log(
	`installed ${JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version}, prebuild only`,
);
mkdirSync(join(app, "server"), { recursive: true });
copyFileSync(serverCode, join(app, "server", "main.js"));

console.log(`$ meteor run --port ${port}`);
const server = spawn(
	windows ? `meteor run --port ${port}` : "meteor",
	windows ? [] : ["run", "--port", port],
	{
		cwd: app,
		shell: windows,
		detached: !windows,
	},
);
let log = "";
server.stdout.on("data", (d) => {
	log += d;
	process.stdout.write(d);
});
server.stderr.on("data", (d) => {
	log += d;
	process.stdout.write(d);
});

function stop() {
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

const deadline = Date.now() + 10 * 60 * 1000;
let line;
while (Date.now() < deadline) {
	line = log.split("\n").find((l) => l.includes("FIBERS_SMOKE startup"));
	if (line && log.includes("App running at")) break;
	if (
		/Errors prevented startup|Your application is crashing|ERR_FIBER_/.test(log)
	)
		break;
	await new Promise((ok) => setTimeout(ok, 2000));
}
let code = 0;
try {
	if (!line) fail("no FIBERS_SMOKE line from the server");
	const result = JSON.parse(line.slice(line.indexOf("{")));
	const problems = [];
	if (result.sum !== 42) problems.push(`sum ${result.sum}`);
	if (JSON.stringify(result.counts) !== "[1,1,1]")
		problems.push(`counts ${JSON.stringify(result.counts)}`);
	if (result.sameModule !== true)
		problems.push("import and require gave different copies");
	if (result.stats.live !== 0)
		problems.push(`live fibers ${result.stats.live}`);
	if (problems.length > 0) fail(problems.join(", "));
	const body = await (await fetch(`http://localhost:${port}/fibers`)).text();
	if (body !== "FIBERS 2-ok")
		fail(`GET /fibers returned ${JSON.stringify(body)}`);
	console.log(
		`meteor-smoke ${release}: PASS (${result.node}, ${process.platform}-${process.arch})`,
	);
} catch (error) {
	console.error(`meteor-smoke ${release}: FAIL: ${error.message}`);
	code = 1;
} finally {
	stop();
	// Mongo can hold its files for a moment after the server stops.
	await new Promise((ok) => setTimeout(ok, 3000));
	try {
		rmSync(work, { recursive: true, force: true });
	} catch (error) {
		console.warn(`could not remove ${work}: ${error.message}`);
	}
}
process.exit(code);
