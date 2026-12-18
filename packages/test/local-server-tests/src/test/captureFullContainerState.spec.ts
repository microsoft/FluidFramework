/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { bufferToString, stringToBuffer } from "@fluid-internal/client-utils";
import type { IContainer } from "@fluidframework/container-definitions/internal";
import {
	captureFullContainerState,
	createDetachedContainer,
	extractBlobAttachReferences,
	loadAndSummarize,
	loadExistingContainer,
	loadFrozenContainerFromPendingState,
	waitContainerToCatchUp,
} from "@fluidframework/container-loader/internal";
import type { FluidObject, IFluidHandle } from "@fluidframework/core-interfaces/internal";
import type {
	IDocumentService,
	IDocumentServiceFactory,
	IDocumentStorageService,
	IResolvedUrl,
	ISequencedDocumentMessage,
	ISnapshot,
	ISnapshotTree,
	IUrlResolver,
} from "@fluidframework/driver-definitions/internal";
import type {
	LocalDocumentServiceFactory,
	LocalResolver,
} from "@fluidframework/local-driver/internal";
import { SharedMap, type ISharedMap } from "@fluidframework/map/internal";
import {
	channelsTreeName,
	gcBlobPrefix,
	gcTreeKey,
} from "@fluidframework/runtime-definitions/internal";
import { isFluidHandle, toFluidHandleInternal } from "@fluidframework/runtime-utils/internal";
import { LocalDeltaConnectionServer } from "@fluidframework/server-local-server";
import {
	createTestConfigProvider,
	getRequiredPendingLocalState,
	timeoutPromise,
	type ITestFluidObject,
	type LocalCodeLoader,
	type TestFluidObject,
} from "@fluidframework/test-utils/internal";

import { createLoader } from "./utils.js";

const toComparableArray = (map: ISharedMap): [string, unknown][] =>
	[...map.entries()].map(([key, value]) => [
		key,
		isFluidHandle(value) ? toFluidHandleInternal(value).absolutePath : value,
	]);

/**
 * Wraps a document service factory so that any `readBlob` call on the
 * resulting storage throws. Frozen-load delegates `readBlob` to the inner
 * storage when one is provided, which masks the case where the artifact
 * itself is not self-contained. Routing through this wrapper turns "blob
 * fell through to live storage" into a hard failure that the test can catch.
 */
function makeFactoryWithFailingReadBlob(
	inner: IDocumentServiceFactory,
): IDocumentServiceFactory {
	return makeFactoryWithReadBlob(inner, async () => {
		throw new Error("readBlob hit live storage - captured artifact was not self-contained");
	});
}

/**
 * Wraps explicit blob reads without intercepting the driver's own snapshot prefetch.
 */
function makeFactoryWithReadBlob(
	inner: IDocumentServiceFactory,
	readBlob: (storage: IDocumentStorageService, id: string) => Promise<ArrayBufferLike>,
): IDocumentServiceFactory {
	const wrapService = (svc: IDocumentService): IDocumentService =>
		new Proxy(svc, {
			get: (target, prop, receiver) => {
				if (prop === "connectToStorage") {
					return async (): Promise<IDocumentStorageService> => {
						const innerStorage = await target.connectToStorage();
						return new Proxy(innerStorage, {
							get: (storageTarget, storageProp, storageReceiver) => {
								if (storageProp === "readBlob") {
									return async (id: string): Promise<ArrayBufferLike> =>
										readBlob(innerStorage, id);
								}
								if (storageProp === "getSnapshot" && storageTarget.getSnapshot !== undefined) {
									return storageTarget.getSnapshot.bind(storageTarget);
								}
								return Reflect.get(storageTarget, storageProp, storageReceiver) as unknown;
							},
						});
					};
				}
				return Reflect.get(target, prop, receiver) as unknown;
			},
		});

	return {
		createContainer: async (...args) => wrapService(await inner.createContainer(...args)),
		createDocumentService: async (...args) =>
			wrapService(await inner.createDocumentService(...args)),
	};
}

/**
 * Supplies a fixed downloaded snapshot while retaining the real service's operation stream.
 */
function makeFactoryWithSnapshot(
	inner: IDocumentServiceFactory,
	snapshot: ISnapshot,
): IDocumentServiceFactory {
	return {
		createContainer: async (...args) => inner.createContainer(...args),
		createDocumentService: async (...args) =>
			new Proxy(await inner.createDocumentService(...args), {
				get: (service, property, receiver) => {
					if (property === "connectToStorage") {
						return async (): Promise<IDocumentStorageService> =>
							new Proxy(await service.connectToStorage(), {
								get: (storage, storageProperty, storageReceiver) => {
									if (storageProperty === "getSnapshot") {
										return async (): Promise<ISnapshot> => snapshot;
									}
									const storageValue: unknown = Reflect.get(
										storage,
										storageProperty,
										storageReceiver,
									);
									return storageValue;
								},
							});
					}
					const value: unknown = Reflect.get(service, property, receiver);
					return value;
				},
			}),
	};
}

/**
 * Simulates a document service factory that hasn't flushed any ops to storage.
 *
 * This implementation works by intercepting storage fetches and delta stream connection attempts,
 * where the storage fetch is stubbed to return an empty stream, and the delta stream connection is wrapped
 * to begin with the ops fetched from the inner storage factory.
 */
function makeFactoryWithSocketOnlyOps(
	inner: IDocumentServiceFactory,
): IDocumentServiceFactory {
	const wrapService = (svc: IDocumentService): IDocumentService =>
		new Proxy(svc, {
			get: (target, prop, receiver) => {
				if (prop === "connectToDeltaStorage") {
					return async () => ({
						fetchMessages: () => ({
							read: async () => ({ done: true as const }),
						}),
					});
				}
				if (prop === "connectToDeltaStream") {
					return async (...args: Parameters<IDocumentService["connectToDeltaStream"]>) => {
						const [connection, socketOnlyOps] = await Promise.all([
							target.connectToDeltaStream(...args),
							readAllOps(await target.connectToDeltaStorage()),
						]);
						const initialMessages = socketOnlyOps;
						const checkpointSequenceNumber =
							initialMessages[initialMessages.length - 1]?.sequenceNumber ??
							connection.checkpointSequenceNumber;
						return new Proxy(connection, {
							get: (connectionTarget, connectionProp) => {
								if (connectionProp === "initialMessages") {
									return initialMessages;
								}
								if (connectionProp === "checkpointSequenceNumber") {
									return checkpointSequenceNumber;
								}
								const value = Reflect.get(
									connectionTarget,
									connectionProp,
									connectionTarget,
								) as unknown;
								if (typeof value !== "function") {
									return value;
								}
								const method = value as (...methodArgs: unknown[]) => unknown;
								return (...methodArgs: unknown[]): unknown =>
									method.apply(connectionTarget, methodArgs);
							},
						});
					};
				}
				return Reflect.get(target, prop, receiver) as unknown;
			},
		});

	return {
		createContainer: async (...args) => wrapService(await inner.createContainer(...args)),
		createDocumentService: async (...args) =>
			wrapService(await inner.createDocumentService(...args)),
	};
}

async function readAllOps(
	deltaStorage: Awaited<ReturnType<IDocumentService["connectToDeltaStorage"]>>,
): Promise<ISequencedDocumentMessage[]> {
	const stream = deltaStorage.fetchMessages(1, undefined);
	const ops: ISequencedDocumentMessage[] = [];
	let result = await stream.read();
	while (!result.done) {
		ops.push(...result.value);
		result = await stream.read();
	}
	return ops;
}

const initialize = async (): Promise<{
	container: IContainer;
	testFluidObject: ITestFluidObject;
	urlResolver: LocalResolver;
	codeLoader: LocalCodeLoader;
	documentServiceFactory: LocalDocumentServiceFactory;
	deltaConnectionServer: ReturnType<typeof LocalDeltaConnectionServer.create>;
}> => {
	const deltaConnectionServer = LocalDeltaConnectionServer.create();
	const { urlResolver, codeDetails, codeLoader, loaderProps, documentServiceFactory } =
		createLoader({ deltaConnectionServer });

	const container = await createDetachedContainer({ codeDetails, ...loaderProps });
	const entryPoint: FluidObject<TestFluidObject> = (await container.getEntryPoint()) ?? {};
	assert(
		entryPoint.ITestFluidObject !== undefined,
		"Expected entrypoint to be a valid TestFluidObject",
	);
	return {
		container,
		testFluidObject: entryPoint.ITestFluidObject,
		urlResolver,
		codeLoader,
		documentServiceFactory,
		deltaConnectionServer,
	};
};

describe("captureFullContainerState", () => {
	for (const blobCaptureMode of ["inline", "reference"] as const) {
		it(`revives an unreferenced data store through saved ops without live structural reads in ${blobCaptureMode} mode`, async () => {
			const {
				container,
				testFluidObject,
				urlResolver,
				codeLoader,
				documentServiceFactory,
				deltaConnectionServer,
			} = await initialize();
			let frozenContainer: IContainer | undefined;
			let documentService: IDocumentService | undefined;
			try {
				const dataStore =
					await testFluidObject.context.containerRuntime.createDataStore("default");
				const entryPoint: FluidObject<ITestFluidObject> = await dataStore.entryPoint.get();
				assert(entryPoint.ITestFluidObject !== undefined, "Expected a test data store");
				const unreferencedDataStore = entryPoint.ITestFluidObject;
				const nestedMap = SharedMap.create(unreferencedDataStore.runtime);
				nestedMap.set("fromSnapshot", "retained DDS contents");
				unreferencedDataStore.root.set("nestedMap", nestedMap.handle);
				testFluidObject.root.set("revivedStore", unreferencedDataStore.handle);

				await container.attach(urlResolver.createCreateNewRequest("revive-unreferenced"));
				if (container.isDirty) {
					await timeoutPromise((resolve) => container.once("saved", () => resolve()));
				}
				const attachmentBytes = stringToBuffer("attachment owned by the data store", "utf8");
				const attachmentHandle =
					await unreferencedDataStore.runtime.uploadBlob(attachmentBytes);
				nestedMap.set("attachment", attachmentHandle);
				if (container.isDirty) {
					await timeoutPromise((resolve) => container.once("saved", () => resolve()));
				}
				testFluidObject.root.delete("revivedStore");
				if (container.isDirty) {
					await timeoutPromise((resolve) => container.once("saved", () => resolve()));
				}

				const url = await container.getAbsoluteUrl("");
				assert(url !== undefined, "Expected an absolute URL");
				const summary = await loadAndSummarize({
					codeLoader,
					urlResolver,
					documentServiceFactory,
					request: { url },
					configProvider: createTestConfigProvider({
						"Fluid.Summarizer.FullTree.OnDemand": true,
					}),
				});
				assert(container.resolvedUrl !== undefined, "Expected a resolved URL");
				documentService = await documentServiceFactory.createDocumentService(
					container.resolvedUrl,
				);
				const storage = await documentService.connectToStorage();
				assert(storage.getSnapshot !== undefined, "Expected snapshot support");
				const snapshot = await storage.getSnapshot({ versionId: summary.version });
				assert.equal(snapshot.sequenceNumber, summary.referenceSequenceNumber);

				const gcTree: ISnapshotTree | undefined = snapshot.snapshotTree.trees[gcTreeKey];
				assert(gcTree !== undefined, "Expected GC state in the summary");
				const unreferencedPaths = new Set<string>();
				for (const [name, blobId] of Object.entries(gcTree.blobs)) {
					if (!name.startsWith(gcBlobPrefix)) {
						continue;
					}
					const contents = snapshot.blobContents.get(blobId);
					assert(contents !== undefined, "Expected captured GC blob contents");
					const gcState: {
						gcNodes: Record<string, { unreferencedTimestampMs?: number }>;
					} = JSON.parse(bufferToString(contents, "utf8"));
					for (const [path, node] of Object.entries(gcState.gcNodes)) {
						if (node.unreferencedTimestampMs !== undefined) {
							unreferencedPaths.add(path);
						}
					}
				}
				assert(
					unreferencedPaths.has(`/${unreferencedDataStore.context.id}`),
					"GC must mark the data store unreferenced in the snapshot",
				);
				assert(
					unreferencedPaths.has(toFluidHandleInternal(attachmentHandle).absolutePath),
					"GC must mark its attachment unreferenced in the snapshot",
				);
				const dataStoreTree: ISnapshotTree | undefined =
					snapshot.snapshotTree.trees[channelsTreeName]?.trees[
						unreferencedDataStore.context.id
					];
				assert(dataStoreTree !== undefined, "Expected the unswept data store in the snapshot");
				// The local driver drops this metadata. Restore the GC-verified marker that ODSP returns.
				dataStoreTree.unreferenced = true;

				testFluidObject.root.set("revivedStore", unreferencedDataStore.handle);
				nestedMap.set("fromSavedOp", "replayed DDS edit");
				if (container.isDirty) {
					await timeoutPromise((resolve) => container.once("saved", () => resolve()));
				}
				const revivalSequenceNumber = container.deltaManager.lastSequenceNumber;
				const pendingLocalState = await captureFullContainerState({
					urlResolver,
					documentServiceFactory: makeFactoryWithSnapshot(documentServiceFactory, snapshot),
					request: { url },
					blobCaptureMode,
				});
				const captured: {
					baseSnapshot: ISnapshotTree;
					savedOps: ISequencedDocumentMessage[];
				} = JSON.parse(pendingLocalState);
				assert.equal(
					captured.baseSnapshot.trees[channelsTreeName]?.trees[
						unreferencedDataStore.context.id
					]?.unreferenced,
					true,
					"The captured base snapshot must retain the unreferenced data store",
				);
				assert(
					captured.savedOps.some(
						(operation) => operation.sequenceNumber === revivalSequenceNumber,
					),
					"Saved ops must include the post-summary revival and DDS edit",
				);
				assert.equal(
					captured.savedOps.flatMap((operation) => extractBlobAttachReferences(operation))
						.length,
					0,
					"Revival must not rely on a new BlobAttach operation",
				);

				frozenContainer = await loadFrozenContainerFromPendingState({
					codeLoader,
					urlResolver,
					documentServiceFactory: makeFactoryWithFailingReadBlob(documentServiceFactory),
					request: { url },
					pendingLocalState,
				});
				const frozenEntryPoint: FluidObject<ITestFluidObject> =
					await frozenContainer.getEntryPoint();
				assert(frozenEntryPoint.ITestFluidObject !== undefined, "Expected a test root");
				const revivedHandle =
					frozenEntryPoint.ITestFluidObject.root.get<IFluidHandle<ITestFluidObject>>(
						"revivedStore",
					);
				assert(revivedHandle !== undefined, "Saved ops must restore the data store reference");
				const revivedDataStore = await revivedHandle.get();
				const nestedHandle = revivedDataStore.root.get<IFluidHandle<ISharedMap>>("nestedMap");
				assert(nestedHandle !== undefined, "Expected the snapshotted DDS handle");
				const revivedMap = await nestedHandle.get();
				assert.equal(revivedMap.get("fromSnapshot"), "retained DDS contents");
				assert.equal(revivedMap.get("fromSavedOp"), "replayed DDS edit");
				const revivedAttachment = revivedMap.get<IFluidHandle<ArrayBufferLike>>("attachment");
				assert(revivedAttachment !== undefined, "Expected the original attachment handle");
				if (blobCaptureMode === "inline") {
					assert.deepStrictEqual(await revivedAttachment.get(), attachmentBytes);
				} else {
					await assert.rejects(async () => revivedAttachment.get(), {
						message: /readBlob hit live storage/,
					});
				}
			} finally {
				frozenContainer?.close();
				documentService?.dispose();
				container.close();
				await deltaConnectionServer.close();
			}
		});
	}

	it("rejects lossy reference capture while leaving inline capture unchanged", async () => {
		const { container, urlResolver, documentServiceFactory, deltaConnectionServer } =
			await initialize();
		let service: IDocumentService | undefined;
		try {
			await container.attach(urlResolver.createCreateNewRequest("binary-structural-blob"));
			const url = await container.getAbsoluteUrl("");
			assert(url !== undefined);
			assert(container.resolvedUrl !== undefined);
			service = await documentServiceFactory.createDocumentService(container.resolvedUrl);
			const storage = await service.connectToStorage();
			assert(storage.getSnapshot !== undefined);
			const snapshot = await storage.getSnapshot({});
			const bytes = new Uint8Array([0xff, 0x00, 0x80]);
			snapshot.snapshotTree.blobs.binary = "binary-structural-id";
			snapshot.blobContents.set("binary-structural-id", bytes.buffer);
			const factory = makeFactoryWithSnapshot(documentServiceFactory, snapshot);
			await assert.rejects(
				captureFullContainerState({
					urlResolver,
					documentServiceFactory: factory,
					request: { url },
					blobCaptureMode: "reference",
				}),
				{
					errorType: "usageError",
					message: /structural blobs that round-trip through UTF-8/,
				},
			);
			const inline: { snapshotBlobs: Record<string, string> } = JSON.parse(
				await captureFullContainerState({
					urlResolver,
					documentServiceFactory: factory,
					request: { url },
				}),
			);
			assert.strictEqual(
				inline.snapshotBlobs["binary-structural-id"],
				bufferToString(bytes.buffer, "utf8"),
			);
		} finally {
			service?.dispose();
			container.close();
			await deltaConnectionServer.close();
		}
	});

	it("captures state that can rehydrate a frozen container with matching data", async () => {
		const { container, testFluidObject, urlResolver, codeLoader, documentServiceFactory } =
			await initialize();

		for (let i = 0; i < 5; i++) {
			testFluidObject.root.set(`detached-${i}`, i);
		}
		await container.attach(urlResolver.createCreateNewRequest("test"));
		for (let i = 0; i < 5; i++) {
			testFluidObject.root.set(`attached-${i}`, i);
		}
		if (container.isDirty) {
			await timeoutPromise((resolve) => container.once("saved", () => resolve()));
		}

		const url = await container.getAbsoluteUrl("");
		assert(url !== undefined, "Expected container to provide a valid absolute URL");

		const pendingLocalState = await captureFullContainerState({
			urlResolver,
			documentServiceFactory,
			request: { url },
		});

		const parsed = JSON.parse(pendingLocalState) as {
			attached: boolean;
			pendingRuntimeState: unknown;
			url: string;
			savedOps: unknown[];
			baseSnapshot: unknown;
			snapshotBlobs: Record<string, string>;
			blobContentsMode?: "reference";
		};
		assert.strictEqual(parsed.attached, true, "captured state should be marked attached");
		assert.strictEqual(
			parsed.pendingRuntimeState,
			undefined,
			"pendingRuntimeState must be undefined for driver-only capture",
		);
		assert(
			typeof parsed.url === "string" && parsed.url.length > 0,
			"captured state should include the resolved container url",
		);
		assert(parsed.baseSnapshot !== undefined, "captured state should include a base snapshot");
		assert(
			Object.keys(parsed.snapshotBlobs).length > 0,
			"captured state should inline snapshot blobs",
		);
		assert.strictEqual(
			parsed.blobContentsMode,
			undefined,
			"default capture should remain self-contained without a live-storage marker",
		);

		const frozenContainer = await loadFrozenContainerFromPendingState({
			codeLoader,
			documentServiceFactory,
			urlResolver,
			request: { url },
			pendingLocalState,
		});
		const frozenEntryPoint: FluidObject<TestFluidObject> =
			await frozenContainer.getEntryPoint();
		assert(
			frozenEntryPoint.ITestFluidObject !== undefined,
			"Expected frozen container entrypoint to be a valid TestFluidObject",
		);

		assert.deepEqual(
			toComparableArray(frozenEntryPoint.ITestFluidObject.root),
			toComparableArray(testFluidObject.root),
			"frozen container should reflect state at time of capture",
		);
	});

	it("includes ops posted after the snapshot in savedOps", async () => {
		const { container, testFluidObject, urlResolver, codeLoader, documentServiceFactory } =
			await initialize();

		await container.attach(urlResolver.createCreateNewRequest("test"));
		if (container.isDirty) {
			await timeoutPromise((resolve) => container.once("saved", () => resolve()));
		}

		// Make changes after attach so there are ops beyond the base snapshot.
		for (let i = 0; i < 10; i++) {
			testFluidObject.root.set(`post-snapshot-${i}`, i);
		}
		if (container.isDirty) {
			await timeoutPromise((resolve) => container.once("saved", () => resolve()));
		}

		const url = await container.getAbsoluteUrl("");
		assert(url !== undefined, "Expected container to provide a valid absolute URL");

		const pendingLocalState = await captureFullContainerState({
			urlResolver,
			documentServiceFactory,
			request: { url },
		});
		const parsed = JSON.parse(pendingLocalState) as {
			savedOps: { sequenceNumber: number }[];
		};
		assert(
			parsed.savedOps.length > 0,
			"savedOps should contain the ops posted after the snapshot",
		);
		for (let i = 1; i < parsed.savedOps.length; i++) {
			assert(
				parsed.savedOps[i].sequenceNumber > parsed.savedOps[i - 1].sequenceNumber,
				"savedOps should be ordered by ascending sequence number",
			);
		}

		const frozenContainer = await loadFrozenContainerFromPendingState({
			codeLoader,
			documentServiceFactory,
			urlResolver,
			request: { url },
			pendingLocalState,
		});
		const frozenEntryPoint: FluidObject<TestFluidObject> =
			await frozenContainer.getEntryPoint();
		assert(
			frozenEntryPoint.ITestFluidObject !== undefined,
			"Expected frozen container entrypoint to be a valid TestFluidObject",
		);
		for (let i = 0; i < 10; i++) {
			assert.strictEqual(
				frozenEntryPoint.ITestFluidObject.root.get(`post-snapshot-${i}`),
				i,
				`frozen container should replay op for post-snapshot-${i}`,
			);
		}
	});

	it("includes websocket ops that are not yet available from delta storage", async () => {
		const { container, testFluidObject, urlResolver, codeLoader, documentServiceFactory } =
			await initialize();

		await container.attach(urlResolver.createCreateNewRequest("test"));
		if (container.isDirty) {
			await timeoutPromise((resolve) => container.once("saved", () => resolve()));
		}

		testFluidObject.root.set("websocket-only", "captured");
		if (container.isDirty) {
			await timeoutPromise((resolve) => container.once("saved", () => resolve()));
		}

		const url = await container.getAbsoluteUrl("");
		assert(url !== undefined, "Expected container to provide a valid absolute URL");

		const pendingLocalState = await captureFullContainerState({
			urlResolver,
			documentServiceFactory: makeFactoryWithSocketOnlyOps(documentServiceFactory),
			request: { url },
		});
		const parsed = JSON.parse(pendingLocalState) as {
			savedOps: { sequenceNumber: number }[];
		};
		assert(
			parsed.savedOps.length > 0,
			"savedOps should include ops delivered by the delta stream",
		);

		const frozenContainer = await loadFrozenContainerFromPendingState({
			codeLoader,
			documentServiceFactory,
			urlResolver,
			request: { url },
			pendingLocalState,
		});
		const frozenEntryPoint: FluidObject<TestFluidObject> =
			await frozenContainer.getEntryPoint();
		assert(
			frozenEntryPoint.ITestFluidObject !== undefined,
			"Expected frozen container entrypoint to be a valid TestFluidObject",
		);
		assert.strictEqual(
			frozenEntryPoint.ITestFluidObject.root.get("websocket-only"),
			"captured",
		);
	});

	it("captures DDS and blob references written before capture", async () => {
		const { container, testFluidObject, urlResolver, codeLoader, documentServiceFactory } =
			await initialize();

		await container.attach(urlResolver.createCreateNewRequest("test"));

		const nested = SharedMap.create(testFluidObject.runtime);
		nested.set("nestedKey", "nestedValue");
		testFluidObject.root.set("nestedMapId", nested.handle);

		if (container.isDirty) {
			await timeoutPromise((resolve) => container.once("saved", () => resolve()));
		}

		const url = await container.getAbsoluteUrl("");
		assert(url !== undefined, "Expected container to provide a valid absolute URL");

		const pendingLocalState = await captureFullContainerState({
			urlResolver,
			documentServiceFactory,
			request: { url },
		});

		const frozenContainer = await loadFrozenContainerFromPendingState({
			codeLoader,
			documentServiceFactory,
			urlResolver,
			request: { url },
			pendingLocalState,
		});
		const frozenEntryPoint: FluidObject<TestFluidObject> =
			await frozenContainer.getEntryPoint();
		assert(
			frozenEntryPoint.ITestFluidObject !== undefined,
			"Expected frozen container entrypoint to be a valid TestFluidObject",
		);
		const retrieved = (await frozenEntryPoint.ITestFluidObject.root
			.get("nestedMapId")
			.get()) as ISharedMap;
		assert(retrieved !== undefined, "Expected to retrieve nested SharedMap from frozen state");
		assert.strictEqual(retrieved.get("nestedKey"), "nestedValue");
	});

	it("inlines attachment blob contents so reads don't go back to storage", async () => {
		const { container, testFluidObject, urlResolver, codeLoader, documentServiceFactory } =
			await initialize();

		// Upload before attach so the attach summary carries the blob in the
		// `.blobs` subtree. Local tests run without a summarizer, so this is
		// the only way to get attachment blobs into a fetched snapshot.
		const blobPayload = "attachment-blob-payload";
		const blobHandle = await testFluidObject.runtime.uploadBlob(
			stringToBuffer(blobPayload, "utf8"),
		);
		testFluidObject.root.set("blobHandle", blobHandle);

		await container.attach(urlResolver.createCreateNewRequest("test"));
		if (container.isDirty) {
			await timeoutPromise((resolve) => container.once("saved", () => resolve()));
		}

		const url = await container.getAbsoluteUrl("");
		assert(url !== undefined, "Expected container to provide a valid absolute URL");

		const pendingLocalState = await captureFullContainerState({
			urlResolver,
			documentServiceFactory,
			request: { url },
		});
		const parsed = JSON.parse(pendingLocalState) as {
			snapshotBlobs: Record<string, string>;
			attachmentBlobContents?: Record<string, string>;
		};
		assert(
			parsed.attachmentBlobContents !== undefined,
			"Expected captured state to populate attachmentBlobContents for attachment blobs",
		);
		const inlinedPayloads = Object.values(parsed.attachmentBlobContents).map((v) =>
			bufferToString(stringToBuffer(v, "base64"), "utf8"),
		);
		assert(
			inlinedPayloads.includes(blobPayload),
			"Expected captured state to inline attachment blob contents by storage ID",
		);

		// Round-trip: the frozen container reads the blob through the cached
		// attachmentBlobContents entry (base64-decoded into the blob cache on
		// load), confirming the inlined copy is used on rehydrate.
		const frozenContainer = await loadFrozenContainerFromPendingState({
			codeLoader,
			documentServiceFactory,
			urlResolver,
			request: { url },
			pendingLocalState,
		});
		const frozenEntryPoint: FluidObject<TestFluidObject> =
			await frozenContainer.getEntryPoint();
		assert(
			frozenEntryPoint.ITestFluidObject !== undefined,
			"Expected frozen container entrypoint to be a valid TestFluidObject",
		);
		const retrievedBlob = await frozenEntryPoint.ITestFluidObject.root.get("blobHandle").get();
		assert(retrievedBlob !== undefined, "Expected blob handle to resolve in frozen container");
		assert.strictEqual(bufferToString(retrievedBlob, "utf8"), blobPayload);
	});

	it("round-trips non-UTF-8 attachment blob bytes byte-exactly", async () => {
		const { container, testFluidObject, urlResolver, codeLoader, documentServiceFactory } =
			await initialize();

		// Deliberately invalid UTF-8: 0xff/0xfe/0xc0 are not valid lead bytes
		// in any UTF-8 sequence, and a UTF-8 round-trip would replace them
		// with U+FFFD, losing the original bytes irrecoverably. Base64 is the
		// established encoding for binary attachment blobs in this codebase.
		const binaryPayload = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xc0]);
		const blobHandle = await testFluidObject.runtime.uploadBlob(binaryPayload.buffer);
		testFluidObject.root.set("binaryBlobHandle", blobHandle);

		await container.attach(urlResolver.createCreateNewRequest("test"));
		if (container.isDirty) {
			await timeoutPromise((resolve) => container.once("saved", () => resolve()));
		}

		const url = await container.getAbsoluteUrl("");
		assert(url !== undefined, "Expected container to provide a valid absolute URL");

		const pendingLocalState = await captureFullContainerState({
			urlResolver,
			documentServiceFactory,
			request: { url },
		});

		// First, prove the captured pending state itself encodes the binary
		// bytes losslessly. local-server's FrozenDocumentService delegates
		// readBlob through to live storage, which masks corruption in the
		// pending state during rehydration; assert directly against the
		// captured payload so this test fails if attachment-blob encoding
		// regresses to UTF-8.
		const parsed = JSON.parse(pendingLocalState) as {
			attachmentBlobContents?: Record<string, string>;
		};
		assert(
			parsed.attachmentBlobContents !== undefined,
			"attachment blobs must be captured into attachmentBlobContents (not snapshotBlobs)",
		);
		const capturedDecoded = Object.values(parsed.attachmentBlobContents).map(
			(v) => new Uint8Array(stringToBuffer(v, "base64")),
		);
		const matched = capturedDecoded.find(
			(bytes) =>
				bytes.length === binaryPayload.length && bytes.every((b, i) => b === binaryPayload[i]),
		);
		assert(
			matched !== undefined,
			`captured attachmentBlobContents must contain the original bytes; got ${capturedDecoded
				.map((b) => `[${[...b].join(",")}]`)
				.join(", ")}`,
		);

		// Then verify end-to-end through rehydration that the frozen
		// container resolves the handle to the same bytes.
		const frozenContainer = await loadFrozenContainerFromPendingState({
			codeLoader,
			documentServiceFactory,
			urlResolver,
			request: { url },
			pendingLocalState,
		});
		const frozenEntryPoint: FluidObject<TestFluidObject> =
			await frozenContainer.getEntryPoint();
		assert(
			frozenEntryPoint.ITestFluidObject !== undefined,
			"Expected frozen container entrypoint to be a valid TestFluidObject",
		);
		const retrievedBlob = await frozenEntryPoint.ITestFluidObject.root
			.get("binaryBlobHandle")
			.get();
		assert(retrievedBlob !== undefined, "Expected blob handle to resolve in frozen container");
		assert.deepStrictEqual(
			new Uint8Array(retrievedBlob),
			binaryPayload,
			"Non-UTF-8 attachment blob bytes must round-trip byte-exactly through capture/rehydrate",
		);
	});

	it("inlines blobs uploaded after the base snapshot via blobAttach replay", async () => {
		const { container, testFluidObject, urlResolver, codeLoader, documentServiceFactory } =
			await initialize();

		// Take the container live first. The attach summary becomes the base
		// snapshot; any blob uploaded after this point reaches the captured
		// artifact only as a BlobAttach op in the tail, not via the snapshot's
		// `.blobs` redirect table.
		await container.attach(urlResolver.createCreateNewRequest("test"));
		if (container.isDirty) {
			await timeoutPromise((resolve) => container.once("saved", () => resolve()));
		}

		const blobPayload = "post-snapshot-attachment-payload";
		const blobHandle = await testFluidObject.runtime.uploadBlob(
			stringToBuffer(blobPayload, "utf8"),
		);
		testFluidObject.root.set("postSnapshotBlobHandle", blobHandle);
		if (container.isDirty) {
			await timeoutPromise((resolve) => container.once("saved", () => resolve()));
		}

		const url = await container.getAbsoluteUrl("");
		assert(url !== undefined, "Expected container to provide a valid absolute URL");

		const pendingLocalState = await captureFullContainerState({
			urlResolver,
			documentServiceFactory,
			request: { url },
		});

		// Sanity: the savedOps tail must contain at least one blobAttach op,
		// otherwise the test does not actually exercise the post-snapshot path.
		// Route through the public extractor so this prerequisite stays correct
		// if BlobAttach ops are ever wrapped in a groupedBatch.
		const parsed = JSON.parse(pendingLocalState) as {
			savedOps: { metadata?: unknown; contents: unknown }[];
			attachmentBlobContents?: Record<string, string>;
		};
		const totalBlobAttachReferences = parsed.savedOps.reduce(
			(count, op) => count + extractBlobAttachReferences(op).length,
			0,
		);
		assert(
			totalBlobAttachReferences > 0,
			"test prerequisite: savedOps must carry at least one blobAttach reference",
		);
		assert(
			parsed.attachmentBlobContents !== undefined,
			"Expected attachmentBlobContents to be populated for the post-snapshot blob",
		);
		const inlinedPayloads = Object.values(parsed.attachmentBlobContents).map((v) =>
			bufferToString(stringToBuffer(v, "base64"), "utf8"),
		);
		assert(
			inlinedPayloads.includes(blobPayload),
			`Expected captured artifact to inline the post-snapshot blob; got [${inlinedPayloads.join(", ")}]`,
		);

		// Round-trip with a factory whose live storage throws on readBlob.
		// If the captured artifact is genuinely self-contained, the handle
		// resolves from the cached attachment bytes and live storage is
		// never consulted.
		const noLiveStorageFactory = makeFactoryWithFailingReadBlob(documentServiceFactory);
		const frozenContainer = await loadFrozenContainerFromPendingState({
			codeLoader,
			documentServiceFactory: noLiveStorageFactory,
			urlResolver,
			request: { url },
			pendingLocalState,
		});
		const frozenEntryPoint: FluidObject<TestFluidObject> =
			await frozenContainer.getEntryPoint();
		assert(
			frozenEntryPoint.ITestFluidObject !== undefined,
			"Expected frozen container entrypoint to be a valid TestFluidObject",
		);
		const retrievedBlob = await frozenEntryPoint.ITestFluidObject.root
			.get("postSnapshotBlobHandle")
			.get();
		assert(retrievedBlob !== undefined, "Expected blob handle to resolve in frozen container");
		assert.strictEqual(bufferToString(retrievedBlob, "utf8"), blobPayload);
	});

	it("captures structural state without reading attachment payloads and can reserialize offline", async () => {
		const {
			container,
			testFluidObject,
			urlResolver,
			codeLoader,
			documentServiceFactory,
			deltaConnectionServer,
		} = await initialize();
		const containers = [container];
		try {
			const snapshotPayload = "snapshot-attachment";
			testFluidObject.root.set(
				"snapshotBlob",
				await testFluidObject.runtime.uploadBlob(stringToBuffer(snapshotPayload, "utf8")),
			);
			testFluidObject.root.set("snapshotValue", "before attach");
			await container.attach(urlResolver.createCreateNewRequest("reference-capture"));
			const postSnapshotPayload = "post-snapshot-attachment";
			testFluidObject.root.set(
				"postSnapshotBlob",
				await testFluidObject.runtime.uploadBlob(stringToBuffer(postSnapshotPayload, "utf8")),
			);
			testFluidObject.root.set("postSnapshotValue", "after attach");
			if (container.isDirty) {
				await timeoutPromise((resolve) => container.once("saved", () => resolve()));
			}
			const url = await container.getAbsoluteUrl("");
			assert(url !== undefined);
			const captureReads: string[] = [];
			const referenceState = await captureFullContainerState({
				urlResolver,
				documentServiceFactory: makeFactoryWithReadBlob(
					documentServiceFactory,
					async (storage, id) => {
						captureReads.push(id);
						return storage.readBlob(id);
					},
				),
				request: { url },
				blobCaptureMode: "reference",
			});
			const captured: {
				baseSnapshot: ISnapshotTree;
				snapshotBlobs: Record<string, string>;
				savedOps: ISequencedDocumentMessage[];
				blobContentsMode?: string;
				attachmentBlobContents?: Record<string, string>;
			} = JSON.parse(referenceState);
			assert.strictEqual(captured.blobContentsMode, "attachmentsOmitted");
			assert.strictEqual(captured.attachmentBlobContents, undefined);
			assert(Object.keys(captured.snapshotBlobs).length > 0);
			assert(
				Object.values(captured.snapshotBlobs).every((value) => typeof value === "string"),
			);
			const blobsTree: ISnapshotTree | undefined = captured.baseSnapshot.trees[".blobs"];
			assert(blobsTree !== undefined);
			const snapshotAttachmentIds = Object.entries(blobsTree.blobs)
				.filter(([name]) => name !== ".redirectTable")
				.map(([, id]) => id);
			const postSnapshotReferences = captured.savedOps.flatMap((op) =>
				extractBlobAttachReferences(op),
			);
			assert(snapshotAttachmentIds.length > 0);
			assert(postSnapshotReferences.length > 0);
			const attachmentIds = new Set([
				...snapshotAttachmentIds,
				...postSnapshotReferences.map((reference) => reference.storageId),
			]);
			assert(captureReads.every((id) => !attachmentIds.has(id)));

			const offlineContainer = await loadFrozenContainerFromPendingState({
				codeLoader,
				pendingLocalState: referenceState,
			});
			containers.push(offlineContainer);
			const reserializedContainer = await loadFrozenContainerFromPendingState({
				codeLoader,
				pendingLocalState: await getRequiredPendingLocalState(offlineContainer),
			});
			containers.push(reserializedContainer);
			for (const offline of [offlineContainer, reserializedContainer]) {
				const offlineEntryPoint: FluidObject<TestFluidObject> = await offline.getEntryPoint();
				assert(offlineEntryPoint.ITestFluidObject !== undefined);
				const root = offlineEntryPoint.ITestFluidObject.root;
				assert.strictEqual(root.get("snapshotValue"), "before attach");
				assert.strictEqual(root.get("postSnapshotValue"), "after attach");
				for (const key of ["snapshotBlob", "postSnapshotBlob"]) {
					const handle: unknown = root.get(key);
					assert(isFluidHandle(handle));
					await assert.rejects(async () => handle.get(), {
						message: /without a live storage service/,
					});
				}
			}

			const onlineContainer = await loadFrozenContainerFromPendingState({
				codeLoader,
				urlResolver,
				documentServiceFactory: makeFactoryWithReadBlob(
					documentServiceFactory,
					async (storage, id) => {
						assert(attachmentIds.has(id), "Structural blobs must not require live reads");
						return storage.readBlob(id);
					},
				),
				request: { url },
				pendingLocalState: referenceState,
			});
			containers.push(onlineContainer);
			const entryPoint: FluidObject<TestFluidObject> = await onlineContainer.getEntryPoint();
			assert(entryPoint.ITestFluidObject !== undefined);
			for (const [key, payload] of [
				["snapshotBlob", snapshotPayload],
				["postSnapshotBlob", postSnapshotPayload],
			]) {
				const handle: unknown = entryPoint.ITestFluidObject.root.get(key);
				assert(isFluidHandle(handle));
				assert.deepStrictEqual(await handle.get(), stringToBuffer(payload, "utf8"));
			}
		} finally {
			for (const loadedContainer of containers) {
				loadedContainer.close();
			}
			await deltaConnectionServer.close();
		}
	});

	it("captures references that can seed multiple independent online containers", async () => {
		const { container, testFluidObject, urlResolver, codeLoader, documentServiceFactory } =
			await initialize();

		const blobPayload = "reference-only-attachment";
		const blobHandle = await testFluidObject.runtime.uploadBlob(
			stringToBuffer(blobPayload, "utf8"),
		);
		testFluidObject.root.set("blobHandle", blobHandle);
		testFluidObject.root.set("baseline", "captured");
		await container.attach(urlResolver.createCreateNewRequest("test"));
		if (container.isDirty) {
			await timeoutPromise((resolve) => container.once("saved", () => resolve()));
		}

		const url = await container.getAbsoluteUrl("");
		assert(url !== undefined, "Expected container to provide a valid absolute URL");

		const inlineState = await captureFullContainerState({
			urlResolver,
			documentServiceFactory,
			request: { url },
		});
		const referenceState = await captureFullContainerState({
			urlResolver,
			documentServiceFactory,
			request: { url },
			blobCaptureMode: "reference",
		});
		const parsedInlineState: { snapshotBlobs: Record<string, string> } =
			JSON.parse(inlineState);
		const parsedReferenceState = JSON.parse(referenceState) as {
			snapshotBlobs: Record<string, string>;
			blobContentsMode?: "attachmentsOmitted";
			attachmentBlobContents?: Record<string, string>;
		};
		assert.deepStrictEqual(
			parsedReferenceState.snapshotBlobs,
			parsedInlineState.snapshotBlobs,
			"Reference capture should retain the same structural contents as inline capture",
		);
		assert.strictEqual(
			parsedReferenceState.blobContentsMode,
			"attachmentsOmitted",
			"Reference capture should identify attachment omission",
		);
		assert.strictEqual(
			parsedReferenceState.attachmentBlobContents,
			undefined,
			"Reference-only state should omit attachment payloads",
		);
		assert(
			referenceState.length < inlineState.length,
			"Reference-only state should be smaller than the default inline state",
		);

		const legacyReferenceState = JSON.stringify({
			...JSON.parse(referenceState),
			snapshotBlobs: {},
			blobContentsMode: "reference",
		});
		const legacyContainer = await loadFrozenContainerFromPendingState({
			codeLoader,
			documentServiceFactory,
			urlResolver,
			request: { url },
			pendingLocalState: legacyReferenceState,
		});
		try {
			const entryPoint: FluidObject<TestFluidObject> = await legacyContainer.getEntryPoint();
			assert(entryPoint.ITestFluidObject !== undefined);
			assert.strictEqual(entryPoint.ITestFluidObject.root.get("baseline"), "captured");
		} finally {
			legacyContainer.close();
		}
		await assert.rejects(
			async () =>
				loadFrozenContainerFromPendingState({
					codeLoader,
					pendingLocalState: legacyReferenceState,
				}),
			/Reference-only state.*requires online driver wiring/,
			"Fully offline loading should clearly reject reference-only state",
		);

		const unmarkedEmptyState = JSON.stringify({
			...JSON.parse(legacyReferenceState),
			blobContentsMode: undefined,
		});
		await assert.rejects(
			async () =>
				loadFrozenContainerFromPendingState({
					codeLoader,
					pendingLocalState: unmarkedEmptyState,
				}),
			/Attempted to read a blob from a frozen-loaded container/,
			"An unmarked empty blob map should not be misclassified as reference-only state",
		);

		const loadFromBaseline = async (): Promise<{
			container: IContainer;
			root: ISharedMap;
		}> => {
			const loadedContainer = await loadExistingContainer({
				codeLoader,
				documentServiceFactory,
				urlResolver,
				request: { url },
				pendingLocalState: referenceState,
			});
			await waitContainerToCatchUp(loadedContainer);
			const entryPoint: FluidObject<TestFluidObject> = await loadedContainer.getEntryPoint();
			assert(
				entryPoint.ITestFluidObject !== undefined,
				"Expected loaded container entrypoint to be a valid TestFluidObject",
			);
			return { container: loadedContainer, root: entryPoint.ITestFluidObject.root };
		};

		const [first, second] = await Promise.all([loadFromBaseline(), loadFromBaseline()]);
		assert.strictEqual(first.root.get("baseline"), "captured");
		assert.strictEqual(second.root.get("baseline"), "captured");
		const retrievedBlob = await first.root.get("blobHandle").get();
		assert.strictEqual(
			bufferToString(retrievedBlob, "utf8"),
			blobPayload,
			"Reference-only loads should fetch omitted attachment contents from live storage",
		);

		first.root.set("firstEdit", "first");
		second.root.set("secondEdit", "second");
		await Promise.all(
			[first.container, second.container].map(async (loadedContainer) => {
				if (loadedContainer.isDirty) {
					await timeoutPromise((resolve) => loadedContainer.once("saved", () => resolve()));
				}
			}),
		);

		const finalContainer = await loadExistingContainer({
			codeLoader,
			documentServiceFactory,
			urlResolver,
			request: { url },
		});
		await waitContainerToCatchUp(finalContainer);
		const finalEntryPoint: FluidObject<TestFluidObject> = await finalContainer.getEntryPoint();
		assert(finalEntryPoint.ITestFluidObject !== undefined);
		assert.strictEqual(finalEntryPoint.ITestFluidObject.root.get("firstEdit"), "first");
		assert.strictEqual(finalEntryPoint.ITestFluidObject.root.get("secondEdit"), "second");
	});

	it("captures reference state with a custom URL while leaving offline validation to the loader", async () => {
		const {
			container,
			urlResolver,
			codeLoader,
			documentServiceFactory,
			deltaConnectionServer,
		} = await initialize();
		try {
			await container.attach(urlResolver.createCreateNewRequest("custom-url"));
			const url = await container.getAbsoluteUrl("");
			assert(url !== undefined);
			const resolvedUrl = await urlResolver.resolve({ url });
			assert(resolvedUrl !== undefined);
			const customUrl: IResolvedUrl = {
				...resolvedUrl,
				url: "fluid://example.com/single-segment",
			};
			const pendingLocalState = await captureFullContainerState({
				urlResolver: {
					resolve: async () => customUrl,
					getAbsoluteUrl: async () => url,
				},
				documentServiceFactory: {
					createContainer: async (...args) => documentServiceFactory.createContainer(...args),
					createDocumentService: async (_requestedUrl, ...args) =>
						documentServiceFactory.createDocumentService(resolvedUrl, ...args),
				},
				request: { url },
				blobCaptureMode: "reference",
			});
			const captured: { url: string; snapshotBlobs: Record<string, string> } =
				JSON.parse(pendingLocalState);
			assert.strictEqual(captured.url, customUrl.url);
			assert(Object.keys(captured.snapshotBlobs).length > 0);
			await assert.rejects(
				loadFrozenContainerFromPendingState({ codeLoader, pendingLocalState }),
				/pending state URL is not in a parseable form/,
			);
		} finally {
			container.close();
			await deltaConnectionServer.close();
		}
	});

	it("rejects at capture time when the resolver emits a non-conforming URL shape", async () => {
		const { documentServiceFactory } = await initialize();

		// A resolver whose IResolvedUrl.url violates tryParseCompatibleResolvedUrl's
		// required shape (`protocol://<string>/<tenantId>/<docId>(?...)`). The captured
		// artifact would not be rehydratable via the offline form of
		// loadFrozenContainerFromPendingState, so captureFullContainerState must fail
		// fast at capture time rather than silently produce a poisoned artifact.
		const malformedResolver: IUrlResolver = {
			resolve: async (): Promise<IResolvedUrl> => ({
				type: "fluid",
				id: "no-segments",
				// Single-segment path — fails the two-segment shape check.
				url: "fluid://example.com/onlyonesegment",
				tokens: {},
				endpoints: {},
			}),
			getAbsoluteUrl: async (): Promise<string> => "",
		};

		await assert.rejects(
			async () =>
				captureFullContainerState({
					urlResolver: malformedResolver,
					documentServiceFactory,
					request: { url: "https://example.com/anything" },
				}),
			/resolved URL is not in the shape required by tryParseCompatibleResolvedUrl/,
			"Expected captureFullContainerState to reject a resolver emitting a non-conforming URL shape",
		);
	});
});
