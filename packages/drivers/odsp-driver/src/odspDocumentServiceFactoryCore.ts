/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { ITelemetryBaseLogger } from "@fluidframework/core-interfaces";
import type { PromiseCache } from "@fluidframework/core-utils/internal";
import type { ISummaryTree } from "@fluidframework/driver-definitions";
import type {
	IDocumentService,
	IDocumentServiceFactory,
	IFileEntry,
	IPersistedCache,
	IResolvedUrl,
} from "@fluidframework/driver-definitions/internal";
import {
	getDocAttributesFromProtocolSummary,
	isCombinedAppAndProtocolSummary,
} from "@fluidframework/driver-utils/internal";
import {
	type HostStoragePolicy,
	type IOdspUrlParts,
	type IRelaySessionAwareDriverFactory,
	type ISharingLinkKind,
	type ISocketStorageDiscovery,
	type OdspResourceTokenFetchOptions,
	SharingLinkRole,
	SharingLinkScope,
	type TokenFetchOptions,
	type TokenFetcher,
} from "@fluidframework/odsp-driver-definitions/internal";
import { PerformanceEvent, createChildLogger } from "@fluidframework/telemetry-utils/internal";
import { v4 as uuid } from "uuid";

import { useCreateNewModule } from "./createFile/index.js";
import { type ICacheAndTracker, createOdspCacheAndTracker } from "./epochTracker.js";
import {
	type INonPersistentCache,
	type IPrefetchSnapshotContents,
	LocalPersistentCache,
	NonPersistentCache,
} from "./odspCache.js";
import { OdspDocumentService } from "./odspDocumentService.js";
import {
	odspDriverCompatDetailsForLoader,
	odspDriverCompatRequirementsForLoader,
} from "./odspLayerCompatState.js";
import {
	type IExistingFileInfo,
	type INewFileInfo,
	type NewFileLocation,
	createOdspLogger,
	getJoinSessionCacheKey,
	getOdspResolvedUrl,
	isNewFileInfo,
	toInstrumentedOdspStorageTokenFetcher,
	toInstrumentedOdspTokenFetcher,
	tryGetNewFileParentFolderId,
	tryGetNewFilePath,
	tryGetNewFileSpecialFolder,
} from "./odspUtils.js";
import { copyRequestHeaders } from "./requestHeaders.js";

/**
 * An ODSP document service factory that supports point-in-time (sequence-number-based) loading.
 *
 * @remarks
 * The loader detects this capability structurally, so hosts can pass this factory directly to
 * {@link @fluidframework/container-loader#loadContainerToSequenceNumber}.
 *
 * @legacy @beta
 */
export interface IPointInTimeDocumentServiceFactory extends IDocumentServiceFactory {
	/**
	 * Creates a document service that materializes the document at the requested sequence number.
	 *
	 * @param resolvedUrl - The resolved ODSP {@link @fluidframework/driver-definitions#IResolvedUrl}.
	 * @param targetSequenceNumber - The sequence number at which to materialize the document. See
	 * {@link @fluidframework/container-loader#ILoadContainerToSequenceNumberProps.loadToSequenceNumber}.
	 * @param logger - Optional {@link @fluidframework/core-interfaces#ITelemetryBaseLogger}.
	 * @param clientIsSummarizer - Whether to apply summarizer policies and telemetry to the
	 * underlying document services. Defaults to `false`.
	 * @returns A read-only {@link @fluidframework/driver-definitions#IDocumentService} materialized
	 * at the requested sequence number.
	 */
	createPointInTimeDocumentService(
		resolvedUrl: IResolvedUrl,
		targetSequenceNumber: number,
		logger?: ITelemetryBaseLogger,
		clientIsSummarizer?: boolean,
	): Promise<IDocumentService>;
}

/**
 * Inputs supplied by the ODSP document service factory to an injected point-in-time implementation.
 *
 * @legacy @beta
 */
export interface IOdspPointInTimeDocumentServiceImplementationProps {
	/** The resolved ODSP URL for the document to materialize. */
	readonly resolvedUrl: IResolvedUrl;
	/** The sequence number at which to materialize the document. */
	readonly targetSequenceNumber: number;
	/** Optional telemetry logger for the point-in-time load. */
	readonly logger?: ITelemetryBaseLogger;
	/** Whether to apply summarizer policies and telemetry. Defaults to `false`. */
	readonly clientIsSummarizer?: boolean;
	/** The persisted ODSP cache supplied to the document service factory. */
	readonly persistedCache: IPersistedCache;
	/** Fetches storage access tokens for ODSP requests. */
	readonly getStorageToken: TokenFetcher<OdspResourceTokenFetchOptions>;
	/** Host-owned attribution metadata for ODSP requests. */
	readonly requestHeaders?: Readonly<Record<string, string>>;
	/**
	 * When true, a claims challenge fails the request instead of a token refresh and retry.
	 * See {@link @fluidframework/odsp-driver-definitions#HostStoragePolicy.propagateClaimsChallenges}.
	 */
	readonly propagateClaimsChallenges?: boolean;
	/**
	 * Creates an ODSP document service for a resolved URL.
	 *
	 * @param resolvedUrl - The resolved URL for the document or file version to load.
	 * @param logger - The telemetry logger for the document service.
	 * @param cacheAndTracker - The cache and epoch tracker shared by the point-in-time load.
	 * @param clientIsSummarizer - Whether to apply summarizer policies and telemetry.
	 * @returns The document service for the resolved URL.
	 */
	readonly createDocumentService: (
		resolvedUrl: IResolvedUrl,
		logger: ITelemetryBaseLogger,
		cacheAndTracker: ICacheAndTracker,
		clientIsSummarizer?: boolean,
	) => Promise<IDocumentService>;
}

/**
 * Consumer-provided implementation of ODSP point-in-time loading.
 *
 * @legacy @beta
 */
export type OdspPointInTimeDocumentServiceImplementation = (
	props: IOdspPointInTimeDocumentServiceImplementationProps,
) => Promise<IDocumentService>;

/**
 * Factory for creating the sharepoint document service. Use this if you want to
 * use the sharepoint implementation.
 * @legacy
 * @beta
 */
export class OdspDocumentServiceFactoryCore
	implements IDocumentServiceFactory, IRelaySessionAwareDriverFactory
{
	private readonly nonPersistentCache: INonPersistentCache = new NonPersistentCache();
	private readonly socketReferenceKeyPrefix?: string;
	private readonly hostPolicy: HostStoragePolicy;
	public readonly requestHeaders?: Readonly<Record<string, string>>;
	/**
	 * The value of {@link @fluidframework/odsp-driver-definitions#HostStoragePolicy.propagateClaimsChallenges}
	 * that was given to this factory.
	 */
	public readonly propagateClaimsChallenges?: boolean;

	public get snapshotPrefetchResultCache(): PromiseCache<string, IPrefetchSnapshotContents> {
		return this.nonPersistentCache.snapshotPrefetchResultCache;
	}

	// TODO: return `IRelaySessionAwareDriverFactory` instead of `this` (breaking change)
	public get IRelaySessionAwareDriverFactory(): this {
		return this;
	}

	/**
	 * This function would return info about relay service session only if this factory established (or attempted to
	 * establish) connection very recently. Otherwise, it will return undefined.
	 * @param resolvedUrl - resolved url for container
	 * @returns The current join session response stored in cache. `undefined` if not present.
	 */
	public async getRelayServiceSessionInfo(
		resolvedUrl: IResolvedUrl,
	): Promise<ISocketStorageDiscovery | undefined> {
		const odspResolvedUrl = getOdspResolvedUrl(resolvedUrl);
		const joinSessionResponse = await this.nonPersistentCache.sessionJoinCache.get(
			getJoinSessionCacheKey(odspResolvedUrl),
		);
		return joinSessionResponse?.joinSessionResponse;
	}

	public async createContainer(
		createNewSummary: ISummaryTree | undefined,
		createNewResolvedUrl: IResolvedUrl,
		logger?: ITelemetryBaseLogger,
		clientIsSummarizer?: boolean,
	): Promise<IDocumentService> {
		const odspResolvedUrl = getOdspResolvedUrl(createNewResolvedUrl);
		const resolvedUrlData: IOdspUrlParts = {
			siteUrl: odspResolvedUrl.siteUrl,
			driveId: odspResolvedUrl.driveId,
			itemId: odspResolvedUrl.itemId,
		};

		let fileInfo: INewFileInfo | IExistingFileInfo;
		let createShareLinkParam: ISharingLinkKind | undefined;
		if (odspResolvedUrl.itemId) {
			fileInfo = {
				type: "Existing",
				driveId: odspResolvedUrl.driveId,
				siteUrl: odspResolvedUrl.siteUrl,
				itemId: odspResolvedUrl.itemId,
			};
		} else if (odspResolvedUrl.fileName) {
			const [, queryString] = odspResolvedUrl.url.split("?");
			const searchParams = new URLSearchParams(queryString);
			const location = getNewFileLocation(searchParams);
			createShareLinkParam = getSharingLinkParams(this.hostPolicy, searchParams);
			fileInfo = {
				type: "New",
				driveId: odspResolvedUrl.driveId,
				siteUrl: odspResolvedUrl.siteUrl,
				...location,
				filename: odspResolvedUrl.fileName,
				createLinkType: createShareLinkParam,
			};
		} else {
			throw new Error("A new or existing file must be specified to create container!");
		}

		if (isCombinedAppAndProtocolSummary(createNewSummary)) {
			const documentAttributes = getDocAttributesFromProtocolSummary(
				createNewSummary.tree[".protocol"],
			);
			if (documentAttributes?.sequenceNumber !== 0) {
				throw new Error("Seq number in detached ODSP container should be 0");
			}
		}

		const odspLogger = createOdspLogger(logger);

		const fileEntry: IFileEntry = {
			resolvedUrl: odspResolvedUrl,
			docId: odspResolvedUrl.hashedDocumentId,
			fileVersion: undefined,
		};
		const cacheAndTracker = createOdspCacheAndTracker(
			this.persistedCache,
			this.nonPersistentCache,
			fileEntry,
			odspLogger,
			clientIsSummarizer,
			this.requestHeaders,
		);

		return PerformanceEvent.timedExecAsync(
			odspLogger,
			{
				eventName: "CreateNew",
				isWithSummaryUpload: true,
				isWithParentFolderId: fileInfo.type === "New" && fileInfo.parentFolderId !== undefined,
				isWithSpecialFolder: fileInfo.type === "New" && fileInfo.specialFolder !== undefined,
				createShareLinkParam: createShareLinkParam
					? JSON.stringify(createShareLinkParam)
					: undefined,
				enableSingleRequestForShareLinkWithCreate:
					this.hostPolicy.enableSingleRequestForShareLinkWithCreate,
			},
			async (event) => {
				const getAuthHeader = toInstrumentedOdspStorageTokenFetcher(
					odspLogger,
					resolvedUrlData,
					this.getStorageToken,
					this.hostPolicy.propagateClaimsChallenges,
				);
				const _odspResolvedUrl = await useCreateNewModule(odspLogger, async (module) => {
					return isNewFileInfo(fileInfo)
						? module.createNewFluidFile(
								getAuthHeader,
								fileInfo,
								odspLogger,
								createNewSummary,
								cacheAndTracker.epochTracker,
								fileEntry,
								this.hostPolicy.cacheCreateNewSummary ?? true,
								!!this.hostPolicy.sessionOptions?.forceAccessTokenViaAuthorizationHeader,
								odspResolvedUrl.isClpCompliantApp,
								this.hostPolicy.enableSingleRequestForShareLinkWithCreate,
								odspResolvedUrl,
							)
						: module.createNewContainerOnExistingFile(
								getAuthHeader,
								fileInfo,
								odspLogger,
								createNewSummary,
								cacheAndTracker.epochTracker,
								fileEntry,
								this.hostPolicy.cacheCreateNewSummary ?? true,
								!!this.hostPolicy.sessionOptions?.forceAccessTokenViaAuthorizationHeader,
								odspResolvedUrl.isClpCompliantApp,
								odspResolvedUrl.fileMetadata?.eTag,
							);
				});
				const docService = this.createDocumentServiceCore(
					_odspResolvedUrl,
					odspLogger,
					cacheAndTracker,
					clientIsSummarizer,
				);
				event.end({
					docId: _odspResolvedUrl.hashedDocumentId,
				});
				return docService;
			},
		);
	}

	/**
	 * @param getStorageToken - function that can provide the storage token for a given site. This is
	 * is also referred to as the "Vroom" token in SPO.
	 * @param getWebsocketToken - function that can provide a token for accessing the web socket. This is also
	 * to as the "Push" token in SPO. If undefined then websocket token is expected to be returned with joinSession
	 * response payload.
	 * @param persistedCache - PersistedCache provided by host for use in this session.
	 * @param hostPolicy - Policy for storage provided by host.
	 */
	constructor(
		private readonly getStorageToken: TokenFetcher<OdspResourceTokenFetchOptions>,
		private readonly getWebsocketToken:
			| TokenFetcher<OdspResourceTokenFetchOptions>
			| undefined,
		protected persistedCache: IPersistedCache = new LocalPersistentCache(),
		hostPolicy: HostStoragePolicy = {},
	) {
		this.requestHeaders = copyRequestHeaders(hostPolicy.hostProvidedRequestHeaders);
		this.hostPolicy =
			this.requestHeaders === undefined
				? hostPolicy
				: { ...hostPolicy, hostProvidedRequestHeaders: this.requestHeaders };
		this.propagateClaimsChallenges = this.hostPolicy.propagateClaimsChallenges;
		if (this.hostPolicy.isolateSocketCache === true || this.requestHeaders !== undefined) {
			// create the key to separate the socket reuse cache
			this.socketReferenceKeyPrefix = uuid();
		}
		// Set enableRedeemFallback by default as true.
		this.hostPolicy.enableRedeemFallback = this.hostPolicy.enableRedeemFallback ?? true;
		this.hostPolicy.sessionOptions = {
			forceAccessTokenViaAuthorizationHeader: true,
			...this.hostPolicy.sessionOptions,
		};
	}

	/**
	 * The compatibility details of the ODSP Driver layer that is exposed to the Loader layer
	 * for validating Loader-Driver compatibility.
	 * @remarks This is for internal use only.
	 * The type of this should be ILayerCompatDetails. However, ILayerCompatDetails is internal and this class
	 * is currently marked as legacy alpha. So, using unknown here.
	 */
	public readonly ILayerCompatDetails?: unknown = odspDriverCompatDetailsForLoader;

	/**
	 * The requirements that the Loader layer must meet to be compatible with this ODSP Driver. This is exposed to
	 * the Loader layer so that it can validate Loader / Driver compatibility on this Driver's behalf (the Driver has
	 * no reference to the Loader to validate it directly).
	 * @remarks This is for internal use only.
	 * The type of this should be ILayerCompatSupportRequirements. However, ILayerCompatSupportRequirements is
	 * internal and this class is currently marked as legacy alpha. So, using unknown here.
	 */
	public readonly ILayerCompatSupportRequirements?: unknown =
		odspDriverCompatRequirementsForLoader;

	public async createDocumentService(
		resolvedUrl: IResolvedUrl,
		logger?: ITelemetryBaseLogger,
		clientIsSummarizer?: boolean,
	): Promise<IDocumentService> {
		return this.createDocumentServiceCore(
			resolvedUrl,
			createOdspLogger(logger),
			undefined,
			clientIsSummarizer,
		);
	}

	/**
	 * Creates a document service that reads its snapshot from the closest file version at or before
	 * the target and its deltas from the live document, materializing a requested sequence number
	 * through replay.
	 *
	 * @param resolvedUrl - The resolved ODSP {@link @fluidframework/driver-definitions#IResolvedUrl}.
	 * @param targetSequenceNumber - The sequence number at which to materialize the document. See
	 * {@link @fluidframework/container-loader#ILoadContainerToSequenceNumberProps.loadToSequenceNumber}.
	 * @param logger - Optional {@link @fluidframework/core-interfaces#ITelemetryBaseLogger}.
	 * @param clientIsSummarizer - Whether to apply summarizer policies and telemetry to the
	 * underlying document services. Defaults to `false`.
	 * @returns A read-only {@link @fluidframework/driver-definitions#IDocumentService} materialized
	 * at the requested sequence number.
	 */
	public readonly createPointInTimeDocumentService?: IPointInTimeDocumentServiceFactory["createPointInTimeDocumentService"];

	protected async createDocumentServiceCore(
		resolvedUrl: IResolvedUrl,
		odspLogger: ITelemetryBaseLogger,
		cacheAndTrackerArg?: ICacheAndTracker,
		clientIsSummarizer?: boolean,
	): Promise<IDocumentService> {
		const extLogger = createChildLogger({ logger: odspLogger });
		const odspResolvedUrl = getOdspResolvedUrl(resolvedUrl);
		const resolvedUrlData: IOdspUrlParts = {
			siteUrl: odspResolvedUrl.siteUrl,
			driveId: odspResolvedUrl.driveId,
			itemId: odspResolvedUrl.itemId,
		};

		const cacheAndTracker =
			cacheAndTrackerArg ??
			createOdspCacheAndTracker(
				this.persistedCache,
				this.nonPersistentCache,
				{
					resolvedUrl: odspResolvedUrl,
					docId: odspResolvedUrl.hashedDocumentId,
					fileVersion: odspResolvedUrl.fileVersion,
				},
				extLogger,
				clientIsSummarizer,
				this.requestHeaders,
			);

		const storageTokenFetcher = toInstrumentedOdspStorageTokenFetcher(
			extLogger,
			resolvedUrlData,
			this.getStorageToken,
			this.hostPolicy.propagateClaimsChallenges,
		);

		const webSocketTokenFetcher =
			this.getWebsocketToken === undefined
				? undefined
				: async (options: TokenFetchOptions): Promise<string | null> =>
						// websocket expects a plain token
						toInstrumentedOdspTokenFetcher(
							extLogger,
							resolvedUrlData,
							this.getWebsocketToken!,
							false /* throwOnNullToken */,
							true /* returnPlainToken */,
							this.hostPolicy.propagateClaimsChallenges,
						)(options, "GetWebsocketToken");

		return OdspDocumentService.create(
			resolvedUrl,
			storageTokenFetcher,
			webSocketTokenFetcher,
			extLogger,
			cacheAndTracker.cache,
			this.hostPolicy,
			cacheAndTracker.epochTracker,
			this.socketReferenceKeyPrefix,
			clientIsSummarizer,
		);
	}
}

/**
 * Gets the location of the folder in which to create a new file from the query parameters of a create-new request URL.
 * @throws An `Error` if the parameters don't identify exactly one folder by its path,
 * a non-empty item ID, or a non-empty special-folder alias.
 */
function getNewFileLocation(searchParams: URLSearchParams): NewFileLocation {
	const filePath = tryGetNewFilePath(searchParams);
	const parentFolderId = tryGetNewFileParentFolderId(searchParams);
	const specialFolder = tryGetNewFileSpecialFolder(searchParams);
	if (specialFolder !== undefined) {
		if (filePath !== undefined || parentFolderId !== undefined) {
			throw new Error(
				"Only one of a file path, a parent folder ID or a special folder can be provided to create a new file",
			);
		}
		if (specialFolder === "") {
			throw new Error("The special folder for a new file must not be empty");
		}
		return { specialFolder };
	}
	if (parentFolderId === undefined) {
		if (filePath === undefined) {
			throw new Error(
				"Either a file path, a parent folder ID or a special folder must be provided to create a new file",
			);
		}
		return { filePath };
	}
	if (filePath !== undefined) {
		throw new Error(
			"Only one of a file path, a parent folder ID or a special folder can be provided to create a new file",
		);
	}
	if (parentFolderId === "") {
		throw new Error("The parent folder ID for a new file must not be empty");
	}
	return { parentFolderId };
}

/**
 * Extract the sharing link kind from the resolved URL's query paramerters
 */
function getSharingLinkParams(
	hostPolicy: HostStoragePolicy,
	searchParams: URLSearchParams,
): ISharingLinkKind | undefined {
	// extract request parameters for creation of sharing link (if provided) if the feature is enabled
	let createShareLinkParam: ISharingLinkKind | undefined;
	if (hostPolicy.enableSingleRequestForShareLinkWithCreate) {
		const createLinkScope = searchParams.get("createLinkScope");
		const createLinkRole = searchParams.get("createLinkRole");
		if (createLinkScope && SharingLinkScope[createLinkScope]) {
			createShareLinkParam = {
				// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
				scope: SharingLinkScope[createLinkScope],
				...(createLinkRole && SharingLinkRole[createLinkRole]
					? // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
						{ role: SharingLinkRole[createLinkRole] }
					: {}),
			};
		}
	}
	return createShareLinkParam;
}
