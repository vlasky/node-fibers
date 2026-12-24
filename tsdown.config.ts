import { utimesSync } from "node:fs";
import { defineConfig } from "tsdown";

export default defineConfig({
	entry: ["src/index.ts"],
	format: "cjs",
	platform: "node",
	target: "node24",
	outDir: "dist",
	clean: true,
	dts: true,
	fixedExtension: true,
	outputOptions: { comments: false },
	copy: { from: "src/index.esm.js", rename: "index.js" },
	// The copy keeps src/index.esm.js's modification time where the OS preserves it (Windows),
	// and test/helpers.mjs would then take dist/ for older than src/.
	onSuccess() {
		const now = new Date();
		utimesSync("dist/index.js", now, now);
	},
});
