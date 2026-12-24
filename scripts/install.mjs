// npm install hook: use a prebuilt binary for this platform and Node ABI if
// the package ships one, otherwise compile from source with node-gyp. On a
// platform that fibers does not support it builds nothing and succeeds: an app
// that also runs there has to be able to install its dependencies. Importing
// the package there throws ERR_FIBER_UNSUPPORTED_PLATFORM. On macOS a failed
// build is not fatal either (see the end).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const supported = ["linux-x64", "darwin-arm64", "win32-x64"]; // win32: SPIKE
// glibc only on Linux: the prebuilt binaries and the thread-local layout assume it (musl, e.g.
// Alpine, is not supported).
const musl =
	process.platform === "linux" &&
	!process.report.getReport().header.glibcVersionRuntime;
const target = `${process.platform}-${process.arch}${musl ? "-musl" : ""}`;

if (!supported.includes(target)) {
	console.log(
		`fibers: ${target} is not supported (only ${supported.join(" and ")}); nothing was built, and importing the package will throw`,
	);
	process.exit(0);
}

const prebuilt = path.join(
	root,
	"prebuilds",
	target,
	`node-${process.versions.modules}`,
	"fibers.node",
);

if (fs.existsSync(prebuilt)) {
	process.exit(0);
}

console.log(
	`fibers: no prebuilt binary for ${target}, Node ${process.version} (ABI ${process.versions.modules}); building from source`,
);

// node-gyp: the one npm passes, else one on PATH (Yarn puts its own there), else npx's.
const gyp = process.env.npm_config_node_gyp;
const gypOnPath =
	!gyp &&
	spawnSync("node-gyp", ["--version"], { stdio: "ignore" }).status === 0;
const result = gyp
	? spawnSync(process.execPath, [gyp, "rebuild"], {
			cwd: root,
			stdio: "inherit",
		})
	: gypOnPath
		? spawnSync("node-gyp", ["rebuild"], { cwd: root, stdio: "inherit" })
		: spawnSync("npx", ["--yes", "node-gyp", "rebuild"], {
				cwd: root,
				stdio: "inherit",
			});

if (result.error) {
	console.error(`fibers: could not start node-gyp: ${result.error.message}`);
}

// An explicit rebuild (npm rebuild @vlasky/fibers) must report a failed build.
if (
	result.status !== 0 &&
	process.platform === "darwin" &&
	process.env.npm_command !== "rebuild"
) {
	// Many apps run fibers only in production on Linux, and their developers' Macs need not have
	// Xcode's command line tools: let the install succeed. Importing the package here then throws
	// ERR_FIBER_NOT_BUILT, which says how to build it.
	const why = result.error
		? `could not start node-gyp: ${result.error.message}`
		: result.signal
			? `node-gyp was killed by ${result.signal}`
			: "see the output above";
	console.warn(
		`fibers: building from source failed (${why}). The install continues, but importing the ` +
			"package on this Mac throws ERR_FIBER_NOT_BUILT until it is built. If Xcode's command " +
			"line tools are missing, install them (xcode-select --install), then run npm rebuild " +
			"@vlasky/fibers (meteor npm rebuild @vlasky/fibers in a Meteor app).",
	);
	process.exit(0);
}

process.exit(result.status ?? 1);
