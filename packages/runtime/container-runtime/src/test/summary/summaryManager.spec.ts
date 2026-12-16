/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { TypedEventEmitter } from "@fluid-internal/client-utils";
import type { IDeltaManager } from "@fluidframework/container-definitions/internal";
import type {
	ISummarizerEvents,
	SummarizerStopReason,
} from "@fluidframework/container-runtime-definitions/internal";
import type { IFluidHandle, IFluidLoadable } from "@fluidframework/core-interfaces";
import { Deferred } from "@fluidframework/core-utils/internal";
import {
	type IDocumentMessage,
	MessageType,
	type ISequencedDocumentMessage,
} from "@fluidframework/driver-definitions/internal";
import { MockLogger } from "@fluidframework/telemetry-utils/internal";
import { MockDeltaManager } from "@fluidframework/test-runtime-utils/internal";
import sinon from "sinon";

import {
	type IConnectedEvents,
	type IConnectedState,
	type ISummarizer,
	type ISummarizerClientElection,
	type ISummarizerClientElectionEvents,
	type ISummarizerRuntime,
	type ISummaryManagerConfig,
	type ISummaryOpMessage,
	SummarizeHeuristicData,
	type Summarizer,
	SummaryCollection,
	SummaryManager,
	SummaryManagerState,
	neverCancelledSummaryToken,
	DefaultSummaryConfiguration,
	RunningSummarizer,
} from "../../summary/index.js";

class MockRuntime {
	constructor(
		public readonly deltaManager: IDeltaManager<ISequencedDocumentMessage, IDocumentMessage>,
	) {}
	public on(
		_event: "op",
		_listener: (op: ISequencedDocumentMessage, runtimeMessage?: boolean) => void,
	) {
		return this;
	}

	public off(
		_event: "op",
		_listener: (op: ISequencedDocumentMessage, runtimeMessage?: boolean) => void,
	) {
		return this;
	}
}

describe("Summary Manager", () => {
	let clock: sinon.SinonFakeTimers;
	before(() => {
		clock = sinon.useFakeTimers();
	});
	after(() => clock.restore());
	const flushPromises = async () => new Promise((resolve) => process.nextTick(resolve));
	const thisClientId = "this";
	const mockLogger = new MockLogger();
	const mockDeltaManager = new MockDeltaManager();
	const mockRuntime = new MockRuntime(mockDeltaManager);
	let summaryManager: SummaryManager;
	let runningSummarizer: RunningSummarizer;
	let testMinOpsForLastSummaryAttemptOverride: number | undefined;
	let testMaxAckWaitTimeOverride: number | undefined;
	// let runCount: number;
	const summarizerClientId = "test";

	// Fake objects
	const summaryCollection = new SummaryCollection(
		mockDeltaManager,
		mockLogger.toTelemetryLogger(),
	);
	const throttler = {
		delayMs: 0,
		numAttempts: 0,
		getDelay() {
			return this.delayMs;
		},
		maxDelayMs: 0,
		delayWindowMs: 0,
		delayFn: () => 0,
	};

	const summaryOp: ISummaryOpMessage = {
		clientId: "clientId",
		clientSequenceNumber: 5,
		minimumSequenceNumber: 5,
		referenceSequenceNumber: 5,
		sequenceNumber: 6,
		timestamp: 6,
		type: MessageType.Summarize,
		contents: {
			handle: "OpHandle",
			head: "head",
			message: "message",
			parents: ["parents"],
		},
	};

	class TestConnectedState
		extends TypedEventEmitter<IConnectedEvents>
		implements IConnectedState
	{
		public connected = false;
		public clientId: string | undefined;

		public connect() {
			this.connected = true;
			this.clientId = thisClientId;
			this.emit("connected", this.clientId);
		}

		public disconnect() {
			this.connected = false;
			this.emit("disconnected");
		}
	}

	class TestSummarizer extends TypedEventEmitter<ISummarizerEvents> implements ISummarizer {
		private notImplemented(): never {
			throw new Error("not implemented");
		}
		public onBehalfOf: string | undefined;
		public state: "notStarted" | "running" | "stopped" = "notStarted";
		public readonly stopDeferred = new Deferred<string | undefined>();
		public readonly runDeferred = new Deferred<void>();
		public testStopReason: string | undefined;

		constructor() {
			super();
		}
		public async setSummarizer(): Promise<Summarizer> {
			this.notImplemented();
		}
		public get cancelled() {
			// Approximation, as ideally it should become cancelled immediately after stop() call
			return this.state !== "running";
		}
		public close() {}
		public stop(reason?: string): void {
			this.testStopReason = reason;
			this.stopDeferred.resolve(reason);
		}
		public async run(onBehalfOf: string): Promise<SummarizerStopReason> {
			this.onBehalfOf = onBehalfOf;
			this.state = "running";
			runningSummarizer = await RunningSummarizer.start(
				mockLogger,
				summaryCollection.createWatcher(summarizerClientId),
				{
					...DefaultSummaryConfiguration,
					...{
						initialSummarizerDelayMs: 0,
					},
					...(testMinOpsForLastSummaryAttemptOverride === undefined
						? {}
						: { minOpsForLastSummaryAttempt: testMinOpsForLastSummaryAttemptOverride }),
					...(testMaxAckWaitTimeOverride === undefined
						? {}
						: { maxAckWaitTime: testMaxAckWaitTimeOverride }),
				},
				// submitSummaryCallback
				async (options) => {
					return {
						stage: "base",
						minimumSequenceNumber: 0,
						referenceSequenceNumber: 0,
						error: undefined,
					} as const;
				},
				async (options) => {},
				new SummarizeHeuristicData(0, { refSequenceNumber: 0, summaryTime: Date.now() }),
				summaryCollection,
				neverCancelledSummaryToken,
				// stopSummarizerCallback
				(reason) => {},
				mockRuntime as unknown as ISummarizerRuntime,
			);
			runningSummarizer.on("summarize", (...args) => {
				// Forward event
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument
				this.emit("summarize" as any, ...args);
			});
			await Promise.all([this.stopDeferred.promise, this.runDeferred.promise]);
			await runningSummarizer.waitStop(true);
			this.state = "stopped";
			return "summarizerClientDisconnected";
		}

		public readonly summarizeOnDemand: ISummarizer["summarizeOnDemand"] = () =>
			this.notImplemented();
		public readonly enqueueSummarize: ISummarizer["enqueueSummarize"] = () =>
			this.notImplemented();
		public get IFluidLoadable(): IFluidLoadable {
			return this.notImplemented();
		}
		public get handle(): IFluidHandle {
			return this.notImplemented();
		}
	}

	class TestSummarizerClientElection
		extends TypedEventEmitter<ISummarizerClientElectionEvents>
		implements ISummarizerClientElection
	{
		public electedClientId: string | undefined;
		public get electedParentId() {
			return this.electedClientId;
		}

		public electClient(clientId: string | undefined) {
			this.electedClientId = clientId;
			this.emit("electedSummarizerChanged");
		}
	}

	let clientElection: TestSummarizerClientElection;
	let connectedState: TestConnectedState;
	let summarizer: TestSummarizer;
	let requestCalls = 0;
	let requestDeferred = new Deferred<void>();

	/**
	 * Mocks the request Summarizer function by incrementing a call counter.
	 * The requestDeferred object must be resolved outside of this function
	 * by calling completeSummarizerRequest() before this function will complete.
	 * This is used to simulate delaying the request call for testing the
	 * SummaryManager state machine timings.
	 */
	const requestSummarizer = async (): Promise<ISummarizer> => {
		summarizer = new TestSummarizer();
		requestCalls++;
		requestDeferred = new Deferred();
		await requestDeferred.promise;
		return summarizer;
	};

	/**
	 * Completes the pending request Summarizer call.
	 */
	const completeSummarizerRequest = () => requestDeferred.resolve();

	function createSummaryManager({
		connected = false,
		...config
	}: Readonly<Partial<{ connected?: boolean } & ISummaryManagerConfig>> = {}) {
		connectedState = new TestConnectedState();
		if (connected) {
			connectedState.connect();
		}
		clientElection = new TestSummarizerClientElection();
		summaryManager = new SummaryManager(
			clientElection,
			connectedState,
			summaryCollection,
			mockLogger,
			requestSummarizer,
			throttler,
			config,
		);
		summaryManager.start();
	}

	function assertState(expectedState: SummaryManagerState, message: string) {
		assert.strictEqual(summaryManager.currentState, expectedState, message);
	}

	function assertRequests(count: number, message?: string) {
		const prefix = message === undefined ? "" : `${message} - `;
		assert.strictEqual(requestCalls, count, `${prefix}Unexpected request count`);
	}

	afterEach(() => {
		clientElection.removeAllListeners();
		summarizer?.removeAllListeners();
		connectedState.removeAllListeners();
		throttler.delayMs = 0;
		mockDeltaManager.lastSequenceNumber = 0;
		testMinOpsForLastSummaryAttemptOverride = undefined;
		testMaxAckWaitTimeOverride = undefined;
		if (summarizer !== undefined) {
			summarizer.testStopReason = undefined;
		}
		requestCalls = 0;
		clock.reset();

		// Make sure we don't accidentally reuse the same summary manager across tests
		summaryManager = undefined as unknown as SummaryManager;
	});

	it("Should become summarizer if connected, then elected; stop summarizer after disconnect", async () => {
		createSummaryManager({ opsToBypassInitialDelay: 0 });
		assertState(SummaryManagerState.Off, "should start off");
		connectedState.connect();
		await flushPromises();
		assertState(SummaryManagerState.Off, "connected but not yet elected");
		clientElection.electClient("other");
		await flushPromises();
		assertState(SummaryManagerState.Off, "connected but other client elected");
		clientElection.electClient(thisClientId);
		await flushPromises();
		assertState(SummaryManagerState.Running, "should request summarizer");
		assertRequests(1, "should have requested summarizer");
		completeSummarizerRequest();
		await flushPromises();
		assertState(SummaryManagerState.Running, "summarizer should be running");
		connectedState.disconnect();
		await flushPromises();
		assertState(SummaryManagerState.Stopping, "should be stopping after disconnect");
		summarizer.runDeferred.resolve();
		await flushPromises();
		assertState(SummaryManagerState.Off, "should be off after summarizer finishes running");
		assertRequests(1, "should not have requested summarizer again");
	});

	it("Should become summarizer if elected, then connected; stop summarizer after unelected", async () => {
		createSummaryManager({ opsToBypassInitialDelay: 0, initialDelayMs: 0 });
		assertState(SummaryManagerState.Off, "should start off");
		clientElection.electClient(thisClientId);
		await flushPromises();
		assertState(SummaryManagerState.Off, "elected but not yet connected");
		connectedState.connect();
		await flushPromises();
		assertState(SummaryManagerState.Running, "should request summarizer");
		assertRequests(1, "should have requested summarizer");
		completeSummarizerRequest();
		await flushPromises();
		assertState(SummaryManagerState.Running, "summarizer should be running");
		clientElection.electClient("other");
		await flushPromises();
		assertState(SummaryManagerState.Stopping, "should be stopping after other client elected");
		summarizer.runDeferred.resolve();
		await flushPromises();
		assertState(SummaryManagerState.Off, "should be off after summarizer finishes running");
		assertRequests(1, "should not have requested summarizer again");
	});

	it("Should restart if summarizer closes itself", async () => {
		createSummaryManager({ opsToBypassInitialDelay: 0 });
		assertState(SummaryManagerState.Off, "should start off");
		connectedState.connect();
		await flushPromises();
		assertState(SummaryManagerState.Off, "connected but not yet elected");
		clientElection.electClient(thisClientId);
		await flushPromises();
		assertState(SummaryManagerState.Running, "should request summarizer");
		assertRequests(1, "should have requested summarizer");
		completeSummarizerRequest();
		await flushPromises();
		assertState(SummaryManagerState.Running, "summarizer should be running");
		summarizer.stop(); // Simulate summarizer stopping itself
		summarizer.runDeferred.resolve();
		await flushPromises();
		assertState(SummaryManagerState.Running, "should restart itself");
		assertRequests(2, "should have requested a new summarizer");
		completeSummarizerRequest();
		await flushPromises();
		assertState(SummaryManagerState.Running, "should be running new summarizer");
	});

	describe("Start Summarizer Delay", () => {
		for (const delay of ["initial", "throttle"] as const) {
			it(`Should release the pending ${delay} delay when disposed`, async () => {
				throttler.delayMs = delay === "throttle" ? 3000 : 0;
				createSummaryManager({
					initialDelayMs: 2000,
					opsToBypassInitialDelay: delay === "throttle" ? 0 : 1000,
					connected: true,
				});
				const timerCount = clock.countTimers();
				const listenerCount = mockDeltaManager.listenerCount("op");
				clientElection.electClient(thisClientId);
				await flushPromises();
				assertState(SummaryManagerState.Starting, "should wait before creating a summarizer");
				assert.equal(clock.countTimers(), timerCount + 1, "should own a delay timer");
				assert.equal(
					mockDeltaManager.listenerCount("op"),
					listenerCount + 1,
					"should listen for ops during the delay",
				);

				summaryManager.dispose();
				summaryManager.dispose();
				assert.equal(clock.countTimers(), timerCount, "disposal should clear the delay timer");
				assert.equal(
					mockDeltaManager.listenerCount("op"),
					listenerCount,
					"disposal should remove the delay listener",
				);
				await flushPromises();
				assertState(SummaryManagerState.Off, "disposal should settle the pending start");
				assertRequests(0, "disposal should not create a summarizer");

				// eslint-disable-next-line require-atomic-updates -- This test controls all updates to the mock.
				mockDeltaManager.lastSequenceNumber = 1000;
				mockDeltaManager.emit("op", summaryOp);
				clock.tick(3000);
				await flushPromises();
				assertState(SummaryManagerState.Off, "should remain off after ops and the delay");
				assertRequests(0, "should not create a summarizer after disposal");
			});
		}

		it("Should wait for initial delay before first start", async () => {
			mockDeltaManager.lastSequenceNumber = 999; // 999 < 1000, so do not bypass
			createSummaryManager({
				initialDelayMs: 2000,
				opsToBypassInitialDelay: 1000,
				connected: true,
			});
			const timerCount = clock.countTimers();
			const listenerCount = mockDeltaManager.listenerCount("op");
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertState(SummaryManagerState.Starting, "should enter starting state immediately");
			clock.tick(1999);
			await flushPromises();
			assertRequests(0, "should not have requested summarizer yet");
			clock.tick(1);
			await flushPromises();
			assertRequests(1, "should request summarizer after initial delay");
			assert.equal(clock.countTimers(), timerCount, "delay expiry should release the timer");
			assert.equal(
				mockDeltaManager.listenerCount("op"),
				listenerCount,
				"delay expiry should remove the op listener",
			);
			completeSummarizerRequest();
			await flushPromises();
			assertState(SummaryManagerState.Running, "summarizer should be running");
		});

		it("Should bypass initial delay if enough ops have already passed", async () => {
			mockDeltaManager.lastSequenceNumber = 1000; // seq >= opsToBypass, so bypass
			createSummaryManager({
				initialDelayMs: 2000,
				opsToBypassInitialDelay: 1000,
				connected: true,
			});
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertState(SummaryManagerState.Running, "should enter starting state immediately");
			assertRequests(1, "should request summarizer immediately, bypassing initial delay");
			completeSummarizerRequest();
			await flushPromises();
			assertState(SummaryManagerState.Running, "summarizer should be running");
		});

		it("Should exit early if disposed (even if bypassing initial delay)", async () => {
			mockDeltaManager.lastSequenceNumber = 1000; // seq >= opsToBypass, so bypass
			createSummaryManager({
				initialDelayMs: 2000,
				opsToBypassInitialDelay: 1000,
				connected: true,
			});

			// Simulate disposing the summary manager in between (potential) initial delay and actually starting
			// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
			const summaryManager_delayBeforeCreatingSummarizer =
				// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
				(summaryManager as any).delayBeforeCreatingSummarizer.bind(summaryManager);
			// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
			(summaryManager as any).delayBeforeCreatingSummarizer = async (...args) => {
				// eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-assignment
				const result = await summaryManager_delayBeforeCreatingSummarizer(args);
				summaryManager.dispose();
				// eslint-disable-next-line @typescript-eslint/no-unsafe-return
				return result;
			};

			clientElection.electClient(thisClientId);
			await flushPromises(); // To get to the main continuation in startSummarization
			await flushPromises(); // To get to the finally continuation in startSummarization
			assertState(
				SummaryManagerState.Off,
				"should be off due to SummaryManager being disposed",
			);
			assertRequests(0, "should not request summarizer");
			await flushPromises();
			assertState(SummaryManagerState.Off, "summarizer should still be off");
		});

		// This test attempts to validate a case where summarizer client does not wait
		// initial delay if there are enough unsummarized ops.
		// The way it was implemented (and tested here) is that it only worked if given
		// client was selected to be a summarizer in the past, then got disconnected and later
		// again was elected a summarizer and at that moment we had enough ops to cut short wait.
		// If we want to cut short such wait, we should do it properly by listening for incoming ops
		// and cut wait short based on op count when a single op triggers overflow, i.e.
		// make it work in main scenario, not some corner case that does not matter.
		// Issue #7273 tracks making appropriate product and test change and re-enable the test.
		it("Should bypass initial delay if enough ops pass later", async () => {
			mockDeltaManager.lastSequenceNumber = 500;
			createSummaryManager({
				initialDelayMs: 2000,
				opsToBypassInitialDelay: 1000,
				connected: true,
			});
			const timerCount = clock.countTimers();
			const listenerCount = mockDeltaManager.listenerCount("op");
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertState(SummaryManagerState.Starting, "should enter starting state immediately");
			clock.tick(1999);
			await flushPromises();
			assertRequests(0, "should not have requested summarizer yet");
			// eslint-disable-next-line require-atomic-updates -- This test controls all updates to the mock.
			mockDeltaManager.lastSequenceNumber = 999; // seq < opsToBypass. No bypass.
			mockDeltaManager.emit("op", summaryOp);
			clientElection.electClient(thisClientId); // force trigger refresh
			await flushPromises();
			assertRequests(0, "still should not have requested summarizer yet");
			// TODO: Fix this violation and remove the disable
			// eslint-disable-next-line require-atomic-updates
			mockDeltaManager.lastSequenceNumber = 1000; // Bypass now
			mockDeltaManager.emit("op", summaryOp);
			clientElection.electClient(thisClientId); // force trigger refresh
			await flushPromises();
			assertRequests(1, "should request summarizer, bypassing initial delay");
			assert.equal(clock.countTimers(), timerCount, "op bypass should clear the delay timer");
			assert.equal(
				mockDeltaManager.listenerCount("op"),
				listenerCount,
				"op bypass should remove the delay listener",
			);
			completeSummarizerRequest();
			await flushPromises();
			assertState(SummaryManagerState.Running, "summarizer should be running");
		});

		it("Should bypass initial delay if enough ops pass and summarize if disconnected", async () => {
			mockDeltaManager.lastSequenceNumber = 1001; // seq > opsToBypass
			createSummaryManager({
				initialDelayMs: 0,
				opsToBypassInitialDelay: 1000,
				connected: true,
			});
			clientElection.electClient(thisClientId);
			connectedState.disconnect(); // To enforce stopReasonCanRunLastSummary == true.
			await flushPromises();
			mockDeltaManager.emit("op", summaryOp);
			await flushPromises();
			assertRequests(1, "should request summarizer and run the last summary.");
			completeSummarizerRequest();
			await flushPromises();
			assertState(SummaryManagerState.Running, "summarizer should be running");
		});

		it("Should create last summary when summarizer created without delay, then disconnected", async () => {
			throttler.delayMs = 0;
			createSummaryManager({
				opsToBypassInitialDelay: 0,
				connected: false,
			});
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertState(SummaryManagerState.Off, "not connected");
			mockDeltaManager.lastSequenceNumber = 10001;
			connectedState.connect();
			await flushPromises();
			assertState(SummaryManagerState.Running, "Summarizer should be starting");
			assertRequests(1, "Should begin without delay");
			completeSummarizerRequest();
			await flushPromises();
			assertState(SummaryManagerState.Running, "Should be running");
			connectedState.disconnect();
			await flushPromises();
			assertState(SummaryManagerState.Stopping, "Should be stopping");
		});

		it("Should honor pending stop requested before summarizer is created", async () => {
			testMinOpsForLastSummaryAttemptOverride = 0;
			testMaxAckWaitTimeOverride = 1;
			throttler.delayMs = 0;
			createSummaryManager({
				opsToBypassInitialDelay: 0,
				connected: true,
			});
			const summarizeEvents: { isLastSummary?: boolean }[] = [];
			summaryManager.on("summarize", (event) => {
				summarizeEvents.push(event as { isLastSummary?: boolean });
			});
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertState(SummaryManagerState.Running, "Summarizer should be starting");
			assertRequests(1, "Should request summarizer");

			// Request stop before createSummarizerFn resolves.
			connectedState.disconnect();
			await flushPromises();
			assertState(SummaryManagerState.Stopping, "Should be stopping after disconnect");

			completeSummarizerRequest();
			await flushPromises();
			assert.strictEqual(
				summarizer.testStopReason,
				"parentNotConnected",
				"Should replay parent stop reason to late-created summarizer",
			);

			summarizer.runDeferred.resolve();
			clock.tick(1);
			await flushPromises();
			assert(
				summarizeEvents.some((event) => event.isLastSummary === true),
				"Should emit summarize event with isLastSummary=true",
			);
		});

		it("Should stop and close a late-created summarizer after parent closure when bypassing initial delay", async () => {
			createSummaryManager({
				opsToBypassInitialDelay: 0,
				connected: true,
			});
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertRequests(1, "Should have a pending summarizer request");

			// Model a connected clone: run completes only once it receives a stop signal.
			const run = sinon.stub(summarizer, "run").callsFake(async () => {
				await summarizer.stopDeferred.promise;
				return "summarizerClientDisconnected";
			});
			const close = sinon.spy(summarizer, "close");
			try {
				connectedState.disconnect();
				assertState(SummaryManagerState.Stopping, "Should record the pending stop");

				completeSummarizerRequest();
				await flushPromises();
				sinon.assert.calledOnce(run);

				// Advancing past the manager's stop timeout must not leave the clone orphaned.
				clock.tick(2 * 60 * 1000);
				await flushPromises();
				assert.strictEqual(summarizer.testStopReason, "parentNotConnected");
				sinon.assert.calledOnce(close);
				assertState(SummaryManagerState.Off, "Should clean up the late-created summarizer");
			} finally {
				// Release the simulated clone even when the regression assertion fails.
				summarizer.stopDeferred.resolve("parentNotConnected");
				await flushPromises();
				run.restore();
				close.restore();
			}
		});

		it("Should stop and close a late-created summarizer after parent closure then disposal when bypassing initial delay", async () => {
			createSummaryManager({
				opsToBypassInitialDelay: 0,
				connected: true,
			});
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertRequests(1, "Should have a pending summarizer request");

			// Model a connected clone: run completes only once it receives a stop signal.
			const run = sinon.stub(summarizer, "run").callsFake(async () => {
				await summarizer.stopDeferred.promise;
				return "summarizerClientDisconnected";
			});
			const close = sinon.spy(summarizer, "close");
			try {
				connectedState.disconnect();
				assertState(SummaryManagerState.Stopping, "Should record the pending stop");
				summaryManager.dispose();

				completeSummarizerRequest();
				await flushPromises();
				sinon.assert.calledOnce(run);

				// Advancing past the manager's stop timeout must not leave the clone orphaned.
				clock.tick(2 * 60 * 1000);
				await flushPromises();
				assert.strictEqual(summarizer.testStopReason, "parentNotConnected");
				sinon.assert.calledOnce(close);
				assertState(SummaryManagerState.Off, "Should clean up the late-created summarizer");
			} finally {
				// Release the simulated clone even when the regression assertion fails.
				summarizer.stopDeferred.resolve("parentNotConnected");
				await flushPromises();
				run.restore();
				close.restore();
			}
		});

		it("Should stop and close a late-created summarizer after parent disposal when bypassing initial delay", async () => {
			createSummaryManager({
				opsToBypassInitialDelay: 0,
				connected: true,
			});
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertRequests(1, "Should have a pending summarizer request");

			// Model a connected clone: run completes only once it receives a stop signal.
			const run = sinon.stub(summarizer, "run").callsFake(async () => {
				await summarizer.stopDeferred.promise;
				return "summarizerClientDisconnected";
			});
			const close = sinon.spy(summarizer, "close");
			try {
				summaryManager.dispose();

				completeSummarizerRequest();
				await flushPromises();
				sinon.assert.calledOnce(run);

				// Advancing past the manager's stop timeout must not leave the clone orphaned.
				clock.tick(2 * 60 * 1000);
				await flushPromises();
				assert.strictEqual(summarizer.testStopReason, "parentNotConnected");
				sinon.assert.calledOnce(close);
				assertState(SummaryManagerState.Off, "Should clean up the late-created summarizer");
			} finally {
				// Release the simulated clone even when the regression assertion fails.
				summarizer.stopDeferred.resolve("parentNotConnected");
				await flushPromises();
				run.restore();
				close.restore();
			}
		});

		it("Should wait for throttler delay before starting summarizer", async () => {
			throttler.delayMs = 100;
			createSummaryManager({
				opsToBypassInitialDelay: 0,
				connected: true,
			});
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertState(SummaryManagerState.Starting, "should enter starting state immediately");
			clock.tick(99);
			await flushPromises();
			assertRequests(0, "should not have requested summarizer yet");
			clock.tick(1);
			await flushPromises();
			assertRequests(1, "should request summarizer after throttler delay");
			completeSummarizerRequest();
			await flushPromises();
			assertState(SummaryManagerState.Running, "summarizer should be running");
		});

		it("Should wait for longer delay (initial) before starting summarizer", async () => {
			throttler.delayMs = 100;
			createSummaryManager({
				initialDelayMs: 2000,
				opsToBypassInitialDelay: 1000,
				connected: true,
			});
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertState(SummaryManagerState.Starting, "should enter starting state immediately");
			clock.tick(1999);
			await flushPromises();
			assertRequests(0, "should not have requested summarizer yet");
			clock.tick(1);
			await flushPromises();
			assertRequests(1, "should request summarizer after both delays");
			completeSummarizerRequest();
			await flushPromises();
			assertState(SummaryManagerState.Running, "summarizer should be running");
		});

		it("Should wait for longer delay (throttler) before starting summarizer", async () => {
			throttler.delayMs = 100;
			createSummaryManager({
				initialDelayMs: 50,
				opsToBypassInitialDelay: 1000,
				connected: true,
			});
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertState(SummaryManagerState.Starting, "should enter starting state immediately");
			clock.tick(99);
			await flushPromises();
			assertRequests(0, "should not have requested summarizer yet");
			clock.tick(1);
			await flushPromises();
			assertRequests(1, "should request summarizer after both delays");
			completeSummarizerRequest();
			await flushPromises();
			assertState(SummaryManagerState.Running, "summarizer should be running");
		});
	});

	describe("Stop Timeout", () => {
		const summarizerCloseTimeoutMs = 2 * 60 * 1000; // matches production value

		it("Should not assert when stop timeout fires before promise chain completes", async () => {
			createSummaryManager({ opsToBypassInitialDelay: 0 });
			connectedState.connect();
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertState(SummaryManagerState.Running, "should request summarizer");
			completeSummarizerRequest();
			await flushPromises();
			assertState(SummaryManagerState.Running, "summarizer should be running");

			// Disconnect triggers stop() which sets the 2-minute timeout
			connectedState.disconnect();
			await flushPromises();
			assertState(SummaryManagerState.Stopping, "should be stopping after disconnect");

			// Simulate the summarizer hanging: advance clock past the stop timeout
			// WITHOUT resolving the summarizer's run deferred
			clock.tick(summarizerCloseTimeoutMs);
			await flushPromises();
			assertState(SummaryManagerState.Off, "stop timeout should have cleaned up");

			// Now the old summarizer's promise chain completes — this should NOT assert
			summarizer.runDeferred.resolve();
			await flushPromises();
			assertState(SummaryManagerState.Off, "should remain off after old chain completes");
		});

		it("Should not corrupt new cycle when stop timeout fires and shouldSummarize is true", async () => {
			createSummaryManager({ opsToBypassInitialDelay: 0 });
			connectedState.connect();
			clientElection.electClient(thisClientId);
			await flushPromises();
			assertState(SummaryManagerState.Running, "should request summarizer");
			assertRequests(1, "first summarizer request");
			const firstSummarizer = summarizer;
			completeSummarizerRequest();
			await flushPromises();
			assertState(SummaryManagerState.Running, "summarizer should be running");

			// Disconnect triggers stop
			connectedState.disconnect();
			await flushPromises();
			assertState(SummaryManagerState.Stopping, "should be stopping after disconnect");

			// Reconnect while stopping — refreshSummarizer can't act in Stopping state
			connectedState.connect();
			await flushPromises();
			assertState(
				SummaryManagerState.Stopping,
				"should still be stopping, can't act while stopping",
			);

			// Stop timeout fires: cleanup → Off → shouldSummarize → startSummarization
			clock.tick(summarizerCloseTimeoutMs);
			await flushPromises();
			assertRequests(2, "timeout cleanup should have triggered a new summarizer request");

			// Old summarizer's promise chain completes — should NOT interfere with new cycle
			firstSummarizer.runDeferred.resolve();
			await flushPromises();
			assertState(
				SummaryManagerState.Running,
				"new cycle should not be corrupted by old chain's cleanup",
			);

			// Complete the new cycle to verify it works end-to-end
			completeSummarizerRequest();
			await flushPromises();
			assertState(SummaryManagerState.Running, "new summarizer should be running");
		});
	});
});
