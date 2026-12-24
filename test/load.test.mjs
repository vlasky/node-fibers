// Loading the package (README: Requirements, Install, Upgrading Node.js): the load-time codes and
// the thread-local classification of the running node. Every case runs in a child, because the
// package is loaded once per process.
import "./helpers.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	existsSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	assertCleanExit,
	expectReported,
	nodeMajor,
	observed,
	rootDir,
	runChild,
	tmpDir,
} from "./helpers.mjs";

const FIXTURE = "fixture-load.mjs";

describe("loading the package", () => {
	test("a second copy throws ERR_FIBER_ALREADY_LOADED", async () => {
		const copy = join(tmpDir(), "dist");
		cpSync(join(rootDir, "dist"), copy, { recursive: true });
		const result = await runChild(FIXTURE, {
			caseName: "second-copy",
			args: [join(copy, "index.js")],
		});
		assertCleanExit(result, "second-copy");
		const [first, second] = result.reports;
		assert.equal(first.first, "function", "the first copy loads");
		expectReported(second, { code: "ERR_FIBER_ALREADY_LOADED", name: "Error" });
		observed.match(second.error.message, /already loaded from/);
	});

	for (const order of ["import-then-require", "require-then-import"]) {
		test(`import and require give the same Fiber, not a second copy (${order})`, async () => {
			const result = await runChild(FIXTURE, { caseName: order });
			assertCleanExit(result, order);
			assert.deepEqual(result.reports, [{ same: true, value: 42 }]);
		});
	}

	test("a supported platform with no native binary throws ERR_FIBER_NOT_BUILT", async () => {
		// What an install whose build failed leaves on macOS (README: Install).
		const copy = join(tmpDir(), "dist");
		cpSync(join(rootDir, "dist"), copy, { recursive: true });
		const result = await runChild(FIXTURE, {
			caseName: "not-built",
			args: [join(copy, "index.js")],
		});
		assertCleanExit(result, "not-built");
		const [report] = result.reports;
		expectReported(report, { code: "ERR_FIBER_NOT_BUILT", name: "Error" });
		observed.match(report.error.message, /npm rebuild @vlasky\/fibers/);
	});

	test("on macOS a failed build still lets the install succeed", () => {
		// Apps whose production runs on Linux must install on a Mac without Xcode tools (README:
		// Install). The copy has no prebuilds/, so the script builds, with a node-gyp that fails.
		const copy = tmpDir();
		cpSync(join(rootDir, "scripts"), join(copy, "scripts"), {
			recursive: true,
		});
		const failingGyp = join(copy, "node-gyp-fails.cjs");
		const ran = join(copy, "node-gyp-ran");
		writeFileSync(
			failingGyp,
			`require("node:fs").writeFileSync(${JSON.stringify(ran)}, "");\nprocess.exit(1);\n`,
		);
		const asMacArm64 =
			'data:text/javascript,Object.defineProperty(process,"platform",{value:"darwin"});' +
			'Object.defineProperty(process,"arch",{value:"arm64"})';
		const result = spawnSync(
			process.execPath,
			["--import", asMacArm64, join(copy, "scripts", "install.mjs")],
			{
				encoding: "utf8",
				env: { ...process.env, npm_config_node_gyp: failingGyp },
			},
		);
		assert.equal(result.status, 0, `stderr:\n${result.stderr}`);
		assert.ok(existsSync(ran), "the install script ran node-gyp");
		observed.match(result.stderr, /building from source failed/);
		observed.match(result.stderr, /ERR_FIBER_NOT_BUILT/);
	});

	test("on x64 macOS (Intel, or Rosetta) the install script builds nothing and succeeds", () => {
		const asMacX64 =
			'data:text/javascript,Object.defineProperty(process,"platform",{value:"darwin"});' +
			'Object.defineProperty(process,"arch",{value:"x64"})';
		const result = spawnSync(
			process.execPath,
			["--import", asMacX64, join(rootDir, "scripts", "install.mjs")],
			{ encoding: "utf8" },
		);
		assert.equal(result.status, 0, `stderr:\n${result.stderr}`);
		observed.match(result.stdout, /darwin-x64 is not supported/);
	});

	test("another platform throws ERR_FIBER_UNSUPPORTED_PLATFORM", async () => {
		const result = await runChild(FIXTURE, { caseName: "platform" });
		assertCleanExit(result, "platform");
		const [report] = result.reports;
		expectReported(report, {
			code: "ERR_FIBER_UNSUPPORTED_PLATFORM",
			name: "Error",
		});
		observed.match(report.error.message, /\(this is freebsd-\w+\)/);
	});

	test("on another platform the install script builds nothing and succeeds", () => {
		// An app that also runs there must be able to install its dependencies (README: Install).
		const asFreebsd =
			'data:text/javascript,Object.defineProperty(process,"platform",{value:"freebsd"})';
		const result = spawnSync(
			process.execPath,
			["--import", asFreebsd, join(rootDir, "scripts", "install.mjs")],
			{ encoding: "utf8" },
		);
		assert.equal(result.status, 0, `stderr:\n${result.stderr}`);
		observed.match(result.stdout, /freebsd-\w+ is not supported/);
	});

	test("the install script builds from source without npm_config_node_gyp, in a path with spaces and non-ASCII characters", {
		// A full build: not repeated for every stress setting. Node 24 before 24.15.0: node-gyp 13
		// (this repository's) needs 24.15.0 or later, and on Windows node could not find the copied
		// script in this directory on 24.4.1 and 24.14.1 (not investigated).
		skip: process.env.FIBERS_TEST_STRESS_FLAGS
			? "a build per stress setting"
			: nodeMajor === 24 && Number(process.versions.node.split(".")[1]) < 15
				? "Node 24 before 24.15.0"
				: false,
		timeout: 600_000,
	}, () => {
		const dir = join(tmpDir(), "a dir with spaces, ünïcödé");
		for (const entry of ["package.json", "binding.gyp", "native", "scripts"]) {
			cpSync(join(rootDir, entry), join(dir, entry), { recursive: true });
		}
		const env = { ...process.env };
		for (const key of Object.keys(env)) {
			if (/^npm_/i.test(key)) delete env[key];
		}
		const result = spawnSync(
			process.execPath,
			[join(dir, "scripts", "install.mjs")],
			{
				cwd: dir,
				env,
				encoding: "utf8",
			},
		);
		assert.equal(
			result.status,
			0,
			`stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
		);
		assert.ok(
			existsSync(join(dir, "build", "Release", "fibers.node")),
			`built\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
		);
	});

	// Windows: node.exe never has a symbol table (fibers' table comes from its PDB); see below.
	test("a stripped node binary throws ERR_FIBER_UNSUPPORTED_NODE", {
		skip: process.platform === "win32",
	}, async () => {
		const node = join(tmpDir(), "node");
		copyFileSync(process.execPath, node);
		if (process.platform === "darwin") {
			// -x: local symbols (V8's thread-locals are local). A full strip also breaks dyld's
			// lookup of node's exports for addons. strip invalidates the code signature, and macOS
			// kills an unsigned arm64 binary on launch.
			execFileSync("strip", ["-x", node]);
			execFileSync("codesign", ["--force", "--sign", "-", node]);
		} else {
			execFileSync("strip", [node]);
		}
		const result = await runChild(FIXTURE, {
			caseName: "stripped-node",
			execPath: node,
			timeout: 60_000,
		});
		assertCleanExit(result, "stripped-node");
		const [report] = result.reports;
		expectReported(report, {
			code: "ERR_FIBER_UNSUPPORTED_NODE",
			name: "Error",
		});
		observed.match(report.error.message, /stripped binary/);
	});

	test("every thread-local of the running node is classified", async () => {
		// Without FIBERS_ALLOW_UNKNOWN_TLS an unknown thread-local refuses the load, so loading
		// proves there is none; the layout then names a known class on every line.
		const result = await runChild(FIXTURE, {
			caseName: "tls-layout",
			env: { FIBERS_ALLOW_UNKNOWN_TLS: undefined },
		});
		assertCleanExit(result, "tls-layout");
		const [report] = result.reports;
		assert.ok(report?.layout, `the package loads: ${JSON.stringify(report)}`);
		const lines = report.layout.split("\n").filter(Boolean);
		const classes = new Set(lines.map((line) => line.split(/\s+/)[0]));
		for (const cls of classes) {
			assert.ok(
				["swap", "enter-managed", "must-be-zero", "leave"].includes(cls),
				`known class: ${cls}`,
			);
		}
		assert.ok(classes.has("swap"), "at least one thread-local is swapped");
	});
});

// Windows: fibers knows a node.exe build by its CodeView GUID and age and the size of its TLS
// template (README: Requirements). Each test patches a copy of node.exe; the copy is otherwise the
// same build, so only the identity check can refuse it.
describe("loading the package on Windows", {
	skip: process.platform !== "win32",
}, () => {
	/** A copy of node.exe with `patch(buffer, pe)` applied. */
	async function patchedNode(patch) {
		const { codeView, DIR, parsePe } = await import("../scripts/pe.mjs");
		const buf = readFileSync(process.execPath);
		const img = parsePe(buf);
		assert.ok(codeView(img), "node.exe has a CodeView record");
		patch(buf, img, DIR);
		const node = join(tmpDir(), "node.exe");
		writeFileSync(node, buf);
		return node;
	}

	/** File offset of the CodeView record's GUID. */
	function guidOffset(buf, img, DIR) {
		const d = img.dir(DIR.DEBUG);
		const base = img.off(d.rva, d.size);
		for (let p = base; p < base + d.size; p += 28) {
			const raw = buf.readUInt32LE(p + 24);
			if (
				buf.readUInt32LE(p + 12) === 2 &&
				buf.toString("latin1", raw, raw + 4) === "RSDS"
			) {
				return raw + 4;
			}
		}
		throw new Error("no RSDS record");
	}

	async function load(node) {
		const result = await runChild(FIXTURE, {
			caseName: "stripped-node",
			execPath: node,
			timeout: 120_000,
			stress: false,
		});
		assertCleanExit(result, "patched node.exe");
		const [report] = result.reports;
		expectReported(report, {
			code: "ERR_FIBER_UNSUPPORTED_NODE",
			name: "Error",
		});
		return report.error.message;
	}

	test("an unknown build (another GUID) throws ERR_FIBER_UNSUPPORTED_NODE", async () => {
		const node = await patchedNode((buf, img, DIR) => {
			const g = guidOffset(buf, img, DIR);
			buf[g] ^= 0xff;
		});
		observed.match(await load(node), /is not a build fibers knows/);
	});

	test("a known GUID with another TLS template size throws ERR_FIBER_UNSUPPORTED_NODE", async () => {
		const node = await patchedNode((buf, img, DIR) => {
			// SizeOfZeroFill: the loader then gives every thread a slightly larger TLS block.
			const p = img.off(img.dir(DIR.TLS).rva, 40);
			buf.writeUInt32LE(buf.readUInt32LE(p + 32) + 16, p + 32);
		});
		observed.match(await load(node), /TLS template is/);
	});

	test("the standalone node.exe of v26.15.0 (no published PDB) is refused by name", async () => {
		// E9E83BBE-...: nodejs/build#4591. Its GUID written into a copy of this node.exe.
		const refused = "E9E83BBE-";
		const header = readFileSync(
			join(rootDir, "native", "win_tls_table.h"),
			"utf8",
		);
		const m = /\{"v26\.15\.0", "([0-9A-F-]{36})", (\d+)\}/.exec(header);
		assert.ok(m?.[1].startsWith(refused), "the table refuses that build");
		const [d1, d2, d3, d4, d5] = m[1].split("-");
		const node = await patchedNode((buf, img, DIR) => {
			const g = guidOffset(buf, img, DIR);
			buf.writeUInt32LE(Number.parseInt(d1, 16), g);
			buf.writeUInt16LE(Number.parseInt(d2, 16), g + 4);
			buf.writeUInt16LE(Number.parseInt(d3, 16), g + 6);
			Buffer.from(d4 + d5, "hex").copy(buf, g + 8);
			buf.writeUInt32LE(Number(m[2]), g + 16);
		});
		observed.match(await load(node), /nodejs\/build#4591/);
	});
});
