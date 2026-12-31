/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, it } from "mocha";

// Test the checked-in scripts with pnpm stubbed out; no dependencies are installed or downloaded.
// Assertions cover command arguments, registry-specific release ages, and failure propagation.
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const installScript = readFileSync(
	path.join(repoRoot, "scripts/install-no-frozen.cjs"),
	"utf8",
);
const publicRegistry =
	"https://pkgs.dev.azure.com/fluidframework/public/_packaging/publicPackages/npm/registry/";

/**
 * Runs `install-no-frozen.cjs` with simulated subprocess results.
 *
 * @remarks
 * An isolated context records `spawnSync` calls instead of launching pnpm.
 * The fake `process.exit` records the exit code and throws an error to stop the script without ending the test runner.
 *
 * @param pnpm - A synthetic `npm_execpath` value; no executable needs to exist at this path.
 */
function runInstall(
	pnpm: string,
	args: string[] = [],
	registry = publicRegistry,
	configStatus = 0,
	installStatus = 0,
): { calls: { command: string; args: string[] }[]; status: number | undefined } {
	const calls: { command: string; args: string[] }[] = [];
	let status: number | undefined;
	const exit = new Error("script exited");
	try {
		runInNewContext(installScript, {
			require: (name: string) => {
				assert.equal(name, "node:child_process");
				return {
					spawnSync: (command: string, commandArgs: string[]) => {
						calls.push({ command, args: Array.from(commandArgs) });
						const subcommand = commandArgs.find(
							(arg) => arg === "config" || arg === "install",
						);
						switch (subcommand) {
							case "config":
								return { status: configStatus, stdout: `${registry}\n` };
							case "install":
								return { status: installStatus };
							default:
								assert.fail(`Unexpected pnpm arguments: ${commandArgs.join(" ")}`);
						}
					},
				};
			},
			process: {
				env: { npm_execpath: pnpm },
				execPath: process.execPath,
				argv: [process.execPath, "install-no-frozen.cjs", ...args],
				exit: (code: number) => {
					status = code;
					throw exit;
				},
			},
			console,
			URL,
		});
	} catch (error) {
		if (error !== exit) {
			throw error;
		}
	}
	return { calls, status };
}

describe("install-no-frozen", () => {
	// Use synthetic Unix- and Windows-style paths with spaces to check they reach spawnSync unchanged.
	// This tests command construction, not actual cross-platform process launching.
	for (const pnpm of ["/tools with spaces/pnpm", "C:\\Program Files\\pnpm\\pnpm.exe"]) {
		it(`executes the native binary directly: ${pnpm}`, () => {
			const { calls, status } = runInstall(pnpm, ["--lockfile-only"]);
			assert.deepEqual(calls, [
				{ command: pnpm, args: ["config", "get", "registry"] },
				{
					command: pnpm,
					args: [
						"install",
						"--no-frozen-lockfile",
						"--lockfile-only",
						"--config.minimum-release-age=0",
					],
				},
			]);
			assert.equal(status, 0);
		});
	}

	it("forwards registry overrides and preserves the npmjs age policy", () => {
		const { calls, status } = runInstall(
			"/tools/pnpm",
			["--registry=https://registry.npmjs.org/", "--offline"],
			"https://registry.npmjs.org/",
		);
		assert.deepEqual(calls, [
			{
				command: "/tools/pnpm",
				args: ["config", "get", "registry", "--config.registry=https://registry.npmjs.org/"],
			},
			{
				command: "/tools/pnpm",
				args: [
					"install",
					"--no-frozen-lockfile",
					"--registry=https://registry.npmjs.org/",
					"--offline",
					"--config.minimum-release-age=10080",
				],
			},
		]);
		assert.equal(status, 0);
	});

	it("stops and propagates a failed registry lookup", () => {
		const { calls, status } = runInstall("/tools/pnpm", [], publicRegistry, 17);
		assert.equal(status, 17);
		assert.equal(calls.length, 1);
	});

	it("propagates the install exit code", () => {
		const { status } = runInstall("/tools/pnpm", [], publicRegistry, 0, 23);
		assert.equal(status, 23);
	});
});

// TODO: Delete this compatibility suite once all workspaces use native pnpm 12.0.0+.
describe("pre-12.0.0 compat: install-no-frozen", () => {
	for (const extension of ["cjs", "mjs", "js"]) {
		it(`runs a JavaScript entry point through Node.js: ${extension}`, () => {
			const pnpm = `/tools with spaces/pnpm.${extension}`;
			const { calls, status } = runInstall(pnpm);
			assert.deepEqual(calls[0], {
				command: process.execPath,
				args: [pnpm, "config", "get", "registry"],
			});
			assert.deepEqual(calls[1], {
				command: process.execPath,
				args: [pnpm, "install", "--no-frozen-lockfile", "--config.minimum-release-age=0"],
			});
			assert.equal(status, 0);
		});
	}
});

// TODO: Delete this compatibility suite once all workspaces use pnpm 12.11.1+.
describe("pre-12.11.1 compat: all-platform dependency fetching", () => {
	// The pipeline uses Bash; skip these tests on Windows.
	const itOnPosix = process.platform === "win32" ? it.skip : it;
	const installTemplate = readFileSync(
		path.join(repoRoot, "tools/pipelines/templates/include-install.yml"),
		"utf8",
	);
	const command = installTemplate.match(/pnpm_version=.*?\n\s*fi\b/s)?.[0];
	assert.ok(command, "Could not find the all-platform fetch command.");
	const fetchCommand = command.replace(
		"$(Pipeline.Workspace)/$(FluidFrameworkDirectory)/scripts/check-pnpm-fetch.cjs",
		path.join(repoRoot, "scripts/check-pnpm-fetch.cjs"),
	);

	/**
	 * Runs the pipeline's version gate with simulated pnpm output.
	 *
	 * @remarks
	 * The legacy path still runs the real completeness checker, so missing download events cause failure.
	 *
	 * @param body - Bash statements that simulate the selected pnpm install or fetch command.
	 */
	async function runFetch(
		pnpmVersion: string,
		body: string,
	): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		const { default: execa } = await import("execa");
		return execa(
			"bash",
			[
				"-c",
				`set -eu -o pipefail
pnpm() {
  if [[ "$1" == "--version" ]]; then
    printf '%s\\n' '${pnpmVersion}'
  else
    ${body}
  fi
}
${fetchCommand}`,
			],
			{ reject: false, env: { temp_dir: "/unused" } },
		);
	}

	for (const version of ["11.27.0", "12.11.0"]) {
		for (const stream of ["stdout", "stderr"]) {
			for (const complete of [true, false]) {
				itOnPosix(
					`checks pnpm ${version} ${stream} events when a fetch ${complete ? "succeeds" : "is incomplete"}`,
					async () => {
						const events = [
							{ name: "pnpm:progress", status: "resolved", packageId: "example@1.0.0" },
							...(complete
								? [
										{
											name: "pnpm:progress",
											status: stream === "stdout" ? "fetched" : "found_in_store",
											packageId: "example@1.0.0",
										},
									]
								: []),
						]
							.map((event) => JSON.stringify(event))
							.join("\n");
						const result = await runFetch(
							version,
							`[[ "$1" == "fetch" ]] || return 97
printf '%s\\n' '${events}' ${stream === "stderr" ? ">&2" : ""}`,
						);
						assert.equal(result.exitCode, complete ? 0 : 1, result.stderr);
						if (!complete) {
							assert.match(result.stderr, /Dependencies could not be fetched: example@1.0.0/);
						}
					},
				);
			}
		}
	}

	for (const [version, expectedCommand] of [
		["12.10.0", "fetch"],
		["12.11.1-rc.0", "fetch"],
		["12.11.1", "install"],
		["12.11.1+build.1", "install"],
		["12.12.0", "install"],
		["12.31.0", "install"],
		["13.0.0", "install"],
	] as const) {
		itOnPosix(`selects ${expectedCommand} for pnpm ${version}`, async () => {
			const result = await runFetch(version, 'printf "%s\\n" "$1"');
			assert.equal(result.exitCode, 0, result.stderr);
			assert.equal(result.stdout, expectedCommand);
		});
	}
});
