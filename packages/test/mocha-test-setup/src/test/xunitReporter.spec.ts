/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

// eslint-disable-next-line import-x/no-internal-modules -- `Mocha.Suite`/`Mocha.Test` are only reachable via the package's default export; there is no separate named-export entrypoint for them.
import Mocha from "mocha";
import { parseStringPromise } from "xml2js";

import { findRepoRoot, FluidXunitReporter } from "../xunitReporter.js";

interface JUnitReportXml {
	testsuite?: JUnitTestSuiteXml;
}

interface JUnitTestSuiteXml {
	testcase?: JUnitTestCaseXml[];
}

interface JUnitTestCaseXml {
	$: {
		classname: string;
		name: string;
	};
	failure?: unknown[];
	skipped?: unknown[];
}

/**
 * `mocha-multi-reporters` loads this package's reporter via a plain CommonJS `require()` of the package
 * export subpath, not via the ESM import used above. Loading the exact production specifier here ensures
 * both the package's conditional export mapping and its CommonJS wrapper are exercised by these tests.
 */
const requireFromHere = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- the `.cjs` wrapper has no type declarations of its own; it re-exports `FluidXunitReporter` as its module.exports default.
const FluidXunitReporterViaCjsWrapper: typeof FluidXunitReporter = requireFromHere(
	"@fluid-internal/mocha-test-setup/xunit-reporter",
);

async function parseJUnitReport(reportXml: string): Promise<JUnitTestSuiteXml> {
	const report = (await parseStringPromise(reportXml)) as JUnitReportXml;
	assert.ok(report.testsuite);
	return report.testsuite;
}

/**
 * Runs mocha, with the given reporter, against a small suite of tests defined in on-disk fixture
 * files, and returns the JUnit report it writes plus the fixture files' paths.
 *
 * @remarks
 * The fixture files are deliberately written to a temp directory outside the repo's own `lib/test` output
 * (rather than alongside this spec file), so they aren't themselves picked up as tests by this package's
 * own top-level mocha run.
 *
 * Two of the fixture tests share a leaf `it()` title across different `describe` blocks/files -
 * the exact collision pattern {@link FluidXunitReporter} exists to disambiguate (see its doc comment).
 */
async function runFixtureSuite(reporter: typeof FluidXunitReporter): Promise<{
	reportXml: string;
	fixtureDir: string;
	fileA: string;
	fileB: string;
}> {
	const fixtureDir = mkdtempSync(path.join(tmpdir(), "fluid-xunit-reporter-test-"));
	const fileA = path.join(fixtureDir, "suiteA.fixture.cjs");
	const fileB = path.join(fixtureDir, "suiteB.fixture.cjs");

	writeFileSync(
		fileA,
		`describe("suite A", function () {
			it("does the thing", function () {});
		});
		`,
	);
	writeFileSync(
		fileB,
		`describe("suite B", function () {
			it("does the thing", function () {});
			it("is skipped", function () {
				this.skip();
			});
			it("fails", function () {
				throw new Error("boom");
			});
		});
		`,
	);

	const outputFile = path.join(fixtureDir, "junit-report.xml");
	const mocha = new Mocha({
		reporter: reporter as unknown as string,
		reporterOptions: { output: outputFile, suiteName: "fixture-suite" },
	});
	mocha.addFile(fileA);
	mocha.addFile(fileB);
	await mocha.loadFilesAsync();

	await new Promise<void>((resolve) => {
		mocha.run(() => resolve());
	});

	const reportXml = readFileSync(outputFile, "utf8");
	return { reportXml, fixtureDir, fileA, fileB };
}

/**
 * Runs the shared fixture-suite assertions against the given reporter (either imported directly as ESM,
 * or loaded via the CommonJS wrapper `mocha-multi-reporters` actually uses at runtime).
 */
function describeFixtureSuiteBehavior(reporter: typeof FluidXunitReporter): void {
	it("removes XML-invalid characters from failure diagnostics without changing the error", async () => {
		const fixtureDir = mkdtempSync(path.join(tmpdir(), "fluid-xunit-reporter-test-"));
		const outputFile = path.join(fixtureDir, "junit-report.xml");
		const invalidCodePoints = [
			0x00, 0x01, 0x08, 0x0b, 0x0c, 0x0e, 0x1b, 0x1f, 0xd800, 0xdfff, 0xfffe, 0xffff,
		];
		const invalidCharacters = invalidCodePoints
			.map((codePoint) => String.fromCodePoint(codePoint))
			.join(" ");
		const diagnostic =
			"details: <&\"'> &#x1B; &#0; \t\n\u03BB\u{1F600}\uD7FF\uE000\uFFFD\u{10000}\u{10FFFF}";
		const message = `\u001B[31mboom\u001B[0m ${invalidCharacters}\n${diagnostic}`;
		const stack = `Error: ${message}\r\n\tat \u001B[4mfixture\u001B[24m`;
		const error = new Error(message);
		error.stack = stack;

		try {
			const mocha = new Mocha({
				reporter: reporter as unknown as string,
				reporterOptions: { output: outputFile, suiteName: "fixture-suite" },
			});
			const suite = Mocha.Suite.create(mocha.suite, "failure diagnostics");
			suite.addTest(
				new Mocha.Test("retains the failure", () => {
					throw error;
				}),
			);
			await new Promise<void>((resolve) => {
				mocha.run(() => resolve());
			});

			const reportXml = readFileSync(outputFile, "utf8");
			const testSuite = await parseJUnitReport(reportXml);
			assert.equal(testSuite.testcase?.length, 1);
			const failure = testSuite.testcase?.[0]?.failure?.[0];
			assert.ok(typeof failure === "string");
			const failureCharacters = new Set(failure);
			for (const codePoint of invalidCodePoints) {
				assert.equal(
					failureCharacters.has(String.fromCodePoint(codePoint)),
					false,
					`Failure diagnostics contain XML-invalid code point '${codePoint}'`,
				);
			}
			assert.ok(failure.includes("boom"));
			assert.ok(failure.includes(diagnostic));
			assert.ok(failure.includes("\tat"));
			assert.ok(failure.includes("fixture"));
			assert.ok(reportXml.includes("\r"));
			assert.equal(error.message, message);
			assert.equal(error.stack, stack);
		} finally {
			rmSync(fixtureDir, { recursive: true, force: true });
		}
	});

	describe("with tests loaded from files", () => {
		let reportXml: string;
		let fixtureDir: string;
		let fileA: string;
		let fileB: string;
		let testCases: JUnitTestCaseXml[];

		before(async () => {
			({ reportXml, fixtureDir, fileA, fileB } = await runFixtureSuite(reporter));
			const testSuite = await parseJUnitReport(reportXml);
			testCases = testSuite.testcase ?? [];
		});

		after(() => {
			rmSync(fixtureDir, { recursive: true, force: true });
		});

		it("produces a well-formed, non-truncated report with the expected test cases", () => {
			// This is a regression test for a real incident: an earlier, buggy version of this
			// reporter's `test()` override crashed inside a mocha-internal event handler (because
			// `test.parent.isPending` was undefined on a bare wrapper object used to override
			// `classname`), which silently truncated the output file mid-write - with no visible
			// error and a misleading exit code of 0. Asserting the file is well-formed guards
			// against that class of bug recurring.
			assert.equal(testCases.length, 4);
		});

		it("sets each <testcase>'s name to its fully qualified title, disambiguating same-named tests", () => {
			const names = testCases.map((testCase) => testCase.$.name);
			assert.deepEqual(
				[...names].sort(),
				[
					"suite A does the thing",
					"suite B does the thing",
					"suite B is skipped",
					"suite B fails",
				].sort(),
			);
		});

		it("sets each <testcase>'s classname to its spec file's path, relative to the repo root", () => {
			const repoRoot = findRepoRoot(process.cwd());
			const expectedClassnameA = path.relative(repoRoot, fileA);
			const expectedClassnameB = path.relative(repoRoot, fileB);

			const classnames = testCases.map((testCase) => testCase.$.classname);
			assert.ok(classnames.length > 0);
			for (const classname of classnames) {
				assert.ok(
					classname === expectedClassnameA || classname === expectedClassnameB,
					`unexpected classname: ${classname}`,
				);
			}
		});

		it("still records failed and skipped tests, matching xunit's default behavior", () => {
			assert.ok(testCases.some((testCase) => testCase.failure !== undefined));
			assert.ok(testCases.some((testCase) => testCase.skipped !== undefined));
		});
	});

	it("falls back to the fully qualified title as the classname when the test has no file", async () => {
		const fixtureDir = mkdtempSync(path.join(tmpdir(), "fluid-xunit-reporter-test-"));
		const outputFile = path.join(fixtureDir, "junit-report.xml");
		try {
			const mocha = new Mocha({
				reporter: reporter as unknown as string,
				reporterOptions: { output: outputFile, suiteName: "fixture-suite" },
			});
			// Built directly via mocha's own `Suite`/`Test` classes (rather than loaded from a file),
			// so `test.file` is never set - exercising the fallback branch in `FluidXunitReporter`.
			const suite = Mocha.Suite.create(mocha.suite, "suite with no file");
			suite.addTest(new Mocha.Test("does something", () => {}));

			await new Promise<void>((resolve) => {
				mocha.run(() => resolve());
			});

			const reportXml = readFileSync(outputFile, "utf8");
			const testSuite = await parseJUnitReport(reportXml);
			assert.equal(testSuite.testcase?.[0]?.$.classname, "suite with no file does something");
		} finally {
			rmSync(fixtureDir, { recursive: true, force: true });
		}
	});
}

describe("FluidXunitReporter", () => {
	describeFixtureSuiteBehavior(FluidXunitReporter);
});

describe("FluidXunitReporter, loaded via the CommonJS wrapper (as mocha-multi-reporters does)", () => {
	it("is the same class exported by the ESM module", () => {
		assert.equal(FluidXunitReporterViaCjsWrapper, FluidXunitReporter);
	});

	describeFixtureSuiteBehavior(FluidXunitReporterViaCjsWrapper);
});
