/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { IsoBuffer, TypedEventEmitter } from "@fluid-internal/client-utils";
import type { IEvent } from "@fluidframework/core-interfaces";
import { Deferred } from "@fluidframework/core-utils/internal";
import type { IChannelStorageService } from "@fluidframework/datastore-definitions/internal";
import {
	type ISummaryBlob,
	type ISummaryTree,
	type SummaryObject,
	SummaryType,
} from "@fluidframework/driver-definitions";
import { MessageType } from "@fluidframework/driver-definitions/internal";
import {
	createIdCompressor,
	type IdCreationRange,
	SerializationVersion,
	toIdCompressorWithCore,
} from "@fluidframework/id-compressor/internal";
import type {
	IGarbageCollectionData,
	IRuntimeMessageCollection,
	ISummaryTreeWithStats,
	ITelemetryContext,
} from "@fluidframework/runtime-definitions/internal";
import { createSingleBlobSummary } from "@fluidframework/shared-object-base/internal";
import {
	MockContainerRuntimeFactory,
	MockContainerRuntimeFactoryForReconnection,
	MockFluidDataStoreRuntime,
	MockSharedObjectServices,
	MockStorage,
	validateUsageError,
} from "@fluidframework/test-runtime-utils/internal";

import {
	type ChangeFamilyEditor,
	type GraphCommit,
	type RevisionTag,
	rootFieldKey,
	type TaggedChange,
} from "../../core/index.js";
import type {
	DefaultChangeset,
	DefaultEditBuilder,
	ModularChangeset,
} from "../../feature-libraries/index.js";
import { Tree } from "../../shared-tree/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { EncodedEditManager } from "../../shared-tree-core/editManagerFormatV1toV4.js";
import {
	EditManagerSummarizer,
	stringKey,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../shared-tree-core/editManagerSummarizer.js";
import {
	EditManagerFormatVersion,
	SharedTreeSummaryFormatVersion,
	summarizablesMetadataKey,
	type ChangeEnricher,
	type EditManager,
	type ResubmitMachine,
	type SharedTreeCore,
	type SharedTreeSummarizableMetadata,
	type Summarizable,
	type SummaryElementParser,
	type SummaryElementStringifier,
} from "../../shared-tree-core/index.js";
import {
	summarizablesTreeKey,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../shared-tree-core/summaryTypes.js";
import { SchemaFactory, TreeViewConfiguration } from "../../simple-tree/index.js";
import { brand } from "../../util/index.js";
import { mockSerializer } from "../mockSerializer.js";
import {
	chunkFromJsonableTrees,
	createTestUndoRedoStacks,
	SharedTreeTestFactory,
	StringArray,
	TestTreeProviderLite,
} from "../utils.js";

import { createTree, createTreeSharedObject, TestSharedTreeCore } from "./utils.js";

const enableSchemaValidation = true;

describe("SharedTreeCore", () => {
	it("direct sequenced messages match singleton runtime delivery", () => {
		const submitted: { contents: unknown; idCreationRange: IdCreationRange }[] = [];
		const senderCompressor = createIdCompressor(SerializationVersion.V3);
		const sender = createTree({
			indexes: [],
			idCompressor: senderCompressor,
			isAttached: true,
			submitLocalMessage: (contents) =>
				submitted.push({
					contents,
					idCreationRange: toIdCompressorWithCore(senderCompressor).takeNextCreationRange(),
				}),
		});
		const singletonReceiverCompressor = createIdCompressor(SerializationVersion.V3);
		const singletonReceiver = createTree({
			indexes: [],
			idCompressor: singletonReceiverCompressor,
		});
		const directReceiver = createTree({ indexes: [] });
		sender.didAttach();

		changeTree(sender);
		changeTree(sender);
		assert.equal(submitted.length, 2);
		const messages = submitted.map(({ contents, idCreationRange }, index) => ({
			contents,
			idCreationRange,
			sequenceNumber: index + 1,
			referenceSequenceNumber: index,
			minimumSequenceNumber: 0,
			local: false,
		}));

		for (const message of messages) {
			toIdCompressorWithCore(singletonReceiverCompressor).finalizeCreationRange(
				message.idCreationRange,
			);
			const envelope: IRuntimeMessageCollection["envelope"] = {
				clientId: "client",
				sequenceNumber: message.sequenceNumber,
				referenceSequenceNumber: message.referenceSequenceNumber,
				minimumSequenceNumber: message.minimumSequenceNumber,
				timestamp: message.sequenceNumber,
				type: MessageType.Operation,
			};
			singletonReceiver.processMessagesCore({
				envelope,
				local: false,
				messagesContent: [
					{
						contents: message.contents,
						clientSequenceNumber: 0,
						localOpMetadata: undefined,
					},
				],
			});
		}
		directReceiver.processSequencedMessages(messages);
		sender.processSequencedMessages(messages.map((message) => ({ ...message, local: true })));

		assert.equal(getTrunkLength(singletonReceiver), 2);
		assert.equal(getTrunkLength(directReceiver), 2);
		assert.equal(getTrunkLength(sender), 2);
		assert.deepEqual(
			directReceiver.getLocalBranch().getHead().change,
			singletonReceiver.getLocalBranch().getHead().change,
		);
	});

	it("summarizes without indexes", async () => {
		const tree = createTree({ indexes: [] });
		const { summary, stats } = tree.summarizeCore(mockSerializer);
		assert(summary !== undefined);
		assert(stats !== undefined);
		assert.equal(stats.treeNodeCount, 3);
		// EditManager is always summarized. So, there should be 3 blobs
		// 1. Tree's metadata blob
		// 2. EditManager's content blob
		// 3. EditManager's metadata blob
		assert.equal(stats.blobNodeCount, 3);
		assert.equal(stats.handleNodeCount, 0);
	});

	describe("summarizables", () => {
		it("are loaded", async () => {
			const summarizable = new MockSummarizable();
			let loaded = false;
			summarizable.on("loaded", () => (loaded = true));
			const summarizables = [summarizable] as const;
			const tree = createTree({ indexes: summarizables });
			const defaultSummary = createTree({ indexes: [] }).summarizeCore(mockSerializer);
			await tree.loadCore(
				MockSharedObjectServices.createFromSummary(defaultSummary.summary).objectStorage,
			);
			assert(loaded, "Expected summarizable to load");
		});

		it("load shared dependencies once without blocking independent components", async () => {
			const releaseDependency = new Deferred<void>();
			const independentLoaded = new Deferred<void>();
			const dependency = new MockSummarizable("dependency");
			let dependencyLoads = 0;
			let dependencyFinished = false;
			dependency.load = async () => {
				dependencyLoads++;
				await releaseDependency.promise;
				dependencyFinished = true;
			};
			const first = new MockSummarizable("first", [dependency]);
			const second = new MockSummarizable("second", [dependency]);
			const loaded = new Set<string>();
			for (const dependent of [first, second]) {
				dependent.on("loaded", () => {
					assert(dependencyFinished);
					loaded.add(dependent.key);
				});
			}
			const independent = new MockSummarizable("independent");
			independent.on("loaded", () => independentLoaded.resolve());
			const tree = createTree({ indexes: [first, second, dependency, independent] });
			const { summary } = tree.summarizeCore(mockSerializer);
			const loading = tree.loadCore(
				MockSharedObjectServices.createFromSummary(summary).objectStorage,
			);
			await independentLoaded.promise;
			assert.equal(loaded.size, 0);
			assert.equal(dependencyLoads, 1);
			releaseDependency.resolve();
			await loading;
			assert.deepEqual(loaded, new Set([first.key, second.key]));
			assert.equal(dependencyLoads, 1);
		});

		it("do not load when a dependency fails", async () => {
			const failure = new Error("Dependency failed to load");
			const dependency = new MockSummarizable("dependency");
			dependency.load = async () => {
				throw failure;
			};
			const dependent = new MockSummarizable("dependent", [dependency]);
			let loaded = false;
			dependent.on("loaded", () => (loaded = true));
			const tree = createTree({ indexes: [dependent, dependency] });
			const { summary } = tree.summarizeCore(mockSerializer);
			await assert.rejects(
				tree.loadCore(MockSharedObjectServices.createFromSummary(summary).objectStorage),
				/Dependency failed to load/,
			);
			assert(!loaded);
		});

		it("load blobs", async () => {
			const summarizable = new MockSummarizable();
			let loadedBlob = false;
			summarizable.on("loaded", (blobContents) => {
				if (blobContents === MockSummarizable.blobContents) {
					loadedBlob = true;
				}
			});
			const summarizables = [summarizable] as const;
			const tree = createTree({ indexes: summarizables });
			const { summary } = tree.summarizeCore(mockSerializer);
			await tree.loadCore(MockSharedObjectServices.createFromSummary(summary).objectStorage);
			assert.equal(loadedBlob, true);
		});

		it("summarize synchronously", () => {
			const summarizableA = new MockSummarizable("summarizable A");
			let summarizedA = false;
			summarizableA.on("summarizeAttached", () => (summarizedA = true));
			const summarizableB = new MockSummarizable("summarizable B");
			let summarizedB = false;
			summarizableB.on("summarizeAttached", () => (summarizedB = true));
			const summarizables = [summarizableA, summarizableB] as const;
			const tree = createTree({ indexes: summarizables });
			const { summary, stats } = tree.summarizeCore(mockSerializer);
			assert(summarizedA, "Expected summarizable A to summarize");
			assert(summarizedB, "Expected summarizable B to summarize");
			const summarizableTree = summary.tree.indexes;
			assert(
				isSummaryTree(summarizableTree),
				"Expected summarizable subtree to be present in summary",
			);
			assert.equal(
				Object.entries(summarizableTree.tree).length - 1, // EditManager is always summarized
				summarizables.length,
				"Expected both summaries to be present in the summarizable",
			);

			assert.equal(
				stats.treeNodeCount,
				5,
				"Expected summary stats to correctly count tree nodes",
			);
		});
	});

	describe("Summary metadata validation", () => {
		it("writes metadata blob with version 2", async () => {
			const tree = createTree({
				indexes: [],
			});
			const { summary } = tree.summarizeCore(mockSerializer);
			const metadataBlob: SummaryObject | undefined = summary.tree[summarizablesMetadataKey];
			assert(metadataBlob !== undefined, "Metadata blob should exist");
			assert.equal(metadataBlob.type, SummaryType.Blob, "Metadata should be a blob");
			const metadataContent = JSON.parse(
				metadataBlob.content as string,
			) as SharedTreeSummarizableMetadata;
			assert.equal(
				metadataContent.version,
				SharedTreeSummaryFormatVersion.v2,
				"Metadata version should be 2",
			);
		});

		it("loads with metadata blob with version 2", async () => {
			const tree = createTree({
				indexes: [],
			});
			const { summary } = tree.summarizeCore(mockSerializer);
			const metadataBlob: SummaryObject | undefined = summary.tree[summarizablesMetadataKey];
			assert(metadataBlob !== undefined, "Metadata blob should exist");
			assert.equal(metadataBlob.type, SummaryType.Blob, "Metadata should be a blob");
			const metadataContent = JSON.parse(
				metadataBlob.content as string,
			) as SharedTreeSummarizableMetadata;
			assert.equal(
				metadataContent.version,
				SharedTreeSummaryFormatVersion.v2,
				"Metadata version should be 2",
			);

			await assert.doesNotReject(
				async () =>
					tree.loadCore(MockSharedObjectServices.createFromSummary(summary).objectStorage),
				"Should load successfully with metadata version 1",
			);
		});

		it("loads pre-versioning format with no metadata blob", async () => {
			// Create data in v1 summary format. EditManager summary is needed because the SharedTreeCore
			// creates an EditManagerSummarizer by default.
			const editManagerDataV1: EncodedEditManager<unknown> = {
				version: EditManagerFormatVersion.v3,
				trunk: [],
				branches: [],
			};
			const editManagerBlob: ISummaryBlob = {
				type: SummaryType.Blob,
				content: JSON.stringify(editManagerDataV1),
			};
			const sharedTreeSummary: ISummaryTree = {
				type: SummaryType.Tree,
				tree: {
					[summarizablesTreeKey]: {
						type: SummaryType.Tree,
						tree: {
							[EditManagerSummarizer.key]: {
								type: SummaryType.Tree,
								tree: {
									[stringKey]: editManagerBlob,
								},
							},
						},
					},
				},
			};

			const tree = createTree({
				indexes: [],
			});

			// Should load successfully
			await assert.doesNotReject(async () =>
				tree.loadCore(
					MockSharedObjectServices.createFromSummary(sharedTreeSummary).objectStorage,
				),
			);
		});

		it("fail to load with metadata blob with version > latest", async () => {
			const tree = createTree({
				indexes: [],
			});
			const { summary } = tree.summarizeCore(mockSerializer);

			// Modify metadata to have version > latest
			const metadataBlob: SummaryObject | undefined = summary.tree[summarizablesMetadataKey];
			assert(metadataBlob !== undefined, "Metadata blob should exist");
			assert.equal(metadataBlob.type, SummaryType.Blob, "Metadata should be a blob");
			const modifiedMetadata: SharedTreeSummarizableMetadata = {
				version: SharedTreeSummaryFormatVersion.vLatest + 1,
			};
			metadataBlob.content = JSON.stringify(modifiedMetadata);

			// Should fail to load with version > latest
			await assert.rejects(
				async () =>
					tree.loadCore(MockSharedObjectServices.createFromSummary(summary).objectStorage),
				validateUsageError(/Cannot read version/),
			);
		});
	});

	it("evicts trunk commits behind the minimum sequence number", () => {
		const runtime = new MockFluidDataStoreRuntime();
		const sharedObject = new TestSharedTreeCore(runtime);
		const factory = new MockContainerRuntimeFactory();
		factory.createContainerRuntime(runtime);
		sharedObject.connect({
			deltaConnection: runtime.createDeltaConnection(),
			objectStorage: new MockStorage(),
		});
		const tree = sharedObject.kernel;

		changeTree(tree);
		factory.processAllMessages(); // Minimum sequence number === 0
		assert.equal(getTrunkLength(tree), 1);
		changeTree(tree);
		changeTree(tree);
		// One commit is at the minimum sequence number and is evicted
		factory.processAllMessages(); // Minimum sequence number === 1
		assert.equal(getTrunkLength(tree), 2);
		changeTree(tree);
		changeTree(tree);
		changeTree(tree);
		// Three commits are behind or at the minimum sequence number and are evicted
		factory.processAllMessages(); // Minimum sequence number === 3
		assert.equal(getTrunkLength(tree), 6 - 3);
	});

	it("evicts trunk commits only when no branches have them in their ancestry", () => {
		const runtime = new MockFluidDataStoreRuntime();
		const sharedObject = new TestSharedTreeCore(runtime);
		const factory = new MockContainerRuntimeFactory();
		factory.createContainerRuntime(runtime);
		sharedObject.connect({
			deltaConnection: runtime.createDeltaConnection(),
			objectStorage: new MockStorage(),
		});
		const tree = sharedObject.kernel;

		// The following scenario tests that branches are tracked across rebases and untracked after disposal.
		// Calling `factory.processAllMessages()` will result in the minimum sequence number being set to the the
		// sequence number just before the most recently received changed. Thus, eviction from this point of view
		// is "off by one"; a commit is only evicted once another commit is sequenced after it.
		// Eviction is performed up to the trunk commit that no branch has as its trunk base.
		// Additionally, by policy, the base commit of the trunk is never evicted, which adds another "off by one".
		//
		//                                            trunk: [seqNum1, (branchBaseA, branchBaseB, ...), seqNum2, ...]
		changeTree(tree);
		factory.processAllMessages(); //                     [1]
		assert.equal(getTrunkLength(tree), 1);
		const branch1 = tree.getLocalBranch().fork();
		const branch2 = tree.getLocalBranch().fork();
		const branch3 = branch2.fork();
		changeTree(tree);
		factory.processAllMessages(); //                     [x (b1, b2, b3), 2]
		changeTree(tree);
		factory.processAllMessages(); //                     [x (b1, b2, b3), 2, 3]
		assert.equal(getTrunkLength(tree), 3);
		branch1.dispose(); //                                [x (b2, b3), 2, 3]
		assert.equal(getTrunkLength(tree), 3);
		branch2.dispose(); //                                [x (b3), 2, 3]
		assert.equal(getTrunkLength(tree), 3);
		branch3.dispose(); //                                [x, x, 3]
		assert.equal(getTrunkLength(tree), 1);
		const branch4 = tree.getLocalBranch().fork(); //     [x, x, 3 (b4)]
		changeTree(tree);
		changeTree(tree);
		factory.processAllMessages(); //                     [x, x, x (b4), 4, 5]
		assert.equal(getTrunkLength(tree), 3);
		const branch5 = tree.getLocalBranch().fork(); //     [x, x, x (b4), 4, 5 (b5)]
		branch4.rebaseOnto(branch5); //                      [x, x, x, 4, 5 (b4, b5)]
		branch4.dispose(); //                                [x, x, x, 4, 5 (b5)]
		assert.equal(getTrunkLength(tree), 2);
		changeTree(tree);
		factory.processAllMessages(); //                     [x, x, x, x, 5 (b5), 6]
		assert.equal(getTrunkLength(tree), 2);
		changeTree(tree);
		branch5.dispose(); //                                [x, x, x, x, x, x, 7]
		assert.equal(getTrunkLength(tree), 1);
	});

	/**
	 * This test triggered 0x4a6 at the time of writing, as rebasing tree2's final edit over tree1's final edit
	 * didn't properly track state related to the detached node the edit affects.
	 *
	 * This test should basically be covered by lower-level editing tests now
	 * (see "can rebase a node replacement and a dependent edit to the new node incrementally")
	 * but for now is kept here for slightly higher e2e coverage for this sort of thing.
	 */
	it("Can rebase and process edits to detached portions of the tree", async () => {
		const containerRuntimeFactory = new MockContainerRuntimeFactory();
		const dataStoreRuntime1 = new MockFluidDataStoreRuntime();
		const dataStoreRuntime2 = new MockFluidDataStoreRuntime();
		const factory = SharedTreeTestFactory.build(() => {});

		containerRuntimeFactory.createContainerRuntime(dataStoreRuntime1);
		containerRuntimeFactory.createContainerRuntime(dataStoreRuntime2);
		const tree1 = factory.create(dataStoreRuntime1, "A");
		tree1.connect({
			deltaConnection: dataStoreRuntime1.createDeltaConnection(),
			objectStorage: new MockStorage(),
		});

		const sf = new SchemaFactory("0x4a6 repro");
		class TestNode extends sf.objectRecursive("test node", {
			child: sf.optionalRecursive([() => TestNode, sf.number]),
		}) {}

		const tree2 = await factory.load(
			dataStoreRuntime2,
			"B",
			{
				deltaConnection: dataStoreRuntime2.createDeltaConnection(),
				objectStorage: MockStorage.createFromSummary(
					tree1.kernel.summarizeCore(mockSerializer).summary,
				),
			},
			factory.attributes,
		);

		const view1 = tree1.viewWith(
			new TreeViewConfiguration({ schema: TestNode, enableSchemaValidation }),
		);
		view1.initialize(new TestNode({}));
		containerRuntimeFactory.processAllMessages();
		const view2 = tree2.viewWith(
			new TreeViewConfiguration({ schema: TestNode, enableSchemaValidation }),
		);

		view2.root = new TestNode({});
		view1.root = new TestNode({});
		assert(Tree.is(view2.root, TestNode), "Expected set operation to set root node");
		view2.root.child = 42;
		view1.root = new TestNode({});
		view2.root.child = 43;
		containerRuntimeFactory.processAllMessages();
		assert.deepEqual(tree1.contentSnapshot().tree, [
			{
				type: TestNode.identifier,
			},
		]);
		assert.deepEqual(tree2.contentSnapshot().tree, [
			{
				type: TestNode.identifier,
			},
		]);
	});

	it("Tolerates aborting an outer transaction", async () => {
		const enricher = new TestTreeProviderLite(2);
		const view1 = enricher.trees[0].viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);
		view1.initialize(["A", "B"]);
		enricher.synchronizeMessages();
		const view2 = enricher.trees[1].viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);

		const root1 = view1.root;
		const root2 = view2.root;

		Tree.runTransaction(root1, () => {
			// Remove A as part of the aborted transaction
			root1.removeAt(0);
			Tree.runTransaction(root1, () => {
				// Remove B as part of the committed inner transaction
				root1.removeAt(0);
			});
			return Tree.runTransaction.rollback;
		});

		enricher.synchronizeMessages();
		assert.deepEqual([...root1], ["A", "B"]);
		assert.deepEqual([...root2], ["A", "B"]);

		// Make additional changes to ensure that all changes from the previous transactions were flushed
		// and that future edits that require refreshers work as expected.
		const { undoStack, redoStack, unsubscribe } = createTestUndoRedoStacks(
			enricher.trees[0].kernel.checkout.events,
		);
		Tree.runTransaction(root1, () => {
			root1.insertAtEnd("C");
		});
		enricher.synchronizeMessages();
		assert.deepEqual([...root1], ["A", "B", "C"]);
		assert.deepEqual([...root2], ["A", "B", "C"]);

		(undoStack.pop() ?? assert.fail("Expected undo")).revert();
		enricher.synchronizeMessages();
		assert.deepEqual([...root1], ["A", "B"]);
		assert.deepEqual([...root2], ["A", "B"]);

		// This redo operation requires a refresher.
		(redoStack.pop() ?? assert.fail("Expected redo")).revert();
		enricher.synchronizeMessages();
		assert.deepEqual([...root1], ["A", "B", "C"]);
		assert.deepEqual([...root2], ["A", "B", "C"]);
		unsubscribe();
	});

	it("Tolerates aborting an inner transaction", async () => {
		const enricher = new TestTreeProviderLite(2);
		const view1 = enricher.trees[0].viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);
		view1.initialize(["A", "B"]);
		enricher.synchronizeMessages();
		const view2 = enricher.trees[1].viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);

		const root1 = view1.root;
		const root2 = view2.root;

		Tree.runTransaction(root1, () => {
			// Remove A as part of the committed transaction
			root1.removeAt(0);
			Tree.runTransaction(root1, () => {
				// Remove B as part of the aborted transaction
				root1.removeAt(0);
				return Tree.runTransaction.rollback;
			});
		});

		assert.deepEqual([...root1], ["B"]);
		assert.deepEqual([...root2], ["A", "B"]);

		enricher.synchronizeMessages();

		assert.deepEqual([...root1], ["B"]);
		assert.deepEqual([...root2], ["B"]);

		// Make additional changes to ensure that all changes from the previous transactions were flushed
		// and that future edits that require refreshers work as expected.
		const { undoStack, redoStack, unsubscribe } = createTestUndoRedoStacks(
			enricher.trees[0].kernel.checkout.events,
		);
		Tree.runTransaction(root1, () => {
			root1.insertAtEnd("C");
		});
		enricher.synchronizeMessages();
		assert.deepEqual([...root1], ["B", "C"]);
		assert.deepEqual([...root2], ["B", "C"]);

		(undoStack.pop() ?? assert.fail("Expected undo")).revert();
		enricher.synchronizeMessages();
		assert.deepEqual([...root1], ["B"]);
		assert.deepEqual([...root2], ["B"]);

		// This redo operation requires a refresher.
		(redoStack.pop() ?? assert.fail("Expected redo")).revert();
		enricher.synchronizeMessages();
		assert.deepEqual([...root1], ["B", "C"]);
		assert.deepEqual([...root2], ["B", "C"]);
		unsubscribe();
	});

	describe("commit enrichment", () => {
		interface EnrichedCommit extends GraphCommit<ModularChangeset> {
			readonly original?: GraphCommit<ModularChangeset>;
		}

		class MockResubmitMachine implements ResubmitMachine<DefaultChangeset> {
			public readonly resubmitQueue: EnrichedCommit[] = [];
			public readonly sequencingLog: boolean[] = [];
			public readonly submissionLog: EnrichedCommit[] = [];
			public readonly resubmissionLog: GraphCommit<DefaultChangeset>[][] = [];

			private prepareForResubmit(toResubmit: readonly GraphCommit<ModularChangeset>[]): void {
				assert.equal(this.resubmitQueue.length, 0);
				assert.equal(toResubmit.length, this.submissionLog.length);
				this.resubmitQueue.push(...[...toResubmit].map((c) => ({ ...c, original: c })));
				this.resubmissionLog.push([...toResubmit]);
			}

			public getEnrichedCommit(
				revision: RevisionTag,
				getLocalCommits: () => readonly GraphCommit<ModularChangeset>[],
			): GraphCommit<ModularChangeset> | undefined {
				if (this.resubmitQueue.length === 0) {
					this.prepareForResubmit(getLocalCommits());
				}
				assert.equal(this.resubmitQueue.length > 0, true);
				const commit = this.resubmitQueue[0];
				assert.equal(commit.revision, revision);
				return commit;
			}

			public onCommitSubmitted(commit: GraphCommit<ModularChangeset>): void {
				const toResubmit = this.resubmitQueue.shift();
				if (toResubmit !== commit) {
					this.resubmitQueue.shift();
				}
				this.submissionLog.push(commit);
			}

			public onSequencedCommitApplied(revision: RevisionTag, isLocal: boolean): void {
				this.sequencingLog.push(isLocal);
			}

			public onCommitRollback(): void {
				throw new Error("not implemented");
			}
		}

		interface Enrichment<T extends object> {
			readonly input: T;
			readonly output: T;
		}

		class MockChangeEnricher<T extends object> implements ChangeEnricher<T> {
			// These counters are used to verify that the commit enricher does not perform unnecessary work
			public enriched = 0;
			public applied = 0;
			public calls = 0;

			public enrichmentLog: Enrichment<T>[] = [];

			public resetCounters(): void {
				this.enriched = 0;
				this.applied = 0;
				this.calls = 0;
			}

			public enrich(context: GraphCommit<T>, commits: readonly TaggedChange<T>[]): T[] {
				this.calls++;
				const enriched: T[] = [];
				for (const { change } of commits) {
					const output = { ...change };
					this.enrichmentLog.push({ input: change, output });
					enriched.push(output);
					this.enriched++;
				}
				return enriched;
			}
		}

		it("notifies the ResubmitMachine of submitted and sequenced commits", () => {
			const enricher = new MockChangeEnricher<ModularChangeset>();
			const machine = new MockResubmitMachine();
			const tree = createTreeSharedObject([], {
				enricher,
				resubmitMachine: machine,
			});
			const containerRuntimeFactory = new MockContainerRuntimeFactory();
			const dataStoreRuntime1 = new MockFluidDataStoreRuntime();
			containerRuntimeFactory.createContainerRuntime(dataStoreRuntime1);
			tree.connect({
				deltaConnection: dataStoreRuntime1.createDeltaConnection(),
				objectStorage: new MockStorage(),
			});

			assert.equal(machine.submissionLog.length, 0);
			assert.equal(machine.sequencingLog.length, 0);
			changeTree(tree.kernel);
			assert.equal(machine.submissionLog.length, 1);
			assert.equal(machine.sequencingLog.length, 0);
			containerRuntimeFactory.processAllMessages();
			assert.equal(machine.submissionLog.length, 1);
			assert.deepEqual(machine.sequencingLog, [true]);
		});

		it("enriches commits on first submit", () => {
			const enricher = new MockChangeEnricher<ModularChangeset>();
			const machine = new MockResubmitMachine();
			const tree = createTreeSharedObject([], {
				enricher,
				resubmitMachine: machine,
			});
			const containerRuntimeFactory = new MockContainerRuntimeFactory();
			const dataStoreRuntime1 = new MockFluidDataStoreRuntime();
			containerRuntimeFactory.createContainerRuntime(dataStoreRuntime1);
			tree.connect({
				deltaConnection: dataStoreRuntime1.createDeltaConnection(),
				objectStorage: new MockStorage(),
			});
			assert.equal(enricher.enrichmentLog.length, 0);
			changeTree(tree.kernel);
			assert.equal(enricher.enrichmentLog.length, 1);
			assert.equal(machine.submissionLog.length, 1);
			assert.equal(enricher.enrichmentLog[0].input, tree.getLocalBranch().getHead().change);
			assert.equal(enricher.enrichmentLog[0].output, machine.submissionLog[0].change);
		});

		it("enriches transactions on first submit", () => {
			const enricher = new MockChangeEnricher<ModularChangeset>();
			const machine = new MockResubmitMachine();
			const tree = createTreeSharedObject([], {
				enricher,
				resubmitMachine: machine,
			});
			const containerRuntimeFactory = new MockContainerRuntimeFactory();
			const dataStoreRuntime1 = new MockFluidDataStoreRuntime();
			containerRuntimeFactory.createContainerRuntime(dataStoreRuntime1);
			tree.connect({
				deltaConnection: dataStoreRuntime1.createDeltaConnection(),
				objectStorage: new MockStorage(),
			});
			tree.transaction.start();
			assert.equal(enricher.enrichmentLog.length, 0);
			changeTree(tree.kernel);
			assert.equal(enricher.enrichmentLog.length, 0);
			changeTree(tree.kernel);
			assert.equal(enricher.enrichmentLog.length, 0);
			tree.transaction.commit();
			assert.equal(enricher.enrichmentLog.length, 1);
			assert.equal(machine.submissionLog.length, 1);
			assert.equal(
				enricher.enrichmentLog[0].input,
				tree.transaction.activeBranch.getHead().change,
			);
			assert.equal(enricher.enrichmentLog[0].output, machine.submissionLog[0].change);
		});

		it("handles aborted outer transaction", () => {
			const enricher = new MockChangeEnricher<ModularChangeset>();
			const machine = new MockResubmitMachine();
			const tree = createTreeSharedObject([], {
				enricher,
				resubmitMachine: machine,
			});
			const containerRuntimeFactory = new MockContainerRuntimeFactory();
			const dataStoreRuntime1 = new MockFluidDataStoreRuntime();
			containerRuntimeFactory.createContainerRuntime(dataStoreRuntime1);
			tree.connect({
				deltaConnection: dataStoreRuntime1.createDeltaConnection(),
				objectStorage: new MockStorage(),
			});
			tree.transaction.start();
			changeTree(tree.kernel);
			tree.transaction.abort();
			assert.equal(enricher.enrichmentLog.length, 0);
			assert.equal(machine.submissionLog.length, 0);
		});

		it("update commit enrichments on re-submit", () => {
			const enricher = new MockChangeEnricher<ModularChangeset>();
			const machine = new MockResubmitMachine();
			const tree = createTreeSharedObject([], {
				enricher,
				resubmitMachine: machine,
			});
			const containerRuntimeFactory = new MockContainerRuntimeFactoryForReconnection();
			const dataStoreRuntime1 = new MockFluidDataStoreRuntime();
			const runtime = containerRuntimeFactory.createContainerRuntime(dataStoreRuntime1);
			tree.connect({
				deltaConnection: dataStoreRuntime1.createDeltaConnection(),
				objectStorage: new MockStorage(),
			});
			runtime.connected = false;
			assert.equal(enricher.enrichmentLog.length, 0);
			changeTree(tree.kernel);
			changeTree(tree.kernel);
			assert.equal(enricher.enrichmentLog.length, 2);
			assert.equal(machine.resubmitQueue.length, 0);
			assert.equal(machine.submissionLog.length, 2);
			assert.equal(machine.sequencingLog.length, 0);
			runtime.connected = true;

			assert.equal(machine.resubmissionLog.length, 1);
			assert.equal(machine.resubmissionLog[0].length, 2);
			assert.equal(machine.resubmitQueue.length, 0);
			assert.equal(machine.submissionLog.length, 4);
			assert.equal(machine.submissionLog[2].original, machine.resubmissionLog[0][0]);
			assert.equal(machine.submissionLog[3].original, machine.resubmissionLog[0][1]);
			assert.equal(machine.sequencingLog.length, 0);
			containerRuntimeFactory.processAllMessages();
			assert.equal(machine.sequencingLog.length, 2);
		});
	});

	function isSummaryTree(summaryObject: SummaryObject): summaryObject is ISummaryTree {
		return summaryObject.type === SummaryType.Tree;
	}

	interface MockSummarizableEvents extends IEvent {
		(event: "loaded", listener: (blobContents?: string) => void): void;
		(event: "summarize" | "summarizeAttached" | "gcRequested"): void;
	}

	class MockSummarizable
		extends TypedEventEmitter<MockSummarizableEvents>
		implements Summarizable
	{
		public static readonly blobKey = "MockIndexBlobKey";
		public static readonly blobContents = "MockIndexBlobContent";

		public constructor(
			public readonly key = "MockIndexsummarizable",
			public readonly loadDependencies: readonly Summarizable[] = [],
		) {
			super();
		}

		public async load(
			services: IChannelStorageService,
			parse: SummaryElementParser,
		): Promise<void> {
			if (await services.contains(MockSummarizable.blobKey)) {
				const blob = await services.readBlob(MockSummarizable.blobKey);
				const blobContents = parse(IsoBuffer.from(blob).toString());
				this.emit("loaded", blobContents);
			} else {
				this.emit("loaded");
			}
		}

		public summarize(props: {
			stringify: SummaryElementStringifier;
			fullTree?: boolean | undefined;
			trackState?: boolean | undefined;
			telemetryContext?: ITelemetryContext | undefined;
		}): ISummaryTreeWithStats {
			this.emit("summarizeAttached");
			return this.summarizeCore(props.stringify);
		}

		private summarizeCore(stringify: SummaryElementStringifier): ISummaryTreeWithStats {
			this.emit("summarize");
			return createSingleBlobSummary(
				MockSummarizable.blobKey,
				stringify(MockSummarizable.blobContents),
			);
		}

		public getGCData(fullGC?: boolean | undefined): IGarbageCollectionData {
			this.emit("gcRequested");
			return { gcNodes: {} };
		}
	}
});

/** Makes an arbitrary change to the given tree */
function changeTree<TChange, TEditor extends DefaultEditBuilder, TChangeProcessingContext>(
	tree: SharedTreeCore<TEditor, TChange, TChangeProcessingContext>,
): void {
	const field = tree.getEditor().sequenceField({ parent: undefined, field: rootFieldKey });
	field.insert(0, chunkFromJsonableTrees([{ type: brand("Node"), value: 42 }]));
}

/** Returns the length of the trunk branch in the given tree. Acquired via unholy cast; use for glass-box tests only. */
function getTrunkLength<TEditor extends ChangeFamilyEditor, TChange, TChangeProcessingContext>(
	tree: SharedTreeCore<TEditor, TChange, TChangeProcessingContext>,
): number {
	const { editManager } = tree as unknown as {
		editManager: EditManager<TEditor, TChange>;
	};
	assert(
		editManager !== undefined,
		"EditManager in SharedTreeCore has been moved/deleted. Please update glass box tests.",
	);
	return editManager.getTrunkChanges("main").length;
}
