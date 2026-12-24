#!/usr/bin/env node
// Extracts the thread-local layout of an official Windows x64 node.exe from its PDB and writes
// native/win-tls/<version>.json, from which scripts/win-tls-table.mjs generates
// native/win_tls_table.h (compiled into the addon).
//
//   node scripts/win-tls-from-pdb.mjs --version v26.15.1            download, verify, extract
//   node scripts/win-tls-from-pdb.mjs --version v26.15.1 --check    compare with the committed file
//                                                                   (and write to --out if given)
//   node scripts/win-tls-from-pdb.mjs --version v26.15.1 --exe node.exe --pdb node.pdb
//        (local files; no download and no checksum verification: development only)
//   options: --pdbutil <path to llvm-pdbutil>  --out <dir>  --keep (keep the downloads)
//            --keyring <pubring.kbx>: also check SHASUMS256.txt's signature with gpgv against the
//            Node.js release keys (github.com/nodejs/release-keys, gpg/pubring.kbx); CI does
//
// Downloads (each verified against the release's SHASUMS256.txt, whose signature is checked with
// --keyring, before it is opened):
// node-<version>-win-x64.zip (its node.exe is what the zip, the 7z, the MSI and most installers
// ship), win-x64/node_pdb.zip (or node_pdb.7z, see below), and the standalone win-x64/node.exe, whose build identity is
// recorded too: for v26.15.0 it is a different build without a published PDB
// (nodejs/build#4591), which the table then refuses by GUID.
//
// Fails closed: any llvm-pdbutil error or unparsed output, a PDB that does not match node.exe, a
// thread-local whose size can't be resolved from the PDB's type records, overlapping or
// conflicting records, or bytes of the TLS template that no record names and that are not
// explained by the rules below stop it with an error. Runs on Linux, macOS and Windows; needs
// llvm-pdbutil and, for downloads, unzip and bsdtar (tar on Windows and macOS).

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { codeView, parsePe, tlsDirectory } from "./pe.mjs";

const root = path.join(import.meta.dirname, "..");

function fail(message) {
	console.error(`win-tls-from-pdb: ${message}`);
	process.exit(1);
}

// --- arguments -----------------------------------------------------------------------------------

const args = process.argv.slice(2);
const opt = (name) => {
	const i = args.indexOf(name);
	if (i < 0) return undefined;
	const v = args[i + 1];
	if (v === undefined || v.startsWith("--")) fail(`${name} needs a value`);
	return v;
};
const version = opt("--version");
const exeArg = opt("--exe");
const pdbArg = opt("--pdb");
const pdbutil = opt("--pdbutil") ?? "llvm-pdbutil";
const outDir = opt("--out") ?? path.join(root, "native", "win-tls");
const keyring = opt("--keyring");
const check = args.includes("--check");
const keep = args.includes("--keep");

if (!version || !/^v\d+\.\d+\.\d+$/.test(version)) {
	fail("--version vX.Y.Z is required");
}
if ((exeArg === undefined) !== (pdbArg === undefined)) {
	fail("--exe and --pdb go together");
}

// --- bytes of the TLS template that no symbol record names -------------------------------------
//
// lld writes S_GTHREAD32 / S_LTHREAD32 records for the thread-locals that have debug info, but not
// for every byte of .tls: compiler-generated guards, Rust std's thread-locals and some Abseil ones
// have none. Every such region must be explained by one of these rules, else generation stops.
// The names given to them are classified by kRules in native/tls.cc like any other name.
//
// - Module libcmt!tlssup: the CRT's _tls_start / _tls_end markers (tlssup.c), one byte each, at
//   the template's start and end. Never read or written.
// - The initialisation guard clang emits for a thread-local with a dynamic initialiser: a 1-byte
//   or 4-byte region (4 bytes, an MS ABI int guard, where the module was not built with LTO, e.g.
//   LIEF in v26.0.0 and v26.1.0) of the module that owns the preceding named thread-local, with
//   nothing in between but alignment (no other module's bytes, no unnamed bytes). Only the
//   reviewed (variable, guard size) pairs in GUARDS qualify, each variable at most once; any other
//   pair stops generation. Named "guard variable for <that variable>", as Itanium demangling
//   names it on Linux.
// - Alignment padding inside one contribution: a gap between two named variables shorter than
//   both the alignment the second can have (the largest power of two up to 16 dividing its
//   offset) and its size. No entry.
// - Modules whose thread-locals are classified "leave" on every platform (Linux names them:
//   absl::*, Rust's std::*): named "<module>::(unnamed)". In Abseil's thread_identity module
//   (v26.3.0 and later) this covers the byte after the two unnamed 8-byte regions:
//   thread_identity_ptr is constinit and has no guard.
// Between contributions, only the alignment gap the next contribution asks for is allowed, the
// contributions must cover the template from offset 0 to its end, and it must have no zero fill.
const GUARDS = [
	["node_base!environment::builtin_loader", 1],
	["libnode!environment::builtin_loader", 1],
	["v8_libbase!platform::id", 1],
	["abseil!raw_hash_set::seed", 1],
	["abseil!raw_hash_set::seed", 4],
	["liblief!logging::context", 1],
	["liblief!logging::context", 4],
];
const UNNAMED_MODULES = [
	{ lib: /^abseil$/, obj: /^/ },
	{ lib: /^node_crates$/, obj: /^std-[0-9a-f]+\./ },
];

// --- helpers -------------------------------------------------------------------------------------

const sha256File = (file) =>
	new Promise((resolve, reject) => {
		const h = createHash("sha256");
		fs.createReadStream(file)
			.on("data", (d) => h.update(d))
			.on("end", () => resolve(h.digest("hex")))
			.on("error", reject);
	});

/** Runs llvm-pdbutil, calling onLine for each stdout line; fails on a non-zero exit or stderr. */
async function pdbutilLines(argv, onLine) {
	const child = spawn(pdbutil, argv, { stdio: ["ignore", "pipe", "pipe"] });
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (d) => {
		stderr += d;
	});
	const exited = new Promise((resolve) => {
		child.on("error", (error) =>
			fail(`cannot run ${pdbutil}: ${error.message}`),
		);
		child.on("close", (code, signal) => resolve({ code, signal }));
	});
	for await (const line of createInterface({ input: child.stdout })) {
		onLine(line);
	}
	const { code, signal } = await exited;
	if (code !== 0 || signal !== null || stderr.trim() !== "") {
		fail(
			`${pdbutil} ${argv.join(" ")} failed (exit ${code}${signal ? `, ${signal}` : ""}): ${stderr.trim()}`,
		);
	}
}

async function pdbutilText(argv) {
	const lines = [];
	await pdbutilLines(argv, (l) => lines.push(l));
	return lines;
}

async function download(url, file) {
	const res = await fetch(url);
	if (!res.ok) fail(`${url}: HTTP ${res.status}`);
	const out = fs.createWriteStream(file);
	for await (const chunk of res.body) {
		if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
	}
	await new Promise((resolve, reject) => {
		out.end((err) => (err ? reject(err) : resolve()));
	});
}

// .zip: unzip (GNU tar can't read it); .7z: bsdtar (libarchive). On Windows and macOS, tar is
// bsdtar.
function extract(archive, member, dir) {
	const tar = process.platform === "linux" ? "bsdtar" : "tar";
	const r =
		archive.endsWith(".zip") && process.platform !== "win32"
			? spawnSync("unzip", ["-q", "-o", archive, member, "-d", dir], {
					stdio: "inherit",
				})
			: spawnSync(tar, ["-xf", archive, "-C", dir, member], {
					stdio: "inherit",
				});
	if (r.status !== 0) fail(`extracting ${member} from ${archive} failed`);
	const file = path.join(dir, member);
	if (!fs.existsSync(file)) fail(`${member} not found in ${archive}`);
	return file;
}

const hex = (n) => `0x${n.toString(16)}`;

// --- inputs --------------------------------------------------------------------------------------

let tmp;
let exePath = exeArg;
let pdbPath = pdbArg;
const source = {};
let standalone;

if (exePath === undefined) {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), `win-tls-${version}-`));
	const cleanUp = () => {
		if (tmp && !keep) fs.rmSync(tmp, { recursive: true, force: true });
	};
	process.on("exit", cleanUp);
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(signal, () => {
			cleanUp();
			process.exit(128 + (os.constants.signals[signal] ?? 1));
		});
	}
	const base = `https://nodejs.org/dist/${version}`;
	const shasumsRes = await fetch(`${base}/SHASUMS256.txt`);
	if (!shasumsRes.ok) {
		fail(`${base}/SHASUMS256.txt: HTTP ${shasumsRes.status}`);
	}
	const shasumsText = await shasumsRes.text();
	if (keyring !== undefined) {
		// The release's signature over SHASUMS256.txt, by a Node.js releaser's key.
		const sigRes = await fetch(`${base}/SHASUMS256.txt.sig`);
		if (!sigRes.ok) fail(`${base}/SHASUMS256.txt.sig: HTTP ${sigRes.status}`);
		fs.writeFileSync(path.join(tmp, "SHASUMS256.txt"), shasumsText);
		fs.writeFileSync(
			path.join(tmp, "SHASUMS256.txt.sig"),
			Buffer.from(await sigRes.arrayBuffer()),
		);
		const r = spawnSync(
			"gpgv",
			[
				"--keyring",
				path.resolve(keyring),
				path.join(tmp, "SHASUMS256.txt.sig"),
				path.join(tmp, "SHASUMS256.txt"),
			],
			{ encoding: "utf8" },
		);
		if (r.status !== 0) {
			fail(`SHASUMS256.txt: bad or unknown signature: ${r.stderr ?? r.error}`);
		}
		console.log(
			`SHASUMS256.txt: ${(/Good signature from "([^"]*)"/.exec(r.stderr) ?? ["", "signature ok"])[1]}`,
		);
	} else {
		console.log("SHASUMS256.txt: signature not checked (no --keyring)");
	}
	const shasums = new Map(
		shasumsText
			.split("\n")
			.map((l) => /^([0-9a-f]{64}) {2}(\S+)$/.exec(l.trim()))
			.filter(Boolean)
			.map((m) => [m[2], m[1]]),
	);
	// Returns { file, sha256 } if the download matches SHASUMS256.txt, else { error }.
	const fetchChecked = async (name) => {
		const want = shasums.get(name);
		if (!want) fail(`${name} is not listed in ${version}'s SHASUMS256.txt`);
		const file = path.join(tmp, name.replaceAll("/", "_"));
		await download(`${base}/${name}`, file);
		const got = await sha256File(file);
		if (got !== want) {
			fs.rmSync(file);
			return { error: `${name}: SHA-256 ${got}, SHASUMS256.txt says ${want}` };
		}
		return { file, sha256: got };
	};
	const fetchVerified = async (name) => {
		const r = await fetchChecked(name);
		if (r.error) fail(r.error);
		return r;
	};
	const zipName = `node-${version}-win-x64.zip`;
	const zip = await fetchVerified(zipName);
	exePath = extract(zip.file, `node-${version}-win-x64/node.exe`, tmp);
	fs.rmSync(zip.file);
	// The PDB from node_pdb.zip, or from node_pdb.7z when the zip does not match SHASUMS256.txt:
	// for v26.15.0 the listed zip checksum is that of a rebuild whose PDB was never published
	// (nodejs/build#4591), while the 7z is the published one.
	let pdbArchive = "win-x64/node_pdb.zip";
	let pdb = await fetchChecked(pdbArchive);
	if (pdb.error) {
		console.log(`${pdb.error}; trying win-x64/node_pdb.7z`);
		pdbArchive = "win-x64/node_pdb.7z";
		pdb = await fetchVerified(pdbArchive);
	}
	pdbPath = extract(pdb.file, "node.pdb", tmp);
	fs.rmSync(pdb.file);
	const exe1 = await fetchVerified("win-x64/node.exe");
	source.zip = zipName;
	source.zipSha256 = zip.sha256;
	source.pdbArchive = pdbArchive.slice("win-x64/".length);
	source.pdbArchiveSha256 = pdb.sha256;
	const sa = codeView(parsePe(fs.readFileSync(exe1.file)));
	if (!sa) fail("win-x64/node.exe has no CodeView record");
	standalone = { sha256: exe1.sha256, guid: sa.guid, age: sa.age };
	fs.rmSync(exe1.file);
}

// --- node.exe ------------------------------------------------------------------------------------

const exeBuf = fs.readFileSync(exePath);
const img = parsePe(exeBuf);
const cv = codeView(img);
if (!cv) fail("node.exe has no CodeView record");
const tls = tlsDirectory(img);
if (!tls) fail("node.exe has no TLS directory");
source.exeSha256 = createHash("sha256").update(exeBuf).digest("hex");
console.log(
	`node.exe ${version}: GUID ${cv.guid} age ${cv.age}, TLS template ${tls.templateSize} bytes ` +
		`(${tls.rawSize} + ${tls.zeroFill} zero fill), section ${tls.section.index} (${tls.section.name})`,
);
if (standalone) {
	standalone.sameBuild =
		standalone.guid === cv.guid && standalone.age === cv.age;
	console.log(
		`win-x64/node.exe: GUID ${standalone.guid} age ${standalone.age}` +
			(standalone.sameBuild
				? " (the same build)"
				: " (A DIFFERENT BUILD, whose PDB is not published: refused)"),
	);
}

// --- PDB: identity -------------------------------------------------------------------------------

{
	const summary = (await pdbutilText(["dump", "-summary", pdbPath])).join("\n");
	const pdbGuid = /GUID: \{([0-9A-F-]+)\}/i.exec(summary)?.[1]?.toUpperCase();
	const pdbAge = Number(/\bAge: (\d+)/.exec(summary)?.[1]);
	if (pdbGuid !== cv.guid || pdbAge !== cv.age) {
		fail(`node.pdb (GUID ${pdbGuid}, age ${pdbAge}) does not match node.exe`);
	}
}

// --- PDB: modules --------------------------------------------------------------------------------

// Module index -> { index, name, objPath, lib, obj, key }. key ("<lib>!<obj>") names a module the
// same way in LTO builds (node.exe.lto.<lib>.lib<obj>.obj) and others (../obj/.../<obj>.obj in
// <lib>.lib).
const modules = new Map();
{
	let cur;
	for (const line of await pdbutilText(["dump", "-modules", pdbPath])) {
		let m = /^\s*Mod (\d+) \| `(.*)`:\s*$/.exec(line);
		if (m) {
			cur = { index: Number(m[1]), name: m[2] };
			if (modules.has(cur.index)) fail(`module ${cur.index} listed twice`);
			modules.set(cur.index, cur);
			continue;
		}
		m = /^\s*Obj: `(.*)`:\s*$/.exec(line);
		if (m) {
			if (!cur || cur.objPath !== undefined) {
				fail(`unexpected modules line: ${line}`);
			}
			cur.objPath = m[1];
			continue;
		}
		m = /^\s*debug stream: (\d+),/.exec(line);
		if (m) {
			if (!cur || cur.debugStream !== undefined) {
				fail(`unexpected modules line: ${line}`);
			}
			cur.debugStream = Number(m[1]);
		}
	}
	if (modules.size === 0) fail("no modules in the PDB");
	const base = (p) => p.split(/[\\/]/).pop();
	for (const mod of modules.values()) {
		if (mod.objPath === undefined || mod.debugStream === undefined) {
			fail(`module ${mod.index}: no Obj or debug stream line`);
		}
		const lto = /node\.exe\.lto\.([^.\\/]+)\.(?:lib)?([^\\/]+)\.obj$/i.exec(
			mod.name,
		);
		if (lto) {
			mod.lib = lto[1];
			mod.obj = lto[2];
		} else {
			mod.lib = base(mod.objPath).replace(/\.lib$/i, "");
			mod.obj = base(mod.name).replace(/\.(obj|o)$/i, "");
		}
		mod.key = `${mod.lib}!${mod.obj}`;
	}
}

// --- PDB: section contributions to the TLS template ----------------------------------------------

const contribs = [];
{
	const lines = await pdbutilText(["dump", "-section-contribs", pdbPath]);
	for (let i = 0; i < lines.length; i++) {
		const m =
			/^\s*SC\[(.*?)\]\s*\| mod = (\d+), (\d{4}):(\d+), size = (\d+), data crc = \d+, reloc crc = \d+\s*$/.exec(
				lines[i],
			);
		if (!m) {
			if (/\bSC\[/.test(lines[i])) fail(`unparsed contribution: ${lines[i]}`);
			continue;
		}
		if (Number(m[3]) !== tls.section.index) continue;
		if (m[1] !== ".tls") fail(`contribution to the TLS section named ${m[1]}`);
		const mod = modules.get(Number(m[2]));
		if (!mod) fail(`contribution of unknown module ${m[2]}`);
		const align = /IMAGE_SCN_ALIGN_(\d+)BYTES/.exec(
			`${lines[i + 1] ?? ""} ${lines[i + 2] ?? ""}`,
		);
		if (!align) fail(`no alignment for the contribution at ${lines[i]}`);
		contribs.push({
			mod,
			offset: Number(m[4]),
			size: Number(m[5]),
			align: Number(align[1]),
		});
	}
	contribs.sort((a, b) => a.offset - b.offset);
	if (contribs.length === 0) fail("no contributions to the TLS section");
	for (let i = 0; i < contribs.length; i++) {
		const c = contribs[i];
		// The CRT's _tls_end marker sits just past the template.
		const endMarker = c.mod.key === "libcmt!tlssup" && c.offset === tls.rawSize;
		if (c.size === 0) fail(`empty contribution at ${hex(c.offset)}`);
		if (c.offset + c.size > tls.templateSize && !endMarker) {
			fail(`contribution at ${hex(c.offset)} ends past the TLS template`);
		}
		if (i > 0 && c.offset < contribs[i - 1].offset + contribs[i - 1].size) {
			fail(`contributions overlap at ${hex(c.offset)}`);
		}
		// Tiling: from offset 0, each contribution where the previous one ends, rounded up to its
		// own alignment.
		const prevEnd = i === 0 ? 0 : contribs[i - 1].offset + contribs[i - 1].size;
		const expected = Math.ceil(prevEnd / c.align) * c.align;
		if (c.offset !== expected) {
			fail(
				`the TLS template has bytes no contribution covers before ${hex(c.offset)} (expected the contribution at ${hex(expected)})`,
			);
		}
	}
	const last = contribs.at(-1);
	if (!(last.mod.key === "libcmt!tlssup" && last.offset === tls.rawSize)) {
		fail("the TLS template does not end with the CRT's _tls_end marker");
	}
	if (tls.zeroFill !== 0) {
		fail(
			`the TLS template has ${tls.zeroFill} bytes of zero fill, which no contribution covers`,
		);
	}
}
const contribAt = (offset) =>
	contribs.find((c) => offset >= c.offset && offset < c.offset + c.size);

// --- PDB: thread-local symbol records ------------------------------------------------------------

const records = [];
const PROC_KINDS = new Set([
	"S_GPROC32",
	"S_LPROC32",
	"S_GPROC32_ID",
	"S_LPROC32_ID",
	"S_LPROC32_DPC",
	"S_LPROC32_DPC_ID",
]);

/** Every record of a symbol dump is parsed; S_GTHREAD32/S_LTHREAD32 are collected. */
async function scanSymbols(argv, stream) {
	let mod = null;
	let rec = null; // the record whose continuation lines follow
	let pendingThread = null;
	const scopes = []; // enclosing scopes in the current module: { end, name, kind }
	let lineNo = 0;
	let headers = 0;
	await pdbutilLines(argv, (line) => {
		lineNo++;
		if (pendingThread) {
			const m =
				/^\s+type = (0x[0-9A-F]+) \((.*)\), addr = (\d{4}):(\d+)\s*$/.exec(
					line,
				);
			if (!m) fail(`unparsed thread-local record (${stream}): ${line}`);
			records.push({
				...pendingThread,
				type: Number.parseInt(m[1], 16),
				sect: Number(m[3]),
				offset: Number(m[4]),
			});
			pendingThread = null;
			return;
		}
		let m = /^\s*Mod (\d+) \| `(.*)`:\s*$/.exec(line);
		if (m) {
			mod = modules.get(Number(m[1]));
			if (!mod) fail(`symbols of unknown module ${m[1]}`);
			scopes.length = 0;
			rec = null;
			return;
		}
		m = /^\s*(\d+) \| (S_[A-Z0-9_]+) \[size = (\d+)\](.*)$/.exec(line);
		if (m) {
			headers++;
			const offset = Number(m[1]);
			while (scopes.length > 0 && scopes[scopes.length - 1].end < offset) {
				scopes.pop();
			}
			rec = { offset, kind: m[2], rest: m[4] };
			if (m[2] === "S_GTHREAD32" || m[2] === "S_LTHREAD32") {
				const n = /^ `(.*)`$/.exec(m[4]);
				if (!n) fail(`unparsed thread-local record name (${stream}): ${line}`);
				const proc = [...scopes].reverse().find((s) => PROC_KINDS.has(s.kind));
				pendingThread = {
					kind: m[2],
					name: n[1],
					stream,
					mod: stream === "module" ? mod : null,
					proc: proc ? proc.name : null,
				};
			}
			return;
		}
		// A module without debug info (Rust crates): no symbols, so its contributions to the
		// template must be explained as unnamed bytes below.
		m =
			/^\s*Error loading module stream (\d+)\.\s+The specified stream could not be loaded\. Module stream not present\s*$/.exec(
				line,
			);
		if (m) {
			if (mod?.debugStream !== 0xffff) {
				fail(`llvm-pdbutil: ${line.trim()} (${stream})`);
			}
			return;
		}
		if (rec && /^\s+\S/.test(line)) {
			const s = /^\s+parent = (\d+), end = (\d+)/.exec(line);
			if (s) {
				const n = /^ `(.*)`$/.exec(rec.rest);
				scopes.push({ end: Number(s[2]), kind: rec.kind, name: n ? n[1] : "" });
			}
			return;
		}
		if (
			line.trim() === "" ||
			/^\s*(=+|Symbols|Global Symbols|Records|Empty)?\s*$/.test(line)
		) {
			return;
		}
		fail(`unexpected llvm-pdbutil output (${stream}, line ${lineNo}): ${line}`);
	});
	if (pendingThread) fail(`truncated thread-local record (${stream})`);
	if (headers === 0) fail(`no symbol records in ${stream}`);
}

const t0 = Date.now();
await scanSymbols(["dump", "-globals", pdbPath], "globals");
await scanSymbols(["dump", "-symbols", pdbPath], "module");
console.log(
	`${records.length} thread-local records in ${((Date.now() - t0) / 1000).toFixed(0)} s`,
);

// --- PDB: type sizes (TPI stream) ----------------------------------------------------------------

// CodeView primitive types (type index < 0x1000): mode in bits 8-11, kind in bits 0-7.
const PRIMITIVE_SIZE = new Map([
	// char, unsigned char, int8, uint8, narrow char, char8_t
	[0x10, 1],
	[0x20, 1],
	[0x68, 1],
	[0x69, 1],
	[0x70, 1],
	[0x7c, 1],
	// short, unsigned short, int16, uint16, wchar_t, char16_t
	[0x11, 2],
	[0x21, 2],
	[0x72, 2],
	[0x73, 2],
	[0x71, 2],
	[0x7a, 2],
	// long, unsigned long, int32, uint32, char32_t
	[0x12, 4],
	[0x22, 4],
	[0x74, 4],
	[0x75, 4],
	[0x7b, 4],
	// __int64, unsigned __int64, int64, uint64
	[0x13, 8],
	[0x23, 8],
	[0x76, 8],
	[0x77, 8],
	// bool (8 to 64 bits)
	[0x30, 1],
	[0x31, 2],
	[0x32, 4],
	[0x33, 8],
	// float, double
	[0x40, 4],
	[0x41, 8],
]);

function primitiveSize(ti) {
	const mode = (ti >> 8) & 0xf;
	if (ti > 0xfff) return undefined;
	if (mode === 6) return 8; // 64-bit pointer
	if (mode !== 0) return undefined;
	return PRIMITIVE_SIZE.get(ti & 0xff);
}

/** Type index -> size in bytes, from the type records (forward references followed). */
async function resolveSizes(indices) {
	const info = new Map(); // index -> { size } | { follow }
	let todo = [...new Set(indices)].filter((ti) => ti >= 0x1000);
	for (let round = 0; todo.length > 0; round++) {
		if (round > 20) fail("type resolution does not converge");
		const lines = await pdbutilText([
			"dump",
			"-types",
			...todo.map((ti) => `-type-index=${hex(ti)}`),
			pdbPath,
		]);
		const recs = new Map();
		let cur;
		for (const line of lines) {
			const m = /^\s*(0x[0-9A-F]+) \| (LF_[A-Z0-9_]+) \[size = \d+\]/.exec(
				line,
			);
			if (m) {
				cur = { kind: m[2], text: line };
				recs.set(Number.parseInt(m[1], 16), cur);
			} else if (cur && /^\s+\S/.test(line)) {
				cur.text += `\n${line}`;
			}
		}
		const next = [];
		for (const ti of todo) {
			const r = recs.get(ti);
			if (!r) fail(`type ${hex(ti)} not found in the TPI stream`);
			let follow;
			let size;
			const num = (re) => {
				const x = re.exec(r.text);
				if (!x) fail(`unparsed type record: ${r.text}`);
				return x[1].startsWith("0x") ? Number.parseInt(x[1], 16) : Number(x[1]);
			};
			switch (r.kind) {
				case "LF_POINTER":
					if (
						!/mode = (pointer|lvalue ref|rvalue ref), opts = [^,]*, kind = ptr64/.test(
							r.text,
						)
					) {
						fail(`unsupported pointer type: ${r.text}`);
					}
					size = 8;
					break;
				case "LF_STRUCTURE":
				case "LF_CLASS":
				case "LF_UNION":
				case "LF_INTERFACE":
					if (/forward ref \(-> 0x/.test(r.text)) {
						follow = num(/forward ref \(-> (0x[0-9A-F]+)\)/);
					} else if (/forward ref/.test(r.text)) {
						fail(`unresolved forward reference: ${r.text}`);
					} else {
						size = num(/sizeof (\d+)/);
					}
					break;
				case "LF_MODIFIER":
					follow = num(/referent = (0x[0-9A-F]+)/);
					break;
				case "LF_ENUM":
					follow = num(/underlying type: (0x[0-9A-F]+)/);
					break;
				case "LF_ARRAY":
					size = num(/size: (\d+),/);
					break;
				default:
					fail(`unsupported type record for a thread-local: ${r.text}`);
			}
			info.set(ti, follow !== undefined ? { follow } : { size });
			if (follow !== undefined && follow >= 0x1000 && !info.has(follow)) {
				next.push(follow);
			}
		}
		todo = [...new Set(next)];
	}
	const sizeOf = (ti, depth = 0) => {
		if (depth > 20) fail("type chain too long");
		if (ti < 0x1000) {
			const s = primitiveSize(ti);
			if (s === undefined) fail(`unsupported primitive type ${hex(ti)}`);
			return s;
		}
		const i = info.get(ti);
		return i.size !== undefined ? i.size : sizeOf(i.follow, depth + 1);
	};
	return new Map([...new Set(indices)].map((ti) => [ti, sizeOf(ti)]));
}

const typeSize = await resolveSizes(records.map((r) => r.type));

// --- named variables -----------------------------------------------------------------------------

const normalise = (n) =>
	n.replaceAll("`anonymous namespace'", "(anonymous namespace)");
const byOffset = new Map();
for (const r of records) {
	if (r.sect !== tls.section.index) {
		fail(`thread-local ${r.name} is in section ${r.sect}, not the template's`);
	}
	if (!byOffset.has(r.offset)) byOffset.set(r.offset, []);
	byOffset.get(r.offset).push(r);
}

const vars = [];
for (const [offset, recs] of [...byOffset].sort((a, b) => a[0] - b[0])) {
	const c = contribAt(offset);
	if (!c)
		fail(`thread-local ${recs[0].name} (${hex(offset)}) is in no contribution`);
	const owner = c.mod;
	const sizes = new Set(recs.map((r) => typeSize.get(r.type)));
	if (sizes.size !== 1) {
		fail(`records at ${hex(offset)} disagree on the size: ${[...sizes]}`);
	}
	const size = [...sizes][0];
	if (!(size > 0)) fail(`thread-local ${recs[0].name} has size ${size}`);
	if (offset + size > c.offset + c.size) {
		fail(`thread-local ${recs[0].name} extends past its contribution`);
	}
	const qualified = new Set(
		recs.filter((r) => r.name.includes("::")).map((r) => normalise(r.name)),
	);
	const bare = new Set(
		recs.filter((r) => !r.name.includes("::")).map((r) => r.name),
	);
	let name;
	let procs = [];
	if (qualified.size > 1) {
		fail(`aliases at ${hex(offset)}: ${[...qualified].join(", ")}`);
	} else if (qualified.size === 1) {
		name = [...qualified][0];
		const last = name.split("::").pop();
		for (const b of bare) {
			if (b !== last) fail(`aliases at ${hex(offset)}: ${name}, ${b}`);
		}
	} else {
		if (bare.size !== 1) {
			fail(`aliases at ${hex(offset)}: ${[...bare].join(", ")}`);
		}
		const b = [...bare][0];
		// CodeView leaves function-local statics and some globals unqualified, and an inlined
		// function's statics appear inside its callers, so the enclosing function does not
		// identify one reliably: qualify by the owning module. The enclosing functions in that
		// module are kept for review.
		procs = [
			...new Set(
				recs
					.filter((r) => r.mod === owner && r.proc)
					.map((r) => normalise(r.proc)),
			),
		].sort();
		name = `${owner.key}::${b}`;
	}
	vars.push({
		offset,
		size,
		name,
		module: owner.key,
		origin: "symbol",
		...(procs.length > 0 ? { procs } : {}),
	});
}
for (let i = 1; i < vars.length; i++) {
	if (vars[i].offset < vars[i - 1].offset + vars[i - 1].size) {
		fail(`thread-locals overlap: ${vars[i - 1].name}, ${vars[i].name}`);
	}
}

// --- unnamed bytes -------------------------------------------------------------------------------

// The largest power of two up to 16 that divides offset: the most alignment a variable starting
// there can have asked for.
const alignmentAt = (offset) => {
	let a = 1;
	while (a < 16 && offset % (a * 2) === 0) a *= 2;
	return a;
};

const unnamed = [];
const guarded = new Set();
for (const c of contribs) {
	const end = c.offset + c.size;
	const inside = vars.filter((v) => v.offset >= c.offset && v.offset < end);
	let pos = c.offset;
	const gaps = [];
	for (const v of inside) {
		if (v.offset > pos) gaps.push({ start: pos, end: v.offset, next: v });
		pos = Math.max(pos, v.offset + v.size);
	}
	if (pos < end) gaps.push({ start: pos, end, next: null });
	for (const g of gaps) {
		const size = g.end - g.start;
		const prev = vars.findLast((v) => v.offset + v.size <= g.start);
		const othersBetween =
			prev &&
			contribs.some(
				(o) =>
					o.mod !== c.mod &&
					o.offset >= prev.offset + prev.size &&
					o.offset < g.start,
			);
		const entry = (name, origin) =>
			unnamed.push({ offset: g.start, size, name, module: c.mod.key, origin });
		if (c.mod.key === "libcmt!tlssup") {
			entry("libcmt!tlssup::(unnamed)", "marker");
		} else if (
			(size === 1 || size === 4) &&
			g.next === null &&
			prev &&
			prev.module === c.mod.key &&
			!othersBetween &&
			!unnamed.some((u) => u.offset >= prev.offset + prev.size) &&
			!guarded.has(prev.name)
		) {
			if (!GUARDS.some(([name, n]) => name === prev.name && n === size)) {
				fail(
					`a ${size}-byte region at ${hex(g.start)} after ${prev.name} looks like its init guard, but that pair is not in the reviewed list (GUARDS)`,
				);
			}
			guarded.add(prev.name);
			entry(`guard variable for ${prev.name}`, "guard");
		} else if (
			g.next !== null &&
			g.start > c.offset &&
			size < Math.min(alignmentAt(g.end), g.next.size)
		) {
			// alignment padding
		} else if (
			UNNAMED_MODULES.some(
				(u) => u.lib.test(c.mod.lib) && u.obj.test(c.mod.obj),
			)
		) {
			entry(`${c.mod.key}::(unnamed)`, "unnamed");
		} else {
			fail(
				`unexplained bytes of the TLS template: ${hex(g.start)}, ${size} bytes, module ${c.mod.key} (${c.mod.name})`,
			);
		}
	}
}

// --- output --------------------------------------------------------------------------------------

const all = [...vars, ...unnamed].sort((a, b) => a.offset - b.offset);
const result = {
	version,
	guid: cv.guid,
	age: cv.age,
	templateSize: tls.templateSize,
	rawSize: tls.rawSize,
	zeroFill: tls.zeroFill,
	source,
	...(standalone ? { standalone } : {}),
	vars: all,
};
const json = `${JSON.stringify(result, null, "\t")}\n`;
for (const v of all) {
	console.log(
		`  ${hex(v.offset).padStart(6)} ${String(v.size).padStart(4)} ${v.origin.padEnd(7)} ${v.name}`,
	);
}
const committed = path.join(root, "native", "win-tls", `${version}.json`);
if (check) {
	// Compares with the committed file; the generated one goes to --out if given.
	const old = fs.existsSync(committed)
		? fs.readFileSync(committed, "utf8")
		: "";
	if (opt("--out") !== undefined) {
		fs.mkdirSync(outDir, { recursive: true });
		fs.writeFileSync(path.join(outDir, `${version}.json`), json);
	}
	if (old !== json) {
		const a = old.split("\n");
		const b = json.split("\n");
		const first = a.findIndex((line, i) => line !== b[i]);
		console.error(`first difference at line ${first + 1}:`);
		console.error(`  committed: ${a[first] ?? "(end)"}`);
		console.error(`  generated: ${b[first] ?? "(end)"}`);
		fail(`${committed} differs from the generated layout`);
	}
	console.log(`${committed} matches`);
} else {
	const outFile = path.join(outDir, `${version}.json`);
	fs.mkdirSync(outDir, { recursive: true });
	fs.writeFileSync(outFile, json);
	console.log(
		`wrote ${outFile} (${vars.length} named, ${unnamed.length} unnamed)`,
	);
}
