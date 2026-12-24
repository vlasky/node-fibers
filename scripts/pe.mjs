// Minimal PE32+ (Windows x64 image) reader for the build scripts: node.exe's CodeView
// identity and TLS directory (scripts/win-tls-from-pdb.mjs), and the imports and header fields
// of the Windows prebuild (scripts/check-prebuilds.mjs). Every read is bounds-checked; a
// malformed file throws instead of yielding a partial answer.

const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const PE32PLUS = 0x20b;

/** Directory indices (IMAGE_DIRECTORY_ENTRY_*). */
export const DIR = {
	IMPORT: 1,
	DEBUG: 6,
	TLS: 9,
	LOAD_CONFIG: 10,
	DELAY_IMPORT: 13,
};

/** Parses the headers of a PE32+ x64 image held in `buf` (the file's bytes). */
export function parsePe(buf) {
	const need = (offset, length, what) => {
		if (
			!Number.isInteger(offset) ||
			offset < 0 ||
			offset + length > buf.length
		) {
			throw new Error(`PE: ${what} is outside the file`);
		}
	};
	need(0, 0x40, "the DOS header");
	if (buf.readUInt16LE(0) !== 0x5a4d) throw new Error("PE: no MZ signature");
	const pe = buf.readUInt32LE(0x3c);
	need(pe, 24, "the NT headers");
	if (buf.readUInt32LE(pe) !== 0x4550) throw new Error("PE: no PE signature");
	const machine = buf.readUInt16LE(pe + 4);
	if (machine !== IMAGE_FILE_MACHINE_AMD64) {
		throw new Error(`PE: machine 0x${machine.toString(16)}, not x64`);
	}
	const nsect = buf.readUInt16LE(pe + 6);
	const characteristics = buf.readUInt16LE(pe + 22);
	const optSize = buf.readUInt16LE(pe + 20);
	const opt = pe + 24;
	need(opt, Math.max(optSize, 112), "the optional header");
	if (buf.readUInt16LE(opt) !== PE32PLUS) throw new Error("PE: not PE32+");
	const imageBase = buf.readBigUInt64LE(opt + 24);
	const header = {
		imageBase,
		majorOperatingSystemVersion: buf.readUInt16LE(opt + 40),
		minorOperatingSystemVersion: buf.readUInt16LE(opt + 42),
		majorSubsystemVersion: buf.readUInt16LE(opt + 48),
		minorSubsystemVersion: buf.readUInt16LE(opt + 50),
		subsystem: buf.readUInt16LE(opt + 68),
		dllCharacteristics: buf.readUInt16LE(opt + 70),
		sizeOfStackReserve: buf.readBigUInt64LE(opt + 72),
		sizeOfStackCommit: buf.readBigUInt64LE(opt + 80),
	};
	const ndirs = buf.readUInt32LE(opt + 108);
	if (ndirs > 16 || 112 + ndirs * 8 > optSize) {
		throw new Error("PE: bad number of data directories");
	}
	const dir = (i) =>
		i < ndirs
			? {
					rva: buf.readUInt32LE(opt + 112 + i * 8),
					size: buf.readUInt32LE(opt + 112 + i * 8 + 4),
				}
			: { rva: 0, size: 0 };
	const sections = [];
	need(opt + optSize, nsect * 40, "the section table");
	for (let i = 0; i < nsect; i++) {
		const s = opt + optSize + i * 40;
		sections.push({
			index: i + 1,
			name: buf.toString("latin1", s, s + 8).replace(/\0+$/, ""),
			vsize: buf.readUInt32LE(s + 8),
			rva: buf.readUInt32LE(s + 12),
			rawSize: buf.readUInt32LE(s + 16),
			raw: buf.readUInt32LE(s + 20),
		});
	}
	/** File offset of `length` bytes at `rva`, all inside one section's raw data. */
	const off = (rva, length = 1, what = "data") => {
		const s = sections.find(
			(x) => rva >= x.rva && rva + length <= x.rva + x.rawSize,
		);
		if (!s) {
			throw new Error(
				`PE: ${what} (RVA 0x${rva.toString(16)}) is not in a section`,
			);
		}
		const o = rva - s.rva + s.raw;
		need(o, length, what);
		return o;
	};
	const cstring = (rva, what) => {
		let o = off(rva, 1, what);
		const start = o;
		while (o < buf.length && buf[o] !== 0) o++;
		need(o, 1, what);
		return buf.toString("latin1", start, o);
	};
	return { buf, machine, characteristics, header, sections, dir, off, cstring };
}

/** The image's CodeView (RSDS) GUID, formatted as Windows does, and age; null if none. */
export function codeView(img) {
	const d = img.dir(DIR.DEBUG);
	if (d.rva === 0) return null;
	if (d.size % 28 !== 0) throw new Error("PE: bad debug directory size");
	const base = img.off(d.rva, d.size, "the debug directory");
	let found = null;
	for (let p = base; p < base + d.size; p += 28) {
		if (img.buf.readUInt32LE(p + 12) !== 2) continue; // IMAGE_DEBUG_TYPE_CODEVIEW
		const sizeOfData = img.buf.readUInt32LE(p + 16);
		const raw = img.buf.readUInt32LE(p + 24); // PointerToRawData
		if (sizeOfData < 24 || raw + 24 > img.buf.length) {
			throw new Error("PE: bad CodeView record");
		}
		if (img.buf.toString("latin1", raw, raw + 4) !== "RSDS") continue;
		if (found) throw new Error("PE: more than one CodeView record");
		const g = raw + 4;
		const h = (n, w) => n.toString(16).toUpperCase().padStart(w, "0");
		const d4 = [...img.buf.subarray(g + 8, g + 16)]
			.map((b) => h(b, 2))
			.join("");
		found = {
			guid: `${h(img.buf.readUInt32LE(g), 8)}-${h(img.buf.readUInt16LE(g + 4), 4)}-${h(img.buf.readUInt16LE(g + 6), 4)}-${d4.slice(0, 4)}-${d4.slice(4)}`,
			age: img.buf.readUInt32LE(raw + 20),
		};
	}
	return found;
}

/** The TLS directory: template bounds (as RVAs), zero fill, and the section it starts. */
export function tlsDirectory(img) {
	const d = img.dir(DIR.TLS);
	if (d.rva === 0) return null;
	if (d.size < 40) throw new Error("PE: TLS directory too small");
	const p = img.off(d.rva, 40, "the TLS directory");
	const va = (o) => img.buf.readBigUInt64LE(p + o);
	const startVa = va(0);
	const endVa = va(8);
	if (endVa < startVa) throw new Error("PE: TLS template end before start");
	const start = Number(startVa - img.header.imageBase);
	const rawSize = Number(endVa - startVa);
	const zeroFill = img.buf.readUInt32LE(p + 32);
	const section = img.sections.find((s) => s.rva === start);
	if (!section)
		throw new Error("PE: the TLS template does not start a section");
	return {
		start,
		rawSize,
		zeroFill,
		templateSize: rawSize + zeroFill,
		section,
		addressOfIndex: Number(va(16) - img.header.imageBase),
	};
}

/** DLL names of the regular (directory 1) and delay-load (directory 13) imports. */
export function imports(img) {
	const read = (index, entrySize, nameOffset) => {
		const d = img.dir(index);
		const names = [];
		if (d.rva === 0) return names;
		for (let i = 0; ; i++) {
			const p = img.off(
				d.rva + i * entrySize,
				entrySize,
				"an import descriptor",
			);
			if (img.buf.subarray(p, p + entrySize).every((b) => b === 0)) break;
			names.push(
				img.cstring(img.buf.readUInt32LE(p + nameOffset), "an import name"),
			);
			if (i > 1000) throw new Error("PE: unterminated import directory");
		}
		return names;
	};
	return {
		normal: read(DIR.IMPORT, 20, 12),
		delay: read(DIR.DELAY_IMPORT, 32, 4),
	};
}

/** Guard flags of the load configuration directory (0 when absent or too small). */
export function guardFlags(img) {
	const d = img.dir(DIR.LOAD_CONFIG);
	if (d.rva === 0) return 0;
	const p = img.off(d.rva, 4, "the load configuration");
	const size = img.buf.readUInt32LE(p);
	// IMAGE_LOAD_CONFIG_DIRECTORY64.GuardFlags is at offset 0x90.
	if (size < 0x94) return 0;
	return img.buf.readUInt32LE(img.off(d.rva + 0x90, 4, "GuardFlags"));
}
