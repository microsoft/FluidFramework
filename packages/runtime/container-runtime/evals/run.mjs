/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [command, ...args] = process.argv.slice(2);
if (!["eval", "lint", "oracle"].includes(command)) {
	throw new Error("Expected eval, lint, or oracle.");
}
if (args.some((arg) => arg === "--in-place" || arg.startsWith("--in-place="))) {
	throw new Error("--in-place bypasses the source-only eval environment.");
}

const evalDirectory = dirname(fileURLToPath(import.meta.url));
const repository = execFileSync("git", ["rev-parse", "--show-toplevel"], {
	cwd: evalDirectory,
	encoding: "utf8",
}).trim();
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
	cwd: repository,
	encoding: "utf8",
}).trim();
const require = createRequire(import.meta.url);
const manifestPath = require.resolve("@microsoft/vally-cli/package.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
console.error(`Vally ${manifest.version}; source commit ${commit}`);

// Vally 0.21.0 oracle does not accept --param. Materialize the same source settings for every command.
// The spec is self-contained: it must not reference files relative to its original directory.
const spec = readFileSync(resolve(evalDirectory, "gc-auto-recovery", "eval.yaml"), "utf8")
	.replaceAll("${SOURCE_REPO}", pathToFileURL(repository).href)
	.replaceAll("${SOURCE_REF}", commit);
const temporaryDirectory = mkdtempSync(resolve(tmpdir(), "fluid-gc-eval-"));
try {
	const specPath = resolve(temporaryDirectory, "eval.yaml");
	writeFileSync(specPath, spec);
	const result = spawnSync(
		process.execPath,
		[
			resolve(dirname(manifestPath), manifest.bin.vally),
			command,
			...args,
			"--eval-spec",
			specPath,
		],
		{ stdio: "inherit" },
	);
	if (result.error !== undefined) {
		throw result.error;
	}
	if (result.signal !== null) {
		throw new Error(`Vally terminated with signal ${result.signal}.`);
	}
	process.exitCode = result.status ?? 1;
} finally {
	rmSync(temporaryDirectory, { recursive: true });
}
