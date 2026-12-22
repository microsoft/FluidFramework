/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { createEmitter } from "@fluid-internal/client-utils";
import {
	type IMockLoggerExt,
	TelemetryDataTag,
	createMockLoggerExt,
} from "@fluidframework/telemetry-utils/internal";
import { validateUsageError } from "@fluidframework/test-runtime-utils/internal";

import { asAlpha } from "../../api.js";
import {
	createAnnouncedVisitor,
	findAncestor,
	type GraphCommit,
	type Revertible,
	rootFieldKey,
	RevertibleStatus,
	CommitKind,
	EmptyKey,
	type NormalizedFieldUpPath,
	LeafNodeStoredSchema,
	makeDetachedFieldIndex,
	mapCursorField,
	offsetDetachId,
	type TreeNodeSchemaIdentifier,
	type TreeStoredSchema,
	TreeStoredSchemaRepository,
	ValueSchema,
} from "../../core/index.js";
import {
	defaultIncrementalEncodingPolicy,
	FieldKinds,
	MockNodeIdentifierManager,
} from "../../feature-libraries/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { ChunkedForest } from "../../feature-libraries/chunked-forest/chunkedForest.js";
import {
	ChangeProcessorApplicability,
	type BranchTrimmingEvents,
	type SquashingTransactionOptions,
} from "../../shared-tree-core/index.js";
import {
	Tree,
	CheckoutBase,
	TreeCheckout,
	BranchCheckout,
	type TreeCheckoutOptions,
	type ITreeCheckout,
	buildConfiguredForest,
	createTreeCheckout,
	type SharedTreeChange,
	forkAsBranchCheckout,
	ForestTypeOptimized,
} from "../../shared-tree/index.js";
import {
	createTransactionPostProcessor,
	type TransactionPostProcessorInternal,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../shared-tree/transactionPostProcessor.js";
import {
	SchematizingSimpleTreeView,
	ViewSlot,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../shared-tree/schematizingTreeView.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { SharedTreeChangeProcessingContext } from "../../shared-tree/sharedTreeChangeFamily.js";
import {
	getInnerNode,
	SchemaFactory,
	toUpgradeSchema,
	TreeViewConfiguration,
	TreeViewConfigurationAlpha,
	type ImplicitFieldSchema,
	type InsertableField,
	type InsertableTreeFieldFromImplicitField,
	type TransactionVoidResult,
	type UntypedTreeView,
} from "../../simple-tree/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { stringSchema } from "../../simple-tree/leafNodeSchema.js";
import { brand, Breakable } from "../../util/index.js";
import {
	StringArray,
	TestTreeProviderLite,
	buildTestForest,
	chunkFromJsonableTrees,
	createTestUndoRedoStacks,
	expectSchemaEqual,
	getView,
	mintRevisionTag,
	testIdCompressor,
	testRevisionTagCodec,
	validateViewConsistency,
	viewCheckout,
	SharedTreeTestFactory,
} from "../utils.js";

const rootField: NormalizedFieldUpPath = {
	parent: undefined,
	field: rootFieldKey,
};

const enableSchemaValidation = true;

function parseCodeArtifactDetails(details: unknown): Record<string, unknown> {
	assert(typeof details === "object" && details !== null, "Expected telemetry details.");
	assert(
		"tag" in details && details.tag === TelemetryDataTag.CodeArtifact,
		"Expected details to be tagged as a code artifact.",
	);
	assert(
		"value" in details && typeof details.value === "string",
		"Expected details to contain a JSON string.",
	);
	const parsed: unknown = JSON.parse(details.value);
	assert(
		typeof parsed === "object" && parsed !== null && !Array.isArray(parsed),
		"Expected details to contain a JSON object.",
	);
	return parsed as Record<string, unknown>;
}

const checkoutForks: {
	name: string;
	forkCheckout: (checkout: CheckoutBase) => CheckoutBase;
}[] = [
	{ name: "fork()", forkCheckout: (checkout) => checkout.fork() },
	{
		name: "forkWith()",
		forkCheckout: (checkout) => checkout.forkWith((options) => new TreeCheckout(options)),
	},
	{ name: "BranchCheckout", forkCheckout: forkAsBranchCheckout },
];

describe("sharedTreeView", () => {
	it("creates an editable ChunkedForest when no forest is supplied", () => {
		const checkout = createTreeCheckout(
			testIdCompressor,
			mintRevisionTag,
			testRevisionTagCodec,
		);
		assert(checkout.forest instanceof ChunkedForest);
		const view = checkout.viewWith(new TreeViewConfiguration({ schema: StringArray }));
		view.initialize(["a"]);
		view.root.insertAtEnd("b");
		assert.deepEqual([...view.root], ["a", "b"]);
		view.dispose();
		checkout.dispose();
	});

	describe("checkout extensibility", () => {
		class RetainedCheckout extends TreeCheckout {
			public override get disposesWithView(): boolean {
				return false;
			}

			public override fork(): RetainedCheckout {
				return this.forkWith(retainedCheckoutFactory);
			}
		}

		const retainedCheckoutFactory = (options: TreeCheckoutOptions): RetainedCheckout =>
			new RetainedCheckout(options);
		const config = new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation });

		it("constructs independent subclass forks that can be merged back", () => {
			const view = getView(config);
			view.initialize(["parent"]);
			const checkout = view.checkout.forkWith(retainedCheckoutFactory);
			const fork = checkout.fork();
			const branchView = checkout.viewWith(config);
			const forkView = fork.viewWith(config);
			forkView.root.insertAtEnd("child");
			assert.deepEqual([...branchView.root], ["parent"]);
			assert.deepEqual([...view.root], ["parent"]);
			forkView.dispose();
			assert.equal(fork.disposed, false);
			const nextForkView = fork.viewWith(config);
			assert.deepEqual([...nextForkView.root], ["parent", "child"]);
			nextForkView.dispose();
			checkout.merge(fork);
			assert.equal(fork.disposed, true);
			assert.deepEqual([...branchView.root], ["parent", "child"]);
			view.merge(branchView);
			assert.deepEqual([...view.root], ["parent", "child"]);
			assert.equal(checkout.disposed, true);
			view.dispose();
		});

		it("can dispose and recreate a view without disposing its retained checkout", () => {
			const view = getView(config);
			view.initialize([]);
			const checkout = view.checkout.forkWith(retainedCheckoutFactory);
			const branchView = checkout.viewWith(config);
			branchView.root.insertAtEnd("retained");
			branchView.dispose();
			assert.equal(checkout.disposed, false);
			const nextView = checkout.viewWith(config);
			assert.deepEqual([...nextView.root], ["retained"]);
			nextView.dispose();
			const nestedFork = checkout.fork();
			const nestedView = nestedFork.viewWith(config);
			nestedView.dispose();
			assert.equal(nestedFork.disposed, false);
			nestedFork.dispose();
			checkout.dispose();
			view.dispose();
		});

		it("disposes the retained checkout owned by a forked view", () => {
			const view = getView(config);
			view.initialize([]);
			const checkout = view.checkout.forkWith(retainedCheckoutFactory);
			const branchView = checkout.viewWith(config);
			const forkView = branchView.fork();
			assert(forkView.checkout instanceof RetainedCheckout);
			assert.equal(forkView.checkout.disposed, false);
			forkView.dispose();
			assert.equal(forkView.checkout.disposed, true);
			assert.equal(checkout.disposed, false);
			branchView.dispose();
			checkout.dispose();
			view.dispose();
		});

		for (const throughView of [false, true]) {
			it(`remains usable after a subclass rejects rewind through the ${throughView ? "view" : "checkout"}`, () => {
				const error = new Error("Rewind rejected before mutation");
				class RewindRejectingCheckout extends RetainedCheckout {
					public override rewindTo(): void {
						throw error;
					}
				}

				const view = getView(config);
				view.initialize(["parent"]);
				const checkout = view.checkout.forkWith(
					(options) => new RewindRejectingCheckout(options),
				);
				const branchView = checkout.viewWith(config);
				const revision = branchView.branchHistory.getHead()?.revision;
				assert(revision !== undefined);
				const head = checkout.mainBranch.getHead();

				assert.throws(() => (throughView ? branchView : checkout).rewindTo(revision), error);
				assert.equal(checkout.mainBranch.getHead(), head);
				assert.deepEqual([...branchView.root], ["parent"]);
				branchView.root.insertAtEnd("child");
				view.merge(branchView);
				assert.deepEqual([...view.root], ["parent", "child"]);
				assert.equal(checkout.disposed, true);
				view.dispose();
			});
		}

		it("rejects subclass forks during pending transactions", () => {
			const view = getView(config);
			view.initialize([]);
			view.runTransaction(() => {
				assert.throws(
					() => view.checkout.forkWith(retainedCheckoutFactory),
					validateUsageError("A view cannot be forked while it has a pending transaction."),
				);
			});
			view.dispose();
		});

		it("rejects subclass forks after disposal", () => {
			const view = getView(config);
			view.initialize([]);
			const checkout = view.checkout.forkWith(retainedCheckoutFactory);
			checkout.dispose();
			assert.throws(
				() => checkout.fork(),
				validateUsageError(
					"The parent branch has already been disposed and can no longer create new branches.",
				),
			);
			view.dispose();
		});

		it("rejects subclass forks when the parent is broken", () => {
			const view = getView(config);
			view.initialize([]);
			assert.throws(() => view.checkout.breaker.break(new Error("broken parent")));
			assert.throws(
				() => view.checkout.forkWith(retainedCheckoutFactory),
				validateUsageError(/broken parent/),
			);
			view.checkout.breaker.clearError();
			view.dispose();
		});
	});

	describe("finalized history", () => {
		const config = new TreeViewConfiguration({
			schema: StringArray,
			enableSchemaValidation,
		});

		it("defaults to the initial base before and after independent edits", () => {
			const view = getView(config);
			const checkout = view.checkout;
			const base = checkout.mainBranch.getHead();
			assert.equal(base.revision, "root");
			assert.equal(base.parent, undefined);
			assert.equal(checkout.getFinalizedCommit(), base);

			view.initialize([]);
			view.root.insertAtEnd("local");
			assert.notEqual(checkout.mainBranch.getHead(), base);
			assert.equal(checkout.getFinalizedCommit(), base);
			view.dispose();
		});

		it("uses a supplied boundary even when it precedes the head", () => {
			let boundary: GraphCommit<SharedTreeChange>;
			const checkout = createTreeCheckout(
				testIdCompressor,
				mintRevisionTag,
				testRevisionTagCodec,
				{ getFinalizedCommit: () => boundary },
			);
			boundary = checkout.mainBranch.getHead();
			const view = checkout.viewWith(config);
			view.initialize([]);
			assert.equal(checkout.getFinalizedCommit(), boundary);

			boundary = checkout.mainBranch.getHead();
			view.root.insertAtEnd("local");
			assert.notEqual(checkout.mainBranch.getHead(), boundary);
			assert.equal(checkout.getFinalizedCommit(), boundary);
			view.dispose();
		});

		it("advances a collaborative boundary only when commits are sequenced", () => {
			const provider = new TestTreeProviderLite(2);
			const tree = provider.trees[0];
			const checkout = tree.kernel.checkout;
			const base = checkout.mainBranch.getHead();
			assert.equal(checkout.getFinalizedCommit(), base);
			assert.equal(base.revision, "root");

			const view = tree.viewWith(config);
			view.initialize([]);
			assert.equal(checkout.getFinalizedCommit(), base);
			provider.synchronizeMessages();
			const initialized = checkout.mainBranch.getHead();
			assert.equal(checkout.getFinalizedCommit(), initialized);

			view.root.insertAtEnd("local");
			assert.equal(checkout.getFinalizedCommit(), initialized);
			provider.synchronizeMessages();
			assert.equal(checkout.getFinalizedCommit(), checkout.mainBranch.getHead());

			const peer = provider.trees[1].viewWith(config);
			peer.root.insertAtEnd("remote");
			provider.synchronizeMessages();
			assert.equal(checkout.getFinalizedCommit(), checkout.mainBranch.getHead());
			assert.deepEqual([...view.root], ["local", "remote"]);
			peer.dispose();
			view.dispose();
		});

		it("does not give a fork a boundary beyond its own history", () => {
			const provider = new TestTreeProviderLite(1);
			const tree = provider.trees[0];
			const view = tree.kernel.viewWith(config);
			view.initialize([]);
			provider.synchronizeMessages();
			const fork = view.fork();
			try {
				const base = findAncestor(fork.checkout.mainBranch.getHead());
				assert.equal(fork.checkout.getFinalizedCommit(), base);

				view.root.insertAtEnd("parent");
				provider.synchronizeMessages();
				assert.equal(fork.checkout.getFinalizedCommit(), base);
				assert.notEqual(
					fork.checkout.getFinalizedCommit(),
					view.checkout.getFinalizedCommit(),
				);
				assert.deepEqual([...fork.root], []);
			} finally {
				fork.dispose();
				view.dispose();
			}
		});

		it("uses the current base after history is trimmed", () => {
			const provider = new TestTreeProviderLite(2);
			const tree = provider.trees[0];
			const view = tree.kernel.viewWith(config);
			view.initialize([]);
			provider.synchronizeMessages();
			const fork = view.fork();
			try {
				const initialBase = fork.checkout.getFinalizedCommit();
				for (let i = 0; i < 5; i++) {
					view.root.insertAtEnd(`${i}`);
					provider.synchronizeMessages();
					fork.rebaseOnto(view);
				}
				const currentBase = findAncestor(fork.checkout.mainBranch.getHead());
				assert.notEqual(currentBase, initialBase);
				assert.equal(currentBase.parent, undefined);
				assert.equal(fork.checkout.getFinalizedCommit(), currentBase);
			} finally {
				fork.dispose();
				view.dispose();
			}
		});
	});

	describe("grouped repair data", () => {
		const config = new TreeViewConfiguration({
			schema: StringArray,
			enableSchemaValidation,
		});

		function setup(content: string[], allowGroupedDetaches = true) {
			const removedRoots = makeDetachedFieldIndex("repair");
			const checkout = createTreeCheckout(
				testIdCompressor,
				mintRevisionTag,
				testRevisionTagCodec,
				{ removedRoots, allowGroupedDetaches: () => allowGroupedDetaches },
			);
			const view = checkout.viewWith(config);
			view.initialize(content);
			return { checkout, view, removedRoots };
		}

		for (const allowGroupedDetaches of [false, true]) {
			it(`partially restores an overlapping fork deletion from retained content (grouped: ${allowGroupedDetaches})`, () => {
				const { checkout, view } = setup(["A", "B", "C", "D"], allowGroupedDetaches);
				const fork = checkout.fork();
				const forkView = fork.viewWith(config);
				const { undoStack, unsubscribe } = createTestUndoRedoStacks(fork.events);
				forkView.root.removeRange(1, 3);
				const undo = undoStack.pop() ?? assert.fail("Expected deletion revertible");
				view.root.removeRange(0, 4);
				const ranges = [...checkout.removedRoots.ranges()];
				assert.equal(ranges.length, allowGroupedDetaches ? 1 : 4);
				assert.equal(ranges[0].count, allowGroupedDetaches ? 4 : 1);
				assert.deepEqual(
					checkout.getRemovedRoots().map((entry) => entry[2].value),
					["A", "B", "C", "D"],
				);

				fork.rebaseOnto(checkout);
				undo.revert();
				assert.deepEqual([...forkView.root], ["B", "C"]);
				assert.deepEqual(
					fork
						.getRemovedRoots()
						.map((entry) => entry[2].value)
						.sort(),
					["A", "D"],
				);
				unsubscribe();
				forkView.dispose();
				view.dispose();
			});
		}

		for (const count of [16, 65_536]) {
			it(`retains ${count} deleted leaves with one detach and one forest field`, () => {
				const sf = new SchemaFactory("grouped repair data work count");
				const numberArray = sf.array(sf.number);
				const schema = new TreeStoredSchemaRepository();
				const removedRoots = makeDetachedFieldIndex("repair");
				const checkout = createTreeCheckout(
					testIdCompressor,
					mintRevisionTag,
					testRevisionTagCodec,
					{
						schema,
						removedRoots,
						allowGroupedDetaches: () => true,
						forest: buildConfiguredForest(
							new Breakable("grouped repair data work count"),
							ForestTypeOptimized,
							schema,
							testIdCompressor,
							defaultIncrementalEncodingPolicy,
						),
					},
				);
				const view = checkout.viewWith(
					new TreeViewConfiguration({ schema: numberArray, enableSchemaValidation }),
				);
				view.initialize(Array.from({ length: count }, (_, index) => index));
				const { undoStack, unsubscribe } = createTestUndoRedoStacks(checkout.events);
				const detachedCounts: number[] = [];
				checkout.forest.registerAnnouncedVisitor(() =>
					createAnnouncedVisitor({
						beforeDetach: (range) => detachedCounts.push(range.end - range.start),
					}),
				);

				view.root.removeRange(0, count);
				assert.equal(view.root.length, 0);
				assert.deepEqual(detachedCounts, [count]);
				assert.equal(undoStack.length, 1);
				assert.equal(undoStack[0].status, RevertibleStatus.Valid);
				const ranges = [...removedRoots.ranges()];
				assert.equal(ranges.length, 1);
				assert.equal(ranges[0].count, count);

				const cursor = checkout.forest.getCursorAboveDetachedFields();
				let detachedFieldCount = 0;
				if (cursor.firstField()) {
					do {
						if (cursor.getFieldKey() !== rootFieldKey) {
							detachedFieldCount++;
							assert.equal(cursor.getFieldKey(), removedRoots.toFieldKey(ranges[0].root));
							assert.equal(cursor.getFieldLength(), count);
						}
					} while (cursor.nextField());
				}
				assert.equal(detachedFieldCount, 1);
				unsubscribe();
				view.dispose();
			});
		}

		it("collects mixed-lifetime ranges using their current offsets without affecting a fork", () => {
			const content = ["A", "B", "C", "D", "E", "F"];
			const { checkout, view, removedRoots } = setup(content);
			const trimmer = createEmitter<BranchTrimmingEvents>();
			checkout.mainBranch.trimmer = trimmer;
			view.root.removeRange(0, content.length);
			const deletionRevision = checkout.mainBranch.getHead().revision;
			const ranges = [...removedRoots.ranges()];
			assert.equal(ranges.length, 1);
			assert.equal(ranges[0].count, content.length);
			const { id } = ranges[0];
			const retainedRevision = mintRevisionTag();
			removedRoots.updateLatestRevision(offsetDetachId(id, 1), retainedRevision);
			removedRoots.updateLatestRevision(offsetDetachId(id, 4), retainedRevision);
			const fork = checkout.fork();
			fork.mainBranch.trimmer = undefined;
			const destroyedCounts: number[] = [];
			checkout.forest.registerAnnouncedVisitor(() =>
				createAnnouncedVisitor({
					beforeDestroy: (_field, range) => destroyedCounts.push(range.end - range.start),
				}),
			);

			trimmer.emit("ancestryTrimmed", [deletionRevision]);
			assert.deepEqual(destroyedCounts, [1, 2, 1]);
			assert.deepEqual(
				checkout.getRemovedRoots().map((entry) => entry[2].value),
				["B", "E"],
			);
			assert.equal(removedRoots.getLocation(offsetDetachId(id, 1)).index, 0);
			assert.equal(removedRoots.getLocation(offsetDetachId(id, 4)).index, 1);
			assert.deepEqual(
				fork.getRemovedRoots().map((entry) => entry[2].value),
				content,
			);

			trimmer.emit("ancestryTrimmed", [retainedRevision]);
			assert.deepEqual(checkout.getRemovedRoots(), []);
			fork.dispose();
			view.dispose();
		});

		for (const event of ["beforeChange", "afterChange"] as const) {
			it(`enriches a grouped restoration as one range during ${event}`, () => {
				const content = ["A", "B", "C"];
				const { checkout, view, removedRoots } = setup(content);
				const { undoStack, unsubscribe } = createTestUndoRedoStacks(checkout.events);
				view.root.removeRange(0, content.length);
				assert.equal([...removedRoots.ranges()].length, 1);

				let callCount = 0;
				const stop = checkout.mainBranch.events.on(event, (change) => {
					callCount++;
					assert.equal(change.type, "append");
					assert.equal(change.newCommits.length, 1);
					const commit = change.newCommits[0];
					const enriched = checkout.enrich(commit.parent ?? assert.fail(), [commit], false);
					const data = enriched[0].changes[0];
					assert.equal(data.type, "data");
					const refreshers = data.innerChange.refreshers;
					assert(refreshers !== undefined);
					assert.equal(refreshers.size, 1);
					const values = [...refreshers.values()].flatMap((chunk) =>
						mapCursorField(chunk.cursor(), (cursor) => cursor.value),
					);
					assert.deepEqual(values.sort(), content);
					for (const chunk of refreshers.values()) {
						chunk.referenceRemoved();
					}
				});
				(undoStack.pop() ?? assert.fail("Expected deletion revertible")).revert();
				assert.equal(callCount, 1);
				assert.deepEqual([...view.root], content);
				stop();
				unsubscribe();
				view.dispose();
			});
		}
	});

	describe("Events", () => {
		const sf = new SchemaFactory("Events test schema");
		const RootNode = sf.object("RootNode", { x: sf.number });

		it("triggers events for local and subtree changes", () => {
			const view = getView(
				new TreeViewConfiguration({ enableSchemaValidation, schema: RootNode }),
			);
			view.initialize({ x: 24 });
			const root = view.root;
			const flex = getInnerNode(root);
			assert(flex.isHydrated());
			const anchorNode = flex.anchorNode;
			const log: string[] = [];
			const unsubscribe = anchorNode.events.on("childrenChanging", () => log.push("change"));
			const unsubscribeSubtree = anchorNode.events.on("subtreeChanging", () => {
				log.push("subtree");
			});
			const unsubscribeAfter = view.checkout.events.on("afterBatch", () => log.push("after"));
			log.push("editStart");
			root.x = 5;
			log.push("editStart");
			root.x = 6;
			log.push("unsubscribe");
			unsubscribe();
			unsubscribeSubtree();
			unsubscribeAfter();
			log.push("editStart");
			root.x = 7;

			assert.deepEqual(log, [
				"editStart",
				"subtree",
				"change",
				"subtree",
				"after",
				"editStart",
				"subtree",
				"change",
				"subtree",
				"after",
				"unsubscribe",
				"editStart",
			]);
		});

		it("propagates path args for local and subtree changes", () => {
			const view = getView(
				new TreeViewConfiguration({ enableSchemaValidation, schema: RootNode }),
			);
			view.initialize({ x: 24 });
			const root = view.root;
			const flex = getInnerNode(root);
			assert(flex.isHydrated());
			const anchorNode = flex.anchorNode;
			const log: string[] = [];
			const unsubscribe = anchorNode.events.on("childrenChanging", (upPath) =>
				log.push(`change-${String(upPath.parentField)}-${upPath.parentIndex}`),
			);
			const unsubscribeSubtree = anchorNode.events.on("subtreeChanging", (upPath) => {
				log.push(`subtree-${String(upPath.parentField)}-${upPath.parentIndex}`);
			});
			const unsubscribeAfter = view.checkout.events.on("afterBatch", () => log.push("after"));
			log.push("editStart");
			root.x = 5;
			log.push("editStart");
			root.x = 6;
			log.push("unsubscribe");
			unsubscribe();
			unsubscribeSubtree();
			unsubscribeAfter();
			log.push("editStart");
			root.x = 7;

			assert.deepEqual(log, [
				"editStart",
				"subtree-rootFieldKey-0",
				"change-rootFieldKey-0",
				"subtree-rootFieldKey-0",
				"after",
				"editStart",
				"subtree-rootFieldKey-0",
				"change-rootFieldKey-0",
				"subtree-rootFieldKey-0",
				"after",
				"unsubscribe",
				"editStart",
			]);
		});

		describe("changed", () => {
			const sf1 = new SchemaFactory("commit applied schema");
			const mixedSchema = sf1.optional([sf1.string, sf1.number]);
			const OptionalString = sf1.optional([sf1.string]);

			it("is fired for data and schema changes", () => {
				const provider = new TestTreeProviderLite(1);
				const checkout = provider.trees[0].kernel.checkout;

				const log: string[] = [];
				const unsubscribe = checkout.events.on("changed", () => log.push("changed"));

				assert.equal(log.length, 0);

				checkout.updateSchema(toUpgradeSchema(mixedSchema));

				assert.equal(log.length, 1);

				checkout.editor
					.optionalField(rootField)
					.set(
						chunkFromJsonableTrees([{ type: brand(stringSchema.identifier), value: "A" }]),
						true,
					);

				assert.equal(log.length, 2);

				checkout.updateSchema(toUpgradeSchema(OptionalString), true);

				assert.equal(log.length, 3);
				unsubscribe();
			});

			it("does not allow schema changes to be reverted", () => {
				const provider = new TestTreeProviderLite(1);
				const checkout = provider.trees[0].kernel.checkout;

				const log: string[] = [];
				const unsubscribe = checkout.events.on("changed", ({ getRevertible }) =>
					log.push(getRevertible?.() === undefined ? "not-revertible" : "revertible"),
				);

				assert.deepEqual(log, []);

				checkout.updateSchema(toUpgradeSchema(mixedSchema));
				checkout.editor
					.optionalField(rootField)
					.set(
						chunkFromJsonableTrees([{ type: brand(stringSchema.identifier), value: "A" }]),
						true,
					);
				checkout.updateSchema(toUpgradeSchema(OptionalString), true);

				assert.deepEqual(log, ["not-revertible", "revertible", "not-revertible"]);
				unsubscribe();
			});
		});
	});

	describe("Views", () => {
		for (const event of ["beforeBatch", "afterBatch"] as const) {
			for (const transactionDepth of [0, 1, 2]) {
				it(`preserves an automatic-upgrade error and disposes its owned checkout when ${event} throws with ${transactionDepth} open transactions`, () => {
					const provider = new TestTreeProviderLite();
					const parent = provider.trees[0].viewWith(
						new TreeViewConfiguration({ schema: SchemaFactory.number }),
					);
					parent.initialize(5);
					const checkout = provider.trees[0].kernel.checkout.fork();
					let transactionBranchDisposed = transactionDepth === 0;
					const unsubscribeFork = checkout.mainBranch.events.on("fork", (branch) => {
						branch.events.on("dispose", () => {
							transactionBranchDisposed = true;
						});
					});
					for (let depth = 0; depth < transactionDepth; depth++) {
						checkout.transaction.start();
					}
					let checkoutDisposeEmitted = false;
					checkout.events.on("dispose", () => {
						checkoutDisposeEmitted = true;
					});
					const failure = new Error(`${event} upgrade failure`);
					let failedView: unknown;
					let callbackCount = 0;
					const unsubscribe = checkout.events.on(event, () => {
						callbackCount++;
						failedView ??= checkout.forest.anchors.slots.get(ViewSlot);
						assert.throws(
							() => checkout.dispose(),
							validateUsageError(/forbidden during a change event callback/),
						);
						throw failure;
					});
					try {
						assert.throws(
							() =>
								checkout.viewWith(
									new TreeViewConfigurationAlpha({
										schema: [SchemaFactory.number, SchemaFactory.string],
										autoUpgradeSchema: true,
									}),
								),
							(error) => error === failure,
						);
						assert(failedView instanceof SchematizingSimpleTreeView);
						assert.equal(failedView.disposed, true);
						assert.equal(checkout.forest.anchors.slots.has(ViewSlot), false);
						assert.equal(checkout.disposed, true);
						assert.equal(checkout.breaker.isBroken, true);
						assert.equal(callbackCount, 1);
						assert.equal(transactionBranchDisposed, true);
						assert.equal(checkoutDisposeEmitted, true);
						assert.throws(
							() => checkout.transaction.start(),
							validateUsageError("Transactor is disposed"),
						);
						assert.equal(parent.root, 5);
					} finally {
						unsubscribe();
						unsubscribeFork();
						parent.dispose();
					}
				});
			}
		}

		it("disposes a failed automatic upgrade with an incoming change in an open transaction", () => {
			const provider = new TestTreeProviderLite(2);
			const config = new TreeViewConfiguration({ schema: SchemaFactory.number });
			const initial = provider.trees[0].viewWith(config);
			initial.initialize(5);
			provider.synchronizeMessages();
			initial.dispose();
			const remote = provider.trees[1].viewWith(config);
			const checkout = provider.trees[0].kernel.checkout;
			let transactionBranchDisposed = false;
			const unsubscribeFork = checkout.mainBranch.events.on("fork", (branch) => {
				branch.events.on("dispose", () => {
					transactionBranchDisposed = true;
				});
			});
			checkout.transaction.start();
			remote.root = 6;
			provider.synchronizeMessages();
			let checkoutDisposeEmitted = false;
			checkout.events.on("dispose", () => {
				checkoutDisposeEmitted = true;
			});
			const failure = new Error("afterBatch upgrade failure with an incoming change");
			const unsubscribe = checkout.events.on("afterBatch", () => {
				throw failure;
			});
			try {
				assert.throws(
					() =>
						checkout.viewWith(
							new TreeViewConfigurationAlpha({
								schema: [SchemaFactory.number, SchemaFactory.string],
								autoUpgradeSchema: true,
							}),
							true,
						),
					(error) => error === failure,
				);
				assert.equal(checkout.forest.anchors.slots.has(ViewSlot), false);
				assert.equal(checkout.disposed, true);
				assert.equal(transactionBranchDisposed, true);
				assert.equal(checkoutDisposeEmitted, true);
				assert.throws(
					() => checkout.transaction.start(),
					validateUsageError("Transactor is disposed"),
				);
				assert.equal(remote.root, 6);
			} finally {
				unsubscribe();
				unsubscribeFork();
				remote.dispose();
			}
		});

		for (const shared of [false, true]) {
			for (const disposeCheckoutOnViewDispose of [undefined, false, true]) {
				it(`disposes checkout according to view option ${disposeCheckoutOnViewDispose} (shared: ${shared})`, () => {
					const provider = new TestTreeProviderLite(1);
					const main = provider.trees[0].kernel.checkout;
					const checkout = shared ? main : main.fork();
					const config = new TreeViewConfiguration({ schema: StringArray });
					const view = checkout.viewWithInternal(config, disposeCheckoutOnViewDispose);
					view.initialize(["content"]);
					view.dispose();

					assert.equal(checkout.disposed, disposeCheckoutOnViewDispose ?? !shared);
					if (!checkout.disposed) {
						const replacement = checkout.viewWithInternal(config, false);
						assert.deepEqual([...replacement.root], ["content"]);
						replacement.dispose();
						checkout.dispose();
					}
				});
			}
		}

		itView(
			"can fork and apply edits without affecting the parent",
			({ view: parentView, tree: parentTree, forkCheckout }) => {
				parentView.root.insertAtStart("parent");
				const childTree = forkCheckout(parentTree);
				const childView = childTree.viewWith(parentView.config);
				childView.root.insertAtStart("child");
				assert.deepEqual([...parentView.root], ["parent"]);
				assert.deepEqual([...childView.root], ["child", "parent"]);
			},
		);

		itView(
			"can apply edits without affecting a fork",
			({ view: parentView, tree: parentTree, forkCheckout }) => {
				const childTree = forkCheckout(parentTree);
				const childView = childTree.viewWith(parentView.config);
				assert.equal(parentView.root[0], undefined);
				assert.equal(childView.root[0], undefined);
				parentView.root.insertAtStart("root");
				assert.equal(parentView.root[0], "root");
				assert.equal(childView.root[0], undefined);
			},
		);

		itView(
			"can merge changes into a parent",
			({ view: parentView, tree: parentTree, forkCheckout }) => {
				const childTree = forkCheckout(parentTree);
				const childView = childTree.viewWith(parentView.config);
				childView.root.insertAtStart("view");
				parentTree.merge(childTree);
				assert.equal(parentView.root[0], "view");
			},
		);

		itView(
			"can rebase over a parent view",
			({ view: parentView, tree: parentTree, forkCheckout }) => {
				const childTree = forkCheckout(parentTree);
				const childView = childTree.viewWith(parentView.config);
				parentView.root.insertAtStart("root");
				assert.equal(childView.root[0], undefined);
				childTree.rebaseOnto(parentTree);
				assert.equal(childView.root[0], "root");
			},
		);

		itView("can rebase over a child view", ({ view, tree, forkCheckout }) => {
			const parentTree = forkCheckout(tree);
			const parentView = parentTree.viewWith(view.config);
			parentView.root.insertAtStart("P1");
			const childTree = forkCheckout(parentTree);
			const childView = childTree.viewWith(view.config);
			parentView.root.insertAtStart("P2");
			childView.root.insertAtStart("C1");
			parentTree.rebaseOnto(childTree);
			assert.deepEqual([...childView.root], ["C1", "P1"]);
			assert.deepEqual([...parentView.root], ["P2", "C1", "P1"]);
		});

		itView(
			"merge changes through multiple views",
			({ view: viewA, tree: treeA, forkCheckout }) => {
				const treeB = forkCheckout(treeA);
				const viewB = treeB.viewWith(viewA.config);
				const treeC = forkCheckout(treeB);
				const viewC = treeC.viewWith(viewA.config);
				const treeD = forkCheckout(treeC);
				const viewD = treeD.viewWith(viewA.config);
				viewD.root.insertAtStart("view");
				treeC.merge(treeD);
				assert.equal(viewB.root[0], undefined);
				assert.equal(viewC.root[0], "view");
				treeB.merge(treeC, false);
				assert.equal(viewB.root[0], "view");
				assert.equal(viewC.root[0], "view");
			},
		);

		itView(
			"merge correctly when multiple ancestors are mutated",
			({ view: viewA, tree: treeA, forkCheckout }) => {
				const treeB = forkCheckout(treeA);
				const viewB = treeB.viewWith(viewA.config);
				const treeC = forkCheckout(treeB);
				const viewC = treeC.viewWith(viewA.config);
				const treeD = forkCheckout(treeC);
				const viewD = treeD.viewWith(viewA.config);
				viewB.root.insertAtStart("B");
				viewC.root.insertAtStart("C");
				viewD.root.insertAtStart("D");
				treeC.merge(treeD);
				assert.equal(viewB.root[0], "B");
				assert.equal(viewC.root[0], "D");
				treeB.merge(treeC);
				assert.equal(viewB.root[0], "D");
			},
		);

		itView("can merge a parent view into a child", ({ view, tree, forkCheckout }) => {
			const parentTree = forkCheckout(tree);
			const parentView = parentTree.viewWith(view.config);
			parentView.root.insertAtStart("P1");
			const childTree = forkCheckout(parentTree);
			const childView = childTree.viewWith(view.config);
			parentView.root.insertAtStart("P2");
			childView.root.insertAtStart("C1");
			childTree.merge(parentTree, false);
			assert.deepEqual([...childView.root], ["P2", "C1", "P1"]);
			assert.deepEqual([...parentView.root], ["P2", "P1"]);
		});

		itView(
			"can perform a complicated merge scenario",
			({ view: viewA, tree: treeA, forkCheckout }) => {
				const treeB = forkCheckout(treeA);
				const viewB = treeB.viewWith(viewA.config);
				const treeC = forkCheckout(treeB);
				const viewC = treeC.viewWith(viewA.config);
				const treeD = forkCheckout(treeC);
				const viewD = treeD.viewWith(viewA.config);
				viewB.root.insertAtStart("A1");
				viewC.root.insertAtStart("B1");
				viewD.root.insertAtStart("C1");
				treeC.merge(treeD);
				viewA.root.insertAtStart("R1");
				viewB.root.insertAtStart("A2");
				viewC.root.insertAtStart("B2");
				treeB.merge(treeC);
				const treeE = forkCheckout(treeB);
				const viewE = treeE.viewWith(viewA.config);
				viewB.root.insertAtStart("A3");
				treeE.rebaseOnto(treeB);
				assert.equal(viewE.root[0], "A3");
				viewB.root.insertAtStart("A4");
				viewE.root.insertAtStart("D1");
				viewA.root.insertAtStart("R2");
				treeB.merge(treeE);
				treeA.merge(treeB);
				viewA.root.insertAtStart("R3");
				assert.deepEqual(viewA.root, [
					"R3",
					"D1",
					"A4",
					"A3",
					"B2",
					"C1",
					"B1",
					"A2",
					"A1",
					"R2",
					"R1",
				]);
			},
		);

		itView("update anchors after applying a change", ({ view }) => {
			view.root.insertAtStart("A");
			let cursor = view.checkout.forest.allocateCursor();
			const flex = getInnerNode(view.root);
			assert(flex.isHydrated());
			view.checkout.forest.moveCursorToPath(flex.anchorNode, cursor);
			cursor.enterField(EmptyKey);
			cursor.firstNode();
			const anchor = cursor.buildAnchor();
			cursor.clear();
			view.root.insertAtStart("B");
			cursor = view.checkout.forest.allocateCursor();
			view.checkout.forest.tryMoveCursorToNode(anchor, cursor);
			assert.equal(cursor.value, "A");
			cursor.clear();
		});

		itView(
			"update anchors after merging into a parent",
			({ view: parentView, tree: parentTree, forkCheckout }) => {
				const parentCheckout = parentView.checkout;
				parentView.root.insertAtStart("A");
				let cursor = parentCheckout.forest.allocateCursor();
				const flex = getInnerNode(parentView.root);
				assert(flex.isHydrated());
				parentCheckout.forest.moveCursorToPath(flex.anchorNode, cursor);
				cursor.enterField(EmptyKey);
				cursor.firstNode();
				const anchor = cursor.buildAnchor();
				cursor.clear();
				const childTree = forkCheckout(parentTree);
				const childView = childTree.viewWith(parentView.config);
				childView.root.insertAtStart("B");
				parentTree.merge(childTree);
				cursor = parentCheckout.forest.allocateCursor();
				parentCheckout.forest.tryMoveCursorToNode(anchor, cursor);
				assert.equal(cursor.value, "A");
				cursor.clear();
			},
		);

		itView(
			"update anchors after merging a branch into a divergent parent",
			({ view: parentView, tree: parentTree, forkCheckout }) => {
				const parentCheckout = parentView.checkout;
				parentView.root.insertAtStart("A");
				let cursor = parentCheckout.forest.allocateCursor();
				const flex = getInnerNode(parentView.root);
				assert(flex.isHydrated());
				parentCheckout.forest.moveCursorToPath(flex.anchorNode, cursor);
				cursor.enterField(EmptyKey);
				cursor.firstNode();
				const anchor = cursor.buildAnchor();
				cursor.clear();
				const childTree = forkCheckout(parentTree);
				const childView = childTree.viewWith(parentView.config);
				parentView.root.insertAtStart("P");
				childView.root.insertAtStart("B");
				parentTree.merge(childTree);
				cursor = parentCheckout.forest.allocateCursor();
				parentCheckout.forest.tryMoveCursorToNode(anchor, cursor);
				assert.equal(cursor.value, "A");
				cursor.clear();
			},
		);

		itView("update anchors after undoing", ({ view }) => {
			const { undoStack, unsubscribe } = createTestUndoRedoStacks(view.events);
			view.root.insertAtStart("A");
			let cursor = view.checkout.forest.allocateCursor();
			const flex = getInnerNode(view.root);
			assert(flex.isHydrated());
			view.checkout.forest.moveCursorToPath(flex.anchorNode, cursor);
			cursor.enterField(EmptyKey);
			cursor.firstNode();
			const anchor = cursor.buildAnchor();
			cursor.clear();
			view.root.insertAtStart("B");
			undoStack.pop()?.revert();
			cursor = view.checkout.forest.allocateCursor();
			view.checkout.forest.tryMoveCursorToNode(anchor, cursor);
			assert.equal(cursor.value, "A");
			cursor.clear();
			unsubscribe();
		});

		itView(
			"can be mutated after merging",
			({ view: parentView, tree: parentTree, forkCheckout }) => {
				const childTree = forkCheckout(parentTree);
				const childView = childTree.viewWith(parentView.config);
				childView.root.insertAtStart("A");
				parentTree.merge(childTree, false);
				childView.root.insertAtStart("B");
				assert.deepEqual([...parentView.root], ["A"]);
				assert.deepEqual([...childView.root], ["B", "A"]);
				parentTree.merge(childTree);
				assert.deepEqual([...parentView.root], ["B", "A"]);
			},
		);

		itView(
			"can rebase after merging",
			({ view: parentView, tree: parentTree, forkCheckout }) => {
				const childTree = forkCheckout(parentTree);
				const childView = childTree.viewWith(parentView.config);
				childView.root.insertAtStart("A");
				parentTree.merge(childTree, false);
				parentView.root.insertAtStart("B");
				childTree.rebaseOnto(parentTree);
				assert.deepEqual([...childView.root], ["B", "A"]);
			},
		);

		itView(
			"can be read after merging",
			({ view: parentView, tree: parentTree, forkCheckout }) => {
				parentView.root.insertAtStart("root");
				const childTree = forkCheckout(parentTree);
				const childView = childTree.viewWith(parentView.config);
				parentTree.merge(childTree, false);
				assert.equal(childView.root[0], "root");
			},
		);

		itView(
			"properly fork the tree schema",
			({ view: parentView, tree: parentTree, forkCheckout }) => {
				const schemaB = new SchemaFactory("fork schema branch").optional(defaultSf.number);
				function getSchema(t: ITreeCheckout): "schemaA" | "schemaB" {
					return t.storedSchema.rootFieldSchema.kind === FieldKinds.required.identifier
						? "schemaA"
						: t.storedSchema.rootFieldSchema.kind === FieldKinds.optional.identifier
							? "schemaB"
							: assert.fail("Unexpected schema");
				}

				assert.equal(getSchema(parentView.checkout), "schemaA");
				const childTree = forkCheckout(parentTree);
				const childView = childTree.viewWith(new TreeViewConfiguration({ schema: schemaB }));
				childView.upgradeSchema();
				assert.equal(getSchema(parentView.checkout), "schemaA");
				assert(childView instanceof SchematizingSimpleTreeView);
				assert.equal(getSchema(childView.checkout), "schemaB");
			},
			{
				initialContent: {
					schema: SchemaFactory.number,
					initialTree: 3,
				},
			},
		);

		for (const { name, forkCheckout } of checkoutForks) {
			it(`submit edits to Fluid when merging into the root view (${name})`, () => {
				const sf = new SchemaFactory("edits submitted schema");
				const provider = new TestTreeProviderLite(2);
				const branch1 = provider.trees[0].kernel.checkout;
				const view1 = provider.trees[0].kernel.viewWith(
					new TreeViewConfiguration({
						schema: sf.array(sf.string),
						enableSchemaValidation,
					}),
				);
				view1.initialize([]);
				provider.synchronizeMessages();
				const tree2 = provider.trees[1].kernel.viewWith(
					new TreeViewConfiguration({
						schema: sf.array(sf.string),
						enableSchemaValidation,
					}),
				);
				const baseTree = forkCheckout(branch1);
				const tree = forkCheckout(baseTree);
				const view = tree.viewWith(view1.config);
				// Modify the view, but tree2 should remain unchanged until the edit merges all the way up
				view.root.insertAtStart("42");
				provider.synchronizeMessages();
				assert.equal(tree2.root[0], undefined);
				baseTree.merge(tree);
				provider.synchronizeMessages();
				assert.equal(tree2.root[0], undefined);
				branch1.merge(baseTree);
				provider.synchronizeMessages();
				assert.equal(tree2.root[0], "42");
			});

			it(`do not squash commits (${name})`, () => {
				const sf = new SchemaFactory("no squash commits schema");
				const provider = new TestTreeProviderLite(2);
				const tree1 = provider.trees[0];
				const branch1 = tree1.kernel.checkout;
				const view1 = tree1.kernel.viewWith(
					new TreeViewConfiguration({
						schema: sf.array(sf.string),
						enableSchemaValidation,
					}),
				);
				view1.initialize([]);
				provider.synchronizeMessages();
				let opsReceived = 0;
				provider.trees[1].on("op", () => (opsReceived += 1));
				const baseBranch = forkCheckout(branch1);
				const tree = forkCheckout(baseBranch);
				const view = tree.viewWith(view1.config);
				view.root.insertAtStart("A");
				view.root.insertAtStart("B");
				baseBranch.merge(tree);
				branch1.merge(baseBranch);
				provider.synchronizeMessages();
				assert.equal(opsReceived, 2);
			});
		}

		it("cannot create a second view from an uninitialized simple tree view's checkout", () => {
			const sf = new SchemaFactory("schema1");
			const provider = new TestTreeProviderLite(1);
			const view1 = provider.trees[0].kernel.viewWith(
				new TreeViewConfiguration({
					schema: sf.array(sf.string),
					enableSchemaValidation,
				}),
			);

			// Create a second view from the same checkout before initializing it. A CheckoutFlexTreeView won't be
			// created yet which has its own validation.
			assert.throws(
				() =>
					provider.trees[0].kernel.viewWith(
						new TreeViewConfiguration({
							schema: sf.array(sf.string),
							enableSchemaValidation,
						}),
					),
				validateUsageError("Cannot create a second tree view from the same checkout"),
			);
		});

		it("cannot create a second view from an initialized simple tree view's checkout", () => {
			const sf = new SchemaFactory("schema1");
			const provider = new TestTreeProviderLite(1);
			const view1 = provider.trees[0].kernel.viewWith(
				new TreeViewConfiguration({
					schema: sf.array(sf.string),
					enableSchemaValidation,
				}),
			);

			view1.initialize(["A"]);

			assert.throws(
				() =>
					provider.trees[0].kernel.viewWith(
						new TreeViewConfiguration({
							schema: sf.array(sf.string),
							enableSchemaValidation,
						}),
					),
				validateUsageError("Cannot create a second tree view from the same checkout"),
			);
		});
	});

	describe("Transactions", () => {
		itView("update the tree while open", ({ view }) => {
			Tree.runTransaction(view, () => {
				view.root.insertAtStart("42");
				assert.equal(view.root[0], "42");
			});
		});

		itView("update the tree after committing", ({ view }) => {
			Tree.runTransaction(view, () => {
				view.root.insertAtStart("42");
			});
			assert.equal(view.root[0], "42");
		});

		itView("revert the tree after aborting", ({ view }) => {
			Tree.runTransaction(view, () => {
				view.root.insertAtStart("42");
				return Tree.runTransaction.rollback;
			});
			assert.equal(view.root[0], undefined);
		});

		itView("can nest", ({ view }) => {
			Tree.runTransaction(view, () => {
				view.root.insertAtEnd("A");
				Tree.runTransaction(view, () => {
					view.root.insertAtEnd("B");
					assert.deepEqual(view.root, ["A", "B"]);
				});
				assert.deepEqual(view.root, ["A", "B"]);
			});
			assert.deepEqual(view.root, ["A", "B"]);
		});

		itView(
			"rejects forks while a transaction is in progress",
			({ view, tree, forkCheckout }) => {
				Tree.runTransaction(view, () => {
					view.root.insertAtEnd("42");
					assert.throws(
						() => forkCheckout(tree),
						validateUsageError("A view cannot be forked while it has a pending transaction."),
					);
				});
				forkCheckout(tree).dispose();
			},
		);

		itView(
			"rejects merges while a transaction is in progress on the target view",
			({ view, tree, forkCheckout }) => {
				const treeBranch = forkCheckout(tree);
				const viewBranch = treeBranch.viewWith(view.config);
				viewBranch.root.insertAtEnd("42");

				assert.throws(() => {
					Tree.runTransaction(view, () => {
						view.root.insertAtEnd("43");
						tree.merge(treeBranch, true);
					});
				}, validateUsageError(
					"Views cannot be merged into a view while it has a pending transaction.",
				));
			},
		);

		itView(
			"rejects merges while a transaction is in progress on the source view",
			({ view, tree, forkCheckout }) => {
				const treeBranch = forkCheckout(tree);
				const viewBranch = treeBranch.viewWith(view.config);
				view.root.insertAtEnd("42");
				viewBranch.root.insertAtEnd("43");

				Tree.runTransaction(viewBranch, () => {
					assert.throws(
						() => tree.merge(treeBranch, true),
						validateUsageError(
							"Views with an open transaction cannot be merged into another view.",
						),
					);
				});
				assert.equal(view.root[0], "42");
			},
		);

		itView(
			"rejects rebases while a transaction is in progress on the source view",
			({ view, tree, forkCheckout }) => {
				const treeBranch = forkCheckout(tree);
				const viewBranch = treeBranch.viewWith(view.config);
				view.root.insertAtEnd("42");

				Tree.runTransaction(viewBranch, () => {
					viewBranch.root.insertAtEnd("43");
					assert.throws(
						() => treeBranch.rebaseOnto(tree),
						validateUsageError("A view cannot be rebased while it has a pending transaction."),
					);
				});
				assert.equal(viewBranch.root[0], "43");
			},
		);

		itView(
			"rejects rebases while a transaction is in progress on the target view",
			({ view, tree, forkCheckout }) => {
				const treeBranch = forkCheckout(tree);
				const viewBranch = treeBranch.viewWith(view.config);
				view.root.insertAtEnd("42");
				viewBranch.root.insertAtEnd("43");

				Tree.runTransaction(view, () => {
					assert.throws(
						() => treeBranch.rebaseOnto(tree),
						validateUsageError(
							"Views cannot be rebased onto a view that has a pending transaction.",
						),
					);
				});
				assert.equal(viewBranch.root[0], "43");
			},
		);

		itView("do not affect pre-existing forks", ({ view, tree, forkCheckout }) => {
			const treeBranch = forkCheckout(tree);
			const viewBranch = treeBranch.viewWith(view.config);
			view.root.insertAtEnd("A");
			Tree.runTransaction(viewBranch, () => {
				view.root.insertAtEnd("B");
				return Tree.runTransaction.rollback;
			});
			view.root.insertAtEnd("C");
			tree.merge(treeBranch);
			assert.deepEqual(view.root, ["A", "B", "C"]);
		});

		itView("update anchors correctly", ({ view }) => {
			view.root.insertAtStart("A");
			let cursor = view.checkout.forest.allocateCursor();
			const flex = getInnerNode(view.root);
			assert(flex.isHydrated());
			view.checkout.forest.moveCursorToPath(flex.anchorNode, cursor);
			cursor.enterField(EmptyKey);
			cursor.firstNode();
			const anchor = cursor.buildAnchor();
			cursor.clear();
			view.root.insertAtStart("B");
			cursor = view.checkout.forest.allocateCursor();
			view.checkout.forest.tryMoveCursorToNode(anchor, cursor);
			assert.equal(cursor.value, "A");
			cursor.clear();
		});

		itView("statuses are reported correctly", ({ view }) => {
			assert.equal(view.checkout.transaction.size, 0);
			view.runTransaction(() => {
				assert.equal(view.checkout.transaction.size, 1);
				view.runTransaction(() => {
					assert.equal(view.checkout.transaction.size, 2);
				});
				assert.equal(view.checkout.transaction.size, 1);
				return { rollback: true };
			});
			assert.equal(view.checkout.transaction.size, 0);
		});

		it("rejects async transactions within existing transactions", async () => {
			const provider = new TestTreeProviderLite(1);
			const config = new TreeViewConfiguration({ schema: rootArray, enableSchemaValidation });
			const view = provider.trees[0].kernel.viewWith(config);
			view.initialize([]);

			let transactionPromise: Promise<TransactionVoidResult> | undefined;
			const expectedError = validateUsageError(
				/An asynchronous transaction cannot be started while another transaction is already in progress/,
			);

			// Synchronous -> Asynchronous
			assert.throws(
				() =>
					view.runTransaction(() => {
						transactionPromise = view.runTransactionAsync(async () => {});
					}),
				expectedError,
			);

			await assert.rejects(
				transactionPromise ?? assert.fail("Expected transactionPromise to be assigned"),
				expectedError,
			);

			// Asynchronous -> Asynchronous
			await assert.rejects(
				async () =>
					view.runTransactionAsync(async () => {
						transactionPromise = view.runTransactionAsync(async () => {});
					}),
				expectedError,
			);

			await assert.rejects(
				transactionPromise ?? assert.fail("Expected transactionPromise to be assigned"),
				expectedError,
			);
		});

		it("handles synchronous transactions within async transactions", async () => {
			const provider = new TestTreeProviderLite(1);
			const config = new TreeViewConfiguration({ schema: rootArray, enableSchemaValidation });
			const view = provider.trees[0].kernel.viewWith(config);
			view.initialize([]);

			await view.runTransactionAsync(async () => {
				view.root.insertAtEnd("A");
				view.runTransaction(() => {
					view.root.insertAtEnd("B");
				});
			});

			assert.deepEqual(view.root, ["A", "B"]);
		});

		it('forks can be created during the "changed" event resulting from a committed transaction', () => {
			const provider = new TestTreeProviderLite(1);
			const config = new TreeViewConfiguration({ schema: rootArray, enableSchemaValidation });
			const view = provider.trees[0].kernel.viewWith(config);
			view.initialize([]);

			const forks: (typeof view)[] = [];
			view.events.on("changed", () => {
				forks.push(view.fork());
			});

			view.runTransaction(() => {
				view.root.insertAtEnd("A");
				view.root.insertAtEnd("B");
			});

			// Verify that the fork was created
			assert.equal(forks.length, 1);
			const fork = forks[0];
			assert.deepEqual(fork.disposed, false);
			assert.deepEqual(fork.root, ["A", "B"]);

			// Verify that the fork can be modified independently of the parent view
			fork.root.insertAtEnd("C");
			assert.deepEqual(fork.root, ["A", "B", "C"]);
			assert.deepEqual(view.root, ["A", "B"]);

			// Verify that the fork can be merged back into the parent view
			view.merge(fork);
			assert.deepEqual(view.root, ["A", "B", "C"]);
		});

		/**
		 * Wraps `checkout.transaction` to record the {@link SquashingTransactionOptions.postProcessor | post-processor} injected
		 * into each `start` call and to count how many times the transaction is committed.
		 */
		function spyOnTransactor(checkout: ITreeCheckout): {
			readonly postProcessors: (TransactionPostProcessorInternal | undefined)[];
			readonly commits: number;
		} {
			const transactor = checkout.transaction;
			const result = {
				postProcessors: [] as (TransactionPostProcessorInternal | undefined)[],
				commits: 0,
			};
			const originalStart = transactor.start.bind(transactor);
			transactor.start = (
				options?: SquashingTransactionOptions<
					SharedTreeChange,
					SharedTreeChangeProcessingContext
				>,
			): void => {
				result.postProcessors.push(options?.postProcessor);
				originalStart(options);
			};
			const originalCommit = transactor.commit.bind(transactor);
			transactor.commit = (): void => {
				result.commits += 1;
				originalCommit();
			};
			return result;
		}

		// A do-nothing post-processor used to demonstrate the public -> internal conversion: it is created from an
		// identity change processor, and the checkout should extract that same processor back out and inject it at start time.
		const noopChangeProcessor: TransactionPostProcessorInternal = {
			applicability: ChangeProcessorApplicability.IfOutermost,
			processChange: (change) => change,
		};
		const noopPostProcessor = createTransactionPostProcessor(noopChangeProcessor);

		it("converts a post-processor and injects it as the post-processor at transaction start", () => {
			// Setup
			const provider = new TestTreeProviderLite(1);
			const config = new TreeViewConfiguration({ schema: rootArray, enableSchemaValidation });
			const view = provider.trees[0].kernel.viewWith(config);
			view.initialize([]);
			const spy = spyOnTransactor(view.checkout);

			// Act
			view.runTransaction(
				() => {
					view.root.insertAtEnd("A");
				},
				{ postProcessor: noopPostProcessor },
			);

			// Verify
			// The change processor extracted from the post-processor is the same one it was created from.
			assert.deepEqual(spy.postProcessors, [noopChangeProcessor]);
			assert.equal(spy.commits, 1);
			assert.deepEqual(view.root, ["A"]);
		});

		it("injects no post-processor when no params are provided to runTransaction", () => {
			// Setup
			const provider = new TestTreeProviderLite(1);
			const config = new TreeViewConfiguration({ schema: rootArray, enableSchemaValidation });
			const view = provider.trees[0].kernel.viewWith(config);
			view.initialize([]);
			const spy = spyOnTransactor(view.checkout);

			// Act
			view.runTransaction(() => {
				view.root.insertAtEnd("A");
			});

			// Verify
			assert.deepEqual(spy.postProcessors, [undefined]);
			assert.equal(spy.commits, 1);
			assert.deepEqual(view.root, ["A"]);
		});

		it("injects the post-processor at start for the outermost transaction only", () => {
			// Setup
			const provider = new TestTreeProviderLite(1);
			const config = new TreeViewConfiguration({ schema: rootArray, enableSchemaValidation });
			const view = provider.trees[0].kernel.viewWith(config);
			view.initialize([]);
			const spy = spyOnTransactor(view.checkout);

			// Act
			view.runTransaction(
				() => {
					view.root.insertAtEnd("A");
					view.runTransaction(() => {
						view.root.insertAtEnd("B");
					});
				},
				{ postProcessor: noopPostProcessor },
			);

			// Verify
			// Outer start first (post-processor injected), then inner start (no params, so no post-processor).
			assert.deepEqual(spy.postProcessors, [noopChangeProcessor, undefined]);
			assert.equal(spy.commits, 2);
			assert.deepEqual(view.root, ["A", "B"]);
		});

		it("converts and injects a post-processor through runTransactionAsync", async () => {
			// Setup
			const provider = new TestTreeProviderLite(1);
			const config = new TreeViewConfiguration({ schema: rootArray, enableSchemaValidation });
			const view = provider.trees[0].kernel.viewWith(config);
			view.initialize([]);
			const spy = spyOnTransactor(view.checkout);

			// Act
			await view.runTransactionAsync(
				async () => {
					view.root.insertAtEnd("A");
				},
				{ postProcessor: noopPostProcessor },
			);

			// Verify
			assert.deepEqual(spy.postProcessors, [noopChangeProcessor]);
			assert.equal(spy.commits, 1);
			assert.deepEqual(view.root, ["A"]);
		});

		it("does not commit (and so does not apply the post-processor) when rolled back", () => {
			// Setup
			const provider = new TestTreeProviderLite(1);
			const config = new TreeViewConfiguration({ schema: rootArray, enableSchemaValidation });
			const view = provider.trees[0].kernel.viewWith(config);
			view.initialize([]);
			const spy = spyOnTransactor(view.checkout);

			// Act
			view.runTransaction(
				() => {
					view.root.insertAtEnd("A");
					return { rollback: true };
				},
				{ postProcessor: noopPostProcessor },
			);

			// Verify
			// The transaction is started with the post-processor injected, but a rolled-back transaction aborts rather than commits.
			assert.deepEqual(spy.postProcessors, [noopChangeProcessor]);
			assert.equal(spy.commits, 0);
			assert.deepEqual(view.root, []);
		});

		describe("view with transaction is consistent with a synchronized peer view", () => {
			// A eat-everything post-processor: it erases all changes, demonstrating
			// a processor that modifies the change set.
			const eraseChangesPostProcessor = createTransactionPostProcessor({
				applicability: ChangeProcessorApplicability.Always,
				processChange: () => ({ changes: [] }),
			});

			it("using inner change processor that makes changes (erases changes) and outer edits", () => {
				// Setup
				const provider = new TestTreeProviderLite(2);
				const config = new TreeViewConfiguration({
					schema: rootArray,
					enableSchemaValidation,
				});
				const view = provider.trees[0].kernel.viewWith(config);
				view.initialize([]);

				// Act
				view.runTransaction(() => {
					view.root.insertAtEnd("A", "B", "C"); //      -> view: [     A B C ]  detached: n/a
					view.runTransaction(
						() => {
							// Shifts A B C while inserting new content
							view.root.insertAtStart("D", "E"); // -> view: [ D E A B C ]  detached: n/a
							// Remove new (D) and prior (A+B) content and shifts C
							view.root.removeRange(1, 4); //       -> view: [ D       C ]  detached: D A B
							assert.deepEqual(view.root, ["D", "C"]);
						},
						{ postProcessor: eraseChangesPostProcessor },
					); //                                         -> view: [     A B C ]  detached: n/a
					// Attempts to remove second element, which should remove "B"
					// since only the original elements remain as the processor
					// erased the other changes.
					view.root.removeRange(1, 2); //               -> view: [     A   C ]  detached: B
				});

				// Verify
				assert.deepEqual(view.root, ["A", "C"]);
				provider.synchronizeMessages();
				const otherView = provider.trees[1].kernel.viewWith(config);
				assert.deepEqual(otherView.root, ["A", "C"]);
				validateViewConsistency(view.checkout, otherView.checkout);
			});

			it("using inner change processor that makes changes (erases changes) and no outer edits", () => {
				// Setup
				const provider = new TestTreeProviderLite(2);
				const config = new TreeViewConfiguration({
					schema: rootArray,
					enableSchemaValidation,
				});
				const view = provider.trees[0].kernel.viewWith(config);
				view.initialize(["A", "B"]);

				// Act
				view.runTransaction(() => {
					view.runTransaction(
						() => {
							view.root.insertAtStart("C", "D");
							view.root.removeRange(1, 3);
							assert.deepEqual(view.root, ["C", "B"]);
						},
						{ postProcessor: eraseChangesPostProcessor },
					);
				});

				// Verify
				assert.deepEqual(view.root, ["A", "B"]);
				provider.synchronizeMessages();
				const otherView = provider.trees[1].kernel.viewWith(config);
				assert.deepEqual(otherView.root, ["A", "B"]);
				validateViewConsistency(view.checkout, otherView.checkout);
			});

			it("using outer change processor that makes changes (erases changes)", () => {
				// Setup
				const provider = new TestTreeProviderLite(2);
				const config = new TreeViewConfiguration({
					schema: rootArray,
					enableSchemaValidation,
				});
				const view = provider.trees[0].kernel.viewWith(config);
				view.initialize(["A", "B"]);

				// Act
				view.runTransaction(
					() => {
						view.root.insertAtStart("C", "D");
						view.root.removeRange(1, 3);
						assert.deepEqual(view.root, ["C", "B"]);
					},
					{ postProcessor: eraseChangesPostProcessor },
				);

				// Verify
				assert.deepEqual(view.root, ["A", "B"]);
				provider.synchronizeMessages();
				const otherView = provider.trees[1].kernel.viewWith(config);
				assert.deepEqual(otherView.root, ["A", "B"]);
				validateViewConsistency(view.checkout, otherView.checkout);
			});
		});
	});

	describe("rewindTo", () => {
		const config = new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation });

		for (const throughView of [false, true]) {
			it(`remains usable after rejecting a sibling revision through the ${throughView ? "view" : "checkout"}`, () => {
				const view = getView(config);
				view.initialize(["parent"]);
				const sibling = view.fork();
				const fork = view.fork();
				sibling.root.insertAtEnd("sibling");
				const revision = sibling.branchHistory.getHead()?.revision;
				assert(revision !== undefined);
				const checkout = fork.checkout;
				assert(checkout instanceof TreeCheckout);
				const head = checkout.mainBranch.getHead();

				assert.throws(
					() => (throughView ? fork : checkout).rewindTo(revision),
					validateUsageError(`No commit found with revision: ${revision}`),
				);
				assert.equal(fork.checkout.mainBranch.getHead(), head);
				assert.deepEqual([...fork.root], ["parent"]);
				fork.root.insertAtEnd("child");
				view.merge(fork, false);
				assert.deepEqual([...view.root], ["parent", "child"]);
				fork.dispose();
				assert.equal(fork.checkout.disposed, true);
				sibling.dispose();
				view.dispose();
			});

			for (const rejection of [
				"unrecognized revision",
				"transaction",
				"shared branch",
				"edit lock",
			]) {
				it(`remains usable after rejecting rewind for ${rejection} through the ${throughView ? "view" : "checkout"}`, () => {
					const view = getView(config);
					view.initialize(["parent"]);
					const fork = rejection === "shared branch" ? view : view.fork();
					const head = fork.checkout.mainBranch.getHead();
					const revision = fork.branchHistory.getHead()?.revision;
					assert(revision !== undefined);
					const checkout = fork.checkout;
					assert(checkout instanceof TreeCheckout);
					const target = throughView ? fork : checkout;

					switch (rejection) {
						case "unrecognized revision": {
							const unknownRevision = "00000000-0000-4000-8000-000000000000";
							assert.throws(
								() => target.rewindTo(unknownRevision),
								validateUsageError(`Unrecognized revision id: ${unknownRevision}`),
							);
							break;
						}
						case "transaction": {
							fork.runTransaction(() => {
								assert.throws(
									() => target.rewindTo(revision),
									validateUsageError("Rewinding is not supported during transactions."),
								);
							});
							break;
						}
						case "shared branch": {
							assert.throws(
								() => target.rewindTo(revision),
								validateUsageError(
									"Cannot switch a view away from a shared branch. Consider forking first.",
								),
							);
							break;
						}
						case "edit lock": {
							const unsubscribe = Tree.on(fork.root, "nodeChanged", () => {
								assert.throws(
									() => target.rewindTo(revision),
									validateUsageError(
										"Switching branches is forbidden during a change event callback",
									),
								);
							});
							fork.root.insertAtEnd("trigger");
							unsubscribe();
							fork.root.removeAt(1);
							break;
						}
						default: {
							assert.fail("Unexpected rejection case.");
						}
					}

					if (rejection !== "edit lock") {
						assert.equal(fork.checkout.mainBranch.getHead(), head);
					}
					assert.deepEqual([...fork.root], ["parent"]);
					fork.root.insertAtEnd("child");
					if (fork !== view) {
						view.merge(fork, false);
						fork.dispose();
					}
					assert.deepEqual([...view.root], ["parent", "child"]);
					view.dispose();
				});
			}
		}

		it("breaks the checkout when branch switching throws", () => {
			const view = getView(config);
			view.initialize(["parent"]);
			const fork = view.fork();
			const revision = fork.branchHistory.getHead()?.revision;
			assert(revision !== undefined);
			fork.root.insertAtEnd("child");
			const error = new Error("Rewind event failure");
			fork.checkout.events.on("afterBatch", () => {
				throw error;
			});

			const checkout = fork.checkout;
			assert(checkout instanceof TreeCheckout);
			assert.throws(() => checkout.rewindTo(revision), error);
			assert.throws(() => fork.root, validateUsageError(/invalid state/));
			assert.deepEqual([...view.root], ["parent"]);
			view.dispose();
		});

		for (const rewindCount of [0, 1, 2]) {
			it(`lets history be trimmed after a fork rewound ${rewindCount} times is disposed`, () => {
				const provider = new TestTreeProviderLite(1);
				const view = provider.trees[0].kernel.viewWith(config);
				view.initialize([]);
				view.root.insertAtEnd("A");
				provider.synchronizeMessages();
				const revisionA = view.branchHistory.getHead()?.revision;
				assert(revisionA !== undefined);
				view.root.insertAtEnd("B");
				provider.synchronizeMessages();

				const fork = view.fork();
				for (let i = 0; i < rewindCount; i++) {
					fork.rewindTo(revisionA);
				}
				view.root.insertAtEnd("C");
				provider.synchronizeMessages();
				fork.root.insertAtEnd("D");
				view.merge(fork);
				provider.synchronizeMessages();
				assert.deepEqual([...view.root].sort(), ["A", "B", "C", "D"]);

				view.root.insertAtEnd("E");
				provider.synchronizeMessages();
				assert.equal(view.branchHistory.length, 1);
				view.dispose();
			});
		}
	});

	describe("history", () => {
		it("exposes historical information for the current branch", () => {
			const provider = new TestTreeProviderLite(1);
			const tree = provider.trees[0];
			const checkout = tree.kernel.checkout;
			const view1 = tree.kernel.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view1.initialize([]);

			const commitBeforeFork = checkout.branchHistory.getHead();
			assert.notEqual(commitBeforeFork, undefined);

			const fork = view1.fork();

			fork.root.insertAtEnd("A");
			fork.root.insertAtEnd("B");

			const commitAfterEdits = fork.branchHistory.getHead();
			assert.notEqual(commitAfterEdits, undefined);
			assert.notEqual(commitAfterEdits?.revision, commitBeforeFork?.revision);

			assert(fork.checkout instanceof TreeCheckout);
			fork.checkout.switchBranch(checkout.mainBranch);

			const headCommitAfterSwitch = fork.branchHistory.getHead();
			assert.notEqual(headCommitAfterSwitch, undefined);
			assert.equal(headCommitAfterSwitch?.revision, commitBeforeFork?.revision);
		});
	});

	describe("disposal", () => {
		itView("disposed checkouts cannot create views", ({ view, tree, forkCheckout }) => {
			const checkout = forkCheckout(tree);
			checkout.dispose();
			assert.throws(
				() => checkout.viewWith(view.config),
				validateUsageError("The checkout has already been disposed and cannot create a view."),
			);
		});

		itView("rejects forks after disposal", ({ view, tree, forkCheckout }) => {
			view.dispose();
			if (!tree.disposed) {
				tree.dispose();
			}
			assert.throws(
				() => forkCheckout(tree),
				validateUsageError(
					"The parent branch has already been disposed and can no longer create new branches.",
				),
			);
		});

		itView("forks can be disposed", ({ view, tree, forkCheckout }) => {
			const treeBranch = forkCheckout(tree);
			const viewBranch = treeBranch.viewWith(view.config);
			viewBranch.dispose();
			// For checkouts that are 1:1 with their view (plain `TreeCheckout` forks), disposing the view
			// also disposes the underlying branch. `BranchCheckout` opts out of this contract via
			// `disposesWithView` so a single branch can back multiple views over its lifetime; in that
			// case, the branch must be disposed explicitly.
			if (treeBranch instanceof BranchCheckout) {
				assert.equal(treeBranch.disposed, false);
				treeBranch.dispose();
			}
			assert.equal(treeBranch.disposed, true);
		});

		itView(
			"disposed forks cannot be edited or double-disposed",
			({ view, tree, forkCheckout }) => {
				const treeBranch = forkCheckout(tree);
				const viewBranch = treeBranch.viewWith(view.config);
				treeBranch.dispose();
				assert.throws(() => treeBranch.dispose());
				assert.throws(() => viewBranch.root.insertAtStart("A"));
				assert.throws(() => viewBranch.upgradeSchema());
				assert.throws(() => viewBranch.dispose());
			},
		);

		it("disposing a stale view again leaves its replacement active", () => {
			const tree = new TestTreeProviderLite().trees[0];
			const config = new TreeViewConfiguration({ schema: SchemaFactory.number });
			const first = tree.viewWith(config);
			first.initialize(1);
			first.dispose();

			// The replacement now owns the checkout's only view slot.
			const replacement = tree.viewWith(config);
			first.dispose(); // Dispose the original view again - this should not affect the replacement

			// A third view must be rejected normally, without breaking the active view.
			assert.throws(() => tree.viewWith(config), validateUsageError(/second tree view/));
			replacement.root = 2;
			assert.equal(replacement.root, 2);
			replacement.dispose();
		});

		it("views should not be double-disposed on schema upgrade", () => {
			const provider = new TestTreeProviderLite(1);

			// Create and initialize a view.
			const sf1 = new SchemaFactory("schema1");
			const schema1 = sf1.array(sf1.string);
			const view1 = provider.trees[0].kernel.viewWith(
				new TreeViewConfiguration({ schema: schema1, enableSchemaValidation }),
			);
			view1.initialize(["A", "B"]);

			// Dispose the view.
			view1.dispose();

			// Create another view with a new schema using the same checkout as the main view.
			const sf2 = new SchemaFactory("schema1");
			const schema2 = [sf1.array(sf1.string), sf2.array([sf2.string, sf2.number])];
			const view2 = viewCheckout(
				view1.checkout,
				new TreeViewConfiguration({ schema: schema2, enableSchemaValidation }),
			);

			// Upgrading the view should succeed and not dispose the view again.
			assert.doesNotThrow(() => view2.upgradeSchema(), "Upgrading schema should not throw");
		});
	});

	it("schema edits do not cause clients to purge detached trees or revertibles", () => {
		const sf1 = new SchemaFactory("schema1");
		const schema1 = sf1.array([sf1.string, sf1.number]);

		const provider = new TestTreeProviderLite(2);
		const view1 = provider.trees[0].kernel.viewWith(
			new TreeViewConfiguration({ schema: schema1, enableSchemaValidation }),
		);
		const view2 = provider.trees[1].kernel.viewWith(
			new TreeViewConfiguration({ schema: schema1, enableSchemaValidation }),
		);

		view1.initialize(["A", 1, "B", 2]);
		const storedSchema1 = toUpgradeSchema(schema1);
		provider.synchronizeMessages();

		const checkout1Revertibles = createTestUndoRedoStacks(view1.checkout.events);

		view1.root.removeAt(0); // Remove "A"
		view1.root.removeAt(0); // Remove 1
		checkout1Revertibles.undoStack.pop()?.revert(); // Restore 1
		provider.synchronizeMessages();

		const checkout2Revertibles = createTestUndoRedoStacks(view2.checkout.events);
		view2.root.removeAt(1); // Remove "B"
		view2.root.removeAt(1); // Remove 2
		checkout2Revertibles.undoStack.pop()?.revert(); // Restore 2
		provider.synchronizeMessages();

		expectSchemaEqual(storedSchema1, view1.checkout.storedSchema);
		expectSchemaEqual(storedSchema1, view2.checkout.storedSchema);
		assert.deepEqual(view1.root, [1, 2]);
		assert.deepEqual(view2.root, [1, 2]);

		assert.equal(checkout1Revertibles.undoStack.length, 1);
		assert.equal(checkout1Revertibles.redoStack.length, 1);
		assert.equal(view1.checkout.getRemovedRoots().length, 2);

		assert.equal(checkout2Revertibles.undoStack.length, 1);
		assert.equal(checkout2Revertibles.redoStack.length, 1);
		assert.equal(view2.checkout.getRemovedRoots().length, 2);

		provider.trees[0].kernel.checkout.updateSchema(toUpgradeSchema([sf1.number, schema1]));

		// The undo stack contains the removal of A but not the schema change
		assert.equal(checkout1Revertibles.undoStack.length, 1);
		assert.equal(checkout1Revertibles.redoStack.length, 1);
		assert.deepEqual(provider.trees[0].kernel.checkout.getRemovedRoots().length, 2);

		provider.synchronizeMessages();

		assert.equal(checkout2Revertibles.undoStack.length, 1);
		assert.equal(checkout2Revertibles.redoStack.length, 1);
		// trunk trimming causes a removed root to be garbage collected
		assert.deepEqual(provider.trees[1].kernel.checkout.getRemovedRoots().length, 1);

		checkout1Revertibles.unsubscribe();
		checkout2Revertibles.unsubscribe();
	});

	describe("branches with schema edits can be rebased", () => {
		// This is a regression test for a historical bug with tree chunk encoding exposed by fuzz testing.
		// The problem at the time was the tree chunker used for b's fork captured the schema from bView,
		// which incorrectly coupled the schema on that fork to the schema of bView.
		// The test sets up a scenario where the fork and parent's schema diverge, which would manifest in 0xaf9.
		it("can edit a fork after its parent's schema upgrade loses a rebase", () => {
			const sf = new SchemaFactory("forkSchemaRebase");
			class Added extends sf.object("Added", { value: sf.string }) {}
			const oldSchema = sf.optional(sf.string);
			const newSchema = sf.optional([sf.string, Added]);
			const provider = new TestTreeProviderLite(
				2,
				SharedTreeTestFactory.build(() => {}, undefined, { forest: ForestTypeOptimized }),
			);
			const [a, b] = provider.trees;
			const aView = a.kernel.viewWith(new TreeViewConfiguration({ schema: oldSchema }));
			aView.initialize("initial");
			provider.synchronizeMessages();
			const bView = b.kernel.viewWith(new TreeViewConfiguration({ schema: newSchema }));

			aView.root = "concurrent edit";
			bView.upgradeSchema();
			const fork = bView.fork();
			provider.synchronizeMessages();

			// Only B's root rebases over A's edit. The independent fork retains its upgraded schema.
			assert.equal(bView.compatibility.canView, false);
			expectSchemaEqual(bView.checkout.storedSchema, toUpgradeSchema(oldSchema));
			assert.equal(fork.compatibility.canView, true);
			expectSchemaEqual(fork.checkout.storedSchema, toUpgradeSchema(newSchema));
			assert.equal(fork.checkout.transaction.size, 0);
			fork.root = new Added({ value: "fork data" });
			assert(Tree.is(fork.root, Added));
			assert.equal(fork.root.value, "fork data");
			assert.equal(aView.root, "concurrent edit");

			fork.dispose();
			bView.dispose();
			aView.dispose();
		});

		it("over non-schema changes", () => {
			const provider = new TestTreeProviderLite(1);

			// Create the main view with old schema.
			const sf1 = new SchemaFactory("schema1");
			const oldSchema = sf1.array(sf1.string);
			const oldSchemaConfig = { schema: oldSchema, enableSchemaValidation };
			const tree1 = provider.trees[0];
			const branch1 = tree1.kernel.checkout;
			const view1 = tree1.kernel.viewWith(new TreeViewConfiguration(oldSchemaConfig));
			view1.initialize(["A", "B", "C"]);

			// Fork the main branch with new schema.
			const sf2 = new SchemaFactory("schema1");
			const newSchema = [sf2.array(sf2.string), sf2.array([sf2.string, sf2.number])];
			const branch2 = branch1.fork();
			const view2 = branch2.viewWith(
				new TreeViewConfiguration({ schema: newSchema, enableSchemaValidation }),
			);

			// Remove "A" on the parent branch
			view1.root.removeAt(0);

			// Upgrade the schema on the child branch.
			view2.upgradeSchema();

			// Remove "C" on the child branch
			view2.root.removeAt(2);

			assert(view2 instanceof SchematizingSimpleTreeView);
			expectSchemaEqual(toUpgradeSchema(newSchema), view2.checkout.storedSchema);
			assert.deepEqual(view2.root, ["A", "B"]);

			// Rebase the child branch onto the parent branch.
			branch2.rebaseOnto(branch1);

			// The schema change and any changes after that should be dropped,
			// but the changes before the schema change should be preserved
			expectSchemaEqual(toUpgradeSchema(oldSchema), view1.checkout.storedSchema);
			assert.deepEqual(view1.root, ["B", "C"]);
		});

		it("over schema changes", () => {
			const provider = new TestTreeProviderLite(1);

			// Create the main branch with old schema.
			const sf1 = new SchemaFactory("schema1");
			const oldSchema = sf1.array(sf1.string);
			const view1 = provider.trees[0].kernel.viewWith(
				new TreeViewConfiguration({ schema: oldSchema, enableSchemaValidation }),
			);
			view1.initialize(["A", "B", "C"]);

			// Remove "A" on the parent branch and dispose the view.
			view1.root.removeAt(0);

			// Get the checkout of the parent branch and fork it before disposing it. The branch is disposed
			// so that a new view can be created from it with a new schema.
			const checkout1 = view1.checkout;
			const checkout2 = view1.checkout.fork();
			view1.dispose();

			// Create a new schema - schema2.
			const sf2 = new SchemaFactory("schema1");
			const schema2 = [sf2.array(sf2.string), sf2.array([sf2.string, sf2.number])];

			// Create a new view with the main branch's checkout and schema2.
			const view2 = viewCheckout(
				checkout1,
				new TreeViewConfiguration({ schema: schema2, enableSchemaValidation }),
			);
			// Upgrade the schema on the new view and remove "B".
			view2.upgradeSchema();
			view2.root.removeAt(1);

			// Create another schema - schema3.
			const sf3 = new SchemaFactory("schema1");
			const schema3 = [sf3.array(sf3.string), sf3.array([sf3.string, sf3.boolean])];

			// Create a new branch view with the forked checkout and schema3.
			const view3 = viewCheckout(
				checkout2,
				new TreeViewConfiguration({ schema: schema3, enableSchemaValidation }),
			);
			// Upgrade the schema on the new view and remove "C".
			view3.upgradeSchema();
			view3.root.removeAt(0);

			expectSchemaEqual(toUpgradeSchema(schema2), view2.checkout.storedSchema);
			expectSchemaEqual(toUpgradeSchema(schema3), view3.checkout.storedSchema);

			// Rebase view3 onto view2.
			view3.checkout.rebaseOnto(view2.checkout);

			// All changes on view3 should be dropped but the schema change and edit in view2 should be preserved.
			expectSchemaEqual(toUpgradeSchema(schema2), view2.checkout.storedSchema);
			assert.deepEqual(view2.root, ["B"]);
		});
	});

	describe("revertibles", () => {
		const revertibleSchema = new SchemaFactory("revertibles");

		it("initialization events omit revertibles", () => {
			const view = getView(new TreeViewConfiguration({ schema: revertibleSchema.number }));
			const log: string[] = [];
			view.events.on("changed", (metadata, getRevertible) => {
				assert(metadata.isLocal);
				assert.equal(metadata.getRevertible(), undefined);
				assert.equal(getRevertible, undefined);
				log.push("changed");
			});
			view.events.on("commitApplied", (_metadata, getRevertible) => {
				assert.equal(getRevertible, undefined);
				log.push("commitApplied");
			});

			view.initialize(1);

			assert.deepEqual(log, ["changed", "commitApplied"]);
		});

		for (const withDataChange of [false, true]) {
			it(`schema change events omit revertibles (with data: ${withDataChange})`, () => {
				const view = getView(new TreeViewConfiguration({ schema: revertibleSchema.number }));
				view.initialize(1);

				const upgradedView = view.checkout.fork().viewWith(
					new TreeViewConfiguration({
						schema: [revertibleSchema.number, revertibleSchema.string],
					}),
				);
				const log: string[] = [];
				upgradedView.events.on("changed", (metadata, getRevertible) => {
					assert(metadata.isLocal);
					assert.equal(metadata.getRevertible(), undefined);
					assert.equal(getRevertible, undefined);
					log.push("changed");
				});
				upgradedView.events.on("commitApplied", (_metadata, getRevertible) => {
					assert.equal(getRevertible, undefined);
					log.push("commitApplied");
				});
				if (withDataChange) {
					upgradedView.runTransaction(() => {
						upgradedView.upgradeSchema();
						upgradedView.root = "upgraded";
					});
				} else {
					upgradedView.upgradeSchema();
				}
				assert.deepEqual(log, ["changed", "commitApplied"]);
			});
		}

		itView("can be generated for changes made to the local branch", ({ view }) => {
			const revertiblesCreated: Revertible[] = [];
			const unsubscribe = view.events.on("changed", ({ getRevertible }) => {
				const revertible = getRevertible?.();
				assert(revertible !== undefined, "commit should be revertible");
				assert.equal(revertible.status, RevertibleStatus.Valid);
				revertiblesCreated.push(revertible);
			});

			view.root.insertAtStart("A");

			assert.equal(revertiblesCreated.length, 1);

			view.root.insertAtStart("B");

			assert.equal(revertiblesCreated.length, 2);

			// Each revert also leads to the creation of a revertible event
			revertiblesCreated[1].revert(false);

			assert.equal(revertiblesCreated.length, 3);

			unsubscribe();
		});

		itView(
			"only invokes the onRevertibleDisposed callback when revertible is released",
			({ view }) => {
				const revertiblesCreated: Revertible[] = [];

				const unsubscribe = view.events.on("changed", ({ getRevertible }) => {
					const revertible = getRevertible?.(onRevertibleDisposed);
					assert(revertible !== undefined, "commit should be revertible");
					assert.equal(revertible.status, RevertibleStatus.Valid);
					revertiblesCreated.push(revertible);
				});

				const revertiblesDisposed: Revertible[] = [];

				function onRevertibleDisposed(disposed: Revertible): void {
					assert.equal(disposed.status, RevertibleStatus.Disposed);
					revertiblesDisposed.push(disposed);
				}

				view.root.insertAtStart("A");
				view.root.insertAtStart("B");

				assert.equal(revertiblesCreated.length, 2);
				assert.equal(revertiblesDisposed.length, 0);

				revertiblesCreated[0].dispose();

				assert.equal(revertiblesDisposed.length, 1);
				assert.equal(revertiblesDisposed[0], revertiblesCreated[0]);

				revertiblesCreated[1].revert(false);
				assert.equal(revertiblesDisposed.length, 1);

				revertiblesCreated[1].revert();
				assert.equal(revertiblesDisposed.length, 2);

				unsubscribe();
			},
		);

		itView(
			"revertibles cannot be acquired outside of the changed event callback",
			({ view }) => {
				let acquireRevertible: (() => void) | undefined;
				const unsubscribe = view.events.on("changed", ({ getRevertible }) => {
					assert(getRevertible !== undefined, "commit should be revertible");
					acquireRevertible = getRevertible;
				});

				view.root.insertAtStart("A");
				assert(acquireRevertible !== undefined);
				assert.throws(() => acquireRevertible?.());
				unsubscribe();
			},
		);

		itView("revertibles cannot be acquired more than once", ({ view }) => {
			const revertiblesCreated: Revertible[] = [];
			const unsubscribe1 = view.events.on("changed", ({ getRevertible }) => {
				const revertible = getRevertible?.();
				assert.equal(revertible?.status, RevertibleStatus.Valid);
				revertiblesCreated.push(revertible);
			});
			const unsubscribe2 = view.events.on("changed", ({ getRevertible }) => {
				assert.throws(() => getRevertible?.());
			});

			view.root.insertAtStart("A");
			unsubscribe1();
			unsubscribe2();
		});

		itView("disposed revertibles cannot be released or reverted", ({ view }) => {
			const revertiblesCreated: Revertible[] = [];
			const unsubscribe = view.events.on("changed", ({ getRevertible }) => {
				const r = getRevertible?.();
				assert(r !== undefined, "commit should be revertible");
				assert.equal(r.status, RevertibleStatus.Valid);
				revertiblesCreated.push(r);
			});

			view.root.insertAtStart("A");

			assert.equal(revertiblesCreated.length, 1);
			const revertible = revertiblesCreated[0];

			revertible.dispose();
			assert.equal(revertible.status, RevertibleStatus.Disposed);

			assert.throws(() => revertible.dispose());
			assert.throws(() => revertible.revert(false));

			assert.equal(revertible.status, RevertibleStatus.Disposed);
			unsubscribe();
		});

		itView("changed events have the correct commit kinds", ({ view }) => {
			const revertiblesCreated: Revertible[] = [];
			const commitKinds: CommitKind[] = [];
			const unsubscribe = view.events.on("changed", ({ kind, getRevertible }) => {
				const revertible = getRevertible?.();
				assert(revertible !== undefined, "commit should be revertible");
				revertiblesCreated.push(revertible);
				commitKinds.push(kind);
			});

			view.root.insertAtStart("A");
			revertiblesCreated[0].revert();
			revertiblesCreated[1].revert();

			assert.deepEqual(commitKinds, [CommitKind.Default, CommitKind.Undo, CommitKind.Redo]);

			unsubscribe();
		});

		itView(
			"disposing of a view also disposes of its revertibles",
			({ view, tree, forkCheckout }) => {
				const treeBranch = forkCheckout(tree);
				const viewBranch = asAlpha(treeBranch.viewWith(view.config));
				const revertiblesCreated: Revertible[] = [];
				const unsubscribe = viewBranch.events.on("changed", ({ getRevertible }) => {
					const r = getRevertible?.(onRevertibleDisposed);
					assert(r !== undefined, "commit should be revertible");
					assert.equal(r.status, RevertibleStatus.Valid);
					revertiblesCreated.push(r);
				});

				const revertiblesDisposed: Revertible[] = [];
				function onRevertibleDisposed(disposed: Revertible): void {
					assert.equal(disposed.status, RevertibleStatus.Disposed);
					revertiblesDisposed.push(disposed);
				}

				viewBranch.root.insertAtStart("A");

				assert.equal(revertiblesCreated.length, 1);
				assert.equal(revertiblesDisposed.length, 0);

				treeBranch.dispose();

				assert.equal(revertiblesCreated.length, 1);
				assert.equal(revertiblesDisposed.length, 1);
				assert.equal(revertiblesCreated[0], revertiblesDisposed[0]);

				unsubscribe();
			},
		);

		itView("can be reverted after rebasing", ({ view, tree, forkCheckout }) => {
			const treeBranch = forkCheckout(tree);
			const viewBranch = asAlpha(treeBranch.viewWith(view.config));
			viewBranch.root.insertAtStart("A");

			const stacks = createTestUndoRedoStacks(viewBranch.events);
			viewBranch.root.insertAtStart("B");
			viewBranch.root.insertAtStart("C");

			treeBranch.rebaseOnto(tree);

			assert.equal(viewBranch.root[0], "C");
			// It should still be possible to revert the the child branch's revertibles
			assert.equal(stacks.undoStack.length, 2);
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			stacks.undoStack.pop()!.revert();
			assert.equal(viewBranch.root[0], "B");
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			stacks.undoStack.pop()!.revert();
			assert.equal(viewBranch.root[0], "A");

			stacks.unsubscribe();
		});

		it("are disposed upon rollback of the commit they would revert", () => {
			// Setup
			const sf = new SchemaFactory("Enrichment Schema");
			class Node extends sf.object("Node", { id: sf.string }) {}
			const NodeArray = sf.array(Node);
			const provider = new TestTreeProviderLite(1);
			const config = new TreeViewConfiguration({ schema: NodeArray, enableSchemaValidation });
			const view = provider.trees[0].kernel.viewWith(config);
			view.initialize([]);
			const init = view.checkout.mainBranch.getHead();
			const { undoStack, unsubscribe } = createTestUndoRedoStacks(view.events);

			view.root.insertAtEnd({ id: "A" });
			view.root[0].id = "B";
			assert.equal(undoStack.length, 2);
			const [undo1, undo2] = undoStack;

			// Act
			view.checkout.mainBranch.removeAfter(init);

			// Consistency check
			assert.equal(view.root.length, 0);

			// Verify
			assert.equal(undo1.status, RevertibleStatus.Disposed);
			assert.equal(undo2.status, RevertibleStatus.Disposed);

			// Cleanup
			unsubscribe();
		});

		for (const ageToTest of [0, 1, 5]) {
			itView(`Telemetry logs track reversion age (${ageToTest})`, ({ view, logger }) => {
				let revertible: Revertible | undefined;
				const unsubscribe = view.events.on("changed", ({ getRevertible }) => {
					assert(getRevertible !== undefined, "Expected commit to be revertible.");
					// Only save off the first revertible, as it's the only one we'll use.
					// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- using ??= could change behavior if value is falsy
					if (revertible === undefined) {
						revertible = getRevertible();
					}
				});

				// Insert (`ageToTest` + 1) nodes, then revert the first.
				for (let i = 0; i <= ageToTest; i++) {
					view.root.insertAtStart("A");
				}
				assert(revertible !== undefined, "Expected revertible to be created.");
				revertible.revert();

				const revertEvents = logger
					.events()
					.filter((event) => event.eventName.endsWith(TreeCheckout.revertTelemetryEventName));
				assert.equal(revertEvents.length, 1);
				assert.equal(revertEvents[0].age, ageToTest);

				unsubscribe();
			});
		}

		itView("logs privacy-safe schema change telemetry", ({ view, logger }) => {
			const initialEvents = logger
				.events()
				.filter((event) =>
					event.eventName.endsWith(TreeCheckout.schemaChangeTelemetryEventName),
				);
			const initialDetails = initialEvents.map((event) =>
				parseCodeArtifactDetails(event.details),
			);
			assert.deepEqual(
				initialDetails.map((details) => details.changeKind),
				["initialize", "restriction"],
			);
			const initializationDetails = initialDetails[0];
			assert.deepEqual(
				{
					isInverse: initializationDetails.isInverse,
					oldNodeSchemaCount: initializationDetails.oldNodeSchemaCount,
					newNodeSchemaCount: initializationDetails.newNodeSchemaCount,
					addedNodeSchemaCount: initializationDetails.addedNodeSchemaCount,
					removedNodeSchemaCount: initializationDetails.removedNodeSchemaCount,
				},
				{
					isInverse: false,
					oldNodeSchemaCount: 0,
					newNodeSchemaCount: view.checkout.storedSchema.nodeSchema.size,
					addedNodeSchemaCount: view.checkout.storedSchema.nodeSchema.size,
					removedNodeSchemaCount: 0,
				},
			);

			const oldSchema = view.checkout.storedSchema.clone();
			const addedIdentifier = brand<TreeNodeSchemaIdentifier>("schema-change-telemetry-test");
			view.checkout.updateSchema({
				rootFieldSchema: oldSchema.rootFieldSchema,
				nodeSchema: new Map([
					...oldSchema.nodeSchema,
					[addedIdentifier, new LeafNodeStoredSchema(ValueSchema.Boolean)],
				]),
			});

			const schemaChangeEvents = logger
				.events()
				.filter((event) =>
					event.eventName.endsWith(TreeCheckout.schemaChangeTelemetryEventName),
				);
			const upgradeEvent = schemaChangeEvents.at(-1);
			assert(upgradeEvent !== undefined, "Expected schema change telemetry.");
			assert.deepEqual(parseCodeArtifactDetails(upgradeEvent.details), {
				changeKind: "upgrade",
				isInverse: false,
				isSharedBranch: view.checkout.isSharedBranch,
				oldNodeSchemaCount: oldSchema.nodeSchema.size,
				newNodeSchemaCount: oldSchema.nodeSchema.size + 1,
				addedNodeSchemaCount: 1,
				removedNodeSchemaCount: 0,
				rootFieldKindChanged: false,
				oldRootAllowedTypeCount: oldSchema.rootFieldSchema.types.size,
				newRootAllowedTypeCount: oldSchema.rootFieldSchema.types.size,
			});
		});

		it("does not classify a version-only schema change as initialization", () => {
			const provider = new TestTreeProviderLite(
				1,
				SharedTreeTestFactory.build(() => {}, undefined, {
					allowPossiblyIncompatibleWriteVersionOverrides: true,
					writeVersionOverrides: new Map([["Schema", "schemaVersion"]]),
				}),
			);
			const [tree] = provider.trees;
			const view = tree.kernel.viewWith(
				new TreeViewConfiguration({ schema: rootArray, enableSchemaValidation }),
			);
			view.initialize([]);
			const schema: TreeStoredSchema = {
				rootFieldSchema: {
					kind: FieldKinds.optional.identifier,
					types: new Set(),
					persistedMetadata: undefined,
				},
				nodeSchema: new Map(),
			};
			view.checkout.updateSchema(schema, true);
			view.checkout.updateSchema({
				rootFieldSchema: schema.rootFieldSchema,
				nodeSchema: schema.nodeSchema,
				schemaVersion: new Map([["com.fluidframework.test", 1]]),
			});

			const schemaChangeEvents = provider.logger
				.events()
				.filter((event) =>
					event.eventName.endsWith(TreeCheckout.schemaChangeTelemetryEventName),
				);
			const versionChangeEvent = schemaChangeEvents.at(-1);
			assert(versionChangeEvent !== undefined, "Expected schema change telemetry.");
			assert.equal(parseCodeArtifactDetails(versionChangeEvent.details).changeKind, "upgrade");
		});
	});

	describe("throws an error if it is in the middle of an edit when a user attempts to", () => {
		const sf = new SchemaFactory("Checkout and view test schema");
		class NumberNode extends sf.object("Number", { number: sf.number }) {}

		/** Tests that an error is thrown when a given action is taken during the execution of a nodeChanged/treeChanged listener */
		function expectErrorDuringEdit(args: {
			/**
			 * Runs after the main view has been created but before the edit occurs
			 * @returns (optionally) a view (e.g. a fork of the main view) that will be passed to `duringEdit`
			 */
			setup?: (
				view: SchematizingSimpleTreeView<typeof NumberNode>,
			) => void | SchematizingSimpleTreeView<typeof NumberNode>;
			/** The code to run during the edit that should throw an error */
			duringEdit: (view: SchematizingSimpleTreeView<typeof NumberNode>) => void;
			/**
			 * The expected error message.
			 * A `string` is matched exactly; a `RegExp` matches loosely (use it only when the full
			 * message is intentionally not being pinned).
			 */
			error: string | RegExp;
		}): void {
			let view = getView(
				new TreeViewConfiguration({ enableSchemaValidation, schema: NumberNode }),
			);

			view.initialize({ number: 3 });
			view = args.setup?.(view) ?? view;

			Tree.on(view.root, "nodeChanged", () => {
				args.duringEdit(view);
			});

			assert.throws(() => (view.root.number = 0), validateUsageError(args.error));
		}

		it("edit the tree", () => {
			expectErrorDuringEdit({
				duringEdit: (view) => {
					view.root.number = 4;
				},
				error: "Editing the tree is forbidden during a change event callback",
			});
		});

		it("apply a serialized change", () => {
			expectErrorDuringEdit({
				duringEdit: (view) =>
					view.applyChange(view.checkout.serializeCommit(view.checkout.mainBranch.getHead())),
				error: "Applying a change is forbidden during a change event callback",
			});
		});

		it("switch branches", () => {
			expectErrorDuringEdit({
				duringEdit: (view) => {
					assert(view.checkout instanceof TreeCheckout);
					view.checkout.switchBranch(view.checkout.mainBranch);
				},
				error: "Switching branches is forbidden during a change event callback",
			});
		});

		it("update the schema", () => {
			expectErrorDuringEdit({
				duringEdit: (view) => view.checkout.updateSchema(view.checkout.storedSchema.clone()),
				error: "Updating the schema is forbidden during a change event callback",
			});
		});

		it("rebase a branch", () => {
			expectErrorDuringEdit({
				duringEdit: (view) => view.rebaseOnto(view),
				error: "Rebasing is forbidden during a change event callback",
			});
		});

		it("merge a branch", () => {
			expectErrorDuringEdit({
				duringEdit: (view) => view.merge(view),
				error: "Merging is forbidden during a change event callback",
			});
		});

		it("revert a commit", () => {
			let revertible: Revertible | undefined;
			expectErrorDuringEdit({
				setup: (view) => {
					const unsubscribe = view.events.on("changed", ({ getRevertible }) => {
						revertible = getRevertible?.();
					});
					view.root.number = 4;
					unsubscribe();
					assert(revertible !== undefined, "Expected revertible to be created.");
				},
				duringEdit: () => revertible?.revert(),
				error: "Reverting a commit is forbidden during a change event callback",
			});
		});

		it("dispose", () => {
			let view: UntypedTreeView | undefined;
			expectErrorDuringEdit({
				setup: (mainView) => (view = mainView.fork()), // Create a fork of the view because the main view can't be disposed
				duringEdit: (forkedView) => forkedView.dispose(),
				error: "Disposing a view is forbidden during a change event callback",
			});
		});

		it("run a transaction", () => {
			expectErrorDuringEdit({
				duringEdit: (view) => view.runTransaction(() => {}),
				error: "Running a transaction is forbidden during a change event callback",
			});
		});

		it("run an async transaction", async () => {
			const view = getView(
				new TreeViewConfiguration({ enableSchemaValidation, schema: NumberNode }),
			);
			view.initialize({ number: 3 });

			// Unlike the synchronous cases above, `runTransactionAsync` surfaces the guard as a
			// rejected promise rather than a synchronous throw, so it is captured and awaited here.
			let asyncTransaction: Promise<unknown> | undefined;
			Tree.on(view.root, "nodeChanged", () => {
				asyncTransaction = view.runTransactionAsync(async () => {});
			});

			view.root.number = 0;

			assert(asyncTransaction !== undefined, "Async transaction should have been attempted.");
			await assert.rejects(
				asyncTransaction,
				validateUsageError(
					"Running a transaction is forbidden during a change event callback",
				),
			);
		});
	});

	describe("Enrichment", () => {
		const sf = new SchemaFactory("Enrichment Schema");
		class Node extends sf.object("Node", { id: sf.string }) {}
		const NodeArray = sf.array(Node);

		function setup(initialContent: InsertableField<typeof NodeArray>) {
			const provider = new TestTreeProviderLite(2);
			const config = new TreeViewConfiguration({ schema: NodeArray, enableSchemaValidation });
			const view1 = provider.trees[0].kernel.viewWith(config);
			const view2 = provider.trees[1].kernel.viewWith(config);
			view1.initialize(initialContent);
			provider.synchronizeMessages();
			const view1Revertibles: Revertible[] = [];
			view1.events.on("changed", (_, getRevertible) => {
				if (getRevertible !== undefined) {
					view1Revertibles.push(getRevertible());
				}
			});
			return { provider, view1, view1Revertibles, view2 };
		}

		function assertEnrichmentCount(enriched: SharedTreeChange, expectedCount: number) {
			assert.equal(enriched.changes[0].type, "data");
			assert.equal(enriched.changes[0].innerChange.refreshers?.size ?? 0, expectedCount);
		}

		it("can provide an enricher for a transaction-less edit that is about to be applied", () => {
			const { view1, view1Revertibles } = setup([{ id: "A" }]);
			view1.root.removeAt(0);

			let callCount = 0;
			view1.checkout.mainBranch.events.on("beforeChange", (change) => {
				callCount += 1;
				assert.equal(change.type, "append");
				assert.equal(change.newCommits.length, 1);
				const commit = change.newCommits[0];
				view1.checkout.resetEnrichmentStats();
				const enriched = view1.checkout.enrich(
					commit.parent ?? assert.fail(),
					[commit],
					false,
				);
				assertEnrichmentCount(enriched[0], 1);
				assert.deepEqual(view1.checkout.getEnrichmentStats(), {
					batches: 1,
					diffs: 0,
					commitsEnriched: 1,
					refreshers: 1,
					forks: 0,
					applied: 0,
				});
			});

			assert.equal(view1Revertibles.length, 1);
			view1Revertibles[0].revert();
			assert.equal(callCount, 1);
		});

		it("can provide an enricher for a transaction-less edit that has just been applied", () => {
			const { view1, view1Revertibles } = setup([{ id: "A" }]);
			view1.root.removeAt(0);

			let callCount = 0;
			view1.checkout.mainBranch.events.on("afterChange", (change) => {
				callCount += 1;
				assert.equal(change.type, "append");
				assert.equal(change.newCommits.length, 1);
				const commit = change.newCommits[0];
				view1.checkout.resetEnrichmentStats();
				const enriched = view1.checkout.enrich(
					commit.parent ?? assert.fail(),
					[commit],
					false,
				);
				assertEnrichmentCount(enriched[0], 1);
				assert.deepEqual(view1.checkout.getEnrichmentStats(), {
					batches: 1,
					diffs: 1,
					commitsEnriched: 1,
					refreshers: 1,
					forks: 1,
					applied: 1,
				});
			});

			assert.equal(view1Revertibles.length, 1);
			view1Revertibles[0].revert();
			assert.equal(callCount, 1);
		});

		it("can provide an enricher for merged edits that are about to be applied", () => {
			const { view1 } = setup([{ id: "A" }, { id: "B" }, { id: "C" }]);
			const branch = view1.fork();

			view1.root.removeAt(2);
			view1.root.removeAt(0);

			branch.root[0].id = "a"; // Will require a refresher
			branch.root[1].id = "b";
			branch.root[2].id = "c"; // Will require a refresher

			let callCount = 0;
			view1.checkout.mainBranch.events.on("beforeChange", (change) => {
				callCount += 1;
				assert.equal(change.type, "append");
				assert.equal(change.newCommits.length, 3);
				view1.checkout.resetEnrichmentStats();
				const enriched = view1.checkout.enrich(
					change.newCommits[0].parent ?? assert.fail(),
					change.newCommits,
					false,
				);
				assertEnrichmentCount(enriched[0], 1);
				assertEnrichmentCount(enriched[1], 0);
				assertEnrichmentCount(enriched[2], 1);
				assert.deepEqual(view1.checkout.getEnrichmentStats(), {
					batches: 1,
					diffs: 0,
					commitsEnriched: 3,
					refreshers: 2,
					forks: 1,
					applied: 2,
				});
			});

			view1.merge(branch);
			assert.equal(callCount, 1);
		});

		it("can provide an enricher for merged edits that have just been applied", () => {
			const { view1 } = setup([{ id: "A" }, { id: "B" }, { id: "C" }]);
			const branch = view1.fork();

			view1.root.removeAt(2);
			view1.root.removeAt(0);

			branch.root[0].id = "a"; // Will require a refresher
			branch.root[1].id = "b";
			branch.root[2].id = "c"; // Will require a refresher

			let callCount = 0;
			view1.checkout.mainBranch.events.on("afterChange", (change) => {
				callCount += 1;
				assert.equal(change.type, "append");
				assert.equal(change.newCommits.length, 3);
				view1.checkout.resetEnrichmentStats();
				const enriched = view1.checkout.enrich(
					change.newCommits[0].parent ?? assert.fail(),
					change.newCommits,
					false,
				);
				assertEnrichmentCount(enriched[0], 1);
				assertEnrichmentCount(enriched[1], 0);
				assertEnrichmentCount(enriched[2], 1);
				assert.deepEqual(view1.checkout.getEnrichmentStats(), {
					batches: 1,
					diffs: 1,
					commitsEnriched: 3,
					refreshers: 2,
					forks: 1,
					applied: 3,
				});
			});

			view1.merge(branch);
			assert.equal(callCount, 1);
		});

		it("can provide an enricher for a synchronous transaction that is about to be applied", () => {
			const { view1, view1Revertibles } = setup([{ id: "A" }]);
			view1.root.removeAt(0);

			let callCount = 0;
			view1.checkout.mainBranch.events.on("beforeChange", (change) => {
				callCount += 1;
				assert.equal(change.type, "append");
				assert.equal(change.newCommits.length, 1);
				const commit = change.newCommits[0];
				view1.checkout.resetEnrichmentStats();
				const enriched = view1.checkout.enrich(
					commit.parent ?? assert.fail(),
					[commit],
					false,
				);
				assertEnrichmentCount(enriched[0], 0);
				assert.deepEqual(view1.checkout.getEnrichmentStats(), {
					batches: 1,
					diffs: 0,
					commitsEnriched: 1,
					refreshers: 0,
					forks: 0,
					applied: 0,
				});
			});

			assert.equal(view1Revertibles.length, 1);
			view1.runTransaction(() => {
				// There is currently no operation that can be done in a transaction that would lead to a refresher being needed on a transaction commit
				// TODO: AB#57584: Use such an operation here when one is available
				view1.root.insertAtEnd({ id: "B" });
				view1.root.insertAtEnd({ id: "C" });
			});
			assert.equal(callCount, 1);
		});

		it("can provide an enricher a for synchronous transaction that has just been applied", () => {
			const { view1, view1Revertibles } = setup([{ id: "A" }]);
			view1.root.removeAt(0);

			let callCount = 0;
			view1.checkout.mainBranch.events.on("afterChange", (change) => {
				callCount += 1;
				assert.equal(change.type, "append");
				assert.equal(change.newCommits.length, 1);
				const commit = change.newCommits[0];
				view1.checkout.resetEnrichmentStats();
				const enriched = view1.checkout.enrich(
					commit.parent ?? assert.fail(),
					[commit],
					false,
				);
				assertEnrichmentCount(enriched[0], 0);
				assert.deepEqual(view1.checkout.getEnrichmentStats(), {
					batches: 1,
					diffs: 0,
					commitsEnriched: 1,
					refreshers: 0,
					forks: 0,
					applied: 0,
				});
			});

			assert.equal(view1Revertibles.length, 1);
			view1.runTransaction(() => {
				// There is currently no operation that can be done in a transaction that would lead to a refresher being needed on a transaction commit
				// TODO: AB#57584: Use such an operation here when one is available
				view1.root.insertAtEnd({ id: "B" });
				view1.root.insertAtEnd({ id: "C" });
			});
			assert.equal(callCount, 1);
		});

		it("can provide an enricher for an edit applied long ago", () => {
			const { view1, view1Revertibles } = setup([{ id: "A" }]);
			view1.root.removeAt(0);
			view1Revertibles[0].revert();
			const revertCommit = view1.checkout.mainBranch.getHead();
			view1.root.insertAtEnd({ id: "B" });
			view1.root.insertAtEnd({ id: "C" });

			view1.checkout.resetEnrichmentStats();
			const enriched = view1.checkout.enrich(
				revertCommit.parent ?? assert.fail(),
				[revertCommit],
				false,
			);
			assertEnrichmentCount(enriched[0], 1);
			assert.deepEqual(view1.checkout.getEnrichmentStats(), {
				batches: 1,
				diffs: 1,
				commitsEnriched: 1,
				refreshers: 1,
				forks: 1,
				applied: 1,
			});
		});

		it("can provide an enricher for an async unrebased transaction that is about to be applied", async () => {
			const { view1, view1Revertibles } = setup([{ id: "A" }]);
			view1.root.removeAt(0);

			let callCount = 0;
			view1.checkout.mainBranch.events.on("beforeChange", (change) => {
				callCount += 1;
				assert.equal(change.type, "append");
				assert.equal(change.newCommits.length, 1);
				const commit = change.newCommits[0];
				view1.checkout.resetEnrichmentStats();
				const enriched = view1.checkout.enrich(
					commit.parent ?? assert.fail(),
					[commit],
					false,
				);
				assertEnrichmentCount(enriched[0], 0);
				assert.deepEqual(view1.checkout.getEnrichmentStats(), {
					batches: 1,
					diffs: 0,
					commitsEnriched: 1,
					refreshers: 0,
					forks: 0,
					applied: 0,
				});
			});

			assert.equal(view1Revertibles.length, 1);
			await view1.runTransactionAsync(async () => {
				// There is currently no operation that can be done in a transaction that would lead to a refresher being needed on a transaction commit
				// TODO: AB#57584: Use such an operation here when one is available
				view1.root.insertAtEnd({ id: "B" });
				view1.root.insertAtEnd({ id: "C" });
			});
			assert.equal(callCount, 1);
		});

		it("can provide an enricher for an async unrebased transaction that has just been applied", async () => {
			const { view1, view1Revertibles } = setup([{ id: "A" }]);
			view1.root.removeAt(0);

			let callCount = 0;
			view1.checkout.mainBranch.events.on("afterChange", (change) => {
				callCount += 1;
				assert.equal(change.type, "append");
				assert.equal(change.newCommits.length, 1);
				const commit = change.newCommits[0];
				view1.checkout.resetEnrichmentStats();
				const enriched = view1.checkout.enrich(
					commit.parent ?? assert.fail(),
					[commit],
					false,
				);
				assertEnrichmentCount(enriched[0], 0);
				assert.deepEqual(view1.checkout.getEnrichmentStats(), {
					batches: 1,
					diffs: 0,
					commitsEnriched: 1,
					refreshers: 0,
					forks: 0,
					applied: 0,
				});
			});

			assert.equal(view1Revertibles.length, 1);
			await view1.runTransactionAsync(async () => {
				// There is currently no operation that can be done in a transaction that would lead to a refresher being needed on a transaction commit
				// TODO: AB#57584: Use such an operation here when one is available
				view1.root.insertAtEnd({ id: "B" });
				view1.root.insertAtEnd({ id: "C" });
			});
			assert.equal(callCount, 1);
		});

		it("can provide an enricher for an async rebased transaction that is about to be applied", async () => {
			const { provider, view1, view2 } = setup([{ id: "A" }, { id: "B" }, { id: "C" }]);
			view2.root.removeAt(2);
			view2.root.removeAt(0);

			let callCount = 0;
			await view1.runTransactionAsync(async () => {
				view1.root[0].id = "a"; // Will require a refresher
				view1.root[1].id = "b";
				provider.synchronizeMessages();
				view1.root[2].id = "c"; // Will require a refresher

				view1.checkout.mainBranch.events.on("beforeChange", (change) => {
					callCount += 1;
					assert.equal(change.type, "append");
					assert.equal(change.newCommits.length, 1);
					const commit = change.newCommits[0];
					view1.checkout.resetEnrichmentStats();
					const enriched = view1.checkout.enrich(
						commit.parent ?? assert.fail(),
						[commit],
						false,
					);
					assertEnrichmentCount(enriched[0], 2);
					assert.deepEqual(view1.checkout.getEnrichmentStats(), {
						batches: 1,
						diffs: 1,
						commitsEnriched: 1,
						refreshers: 2,
						forks: 1,
						applied: 1,
					});
				});
			});
			assert.equal(callCount, 1);
		});

		it("can provide an enricher for an async rebased transaction that has just been applied", async () => {
			const { provider, view1, view2 } = setup([{ id: "A" }, { id: "B" }, { id: "C" }]);
			view2.root.removeAt(2);
			view2.root.removeAt(0);

			let callCount = 0;
			await view1.runTransactionAsync(async () => {
				view1.root[0].id = "a"; // Will require a refresher
				view1.root[1].id = "b";
				provider.synchronizeMessages();
				view1.root[2].id = "c"; // Will require a refresher

				view1.checkout.mainBranch.events.on("afterChange", (change) => {
					callCount += 1;
					assert.equal(change.type, "append");
					assert.equal(change.newCommits.length, 1);
					const commit = change.newCommits[0];
					view1.checkout.resetEnrichmentStats();
					const enriched = view1.checkout.enrich(
						commit.parent ?? assert.fail(),
						[commit],
						false,
					);
					assertEnrichmentCount(enriched[0], 2);
					assert.deepEqual(view1.checkout.getEnrichmentStats(), {
						batches: 1,
						diffs: 1,
						commitsEnriched: 1,
						refreshers: 2,
						forks: 1,
						applied: 1,
					});
				});
			});
			assert.equal(callCount, 1);
		});

		it("when validation is off, delays diff computation if no refresher is needed", () => {
			const { view1 } = setup([]);
			view1.root.insertAtEnd({ id: "A" });
			const commit = view1.checkout.mainBranch.getHead();
			view1.root.insertAtEnd({ id: "B" });
			view1.root.insertAtEnd({ id: "C" });

			view1.checkout.resetEnrichmentStats();
			view1.checkout.enrich(commit.parent ?? assert.fail(), [commit], false);
			assert.deepEqual(view1.checkout.getEnrichmentStats(), {
				batches: 1,
				diffs: 0,
				commitsEnriched: 1,
				refreshers: 0,
				forks: 0,
				applied: 0,
			});
		});

		it("when validation is off, delays apply changes if no refresher is needed", () => {
			const { view1 } = setup([]);
			const start = view1.checkout.mainBranch.getHead();
			view1.root.insertAtEnd({ id: "A" });
			const commit1 = view1.checkout.mainBranch.getHead();
			view1.root.insertAtEnd({ id: "B" });
			const commit2 = view1.checkout.mainBranch.getHead();
			view1.root.insertAtEnd({ id: "C" });
			const commit3 = view1.checkout.mainBranch.getHead();

			view1.checkout.resetEnrichmentStats();
			view1.checkout.enrich(start, [commit1, commit2, commit3], false);
			assert.deepEqual(view1.checkout.getEnrichmentStats(), {
				batches: 1,
				diffs: 0,
				commitsEnriched: 3,
				refreshers: 0,
				forks: 0,
				applied: 0,
			});
		});

		it("when validation is on, applies changes even if no refresher is needed", () => {
			const { view1 } = setup([]);
			const start = view1.checkout.mainBranch.getHead();
			view1.root.insertAtEnd({ id: "A" });
			const commit1 = view1.checkout.mainBranch.getHead();
			view1.root.insertAtEnd({ id: "B" });
			const commit2 = view1.checkout.mainBranch.getHead();
			view1.root.insertAtEnd({ id: "C" });
			const commit3 = view1.checkout.mainBranch.getHead();

			view1.checkout.resetEnrichmentStats();
			view1.checkout.enrich(start, [commit1, commit2, commit3], true);
			assert.deepEqual(view1.checkout.getEnrichmentStats(), {
				batches: 1,
				diffs: 1,
				commitsEnriched: 3,
				refreshers: 0,
				forks: 1,
				applied: 4,
			});
		});

		it("when validation is on, throws an error if validation fails", () => {
			const { view1 } = setup([]);
			const fork = view1.fork();

			fork.root.insertAtEnd({ id: "A" });

			// This hides the commit that inserted "A".
			fork.checkout.mainBranch.setHead(view1.checkout.mainBranch.getHead(), -1);

			fork.root.removeAt(0);

			// The merge will fail because only the commit that removes "A" will be merged.
			assert.throws(() => view1.merge(fork));

			assert.throws(() => view1.checkout.breaker.use());
			assert.throws(() => view1.breaker.use());
		});
	});

	itView("rejects forks when the parent is broken", ({ view, tree, forkCheckout }) => {
		assert.throws(() => tree.breaker.break(new Error("broken parent")));
		assert.throws(() => forkCheckout(tree), validateUsageError(/broken parent/));
		tree.breaker.clearError();
		view.dispose();
	});

	itView("breaks the checkout when an announced visitor throws", ({ view, tree }) => {
		const error = new Error("Announced visitor failure");
		tree.forest.registerAnnouncedVisitor(() =>
			createAnnouncedVisitor({
				afterCreate: () => {
					throw error;
				},
			}),
		);

		assert.throws(() => view.root.insertAtEnd("x"), error);
		assert.throws(() => view.root, validateUsageError(/invalid state/));
	});

	describe("fork breaker isolation", () => {
		const sf = new SchemaFactory("fork isolation test schema");
		const config = new TreeViewConfiguration({ schema: sf.number });

		it("fork has a distinct breaker from its parent", () => {
			const view = getView(config);
			view.initialize(5);
			const fork = view.fork();
			assert.notEqual(view.checkout.breaker, fork.checkout.breaker);
			fork.dispose();
		});

		it("breaking a fork does not break its parent", () => {
			const view = getView(config);
			view.initialize(5);
			const fork = view.fork();

			// Break the fork directly: this test is about which checkouts share its broken state.
			assert.throws(() => fork.checkout.breaker.break(new Error("broken fork")));

			// Fork should now be broken.
			assert.throws(() => fork.root, validateUsageError(/invalid state/));

			// Parent should still be usable.
			assert.equal(view.root, 5);
		});

		it("breaking a fork does not break sibling forks", () => {
			const view = getView(config);
			view.initialize(5);
			const fork1 = view.fork();
			const fork2 = view.fork();

			// Break fork1.
			assert.throws(() => fork1.checkout.breaker.break(new Error("broken fork")));
			assert.throws(() => fork1.root, validateUsageError(/invalid state/));

			// Sibling fork should still be usable.
			assert.equal(fork2.root, 5);
			fork2.dispose();
		});

		it("breaking a transitive fork does not break its ancestors", () => {
			const view = getView(config);
			view.initialize(5);
			const fork1 = view.fork();
			const fork2 = fork1.checkout.fork().viewWith(config);

			// Break the transitive fork.
			assert.throws(() => fork2.checkout.breaker.break(new Error("broken fork")));
			assert.throws(() => fork2.root, validateUsageError(/invalid state/));

			// fork1 should still be usable.
			assert.equal(fork1.root, 5);
			// view should still be usable.
			assert.equal(view.root, 5);
			fork1.dispose();
		});
	});
});

const defaultSf = new SchemaFactory("Checkout and view test schema");
const rootArray = defaultSf.array(defaultSf.string);

interface CheckoutViewTestArgs<TRootSchema extends ImplicitFieldSchema> {
	view: SchematizingSimpleTreeView<TRootSchema>;
	tree: CheckoutBase;
	logger: IMockLoggerExt;
	forkCheckout: (checkout: CheckoutBase) => CheckoutBase;
}

/**
 * Runs the test with root, reference, and forked views using both checkout fork methods.
 * The supplied `forkCheckout` operation uses the selected method for subsequent forks.
 *
 * TODO: users of this are making schema: one has been provided that might be close, but likely isn't fully correct..
 * TODO: users of this doesn't depend on SharedTree directly and should be moved to tests of SharedTreeView.
 */
function itView<
	T extends InsertableTreeFieldFromImplicitField<TRootSchema>,
	TRootSchema extends ImplicitFieldSchema = typeof rootArray,
>(
	title: string,
	fn: (args: CheckoutViewTestArgs<TRootSchema>) => void,
	options: {
		initialContent: { schema: TRootSchema; initialTree: T };
		skip?: true;
	},
): void;
function itView(
	title: string,
	fn: (args: CheckoutViewTestArgs<typeof rootArray>) => void,
	options?: {
		skip?: true;
	},
): void;
function itView<
	T extends InsertableField<TRootSchema>,
	TRootSchema extends ImplicitFieldSchema = typeof rootArray,
>(
	title: string,
	fn: (args: CheckoutViewTestArgs<TRootSchema>) => void,
	options: {
		initialContent?: { schema: TRootSchema; initialTree: T };
		skip?: true;
	} = {},
): void {
	const itFunction = options.skip === true ? it.skip.bind(it) : it;

	function callWithView(
		makeViewFromConfig: (config: TreeViewConfiguration<TRootSchema>) => {
			view: SchematizingSimpleTreeView<TRootSchema>;
			tree: CheckoutBase;
			logger: IMockLoggerExt;
		},
		forkCheckout: (checkout: CheckoutBase) => CheckoutBase,
	): void {
		if (options.initialContent) {
			const { logger } = new TestTreeProviderLite();
			const { view, tree } = makeViewFromConfig(
				new TreeViewConfiguration({
					schema: options.initialContent.schema,
					enableSchemaValidation,
				}),
			);
			view.initialize(options.initialContent.initialTree);
			fn({ view, tree, logger, forkCheckout });
		} else {
			const { view, tree, logger } = (
				makeViewFromConfig as unknown as (config: TreeViewConfiguration<typeof rootArray>) => {
					view: SchematizingSimpleTreeView<typeof rootArray>;
					tree: CheckoutBase;
					logger: IMockLoggerExt;
				}
			)(
				new TreeViewConfiguration({
					schema: rootArray,
					enableSchemaValidation,
				}),
			);
			view.initialize([]);
			// down cast here is safe due to overload protections
			(fn as unknown as (args: CheckoutViewTestArgs<typeof rootArray>) => void)({
				view,
				tree,
				logger,
				forkCheckout,
			});
		}
	}

	function makeReferenceView(
		config: TreeViewConfiguration<TRootSchema>,
		forkCheckout?: (checkout: CheckoutBase) => CheckoutBase,
	): {
		view: SchematizingSimpleTreeView<TRootSchema>;
		tree: CheckoutBase;
		logger: IMockLoggerExt;
	} {
		const logger = createMockLoggerExt();
		const breaker = new Breakable("createTreeCheckout", logger);

		const schema = new TreeStoredSchemaRepository();
		const checkout = createTreeCheckout(
			testIdCompressor,
			mintRevisionTag,
			testRevisionTagCodec,
			{
				forest: buildTestForest({ additionalAsserts: true, schema, breaker }),
				schema,
			},
		);
		const view = new SchematizingSimpleTreeView<TRootSchema>(
			checkout,
			config,
			new MockNodeIdentifierManager(),
		);

		if (forkCheckout === undefined) {
			return {
				view,
				tree: view.checkout,
				logger,
			};
		}
		const treeBranch = forkCheckout(view.checkout);
		const viewBranch = treeBranch.viewWith(view.config);
		assert(viewBranch instanceof SchematizingSimpleTreeView);
		return { view: viewBranch, tree: treeBranch, logger };
	}

	for (const { name, forkCheckout } of checkoutForks) {
		itFunction(`${title} (root view, ${name})`, () => {
			const provider = new TestTreeProviderLite();
			const [tree] = provider.trees;
			const branch = tree.kernel.checkout;
			callWithView(
				(config) => ({
					view: tree.kernel.viewWith(config),
					tree: branch,
					logger: provider.logger,
				}),
				forkCheckout,
			);
		});

		itFunction(`${title} (reference view, ${name})`, () => {
			callWithView((config) => makeReferenceView(config), forkCheckout);
		});

		itFunction(`${title} (forked view, ${name})`, () => {
			const provider = new TestTreeProviderLite();
			const [tree] = provider.trees;
			const branch = forkCheckout(tree.kernel.checkout);
			callWithView((config) => {
				const view = branch.viewWith(config);
				assert(view instanceof SchematizingSimpleTreeView);
				return { view, tree: branch, logger: provider.logger };
			}, forkCheckout);
		});

		itFunction(`${title} (reference forked view, ${name})`, () => {
			callWithView((config) => makeReferenceView(config, forkCheckout), forkCheckout);
		});
	}
}
