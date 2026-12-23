/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import childProcess from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
	type CollectedData,
	ValueType,
	parseReport,
	type ReportArray,
	isSuiteNode,
	isResultError,
} from "../../reportTypes.js";
import { benchmarkIt } from "../../mocha/index.js";
import { argv } from "node:process";
import { visitSuitesArray } from "../../reporterUtilities.js";
import { isChildProcess } from "../../Configuration.js";

const sampleResult: CollectedData = [
	{
		name: "duration",
		value: 1,
		units: "ms",
		type: ValueType.SmallerIsBetter,
		significance: "Primary",
	},
];

const perfModeArgs = ["--perfMode", "--reporter", "./dist/mocha/Reporter.js"];

describe("mocha integration", () => {
	function integrationTest(
		testArgs: string[],
		shouldFail: boolean,
		options?: {
			testName?: string;
			env?: NodeJS.ProcessEnv;
		},
	): { stdout: string; stderr: string } {
		// Disable colors with "--no-color" does not seem to work on CI (perhaps due to an environment variable),
		// but enabling colors does seem to work locally, so we enable colors to get consistent results for these tests.
		const fgrepArgs = options?.testName === undefined ? [] : ["--fgrep", options.testName];
		const args = [...testArgs, ...fgrepArgs, "--color"];
		const result = childProcess.spawnSync(
			process.execPath,
			// eslint-disable-next-line unicorn/prefer-module -- Resolve Mocha's CLI from this CommonJS test module.
			[require.resolve("mocha/bin/mocha.js"), ...args],
			{
				encoding: "utf8",
				env: { ...process.env, ...options?.env },
			},
		);
		assert.ifError(result.error);
		assert.equal(result.status, shouldFail ? 1 : 0);
		return { stdout: result.stdout, stderr: result.stderr };
	}

	it("correctness", () => {
		const { stdout } = integrationTest([], false, { testName: "mocha-integration-inner" });
		assert.match(stdout, /[✔√].*@Benchmark @Measurement mocha-integration-inner/);
		assert.match(stdout, / 1 passing/);
	});

	it("correctness with error", () => {
		const { stdout } = integrationTest(["--integrationFail"], true, {
			testName: "mocha-integration-inner",
		});
		assert.match(stdout, / 0 passing/);
	});
	for (const parentProcess of [false, true]) {
		describe(parentProcess ? "with parent process" : "without parent process", () => {
			const args = [...perfModeArgs, ...(parentProcess ? ["--parentProcess"] : [])];
			it("perf", () => {
				const { stdout } = integrationTest(args, false, {
					testName: "mocha-integration-inner",
				});
				// From suite table:
				assert.match(stdout, /✔.+mocha-integration-inner.+1\.000 ms/);
				// From summary table:
				assert.match(stdout, /✔.+mocha integration.+1 out of 1 /);
			});

			it("perf with error", () => {
				const { stdout, stderr } = integrationTest([...args, "--integrationFail"], true, {
					testName: "mocha-integration-inner",
					// FLUID_TEST_VERBOSE prevents @fluid-internal/mocha-test-setup from suppressing
					// console.error during test execution, so the error output reaches stderr.
					env: { FLUID_TEST_VERBOSE: "1" },
				});
				// From suite table:
				assert.match(stdout, /×.+mocha-integration-inner.+Example Error/);
				// From summary table:
				assert.match(stdout, /×.+mocha integration.+0 out of 1/);

				// From stderr:
				assert.match(
					stderr,
					/mocha integration \/ @Benchmark @Measurement mocha-integration-inner" failed:/,
				);
				assert.match(stderr, /Example Error/);
			});
		});
	}

	for (const hookName of ["before", "beforeEach", "afterEach", "after"] as const) {
		for (const mode of ["serial", "parallel", "parentProcess"] as const) {
			it(`reports ${hookName} hook failures in ${mode} mode`, function () {
				if (mode === "parentProcess") {
					this.timeout(10_000);
				}
				const directory = mkdtempSync(path.join(tmpdir(), "benchmark-hook-"));
				try {
					const reportFile = path.join(directory, "report.json");
					const { stdout, stderr } = integrationTest(
						[
							...perfModeArgs,
							...(mode === "parallel" ? ["--parallel", "--jobs", "2"] : []),
							...(mode === "parentProcess" ? ["--parentProcess"] : []),
							"--reporterOptions",
							`reportFile=${reportFile}`,
						],
						true,
						{
							testName: `${hookName}-hook-integration-inner`,
							env: {
								FLUID_TEST_VERBOSE: "1",
								FLUID_TEST_PERF_MODE: "1",
								BENCHMARK_INTEGRATION_HOOK: hookName,
							},
						},
					);
					assert.match(stdout + stderr, /hook: failing hook.*failed:/);
					assert.match(stdout + stderr, /Example Hook Error/);
					if (mode !== "parentProcess") {
						assert.match(stdout, /hook: failing hook.*Example Hook Error/);
					}
					const count =
						mode === "parentProcess" ||
						hookName === "before" ||
						hookName === "beforeEach"
							? "0 out of 1"
							: "1 out of 2";
					assert.match(stdout, new RegExp(`Total +${count}`));

					const report = parseReport(readFileSync(reportFile, "utf8")) as ReportArray;
					const errors: string[] = [];
					visitSuitesArray({ content: report }, ({ content }) => {
						for (const entry of content) {
							if (!isSuiteNode(entry) && isResultError(entry.data)) {
								if (mode === "parentProcess") {
									assert.match(entry.benchmarkName, /hook benchmark/);
									assert.match(
										entry.data.error,
										/^Child process logged errors:\nHook /,
									);
									assert.match(entry.data.error, /hook: failing hook/);
									assert.match(entry.data.error, /Example Hook Error/);
								} else {
									assert.match(entry.benchmarkName, /hook: failing hook/);
								}
								errors.push(entry.data.error);
							}
						}
					});
					if (mode === "parentProcess") {
						assert.equal(errors.length, 1);
					} else {
						assert.deepEqual(errors, ["Example Hook Error"]);
					}
				} finally {
					rmSync(directory, { recursive: true, force: true });
				}
			});
		}

		if (process.env.BENCHMARK_INTEGRATION_HOOK === hookName) {
			describe(`${hookName}-hook-integration-inner`, () => {
				const hook = { before, beforeEach, afterEach, after }[hookName];
				hook("failing hook", () => {
					// Isolate parent-process failures to the child to verify error propagation.
					if (!argv.includes("--parentProcess") || isChildProcess) {
						throw new Error("Example Hook Error");
					}
				});
				benchmarkIt({
					title: "hook benchmark",
					run: (): CollectedData => sampleResult,
				});
			});
		}
	}

	// Test run by integration tests above to validate reporting and such.
	benchmarkIt({
		title: "mocha-integration-inner",
		run: (): CollectedData => {
			if (argv.includes("--integrationFail")) {
				throw new Error("Example Error");
			}
			return sampleResult;
		},
	});

	it("timeout message", () => {
		// Run the timeout inner test (registered only when --integrationTimeout is passed)
		// with a 1ms mocha timeout so it always times out before emitting benchmark data.
		const { stdout, stderr } = integrationTest(
			[
				...perfModeArgs,
				"--integrationTimeout",
				// Without --exit, the 60s sleep in the inner test keeps the subprocess alive long after
				// the mocha timeout fires, hanging this test for a full minute.
				"--exit",
			],
			true,
			{
				testName: "timeout-integration-inner",
				// FLUID_TEST_VERBOSE prevents @fluid-internal/mocha-test-setup from suppressing
				// console.error during test execution, so the timeout error reaches stderr.
				env: { FLUID_TEST_VERBOSE: "1" },
			},
		);

		// The table in stdout and the message in stderr should both have the test name and message:
		assert.match(stderr, /Timeout of 1ms exceeded/);
		assert.match(stdout, /Timeout of 1ms exceeded/);

		assert.match(
			stderr,
			/mocha integration \/ @Benchmark @Measurement timeout-integration-inner" failed:/,
		);
		assert.match(stdout, /mocha integration/);
		assert.match(stdout, /timeout-integration-inner/);
	});

	// Test run by the "timeout message" integration test above.
	// Only registered when --integrationTimeout is passed, to avoid running a deliberately
	// failing test during normal test runs.
	if (argv.includes("--integrationTimeout")) {
		benchmarkIt({
			title: "timeout-integration-inner",
			run: async (): Promise<CollectedData> => {
				// Sleep far longer than the 1ms timeout below so this always times out.
				await new Promise<void>((resolve) => setTimeout(resolve, 60_000));
				return sampleResult;
			},
		}).timeout(1);
	}

	it("only option restricts run to only that test", () => {
		// Run a child mocha process with --integrationOnly, which registers:
		// 1. benchmarkIt({ only: true, title: "only-integration-inner" }) — should run
		// 2. benchmarkIt({ title: "only-integration-excluded" }) — should be skipped
		// Mocha's exclusive mode (triggered by only: true) skips all non-only tests.
		const { stdout } = integrationTest(["--integrationOnly", "--no-forbid-only"], false);
		assert.match(stdout, /[✔√].*@Benchmark @Measurement only-integration-inner/);
		assert.match(stdout, / 1 passing/);
		// The excluded test must not have run (running it throws, which would fail the suite).
		// But validate it is not in the output anyway:
		assert.doesNotMatch(stdout, /only-integration-excluded/);
	});

	// Tests used by the "only option" integration test above.
	// Gated so that only: true does not put the outer test run into exclusive mode.
	if (argv.includes("--integrationOnly")) {
		benchmarkIt({
			title: "only-integration-inner",
			only: true,
			run: (): CollectedData => sampleResult,
		});
		benchmarkIt({
			title: "only-integration-excluded",
			run: (): CollectedData => {
				throw new Error("This test should not run when 'only' is used");
			},
		});
	}
});

benchmarkIt({
	title: "top level test",
	run: (): CollectedData => {
		return sampleResult;
	},
});
