// pnpm run test:stress: the suite once per GC/JIT stress setting, stopping at the first that
// fails. CI runs it on v* tags. The settings reach child processes too: runChild() in
// test/helpers.mjs adds FIBERS_TEST_STRESS_FLAGS to every fixture's flags.

import { spawnSync } from "node:child_process";

const settings = [
	// A scavenge (minor GC) every 50 allocations: moves young objects while fibers are suspended.
	"--stress-scavenge=50",
	// Deoptimise every 13th optimised call: frames of suspended fibers get deoptimised.
	"--deopt-every-n-times=13",
	// Compile everything with Sparkplug at once: baseline frames on fiber stacks.
	"--always-sparkplug",
];

for (const flag of settings) {
	console.log(`\n=== test:stress ${flag}\n`);
	const result = spawnSync(
		process.execPath,
		[
			"--expose-gc",
			flag,
			"--test",
			"--test-timeout=600000",
			// FIBERS_TEST_SKIP_PATTERN: tests to skip (CI, for a known flaky test on old Node 24
			// releases).
			...(process.env.FIBERS_TEST_SKIP_PATTERN
				? ["--test-skip-pattern", process.env.FIBERS_TEST_SKIP_PATTERN]
				: []),
			"test/*.test.mjs",
		],
		{
			stdio: "inherit",
			env: { ...process.env, FIBERS_TEST_STRESS_FLAGS: flag },
		},
	);

	if (result.status !== 0) {
		console.log(`\ntest:stress: failed with ${flag}`);
		process.exit(result.status ?? 1);
	}
}
