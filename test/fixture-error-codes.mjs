// Cases for error-codes.test.mjs that need their own process.
import { readFileSync } from "node:fs";
import { caseName, errorReport, report, waitForContinue } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

const vmSize = () =>
	Number(
		/^VmSize:\s+(\d+) kB/m.exec(readFileSync("/proc/self/status", "utf8"))[1],
	) * 1024;

switch (caseName) {
	case "stack-alloc": {
		// The test limits this process's address space (prlimit --as) to its current size plus
		// 768 MiB, then lets it continue: fibers are started until Fiber.run rejects. With 512 MiB
		// stacks the pooled warm-up stack is reused, one new stack fits, and the next fails. The
		// 256 MiB left over is headroom for V8 and glibc (each new malloc arena reserves 64 MiB),
		// and is still too small for a second new stack. (With 2 MiB stacks the cap left as
		// little as 64 KiB, and V8's first minor GC could abort; with 128 MiB stacks and 64 MiB
		// of headroom, an arena could take it all before the first new stack.)
		Fiber.setStackSize(512 * 1024 * 1024);
		await Fiber.run(() => 1);
		await report({ ready: true, vmSize: vmSize() });
		await waitForContinue();

		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const running = [];
		let failure;

		function startOne() {
			return Fiber.run(() => Fiber.await(gate));
		}

		for (let i = 0; i < 10_000 && failure === undefined; i++) {
			const started = startOne();
			started.catch((error) => {
				failure = error;
			});
			await new Promise(setImmediate);
			if (failure === undefined) running.push(started);
		}

		await report({ ...errorReport(failure), startedBefore: running.length });
		release();
		await Promise.all(running);
		await report({
			afterwards: await Fiber.run(() => Fiber.await(Promise.resolve(42))),
		});
		break;
	}

	// Windows, with FIBERS_TEST_FAIL set by the test (fault injection in native/coroutine.cc).
	case "win-fail-create": {
		// create:2: the second fiber that needs a new stack fails; the next one gets it.
		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const first = Fiber.run(() => Fiber.await(gate));
		const second = await Fiber.run(() => 2).catch((error) => error);
		const third = Fiber.run(() => Fiber.await(gate));
		release(3);
		await report({
			...errorReport(second),
			first: await first,
			third: await third,
			stats: Fiber.stats(),
		});
		break;
	}

	case "win-fail-reuse": {
		// create:2 with poolSize 0: the first fiber's stack is released; reusing its coroutine
		// needs a new stack, which fails once; the coroutine stays released and the next
		// Fiber.run reuses it.
		Fiber.setPoolSize(0);
		await Fiber.run(() => 1);
		const before = Fiber.stats();
		const failed = await Fiber.run(() => 2).catch((error) => error);
		const between = Fiber.stats();
		const value = await Fiber.run(() => Fiber.await(Promise.resolve(3)));
		await report({
			...errorReport(failed),
			before,
			between,
			value,
			after: Fiber.stats(),
		});
		break;
	}

	case "win-fail-first": {
		// create:1: the thread's first fiber can't be created, so its conversion is undone; the
		// next Fiber.run converts it again.
		const before = Fiber.stats().threadIsFiber;
		const failed = await Fiber.run(() => 1).catch((error) => error);
		const afterFailure = Fiber.stats().threadIsFiber;
		const value = await Fiber.run(() => Fiber.await(Promise.resolve(2)));
		await report({
			...errorReport(failed),
			before,
			afterFailure,
			afterSuccess: Fiber.stats().threadIsFiber,
			value,
			stats: Fiber.stats(),
		});
		break;
	}

	case "win-fail-convert": {
		// convert: the thread can't become a fiber, so no fiber can start.
		const failed = await Fiber.run(() => 1).catch((error) => error);
		await report({ ...errorReport(failed), stats: Fiber.stats() });
		break;
	}

	default:
		throw new Error(`unknown case ${caseName}`);
}
