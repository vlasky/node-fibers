#!/usr/bin/env node
// Node releases and fibers' Windows thread-local table (native/win-tls/<version>.json), for CI.
//
//   node scripts/win-tls-releases.mjs admitted         JSON array of the versions in the table
//   node scripts/win-tls-releases.mjs latest           JSON array: the newest admitted version of
//                                                      each supported major
//   node scripts/win-tls-releases.mjs cohorts          JSON array: the newest admitted version of
//                                                      each distinct thread-local layout
//   node scripts/win-tls-releases.mjs missing          JSON array: official releases of the
//                                                      supported majors not in the table
//                                                      (reads https://nodejs.org/dist/index.json)
//   node scripts/win-tls-releases.mjs chunks <N> <list>  the JSON array <list> in N-sized chunks,
//                                                      each a space-separated string
// Versions are printed without the leading "v" (as actions/setup-node takes them).

import fs from "node:fs";
import path from "node:path";

// The Node majors fibers supports (package.json engines, README Requirements).
const MAJORS = [24, 26];

const root = path.join(import.meta.dirname, "..");
const dir = path.join(root, "native", "win-tls");

const semver = (v) => v.replace(/^v/, "").split(".").map(Number);
const byVersion = (a, b) => {
	const x = semver(a);
	const y = semver(b);
	return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

const admitted = () =>
	(fs.existsSync(dir) ? fs.readdirSync(dir) : [])
		.filter((f) => /^v\d+\.\d+\.\d+\.json$/.test(f))
		.map((f) => f.slice(1, -5))
		.sort(byVersion);

const [command, ...rest] = process.argv.slice(2);
let result;
switch (command) {
	case "admitted":
		result = admitted();
		break;
	case "latest":
		result = MAJORS.map((m) =>
			admitted()
				.filter((v) => semver(v)[0] === m)
				.at(-1),
		).filter(Boolean);
		break;
	case "cohorts": {
		// The newest version of each distinct layout (offsets, sizes and names, with Rust's crate
		// hashes ignored): with the newest of each major, the versions the full suite runs on.
		const groups = new Map();
		for (const v of admitted()) {
			const b = JSON.parse(
				fs.readFileSync(path.join(dir, `v${v}.json`), "utf8"),
			);
			const key = JSON.stringify([
				semver(v)[0],
				...b.vars.map((x) => [
					x.offset,
					x.size,
					x.name.replace(/std-[0-9a-f]+\.[^:]*/, "std"),
				]),
			]);
			groups.set(key, v);
		}
		result = [...new Set(groups.values())].sort(byVersion);
		break;
	}
	case "missing": {
		const res = await fetch("https://nodejs.org/dist/index.json");
		if (!res.ok) throw new Error(`index.json: HTTP ${res.status}`);
		const have = new Set(admitted());
		result = (await res.json())
			.filter(
				(r) =>
					/^v\d+\.\d+\.\d+$/.test(r.version) &&
					MAJORS.includes(semver(r.version)[0]) &&
					r.files.includes("win-x64-zip"),
			)
			.map((r) => r.version.slice(1))
			.filter((v) => !have.has(v))
			.sort(byVersion);
		break;
	}
	case "chunks": {
		const n = Number(rest[0]);
		const list = JSON.parse(rest[1] ?? "[]");
		if (!(n >= 1) || !Array.isArray(list))
			throw new Error("chunks <N> <JSON array>");
		result = [];
		for (let i = 0; i < list.length; i += n) {
			result.push(list.slice(i, i + n).join(" "));
		}
		break;
	}
	default:
		console.error(
			"usage: win-tls-releases.mjs admitted|latest|cohorts|missing|chunks <N> <list>",
		);
		process.exit(2);
}
console.log(JSON.stringify(result));
