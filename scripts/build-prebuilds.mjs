#!/usr/bin/env node
// Builds the addon and stores it as prebuilds/<platform>-<arch>/node-<abi>/fibers.node.
//   node scripts/build-prebuilds.mjs            current node; or Node 24 and 26 via fnm if installed
//   node scripts/build-prebuilds.mjs 24 26      the given versions via fnm
//   node scripts/build-prebuilds.mjs --current  current node only

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// npm and fnm are shim scripts on Windows and need a shell. Pass one command
// string (all arguments here are fixed or validated), not argv + shell, which
// Node deprecates (DEP0190).
const run = (command, opts = {}) => {
	const r = spawnSync(command, {
		cwd: root,
		stdio: "inherit",
		shell: true,
		...opts,
	});

	if (r.status !== 0) {
		process.exit(r.status ?? 1);
	}
};

const hasFnm =
	spawnSync("fnm --version", { stdio: "ignore", shell: true }).status === 0;

let versions = process.argv.slice(2);
if (versions.includes("--current") || (versions.length === 0 && !hasFnm)) {
	const abi = process.versions.modules;
	console.log(
		`== Node ${process.version} (ABI ${abi}, ${process.platform}-${process.arch})`,
	);

	if (process.platform === "win32") {
		// The devDependency's node-gyp.js, run by this node: pnpm's .cmd shim for it, started
		// through npm exec, points at a path without node_modules on Windows.
		const gyp = createRequire(import.meta.url).resolve(
			"node-gyp/bin/node-gyp.js",
		);
		const r = spawnSync(process.execPath, [gyp, "rebuild", "--loglevel=warn"], {
			cwd: root,
			stdio: ["ignore", "ignore", "inherit"],
		});
		if (r.status !== 0) {
			process.exit(r.status ?? 1);
		}
	} else {
		run("npm exec node-gyp -- rebuild --loglevel=warn", {
			stdio: ["ignore", "ignore", "inherit"],
		});
	}

	const dir = path.join(
		root,
		"prebuilds",
		`${process.platform}-${process.arch}`,
		`node-${abi}`,
	);

	fs.mkdirSync(dir, { recursive: true });
	fs.copyFileSync(
		path.join(root, "build", "Release", "fibers.node"),
		path.join(dir, "fibers.node"),
	);

	console.log(`   -> ${path.relative(root, path.join(dir, "fibers.node"))}`);
} else {
	if (versions.length === 0) {
		versions = ["24", "26"];
	}

	for (const v of versions) {
		if (!/^[\w.]+$/.test(v)) {
			throw new Error(`bad Node version: ${v}`);
		}

		run(`fnm exec --using=${v} node scripts/build-prebuilds.mjs --current`);
	}
}
