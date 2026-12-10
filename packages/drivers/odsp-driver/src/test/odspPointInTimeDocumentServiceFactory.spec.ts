/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { ITelemetryBaseLogger } from "@fluidframework/core-interfaces";
import type { IDocumentService } from "@fluidframework/driver-definitions/internal";
import { NonRetryableError } from "@fluidframework/driver-utils/internal";
import {
	OdspErrorTypes,
	type IOdspResolvedUrl,
	type OdspResourceTokenFetchOptions,
	type TokenFetcher,
} from "@fluidframework/odsp-driver-definitions/internal";
import { createChildLogger, MockLogger } from "@fluidframework/telemetry-utils/internal";

import { ClpCompliantAppHeader } from "../contractsPublic.js";
import { EpochTracker, type ICacheAndTracker } from "../epochTracker.js";
import { LocalPersistentCache } from "../odspCache.js";
import {
	createLocalOdspDocumentServiceFactory,
	createOdspDocumentServiceFactory,
	type OdspDocumentServiceFactory,
} from "../odspDocumentServiceFactory.js";
import type { IOdspPointInTimeDocumentServiceImplementationProps } from "../odspDocumentServiceFactoryCore.js";
import { OdspDriverUrlResolver } from "../odspDriverUrlResolver.js";
import { getHashedDocumentId } from "../odspPublicUtils.js";
import { createPointInTimeDocumentService } from "../pointInTime.js";
import {
	createPointInTimeDocumentServiceCore,
	// eslint-disable-next-line import-x/no-internal-modules -- tests target the feature implementation directly
} from "../pointInTimeDriver/createPointInTimeDocumentService.js";
// eslint-disable-next-line import-x/no-internal-modules -- tests target the composed PIT service directly
import { OdspPointInTimeDocumentService } from "../pointInTimeDriver/odspPointInTimeDocumentService.js";
import type { BaseForSeq, IOdspVersionManager } from "../odspVersionManager/index.js";

import { mockFetchMultiple, type MockResponseFactory, okResponse } from "./mockFetch.js";

describe("OdspPointInTimeDocumentServiceFactory", () => {
	const siteUrl = "https://microsoft.sharepoint.com";
	const driveId = "driveId";
	const itemId = "itemId";
	const getStorageToken: TokenFetcher<OdspResourceTokenFetchOptions> = async () => "******";

	async function makeResolvedUrl(fileVersion?: string): Promise<IOdspResolvedUrl> {
		const hashedDocumentId = await getHashedDocumentId(driveId, itemId);
		return {
			odspResolvedUrl: true,
			siteUrl,
			driveId,
			itemId,
			hashedDocumentId,
			fileVersion,
			dataStorePath: undefined,
		} as unknown as IOdspResolvedUrl;
	}

	function fakeDocumentService(onDispose?: () => void): IDocumentService {
		const service = {
			on() {
				return service;
			},
			off() {
				return service;
			},
			dispose() {
				onDispose?.();
			},
		};
		return service as unknown as IDocumentService;
	}

	it("does not expose point-in-time loading unless the consumer injects it", () => {
		const factory = createOdspDocumentServiceFactory({
			getStorageToken,
			getWebsocketToken: undefined,
		});
		assert.equal(factory.createPointInTimeDocumentService, undefined);
	});

	it("exposes and invokes the consumer-injected implementation", async () => {
		const resolvedUrl = await makeResolvedUrl();
		const expectedService = fakeDocumentService();
		const persistedCache = new LocalPersistentCache();
		let capturedProps: IOdspPointInTimeDocumentServiceImplementationProps | undefined;
		const factory = createOdspDocumentServiceFactory({
			getStorageToken,
			getWebsocketToken: undefined,
			persistedCache,
			hostPolicy: { propagateClaimsChallenges: true },
			pointInTimeDocumentServiceImplementation: async (props) => {
				capturedProps = props;
				return expectedService;
			},
		});

		const result = await factory.createPointInTimeDocumentService?.(resolvedUrl, 42);
		assert.equal(result, expectedService);
		assert.equal(capturedProps?.resolvedUrl, resolvedUrl);
		assert.equal(capturedProps?.targetSequenceNumber, 42);
		assert.equal(capturedProps?.getStorageToken, getStorageToken);
		assert.equal(capturedProps?.persistedCache, persistedCache);
		assert.equal(capturedProps?.propagateClaimsChallenges, true);
		assert.equal(typeof capturedProps?.createDocumentService, "function");
	});

	it("does not expose point-in-time loading on the local factory", () => {
		const factory = createLocalOdspDocumentServiceFactory(new Uint8Array());
		assert.equal(
			(factory as { createPointInTimeDocumentService?: unknown })
				.createPointInTimeDocumentService,
			undefined,
		);
	});

	describe("sealed version metadata across loads", () => {
		const versions = "versions";
		const snapshot = "opStream/snapshots/trees/latest";
		const sequence = `versions/1.0/${snapshot}?blobs=2`;
		const sealedEpoch = `versions/1.0/${snapshot}?blobs=0`;
		const liveEpoch = `${snapshot}?blobs=0`;
		const cold = [versions, sequence, liveEpoch, sealedEpoch];
		const warm = [versions, liveEpoch];

		function makeFactory(
			persistedCache = new LocalPersistentCache(),
		): OdspDocumentServiceFactory {
			return createOdspDocumentServiceFactory({
				getStorageToken,
				getWebsocketToken: undefined,
				persistedCache,
				pointInTimeDocumentServiceImplementation: createPointInTimeDocumentService,
			});
		}

		async function load(
			factory: OdspDocumentServiceFactory,
			file: string,
			expectedReads: string[],
			isClpCompliantApp: boolean,
			currentEpoch = "original",
		): Promise<void> {
			const resolvedUrl = await new OdspDriverUrlResolver().resolve({
				url: `${siteUrl}?driveId=${driveId}&itemId=${file}&path=/`,
				headers: { [ClpCompliantAppHeader.isClpCompliantApp]: isClpCompliantApp },
			});
			const remaining = new Set(expectedReads);
			const respond: MockResponseFactory = async (headers, url) => {
				const path = url?.split(`/items/${file}/`)[1];
				assert(path !== undefined && remaining.delete(path), `Unexpected request: ${url}`);
				assert.equal(
					headers?.["x-clp-compliant-app"],
					isClpCompliantApp ? "true" : undefined,
				);
				if (path === versions) {
					return okResponse({}, { value: [{ id: "2.0" }, { id: "1.0" }] });
				}
				if (path === sequence) {
					return okResponse(
						{ "content-type": "application/json" },
						{ trees: [{ id: "base", entries: [], sequenceNumber: 5 }] },
					);
				}
				return okResponse(
					{ "x-fluid-epoch": path === liveEpoch ? currentEpoch : "original" },
					new Uint8Array(0),
				);
			};
			await mockFetchMultiple(
				async () => {
					assert(factory.createPointInTimeDocumentService !== undefined);
					const service = await factory.createPointInTimeDocumentService(resolvedUrl, 8);
					service.dispose();
				},
				expectedReads.map(() => respond),
			);
		}

		it("reuses sealed metadata but still detects a change to the live epoch", async () => {
			const factory = makeFactory();
			await load(factory, itemId, cold, true);
			await load(factory, itemId, warm, true);
			await assert.rejects(load(factory, itemId, warm, true, "restored"), {
				errorType: OdspErrorTypes.fileOverwrittenInStorage,
			});
		});

		it("does not reuse metadata across files or across factories with the same persisted cache", async () => {
			const persistedCache = new LocalPersistentCache();
			const factory = makeFactory(persistedCache);
			await load(factory, itemId, cold, false);
			await load(factory, "another-item", cold, false);
			await load(makeFactory(persistedCache), itemId, cold, false);
		});
	});

	function makeImplementationProps(
		resolvedUrl: IOdspResolvedUrl,
		createDocumentService: IOdspPointInTimeDocumentServiceImplementationProps["createDocumentService"],
		logger?: ITelemetryBaseLogger,
	): IOdspPointInTimeDocumentServiceImplementationProps {
		return {
			resolvedUrl,
			targetSequenceNumber: 8,
			...(logger === undefined ? {} : { logger }),
			persistedCache: new LocalPersistentCache(),
			getStorageToken,
			createDocumentService,
		};
	}

	it("shares one epoch tracker across version selection and both document services", async () => {
		const resolvedUrl = await makeResolvedUrl();
		const recoverableResolvedUrl = await makeResolvedUrl("42.0");
		const logger = new MockLogger();
		let versionManagerEpochTracker: EpochTracker | undefined;
		const manager: IOdspVersionManager = {
			findBaseForSeq: async (): Promise<BaseForSeq> => ({
				kind: "found",
				base: {
					versionId: "42.0",
					sequenceNumber: 5,
					lastModifiedDateTime: "2026-01-01T00:00:00Z",
				},
				versionsProbed: 2,
				sequenceNumberFetchCount: 2,
			}),
		};
		const capturedCacheAndTrackers: ICacheAndTracker[] = [];
		const result = await createPointInTimeDocumentServiceCore(
			makeImplementationProps(
				resolvedUrl,
				async (_url, _logger, cacheAndTracker) => {
					capturedCacheAndTrackers.push(cacheAndTracker);
					return fakeDocumentService();
				},
				logger,
			),
			{
				createVersionManager: (_url, _logger, epochTracker) => {
					versionManagerEpochTracker = epochTracker;
					return manager;
				},
				resolveFileVersion: () => recoverableResolvedUrl,
			},
		);

		assert.ok(result instanceof OdspPointInTimeDocumentService);
		assert.equal(capturedCacheAndTrackers.length, 2);
		assert.equal(capturedCacheAndTrackers[0], capturedCacheAndTrackers[1]);
		assert.equal(versionManagerEpochTracker, capturedCacheAndTrackers[0]?.epochTracker);
		logger.assertMatch([
			{
				eventName: "OdspDriver:VersionMarkBaseVersionSelection",
				outcome: "succeeded",
				versionsProbed: 2,
				sequenceNumberFetchCount: 2,
			},
		]);
	});

	it("reports classified failures during base-version selection", async () => {
		const resolvedUrl = await makeResolvedUrl();
		const logger = new MockLogger();
		const error = new NonRetryableError(
			"lineage mismatch",
			OdspErrorTypes.fileOverwrittenInStorage,
			{
				driverVersion: undefined,
				versionMarkAvailabilityOutcome: "lineageMismatch",
			},
		);

		await assert.rejects(
			createPointInTimeDocumentServiceCore(
				makeImplementationProps(
					resolvedUrl,
					async () => assert.fail("document services must not be created"),
					logger,
				),
				{
					createVersionManager: () => ({
						findBaseForSeq: async () => {
							throw error;
						},
					}),
				},
			),
			(candidate) => candidate === error,
		);

		logger.assertMatch([
			{
				eventName: "OdspDriver:VersionMarkBaseVersionSelection",
				category: "error",
				outcome: "failed",
				error: "lineage mismatch",
				errorType: OdspErrorTypes.fileOverwrittenInStorage,
				availabilityOutcome: "lineageMismatch",
			},
		]);
	});

	it("disposes the recoverable service when live service creation fails", async () => {
		const resolvedUrl = await makeResolvedUrl();
		const recoverableResolvedUrl = await makeResolvedUrl("42.0");
		const liveServiceError = new Error("live service creation failed");
		let createDocumentServiceCalls = 0;
		let recoverableDisposeCount = 0;

		await assert.rejects(
			createPointInTimeDocumentServiceCore(
				makeImplementationProps(resolvedUrl, async () => {
					createDocumentServiceCalls++;
					if (createDocumentServiceCalls === 1) {
						return fakeDocumentService(() => {
							recoverableDisposeCount++;
						});
					}
					throw liveServiceError;
				}),
				{
					createVersionManager: () => ({
						findBaseForSeq: async (): Promise<BaseForSeq> => ({
							kind: "found",
							base: {
								versionId: "42.0",
								sequenceNumber: 5,
								lastModifiedDateTime: "2026-01-01T00:00:00Z",
							},
							versionsProbed: 2,
							sequenceNumberFetchCount: 2,
						}),
					}),
					resolveFileVersion: () => recoverableResolvedUrl,
				},
			),
			(error: unknown) => {
				assert.equal(error, liveServiceError, "the live service error should be preserved");
				return true;
			},
		);

		assert.equal(createDocumentServiceCalls, 2);
		assert.equal(recoverableDisposeCount, 1);
	});

	it("preserves routing metadata when resolving a recoverable version", async () => {
		const resolvedUrl: IOdspResolvedUrl = {
			...(await makeResolvedUrl()),
			dataStorePath: "/data/store",
			codeHint: { containerPackageName: "test-package" },
			isClpCompliantApp: true,
		};
		const documentServiceUrls: IOdspResolvedUrl[] = [];
		await createPointInTimeDocumentServiceCore(
			makeImplementationProps(resolvedUrl, async (url) => {
				documentServiceUrls.push(url as IOdspResolvedUrl);
				return fakeDocumentService();
			}),
			{
				createVersionManager: () => ({
					findBaseForSeq: async (): Promise<BaseForSeq> => ({
						kind: "found",
						base: {
							versionId: "42.0",
							sequenceNumber: 5,
							lastModifiedDateTime: "2026-01-01T00:00:00Z",
						},
						versionsProbed: 2,
						sequenceNumberFetchCount: 2,
					}),
				}),
			},
		);

		assert.equal(documentServiceUrls.length, 2);
		assert.equal(documentServiceUrls[0]?.fileVersion, "42.0");
		assert.equal(documentServiceUrls[0]?.dataStorePath, "/data/store");
		assert.equal(documentServiceUrls[0]?.codeHint?.containerPackageName, "test-package");
		assert.equal(documentServiceUrls[0]?.isClpCompliantApp, true);
		assert.equal(documentServiceUrls[1], resolvedUrl);
	});

	for (const oldestResolvedSeq of [undefined, 5]) {
		it(`reports when no recoverable base exists${
			oldestResolvedSeq === undefined ? "" : " and includes the oldest sequence"
		}`, async () => {
			const resolvedUrl = await makeResolvedUrl();
			const logger = new MockLogger();
			let createDocumentServiceCalls = 0;
			await assert.rejects(
				async () =>
					createPointInTimeDocumentServiceCore(
						makeImplementationProps(
							resolvedUrl,
							async () => {
								createDocumentServiceCalls++;
								return fakeDocumentService();
							},
							logger,
						),
						{
							createVersionManager: () => ({
								findBaseForSeq: async (): Promise<BaseForSeq> =>
									oldestResolvedSeq === undefined
										? {
												kind: "noBaseVersion",
												versionsProbed: 0,
												sequenceNumberFetchCount: 0,
											}
										: {
												kind: "noBaseVersion",
												oldestResolvedSeq,
												versionsProbed: 3,
												sequenceNumberFetchCount: 3,
											},
							}),
						},
					),
				(error: Error) => {
					assert.match(error.message, /No ODSP file version is available at or before/);
					if (oldestResolvedSeq === undefined) {
						assert.doesNotMatch(error.message, /oldest resolved file version/);
					} else {
						assert.match(error.message, /oldest resolved file version.*5/);
					}
					return true;
				},
			);
			assert.equal(createDocumentServiceCalls, 0);
			logger.assertMatch([
				{
					eventName: "OdspDriver:VersionMarkBaseVersionSelection",
					category: "error",
					outcome: "failed",
					availabilityOutcome: "baseVersionMissing",
					oldestResolvedSequenceNumber: oldestResolvedSeq,
					versionsProbed: oldestResolvedSeq === undefined ? 0 : 3,
					sequenceNumberFetchCount: oldestResolvedSeq === undefined ? 0 : 3,
				},
			]);
		});
	}

	it("the shared epoch tracker rejects reads from a divergent lineage", async () => {
		const resolvedUrl = await makeResolvedUrl();
		const tracker = new EpochTracker(
			new LocalPersistentCache(),
			{ docId: resolvedUrl.hashedDocumentId, resolvedUrl },
			createChildLogger(),
		);
		tracker.setEpoch("epoch-A", false, "treesLatest");
		await assert.rejects(
			async () => tracker.validateEpoch("epoch-B", "ops"),
			/epoch mismatch/i,
		);
		await tracker.validateEpoch("epoch-A", "ops");
		await tracker.removeEntries().catch(() => {});
	});
});
