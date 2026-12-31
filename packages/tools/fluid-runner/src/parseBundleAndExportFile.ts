/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { PerformanceEvent, createChildLogger } from "@fluidframework/telemetry-utils/internal";

import { isCodeLoaderBundle, isFluidFileConverter } from "./codeLoaderBundle.js";
import {
	type IExportFileResponse,
	createFluidRunnerContainerAndExecute,
} from "./exportFile.js";
/* eslint-disable import-x/no-internal-modules */
import type { IFileLoggerTelemetryOptions } from "./logger/fileLogger.js";
import {
	createFluidRunnerLogger,
	getTelemetryFileValidationError,
} from "./logger/loggerUtils.js";
/* eslint-enable import-x/no-internal-modules */
import { getArgsValidationError, getSnapshotFileContent } from "./utils.js";

const clientArgsValidationError = "Client_ArgsValidationError";

/**
 * Parse a provided JS bundle, execute code on Container based on ODSP snapshot, and write result to file
 * @param codeLoader - path to provided JS bundle that implements ICodeLoaderBundle (see codeLoaderBundle.ts)
 * @internal
 */
export async function parseBundleAndExportFile(
	codeLoader: string,
	inputFile: string,
	outputFile: string,
	telemetryFile: string,
	options?: string,
	telemetryOptions?: IFileLoggerTelemetryOptions,
	timeout?: number,
	disableNetworkFetch?: boolean,
): Promise<IExportFileResponse> {
	const telemetryArgError = getTelemetryFileValidationError(telemetryFile);
	if (telemetryArgError) {
		const eventName = clientArgsValidationError;
		return { success: false, eventName, errorMessage: telemetryArgError };
	}
	const { fileLogger, logger: baseLogger } = createFluidRunnerLogger(
		telemetryFile,
		telemetryOptions,
	);
	const logger = createChildLogger({ logger: baseLogger });

	try {
		return await PerformanceEvent.timedExecAsync(
			logger,
			{ eventName: "ParseBundleAndExportFile" },
			async () => {
				// codeLoader is expected to be a file path. On Windows this also requires
				// explicit file: protocol for absolute paths. Otherwise, path starting with
				// a driver letter like 'c:" will have drive interpreted as URL protocol.
				// file:// URLs are always absolute so prepend file:// exactly when absolute.
				const codeLoaderSpec = `${path.isAbsolute(codeLoader) ? "file://" : ""}${codeLoader}`;
				const codeLoaderBundle = await import(codeLoaderSpec).catch(
					async (error: NodeJS.ErrnoException) => {
						// import() reads a relative path as a package name or as relative to this module. When
						// nothing is found there, use the file in the working directory, like the other path
						// arguments. A Windows path such as sub\bundle.js is an invalid specifier for import().
						// An import that fails inside the bundle can have the same codes, but its message names
						// the bundle as the importer.
						const codeLoaderPath = path.resolve(codeLoader);
						if (
							["ERR_MODULE_NOT_FOUND", "ERR_INVALID_MODULE_SPECIFIER"].includes(
								error?.code ?? "",
							) &&
							/ imported from .*parseBundleAndExportFile\.js$/m.test(error.message) &&
							fs.existsSync(codeLoaderPath) &&
							fs.statSync(codeLoaderPath).isFile()
						) {
							return import(pathToFileURL(codeLoaderPath).href) as Promise<unknown>;
						}
						throw error;
					},
				);
				if (!isCodeLoaderBundle(codeLoaderBundle)) {
					const eventName = clientArgsValidationError;
					const errorMessage = "Code loader bundle is not of type ICodeLoaderBundle";
					logger.sendErrorEvent({ eventName, message: errorMessage });
					return { success: false, eventName, errorMessage };
				}

				const fluidExport = await codeLoaderBundle.fluidExport;
				if (!isFluidFileConverter(fluidExport)) {
					const eventName = clientArgsValidationError;
					const errorMessage =
						"Fluid export from CodeLoaderBundle is not of type IFluidFileConverter";
					logger.sendErrorEvent({ eventName, message: errorMessage });
					return { success: false, eventName, errorMessage };
				}

				const argsValidationError = getArgsValidationError(inputFile, outputFile, timeout);
				if (argsValidationError) {
					const eventName = clientArgsValidationError;
					logger.sendErrorEvent({ eventName, message: argsValidationError });
					return { success: false, eventName, errorMessage: argsValidationError };
				}

				fs.writeFileSync(
					outputFile,
					await createFluidRunnerContainerAndExecute(
						getSnapshotFileContent(inputFile),
						fluidExport,
						baseLogger, // Pass baseLogger with ITelemetryBaseLogger type
						options,
						timeout,
						disableNetworkFetch,
					),
				);

				return { success: true };
			},
		);
	} catch (error) {
		const eventName = "Client_UnexpectedError";
		logger.sendErrorEvent({ eventName }, error);
		return { success: false, eventName, errorMessage: "Unexpected error", error };
	} finally {
		await fileLogger.close();
	}
}
