/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";
import * as fs from "fs";
import path from "path";
import { pathToFileURL } from "url";

import { parseBundleAndExportFile } from "../parseBundleAndExportFile.js";

import { _dirname } from "./dirname.cjs";
// eslint-disable-next-line import-x/no-internal-modules
import { executeResult } from "./sampleCodeLoaders/sampleCodeLoader.js";

describe("parseBundleAndExportFile", () => {
	const folderRoot = path.join(_dirname, "../../src/test");
	const outputFolder = path.join(folderRoot, "outputFolder");
	const outputFilePath = path.join(outputFolder, "result.txt");
	const telemetryFile = path.join(outputFolder, "telemetry.txt");
	const snapshotFolder = path.join(folderRoot, "localOdspSnapshots");
	const sampleCodeLoadersFolder = path.join(_dirname, "sampleCodeLoaders");

	beforeEach(() => {
		fs.mkdirSync(outputFolder);
		global.fetch = (async () => {
			return undefined;
		}) as any;
	});

	afterEach(() => {
		fs.rmdirSync(outputFolder, { recursive: true });
	});

	fs.readdirSync(snapshotFolder).forEach((snapshotFileName: string) => {
		describe(`Export using snapshot [${snapshotFileName}]`, () => {
			it("Output file is correct", async () => {
				const exportFileResult = await parseBundleAndExportFile(
					path.join(sampleCodeLoadersFolder, "sampleCodeLoader.js"),
					path.join(snapshotFolder, snapshotFileName),
					outputFilePath,
					telemetryFile,
				);

				assert(exportFileResult.success, "exportFile call was not successful");

				assert(fs.existsSync(outputFilePath), "result file does not exist");

				const resultFileContent = fs.readFileSync(outputFilePath, { encoding: "utf-8" });
				assert.strictEqual(resultFileContent, executeResult, "result output is not correct");
			});
		});
	});

	describe("Code loader location", () => {
		const workingDirectory = process.cwd();
		const codeLoaderUrl = pathToFileURL(
			path.join(sampleCodeLoadersFolder, "sampleCodeLoader.js"),
		).href;

		afterEach(() => {
			process.chdir(workingDirectory);
		});

		const exportWith = async (
			codeLoader: string,
		): ReturnType<typeof parseBundleAndExportFile> =>
			parseBundleAndExportFile(
				codeLoader,
				path.join(snapshotFolder, "odspSnapshot1.json"),
				outputFilePath,
				telemetryFile,
			);

		for (const [description, codeLoader, directory] of [
			["file name in the working directory", "sampleCodeLoader.js", sampleCodeLoadersFolder],
			[
				"path relative to the working directory",
				"./sampleCodeLoaders/sampleCodeLoader.js",
				_dirname,
			],
			["file: URL", codeLoaderUrl, workingDirectory],
			["FILE: URL", codeLoaderUrl.replace(/^file:/, "FILE:"), workingDirectory],
			[
				"path relative to the module",
				"./test/sampleCodeLoaders/sampleCodeLoader.js",
				workingDirectory,
			],
		] as const) {
			it(`loads from ${description}`, async () => {
				process.chdir(directory);
				const result = await exportWith(codeLoader);

				assert(result.success, "exportFile call was not successful");
				assert.strictEqual(
					fs.readFileSync(outputFilePath, { encoding: "utf-8" }),
					executeResult,
				);
			});
		}

		it("loads from path that is not a valid package name", async () => {
			// The percent sign is not valid in a package name. On Windows this path also has a backslash.
			const codeLoader = path.join("50%", "bundle.mjs");
			fs.mkdirSync(path.join(outputFolder, "50%"));
			fs.writeFileSync(
				path.join(outputFolder, codeLoader),
				`export * from ${JSON.stringify(codeLoaderUrl)};`,
			);
			process.chdir(outputFolder);

			const result = await exportWith(codeLoader);

			assert(result.success, "exportFile call was not successful");
			assert.strictEqual(
				fs.readFileSync(outputFilePath, { encoding: "utf-8" }),
				executeResult,
			);
		});

		it("loads the package when the working directory has a file with the same name", async () => {
			const packageName = "@fluidframework/container-loader";
			const filePath = path.join(outputFolder, packageName);
			fs.mkdirSync(path.dirname(filePath));
			fs.writeFileSync(filePath, "export const fluidExport = {};");
			process.chdir(outputFolder);

			const result = await exportWith(packageName);

			// The package has no fluidExport and the file has one, so this error shows that the package was loaded.
			assert(!result.success, "result should not be successful");
			assert(
				result.errorMessage.includes("ICodeLoaderBundle"),
				`error message does not contain "ICodeLoaderBundle" [${result.errorMessage}]`,
			);
		});

		// The second name contains the file name of the module that calls import().
		for (const fileName of ["bundle.mjs", "parseBundleAndExportFile.js.mjs"]) {
			it(`keeps the error of ${fileName} with a missing dependency`, async () => {
				// This path names a bundle relative to the module and another one relative to the working directory.
				const codeLoader = `../src/test/outputFolder/${fileName}`;
				fs.writeFileSync(path.join(outputFolder, fileName), 'import "missing-dependency";');
				const directory = path.join(outputFolder, "directory");
				const otherBundle = path.resolve(directory, codeLoader);
				fs.mkdirSync(directory);
				fs.mkdirSync(path.dirname(otherBundle), { recursive: true });
				fs.writeFileSync(otherBundle, "export const fluidExport = {};");
				process.chdir(directory);

				const result = await exportWith(codeLoader);

				assert(!result.success, "result should not be successful");
				assert(
					result.error?.message.includes("missing-dependency"),
					`error does not name the missing dependency [${result.error?.message ?? result.errorMessage}]`,
				);
			});
		}
	});

	it("fails on timeout", async () => {
		const result = await parseBundleAndExportFile(
			path.join(sampleCodeLoadersFolder, "timeoutCodeLoader.js"),
			path.join(snapshotFolder, "odspSnapshot1.json"),
			outputFilePath,
			telemetryFile,
			undefined,
			undefined,
			1,
		);

		assert(!result.success, "result should not be successful");
		assert(
			result.error?.message.toLowerCase().includes("timed out"),
			`error message does not contain "timed out" [${result.error?.message}]`,
		);
	});

	it("fails on disallowed network fetch", async () => {
		const result = await parseBundleAndExportFile(
			path.join(sampleCodeLoadersFolder, "networkFetchCodeLoader.js"),
			path.join(snapshotFolder, "odspSnapshot1.json"),
			outputFilePath,
			telemetryFile,
			undefined,
			undefined,
			undefined,
			true,
		);

		assert(!result.success, "result should not be successful");
		assert(
			result.error?.message.toLowerCase().includes("network fetch"),
			`error message does not contain "network fetch" [${result.error?.message}]`,
		);
	});

	it("succeeds when allowed network fetch occurs", async () => {
		const result = await parseBundleAndExportFile(
			path.join(sampleCodeLoadersFolder, "networkFetchCodeLoader.js"),
			path.join(snapshotFolder, "odspSnapshot1.json"),
			outputFilePath,
			telemetryFile,
			undefined,
			undefined,
			undefined,
			false,
		);

		assert(result.success, "result should be successful");
	});

	describe("Validate arguments", () => {
		const snapshotFilePath = path.join(snapshotFolder, "odspSnapshot1.json");

		it("codeLoaderBundle", async () => {
			const result = await parseBundleAndExportFile(
				path.join(sampleCodeLoadersFolder, "badCodeLoader.js"),
				snapshotFilePath,
				outputFilePath,
				telemetryFile,
			);

			assert(!result.success, "result should not be successful");
			assert(
				result.errorMessage.includes("ICodeLoaderBundle"),
				`error message does not contain "ICodeLoaderBundle" [${result.errorMessage}]`,
			);
		});

		it("codeLoaderBundle.fluidExport", async () => {
			const result = await parseBundleAndExportFile(
				path.join(sampleCodeLoadersFolder, "badFluidFileConverter.js"),
				snapshotFilePath,
				outputFilePath,
				telemetryFile,
			);

			assert(!result.success, "result should not be successful");
			assert(
				result.errorMessage.includes("IFluidFileConverter"),
				`error message does not contain "IFluidFileConverter" [${result.errorMessage}]`,
			);
		});

		it("input file", async () => {
			const result = await parseBundleAndExportFile(
				path.join(sampleCodeLoadersFolder, "sampleCodeLoader.js"),
				"nonExistentFile.json",
				outputFilePath,
				telemetryFile,
			);

			assert(!result.success, "result should not be successful");
			assert(
				result.errorMessage.toLowerCase().includes("input file"),
				`error message does not contain "input file" [${result.errorMessage}]`,
			);
		});

		it("output file", async () => {
			const result = await parseBundleAndExportFile(
				path.join(sampleCodeLoadersFolder, "sampleCodeLoader.js"),
				snapshotFilePath,
				snapshotFilePath, // output file already exists
				telemetryFile,
			);

			assert(!result.success, "result should not be successful");
			assert(
				result.errorMessage.toLowerCase().includes("output file"),
				`error message does not contain "output file" [${result.errorMessage}]`,
			);
		});

		it("timeout", async () => {
			const result = await parseBundleAndExportFile(
				path.join(sampleCodeLoadersFolder, "sampleCodeLoader.js"),
				snapshotFilePath,
				outputFilePath,
				telemetryFile,
				undefined,
				undefined,
				-1,
			);

			assert(!result.success, "result should not be successful");
			assert(
				result.errorMessage.toLowerCase().includes("timeout"),
				`error message does not contain "timeout" [${result.errorMessage}]`,
			);
		});
	});
});
