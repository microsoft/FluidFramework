/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { PathLike, Stats, BigIntStats } from "node:fs";
import * as path from "node:path";
import { Stream } from "node:stream";

import {
	type IGetRefParamsExternal,
	type IWholeFlatSummary,
	isNetworkError,
	NetworkError,
} from "@fluidframework/server-services-client";
import {
	BaseTelemetryProperties,
	HttpProperties,
	Lumberjack,
} from "@fluidframework/server-services-telemetry";
import type { Request } from "express";

import {
	Constants,
	type IExternalWriterConfig,
	type IFileSystemManager,
	type IFileSystemManagerFactories,
	type IRepoManagerParams,
	type IRepositoryManagerFactory,
	type IStorageRoutingId,
} from "./definitions";
import { isFilesystemError, throwFileSystemErrorAsNetworkError } from "./fileSystemHelper";
import {
	BaseGitRestTelemetryProperties,
	GitRestLumberEventName,
} from "./gitrestTelemetryDefinitions";

// eslint-disable-next-line unicorn/better-regex
const canonicalGitShaRegex = /^[0-9a-f]{40}$/;

/**
 * Rejects Git object SHAs that are not exactly 40 lowercase hexadecimal characters.
 */
export function validateGitSha(sha: unknown): void {
	if (typeof sha !== "string" || sha.length !== 40 || !canonicalGitShaRegex.test(sha)) {
		throw new NetworkError(400, "Invalid Git object SHA.");
	}
}

const gitRefPrefix = "refs/";

/**
 * Rejects Git ref names that are not under `refs/` or that contain empty, `.`, or `..` path segments.
 * Keep in sync with validateGitRef in historian-base services/restGitService.ts.
 */
export function validateGitRef(ref: unknown): void {
	if (
		typeof ref !== "string" ||
		!ref.startsWith(gitRefPrefix) ||
		ref.includes("\\") ||
		ref.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
	) {
		throw new NetworkError(400, "Invalid Git ref.");
	}
}

/**
 * Validates that the input encoding is valid
 */
export function validateBlobEncoding(encoding: BufferEncoding): boolean {
	return encoding === "utf-8" || encoding === "base64";
}

/**
 * Validates blob content exists
 */
export function validateBlobContent(content: string): boolean {
	return content !== undefined && content !== null;
}

/**
 * Selects the requested filesystem without falling back from ephemeral to durable storage.
 */
export function getFilesystemManagerFactory(
	fileSystemManagerFactories: IFileSystemManagerFactories,
	isEphemeralContainer: boolean,
) {
	if (!isEphemeralContainer) {
		return fileSystemManagerFactories.defaultFileSystemManagerFactory;
	}
	const factory = fileSystemManagerFactories.ephemeralFileSystemManagerFactory;
	if (factory === undefined) {
		throw new NetworkError(503, "Ephemeral storage is unavailable.", false);
	}
	return factory;
}

/**
 * Helper function to decode externalstorage read params
 */
export function getExternalWriterParams(
	params: string | undefined,
): IExternalWriterConfig | undefined {
	if (params) {
		const getRefParams: IGetRefParamsExternal = JSON.parse(decodeURIComponent(params));
		return getRefParams.config;
	}
	return undefined;
}

export function getRepoManagerParamsFromRequest(request: Request): IRepoManagerParams {
	const storageName: string | undefined = request.get(Constants.StorageNameHeader);
	const storageRoutingId = parseStorageRoutingId(request.get(Constants.StorageRoutingIdHeader));
	const simplifiedCustomData = request.get(Constants.SimplifiedCustomDataHeader);
	const physicalContainerName = request.get(Constants.DocumentContainerNameHeader);
	const storageLayoutVersion = request.get(Constants.DocumentStorageLayoutHeader);
	const storageLifecycleVersion = request.get(Constants.DocumentLifecycleVersionHeader);
	const documentStorageProofError = getDocumentStorageProofError(
		physicalContainerName,
		storageLayoutVersion,
		storageLifecycleVersion,
	);

	const isEphemeralFromRequest = request.get(Constants.IsEphemeralContainer);

	const isEphemeralContainer: boolean =
		isEphemeralFromRequest === undefined ? false : isEphemeralFromRequest === "true";

	return {
		repoOwner: request.params.owner,
		repoName: request.params.repo,
		storageRoutingId,
		fileSystemManagerParams: {
			storageName,
			simplifiedCustomData,
			physicalContainerName,
			storageLayoutVersion:
				storageLayoutVersion === "v1" || storageLayoutVersion === "v2"
					? storageLayoutVersion
					: undefined,
			storageLifecycleVersion,
		},
		documentStorageProofError,
		isEphemeralContainer,
	};
}

export async function exists(
	fileSystemManager: IFileSystemManager,
	fileOrDirectoryPath: PathLike,
): Promise<Stats | BigIntStats | false> {
	try {
		const fileOrDirectoryStats = await fileSystemManager.promises.stat(fileOrDirectoryPath);
		return fileOrDirectoryStats;
	} catch (error: any) {
		if (error?.code === "ENOENT") {
			// File/Directory does not exist.
			return false;
		}
		throw error;
	}
}

const latestFullSummaryFilename = "latestFullSummary";
const getLatestFullSummaryFilePath = (dir: string) => `${dir}/${latestFullSummaryFilename}`;

export async function persistLatestFullSummaryInStorage(
	fileSystemManager: IFileSystemManager,
	storageDirectoryPath: string,
	latestFullSummary: IWholeFlatSummary,
	lumberjackProperties: Record<string, any>,
): Promise<void> {
	const persistLatestFullSummaryInStorageMetric = Lumberjack.newLumberMetric(
		GitRestLumberEventName.PersistLatestFullSummaryInStorage,
		lumberjackProperties,
	);
	try {
		const directoryExists = await exists(fileSystemManager, storageDirectoryPath);
		persistLatestFullSummaryInStorageMetric.setProperty(
			BaseGitRestTelemetryProperties.fullSummaryDirectoryExists,
			directoryExists !== false,
		);
		if (directoryExists === false) {
			await fileSystemManager.promises.mkdir(storageDirectoryPath, { recursive: true });
		} else if (!directoryExists.isDirectory()) {
			throw new NetworkError(400, "Document storage directory path is not a directory");
		}
		await fileSystemManager.promises.writeFile(
			getLatestFullSummaryFilePath(storageDirectoryPath),
			JSON.stringify(latestFullSummary),
		);
		persistLatestFullSummaryInStorageMetric.success(
			"Successfully persisted latest full summary in storage",
		);
	} catch (error: unknown) {
		persistLatestFullSummaryInStorageMetric.error(
			"Failed to persist latest full summary in storage",
			error,
		);
		if (isFilesystemError(error)) {
			throwFileSystemErrorAsNetworkError(error);
		}
		throw error;
	}
}

export async function retrieveLatestFullSummaryFromStorage(
	fileSystemManager: IFileSystemManager,
	storageDirectoryPath: string,
	lumberjackProperties: Record<string, any>,
): Promise<IWholeFlatSummary | undefined> {
	const retrieveLatestFullSummaryMetric = Lumberjack.newLumberMetric(
		GitRestLumberEventName.RetrieveLatestFullSummaryFromStorage,
		lumberjackProperties,
	);
	try {
		const summaryFile = await fileSystemManager.promises.readFile(
			getLatestFullSummaryFilePath(storageDirectoryPath),
		);
		// TODO: This will be converted back to a JSON string for the HTTP response
		const summary: IWholeFlatSummary = JSON.parse(summaryFile.toString());
		retrieveLatestFullSummaryMetric.setProperty(
			BaseGitRestTelemetryProperties.emptyFullSummary,
			false,
		);
		retrieveLatestFullSummaryMetric.success("Successfully read full summary from storage");
		return summary;
	} catch (error: any) {
		if (error?.code === "ENOENT") {
			retrieveLatestFullSummaryMetric.setProperty(
				BaseGitRestTelemetryProperties.emptyFullSummary,
				true,
			);
			retrieveLatestFullSummaryMetric.success(
				"Tried to retrieve latest from summary from storage but it does not exist",
			);
			// File does not exist.
			return undefined;
		}
		retrieveLatestFullSummaryMetric.error(
			"Failed to read latest full summary from storage",
			error,
		);
		throw error;
	}
}

/**
 * Determines whether a repo path component (tenantId, documentId, or owner) is invalid.
 *
 * A valid component must be a single path segment: it cannot be empty, "." or "..",
 * cannot contain a path separator, and cannot be an absolute path. This prevents path
 * traversal when the components are joined into a filesystem path.
 *
 * Note: the previous check relied on `path.parse(x).dir !== ""`, but Node returns an
 * empty `dir` for a bare "..", so a lone ".." bypassed validation.
 */
export function isInvalidRepoPathComponent(value: string): boolean {
	return (
		value === "." ||
		value === ".." ||
		value.includes("/") ||
		value.includes("\\") ||
		path.posix.isAbsolute(value) ||
		path.win32.isAbsolute(value)
	);
}

function isValidPhysicalContainerName(value: string): boolean {
	return (
		value.length >= 3 &&
		value.length <= 63 &&
		/^[\da-z-]+$/.test(value) &&
		/^[\da-z]/.test(value) &&
		/[\da-z]$/.test(value) &&
		!value.includes("--")
	);
}

function getDocumentStorageProofError(
	physicalContainerName: string | undefined,
	storageLayoutVersion: string | undefined,
	storageLifecycleVersion: string | undefined,
): string | undefined {
	const hasDocumentStorageProof =
		physicalContainerName !== undefined ||
		storageLayoutVersion !== undefined ||
		storageLifecycleVersion !== undefined;
	if (
		hasDocumentStorageProof &&
		(physicalContainerName === undefined ||
			(storageLayoutVersion !== "v1" && storageLayoutVersion !== "v2") ||
			storageLifecycleVersion === undefined ||
			storageLifecycleVersion.length === 0)
	) {
		return "Invalid document storage proof headers.";
	}
	if (
		physicalContainerName !== undefined &&
		!isValidPhysicalContainerName(physicalContainerName)
	) {
		return `Invalid physical container name: ${physicalContainerName}`;
	}
	return undefined;
}

export function validateDocumentStorageProof(params: IRepoManagerParams): void {
	if (
		params.isEphemeralContainer === true &&
		(params.fileSystemManagerParams?.physicalContainerName !== undefined ||
			params.fileSystemManagerParams?.storageLayoutVersion !== undefined ||
			params.fileSystemManagerParams?.storageLifecycleVersion !== undefined)
	) {
		throw new NetworkError(
			400,
			"Ephemeral requests cannot use durable storage routing.",
			false,
		);
	}
	const error =
		params.documentStorageProofError ??
		getDocumentStorageProofError(
			params.fileSystemManagerParams?.physicalContainerName,
			params.fileSystemManagerParams?.storageLayoutVersion,
			params.fileSystemManagerParams?.storageLifecycleVersion,
		);
	if (error !== undefined) {
		throw new NetworkError(400, error);
	}
}

/**
 * Retrieves the full repository path. Or throws an error if not valid.
 */
export function getRepoPath(tenantId: string, documentId?: string, owner?: string): string {
	// `tenantId` needs to be always present and valid.
	if (!tenantId || isInvalidRepoPathComponent(tenantId)) {
		throw new NetworkError(400, `Invalid repo name (tenantId) provided: ${tenantId}`);
	}

	// When `owner` is present, it needs to be valid.
	if (owner && isInvalidRepoPathComponent(owner)) {
		throw new NetworkError(400, `Invalid repo owner provided: ${owner}`);
	}

	// When `documentId` is present, it needs to be valid.
	if (documentId && isInvalidRepoPathComponent(documentId)) {
		throw new NetworkError(400, `Invalid repo name (documentId) provided: ${documentId}`);
	}

	return [owner, tenantId, documentId].filter((x) => x !== undefined).join("/");
}

export function getRepositoryRoot(params: IRepoManagerParams, includeRepoOwner = false): string {
	validateDocumentStorageProof(params);
	if (!params.storageRoutingId?.tenantId || !params.storageRoutingId.documentId) {
		throw new NetworkError(400, `Invalid ${Constants.StorageRoutingIdHeader} header`);
	}
	return getRepoPath(
		params.fileSystemManagerParams?.physicalContainerName ?? params.storageRoutingId.tenantId,
		params.storageRoutingId.documentId,
		includeRepoOwner ? params.repoOwner : undefined,
	);
}

export function getGitDirectory(repoPath: string, baseDir?: string, suffixPath?: string): string {
	return [baseDir, repoPath, suffixPath].filter((x) => x !== undefined).join("/");
}

export function parseStorageRoutingId(storageRoutingId?: string): IStorageRoutingId | undefined {
	if (!storageRoutingId) {
		return undefined;
	}
	const parts = storageRoutingId.split(":");
	// A valid value has exactly one non-empty tenant ID and one non-empty document ID.
	if (parts.length !== 2 || parts.some((part) => part.length === 0)) {
		return undefined;
	}
	const [tenantId, documentId] = parts;
	return {
		tenantId,
		documentId,
	};
}

export function getLumberjackBasePropertiesFromRepoManagerParams(params: IRepoManagerParams) {
	return {
		[BaseTelemetryProperties.tenantId]: params?.storageRoutingId?.tenantId ?? params?.repoName,
		[BaseTelemetryProperties.documentId]: params?.storageRoutingId?.documentId,
		[BaseGitRestTelemetryProperties.repoOwner]: params.repoOwner,
		[BaseGitRestTelemetryProperties.repoName]: params.repoName,
		[BaseGitRestTelemetryProperties.storageName]: params?.fileSystemManagerParams?.storageName,
		[BaseGitRestTelemetryProperties.isEphemeralContainer]: params?.isEphemeralContainer,
	};
}

export function getRequestPathCategory(request: Request) {
	return `${request.baseUrl}${request?.route?.path ?? "PATH_UNAVAILABLE"}`;
}

export function logAndThrowApiError(
	error: any,
	request: Request,
	params: IRepoManagerParams,
): never {
	const pathCategory = getRequestPathCategory(request);
	const lumberjackProperties = {
		...getLumberjackBasePropertiesFromRepoManagerParams(params),
		[HttpProperties.method]: request.method,
		[HttpProperties.pathCategory]: pathCategory,
	};
	Lumberjack.error(
		`${request.method} request to ${pathCategory} failed`,
		lumberjackProperties,
		error,
	);

	if (isNetworkError(error)) {
		throw error;
	}
	if (isFilesystemError(error)) {
		throwFileSystemErrorAsNetworkError(error);
	}
	// TODO: some APIs might expect 400 responses by default, like GetRef in GitManager. Since `handleResponse` uses
	// 400 by default, using something different here would override the expected behavior and cause issues. Because
	// of that, for now, we use 400 here. But ideally, we would revisit every RepoManager API and make sure that API
	// is actively throwing NetworkErrors with appropriate status codes according to what the protocols expect.
	throw new NetworkError(
		400,
		`Error when processing ${request.method} request to ${request.url}`,
	);
}

export async function getRepoManagerFromWriteAPI(
	repoManagerFactory: IRepositoryManagerFactory,
	repoManagerParams: IRepoManagerParams,
	repoPerDocEnabled: boolean,
	optimizeForInitialSummary?: boolean,
	isInitialSummary = false,
) {
	if (optimizeForInitialSummary) {
		return repoManagerFactory.create({ ...repoManagerParams, optimizeForInitialSummary });
	}
	try {
		return await repoManagerFactory.open(repoManagerParams);
	} catch (error: any) {
		// Preserve legacy missing-repository creation. Missing durable containers
		// may only be created by the existing initial-summary flow.
		if (
			repoPerDocEnabled &&
			error instanceof Error &&
			error?.name === "NetworkError" &&
			((error as NetworkError)?.code === 400 ||
				((error as NetworkError)?.code === 404 &&
					isInitialSummary &&
					repoManagerParams.isEphemeralContainer !== true))
		) {
			return repoManagerFactory.create(repoManagerParams);
		}
		throw error;
	}
}

export function getSoftDeletedMarkerPath(basePath: string): string {
	return `${basePath}/.softDeleted`;
}

export async function checkSoftDeleted(
	fileSystemManager: IFileSystemManager,
	repoPath: string,
	repoManagerParams: IRepoManagerParams,
	repoPerDocEnabled: boolean,
): Promise<void> {
	// DELETE API is only implemented for the repo-per-doc model
	if (!repoPerDocEnabled) {
		return;
	}
	const lumberjackProperties = {
		...getLumberjackBasePropertiesFromRepoManagerParams(repoManagerParams),
	};
	const metric = Lumberjack.newLumberMetric(
		GitRestLumberEventName.CheckSoftDeleted,
		lumberjackProperties,
	);
	const softDeletedMarkerPath = getSoftDeletedMarkerPath(repoPath);

	let softDeleted = false;
	try {
		const softDeleteBlobExists = await exists(fileSystemManager, softDeletedMarkerPath);
		softDeleted = softDeleteBlobExists !== false && softDeleteBlobExists.isFile();
		metric.setProperties({ softDeleted });
		metric.success("Checked if document is soft-deleted.");
	} catch (e) {
		metric.error("Failed to check if document is soft-deleted.", e);
		throw e;
	}

	if (softDeleted) {
		const error = new NetworkError(410, "The requested resource has been deleted.");
		Lumberjack.error(
			"Attempted to retrieve soft-deleted document.",
			lumberjackProperties,
			error,
		);
		throw error;
	}
}

/**
 * A simple sizeof implementation to estimate the size of data being written.
 *
 * The library 'object-sizeof' was removed due to its inconsistency and hidden size multipliers.
 * Additionally, it had proven performance issues in certain large object scenarios.
 *
 * @remarks
 * This function provides size estimations for strings, Buffers, ArrayBufferViews, and Iterables of these types.
 * It returns -1 for AsyncIterables and Streams, as their sizes cannot be determined without consumption.
 * Streams and AsyncIterables are included in the typing for compatibility with FS APIs, but are not used within this project.
 *
 * @param data - The data to check size of.
 * @returns The estimated size of the data in bytes, or -1 if the size cannot be determined.
 */
export function sizeof(
	data:
		| string
		| Buffer
		| NodeJS.ArrayBufferView
		| Iterable<string | NodeJS.ArrayBufferView>
		| AsyncIterable<string | NodeJS.ArrayBufferView>
		| Stream,
): number {
	if (typeof data === "string") {
		return data.length;
	}
	if (Buffer.isBuffer(data)) {
		return data.byteLength;
	}
	if (ArrayBuffer.isView(data)) {
		return data.byteLength;
	}
	if (data[Symbol.iterator] !== undefined) {
		let total = 0;
		for (const item of data as Iterable<string | NodeJS.ArrayBufferView>) {
			total += sizeof(item);
		}
		return total;
	}
	// AsyncIterables and Streams cannot be sized without consuming them.
	// However, they are included in the function typing for compatibility with FS APIs.
	// We do not currently use them in any size-limited write operations.
	if (data[Symbol.asyncIterator] !== undefined) {
		return -1; // Can't determine size of async iterable without consuming it.
	}
	return -1; // Unknown size (can't consume stream to determine size, or other unknown type).
}
