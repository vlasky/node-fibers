// npm install hook: use a prebuilt binary for this platform and Node ABI if
// the package ships one, otherwise compile from source with node-gyp. On a
// platform that fibers does not support it builds nothing and succeeds: an app
// that also runs there (on a developer's Mac, for example) has to be able to
// install its dependencies. Importing the package there throws
// ERR_FIBER_UNSUPPORTED_PLATFORM.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const supported = ["linux-x64", "darwin-arm64"];
const target = `${process.platform}-${process.arch}`;

if (!supported.includes(target)) {
	console.log(
		`fibers: ${target} is not supported (only ${supported.join(" and ")}); nothing was built, and importing the package will throw`,
	);
	process.exit(0);
}

const prebuilt = path.join(
	root,
	"prebuilds",
	target,
	`node-${process.versions.modules}`,
	"fibers.node",
);

if (fs.existsSync(prebuilt)) {
	process.exit(0);
}

console.log(
	`fibers: no prebuilt binary for ${target}, Node ${process.version} (ABI ${process.versions.modules}); building from source`,
);

const gyp = process.env.npm_config_node_gyp;
const result = gyp
	? spawnSync(process.execPath, [gyp, "rebuild"], {
			cwd: root,
			stdio: "inherit",
		})
	: spawnSync("npx", ["node-gyp", "rebuild"], {
			cwd: root,
			stdio: "inherit",
			shell: process.platform === "win32",
		});

process.exit(result.status ?? 1);
