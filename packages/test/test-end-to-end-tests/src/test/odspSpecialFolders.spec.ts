/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { bufferToString, stringToBuffer } from "@fluid-internal/client-utils";
import { OdspTestDriver } from "@fluid-private/test-drivers";
import { describeCompat } from "@fluid-private/test-version-utils";
import type { IContainer } from "@fluidframework/container-definitions/internal";
import type { IFluidHandle } from "@fluidframework/core-interfaces";
import type { IOdspResolvedUrl } from "@fluidframework/odsp-driver-definitions/internal";
import {
	createOdspCreateContainerRequestFromOptions,
	getApiRoot,
	getHeadersWithAuth,
	isOdspResolvedUrl,
} from "@fluidframework/odsp-driver/internal";
import {
	DataObjectFactoryType,
	type ITestContainerConfig,
	type ITestFluidObject,
	type ITestObjectProvider,
} from "@fluidframework/test-utils/internal";

interface DriveItem {
	id: string;
	name: string;
	parentReference?: { id: string };
}

describeCompat("ODSP special folder creation", "NoCompat", (getTestObjectProvider) => {
	const testContainerConfig: ITestContainerConfig = {
		fluidDataObjectType: DataObjectFactoryType.Test,
		runtimeOptions: {
			summaryOptions: { summaryConfigOverrides: { state: "disabled" } },
		},
	};
	let provider: ITestObjectProvider;
	let driver: OdspTestDriver;
	let location: IOdspResolvedUrl;
	let createdFile: IOdspResolvedUrl | undefined;
	let createdFolderId: string | undefined;
	let containers: IContainer[] = [];

	beforeEach(async function () {
		createdFile = undefined;
		createdFolderId = undefined;
		containers = [];
		provider = getTestObjectProvider();
		if (provider.driver.type !== "odsp") {
			this.skip();
		}
		assert(provider.driver instanceof OdspTestDriver);
		driver = provider.driver;
		const resolved = await provider.urlResolver.resolve(
			driver.createCreateNewRequest(provider.documentId),
		);
		assert(resolved !== undefined && isOdspResolvedUrl(resolved));
		location = resolved;
	});

	async function requestItem(
		itemPath: string,
		method: "GET" | "POST" | "DELETE" = "GET",
		body?: { name: string; folder: Record<string, never> },
	): Promise<Response> {
		const url = `${getApiRoot(new URL(location.siteUrl))}/drives/${encodeURIComponent(location.driveId)}/${itemPath}`;
		const token = await driver.getStorageTokenForResource({
			siteUrl: location.siteUrl,
			driveId: location.driveId,
			itemId: createdFile?.itemId ?? "",
			refresh: false,
			request: { url, method },
		});
		const response = await fetch(url, {
			method,
			headers: {
				...getHeadersWithAuth(`Bearer ${token}`),
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(20000),
		});
		assert(
			response.ok,
			`ODSP ${method} ${itemPath} failed: ${response.status} ${response.statusText}`,
		);
		return response;
	}

	afterEach(async () => {
		// Attachment can fail after the service has already created the file.
		const resolved = containers[0]?.resolvedUrl;
		if (resolved !== undefined && isOdspResolvedUrl(resolved) && resolved.itemId !== "") {
			createdFile = resolved;
		}
		for (const container of containers) {
			container.close();
		}
		if (createdFolderId !== undefined) {
			await requestItem(`items/${encodeURIComponent(createdFolderId)}`, "DELETE");
		} else if (createdFile !== undefined) {
			await requestItem(`items/${encodeURIComponent(createdFile.itemId)}`, "DELETE");
		}
	});

	for (const withDetachedBlob of [false, true]) {
		for (const inSubfolder of [false, true]) {
			it(`creates, reloads and collaborates relative to approot (subfolder: ${inSubfolder}, detached blob: ${withDetachedBlob})`, async function () {
				this.timeout(60000);
				let filePath: string | undefined;
				if (inSubfolder) {
					const folderName = `special folder ${provider.documentId} #&`;
					const parentResponse = await requestItem("special/approot/children", "POST", {
						name: folderName,
						folder: {},
					});
					const parentFolder = (await parentResponse.json()) as DriveItem;
					assert(typeof parentFolder.id === "string" && parentFolder.id.length > 0);
					createdFolderId = parentFolder.id;
					const childName = "drafts #&";
					const childResponse = await requestItem(
						`items/${encodeURIComponent(parentFolder.id)}/children`,
						"POST",
						{ name: childName, folder: {} },
					);
					const child = (await childResponse.json()) as DriveItem;
					assert(typeof child.id === "string" && child.id.length > 0);
					filePath = `${folderName}/${childName}`;
				}

				const container = await provider
					.makeTestLoader(testContainerConfig)
					.createDetachedContainer(provider.defaultCodeDetails);
				containers.push(container);
				const dataObject = (await container.getEntryPoint()) as ITestFluidObject;
				dataObject.root.set("value", "before attach");
				const blobContents = "Blob uploaded before special-folder attachment";
				if (withDetachedBlob) {
					const handle = await dataObject.runtime.uploadBlob(
						stringToBuffer(blobContents, "utf-8"),
					);
					dataObject.root.set("blob", handle);
				}

				const fileName = `special folder ${provider.documentId} #&.tstFluid`;
				await container.attach(
					createOdspCreateContainerRequestFromOptions({
						siteUrl: location.siteUrl,
						driveId: location.driveId,
						specialFolder: "approot",
						filePath,
						fileName,
					}),
				);
				assert(
					container.resolvedUrl !== undefined && isOdspResolvedUrl(container.resolvedUrl),
				);
				createdFile = container.resolvedUrl;
				assert.notStrictEqual(createdFile.itemId, "");

				// The root case performs no special-folder lookup before attachment.
				const folderItemPath =
					filePath === undefined
						? "special/approot"
						: `special/approot:/${filePath.split("/").map(encodeURIComponent).join("/")}`;
				const [folderResponse, fileResponse] = await Promise.all([
					requestItem(folderItemPath),
					requestItem(`items/${encodeURIComponent(createdFile.itemId)}`),
				]);
				const folder = (await folderResponse.json()) as DriveItem;
				const file = (await fileResponse.json()) as DriveItem;
				assert(typeof folder.id === "string" && folder.id.length > 0);
				assert.strictEqual(file.parentReference?.id, folder.id);
				assert.strictEqual(file.name, fileName);

				const loadedContainer = await provider
					.makeTestLoader({
						...testContainerConfig,
						loaderProps: {
							documentServiceFactory: driver.createDocumentServiceFactory(),
						},
					})
					.resolve({ url: driver.getUrlFromItemId(createdFile.itemId) });
				containers.push(loadedContainer);
				const loadedObject = (await loadedContainer.getEntryPoint()) as ITestFluidObject;
				assert.strictEqual(loadedObject.root.get("value"), "before attach");
				if (withDetachedBlob) {
					const handle = loadedObject.root.get<IFluidHandle<ArrayBufferLike>>("blob");
					assert(handle !== undefined);
					assert.strictEqual(bufferToString(await handle.get(), "utf-8"), blobContents);
				}

				dataObject.root.set("value", "after attach");
				await provider.ensureSynchronized();
				assert.strictEqual(loadedObject.root.get("value"), "after attach");
				loadedObject.root.set("reply", "from the second client");
				await provider.ensureSynchronized();
				assert.strictEqual(dataObject.root.get("reply"), "from the second client");
			});
		}
	}
});
