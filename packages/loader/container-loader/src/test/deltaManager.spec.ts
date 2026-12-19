/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { EventEmitter } from "@fluid-internal/client-utils";
import {
	MockDocumentDeltaConnection,
	MockDocumentService,
} from "@fluid-private/test-loader-utils";
import { Deferred } from "@fluidframework/core-utils/internal";
import type { IClient } from "@fluidframework/driver-definitions";
import {
	DriverErrorTypes,
	type IDocumentDeltaStorageService,
	type IDocumentMessage,
	MessageType,
	type ISequencedDocumentMessage,
	type ISequencedDocumentSystemMessage,
	type IStream,
	type IStreamResult,
} from "@fluidframework/driver-definitions/internal";
import {
	createGenericNetworkError,
	streamFromMessages,
} from "@fluidframework/driver-utils/internal";
import {
	createChildLogger,
	isFluidError,
	MockLogger,
	type TelemetryLoggerExt,
} from "@fluidframework/telemetry-utils/internal";
import { type SinonFakeTimers, useFakeTimers } from "sinon";

import { CatchUpMonitor } from "../catchUpMonitor.js";
import { ConnectionManager } from "../connectionManager.js";
import type { IConnectionManagerFactoryArgs } from "../contracts.js";
import { DeltaManager } from "../deltaManager.js";
import { NoopHeuristic } from "../noopHeuristic.js";

describe("Loader", () => {
	describe("Container Loader", () => {
		describe("Delta Manager", () => {
			let clock: SinonFakeTimers;
			let deltaManager: DeltaManager<ConnectionManager>;
			let logger: TelemetryLoggerExt;
			let deltaConnection: MockDocumentDeltaConnection;
			let clientSeqNumber = 0;
			let emitter: EventEmitter;
			let seq: number;
			let expectedError: Error | undefined;
			const docId = "docId";
			const submitEvent = "test-submit";
			const expectedTimeout = 2000;
			const noopCountFrequency = 300;
			// Stash the real setTimeout because sinon fake timers will hijack it.
			const realSetTimeout = setTimeout;

			async function startDeltaManager(
				reconnectAllowed = true,
				dmLogger: TelemetryLoggerExt = logger,
				deltaStorageFactory?: () => IDocumentDeltaStorageService,
				sequenceState?: {
					checkpointSequenceNumber?: number;
					snapshotSequenceNumber?: number;
					lastProcessedSequenceNumber?: number | undefined;
					initialMessages?: ISequencedDocumentMessage[];
					connectBeforeAttach?: boolean;
					earlySocketMessages?: ISequencedDocumentMessage[];
					clientIds?: string[];
					beforeConnectionReturns?: () => Promise<void>;
				},
			): Promise<void> {
				const service = new MockDocumentService(deltaStorageFactory, () => {
					// Always create new connection, as reusing old closed connection
					// Forces DM into infinite reconnection loop.
					deltaConnection = new MockDocumentDeltaConnection(
						sequenceState?.clientIds?.shift() ?? "test",
						(messages) => emitter.emit(submitEvent, messages),
					);
					if (sequenceState !== undefined) {
						Object.defineProperty(deltaConnection, "checkpointSequenceNumber", {
							value: sequenceState.checkpointSequenceNumber ?? 5,
						});
					}
					deltaConnection.initialMessages = sequenceState?.initialMessages ?? [];
					return deltaConnection;
				});
				const beforeConnectionReturns = sequenceState?.beforeConnectionReturns;
				if (beforeConnectionReturns !== undefined) {
					const connectToDeltaStream = service.connectToDeltaStream.bind(service);
					service.connectToDeltaStream = async (connectingClient) => {
						const connection = await connectToDeltaStream(connectingClient);
						await beforeConnectionReturns();
						return connection;
					};
				}
				const client: Partial<IClient> = {
					mode: "write",
					details: { capabilities: { interactive: true } },
				};

				deltaManager = new DeltaManager<ConnectionManager>(
					() => service,
					dmLogger,
					() => false,
					(props: IConnectionManagerFactoryArgs) =>
						new ConnectionManager(
							() => service,
							() => false,
							() => false,
							client as IClient,
							reconnectAllowed,
							dmLogger,
							props,
						),
				);
				deltaManager.on("closed", (error: Error) => {
					expectedError = error;
				});

				const noopHeuristic = new NoopHeuristic(expectedTimeout, noopCountFrequency);

				noopHeuristic.on("wantsNoop", () => {
					deltaManager.submit(MessageType.NoOp);
					noopHeuristic.notifyMessageSent();
				});

				const connect = async (): Promise<void> =>
					new Promise((resolve) => {
						deltaManager.once("connect", resolve);
						deltaManager.once("closed", () => resolve());
						deltaManager.connect({ reason: { text: "test" } });
					});
				if (sequenceState?.connectBeforeAttach === true) {
					await connect();
					deltaConnection.emitOp(docId, sequenceState.earlySocketMessages ?? []);
				}
				await deltaManager.attachOpHandler(
					0,
					sequenceState?.snapshotSequenceNumber ?? 0,
					{
						process: (message) => noopHeuristic.notifyMessageProcessed(message),
						processSignal() {},
					},
					sequenceState?.connectBeforeAttach === true ? "all" : "none",
					sequenceState?.lastProcessedSequenceNumber,
				);
				if (sequenceState?.connectBeforeAttach !== true) {
					await connect();
				}
			}

			// function to yield control in the Javascript event loop.
			async function yieldEventLoop(): Promise<void> {
				await new Promise<void>((resolve) => {
					realSetTimeout(resolve, 0);
				});
			}

			function generateOp(
				type: MessageType = MessageType.Operation,
			): ISequencedDocumentMessage {
				return {
					clientId: "Some client ID",
					clientSequenceNumber: ++clientSeqNumber,
					minimumSequenceNumber: 0,
					sequenceNumber: seq++,
					type,
				} as unknown as ISequencedDocumentMessage;
			}

			function generateClientJoin(
				clientId: string,
				sequenceNumber: number,
			): ISequencedDocumentSystemMessage {
				return {
					sequenceNumber,
					minimumSequenceNumber: 0,
					clientSequenceNumber: 1,
					type: MessageType.ClientJoin,
					// API uses null
					// eslint-disable-next-line unicorn/no-null
					clientId: null,
					referenceSequenceNumber: 0,
					timestamp: 1000,
					contents: undefined,
					data: JSON.stringify({ clientId }),
				};
			}

			async function sendAndReceiveOps(count: number, type: MessageType): Promise<void> {
				for (let num = 0; num < count; ++num) {
					assert(!deltaConnection.disposed, "disposed");
					deltaManager.submit(type);
					deltaConnection.emitOp(docId, [
						{
							clientId: "test",
							clientSequenceNumber: ++clientSeqNumber,
							minimumSequenceNumber: 0,
							sequenceNumber: seq++,
							type,
						} as unknown as ISequencedDocumentMessage,
					]);
				}

				// Yield the event loop because the inbound op will be processed asynchronously.
				await yieldEventLoop();
			}

			async function emitSequentialOps(count: number): Promise<void> {
				for (let num = 0; num < count; ++num) {
					assert(!deltaConnection.disposed, "disposed");
					deltaConnection.emitOp(docId, [generateOp()]);
				}

				// Yield the event loop because the inbound op will be processed asynchronously.
				await yieldEventLoop();
			}

			async function tickClock(tickValue: number): Promise<void> {
				clock.tick(tickValue);

				// Yield the event loop because the outbound op will be processed asynchronously.
				await yieldEventLoop();
			}

			const flushPromises = async (): Promise<void> =>
				new Promise((resolve) => process.nextTick(resolve));

			before(() => {
				clock = useFakeTimers();
			});

			beforeEach(async () => {
				seq = 1;
				logger = createChildLogger({ namespace: "fluid:testDeltaManager" });
				emitter = new EventEmitter();

				clientSeqNumber = 0;
				expectedError = undefined;
			});

			afterEach(() => {
				clock.reset();
			});

			after(() => {
				clock.restore();
			});

			describe("Self-join sequence validation", () => {
				for (const source of ["initial", "socket"] as const) {
					for (const state of ["pending", "snapshot"] as const) {
						it(`logs a skipped ${source} self-join without closing when ${state} state initializes after connecting`, async () => {
							const mockLogger = new MockLogger();
							// Saved state existed before connecting, but the DeltaManager did not know
							// its sequence. A freshly fetched snapshot can instead postdate the join.
							const joinSequenceNumber = state === "pending" ? 6 : 14;
							const loadedSequenceNumber = state === "pending" ? 13 : 15;
							const messages = [generateClientJoin("test", joinSequenceNumber)];
							await startDeltaManager(true, mockLogger.toTelemetryLogger(), undefined, {
								connectBeforeAttach: true,
								lastProcessedSequenceNumber:
									state === "pending" ? loadedSequenceNumber : undefined,
								snapshotSequenceNumber: state === "snapshot" ? loadedSequenceNumber : 0,
								initialMessages: source === "initial" ? messages : [],
								earlySocketMessages: source === "socket" ? messages : [],
							});
							await yieldEventLoop();

							assert.strictEqual(expectedError, undefined);
							assert.strictEqual(deltaManager.disposed, false);
							mockLogger.assertMatchAny([
								{
									eventName: "SkippedSelfJoin",
									category: "generic",
									clientId: "test",
									selfJoinSequenceNumber: joinSequenceNumber,
									connectionSequenceBaseline: undefined,
									snapshotSequenceNumber: state === "snapshot" ? loadedSequenceNumber : 0,
									lastProcessedSequenceNumber: loadedSequenceNumber,
									lastQueuedSequenceNumber: loadedSequenceNumber,
								},
							]);
							deltaManager.dispose();
						});
					}
				}

				it("does not reconnect or queue initial signals after a stale initial self-join closes the manager", async () => {
					const events: string[] = [];
					await startDeltaManager(true, logger, undefined, {
						lastProcessedSequenceNumber: 13,
						initialMessages: [generateClientJoin("test", 6)],
						beforeConnectionReturns: async () => {
							deltaManager.on("closed", () => events.push("closed"));
							deltaManager.on("connect", () => events.push("connect"));
							await deltaManager.inboundSignal.pause();
						},
					});
					// Closure resolves startup before the rest of stream setup has unwound.
					await yieldEventLoop();

					assert(isFluidError(expectedError));
					assert.strictEqual(
						expectedError.errorType,
						DriverErrorTypes.fileOverwrittenInStorage,
					);
					assert.deepEqual(
						events,
						["closed"],
						"Stream setup must stop when validation closes it",
					);
					assert.strictEqual(deltaConnection.disposed, true);
					assert.strictEqual(deltaManager.inboundSignal.length, 0);
				});

				for (const data of ['{"clientId":42}', "42", '"test"']) {
					it(`does not match non-string or absent client IDs in overlapping join data '${data}'`, async () => {
						await startDeltaManager(true, logger, undefined, {
							lastProcessedSequenceNumber: 13,
						});
						deltaConnection.emitOp(docId, [
							{ ...generateClientJoin("test", 6), data },
							{ ...generateOp(), sequenceNumber: 14 },
						]);
						await yieldEventLoop();

						assert.strictEqual(expectedError, undefined);
						assert.strictEqual(deltaManager.disposed, false);
						assert.strictEqual(deltaManager.lastSequenceNumber, 14);
						deltaManager.dispose();
					});
				}

				for (const data of ["not-json", "null"]) {
					it(`closes on malformed live join data '${data}' without processing the following op`, async () => {
						await startDeltaManager(true, logger, undefined, {
							lastProcessedSequenceNumber: 13,
						});
						deltaConnection.emitOp(docId, [
							{ ...generateClientJoin("test", 6), data },
							{ ...generateOp(), sequenceNumber: 14 },
						]);

						assert(isFluidError(expectedError), "Parsing failure must reach the close event");
						assert.strictEqual(deltaManager.disposed, true);
						assert.strictEqual(deltaManager.lastSequenceNumber, 13);
						assert.strictEqual(deltaManager.inbound.length, 0);
					});

					for (const source of ["initial", "socket"] as const) {
						it(`closes on malformed ${source} join data '${data}' buffered before attach`, async () => {
							const messages = [
								{ ...generateClientJoin("test", 6), data },
								{ ...generateOp(), sequenceNumber: 14 },
							];
							// Pending-state loads do not await attachment. A rejected attachment
							// promise alone cannot notify the container that initialization failed.
							await startDeltaManager(true, logger, undefined, {
								connectBeforeAttach: true,
								lastProcessedSequenceNumber: 13,
								initialMessages: source === "initial" ? messages : [],
								earlySocketMessages: source === "socket" ? messages : [],
							});

							assert(
								isFluidError(expectedError),
								"Parsing failure must reach the close event",
							);
							assert.strictEqual(deltaManager.disposed, true);
							assert.strictEqual(deltaManager.lastSequenceNumber, 13);
							assert.strictEqual(deltaManager.inbound.length, 0);
						});
					}
				}

				/**
				 * Loads state at 13 and processes a storage batch before stream setup can finish.
				 * The batch must end with a new operation above 13 so processing provides the barrier.
				 */
				async function startStorageFirstConnection(
					messages: ISequencedDocumentMessage[],
					initialMessages: ISequencedDocumentMessage[] = [],
					clientIds: string[] = ["test"],
				): Promise<void> {
					const finalSequenceNumber = messages[messages.length - 1].sequenceNumber;
					const connectionStarted = new Deferred<void>();
					const storageProcessed = new Deferred<void>();
					let storageRead = false;
					await startDeltaManager(
						true,
						logger,
						() => ({
							fetchMessages: () => ({
								read: async (): Promise<IStreamResult<ISequencedDocumentMessage[]>> => {
									await connectionStarted.promise;
									if (storageRead) {
										return { done: true };
									}
									storageRead = true;
									return { done: false, value: messages };
								},
							}),
						}),
						{
							lastProcessedSequenceNumber: 13,
							initialMessages,
							clientIds,
							beforeConnectionReturns: async () => {
								// Sequence the batch through storage while stream setup is still
								// awaiting its connection. Do not let socket delivery win this race.
								deltaManager.on("op", (message) => {
									if (message.sequenceNumber === finalSequenceNumber) {
										storageProcessed.resolve();
									}
								});
								connectionStarted.resolve();
								await storageProcessed.promise;
							},
						},
					);
				}

				it("closes when the current connection's self-join predates pending state", async () => {
					await startDeltaManager(true, logger, undefined, {
						lastProcessedSequenceNumber: 13,
					});
					deltaConnection.emitOp(docId, [generateClientJoin("test", 6)]);

					assert(isFluidError(expectedError));
					assert.strictEqual(
						expectedError.errorType,
						DriverErrorTypes.fileOverwrittenInStorage,
					);
					assert.strictEqual(deltaManager.disposed, true);
					const telemetry = expectedError.getTelemetryProperties();
					assert.strictEqual(telemetry.canRetry, false);
					assert.strictEqual(telemetry.selfJoinSequenceNumber, 6);
					assert.strictEqual(telemetry.connectionSequenceBaseline, 13);
					assert.strictEqual(telemetry.clientId, "test");
					assert.strictEqual(telemetry.snapshotSequenceNumber, 0);
					assert.strictEqual(telemetry.lastProcessedSequenceNumber, 13);
					assert.strictEqual(telemetry.lastQueuedSequenceNumber, 13);
				});

				it("accepts a valid self-join and its duplicate after later operations", async () => {
					const mockLogger = new MockLogger();
					await startDeltaManager(true, mockLogger.toTelemetryLogger(), undefined, {
						lastProcessedSequenceNumber: 13,
					});
					const join = generateClientJoin("test", 14);
					deltaConnection.emitOp(docId, [join]);
					await yieldEventLoop();
					assert.strictEqual(deltaManager.lastSequenceNumber, 14);
					assert.strictEqual(expectedError, undefined);
					mockLogger.assertMatchNone([{ eventName: "SkippedSelfJoin" }]);

					deltaConnection.emitOp(docId, [{ ...generateOp(), sequenceNumber: 15 }]);
					await yieldEventLoop();
					deltaConnection.emitOp(docId, [join]);
					await yieldEventLoop();
					assert.strictEqual(deltaManager.lastSequenceNumber, 15);
					assert.strictEqual(expectedError, undefined);
					assert.strictEqual(deltaManager.disposed, false);
					mockLogger.assertMatchAny([
						{
							eventName: "SkippedSelfJoin",
							category: "generic",
							clientId: "test",
							selfJoinSequenceNumber: 14,
							connectionSequenceBaseline: 13,
							lastProcessedSequenceNumber: 15,
							lastQueuedSequenceNumber: 15,
						},
					]);
				});

				it("allows an older join for another client", async () => {
					const mockLogger = new MockLogger();
					await startDeltaManager(true, mockLogger.toTelemetryLogger(), undefined, {
						lastProcessedSequenceNumber: 13,
					});
					deltaConnection.emitOp(docId, [generateClientJoin("other", 6)]);
					assert.strictEqual(expectedError, undefined);
					assert.strictEqual(deltaManager.disposed, false);
					assert.strictEqual(deltaManager.lastSequenceNumber, 13);
					mockLogger.assertMatchNone([{ eventName: "SkippedSelfJoin" }]);
				});

				for (const source of ["initial", "socket"] as const) {
					for (const advanceBeyondJoin of [false, true]) {
						it(`accepts a storage-first self-join duplicated through ${source} messages (later ops: ${advanceBeyondJoin})`, async () => {
							const join = generateClientJoin("test", 14);
							const messages = advanceBeyondJoin
								? [join, { ...generateOp(), sequenceNumber: 15 }]
								: [join];
							const finalSequenceNumber = advanceBeyondJoin ? 15 : 14;
							await startStorageFirstConnection(messages, source === "initial" ? [join] : []);
							assert.strictEqual(deltaManager.lastSequenceNumber, finalSequenceNumber);
							if (source === "socket") {
								deltaConnection.emitOp(docId, [join]);
							}
							const overlapError = expectedError;
							assert.strictEqual(
								overlapError,
								undefined,
								"Valid storage overlap must not close",
							);
							assert.strictEqual(deltaManager.disposed, false);

							// Recognizing the valid duplicate must not allow an actually stale join.
							deltaConnection.emitOp(docId, [generateClientJoin("test", 6)]);
							assert(isFluidError(expectedError));
							assert.strictEqual(
								expectedError.errorType,
								DriverErrorTypes.fileOverwrittenInStorage,
							);
							assert.strictEqual(
								expectedError.getTelemetryProperties().connectionSequenceBaseline,
								13,
							);
						});
					}
				}

				it("does not use an overlapping storage join to lower the baseline", async () => {
					const join = generateClientJoin("test", 6);
					await startStorageFirstConnection(
						[join, { ...generateOp(), sequenceNumber: 14 }],
						[join],
					);
					assert(isFluidError(expectedError));
					assert.strictEqual(
						expectedError.errorType,
						DriverErrorTypes.fileOverwrittenInStorage,
					);
					assert.strictEqual(
						expectedError.getTelemetryProperties().connectionSequenceBaseline,
						13,
					);
				});

				for (const clientId of ["test", "other"]) {
					it(`captures a fresh baseline after storage-first delivery when reconnecting as '${clientId}'`, async () => {
						const join = generateClientJoin("test", 15);
						await startStorageFirstConnection(
							[generateClientJoin("other", 14), join, { ...generateOp(), sequenceNumber: 16 }],
							[],
							["test", clientId],
						);
						deltaConnection.emitOp(docId, [join]);
						assert.strictEqual(deltaManager.disposed, false);
						const reconnected = new Deferred<void>();
						deltaManager.once("connect", () => reconnected.resolve());
						deltaConnection.emitError({
							errorType: DriverErrorTypes.genericError,
							message: "Reconnect after storage-first join",
							canRetry: true,
						});
						await reconnected.promise;
						deltaConnection.emitOp(docId, [generateClientJoin(clientId, 15)]);
						assert(isFluidError(expectedError));
						assert.strictEqual(
							expectedError.errorType,
							DriverErrorTypes.fileOverwrittenInStorage,
						);
						assert.strictEqual(
							expectedError.getTelemetryProperties().connectionSequenceBaseline,
							16,
						);
					});
				}

				it("rejects a self-join exactly at the baseline in initial messages", async () => {
					await startDeltaManager(true, logger, undefined, {
						lastProcessedSequenceNumber: 13,
						initialMessages: [generateClientJoin("test", 13)],
					});
					assert(isFluidError(expectedError));
					assert.strictEqual(
						expectedError.errorType,
						DriverErrorTypes.fileOverwrittenInStorage,
					);
					assert.strictEqual(
						expectedError.getTelemetryProperties().connectionSequenceBaseline,
						13,
					);
				});

				it("captures an initialized baseline on reconnect after starting without one", async () => {
					await startDeltaManager(true, logger, undefined, {
						connectBeforeAttach: true,
						lastProcessedSequenceNumber: 13,
						clientIds: ["test", "new-client"],
					});
					const reconnected = new Deferred<void>();
					deltaManager.once("connect", () => reconnected.resolve());
					deltaConnection.emitError({
						errorType: DriverErrorTypes.genericError,
						message: "Reconnect after initialization",
						canRetry: true,
					});
					await reconnected.promise;
					deltaConnection.emitOp(docId, [generateClientJoin("new-client", 6)]);

					assert(isFluidError(expectedError));
					assert.strictEqual(
						expectedError.errorType,
						DriverErrorTypes.fileOverwrittenInStorage,
					);
					assert.strictEqual(
						expectedError.getTelemetryProperties().connectionSequenceBaseline,
						13,
					);
				});

				for (const clientId of ["new-client", "test"]) {
					it(`refreshes the baseline on reconnect with client ID '${clientId}'`, async () => {
						await startDeltaManager(true, logger, undefined, {
							lastProcessedSequenceNumber: 13,
							clientIds: ["test", clientId],
						});
						deltaConnection.emitOp(docId, [
							generateClientJoin("test", 14),
							{ ...generateOp(), sequenceNumber: 15 },
						]);
						await yieldEventLoop();
						const reconnectP = new Promise<void>((resolve) => {
							deltaManager.once("connect", () => resolve());
						});
						deltaConnection.emitError({
							errorType: DriverErrorTypes.genericError,
							message: "Reconnect for test",
							canRetry: true,
						});
						await reconnectP;
						deltaConnection.emitOp(docId, [generateClientJoin(clientId, 14)]);
						assert(isFluidError(expectedError));
						assert.strictEqual(
							expectedError.errorType,
							DriverErrorTypes.fileOverwrittenInStorage,
						);
						assert.strictEqual(
							expectedError.getTelemetryProperties().connectionSequenceBaseline,
							15,
						);
						assert.strictEqual(expectedError.getTelemetryProperties().clientId, clientId);
					});
				}
			});

			describe("Reconnect gaps", () => {
				afterEach(() => {
					deltaManager.dispose();
				});

				for (const phase of ["initial overlap", "required-only"] as const) {
					it(`rechecks the overlap when reconnect interrupts the ${phase} read`, async () => {
						seq = 6;
						const previous = generateOp();
						const missing = [generateOp(), generateOp()];
						const held = generateOp();
						const initialMessages: ISequencedDocumentMessage[] = [];
						const reads: [number, number | undefined][] = [];
						const pending = new Deferred<ISequencedDocumentMessage[]>();
						let pendingSignal: AbortSignal | undefined;
						const interruptFirst = phase === "initial overlap";
						await startDeltaManager(
							true,
							logger,
							() => ({
								fetchMessages(from, to, signal) {
									if (to === undefined) {
										return streamFromMessages(Promise.resolve([]));
									}
									reads.push([from, to]);
									assert(reads.length <= 3, "Unexpected repeated overlap probe");
									if (reads.length === (interruptFirst ? 1 : 2)) {
										pendingSignal = signal;
										return streamFromMessages(pending.promise);
									}
									const stored = [{ ...previous, clientId: "different" }, ...missing];
									return streamFromMessages(
										Promise.resolve(
											reads.length === 1
												? []
												: stored.filter((op) => op.sequenceNumber >= from),
										),
									);
								},
							}),
							{ initialMessages, lastProcessedSequenceNumber: 5 },
						);
						await yieldEventLoop();
						deltaConnection.emitOp(docId, [previous, held]);
						await yieldEventLoop();
						assert.deepEqual(
							reads,
							interruptFirst
								? [[6, 9]]
								: [
										[6, 9],
										[7, 9],
									],
						);
						initialMessages.push(generateOp());
						deltaConnection.emitError({
							errorType: DriverErrorTypes.genericError,
							message: "Reconnect with op 10",
							canRetry: true,
						});
						await yieldEventLoop();
						// The old request can still return EOF or a batch after cancellation.
						pending.resolve(interruptFirst ? [] : missing);
						await yieldEventLoop();
						assert.equal(deltaManager.lastSequenceNumber, 6);
						assert.equal(pendingSignal?.aborted, true);
						assert.deepEqual(reads.at(-1), [6, 9]);
						assert(isFluidError(expectedError));
						assert.equal(expectedError.errorType, DriverErrorTypes.fileOverwrittenInStorage);
					});
				}

				for (const scenario of [
					"overwritten overlap",
					"pruned overlap",
					"contiguous prefix in the reconnect batch",
					"reconnect during checkpoint backoff",
				]) {
					it(`checks the previous op across a reconnect gap: ${scenario}`, async () => {
						const initialMessages: ISequencedDocumentMessage[] = [];
						const stored: ISequencedDocumentMessage[] = [];
						const reads: [number, number | undefined][] = [];
						const duringBackoff = scenario === "reconnect during checkpoint backoff";
						seq = 6;
						const previous = generateOp();
						if (duringBackoff) {
							stored.push(previous);
						}
						await startDeltaManager(
							true,
							logger,
							() => ({
								fetchMessages(from, to) {
									reads.push([from, to]);
									assert(reads.length <= 3, "Unexpected repeated overlap probe");
									const available = stored.filter(
										(op) =>
											op.sequenceNumber >= from &&
											(to === undefined || op.sequenceNumber < to),
									);
									// Some drivers cannot return a batch that starts after the requested op.
									return streamFromMessages(
										Promise.resolve(available[0]?.sequenceNumber === from ? available : []),
									);
								},
							}),
							{
								initialMessages,
								lastProcessedSequenceNumber: 5,
								checkpointSequenceNumber: duringBackoff ? 7 : 5,
							},
						);
						await yieldEventLoop();
						if (duringBackoff) {
							await clock.tickAsync(0);
							assert.equal(deltaManager.lastSequenceNumber, 6);
							assert.equal(reads.length, 3);
							stored.pop();
						} else if (scenario === "contiguous prefix in the reconnect batch") {
							initialMessages.push(previous);
						} else {
							deltaConnection.emitOp(docId, [previous]);
							await yieldEventLoop();
						}
						reads.length = 0;
						if (scenario !== "pruned overlap") {
							stored.push({ ...previous, clientId: "different" });
						}
						stored.push(generateOp(), generateOp());
						initialMessages.push(generateOp());
						deltaConnection.emitError({
							errorType: DriverErrorTypes.genericError,
							message: "Reconnect with op 9",
							canRetry: true,
						});
						await yieldEventLoop();
						if (scenario === "pruned overlap") {
							assert.equal(expectedError, undefined);
							assert.equal(deltaManager.lastSequenceNumber, 9);
							assert.deepEqual(reads, [
								[6, 9],
								[7, 9],
							]);
						} else {
							assert(isFluidError(expectedError));
							assert.equal(expectedError.errorType, DriverErrorTypes.fileOverwrittenInStorage);
							assert.equal(deltaManager.lastSequenceNumber, 6);
							assert.equal(deltaManager.inbound.length, 0);
						}
					});
				}
			});

			describe("Read connection checkpoints", () => {
				async function connectBeforeSnapshot(
					checkpointSequenceNumber: number | undefined,
					storage?: IDocumentDeltaStorageService,
				): Promise<void> {
					deltaConnection = Object.assign(new MockDocumentDeltaConnection("test"), {
						checkpointSequenceNumber,
					});
					deltaConnection.mode = "read";
					const service = new MockDocumentService(
						storage === undefined ? undefined : () => storage,
						() => deltaConnection,
					);
					const client: IClient = {
						mode: "read",
						details: { capabilities: { interactive: true } },
						permission: [],
						user: { id: "test" },
						scopes: [],
					};
					deltaManager = new DeltaManager(
						() => service,
						logger,
						() => false,
						(props) =>
							new ConnectionManager(
								() => service,
								() => false,
								() => false,
								client,
								false,
								logger,
								props,
							),
					);
					const connected = new Promise<void>((resolve) => {
						deltaManager.once("connect", () => resolve());
					});
					deltaManager.connect({
						reason: { text: "test" },
						fetchOpsFromStorage: false,
					});
					await connected;
				}

				afterEach(() => {
					deltaManager.dispose();
				});

				for (const when of ["before", "after"] as const) {
					it(`checks the last cached op when a socket gap arrives ${when} prefetch`, async () => {
						seq = 6;
						const cached = generateOp();
						const stored = [{ ...cached, clientId: "different" }, generateOp(), generateOp()];
						const reads: [number, number | undefined][] = [];
						await connectBeforeSnapshot(5, {
							fetchMessages(from, to, _signal, cacheOnly) {
								if (cacheOnly === true) {
									return streamFromMessages(Promise.resolve([cached]));
								}
								reads.push([from, to]);
								const atEnd = when === "after" && reads.length === 1;
								return streamFromMessages(
									Promise.resolve(
										atEnd ? [] : stored.filter((op) => op.sequenceNumber >= from),
									),
								);
							},
						});
						let closeError: unknown;
						deltaManager.once("closed", (error) => {
							closeError = error;
						});
						if (when === "before") {
							deltaConnection.emitOp(docId, [generateOp()]);
						}
						await deltaManager.attachOpHandler(
							0,
							5,
							{ process() {}, processSignal() {} },
							"cached",
						);
						await yieldEventLoop();
						if (when === "after") {
							assert.deepEqual(reads, [[6, undefined]]);
							deltaConnection.emitOp(docId, [generateOp()]);
							await yieldEventLoop();
						}
						assert(isFluidError(closeError));
						assert.equal(closeError.errorType, DriverErrorTypes.fileOverwrittenInStorage);
						assert.equal(deltaManager.lastSequenceNumber, 6);
					});
				}

				it("bounds overlap reads at the socket op so later gaps can use the snapshot tail", async () => {
					const ops = Array.from({ length: 9 }, () => generateOp());
					let snapshot = ops.slice(0, 8);
					const applied: ISequencedDocumentMessage[] = [];
					const reads: [number, number | undefined][] = [];
					await connectBeforeSnapshot(0, {
						fetchMessages(from, to) {
							reads.push([from, to]);
							assert(reads.length <= 2, "The snapshot should cover both gaps");
							const end = to ?? Number.MAX_SAFE_INTEGER;
							const batch = snapshot.filter(
								(op) => op.sequenceNumber >= from && op.sequenceNumber < end,
							);
							snapshot = snapshot.filter((op) => op.sequenceNumber >= end);
							return streamFromMessages(Promise.resolve(batch));
						},
					});
					await deltaManager.attachOpHandler(0, 0, {
						process: (op) => applied.push(op),
						processSignal() {},
					});
					const held = { ...ops[3] };
					deltaConnection.emitOp(docId, [ops[0], held]);
					await yieldEventLoop();
					assert.deepEqual(reads, [[1, 4]]);
					assert.deepEqual(applied, ops.slice(0, 4));
					assert.equal(applied[3], held);
					deltaConnection.emitOp(docId, [ops[8]]);
					await yieldEventLoop();
					assert.deepEqual(reads, [
						[1, 4],
						[4, 9],
					]);
					assert.deepEqual(applied, ops);
				});

				for (const scenario of [
					"missing overlap",
					"overlap already received",
					"later parallel batch",
					"unknown range",
				]) {
					it(`retries only a missing optional overlap on driver exhaustion: ${scenario}`, async () => {
						const ops = Array.from({ length: 4 }, () => generateOp());
						const reads: [number, number | undefined][] = [];
						const failedFrom = scenario === "later parallel batch" ? 3 : 1;
						const failure = createGenericNetworkError(
							"Missing ops",
							{ canRetry: false },
							{
								driverVersion: "test",
								opsFetchFailure: "tooManyRetries",
								from: scenario === "unknown range" ? undefined : failedFrom,
							},
						);
						await connectBeforeSnapshot(0, {
							fetchMessages(from, to) {
								reads.push([from, to]);
								if (from === 2) {
									return streamFromMessages(Promise.resolve(ops.slice(1, 3)));
								}
								let sent = false;
								return {
									async read() {
										if (scenario === "overlap already received" && !sent) {
											sent = true;
											return { done: false, value: [ops[0]] };
										}
										throw failure;
									},
								};
							},
						});
						let closeError: unknown;
						deltaManager.once("closed", (error) => {
							closeError = error;
						});
						await deltaManager.attachOpHandler(0, 0, { process() {}, processSignal() {} });
						deltaConnection.emitOp(docId, [ops[0], ops[3]]);
						await yieldEventLoop();
						if (scenario === "missing overlap") {
							assert.equal(closeError, undefined);
							assert.deepEqual(reads, [
								[1, 4],
								[2, 4],
							]);
							assert.equal(deltaManager.lastSequenceNumber, 4);
						} else {
							assert.equal(closeError, failure);
							assert.deepEqual(reads, [[1, 4]]);
						}
					});
				}

				for (const phase of ["connecting to", "reading from"] as const) {
					it(`fetches only the remaining gap when live ops advance while ${phase} storage`, async () => {
						const ops = Array.from({ length: 6 }, () => generateOp());
						const reads: [number, number | undefined][] = [];
						const blocked = new Deferred<ISequencedDocumentMessage[]>();
						await connectBeforeSnapshot(0, {
							fetchMessages(from, to, signal) {
								reads.push([from, to]);
								assert(reads.length <= 4, "Repeated overlap probe for a pruned op");
								if (from === 3 && phase === "reading from" && reads.length === 2) {
									signal?.addEventListener("abort", () => blocked.resolve([]));
									return streamFromMessages(blocked.promise);
								}
								return streamFromMessages(Promise.resolve(from === 4 ? ops.slice(3, 5) : []));
							},
						});
						await deltaManager.attachOpHandler(0, 0, { process() {}, processSignal() {} });
						deltaConnection.emitOp(docId, [ops[0], ops[1], ops[5]]);
						if (phase === "reading from") {
							await yieldEventLoop();
						}
						deltaConnection.emitOp(docId, [ops[2]]);
						await yieldEventLoop();
						assert.deepEqual(
							reads,
							phase === "connecting to"
								? [
										[3, 6],
										[4, 6],
									]
								: [
										[2, 6],
										[3, 6],
										[3, 6],
										[4, 6],
									],
						);
						assert.equal(deltaManager.lastSequenceNumber, 6);
						assert.equal(deltaManager.disposed, false);
					});
				}

				it("reports lag once while the first checkpoint recovery read is still pending", async () => {
					const mockLogger = new MockLogger();
					logger = createChildLogger({ logger: mockLogger });
					const pending = new Deferred<ISequencedDocumentMessage[]>();
					let reads = 0;
					await connectBeforeSnapshot(1, {
						fetchMessages: () =>
							streamFromMessages(++reads === 1 ? Promise.resolve([]) : pending.promise),
					});
					await deltaManager.attachOpHandler(
						0,
						0,
						{ process() {}, processSignal() {} },
						"all",
					);
					const lagEventCount = (): number =>
						mockLogger.events.filter((e) => e.eventName.endsWith("CheckpointStorageLag"))
							.length;
					try {
						await clock.tickAsync(29_999);
						assert.equal(reads, 2);
						assert.equal(lagEventCount(), 0);
						await clock.tickAsync(1);
						assert.equal(lagEventCount(), 1);
						await clock.tickAsync(30_000);
						assert.equal(lagEventCount(), 1);
						assert.equal(deltaManager.disposed, false);
					} finally {
						pending.resolve([generateOp()]);
					}
					await yieldEventLoop();
					assert.equal(deltaManager.lastSequenceNumber, 1);
				});

				async function startStalledReader(): Promise<{
					calls: { from: number; to: number | undefined; at: number }[];
					signals: AbortSignal[];
					ops: ISequencedDocumentMessage[];
					showThrough: (last: number, first?: number) => void;
				}> {
					const ops = Array.from({ length: 9 }, () => generateOp());
					const calls: { from: number; to: number | undefined; at: number }[] = [];
					const signals: AbortSignal[] = [];
					let visible = 1;
					let firstAvailable = 1;
					let timerRan = false;
					setTimeout(() => {
						timerRan = true;
					}, 0);
					await connectBeforeSnapshot(6, {
						fetchMessages(from, to, signal) {
							calls.push({ from, to, at: clock.now });
							assert(signal !== undefined);
							signals.push(signal);
							// Fail promptly rather than letting a microtask loop starve the test runner.
							assert(calls.length <= 2 || timerRan, "A timer must run before retrying");
							assert(calls.length < 100, "Unexpected number of storage reads");
							return streamFromMessages(
								Promise.resolve(
									from < firstAvailable
										? []
										: ops.slice(
												from - 1,
												to === undefined ? visible : Math.min(visible, to - 1),
											),
								),
							);
						},
					});
					await deltaManager.attachOpHandler(
						0,
						0,
						{ process() {}, processSignal() {} },
						"all",
					);
					await yieldEventLoop();
					assert.deepEqual(
						calls.map(({ from, to }) => [from, to]),
						[
							[1, undefined],
							[1, undefined],
						],
						"The first checkpoint recovery read is immediate and open-ended",
					);
					return {
						calls,
						signals,
						ops,
						showThrough: (last, first = 1) => {
							visible = last;
							firstAvailable = first;
						},
					};
				}

				it("skips a pruned overlap on checkpoint retries until the queue advances", async () => {
					const { calls, showThrough } = await startStalledReader();
					showThrough(3, 2);
					await clock.tickAsync(0);
					assert.equal(deltaManager.lastSequenceNumber, 3);
					showThrough(9, 4);
					await clock.tickAsync(100);
					assert.equal(deltaManager.lastSequenceNumber, 9);
					assert.deepEqual(
						calls.map(({ from }) => from),
						[1, 1, 2, 3, 4],
					);
					assert(calls.every(({ to }) => to === undefined));
				});

				it("yields, backs off on overlap-only reads, and recovers a quiet tail after prolonged lag", async () => {
					const mockLogger = new MockLogger();
					logger = createChildLogger({ logger: mockLogger });
					const { calls, showThrough } = await startStalledReader();
					await clock.tickAsync(0);
					assert.equal(calls.length, 3);
					assert.equal(calls[2].at, calls[1].at);
					await clock.tickAsync(120_000);
					assert.equal(deltaManager.disposed, false);
					assert.equal(deltaManager.lastSequenceNumber, 1);
					const atCap = calls.filter(({ at }) => at > 40_000);
					assert.equal(atCap.length, 10);
					assert(atCap.slice(1).every(({ at }, i) => at - atCap[i].at === 8000));
					const lagEvents = mockLogger.events.filter((e) =>
						e.eventName.endsWith("CheckpointStorageLag"),
					);
					assert.equal(lagEvents.length, 1);
					assert.equal(lagEvents[0].category, "performance");
					showThrough(3);
					await clock.tickAsync(48_000);
					assert.equal(deltaManager.lastSequenceNumber, 3);
					assert.deepEqual(
						mockLogger.events
							.filter((e) => e.eventName.endsWith("CheckpointStorageLag"))
							.map((e) => e.lastQueuedSequenceNumber),
						[1, 3],
						"Only contiguous progress starts a new lag diagnostic episode",
					);
					showThrough(9);
					await clock.tickAsync(8000);
					assert.equal(deltaManager.lastSequenceNumber, 9);
					assert(calls.every(({ to }) => to === undefined));
				});

				it("prioritizes a newly held live op over a checkpoint retry", async () => {
					const { calls, ops, showThrough } = await startStalledReader();
					await clock.tickAsync(40_000);
					const count = calls.length;
					showThrough(7, 2);
					deltaConnection.emitOp(docId, [ops[7]]);
					await yieldEventLoop();
					assert.equal(deltaManager.lastSequenceNumber, 8);
					assert.deepEqual(
						calls.slice(count),
						[
							{ from: 1, to: 8, at: clock.now },
							{ from: 2, to: 8, at: clock.now },
						],
						"The bounded read must not require the already queued op at sequence 1",
					);
				});

				it("stops polling when disposed during checkpoint backoff", async () => {
					const { calls, signals } = await startStalledReader();
					await clock.tickAsync(20_000);
					const before = calls.length;
					deltaManager.dispose();
					assert.equal(clock.countTimers(), 0, "Dispose cancels both retry and lag timers");
					await clock.tickAsync(120_000);
					assert.equal(calls.length, before);
					assert.equal(clock.countTimers(), 0);
					assert(
						signals.every((signal) => !signal.aborted),
						"Completed reads must detach their abort listener",
					);
				});

				for (const snapshotSequenceNumber of [0, 10]) {
					it(`preserves the checkpoint when snapshot ${snapshotSequenceNumber} loads after connection`, async () => {
						const checkpointSequenceNumber = snapshotSequenceNumber + 2;
						await connectBeforeSnapshot(checkpointSequenceNumber);
						assert.equal(deltaManager.lastKnownSeqNumber, checkpointSequenceNumber);

						await deltaManager.attachOpHandler(0, snapshotSequenceNumber, {
							process() {},
							processSignal() {},
						});

						let caughtUp = false;
						const monitor = new CatchUpMonitor(deltaManager, () => {
							caughtUp = true;
						});
						try {
							monitor.start();
							assert.equal(caughtUp, false, "The snapshot is behind the checkpoint");
							assert.equal(deltaManager.lastKnownSeqNumber, checkpointSequenceNumber);
							assert.equal(deltaManager.lastSequenceNumber, snapshotSequenceNumber);

							seq = snapshotSequenceNumber + 1;
							deltaConnection.emitOp(docId, [generateOp()]);
							await deltaManager.inbound.waitTillProcessingDone();
							assert.equal(caughtUp, false, "The checkpoint has not been processed");
							assert.equal(deltaManager.lastSequenceNumber, snapshotSequenceNumber + 1);

							deltaConnection.emitOp(docId, [generateOp()]);
							await deltaManager.inbound.waitTillProcessingDone();
							assert.equal(caughtUp, true);
							assert.equal(deltaManager.lastSequenceNumber, checkpointSequenceNumber);
						} finally {
							monitor.dispose();
						}
					});
				}

				for (const checkpointSequenceNumber of [undefined, 0, 5]) {
					it(`uses the loaded state when the checkpoint is ${checkpointSequenceNumber}`, async () => {
						await connectBeforeSnapshot(checkpointSequenceNumber);
						await deltaManager.attachOpHandler(
							0,
							10,
							{ process() {}, processSignal() {} },
							"none",
							20,
						);

						assert.equal(deltaManager.initialSequenceNumber, 10);
						assert.equal(deltaManager.lastSequenceNumber, 20);
						assert.equal(deltaManager.lastKnownSeqNumber, 20);
					});
				}
			});

			describe("Update Minimum Sequence Number", () => {
				// helper function asserting that there is exactly one well-formed no-op
				function assertOneValidNoOp(messages: IDocumentMessage[]): void {
					assert.strictEqual(1, messages.length);
					assert.strictEqual(MessageType.NoOp, messages[0].type);
					assert.strictEqual(undefined, messages[0].contents);
				}

				it("Infinite frequency parameters disables periodic noops completely", async () => {
					const noopHeuristic = new NoopHeuristic(
						Number.POSITIVE_INFINITY,
						Number.POSITIVE_INFINITY,
					);

					noopHeuristic.on("wantsNoop", () => {
						assert.fail("Heuristic shouldn't request noops with Infinite thresholds");
					});

					for (let num = 0; num < 1000; ++num) {
						noopHeuristic.notifyMessageProcessed(generateOp());
					}

					await tickClock(1000 * 1000);
				});

				it("Infinite time frequency will not generate noops at time intervals", async () => {
					let counter = 0;
					const noopHeuristic = new NoopHeuristic(Number.POSITIVE_INFINITY, 100);
					noopHeuristic.on("wantsNoop", () => {
						counter++;
						noopHeuristic.notifyMessageSent();
					});
					for (let num = 0; num < 99; ++num) {
						noopHeuristic.notifyMessageProcessed(generateOp());
					}
					await tickClock(1000 * 1000);
					assert.equal(counter, 0, "No noops requested after 99 ops");
					noopHeuristic.notifyMessageProcessed(generateOp());
					await tickClock(1);
					assert.equal(counter, 1, "One noop should be requested");
				});

				it("Infinite op frequency will not generate noops at op intervals", async () => {
					let counter = 0;
					const noopHeuristic = new NoopHeuristic(100, Number.POSITIVE_INFINITY);
					noopHeuristic.on("wantsNoop", () => {
						counter++;
						noopHeuristic.notifyMessageSent();
					});
					for (let num = 0; num < 1000; ++num) {
						noopHeuristic.notifyMessageProcessed(generateOp());
					}
					assert.equal(counter, 0, "No noops requested after 99 ops");
					await tickClock(100);
					assert.equal(counter, 1, "One noop should be requested");
				});

				it("Disconnect clears the pending time interval noop timer", async () => {
					let counter = 0;
					const noopHeuristic = new NoopHeuristic(100, Number.POSITIVE_INFINITY);
					noopHeuristic.on("wantsNoop", () => {
						counter++;
						noopHeuristic.notifyMessageSent();
					});
					const timerCount = clock.countTimers();
					noopHeuristic.notifyMessageProcessed(generateOp());
					assert.equal(
						clock.countTimers(),
						timerCount + 1,
						"Processing an op starts the timer",
					);

					noopHeuristic.notifyDisconnect();
					assert.equal(clock.countTimers(), timerCount, "Disconnect clears the timer");
					await tickClock(100);
					assert.equal(counter, 0, "No noop requested after disconnect");

					noopHeuristic.notifyMessageProcessed(generateOp());
					await tickClock(100);
					assert.equal(counter, 1, "Next processed op restarts the timer");
				});

				it("1k op frequency will generate noop at op intervals", async () => {
					let counter = 0;
					const noopHeuristic = new NoopHeuristic(Number.POSITIVE_INFINITY, 1000);
					noopHeuristic.on("wantsNoop", () => {
						counter++;
						noopHeuristic.notifyMessageSent();
					});
					for (let num = 0; num < 1000; ++num) {
						noopHeuristic.notifyMessageProcessed(generateOp());
					}
					assert.equal(counter, 0, "No noops requested after 999 ops");
					await tickClock(1);
					assert.equal(counter, 1, "One noop should be requested");
				});

				it("Should update after op count threshold", async () => {
					let runCount = 0;
					await startDeltaManager();
					emitter.on(submitEvent, (messages: IDocumentMessage[]) => {
						assertOneValidNoOp(messages);
						runCount++;
					});

					await emitSequentialOps(noopCountFrequency - 1);
					await tickClock(expectedTimeout - 1);
					assert.strictEqual(runCount, 0);

					await emitSequentialOps(1);
					assert.strictEqual(runCount, 1);

					await emitSequentialOps(noopCountFrequency - 1);
					await tickClock(expectedTimeout - 1);
					assert.strictEqual(runCount, 1);
				});

				it("Should update after time threshold reached", async () => {
					let runCount = 0;

					await startDeltaManager();
					emitter.on(submitEvent, (messages: IDocumentMessage[]) => {
						assertOneValidNoOp(messages);
						runCount++;
					});

					await emitSequentialOps(noopCountFrequency - 1);
					await tickClock(expectedTimeout - 1);
					assert.strictEqual(runCount, 0);

					// should run after timeout
					await tickClock(1);
					assert.strictEqual(runCount, 1);

					// Now timeout again should not cause noop
					await tickClock(expectedTimeout);
					await emitSequentialOps(noopCountFrequency - 1);
					assert.strictEqual(runCount, 1);
				});

				it("Should not update when receiving just no-ops even after timeout", async () => {
					await startDeltaManager();
					emitter.on(submitEvent, (messages: IDocumentMessage[]) => {
						assertOneValidNoOp(messages);
						assert.fail("Should not send no-op.");
					});

					await emitSequentialOps(noopCountFrequency + 1);
					await tickClock(expectedTimeout);
				});

				it("Should not update if op submitted during timeout", async () => {
					const ignoreContent = "ignoreThisMessage";
					let canIgnore = true;
					await startDeltaManager();

					emitter.on(submitEvent, (messages: IDocumentMessage[]) => {
						// we can ignore our own op
						if (
							messages.length === 1 &&
							messages[0].type === MessageType.Operation &&
							messages[0].contents !== undefined &&
							JSON.parse(messages[0].contents as string) === ignoreContent &&
							canIgnore
						) {
							canIgnore = false;
							return;
						}
						assert.fail("Should not send no-op.");
					});

					await emitSequentialOps(1);
					await tickClock(expectedTimeout - 1);
					deltaManager.submit(MessageType.Operation, ignoreContent);
					await tickClock(1);

					// make extra sure
					await tickClock(expectedTimeout);
				});

				it("Should throw error with gap in client seq num", async () => {
					await startDeltaManager();

					deltaManager.inbound.on("error", (error: Error) => {
						expectedError = error;
					});

					await sendAndReceiveOps(1, MessageType.Operation);

					// send op with gap in clientSeqNum
					deltaConnection.emitOp(docId, [
						{
							clientId: "test",
							clientSequenceNumber: clientSeqNumber + 2,
							minimumSequenceNumber: 0,
							sequenceNumber: seq++,
							type: MessageType.Operation,
						} as unknown as ISequencedDocumentMessage,
					]);

					await yieldEventLoop();
					assert.strictEqual(expectedError?.message, "gap in client sequence number: 1");
				});

				it("Should pass with one noop sent, 0 received and one gap", async () => {
					await startDeltaManager();

					deltaManager.inbound.on("error", (error: Error) => {
						expectedError = error;
					});

					await sendAndReceiveOps(1, MessageType.Operation);

					// send 1 noop without receiving
					deltaManager.submit(MessageType.NoOp);

					// send op with gap in clientSeqNum
					deltaManager.submit(MessageType.Operation);
					deltaConnection.emitOp(docId, [
						{
							clientId: "test",
							clientSequenceNumber: clientSeqNumber + 2,
							minimumSequenceNumber: 0,
							sequenceNumber: seq,
							type: MessageType.Operation,
						} as unknown as ISequencedDocumentMessage,
					]);

					await yieldEventLoop();
					assert.strictEqual(
						deltaManager.lastMessage?.sequenceNumber,
						seq,
						"discrepancy in last processed seqNum",
					);
					assert.strictEqual(
						expectedError,
						undefined,
						`Error should not happen : ${expectedError}`,
					);
				});

				it("Should throw error with one noop sent and received, gap = 1", async () => {
					await startDeltaManager();

					deltaManager.inbound.on("error", (error: Error) => {
						expectedError = error;
					});

					await sendAndReceiveOps(1, MessageType.Operation);
					await sendAndReceiveOps(1, MessageType.NoOp);

					// send op with gap in clientSeqNum
					deltaConnection.emitOp(docId, [
						{
							clientId: "test",
							clientSequenceNumber: clientSeqNumber + 2,
							minimumSequenceNumber: 0,
							sequenceNumber: seq,
							type: MessageType.Operation,
						} as unknown as ISequencedDocumentMessage,
					]);

					await yieldEventLoop();
					assert.strictEqual(expectedError?.message, "gap in client sequence number: 1");
				});

				it("Should pass with 2 noop sent, 1 received, gap = 1", async () => {
					await startDeltaManager();
					deltaManager.inbound.on("error", (error: Error) => {
						expectedError = error;
					});

					await sendAndReceiveOps(1, MessageType.Operation);
					await sendAndReceiveOps(1, MessageType.NoOp);

					// send second noop, without receiving
					deltaManager.submit(MessageType.NoOp);

					// send op with gap in clientSeqNum
					deltaManager.submit(MessageType.Operation);
					deltaConnection.emitOp(docId, [
						{
							clientId: "test",
							clientSequenceNumber: clientSeqNumber + 2,
							minimumSequenceNumber: 0,
							sequenceNumber: seq,
							type: MessageType.Operation,
						} as unknown as ISequencedDocumentMessage,
					]);

					await yieldEventLoop();
					assert.strictEqual(
						deltaManager.lastMessage?.sequenceNumber,
						seq,
						"discrepancy in last processed seqNum",
					);
					assert.strictEqual(
						expectedError,
						undefined,
						`Error should not happen : ${expectedError}`,
					);
				});
			});

			describe("Readonly API", () => {
				it("Should override readonly", async () => {
					await startDeltaManager();

					// TS 5.1.6: Workaround 'TS2339: Property 'readonly' does not exist on type 'never'.'
					//
					//           After observing that 'forceReadonly' has been asserted to be both true and
					//           false, TypeScript coerces 'connectionManager' to 'never'.  Wrapping the
					//           assertion in lambda avoids this.
					const assertReadonlyIs = (expected: boolean): void => {
						assert.strictEqual(deltaManager.readOnlyInfo.readonly, expected);
					};

					assertReadonlyIs(false);

					deltaManager.connectionManager.forceReadonly(true);
					assertReadonlyIs(true);

					deltaManager.connectionManager.forceReadonly(false);
					assertReadonlyIs(false);
				});

				it("Should raise readonly event when container was not readonly", async () => {
					await startDeltaManager();
					let runCount = 0;

					deltaManager.on("readonly", (readonly: boolean) => {
						assert.strictEqual(readonly, true);
						runCount++;
					});

					deltaManager.connectionManager.forceReadonly(true);
					assert.strictEqual(runCount, 1);
				});

				it("Shouldn't raise readonly event when container was already readonly", async () => {
					await startDeltaManager(false /* startDeltaManager */);

					// Closing underlying connection makes container readonly
					deltaConnection.dispose();
					assert.strictEqual(deltaManager.readOnlyInfo.readonly, true);

					deltaManager.on("readonly", () => {
						assert.fail("Shouldn't be called");
					});

					deltaManager.connectionManager.forceReadonly(true);
				});
			});

			it("Closed abort reason should be passed fetch abort signal", async () => {
				const mockLogger = new MockLogger();
				await startDeltaManager(undefined, mockLogger.toTelemetryLogger(), () => ({
					fetchMessages: (
						_from: number,
						_to: number | undefined,
						abortSignal?: AbortSignal,
						_cachedOnly?: boolean,
					): IStream<ISequencedDocumentMessage[]> => {
						return {
							read: async (): Promise<IStreamResult<ISequencedDocumentMessage[]>> => {
								await new Promise<void>((resolve) => {
									// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
									abortSignal!.addEventListener("abort", () => {
										resolve();
									});
								});

								// eslint-disable-next-line @typescript-eslint/no-unsafe-argument
								throw new Error(abortSignal?.reason);
							},
						};
					},
				}));

				// Dispose will trigger abort
				deltaManager.dispose();
				await flushPromises();

				mockLogger.assertMatch([
					{
						eventName: "DeltaManager_GetDeltasAborted",
						reason: "DeltaManager is closed",
					},
					{
						eventName: "GetDeltas_Exception",
						error: "DeltaManager is closed",
					},
				]);
			});

			describe("Client Sequence Number Validation", () => {
				it("should throw error with repeated clientSequenceNumber", async () => {
					await startDeltaManager();

					deltaManager.on("closed", (error: Error) => {
						expectedError = error;
					});

					await sendAndReceiveOps(1, MessageType.Operation);

					// Send second op with the same clientSequenceNumber
					deltaConnection.emitOp(docId, [
						{
							clientId: "test",
							clientSequenceNumber: clientSeqNumber,
							minimumSequenceNumber: 0,
							sequenceNumber: seq++,
							type: MessageType.Operation,
							timestamp: 1001,
							referenceSequenceNumber: 0,
						} as unknown as ISequencedDocumentMessage,
					]);
					await yieldEventLoop();

					// Verify error was raised
					assert(expectedError !== undefined, "Expected error to be raised");
					assert.match(
						expectedError.message,
						/Found two messages with non-increasing clientSequenceNumber/,
					);
				});

				it("Should track different clients independently", async () => {
					await startDeltaManager();

					deltaManager.on("closed", (error: Error) => {
						expectedError = error;
					});

					// Send op from client1
					deltaConnection.emitOp(docId, [
						{
							clientId: "client1",
							clientSequenceNumber: 5,
							minimumSequenceNumber: 0,
							sequenceNumber: seq++,
							type: MessageType.Operation,
							timestamp: 1000,
							referenceSequenceNumber: 0,
						} as unknown as ISequencedDocumentMessage,
					]);
					await yieldEventLoop();

					// Send op from client2 with the same clientSequenceNumber (should be fine)
					deltaConnection.emitOp(docId, [
						{
							clientId: "client2",
							clientSequenceNumber: 10,
							minimumSequenceNumber: 0,
							sequenceNumber: seq++,
							type: MessageType.Operation,
							timestamp: 1001,
							referenceSequenceNumber: 0,
						} as unknown as ISequencedDocumentMessage,
					]);
					await yieldEventLoop();

					// Verify no error was raised
					assert(
						expectedError === undefined,
						`Did not expect error to be raised: ${expectedError}`,
					);
				});

				it("Should ignore validation for ops with null clientId", async () => {
					await startDeltaManager();

					deltaManager.on("closed", (error: Error) => {
						expectedError = error;
					});

					// Send op with null clientId (system message)
					deltaConnection.emitOp(docId, [
						{
							// eslint-disable-next-line unicorn/no-null
							clientId: null,
							clientSequenceNumber: 1,
							minimumSequenceNumber: 0,
							sequenceNumber: seq++,
							type: MessageType.NoOp,
							timestamp: 1000,
							referenceSequenceNumber: 0,
						} as unknown as ISequencedDocumentMessage,
					]);
					await yieldEventLoop();

					// Send another op with null clientId (should not validate)
					deltaConnection.emitOp(docId, [
						{
							// eslint-disable-next-line unicorn/no-null
							clientId: null,
							clientSequenceNumber: 1,
							minimumSequenceNumber: 0,
							sequenceNumber: seq++,
							type: MessageType.NoOp,
							timestamp: 1001,
							referenceSequenceNumber: 0,
						} as unknown as ISequencedDocumentMessage,
					]);
					await yieldEventLoop();

					// Verify no error was raised
					assert(
						expectedError === undefined,
						`Did not expect error to be raised: ${expectedError}`,
					);
				});
			});
		});
	});
});
