// require() of a module that another fiber or the root is still evaluating: Node caches a module
// before evaluating it, so a second require() returns its partial exports, as for a circular
// require (Node warns only for some of them). Within one fiber that is a real circular require
// and stays allowed. Across fibers it happens when the loading fiber gives up control in the
// middle: it waits in the module's top level (Fiber.await), or starts or resumes another fiber
// there (Fiber.run, a promise reaction).
//
// Module.prototype.load (Module._load calls it for every require() that evaluates a module:
// CommonJS, require(esm), JSON, addons; Node 24 and 26) records the module on the loading
// fiber's own list. Whenever a fiber or the root gives up control with modules on its list, they
// are "away" until it gets control back, and Module._load refuses to return one. Module._load
// only resolves the filename while a module is away, which is rare.

import Module from "node:module";
import { codedError } from "../errors.ts";

/** Modules that the current fiber (or the root) is evaluating, innermost last. */
let loading: string[] = [];

/** Modules whose loading fiber has given up control, and how often. */
const away = new Map<string, number>();

function markAway(filenames: string[], delta: 1 | -1): void {
	for (const filename of filenames) {
		const count = (away.get(filename) ?? 0) + delta;

		if (count === 0) {
			away.delete(filename);
		} else {
			away.set(filename, count);
		}
	}
}

/**
 * The current fiber (or the root) gives up control, by suspending or by handing it to another
 * fiber: the modules it is evaluating are away, and the fiber that gets control starts with an
 * empty list (a resumed one then restores its own). Returns the function that restores ours when
 * control comes back.
 */
export function handOff(): () => void {
	const saved = loading;

	loading = [];

	if (saved.length !== 0) {
		markAway(saved, 1);
	}

	return () => {
		loading = saved;

		if (saved.length !== 0) {
			markAway(saved, -1);
		}
	};
}

const requireInProgressError = (filename: string): Error =>
	codedError(
		new Error(
			`require() of ${filename}, which another fiber (or the root) is still evaluating: it ` +
				"would get the module's partial exports. The fiber that loads it waits in its top " +
				"level (Fiber.await) or started this fiber from there. Require it before the fibers " +
				"that use it start, or wait for the other fiber (Fiber.await its Fiber.run promise).",
		),
		"ERR_FIBER_REQUIRE_IN_PROGRESS",
	);

/**
 * The node: module named by a stack frame's location (its last parenthesised group, as in
 * "fn (node:internal/...)" or "fn (node:diagnostics_channel:...)"), by a frame that is only a
 * location ("at node:internal/..."), or by the origin of code passed to eval ("eval at fn
 * (node:...)"). Undefined for other frames.
 */
const NODE_LOCATION =
	/\(node:([^():]+)[^()]*\)$|^\s+at (?:async )?node:([^():\s]+)|\(eval at [^()]* \(node:([^():]+)/;

function nodeModuleOf(line: string): string | undefined {
	const match = NODE_LOCATION.exec(line);
	return match?.[1] ?? match?.[2] ?? match?.[3];
}

/** Node's own code: internal modules, and built-ins (not a vm script named "node:..."). */
function isNodeFrame(line: string): boolean {
	const name = nodeModuleOf(line);
	return (
		name !== undefined &&
		(name.startsWith("internal/") || Module.isBuiltin(`node:${name}`))
	);
}

function isInternalFrame(line: string): boolean {
	return nodeModuleOf(line)?.startsWith("internal/") ?? false;
}

/**
 * The stack of an error thrown in Module._load, starting at the code that called require(): the
 * require function is a closure per module, so drop Node's frames above it instead: internal
 * modules, and built-ins such as node:diagnostics_channel, through which Node 24 traces module
 * loads. If every captured frame is Node's (require called by a built-in, such as an
 * EventEmitter listener, within Error.stackTraceLimit), only the internal ones are dropped.
 */
function fromRequireCaller(error: Error): Error {
	Error.captureStackTrace(error, moduleInternals._load);
	const lines = String(error.stack).split("\n");
	const firstFrame = lines.findIndex((line) => line.startsWith("    at "));
	const skip = (isOurs: (line: string) => boolean): number => {
		let frame = firstFrame;
		while (frame >= 0 && frame < lines.length && isOurs(lines[frame] ?? "")) {
			frame++;
		}
		return frame;
	};
	let userFrame = skip(isNodeFrame);

	if (userFrame >= lines.length) {
		userFrame = skip(isInternalFrame);
	}

	if (firstFrame >= 0 && userFrame < lines.length) {
		lines.splice(firstFrame, userFrame - firstFrame);
		error.stack = lines.join("\n");
	}

	return error;
}

type ModuleInternals = {
	prototype: { load: (filename: string) => unknown };
	_load: (request: string, parent: unknown, isMain: boolean) => unknown;
	_resolveFilename: (
		request: string,
		parent: unknown,
		isMain: boolean,
	) => string;
};

const moduleInternals = Module as unknown as ModuleInternals;
const originalLoad = moduleInternals.prototype.load;
const originalModuleLoad = moduleInternals._load;

if (
	typeof originalLoad === "function" &&
	typeof originalModuleLoad === "function"
) {
	moduleInternals.prototype.load = function load(filename) {
		const list = loading;

		list.push(filename);

		try {
			return Reflect.apply(originalLoad, this, [filename]);
		} finally {
			list.pop();
		}
	};

	moduleInternals._load = function _load(request, parent, isMain) {
		if (away.size !== 0) {
			let filename: string | undefined;

			try {
				filename = moduleInternals._resolveFilename(request, parent, isMain);
			} catch {
				// Not found: the original reports it.
			}

			if (filename !== undefined && away.has(filename)) {
				throw fromRequireCaller(requireInProgressError(filename));
			}
		}

		return Reflect.apply(originalModuleLoad, this, [request, parent, isMain]);
	};
}
