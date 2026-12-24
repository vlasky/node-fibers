// The meta-test: keeps the README, the source and the tests in step.
//
// It reads three sources of error codes:
// - README: the ERR_FIBER_* codes in the "Error codes" table and the "Where Fiber.await throws"
//   table;
// - source: every ERR_FIBER_* string in src/**/*.ts and native/*.cc;
// - tests: every `code: "ERR_FIBER_..."` inside an expectError(...) or expectReported(...) call
//   in test/*.test.mjs (read as text), or `code: NAME` where the same file has
//   `const NAME = "ERR_FIBER_..."`. Other variables don't count.
// It fails, listing every gap, if a source code is not in the README or the other way round, if a
// README code has no test, or if an API heading (### `Fiber.<name>...`) has no
// describe("Fiber.<name>", ...) in some test file.
//
// Parsing the README with regular expressions is fragile: if an edit breaks it, this test fails
// with "could not find ..." rather than passing.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { rootDir, testDir } from "./helpers.mjs";

const CODE = /ERR_FIBER_[A-Z0-9_]+/g;

const readme = readFileSync(join(rootDir, "README.md"), "utf8");

/** The text of the `## <title>` section of the README, up to the next `## `. */
function section(title) {
	const start = readme.indexOf(`\n## ${title}\n`);
	if (start === -1) {
		return undefined;
	}
	const end = readme.indexOf("\n## ", start + 1);
	return readme.slice(start, end === -1 ? undefined : end);
}

/** The codes in the table of a README section: table cells that are exactly `ERR_FIBER_...`. */
function tableCodes(title) {
	const codes = (section(title) ?? "")
		.split("\n")
		.filter((line) => line.startsWith("|"))
		.flatMap((line) =>
			line
				.split("|")
				.map((cell) => cell.trim())
				.flatMap((cell) => /^`(ERR_FIBER_[A-Z0-9_]+)`$/.exec(cell)?.[1] ?? []),
		);
	if (codes.length === 0) {
		assert.fail(`could not find the ${title} table in README.md`);
	}
	return codes;
}

function filesIn(dir, pattern) {
	return readdirSync(dir, { recursive: true })
		.filter((name) => pattern.test(name))
		.map((name) => join(dir, name));
}

function sourceCodes() {
	const files = [
		...filesIn(join(rootDir, "src"), /\.ts$/),
		...filesIn(join(rootDir, "native"), /^[^/\\]+\.cc$/),
	];
	return new Set(
		files.flatMap((file) => readFileSync(file, "utf8").match(CODE) ?? []),
	);
}

/**
 * Every call `name(...)` in `source`: its position and its text, from the name to the matching
 * parenthesis (skipping string literals and comments).
 */
function callTexts(source, name) {
	const texts = [];
	const pattern = new RegExp(`\\b${name}\\(`, "g");
	for (const match of source.matchAll(pattern)) {
		let depth = 0;
		let i = match.index + name.length;
		for (; i < source.length; i++) {
			const ch = source[i];
			if (ch === '"' || ch === "'" || ch === "`") {
				for (i++; i < source.length && source[i] !== ch; i++) {
					if (source[i] === "\\") i++;
				}
			} else if (ch === "/" && source[i + 1] === "/") {
				i = source.indexOf("\n", i);
				if (i === -1) break;
			} else if (ch === "/" && source[i + 1] === "*") {
				i = source.indexOf("*/", i) + 1;
			} else if (ch === "(") {
				depth++;
			} else if (ch === ")") {
				depth--;
				if (depth === 0) break;
			}
		}
		texts.push({ index: match.index, text: source.slice(match.index, i + 1) });
	}
	return texts;
}

const testFiles = filesIn(testDir, /^[^/\\]+\.test\.mjs$/).filter(
	(file) => !file.endsWith("readme.test.mjs"),
);
const testSources = testFiles.map((file) => readFileSync(file, "utf8"));

function testedCodes() {
	const codes = new Set();
	for (const source of testSources) {
		// `const NAME = "ERR_FIBER_..."` in the same file, used as `code: NAME`: the nearest
		// declaration before the call.
		const constants = [
			...source.matchAll(/\bconst (\w+) = ["'](ERR_FIBER_[A-Z0-9_]+)["']/g),
		].map((m) => ({ index: m.index, name: m[1], code: m[2] }));
		const constantBefore = (name, index) =>
			constants.filter((c) => c.name === name && c.index < index).at(-1)?.code;

		for (const call of [
			...callTexts(source, "expectError"),
			...callTexts(source, "expectReported"),
		]) {
			for (const match of call.text.matchAll(
				/\bcode:\s*(?:["'](ERR_FIBER_[A-Z0-9_]+)["']|(\w+))/g,
			)) {
				const code = match[1] ?? constantBefore(match[2], call.index);
				if (code !== undefined) codes.add(code);
			}
		}
	}
	return codes;
}

describe("README, source and tests agree", () => {
	test("every error code is in the README, in the source, and tested", () => {
		const readmeCodes = new Set([
			...tableCodes("Error codes"),
			...tableCodes("Where `Fiber.await` throws"),
		]);
		const inSource = sourceCodes();
		const tested = testedCodes();
		const problems = [];

		for (const code of inSource) {
			if (!readmeCodes.has(code))
				problems.push(`${code}: in the source, not in the README`);
		}
		for (const code of readmeCodes) {
			if (!inSource.has(code))
				problems.push(`${code}: in the README, not in the source`);
			if (!tested.has(code)) {
				problems.push(
					`${code}: in the README, but no expectError/expectReported call in test/*.test.mjs checks it`,
				);
			}
		}

		assert.deepEqual(problems, [], `\n${problems.join("\n")}`);
	});

	test("every API heading has a describe() in a test file", () => {
		const names = [...readme.matchAll(/^### `Fiber\.(\w+)/gm)].map((m) => m[1]);
		if (names.length === 0) {
			assert.fail(
				"could not find the API headings (### `Fiber.<name>`) in README.md",
			);
		}
		const described = new Set(
			testSources.flatMap((source) =>
				[...source.matchAll(/\bdescribe\(\s*["'`]Fiber\.(\w+)["'`]/g)].map(
					(m) => m[1],
				),
			),
		);
		const missing = names
			.filter((name) => !described.has(name))
			.map(
				(name) =>
					`Fiber.${name}: no describe("Fiber.${name}", ...) in test/*.test.mjs`,
			);

		assert.deepEqual(missing, [], `\n${missing.join("\n")}`);
	});
});
