/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { IRequest } from "@fluidframework/core-interfaces";
import { type ISummaryTree, SummaryType } from "@fluidframework/driver-definitions";
import type { IDocumentService } from "@fluidframework/driver-definitions/internal";
import {
	type IOdspResolvedUrl,
	OdspErrorTypes,
} from "@fluidframework/odsp-driver-definitions/internal";
import { MockLogger, isFluidError } from "@fluidframework/telemetry-utils/internal";

import {
	createOdspCreateContainerRequest,
	createOdspCreateContainerRequestFromOptions,
} from "../createOdspCreateContainerRequest.js";
import { LocalPersistentCache } from "../odspCache.js";
import { OdspDocumentServiceFactory } from "../odspDocumentServiceFactory.js";
import { OdspDriverUrlResolver } from "../odspDriverUrlResolver.js";
import { getHashedDocumentId } from "../odspPublicUtils.js";
import { getOdspResolvedUrl } from "../odspUtils.js";

import {
	mockFetchMultiple,
	mockFetchOk,
	mockFetchOkAndGetUrl,
	okResponse,
} from "./mockFetch.js";

describe("Odsp Create Container Test", () => {
	const siteUrl = "https://www.localhost.xxx";
	const driveId = "driveId";
	const filePath = "path";
	const fileName = "fileName";
	const logger = new MockLogger();
	let resolver: OdspDriverUrlResolver;
	let request: IRequest;

	const itemId = "fakeItemId";
	const expectedResponse = {
		context: "http://sp.devinstall/_api/v2.1/$metadata#",
		sequenceNumber: 1,
		sha: "shaxxshaxx",
		itemUrl: `http://fake.microsoft.com/_api/v2.1/drives/${driveId}/items/${itemId}`,
		driveId,
		itemId,
		id: "fakeSummaryHandle",
	};

	const odspDocumentServiceFactory = new OdspDocumentServiceFactory(
		async (_options) => "token",
		async (_options) => "token",
		new LocalPersistentCache(2000),
		{ snapshotOptions: { timeout: 2000 } },
	);

	const createSummary = (putAppTree: boolean, putProtocolTree: boolean): ISummaryTree => {
		const summary: ISummaryTree = {
			type: SummaryType.Tree,
			tree: {},
		};
		if (putAppTree) {
			summary.tree[".app"] = {
				type: SummaryType.Tree,
				tree: {},
			};
		}
		if (putProtocolTree) {
			summary.tree[".protocol"] = {
				type: SummaryType.Tree,
				tree: {
					attributes: {
						type: SummaryType.Blob,
						content: JSON.stringify({
							branch: "",
							minimumSequenceNumber: 0,
							sequenceNumber: 0,
						}),
					},
				},
			};
		}
		return summary;
	};

	const createService = async (
		summary: ISummaryTree,
		resolved: IOdspResolvedUrl,
	): Promise<IDocumentService> =>
		odspDocumentServiceFactory.createContainer(summary, resolved, logger);

	beforeEach(() => {
		resolver = new OdspDriverUrlResolver();
		request = createOdspCreateContainerRequest(siteUrl, driveId, filePath, fileName);
	});
	afterEach(() => {
		logger.assertMatchNone([{ category: "error" }]);
	});

	it("Check Document Service Successfully", async () => {
		const resolved = await resolver.resolve(request);
		const docID = await getHashedDocumentId(driveId, itemId);
		const summary = createSummary(true, true);
		const docService = await mockFetchOk(
			async () => odspDocumentServiceFactory.createContainer(summary, resolved, logger),
			expectedResponse,
			{ "x-fluid-epoch": "epoch1" },
		);
		const finalResolverUrl = getOdspResolvedUrl(docService.resolvedUrl);
		assert.strictEqual(finalResolverUrl.driveId, driveId, "Drive Id should match");
		assert.strictEqual(finalResolverUrl.itemId, itemId, "ItemId should match");
		assert.strictEqual(finalResolverUrl.siteUrl, siteUrl, "SiteUrl should match");
		assert.strictEqual(finalResolverUrl.hashedDocumentId, docID, "DocId should match");

		const url = `https://placeholder/placeholder/${docID}/`;
		const snapshotUrl = `${siteUrl}/_api/v2.1/drives/${driveId}/items/${itemId}/opStream/snapshots`;
		assert.strictEqual(finalResolverUrl.url, url, "Url should match");
		assert.strictEqual(
			finalResolverUrl.endpoints.snapshotStorageUrl,
			snapshotUrl,
			"Snapshot url should match",
		);
	});

	it("No App Summary", async () => {
		const resolved = await resolver.resolve(request);
		const summary = createSummary(false, true);
		await assert.rejects(
			createService(summary, resolved),
			"Doc service should not be created because there was no app summary",
		);
	});

	it("No protocol Summary", async () => {
		const resolved = await resolver.resolve(request);
		const summary = createSummary(true, false);
		await assert.rejects(
			createService(summary, resolved),
			"Doc service should not be created because there was no protocol summary",
		);
	});

	it("No item id in response from server", async () => {
		const resolved = await resolver.resolve(request);
		const summary = createSummary(true, true);

		try {
			await mockFetchMultiple(
				async () => createService(summary, resolved),
				[
					// Due to retry logic in getWithRetryForTokenRefresh() for OdspErrorTypes.incorrectServerResponse
					// Need to mock two calls
					async (): Promise<object> => okResponse({}, {}),
					async (): Promise<object> => okResponse({}, {}),
				],
			);
		} catch (error: unknown) {
			assert(isFluidError(error), "Error should be IFluidError");
			// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
			assert.strictEqual((error as any).statusCode, undefined, "Wrong error code");
			assert.strictEqual(
				error.errorType,
				OdspErrorTypes.incorrectServerResponse,
				"Error type should be correct",
			);
			assert.strictEqual(
				error.message,
				"ODSP CreateFile call returned no item ID",
				"Message should be correct",
			);
		}
	});

	describe("Creates the file in the requested folder", () => {
		const parentFolderId = "01VUXKMZBAWJETO47NOFDJ6F4ALDI23UL5";
		const testCases = [
			{
				folder: "the folder at the file path",
				createRequest: (): IRequest =>
					createOdspCreateContainerRequest(siteUrl, driveId, filePath, fileName),
				fileItemPath: `items/root:%2F${filePath}/${fileName}`,
				isWithParentFolderId: false,
				isWithSpecialFolder: false,
			},
			{
				folder: "the folder with the parent folder ID",
				createRequest: (): IRequest =>
					createOdspCreateContainerRequestFromOptions({
						siteUrl,
						driveId,
						parentFolderId,
						fileName,
					}),
				fileItemPath: `items/${parentFolderId}:/${fileName}`,
				isWithParentFolderId: true,
				isWithSpecialFolder: false,
			},
			{
				folder: "the special folder",
				createRequest: (): IRequest =>
					createOdspCreateContainerRequestFromOptions({
						siteUrl,
						driveId,
						specialFolder: "approot",
						fileName,
					}),
				fileItemPath: `special/approot:/${fileName}`,
				isWithParentFolderId: false,
				isWithSpecialFolder: true,
			},
			{
				folder: "the special folder with an empty path",
				createRequest: (): IRequest =>
					createOdspCreateContainerRequestFromOptions({
						siteUrl,
						driveId,
						specialFolder: "approot",
						filePath: "",
						fileName,
					}),
				fileItemPath: `special/approot:/${fileName}`,
				isWithParentFolderId: false,
				isWithSpecialFolder: true,
			},
			{
				folder: "a nested folder relative to the special folder",
				createRequest: (): IRequest =>
					createOdspCreateContainerRequestFromOptions({
						siteUrl,
						driveId,
						specialFolder: "approot",
						filePath: "Drafts/Run 5 #&%",
						fileName,
					}),
				fileItemPath: `special/approot:%2FDrafts%2FRun%205%20%23%26%25/${fileName}`,
				isWithParentFolderId: false,
				isWithSpecialFolder: true,
			},
		];
		for (const {
			folder,
			createRequest,
			fileItemPath,
			isWithParentFolderId,
			isWithSpecialFolder,
		} of testCases) {
			it(`Should create the file in ${folder}`, async () => {
				const resolved = await resolver.resolve(createRequest());
				const { result: docService, url } = await mockFetchOkAndGetUrl(
					async () => createService(createSummary(true, true), resolved),
					expectedResponse,
					{ "x-fluid-epoch": "epoch1" },
				);
				assert.strictEqual(
					url,
					`${siteUrl}/_api/v2.1/drives/${driveId}/${fileItemPath}:/opStream/snapshots/snapshot?ump=1`,
					"Create file url should match",
				);
				assert.strictEqual(
					getOdspResolvedUrl(docService.resolvedUrl).itemId,
					itemId,
					"ItemId should match",
				);
				logger.assertMatchAny(
					[
						{
							eventName: "OdspDriver:CreateNew_end",
							isWithParentFolderId,
							isWithSpecialFolder,
						},
					],
					undefined /* message */,
					false /* inlineDetailsProp */,
					false /* clearEventsAfterCheck */,
				);
			});
		}
	});

	describe("Rejects a new file request without exactly one valid folder", () => {
		const testCases = [
			{
				folder: "no folder",
				query: "",
				message:
					"Either a file path, a parent folder ID or a special folder must be provided to create a new file",
			},
			{
				folder: "both a file path and a parent folder ID",
				query: "&path=path&parentFolderId=id",
				message: "A parent folder ID cannot be combined with a file path or special folder",
			},
			{
				folder: "an empty parent folder ID",
				query: "&parentFolderId=",
				message: "The parent folder ID for a new file must not be empty",
			},
			{
				folder: "an empty special-folder alias",
				query: "&specialFolder=",
				message: "The special folder for a new file must not be empty",
			},
			{
				folder: "an empty special-folder alias with a path",
				query: "&specialFolder=&path=Drafts",
				message: "The special folder for a new file must not be empty",
			},
			{
				folder: "both a special folder and a parent folder ID",
				query: "&specialFolder=approot&parentFolderId=id",
				message: "A parent folder ID cannot be combined with a file path or special folder",
			},
		];
		for (const { folder, query, message } of testCases) {
			it(`Should reject a request with ${folder}`, async () => {
				// The resolver rejects these requests, so modify a resolved URL to reach the factory's checks.
				const resolved: IOdspResolvedUrl = {
					...(await resolver.resolve(request)),
					url: `https://placeholder?driveId=${driveId}${query}`,
				};
				await assert.rejects(createService(createSummary(true, true), resolved), {
					message,
				});
			});
		}
	});
});
