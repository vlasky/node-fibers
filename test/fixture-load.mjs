// Cases for load.test.mjs. The package is imported here, after the case has set up the process.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { caseName, errorReport, report } from "./report.mjs";

async function load(url = "../dist/index.js") {
	try {
		const { Fiber } = await import(url);
		return { Fiber };
	} catch (error) {
		await report(errorReport(error));
		return {};
	}
}

switch (caseName) {
	case "second-copy": {
		// argv[3]: index.js of a copy of dist/ in a temporary directory.
		const { Fiber } = await load();
		await report({ first: typeof Fiber?.run });
		await load(pathToFileURL(process.argv[3]).href);
		break;
	}

	case "import-then-require":
	case "require-then-import": {
		// The package root: require() resolves it to dist/index.cjs (package.json "exports").
		const requirePackage = () => createRequire(import.meta.url)("..");
		try {
			let imported;
			let required;
			if (caseName === "import-then-require") {
				({ Fiber: imported } = await import("../dist/index.js"));
				({ Fiber: required } = requirePackage());
			} else {
				({ Fiber: required } = requirePackage());
				({ Fiber: imported } = await import("../dist/index.js"));
			}
			await report({
				same: imported === required,
				value: await imported.run(() => imported.await(Promise.resolve(42))),
			});
		} catch (error) {
			await report(errorReport(error));
		}
		break;
	}

	case "not-built": {
		// argv[3]: index.js of a copy of dist/ with no prebuilds/ or build/ beside it.
		await load(pathToFileURL(process.argv[3]).href);
		break;
	}

	case "platform": {
		Object.defineProperty(process, "platform", { value: "freebsd" });
		await load();
		break;
	}

	case "stripped-node": {
		// Run with a copy of node whose symbol table was stripped.
		await load();
		break;
	}

	case "tls-layout": {
		const { Fiber } = await load();
		if (Fiber) {
			await report({ layout: Fiber._tlsLayout() });
		}
		break;
	}

	default:
		throw new Error(`unknown case ${caseName}`);
}
