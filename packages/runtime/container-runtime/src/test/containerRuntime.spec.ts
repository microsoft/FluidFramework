/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { bufferToString, stringToBuffer } from "@fluid-internal/client-utils";
import {
	AttachState,
	type ICriticalContainerError,
} from "@fluidframework/container-definitions";
import {
	ContainerErrorTypes,
	isIDeltaManagerFull,
	type IDeltaManagerFull,
	type IContainer,
	type IContainerContext,
	type IContainerContextInternal,
	type IBatchMessage,
	type IContainerStorageService,
	type ILoader,
} from "@fluidframework/container-definitions/internal";
import type { IContainerRuntime } from "@fluidframework/container-runtime-definitions/internal";
import type {
	ConfigTypes,
	FluidObject,
	IConfigProviderBase,
	IResponse,
} from "@fluidframework/core-interfaces";
import type {
	HasListeners,
	IErrorBase,
	ISignalEnvelope,
	ITelemetryBaseLogger,
	OpaqueJsonDeserialized,
} from "@fluidframework/core-interfaces/internal";
import { Deferred } from "@fluidframework/core-utils/internal";
import type {
	ISequencedClient,
	ISummaryTree,
	SummaryObject,
} from "@fluidframework/driver-definitions";
import {
	type ISnapshot,
	type ISummaryContext,
	type ISnapshotTree,
	MessageType,
	type ISequencedDocumentMessage,
	type IVersion,
	type FetchSource,
	type IDocumentAttributes,
	SummaryType,
} from "@fluidframework/driver-definitions/internal";
import {
	createIdCompressor,
	SerializationVersion,
} from "@fluidframework/id-compressor/internal";
import type {
	FluidDataStoreMessage,
	ISummaryTreeWithStats,
	FluidDataStoreRegistryEntry,
	IFluidDataStoreContext,
	IFluidDataStoreFactory,
	IFluidDataStoreRegistry,
	NamedFluidDataStoreRegistryEntries,
	IRuntimeMessageCollection,
	ISequencedMessageEnvelope,
	ITelemetryContext,
	ISummarizeInternalResult,
	StagingModeChangedEvent,
} from "@fluidframework/runtime-definitions/internal";
import { FlushMode } from "@fluidframework/runtime-definitions/internal";
import {
	cleanedPackageVersion,
	defaultMinVersionForCollab,
} from "@fluidframework/runtime-utils/internal";
import {
	type IFluidErrorBase,
	MockLogger,
	UsageError,
	createChildLogger,
	isFluidError,
	isILoggingError,
	mixinMonitoringContext,
} from "@fluidframework/telemetry-utils/internal";
import {
	MockAudience,
	MockDeltaManager,
	MockFluidDataStoreRuntime,
	MockQuorumClients,
} from "@fluidframework/test-runtime-utils/internal";
import Sinon, { type SinonFakeTimers } from "sinon";

import type { IBlobManagerEvents } from "../blobManager/index.js";
import { ChannelCollection } from "../channelCollection.js";
import { CompressionAlgorithms } from "../compressionDefinitions.js";
import {
	ContainerRuntime,
	type IContainerRuntimeOptions,
	type IPendingRuntimeState,
	agentSchedulerId,
	defaultPendingOpsWaitTimeoutMs,
	getSingleUseLegacyLogCallback,
	type ContainerRuntimeOptionsInternal,
	type IContainerRuntimeOptionsInternal,
	type UnknownIncomingTypedMessage,
} from "../containerRuntime.js";
import { FluidDataStoreRegistry } from "../dataStoreRegistry.js";
import { GarbageCollector } from "../gc/index.js";
import {
	ContainerMessageType,
	type InboundSequencedContainerRuntimeMessage,
	type LocalContainerRuntimeMessage,
	type UnknownContainerRuntimeMessage,
} from "../messageTypes.js";
import type {
	BatchResubmitInfo,
	InboundMessageResult,
	LocalBatchMessage,
} from "../opLifecycle/index.js";
import { type IPendingMessage, PendingStateManager } from "../pendingStateManager.js";
import { disableStrictLoaderLayerCompatibilityCheckKey } from "../runtimeLayerCompatState.js";
import {
	type ISummaryCancellationToken,
	type IContainerRuntimeMetadata,
	neverCancelledSummaryToken,
	idCompressorBlobName,
	metadataBlobName,
	recentBatchInfoBlobName,
	type IRefreshSummaryAckOptions,
	summarizerClientType,
} from "../summary/index.js";

type Patch<T, U> = Omit<T, keyof U> & U;

type ContainerRuntime_WithPrivates = Patch<
	ContainerRuntime,
	{ flush: (resubmitInfo?: BatchResubmitInfo) => void; channelCollection: ChannelCollection }
>;

const testDataStoreMessage = {
	type: "op",
	content: { address: "test-address", contents: "test-contents" },
} as const satisfies FluidDataStoreMessage;

function genTestDataStoreMessage(contents: unknown): FluidDataStoreMessage {
	return {
		type: "op",
		content: { address: "test-address", contents },
	};
}

function submitDataStoreOp(
	runtime: Pick<ContainerRuntime, "submitMessage">,
	id: string,
	contents: FluidDataStoreMessage,
	localOpMetadata?: unknown,
): void {
	runtime.submitMessage(
		{
			type: ContainerMessageType.FluidDataStoreOp,
			contents: {
				address: id,
				contents,
			},
		},
		localOpMetadata,
	);
}

const changeConnectionState = (
	runtime: Omit<ContainerRuntime, "submit">,
	connected: boolean,
	clientId: string,
): void => {
	const audience = runtime.getAudience() as MockAudience;
	audience.setCurrentClientId(clientId);

	// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access -- Modifying private property
	(runtime as any)._getClientId = () => clientId;

	runtime.setConnectionState(connected, clientId);
};

interface ISignalEnvelopeWithClientIds {
	envelope: ISignalEnvelope<UnknownIncomingTypedMessage>;
	clientId: string;
	targetClientId?: string;
}

function isSignalEnvelope(obj: unknown): obj is ISignalEnvelope<UnknownIncomingTypedMessage> {
	return (
		typeof obj === "object" &&
		obj !== null &&
		"contents" in obj &&
		typeof obj.contents === "object" &&
		obj.contents !== null &&
		"content" in obj.contents &&
		"type" in obj.contents &&
		typeof obj.contents.type === "string" &&
		(!("address" in obj) || typeof obj.address === "string" || obj.address === undefined) &&
		(!("clientBroadcastSignalSequenceNumber" in obj) ||
			typeof obj.clientBroadcastSignalSequenceNumber === "number")
	);
}

let sandbox: Sinon.SinonSandbox;

function stubChannelCollection(
	containerRuntime: ContainerRuntime_WithPrivates,
): Sinon.SinonStubbedInstance<ChannelCollection> {
	// Pass data store op right back to ContainerRuntime
	const reSubmitFake = sandbox
		.stub<Parameters<ChannelCollection["reSubmitContainerMessage"]>, void>()
		.callsFake(containerRuntime.submitMessage.bind(containerRuntime));

	const stub = Sinon.createStubInstance(
		// createSubInstance does not work with property methods (which are
		// used for stricter typing); so, override via a subclass here.
		class TestChannelCollection extends ChannelCollection {
			// @ts-expect-error -- redefine as instance method for stubbing
			public reSubmitContainerMessage(
				..._args: Parameters<ChannelCollection["reSubmitContainerMessage"]>
			): void {}
			// @ts-expect-error -- redefine as instance method for stubbing
			public rollbackDataStoreOp(
				..._args: Parameters<ChannelCollection["rollbackDataStoreOp"]>
			) {}
		},
		{
			setConnectionState: sandbox.stub(),
			reSubmitContainerMessage: reSubmitFake,
			rollbackDataStoreOp: sandbox.stub(),
			notifyStagingMode: sandbox.stub(),
			dispose: sandbox.stub(),
		},
	);

	containerRuntime.channelCollection = stub;
	return stub;
}

function assertSignalContentIsAString(
	content: OpaqueJsonDeserialized<unknown> | string,
): asserts content is string {
	assert(typeof content === "string", "Signal content expected to be a string");
}

describe("Runtime", () => {
	const configProvider = (settings: Record<string, ConfigTypes>): IConfigProviderBase => ({
		getRawConfig: (name: string): ConfigTypes => settings[name],
	});

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	let submittedOps: any[] = [];
	let submittedSignals: ISignalEnvelopeWithClientIds[] = [];
	let opFakeSequenceNumber = 1;
	let clock: SinonFakeTimers;

	before(() => {
		clock = Sinon.useFakeTimers();
	});

	beforeEach(() => {
		submittedOps = [];
		opFakeSequenceNumber = 1;
		submittedSignals = [];
		sandbox = Sinon.createSandbox();
	});

	afterEach(() => {
		clock.reset();
	});

	after(() => {
		clock.restore();
	});

	const mockClientId = "mockClientId";

	// Mock the storage layer so "submitSummary" works.
	const defaultMockStorage: Partial<IContainerStorageService> = {
		uploadSummaryWithContext: async (summary: ISummaryTree, context: ISummaryContext) => {
			return "fakeHandle";
		},
	};
	const getMockContext = (
		params: {
			settings?: Record<string, ConfigTypes>;
			logger?: ITelemetryBaseLogger;
			mockStorage?: Partial<IContainerStorageService>;
			loadedFromVersion?: IVersion;
			baseSnapshot?: ISnapshotTree;
			connected?: boolean;
			attachState?: AttachState;
			updatePendingOpState?: (pending: boolean) => void;
		} = {},
		clientId: string = mockClientId,
	): Partial<IContainerContextInternal> => {
		const {
			settings = {},
			logger = new MockLogger(),
			mockStorage = defaultMockStorage,
			loadedFromVersion,
			baseSnapshot,
			connected = true,
			attachState = AttachState.Attached,
			updatePendingOpState = (_pending: boolean): void => {},
		} = params;

		const mockContext = {
			attachState,
			deltaManager: new MockDeltaManager(),
			audience: new MockAudience(),
			quorum: new MockQuorumClients(),
			taggedLogger: mixinMonitoringContext(logger, configProvider(settings)).logger,
			clientDetails: { capabilities: { interactive: true } },
			closeFn: (_error?: ICriticalContainerError): void => {},
			updateDirtyContainerState: (_dirty: boolean) => {},
			updatePendingOpState,
			getLoadedFromVersion: () => loadedFromVersion,
			submitBatchFn: (messages: IBatchMessage[]) => {
				for (const message of messages) {
					submittedOps.push({
						...JSON.parse(message.contents ?? "{}"),
						metadata: message.metadata,
					});
					opFakeSequenceNumber++;
				}
				return opFakeSequenceNumber - 1;
			},
			submitSummaryFn: (contents) => {
				submittedOps.push({ ...contents, metadata: undefined }); // Note: this object shape is for testing only. Not representative of real ops.
				return opFakeSequenceNumber++;
			},
			submitSignalFn: (content: unknown, targetClientId?: string) => {
				assert(isSignalEnvelope(content), "Invalid signal envelope");
				submittedSignals.push({
					envelope: content,
					clientId,
					targetClientId,
				}); // Note: this object shape is for testing only. Not representative of real signals.
			},
			clientId,
			connected,
			storage: mockStorage as IContainerStorageService,
			baseSnapshot,
		} satisfies Partial<IContainerContextInternal>;

		// Update the delta manager's last message which is used for validation during summarization.
		mockContext.deltaManager.lastMessage = {
			clientId: mockClientId,
			type: MessageType.Operation,
			sequenceNumber: 0,
			timestamp: Date.now(),
			minimumSequenceNumber: 0,
			referenceSequenceNumber: 0,
			clientSequenceNumber: 0,
			contents: undefined,
		};
		return mockContext;
	};

	const mockProvideEntryPoint = async () => ({
		myProp: "myValue",
	});

	describe("Container Runtime", () => {
		describe("Initialization resource ownership", () => {
			afterEach(() => {
				sandbox.restore();
			});

			for (const phase of ["base state", "stashed ops"] as const) {
				it(`disposes the runtime and clears timers when ${phase} initialization rejects`, async () => {
					const error = new Error("Initialization failed");
					const dispose = sandbox.spy(ContainerRuntime.prototype, "dispose");
					const rejectInitialization = async (): Promise<never> => {
						assert(clock.countTimers() > 0, "The runtime should own an active timer");
						throw error;
					};
					if (phase === "base state") {
						sandbox
							.stub(GarbageCollector.prototype, "initializeBaseState")
							.callsFake(rejectInitialization);
					} else {
						sandbox
							.stub(PendingStateManager.prototype, "applyStashedOpsAt")
							.callsFake(rejectInitialization);
					}

					await assert.rejects(
						ContainerRuntime.loadRuntime2({
							context: getMockContext() as IContainerContext,
							registry: new FluidDataStoreRegistry([]),
							existing: false,
							runtimeOptions: {
								summaryOptions: { summaryConfigOverrides: { state: "disabled" } },
							},
							provideEntryPoint: mockProvideEntryPoint,
						}),
						(thrown: unknown) => thrown === error,
					);
					assert.equal(dispose.callCount, 1, "The failed runtime must be disposed once");
					assert.equal(clock.countTimers(), 0, "Initialization must not leave timers running");
				});
			}

			it("transfers ownership to the caller after successful initialization", async () => {
				const { runtime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						summaryOptions: { summaryConfigOverrides: { state: "disabled" } },
					},
					provideEntryPoint: mockProvideEntryPoint,
				});
				try {
					assert.equal(runtime.disposed, false, "The returned runtime must remain usable");
					assert(clock.countTimers() > 0, "The returned runtime should retain its timer");
				} finally {
					runtime.dispose();
				}
				assert.equal(clock.countTimers(), 0, "Caller disposal must clear the timer");
			});
		});

		describe("Summarizer creation telemetry", () => {
			const requestEvent =
				"ContainerRuntime:SummarizerCreationRequestedWithSummarizerInQuorum";
			const initialDelayMs = 10;
			const parent: ISequencedClient = {
				sequenceNumber: 0,
				client: {
					details: { capabilities: { interactive: true } },
					mode: "write",
					permission: [],
					scopes: [],
					user: { id: "parent" },
				},
			};
			const child: ISequencedClient = {
				sequenceNumber: 1,
				client: {
					...parent.client,
					details: { type: summarizerClientType, capabilities: { interactive: false } },
				},
			};
			let logger: MockLogger;
			let quorum: MockQuorumClients;
			let deltaManager: MockDeltaManager;
			let childLoad: Deferred<IContainer>;
			let resolve: Sinon.SinonStub<Parameters<ILoader["resolve"]>, Promise<IContainer>>;
			let runtime: ContainerRuntime | undefined;

			beforeEach(async () => {
				logger = new MockLogger();
				childLoad = new Deferred<IContainer>();
				resolve = sandbox
					.stub<Parameters<ILoader["resolve"]>, Promise<IContainer>>()
					.returns(childLoad.promise);
				const context = getMockContext({ logger });
				assert(context.quorum instanceof MockQuorumClients);
				assert(context.deltaManager instanceof MockDeltaManager);
				quorum = context.quorum;
				deltaManager = context.deltaManager;
				quorum.addMember(mockClientId, parent);
				quorum.addMember("incumbent", child);
				const contextWithLoader: Partial<IContainerContext> = {
					...context,
					loader: { resolve },
				};
				({ runtime } = await ContainerRuntime.loadRuntime2({
					context: contextWithLoader as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: { summaryOptions: { initialSummarizerDelayMs: initialDelayMs } },
					provideEntryPoint: mockProvideEntryPoint,
				}));
			});

			afterEach(async () => {
				runtime?.dispose();
				runtime = undefined;
				if (resolve.called) {
					childLoad.reject(new Error("Test ended before the child loaded"));
					await clock.tickAsync(0);
				}
			});

			function removeIncumbent(): void {
				assert(deltaManager.lastMessage !== undefined);
				deltaManager.lastSequenceNumber = 3;
				deltaManager.lastMessage = {
					...deltaManager.lastMessage,
					sequenceNumber: 3,
					timestamp: 1000,
				};
				quorum.removeMember("incumbent");
			}

			function requestEventCount(): number {
				return logger.events.filter(({ eventName }) => eventName === requestEvent).length;
			}

			it("reports the request after the startup delay when another summarizer remains", async () => {
				deltaManager.lastSequenceNumber = 2;
				quorum.addMember("remaining", { ...child, sequenceNumber: 2 });
				removeIncumbent();
				assert.equal(resolve.callCount, 0);
				assert.equal(requestEventCount(), 0);
				logger.assertMatch([{ eventName: "SummaryManager:CreatingSummarizer" }]);

				await clock.tickAsync(initialDelayMs);

				assert.equal(resolve.callCount, 1);
				assert.equal(requestEventCount(), 1);
				logger.assertMatch([
					{
						eventName: requestEvent,
						trigger: "creationRequest",
						requestingClientId: mockClientId,
						sequenceNumber: 3,
						sequencedTimestamp: 1000,
						summarizerCount: 1,
						summarizerClientIds: '["remaining"]',
						electedParentId: mockClientId,
						electedClientId: mockClientId,
						presenceRuleWouldPreventCreation: true,
					},
				]);
			});

			it("requests a child without reporting the event when no summarizer remains", async () => {
				removeIncumbent();

				await clock.tickAsync(initialDelayMs);

				assert.equal(resolve.callCount, 1);
				assert.equal(requestEventCount(), 0);
			});

			it("reports intent but no request when the election changes during the startup delay", async () => {
				deltaManager.lastSequenceNumber = 2;
				quorum.addMember("remaining", { ...child, sequenceNumber: 2 });
				removeIncumbent();
				assert.equal(requestEventCount(), 0);
				logger.assertMatch([{ eventName: "SummaryManager:CreatingSummarizer" }]);

				deltaManager.lastSequenceNumber = 4;
				quorum.addMember("new-incumbent", { ...child, sequenceNumber: 4 });
				await clock.tickAsync(initialDelayMs);

				assert.equal(resolve.callCount, 0);
				assert.equal(requestEventCount(), 0);
			});
		});

		describe("legacy loader compatibility", () => {
			for (const [name, settings] of [
				["strict compatibility enabled by default", {}],
				[
					"strict compatibility disabled",
					{ [disableStrictLoaderLayerCompatibilityCheckKey]: true },
				],
			] as const) {
				it(`rejects a loader without a tagged logger when ${name}`, async () => {
					const untaggedLogger = new MockLogger();
					const closeFn = Sinon.fake();
					const legacyContext = {
						...getMockContext({ logger: untaggedLogger, settings }),
						taggedLogger: undefined,
						logger: untaggedLogger,
						closeFn,
					};

					await assert.rejects(
						ContainerRuntime.loadRuntime2({
							context: legacyContext as unknown as IContainerContext,
							registry: new FluidDataStoreRegistry([]),
							existing: false,
							provideEntryPoint: mockProvideEntryPoint,
						}),
						(error: Error) =>
							error instanceof UsageError &&
							error.message === "Loader must provide a tagged logger",
					);

					assert(closeFn.calledOnce, "The incompatible container should be closed");
					assert.deepEqual(
						untaggedLogger.events,
						[],
						"Runtime telemetry must not be sent to the untagged logger",
					);
				});
			}
		});

		describe("IdCompressor", () => {
			/**
			 * Asserts that pending local state and an attachment summary use the expected ID compressor serialization format.
			 *
			 * @remarks
			 * This helper changes runtime state: capturing pending state flushes the pending batch,
			 * and creating the attachment summary finalizes the compressor's next ID creation range.
			 *
			 * @param runtime - A runtime with an initialized ID compressor.
			 * @param expectedVersion - The serialization format version expected in both persisted representations.
			 */
			function assertSerializationVersion(
				runtime: ContainerRuntime,
				expectedVersion: SerializationVersion,
			): void {
				// Capture local session state before creating the summary finalizes newly allocated IDs.
				const pendingState = runtime.getPendingLocalState() as IPendingRuntimeState;
				assert(pendingState.pendingIdCompressorState !== undefined);
				// The base64 payload stores the format version in its first 64-bit floating-point slot.
				// stringToBuffer returns an ArrayBuffer, so Float64Array views the decoded bytes, matching the compressor's reader.
				assert.equal(
					new Float64Array(stringToBuffer(pendingState.pendingIdCompressorState, "base64"))[0],
					expectedVersion,
					"Pending state should use the selected serialization version",
				);

				const summary = runtime.createSummary();
				const blob: SummaryObject | undefined = summary.tree[idCompressorBlobName];
				assert(blob?.type === SummaryType.Blob);
				assert(typeof blob.content === "string");
				// Summary blobs JSON-encode the base64 string; pending state stores that string directly.
				const serialized: unknown = JSON.parse(blob.content);
				assert(typeof serialized === "string");
				assert.equal(
					new Float64Array(stringToBuffer(serialized, "base64"))[0],
					expectedVersion,
					"Summary should use the selected serialization version",
				);
			}

			for (const [oldestSupportedClient, expectedVersion] of [
				[undefined, SerializationVersion.V2],
				["2.0.0", SerializationVersion.V2],
				["3.3.0", SerializationVersion.V2],
				["3.4.0", SerializationVersion.V3],
			] as const) {
				for (const enableRuntimeIdCompressor of ["on", "delayed"] as const) {
					it(`selects V${expectedVersion} with oldestSupportedClient ${oldestSupportedClient} in ${enableRuntimeIdCompressor} mode`, async () => {
						const { runtime } = await ContainerRuntime.loadRuntime2({
							context: getMockContext({
								connected: enableRuntimeIdCompressor === "on",
							}) as IContainerContext,
							registry: new FluidDataStoreRegistry([]),
							existing: false,
							runtimeOptions: { enableRuntimeIdCompressor },
							provideEntryPoint: mockProvideEntryPoint,
							...(oldestSupportedClient === undefined ? {} : { oldestSupportedClient }),
						});

						if (enableRuntimeIdCompressor === "delayed") {
							const pendingState = runtime.getPendingLocalState() as IPendingRuntimeState;
							assert.equal(pendingState.pendingIdCompressorState, undefined);
							changeConnectionState(runtime, true, mockClientId);
							assert.equal(runtime.idCompressor, undefined);
							runtime.generateDocumentUniqueId();
							assertSerializationVersion(runtime, expectedVersion);
						} else {
							assert(runtime.idCompressor !== undefined);
							const id = runtime.idCompressor.generateCompressedId();
							const stableId = runtime.idCompressor.decompress(id);
							assertSerializationVersion(runtime, expectedVersion);
							assert.equal(runtime.idCompressor.recompress(stableId), id);
						}
					});
				}
			}

			it("selects V3 with the deprecated minVersionForCollab option", async () => {
				const { runtime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: { enableRuntimeIdCompressor: "on" },
					provideEntryPoint: mockProvideEntryPoint,
					minVersionForCollab: "3.4.0",
				});

				assertSerializationVersion(runtime, SerializationVersion.V3);
			});

			for (const source of ["summary", "pending state"] as const) {
				for (const serializedVersion of [SerializationVersion.V2, SerializationVersion.V3]) {
					for (const [oldestSupportedClient, requestedVersion] of [
						["3.3.0", SerializationVersion.V2],
						["3.4.0", SerializationVersion.V3],
					] as const) {
						it(`restores V${serializedVersion} ${source} with oldestSupportedClient ${oldestSupportedClient}`, async () => {
							const compressor = createIdCompressor(serializedVersion);
							const id = compressor.generateCompressedId();
							const stableId = compressor.decompress(id);
							if (source === "summary") {
								compressor.finalizeCreationRange(compressor.takeNextCreationRange());
							}

							// A different snapshot compressor verifies that pending state takes precedence.
							const snapshotCompressor =
								source === "summary"
									? compressor
									: createIdCompressor(SerializationVersion.V2);
							const metadata: IContainerRuntimeMetadata = {
								summaryFormatVersion: 1,
								documentSchema: {
									version: 1,
									refSeq: 0,
									info: { minVersionForCollab: "2.0.0" },
									runtime: { explicitSchemaControl: true, idCompressorMode: "on" },
								},
							};
							const blobs = new Map([
								[metadataBlobName, JSON.stringify(metadata)],
								[idCompressorBlobName, JSON.stringify(snapshotCompressor.serialize(false))],
							]);
							const context = {
								...getMockContext({
									baseSnapshot: {
										trees: { ".channels": { trees: {}, blobs: {} } },
										blobs: {
											[metadataBlobName]: metadataBlobName,
											[idCompressorBlobName]: idCompressorBlobName,
										},
									},
									mockStorage: {
										...defaultMockStorage,
										readBlob: async (blobId) => {
											const content = blobs.get(blobId);
											assert(content !== undefined, `Unexpected blob: ${blobId}`);
											return stringToBuffer(content, "utf8");
										},
									},
								}),
								pendingLocalState:
									source === "pending state"
										? { pendingIdCompressorState: compressor.serialize(true) }
										: undefined,
							};
							const { runtime } = await ContainerRuntime.loadRuntime2({
								context: context as IContainerContext,
								registry: new FluidDataStoreRegistry([]),
								existing: true,
								provideEntryPoint: mockProvideEntryPoint,
								oldestSupportedClient,
							});

							const restored = runtime.idCompressor;
							assert(restored !== undefined);
							if (source === "pending state") {
								assert.equal(restored.localSessionId, compressor.localSessionId);
								assert.equal(restored.recompress(stableId), id);
							} else {
								assert.notEqual(restored.localSessionId, compressor.localSessionId);
							}
							assert.equal(restored.decompress(restored.recompress(stableId)), stableId);
							assertSerializationVersion(
								runtime,
								serializedVersion === SerializationVersion.V3
									? SerializationVersion.V3
									: requestedVersion,
							);
							assert.notEqual(restored.decompress(restored.generateCompressedId()), stableId);
						});
					}
				}
			}

			it("finalizes idRange on attach", async () => {
				const logger = new MockLogger();
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});

				logger.clear();

				const compressor = containerRuntime.idCompressor;
				assert(compressor !== undefined);
				compressor.generateCompressedId();
				containerRuntime.createSummary();

				const range = compressor.takeNextCreationRange();
				assert.equal(
					range.ids,
					undefined,
					"All Ids should have been finalized after calling createSummary()",
				);
			});
		});

		describe("Batching", () => {
			it("Default flush mode", async () => {
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});

				assert.strictEqual(containerRuntime.flushMode, FlushMode.TurnBased);
			});

			it("Override default flush mode using options", async () => {
				const runtimeOptions: IContainerRuntimeOptionsInternal = {
					flushMode: FlushMode.Immediate,
				};
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions,
					provideEntryPoint: mockProvideEntryPoint,
				});

				assert.strictEqual(containerRuntime.flushMode, FlushMode.Immediate);
			});

			it("Throws UsageError and calls closeFn for invalid flushMode", async () => {
				const containerErrors: ICriticalContainerError[] = [];
				const context = {
					...getMockContext(),
					closeFn: (error?: ICriticalContainerError): void => {
						if (error !== undefined) {
							containerErrors.push(error);
						}
					},
				};
				// Cast through unknown to simulate a stale/invalid numeric flushMode value (e.g., the former FlushModeExperimental.Async = 2)
				const invalidFlushMode = 2 as unknown as FlushMode;

				await assert.rejects(
					ContainerRuntime.loadRuntime2({
						context: context as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: { flushMode: invalidFlushMode },
						provideEntryPoint: mockProvideEntryPoint,
					}),
					(error: Error) => {
						assert.ok(
							error instanceof UsageError,
							"Should throw a UsageError for invalid flushMode",
						);
						return true;
					},
				);

				assert.strictEqual(
					containerErrors.length,
					1,
					"closeFn should have been called with the error",
				);
				assert.ok(
					containerErrors[0] instanceof UsageError,
					"closeFn should have been called with a UsageError",
				);
			});

			it("Process empty batch", async () => {
				let batchBegin = 0;
				let batchEnd = 0;
				let callsToEnsure = 0;
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
				(containerRuntime as any).ensureNoDataModelChanges = (callback: () => void) => {
					callback();
					callsToEnsure++;
				};
				changeConnectionState(containerRuntime, false, mockClientId);

				// Not connected, so nothing is submitted on flush - just queued in PendingStateManager
				submitDataStoreOp(containerRuntime, "1", testDataStoreMessage, { emptyBatch: true });
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
				(containerRuntime as any).flush();
				changeConnectionState(containerRuntime, true, mockClientId);

				containerRuntime.on("batchBegin", () => batchBegin++);
				containerRuntime.on("batchEnd", () => batchEnd++);
				containerRuntime.process(
					{
						clientId: mockClientId,
						sequenceNumber: 10,
						clientSequenceNumber: 1,
						type: MessageType.Operation,
						contents: JSON.stringify({
							type: "groupedBatch",
							contents: [],
						}),
					} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
					true,
				);
				assert.strictEqual(callsToEnsure, 1);
				assert.strictEqual(batchBegin, 1);
				assert.strictEqual(batchEnd, 1);
				assert.strictEqual(containerRuntime.isDirty, false);
			});

			// BatchId tracking is on by default (TurnBased mode); the kill-switch suppresses stamping.
			for (const variant of [
				{ name: "default (no settings)", settings: {}, expectStamped: true },
				{
					name: "kill-switch active",
					settings: { "Fluid.ContainerRuntime.DisableBatchIdTracking": true },
					expectStamped: false,
				},
			])
				it(`Replaying ops should resend in correct order, with batch ID if applicable (${variant.name})`, async () => {
					const { runtime } = await ContainerRuntime.loadRuntime2({
						context: getMockContext({
							settings: variant.settings,
						}) as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: {},
						provideEntryPoint: mockProvideEntryPoint,
					});
					const containerRuntime = runtime as unknown as ContainerRuntime_WithPrivates;

					stubChannelCollection(containerRuntime);

					changeConnectionState(containerRuntime, false, mockClientId);

					// Not connected, so nothing is submitted on flush - just queued in PendingStateManager
					submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);
					// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
					(containerRuntime as any).flush();

					submitDataStoreOp(containerRuntime, "2", testDataStoreMessage);
					changeConnectionState(containerRuntime, true, mockClientId);
					// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
					(containerRuntime as any).flush();

					assert.strictEqual(submittedOps.length, 2);
					// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
					assert.strictEqual(submittedOps[0].contents.address, "1");
					// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
					assert.strictEqual(submittedOps[1].contents.address, "2");

					function batchIdMatchesUnsentFormat(batchId?: string): boolean {
						return (
							// eslint-disable-next-line @typescript-eslint/prefer-optional-chain -- TODO: ADO#58523 Code owners should verify if this code change is safe and make it if so or update this comment otherwise
							batchId !== undefined &&
							batchId.length === "00000000-0000-0000-0000-000000000000_[-1]".length &&
							batchId.endsWith("_[-1]")
						);
					}

					if (variant.expectStamped) {
						assert(
							batchIdMatchesUnsentFormat(
								// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
								submittedOps[0].metadata?.batchId as string | undefined,
							),
							"expected unsent batchId format (0)",
						);
						assert(
							batchIdMatchesUnsentFormat(
								// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
								submittedOps[1].metadata?.batchId as string | undefined,
							),
							"expected unsent batchId format (0)",
						);
					} else {
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
						assert(submittedOps[0].metadata?.batchId === undefined, "Expected no batchId (0)");
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
						assert(submittedOps[1].metadata?.batchId === undefined, "Expected no batchId (1)");
					}
				});

			// NOTE: This test is examining a case that only occurs with an old Loader that doesn't tell ContainerRuntime when processing system ops.
			// In other words, when the MockDeltaManager bumps its lastSequenceNumber, ContainerRuntime.process would be called in the current code, but not with legacy loader.
			it("Inbound (non-runtime) op triggers flush due to refSeq changing", async () => {
				const submittedBatches: {
					messages: IBatchMessage[];
					referenceSequenceNumber: number;
				}[] = [];

				const mockContext = getMockContext();
				(mockContext as { submitBatchFn: IContainerContext["submitBatchFn"] }).submitBatchFn =
					(messages: IBatchMessage[], referenceSequenceNumber: number = -1) => {
						submittedOps.push(...messages); // Reusing submittedOps since submitFn won't be invoked due to submitBatchFn's presence
						submittedBatches.push({ messages, referenceSequenceNumber });
						return 999; // CSN not used in test asserts below
					};

				const containerRuntime = await ContainerRuntime.loadRuntime({
					context: mockContext as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});

				// Submit the first message
				submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);
				assert.strictEqual(submittedOps.length, 0, "No ops submitted yet");

				// Bump lastSequenceNumber and trigger the "op" event artificially to simulate processing a non-runtime op
				// This will trigger a flush, which allows us to safely submit more ops next
				const mockDeltaManager = mockContext.deltaManager as MockDeltaManager;
				++mockDeltaManager.lastSequenceNumber;
				mockDeltaManager.emit("op", {
					clientId: mockClientId,
					sequenceNumber: mockDeltaManager.lastSequenceNumber,
					clientSequenceNumber: 1,
					type: MessageType.ClientJoin,
					contents: "test content",
				});

				assert.equal(submittedOps.length, 1, "Submitted op count wrong after first op");

				// Submit the second message
				submitDataStoreOp(containerRuntime, "2", {
					type: "op",
					content: { address: "test-address", contents: "test-contents2" },
				});
				assert.equal(
					submittedOps.length,
					1,
					"Second op not yet submitted (scheduled for next microtask)",
				);

				// Wait for the next tick for the second message to be flushed
				await Promise.resolve();

				// Validate that the messages were submitted
				assert.equal(submittedOps.length, 2, "Two messages should be submitted");
				assert.deepEqual(
					submittedBatches,
					[
						{ messages: [submittedOps[0]], referenceSequenceNumber: 0 }, // The first op
						{ messages: [submittedOps[1]], referenceSequenceNumber: 1 }, // The second op
					],
					"Two batches should be submitted with different refSeq",
				);
			});

			it("IDs unfinalized due to disconnect are properly finalized after reconnect", async () => {
				// Start out disconnected since step 1 is to generate IDs before reconnect
				const connected = false;
				const mockContext = getMockContext({ connected }) as IContainerContext;
				const mockDeltaManager = mockContext.deltaManager as MockDeltaManager;

				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: mockContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: { enableRuntimeIdCompressor: "on" },
					provideEntryPoint: mockProvideEntryPoint,
				});

				const compressor = containerRuntime.idCompressor;
				assert(compressor !== undefined, "Expected idCompressor to be defined");

				// Generate an ID while disconnected, and take the creation range,
				// but do not submit the op to leave the range unfinalized (same as if the op were submitted but not sequenced).
				const id1 = compressor.generateCompressedId();
				compressor.takeNextCreationRange();

				// Re-connect – replayPendingStates releases unfinalized ranges
				// (no IdAllocation op is submitted at this point, but the next will contain the unfinalized range).
				changeConnectionState(containerRuntime, true, mockClientId);

				// Simulate a remote op arriving before we submit anything else.
				// Bump refSeq, emit the "op" event, and continue execution at the end of the microtask queue.
				// This is how Inbound Queue works, and it makes sure we get coverage of ref seq coherency in this test.
				++mockDeltaManager.lastSequenceNumber;
				mockDeltaManager.emit("op", {});
				await Promise.resolve();

				// Generate another ID and submit a data store op referencing it.
				// At flush time, the JIT generateIdAllocationOp callback calls takeNextCreationRange.
				// Because the unfinalized range was released during replay, both IDs
				// are included in the resulting allocation range.
				const id2 = compressor.generateCompressedId();
				submitDataStoreOp(containerRuntime, "someDS", genTestDataStoreMessage({ id: id2 }));

				// Let the Outbox flush so we can check submittedOps length.
				// With JIT ID allocation, the ID alloc op is prepended to the main batch,
				// which gets grouped into a single grouped batch op.
				await Promise.resolve();
				assert.strictEqual(
					submittedOps.length,
					1,
					"Expected 1 grouped batch (containing ID Allocation + data op)",
				);

				// The grouped batch contains the ID allocation as its first inner message.
				// Extract the ID allocation range from it to finalize.
				// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- test-only: extracting untyped grouped batch contents
				const groupedContents = submittedOps[0].contents;
				assert(
					Array.isArray(groupedContents),
					"Expected grouped batch contents to be an array",
				);
				assert.strictEqual(
					groupedContents.length,
					2,
					"Expected 2 inner messages in grouped batch",
				);

				// Simulate processing the ID Allocation ack — finalize the range.
				// Without the call to resetUnfinalizedCreationRange in replayPendingStates,
				// this results in a "Ranges finalized out of order" error.
				// eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- test-only: extracting untyped grouped batch contents
				compressor.finalizeCreationRange(groupedContents[0].contents.contents);

				// Both IDs should now be finalized (positive final IDs in op space).
				// Without resetUnfinalizedCreationRange, id1 would remain a local-only
				// ID (negative) that could never be shared with other clients.
				const id1OpSpace = compressor.normalizeToOpSpace(id1);
				const id2OpSpace = compressor.normalizeToOpSpace(id2);
				assert(id1OpSpace >= 0, "id1 should be finalized after allocation range is sequenced");
				assert(id2OpSpace >= 0, "id2 should be finalized after allocation range is sequenced");
			});
		});

		const expectedOrderSequentiallyErrorMessage = "orderSequentially callback exception";
		describe("orderSequentially (rollback not enabled)", () => {
			for (const flushMode of [FlushMode.TurnBased, FlushMode.Immediate]) {
				const fakeClientId = "fakeClientId";

				describe(`orderSequentially with flush mode: ${FlushMode[flushMode]}`, () => {
					let containerRuntime: ContainerRuntime_WithPrivates;
					let mockContext: Partial<IContainerContext>;
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					const submittedOpsMetadata: any[] = [];
					const containerErrors: ICriticalContainerError[] = [];
					const getMockContextForOrderSequentially = (): Partial<IContainerContext> => {
						return {
							attachState: AttachState.Attached,
							deltaManager: new MockDeltaManager(),
							audience: new MockAudience(),
							quorum: new MockQuorumClients(),
							taggedLogger: new MockLogger(),
							supportedFeatures: new Map([["referenceSequenceNumbers", true]]),
							clientDetails: { capabilities: { interactive: true } },
							closeFn: (error?: ICriticalContainerError): void => {
								if (error !== undefined) {
									containerErrors.push(error);
								}
							},
							updateDirtyContainerState: (_dirty: boolean) => {},
							submitBatchFn: (messages: IBatchMessage[]) => {
								for (const message of messages) {
									const contents = JSON.parse(message.contents ?? "{}") as {
										type?: string;
										contents: { metadata?: unknown }[];
									};
									if (contents.type === "groupedBatch") {
										for (const subMessage of contents.contents) {
											submittedOpsMetadata.push(subMessage.metadata);
										}
									} else {
										submittedOpsMetadata.push(message.metadata);
									}
									opFakeSequenceNumber++;
								}
								return opFakeSequenceNumber - 1;
							},
							connected: true,
							clientId: fakeClientId,
							getLoadedFromVersion: () => undefined,
						};
					};

					const getFirstContainerError = (): ICriticalContainerError => {
						assert.ok(containerErrors.length > 0, "Container should have errors");
						return containerErrors[0];
					};

					beforeEach(async () => {
						mockContext = getMockContextForOrderSequentially();
						const runtimeOptions: IContainerRuntimeOptionsInternal = {
							summaryOptions: {
								summaryConfigOverrides: {
									state: "disabled",
								},
							},
							flushMode,
						};

						const { runtime } = await ContainerRuntime.loadRuntime2({
							context: mockContext as IContainerContext,
							registry: new FluidDataStoreRegistry([]),
							existing: false,
							runtimeOptions,
							provideEntryPoint: mockProvideEntryPoint,
						});
						containerRuntime = runtime as unknown as ContainerRuntime_WithPrivates;
						containerErrors.length = 0;
						submittedOpsMetadata.length = 0;
					});

					it("Can't call flush() inside orderSequentially's callback", () => {
						assert.throws(() =>
							containerRuntime.orderSequentially(() => {
								// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
								(containerRuntime as any).flush();
							}),
						);

						const error = getFirstContainerError();
						assert(isFluidError(error));
						assert.strictEqual(error.errorType, ContainerErrorTypes.genericError);
						assert.strictEqual(error.message, "0x24c");
						assert.strictEqual(error.getTelemetryProperties().orderSequentiallyCalls, 1);
					});

					it("Can't call flush() inside orderSequentially's callback when nested", () => {
						assert.throws(() =>
							containerRuntime.orderSequentially(() =>
								containerRuntime.orderSequentially(() => {
									// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
									(containerRuntime as any).flush();
								}),
							),
						);

						const error = getFirstContainerError();
						assert(isFluidError(error));
						assert.strictEqual(error.errorType, ContainerErrorTypes.genericError);
						assert.strictEqual(error.message, "0x24c");
						assert.strictEqual(error.getTelemetryProperties().orderSequentiallyCalls, 2);
					});

					it("Can't call flush() inside orderSequentially's callback when nested ignoring exceptions", () => {
						containerRuntime.orderSequentially(() => {
							try {
								containerRuntime.orderSequentially(() => {
									// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
									(containerRuntime as any).flush();
								});
							} catch {
								// ignore
							}
						});

						const error = getFirstContainerError();
						assert(isFluidError(error));
						assert.strictEqual(error.errorType, ContainerErrorTypes.genericError);
						assert.strictEqual(error.message, "0x24c");
						assert.strictEqual(error.getTelemetryProperties().orderSequentiallyCalls, 2);
					});

					it("Errors propagate to the container", () => {
						assert.throws(() =>
							containerRuntime.orderSequentially(() => {
								throw new Error("Any");
							}),
						);

						const error = getFirstContainerError();
						assert(isFluidError(error));
						assert.strictEqual(error.errorType, ContainerErrorTypes.genericError);
						assert.strictEqual(error.message, `${expectedOrderSequentiallyErrorMessage}: Any`);
						assert.strictEqual(error.getTelemetryProperties().orderSequentiallyCalls, 1);
					});

					it("Errors propagate to the container when nested", () => {
						assert.throws(() =>
							containerRuntime.orderSequentially(() =>
								containerRuntime.orderSequentially(() => {
									throw new Error("Any");
								}),
							),
						);

						const error = getFirstContainerError();
						assert(isFluidError(error));
						assert.strictEqual(error.errorType, ContainerErrorTypes.genericError);
						assert.strictEqual(error.message, `${expectedOrderSequentiallyErrorMessage}: Any`);
						assert.strictEqual(error.getTelemetryProperties().orderSequentiallyCalls, 2);
					});

					it("Batching property set properly", () => {
						containerRuntime.orderSequentially(() => {
							submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);
							submitDataStoreOp(containerRuntime, "2", testDataStoreMessage);
							submitDataStoreOp(containerRuntime, "3", testDataStoreMessage);
						});
						// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
						(containerRuntime as any).flush();

						assert.strictEqual(submittedOpsMetadata.length, 3, "3 messages should be sent");
						assert.strictEqual(
							// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
							submittedOpsMetadata[0].batch,
							true,
							"first message should be the batch start",
						);
						assert.strictEqual(
							submittedOpsMetadata[1],
							undefined,
							"second message should not hold batch info",
						);
						assert.strictEqual(
							// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
							submittedOpsMetadata[2].batch,
							false,
							"third message should be the batch end",
						);
					});

					it("Resubmitting batch preserves original batches", async () => {
						stubChannelCollection(containerRuntime);

						changeConnectionState(containerRuntime, false, fakeClientId);

						containerRuntime.orderSequentially(() => {
							submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);
							submitDataStoreOp(containerRuntime, "2", testDataStoreMessage);
							submitDataStoreOp(containerRuntime, "3", testDataStoreMessage);
						});
						// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
						(containerRuntime as any).flush();

						containerRuntime.orderSequentially(() => {
							submitDataStoreOp(containerRuntime, "4", testDataStoreMessage);
							submitDataStoreOp(containerRuntime, "5", testDataStoreMessage);
							submitDataStoreOp(containerRuntime, "6", testDataStoreMessage);
						});
						// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
						(containerRuntime as any).flush();

						assert.strictEqual(submittedOpsMetadata.length, 0, "no messages should be sent");

						changeConnectionState(containerRuntime, true, fakeClientId);

						assert.strictEqual(submittedOpsMetadata.length, 6, "6 messages should be sent");

						const expectedBatchMetadata = [
							{ batch: true },
							undefined,
							{ batch: false },
							{ batch: true },
							undefined,
							{ batch: false },
						];

						// In TurnBased mode batchId tracking is on by default, so resubmitted batches
						// will also carry a batchId on their first message. Strip it before comparing
						// — this test cares about batch boundaries, not batchId stamping.
						const normalizedMetadata = submittedOpsMetadata.map((m) => {
							if (m === undefined) {
								return undefined;
							}
							// eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-unsafe-assignment
							const { batchId: _ignored, ...rest } = m as { batchId?: string };
							return Object.keys(rest).length === 0 ? undefined : rest;
						});

						assert.deepStrictEqual(
							normalizedMetadata,
							expectedBatchMetadata,
							"batch metadata does not match",
						);
					});
				});
			}
		});

		describe("orderSequentially with rollback", () => {
			for (const flushMode of [FlushMode.TurnBased, FlushMode.Immediate]) {
				describe(`orderSequentially with flush mode: ${FlushMode[flushMode]}`, () => {
					let containerRuntime: ContainerRuntime_WithPrivates;
					const containerErrors: ICriticalContainerError[] = [];
					let submittedOpsCount: number = 0;

					const getMockContextForOrderSequentially = (): Partial<IContainerContext> => ({
						attachState: AttachState.Attached,
						connected: true,
						clientId: "client-id",
						supportedFeatures: new Map([["referenceSequenceNumbers", true]]),
						deltaManager: new MockDeltaManager(),
						audience: new MockAudience(),
						quorum: new MockQuorumClients(),
						taggedLogger: mixinMonitoringContext(
							new MockLogger(),
							configProvider({
								"Fluid.ContainerRuntime.EnableRollback": true,
							}),
						) as unknown as MockLogger,
						clientDetails: { capabilities: { interactive: true } },
						closeFn: (error?: ICriticalContainerError): void => {
							if (error !== undefined) {
								containerErrors.push(error);
							}
						},
						submitBatchFn: (messages) => {
							submittedOpsCount += messages.length;
							return submittedOpsCount; // clientSequenceNumber
						},
						updateDirtyContainerState: (dirty: boolean) => {},
						getLoadedFromVersion: () => undefined,
					});

					beforeEach(async () => {
						const runtimeOptions: IContainerRuntimeOptionsInternal = {
							summaryOptions: {
								summaryConfigOverrides: { state: "disabled" },
							},
							flushMode,
						};
						const { runtime } = await ContainerRuntime.loadRuntime2({
							context: getMockContextForOrderSequentially() as IContainerContext,
							registry: new FluidDataStoreRegistry([]),
							existing: false,
							runtimeOptions,
							provideEntryPoint: mockProvideEntryPoint,
						});
						containerRuntime = runtime as unknown as ContainerRuntime_WithPrivates;
						containerErrors.length = 0;
						submittedOpsCount = 0;
					});

					it("No errors propagate to the container on rollback", () => {
						assert.throws(() =>
							containerRuntime.orderSequentially(() => {
								throw new Error("Any");
							}),
						);
						assert.equal(containerRuntime.inStagingMode, false, "Still in Staging Mode");
						assert.equal(containerRuntime.isDirty, false, "Dirty after rollback");

						assert.strictEqual(containerErrors.length, 0);
					});

					it("No errors on successful callback with rollback set", () => {
						containerRuntime.orderSequentially(() => {});
						assert.equal(containerRuntime.inStagingMode, false, "Still in Staging Mode");

						assert.strictEqual(containerErrors.length, 0);
					});

					for (const hasPriorChanges of [false, true]) {
						it(`restores hasStagedChanges to ${hasPriorChanges} after rollback in staging mode`, function () {
							// TODO: Re-enable once we fix the known bug where rolling back all staged changes leaves hasStagedChanges true.
							if (!hasPriorChanges) {
								this.skip();
							}

							const channels = stubChannelCollection(containerRuntime);
							const events: boolean[] = [];
							containerRuntime.on("hasStagedChangesChanged", (value) => {
								events.push(value);
							});
							containerRuntime.enterStagingMode();
							if (hasPriorChanges) {
								submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);
							}
							assert.equal(containerRuntime.hasStagedChanges, hasPriorChanges);

							const error = new Error("Roll back the batch");
							assert.throws(
								() =>
									containerRuntime.orderSequentially(() => {
										submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);
										submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);
										assert.equal(containerRuntime.hasStagedChanges, true);
										throw error;
									}),
								error,
							);

							assert.equal(channels.rollbackDataStoreOp.callCount, 2);
							assert.equal(containerErrors.length, 0);
							assert.equal(containerRuntime.inStagingMode, true);
							assert.deepStrictEqual(
								{ hasStagedChanges: containerRuntime.hasStagedChanges, events },
								{
									hasStagedChanges: hasPriorChanges,
									events: hasPriorChanges ? [true] : [true, false],
								},
							);
						});
					}

					it("orderSequentially while in StagingMode works", async () => {
						stubChannelCollection(containerRuntime);

						const stageControls = containerRuntime.enterStagingMode();

						containerRuntime.orderSequentially(() => {
							submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);
						});
						assert.strictEqual(
							submittedOpsCount,
							0,
							"No ops should be submitted in Staging Mode",
						);

						stageControls.commitChanges();

						assert.strictEqual(
							submittedOpsCount,
							1,
							"One (Grouped) op should have been submitted",
						);
					});

					// The purpose of these tests is to illustrate the current behavior of this unspecified scenario
					describe("Exiting staging mode under orderSequentially - expected behavior has not been specified", () => {
						it("commitChanges under orderSequentially (happens to fail)", async () => {
							stubChannelCollection(containerRuntime);

							const stageControls = containerRuntime.enterStagingMode();

							assert.throws(() => {
								containerRuntime.orderSequentially(() => {
									submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);
									stageControls.commitChanges();
								});
							});
						});

						it("discardChanges under orderSequentially (does not happen to fail)", async () => {
							stubChannelCollection(containerRuntime);

							const stageControls = containerRuntime.enterStagingMode();

							assert.doesNotThrow(() => {
								containerRuntime.orderSequentially(() => {
									submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);
									stageControls.discardChanges();
								});
							});
						});
					});

					it("Entering Staging Mode under orderSequentially not supported", async () => {
						assert.throws(
							() =>
								containerRuntime.orderSequentially(() => {
									containerRuntime.enterStagingMode();
								}),
							(e: Error & IErrorBase) =>
								e.errorType === ContainerErrorTypes.usageError &&
								e.message === "Already in staging mode",
							"Entering Staging Mode inside orderSequentially should throw",
						);
						assert.equal(containerRuntime.inStagingMode, false, "Still in Staging Mode");
						assert.equal(containerRuntime.isDirty, false, "Dirty after rollback");

						assert.strictEqual(containerErrors.length, 0);
					});
				});
			}
		});

		describe("Dirty flag", () => {
			const createMockContext = (
				attachState: AttachState,
				addPendingMsg: boolean,
			): Partial<IContainerContext> => {
				const pendingState = {
					pending: {
						pendingStates: [
							{
								type: "message",
								content: `{"type": "${ContainerMessageType.BlobAttach}", "contents": {}}`,
							},
						],
					},
					savedOps: [],
				};

				return {
					deltaManager: new MockDeltaManager(),
					audience: new MockAudience(),
					quorum: new MockQuorumClients(),
					taggedLogger: new MockLogger(),
					clientDetails: { capabilities: { interactive: true } },
					updateDirtyContainerState: (_dirty: boolean) => {},
					attachState,
					pendingLocalState: addPendingMsg ? pendingState : undefined,
					getLoadedFromVersion: () => undefined,
				};
			};

			it("should NOT be set to dirty if context is attached with no pending ops", async () => {
				const mockContext = createMockContext(AttachState.Attached, false);
				const updateDirtyStateStub = sandbox.stub(mockContext, "updateDirtyContainerState");
				await ContainerRuntime.loadRuntime2({
					context: mockContext as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: undefined,
					containerScope: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				assert.deepStrictEqual(updateDirtyStateStub.calledOnce, true);
				assert.deepStrictEqual(updateDirtyStateStub.args, [[false]]);
			});

			it("should be set to dirty if context is attached with pending ops", async () => {
				const mockContext = createMockContext(AttachState.Attached, true);
				const updateDirtyStateStub = sandbox.stub(mockContext, "updateDirtyContainerState");
				await ContainerRuntime.loadRuntime2({
					context: mockContext as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					requestHandler: undefined,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				assert.deepStrictEqual(updateDirtyStateStub.calledOnce, true);
				assert.deepStrictEqual(updateDirtyStateStub.args, [[true]]);
			});

			it("should be set to dirty if context is attaching", async () => {
				const mockContext = createMockContext(AttachState.Attaching, false);
				const updateDirtyStateStub = sandbox.stub(mockContext, "updateDirtyContainerState");
				await ContainerRuntime.loadRuntime2({
					context: mockContext as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					requestHandler: undefined,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				assert.deepStrictEqual(updateDirtyStateStub.calledOnce, true);
				assert.deepStrictEqual(updateDirtyStateStub.args, [[true]]);
			});

			it("should be set to dirty if context is detached", async () => {
				const mockContext = createMockContext(AttachState.Detached, false);
				const updateDirtyStateStub = sandbox.stub(mockContext, "updateDirtyContainerState");
				await ContainerRuntime.loadRuntime2({
					context: mockContext as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					requestHandler: undefined,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				assert.deepStrictEqual(updateDirtyStateStub.calledOnce, true);
				assert.deepStrictEqual(updateDirtyStateStub.args, [[true]]);
			});

			it("reports op-only transitions and orders clean notifications", async () => {
				const opDirtyStates: boolean[] = [];
				const notifications: string[] = [];
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({
						updatePendingOpState: (pending) => {
							opDirtyStates.push(pending);
							notifications.push(`pending:${pending}`);
						},
					}) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				assert.deepStrictEqual(opDirtyStates, [false], "Expected the initial op state");

				type RuntimeWithDirtyInternals = Omit<ContainerRuntime, "submit"> & {
					submit(
						containerRuntimeMessage: LocalContainerRuntimeMessage,
						localOpMetadata: unknown,
						metadata: Record<string, unknown> | undefined,
					): void;
					internalEvents: {
						on(event: "opsSaved", listener: () => void): () => void;
					};
				};
				const runtimeWithInternals = containerRuntime as unknown as RuntimeWithDirtyInternals;
				runtimeWithInternals.submit(
					{ type: ContainerMessageType.Rejoin, contents: undefined },
					undefined,
					undefined,
				);
				clock.tick(0);
				await Promise.resolve();
				assert.deepStrictEqual(opDirtyStates, [false, true]);

				const offOpsSaved = runtimeWithInternals.internalEvents.on("opsSaved", () => {
					notifications.push("opsSaved");
				});
				containerRuntime.on("saved", () => {
					notifications.push("saved");
				});
				notifications.length = 0;

				containerRuntime.process(
					{
						type: "op",
						clientId: mockClientId,
						sequenceNumber: 0,
						contents: { type: ContainerMessageType.Rejoin, contents: undefined },
						minimumSequenceNumber: 0,
					} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
					true /* local */,
				);

				assert.deepStrictEqual(opDirtyStates, [false, true, false]);
				assert.deepStrictEqual(notifications, ["pending:false", "opsSaved", "saved"]);
				offOpsSaved();
			});

			it("does not emit saved when an op-state callback synchronously submits new work", async () => {
				type ContainerRuntimeWithSubmit = Omit<ContainerRuntime, "submit"> & {
					submit(
						containerRuntimeMessage: LocalContainerRuntimeMessage,
						localOpMetadata: unknown,
						metadata: Record<string, unknown> | undefined,
					): void;
				};

				const runtimeRef: { current?: ContainerRuntime } = {};
				let submitOnClean = false;
				const opDirtyStates: boolean[] = [];
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({
						updatePendingOpState: (pending) => {
							opDirtyStates.push(pending);
							if (!pending && submitOnClean) {
								submitOnClean = false;
								assert(runtimeRef.current !== undefined, "Expected the runtime to be loaded");
								(runtimeRef.current as unknown as ContainerRuntimeWithSubmit).submit(
									{ type: ContainerMessageType.Rejoin, contents: undefined },
									undefined,
									undefined,
								);
							}
						},
					}) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				runtimeRef.current = containerRuntime;

				let dirtyEvents = 0;
				let savedEvents = 0;
				containerRuntime.on("dirty", () => dirtyEvents++);
				containerRuntime.on("saved", () => savedEvents++);

				(containerRuntime as unknown as ContainerRuntimeWithSubmit).submit(
					{ type: ContainerMessageType.Rejoin, contents: undefined },
					undefined,
					undefined,
				);
				clock.tick(0);
				await Promise.resolve();
				submitOnClean = true;

				containerRuntime.process(
					{
						type: "op",
						clientId: mockClientId,
						sequenceNumber: 0,
						contents: { type: ContainerMessageType.Rejoin, contents: undefined },
						minimumSequenceNumber: 0,
					} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
					true /* local */,
				);

				assert.strictEqual(
					containerRuntime.isDirty,
					true,
					"The reentrant op must replace the acknowledged op without a clean interval",
				);
				assert.strictEqual(dirtyEvents, 1, "Should not emit a duplicate dirty transition");
				assert.strictEqual(savedEvents, 0, "Must not emit a stale saved transition");
				assert.deepStrictEqual(opDirtyStates, [false, true, false, true]);
			});

			it("keeps runtime, DDS, and GC connection state consistent when a saved listener disconnects during reconnect", async () => {
				type ContainerRuntimeWithSubmit = Omit<ContainerRuntime, "submit"> & {
					submit(
						containerRuntimeMessage: LocalContainerRuntimeMessage,
						localOpMetadata: unknown,
						metadata: Record<string, unknown> | undefined,
					): void;
				};

				const runtimeRef: { current?: ContainerRuntime } = {};
				let reconnectOnClean = false;
				let propagatingConnection = false;

				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({
						updatePendingOpState: (pending) => {
							// Mirrors the loader: draining pending ops releases the reconnect barrier,
							// which synchronously propagates the new connection state to the runtime.
							if (!pending && reconnectOnClean) {
								reconnectOnClean = false;
								propagatingConnection = true;
								try {
									assert(
										runtimeRef.current !== undefined,
										"Expected the runtime to be loaded",
									);
									changeConnectionState(runtimeRef.current, true, mockClientId);
								} finally {
									propagatingConnection = false;
								}
							}
						},
					}) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				runtimeRef.current = containerRuntime;

				// Observe what the runtime propagates to its children.
				const runtimeWithChildren = containerRuntime as unknown as {
					channelCollection: {
						setConnectionState(connected: boolean, clientId?: string): void;
					};
					garbageCollector: {
						setConnectionState(connected: boolean, clientId?: string): void;
					};
				};
				const channelStates: boolean[] = [];
				const gcStates: boolean[] = [];
				sandbox
					.stub(runtimeWithChildren.channelCollection, "setConnectionState")
					.callsFake((connected: boolean) => {
						channelStates.push(connected);
					});
				sandbox
					.stub(runtimeWithChildren.garbageCollector, "setConnectionState")
					.callsFake((connected: boolean) => {
						gcStates.push(connected);
					});

				// Disconnect with an op still outstanding, as when a reconnect is waiting for ops to drain.
				changeConnectionState(containerRuntime, false, mockClientId);
				(containerRuntime as unknown as ContainerRuntimeWithSubmit).submit(
					{ type: ContainerMessageType.Rejoin, contents: undefined },
					undefined,
					undefined,
				);
				clock.tick(0);
				await Promise.resolve();

				// The host tears the connection down as soon as the container reports itself saved.
				let savedCount = 0;
				let savedDuringPropagation = false;
				containerRuntime.on("saved", () => {
					savedCount++;
					if (propagatingConnection) {
						savedDuringPropagation = true;
					}
					changeConnectionState(containerRuntime, false, mockClientId);
				});

				reconnectOnClean = true;
				// Final acknowledgement: drains pending ops and so releases the reconnect.
				containerRuntime.process(
					{
						type: "op",
						clientId: mockClientId,
						sequenceNumber: 0,
						contents: { type: ContainerMessageType.Rejoin, contents: undefined },
						minimumSequenceNumber: 0,
					} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
					true /* local */,
				);

				assert.strictEqual(savedCount, 1, "Should emit exactly one saved transition");
				assert.strictEqual(
					containerRuntime.connected,
					false,
					"The runtime must observe the disconnect requested by the saved listener",
				);
				assert.strictEqual(
					channelStates.at(-1),
					false,
					"DDSs must not be left connected after the runtime disconnected",
				);
				assert.strictEqual(
					gcStates.at(-1),
					false,
					"GC must not be left connected after the runtime disconnected",
				);
				assert.strictEqual(
					savedDuringPropagation,
					false,
					"Must not publish saved while connection state is still propagating",
				);
			});
		});

		describe("Dirty flag - outstanding blob work", () => {
			type ContainerRuntimeWithSubmit = Omit<ContainerRuntime, "submit"> & {
				submit(
					containerRuntimeMessage: LocalContainerRuntimeMessage,
					localOpMetadata: unknown,
					metadata: Record<string, unknown> | undefined,
				): void;
			};

			interface BlobWorkControls {
				readonly hasOutstandingBlobWork: boolean;
				readonly events: HasListeners<IBlobManagerEvents>;
				startTrackingUnsharedBlob(localId: string): void;
				stopTrackingUnsharedBlob(localId: string): void;
			}

			/**
			 * Uses real blob bookkeeping to test dirty-state integration without running an upload.
			 */
			const getBlobWorkControls = (containerRuntime: ContainerRuntime): BlobWorkControls =>
				(containerRuntime as unknown as { blobManager: BlobWorkControls }).blobManager;

			const submitOp = (containerRuntime: ContainerRuntime): void => {
				(containerRuntime as unknown as ContainerRuntimeWithSubmit).submit(
					{ type: ContainerMessageType.Rejoin, contents: undefined },
					undefined,
					undefined,
				);
			};

			const processLocalOp = (containerRuntime: ContainerRuntime): void => {
				containerRuntime.process(
					{
						type: "op",
						clientId: mockClientId,
						sequenceNumber: 0,
						contents: { type: ContainerMessageType.Rejoin, contents: undefined },
						minimumSequenceNumber: 0,
					} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
					true /* local */,
				);
			};

			/**
			 * Loads a runtime and records aggregate and operation-only dirty transitions.
			 */
			const loadRuntimeTrackingDirtyState = async (
				context: Partial<IContainerContextInternal>,
			): Promise<{
				containerRuntime: ContainerRuntime;
				/**
				 * Aggregate dirty/saved transitions.
				 */
				dirtyTransitions: boolean[];
				/**
				 * Operation-only transitions sent to the loader.
				 */
				opDirtyStates: boolean[];
			}> => {
				const opDirtyStates: boolean[] = [];
				if (context.updatePendingOpState !== undefined) {
					(
						context as { updatePendingOpState?: (pending: boolean) => void }
					).updatePendingOpState = (pending: boolean): void => {
						opDirtyStates.push(pending);
					};
				}
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: context as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				const dirtyTransitions: boolean[] = [];
				containerRuntime.on("dirty", () => dirtyTransitions.push(true));
				containerRuntime.on("saved", () => dirtyTransitions.push(false));
				return { containerRuntime, dirtyTransitions, opDirtyStates };
			};

			it("is dirty while a blob is outstanding, and saved once it is shared", async () => {
				const { containerRuntime, dirtyTransitions, opDirtyStates } =
					await loadRuntimeTrackingDirtyState(getMockContext());
				assert.strictEqual(
					containerRuntime.isDirty,
					false,
					"Should start clean with no ops and no blobs",
				);
				opDirtyStates.length = 0;

				const blobWork = getBlobWorkControls(containerRuntime);
				blobWork.startTrackingUnsharedBlob("blob-1");
				assert.strictEqual(
					containerRuntime.isDirty,
					true,
					"An outstanding blob must hold the container dirty even with no ops",
				);
				assert.deepStrictEqual(
					dirtyTransitions,
					[true],
					"Should publish the dirty transition",
				);

				blobWork.stopTrackingUnsharedBlob("blob-1");
				assert.strictEqual(containerRuntime.isDirty, false, "Sharing the blob should save");
				assert.deepStrictEqual(dirtyTransitions, [true, false]);
				assert.deepStrictEqual(
					opDirtyStates,
					[],
					"Blob work must not be reported as op-only state",
				);
			});

			it("unsubscribes from outstanding blob work before disposal callbacks", async () => {
				const { containerRuntime, dirtyTransitions } = await loadRuntimeTrackingDirtyState(
					getMockContext(),
				);
				const blobWork = getBlobWorkControls(containerRuntime);
				assert.strictEqual(blobWork.events.hasListeners("outstandingBlobWorkChanged"), true);
				blobWork.startTrackingUnsharedBlob("blob-1");

				containerRuntime.on("dispose", () => {
					assert.strictEqual(
						blobWork.events.hasListeners("outstandingBlobWorkChanged"),
						false,
						"Must unsubscribe before disposal callbacks run",
					);
					blobWork.stopTrackingUnsharedBlob("blob-1");
				});
				containerRuntime.dispose();

				assert.deepStrictEqual(
					dirtyTransitions,
					[true],
					"Must not publish saved when blob work ends during disposal",
				);
			});

			it("starts dirty, and publishes a single saved, when blobs are restored from pending local state", async () => {
				// Load offline to test the restored dirty baseline before blob sharing can finish.
				const loaderDirtyStates: boolean[] = [];
				const { containerRuntime, dirtyTransitions } = await loadRuntimeTrackingDirtyState({
					...getMockContext({ connected: false }),
					updateDirtyContainerState: (dirty: boolean): void => {
						loaderDirtyStates.push(dirty);
					},
					pendingLocalState: {
						pendingAttachmentBlobs: {
							"blob-1": {
								state: "localOnly",
								blob: bufferToString(stringToBuffer("hello", "utf8"), "base64"),
							},
						},
					},
				});
				const blobWork = getBlobWorkControls(containerRuntime);

				assert.strictEqual(
					blobWork.hasOutstandingBlobWork,
					true,
					"The restored blob should count as outstanding work",
				);
				assert.strictEqual(
					containerRuntime.isDirty,
					true,
					"A restored unshared blob must hold the container dirty from load",
				);
				assert.deepStrictEqual(
					loaderDirtyStates,
					[true],
					"The loader should be told about the dirty baseline exactly once",
				);
				assert.deepStrictEqual(
					dirtyTransitions,
					[],
					"The baseline must not also be published as a dirty transition",
				);

				blobWork.stopTrackingUnsharedBlob("blob-1");
				assert.strictEqual(containerRuntime.isDirty, false, "Sharing the blob should save");
				assert.deepStrictEqual(dirtyTransitions, [false], "Should publish saved exactly once");
				assert.deepStrictEqual(loaderDirtyStates, [true, false]);
			});

			it("stays dirty until the last of several blobs is shared", async () => {
				const { containerRuntime, dirtyTransitions } = await loadRuntimeTrackingDirtyState(
					getMockContext(),
				);
				const blobWork = getBlobWorkControls(containerRuntime);

				blobWork.startTrackingUnsharedBlob("blob-1");
				blobWork.startTrackingUnsharedBlob("blob-2");
				assert.deepStrictEqual(
					dirtyTransitions,
					[true],
					"The second blob must not re-publish dirty",
				);

				blobWork.stopTrackingUnsharedBlob("blob-1");
				assert.strictEqual(
					containerRuntime.isDirty,
					true,
					"Must stay dirty while another blob is still outstanding",
				);
				assert.deepStrictEqual(dirtyTransitions, [true], "Must not publish a premature saved");

				blobWork.stopTrackingUnsharedBlob("blob-2");
				assert.strictEqual(containerRuntime.isDirty, false);
				assert.deepStrictEqual(dirtyTransitions, [true, false]);
			});

			it("stays dirty when ops are acknowledged while a blob is still outstanding", async () => {
				const { containerRuntime, dirtyTransitions, opDirtyStates } =
					await loadRuntimeTrackingDirtyState(getMockContext());
				const blobWork = getBlobWorkControls(containerRuntime);

				submitOp(containerRuntime);
				clock.tick(0);
				await Promise.resolve();
				blobWork.startTrackingUnsharedBlob("blob-1");
				assert.deepStrictEqual(dirtyTransitions, [true], "The op should have published dirty");
				opDirtyStates.length = 0;
				dirtyTransitions.length = 0;

				processLocalOp(containerRuntime);
				assert.deepStrictEqual(
					opDirtyStates,
					[false],
					"The loader must still see op-only state go clean",
				);
				assert.strictEqual(
					containerRuntime.isDirty,
					true,
					"The outstanding blob must keep the container dirty after its ops are acknowledged",
				);
				assert.deepStrictEqual(
					dirtyTransitions,
					[],
					"Must not publish saved while a blob is still outstanding",
				);

				blobWork.stopTrackingUnsharedBlob("blob-1");
				assert.strictEqual(containerRuntime.isDirty, false);
				assert.deepStrictEqual(dirtyTransitions, [false], "Should publish saved exactly once");
			});

			it("keeps dirty state op-only when the kill switch is set", async () => {
				const { containerRuntime, dirtyTransitions } = await loadRuntimeTrackingDirtyState(
					getMockContext({
						settings: { "Fluid.ContainerRuntime.DisableBlobAwareDirtyState": true },
					}),
				);
				const blobWork = getBlobWorkControls(containerRuntime);

				blobWork.startTrackingUnsharedBlob("blob-1");
				assert.strictEqual(
					blobWork.hasOutstandingBlobWork,
					true,
					"The BlobManager should still track the blob; only its effect on dirty state is disabled",
				);
				assert.strictEqual(
					containerRuntime.isDirty,
					false,
					"The kill switch must restore op-only dirty state",
				);
				assert.deepStrictEqual(dirtyTransitions, []);
			});

			it("keeps dirty state op-only for a loader that cannot track op-only state", async () => {
				const legacyContext = getMockContext();
				delete (legacyContext as { updatePendingOpState?: unknown }).updatePendingOpState;
				const { containerRuntime, dirtyTransitions } =
					await loadRuntimeTrackingDirtyState(legacyContext);
				const blobWork = getBlobWorkControls(containerRuntime);

				blobWork.startTrackingUnsharedBlob("blob-1");
				assert.strictEqual(
					containerRuntime.isDirty,
					false,
					"Blob work must not reach an older loader's dirty state",
				);
				assert.deepStrictEqual(dirtyTransitions, []);
			});

			it("suppresses blob-driven publication while dirty events are disabled", async () => {
				// Blob events bypass the op-state update path but must honor replay's publication gate.
				const { containerRuntime, dirtyTransitions } = await loadRuntimeTrackingDirtyState(
					getMockContext(),
				);
				const blobWork = getBlobWorkControls(containerRuntime);
				const eventGate = containerRuntime as unknown as { emitDirtyDocumentEvent: boolean };

				eventGate.emitDirtyDocumentEvent = false;
				blobWork.startTrackingUnsharedBlob("blob-1");
				assert.deepStrictEqual(
					dirtyTransitions,
					[],
					"Must not publish dirty state while dirty events are disabled",
				);

				eventGate.emitDirtyDocumentEvent = true;
				blobWork.stopTrackingUnsharedBlob("blob-1");
				blobWork.startTrackingUnsharedBlob("blob-2");
				assert.deepStrictEqual(
					dirtyTransitions,
					[true],
					"Must resume publishing once dirty events are re-enabled",
				);
			});

			/**
			 * Injects blob changes into replay, which normally replays only operations.
			 */
			const stubOpReplay = (
				containerRuntime: ContainerRuntime,
				duringReplay: () => void,
			): void => {
				const { pendingStateManager } = containerRuntime as unknown as {
					pendingStateManager: Pick<PendingStateManager, "replayPendingStates">;
				};
				sandbox.stub(pendingStateManager, "replayPendingStates").callsFake(() => {
					duringReplay();
					return [];
				});
			};

			it("publishes blob-driven dirty state after op replay rather than during it", async () => {
				const { containerRuntime, dirtyTransitions } = await loadRuntimeTrackingDirtyState(
					getMockContext(),
				);
				const blobWork = getBlobWorkControls(containerRuntime);
				changeConnectionState(containerRuntime, false, mockClientId);

				let transitionsDuringReplay: boolean[] | undefined;
				stubOpReplay(containerRuntime, () => {
					blobWork.startTrackingUnsharedBlob("blob-1");
					transitionsDuringReplay = [...dirtyTransitions];
				});
				changeConnectionState(containerRuntime, true, mockClientId);

				assert.deepStrictEqual(
					transitionsDuringReplay,
					[],
					"Must not publish dirty while replay has dirty events disabled",
				);
				assert.deepStrictEqual(
					dirtyTransitions,
					[true],
					"Replay must publish the net change itself once it completes",
				);
				assert.strictEqual(containerRuntime.isDirty, true);
			});

			it("does not leave a stale dirty when the last blob stops during op replay", async () => {
				const { containerRuntime, dirtyTransitions } = await loadRuntimeTrackingDirtyState(
					getMockContext(),
				);
				const blobWork = getBlobWorkControls(containerRuntime);
				blobWork.startTrackingUnsharedBlob("blob-1");
				changeConnectionState(containerRuntime, false, mockClientId);

				let transitionsDuringReplay: boolean[] | undefined;
				stubOpReplay(containerRuntime, () => {
					blobWork.stopTrackingUnsharedBlob("blob-1");
					transitionsDuringReplay = [...dirtyTransitions];
				});
				changeConnectionState(containerRuntime, true, mockClientId);

				assert.deepStrictEqual(
					transitionsDuringReplay,
					[true],
					"Must not publish saved while replay has dirty events disabled",
				);
				assert.deepStrictEqual(
					dirtyTransitions,
					[true, false],
					"Replay must publish saved itself once it completes, or the container stays dirty",
				);
				assert.strictEqual(containerRuntime.isDirty, false);
			});

			it("does not re-publish dirty when replay resubmits a non-dirtyable op during blob work", async () => {
				// Replaying a GC op seeds op-only dirty state; replay must restore the blob-driven baseline.
				const { containerRuntime, dirtyTransitions } = await loadRuntimeTrackingDirtyState(
					getMockContext(),
				);
				getBlobWorkControls(containerRuntime).startTrackingUnsharedBlob("blob-1");
				assert.deepStrictEqual(dirtyTransitions, [true]);

				changeConnectionState(containerRuntime, false, mockClientId);
				(containerRuntime as unknown as ContainerRuntimeWithSubmit).submit(
					{
						type: ContainerMessageType.GC,
						contents: { type: "TombstoneLoaded", nodePath: "/test" },
					},
					undefined,
					undefined,
				);
				// Disconnected flush queues the op for replay.
				(containerRuntime as unknown as ContainerRuntime_WithPrivates).flush();
				changeConnectionState(containerRuntime, true, mockClientId);
				(containerRuntime as unknown as ContainerRuntime_WithPrivates).flush();

				assert.strictEqual(submittedOps.length, 1, "The queued op should have been replayed");
				assert.deepStrictEqual(
					dirtyTransitions,
					[true],
					"Replaying a non-dirtyable op must not re-publish dirty while the blob is outstanding",
				);
				assert.strictEqual(containerRuntime.isDirty, true);
			});
		});

		describe("Staged changes flag", () => {
			const createMockContext = (
				attachState: AttachState,
				addPendingMsg: boolean,
			): Partial<IContainerContext> => {
				const pendingState = {
					pending: {
						pendingStates: [
							{
								type: "message",
								content: `{"type": "${ContainerMessageType.BlobAttach}", "contents": {}}`,
							},
						],
					},
					savedOps: [],
				};

				return {
					deltaManager: new MockDeltaManager(),
					audience: new MockAudience(),
					quorum: new MockQuorumClients(),
					taggedLogger: new MockLogger(),
					clientDetails: { capabilities: { interactive: true } },
					updateDirtyContainerState: (_dirty: boolean) => {},
					attachState,
					pendingLocalState: addPendingMsg ? pendingState : undefined,
					getLoadedFromVersion: () => undefined,
				};
			};

			// Stashed/initial pending ops from a previous session are never considered "staged" —
			// only ops submitted while in Staging Mode are. So hasStagedChanges should always start
			// false at load time, regardless of attach state or pending ops.
			for (const attachState of [
				AttachState.Attached,
				AttachState.Attaching,
				AttachState.Detached,
			]) {
				for (const addPendingMsg of [false, true]) {
					it(`should NOT be set to have staged changes when loaded (attachState=${AttachState[attachState]}, pendingOps=${addPendingMsg})`, async () => {
						const mockContext = createMockContext(attachState, addPendingMsg);
						const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
							context: mockContext as IContainerContext,
							registry: new FluidDataStoreRegistry([]),
							existing: false,
							runtimeOptions: undefined,
							containerScope: {},
							provideEntryPoint: mockProvideEntryPoint,
						});
						assert.deepStrictEqual(containerRuntime.hasStagedChanges, false);
					});
				}
			}
		});

		describe("Pending state progress tracking", () => {
			const maxReconnects = 7; // 7 is the default used by ContainerRuntime for the max reconnection attempts

			let containerRuntime: ContainerRuntime;
			const mockLogger = new MockLogger();
			const containerErrors: ICriticalContainerError[] = [];
			const fakeClientId = "fakeClientId";
			const getMockContextForPendingStateProgressTracking = (): Partial<IContainerContext> => {
				return {
					connected: false,
					attachState: AttachState.Attached,
					deltaManager: new MockDeltaManager(),
					audience: new MockAudience(),
					quorum: new MockQuorumClients(),
					taggedLogger: mockLogger,
					clientDetails: { capabilities: { interactive: true } },
					closeFn: (error?: ICriticalContainerError): void => {
						if (error !== undefined) {
							containerErrors.push(error);
						}
					},
					updateDirtyContainerState: (_dirty: boolean) => {},
					getLoadedFromVersion: () => undefined,
				};
			};
			const getMockPendingStateManager = (): PendingStateManager => {
				let pendingMessages = 0;
				return {
					replayPendingStates: () => [],
					hasPendingMessages: (): boolean => pendingMessages > 0,
					hasPendingUserChanges: (): boolean => pendingMessages > 0,
					hasStagedChanges: (): boolean => false,
					processInboundMessages: (inbound: InboundMessageResult, _local: boolean) => {
						const messages =
							inbound.type === "fullBatch" ? inbound.messages : [inbound.nextMessage];
						return messages.map<{
							message: InboundSequencedContainerRuntimeMessage;
							localOpMetadata?: unknown;
						}>((message) => ({
							message,
							localOpMetadata: undefined,
						}));
					},
					get pendingMessagesCount() {
						return pendingMessages;
					},
					onFlushBatch: (batch: LocalBatchMessage[], _csn?: number) =>
						(pendingMessages += batch.length),
				} satisfies Partial<PendingStateManager> as unknown as PendingStateManager;
			};
			const getMockChannelCollection = (): ChannelCollection => {
				// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
				return {
					processMessages: (..._args) => {},
					setConnectionState: (..._args) => {},
				} as ChannelCollection;
			};

			const getFirstContainerError = (): ICriticalContainerError => {
				assert.ok(containerErrors.length > 0, "Container should have errors");
				return containerErrors[0];
			};

			beforeEach(async () => {
				containerErrors.length = 0;
				({ runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContextForPendingStateProgressTracking() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					requestHandler: undefined,
					runtimeOptions: {
						summaryOptions: {
							summaryConfigOverrides: {
								state: "disabled",
							},
						},
					},
					provideEntryPoint: mockProvideEntryPoint,
				}));
			});

			function patchRuntime(
				pendingStateManager: PendingStateManager,
				_maxReconnects: number | undefined = undefined,
			): void {
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment -- Modifying private properties
				const runtime = containerRuntime as any;
				// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
				runtime.pendingStateManager = pendingStateManager;
				// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
				runtime.channelCollection = getMockChannelCollection();
				// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment
				runtime.maxConsecutiveReconnects = _maxReconnects ?? runtime.maxConsecutiveReconnects;
			}

			/**
			 * Connects with a new clientId and then immediately disconnects, returning that brief connection's clientId
			 */
			const toggleConnection = (runtime: ContainerRuntime, salt: number) => {
				const clientId = salt === undefined ? fakeClientId : `${fakeClientId}-${salt}`;
				changeConnectionState(runtime, true, clientId);
				changeConnectionState(runtime, false, clientId);
				return clientId;
			};

			const addPendingMessage = (pendingStateManager: PendingStateManager): void =>
				pendingStateManager.onFlushBatch(
					[
						{
							// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
							runtimeOp: {
								type: ContainerMessageType.FluidDataStoreOp,
								contents: "" as unknown,
							} as LocalContainerRuntimeMessage,
							referenceSequenceNumber: 0,
						},
					],
					1,
					false /* staged */,
				);

			// biome-ignore format: https://github.com/biomejs/biome/issues/4202
			it(
				`No progress for ${maxReconnects} connection state changes, with pending state, should ` +
					"generate telemetry event and throw an error that closes the container",
				async () => {
					const pendingStateManager = getMockPendingStateManager();
					patchRuntime(pendingStateManager);

					for (let i = 0; i < maxReconnects; i++) {
						addPendingMessage(pendingStateManager);
						toggleConnection(containerRuntime, i);
					}

					// NOTE: any errors returned by getFirstContainerError() are from a variable set in a mock closeFn function passed
					// around during test setup, which executes when the container runtime causes the context (container) to close.
					const error = getFirstContainerError();
					assert.strictEqual(error.errorType, ContainerErrorTypes.dataProcessingError);
					assert.strictEqual(
						error.message,
						"Runtime detected too many reconnects with no progress syncing local ops.",
					);
					assert(isILoggingError(error));
					assert.strictEqual(error.getTelemetryProperties().attempts, maxReconnects);
					assert.strictEqual(error.getTelemetryProperties().pendingMessages, maxReconnects);
					mockLogger.assertMatchAny([
						{
							eventName: "ContainerRuntime:ReconnectsWithNoProgress",
							attempts: 3,
							pendingMessages: 3,
						},
					]);
				},
			);

			// biome-ignore format: https://github.com/biomejs/biome/issues/4202
			it(
				`No progress for ${maxReconnects} / 2 connection state changes, with pending state, should ` +
					"generate telemetry event but not throw an error that closes the container",
				async () => {
					const pendingStateManager = getMockPendingStateManager();
					patchRuntime(pendingStateManager);
					addPendingMessage(pendingStateManager);

					for (let i = 0; i < maxReconnects / 2 + 1; i++) {
						toggleConnection(containerRuntime, i);
					}

					// The particulars of the setup for this test mean that no errors here indicate the container did not close.
					assert.equal(containerErrors.length, 0);
					mockLogger.assertMatchAny([
						{
							eventName: "ContainerRuntime:ReconnectsWithNoProgress",
							attempts: 3,
							pendingMessages: 1,
						},
					]);
				},
			);

			// biome-ignore format: https://github.com/biomejs/biome/issues/4202
			it(
				`No progress for ${maxReconnects} connection state changes, with pending state, with ` +
					"feature disabled, should not generate telemetry event nor throw an error that closes the container",
				async () => {
					const pendingStateManager = getMockPendingStateManager();
					patchRuntime(pendingStateManager, -1 /* maxConsecutiveReconnects */);

					for (let i = 0; i < maxReconnects; i++) {
						addPendingMessage(pendingStateManager);
						toggleConnection(containerRuntime, i);
					}

					// The particulars of the setup for this test mean that no errors here indicate the container did not close.
					assert.equal(containerErrors.length, 0);
					mockLogger.assertMatchNone([
						{
							eventName: "ContainerRuntime:ReconnectsWithNoProgress",
						},
					]);
				},
			);

			// biome-ignore format: https://github.com/biomejs/biome/issues/4202
			it(
				`No progress for ${maxReconnects} connection state changes, with no pending state, should ` +
					"not generate telemetry event nor throw an error that closes the container",
				async () => {
					const pendingStateManager = getMockPendingStateManager();
					patchRuntime(pendingStateManager);

					for (let i = 0; i < maxReconnects; i++) {
						toggleConnection(containerRuntime, i);
					}

					// The particulars of the setup for this test mean that no errors here indicate the container did not close.
					assert.equal(containerErrors.length, 0);
					mockLogger.assertMatchNone([
						{
							eventName: "ContainerRuntime:ReconnectsWithNoProgress",
						},
					]);
				},
			);

			// biome-ignore format: https://github.com/biomejs/biome/issues/4202
			it(
				`No progress for ${maxReconnects} connection state changes, with pending state, successfully ` +
					"processing local op, should not generate telemetry event nor throw an error that closes the container",
				async () => {
					const pendingStateManager = getMockPendingStateManager();
					patchRuntime(pendingStateManager);
					addPendingMessage(pendingStateManager);

					for (let i = 0; i < maxReconnects; i++) {
						const clientId = toggleConnection(containerRuntime, i);
						containerRuntime.process(
							{
								type: "op",
								clientId,
								sequenceNumber: i,
								contents: {
									address: "address",
								},
								clientSequenceNumber: 0,
								minimumSequenceNumber: 0,
							} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
							true /* local */,
						);
					}

					// The particulars of the setup for this test mean that no errors here indicate the container did not close.
					assert.equal(containerErrors.length, 0);
					mockLogger.assertMatchNone([
						{
							eventName: "ContainerRuntime:ReconnectsWithNoProgress",
						},
					]);
				},
			);

			// biome-ignore format: https://github.com/biomejs/biome/issues/4202
			it(
				`No progress for ${maxReconnects} connection state changes, with pending state, successfully ` +
					"processing remote op and local chunked op, should generate telemetry event and throw an error that closes the container",
				async () => {
					const pendingStateManager = getMockPendingStateManager();
					patchRuntime(pendingStateManager);

					let seqNum = 1;
					for (let i = 0; i < maxReconnects; i++) {
						addPendingMessage(pendingStateManager);
						toggleConnection(containerRuntime, i);
						containerRuntime.process(
							{
								type: "op",
								clientId: `a unique, remote clientId - ${i}`,
								sequenceNumber: seqNum++,
								clientSequenceNumber: 1,
								contents: {
									address: "address",
								},
								minimumSequenceNumber: 0,
							} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
							false /* local */,
						);
						containerRuntime.process(
							{
								type: "op",
								clientId: "clientId",
								sequenceNumber: seqNum++,
								contents: {
									address: "address",
									contents: {
										chunkId: i + 1,
										totalChunks: maxReconnects + 1,
									},
									type: "chunkedOp",
								},
								minimumSequenceNumber: 0,
							} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
							true /* local */,
						);
					}

					// NOTE: any errors returned by getFirstContainerError() are from a variable set in a mock closeFn function passed
					// around during test setup, which executes when the container runtime causes the context (container) to close.
					const error = getFirstContainerError();
					assert.strictEqual(error.errorType, ContainerErrorTypes.dataProcessingError);
					assert.strictEqual(
						error.message,
						"Runtime detected too many reconnects with no progress syncing local ops.",
					);
					assert(isILoggingError(error));
					assert.strictEqual(error.getTelemetryProperties().attempts, maxReconnects);
					assert.strictEqual(error.getTelemetryProperties().pendingMessages, maxReconnects);
					mockLogger.assertMatchAny([
						{
							eventName: "ContainerRuntime:ReconnectsWithNoProgress",
							attempts: 3,
							pendingMessages: 3,
						},
					]);
				},
			);
		});

		describe("Unrecognized types not supported", () => {
			let containerRuntime: ContainerRuntime;
			beforeEach(async () => {
				const runtimeOptions: IContainerRuntimeOptionsInternal = {
					enableGroupedBatching: false,
				};
				({ runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					requestHandler: undefined,
					runtimeOptions,
					provideEntryPoint: mockProvideEntryPoint,
				}));
			});

			/**
			 * Overwrites channelCollection property and exposes private submit function with modified typing
			 */
			function patchContainerRuntime(): Omit<ContainerRuntime, "submit"> & {
				submit: (containerRuntimeMessage: UnknownContainerRuntimeMessage) => void;
			} {
				const patched = containerRuntime as unknown as Omit<
					ContainerRuntime,
					"submit" | "channelCollection"
				> & {
					submit: (containerRuntimeMessage: UnknownContainerRuntimeMessage) => void;
					channelCollection: Partial<ChannelCollection>;
				};

				patched.channelCollection = {
					setConnectionState: (_connected: boolean, _clientId?: string) => {},
					// Pass data store op right back to ContainerRuntime
					reSubmitContainerMessage: containerRuntime.submitMessage.bind(containerRuntime),
				} satisfies Partial<ChannelCollection>;

				return patched;
			}

			it("Op with unrecognized type is ignored by resubmit", async () => {
				const patchedContainerRuntime = patchContainerRuntime();

				changeConnectionState(patchedContainerRuntime, false, mockClientId);

				submitDataStoreOp(patchedContainerRuntime, "1", testDataStoreMessage);
				submitDataStoreOp(patchedContainerRuntime, "2", testDataStoreMessage);
				patchedContainerRuntime.submit({
					// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment
					type: "FUTURE_TYPE" as any,
					contents: "3",
				});
				submitDataStoreOp(patchedContainerRuntime, "4", testDataStoreMessage);

				assert.strictEqual(
					submittedOps.length,
					0,
					"no messages should be sent while disconnected",
				);

				// Connect, which will trigger resubmit
				assert.throws(
					() => changeConnectionState(patchedContainerRuntime, true, mockClientId),
					(error: IErrorBase) => error.errorType === ContainerErrorTypes.dataProcessingError,
					"Ops with unrecognized type and 'Ignore' compat behavior should fail to resubmit",
				);
			});

			it("process remote op with unrecognized type", async () => {
				const futureRuntimeMessage: Record<string, unknown> = {
					type: "FROM_THE_FUTURE",
					contents: "Hello",
				};

				const packedOp: Omit<
					ISequencedDocumentMessage,
					"term" | "clientSequenceNumber" | "referenceSequenceNumber" | "timestamp"
				> = {
					contents: JSON.stringify(futureRuntimeMessage),
					type: MessageType.Operation,
					sequenceNumber: 123,
					clientId: "someClientId",
					minimumSequenceNumber: 0,
				};
				assert.throws(
					() =>
						containerRuntime.process(packedOp as ISequencedDocumentMessage, false /* local */),
					(error: IErrorBase) => error.errorType === ContainerErrorTypes.dataProcessingError,
					"Ops with unrecognized type should fail to process",
				);
			});
		});

		describe("Submit during stashed-op apply", () => {
			let containerRuntime: ContainerRuntime;
			let mockLogger: MockLogger;
			let containerErrors: ICriticalContainerError[];

			async function createRuntime(settings: Record<string, ConfigTypes> = {}): Promise<void> {
				mockLogger = new MockLogger();
				containerErrors = [];
				const context = {
					...getMockContext({ logger: mockLogger, settings }),
					closeFn: (error?: ICriticalContainerError): void => {
						if (error !== undefined) {
							containerErrors.push(error);
						}
					},
				};
				const { runtime } = await ContainerRuntime.loadRuntime2({
					context: context as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					requestHandler: undefined,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				containerRuntime = runtime;
			}

			function setApplyingStashedOps(isApplying: boolean): void {
				const psm = (
					containerRuntime as unknown as { pendingStateManager: PendingStateManager }
				).pendingStateManager;
				Object.defineProperty(psm, "isApplyingStashedOps", {
					configurable: true,
					get: () => isApplying,
				});
			}

			function submitBlobAttach(): void {
				// Mirrors `sendBlobAttachMessage` in ContainerRuntime; submit() is private.
				(
					containerRuntime as unknown as {
						submit: (
							message: { type: ContainerMessageType; contents: unknown },
							localOpMetadata: unknown,
							metadata: { localId: string; blobId: string },
						) => void;
					}
				).submit({ type: ContainerMessageType.BlobAttach, contents: undefined }, undefined, {
					localId: "local-1",
					blobId: "blob-1",
				});
			}

			it("logs but does not throw by default on submit during apply", async () => {
				await createRuntime();
				setApplyingStashedOps(true);
				assert.doesNotThrow(() =>
					submitDataStoreOp(containerRuntime, "1", testDataStoreMessage),
				);
				mockLogger.assertMatchAny([
					{
						eventName: "ContainerRuntime:SubmitDuringStashedOpApply",
						category: "error",
						messageType: ContainerMessageType.FluidDataStoreOp,
					},
				]);
				assert.strictEqual(
					containerErrors.length,
					0,
					"closeFn should not have been invoked when throw is not enabled",
				);
			});

			it("does not throw when the apply window is closed", async () => {
				await createRuntime();
				setApplyingStashedOps(false);
				assert.doesNotThrow(() =>
					submitDataStoreOp(containerRuntime, "1", testDataStoreMessage),
				);
			});

			it("does not throw for BlobAttach during apply (allowlisted)", async () => {
				await createRuntime();
				setApplyingStashedOps(true);
				assert.doesNotThrow(() => submitBlobAttach());
			});

			it("on-switch throws, logs, and closes the container on submit during apply", async () => {
				await createRuntime({
					"Fluid.ContainerRuntime.EnableSubmitDuringStashedApplyThrow": true,
				});
				setApplyingStashedOps(true);
				assert.throws(
					() => submitDataStoreOp(containerRuntime, "1", testDataStoreMessage),
					(error: IErrorBase) =>
						error.errorType === ContainerErrorTypes.usageError &&
						error.message === "Local op submitted during stashed-op apply window",
				);
				mockLogger.assertMatchAny([
					{
						eventName: "ContainerRuntime:SubmitDuringStashedOpApply",
						category: "error",
						messageType: ContainerMessageType.FluidDataStoreOp,
					},
				]);
				assert.strictEqual(
					containerErrors.length,
					1,
					"closeFn should have been invoked exactly once",
				);
				assert.strictEqual(
					containerErrors[0].errorType,
					ContainerErrorTypes.usageError,
					"closeFn should have received the UsageError",
				);
			});
		});

		describe("Supports mixin classes", () => {
			it("new loadRuntime2 method works", async () => {
				const makeMixin = <T>(
					Base: typeof ContainerRuntime,
					methodName: string,
					methodReturn: T,
				) =>
					class MixinContainerRuntime extends Base {
						public static async loadRuntime2(params: {
							context: IContainerContext;
							containerRuntimeCtor?: typeof ContainerRuntime;
							provideEntryPoint: (containerRuntime: IContainerRuntime) => Promise<FluidObject>;
							existing: boolean;
							runtimeOptions: IContainerRuntimeOptions;
							registry: IFluidDataStoreRegistry;
							containerScope: FluidObject;
						}): Promise<{ runtime: ContainerRuntime }> {
							// Note: we're mutating the parameter object here, normally a no-no, but shouldn't be
							// an issue in our tests.
							params.containerRuntimeCtor =
								params.containerRuntimeCtor ?? MixinContainerRuntime;
							params.containerScope = params.containerScope ?? params.context.scope;
							return Base.loadRuntime2(params);
						}

						public [methodName](): T {
							return methodReturn;
						}
					} as typeof ContainerRuntime;

				const myEntryPoint: FluidObject = {
					myProp: "myValue",
				};

				const { runtime } = await makeMixin(
					makeMixin(ContainerRuntime, "method1", "mixed in return"),
					"method2",
					42,
				).loadRuntime2({
					context: getMockContext() as IContainerContext,
					provideEntryPoint: async (containerRuntime) => myEntryPoint,
					existing: false,
					registry: new FluidDataStoreRegistry([]),
				});

				assert.equal(
					(runtime as unknown as { method1: () => unknown }).method1(),
					"mixed in return",
				);
				assert.equal((runtime as unknown as { method2: () => unknown }).method2(), 42);
			});

			// A legacy partner team overrides the summarizeInternal method to add custom data to the Summary.
			// Let's make sure we don't break them inadvertently, while we work to move them to a better pattern.
			it("Ensure private member is stable to support legacy usage", async () => {
				const containerRuntime_withSummarizeInternal = (await ContainerRuntime.loadRuntime({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					provideEntryPoint: mockProvideEntryPoint,
				})) as unknown as {
					summarizeInternal(
						fullTree: boolean,
						trackState: boolean,
						telemetryContext?: ITelemetryContext,
					): Promise<ISummarizeInternalResult>;
				};

				assert(
					typeof containerRuntime_withSummarizeInternal.summarizeInternal === "function",
					"Expected summarizeInternal to be present (it's a private method)",
				);
				const result = await containerRuntime_withSummarizeInternal.summarizeInternal(
					true,
					true,
				);
				assert(result.summary !== undefined, "Expected a valid result from summarizeInternal");
			});
		});

		describe("EntryPoint initialized correctly", () => {
			it("when using new loadRuntime2 method", async () => {
				const myEntryPoint: FluidObject = {
					myProp: "myValue",
				};
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					provideEntryPoint: async (ctrRuntime) => myEntryPoint,
					existing: false,
					registry: new FluidDataStoreRegistry([]),
				});

				// The entryPoint should come from the provided initialization function.
				const actualEntryPoint = await containerRuntime.getEntryPoint();
				assert(actualEntryPoint !== undefined, "entryPoint was not initialized");
				assert.deepEqual(
					actualEntryPoint,
					myEntryPoint,
					"entryPoint does not match expected object",
				);
			});

			it("loadRuntime2 accepts both requestHandlers and entryPoint", async () => {
				const myResponse: IResponse = {
					mimeType: "fluid/object",
					value: "hello!",
					status: 200,
				};
				const myEntryPoint: FluidObject = {
					myProp: "myValue",
				};

				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					requestHandler: async (req, ctrRuntime) => myResponse,
					provideEntryPoint: async (ctrRuntime) => myEntryPoint,
					existing: false,
					registry: new FluidDataStoreRegistry([]),
				});

				// Calling request on the runtime should use the request handler we passed in the runtime's constructor.
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-assignment
				const responseFromRequestMethod = await (containerRuntime as any).request({
					url: "/",
				});
				assert.deepEqual(
					responseFromRequestMethod,
					myResponse,
					"request method in runtime did not return the expected object",
				);

				// The entryPoint should come from the provided initialization function.
				const actualEntryPoint = await containerRuntime.getEntryPoint();
				assert(actualEntryPoint !== undefined, "entryPoint was not initialized");
				assert.deepEqual(
					actualEntryPoint,
					myEntryPoint,
					"entryPoint does not match expected object",
				);
			});
		});

		describe("Op content modification", () => {
			let containerRuntime: ContainerRuntime;
			let pendingStateManager: PendingStateManager;

			beforeEach(async () => {
				({ runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				}));
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment
				pendingStateManager = (containerRuntime as any).pendingStateManager;
			});

			it("modifying op content after submit does not reflect in PendingStateManager", () => {
				const content = { prop1: 1 };
				submitDataStoreOp(containerRuntime, "1", {
					type: "op",
					content: { address: "test", contents: content },
				});
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
				(containerRuntime as any).flush();

				content.prop1 = 2;

				const state = pendingStateManager.getLocalState();

				assert.notStrictEqual(state, undefined, "expect pending local state");
				assert.strictEqual(state?.pending.pendingStates.length, 1, "expect 1 pending message");
				assert.deepStrictEqual(
					// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
					JSON.parse(state?.pending.pendingStates?.[0].content).contents.contents,
					{
						type: "op",
						content: { address: "test", contents: { prop1: 1 } },
					},
					"content of pending local message has changed",
				);
			});
		});

		describe("Container logging when loaded", () => {
			let mockLogger: MockLogger;

			const localGetMockContext = (
				featureGates: Record<string, ConfigTypes> = {},
			): Partial<IContainerContext> => {
				return {
					attachState: AttachState.Attached,
					deltaManager: new MockDeltaManager(),
					audience: new MockAudience(),
					quorum: new MockQuorumClients(),
					taggedLogger: mixinMonitoringContext(
						mockLogger,
						configProvider(featureGates),
					) as unknown as MockLogger,
					supportedFeatures: new Map([["referenceSequenceNumbers", true]]),
					clientDetails: { capabilities: { interactive: true } },
					closeFn: (_error?: ICriticalContainerError): void => {},
					updateDirtyContainerState: (_dirty: boolean) => {},
					getLoadedFromVersion: () => undefined,
				};
			};

			beforeEach(async () => {
				mockLogger = new MockLogger();
			});

			const runtimeOptions = {
				compressionOptions: {
					minimumBatchSizeInBytes: 1024 * 1024,
					compressionAlgorithm: CompressionAlgorithms.lz4,
				},
				chunkSizeInBytes: 800 * 1024,
				enableGroupedBatching: true,
			} as const satisfies IContainerRuntimeOptionsInternal;

			const defaultRuntimeOptions = {
				summaryOptions: {},
				gcOptions: {},
				loadSequenceNumberVerification: "close",
				flushMode: FlushMode.TurnBased,
				compressionOptions: {
					minimumBatchSizeInBytes: 614400,
					compressionAlgorithm: CompressionAlgorithms.lz4,
				},
				maxBatchSizeInBytes: 700 * 1024,
				chunkSizeInBytes: 204800,
				enableRuntimeIdCompressor: undefined,
				enableGroupedBatching: true, // Redundant, but makes the JSON.stringify yield the same result as the logs
				explicitSchemaControl: true,
				createBlobPayloadPending: undefined,
				stagingModeAutoFlushThreshold: 1000,
				disableSchemaUpgrade: false,
			} as const satisfies ContainerRuntimeOptionsInternal;
			const mergedRuntimeOptions = { ...defaultRuntimeOptions, ...runtimeOptions } as const;

			it("Container load stats", async () => {
				await ContainerRuntime.loadRuntime2({
					context: localGetMockContext({}) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions,
					provideEntryPoint: mockProvideEntryPoint,
				});

				mockLogger.assertMatchAny([
					{
						eventName: "ContainerRuntime:ContainerLoadStats",
						category: "generic",
						options: JSON.stringify(mergedRuntimeOptions),
						idCompressorMode: defaultRuntimeOptions.enableRuntimeIdCompressor,
					},
				]);
			});

			it("Container load stats with feature gate overrides", async () => {
				const featureGates = {
					"Fluid.ContainerRuntime.IdCompressorEnabled": true,
					"Fluid.ContainerRuntime.Test.CloseSummarizerDelayOverrideMs": 1337,
				};
				await ContainerRuntime.loadRuntime2({
					context: localGetMockContext(featureGates) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions,
					provideEntryPoint: mockProvideEntryPoint,
				});

				mockLogger.assertMatchAny([
					{
						eventName: "ContainerRuntime:ContainerLoadStats",
						category: "generic",
						options: JSON.stringify(mergedRuntimeOptions),
						idCompressorMode: "on",
						featureGates: JSON.stringify({
							closeSummarizerDelayOverride: 1337,
						}),
						groupedBatchingEnabled: true,
					},
				]);
			});
		});

		describe("Summarization", () => {
			let containerRuntime: ContainerRuntime;

			async function yieldEventLoop(): Promise<void> {
				const yieldP = new Promise<void>((resolve) => {
					setTimeout(resolve);
				});
				clock.tick(1);
				await yieldP;
			}

			beforeEach(async () => {
				const settings = {};
				({ runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext(settings) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					provideEntryPoint: mockProvideEntryPoint,
				}));
			});

			it("summary is submitted successfully", async () => {
				const summarizeResult = await containerRuntime.submitSummary({
					summaryLogger: createChildLogger(),
					cancellationToken: neverCancelledSummaryToken,
					latestSummaryRefSeqNum: 0,
				});
				assert(summarizeResult.stage === "submit", "Summary did not succeed");
			});

			it("summary fails if summary token is canceled", async () => {
				const cancelledSummaryToken: ISummaryCancellationToken = {
					cancelled: true,
					waitCancelled: new Promise(() => {}),
				};
				const summarizeResult = await containerRuntime.submitSummary({
					summaryLogger: createChildLogger(),
					cancellationToken: cancelledSummaryToken,
					latestSummaryRefSeqNum: 0,
				});
				assert(summarizeResult.stage === "base", "Summary did not fail");
				assert.strictEqual(
					summarizeResult.error?.message,
					"disconnected",
					"Summary was not canceled",
				);
			});

			it("summary fails before generate if there are pending ops", async () => {
				// Submit an op and yield for it to be flushed from outbox to pending state manager.
				submitDataStoreOp(containerRuntime, "fakeId", {
					type: "op",
					content: { address: "fakeAddress", contents: "fakeContents" },
				});
				await yieldEventLoop();

				const summarizeResultP = containerRuntime.submitSummary({
					summaryLogger: createChildLogger(),
					cancellationToken: neverCancelledSummaryToken,
					latestSummaryRefSeqNum: 0,
				});

				// Advance the clock by the time that container runtime would wait for pending ops to be processed.
				clock.tick(defaultPendingOpsWaitTimeoutMs);
				const summarizeResult = await summarizeResultP;
				assert(summarizeResult.stage === "base", "Summary did not fail");
				assert.strictEqual(
					summarizeResult.error?.message,
					"PendingOpsWhileSummarizing",
					"Summary did not fail with the right error",
				);
				assert.strictEqual(
					isILoggingError(summarizeResult.error) &&
						summarizeResult.error.getTelemetryProperties().beforeGenerate,
					true,
					"It should have failed before generating summary",
				);
			});

			it("summary fails after generate if there are pending ops", async () => {
				// Patch the summarize function to submit messages during it. This way there will be pending
				// messages after generating the summary.
				const patch = (fn: (...args: any[]) => Promise<ISummaryTreeWithStats>) => {
					const boundFn = fn.bind(containerRuntime);
					return async (...args: unknown[]) => {
						// Submit an op and yield for it to be flushed from outbox to pending state manager.
						submitDataStoreOp(containerRuntime, "fakeId", {
							type: "op",
							content: { address: "fakeAddress", contents: "fakeContents" },
						});
						await yieldEventLoop();

						return boundFn(...args);
					};
				};
				containerRuntime.summarize = patch(containerRuntime.summarize);

				const summarizeResult = await containerRuntime.submitSummary({
					summaryLogger: createChildLogger(),
					cancellationToken: neverCancelledSummaryToken,
					latestSummaryRefSeqNum: 0,
				});
				assert(summarizeResult.stage === "base", "Summary did not fail");
				assert.strictEqual(
					summarizeResult.error?.message,
					"PendingOpsWhileSummarizing",
					"Summary did not fail with the right error",
				);
				assert.strictEqual(
					isILoggingError(summarizeResult.error) &&
						summarizeResult.error.getTelemetryProperties().beforeGenerate,
					false,
					"It should have failed after generating summary",
				);
			});

			it("summary passes if pending ops are processed during pending op processing timeout", async () => {
				// Create a container runtime type where the submit method is public. This makes it easier to test
				// submission and processing of ops. The other option is to send data store or alias ops whose
				// processing requires creation of data store context and runtime as well.
				type ContainerRuntimeWithSubmit = Omit<ContainerRuntime, "submit"> & {
					submit(
						containerRuntimeMessage: LocalContainerRuntimeMessage,
						localOpMetadata: unknown,
						metadata: Record<string, unknown> | undefined,
					): void;
				};
				const containerRuntimeWithSubmit =
					containerRuntime as unknown as ContainerRuntimeWithSubmit;
				// Submit a rejoin op and yield for it to be flushed from outbox to pending state manager.
				containerRuntimeWithSubmit.submit(
					{
						type: ContainerMessageType.Rejoin,
						contents: undefined,
					},
					undefined,
					undefined,
				);
				await yieldEventLoop();

				// Create a mock logger to validate that pending ops event is generated with correct params.
				const mockLogger = new MockLogger();
				const summaryLogger = createChildLogger({ logger: mockLogger });
				const summarizeResultP = containerRuntime.submitSummary({
					summaryLogger,
					cancellationToken: neverCancelledSummaryToken,
					latestSummaryRefSeqNum: 0,
				});

				// Advance the clock by 1 ms less than the time waited for pending ops to be processed. This will allow
				// summarization to proceed far enough to wait for pending ops.
				clock.tick(defaultPendingOpsWaitTimeoutMs - 1);
				// Process the rejoin op so that there are no pending ops.
				containerRuntime.process(
					{
						type: "op",
						clientId: "fakeClientId",
						sequenceNumber: 0,
						contents: {
							type: ContainerMessageType.Rejoin,
							contents: undefined,
						},
						minimumSequenceNumber: 0,
					} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
					true /* local */,
				);
				// Advance the clock by the remaining time so that pending ops wait is completed.
				clock.tick(1);

				const summarizeResult = await summarizeResultP;
				assert(summarizeResult.stage === "submit", "Summary did not succeed");
				mockLogger.assertMatch([
					{
						eventName: "PendingOpsWhileSummarizing",
						countBefore: 1,
						countAfter: 0,
						saved: true,
					},
				]);
			});
		});

		describe("Snapshots", () => {
			/**
			 * This test tests a scenario where a summarizer gets a newer summary ack, but on fetching the latest snapshot,
			 * it gets a snapshot which is older than the one corresponding to the ack.
			 * This can happen in cases such as database rollbacks in server which results in deleting recent snapshots but
			 * not the corresponding acks.
			 * Summarizers should not close in this scenario. They should continue generating summaries.
			 */
			it("Summary succeeds on receiving summary ack for a deleted snapshot", async () => {
				// The latest snapshot version in storage.
				const latestVersion: IVersion = {
					id: "snapshot1",
					treeId: "snapshotTree1",
				};
				// The latest snapshot tree in storage.
				const latestSnapshotTree: ISnapshotTree = {
					blobs: {},
					trees: {
						".protocol": {
							blobs: {
								"attributes": "attributesBlob",
							},
							trees: {},
						},
					},
				};
				// The version of the snapshot that was deleted say during DB rollback.
				const deletedSnapshotId = "snapshot2";
				// The properties of the ack corresponding to the deleted snapshot.
				const deletedSnapshotAckOptions: IRefreshSummaryAckOptions = {
					proposalHandle: "proposal1",
					ackHandle: deletedSnapshotId,
					summaryRefSeq: 100,
					summaryLogger: createChildLogger({}),
				};
				class MockStorageService implements Partial<IContainerStorageService> {
					/**
					 * This always returns the same snapshot. Basically, when container runtime receives an ack for the
					 * deleted snapshot and tries to fetch the latest snapshot, return the latest snapshot.
					 */
					async getSnapshotTree(
						version?: IVersion,
						scenarioName?: string,
					): Promise<ISnapshotTree> {
						assert.strictEqual(
							version,
							latestVersion,
							"getSnapshotTree called with incorrect version",
						);
						return latestSnapshotTree;
					}

					async getVersions(
						// eslint-disable-next-line @rushstack/no-new-null -- base signature uses `null`
						versionId: string | null,
						count: number,
						scenarioName?: string,
						fetchSource?: FetchSource,
					): Promise<IVersion[]> {
						return [latestVersion];
					}

					/**
					 * Validates that this is not called by container runtime with the deleted snapshot id even
					 * though it received an ack for it.
					 */
					async uploadSummaryWithContext(
						summary: ISummaryTree,
						context: ISummaryContext,
					): Promise<string> {
						assert.notStrictEqual(
							context.ackHandle,
							deletedSnapshotId,
							"Summary uploaded with deleted snapshot's ack",
						);
						return "snapshot3";
					}

					/**
					 * Called by container runtime to read document attributes. Return the sequence number as 0 which
					 * is lower than the deleted snapshot's reference sequence number.
					 */
					async readBlob(id: string): Promise<ArrayBufferLike> {
						assert.strictEqual(id, "attributesBlob", "Not implemented");
						const attributes: IDocumentAttributes = {
							sequenceNumber: 0,
							minimumSequenceNumber: 0,
						};
						return stringToBuffer(JSON.stringify(attributes), "utf8");
					}
				}

				const mockContext = getMockContext({
					mockStorage: new MockStorageService(),
					loadedFromVersion: latestVersion,
				});
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: mockContext as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					provideEntryPoint: mockProvideEntryPoint,
				});

				// Call refresh latest summary with the deleted snapshot's options. Container runtime should
				// ignore this but not close.
				await assert.doesNotReject(
					containerRuntime.refreshLatestSummaryAck(deletedSnapshotAckOptions),
					"Container runtime should not close",
				);

				// Submit a summary. This should upload a summary with the snapshot container runtime loaded
				// from and not the deleted snapshot.
				const summarizeResult = await containerRuntime.submitSummary({
					summaryLogger: createChildLogger(),
					cancellationToken: neverCancelledSummaryToken,
					latestSummaryRefSeqNum: 0,
				});
				assert(summarizeResult.stage === "submit", "Summary should not fail");
			});
		});

		describe("GetPendingState", () => {
			it("No Props. No pending state", async () => {
				const logger = new MockLogger();

				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});

				const mockPendingStateManager = new Proxy<PendingStateManager>(
					{} as unknown as PendingStateManager,
					{
						get: (_t, p: keyof PendingStateManager, _r) => {
							switch (p) {
								case "getLocalState": {
									return () => ({
										pending: { pendingStates: [] },
									});
								}
								case "pendingMessagesCount": {
									return 0;
								}
								case "hasStagedChanges": {
									return () => false;
								}
								default: {
									assert.fail(`unexpected access to pendingStateManager.${p}`);
								}
							}
						},
					},
				);

				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
				(containerRuntime as any).pendingStateManager = mockPendingStateManager;

				const state = containerRuntime.getPendingLocalState() as Partial<IPendingRuntimeState>;
				assert.ok(state.sessionExpiryTimerStarted !== undefined);
			});
			it("No Props. Some pending state", async () => {
				const logger = new MockLogger();

				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});
				const pendingStates: IPendingMessage[] = Array.from({ length: 5 }, (_, i) => ({
					content: i.toString(),
					type: "message",
					referenceSequenceNumber: 0,
					localOpMetadata: undefined,
					opMetadata: undefined,
					batchInfo: { clientId: "CLIENT_ID", batchStartCsn: 1, length: 5, staged: false },
					runtimeOp: undefined,
				}));
				const mockPendingStateManager = new Proxy<PendingStateManager>(
					{} as unknown as PendingStateManager,
					{
						get: (_t, p: keyof PendingStateManager, _r) => {
							switch (p) {
								case "getLocalState": {
									return () => ({
										pending: { pendingStates },
									});
								}
								case "pendingMessagesCount": {
									return 5;
								}
								case "hasStagedChanges": {
									return () => false;
								}
								default: {
									assert.fail(`unexpected access to pendingStateManager.${p}`);
								}
							}
						},
					},
				);

				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
				(containerRuntime as any).pendingStateManager = mockPendingStateManager;

				const state = containerRuntime.getPendingLocalState() as Partial<IPendingRuntimeState>;
				assert.strictEqual(typeof state, "object");
				assert.strictEqual(state.pending?.pendingStates, pendingStates);
			});

			it("sessionExpiryTimerStarted. No pending state", async () => {
				const logger = new MockLogger();

				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});

				const state = (await containerRuntime.getPendingLocalState({
					notifyImminentClosure: false,
					sessionExpiryTimerStarted: 100,
				})) as Partial<IPendingRuntimeState>;
				assert.strictEqual(typeof state, "object");
				assert.strictEqual(state.sessionExpiryTimerStarted, 100);
			});

			it("sessionExpiryTimerStarted. Some pending state", async () => {
				const logger = new MockLogger();

				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});
				const pendingStates: IPendingMessage[] = Array.from({ length: 5 }, (_, i) => ({
					content: i.toString(),
					type: "message",
					referenceSequenceNumber: 0,
					localOpMetadata: undefined,
					opMetadata: undefined,
					batchInfo: { clientId: "CLIENT_ID", batchStartCsn: 1, length: 5, staged: false },
					runtimeOp: undefined,
				}));
				const mockPendingStateManager = new Proxy<PendingStateManager>(
					{} as unknown as PendingStateManager,
					{
						get: (_t, p: keyof PendingStateManager, _r) => {
							switch (p) {
								case "getLocalState": {
									return () => ({
										pending: { pendingStates },
									});
								}
								case "pendingMessagesCount": {
									return 5;
								}
								case "hasStagedChanges": {
									return () => false;
								}
								default: {
									assert.fail(`unexpected access to pendingStateManager.${p}`);
								}
							}
						},
					},
				);

				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
				(containerRuntime as any).pendingStateManager = mockPendingStateManager;

				const state = (await containerRuntime.getPendingLocalState({
					notifyImminentClosure: false,
					sessionExpiryTimerStarted: 100,
				})) as Partial<IPendingRuntimeState>;
				assert.strictEqual(state.sessionExpiryTimerStarted, 100);
			});
		});

		describe("Duplicate Batch Detection", () => {
			// BatchId tracking is on by default (TurnBased); the kill-switch suppresses detection.
			for (const variant of [
				{ name: "default (no settings)", settings: {}, expectDetection: true },
				{
					name: "kill-switch active",
					settings: { "Fluid.ContainerRuntime.DisableBatchIdTracking": true },
					expectDetection: false,
				},
			]) {
				it(`DuplicateBatchDetector reflects batch-id tracking enablement (${variant.name})`, async () => {
					const logger = new MockLogger();
					const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
						context: getMockContext({
							logger,
							settings: variant.settings,
						}) as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: {
							enableRuntimeIdCompressor: "on",
						},
						provideEntryPoint: mockProvideEntryPoint,
					});

					// Process batch "batchId1" with seqNum 123
					containerRuntime.process(
						{
							sequenceNumber: 123,
							type: MessageType.Operation,
							contents: { type: ContainerMessageType.Rejoin, contents: undefined },
							metadata: { batchId: "batchId1" },
						} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
						false,
					);
					// Both batches here carry an explicit batchId (stamped in `metadata`), so when detection
					// is enabled, the duplicate is a meaningful scenario (not a server-outage artifact) and
					// should throw a DataCorruptionError, in addition to emitting DuplicateBatch telemetry.
					// When tracking is disabled via the kill-switch, no detection occurs and processing succeeds.
					const processDuplicate = (): void =>
						containerRuntime.process(
							{
								sequenceNumber: 234,
								type: MessageType.Operation,
								contents: { type: ContainerMessageType.Rejoin, contents: undefined },
								metadata: { batchId: "batchId1" },
							} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
							false,
						);
					const duplicateEvent = { eventName: "ContainerRuntime:DuplicateBatch" };
					if (variant.expectDetection) {
						assert.throws(
							processDuplicate,
							(error: Error) =>
								error.message === "Duplicate batch - The same batch was sequenced twice",
							"Expected DataCorruptionError for duplicate batch with explicit batchId",
						);
						logger.assertMatchAny(
							[duplicateEvent],
							"Expected DuplicateBatch telemetry when tracking is enabled",
						);
					} else {
						assert.doesNotThrow(
							processDuplicate,
							"Should not throw when batch-id tracking is disabled",
						);
						logger.assertMatchNone(
							[duplicateEvent],
							"DuplicateBatch telemetry should not fire when tracking is disabled",
						);
					}
				});
			}

			it("Default-on tracking is silently skipped in FlushMode.Immediate (no UsageError)", async () => {
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						flushMode: FlushMode.Immediate,
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});
				// Sending a duplicate batchId should not throw because tracking is inactive in Immediate mode.
				containerRuntime.process(
					{
						sequenceNumber: 123,
						type: MessageType.Operation,
						contents: { type: ContainerMessageType.Rejoin, contents: undefined },
						metadata: { batchId: "batchId1" },
					} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
					false,
				);
				assert.doesNotThrow(() =>
					containerRuntime.process(
						{
							sequenceNumber: 234,
							type: MessageType.Operation,
							contents: { type: ContainerMessageType.Rejoin, contents: undefined },
							metadata: { batchId: "batchId1" },
						} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
						false,
					),
				);
			});

			it("Offline Load opt-in still errors in FlushMode.Immediate (back-compat)", async () => {
				const containerErrors: ICriticalContainerError[] = [];
				const context = {
					...getMockContext({
						settings: {
							"Fluid.Container.enableOfflineFull": true,
						},
					}),
					closeFn: (error?: ICriticalContainerError): void => {
						if (error !== undefined) {
							containerErrors.push(error);
						}
					},
				};
				await assert.rejects(
					ContainerRuntime.loadRuntime2({
						context: context as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: { flushMode: FlushMode.Immediate },
						provideEntryPoint: mockProvideEntryPoint,
					}),
					(error: Error) => error instanceof UsageError,
				);
				assert.strictEqual(containerErrors.length, 1);
			});

			// Regression: enabling default-on batchId tracking when grouped batching is disabled
			// asserts 0xa00 in OpGroupingManager.createEmptyGroupedBatch the first time a resubmit
			// produces an empty batch. Tracking must be silently skipped in that configuration.
			it("Default-on tracking is silently skipped when grouped batching is disabled", async () => {
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableGroupedBatching: false,
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});
				// Sending a duplicate batchId should not throw because tracking is inactive
				// when grouped batching is off.
				containerRuntime.process(
					{
						sequenceNumber: 123,
						type: MessageType.Operation,
						contents: { type: ContainerMessageType.Rejoin, contents: undefined },
						metadata: { batchId: "batchId1" },
					} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
					false,
				);
				assert.doesNotThrow(() =>
					containerRuntime.process(
						{
							sequenceNumber: 234,
							type: MessageType.Operation,
							contents: { type: ContainerMessageType.Rejoin, contents: undefined },
							metadata: { batchId: "batchId1" },
						} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
						false,
					),
				);
			});

			it("Offline Load opt-in errors when grouped batching is disabled", async () => {
				const containerErrors: ICriticalContainerError[] = [];
				const context = {
					...getMockContext({
						settings: {
							"Fluid.Container.enableOfflineFull": true,
						},
					}),
					closeFn: (error?: ICriticalContainerError): void => {
						if (error !== undefined) {
							containerErrors.push(error);
						}
					},
				};
				await assert.rejects(
					ContainerRuntime.loadRuntime2({
						context: context as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: { enableGroupedBatching: false },
						provideEntryPoint: mockProvideEntryPoint,
					}),
					(error: Error) => error instanceof UsageError,
				);
				assert.strictEqual(containerErrors.length, 1);
			});

			it("Offline Load opt-in errors when batchId tracking is disabled via kill-switch", async () => {
				const containerErrors: ICriticalContainerError[] = [];
				const context = {
					...getMockContext({
						settings: {
							"Fluid.Container.enableOfflineFull": true,
							"Fluid.ContainerRuntime.DisableBatchIdTracking": true,
						},
					}),
					closeFn: (error?: ICriticalContainerError): void => {
						if (error !== undefined) {
							containerErrors.push(error);
						}
					},
				};
				await assert.rejects(
					ContainerRuntime.loadRuntime2({
						context: context as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						provideEntryPoint: mockProvideEntryPoint,
					}),
					(error: Error) => error instanceof UsageError,
				);
				assert.strictEqual(containerErrors.length, 1);
			});

			it("Can roundtrip DuplicateBatchDetector state through summary/snapshot", async () => {
				// Duplicate Batch Detection is on by default in TurnBased mode.
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});

				// Add batchId1 to DuplicateBatchDetected via ContainerRuntime.process,
				// and get its serialized representation from summarizing
				containerRuntime.process(
					{
						sequenceNumber: 123,
						type: MessageType.Operation,
						contents: { type: ContainerMessageType.Rejoin, contents: undefined },
						metadata: { batchId: "batchId1" },
					} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
					false,
				);
				const { summary } = await containerRuntime.summarize({ fullTree: true });
				const blob: SummaryObject | undefined = summary.tree[recentBatchInfoBlobName];
				assert(blob?.type === SummaryType.Blob, "Expected blob");
				assert.equal(blob.content, '[[123,"batchId1"]]', "Expected single batchId mapping");

				// Load a new ContainerRuntime with the serialized DuplicateBatchDetector state.
				const mockStorage = {
					// Hardcode readblob fn to return the blob contents put in the summary
					readBlob: async (_id) => stringToBuffer(blob.content as string, "utf8"),
				};
				const logger = new MockLogger();
				const { runtime: containerRuntime2 } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({
						logger,
						baseSnapshot: {
							trees: {},
							blobs: { [recentBatchInfoBlobName]: "nonempty_id_ignored_by_mockStorage" },
						},
						mockStorage,
					}) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});

				// Process an op with a duplicate batchId to what was loaded with.
				// The incoming batch carries an explicit batchId, so this is a meaningful duplicate
				// scenario and should throw a DataCorruptionError (in addition to emitting telemetry),
				// even though the "other" batch info came from a snapshot (and thus has no explicit flag).
				assert.throws(
					() =>
						containerRuntime2.process(
							{
								sequenceNumber: 234,
								type: MessageType.Operation,
								contents: { type: ContainerMessageType.Rejoin, contents: undefined },
								metadata: { batchId: "batchId1" },
							} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
							false,
						),
					(error: Error) =>
						error.message === "Duplicate batch - The same batch was sequenced twice",
					"Expected DataCorruptionError for duplicate batch with explicit batchId",
				);
				logger.assertMatchAny(
					[{ eventName: "ContainerRuntime:DuplicateBatch" }],
					"Expected duplicate batch detected after loading with recentBatchInfo",
				);
			});

			it("Does not throw for a duplicate batch with no explicit batchId on either side (service-outage scenario)", async () => {
				// When neither the incoming batch nor the previously-recorded batch has an explicit
				// batchId (i.e. both batchIds were derived from clientId + batchStartCsn rather than
				// stamped via resubmit), the duplicate is presumed to be caused by the known service bug
				// that can redeliver batches, rather than a real container-forking issue. In that case we
				// only log telemetry and must not throw a DataCorruptionError.
				const logger = new MockLogger();
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});

				// Note: no explicit `metadata.batchId` here, so the effective batchId is derived from
				// (clientId, batchStartCsn), both of which are undefined/identical across the two calls below.
				containerRuntime.process(
					{
						sequenceNumber: 123,
						type: MessageType.Operation,
						contents: { type: ContainerMessageType.Rejoin, contents: undefined },
					} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
					false,
				);
				assert.doesNotThrow(
					() =>
						containerRuntime.process(
							{
								sequenceNumber: 234,
								type: MessageType.Operation,
								contents: { type: ContainerMessageType.Rejoin, contents: undefined },
							} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
							false,
						),
					"Should not throw when neither batch has an explicit batchId",
				);
				logger.assertMatchAny(
					[{ eventName: "ContainerRuntime:DuplicateBatch" }],
					"Expected DuplicateBatch telemetry to still be logged",
				);
			});

			it("Version mark tracking keeps the earlier resolution for a tolerated duplicate batch with no explicit batchId", async () => {
				const logger = new MockLogger();
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});

				// Subscribing activates version-mark tracking on the inbound batch path.
				const promotions: { sequenceNumber: number; timestamp: number | undefined }[] = [];
				containerRuntime.versionMarkResolver.onBatchSequenced(
					(_batchId, sequenceNumber, timestamp) => {
						promotions.push({ sequenceNumber, timestamp });
					},
				);

				const makeMessage = (
					sequenceNumber: number,
					timestamp: number,
				): ISequencedDocumentMessage =>
					({
						clientId: "clientId",
						clientSequenceNumber: 1,
						sequenceNumber,
						timestamp,
						type: MessageType.Operation,
						contents: { type: ContainerMessageType.Rejoin, contents: undefined },
					}) satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage;

				containerRuntime.process(makeMessage(123, 1000), false);

				// The service re-broadcasts the same batch under a different sequence number/timestamp.
				// DuplicateBatchDetector tolerates this (no explicit batchId), so it must not throw, and
				// VersionMarkResolver must keep the earlier (first-landed) resolution rather than remapping
				// to the duplicate's sequence number.
				assert.doesNotThrow(
					() => containerRuntime.process(makeMessage(234, 2000), false),
					"Should not throw when the duplicate batch has no explicit batchId",
				);
				logger.assertMatchAny(
					[{ eventName: "ContainerRuntime:DuplicateBatch" }],
					"Expected DuplicateBatch telemetry to be logged",
				);
				assert.deepStrictEqual(
					promotions,
					[{ sequenceNumber: 123, timestamp: 1000 }],
					"Only the first (original) resolution should have been promoted to listeners",
				);
			});
		});

		describe("Version mark inbound update", () => {
			it("captures the summary timestamp after load before any new ops arrive", async () => {
				const sequenceNumber = 42;
				const timestamp = 123456;
				const metadata: IContainerRuntimeMetadata = {
					summaryFormatVersion: 1,
					message: {
						clientId: mockClientId,
						clientSequenceNumber: 1,
						minimumSequenceNumber: 0,
						referenceSequenceNumber: 41,
						sequenceNumber,
						timestamp,
						type: MessageType.Operation,
					},
				};
				const context = getMockContext({
					baseSnapshot: {
						trees: { ".channels": { trees: {}, blobs: {} } },
						blobs: { [metadataBlobName]: "metadata-id" },
					},
					mockStorage: {
						...defaultMockStorage,
						readBlob: async (id) => {
							assert.equal(id, "metadata-id");
							return stringToBuffer(JSON.stringify(metadata), "utf8");
						},
					},
				});
				const deltaManager = context.deltaManager as MockDeltaManager;
				deltaManager.initialSequenceNumber = sequenceNumber;
				deltaManager.lastSequenceNumber = sequenceNumber;
				deltaManager.lastMessage = undefined;

				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: context as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: true,
					provideEntryPoint: mockProvideEntryPoint,
				});

				assert.deepEqual(containerRuntime.versionMarkResolver.sealAndCaptureVersionMark(), {
					kind: "resolved",
					sequenceNumber,
					timestamp,
				});
			});

			it("returns pending when the loader does not provide fetchOps", async () => {
				const logger = new MockLogger();
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					provideEntryPoint: mockProvideEntryPoint,
				});

				assert.deepEqual(
					await containerRuntime.versionMarkResolver.resolve("targetBatch", 11),
					{ kind: "pending", reason: "historicalOpsUnavailable" },
					"an older loader without fetchOps should not break the newer runtime",
				);
				logger.assertMatch([
					{
						eventName: "VersionMarkResolver:Resolve",
						outcome: "pending",
						path: "noReader",
						reason: "historicalOpsUnavailable",
					},
				]);
			});

			it("resolves through context fetchOps and the historical unpack pipeline", async () => {
				let capturedSignal: AbortSignal | undefined;
				let readCount = 0;
				const context = {
					...getMockContext(),
					fetchOps: async (from, to, abortSignal) => {
						assert.equal(from, 10, "the history read starts at the inclusive lower bound");
						assert.equal(to, undefined, "the history read has no fixed upper bound");
						capturedSignal = abortSignal;
						return {
							read: async () => {
								readCount++;
								if (readCount === 1) {
									return {
										done: false as const,
										value: [
											{
												type: MessageType.ClientJoin,
												sequenceNumber: 11,
												clientId: "system",
											} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
											{
												type: MessageType.Operation,
												sequenceNumber: 12,
												// eslint-disable-next-line unicorn/no-null -- server-generated ops have a null clientId
												clientId: null,
											} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
											{
												type: MessageType.Operation,
												sequenceNumber: 13,
												timestamp: 13000,
												clientId: "targetClient",
												clientSequenceNumber: 7,
												contents: {
													type: ContainerMessageType.Rejoin,
													contents: undefined,
												},
												metadata: { batchId: "targetBatch" },
											} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
										],
									};
								}
								return { done: true as const };
							},
						};
					},
				} satisfies Partial<IContainerContextInternal>;
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: context as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					provideEntryPoint: mockProvideEntryPoint,
				});

				assert.deepEqual(
					await containerRuntime.versionMarkResolver.resolve("targetBatch", 10),
					{ kind: "resolved", sequenceNumber: 13, timestamp: 13000 },
				);
				assert.equal(readCount, 1, "the stream stops reading after the target batch");
				assert.equal(capturedSignal?.aborted, true, "the fetch is aborted after the match");
			});

			it("does not notify version-mark listeners when inbound validation throws", async () => {
				const { runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					provideEntryPoint: mockProvideEntryPoint,
				});

				// Record every version-mark notification.
				const notifications: [string, number][] = [];
				containerRuntime.versionMarkResolver.onBatchSequenced((batchId, sequenceNumber) =>
					notifications.push([batchId, sequenceNumber]),
				);

				// Simulate a validation failure (fork detection / pending-content mismatch):
				// processInboundMessages throws for a batch that must be rejected.
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access -- patch a private field
				(containerRuntime as any).pendingStateManager.processInboundMessages = (): never => {
					throw new Error("inbound validation failed");
				};

				assert.throws(
					() =>
						containerRuntime.process(
							{
								sequenceNumber: 123,
								type: MessageType.Operation,
								contents: { type: ContainerMessageType.Rejoin, contents: undefined },
								metadata: { batchId: "batchId1" },
							} satisfies Partial<ISequencedDocumentMessage> as ISequencedDocumentMessage,
							false,
						),
					/inbound validation failed/,
					"the inbound batch should be rejected by validation",
				);

				// The version-mark update + notification run only after processInboundMessages validates,
				// so a rejected batch must not have promoted a mark in an external store.
				assert.deepEqual(
					notifications,
					[],
					"no version-mark notification should fire for a batch validation rejected",
				);
			});
		});

		describe("Load Partial Snapshot with datastores with GroupId", () => {
			let snapshotWithContents: ISnapshot;
			let blobContents: Map<string, ArrayBuffer>;
			let ops: ISequencedDocumentMessage[];
			let containerRuntime: ContainerRuntime;
			let containerContext: IContainerContext;
			let entryDefault: FluidDataStoreRegistryEntry;
			let snapshotTree: ISnapshotTree;
			let missingDataStoreRuntime: MockFluidDataStoreRuntime;
			beforeEach(async () => {
				snapshotTree = {
					id: "SnapshotId",
					blobs: { ".metadata": "bARD4RKvW4LL1KmaUKp6hUMSp" },
					trees: {
						".channels": {
							blobs: {},
							trees: {
								default: {
									blobs: {
										".component": "bARC6dCXlcrPxQHw3PeROtmKc",
									},
									trees: {
										".channels": {
											blobs: {},
											trees: {
												root: { blobs: {}, trees: {} },
											},
										},
									},
								},
							},
							unreferenced: true,
						},
						".blobs": { blobs: {}, trees: {} },
						"gc": {
							id: "e8ed0760ac37fd8042020559779ce80b1d88f266",
							blobs: {
								__gc_root: "018d97818f8b519f99c418cb3c33ce5cc4e38e3f",
							},
							trees: {},
						},
					},
				};

				blobContents = new Map<string, ArrayBuffer>([
					[
						"bARD4RKvW4LL1KmaUKp6hUMSp",
						stringToBuffer(JSON.stringify({ summaryFormatVersion: 1, gcFeature: 3 }), "utf8"),
					],
					[
						"bARC6dCXlcrPxQHw3PeROtmKc",
						stringToBuffer(
							JSON.stringify({
								pkg: '["@fluid-example/smde"]',
								summaryFormatVersion: 2,
								isRootDataStore: true,
							}),
							"utf8",
						),
					],
					[
						"018d97818f8b519f99c418cb3c33ce5cc4e38e3f",
						stringToBuffer(
							JSON.parse(
								JSON.stringify(
									'{"gcNodes":{"/":{"outboundRoutes":["/rootDOId"]},"/rootDOId":{"outboundRoutes":["/rootDOId/de68ca53-be31-479e-8d34-a267958997e4","/rootDOId/root"]},"/rootDOId/de68ca53-be31-479e-8d34-a267958997e4":{"outboundRoutes":["/rootDOId"]},"/rootDOId/root":{"outboundRoutes":["/rootDOId","/rootDOId/de68ca53-be31-479e-8d34-a267958997e4"]}}}',
								),
							) as string,
							"utf8",
						),
					],
				]);

				ops = [
					{
						clientId: "X",
						clientSequenceNumber: -1,
						// eslint-disable-next-line unicorn/no-null
						contents: null,
						minimumSequenceNumber: 0,
						referenceSequenceNumber: -1,
						sequenceNumber: 1,
						timestamp: 1623883807452,
						type: "join",
					},
					{
						clientId: "Y",
						clientSequenceNumber: -1,
						// eslint-disable-next-line unicorn/no-null
						contents: null,
						minimumSequenceNumber: 0,
						referenceSequenceNumber: -1,
						sequenceNumber: 2,
						timestamp: 1623883811928,
						type: "join",
					},
				];
				snapshotWithContents = {
					blobContents,
					ops,
					snapshotTree,
					sequenceNumber: 0,
					snapshotFormatV: 1,
					latestSequenceNumber: 2,
				};

				const logger = new MockLogger();
				containerContext = getMockContext({ logger }) as IContainerContext;

				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access -- Modifying private property
				(containerContext as any).snapshotWithContents = snapshotWithContents;
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access -- Modifying private property
				(containerContext as any).baseSnapshot = snapshotWithContents.snapshotTree;
				containerContext.storage.readBlob = async (id: string) => {
					return blobContents.get(id) as ArrayBuffer;
				};
				missingDataStoreRuntime = new MockFluidDataStoreRuntime();
				const entryA = createDataStoreRegistryEntry([]);
				const entryB = createDataStoreRegistryEntry([]);
				entryDefault = createDataStoreRegistryEntry([
					["default", Promise.resolve(entryA)],
					["missingDataStore", Promise.resolve(entryB)],
				]);

				logger.clear();
			});

			function createSnapshot(addMissingDatastore: boolean, setGroupId: boolean = true): void {
				if (addMissingDatastore) {
					// TODO: Fix this violation and remove the disable
					// eslint-disable-next-line @fluid-internal/fluid/no-unchecked-record-access
					snapshotTree.trees[".channels"].trees.missingDataStore = {
						blobs: { ".component": "id" },
						trees: {
							".channels": {
								blobs: {},
								trees: {
									root: { blobs: {}, trees: {} },
								},
							},
						},
						groupId: setGroupId ? "G1" : undefined,
					};
				}
			}

			// Helper function that creates a FluidDataStoreRegistryEntry with the registry entries
			// provided to it.
			function createDataStoreRegistryEntry(
				entries: NamedFluidDataStoreRegistryEntries,
			): FluidDataStoreRegistryEntry {
				const registryEntries = new Map(entries);
				const factory: IFluidDataStoreFactory = {
					type: "store-type",
					get IFluidDataStoreFactory() {
						return factory;
					},
					instantiateDataStore: async (context: IFluidDataStoreContext) => {
						if (context.id === "missingDataStore") {
							return missingDataStoreRuntime;
						}
						return new MockFluidDataStoreRuntime();
					},
				};
				const registry: IFluidDataStoreRegistry = {
					get IFluidDataStoreRegistry() {
						return registry;
					},
					// Returns the registry entry as per the entries provided in the param.
					get: async (pkg) => registryEntries.get(pkg),
				};

				const entry: FluidDataStoreRegistryEntry = {
					get IFluidDataStoreFactory() {
						return factory;
					},
					get IFluidDataStoreRegistry() {
						return registry;
					},
				};
				return entry;
			}

			async function loadSnapshotRuntime(): Promise<ContainerRuntime> {
				const { runtime } = await ContainerRuntime.loadRuntime2({
					context: containerContext,
					registry: new FluidDataStoreRegistry([
						["@fluid-example/smde", Promise.resolve(entryDefault)],
					]),
					existing: true,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				});
				return runtime;
			}

			it("returns the containing data store's package path without loading the store", async () => {
				const readBlob = sandbox.spy(containerContext.storage, "readBlob");
				const factory = entryDefault.IFluidDataStoreFactory;
				assert(factory !== undefined);
				const instantiateDataStore = sandbox.spy(factory, "instantiateDataStore");
				containerRuntime = await loadSnapshotRuntime();
				const readsBeforeLookup = readBlob.callCount;
				const instantiationsBeforeLookup = instantiateDataStore.callCount;

				assert.deepEqual(await containerRuntime.getDataStorePackagePath("/default"), [
					"@fluid-example/smde",
				]);
				assert.equal(readBlob.callCount, readsBeforeLookup + 1);
				assert.equal(readBlob.lastCall?.args[0], "bARC6dCXlcrPxQHw3PeROtmKc");
				assert.deepEqual(await containerRuntime.getDataStorePackagePath("/default/root/dds"), [
					"@fluid-example/smde",
				]);
				assert.equal(readBlob.callCount, readsBeforeLookup + 1);
				assert.equal(instantiateDataStore.callCount, instantiationsBeforeLookup);

				for (const path of ["/", "/_blobs/blob", "/missingDataStore/root"]) {
					assert.equal(await containerRuntime.getDataStorePackagePath(path), undefined);
				}
				assert.equal(readBlob.callCount, readsBeforeLookup + 1);
			});

			it("fetches omitted loading-group attributes when looking up a data store", async () => {
				createSnapshot(true);
				let snapshotFetchCount = 0;
				containerContext.storage.getSnapshot = async () => {
					snapshotFetchCount++;
					snapshotWithContents.blobContents.set(
						"id",
						stringToBuffer(
							JSON.stringify({
								pkg: '["@fluid-example/smde"]',
								summaryFormatVersion: 2,
								isRootDataStore: true,
							}),
							"utf8",
						),
					);
					return snapshotWithContents;
				};
				const factory = entryDefault.IFluidDataStoreFactory;
				assert(factory !== undefined);
				const instantiateDataStore = sandbox.spy(factory, "instantiateDataStore");
				containerRuntime = await loadSnapshotRuntime();
				const instantiationsBeforeLookup = instantiateDataStore.callCount;

				assert.equal(snapshotFetchCount, 0);
				assert.deepEqual(
					await containerRuntime.getDataStorePackagePath("/missingDataStore/root"),
					["@fluid-example/smde"],
				);
				assert.deepEqual(await containerRuntime.getDataStorePackagePath("/missingDataStore"), [
					"@fluid-example/smde",
				]);
				assert.equal(snapshotFetchCount, 1);
				assert.equal(instantiateDataStore.callCount, instantiationsBeforeLookup);
			});

			it("propagates errors from fetching omitted snapshot attributes", async () => {
				createSnapshot(true);
				const fetchError = new Error("Snapshot fetch failed");
				containerContext.storage.getSnapshot = async () => {
					throw fetchError;
				};
				containerRuntime = await loadSnapshotRuntime();

				await assert.rejects(
					containerRuntime.getDataStorePackagePath("/missingDataStore/root"),
					(error: unknown) => error === fetchError,
				);
			});

			it("Load snapshot with missing snapshot contents for datastores should fail when groupId not specified", async () => {
				// In this test we will try to load the container runtime with a snapshot which has 2 datastores. However,
				// snapshot for datastore "missingDataStore" is omitted and we will check that the container runtime loads fine
				// but the "missingDataStore" is aliased, it fails if the snapshot for it does not have loadingGroupId to fetch
				// the omitted snapshot contents.
				createSnapshot(true /* addMissingDatastore */, false /* Don't set groupId property */);
				({ runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: containerContext,
					registry: new FluidDataStoreRegistry([
						["@fluid-example/smde", Promise.resolve(entryDefault)],
					]),
					existing: true,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				}));
				const defaultDataStore =
					await containerRuntime.getAliasedDataStoreEntryPoint("default");
				assert(defaultDataStore !== undefined, "data store should load and is attached");
				await assert.rejects(async () => {
					await containerRuntime.getAliasedDataStoreEntryPoint("missingDataStore");
				}, "Resolving missing datastore should reject");
			});

			it("Load snapshot with missing snapshot contents for datastores should fail for summarizer in case group snapshot is ahead of initial snapshot seq number", async () => {
				// In this test we will try to load the container runtime with a snapshot which has 2 datastores. However,
				// snapshot for datastore "missingDataStore" is omitted and we will check that the container runtime loads fine
				// but the "missingDataStore" is requested/aliased, it fails to because for summarizer the fetched snapshot could
				// not be ahead of the base snapshot as that means that a snapshot is missing and the summarizer is not up to date.
				containerContext.storage.getSnapshot = async (snapshotFetchOptions) => {
					snapshotWithContents.sequenceNumber = 10;
					return snapshotWithContents;
				};
				createSnapshot(true /* addMissingDatastore */);
				containerContext.clientDetails.type = "summarizer";
				({ runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: containerContext,
					registry: new FluidDataStoreRegistry([
						["@fluid-example/smde", Promise.resolve(entryDefault)],
					]),
					existing: true,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				}));
				const defaultDataStore =
					await containerRuntime.getAliasedDataStoreEntryPoint("default");
				assert(defaultDataStore !== undefined, "data store should load and is attached");
				await assert.rejects(
					async () => {
						await containerRuntime.getAliasedDataStoreEntryPoint("missingDataStore");
					},
					(err: IFluidErrorBase) => {
						assert(
							err.message ===
								"Summarizer client behind, loaded newer snapshot with loadingGroupId",
							"summarizer client is behind",
						);
						return true;
					},
				);
			});

			it("Load snapshot with missing snapshot contents for datastores should load properly", async () => {
				// In this test we will try to load the container runtime with a snapshot which has 2 datastores. However,
				// snapshot for datastore "missingDataStore" is omitted and we will check that the container runtime loads fine
				// and when the "missingDataStore" is requested/aliased, it does that successfully.
				let getSnapshotCalledTimes = 0;
				containerContext.storage.getSnapshot = async (snapshotFetchOptions) => {
					getSnapshotCalledTimes++;
					snapshotWithContents.blobContents.set(
						"id",
						stringToBuffer(
							JSON.stringify({
								pkg: '["@fluid-example/smde"]',
								summaryFormatVersion: 2,
								isRootDataStore: true,
							}),
							"utf8",
						),
					);
					return snapshotWithContents;
				};
				createSnapshot(true /* addMissingDatastore */);
				({ runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: containerContext,
					registry: new FluidDataStoreRegistry([
						["@fluid-example/smde", Promise.resolve(entryDefault)],
					]),
					existing: true,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				}));
				const defaultDataStore =
					await containerRuntime.getAliasedDataStoreEntryPoint("default");
				assert(defaultDataStore !== undefined, "data store should load and is attached");
				const datastore1 = await containerRuntime.resolveHandle({
					url: "/missingDataStore",
				});
				// Mock Datastore runtime will return null when requested for "/".
				// eslint-disable-next-line unicorn/no-null
				assert.strictEqual(datastore1, null, "resolveHandle should work fine");

				// Now try to get snapshot for missing data store again from container runtime. It should be returned
				// from cache.
				const snapshot = await containerRuntime.getSnapshotForLoadingGroupId(
					["G1"],
					["missingDataStore"],
				);
				assert.deepStrictEqual(
					snapshotTree.trees[".channels"]?.trees.missingDataStore,
					snapshot.snapshotTree,
					"snapshot should be equal",
				);
				assert(getSnapshotCalledTimes === 1, "second time should be from cache");

				// Set api to undefined to see that it should not be called again.
				// TODO: Fix this violation and remove the disable
				// eslint-disable-next-line require-atomic-updates
				containerContext.storage.getSnapshot = undefined;
				const datastore2 = await containerRuntime.resolveHandle({
					url: "/missingDataStore",
				});
				assert(datastore2 !== undefined, "resolveHandle should work fine");
			});

			it("Load snapshot with missing snapshot contents for datastores should work in case group snapshot is ahead of initial snapshot seq number", async () => {
				// In this test we will try to load the container runtime with a snapshot which has 2 datastores. However,
				// snapshot for datastore "missingDataStore" is omitted and we will check that the container runtime loads fine
				// and the container runtime waits for delta manager to reach snapshot seq number before returning the snapshot.
				containerContext.storage.getSnapshot = async (snapshotFetchOptions) => {
					snapshotWithContents.blobContents.set(
						"id",
						stringToBuffer(
							JSON.stringify({
								pkg: '["@fluid-example/smde"]',
								summaryFormatVersion: 2,
								isRootDataStore: true,
							}),
							"utf8",
						),
					);
					snapshotWithContents.sequenceNumber = 5;
					return snapshotWithContents;
				};
				createSnapshot(true /* addMissingDatastore */);
				({ runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: containerContext,
					registry: new FluidDataStoreRegistry([
						["@fluid-example/smde", Promise.resolve(entryDefault)],
					]),
					existing: true,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				}));
				const defaultDataStore =
					await containerRuntime.getAliasedDataStoreEntryPoint("default");
				assert(defaultDataStore !== undefined, "data store should load and is attached");
				// Set it to seq number of partial fetched snapshot so that it is returned successfully by container runtime.
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
				(containerContext.deltaManager as any).lastSequenceNumber = 5;
				const missingDataStore = await containerRuntime.resolveHandle({
					url: "/missingDataStore",
				});
				// Mock Datastore runtime will return null when requested for "/".
				// eslint-disable-next-line unicorn/no-null
				assert.strictEqual(missingDataStore, null, "resolveHandle should work fine");
			});

			it("Load snapshot with missing snapshot contents for datastores should only process ops in datastore context which are after the snapshot seq number", async () => {
				// In this test we will try to load the container runtime with a snapshot which has 2 datastores. However,
				// snapshot for datastore "missingDataStore" is omitted and we will check that the container runtime loads fine
				// and the data store context only process ops which are after the snapshot seq number.
				containerContext.storage.getSnapshot = async (snapshotFetchOptions) => {
					snapshotWithContents.sequenceNumber = 2;
					snapshotWithContents.blobContents.set(
						"id",
						stringToBuffer(
							JSON.stringify({
								pkg: '["@fluid-example/smde"]',
								summaryFormatVersion: 2,
								isRootDataStore: true,
							}),
							"utf8",
						),
					);
					return snapshotWithContents;
				};
				createSnapshot(true /* addMissingDatastore */);
				({ runtime: containerRuntime } = await ContainerRuntime.loadRuntime2({
					context: containerContext,
					registry: new FluidDataStoreRegistry([
						["@fluid-example/smde", Promise.resolve(entryDefault)],
					]),
					existing: true,
					runtimeOptions: {
						enableRuntimeIdCompressor: "on",
					},
					provideEntryPoint: mockProvideEntryPoint,
				}));
				const defaultDataStore =
					await containerRuntime.getAliasedDataStoreEntryPoint("default");
				assert(defaultDataStore !== undefined, "data store should load and is attached");
				// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
				const missingDataStoreContext =
					// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any
					(containerRuntime as any).channelCollection.contexts.get("missingDataStore");
				assert(missingDataStoreContext !== undefined, "context should be there");
				const envelopes: ISequencedMessageEnvelope[] = [
					{ sequenceNumber: 1 },
					{ sequenceNumber: 2 },
					{ sequenceNumber: 3 },
					{ sequenceNumber: 4 },
				] as unknown as ISequencedMessageEnvelope[];
				for (const envelope of envelopes) {
					// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
					missingDataStoreContext.processMessages({
						envelope,
						messagesContent: [
							{ contents: "message", localOpMetadata: undefined, clientSequenceNumber: 1 },
						],
						local: false,
					});
				}

				// Set it to seq number of partial fetched snapshot so that it is returned successfully by container runtime.
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
				(containerContext.deltaManager as any).lastSequenceNumber = 2;

				let opsProcessed = 0;
				let opsStart: number | undefined;
				const processMessagesStub = (messageCollection: IRuntimeMessageCollection) => {
					if (opsProcessed === 0) {
						opsStart = messageCollection.envelope.sequenceNumber;
					}
					opsProcessed += messageCollection.messagesContent.length;
				};
				const stub = sandbox
					.stub(missingDataStoreRuntime, "processMessages")
					.callsFake(processMessagesStub);
				await assert.doesNotReject(async () => {
					await containerRuntime.resolveHandle({ url: "/missingDataStore" });
				}, "resolveHandle should work fine");

				stub.restore();

				assert(opsProcessed === 2, "only 2 ops should be processed with seq number 3 and 4");
				assert(opsStart === 3, "first op processed should have seq number 3");
			});
		});

		it("Only log legacy codepath once", async () => {
			const mockLogger = new MockLogger();

			let legacyLogger = getSingleUseLegacyLogCallback(
				createChildLogger({ logger: mockLogger }),
				"someType",
			);
			assert.equal(mockLogger.events.length, 0, "Expected no event logged");

			legacyLogger = getSingleUseLegacyLogCallback(
				createChildLogger({ logger: mockLogger }),
				"someType",
			);
			legacyLogger("codePath1");
			mockLogger.assertMatch([{ eventName: "LegacyMessageFormat" }]);

			legacyLogger = getSingleUseLegacyLogCallback(
				createChildLogger({ logger: mockLogger }),
				"someType",
			);
			legacyLogger("codePath2");
			assert.equal(mockLogger.events.length, 0, "Expected no more events logged");
		});

		describe("Signal Telemetry", () => {
			let containerRuntime: ContainerRuntime_WithPrivates;
			let logger: MockLogger;
			let droppedSignals: ISignalEnvelopeWithClientIds[];
			let runtimes: Map<string, ContainerRuntime | ContainerRuntime_WithPrivates>;

			beforeEach(async () => {
				runtimes = new Map();
				logger = new MockLogger();
				droppedSignals = [];
				const runtimeOptions: IContainerRuntimeOptionsInternal = {
					enableGroupedBatching: false,
				};
				const { runtime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					requestHandler: undefined,
					runtimeOptions,
					provideEntryPoint: mockProvideEntryPoint,
				});
				containerRuntime = runtime as unknown as ContainerRuntime_WithPrivates;
				// Assert that clientId is not undefined
				assert(containerRuntime.clientId !== undefined, "clientId should not be undefined");

				runtimes.set(containerRuntime.clientId, containerRuntime);
				logger.clear();
			});

			function sendSignals(count: number): void {
				for (let i = 0; i < count; i++) {
					containerRuntime.submitSignal("TestSignalType", `TestSignalContent ${i + 1}`);
					const { type, content } =
						submittedSignals[submittedSignals.length - 1].envelope.contents;
					assert(type === "TestSignalType", "Signal type should match");
					assertSignalContentIsAString(content);
					assert(content === `TestSignalContent ${i + 1}`, "Signal content should match");
				}
			}

			function processSignals(signals: ISignalEnvelopeWithClientIds[], count: number): void {
				const signalsToProcess = signals.splice(0, count);
				for (const signal of signalsToProcess) {
					if (signal.targetClientId === undefined) {
						for (const runtime of runtimes.values()) {
							runtime.processSignal(
								{
									clientId: signal.clientId,
									content: {
										clientBroadcastSignalSequenceNumber:
											signal.envelope.clientBroadcastSignalSequenceNumber,
										contents: signal.envelope.contents,
									},
									targetClientId: signal.targetClientId,
								},
								true,
							);
						}
					} else {
						const runtime = runtimes.get(signal.targetClientId);
						if (runtime) {
							runtime.processSignal(
								{
									clientId: signal.clientId,
									content: {
										clientBroadcastSignalSequenceNumber:
											signal.envelope.clientBroadcastSignalSequenceNumber,
										contents: signal.envelope.contents,
									},
									targetClientId: signal.targetClientId,
								},
								true,
							);
						}
					}
				}
			}

			function processWithNoTargetSupport(count: number): void {
				const signalsToProcess = submittedSignals.splice(0, count);
				for (const signal of signalsToProcess) {
					for (const runtime of runtimes.values()) {
						runtime.processSignal(
							{
								clientId: signal.clientId,
								content: {
									clientBroadcastSignalSequenceNumber:
										signal.envelope.clientBroadcastSignalSequenceNumber,
									contents: signal.envelope.contents,
								},
							},
							true,
						);
					}
				}
			}

			function processSubmittedSignals(count: number): void {
				processSignals(submittedSignals, count);
			}

			function processDroppedSignals(count: number): void {
				processSignals(droppedSignals, count);
			}

			function dropSignals(count: number): void {
				const signalsToDrop = submittedSignals.splice(0, count);
				droppedSignals.push(...signalsToDrop);
			}

			it("emits signal latency telemetry after 100 signals", () => {
				// Send 1st signal and process it to prime the system
				sendSignals(1);
				processSubmittedSignals(1);

				// Send 100 more signals and process each of them in order
				sendSignals(100);
				processSubmittedSignals(100);

				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLatency",
							sent: 1,
							lost: 0,
							outOfOrder: 0,
							reconnectCount: 0,
						},

						{
							eventName: "ContainerRuntime:SignalLatency",
							sent: 100,
							lost: 0,
							outOfOrder: 0,
							reconnectCount: 0,
						},
					],
					"Signal latency telemetry should be logged after 100 signals",
					/* inlineDetailsProp = */ true,
				);
			});

			it("emits SignalLost error event when signal is dropped", () => {
				sendSignals(4);
				processSubmittedSignals(1);
				dropSignals(2);
				processSubmittedSignals(1);

				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLost",
							signalsLost: 2,
							expectedSequenceNumber: 2,
							clientBroadcastSignalSequenceNumber: 4,
						},
					],
					"SignalLost telemetry should be logged when signal is dropped",
					/* inlineDetailsProp = */ true,
				);
			});

			it("emits SignalOutOfOrder error event when missing signal is received non-sequentially", () => {
				sendSignals(3);
				processSubmittedSignals(1);
				dropSignals(1);
				processSubmittedSignals(1);

				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLost",
							signalsLost: 1,
							expectedSequenceNumber: 2,
							clientBroadcastSignalSequenceNumber: 3,
						},
					],
					"SignalLost telemetry should be logged when signal is dropped",
					/* inlineDetailsProp = */ true,
					false,
				);

				logger.assertMatchNone(
					[
						{
							eventName: "ContainerRuntime:SignalOutOfOrder",
						},
					],
					"SignalOutOfOrder telemetry should not be logged on lost signal",
				);

				processDroppedSignals(1);

				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalOutOfOrder",
						},
					],
					"SignalOutOfOrder telemetry should be logged when missing signal is received non-sequentially",
				);
			});

			it("does not emit error events when signals are processed in order", () => {
				sendSignals(100);

				processSubmittedSignals(100);

				logger.assertMatchNone(
					[
						{
							eventName: "ContainerRuntime:SignalLost",
						},
						{
							eventName: "ContainerRuntime:SignalOutOfOrder",
						},
					],
					"SignalLost and SignalOutOfOrder telemetry should not be logged when signals are processed in order",
				);
			});

			it("logs relative lost signal count in SignalLost telemetry", () => {
				sendSignals(5);
				dropSignals(1);
				processSubmittedSignals(1);

				// Missing signal should be detected
				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLost",
							signalsLost: 1,
							expectedSequenceNumber: 1,
							clientBroadcastSignalSequenceNumber: 2,
						},
					],
					"SignalLost telemetry should be logged when signal is dropped",
					/* inlineDetailsProp = */ true,
				);

				dropSignals(2);
				processSubmittedSignals(1);

				// Missing 3rd and 4th signals should be detected
				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLost",
							signalsLost: 2,
							expectedSequenceNumber: 3,
							clientBroadcastSignalSequenceNumber: 5,
						},
					],
					"SignalLost telemetry should be logged when signal is dropped",
					/* inlineDetailsProp = */ true,
				);
			});

			it("ignores signals sent before disconnect and resets stats on reconnect", () => {
				// Define resubmit and setConnectionState on channel collection
				// This is needed to submit test data store ops
				stubChannelCollection(containerRuntime);

				sendSignals(4);

				// Submit op so message is queued in PendingStateManager
				// This is needed to increase reconnect count
				submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);

				// Disconnect + Reconnect
				changeConnectionState(containerRuntime, false, mockClientId);
				changeConnectionState(containerRuntime, true, mockClientId);

				// Temporarily lose two old signals
				dropSignals(2);

				// Receive old signals sent before disconnect
				processSubmittedSignals(2);

				// Receive old out of order signals
				processDroppedSignals(2);

				// No error events should be logged for signals sent before disconnect
				logger.assertMatchNone(
					[
						{
							eventName: "ContainerRuntime:SignalOutOfOrder",
						},
						{
							eventName: "ContainerRuntime:SignalLost",
						},
					],
					"SignalOutOfOrder/SignalLost telemetry should not be logged on reconnect",
				);

				sendSignals(100);
				processSubmittedSignals(100);

				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLatency",
							sent: 97, // 101 (tracked latency signal) - 5 (earliest sent signal on reconnect) + 1 = 97
							lost: 0,
							outOfOrder: 0,
							reconnectCount: 1,
						},
					],
					"SignalLatency telemetry should be logged with correct reconnect count",
					/* inlineDetailsProp = */ true,
				);
			});

			it("ignores signals sent while disconnected and resets stats on reconnect", () => {
				// SETUP - define resubmit and setConnectionState on channel collection.
				// This is needed to submit test data store ops. Once defined, submit a test data store op
				// so that message is queued in PendingStateManager and reconnect count is increased.
				stubChannelCollection(containerRuntime);
				// Send and process an initial signal to prime the system.
				submitDataStoreOp(containerRuntime, "1", testDataStoreMessage);
				sendSignals(1); // 1st signal (#1)
				processSubmittedSignals(1);

				// ACT - Disconnect client and send signals while disconnected.
				// Reconnect client and continue sending signals.
				changeConnectionState(containerRuntime, false, mockClientId);
				// Send and drop 150 signals (#2 to #151)
				sendSignals(150);
				dropSignals(150);
				changeConnectionState(containerRuntime, true, mockClientId);
				// Send and process 100 signals (#152 to #251)
				// This should include tracked latency signal (#251)
				sendSignals(100);
				processSubmittedSignals(100);

				// VERIFY - SignalLatency telemetry should be logged with correct reconnect count
				// No error events should be logged for signals sent before disconnect
				logger.assertMatchNone(
					[
						{
							eventName: "ContainerRuntime:SignalOutOfOrder",
						},
						{
							eventName: "ContainerRuntime:SignalLost",
						},
					],
					"SignalOutOfOrder/SignalLost telemetry should not be logged on reconnect",
					/* inlineDetailsProp = */ true,
					/* clearEventsAfterCheck = */ false,
				);
				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLatency",
							sent: 50, // 201 (tracked latency signal) - 152 (earliest sent signal on reconnect) + 1 = 50
							lost: 0,
							outOfOrder: 0,
							reconnectCount: 1,
						},
					],
					"SignalLatency telemetry should be logged with correct reconnect count",
					/* inlineDetailsProp = */ true,
				);
			});

			it("counts both relative and absolute lost signal counts", () => {
				sendSignals(60);
				processSubmittedSignals(10);
				dropSignals(1);
				processSubmittedSignals(39);

				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLost",
							signalsLost: 1,
							expectedSequenceNumber: 11,
							clientBroadcastSignalSequenceNumber: 12,
						},
					],
					"SignalLost telemetry should log relative lost signal count when a signal is dropped",
					/* inlineDetailsProp = */ true,
				);

				dropSignals(5);
				sendSignals(45);
				processSubmittedSignals(30);
				dropSignals(4);

				// Process remaining signals
				processSubmittedSignals(16);

				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLost",
							signalsLost: 5,
							expectedSequenceNumber: 51,
							clientBroadcastSignalSequenceNumber: 56,
						},
						{
							eventName: "ContainerRuntime:SignalLost",
							signalsLost: 4,
							expectedSequenceNumber: 86,
							clientBroadcastSignalSequenceNumber: 90,
						},
						{
							eventName: "ContainerRuntime:SignalLatency",
							sent: 100,
							lost: 10,
							outOfOrder: 0,
							reconnectCount: 0,
						},
					],
					"SignalLost telemetry should log relative lost signal count and SignalLatency telemetry should log absolute lost signal count for each batch of 100 signals",
					/* inlineDetailsProp = */ true,
				);
			});

			it("accurately reports amount of sent and lost signals with multiple SignalLatency events", () => {
				// Send 50 signals and drop 10
				sendSignals(50);
				dropSignals(10);
				processSubmittedSignals(40);

				// Send 60 signals and drop 10
				sendSignals(60);
				processSubmittedSignals(40);
				dropSignals(10);

				// Here we should detect that 100 signals have been sent and 20 signals were lost
				processSubmittedSignals(10);

				// Send 100 signals and drop 1
				sendSignals(100);
				dropSignals(1);

				// Here we should detect that 100 more signals have been sent and 1 signal was lost
				processSubmittedSignals(99);

				// Check SignalLatency logs amount of sent and lost signals
				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLatency",
							sent: 101,
							lost: 20,
							outOfOrder: 0,
							reconnectCount: 0,
						},
						{
							eventName: "ContainerRuntime:SignalLatency",
							sent: 100,
							lost: 1,
							outOfOrder: 0,
							reconnectCount: 0,
						},
					],
					"SignalLatency telemetry should log absolute lost signal count for each batch of 100 signals",
					/* inlineDetailsProp = */ true,
				);
			});

			it("accurately reports amount of sent and lost signals when roundtrip tracked signal is dropped", () => {
				// Send 50 signals and drop 10
				sendSignals(50);
				dropSignals(10);
				processSubmittedSignals(40);

				// Send 60 signals and drop 15 (including roundtrip tracked signal)
				sendSignals(60);
				processSubmittedSignals(40);
				dropSignals(15); // Drop roundtrip tracked signal

				// Since roundtrip signal is lost, we don't expect to see SignalLatency telemetry for the first 100 signals
				processSubmittedSignals(5);

				// Send 100 signals and drop 1
				sendSignals(100);
				dropSignals(1);

				// Here we should detect that 200 signals have been sent and 26 signals were lost
				processSubmittedSignals(99);

				// Check SignalLatency logs amount of sent and lost signals
				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLatency",
							sent: 201,
							lost: 26,
							outOfOrder: 0,
							reconnectCount: 0,
						},
					],
					"SignalLatency telemetry should log absolute lost signal count for each batch of 100 signals",
					/* inlineDetailsProp = */ true,
				);
			});

			it("accurately reports amount of sent and lost signals when rapid fire more than 100+ signals", () => {
				sendSignals(1);
				processSubmittedSignals(1);
				sendSignals(101);
				dropSignals(10);
				processSubmittedSignals(91);

				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLatency",
							sent: 100,
							lost: 10,
							outOfOrder: 0,
							reconnectCount: 0,
						},
					],
					"SignalLatency telemetry should log correct amount of sent and lost signals",
					/* inlineDetailsProp = */ true,
				);
			});

			it("should log out of order signal in between signal latency events", () => {
				// Send 1st signal and process it to prime the system
				sendSignals(1);
				processSubmittedSignals(1);

				// Send 150 signals and temporarily lose 1
				sendSignals(150); //           150 outstanding including 1 tracked signal (#101); max #151
				processSubmittedSignals(95); // 55 outstanding including 1 tracked signal (#101)
				dropSignals(1); //              54 outstanding including 1 tracked signal (#101)
				processSubmittedSignals(14); // 40 outstanding; none tracked
				processDroppedSignals(1); //    40 outstanding; none tracked *out of order signal*
				processSubmittedSignals(40); //  0 outstanding; none tracked

				// Send 60 signals including tracked signal
				sendSignals(60); //             60 outstanding including 1 tracked signal (#201); max #211
				processSubmittedSignals(60); //  0 outstanding; none tracked

				// Check SignalLatency logs amount of sent and lost signals
				logger.assertMatch(
					[
						{
							eventName: "ContainerRuntime:SignalLatency",
							sent: 100,
							lost: 1,
							outOfOrder: 0,
							reconnectCount: 0,
						},
						{
							eventName: "ContainerRuntime:SignalOutOfOrder",
						},
						{
							eventName: "ContainerRuntime:SignalLatency",
							sent: 100,
							lost: 0,
							outOfOrder: 1,
							reconnectCount: 0,
						},
					],
					"SignalLatency telemetry should log absolute lost signal count for each batch of 100 signals and SignalOutOfOrder event",
					/* inlineDetailsProp = */ true,
				);
			});
			describe("multi-client", () => {
				let remoteContainerRuntime: ContainerRuntime;
				let remoteLogger: MockLogger;

				function sendRemoteSignals(count: number): void {
					for (let i = 0; i < count; i++) {
						remoteContainerRuntime.submitSignal(
							"TestSignalType",
							`TestSignalContent ${i + 1}`,
						);
					}
				}

				beforeEach(async () => {
					remoteLogger = new MockLogger();
					const runtimeOptions: IContainerRuntimeOptionsInternal = {
						enableGroupedBatching: false,
					};
					({ runtime: remoteContainerRuntime } = await ContainerRuntime.loadRuntime2({
						context: getMockContext(
							{ logger: remoteLogger },
							"remoteMockClientId",
						) as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						requestHandler: undefined,
						runtimeOptions,
						provideEntryPoint: mockProvideEntryPoint,
					}));
					// Assert that clientId is not undefined
					assert(
						remoteContainerRuntime.clientId !== undefined,
						"clientId should not be undefined",
					);

					runtimes.set(remoteContainerRuntime.clientId, remoteContainerRuntime);
				});

				it("ignores remote targeted signal in signalLatency telemetry", () => {
					// Send 1st signal and process it to prime the system
					sendSignals(1);
					processSubmittedSignals(1);

					// Send 101 signals (one targeted)
					sendSignals(50); //             50 outstanding; none tracked;
					containerRuntime.submitSignal(
						"TargetedSignalType",
						"TargetedSignalContent",
						remoteContainerRuntime.clientId,
					); //                           51 outstanding; none tracked; one remote targeted

					sendSignals(49); //            100 outstanding including 1 tracked signals (#101); one targeted
					processSubmittedSignals(100); // 0 outstanding; none tracked

					// Check that remote targeted signal is ignored
					logger.assertMatchNone(
						[
							{
								eventName: "ContainerRuntime:SignalLatency",
								sent: 100,
								lost: 0,
								outOfOrder: 0,
								reconnectCount: 0,
							},
						],
						"SignalLatency telemetry should log correct amount of sent and lost signals",
						/* inlineDetailsProp = */ true,
					);
					sendSignals(1); //               1 outstanding including 1 tracked signals (#101); one targeted
					processSubmittedSignals(1); //   0 outstanding; none tracked

					// Check for logged SignalLatency event
					logger.assertMatch(
						[
							{
								eventName: "ContainerRuntime:SignalLatency",
								sent: 100,
								lost: 0,
								outOfOrder: 0,
								reconnectCount: 0,
							},
						],
						"SignalLatency telemetry should log correct amount of sent and lost signals",
						/* inlineDetailsProp = */ true,
					);

					// Repeat the same for remote runtime which recevied targeted signal
					sendRemoteSignals(1);
					processSubmittedSignals(1);

					sendRemoteSignals(99);
					processSubmittedSignals(99);

					remoteLogger.assertMatchNone(
						[
							{
								eventName: "ContainerRuntime:SignalLatency",
								sent: 100,
								lost: 0,
								outOfOrder: 0,
								reconnectCount: 0,
							},
						],
						"SignalLatency telemetry should log correct amount of sent and lost signals",
						/* inlineDetailsProp = */ true,
					);

					sendRemoteSignals(1);
					processSubmittedSignals(1);

					// Check for logged SignalLatency event
					remoteLogger.assertMatch(
						[
							{
								eventName: "ContainerRuntime:SignalLatency",
								sent: 100,
								lost: 0,
								outOfOrder: 0,
								reconnectCount: 0,
							},
						],
						"SignalLatency telemetry should log correct amount of sent and lost signals",
						/* inlineDetailsProp = */ true,
					);
				});
				it("can detect dropped signal while ignoring non-self targeted signal in signalLatency telemetry", () => {
					// Send 1st signal and process it to prime the system
					sendSignals(1);
					processSubmittedSignals(1);

					// Send 100 signals (one targeted) and drop 10
					sendSignals(40); //              40 outstanding; none tracked;
					containerRuntime.submitSignal(
						"TargetedSignalType",
						"TargetedSignalContent",
						remoteContainerRuntime.clientId,
					); //                            41 outstanding; none tracked; one remote targeted
					sendSignals(40); //              81 outstanding; none tracked; one remote targeted
					dropSignals(10); //              71 outstanding; none tracked; one remote targeted
					sendSignals(20); //              91 outstanding; none tracked; one remote targeted

					// Process all signals (5 out of order)
					processSubmittedSignals(85); //   6 outstanding; none tracked;
					processDroppedSignals(5); //      6 outstanding; none tracked; *out of order signals*
					processSubmittedSignals(6); //    0 outstanding; none tracked;

					// Check for logged SignalLatency event
					logger.assertMatch(
						[
							{
								eventName: "ContainerRuntime:SignalLatency",
								sent: 100,
								lost: 10,
								outOfOrder: 5,
								reconnectCount: 0,
							},
						],
						"SignalLatency telemetry should log correct amount of sent and lost signals",
						/* inlineDetailsProp = */ true,
					);
				});

				it("ignores unexpected targeted signal for a remote client", () => {
					// Send 1st signal and process it to prime the system
					sendSignals(1);
					processSubmittedSignals(1);

					// Send 101 signals (one targeted)
					sendSignals(50); //                50 outstanding; none tracked;
					containerRuntime.submitSignal(
						"TargetedSignalType",
						"TargetedSignalContent",
						remoteContainerRuntime.clientId,
					); //                              51 outstanding; none tracked; one remote targeted
					sendSignals(49); //               100 outstanding; none tracked; one remote targeted
					processWithNoTargetSupport(100); // 0 outstanding; none tracked

					// Check that 'targeted signal' is ignored
					logger.assertMatchNone(
						[
							{
								eventName: "ContainerRuntime:SignalLatency",
								sent: 100,
								lost: 0,
								outOfOrder: 0,
								reconnectCount: 0,
							},
						],
						"SignalLatency telemetry should log correct amount of sent and lost signals",
						/* inlineDetailsProp = */ true,
					);

					sendSignals(1); //             	     1 outstanding including 1 tracked signals (#101); one targeted

					processWithNoTargetSupport(1); //    0 outstanding; none tracked

					// Check for logged SignalLatency event
					logger.assertMatch(
						[
							{
								eventName: "ContainerRuntime:SignalLatency",
								sent: 100,
								lost: 0,
								outOfOrder: 0,
								reconnectCount: 0,
							},
						],
						"SignalLatency telemetry should log correct amount of sent and lost signals",
						/* inlineDetailsProp = */ true,
					);
				});
			});
			describe("Validate runtime options", () => {
				it("Throws when op compression is on and op grouping is off", async () => {
					await assert.rejects(
						async () =>
							ContainerRuntime.loadRuntime2({
								context: getMockContext() as IContainerContext,
								registry: new FluidDataStoreRegistry([]),
								existing: false,
								runtimeOptions: {
									enableGroupedBatching: false,
									compressionOptions: {
										compressionAlgorithm: CompressionAlgorithms.lz4,
										minimumBatchSizeInBytes: 1,
									},
								},
								provideEntryPoint: mockProvideEntryPoint,
							}),
						(error: IErrorBase) => {
							return (
								error.errorType === ContainerErrorTypes.usageError &&
								error.message === "If compression is enabled, op grouping must be enabled too"
							);
						},
						"Container should throw when op compression is on and op grouping is off",
					);
				});

				it("Throws when createBlobPayloadPending is on and explicitSchemaControl is not enabled", async () => {
					await assert.rejects(
						async () =>
							ContainerRuntime.loadRuntime2({
								context: getMockContext() as IContainerContext,
								registry: new FluidDataStoreRegistry([]),
								existing: false,
								runtimeOptions: {
									createBlobPayloadPending: true,
									explicitSchemaControl: false,
								},
								oldestSupportedClient: "2.40.0",
								provideEntryPoint: mockProvideEntryPoint,
							}),
						(error: IErrorBase) => {
							return (
								error.errorType === ContainerErrorTypes.usageError &&
								error.message ===
									"explicitSchemaControl must be enabled to use createBlobPayloadPending"
							);
						},
						"Container should throw when createBlobPayloadPending is on and explicitSchemaControl is not enabled",
					);
				});
			});
		});

		describe("Default Configurations", () => {
			it("minVersionForCollab not provided", async () => {
				const logger = new MockLogger();
				await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});

				const expectedRuntimeOptions: IContainerRuntimeOptionsInternal = {
					summaryOptions: {},
					gcOptions: {},
					loadSequenceNumberVerification: "close",
					flushMode: FlushMode.TurnBased,
					compressionOptions: {
						minimumBatchSizeInBytes: 614400,
						compressionAlgorithm: CompressionAlgorithms.lz4,
					},
					maxBatchSizeInBytes: 716800,
					chunkSizeInBytes: 204800,
					enableRuntimeIdCompressor: undefined,
					enableGroupedBatching: true,
					explicitSchemaControl: true,
					stagingModeAutoFlushThreshold: 1000,
					disableSchemaUpgrade: false,
				};

				logger.assertMatchAny([
					{
						eventName: "ContainerRuntime:ContainerLoadStats",
						category: "generic",
						options: JSON.stringify(expectedRuntimeOptions),
						minVersionForCollab: defaultMinVersionForCollab,
					},
				]);
			});

			it("loads and advances a persisted historical 2.x prerelease", async () => {
				const metadata: IContainerRuntimeMetadata = {
					summaryFormatVersion: 1,
					documentSchema: {
						version: 1,
						refSeq: 0,
						info: { minVersionForCollab: "2.40.1-beta.1" },
						runtime: { explicitSchemaControl: true },
					},
				};
				const context = getMockContext({
					baseSnapshot: {
						trees: { ".channels": { trees: {}, blobs: {} } },
						blobs: { [metadataBlobName]: "metadata-id" },
					},
					mockStorage: {
						...defaultMockStorage,
						readBlob: async (id) => {
							assert.equal(id, "metadata-id");
							return stringToBuffer(JSON.stringify(metadata), "utf8");
						},
					},
				});

				const { runtime } = await ContainerRuntime.loadRuntime2({
					context: context as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: true,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});

				assert.equal(runtime.minVersionForCollab, "2.40.1");
			});

			// These are examples of minVersionForCollab inputs that are not valid.
			// minVersionForCollab should be at least 2.0.0 and less than or equal to
			// the current pkgVersion.
			const invalidVersions = [
				"1.99.0",
				"2.0.0-defaults",
				"2.116.1-beta.1",
				"100.0.0",
			] as const;
			for (const version of invalidVersions) {
				it(`throws when minVersionForCollab = ${version}`, async () => {
					const logger = new MockLogger();
					await assert.rejects(async () => {
						await ContainerRuntime.loadRuntime2({
							context: getMockContext({ logger }) as IContainerContext,
							registry: new FluidDataStoreRegistry([]),
							existing: false,
							runtimeOptions: {},
							provideEntryPoint: mockProvideEntryPoint,
							// @ts-expect-error Invalid compatibility versions are rejected by the public type and at runtime.
							minVersionForCollab: version,
						});
					});
				});
			}

			it("minVersionForCollab = 2.0.0 (explicit)", async () => {
				const minVersionForCollab = "2.0.0";
				const logger = new MockLogger();
				await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
					minVersionForCollab,
				});

				const expectedRuntimeOptions: IContainerRuntimeOptionsInternal = {
					summaryOptions: {},
					gcOptions: {},
					loadSequenceNumberVerification: "close",
					flushMode: FlushMode.TurnBased,
					compressionOptions: {
						minimumBatchSizeInBytes: 614400,
						compressionAlgorithm: CompressionAlgorithms.lz4,
					},
					maxBatchSizeInBytes: 716800,
					chunkSizeInBytes: 204800,
					enableRuntimeIdCompressor: undefined,
					enableGroupedBatching: true,
					explicitSchemaControl: true,
					stagingModeAutoFlushThreshold: 1000,
					disableSchemaUpgrade: false,
				};

				logger.assertMatchAny([
					{
						eventName: "ContainerRuntime:ContainerLoadStats",
						category: "generic",
						options: JSON.stringify(expectedRuntimeOptions),
						minVersionForCollab,
					},
				]);
			});

			it("minVersionForCollab = 2.20.0", async () => {
				const minVersionForCollab = "2.20.0";
				const logger = new MockLogger();
				await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					provideEntryPoint: mockProvideEntryPoint,
					minVersionForCollab,
				});

				const expectedRuntimeOptions: IContainerRuntimeOptionsInternal = {
					summaryOptions: {},
					gcOptions: {},
					loadSequenceNumberVerification: "close",
					flushMode: FlushMode.TurnBased,
					compressionOptions: {
						minimumBatchSizeInBytes: 614400,
						compressionAlgorithm: CompressionAlgorithms.lz4,
					},
					maxBatchSizeInBytes: 716800,
					chunkSizeInBytes: 204800,
					enableRuntimeIdCompressor: undefined,
					enableGroupedBatching: true,
					explicitSchemaControl: true,
					stagingModeAutoFlushThreshold: 1000,
					disableSchemaUpgrade: false,
				};

				logger.assertMatchAny([
					{
						eventName: "ContainerRuntime:ContainerLoadStats",
						category: "generic",
						options: JSON.stringify(expectedRuntimeOptions),
						minVersionForCollab,
					},
				]);
			});

			it("minVersionForCollab not provided, with manual configs", async () => {
				const logger = new MockLogger();
				await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						summaryOptions: { initialSummarizerDelayMs: 1 },
						gcOptions: { enableGCSweep: true },
						loadSequenceNumberVerification: "bypass",
						flushMode: FlushMode.Immediate,
						maxBatchSizeInBytes: 100,
						chunkSizeInBytes: 200,
						enableRuntimeIdCompressor: "on",
						enableGroupedBatching: false, // By turning off batching, we will also disable compression automatically
					},
					provideEntryPoint: mockProvideEntryPoint,
				});

				const expectedRuntimeOptions: IContainerRuntimeOptionsInternal = {
					summaryOptions: { initialSummarizerDelayMs: 1 },
					gcOptions: { enableGCSweep: true },
					loadSequenceNumberVerification: "bypass",
					flushMode: FlushMode.Immediate,
					compressionOptions: {
						minimumBatchSizeInBytes: Number.POSITIVE_INFINITY,
						compressionAlgorithm: CompressionAlgorithms.lz4,
					},
					maxBatchSizeInBytes: 100,
					chunkSizeInBytes: 200,
					enableRuntimeIdCompressor: "on",
					enableGroupedBatching: false,
					explicitSchemaControl: true,
					stagingModeAutoFlushThreshold: 1000,
					disableSchemaUpgrade: false,
				};

				logger.assertMatchAny([
					{
						eventName: "ContainerRuntime:ContainerLoadStats",
						category: "generic",
						options: JSON.stringify(expectedRuntimeOptions),
						minVersionForCollab: defaultMinVersionForCollab,
					},
				]);
			});

			for (const { desc, runtimeOptions } of [
				{ desc: "all options unspecified", runtimeOptions: {} },
				{
					// This case tests degenerate specification that is permissible
					// with exactOptionalPropertyTypes disabled. Even when enabled,
					// this should be tested in case callers violate exactness.
					// (use @ts-expect-error or `as` to ignore when needed)
					desc: "all options explicitly undefined",
					runtimeOptions: {
						summaryOptions: undefined,
						gcOptions: undefined,
						loadSequenceNumberVerification: undefined,
						flushMode: undefined,
						maxBatchSizeInBytes: undefined,
						chunkSizeInBytes: undefined,
						enableRuntimeIdCompressor: undefined,
						enableGroupedBatching: undefined,
						compressionOptions: undefined,
						explicitSchemaControl: undefined,
						disableSchemaUpgrade: undefined,
						createBlobPayloadPending: undefined,
					},
				},
			])
				it(desc, async () => {
					const logger = new MockLogger();
					await ContainerRuntime.loadRuntime2({
						context: getMockContext({ logger }) as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions,
						provideEntryPoint: mockProvideEntryPoint,
					});

					const expectedRuntimeOptions: IContainerRuntimeOptionsInternal = {
						summaryOptions: {},
						gcOptions: {},
						loadSequenceNumberVerification: "close",
						flushMode: FlushMode.TurnBased,
						compressionOptions: {
							minimumBatchSizeInBytes: 614400,
							compressionAlgorithm: CompressionAlgorithms.lz4,
						},
						maxBatchSizeInBytes: 716800,
						chunkSizeInBytes: 204800,
						enableRuntimeIdCompressor: undefined, // idCompressor is undefined, since that represents a logical state (off)
						enableGroupedBatching: true,
						explicitSchemaControl: true,
						stagingModeAutoFlushThreshold: 1000,
						disableSchemaUpgrade: false,
					};

					logger.assertMatchAny([
						{
							eventName: "ContainerRuntime:ContainerLoadStats",
							category: "generic",
							options: JSON.stringify(expectedRuntimeOptions),
							minVersionForCollab: defaultMinVersionForCollab,
						},
					]);
				});

			// Note: We may need to update `expectedRuntimeOptions` for this test
			// when we bump to certain versions.
			it("minVersionForCollab = cleanedPackageVersion", async () => {
				const minVersionForCollab = cleanedPackageVersion;
				const logger = new MockLogger();
				await ContainerRuntime.loadRuntime2({
					context: getMockContext({ logger }) as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
					minVersionForCollab,
				});

				const expectedRuntimeOptions: IContainerRuntimeOptionsInternal = {
					summaryOptions: {},
					gcOptions: {},
					loadSequenceNumberVerification: "close",
					flushMode: FlushMode.TurnBased,
					compressionOptions: {
						minimumBatchSizeInBytes: 614400,
						compressionAlgorithm: CompressionAlgorithms.lz4,
					},
					maxBatchSizeInBytes: 716800,
					chunkSizeInBytes: 204800,
					enableRuntimeIdCompressor: undefined,
					enableGroupedBatching: true,
					explicitSchemaControl: true,
					stagingModeAutoFlushThreshold: 1000,
					disableSchemaUpgrade: false,
				};

				logger.assertMatchAny([
					{
						eventName: "ContainerRuntime:ContainerLoadStats",
						category: "generic",
						options: JSON.stringify(expectedRuntimeOptions),
						minVersionForCollab,
					},
				]);
			});

			it("throws if createBlobPayloadPending is incompatible with oldestSupportedClient 2.0.0", async () => {
				await assert.rejects(
					async () =>
						ContainerRuntime.loadRuntime2({
							context: getMockContext() as IContainerContext,
							registry: new FluidDataStoreRegistry([]),
							existing: false,
							runtimeOptions: {
								createBlobPayloadPending: true,
								explicitSchemaControl: true,
							},
							provideEntryPoint: mockProvideEntryPoint,
							oldestSupportedClient: "2.0.0",
						}),
					(error: IErrorBase) =>
						error.errorType === ContainerErrorTypes.usageError &&
						error.message ===
							"Runtime option createBlobPayloadPending:true requires runtime version 2.40.0. Please update the compatibility version (currently 2.0.0) to 2.40.0 or later to proceed.",
				);
			});

			it("throws if the default minVersionForCollab is incompatible with runtimeOptions", async () => {
				const logger = new MockLogger();
				await assert.rejects(
					ContainerRuntime.loadRuntime2({
						context: getMockContext({ logger }) as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: { createBlobPayloadPending: true, explicitSchemaControl: true },
						provideEntryPoint: mockProvideEntryPoint,
					}),
					(error: IErrorBase) =>
						error.errorType === ContainerErrorTypes.usageError &&
						error.message ===
							"Runtime option createBlobPayloadPending:true requires runtime version 2.40.0. Please update the compatibility version (currently 2.0.0) to 2.40.0 or later to proceed.",
				);
			});
		});

		describe("Staging Mode", () => {
			let containerRuntime: ContainerRuntime_WithPrivates;

			beforeEach("init", async () => {
				const { runtime } = await ContainerRuntime.loadRuntime2({
					context: getMockContext() as IContainerContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				containerRuntime = runtime as unknown as ContainerRuntime_WithPrivates;
				submittedOps.length = 0; // reuse array defined higher in this file
			});

			afterEach("dispose", () => {
				containerRuntime.dispose();
				containerRuntime = undefined as unknown as ContainerRuntime_WithPrivates;
			});

			it("entering and exiting updates inStagingMode flag", () => {
				assert(
					containerRuntime.attachState === AttachState.Attached,
					"PRECONDITION: Expected Attached container",
				);
				const controls = containerRuntime.enterStagingMode();
				assert.equal(
					containerRuntime.inStagingMode,
					true,
					"Runtime should be in staging mode after entry",
				);

				controls.commitChanges();
				assert.equal(
					containerRuntime.inStagingMode,
					false,
					"Runtime should exit staging mode after commit",
				);

				// Enter / discard as a second exit-path
				containerRuntime.enterStagingMode().discardChanges();
				assert.equal(
					containerRuntime.inStagingMode,
					false,
					"Runtime should exit staging mode after discard",
				);
			});

			describe("inbound processing", () => {
				let deltaManager: IDeltaManagerFull;
				const isInactiveControlsError = (error: Error & IErrorBase): boolean =>
					error.errorType === ContainerErrorTypes.usageError &&
					error.message === "Not in staging mode";

				beforeEach(() => {
					const manager = containerRuntime.deltaManager;
					assert(
						isIDeltaManagerFull(manager),
						"Expected access to the inbound and outbound queues",
					);
					deltaManager = manager;
				});

				it("pauses and resumes idempotently without exiting staging mode", async () => {
					const controls = containerRuntime.enterStagingMode();
					const { inbound, inboundSignal, outbound } = deltaManager;
					// Keep the pause pending to simulate inbound processing that has not stopped yet.
					const processingStopped = new Deferred<void>();
					const pauseQueue = inbound.pause.bind(inbound);
					const pause = sandbox.stub(inbound, "pause").callsFake(async () => {
						await pauseQueue();
						return processingStopped.promise;
					});
					const resume = sandbox.spy(inbound, "resume");
					assert.equal(
						inbound.paused,
						false,
						"Entering staging mode should not pause inbound",
					);

					let pauseSettled = false;
					let repeatedPauseSettled = false;
					const paused = controls.pauseInbound().then(() => {
						pauseSettled = true;
					});
					assert.equal(inbound.paused, true, "Inbound should be paused immediately");
					const repeatedPause = controls.pauseInbound().then(() => {
						repeatedPauseSettled = true;
					});
					await clock.tickAsync(0);
					assert.equal(
						pauseSettled,
						false,
						"Pausing should wait for inbound processing to stop",
					);
					assert.equal(
						repeatedPauseSettled,
						false,
						"Repeated pauses should also wait for inbound processing to stop",
					);

					processingStopped.resolve();
					await Promise.all([paused, repeatedPause]);
					assert.equal(pause.callCount, 1, "Repeated calls should acquire only one pause");
					assert.equal(inboundSignal.paused, false, "Inbound signals should not be paused");
					assert.equal(outbound.paused, false, "Outbound processing should not be paused");

					controls.resumeInbound();
					controls.resumeInbound();
					assert.equal(inbound.paused, false, "Inbound should be resumed");
					assert.equal(resume.callCount, 1, "Repeated resumes should release only one pause");
					assert.equal(
						containerRuntime.inStagingMode,
						true,
						"Staging mode should remain active",
					);

					await controls.pauseInbound();
					controls.commitChanges();
					assert.equal(inbound.paused, false, "A subsequent pause should also be released");
					assert.equal(pause.callCount, 2);
					assert.equal(resume.callCount, 2);
				});

				for (const exitMethod of ["commitChanges", "discardChanges"] as const) {
					it(`${exitMethod} releases an outstanding pause before notifying exit listeners`, async () => {
						const channelCollection = stubChannelCollection(containerRuntime);
						const controls = containerRuntime.enterStagingMode();
						const { inbound } = deltaManager;
						const resume = sandbox.spy(inbound, "resume");
						const paused = controls.pauseInbound();
						submitDataStoreOp(
							containerRuntime,
							"1",
							genTestDataStoreMessage("staged-op"),
							"LOCAL_OP_METADATA",
						);
						const hasStagedChangesChanged = sandbox.spy((hasStagedChanges: boolean) => {
							if (!hasStagedChanges) {
								assert.equal(
									inbound.paused,
									false,
									"Inbound should resume before the staged-change exit event",
								);
							}
						});
						containerRuntime.on("hasStagedChangesChanged", hasStagedChangesChanged);
						channelCollection.notifyStagingMode.withArgs(false).callsFake(() => {
							assert.equal(
								inbound.paused,
								false,
								"Inbound should resume before data store exit notifications",
							);
						});
						containerRuntime.on("stagingModeChanged", ({ inStagingMode }) => {
							if (!inStagingMode) {
								assert.equal(
									inbound.paused,
									false,
									"Inbound should resume before the exit event",
								);
							}
						});

						controls[exitMethod]();
						assert(hasStagedChangesChanged.calledOnceWithExactly(false));
						await paused;
						assert.equal(
							inbound.paused,
							false,
							"Inbound should resume even before pause is awaited",
						);
						assert.equal(resume.callCount, 1);
					});

					for (const pauseThroughControls of [false, true]) {
						it(`${exitMethod} preserves an external pause with staging pause ${pauseThroughControls}`, async () => {
							const { inbound } = deltaManager;
							await inbound.pause();
							const controls = containerRuntime.enterStagingMode();
							if (pauseThroughControls) {
								await controls.pauseInbound();
							}

							controls[exitMethod]();
							assert.equal(inbound.paused, true, "The external pause should remain active");
							inbound.resume();
							assert.equal(inbound.paused, false, "No staging pause should remain");
						});
					}

					it(`${exitMethod} releases its pause when exiting throws`, async () => {
						const channelCollection = stubChannelCollection(containerRuntime);
						const controls = containerRuntime.enterStagingMode();
						const { inbound } = deltaManager;
						await controls.pauseInbound();
						channelCollection.notifyStagingMode
							.withArgs(false)
							.throws(new Error("Failed to exit staging mode"));

						assert.throws(() => controls[exitMethod](), /Failed to exit staging mode/);
						assert.equal(
							inbound.paused,
							false,
							"A failed exit should release the staging pause",
						);
					});

					it(`${exitMethod} releases its pause when the final flush throws`, async () => {
						const controls = containerRuntime.enterStagingMode();
						const { inbound } = deltaManager;
						await controls.pauseInbound();
						// Stub only after entering, since entering staging mode also flushes the Outbox.
						const { outbox } = containerRuntime as unknown as {
							outbox: { flush: () => void };
						};
						sandbox.stub(outbox, "flush").throws(new Error("Failed to flush"));

						assert.throws(() => controls[exitMethod](), /Failed to flush/);
						assert.equal(
							inbound.paused,
							false,
							"A failed final flush should release the staging pause",
						);
					});
				}

				for (const reenterStaging of [false, true]) {
					it(`rejects inactive pause controls with subsequent staging session ${reenterStaging}`, async () => {
						const controls = containerRuntime.enterStagingMode();
						controls.commitChanges();
						const currentControls = reenterStaging
							? containerRuntime.enterStagingMode()
							: undefined;
						await currentControls?.pauseInbound();

						await assert.rejects(controls.pauseInbound(), isInactiveControlsError);
						assert.throws(() => controls.resumeInbound(), isInactiveControlsError);
						assert.equal(
							deltaManager.inbound.paused,
							reenterStaging,
							"Inactive controls should not change the current pause state",
						);
						currentControls?.discardChanges();
					});
				}
			});

			it("entering staging mode twice not allowed", () => {
				const controls = containerRuntime.enterStagingMode();
				assert.throws(
					() => containerRuntime.enterStagingMode(),
					(error: Error & IErrorBase) =>
						error.errorType === ContainerErrorTypes.usageError &&
						error.message === "Already in staging mode",
					"Should not allow entering staging mode while already in staging mode",
				);
				controls.discardChanges();
				// Now we can enter staging mode again
				containerRuntime.enterStagingMode();
				assert.equal(
					containerRuntime.inStagingMode,
					true,
					"Runtime should be in staging mode after re-entry",
				);
			});

			it("can enter staging mode while attaching", async () => {
				const mockContext = getMockContext({
					attachState: AttachState.Attaching,
				}) as IContainerContext;
				const { runtime } = await ContainerRuntime.loadRuntime2({
					context: mockContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				containerRuntime = runtime as unknown as ContainerRuntime_WithPrivates;

				assert.doesNotThrow(
					() => containerRuntime.enterStagingMode(),
					"Should allow entering staging mode while Attaching",
				);
			});

			it("cannot enter staging mode while detached", async () => {
				const mockContext = getMockContext({
					attachState: AttachState.Detached,
				}) as IContainerContext;
				const { runtime } = await ContainerRuntime.loadRuntime2({
					context: mockContext,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {},
					provideEntryPoint: mockProvideEntryPoint,
				});
				containerRuntime = runtime as unknown as ContainerRuntime_WithPrivates;

				assert.throws(
					() => containerRuntime.enterStagingMode(),
					(error: Error & IErrorBase) =>
						error.errorType === ContainerErrorTypes.usageError &&
						error.message === "Cannot enter staging mode while Detached",
					"Should not allow entering staging mode while Detached",
				);
			});

			it("commitChanges submits staged ops", () => {
				const channelCollectionStub = stubChannelCollection(containerRuntime);

				// Won't be resubmitted when exiting staging mode
				submitDataStoreOp(containerRuntime, "1", genTestDataStoreMessage("pre-staging"));

				const controls = containerRuntime.enterStagingMode();
				assert(
					channelCollectionStub.notifyStagingMode.calledOnceWithExactly(true),
					"Expected notifyStagingMode to be called with true",
				);

				// Entering staging mode triggers a flush, so we should see the pre-staging op sent,
				// but not the staged op (even with flush)
				assert.equal(submittedOps.length, 1, "Pre-staging op expected to be submitted");

				const stagedOpContents = genTestDataStoreMessage("staged-op");
				submitDataStoreOp(containerRuntime, "2", stagedOpContents, "LOCAL_OP_METADATA");
				containerRuntime.flush();
				assert.equal(submittedOps.length, 1, "Only expected the 1 pre-staging op");

				// default options: { squash: false }
				controls.commitChanges();

				assert(
					channelCollectionStub.reSubmitContainerMessage.calledOnce,
					"Expected reSubmit to be called once. Prestaging op should not be resubmitted",
				);
				assert(
					channelCollectionStub.reSubmitContainerMessage.calledWithExactly(
						{
							type: ContainerMessageType.FluidDataStoreOp,
							contents: { address: "2", contents: stagedOpContents },
						},
						"LOCAL_OP_METADATA",
						/* squash: */ false, // False by default on commitChanges
					),
					"Unexpected args for reSubmit",
				);
				assert(
					channelCollectionStub.notifyStagingMode.getCall(1)?.calledWithExactly(false),
					"Expected notifyStagingMode to be called with false on the second call",
				);

				assert.equal(
					submittedOps.length,
					2,
					"Staged op should be resubmitted after commitChanges",
				);
				// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
				assert.equal(submittedOps[1].contents.address, "2", "Unexpected staged op address");
			});

			it("discardChanges drops staged ops", () => {
				const channelCollectionStub = stubChannelCollection(containerRuntime);

				// Won't be rolled back when exiting staging mode
				submitDataStoreOp(
					containerRuntime,
					"1",
					genTestDataStoreMessage("pre-staging"),
					"LOCAL_OP_METADATA",
				);

				const controls = containerRuntime.enterStagingMode();

				// Entering staging mode triggers a flush, so we should see the pre-staging op sent,
				// but not the staged op (even with flush)
				assert.equal(submittedOps.length, 1, "Pre-staging op expected to be submitted");

				const stagedOpContents = genTestDataStoreMessage("staged-op");
				submitDataStoreOp(containerRuntime, "2", stagedOpContents, "LOCAL_OP_METADATA");
				submitDataStoreOp(containerRuntime, "3", stagedOpContents, "LOCAL_OP_METADATA");
				containerRuntime.flush();
				assert.equal(submittedOps.length, 1, "No more ops expected while staged");

				controls.discardChanges();

				assert.deepEqual(
					channelCollectionStub.rollbackDataStoreOp.getCalls().map((call) => call.args),
					[
						// LIFO order for rolling back
						[{ address: "3", contents: stagedOpContents }, "LOCAL_OP_METADATA"],
						[{ address: "2", contents: stagedOpContents }, "LOCAL_OP_METADATA"],
						// Doesn't rollback the op from before staging mode
					],
					"Unexpected args for rollback",
				);
				assert(
					channelCollectionStub.notifyStagingMode.getCall(1)?.calledWithExactly(false),
					"Expected notifyStagingMode to be called with false on the second call",
				);

				assert.equal(
					submittedOps.length,
					1, // From before staging mode
					"Staged op should NOT be submitted after discardChanges",
				);
			});

			it("discardChanges resets isDirty state", () => {
				stubChannelCollection(containerRuntime);

				const controls = containerRuntime.enterStagingMode();

				submitDataStoreOp(
					containerRuntime,
					"1",
					genTestDataStoreMessage("staged-op"),
					"LOCAL_OP_METADATA",
				);
				submitDataStoreOp(
					containerRuntime,
					"2",
					genTestDataStoreMessage("staged-op"),
					"LOCAL_OP_METADATA",
				);
				assert.equal(containerRuntime.isDirty, true, "Runtime should be dirty (from Outbox)");
				containerRuntime.flush();
				assert.equal(containerRuntime.isDirty, true, "Runtime should be dirty (from PSM)");

				controls.discardChanges();

				assert.equal(containerRuntime.isDirty, false, "Runtime should not be dirty anymore");
			});

			it("hasStagedChanges reflects staged ops lifecycle, reset by discardChanges", () => {
				stubChannelCollection(containerRuntime);

				assert.equal(
					containerRuntime.hasStagedChanges,
					false,
					"Should not have staged changes before entering staging mode",
				);

				const controls = containerRuntime.enterStagingMode();
				assert.equal(
					containerRuntime.hasStagedChanges,
					false,
					"Should not have staged changes immediately after entering staging mode (no ops yet)",
				);

				submitDataStoreOp(
					containerRuntime,
					"1",
					genTestDataStoreMessage("staged-op"),
					"LOCAL_OP_METADATA",
				);
				assert.equal(
					containerRuntime.hasStagedChanges,
					true,
					"Should have staged changes immediately after submitting a staged op (from Outbox), before flush",
				);

				containerRuntime.flush();
				assert.equal(
					containerRuntime.hasStagedChanges,
					true,
					"Should still have staged changes after flushing a staged op (now from PendingStateManager)",
				);

				controls.discardChanges();

				assert.equal(
					containerRuntime.hasStagedChanges,
					false,
					"Should not have staged changes after discardChanges",
				);
			});

			it("hasStagedChanges reflects staged ops lifecycle, reset by commitChanges", () => {
				stubChannelCollection(containerRuntime);

				assert.equal(
					containerRuntime.hasStagedChanges,
					false,
					"Should not have staged changes before entering staging mode",
				);

				const controls = containerRuntime.enterStagingMode();

				submitDataStoreOp(
					containerRuntime,
					"1",
					genTestDataStoreMessage("staged-op"),
					"LOCAL_OP_METADATA",
				);
				containerRuntime.flush();
				assert.equal(
					containerRuntime.hasStagedChanges,
					true,
					"Should have staged changes after submitting and flushing a staged op",
				);

				controls.commitChanges();

				assert.equal(
					containerRuntime.hasStagedChanges,
					false,
					"Should not have staged changes after commitChanges",
				);
			});

			it("hasStagedChanges is true for a non-dirtyable op sitting in the Outbox while staging", () => {
				stubChannelCollection(containerRuntime);

				const controls = containerRuntime.enterStagingMode();

				// Submit an op that is NOT "dirtyable" (agentScheduler ops are excluded from dirty tracking
				// via isContainerMessageDirtyable). hasStagedChanges doesn't care about op type though -
				// unlike isDirty, it should become true as soon as anything is queued in the Outbox while staging.
				submitDataStoreOp(
					containerRuntime,
					agentSchedulerId,
					genTestDataStoreMessage("staged-op"),
					"LOCAL_OP_METADATA",
				);
				assert.equal(
					containerRuntime.hasStagedChanges,
					true,
					"Should have staged changes for a non-dirtyable op still sitting in the Outbox",
				);
				assert.equal(
					containerRuntime.isDirty,
					false,
					"Should NOT be dirty for a non-dirtyable op, unlike hasStagedChanges",
				);

				containerRuntime.flush();
				assert.equal(
					containerRuntime.hasStagedChanges,
					true,
					"Should still have staged changes after flushing the non-dirtyable op (now from PendingStateManager)",
				);

				controls.discardChanges();
				assert.equal(
					containerRuntime.hasStagedChanges,
					false,
					"Should not have staged changes after discardChanges",
				);
			});

			describe("stagingModeAutoFlushThreshold", () => {
				let runtimeWithThreshold: ContainerRuntime_WithPrivates;
				let mockContext: Partial<IContainerContext>;

				async function createRuntimeWithThreshold(
					threshold: number,
				): Promise<ContainerRuntime_WithPrivates> {
					mockContext = getMockContext() as IContainerContext;
					const { runtime } = await ContainerRuntime.loadRuntime2({
						context: mockContext as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: {
							stagingModeAutoFlushThreshold: threshold,
							// Disable grouped batching so each op is individually submitted to the wire,
							// making it easier to verify op counts.
							enableGroupedBatching: false,
						},
						provideEntryPoint: mockProvideEntryPoint,
					});
					return runtime as unknown as ContainerRuntime_WithPrivates;
				}

				afterEach(() => {
					runtimeWithThreshold?.dispose();
					runtimeWithThreshold = undefined as unknown as ContainerRuntime_WithPrivates;
				});

				it("ops accumulate under threshold during staging mode", async () => {
					runtimeWithThreshold = await createRuntimeWithThreshold(10);
					stubChannelCollection(runtimeWithThreshold);
					submittedOps.length = 0;

					const controls = runtimeWithThreshold.enterStagingMode();

					// Submit 5 ops across multiple turns — under the threshold of 10
					submitDataStoreOp(runtimeWithThreshold, "1", genTestDataStoreMessage("op1"));
					await Promise.resolve();
					submitDataStoreOp(runtimeWithThreshold, "2", genTestDataStoreMessage("op2"));
					await Promise.resolve();
					submitDataStoreOp(runtimeWithThreshold, "3", genTestDataStoreMessage("op3"));
					await Promise.resolve();
					submitDataStoreOp(runtimeWithThreshold, "4", genTestDataStoreMessage("op4"));
					await Promise.resolve();
					submitDataStoreOp(runtimeWithThreshold, "5", genTestDataStoreMessage("op5"));
					await Promise.resolve();

					assert.equal(
						submittedOps.length,
						0,
						"No ops should be submitted while under threshold in staging mode",
					);
					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).outbox.mainBatchMessageCount,
						5,
						"All 5 ops should be in the outbox",
					);

					controls.commitChanges();
					assert.equal(
						submittedOps.length,
						5,
						"All 5 ops should be submitted after commitChanges",
					);
				});

				it("ops flush when threshold is reached", async () => {
					const logger = new MockLogger();
					const threshold = 3;
					mockContext = getMockContext({ logger }) as IContainerContext;
					const { runtime } = await ContainerRuntime.loadRuntime2({
						context: mockContext as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: {
							stagingModeAutoFlushThreshold: threshold,
							enableGroupedBatching: false,
						},
						provideEntryPoint: mockProvideEntryPoint,
					});
					runtimeWithThreshold = runtime as unknown as ContainerRuntime_WithPrivates;
					stubChannelCollection(runtimeWithThreshold);
					submittedOps.length = 0;

					const controls = runtimeWithThreshold.enterStagingMode();

					// Submit 3 ops — exactly at the threshold
					submitDataStoreOp(runtimeWithThreshold, "1", genTestDataStoreMessage("op1"));
					submitDataStoreOp(runtimeWithThreshold, "2", genTestDataStoreMessage("op2"));
					assert.equal(submittedOps.length, 0, "Under threshold, no flush yet");
					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).outbox.mainBatchMessageCount,
						2,
						"2 ops in outbox",
					);

					submitDataStoreOp(runtimeWithThreshold, "3", genTestDataStoreMessage("op3"));
					// The 3rd op reaches the threshold, so scheduleFlush falls through to normal scheduling
					await Promise.resolve();

					// Ops are not submitted to the wire during staging mode, but the outbox should be
					// emptied (ops moved from outbox into PendingStateManager as a staged batch).
					assert.equal(
						submittedOps.length,
						0,
						"Ops should not be submitted to wire while in staging mode",
					);
					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).outbox.mainBatchMessageCount,
						0,
						"Outbox should be empty after threshold flush",
					);

					// Exit staging mode and verify perf event includes auto-flush count
					controls.commitChanges();
					logger.assertMatchAny([
						{
							eventName: "ContainerRuntime:ExitStagingMode_commit_end",
							category: "performance",
						},
					]);
				});

				it("incoming ops break the batch regardless of threshold", async () => {
					runtimeWithThreshold = await createRuntimeWithThreshold(Infinity);
					stubChannelCollection(runtimeWithThreshold);
					submittedOps.length = 0;

					runtimeWithThreshold.enterStagingMode();

					submitDataStoreOp(runtimeWithThreshold, "1", genTestDataStoreMessage("op1"));
					submitDataStoreOp(runtimeWithThreshold, "2", genTestDataStoreMessage("op2"));
					assert.equal(submittedOps.length, 0, "No ops submitted yet");
					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).outbox.mainBatchMessageCount,
						2,
						"2 ops in outbox",
					);

					// Simulate an incoming op — bumps lastSequenceNumber and emits "op"
					// The deltaManager "op" handler calls this.flush() directly,
					// which moves pending ops from outbox into PSM (as staged batches).
					const mockDeltaManager = mockContext.deltaManager as MockDeltaManager;
					++mockDeltaManager.lastSequenceNumber;
					mockDeltaManager.emit("op", {
						clientId: mockClientId,
						sequenceNumber: mockDeltaManager.lastSequenceNumber,
						clientSequenceNumber: 1,
						type: MessageType.ClientJoin,
						contents: "test content",
					});

					// Ops are not submitted to the wire during staging mode, but the incoming op
					// should have flushed the outbox into PendingStateManager as a staged batch.
					assert.equal(
						submittedOps.length,
						0,
						"Ops should not be submitted to wire while in staging mode",
					);
					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).outbox.mainBatchMessageCount,
						0,
						"Outbox should be empty after incoming op flush",
					);
				});

				it("exit staging mode flushes remaining ops", async () => {
					runtimeWithThreshold = await createRuntimeWithThreshold(Infinity);
					stubChannelCollection(runtimeWithThreshold);
					submittedOps.length = 0;

					const controls = runtimeWithThreshold.enterStagingMode();

					submitDataStoreOp(runtimeWithThreshold, "1", genTestDataStoreMessage("op1"));
					submitDataStoreOp(runtimeWithThreshold, "2", genTestDataStoreMessage("op2"));
					submitDataStoreOp(runtimeWithThreshold, "3", genTestDataStoreMessage("op3"));
					assert.equal(submittedOps.length, 0, "No ops submitted while staging");

					controls.commitChanges();

					assert(submittedOps.length > 0, "Ops should be submitted after commitChanges");
				});

				it("has no effect outside staging mode", async () => {
					runtimeWithThreshold = await createRuntimeWithThreshold(Infinity);
					stubChannelCollection(runtimeWithThreshold);
					submittedOps.length = 0;

					// Submit ops without entering staging mode
					submitDataStoreOp(runtimeWithThreshold, "1", genTestDataStoreMessage("op1"));

					// Normal turn-based flush should still happen
					await Promise.resolve();

					assert.equal(
						submittedOps.length,
						1,
						"Op should flush normally when not in staging mode",
					);
				});

				it("default threshold suppresses turn-based flushing during staging mode", async () => {
					// Create runtime WITHOUT explicit stagingModeAutoFlushThreshold — uses the default (1000)
					mockContext = getMockContext() as IContainerContext;
					const { runtime } = await ContainerRuntime.loadRuntime2({
						context: mockContext as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: {},
						provideEntryPoint: mockProvideEntryPoint,
					});
					runtimeWithThreshold = runtime as unknown as ContainerRuntime_WithPrivates;
					stubChannelCollection(runtimeWithThreshold);
					submittedOps.length = 0;

					const controls = runtimeWithThreshold.enterStagingMode();

					// Submit a few ops across turns — well under the default threshold
					submitDataStoreOp(runtimeWithThreshold, "1", genTestDataStoreMessage("op1"));
					await Promise.resolve();
					submitDataStoreOp(runtimeWithThreshold, "2", genTestDataStoreMessage("op2"));
					await Promise.resolve();

					assert.equal(
						submittedOps.length,
						0,
						"Default threshold should suppress turn-based flushing during staging mode",
					);
					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).outbox.mainBatchMessageCount,
						2,
						"Both ops should still be in the outbox (unflushed)",
					);

					controls.commitChanges();
				});

				it("discardChanges flushes outbox before rollback", async () => {
					runtimeWithThreshold = await createRuntimeWithThreshold(Infinity);
					const channelCollectionStub = stubChannelCollection(runtimeWithThreshold);
					submittedOps.length = 0;

					const controls = runtimeWithThreshold.enterStagingMode();

					submitDataStoreOp(
						runtimeWithThreshold,
						"1",
						genTestDataStoreMessage("op1"),
						"META1",
					);
					submitDataStoreOp(
						runtimeWithThreshold,
						"2",
						genTestDataStoreMessage("op2"),
						"META2",
					);
					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).outbox.mainBatchMessageCount,
						2,
						"2 ops in outbox before discard",
					);

					controls.discardChanges();

					// Outbox should have been drained before rollback
					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).outbox.mainBatchMessageCount,
						0,
						"Outbox should be empty after discard",
					);
					// Staged ops should be rolled back (LIFO order)
					assert.equal(
						channelCollectionStub.rollbackDataStoreOp.callCount,
						2,
						"Both ops should be rolled back",
					);
					// Nothing sent to wire
					assert.equal(
						submittedOps.length,
						0,
						"No ops should be submitted to wire after discard",
					);
				});

				it("config override takes precedence over runtime option", async () => {
					const configThreshold = 5;
					const runtimeOptionThreshold = 50;
					mockContext = getMockContext({
						settings: {
							"Fluid.ContainerRuntime.StagingModeAutoFlushThreshold": configThreshold,
						},
					}) as IContainerContext;
					const { runtime } = await ContainerRuntime.loadRuntime2({
						context: mockContext as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: {
							stagingModeAutoFlushThreshold: runtimeOptionThreshold,
							enableGroupedBatching: false,
						},
						provideEntryPoint: mockProvideEntryPoint,
					});
					runtimeWithThreshold = runtime as unknown as ContainerRuntime_WithPrivates;

					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).stagingModeAutoFlushThreshold,
						configThreshold,
						"Config override threshold (5) should win over runtime option (50)",
					);
				});

				it("runtime option takes precedence over default", async () => {
					const runtimeOptionThreshold = 5;
					runtimeWithThreshold = await createRuntimeWithThreshold(runtimeOptionThreshold);

					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).stagingModeAutoFlushThreshold,
						runtimeOptionThreshold,
						"Runtime option (5) should win over default (1000)",
					);
				});

				it("incoming non-runtime op breaks batch during staging mode", async () => {
					runtimeWithThreshold = await createRuntimeWithThreshold(Infinity);
					stubChannelCollection(runtimeWithThreshold);
					submittedOps.length = 0;

					runtimeWithThreshold.enterStagingMode();

					submitDataStoreOp(runtimeWithThreshold, "1", genTestDataStoreMessage("op1"));
					submitDataStoreOp(runtimeWithThreshold, "2", genTestDataStoreMessage("op2"));
					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).outbox.mainBatchMessageCount,
						2,
						"2 ops in outbox",
					);

					// Simulate an incoming non-runtime op (e.g. ClientJoin signal)
					// The deltaManager "op" handler calls this.flush() directly.
					const mockDeltaManager = mockContext.deltaManager as MockDeltaManager;
					++mockDeltaManager.lastSequenceNumber;
					mockDeltaManager.emit("op", {
						clientId: mockClientId,
						sequenceNumber: mockDeltaManager.lastSequenceNumber,
						clientSequenceNumber: 1,
						type: MessageType.ClientJoin,
						contents: "test content",
					});

					assert.equal(submittedOps.length, 0, "No ops sent to wire during staging mode");
					assert.equal(
						// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
						(runtimeWithThreshold as any).outbox.mainBatchMessageCount,
						0,
						"Outbox should be empty — non-runtime op should break the batch",
					);
				});

				it("IdAllocation + reconnect while in staging mode does not hit coherency check", async () => {
					// With JIT ID allocation, the ID alloc op is generated at flush time
					// (via generateIdAllocationOp callback), so it naturally gets the correct refSeq.
					// The "op" handler calls flush() directly, so the IdAllocation op still gets
					// flushed before new ops with different refSeqs are submitted.

					// Start disconnected so we can trigger IdAllocation on reconnect
					mockContext = getMockContext({ connected: false }) as IContainerContext;
					const mockDeltaManager = mockContext.deltaManager as MockDeltaManager;

					const { runtime } = await ContainerRuntime.loadRuntime2({
						context: mockContext as IContainerContext,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: {
							stagingModeAutoFlushThreshold: Infinity,
							enableRuntimeIdCompressor: "on",
						},
						provideEntryPoint: mockProvideEntryPoint,
					});
					runtimeWithThreshold = runtime as unknown as ContainerRuntime_WithPrivates;
					stubChannelCollection(runtimeWithThreshold);
					submittedOps.length = 0;

					runtimeWithThreshold.enterStagingMode();

					// Generate 1st compressed ID while disconnected — queues an IdAllocation op
					runtimeWithThreshold.idCompressor?.generateCompressedId();

					// Reconnect — replayPendingStates submits IdAllocation op + calls scheduleFlush()
					// scheduleFlush() returns early due to staging mode threshold suppression
					changeConnectionState(runtimeWithThreshold, true, mockClientId);

					// Simulate a remote op arriving (bumps refSeq)
					// The "op" handler calls this.flush() directly, draining the IdAllocation op
					++mockDeltaManager.lastSequenceNumber;
					mockDeltaManager.emit("op", {
						clientId: mockClientId,
						sequenceNumber: mockDeltaManager.lastSequenceNumber,
						clientSequenceNumber: 1,
						type: MessageType.ClientJoin,
						contents: "test content",
					});

					// Generate 2nd compressed ID — its IdAllocation op has a new refSeq
					const id2 = runtimeWithThreshold.idCompressor?.generateCompressedId();

					// This would throw outboxSequenceNumberCoherencyCheck if the first IdAllocation
					// op wasn't flushed before the refSeq changed.
					assert.doesNotThrow(
						() =>
							submitDataStoreOp(
								runtimeWithThreshold,
								"someDS",
								genTestDataStoreMessage({ id: id2 }),
							),
						"Should not throw coherency check — IdAllocation op should have been flushed by the 'op' handler",
					);
				});
			});

			it("enterStagingMode flushes any pending outbox contents as non-staged", async () => {
				const context = getMockContext() as IContainerContext;
				const { runtime: rawRuntime } = await ContainerRuntime.loadRuntime2({
					context,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableGroupedBatching: false,
					},
					provideEntryPoint: mockProvideEntryPoint,
				});
				const runtime = rawRuntime as unknown as ContainerRuntime_WithPrivates;
				stubChannelCollection(runtime);
				submittedOps.length = 0;

				// Submit ops before entering staging mode (not yet flushed — still in outbox)
				submitDataStoreOp(runtime, "1", genTestDataStoreMessage("pre1"));
				submitDataStoreOp(runtime, "2", genTestDataStoreMessage("pre2"));
				assert.equal(submittedOps.length, 0, "Ops not yet flushed");

				// Enter staging mode — should flush pre-staging ops as non-staged
				const controls = runtime.enterStagingMode();
				assert.equal(
					submittedOps.length,
					2,
					"Pre-staging ops should be flushed on enterStagingMode",
				);

				// Submit more ops while in staging mode
				submitDataStoreOp(runtime, "3", genTestDataStoreMessage("staged1"));
				runtime.flush();
				assert.equal(submittedOps.length, 2, "Staged ops should NOT be submitted to wire");

				controls.commitChanges();
				assert.equal(submittedOps.length, 3, "All ops should be submitted after commit");
				runtime.dispose();
			});

			it("reconnect breaks batch during staging mode", async () => {
				const context = getMockContext() as IContainerContext;
				const { runtime: rawRuntime } = await ContainerRuntime.loadRuntime2({
					context,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableGroupedBatching: false,
					},
					provideEntryPoint: mockProvideEntryPoint,
				});
				const runtime = rawRuntime as unknown as ContainerRuntime_WithPrivates;
				stubChannelCollection(runtime);
				submittedOps.length = 0;

				runtime.enterStagingMode();

				// Submit ops while connected (sitting in outbox under threshold)
				submitDataStoreOp(runtime, "1", genTestDataStoreMessage("op1"));
				submitDataStoreOp(runtime, "2", genTestDataStoreMessage("op2"));
				assert.equal(
					// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
					(runtime as any).outbox.mainBatchMessageCount,
					2,
					"2 ops in outbox before disconnect",
				);

				// Disconnect
				changeConnectionState(runtime, false, "disconnectedClientId");

				// Reconnect — triggers flush and replayPendingStates
				changeConnectionState(runtime, true, mockClientId);

				assert.equal(
					// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
					(runtime as any).outbox.mainBatchMessageCount,
					0,
					"Outbox should be drained after reconnect",
				);
				runtime.dispose();
			});

			it("reconnect resubmits pre-staged batches", async () => {
				const context = getMockContext() as IContainerContext;
				const { runtime: rawRuntime } = await ContainerRuntime.loadRuntime2({
					context,
					registry: new FluidDataStoreRegistry([]),
					existing: false,
					runtimeOptions: {
						enableGroupedBatching: false,
					},
					provideEntryPoint: mockProvideEntryPoint,
				});
				const runtime = rawRuntime as unknown as ContainerRuntime_WithPrivates;
				stubChannelCollection(runtime);
				submittedOps.length = 0;

				// Submit ops BEFORE entering staging mode
				submitDataStoreOp(runtime, "pre1", genTestDataStoreMessage("pre-staging-op"));
				await Promise.resolve();
				assert.equal(submittedOps.length, 1, "Pre-staging op should be submitted");

				// Enter staging mode and submit more ops
				const controls = runtime.enterStagingMode();
				submitDataStoreOp(
					runtime,
					"staged1",
					genTestDataStoreMessage("staged-op"),
					"STAGED_META",
				);
				runtime.flush();
				assert.equal(submittedOps.length, 1, "Staged op should not be submitted to wire");

				// Disconnect
				changeConnectionState(runtime, false, "disconnectedClientId");
				submittedOps.length = 0;

				// Reconnect — replayPendingStates resubmits all pending ops
				changeConnectionState(runtime, true, mockClientId);
				await Promise.resolve();

				// The pre-staging op should be resubmitted to the wire.
				// The staged op stays in PSM as staged (not sent to wire).
				assert(
					submittedOps.length > 0,
					"Pre-staging op should be resubmitted after reconnect",
				);
				const opsAfterReconnect = submittedOps.length;

				// Verify we can still commit the staged changes
				controls.commitChanges();
				assert(
					submittedOps.length > opsAfterReconnect,
					"Staged op should be submitted after commitChanges",
				);
				runtime.dispose();
			});

			describe("stagingModeChanged event", () => {
				it("emits with { inStagingMode: true } on enter, and inStagingMode is true when handler runs", () => {
					const events: StagingModeChangedEvent[] = [];
					const inStagingModeAtEventTime: boolean[] = [];

					containerRuntime.on("stagingModeChanged", (e) => {
						events.push(e);
						inStagingModeAtEventTime.push(containerRuntime.inStagingMode);
					});

					containerRuntime.enterStagingMode();

					assert.equal(events.length, 1, "Expected exactly one event on enter");
					assert.deepEqual(
						events[0],
						{ inStagingMode: true },
						"Event payload should be { inStagingMode: true }",
					);
					assert.equal(
						inStagingModeAtEventTime[0],
						true,
						"inStagingMode should be true when the enter event fires",
					);
				});

				it("emits with { inStagingMode: false, commit: true } on commitChanges, and inStagingMode is false when handler runs", () => {
					stubChannelCollection(containerRuntime);
					const events: StagingModeChangedEvent[] = [];
					const inStagingModeAtEventTime: boolean[] = [];

					containerRuntime.on("stagingModeChanged", (e) => {
						events.push(e);
						inStagingModeAtEventTime.push(containerRuntime.inStagingMode);
					});

					const controls = containerRuntime.enterStagingMode();
					controls.commitChanges();

					assert.equal(events.length, 2, "Expected enter + commit events");
					assert.deepEqual(
						events[1],
						{ inStagingMode: false, commit: true },
						"Commit event payload should be { inStagingMode: false, commit: true }",
					);
					assert.equal(
						inStagingModeAtEventTime[1],
						false,
						"inStagingMode should be false when the commit event fires",
					);
				});

				it("emits with { inStagingMode: false, commit: false } on discardChanges, and inStagingMode is false when handler runs", () => {
					stubChannelCollection(containerRuntime);
					const events: StagingModeChangedEvent[] = [];
					const inStagingModeAtEventTime: boolean[] = [];

					containerRuntime.on("stagingModeChanged", (e) => {
						events.push(e);
						inStagingModeAtEventTime.push(containerRuntime.inStagingMode);
					});

					const controls = containerRuntime.enterStagingMode();
					controls.discardChanges();

					assert.equal(events.length, 2, "Expected enter + discard events");
					assert.deepEqual(
						events[1],
						{ inStagingMode: false, commit: false },
						"Discard event payload should be { inStagingMode: false, commit: false }",
					);
					assert.equal(
						inStagingModeAtEventTime[1],
						false,
						"inStagingMode should be false when the discard event fires",
					);
				});

				it("does not fire when orderSequentially uses staging mode internally (EnableRollback=true)", async () => {
					// orderSequentially with EnableRollback calls enterStagingModeCore(silent=true)
					// internally. The stagingModeChanged event should NOT be emitted.
					const context = getMockContext({
						settings: { "Fluid.ContainerRuntime.EnableRollback": true },
					}) as IContainerContext;
					const { runtime: rawRuntime } = await ContainerRuntime.loadRuntime2({
						context,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: {},
						provideEntryPoint: mockProvideEntryPoint,
					});
					const runtime = rawRuntime as unknown as ContainerRuntime_WithPrivates;
					stubChannelCollection(runtime);
					submittedOps.length = 0;

					const events: StagingModeChangedEvent[] = [];
					runtime.on("stagingModeChanged", (e) => events.push(e));

					// internally enters staging mode then commits
					runtime.orderSequentially(() => {
						submitDataStoreOp(runtime, "1", genTestDataStoreMessage("op1"));
					});

					assert.equal(
						events.length,
						0,
						"stagingModeChanged should NOT fire for successful orderSequentially",
					);

					// internally enters staging mode then rolls back
					assert.throws(() =>
						runtime.orderSequentially(() => {
							throw new Error("test error");
						}),
					);

					assert.equal(
						events.length,
						0,
						"stagingModeChanged should NOT fire when orderSequentially rolls back",
					);

					runtime.dispose();
				});

				it("still fires for explicit enterStagingMode() when EnableRollback=true", async () => {
					// Sanity-check that the silent flag only suppresses orderSequentially's
					// internal usage — direct calls to enterStagingMode() still emit normally.
					const context = getMockContext({
						settings: { "Fluid.ContainerRuntime.EnableRollback": true },
					}) as IContainerContext;
					const { runtime: rawRuntime } = await ContainerRuntime.loadRuntime2({
						context,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: {},
						provideEntryPoint: mockProvideEntryPoint,
					});
					const runtime = rawRuntime as unknown as ContainerRuntime_WithPrivates;
					stubChannelCollection(runtime);
					submittedOps.length = 0;

					const events: StagingModeChangedEvent[] = [];
					runtime.on("stagingModeChanged", (e) => events.push(e));

					const controls = runtime.enterStagingMode();
					controls.commitChanges();

					assert.equal(
						events.length,
						2,
						"Expected enter + commit events for explicit staging",
					);
					assert.deepEqual(events[0], { inStagingMode: true }, "Enter event");
					assert.deepEqual(events[1], { inStagingMode: false, commit: true }, "Commit event");

					runtime.dispose();
				});

				it("throws UsageError when calling commitChanges on stale controls after discard", () => {
					stubChannelCollection(containerRuntime);
					const controls = containerRuntime.enterStagingMode();
					controls.discardChanges();

					assert.throws(
						() => controls.commitChanges(),
						(error: IErrorBase) =>
							error.errorType === ContainerErrorTypes.usageError &&
							error.message === "Not in staging mode",
						"Calling commitChanges on stale controls should throw UsageError",
					);
				});

				it("throws UsageError when calling discardChanges on old controls after re-entering staging mode", () => {
					stubChannelCollection(containerRuntime);
					const oldControls = containerRuntime.enterStagingMode();
					oldControls.discardChanges();

					// Enter staging mode again — new controls
					containerRuntime.enterStagingMode();

					assert.throws(
						() => oldControls.discardChanges(),
						(error: IErrorBase) =>
							error.errorType === ContainerErrorTypes.usageError &&
							error.message === "Not in staging mode",
						"Calling discardChanges on old controls should throw UsageError",
					);
				});
				it("does not emit exit event when container is disposed while in staging mode", () => {
					const events: StagingModeChangedEvent[] = [];
					containerRuntime.on("stagingModeChanged", (e) => events.push(e));

					containerRuntime.enterStagingMode();
					assert.equal(events.length, 1, "Expected enter event");

					containerRuntime.dispose();

					assert.equal(
						events.length,
						1,
						"No exit event should fire on dispose — only the original enter event",
					);
				});
			});

			describe("hasStagedChangesChanged event", () => {
				it("emits with true after submitting a staged op (before flush), and hasStagedChanges is true when handler runs", () => {
					stubChannelCollection(containerRuntime);
					const events: boolean[] = [];
					const hasStagedChangesAtEventTime: boolean[] = [];

					containerRuntime.on("hasStagedChangesChanged", (hasStagedChanges) => {
						events.push(hasStagedChanges);
						hasStagedChangesAtEventTime.push(containerRuntime.hasStagedChanges);
					});

					containerRuntime.enterStagingMode();
					assert.equal(
						events.length,
						0,
						"Entering staging mode alone (no ops) should not emit hasStagedChangesChanged",
					);

					submitDataStoreOp(
						containerRuntime,
						"1",
						genTestDataStoreMessage("staged-op"),
						"LOCAL_OP_METADATA",
					);

					assert.equal(
						events.length,
						1,
						"Expected exactly one event immediately after submitting (from Outbox), before flush",
					);
					assert.equal(events[0], true, "Event payload should be true");
					assert.equal(
						hasStagedChangesAtEventTime[0],
						true,
						"hasStagedChanges should be true when the event fires",
					);

					containerRuntime.flush();
					assert.equal(
						events.length,
						1,
						"Flushing should not emit again since hasStagedChanges was already true",
					);
				});

				it("emits with false after commitChanges", () => {
					stubChannelCollection(containerRuntime);
					const events: boolean[] = [];

					const controls = containerRuntime.enterStagingMode();
					submitDataStoreOp(
						containerRuntime,
						"1",
						genTestDataStoreMessage("staged-op"),
						"LOCAL_OP_METADATA",
					);
					containerRuntime.flush();

					containerRuntime.on("hasStagedChangesChanged", (hasStagedChanges) =>
						events.push(hasStagedChanges),
					);

					controls.commitChanges();

					assert.equal(events.length, 1, "Expected exactly one event after commitChanges");
					assert.equal(events[0], false, "Event payload should be false");
					assert.equal(
						containerRuntime.hasStagedChanges,
						false,
						"hasStagedChanges should be false after commitChanges",
					);
				});

				it("emits with false after discardChanges", () => {
					stubChannelCollection(containerRuntime);
					const events: boolean[] = [];

					const controls = containerRuntime.enterStagingMode();
					submitDataStoreOp(
						containerRuntime,
						"1",
						genTestDataStoreMessage("staged-op"),
						"LOCAL_OP_METADATA",
					);
					containerRuntime.flush();

					containerRuntime.on("hasStagedChangesChanged", (hasStagedChanges) =>
						events.push(hasStagedChanges),
					);

					controls.discardChanges();

					assert.equal(events.length, 1, "Expected exactly one event after discardChanges");
					assert.equal(events[0], false, "Event payload should be false");
					assert.equal(
						containerRuntime.hasStagedChanges,
						false,
						"hasStagedChanges should be false after discardChanges",
					);
				});

				it("does not emit again for a second staged op in the same staging session", () => {
					stubChannelCollection(containerRuntime);
					const events: boolean[] = [];
					containerRuntime.on("hasStagedChangesChanged", (hasStagedChanges) =>
						events.push(hasStagedChanges),
					);

					containerRuntime.enterStagingMode();

					submitDataStoreOp(
						containerRuntime,
						"1",
						genTestDataStoreMessage("staged-op-1"),
						"LOCAL_OP_METADATA",
					);
					containerRuntime.flush();
					assert.equal(events.length, 1, "Expected one event after the first staged op");

					submitDataStoreOp(
						containerRuntime,
						"2",
						genTestDataStoreMessage("staged-op-2"),
						"LOCAL_OP_METADATA",
					);
					containerRuntime.flush();
					assert.equal(
						events.length,
						1,
						"Should not emit again while hasStagedChanges stays true",
					);
				});

				it("fires during orderSequentially's internal staging mode usage (EnableRollback=true), unlike stagingModeChanged", async () => {
					// orderSequentially with EnableRollback calls enterStagingModeCore(silent=true) internally,
					// which suppresses stagingModeChanged. hasStagedChangesChanged is driven by
					// updateDocumentDirtyState/updateHasStagedChangesState instead, which are not gated by
					// the `silent` flag, so it CAN fire in this scenario.
					const context = getMockContext({
						settings: { "Fluid.ContainerRuntime.EnableRollback": true },
					}) as IContainerContext;
					const { runtime: rawRuntime } = await ContainerRuntime.loadRuntime2({
						context,
						registry: new FluidDataStoreRegistry([]),
						existing: false,
						runtimeOptions: {},
						provideEntryPoint: mockProvideEntryPoint,
					});
					const runtime = rawRuntime as unknown as ContainerRuntime_WithPrivates;
					stubChannelCollection(runtime);
					submittedOps.length = 0;

					const stagingModeChangedEvents: StagingModeChangedEvent[] = [];
					const hasStagedChangesChangedEvents: boolean[] = [];
					runtime.on("stagingModeChanged", (e) => stagingModeChangedEvents.push(e));
					runtime.on("hasStagedChangesChanged", (e) => hasStagedChangesChangedEvents.push(e));

					// internally enters staging mode then commits
					runtime.orderSequentially(() => {
						submitDataStoreOp(runtime, "1", genTestDataStoreMessage("op1"));
					});

					assert.equal(
						stagingModeChangedEvents.length,
						0,
						"stagingModeChanged should NOT fire for successful orderSequentially",
					);
					assert.deepEqual(
						hasStagedChangesChangedEvents,
						[true, false],
						"hasStagedChangesChanged SHOULD fire (true then false) since staged data genuinely existed transiently",
					);
					assert.equal(
						runtime.hasStagedChanges,
						false,
						"hasStagedChanges should be false once orderSequentially completes",
					);

					runtime.dispose();
				});

				it("never emits when entering and discarding staging mode with no ops submitted", () => {
					stubChannelCollection(containerRuntime);
					const events: boolean[] = [];
					containerRuntime.on("hasStagedChangesChanged", (hasStagedChanges) =>
						events.push(hasStagedChanges),
					);

					const controls = containerRuntime.enterStagingMode();
					controls.discardChanges();

					assert.equal(
						events.length,
						0,
						"hasStagedChangesChanged should never fire since no ops were ever staged",
					);
					assert.equal(
						containerRuntime.hasStagedChanges,
						false,
						"hasStagedChanges should remain false throughout",
					);
				});

				it("never emits when entering and committing staging mode with no ops submitted", () => {
					stubChannelCollection(containerRuntime);
					const events: boolean[] = [];
					containerRuntime.on("hasStagedChangesChanged", (hasStagedChanges) =>
						events.push(hasStagedChanges),
					);

					const controls = containerRuntime.enterStagingMode();
					controls.commitChanges();

					assert.equal(
						events.length,
						0,
						"hasStagedChangesChanged should never fire since no ops were ever staged",
					);
					assert.equal(
						containerRuntime.hasStagedChanges,
						false,
						"hasStagedChanges should remain false throughout",
					);
				});
			});
		});
	});
});
