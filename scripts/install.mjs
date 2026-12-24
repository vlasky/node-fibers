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
	const why = unknownWindowsBuild();
	if (why !== undefined) {
		const rebuild = process.env.npm_command === "rebuild";
		(rebuild ? console.error : console.log)(
			`fibers: ${why}; nothing was built, and importing the package will throw ` +
				"ERR_FIBER_UNSUPPORTED_NODE",
		);
		// An explicit rebuild must report that it built nothing. npm rebuild and pnpm rebuild set
		// npm_command=rebuild; Yarn 1 and 4 set npm_command=exec for install and rebuild alike, so
		// under Yarn this exits 0.
		process.exit(rebuild ? 1 : 0);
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

/**
 * Why the running node.exe is not a build fibers knows (native/win_tls_table.h), or undefined if
 * it is one. Same check as src/binding.ts.
 */
function unknownWindowsBuild() {
	const id = nodeExeIdentity();
	// Unreadable: build as on any other platform; loading checks again.
	if (id === null) return undefined;
	if (id === undefined) {
		return "this node.exe has no readable PDB identity (CodeView record), so fibers can't tell which build it is";
	}
	const table = fs.readFileSync(
		path.join(root, "native", "win_tls_table.h"),
		"latin1",
	);
	const rows = (name) => {
		const start = table.indexOf(`${name}[] = {`);
		const end = table.indexOf("};", start);
		return start < 0 || end < 0 ? "" : table.slice(start, end);
	};
	const row = new RegExp(
		`\\{"(v[\\d.]+)", "${id.guid}", ${id.age},(?: "([^"]*)")?`,
	);
	const refused = row.exec(rows("kRefused"));
	if (refused) {
		return `this node.exe (PDB GUID ${id.guid}, age ${id.age}) is ${refused[2]}`;
	}
	if (!row.test(rows("kBuilds"))) {
		return (
			`this node.exe (PDB GUID ${id.guid}, age ${id.age}) is not a build fibers knows ` +
			"(official Node.js releases only, up to this version of fibers)"
		);
	}
	return undefined;
}

/**
 * The CodeView (RSDS) GUID, formatted as Windows does, and age of the running node.exe;
 * undefined if it has none; null if the file can't be read.
 */
function nodeExeIdentity() {
	let buf;
	try {
		buf = fs.readFileSync(process.execPath);
	} catch {
		return null;
	}
	try {
		const u16 = (o) => buf.readUInt16LE(o);
		const u32 = (o) => buf.readUInt32LE(o);
		if (u16(0) !== 0x5a4d) return undefined;
		const pe = u32(0x3c);
		const opt = pe + 24;
		if (u32(pe) !== 0x4550 || u16(opt) !== 0x20b) return undefined;
		const optSize = u16(pe + 20);
		// NumberOfRvaAndSizes: the debug directory (index 6) must exist.
		if (u32(opt + 108) <= 6 || optSize < 112 + 7 * 8) return undefined;
		const nsect = u16(pe + 6);
		const sections = opt + optSize;
		const fileOffset = (rva, length) => {
			for (let i = 0; i < nsect; i++) {
				const s = sections + i * 40;
				const va = u32(s + 12);
				if (rva >= va && rva + length <= va + u32(s + 16)) {
					const o = rva - va + u32(s + 20);
					return o + length <= buf.length ? o : undefined;
				}
			}
			return undefined;
		};
		const debugRva = u32(opt + 112 + 6 * 8);
		const debugSize = u32(opt + 112 + 6 * 8 + 4);
		if (debugRva === 0 || debugSize % 28 !== 0 || debugSize > 28 * 64) {
			return undefined;
		}
		const debug = fileOffset(debugRva, debugSize);
		if (debug === undefined) return undefined;
		for (let p = debug; p < debug + debugSize; p += 28) {
			const size = u32(p + 16);
			const raw = u32(p + 24);
			if (u32(p + 12) !== 2 || size < 24 || raw + 24 > buf.length) continue;
			if (buf.toString("latin1", raw, raw + 4) !== "RSDS") continue;
			const h = (n, w) => n.toString(16).toUpperCase().padStart(w, "0");
			const g = raw + 4;
			const d4 = buf.toString("hex", g + 8, g + 16).toUpperCase();
			return {
				guid: `${h(u32(g), 8)}-${h(u16(g + 4), 4)}-${h(u16(g + 6), 4)}-${d4.slice(0, 4)}-${d4.slice(4)}`,
				age: u32(raw + 20),
			};
		}
	} catch {}
	return undefined;
}
