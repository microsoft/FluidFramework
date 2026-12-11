/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { IRequest } from "@fluidframework/core-interfaces";
import { DriverHeader } from "@fluidframework/driver-definitions/internal";
import {
	SharingLinkRole,
	SharingLinkScope,
} from "@fluidframework/odsp-driver-definitions/internal";
import { validateUsageError } from "@fluidframework/test-runtime-utils/internal";

import {
	type OdspCreateContainerRequestOptions,
	createOdspCreateContainerRequest,
	createOdspCreateContainerRequestFromOptions,
} from "../createOdspCreateContainerRequest.js";
import { createOdspUrl } from "../createOdspUrl.js";
import { OdspDriverUrlResolver, decodeOdspUrl } from "../odspDriverUrlResolver.js";
import { getLocatorFromOdspUrl, storeLocatorInOdspUrl } from "../odspFluidFileLink.js";
import { getHashedDocumentId } from "../odspPublicUtils.js";

describe("Odsp Driver Resolver", () => {
	const siteUrl = "https://localhost";
	const driveId = "driveId";
	const filePath = "path";
	const fileName = "fileName";
	const packageName = "packageName";
	let resolver: OdspDriverUrlResolver;
	let request: IRequest;

	beforeEach(() => {
		resolver = new OdspDriverUrlResolver();
		request = createOdspCreateContainerRequest(siteUrl, driveId, filePath, fileName);
	});

	it("Can create new request", async () => {
		assert.strictEqual(
			// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
			request.headers?.[DriverHeader.createNew].fileName,
			fileName,
			"Request should contain fileName",
		);
		const url = `${siteUrl}?driveId=${encodeURIComponent(driveId)}&path=${encodeURIComponent(
			filePath,
		)}`;
		assert.strictEqual(request.url, url, "Request url should match");
	});

	it("Should resolve createNew request", async () => {
		const resolvedUrl = await resolver.resolve(request);
		assert.strictEqual(resolvedUrl.fileName, fileName, "FileName should be equal");
		assert.strictEqual(resolvedUrl.driveId, driveId, "Drive id should be equal");
		assert.strictEqual(resolvedUrl.siteUrl, siteUrl, "SiteUrl should be equal");
		assert.strictEqual(resolvedUrl.itemId, "", "Item id should be absent");
		assert.strictEqual(resolvedUrl.hashedDocumentId, "", "No doc id should be present");
		assert.strictEqual(
			resolvedUrl.endpoints.snapshotStorageUrl,
			"",
			"Snapshot url should be empty",
		);

		const [, queryString] = request.url.split("?");
		const searchParams = new URLSearchParams(queryString);
		assert.strictEqual(searchParams.get("path"), filePath, "filePath should match");
		assert.strictEqual(searchParams.get("driveId"), driveId, "Drive id should match");
	});

	it("Should resolve url with a data store", async () => {
		const resolvedUrl = await resolver.resolve(request);
		const expected = {
			endpoints: {
				snapshotStorageUrl: "",
				attachmentGETStorageUrl: "",
				attachmentPOSTStorageUrl: "",
				deltaStorageUrl: "",
			},
			tokens: {},
			type: "fluid",
			odspResolvedUrl: true,
			id: "odspCreateNew",
			url: "https://https://localhost?driveId=driveId&path=path&version=null",
			siteUrl: "https://localhost",
			hashedDocumentId: "",
			driveId: "driveId",
			itemId: "",
			fileName: "fileName",
			fileVersion: undefined,
			summarizer: false,
			codeHint: { containerPackageName: undefined },
			shareLinkInfo: undefined,
			isClpCompliantApp: undefined,
		};
		assert.deepStrictEqual(resolvedUrl, expected);
		const response = await resolver.getAbsoluteUrl(resolvedUrl, "/datastore");

		const [url, queryString] = response?.split("?") ?? [];
		const searchParams = new URLSearchParams(queryString);
		assert.strictEqual(searchParams.get("itemId"), resolvedUrl.itemId, "Item id should match");
		assert.strictEqual(searchParams.get("driveId"), driveId, "Drive Id should match");
		assert.strictEqual(searchParams.get("path"), "datastore", "Path should match");
		assert.strictEqual(url, `${siteUrl}`, "Url should match");
	});

	it("Should add codeHint if request contains containerPackageName", async () => {
		const newRequest = request;
		newRequest.url += `&containerPackageName=${encodeURIComponent(packageName)}`;
		const resolvedUrl = await resolver.resolve(request);

		assert.strictEqual(
			resolvedUrl.codeHint?.containerPackageName,
			packageName,
			"containerPackageName should match",
		);
	});

	it("Should resolve url with a string in the codeDetails package", async () => {
		const resolvedUrl = await resolver.resolve(request);
		const codeDetails = {
			package: packageName,
		};
		// codeDetails is cast to any for testing the IFluidCodeDetails approach
		const response = await resolver.getAbsoluteUrl(
			resolvedUrl,
			"/datastore",
			// eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
			codeDetails as any,
		);

		const [url, queryString] = response?.split("?") ?? [];
		const searchParams = new URLSearchParams(queryString);
		assert.strictEqual(searchParams.get("itemId"), resolvedUrl.itemId, "Item id should match");
		assert.strictEqual(searchParams.get("driveId"), driveId, "Drive Id should match");
		assert.strictEqual(searchParams.get("path"), "datastore", "Path should match");
		assert.strictEqual(
			searchParams.get("containerPackageName"),
			packageName,
			"ContainerPackageName should match",
		);
		assert.strictEqual(url, `${siteUrl}`, "Url should match");
	});

	it("should resolve and then getAbsoluteUrl should pick dataStorePath from resolvedUrl", async () => {
		const resolvedUrl1 = await resolver.resolve({
			url: createOdspUrl({
				driveId,
				itemId: "itemId",
				siteUrl,
				dataStorePath: "datastore",
				fileVersion: "0.1",
				appName: "app",
				containerPackageName: packageName,
			}),
		});
		const response = await resolver.getAbsoluteUrl(resolvedUrl1, "");

		const resolvedUrl2 = await resolver.resolve({ url: response });
		assert.strictEqual(resolvedUrl2.driveId, driveId, "Drive id should be equal");
		assert.strictEqual(
			resolvedUrl2.dataStorePath,
			"datastore",
			"DataStorePath should be equal",
		);
		assert.strictEqual(
			resolvedUrl2.codeHint?.containerPackageName,
			packageName,
			"DataStorePath should be equal",
		);
		assert.strictEqual(resolvedUrl2.siteUrl, siteUrl, "SiteUrl should be equal");
		assert.strictEqual(resolvedUrl2.itemId, "itemId", "Item id should be absent");
	});

	it("Should resolve url given container package info", async () => {
		const resolvedUrl = await resolver.resolve(request);
		const response = await resolver.getAbsoluteUrl(resolvedUrl, "/datastore", {
			name: packageName,
		});

		const [url, queryString] = response?.split("?") ?? [];
		const searchParams = new URLSearchParams(queryString);
		assert.strictEqual(searchParams.get("itemId"), resolvedUrl.itemId, "Item id should match");
		assert.strictEqual(searchParams.get("driveId"), driveId, "Drive Id should match");
		assert.strictEqual(searchParams.get("path"), "datastore", "Path should match");
		assert.strictEqual(
			searchParams.get("containerPackageName"),
			packageName,
			"ContainerPackageName should match",
		);
		assert.strictEqual(url, `${siteUrl}`, "Url should match");
	});

	it("Should resolve url with a IFluidPackage in the codeDetails package", async () => {
		const resolvedUrl = await resolver.resolve(request);
		const fluidPackage = {
			name: packageName,
			fluid: {},
		};
		const codeDetails = { package: fluidPackage };
		// codeDetails is cast to any for testing the IFluidCodeDetails approach
		const response = await resolver.getAbsoluteUrl(
			resolvedUrl,
			"/datastore",
			// eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
			codeDetails as any,
		);

		const [url, queryString] = response?.split("?") ?? [];
		const searchParams = new URLSearchParams(queryString);
		assert.strictEqual(searchParams.get("itemId"), resolvedUrl.itemId, "Item id should match");
		assert.strictEqual(searchParams.get("driveId"), driveId, "Drive Id should match");
		assert.strictEqual(searchParams.get("path"), "datastore", "Path should match");
		assert.strictEqual(
			searchParams.get("containerPackageName"),
			packageName,
			"ContainerPackageName should match",
		);
		assert.strictEqual(url, `${siteUrl}`, "Url should match");
	});

	it("Should resolve url with a codeHint in the resolved url", async () => {
		const newRequest = request;
		newRequest.url += `&containerPackageName=${encodeURIComponent(packageName)}`;
		const resolvedUrl = await resolver.resolve(request);
		const response = await resolver.getAbsoluteUrl(resolvedUrl, "/datastore");

		const [url, queryString] = response?.split("?") ?? [];
		const searchParams = new URLSearchParams(queryString);
		assert.strictEqual(searchParams.get("itemId"), resolvedUrl.itemId, "Item id should match");
		assert.strictEqual(searchParams.get("driveId"), driveId, "Drive Id should match");
		assert.strictEqual(searchParams.get("path"), "datastore", "Path should match");
		assert.strictEqual(
			searchParams.get("containerPackageName"),
			packageName,
			"ContainerPackageName should match",
		);
		assert.strictEqual(url, `${siteUrl}`, "Url should match");
	});

	it("Should resolve url with empty file path", async () => {
		// Arrange
		const testFilePath = "";
		request = createOdspCreateContainerRequest(siteUrl, driveId, testFilePath, fileName);

		// Act
		const resolvedUrl = await resolver.resolve(request);

		// Assert
		assert.strictEqual(resolvedUrl.fileName, fileName, "FileName should be equal");
		assert.strictEqual(resolvedUrl.driveId, driveId, "Drive id should be equal");
		assert.strictEqual(resolvedUrl.siteUrl, siteUrl, "SiteUrl should be equal");
		assert.strictEqual(resolvedUrl.itemId, "", "Item id should be absent");
		assert.strictEqual(resolvedUrl.hashedDocumentId, "", "No doc id should be present");
		assert.strictEqual(
			resolvedUrl.endpoints.snapshotStorageUrl,
			"",
			"Snapshot url should be empty",
		);
		assert.strictEqual(
			resolvedUrl.codeHint?.containerPackageName,
			undefined,
			"Container Package Name should be undefined",
		);

		const [, queryString] = request.url.split("?");
		const searchParams = new URLSearchParams(queryString);
		assert.strictEqual(searchParams.get("path"), testFilePath, "filePath should match");
		assert.strictEqual(searchParams.get("driveId"), driveId, "Drive id should match");
	});

	it("Should resolve url with non-empty file path and item id", async () => {
		// Arrange
		const testFilePath = "data1";
		const itemId = "item1";
		const testRequest: IRequest = {
			url: `${siteUrl}?driveId=${driveId}&path=${testFilePath}&itemId=${itemId}`,
			headers: { createNew: { fileName: `${fileName}` } },
		};

		// Act
		const resolvedUrl = await resolver.resolve(testRequest);

		// Assert
		assert.strictEqual(resolvedUrl.fileName, fileName, "FileName should be equal");
		assert.strictEqual(resolvedUrl.driveId, driveId, "Drive id should be equal");
		assert.strictEqual(resolvedUrl.siteUrl, siteUrl, "SiteUrl should be equal");
		assert.strictEqual(resolvedUrl.itemId, "", "Item id should be absent");
		assert.strictEqual(resolvedUrl.hashedDocumentId, "", "No doc id should be present");
		assert.strictEqual(
			resolvedUrl.endpoints.snapshotStorageUrl,
			"",
			"Snapshot url should be empty",
		);

		const expectedResolvedUrl =
			`https://${siteUrl}?driveId=${driveId}&path=${testFilePath}&itemId=${itemId}` +
			`&version=null`;
		assert.strictEqual(resolvedUrl.url, expectedResolvedUrl, "resolved url is wrong");
	});

	it("Should resolve url with file path containing 3 data object ids", async () => {
		// Arrange
		const testFilePath = "data1/data2/data3";
		const itemId = "item1";
		const testRequest: IRequest = {
			url: `${siteUrl}?driveId=${driveId}&path=${testFilePath}&itemId=${itemId}`,
		};

		// Act
		const resolvedUrl = await resolver.resolve(testRequest);

		// Assert
		assert.strictEqual(resolvedUrl.fileName, "", "FileName should be absent");
		assert.strictEqual(resolvedUrl.driveId, driveId, "Drive id should be equal");
		assert.strictEqual(resolvedUrl.siteUrl, siteUrl, "SiteUrl should be equal");
		assert.strictEqual(resolvedUrl.itemId, itemId, "Item id should be equal");
		assert.strictEqual(
			resolvedUrl.hashedDocumentId,
			await getHashedDocumentId(driveId, itemId),
			"Doc id should be present",
		);
		assert.notStrictEqual(
			resolvedUrl.endpoints.snapshotStorageUrl,
			"",
			"Snapshot url should be present",
		);

		const expectedResolvedUrl =
			`https://placeholder/placeholder/${resolvedUrl.hashedDocumentId}/` + `${testFilePath}`;
		assert.strictEqual(resolvedUrl.url, expectedResolvedUrl, "resolved url is wrong");
	});

	it("Should resolve url with file path containing ending slashes", async () => {
		// Arrange
		const testFilePath = "data1/data2//";
		const itemId = "item1";
		const testRequest: IRequest = {
			url: `${siteUrl}?driveId=${driveId}&path=${testFilePath}&itemId=${itemId}`,
		};

		// Act
		const resolvedUrl = await resolver.resolve(testRequest);

		// Assert
		assert.strictEqual(resolvedUrl.fileName, "", "FileName should be absent");
		assert.strictEqual(resolvedUrl.driveId, driveId, "Drive id should be equal");
		assert.strictEqual(resolvedUrl.siteUrl, siteUrl, "SiteUrl should be equal");
		assert.strictEqual(resolvedUrl.itemId, itemId, "Item id should be equal");
		assert.strictEqual(
			resolvedUrl.hashedDocumentId,
			await getHashedDocumentId(driveId, itemId),
			"Doc id should be present",
		);
		assert.notStrictEqual(
			resolvedUrl.endpoints.snapshotStorageUrl,
			"",
			"Snapshot url should be present",
		);

		const expectedResolvedUrl =
			`https://placeholder/placeholder/${resolvedUrl.hashedDocumentId}/` + `${testFilePath}`;
		assert.strictEqual(resolvedUrl.url, expectedResolvedUrl, "resolved url is wrong");
	});

	it("Should resolve url with special characters", async () => {
		// Arrange
		const testFilePath = "data1/data2/!@$";
		const itemId = "item! @$";
		const testRequest: IRequest = {
			url: `${siteUrl}?driveId=${driveId}&path=${testFilePath}&itemId=${itemId}`,
		};

		// Act
		const resolvedUrl = await resolver.resolve(testRequest);

		// Assert
		assert.strictEqual(resolvedUrl.fileName, "", "FileName should be absent");
		assert.strictEqual(resolvedUrl.driveId, driveId, "Drive id should be equal");
		assert.strictEqual(resolvedUrl.siteUrl, siteUrl, "SiteUrl should be equal");
		assert.strictEqual(resolvedUrl.itemId, itemId, "Item id should be equal");
		assert.strictEqual(
			resolvedUrl.hashedDocumentId,
			await getHashedDocumentId(driveId, itemId),
			"Doc id should be present",
		);
		assert.notStrictEqual(
			resolvedUrl.endpoints.snapshotStorageUrl,
			"",
			"Snapshot url should be present",
		);

		const expectedResolvedUrl =
			`https://placeholder/placeholder/${resolvedUrl.hashedDocumentId}/` + `${testFilePath}`;
		assert.strictEqual(resolvedUrl.url, expectedResolvedUrl, "resolved url is wrong");
	});

	it("Should resolve url with URI encodable characters", async () => {
		const itemId = "item /";
		const driveId1 = "driveId {}[] ";
		const encodedUrl = createOdspUrl({
			siteUrl,
			driveId: driveId1,
			itemId,
			dataStorePath: "",
		});
		const decodedOdspUrl = decodeOdspUrl(encodedUrl);
		assert.strictEqual(itemId, decodedOdspUrl.itemId, "itemid should match");
		assert.strictEqual(driveId1, decodedOdspUrl.driveId, "driveId should match");

		const testUrl = new URL(siteUrl);
		storeLocatorInOdspUrl(testUrl, {
			driveId: driveId1,
			itemId,
			siteUrl,
			dataStorePath: "",
		});
		const decodedUrlLocator = getLocatorFromOdspUrl(testUrl);
		assert(decodedUrlLocator !== undefined, "locator should be present");
		assert.strictEqual(itemId, decodedUrlLocator.itemId, "itemid should match in locator");
		assert.strictEqual(driveId1, decodedUrlLocator.driveId, "driveId should match in locator");
	});

	it("resolves urls with datastore path in url path", async () => {
		const absoluteUrl = "https://localhost/datastore?driveId=driveId&itemId=&path=/";
		const resolvedUrl = await resolver.resolve({ url: absoluteUrl });

		assert.strictEqual(
			resolvedUrl.url,
			"https://placeholder/placeholder/AV5r7rhbMqs3T5cL8TUpqk6FpWldev0qKsKlnjkC5mg%3D/",
		);
	});

	it("Should resolve url with file version", async () => {
		// Arrange
		const testFilePath = "data1";
		const itemId = "item";
		const fileVersion = "285.0";
		const testRequest: IRequest = {
			url: `${siteUrl}?driveId=${driveId}&path=${testFilePath}&itemId=${itemId}&fileVersion=${fileVersion}`,
		};

		// Act
		const resolvedUrl = await resolver.resolve(testRequest);

		// Assert
		assert.strictEqual(resolvedUrl.fileName, "", "FileName should be absent");
		assert.strictEqual(resolvedUrl.driveId, driveId, "Drive id should be equal");
		assert.strictEqual(resolvedUrl.siteUrl, siteUrl, "SiteUrl should be equal");
		assert.strictEqual(resolvedUrl.itemId, itemId, "Item id should be equal");
		assert.strictEqual(
			resolvedUrl.hashedDocumentId,
			await getHashedDocumentId(driveId, itemId),
			"Doc id should be present",
		);
		assert.notStrictEqual(
			resolvedUrl.endpoints.snapshotStorageUrl,
			"",
			"Snapshot url should be present",
		);
		assert.strictEqual(resolvedUrl.fileVersion, fileVersion, "FileVersion should be equal");

		const expectedResolvedUrl =
			`https://placeholder/placeholder/${resolvedUrl.hashedDocumentId}/` + `${testFilePath}`;
		assert.strictEqual(resolvedUrl.url, expectedResolvedUrl, "resolved url is wrong");
	});
	it("Should create request with containerPackageName and resolve it", async () => {
		request = createOdspCreateContainerRequest(
			siteUrl,
			driveId,
			filePath,
			fileName,
			undefined,
			{ name: "testContainerPackageName" }, // Container package info variable,
		);
		const resolvedUrl = await resolver.resolve(request);
		assert.strictEqual(
			resolvedUrl.codeHint?.containerPackageName,
			"testContainerPackageName",
			"containerPackageName should match",
		);
	});

	describe("createOdspCreateContainerRequestFromOptions", () => {
		const parentFolderId = "01VUXKMZBAWJETO47NOFDJ6F4ALDI23UL5";

		it("Should create the same request as createOdspCreateContainerRequest for a file path", async () => {
			const createShareLinkType = {
				scope: SharingLinkScope.organization,
				role: SharingLinkRole.edit,
			};
			const containerPackageInfo = { name: packageName };
			// The empty path refers to the root of the drive, and the other path needs encoding.
			for (const folderPath of ["", "/Apps/Run 5 & more"]) {
				assert.deepStrictEqual(
					createOdspCreateContainerRequestFromOptions({
						siteUrl,
						driveId,
						filePath: folderPath,
						fileName,
						createShareLinkType,
						containerPackageInfo,
					}),
					createOdspCreateContainerRequest(
						siteUrl,
						driveId,
						folderPath,
						fileName,
						createShareLinkType,
						containerPackageInfo,
					),
					`Request for path "${folderPath}" should match`,
				);
			}
		});

		it("Should treat an explicitly undefined folder option as not provided", async () => {
			assert.deepStrictEqual(
				createOdspCreateContainerRequestFromOptions({
					siteUrl,
					driveId,
					fileName,
					filePath,
					parentFolderId: undefined,
				}),
				createOdspCreateContainerRequest(siteUrl, driveId, filePath, fileName),
				"Request for a file path should match",
			);
			assert.strictEqual(
				createOdspCreateContainerRequestFromOptions({
					siteUrl,
					driveId,
					fileName,
					filePath: undefined,
					parentFolderId,
				}).url,
				`${siteUrl}?driveId=${driveId}&parentFolderId=${parentFolderId}`,
				"Request url for a parent folder ID should match",
			);
		});

		it("Can create new request with a parent folder ID", async () => {
			const idRequest = createOdspCreateContainerRequestFromOptions({
				siteUrl,
				driveId,
				parentFolderId,
				fileName,
			});
			assert.strictEqual(
				// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
				idRequest.headers?.[DriverHeader.createNew].fileName,
				fileName,
				"Request should contain fileName",
			);
			assert.strictEqual(
				idRequest.url,
				`${siteUrl}?driveId=${driveId}&parentFolderId=${parentFolderId}`,
				"Request url should match",
			);
		});

		it("Should create request with a parent folder ID and all options and resolve it", async () => {
			const idRequest = createOdspCreateContainerRequestFromOptions({
				siteUrl,
				driveId,
				parentFolderId,
				fileName,
				createShareLinkType: {
					scope: SharingLinkScope.organization,
					role: SharingLinkRole.edit,
				},
				containerPackageInfo: { name: packageName },
			});
			assert.strictEqual(
				idRequest.url,
				`${siteUrl}?driveId=${driveId}&parentFolderId=${parentFolderId}` +
					`&containerPackageName=${packageName}&createLinkScope=organization&createLinkRole=edit`,
				"Request url should match",
			);

			const resolvedUrl = await resolver.resolve(idRequest);
			assert.strictEqual(resolvedUrl.fileName, fileName, "FileName should be equal");
			assert.strictEqual(resolvedUrl.driveId, driveId, "Drive id should be equal");
			assert.strictEqual(resolvedUrl.siteUrl, siteUrl, "SiteUrl should be equal");
			assert.strictEqual(resolvedUrl.itemId, "", "Item id should be absent");
			assert.strictEqual(
				resolvedUrl.codeHint?.containerPackageName,
				packageName,
				"containerPackageName should match",
			);
		});

		it("Encodes the parent folder ID so that it can't add query params", async () => {
			const unsafeParentFolderId = "id&path=other";
			const { searchParams } = new URL(
				createOdspCreateContainerRequestFromOptions({
					siteUrl,
					driveId,
					parentFolderId: unsafeParentFolderId,
					fileName,
				}).url,
			);
			assert.strictEqual(
				searchParams.get("parentFolderId"),
				unsafeParentFolderId,
				"parentFolderId should round-trip",
			);
			assert.strictEqual(searchParams.has("path"), false, "path should be absent");
		});

		for (const folderPath of [undefined, "", "Drafts/Run 5 #&%"]) {
			it(`Should preserve a special-folder destination with path ${JSON.stringify(folderPath)} and the other create options`, async () => {
				const specialFolderRequest = createOdspCreateContainerRequestFromOptions({
					siteUrl,
					driveId,
					specialFolder: "approot",
					filePath: folderPath,
					fileName,
					createShareLinkType: {
						scope: SharingLinkScope.organization,
						role: SharingLinkRole.edit,
					},
					containerPackageInfo: { name: packageName },
				});
				const pathQuery =
					folderPath === undefined ? "" : `&path=${encodeURIComponent(folderPath)}`;
				assert.strictEqual(
					specialFolderRequest.url,
					`${siteUrl}?driveId=${driveId}&specialFolder=approot${pathQuery}&containerPackageName=${packageName}&createLinkScope=organization&createLinkRole=edit`,
				);
				const resolvedUrl = await resolver.resolve(specialFolderRequest);
				assert.strictEqual(resolvedUrl.fileName, fileName);
				assert.strictEqual(resolvedUrl.driveId, driveId);
				assert.strictEqual(resolvedUrl.siteUrl, siteUrl);
				assert.strictEqual(resolvedUrl.itemId, "");
				const params = new URLSearchParams(resolvedUrl.url.split("?")[1]);
				assert.strictEqual(params.get("specialFolder"), "approot");
				assert.strictEqual(params.get("path"), folderPath ?? null);
				assert.strictEqual(params.has("parentFolderId"), false);
			});
		}

		it("Encodes the special-folder alias so that it can't add query params", async () => {
			const specialFolder = "app&path=other";
			const { searchParams } = new URL(
				createOdspCreateContainerRequestFromOptions({
					siteUrl,
					driveId,
					specialFolder,
					fileName,
				}).url,
			);
			assert.strictEqual(searchParams.get("specialFolder"), specialFolder);
			assert.strictEqual(searchParams.has("path"), false);
			assert.strictEqual(searchParams.has("parentFolderId"), false);
		});

		const invalidOptions: { description: string; options: object; message: string }[] = [
			{
				description: "both filePath and parentFolderId",
				options: { siteUrl, driveId, fileName, filePath, parentFolderId },
				message: "parentFolderId cannot be combined with filePath or specialFolder",
			},
			{
				description: "filePath and an empty parentFolderId",
				options: { siteUrl, driveId, fileName, filePath, parentFolderId: "" },
				message: "parentFolderId cannot be combined with filePath or specialFolder",
			},
			{
				description: "no folder selector",
				options: { siteUrl, driveId, fileName },
				message: "Either filePath, parentFolderId or specialFolder must be provided",
			},
			{
				description: "an empty parentFolderId",
				options: { siteUrl, driveId, fileName, parentFolderId: "" },
				message: "parentFolderId must not be empty",
			},
			{
				description: "an empty specialFolder",
				options: { siteUrl, driveId, fileName, specialFolder: "" },
				message: "specialFolder must not be empty",
			},
			{
				description: "an empty specialFolder with a filePath",
				options: { siteUrl, driveId, fileName, specialFolder: "", filePath: "Drafts" },
				message: "specialFolder must not be empty",
			},
			{
				description: "both specialFolder and parentFolderId",
				options: { siteUrl, driveId, fileName, specialFolder: "approot", parentFolderId },
				message: "parentFolderId cannot be combined with filePath or specialFolder",
			},
		];
		for (const { description, options, message } of invalidOptions) {
			it(`Should throw a usage error for ${description}`, async () => {
				assert.throws(
					() =>
						createOdspCreateContainerRequestFromOptions(
							// Callers that aren't type-checked can pass options that the type rejects.
							options as OdspCreateContainerRequestOptions,
						),
					validateUsageError(message),
				);
			});
		}
	});

	describe("Validates the folder of a createNew request", () => {
		const createNewRequest = (folderQuery: string): IRequest => ({
			url: `${siteUrl}?driveId=${driveId}&${folderQuery}`,
			headers: { [DriverHeader.createNew]: { fileName } },
		});

		it("Should resolve an empty path, which refers to the drive root", async () => {
			const resolvedUrl = await resolver.resolve(createNewRequest("path="));
			assert.strictEqual(resolvedUrl.fileName, fileName, "FileName should be equal");
		});

		const invalidFolderQueries = [
			{
				description: "both a path and a parent folder ID",
				query: "path=path&parentFolderId=id",
			},
			{
				description: "both a path and an empty parent folder ID",
				query: "path=path&parentFolderId=",
			},
			{ description: "an empty parent folder ID", query: "parentFolderId=" },
			{ description: "an empty special-folder alias", query: "specialFolder=" },
			{
				description: "an empty special-folder alias with a path",
				query: "specialFolder=&path=Drafts",
			},
			{
				description: "both a special folder and a parent folder ID",
				query: "specialFolder=approot&parentFolderId=id",
			},
			{ description: "no folder selector", query: "" },
		];
		for (const { description, query } of invalidFolderQueries) {
			it(`Should reject a request with ${description}`, async () => {
				await assert.rejects(resolver.resolve(createNewRequest(query)), {
					message: "Proper new file params should be there",
				});
			});
		}
	});
});
