/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { SummaryType } from "@fluidframework/driver-definitions";
import { FlushMode } from "@fluidframework/runtime-definitions/internal";
import {
	MockContainerRuntimeFactory,
	MockFluidDataStoreRuntime,
	MockStorage,
} from "@fluidframework/test-runtime-utils/internal";

import { currentVersion } from "../../codec/index.js";
import { rootFieldKey } from "../../core/index.js";
import { TreeCompressionStrategy, TreeStatus } from "../../feature-libraries/index.js";
import { SchemaFactory, TreeViewConfiguration } from "../../simple-tree/index.js";
import { configuredSharedTree } from "../../treeFactory.js";
import { TestAnchor } from "../testAnchor.js";
import {
	SharedTreeTestFactory,
	StringArray,
	TestTreeProviderLite,
	createTestUndoRedoStacks,
} from "../utils.js";

const enableSchemaValidation = true;

describe("Repair Data", () => {
	for (const [retainHistory, expectedRemoved] of [
		[false, 1],
		[2, 1],
		[3, 2],
		[true, 2],
	] as const) {
		it(`summarizes repair data for shared history, not local undo (retainHistory: ${retainHistory})`, async () => {
			const factory = SharedTreeTestFactory.build(() => {}, undefined, {
				retainHistory,
				minVersionForCollab: currentVersion,
			});
			const runtimes = new MockContainerRuntimeFactory();
			const sourceRuntime = new MockFluidDataStoreRuntime();
			const peerRuntime = new MockFluidDataStoreRuntime();
			runtimes.createContainerRuntime(sourceRuntime);
			runtimes.createContainerRuntime(peerRuntime);
			const source = factory.create(sourceRuntime, "source");
			source.connect({
				deltaConnection: sourceRuntime.createDeltaConnection(),
				objectStorage: new MockStorage(),
			});
			const config = new TreeViewConfiguration({ schema: StringArray });
			const view = source.viewWith(config);
			view.initialize(["old", "recent", "kept"]);
			runtimes.processAllMessages();
			const { undoStack, unsubscribe } = createTestUndoRedoStacks(
				source.kernel.checkout.events,
			);
			view.root.removeAt(0);
			runtimes.processAllMessages();
			const undo = undoStack.pop() ?? assert.fail("Expected deletion revertible");
			unsubscribe();
			view.root.insertAtEnd("new");
			runtimes.processAllMessages();
			view.root.removeAt(0);
			runtimes.processAllMessages();

			const { summary } = await source.summarize();
			const peer = await factory.load(
				peerRuntime,
				"peer",
				{
					deltaConnection: peerRuntime.createDeltaConnection(),
					objectStorage: MockStorage.createFromSummary(summary),
				},
				factory.attributes,
			);
			const peerView = peer.viewWith(config);
			assert.equal(source.kernel.checkout.getRemovedRoots().length, 2);
			assert.equal(peer.kernel.checkout.getRemovedRoots().length, expectedRemoved);
			assert.deepEqual([...peerView.root], ["kept", "new"]);

			undo.revert();
			runtimes.processAllMessages();
			assert.deepEqual([...view.root], ["old", "kept", "new"]);
			assert.deepEqual([...peerView.root], [...view.root]);
		});
	}

	it("re-encodes an incrementally summarized subtree restored after its repair field was omitted", async () => {
		const sf = new SchemaFactory("repair");
		class Entry extends sf.object("Entry", { payload: sf.map(sf.string) }) {}
		class Root extends sf.object("Root", { entries: sf.array(Entry), version: sf.number }) {}
		const factory = SharedTreeTestFactory.build(() => {}, undefined, {
			minVersionForCollab: currentVersion,
			treeEncodeType: TreeCompressionStrategy.CompressedIncremental,
			shouldEncodeIncrementally: (_type, key) => key === "payload",
		});
		const provider = new TestTreeProviderLite(1, factory);
		const [tree] = provider.trees;
		const view = tree.viewWith(new TreeViewConfiguration({ schema: Root }));
		view.initialize({
			entries: [{ payload: { x: "removed" } }, { payload: { x: "kept" } }],
			version: 0,
		});
		provider.synchronizeMessages();
		const { undoStack, unsubscribe } = createTestUndoRedoStacks(tree.kernel.checkout.events);
		view.root.entries.removeAt(0);
		const undo = undoStack.pop() ?? assert.fail("Expected deletion revertible");
		unsubscribe();
		const summarize = async (latestSummarySequenceNumber: number) => {
			provider.synchronizeMessages();
			const { summary } = await tree.summarize(false, true, undefined, {
				summarySequenceNumber: provider.sequenceNumber,
				latestSummarySequenceNumber,
				summaryPath: "",
			});
			const indexes = summary.tree.indexes;
			assert(indexes.type === SummaryType.Tree);
			const forest = indexes.tree.Forest;
			assert(forest.type === SummaryType.Tree);
			return Object.values(forest.tree).filter((entry) => entry.type !== SummaryType.Blob);
		};
		const initial = await summarize(-1);
		assert.equal(initial.length, 2);
		const initialSequence = provider.sequenceNumber;
		view.root.version = 1;
		provider.synchronizeMessages();
		view.root.version = 2;
		const omitted = await summarize(initialSequence);
		const omittedSequence = provider.sequenceNumber;
		assert.equal(omitted.length, 1);
		const [kept] = omitted;
		assert(kept.type === SummaryType.Handle);
		undo.revert();
		const restored = await summarize(omittedSequence);
		assert.equal(restored.length, 2);
		assert.deepEqual(
			restored.filter((entry) => entry.type === SummaryType.Handle),
			[kept],
		);
	});

	describe("is destroyed when", () => {
		it("the collab window progresses far enough", () => {
			const provider = new TestTreeProviderLite(2);
			const view1 = provider.trees[0].kernel.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			view1.initialize(["A", "B", "C", "D"]);

			// make sure that revertibles are created
			const { unsubscribe } = createTestUndoRedoStacks(view1.checkout.events);

			provider.synchronizeMessages();
			const view2 = provider.trees[1].kernel.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);

			// get anchors on the peer to the nodes we're removing
			const anchorAOnTree2 = TestAnchor.fromValue(view2.checkout.forest, "A");
			const anchorBOnTree2 = TestAnchor.fromValue(view2.checkout.forest, "B");

			// remove in first tree
			view1.root.removeRange(0, 2);

			provider.synchronizeMessages();
			const removeSequenceNumber = provider.sequenceNumber;
			assert.deepEqual([...view1.root], ["C", "D"]);
			assert.deepEqual([...view2.root], ["C", "D"]);
			assert.equal(view2.checkout.getRemovedRoots().length, 2);

			// check the detached field on the peer
			assert.equal(anchorAOnTree2.treeStatus, TreeStatus.Removed);
			assert.equal(anchorBOnTree2.treeStatus, TreeStatus.Removed);

			advanceCollabWindow(provider, removeSequenceNumber);

			assert.deepEqual([...view1.root], ["C", "D"]);
			assert.deepEqual([...view2.root], ["C", "D"]);

			// check that the repair data on the peer is destroyed
			assert.equal(anchorAOnTree2.treeStatus, TreeStatus.Deleted);
			assert.equal(anchorBOnTree2.treeStatus, TreeStatus.Deleted);

			assert.equal(view2.checkout.getRemovedRoots().length, 0);

			unsubscribe();
		});

		it("the collab window progresses far enough after a rebase", () => {
			const provider = new TestTreeProviderLite(2);
			const view1 = provider.trees[0].kernel.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			view1.initialize(["A", "B", "C", "D"]);

			provider.synchronizeMessages();
			const view2 = provider.trees[1].kernel.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);

			view1.root.insertAt(1, "x");
			assert.deepEqual([...view1.root], ["A", "x", "B", "C", "D"]);

			// get an anchor on the peer to the node we're removing
			const anchorCOnview2 = TestAnchor.fromValue(view2.checkout.forest, "C");

			view2.root.removeAt(2);
			assert.deepEqual([...view2.root], ["A", "B", "D"]);

			// Syncing will cause view2 to rebase its local changes
			provider.synchronizeMessages();

			const removeSequenceNumber = provider.sequenceNumber;
			assert.deepEqual([...view1.root], ["A", "x", "B", "D"]);
			assert.deepEqual([...view2.root], ["A", "x", "B", "D"]);
			assert.equal(view2.checkout.getRemovedRoots().length, 1);

			// check the detached field on the peer
			assert.equal(anchorCOnview2.treeStatus, TreeStatus.Removed);

			advanceCollabWindow(provider, removeSequenceNumber);

			assert.deepEqual([...view1.root], ["A", "x", "B", "D"]);
			assert.deepEqual([...view2.root], ["A", "x", "B", "D"]);

			// check that the repair data on the peer is destroyed
			assert.equal(anchorCOnview2.treeStatus, TreeStatus.Deleted);
		});

		it("the corresponding revertible is disposed", () => {
			const provider = new TestTreeProviderLite(1);
			const view1 = provider.trees[0].kernel.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			view1.initialize(["A", "B", "C", "D"]);

			// make sure that revertibles are created
			const { undoStack, unsubscribe } = createTestUndoRedoStacks(view1.checkout.events);

			// get anchors to the nodes we're removing
			const anchorAOnTree1 = TestAnchor.fromValue(view1.checkout.forest, "A");
			const anchorBOnTree1 = TestAnchor.fromValue(view1.checkout.forest, "B");

			// remove in first tree
			view1.root.removeRange(0, 2);
			provider.synchronizeMessages();
			const removeSequenceNumber = provider.sequenceNumber;

			assert.deepEqual([...view1.root], ["C", "D"]);

			advanceCollabWindow(provider, removeSequenceNumber);

			// The nodes should not have been deleted yet because the revertible is still active
			assert.equal(anchorAOnTree1.treeStatus, TreeStatus.Removed);
			assert.equal(anchorBOnTree1.treeStatus, TreeStatus.Removed);
			assert.equal(view1.checkout.getRemovedRoots().length, 2);

			// dispose the revertible
			undoStack[0].dispose();

			// check that the repair data on the first tree is destroyed
			assert.equal(anchorAOnTree1.treeStatus, TreeStatus.Deleted);
			assert.equal(anchorBOnTree1.treeStatus, TreeStatus.Deleted);
			assert.equal(view1.checkout.getRemovedRoots().length, 0);

			unsubscribe();
		});

		it("the corresponding revertible is disposed with grouped batching", () => {
			const provider = new TestTreeProviderLite(
				1,
				undefined /* factory */,
				undefined /* useDeterministicSessionIds */,
				FlushMode.TurnBased,
			);
			const tree1 = provider.trees[0];
			const view1 = tree1.kernel.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			view1.initialize(["A", "B"]);

			// make sure that revertibles are created
			const { undoStack, unsubscribe } = createTestUndoRedoStacks(view1.checkout.events);

			// get anchors to the nodes we're removing
			const anchorAOnTree1 = TestAnchor.fromValue(view1.checkout.forest, "A");

			// remove in first tree
			view1.root.removeRange(0, 1);

			provider.synchronizeMessages();
			const removeSequenceNumber = provider.sequenceNumber;

			assert.deepEqual([...view1.root], ["B"]);

			advanceCollabWindow(provider, removeSequenceNumber);

			// The nodes should not have been deleted yet because the revertible is still active
			assert.equal(anchorAOnTree1.treeStatus, TreeStatus.Removed);
			assert.equal(view1.checkout.getRemovedRoots().length, 1);

			// dispose the revertible
			undoStack[0].dispose();

			// check that the repair data on the first tree is destroyed
			assert.equal(anchorAOnTree1.treeStatus, TreeStatus.Deleted);
			assert.equal(view1.checkout.getRemovedRoots().length, 0);

			unsubscribe();
		});

		it("created in a transaction with an aborted nested transaction", () => {
			const provider = new TestTreeProviderLite(1);
			const view1 = provider.trees[0].kernel.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			view1.initialize(["A", "B", "C", "D"]);

			// get an anchor on the peer to the node we're removing
			const anchorA = TestAnchor.fromValue(view1.checkout.forest, "A");
			const anchorB = TestAnchor.fromValue(view1.checkout.forest, "B");

			// remove in first tree in a transaction
			view1.checkout.transaction.start();
			view1.root.removeAt(0);
			view1.checkout.transaction.start();
			view1.root.removeAt(0);
			assert.equal(anchorA.treeStatus, TreeStatus.Removed);
			assert.equal(anchorB.treeStatus, TreeStatus.Removed);

			view1.checkout.transaction.abort();
			view1.checkout.transaction.commit();

			assert.equal(anchorA.treeStatus, TreeStatus.Removed);
			assert.equal(anchorB.treeStatus, TreeStatus.InDocument);

			provider.synchronizeMessages();
			const removeSequenceNumber = provider.sequenceNumber;
			assert.deepEqual([...view1.root], ["B", "C", "D"]);
			assert.equal(view1.checkout.getRemovedRoots().length, 1);

			advanceCollabWindow(provider, removeSequenceNumber);

			assert.deepEqual([...view1.root], ["B", "C", "D"]);

			assert.equal(anchorA.treeStatus, TreeStatus.Deleted);
			assert.equal(anchorB.treeStatus, TreeStatus.InDocument);
			assert.equal(view1.checkout.getRemovedRoots().length, 0);
		});
	});

	describe("is not destroyed when", () => {
		it("still relevant due to branches", () => {
			const provider = new TestTreeProviderLite(2);
			const view1 = provider.trees[0].kernel.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			view1.initialize(["A", "B", "C", "D"]);

			provider.synchronizeMessages();
			const view2 = provider.trees[1].kernel.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);

			// create a fork before the creation of the repair data
			const _ = view2.checkout.fork();

			// get an anchor on the peer to the node we're removing
			const anchorAOnTree2 = TestAnchor.fromValue(view2.checkout.forest, "A");

			// remove in first tree
			view1.root.removeAt(0);

			provider.synchronizeMessages();
			const removeSequenceNumber = provider.sequenceNumber;
			assert.deepEqual([...view1.root], ["B", "C", "D"]);
			assert.deepEqual([...view2.root], ["B", "C", "D"]);

			// check the detached field on the peer
			assert.equal(anchorAOnTree2.treeStatus, TreeStatus.Removed);
			assert.equal(view2.checkout.getRemovedRoots().length, 1);

			advanceCollabWindow(provider, removeSequenceNumber);

			assert.deepEqual([...view1.root], ["B", "C", "D"]);
			assert.deepEqual([...view2.root], ["B", "C", "D"]);

			// check that the repair data on the peer is not destroyed
			assert.equal(anchorAOnTree2.treeStatus, TreeStatus.Removed);
			assert.equal(view2.checkout.getRemovedRoots().length, 1);
		});

		it("still relevant due to revertibles", () => {
			const provider = new TestTreeProviderLite(2);
			const view1 = provider.trees[0].kernel.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			view1.initialize(["A", "B", "C", "D"]);

			// make sure that revertibles are created
			const { unsubscribe } = createTestUndoRedoStacks(view1.checkout.events);

			provider.synchronizeMessages();
			const view2 = provider.trees[1].kernel.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);

			// get an anchor to the node we're removing
			const anchorAOnTree1 = TestAnchor.fromValue(view1.checkout.forest, "A");

			// get an anchor on the peer to the node we're removing
			const anchorAOnTree2 = TestAnchor.fromValue(view2.checkout.forest, "A");

			// remove in first tree
			view1.root.removeAt(0);

			provider.synchronizeMessages();
			const removeSequenceNumber = provider.sequenceNumber;
			assert.deepEqual([...view1.root], ["B", "C", "D"]);
			assert.deepEqual([...view2.root], ["B", "C", "D"]);

			// check the detached field on the first tree
			assert.equal(anchorAOnTree1.treeStatus, TreeStatus.Removed);
			assert.equal(view1.checkout.getRemovedRoots().length, 1);

			advanceCollabWindow(provider, removeSequenceNumber);

			assert.deepEqual([...view1.root], ["B", "C", "D"]);
			assert.deepEqual([...view2.root], ["B", "C", "D"]);

			// check that the repair data on the first tree is not destroyed
			assert.equal(anchorAOnTree1.treeStatus, TreeStatus.Removed);
			assert.equal(view1.checkout.getRemovedRoots().length, 1);

			// check that the repair data on the second tree is destroyed
			assert.equal(anchorAOnTree2.treeStatus, TreeStatus.Deleted);
			assert.equal(view2.checkout.getRemovedRoots().length, 0);

			unsubscribe();
		});
	});

	/**
	 * This test exercises a refresher case that demonstrates the need for range-aware handling of composed refreshers.
	 * See `composeRefreshers` for more information.
	 */
	it("restores concurrently edited lists exactly once on a peer that trimmed them", () => {
		const provider = new TestTreeProviderLite(
			2,
			configuredSharedTree({ minVersionForCollab: currentVersion }).getFactory(),
			undefined,
			FlushMode.TurnBased,
		);
		const config = new TreeViewConfiguration({
			schema: new SchemaFactory("repair data").array(StringArray),
			enableSchemaValidation,
		});
		const [sender, peer] = provider.trees.map((tree) => tree.kernel.viewWith(config));
		sender.initialize([["A"], ["B"], ["C"]]);
		provider.synchronizeMessages();

		const fork = sender.fork();
		fork.runTransaction(() => {
			fork.root[0].insertAtEnd("x");
			fork.root[1].insertAtEnd("y");
		});
		const { undoStack, unsubscribe } = createTestUndoRedoStacks(sender.checkout.events);
		sender.root.removeRange(0, 3);
		const undoDeletion = undoStack.pop() ?? assert.fail("Expected deletion revertible");
		provider.synchronizeMessages();
		advanceCollabWindow(provider, provider.sequenceNumber);
		assert.equal(peer.checkout.getRemovedRoots().length, 0);

		// Deliver the edits to the detached lists and the undo in one batch so the peer composes their refreshers.
		sender.merge(fork);
		undoDeletion.revert();
		provider.synchronizeMessages();

		const expected = [["A", "x"], ["B", "y"], ["C"]];
		for (const view of [sender, peer]) {
			assert.deepEqual(
				Array.from(view.root, (list) => [...list]),
				expected,
			);
		}
		unsubscribe();
	});

	it("is only destroyed in the forest for trimmed commits that have it", () => {
		const provider = new TestTreeProviderLite(2);
		const config = new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation });
		const view1 = provider.trees[0].kernel.viewWith(config);
		view1.initialize(["A"]);
		provider.synchronizeMessages();
		const view2 = provider.trees[1].kernel.viewWith(config);

		const forest = view2.checkout.forest;
		let visitors = 0;
		const acquireVisitor = forest.acquireVisitor.bind(forest);
		forest.acquireVisitor = () => {
			visitors++;
			return acquireVisitor();
		};

		view1.root.removeAt(0);
		provider.synchronizeMessages();
		assert.equal(view2.checkout.getRemovedRoots().length, 1);

		const insertCount = 5;
		for (let index = 0; index < insertCount; index++) {
			view1.root.insertAtEnd(`${index}`);
			provider.synchronizeMessages();
		}
		assert.deepEqual([...view2.root], ["0", "1", "2", "3", "4"]);
		assert.equal(view2.checkout.getRemovedRoots().length, 0);
		// Each applied commit takes one visitor, and destroying the removal's repair data takes one more.
		// Trimming the other commits, which have no repair data, takes none.
		assert.equal(visitors, 1 + insertCount + 1);
	});
});

function advanceCollabWindow(provider: TestTreeProviderLite, removeSequenceNumber: number) {
	provider.synchronizeMessages();
	while (provider.minimumSequenceNumber <= removeSequenceNumber) {
		for (const tree of provider.trees) {
			tree.kernel.getEditor().enterTransaction();
			tree.kernel.getEditor().addNodeExistsConstraint({
				parent: undefined,
				parentField: rootFieldKey,
				parentIndex: 0,
				detachedNodeId: undefined,
			});
			tree.kernel.getEditor().exitTransaction();
			provider.synchronizeMessages();
		}
	}
}
