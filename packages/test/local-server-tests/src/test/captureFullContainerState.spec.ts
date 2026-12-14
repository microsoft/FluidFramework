/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { bufferToString, stringToBuffer } from "@fluid-internal/client-utils";
import type {
	IContainer,
	IRuntimeFactory,
} from "@fluidframework/container-definitions/internal";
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
import { SummaryType } from "@fluidframework/driver-definitions";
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
	LocalCodeLoader,
	type TestFluidObject,
} from "@fluidframework/test-utils/internal";

import { createLoader, LocalServerTestResources } from "./utils.js";

const resources = new LocalServerTestResources();

const toComparableArray = (map: ISharedMap): [string, unknown][] =>
	[...map.entries()].map(([key, value]) => [
		key,
		isFluidHandle(value) ? toFluidHandleInternal(value).absolutePath : value,
	]);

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
										readBlob(storageTarget, id);
								}
								if (storageProp === "getSnapshot" && storageTarget.getSnapshot !== undefined) {
									return storageTarget.getSnapshot.bind(storageTarget);
								}
								const value: unknown = Reflect.get(
									storageTarget,
									storageProp,
									storageReceiver,
								);
								return value;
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
 * Makes live blob-read fallbacks fail so storage cannot mask incomplete captured state.
 */
function makeFactoryWithFailingReadBlob(
	inner: IDocumentServiceFactory,
): IDocumentServiceFactory {
	return makeFactoryWithReadBlob(inner, async () => {
		throw new Error("readBlob hit live storage — captured artifact was not self-contained");
	});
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
	const deltaConnectionServer = resources.createServer();
	const { urlResolver, codeDetails, codeLoader, loaderProps, documentServiceFactory } =
		createLoader({ deltaConnectionServer });

	const container = await createDetachedContainer({ codeDetails, ...loaderProps });
	resources.addContainer(container);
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
	afterEach(async () => {
		await resources.dispose();
	});

	function assertLegacyBlobEncoding(serializedState: string): void {
		let foundSnapshotBlobs = false;
		JSON.parse(serializedState, (key: string, value: unknown): unknown => {
			assert.notStrictEqual(key, "blobContentsEncoding");
			if (key === "snapshotBlobs") {
				assert(typeof value === "object" && value !== null);
				for (const contents of Object.values(value)) {
					assert(typeof contents === "string");
					stringToBuffer(contents, "utf8");
				}
				foundSnapshotBlobs = true;
			}
			return value;
		});
		assert(foundSnapshotBlobs, "Expected snapshot blobs for legacy-reader coverage");
	}

	const blobCaptureModes: ("inline" | "reference")[] = ["inline", "reference"];
	for (const blobCaptureMode of blobCaptureModes) {
		it(`preserves binary summary bytes through ${blobCaptureMode} capture, online/offline load, and reserialization`, async () => {
			const deltaConnectionServer = LocalDeltaConnectionServer.create();
			const { urlResolver, documentServiceFactory, codeDetails, runtimeFactory } =
				createLoader({ deltaConnectionServer });
			const binaryContents = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xc0]);
			let binaryLoads = 0;
			const binaryRuntimeFactory: IRuntimeFactory = {
				get IRuntimeFactory() {
					return this;
				},
				instantiateRuntime: async (context, existing) => {
					if (existing) {
						const blobId = context.baseSnapshot?.blobs.binary;
						assert(blobId !== undefined, "Expected binary summary blob");
						const contents = await context.storage.readBlob(blobId);
						assert.deepStrictEqual(new Uint8Array(contents), binaryContents);
						binaryLoads++;
					}
					const runtime = await runtimeFactory.instantiateRuntime(context, existing);
					const createSummary = runtime.createSummary.bind(runtime);
					runtime.createSummary = (...args) => {
						const summary = createSummary(...args);
						summary.tree.binary = { type: SummaryType.Blob, content: binaryContents };
						return summary;
					};
					return runtime;
				},
			};
			const codeLoader = new LocalCodeLoader([[codeDetails, binaryRuntimeFactory]]);
			const containers: IContainer[] = [];
			try {
				const container = await createDetachedContainer({
					codeDetails,
					codeLoader,
					documentServiceFactory,
					urlResolver,
				});
				containers.push(container);
				assertLegacyBlobEncoding(container.serialize());
				await container.attach(urlResolver.createCreateNewRequest("binary-summary"));
				assertLegacyBlobEncoding(await getRequiredPendingLocalState(container));
				const url = await container.getAbsoluteUrl("");
				assert(url !== undefined);
				const pendingLocalState = await captureFullContainerState({
					urlResolver,
					documentServiceFactory,
					request: { url },
					blobCaptureMode,
				});
				const online = await loadFrozenContainerFromPendingState({
					codeLoader,
					pendingLocalState,
					urlResolver,
					documentServiceFactory: makeFactoryWithFailingReadBlob(documentServiceFactory),
					request: { url },
				});
				containers.push(online);
				const offline = await loadFrozenContainerFromPendingState({
					codeLoader,
					pendingLocalState,
				});
				containers.push(offline);
				const reserialized = await getRequiredPendingLocalState(offline);
				const restored = await loadFrozenContainerFromPendingState({
					codeLoader,
					pendingLocalState: reserialized,
				});
				containers.push(restored);
				assert.strictEqual(binaryLoads, 3);
			} finally {
				for (const container of containers) {
					container.close();
				}
				await deltaConnectionServer.close();
			}
		});
	}

	for (const blobCaptureMode of blobCaptureModes) {
		it(`revives an unreferenced data store through ${blobCaptureMode} capture and saved ops without live storage reads`, async () => {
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
				}
			} finally {
				frozenContainer?.close();
				documentService?.dispose();
				container.close();
				await deltaConnectionServer.close();
			}
		});
	}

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
		resources.addContainer(frozenContainer);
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
		resources.addContainer(frozenContainer);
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
		resources.addContainer(frozenContainer);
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
		resources.addContainer(frozenContainer);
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
		resources.addContainer(frozenContainer);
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
		resources.addContainer(frozenContainer);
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
		resources.addContainer(frozenContainer);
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

	it("captures structural state in reference mode without snapshot or post-snapshot attachment payloads", async () => {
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
			const snapshotHandle = await testFluidObject.runtime.uploadBlob(
				stringToBuffer(snapshotPayload, "utf8"),
			);
			testFluidObject.root.set("snapshotBlob", snapshotHandle);
			testFluidObject.root.set("snapshotValue", "before attach");
			await container.attach(urlResolver.createCreateNewRequest("test"));

			const postSnapshotPayload = "post-snapshot-attachment";
			const postSnapshotHandle = await testFluidObject.runtime.uploadBlob(
				stringToBuffer(postSnapshotPayload, "utf8"),
			);
			testFluidObject.root.set("postSnapshotBlob", postSnapshotHandle);
			testFluidObject.root.set("postSnapshotValue", "after attach");
			if (container.isDirty) {
				await timeoutPromise((resolve) => container.once("saved", () => resolve()));
			}
			const url = await container.getAbsoluteUrl("");
			assert(url !== undefined);
			const captureReads: string[] = [];
			const recordingFactory = makeFactoryWithReadBlob(
				documentServiceFactory,
				async (storage, id) => {
					captureReads.push(id);
					return storage.readBlob(id);
				},
			);
			const pendingLocalState = await captureFullContainerState({
				urlResolver,
				documentServiceFactory: recordingFactory,
				request: { url },
				blobCaptureMode: "reference",
			});
			const capturedState: {
				baseSnapshot: ISnapshotTree;
				snapshotBlobs: Record<string, string>;
				attachmentBlobContents?: Record<string, string>;
				blobContentsMode?: "reference" | "attachmentsOmitted";
				savedOps: ISequencedDocumentMessage[];
			} = JSON.parse(pendingLocalState);
			assert(Object.keys(capturedState.snapshotBlobs).length > 0);
			assert.strictEqual(capturedState.attachmentBlobContents, undefined);
			assert.strictEqual(capturedState.blobContentsMode, "attachmentsOmitted");

			const blobsTree: ISnapshotTree | undefined = capturedState.baseSnapshot.trees[".blobs"];
			assert(blobsTree !== undefined, "Expected snapshot attachment references");
			const snapshotAttachmentIds = Object.entries(blobsTree.blobs)
				.filter(([name]) => name !== ".redirectTable")
				.map(([, storageId]) => storageId);
			assert(snapshotAttachmentIds.length > 0, "Snapshot must contain an attachment");
			const postSnapshotReferences = capturedState.savedOps.flatMap((op) =>
				extractBlobAttachReferences(op),
			);
			assert(postSnapshotReferences.length > 0, "Saved ops must contain a BlobAttach");
			const attachmentIds = new Set([
				...snapshotAttachmentIds,
				...postSnapshotReferences.map((reference) => reference.storageId),
			]);
			assert(
				captureReads.every((id) => !attachmentIds.has(id)),
				"Capture must not explicitly read omitted attachment payloads via readBlob",
			);

			const replayReads: string[] = [];
			const attachmentOnlyFactory = makeFactoryWithReadBlob(
				documentServiceFactory,
				async (storage, id) => {
					assert(attachmentIds.has(id), `Structural blob ${id} fell through to storage`);
					replayReads.push(id);
					return storage.readBlob(id);
				},
			);
			const frozenContainer = await loadFrozenContainerFromPendingState({
				codeLoader,
				documentServiceFactory: attachmentOnlyFactory,
				urlResolver,
				request: { url },
				pendingLocalState,
			});
			containers.push(frozenContainer);
			const entryPoint: FluidObject<TestFluidObject> = await frozenContainer.getEntryPoint();
			assert(entryPoint.ITestFluidObject !== undefined);
			const root = entryPoint.ITestFluidObject.root;
			assert.strictEqual(root.get("snapshotValue"), "before attach");
			assert.strictEqual(root.get("postSnapshotValue"), "after attach");
			assert.deepStrictEqual(replayReads, []);
			for (const [key, payload] of [
				["snapshotBlob", snapshotPayload],
				["postSnapshotBlob", postSnapshotPayload],
			]) {
				const handle: unknown = root.get(key);
				assert(isFluidHandle(handle));
				assert.deepStrictEqual(await handle.get(), stringToBuffer(payload, "utf8"));
			}
			assert.deepStrictEqual(new Set(replayReads), attachmentIds);

			for (const omissionMarker of ["attachmentsOmitted", undefined]) {
				const offlineContainer = await loadFrozenContainerFromPendingState({
					codeLoader,
					pendingLocalState: JSON.stringify({
						...capturedState,
						blobContentsMode: omissionMarker,
					}),
				});
				containers.push(offlineContainer);
				const reserializedOfflineContainer = await loadFrozenContainerFromPendingState({
					codeLoader,
					pendingLocalState: await getRequiredPendingLocalState(offlineContainer),
				});
				containers.push(reserializedOfflineContainer);
				const offlineEntryPoint: FluidObject<TestFluidObject> =
					await reserializedOfflineContainer.getEntryPoint();
				assert(offlineEntryPoint.ITestFluidObject !== undefined);
				const offlineRoot = offlineEntryPoint.ITestFluidObject.root;
				assert.strictEqual(offlineRoot.get("snapshotValue"), "before attach");
				assert.strictEqual(offlineRoot.get("postSnapshotValue"), "after attach");
				for (const key of ["snapshotBlob", "postSnapshotBlob"]) {
					const handle: unknown = offlineRoot.get(key);
					assert(isFluidHandle(handle));
					await assert.rejects(
						async () => handle.get(),
						(error: Error) => {
							// Handle resolution wraps the storage UsageError in a response exception.
							assert.match(error.message, /blob payload was not captured/);
							assert.match(error.message, /online form/);
							if (omissionMarker === "attachmentsOmitted") {
								assert.match(error.message, /blobCaptureMode: "reference"/);
								assert.match(error.message, /omits attachment payloads/);
							} else {
								assert.match(error.message, /"reference" omits attachment payloads/);
							}
							return true;
						},
					);
				}
			}
		} finally {
			for (const loadedContainer of containers) {
				loadedContainer.close();
			}
			await deltaConnectionServer.close();
		}
	});

	it("captures references that can seed multiple independent online containers", async () => {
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
			const blobPayload = "reference-mode-attachment";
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
			const parsedReferenceState: {
				snapshotBlobs: Record<string, string>;
				blobContentsMode?: "attachmentsOmitted";
				attachmentBlobContents?: Record<string, string>;
			} = JSON.parse(referenceState);
			const parsedInlineState: { snapshotBlobs: Record<string, string> } =
				JSON.parse(inlineState);
			assert.deepStrictEqual(
				parsedReferenceState.snapshotBlobs,
				parsedInlineState.snapshotBlobs,
				"Reference mode should capture the same structural blob payloads as inline mode",
			);
			assert.strictEqual(
				parsedReferenceState.blobContentsMode,
				"attachmentsOmitted",
				"Reference mode should identify attachment omission without requiring live structural reads",
			);
			assert.strictEqual(
				parsedReferenceState.attachmentBlobContents,
				undefined,
				"Reference mode should omit attachment payloads",
			);
			assert(
				referenceState.length < inlineState.length,
				"Reference mode should be smaller than the default inline state",
			);

			const legacyReferenceState = JSON.stringify({
				...JSON.parse(referenceState),
				snapshotBlobs: {},
				blobContentsMode: "reference",
			});
			await assert.rejects(
				async () =>
					loadFrozenContainerFromPendingState({
						codeLoader,
						pendingLocalState: legacyReferenceState,
					}),
				/Legacy reference-only state.*requires online driver wiring.*Recapture with a loader that includes structural contents in reference mode/,
				"Fully offline loading should clearly reject legacy reference-only state",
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

			const loadFromBaseline = async (
				pendingLocalState = referenceState,
			): Promise<{
				container: IContainer;
				root: ISharedMap;
			}> => {
				const loadedContainer = await loadExistingContainer({
					codeLoader,
					documentServiceFactory,
					urlResolver,
					request: { url },
					pendingLocalState,
				});
				containers.push(loadedContainer);
				await waitContainerToCatchUp(loadedContainer);
				const entryPoint: FluidObject<TestFluidObject> = await loadedContainer.getEntryPoint();
				assert(
					entryPoint.ITestFluidObject !== undefined,
					"Expected loaded container entrypoint to be a valid TestFluidObject",
				);
				return { container: loadedContainer, root: entryPoint.ITestFluidObject.root };
			};

			const [first, second] = await Promise.all([loadFromBaseline(), loadFromBaseline()]);
			const legacy = await loadFromBaseline(legacyReferenceState);
			assert.strictEqual(legacy.root.get("baseline"), "captured");
			const legacyBlob = await legacy.root.get("blobHandle").get();
			assert.strictEqual(bufferToString(legacyBlob, "utf8"), blobPayload);
			legacy.container.close();
			assert.strictEqual(first.root.get("baseline"), "captured");
			assert.strictEqual(second.root.get("baseline"), "captured");
			const retrievedBlob = await first.root.get("blobHandle").get();
			assert.strictEqual(
				bufferToString(retrievedBlob, "utf8"),
				blobPayload,
				"Reference-mode loads should fetch omitted attachment contents from live storage",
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
			containers.push(finalContainer);
			await waitContainerToCatchUp(finalContainer);
			const finalEntryPoint: FluidObject<TestFluidObject> =
				await finalContainer.getEntryPoint();
			assert(finalEntryPoint.ITestFluidObject !== undefined);
			assert.strictEqual(finalEntryPoint.ITestFluidObject.root.get("firstEdit"), "first");
			assert.strictEqual(finalEntryPoint.ITestFluidObject.root.get("secondEdit"), "second");
		} finally {
			for (const loadedContainer of containers) {
				loadedContainer.close();
			}
			await deltaConnectionServer.close();
		}
	});

	it("captures reference state with a driver-specific URL and rejects offline loading", async () => {
		const {
			container,
			testFluidObject,
			urlResolver,
			codeLoader,
			documentServiceFactory,
			deltaConnectionServer,
		} = await initialize();
		try {
			testFluidObject.root.set("baseline", "captured");
			await container.attach(urlResolver.createCreateNewRequest("test"));
			testFluidObject.root.set("afterSnapshot", "saved");
			if (container.isDirty) {
				await timeoutPromise((resolve) => container.once("saved", () => resolve()));
			}
			const url = await container.getAbsoluteUrl("");
			assert(url !== undefined);
			const resolvedUrl = await urlResolver.resolve({ url });
			assert(resolvedUrl !== undefined);
			const driverSpecificResolvedUrl: IResolvedUrl = {
				...resolvedUrl,
				url: "fluid://example.com/single-segment",
			};
			const driverSpecificResolver: IUrlResolver = {
				resolve: async () => driverSpecificResolvedUrl,
				getAbsoluteUrl: async () => url,
			};
			const driverSpecificFactory: IDocumentServiceFactory = {
				createContainer: async (...args) => documentServiceFactory.createContainer(...args),
				createDocumentService: async (requestedResolvedUrl, ...args) => {
					assert.strictEqual(requestedResolvedUrl.url, driverSpecificResolvedUrl.url);
					// The local driver needs its own URL shape to locate the test document.
					return documentServiceFactory.createDocumentService(
						{ ...requestedResolvedUrl, url: resolvedUrl.url },
						...args,
					);
				},
			};
			const pendingLocalState = await captureFullContainerState({
				urlResolver: driverSpecificResolver,
				documentServiceFactory: driverSpecificFactory,
				request: { url },
				blobCaptureMode: "reference",
			});
			const parsed: {
				url: string;
				snapshotBlobs: Record<string, string>;
				savedOps: ISequencedDocumentMessage[];
			} = JSON.parse(pendingLocalState);
			assert.strictEqual(parsed.url, driverSpecificResolvedUrl.url);
			assert(Object.keys(parsed.snapshotBlobs).length > 0);
			assert(parsed.savedOps.length > 0);
			await assert.rejects(
				loadFrozenContainerFromPendingState({ codeLoader, pendingLocalState }),
				/pending state URL is not in a parseable form/,
			);
		} finally {
			container.close();
			await deltaConnectionServer.close();
		}
	});

	it("rejects inline capture when the resolver emits a non-conforming URL shape", async () => {
		const { container, documentServiceFactory, deltaConnectionServer } = await initialize();

		// A resolver whose IResolvedUrl.url violates tryParseCompatibleResolvedUrl's
		// required shape (`protocol://<string>/<tenantId>/<docId>(?...)`). The captured
		// inline artifact would not be rehydratable via the offline form of
		// loadFrozenContainerFromPendingState, so preserve its capture-time rejection.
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

		try {
			await assert.rejects(
				captureFullContainerState({
					urlResolver: malformedResolver,
					documentServiceFactory,
					request: { url: "https://example.com/anything" },
				}),
				/resolved URL is not in the shape required by tryParseCompatibleResolvedUrl/,
			);
		} finally {
			container.close();
			await deltaConnectionServer.close();
		}
	});
});
