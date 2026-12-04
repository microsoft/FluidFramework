/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import fs from "fs";

import type { TestDriverTypes } from "@fluid-internal/test-driver-definitions";
import { BenchmarkMode, currentBenchmarkMode } from "@fluid-tools/benchmark";
import { createChildLogger } from "@fluidframework/telemetry-utils/internal";
import {
	getUnexpectedLogErrorException,
	type ITestObjectProvider,
	type TestObjectProvider,
} from "@fluidframework/test-utils/internal";

import { testBaseVersion } from "./baseVersion.js";
import { configList } from "./compatConfig.js";
import {
	CompatKind,
	driver,
	odspEndpointName,
	r11sEndpointName,
	tenantIndex,
} from "./compatOptions.js";
import {
	getDriverInformationWhenNoProviderIsAvailable,
	getVersionedTestObjectProviderFromApis,
} from "./compatUtils.js";
import type { ITestObjectProviderOptions } from "./describeCompat.js";
import {
	getDataRuntimeApi,
	getLoaderApi,
	getContainerRuntimeApi,
	getDriverApi,
	type CompatApis,
	getCompatModeFromKind,
} from "./testApi.js";
import { getRequestedVersion } from "./versionUtils.js";

/**
 * Types of documents to be used during the performance runs.
 * @internal
 */
export type DocumentType =
	/** Document with a SharedMap */
	| "DocumentMap"
	/** Document with Multiple DataStores */
	| "DocumentMultipleDataStores"
	/** Document with a SharedMatrix */
	| "DocumentMatrix"
	/** Document with a SharedMatrix and plain objects */
	| "DocumentMatrixPlain"
	/** Document with SharedTree rows */
	| "DocumentSharedTree";

/**
 * @internal
 */
export interface DocumentMapInfo {
	numberOfItems: number;
	itemSizeMb: number;
}

/**
 * @internal
 */
export interface DocumentMultipleDataStoresInfo {
	numberDataStores: number;
	numberDataStoresPerIteration: number;
}

/**
 * @internal
 */
export interface DocumentMatrixInfo {
	rowSize: number;
	columnSize: number;
	stringSize: number;
}

/**
 * @internal
 */
export interface DocumentMatrixPlainInfo {
	// Actual matrix size.
	rowSize: number;
	columnSize: number;
	// Definition of the matrix area to be populated.
	beginRow: number;
	endRow: number;
	beginColumn: number;
	endColumn: number;
	// String size in each cell.
	stringSize: number;
}

/**
 * @internal
 */
export interface DocumentSharedTreeInfo {
	rowCount: number;
	retainHistory?: true | number;
}

/**
 * @internal
 */
export interface DocumentInfoByType {
	DocumentMap: DocumentMapInfo;
	DocumentMultipleDataStores: DocumentMultipleDataStoresInfo;
	DocumentMatrix: DocumentMatrixInfo;
	DocumentMatrixPlain: DocumentMatrixPlainInfo;
	DocumentSharedTree: DocumentSharedTreeInfo;
}

/**
 * @internal
 */
export type DocumentTypeInfo = DocumentInfoByType[DocumentType];

/**
 * @internal
 */
export interface IE2EDocsConfig {
	documents: DescribeE2EDocInfo[];
}
// Default document types to be used during the performance E2E runs.
const E2EDefaultDocumentTypes: DescribeE2EDocInfo[] =
	currentBenchmarkMode === BenchmarkMode.Performance
		? [
				{
					testTitle: "10Mb Map",
					documentType: "DocumentMap",
					documentTypeInfo: {
						numberOfItems: 2,
						itemSizeMb: 5, // 5Mb
					},
					minSampleCount: 2,
					supportedEndpoints: ["local", "odsp"],
				},
				{
					testTitle: "5Mb Map",
					documentType: "DocumentMap",
					documentTypeInfo: {
						numberOfItems: 1,
						itemSizeMb: 5, // 5Mb
					},
					minSampleCount: 2,
					supportedEndpoints: ["local", "odsp"],
				},
				{
					testTitle: "250 DataStores - 750 DDSs",
					documentType: "DocumentMultipleDataStores",
					documentTypeInfo: {
						numberDataStores: 250,
						numberDataStoresPerIteration: 250,
					},
					minSampleCount: 1,
				},
				{
					testTitle: "500 DataStores - 1500 DDSs",
					documentType: "DocumentMultipleDataStores",
					documentTypeInfo: {
						numberDataStores: 500,
						numberDataStoresPerIteration: 250,
					},
					minSampleCount: 1,
				},
				{
					testTitle: "Matrix 10x10 with SharedStrings",
					documentType: "DocumentMatrix",
					documentTypeInfo: {
						rowSize: 10,
						columnSize: 10,
						stringSize: 100,
					},
					minSampleCount: 2,
				},
				{
					testTitle: "Matrix 100x100 with SharedStrings",
					documentType: "DocumentMatrixPlain",
					documentTypeInfo: {
						rowSize: 100,
						columnSize: 100,
						stringSize: 100,
					},
					minSampleCount: 2,
				},
			]
		: [
				{
					testTitle: "2Mb Map",
					documentType: "DocumentMap",
					documentTypeInfo: {
						numberOfItems: 1,
						itemSizeMb: 2,
					},
					minSampleCount: 2,
					supportedEndpoints: ["local", "odsp"],
				},
				{
					testTitle: "25 DataStores - 75 DDSs",
					documentType: "DocumentMultipleDataStores",
					documentTypeInfo: {
						numberDataStores: 25,
						numberDataStoresPerIteration: 25,
					},
					minSampleCount: 1,
				},
				{
					testTitle: "Matrix 5x5 with SharedStrings",
					documentType: "DocumentMatrix",
					documentTypeInfo: {
						rowSize: 5,
						columnSize: 5,
						stringSize: 10,
					},
					minSampleCount: 2,
				},
			];

/**
 * @internal
 */
export interface DescribeE2EDocInfo {
	testTitle: string;
	documentType: DocumentType;
	documentTypeInfo: DocumentTypeInfo;
	supportedEndpoints?: TestDriverTypes[];
	/**
	 * Minimum number of iterations when running performance tests against the document.
	 */
	minSampleCount?: number;
}

/**
 * Type guard to check if document info is {@link DocumentMapInfo}.
 *
 * @internal
 */
export function isDocumentMapInfo(info: DocumentTypeInfo): info is DocumentMapInfo {
	return (info as DocumentMapInfo).numberOfItems !== undefined;
}

/**
 * Type guard to check if document info is {@link DocumentMultipleDataStoresInfo}.
 *
 * @internal
 */
export function isDocumentMultipleDataStoresInfo(
	info: DocumentTypeInfo,
): info is DocumentMultipleDataStoresInfo {
	return (info as DocumentMultipleDataStoresInfo).numberDataStores !== undefined;
}

/**
 * Type guard to check if document info is {@link DocumentMatrixInfo}.
 *
 * @internal
 */
export function isDocumentMatrixInfo(info: DocumentTypeInfo): info is DocumentMatrixInfo {
	return (info as DocumentMatrixInfo).rowSize !== undefined;
}

/**
 * Type guard to check if document info is {@link DocumentMatrixPlainInfo}.
 *
 * @internal
 */
export function isDocumentMatrixPlainInfo(
	info: DocumentTypeInfo,
): info is DocumentMatrixPlainInfo {
	return (info as DocumentMatrixPlainInfo).rowSize !== undefined;
}

/**
 * Type guard to check if document info is {@link DocumentSharedTreeInfo}.
 *
 * @internal
 */
export function isDocumentSharedTreeInfo(
	info: DocumentTypeInfo,
): info is DocumentSharedTreeInfo {
	return (info as DocumentSharedTreeInfo).rowCount !== undefined;
}

/**
 * Asserts that document info matches the expected type.
 *
 * @internal
 */
export function assertDocumentTypeInfo<T extends DocumentType>(
	info: DocumentTypeInfo,
	type: T,
): asserts info is DocumentInfoByType[T] {
	switch (type) {
		case "DocumentMap":
			if (!isDocumentMapInfo(info)) {
				throw new Error(`Expected DocumentMapInfo but got ${JSON.stringify(info)}`);
			}
			break;
		case "DocumentMultipleDataStores":
			if (!isDocumentMultipleDataStoresInfo(info)) {
				throw new Error(
					`Expected DocumentMultipleDataStoresInfo but got ${JSON.stringify(info)}`,
				);
			}
			break;
		case "DocumentMatrix":
			if (!isDocumentMatrixInfo(info)) {
				throw new Error(`Expected DocumentMatrixInfo but got ${JSON.stringify(info)}`);
			}
			break;
		case "DocumentMatrixPlain":
			if (!isDocumentMatrixPlainInfo(info)) {
				throw new Error(`Expected DocumentMatrixPlainInfo but got ${JSON.stringify(info)}`);
			}
			break;
		case "DocumentSharedTree":
			if (!isDocumentSharedTreeInfo(info)) {
				throw new Error(`Expected DocumentSharedTreeInfo but got ${JSON.stringify(info)}`);
			}
			break;
		default:
			throw new Error(`Unexpected DocumentType: ${type}`);
	}
}

/**
 * @internal
 */
export type DescribeE2EDocSuite = (
	title: string,
	tests: (
		this: Mocha.Suite,
		provider: (options?: ITestObjectProviderOptions) => ITestObjectProvider,
		documentType: () => DescribeE2EDocInfo,
	) => void,
	docTypes?: DescribeE2EDocInfo[],
) => Mocha.Suite | void;

function getE2EConfigFile(): IE2EDocsConfig | undefined {
	let config: IE2EDocsConfig | undefined;
	try {
		const localDebugPath = "./e2eDocsConfig.json";
		if (fs.existsSync(localDebugPath)) {
			config = JSON.parse(fs.readFileSync(localDebugPath, "utf-8"));
		} else {
			const childArgs = [...process.execArgv, ...process.argv.slice(1)];
			const flagIndex = childArgs.indexOf("--e2eConfigFile");
			if (flagIndex > 0) {
				const configPath = childArgs[flagIndex + 1];
				if (!fs.existsSync(configPath)) {
					console.log("Could not locate e2eDocsConfig.json used on the command line.");
				}
				config = JSON.parse(fs.readFileSync(childArgs[flagIndex + 1], "utf-8"));
			}
		}
	} catch (e) {
		console.log("Could not locate e2eDocsConfig.json - continuing");
	}
	return config;
}

function createE2EDocsDescribe(docTypes?: DescribeE2EDocInfo[]): DescribeE2EDocSuite {
	const config = getE2EConfigFile();

	const d: DescribeE2EDocSuite = (title, tests) => {
		describe(
			title,
			createE2EDocCompatSuite(
				title,
				tests,
				docTypes ?? config?.documents ?? E2EDefaultDocumentTypes,
			),
		);
	};
	return d;
}

function createE2EDocCompatSuite(
	title: string,
	tests: (
		this: Mocha.Suite,
		provider: () => ITestObjectProvider,
		documentType: () => DescribeE2EDocInfo,
	) => void,
	docTypes: DescribeE2EDocInfo[],
) {
	const compatFilter: CompatKind[] = [CompatKind.None];
	let configs = configList.value;
	configs = configs.filter((value) => compatFilter.includes(value.kind));

	return function (this: Mocha.Suite) {
		for (const config of configs) {
			for (const doctype of docTypes) {
				const name = `${title} - ${doctype.testTitle}`;
				describe(name, function () {
					let provider: TestObjectProvider;
					let resetAfterEach: boolean;
					// These docs tests are not cross-client compat, so the same set of APIs is used for
					// both creating and loading containers; the "ForLoading" APIs mirror the ones above.
					const dataRuntimeApi = getDataRuntimeApi(
						getRequestedVersion({
							baseVersion: testBaseVersion(config.dataRuntime),
							requested: config.dataRuntime,
						}),
					);
					const containerRuntimeApi = getContainerRuntimeApi(
						getRequestedVersion({
							baseVersion: testBaseVersion(config.containerRuntime),
							requested: config.containerRuntime,
						}),
					);
					const driverApi = getDriverApi(
						getRequestedVersion({
							baseVersion: testBaseVersion(config.driver),
							requested: config.driver,
						}),
					);
					const loaderApi = getLoaderApi(
						getRequestedVersion({
							baseVersion: testBaseVersion(config.loader),
							requested: config.loader,
						}),
					);
					const apis: CompatApis = {
						mode: getCompatModeFromKind(config.kind),
						containerRuntime: containerRuntimeApi,
						containerRuntimeForLoading: containerRuntimeApi,
						dataRuntime: dataRuntimeApi,
						dataRuntimeForLoading: dataRuntimeApi,
						dds: dataRuntimeApi.dds,
						ddsForLoading: dataRuntimeApi.dds,
						driver: driverApi,
						driverForLoading: driverApi,
						loader: loaderApi,
						loaderForLoading: loaderApi,
					};

					before("Create TestObjectProvider", async function () {
						try {
							provider = await getVersionedTestObjectProviderFromApis(apis, {
								type: driver,
								config: {
									r11s: { r11sEndpointName },
									odsp: { tenantIndex, odspEndpointName },
								},
							});
						} catch (error) {
							const logger = createChildLogger({
								logger: getTestLogger?.(),
								namespace: "DescribeE2EDocs",
							});
							logger.sendErrorEvent(
								{
									// Note: TestObjectProvider already adds driverType and driverEndpointName to logs that go through it.
									// In this code path we could not create the provider so we have to do things by hand.
									...getDriverInformationWhenNoProviderIsAvailable(
										driver,
										odspEndpointName,
										r11sEndpointName,
									),
									eventName: "TestObjectProviderLoadFailed",
								},
								error,
							);
							throw error;
						}

						Object.defineProperty(this, "__fluidTestProvider", { get: () => provider });
					});
					tests.bind(this)(
						(options?: ITestObjectProviderOptions) => {
							resetAfterEach = options?.resetAfterEach ?? true;
							if (options?.syncSummarizer === true) {
								provider.resetLoaderContainerTracker(true /* syncSummarizerClients */);
							}
							return provider;
						},
						() => {
							return doctype;
						},
					);

					afterEach(function (done: Mocha.Done) {
						// if the test failed for another reason
						// then we don't need to check errors
						// and fail the after each as well
						if (this.currentTest?.state === "passed") {
							const logErrors = getUnexpectedLogErrorException(provider.tracker);
							done(logErrors);
						} else {
							done();
						}
						if (resetAfterEach) {
							provider.reset();
						}
					});
				});
			}
		}
	};
}

/**
 * @internal
 */
export const describeE2EDocs: DescribeE2EDocSuite = createE2EDocsDescribe();
