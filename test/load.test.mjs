// Loading the package (README: Requirements, Install, Upgrading Node.js): the load-time codes and
// the thread-local classification of the running node. Every case runs in a child, because the
// package is loaded once per process.
import "./helpers.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	assertCleanExit,
	expectReported,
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

	// SPIKE: Windows node.exe has no symbol table at all (thread-locals come from a PDB table).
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
