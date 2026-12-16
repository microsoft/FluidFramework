/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { performanceNow } from "@fluid-internal/client-utils";
import type {
	IDocumentService,
	IResolvedUrl,
} from "@fluidframework/driver-definitions/internal";
import { UsageError } from "@fluidframework/driver-utils/internal";
import type {
	IOdspResolvedUrl,
	IOdspUrlParts,
} from "@fluidframework/odsp-driver-definitions/internal";
import {
	createChildLogger,
	isILoggingError,
	type TelemetryLoggerExt,
} from "@fluidframework/telemetry-utils/internal";

import { ClpCompliantAppHeader } from "../contractsPublic.js";
import { createOdspCacheAndTracker, type EpochTracker } from "../epochTracker.js";
import { NonPersistentCache } from "../odspCache.js";
import type { PointInTimeDocumentServiceProps } from "../odspDocumentServiceFactory.js";
import type { IOdspPointInTimeDocumentServiceImplementationProps } from "../odspDocumentServiceFactoryCore.js";
import { OdspDriverUrlResolver } from "../odspDriverUrlResolver.js";
import {
	createOdspLogger,
	getOdspResolvedUrl,
	toInstrumentedOdspStorageTokenFetcher,
} from "../odspUtils.js";
import {
	createOdspVersionManager,
	type IOdspVersionManager,
	SealedVersionCache,
} from "../odspVersionManager/index.js";

import { OdspPointInTimeDocumentService } from "./odspPointInTimeDocumentService.js";

interface IPointInTimeDocumentServiceDependencies {
	readonly createVersionManager?: (
		odspResolvedUrl: IOdspResolvedUrl,
		logger: TelemetryLoggerExt,
		epochTracker: EpochTracker,
		props: PointInTimeDocumentServiceProps,
	) => IOdspVersionManager | Promise<IOdspVersionManager>;
	readonly resolveFileVersion?: (
		resolvedUrl: IResolvedUrl,
		fileVersion: string,
	) => IResolvedUrl | Promise<IResolvedUrl>;
}

function createVersionManager(
	odspResolvedUrl: IOdspResolvedUrl,
	logger: TelemetryLoggerExt,
	epochTracker: EpochTracker,
	{
		getStorageToken,
		requestHeaders,
		propagateClaimsChallenges,
		sealedVersionCaches,
	}: PointInTimeDocumentServiceProps,
): IOdspVersionManager {
	const urlParts: IOdspUrlParts = {
		siteUrl: odspResolvedUrl.siteUrl,
		driveId: odspResolvedUrl.driveId,
		itemId: odspResolvedUrl.itemId,
	};
	const getAuthHeader = toInstrumentedOdspStorageTokenFetcher(
		logger,
		urlParts,
		getStorageToken,
		propagateClaimsChallenges,
	);
	// Key by the file that the version requests address.
	const cacheKey = JSON.stringify([urlParts.siteUrl, urlParts.driveId, urlParts.itemId]);
	let cache = sealedVersionCaches?.get(cacheKey);
	if (cache === undefined) {
		cache = new SealedVersionCache();
		sealedVersionCaches?.set(cacheKey, cache);
	}
	return createOdspVersionManager(
		{
			urlParts,
			getAuthHeader,
			epochTracker,
			logger,
			requestHeaders,
			isClpCompliantApp: odspResolvedUrl.isClpCompliantApp,
		},
		cache,
	);
}

async function resolveFileVersion(
	resolvedUrl: IResolvedUrl,
	fileVersion: string,
): Promise<IResolvedUrl> {
	const odspResolvedUrl = getOdspResolvedUrl(resolvedUrl);
	const query = new URLSearchParams({
		driveId: odspResolvedUrl.driveId,
		itemId: odspResolvedUrl.itemId,
		fileVersion,
	});
	if (odspResolvedUrl.dataStorePath !== undefined) {
		query.set("path", odspResolvedUrl.dataStorePath);
	}
	if (odspResolvedUrl.codeHint?.containerPackageName !== undefined) {
		query.set("containerPackageName", odspResolvedUrl.codeHint.containerPackageName);
	}
	return new OdspDriverUrlResolver().resolve({
		url: `${odspResolvedUrl.siteUrl}?${query.toString()}`,
		headers: { [ClpCompliantAppHeader.isClpCompliantApp]: odspResolvedUrl.isClpCompliantApp },
	});
}

/**
 * ODSP's point-in-time document service implementation.
 *
 * @remarks Import this function from the dedicated point-in-time entrypoint and inject it through
 * {@link IOdspDocumentServiceFactoryOptions.pointInTimeDocumentServiceImplementation}.
 *
 * @param props - ODSP service dependencies and point-in-time load parameters supplied by the factory.
 * @returns A read-only ODSP document service materialized at the requested sequence number.
 *
 * @legacy @beta
 */
export async function createPointInTimeDocumentService(
	props: IOdspPointInTimeDocumentServiceImplementationProps,
): Promise<IDocumentService> {
	return createPointInTimeDocumentServiceCore(props);
}

/**
 * Creates the point-in-time service with replaceable dependencies for testing.
 * @internal
 */
export async function createPointInTimeDocumentServiceCore(
	props: PointInTimeDocumentServiceProps,
	dependencies: IPointInTimeDocumentServiceDependencies = {},
): Promise<OdspPointInTimeDocumentService> {
	const {
		resolvedUrl,
		targetSequenceNumber,
		logger,
		clientIsSummarizer,
		persistedCache,
		requestHeaders,
		createDocumentService,
	} = props;
	const odspLogger = createOdspLogger(logger);
	const extLogger = createChildLogger({ logger: odspLogger });
	const odspResolvedUrl = getOdspResolvedUrl(resolvedUrl);
	const cacheAndTracker = createOdspCacheAndTracker(
		persistedCache,
		new NonPersistentCache(),
		{
			resolvedUrl: odspResolvedUrl,
			docId: odspResolvedUrl.hashedDocumentId,
			fileVersion: odspResolvedUrl.fileVersion,
		},
		extLogger,
		clientIsSummarizer,
		requestHeaders,
	);

	const baseSelectionStartTime = performanceNow();
	let baseResult: Awaited<ReturnType<IOdspVersionManager["findBaseForSeq"]>>;
	try {
		const versionManager = await (dependencies.createVersionManager ?? createVersionManager)(
			odspResolvedUrl,
			extLogger,
			cacheAndTracker.epochTracker,
			props,
		);
		baseResult = await versionManager.findBaseForSeq(targetSequenceNumber);
	} catch (error) {
		extLogger.sendErrorEvent(
			{
				eventName: "VersionMarkBaseVersionSelection",
				outcome: "failed",
				duration: performanceNow() - baseSelectionStartTime,
				targetSequenceNumber,
				errorType: (error as Partial<{ errorType: string }> | undefined)?.errorType,
				availabilityOutcome: isILoggingError(error)
					? error.getTelemetryProperties().versionMarkAvailabilityOutcome
					: undefined,
			},
			error,
		);
		throw error;
	}
	if (baseResult.kind === "noBaseVersion") {
		const oldestResolvedSequenceDetail =
			baseResult.oldestResolvedSeq === undefined
				? ""
				: ` The oldest resolved file version is at sequence number ${baseResult.oldestResolvedSeq}.`;
		const error = new UsageError(
			`No ODSP file version is available at or before sequence number ${targetSequenceNumber}.${oldestResolvedSequenceDetail}`,
		);
		error.addTelemetryProperties({
			versionMarkAvailabilityOutcome: "baseVersionMissing",
		});
		extLogger.sendErrorEvent({
			eventName: "VersionMarkBaseVersionSelection",
			outcome: "failed",
			duration: performanceNow() - baseSelectionStartTime,
			targetSequenceNumber,
			availabilityOutcome: "baseVersionMissing",
			oldestResolvedSequenceNumber: baseResult.oldestResolvedSeq,
			versionsProbed: baseResult.versionsProbed,
			sequenceNumberFetchCount: baseResult.sequenceNumberFetchCount,
			errorType: error.errorType,
		});
		throw error;
	}
	extLogger.sendPerformanceEvent({
		eventName: "VersionMarkBaseVersionSelection",
		outcome: "succeeded",
		duration: performanceNow() - baseSelectionStartTime,
		versionsProbed: baseResult.versionsProbed,
		sequenceNumberFetchCount: baseResult.sequenceNumberFetchCount,
	});

	const recoverableResolvedUrl = await (dependencies.resolveFileVersion ?? resolveFileVersion)(
		resolvedUrl,
		baseResult.base.versionId,
	);
	const recoverableDocumentService = await createDocumentService(
		recoverableResolvedUrl,
		odspLogger,
		cacheAndTracker,
		clientIsSummarizer,
	);
	let liveDocumentService: IDocumentService;
	try {
		liveDocumentService = await createDocumentService(
			resolvedUrl,
			odspLogger,
			cacheAndTracker,
			clientIsSummarizer,
		);
	} catch (error) {
		try {
			recoverableDocumentService.dispose();
		} catch (disposeError) {
			extLogger.sendErrorEvent(
				{
					eventName: "VersionMarkRecoverableDocumentServiceDisposeError",
				},
				disposeError,
			);
		}
		throw error;
	}
	return new OdspPointInTimeDocumentService(
		recoverableResolvedUrl,
		recoverableDocumentService,
		liveDocumentService,
		targetSequenceNumber,
	);
}
