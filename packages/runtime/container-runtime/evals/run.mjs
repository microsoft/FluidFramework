/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * This is a thin wrapper that invokes Vally consistently and safely
 * It creates a fresh sparse clone per trial, which excludes the rubric to discourage cheating.
 * It logs the tool version and source commit, forward options, and propagate failures for pipeline callers.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [command, ...args] = process.argv.slice(2);
if (!["eval", "lint"].includes(command)) {
	throw new Error("Expected eval or lint.");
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

const result = spawnSync(
	process.execPath,
	[
		resolve(dirname(manifestPath), manifest.bin.vally),
		command,
		...args,
		"--eval-spec",
		resolve(evalDirectory, "gc-auto-recovery", "eval.yaml"),
		"--param",
		`SOURCE_REPO=${pathToFileURL(repository).href}`,
		"--param",
		`SOURCE_REF=${commit}`,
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
