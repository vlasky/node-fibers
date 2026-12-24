// SPIKE: extracts the thread-local table of the running node.exe from its PDB
// (https://nodejs.org/dist/<version>/win-x64/node_pdb.zip) with llvm-pdbutil, and
// writes native/win-tls/<version>-tls.tsv and its entry in builds.json. Then run
// scripts/win-tls-table.mjs to regenerate native/win_tls_table.h.
//
// Usage: node scripts/win-tls-from-pdb.mjs [path/to/node.pdb]
// Needs llvm-pdbutil on PATH (GitHub's Windows images have it in C:\Program Files\LLVM\bin)
// and tar (Windows 10+ ships bsdtar, which reads zip).
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = process.version;

// --- node.exe: CodeView GUID/age and TLS directory --------------------------
const exe = readFileSync(process.execPath);
const pe = exe.readUInt32LE(0x3c);
if (exe.readUInt32LE(pe) !== 0x4550) throw new Error("not a PE file");
const nsect = exe.readUInt16LE(pe + 6);
const optSize = exe.readUInt16LE(pe + 20);
const opt = pe + 24;
if (exe.readUInt16LE(opt) !== 0x20b) throw new Error("not PE32+");
const imageBase = exe.readBigUInt64LE(opt + 24);
const dir = (i) => ({
	rva: exe.readUInt32LE(opt + 112 + i * 8),
	size: exe.readUInt32LE(opt + 112 + i * 8 + 4),
});
const sections = [];
for (let i = 0; i < nsect; i++) {
	const s = opt + optSize + i * 40;
	sections.push({
		name: exe.toString("latin1", s, s + 8).replace(/\0+$/, ""),
		vsize: exe.readUInt32LE(s + 8),
		rva: exe.readUInt32LE(s + 12),
		rawSize: exe.readUInt32LE(s + 16),
		raw: exe.readUInt32LE(s + 20),
	});
}
const off = (rva) => {
	const s = sections.find(
		(x) => rva >= x.rva && rva < x.rva + Math.max(x.vsize, x.rawSize),
	);
	if (!s) throw new Error(`RVA ${rva.toString(16)} not in a section`);
	return rva - s.rva + s.raw;
};
let guid = "";
let age = 0;
{
	const d = dir(6);
	for (let p = off(d.rva); p < off(d.rva) + d.size; p += 28) {
		if (exe.readUInt32LE(p + 12) !== 2) continue; // IMAGE_DEBUG_TYPE_CODEVIEW
		const cv = exe.readUInt32LE(p + 24);
		if (exe.toString("latin1", cv, cv + 4) !== "RSDS") continue;
		const h = (n, w) => n.toString(16).toUpperCase().padStart(w, "0");
		const g = cv + 4;
		const d4 = [...exe.subarray(g + 8, g + 16)].map((b) => h(b, 2)).join("");
		guid = `${h(exe.readUInt32LE(g), 8)}-${h(exe.readUInt16LE(g + 4), 4)}-${h(exe.readUInt16LE(g + 6), 4)}-${d4.slice(0, 4)}-${d4.slice(4)}`;
		age = exe.readUInt32LE(cv + 20);
	}
}
const tlsDir = off(dir(9).rva);
const tlsStart = exe.readBigUInt64LE(tlsDir);
const tlsEnd = exe.readBigUInt64LE(tlsDir + 8);
const zeroFill = exe.readUInt32LE(tlsDir + 32);
const templateSize = Number(tlsEnd - tlsStart) + zeroFill;
const tlsSectIndex =
	sections.findIndex((s) => BigInt(s.rva) + imageBase === tlsStart) + 1;
console.log(
	`node.exe ${version}: GUID ${guid} age ${age}, TLS template ${templateSize} bytes, starts section ${tlsSectIndex} (${sections[tlsSectIndex - 1]?.name})`,
);
if (tlsSectIndex === 0)
	throw new Error("the TLS template does not start a section");

// --- PDB ---------------------------------------------------------------------
let pdb = process.argv[2];
if (!pdb) {
	const tmp = mkdtempSync(join(tmpdir(), "node-pdb-"));
	const url = `https://nodejs.org/dist/${version}/win-x64/node_pdb.zip`;
	console.log(`downloading ${url}`);
	const res = await fetch(url);
	if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
	writeFileSync(
		join(tmp, "node_pdb.zip"),
		Buffer.from(await res.arrayBuffer()),
	);
	const r = spawnSync("tar", ["-xf", "node_pdb.zip"], {
		cwd: tmp,
		stdio: "inherit",
	});
	if (r.status !== 0) throw new Error("tar -xf node_pdb.zip failed");
	pdb = join(tmp, "node.pdb");
}
const summary = spawnSync("llvm-pdbutil", ["dump", "-summary", pdb], {
	encoding: "utf8",
});
if (summary.status !== 0)
	throw new Error(`llvm-pdbutil -summary: ${summary.stderr}`);
const pdbGuid = /GUID: \{([0-9A-F-]+)\}/i
	.exec(summary.stdout)?.[1]
	?.toUpperCase();
const pdbAge = Number(/Age: (\d+)/.exec(summary.stdout)?.[1]);
console.log(`node.pdb: GUID ${pdbGuid} age ${pdbAge}`);
if (pdbGuid !== guid || pdbAge !== age)
	throw new Error("the PDB does not match node.exe");

// Thread-locals: S_GTHREAD32 / S_LTHREAD32 in the globals stream and in the module
// streams (function-local statics, file-local variables), deduplicated.
async function threadRecords(args) {
	const out = [];
	const child = spawn("llvm-pdbutil", ["dump", ...args, pdb]);
	let pending = null;
	for await (const line of createInterface({ input: child.stdout })) {
		if (pending) {
			const m = /type = (\S+) \((.*)\), addr = (\d+):(\d+)/.exec(line);
			if (m)
				out.push({
					kind: pending.kind,
					name: pending.name,
					type: m[2],
					sect: Number(m[3]),
					off: Number(m[4]),
				});
			pending = null;
		}
		const m = /S_([GL])THREAD32 \[size = \d+\] `(.*)`$/.exec(line);
		if (m) pending = { kind: m[1], name: m[2] };
	}
	return out;
}
const t0 = Date.now();
const recs = [
	...(await threadRecords(["-globals"])),
	...(await threadRecords(["-symbols"])),
];
console.log(
	`${recs.length} thread-local records in ${((Date.now() - t0) / 1000).toFixed(0)} s`,
);
const seen = new Map();
for (const r of recs) {
	if (r.sect !== tlsSectIndex)
		throw new Error(`${r.name} is in section ${r.sect}, not .tls`);
	seen.set(`${r.off}\t${r.name}`, r);
}
const rows = [...seen.values()].sort(
	(a, b) => a.off - b.off || a.name.localeCompare(b.name),
);
const tsv = rows
	.map(
		(r) =>
			`${String(r.sect).padStart(4, "0")}:0x${r.off.toString(16).padStart(4, "0")}\t${r.kind}\t${r.type}\t${r.name}`,
	)
	.join("\n");
writeFileSync(join(root, `native/win-tls/${version}-tls.tsv`), `${tsv}\n`);
const buildsPath = join(root, "native/win-tls/builds.json");
const builds = JSON.parse(readFileSync(buildsPath, "utf8")).filter(
	(b) => b.version !== version,
);
builds.push({ version, guid, age, templateSize });
builds.sort((a, b) =>
	a.version.localeCompare(b.version, undefined, { numeric: true }),
);
writeFileSync(buildsPath, `${JSON.stringify(builds, null, "\t")}\n`);
console.log(
	`wrote native/win-tls/${version}-tls.tsv (${rows.length} variables) and builds.json`,
);
