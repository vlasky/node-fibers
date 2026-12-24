// npm install hook: use a prebuilt binary for this platform and Node ABI if
// the package ships one, otherwise compile from source with node-gyp. On a
// platform that fibers does not support it builds nothing and succeeds: an app
// that also runs there has to be able to install its dependencies. Importing
// the package there throws ERR_FIBER_UNSUPPORTED_PLATFORM. On macOS and Windows
// a failed build is not fatal either (see the end).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const supported = ["linux-x64", "darwin-arm64", "win32-x64"];
// glibc only on Linux: the prebuilt binaries and the thread-local layout assume it (musl, e.g.
// Alpine, is not supported).
const musl =
	process.platform === "linux" &&
	!process.report.getReport().header.glibcVersionRuntime;
const target = `${process.platform}-${process.arch}${musl ? "-musl" : ""}`;

if (!supported.includes(target)) {
	console.log(
		`fibers: ${target} is not supported (only ${supported.join(", ")}); nothing was built, and importing the package will throw`,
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

// Windows: fibers knows each official node.exe build by its CodeView GUID (native/win_tls_table.h).
// A binary built here could not load with any other build, so don't build one.
if (process.platform === "win32") {
	const guid = nodeExeGuid();
	const table = fs.readFileSync(
		path.join(root, "native", "win_tls_table.h"),
		"latin1",
	);
	if (guid === undefined || !table.includes(`"${guid}"`)) {
		console.log(
			`fibers: this node.exe (PDB GUID ${guid ?? "unknown"}) is not a build fibers knows ` +
				"(official Node.js releases only, up to this version of fibers); nothing was built, " +
				"and importing the package will throw ERR_FIBER_UNSUPPORTED_NODE",
		);
		process.exit(0);
	}
}

// node-gyp: the one npm and pnpm pass, else one on PATH (Yarn puts its own there), else (Windows)
// the one npm bundles beside this node, else npx's. On Windows node-gyp and npx on PATH are .cmd
// shims, which Node runs only through a shell; the commands are fixed strings.
const gyp = process.env.npm_config_node_gyp;
const windows = process.platform === "win32";
const runShell = (command, check = false) =>
	spawnSync(command, {
		cwd: root,
		stdio: check ? "ignore" : "inherit",
		shell: true,
	});
const npmGyp = path.join(
	path.dirname(process.execPath),
	"node_modules",
	"npm",
	"node_modules",
	"node-gyp",
	"bin",
	"node-gyp.js",
);
const gypOnPath =
	!gyp &&
	(windows
		? runShell("node-gyp --version", true).status === 0
		: spawnSync("node-gyp", ["--version"], { stdio: "ignore" }).status === 0);
const result = gyp
	? spawnSync(process.execPath, [gyp, "rebuild"], {
			cwd: root,
			stdio: "inherit",
		})
	: gypOnPath
		? windows
			? runShell("node-gyp rebuild")
			: spawnSync("node-gyp", ["rebuild"], { cwd: root, stdio: "inherit" })
		: windows && fs.existsSync(npmGyp)
			? spawnSync(process.execPath, [npmGyp, "rebuild"], {
					cwd: root,
					stdio: "inherit",
				})
			: windows
				? runShell("npx --yes node-gyp rebuild")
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
	(process.platform === "darwin" || windows) &&
	process.env.npm_command !== "rebuild"
) {
	// Many apps run fibers only in production on Linux, and their developers' Macs need not have
	// Xcode's command line tools, nor their Windows machines Visual Studio's Build Tools (a
	// multi-gigabyte install): let the install succeed. Importing the package here then throws
	// ERR_FIBER_NOT_BUILT, which says how to build it.
	const why = result.error
		? `could not start node-gyp: ${result.error.message}`
		: result.signal
			? `node-gyp was killed by ${result.signal}`
			: "see the output above";
	const tools = windows
		? "If Python or Visual Studio Build Tools (Desktop development with C++) are missing, " +
			"install them"
		: "If Xcode's command line tools are missing, install them (xcode-select --install)";
	console.warn(
		`fibers: building from source failed (${why}). The install continues, but importing the ` +
			`package on this ${windows ? "machine" : "Mac"} throws ERR_FIBER_NOT_BUILT until it is ` +
			`built. ${tools}, then run npm rebuild @vlasky/fibers (meteor npm rebuild ` +
			"@vlasky/fibers in a Meteor app).",
	);
	process.exit(0);
}

process.exit(result.status ?? 1);

/** The CodeView (RSDS) GUID of the running node.exe, formatted as Windows does. */
function nodeExeGuid() {
	try {
		const buf = fs.readFileSync(process.execPath);
		const pe = buf.readUInt32LE(0x3c);
		const opt = pe + 24;
		if (buf.readUInt32LE(pe) !== 0x4550 || buf.readUInt16LE(opt) !== 0x20b) {
			return undefined;
		}
		const nsect = buf.readUInt16LE(pe + 6);
		const sections = opt + buf.readUInt16LE(pe + 20);
		const fileOffset = (rva) => {
			for (let i = 0; i < nsect; i++) {
				const s = sections + i * 40;
				const va = buf.readUInt32LE(s + 12);
				if (rva >= va && rva < va + buf.readUInt32LE(s + 16)) {
					return rva - va + buf.readUInt32LE(s + 20);
				}
			}
			return undefined;
		};
		const debugRva = buf.readUInt32LE(opt + 112 + 6 * 8);
		const debugSize = buf.readUInt32LE(opt + 112 + 6 * 8 + 4);
		const debug = fileOffset(debugRva);
		if (debug === undefined) return undefined;
		for (let p = debug; p < debug + debugSize; p += 28) {
			const raw = buf.readUInt32LE(p + 24);
			if (
				buf.readUInt32LE(p + 12) !== 2 ||
				buf.toString("latin1", raw, raw + 4) !== "RSDS"
			) {
				continue;
			}
			const h = (n, w) => n.toString(16).toUpperCase().padStart(w, "0");
			const g = raw + 4;
			const d4 = buf.toString("hex", g + 8, g + 16).toUpperCase();
			return `${h(buf.readUInt32LE(g), 8)}-${h(buf.readUInt16LE(g + 4), 4)}-${h(buf.readUInt16LE(g + 6), 4)}-${d4.slice(0, 4)}-${d4.slice(4)}`;
		}
	} catch {}
	return undefined;
}
