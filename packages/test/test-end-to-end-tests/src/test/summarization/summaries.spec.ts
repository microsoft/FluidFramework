/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { Uint8ArrayToString } from "@fluid-internal/client-utils";
import {
	ITestDataObject,
	TestDataObjectType,
	describeCompat,
	itExpects,
} from "@fluid-private/test-version-utils";
import { IContainer } from "@fluidframework/container-definitions/internal";
import type {
	ContainerRuntime,
	ISummarizeResults,
	ISummarizer,
} from "@fluidframework/container-runtime/internal";
import { ISummaryBlob, ISummaryTree, SummaryType } from "@fluidframework/driver-definitions";
import { ISummaryContext } from "@fluidframework/driver-definitions/internal";
import {
	FlushMode,
	IFluidDataStoreFactory,
	channelsTreeName,
} from "@fluidframework/runtime-definitions/internal";
import type { SharedString } from "@fluidframework/sequence/internal";
import { MockLogger, createChildLogger } from "@fluidframework/telemetry-utils/internal";
import {
	defaultTestOldestSupportedClient,
	ChannelFactoryRegistry,
	DataObjectFactoryType,
	ITestContainerConfig,
	ITestFluidObject,
	ITestObjectProvider,
	createSummarizer,
	createSummarizerFromFactory,
	createTestConfigProvider,
	summarizeNow,
	timeoutPromise,
	waitForContainerConnection,
} from "@fluidframework/test-utils/internal";
import { SinonSandbox, createSandbox } from "sinon";

import { TestPersistedCache } from "../../testPersistedCache.js";

const flushPromises = async (): Promise<void> =>
	new Promise((resolve) => process.nextTick(resolve));
const testContainerConfig: ITestContainerConfig = {
	runtimeOptions: {
		summaryOptions: {
			summaryConfigOverrides: { state: "disabled" },
		},
	},
};
function readBlobContent(content: ISummaryBlob["content"]): unknown {
	const json = typeof content === "string" ? content : Uint8ArrayToString(content, "utf8");
	return JSON.parse(json);
}

describeCompat("Summaries", "NoCompat", (getTestObjectProvider, apis) => {
	const { SharedString } = apis.dds;
	const { DataObject, DataObjectFactory } = apis.dataRuntime;
	const { ContainerRuntimeFactoryWithDefaultDataStore } = apis.containerRuntime;

	class TestDataObject1 extends DataObject {
		protected async initializingFromExisting(): Promise<void> {
			// This test data object will verify full initialization does not happen for summarizer client.
			if (this.context.clientDetails.capabilities.interactive === false) {
				throw Error(
					"Non interactive/summarizer client's data object should not be initialized",
				);
			}
		}
	}

	let sandbox: SinonSandbox;
	before(() => {
		sandbox = createSandbox();
	});

	let provider: ITestObjectProvider;
	// Summarizer containers are not tracked by the test object provider, so close them here.
	const summarizersToClose: ISummarizer[] = [];
	beforeEach("getTestObjectProvider", () => {
		provider = getTestObjectProvider();
	});

	afterEach(() => {
		sandbox.restore();
		for (const summarizer of summarizersToClose.splice(0)) {
			summarizer.close();
		}
	});

	async function createMainContainerAndSummarizer(): Promise<{
		mainContainer: IContainer;
		summarizer: ISummarizer;
	}> {
		const container = await provider.makeTestContainer(testContainerConfig);
		const { summarizer } = await createSummarizer(provider, container);
		summarizersToClose.push(summarizer);
		return {
			mainContainer: container,
			summarizer,
		};
	}

	it("On demand summaries", async () => {
		const { summarizer } = await createMainContainerAndSummarizer();

		let result: ISummarizeResults = summarizer.summarizeOnDemand({ reason: "test" });
		let negResult: ISummarizeResults | undefined = summarizer.summarizeOnDemand({
			reason: "negative test",
		});

		let submitResult = await result.summarySubmitted;
		assert(submitResult.success, "on-demand summary should submit");
		assert(
			submitResult.data.stage === "submit",
			"on-demand summary submitted data stage should be submit",
		);
		assert(submitResult.data.summaryTree !== undefined, "summary tree should exist");

		let broadcastResult = await result.summaryOpBroadcasted;
		assert(broadcastResult.success, "summary op should be broadcast");

		let ackNackResult = await result.receivedSummaryAckOrNack;
		assert(ackNackResult.success, "summary op should be acked");

		await flushPromises();

		assert(
			(await negResult.summarySubmitted).success === false,
			"Should fail to submit summary",
		);

		const seq: number = (summarizer as any).runtime.deltaManager.lastSequenceNumber;
		result = summarizer.summarizeOnDemand({ reason: "test" });
		try {
			negResult = undefined;
			negResult = summarizer.summarizeOnDemand({ reason: "negative test" });
		} catch (reason) {
			// Ignore the error
		}
		assert(
			negResult === undefined,
			"Should not have attempted to summarize while summarizing",
		);

		submitResult = await result.summarySubmitted;
		assert(submitResult.success, "Result should be complete on success");
		assert(submitResult.data.referenceSequenceNumber === seq, "ref seq num");
		assert(submitResult.data.stage === "submit", "Should have been submitted");
		assert(submitResult.data.summaryTree !== undefined, "summary tree should exist");

		broadcastResult = await result.summaryOpBroadcasted;
		assert(broadcastResult.success, "summary op should be broadcast");

		assert(
			broadcastResult.data.summarizeOp.referenceSequenceNumber === seq,
			"summarize op ref seq num should be same as summary seq",
		);

		ackNackResult = await result.receivedSummaryAckOrNack;
		assert(ackNackResult.success, "summary op should be acked");
	});

	it("should fail on demand summary on stopped summarizer", async () => {
		const { summarizer } = await createMainContainerAndSummarizer();
		let result: ISummarizeResults | undefined = summarizer.summarizeOnDemand({
			reason: "test",
		});

		const submitResult = await result.summarySubmitted;
		assert(submitResult.success, "on-demand summary should submit");
		assert(
			submitResult.data.stage === "submit",
			"on-demand summary submitted data stage should be submit",
		);

		assert(submitResult.data.summaryTree !== undefined, "summary tree should exist");

		const broadcastResult = await result.summaryOpBroadcasted;
		assert(broadcastResult.success, "summary op should be broadcast");

		const ackNackResult = await result.receivedSummaryAckOrNack;
		assert(ackNackResult.success, "summary should be acked");

		summarizer.stop("summarizerClientDisconnected");
		await flushPromises();

		try {
			result = undefined;
			result = summarizer.summarizeOnDemand({ reason: "test" });
		} catch (error: any) {
			assert(error.errorType === "summarizingError", "Should throw a summarizer error");
		}
		assert(result === undefined, "Should not have attempted summary with disposed summarizer");
	});

	it("summarizer client should be read-only", async () => {
		const { mainContainer, summarizer } = await createMainContainerAndSummarizer();
		const dsContainer1 = (await mainContainer.getEntryPoint()) as ITestDataObject;
		const readOnlyContainer1 = dsContainer1._context.deltaManager.readOnlyInfo.readonly;
		assert(readOnlyContainer1 !== true, "Non-summarizer container 1 should not be readonly");

		const readOnlySummarizer = (summarizer as any).runtime.deltaManager.readOnlyInfo.readonly;
		assert(readOnlySummarizer === true, "Summarizer should be readonly");
	});

	it("should generate summary tree", async () => {
		const mainContainer = await provider.makeTestContainer(testContainerConfig);
		const defaultDataStore = (await mainContainer.getEntryPoint()) as ITestDataObject;
		const containerRuntime = defaultDataStore._context.containerRuntime as ContainerRuntime;

		await provider.ensureSynchronized();

		const { stats, summary } = await containerRuntime.summarize({
			runGC: false,
			fullTree: true,
			summaryLogger: createChildLogger(),
		});

		// Validate stats
		assert(stats.handleNodeCount === 0, "Expecting no handles for first summary.");
		// .metadata, .component, and .attributes blobs
		assert(
			stats.blobNodeCount >= 3,
			`Stats expected at least 3 blob nodes, but had ${stats.blobNodeCount}.`,
		);
		// root node, data store .channels, default data store, dds .channels, and default root dds
		assert(
			stats.treeNodeCount >= 5,
			`Stats expected at least 5 tree nodes, but had ${stats.treeNodeCount}.`,
		);

		// Validate summary
		assert(!summary.unreferenced, "Root summary should be referenced.");

		assert(
			summary.tree[".metadata"]?.type === SummaryType.Blob,
			"Expected .metadata blob in summary root.",
		);
		const metadata = readBlobContent(summary.tree[".metadata"].content) as Record<
			string,
			unknown
		>;
		assert(
			metadata.summaryFormatVersion === 1,
			"Metadata blob should have summaryFormatVersion 1",
		);
		assert(
			metadata.disableIsolatedChannels === undefined,
			"Unexpected metadata blob disableIsolatedChannels",
		);

		const channelsTree = summary.tree[channelsTreeName];
		assert(
			channelsTree?.type === SummaryType.Tree,
			"Expected .channels tree in summary root.",
		);

		const defaultDataStoreNode = channelsTree.tree[defaultDataStore._context.id];
		assert(
			defaultDataStoreNode?.type === SummaryType.Tree,
			"Expected default data store tree in summary.",
		);
		assert(!defaultDataStoreNode.unreferenced, "Default data store should be referenced.");
		assert(
			defaultDataStoreNode.tree[".component"]?.type === SummaryType.Blob,
			"Expected .component blob in default data store summary tree.",
		);
		const dataStoreChannelsTree = defaultDataStoreNode.tree[channelsTreeName];
		const attributes = readBlobContent(
			defaultDataStoreNode.tree[".component"].content,
		) as Record<string, unknown>;
		assert(
			attributes.snapshotFormatVersion === undefined,
			"Unexpected datastore attributes snapshotFormatVersion",
		);
		assert(
			attributes.summaryFormatVersion === 2,
			"Datastore attributes summaryFormatVersion should be 2",
		);
		assert(
			attributes.disableIsolatedChannels === undefined,
			"Unexpected datastore attributes disableIsolatedChannels",
		);
		assert(
			dataStoreChannelsTree?.type === SummaryType.Tree,
			"Expected .channels tree in default data store.",
		);

		const defaultDdsNode = dataStoreChannelsTree.tree.root;
		assert(defaultDdsNode?.type === SummaryType.Tree, "Expected default root DDS in summary.");
		assert(!defaultDdsNode.unreferenced, "Default root DDS should be referenced.");
		assert(
			defaultDdsNode.tree[".attributes"]?.type === SummaryType.Blob,
			"Expected .attributes blob in default root DDS summary tree.",
		);
	});

	itExpects(
		"full initialization of data object should not happen by default",
		[
			{
				eventName: "fluid:telemetry:FluidDataStoreRuntime:EntryPointInitializationFailure",
				error: "Non interactive/summarizer client's data object should not be initialized",
			},
		],
		async () => {
			const dataStoreFactory1 = new DataObjectFactory({
				type: "@fluid-example/test-dataStore1",
				ctor: TestDataObject1,
			});
			const registryStoreEntries = new Map<string, Promise<IFluidDataStoreFactory>>([
				[dataStoreFactory1.type, Promise.resolve(dataStoreFactory1)],
			]);
			const runtimeFactory = new ContainerRuntimeFactoryWithDefaultDataStore({
				defaultFactory: dataStoreFactory1,
				oldestSupportedClient: defaultTestOldestSupportedClient,
				registryEntries: registryStoreEntries,
			});

			// Create a container for the first client.
			const container1 = await provider.createContainer(runtimeFactory);
			await assert.doesNotReject(
				container1.getEntryPoint(),
				"Initial creation of container and data store should succeed.",
			);

			// Create a summarizer for the container and do a summary.
			// The DataStore is realized and loaded, but the entryPoint is not fully initialized so it shouldn't throw.
			const createSummarizerResult = await createSummarizerFromFactory(
				provider,
				container1,
				dataStoreFactory1,
				undefined,
				ContainerRuntimeFactoryWithDefaultDataStore,
				registryStoreEntries,
			);
			summarizersToClose.push(createSummarizerResult.summarizer);
			await assert.doesNotReject(
				summarizeNow(createSummarizerResult.summarizer, "test"),
				"Summarizing should not throw",
			);

			// In summarizer, if we _force_ the data store to fully load, it should fail
			// based on the test configuration.  This failure is accounted for in itExpects as well.
			await assert.rejects(
				async () => {
					const runtime = (createSummarizerResult.summarizer as any)
						.runtime as ContainerRuntime;
					const dsEntryPoint = await runtime.getAliasedDataStoreEntryPoint("default");
					await dsEntryPoint?.get();
				},
				(e: Error) =>
					e.message ===
					"Non interactive/summarizer client's data object should not be initialized",
				"Loading data store in summarizer did not throw as it should, or threw an unexpected error.",
			);

			// Load second container, load the data store will also call initializingFromExisting and succeed.
			const container2 = await provider.loadContainer(runtimeFactory);
			await assert.doesNotReject(
				container2.getEntryPoint(),
				"Initial creation of container and data store should succeed.",
			);
		},
	);

	/**
	 * This test validates that the first summary for a container by the first summarizer client does not violate
	 * incremental summary principles, i.e. we should not get "IncrementalSummaryViolation" error log.
	 * In the first summary all data stores are summarized because GC hasn't run yet so it has to summarize every data
	 * store to update "unreferenced" flag in its summary.
	 */
	it("should not violate incremental summary principles on first summary", async () => {
		const loader = provider.makeTestLoader(testContainerConfig);
		const container = await loader.createDetachedContainer(provider.defaultCodeDetails);
		const defaultDataStore = (await container.getEntryPoint()) as ITestDataObject;
		const containerRuntime = defaultDataStore._context.containerRuntime as ContainerRuntime;

		// Create a bunch of data stores before the container is attached so that they are part of the summary that the
		// first summarizer client loads from.
		const dataStore = await containerRuntime.createDataStore(TestDataObjectType);
		const testDataObject = (await dataStore.entryPoint.get()) as ITestDataObject;
		defaultDataStore._root.set("ds2", testDataObject.handle);

		const dataStore2 = await containerRuntime.createDataStore(TestDataObjectType);
		const testDataObject2 = (await dataStore2.entryPoint.get()) as ITestDataObject;
		defaultDataStore._root.set("ds3", testDataObject2.handle);

		const dataStore3 = await containerRuntime.createDataStore(TestDataObjectType);
		const testDataObject3 = (await dataStore3.entryPoint.get()) as ITestDataObject;
		defaultDataStore._root.set("ds4", testDataObject3.handle);

		await container.attach(provider.driver.createCreateNewRequest(provider.documentId));

		await waitForContainerConnection(container);

		const { summarizer } = await createSummarizer(provider, container);
		summarizersToClose.push(summarizer);

		// Send an op to trigger summary. We should not get the "IncrementalSummaryViolation" error log.
		defaultDataStore._root.set("key", "value");
		await provider.ensureSynchronized();
		await assert.doesNotReject(summarizeNow(summarizer), "Summarize failed");
	});

	async function getNackPromise(container: IContainer): Promise<void> {
		return timeoutPromise((resolve, reject) => {
			const callback = (_reason, error): void => {
				try {
					assert.strictEqual(error?.statusCode, 429);
					assert.strictEqual(
						error?.message,
						"Nack (ThrottlingError): Submit a summary before inserting additional operations",
					);
					resolve();
				} catch (err) {
					// Assert errors will be caught here and reject the Promise
					reject(err);
				} finally {
					container.deltaManager.off("disconnect", callback);
				}
			};
			container.deltaManager.on("disconnect", callback);
		});
	}

	it("Can summarize after hitting nack on unsummarized ops", async function () {
		if (provider.driver.type !== "local") {
			this.skip();
		}
		const stringId = "sharedStringKey";
		const registry: ChannelFactoryRegistry = [[stringId, SharedString.getFactory()]];
		const config: ITestContainerConfig = {
			...testContainerConfig,
			fluidDataObjectType: DataObjectFactoryType.Test,
			registry,
			runtimeOptions: {
				flushMode: FlushMode.Immediate,
			},
		};
		const configNoSummarizer: ITestContainerConfig = {
			...config,
			runtimeOptions: {
				...config.runtimeOptions,
				summaryOptions: {
					summaryConfigOverrides: {
						state: "disabled",
					},
				},
			},
		};
		const container1 = await provider.makeTestContainer(configNoSummarizer);
		const entryPoint1 = (await container1.getEntryPoint()) as ITestFluidObject;
		const sharedString1 = await entryPoint1.getSharedObject<SharedString>(stringId);

		const container2 = await provider.loadTestContainer(configNoSummarizer);
		const entryPoint2 = (await container2.getEntryPoint()) as ITestFluidObject;
		const sharedString2 = await entryPoint2.getSharedObject<SharedString>(stringId);

		await waitForContainerConnection(container1);
		await waitForContainerConnection(container2);
		await provider.ensureSynchronized();

		// Max unsummarized ops is currently 200 for local service in e2e tests (see localServerTestDriver.ts)
		for (let i = 0; i < 200; i++) {
			sharedString1.insertText(0, "a");
		}
		await provider.ensureSynchronized();
		{
			// op 201 will get nacked
			const prom = getNackPromise(container1);
			sharedString1.insertText(0, "a");
			await prom;
		}
		{
			// op 202 will get nacked
			const prom = getNackPromise(container1);
			sharedString1.insertText(0, "a");
			await prom;
		}

		// We can't call ensureSynchornized here as container1 will reconnect loop
		await flushPromises();

		assert.strictEqual(sharedString1.getLength(), 202);
		assert.strictEqual(sharedString2.getLength(), 200);

		const { summarizer } = await createSummarizer(provider, container2, config);
		summarizersToClose.push(summarizer);
		await summarizeNow(summarizer);

		// Op 203 will succeed since we summarized
		sharedString1.insertText(0, "a");

		await provider.ensureSynchronized();
		await flushPromises();
		assert.strictEqual(sharedString1.getLength(), 203);
		assert.strictEqual(sharedString2.getLength(), 203);
	}).timeout(5000);

	itExpects(
		"attempt last summary if parent container disconnects",
		[
			{
				eventName: "fluid:telemetry:Summarizer:Running:Summarize_Op",
				summarizeReason: "lastSummary",
			},
		],
		async function () {
			const mainContainer = await provider.makeTestContainer(testContainerConfig);
			const { summarizer } = await createSummarizer(provider, mainContainer, {
				runtimeOptions: {
					summaryOptions: {
						summaryConfigOverrides: {
							state: "enabled",
							minOpsForLastSummaryAttempt: 1, // This is the key setting
							maxTime: 60 * 1000,
							maxOps: 1000,
							minIdleTime: 60 * 1000,
							maxIdleTime: 60 * 1000,
							runtimeOpWeight: 1,
							nonRuntimeOpWeight: 0.1,
							initialSummarizerDelayMs: 0,
							maxAckWaitTime: 60 * 1000,
							maxOpsSinceLastSummary: 1000,
						},
					},
				},
			});
			summarizersToClose.push(summarizer);
			const containerRuntime = (summarizer as any).runtime as ContainerRuntime;
			const submitSumarySpy = sandbox.spy(containerRuntime, "submitSummary");

			const defaultDataStore = (await mainContainer.getEntryPoint()) as ITestDataObject;

			const directory1 = defaultDataStore._root;
			directory1.set("key", "value");
			await provider.ensureSynchronized();

			const summarizerRunProm = summarizer.run("test");
			summarizer.stop("parentNotConnected");
			await flushPromises();
			await summarizerRunProm;

			assert.strictEqual(submitSumarySpy.calledOnce, true, "expect a final summary to run");
		},
	);
});

describeCompat("Summaries 2", "NoCompat", (getTestObjectProvider) => {
	let provider: ITestObjectProvider;
	beforeEach("getTestObjectProvider", () => {
		provider = getTestObjectProvider();
	});

	const getTestFn =
		(injectFailure: boolean = false) =>
		async (): Promise<void> => {
			const mockLogger = new MockLogger();
			const container = await provider.makeTestContainer({
				loaderProps: { logger: mockLogger },
			});
			const defaultDataStore = (await container.getEntryPoint()) as ITestDataObject;
			const containerRuntime = defaultDataStore._context.containerRuntime as ContainerRuntime;
			await provider.ensureSynchronized();

			const directory1 = defaultDataStore._root;
			directory1.set("key", "value");
			assert.strictEqual(await directory1.get("key"), "value", "value1 is not set");

			if (injectFailure) {
				// force an exception under containerRuntime.summarize.
				// SummarizeTelemetry event should still be logged
				(containerRuntime as any).summarizerNode = undefined;
			}

			await containerRuntime
				.summarize({
					runGC: false,
					fullTree: true,
					summaryLogger: createChildLogger({ logger: mockLogger }),
				})
				.catch(() => {});

			const summarizeTelemetryEvents = mockLogger.events.filter(
				(event) => event.eventName === "SummarizeTelemetry",
			);
			assert.strictEqual(
				summarizeTelemetryEvents.length,
				1,
				"There should be exactly one event",
			);

			const parsed = JSON.parse(summarizeTelemetryEvents[0].details as string);
			assert(parsed && typeof parsed === "object", "Should be proper JSON");

			assert.notStrictEqual(
				summarizeTelemetryEvents[0].details,
				"{}",
				"Should not be empty JSON object",
			);
		};

	it("TelemetryContext is populated with data", getTestFn());
	it("TelemetryContext is populated with data even if summarize fails", getTestFn(true));
});

describeCompat("SingleCommit Summaries Tests", "NoCompat", (getTestObjectProvider) => {
	let provider: ITestObjectProvider;
	let mainContainer: IContainer;
	const configForSingleCommitSummary: ITestContainerConfig = {
		loaderProps: {
			options: {},
			configProvider: createTestConfigProvider({
				"Fluid.Container.summarizeProtocolTree2": true,
			}),
		},
	};
	const testCache = new TestPersistedCache();
	beforeEach("setup", async () => {
		provider = getTestObjectProvider({ persistedCache: testCache });
		mainContainer = await provider.makeTestContainer(testContainerConfig);
	});

	afterEach("cleanup", async () => {
		testCache.reset();
	});

	it("Non single commit summary/Match last summary ackHandle with current summary parent", async function () {
		if (provider.driver.type === "odsp") {
			this.skip();
		}
		const { summarizer } = await createSummarizer(
			provider,
			mainContainer,
			configForSingleCommitSummary,
		);

		// Summarize
		const result: ISummarizeResults = summarizer.summarizeOnDemand({ reason: "test" });
		const submitResult = await result.summarySubmitted;
		assert(submitResult.success, "on-demand summary should submit");
		assert(
			submitResult.data.stage === "submit",
			"on-demand summary submitted data stage should be submit",
		);
		assert(submitResult.data.summaryTree !== undefined, "summary tree should exist");

		const broadcastResult = await result.summaryOpBroadcasted;
		assert(broadcastResult.success, "summary op should be broadcast");

		const ackNackResult = await result.receivedSummaryAckOrNack;
		assert(ackNackResult.success, "summary op should be acked");
		const summary1AckHandle = ackNackResult.data.summaryAckOp.contents.handle;

		await flushPromises();

		// Second Summary
		const result2: ISummarizeResults = summarizer.summarizeOnDemand({ reason: "test2" });
		const submitResult2 = await result2.summarySubmitted;
		assert(submitResult2.success, "on-demand summary2 should submit");
		assert(
			submitResult2.data.stage === "submit",
			"on-demand summary2 submitted data stage should be submit",
		);

		const broadcastResult2 = await result2.summaryOpBroadcasted;
		assert(broadcastResult2.success, "summary op2 should be broadcast");
		const summary2ParentHandle = broadcastResult2.data.summarizeOp.contents.head;
		assert(
			summary2ParentHandle === summary1AckHandle,
			"Summary Parent should match ack handle of previous summary",
		);
	});

	itExpects(
		"Non single commit summary/Last summary should be discarded due to missing SummaryOp",
		[{ eventName: "fluid:telemetry:Summarizer:Running:SummarizeFailed" }],
		async function () {
			if (provider.driver.type === "odsp") {
				this.skip();
			}
			const mainDataStore = (await mainContainer.getEntryPoint()) as ITestFluidObject;
			const { summarizer } = await createSummarizer(provider, mainContainer);
			mainDataStore.root.set("1", "2");
			await provider.ensureSynchronized();

			console.log(`Summarizer 1: ${(summarizer as any).runtime.clientId}`);
			// Summarize
			const result: ISummarizeResults = summarizer.summarizeOnDemand({ reason: "test" });
			const submitResult = await result.summarySubmitted;
			assert(submitResult.success, "on-demand summary should submit");
			const broadcastResult = await result.summaryOpBroadcasted;
			assert(broadcastResult.success, "summary op should be broadcast");

			const ackNackResult = await result.receivedSummaryAckOrNack;
			assert(ackNackResult.success, "summary op should be acked");
			const summary1AckHandle = ackNackResult.data.summaryAckOp.contents.handle;
			summarizer.close();
			await flushPromises();

			// Create new summarizer
			const { summarizer: summarizer2 } = await createSummarizer(provider, mainContainer);
			console.log(`Summarizer 2: ${(summarizer2 as any).runtime.clientId}`);

			// Second summary should be discarded
			const containerRuntime = (summarizer2 as any).runtime as ContainerRuntime;
			let uploadSummaryUploaderFunc = containerRuntime.storage.uploadSummaryWithContext;
			const func = async (
				summary: ISummaryTree,
				context: ISummaryContext,
			): Promise<string> => {
				uploadSummaryUploaderFunc = uploadSummaryUploaderFunc.bind(containerRuntime.storage);
				const response = await uploadSummaryUploaderFunc(summary, context);
				// Close summarizer so that it does not submit SummaryOp
				summarizer2.close();
				return response;
			};
			containerRuntime.storage.uploadSummaryWithContext = func;

			mainDataStore.root.set("2", "3");
			await provider.ensureSynchronized();

			const result2: ISummarizeResults = summarizer2.summarizeOnDemand({ reason: "test2" });
			assert((await result2.summarySubmitted).success === false, "Summary should fail");
			await flushPromises();

			// Create new summarizer
			const { summarizer: summarizer3 } = await createSummarizer(provider, mainContainer);
			console.log(`Summarizer 3: ${(summarizer3 as any).runtime.clientId}`);

			mainDataStore.root.set("3", "4");
			await provider.ensureSynchronized();

			// Summarize third time
			const result3: ISummarizeResults = summarizer3.summarizeOnDemand({ reason: "test3" });
			const submitResult3 = await result3.summarySubmitted;
			assert(submitResult3.success, "on-demand summary3 should submit");
			assert(
				submitResult3.data.stage === "submit",
				"on-demand summary3 submitted data stage should be submit",
			);

			const broadcastResult3 = await result3.summaryOpBroadcasted;
			assert(broadcastResult3.success, "summary op3 should be broadcast");
			const summary3ParentHandle = broadcastResult3.data.summarizeOp.contents.head;
			assert(
				summary3ParentHandle === summary1AckHandle,
				"Summary Parent should match ack handle of summary1",
			);
		},
	);

	it("Single commit summary/Match last summary ackHandle with current summary parent", async function () {
		if (provider.driver.type !== "odsp") {
			this.skip();
		}

		const { summarizer } = await createSummarizer(
			provider,
			mainContainer,
			configForSingleCommitSummary,
		);

		// Summarize
		const result: ISummarizeResults = summarizer.summarizeOnDemand({ reason: "test" });
		const submitResult = await result.summarySubmitted;
		assert(submitResult.success, "on-demand summary should submit");
		assert(
			submitResult.data.stage === "submit",
			"on-demand summary submitted data stage should be submit",
		);

		const broadcastResult = await result.summaryOpBroadcasted;
		assert(broadcastResult.success, "summary op should be broadcast");
		const summary1ProposedHandle = broadcastResult.data.summarizeOp.contents.handle;

		const ackNackResult = await result.receivedSummaryAckOrNack;
		assert(ackNackResult.success, "summary op should be acked");
		const summary1AckHandle = ackNackResult.data.summaryAckOp.contents.handle;
		assert(
			summary1ProposedHandle === summary1AckHandle,
			"Summary proposed and ack handle should match",
		);
		summarizer.close();

		testCache.clearCache();
		const { summarizer: summarizer2 } = await createSummarizer(
			provider,
			mainContainer,
			configForSingleCommitSummary,
		);

		await provider.ensureSynchronized();
		// Second Summary
		const result2: ISummarizeResults = summarizer2.summarizeOnDemand({ reason: "test2" });
		const submitResult2 = await result2.summarySubmitted;
		assert(submitResult2.success, "on-demand summary2 should submit");
		assert(
			submitResult2.data.stage === "submit",
			"on-demand summary2 submitted data stage should be submit",
		);

		const broadcastResult2 = await result2.summaryOpBroadcasted;
		assert(broadcastResult2.success, "summary op2 should be broadcast");
		const summary2ParentHandle = broadcastResult2.data.summarizeOp.contents.head;
		assert(
			summary2ParentHandle === summary1AckHandle,
			"Summary Parent should match ack handle of previous summary",
		);
	});

	itExpects(
		"Single commit summary/Last summary should not be discarded due to missing SummaryOp",
		[
			{
				eventName: "fluid:telemetry:Summarizer:Running:SummarizeFailed",
				error: "disconnected",
			},
		],
		async function () {
			if (provider.driver.type !== "odsp") {
				this.skip();
			}
			const { summarizer } = await createSummarizer(
				provider,
				mainContainer,
				configForSingleCommitSummary,
			);

			// Summarize
			const result: ISummarizeResults = summarizer.summarizeOnDemand({ reason: "test" });
			const submitResult = await result.summarySubmitted;
			assert(submitResult.success, "on-demand summary should submit");
			const broadcastResult = await result.summaryOpBroadcasted;
			assert(broadcastResult.success, "summary op should be broadcast");

			const ackNackResult = await result.receivedSummaryAckOrNack;
			assert(ackNackResult.success, "summary op should be acked");
			summarizer.close();

			await flushPromises();

			testCache.clearCache();
			// Create new summarizer
			const { summarizer: summarizer2 } = await createSummarizer(
				provider,
				mainContainer,
				configForSingleCommitSummary,
			);

			let summary2Handle: string | undefined;
			// Second summary should be discarded
			const containerRuntime = (summarizer2 as any).runtime as ContainerRuntime;
			let uploadSummaryUploaderFunc = containerRuntime.storage.uploadSummaryWithContext;
			const func = async (
				summary: ISummaryTree,
				context: ISummaryContext,
			): Promise<string> => {
				uploadSummaryUploaderFunc = uploadSummaryUploaderFunc.bind(containerRuntime.storage);
				const response = await uploadSummaryUploaderFunc(summary, context);
				summary2Handle = response;
				// Close summarizer so that it does not submit SummaryOp
				summarizer2.close();
				return response;
			};
			containerRuntime.storage.uploadSummaryWithContext = func;

			await provider.ensureSynchronized();

			const result2: ISummarizeResults = summarizer2.summarizeOnDemand({ reason: "test2" });
			assert((await result2.summarySubmitted).success === false, "Summary should fail");
			await flushPromises();

			testCache.clearCache();
			// Create new summarizer
			const { summarizer: summarizer3 } = await createSummarizer(
				provider,
				mainContainer,
				configForSingleCommitSummary,
			);

			await provider.ensureSynchronized();
			// Summarize third time
			const result3: ISummarizeResults = summarizer3.summarizeOnDemand({
				reason: "test3",
			});
			const submitResult3 = await result3.summarySubmitted;
			assert(submitResult3.success, "on-demand summary3 should submit");
			assert(
				submitResult3.data.stage === "submit",
				"on-demand summary3 submitted data stage should be submit",
			);

			const broadcastResult3 = await result3.summaryOpBroadcasted;
			assert(broadcastResult3.success, "summary op3 should be broadcast");
			const summary3ParentHandle = broadcastResult3.data.summarizeOp.contents.head;
			assert(
				summary3ParentHandle === summary2Handle,
				"Summary Parent should match handle of summary2",
			);
		},
	);
});
