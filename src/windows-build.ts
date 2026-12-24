// Windows: whether the running node.exe is a build fibers knows (native/win_tls_table.h), read
// without the native binary, so that a package with nothing built can say why. The same check as
// scripts/install.mjs, which builds nothing for an unknown build.

import { readFileSync } from "node:fs";

interface Identity {
	guid: string;
	age: number;
}

/**
 * The CodeView (RSDS) GUID, formatted as Windows does, and age of the running node.exe;
 * undefined if it has none; null if the file can't be read.
 */
function nodeExeIdentity(): Identity | undefined | null {
	let buf: Buffer;
	try {
		buf = readFileSync(process.execPath);
	} catch {
		return null;
	}
	try {
		const u16 = (o: number) => buf.readUInt16LE(o);
		const u32 = (o: number) => buf.readUInt32LE(o);
		if (u16(0) !== 0x5a4d) return undefined;
		const pe = u32(0x3c);
		const opt = pe + 24;
		if (u32(pe) !== 0x4550 || u16(opt) !== 0x20b) return undefined;
		const optSize = u16(pe + 20);
		if (u32(opt + 108) <= 6 || optSize < 112 + 7 * 8) return undefined;
		const nsect = u16(pe + 6);
		const sections = opt + optSize;
		const fileOffset = (rva: number, length: number) => {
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
			const h = (n: number, w: number) =>
				n.toString(16).toUpperCase().padStart(w, "0");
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

/**
 * Why the running node.exe is not a build fibers knows, or undefined if it is one or if that
 * can't be told (node.exe or the table unreadable).
 */
export function unknownWindowsBuild(tablePath: string): string | undefined {
	const id = nodeExeIdentity();
	if (id === null) return undefined;
	if (id === undefined) {
		return "this node.exe has no readable PDB identity (CodeView record), so fibers can't tell which build it is";
	}
	let table: string;
	try {
		table = readFileSync(tablePath, "latin1");
	} catch {
		return undefined;
	}
	const rows = (name: string) => {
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
