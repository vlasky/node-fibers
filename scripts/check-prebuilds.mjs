#!/usr/bin/env node
// Checks that the prebuilt binaries load on the oldest system the README names (Requirements):
// - linux-*: none of the versioned symbols they need is newer than that system's glibc and
//   libstdc++ (objdump -T, binutils);
// - darwin-*: an arm64 Mach-O whose minimum macOS version (LC_BUILD_VERSION) is not newer than
//   the README's (read here, so this runs on any OS).
// - win32-*: an x64 PE32+ DLL that needs no newer Windows than the README's (subsystem and OS
//   version), imports only the reviewed system DLLs below (so the C runtime is linked in
//   statically: no Visual C++ Redistributable), and loads node.exe's exports with delay-load
//   imports (node-gyp's delay-load hook resolves them to the running node.exe). Read here too.
// What a binary needs depends on the image or SDK it was built with, so a newer build machine
// raises it without a change in this repository. CI runs this before it packs the tarball.
//   node scripts/check-prebuilds.mjs            the binaries in prebuilds/
//   node scripts/check-prebuilds.mjs --release  also: exactly the set a release ships
//                                                (npm runs this before publish: prepublishOnly)

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { imports, parsePe } from "./pe.mjs";

// glibc 2.34 and the libstdc++ of GCC 11: Debian 12, Ubuntu 22.04, RHEL 9, Amazon Linux 2023.
const newestAllowed = { GLIBC: "2.34", GLIBCXX: "3.4.29", CXXABI: "1.3.13" };

// macOS 13.5: the oldest macOS that Node 24 and 26 support.
const newestMacosAllowed = "13.5";

// Windows 10: the oldest Windows that Node 24 and 26 support.
const newestWindowsAllowed = "10.0";
// What the Windows binary may import (case-insensitive): the C runtime is static, so no
// vcruntime*.dll, msvcp*.dll, ucrtbase.dll or api-ms-win-crt-*.dll.
const windowsImports = ["kernel32.dll"];
const windowsDelayImports = ["node.exe"];

// What a release ships: three targets, Node 24 (ABI 137) and Node 26 (ABI 147).
const releaseSet = ["darwin-arm64", "linux-x64", "win32-x64"].flatMap(
	(target) =>
		["137", "147"].map((abi) =>
			path.join(target, `node-${abi}`, "fibers.node"),
		),
);

const root = path.join(import.meta.dirname, "..");
const prebuilds = path.join(root, "prebuilds");

const isNewer = (version, than) => {
	const a = version.split(".").map(Number);
	const b = than.split(".").map(Number);

	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if ((a[i] ?? 0) !== (b[i] ?? 0)) {
			return (a[i] ?? 0) > (b[i] ?? 0);
		}
	}

	return false;
};

const binaries = fs.existsSync(prebuilds)
	? fs
			.readdirSync(prebuilds, { recursive: true })
			.filter((name) => name.endsWith(".node"))
			.map((name) => path.join(prebuilds, name))
	: [];

if (binaries.length === 0) {
	console.error("check-prebuilds: no binaries in prebuilds/");
	process.exit(1);
}

let failed = false;
let failedWindows = false;

if (process.argv.includes("--release")) {
	const present = binaries
		.map((binary) => path.relative(prebuilds, binary))
		.sort();
	const missing = releaseSet.filter((name) => !present.includes(name));
	const extra = present.filter((name) => !releaseSet.includes(name));

	if (missing.length > 0 || extra.length > 0) {
		console.error(
			`check-prebuilds: a release needs exactly ${releaseSet.join(", ")} in prebuilds/` +
				(missing.length > 0 ? `; missing: ${missing.join(", ")}` : "") +
				(extra.length > 0 ? `; unexpected: ${extra.join(", ")}` : ""),
		);
		process.exit(1);
	}
}

/** An error message if `binary` is not an x86-64 ELF shared object. */
function elfProblem(binary) {
	const header = fs.readFileSync(binary).subarray(0, 20);
	const EM_X86_64 = 62;

	if (header.length < 20 || header.readUInt32BE(0) !== 0x7f454c46) {
		return "not an ELF file";
	}

	if (
		header[4] !== 2 ||
		header[5] !== 1 ||
		header.readUInt16LE(18) !== EM_X86_64
	) {
		return "not a 64-bit little-endian x86-64 ELF file";
	}

	return undefined;
}

/** The minimum macOS version of an arm64 Mach-O file, or an error message. */
function macosMinimum(binary) {
	const data = fs.readFileSync(binary);
	const MH_MAGIC_64 = 0xfeedfacf;
	const CPU_TYPE_ARM64 = 0x0100000c;
	const LC_BUILD_VERSION = 0x32;
	const PLATFORM_MACOS = 1;

	if (data.length < 32 || data.readUInt32LE(0) !== MH_MAGIC_64) {
		return { error: "not a 64-bit Mach-O file" };
	}

	if (data.readUInt32LE(4) !== CPU_TYPE_ARM64) {
		return { error: "not an arm64 Mach-O file" };
	}

	const ncmds = data.readUInt32LE(16);
	let offset = 32;

	for (let i = 0; i < ncmds && offset + 8 <= data.length; i++) {
		const cmd = data.readUInt32LE(offset);
		const cmdsize = data.readUInt32LE(offset + 4);

		if (cmdsize < 8 || offset + cmdsize > data.length) {
			return { error: "malformed load command" };
		}

		if (
			cmd === LC_BUILD_VERSION &&
			cmdsize >= 24 &&
			data.readUInt32LE(offset + 8) === PLATFORM_MACOS
		) {
			const minos = data.readUInt32LE(offset + 12);
			return {
				version: `${minos >>> 16}.${(minos >>> 8) & 0xff}.${minos & 0xff}`,
			};
		}

		offset += cmdsize;
	}

	return { error: "no macOS LC_BUILD_VERSION load command" };
}

/** Problems of a Windows binary: an empty list if it passes. */
function windowsProblems(binary) {
	let img;
	try {
		img = parsePe(fs.readFileSync(binary));
	} catch (error) {
		return [error.message];
	}
	const problems = [];
	const IMAGE_FILE_DLL = 0x2000;
	if ((img.characteristics & IMAGE_FILE_DLL) === 0) problems.push("not a DLL");
	const { header } = img;
	for (const [what, major, minor] of [
		["subsystem", header.majorSubsystemVersion, header.minorSubsystemVersion],
		[
			"OS",
			header.majorOperatingSystemVersion,
			header.minorOperatingSystemVersion,
		],
	]) {
		if (isNewer(`${major}.${minor}`, newestWindowsAllowed)) {
			problems.push(
				`needs Windows ${major}.${minor} (${what} version), newer than the README's Requirements allow (${newestWindowsAllowed})`,
			);
		}
	}
	let found;
	try {
		found = imports(img);
	} catch (error) {
		return [...problems, error.message];
	}
	const unexpected = (list, allowed) =>
		list.filter((dll) => !allowed.includes(dll.toLowerCase()));
	const extra = unexpected(found.normal, windowsImports);
	if (extra.length > 0) {
		problems.push(
			`imports ${extra.join(", ")} (only ${windowsImports.join(", ")} are expected; a C runtime DLL means the runtime is not linked statically)`,
		);
	}
	const extraDelay = unexpected(found.delay, windowsDelayImports);
	if (extraDelay.length > 0) {
		problems.push(
			`delay-loads ${extraDelay.join(", ")} (only ${windowsDelayImports.join(", ")})`,
		);
	}
	if (!found.delay.some((dll) => dll.toLowerCase() === "node.exe")) {
		problems.push("does not delay-load node.exe (node-gyp's delay-load hook)");
	}
	return problems;
}

for (const binary of binaries) {
	const name = path.relative(root, binary);

	if (name.includes(`${path.sep}win32-`)) {
		const problems = windowsProblems(binary);
		if (problems.length > 0) {
			failedWindows = true;
			for (const problem of problems) {
				console.error(`check-prebuilds: ${name}: ${problem}`);
			}
		} else {
			console.log(`check-prebuilds: ${name} ok`);
		}
		continue;
	}

	if (name.includes(`${path.sep}darwin-`)) {
		const { version, error } = macosMinimum(binary);

		if (error !== undefined) {
			failed = true;
			console.error(`check-prebuilds: ${name}: ${error}`);
		} else if (isNewer(version, newestMacosAllowed)) {
			failed = true;
			console.error(
				`check-prebuilds: ${name} needs macOS ${version}, newer than the README's Requirements allow (${newestMacosAllowed})`,
			);
		} else {
			console.log(`check-prebuilds: ${name} ok (macOS ${version})`);
		}

		continue;
	}

	const problem = elfProblem(binary);

	if (problem !== undefined) {
		failed = true;
		console.error(`check-prebuilds: ${name}: ${problem}`);
		continue;
	}

	const objdump = spawnSync("objdump", ["-T", binary], { encoding: "utf8" });

	if (objdump.status !== 0) {
		console.error(
			`check-prebuilds: objdump -T ${binary} failed: ${objdump.error?.message ?? objdump.stderr}`,
		);
		process.exit(1);
	}

	const tooNew = [
		...objdump.stdout.matchAll(/\((GLIBC|GLIBCXX|CXXABI)_([\d.]+)\)\s+(\S+)/g),
	].filter(([, library, version]) => isNewer(version, newestAllowed[library]));

	if (tooNew.length === 0) {
		console.log(`check-prebuilds: ${name} ok`);
		continue;
	}

	failed = true;
	console.error(
		`check-prebuilds: ${name} needs symbols newer than the README's Requirements allow:`,
	);

	for (const [, library, version, symbol] of tooNew) {
		console.error(
			`  ${symbol} (${library}_${version}, newest allowed ${library}_${newestAllowed[library]})`,
		);
	}
}

if (failed) {
	console.error(
		"check-prebuilds: build the binaries in an older image or with an older deployment target, or raise the Requirements in the README and the limits here.",
	);
}
if (failed || failedWindows) {
	process.exit(1);
}
