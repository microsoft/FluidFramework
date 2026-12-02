/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export { generateHandleContextPath } from "./dataStoreHandleContextUtils.js";
export {
	create404Response,
	createResponseError,
	exceptionToResponse,
	responseToException,
	asLegacyAlpha,
	dataStoreLoadTelemetryProps,
} from "./dataStoreHelpers.js";
export {
	compareFluidHandles,
	encodeHandleForSerialization,
	FluidHandleBase,
	getDataStorePackagePath,
	isFluidHandle,
	isFluidHandleInternalPayloadPending,
	isFluidHandlePayloadPending,
	isLocalFluidHandle,
	isSerializedHandle,
	lookupTemporaryBlobStorageId,
	toFluidHandleErased,
	toFluidHandleInternal,
} from "./handles.js";
export type { ISerializedHandle } from "./handles.js";
export { ObjectStoragePartition } from "./objectstoragepartition.js";
export {
	getNormalizedObjectStoragePathParts,
	listBlobsAtTreePath,
} from "./objectstorageutils.js";
export { RemoteFluidObjectHandle } from "./remoteFluidObjectHandle.js";
export { RequestParser } from "./requestParser.js";
export { RuntimeFactoryHelper } from "./runtimeFactoryHelper.js";
export {
	addBlobToSummary,
	addSummarizeResultToSummary,
	calculateStats,
	convertSnapshotTreeToSummaryTree,
	convertSummaryTreeToITree,
	convertToSummaryTree,
	convertToSummaryTreeWithStats,
	GCDataBuilder,
	getBlobSize,
	mergeStats,
	processAttachMessageGCData,
	SummaryTreeBuilder,
	TelemetryContext,
	utf8ByteLength,
} from "./summaryUtils.js";
export { unpackChildNodesUsedRoutes } from "./unpackUsedRoutes.js";
export {
	RuntimeHeaders,
	seqFromTree,
	encodeCompactIdToString,
} from "./utils.js";
export type { ReadAndParseBlob } from "./utils.js";
export { isSnapshotFetchRequiredForLoadingGroupId } from "./snapshotUtils.js";
export {
	toDeltaManagerErased,
	toDeltaManagerInternal,
} from "./deltaManager.js";
export {
	configValueToMinVersionForCollab,
	defaultMinVersionForCollab,
	getConfigForMinVersionForCollab,
	getConfigsForMinVersionForCollab,
	isValidMinVersionForCollab,
	validateMinimumVersionForCollab,
	lowestMinVersionForCollab,
	getConfigForMinVersionForCollabIterable,
	configValueToOldestSupportedClient,
	defaultOldestSupportedClient,
	validateConfigMapOverrides,
	getConfigForOldestSupportedClient,
	getConfigsForOldestSupportedClient,
	isValidOldestSupportedClient,
	validateOldestSupportedClient,
	oldestSupportedClientVersionFloor,
	getConfigForOldestSupportedClientIterable,
	cleanedPackageVersion,
	selectVersionRoundedDown,
} from "./compatibilityBase.js";
export type {
	ConfigMap,
	ConfigMapEntry,
	ConfigValidationMap,
	MinimumMinorSemanticVersion,
	SemanticVersion,
} from "./compatibilityBase.js";
export type { Audience } from "./serviceClientBase.js";
export {
	DataStoreKindImplementation,
	dataStoreKindFromFactory,
	fluidContainerFromLegacy,
	ServiceContainerBase,
	getContainerAudience,
} from "./serviceClientBase.js";
export {
	convertRegistry,
	makeCodeLoader,
	normalizeRegistry,
	rootDataStoreId,
	ServiceClientImplementation,
} from "./serviceClientUtils.js";
export type {
	ContainerRuntimeLoader,
	ContainerRuntimeLoaderParams,
	ServiceContainerStatics,
} from "./serviceClientUtils.js";
