/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { AttachState } from "@fluidframework/container-definitions";
import type { OldestSupportedClientVersion } from "@fluidframework/runtime-definitions/internal";
import { UsageError } from "@fluidframework/telemetry-utils/internal";
import {
	MockFluidDataStoreRuntime,
	MockStorage,
} from "@fluidframework/test-runtime-utils/internal";

import { asAlpha } from "../../api.js";
import { currentVersion, FluidClientVersion } from "../../codec/index.js";
import {
	CommitKind,
	flattenCustomMetadata,
	RevertibleStatus,
	RevisionTagCodec,
	tagChange,
	type RevisionTag,
} from "../../core/index.js";
import { FormatValidatorBasic } from "../../external-utilities/index.js";
import { createTreeCheckout, Tree } from "../../shared-tree/index.js";
import { TreeViewConfiguration } from "../../simple-tree/index.js";
import { configuredSharedTree, type ISharedTree } from "../../treeFactory.js";
import { Breakable, type JsonCompatibleReadOnlyObject } from "../../util/index.js";
import {
	createTestUndoRedoStacks,
	StringArray,
	TestTreeProviderLite,
	viewCheckout,
} from "../utils.js";

const config = new TreeViewConfiguration({ schema: StringArray });

function setupTree(
	retainHistory: boolean | number = true,
	minVersionForCollab: OldestSupportedClientVersion = "3.14.0",
) {
	const factory = configuredSharedTree({
		retainHistory,
		minVersionForCollab,
		jsonValidator: FormatValidatorBasic,
	}).getFactory();
	const provider = new TestTreeProviderLite(2, factory);
	const [tree, peer] = provider.trees;
	const view = asAlpha(tree.viewWith(config));
	view.initialize(["a", "b", "c"]);
	provider.synchronizeMessages();
	const other = peer.viewWith(config);
	const sequenceNumbers = new Map<RevisionTag, number>();

	/** Authors one commit without sequencing it. Multiple ops form one transaction. */
	function author(
		op: (root: typeof view.root) => void,
		customMetadata?: JsonCompatibleReadOnlyObject,
	) {
		view.runTransaction(
			() => op(view.root),
			customMetadata === undefined ? undefined : { customMetadata },
		);
		return tree.kernel.checkout.getLocationHead();
	}

	/** Sequences queued ops and captures the acknowledged local head. */
	function sequence() {
		provider.synchronizeMessages();
		const commit = tree.kernel.checkout.getLocationHead();
		sequenceNumbers.set(commit.revision, provider.sequenceNumber);
		return commit;
	}

	function advanceCollaboration(rounds = 1): void {
		provider.synchronizeMessages();
		for (let index = 0; index < rounds; index++) {
			const before = provider.sequenceNumber;
			view.root.insertAtEnd(`author ${index}`);
			provider.synchronizeMessages();
			other.root.insertAtEnd(`peer ${index}`);
			provider.synchronizeMessages();
			assert(provider.minimumSequenceNumber >= before, "Both clients must advance");
		}
	}

	/** Exchanges real ops so both clients acknowledge the selected commit. */
	function advancePast(commit: ReturnType<typeof sequence>): void {
		const sequenceNumber = sequenceNumbers.get(commit.revision);
		assert(sequenceNumber !== undefined, "Sequence the named commit first");
		advanceCollaboration();
		assert(
			provider.minimumSequenceNumber >= sequenceNumber,
			"The selected pair must be outside the collaboration window",
		);
	}

	return {
		factory,
		provider,
		tree,
		peer,
		view,
		other,
		author,
		sequence,
		advanceCollaboration,
		advancePast,
	};
}

function setupDeletedHistory() {
	const fixture = setupTree(6);
	fixture.author((root) => root.removeAt(0));
	const parent = fixture.sequence();
	fixture.author((root) => root.removeAt(0));
	const target = fixture.sequence();
	fixture.advancePast(target);
	assert.equal(fixture.tree.kernel.checkout.getRemovedRoots().length, 2);
	return { ...fixture, parent, target };
}

function setupInsertedHistory(minVersionForCollab: OldestSupportedClientVersion = "3.14.0") {
	const fixture = setupTree(true, minVersionForCollab);
	fixture.author((root) => root.insertAtEnd("x"));
	const parent = fixture.sequence();
	fixture.author((root) => root.insertAtEnd("y"));
	const target = fixture.sequence();
	fixture.advancePast(target);
	return { ...fixture, parent, target };
}

function setupDetachedHistory() {
	const factory = configuredSharedTree({
		retainHistory: 3,
		minVersionForCollab: currentVersion,
		jsonValidator: FormatValidatorBasic,
	}).getFactory();
	const runtime = new MockFluidDataStoreRuntime({
		attachState: AttachState.Detached,
	});
	const tree = factory.create(runtime, "detached") as ISharedTree;
	const view = tree.viewWith(config);
	view.initialize(["a", "b", "c"]);
	view.root.removeAt(0);
	view.root.insertAtEnd("x");
	const parent = tree.kernel.checkout.getLocationHead();
	view.root.insertAtEnd("y");
	const target = tree.kernel.checkout.getLocationHead();
	return { tree, view, parent, target };
}

function createReplayView(fixture: ReturnType<typeof setupTree>) {
	const source = fixture.tree.kernel.checkout;
	const idCompressor = fixture.provider.getCompressor(fixture.tree);
	const schema = source.storedSchema.clone();
	const checkout = createTreeCheckout(
		idCompressor,
		() => idCompressor.generateCompressedId(),
		new RevisionTagCodec(idCompressor),
		{
			schema,
			forest: source.forest.clone(schema, new Breakable("Compaction replay")),
			changeFamily: source.mainBranch.changeFamily,
		},
	);
	return viewCheckout(checkout, config);
}

type Fixture = ReturnType<typeof setupTree>;
type Commit = ReturnType<Fixture["sequence"]>;

function replayCommit(view: ReturnType<typeof createReplayView>, commit: Commit): void {
	view.checkout.mainBranch.apply(
		tagChange(commit.change, commit.revision),
		CommitKind.Default,
		commit.customMetadata,
	);
}

function captureHistoryState(fixture: { readonly tree: ISharedTree }) {
	const commits = [];
	for (
		let commit: Commit | undefined = fixture.tree.kernel.checkout.getLocationHead();
		commit !== undefined;
		commit = commit.parent
	) {
		commits.push({
			commit,
			parent: commit.parent,
			change: commit.change,
			customMetadata: commit.customMetadata,
		});
	}
	return { commits };
}

describe("SharedTree history compaction", () => {
	// Shared example: Base <-- A <-- B <-- C <-- HEAD; HEAD points to C.
	// Tests name the edits they compact before appending any acknowledgment edits D/E/...
	// Base includes schema/initialization unless a restore test names initialization as A.
	// A+B keeps B's revision and both original metadata trees.
	// Skipped cases are not guarantees of the implementation.

	describe("caller-selected compaction pairs", () => {
		// Example: Make serialization throw, then compact A/B successfully without invoking that serializer.
		it("compacts without serializing history", () => {
			// Setup
			const fixture = setupInsertedHistory();
			const { serializer } = fixture.tree.kernel;
			const stringify = serializer.stringify;
			const tree = fixture.tree.kernel;
			const before = captureHistoryState(fixture).commits.length;
			serializer.stringify = () => {
				throw new Error("Compaction must not serialize history");
			};
			try {
				// Act / Verify
				assert.deepEqual(tree.compactHistory([[fixture.parent, fixture.target] as const]), 1);
			} finally {
				serializer.stringify = stringify;
			}
			// Verify
			assert.equal(captureHistoryState(fixture).commits.length, before - 1);
		});

		// Example: A/B becomes AB, then composing AB/C throws; AB stays applied and C stays unchanged.
		it("retains completed pairs when a later composition fails", () => {
			// Setup
			const fixture = setupTree();
			const commits: Commit[] = [];
			for (let index = 0; index < 3; index++) {
				fixture.author((root) => root.insertAtEnd(`${index}`));
				commits.push(fixture.sequence());
			}
			fixture.advancePast(commits[2]);
			const pairs = [[commits[0], commits[1]] as const, [commits[1], commits[2]] as const];
			const before = captureHistoryState(fixture);
			const historyLength = fixture.view.branchHistory.length;
			const lastChange = commits[2].change;
			const rebaser = fixture.tree.kernel.getLocalBranch().changeFamily.rebaser;
			const compose = rebaser.compose;
			let calls = 0;
			rebaser.compose = (...args) => {
				if (++calls === 2) {
					throw new Error("Later composition failed");
				}
				return compose.apply(rebaser, args);
			};
			try {
				// Act / Verify
				assert.throws(
					() => fixture.tree.kernel.compactHistory(pairs),
					/Later composition failed/,
				);
			} finally {
				rebaser.compose = compose;
			}
			// Verify
			const after = captureHistoryState(fixture);
			assert.equal(calls, 2);
			assert.equal(after.commits.length, before.commits.length - 1);
			assert.equal(fixture.view.branchHistory.length, historyLength - 1);
			assert(!after.commits.some(({ commit }) => commit === commits[0]));
			assert.equal(
				commits[1].parent,
				before.commits.find(({ commit }) => commit === commits[0])?.parent,
			);
			assert.equal(commits[2].parent, commits[1]);
			assert.equal(commits[2].change, lastChange);
		});

		// Example: dispose the only view of A/B; the owning SharedTree remains live.
		it(`compactHistory remains available after the TreeView is disposed`, () => {
			// Setup
			const fixture = setupInsertedHistory();
			const tree = fixture.tree.kernel;
			const pairs = [[fixture.parent, fixture.target] as const];
			const content = [...fixture.view.root];
			const before = captureHistoryState(fixture).commits.length;
			fixture.view.dispose();

			// Act
			const result = tree.compactHistory(pairs);
			// Verify
			assert.equal(result, 1);
			assert.equal(captureHistoryState(fixture).commits.length, before - 1);
			const view = fixture.tree.viewWith(config);
			try {
				assert.deepEqual([...view.root], content);
			} finally {
				view.dispose();
			}
		});

		// Re-enable when compaction supports a disposed checkout.
		it.skip("compacts retained history after the checkout is disposed", async () => {
			// Example: dispose the checkout, combine inserts x/y, then reload the same content from a summary.
			// Setup
			const fixture = setupInsertedHistory();
			const { tree, parent, target } = fixture;
			const expectedContent = [...fixture.view.root];
			const previousParent = parent.parent;
			tree.kernel.checkout.dispose();

			// Act / Verify: the surviving commit bypasses the absorbed parent.
			assert.equal(tree.kernel.compactHistory([[parent, target]]), 1);
			assert.equal(target.parent, previousParent);

			// Act: summarize and reload the compacted tree without the original checkout.
			const { summary } = await tree.summarize(true);
			const runtime = new MockFluidDataStoreRuntime({
				idCompressor: fixture.provider.getCompressor(tree),
			});
			const loaded = (await fixture.factory.load(
				runtime,
				"reloaded",
				{
					deltaConnection: runtime.createDeltaConnection(),
					objectStorage: MockStorage.createFromSummary(summary),
				},
				fixture.factory.attributes,
			)) as ISharedTree;
			const view = loaded.viewWith(config);
			try {
				// Verify
				assert.deepEqual([...view.root], expectedContent);
				await loaded.summarize(true);
			} finally {
				view.dispose();
				loaded.kernel.checkout.dispose();
			}
		});

		for (const event of ["beforeBatch", "afterBatch", "nodeChanged", "treeChanged"] as const) {
			for (const source of ["local", "remote"] as const) {
				it(`compacts during ${event} for a ${source} edit`, () => {
					// Example: an "event edit" triggers A/B compaction; a later "after event" edit still synchronizes.
					// Setup
					const fixture = setupInsertedHistory();
					const { tree, view, other, provider, parent, target } = fixture;
					const previousParent = parent.parent;
					let compacted: number | undefined;
					const compact = (): void => {
						compacted ??= tree.kernel.compactHistory([[parent, target]]);
					};
					const off =
						event === "nodeChanged" || event === "treeChanged"
							? Tree.on(view.root, event, compact)
							: tree.kernel.checkout.events.on(event, compact);
					// Act: trigger compaction from the selected local or remote event callback.
					try {
						(source === "local" ? view : other).root.insertAtEnd("event edit");
						provider.synchronizeMessages();
					} finally {
						off();
					}

					// Verify: compaction preserves the triggering edit on both clients.
					assert.equal(compacted, 1);
					assert.equal(target.parent, previousParent);
					assert.deepEqual([...view.root], [...other.root]);
					assert.equal(view.root.at(-1), "event edit");
					// Act: keep editing after the callback has completed.
					view.root.insertAtEnd("after event");
					provider.synchronizeMessages();
					// Verify
					assert.deepEqual([...view.root], [...other.root]);
					assert.equal(view.root.at(-1), "after event");
				});
			}
		}

		it("compacts during a detached nodeChanged event with deferred deletion trimming", () => {
			// Example: append "event edit" to [b,c,x,y] while its detached-tree callback compacts inserts x/y.
			// Setup
			const { tree, view, parent, target } = setupDetachedHistory();
			let compacted: number | undefined;
			const off = Tree.on(view.root, "nodeChanged", () => {
				compacted = tree.kernel.compactHistory([[parent, target]]);
			});
			// Act
			try {
				view.root.insertAtEnd("event edit");
			} finally {
				off();
			}
			// Verify
			assert.equal(compacted, 1);
			assert.deepEqual([...view.root], ["b", "c", "x", "y", "event edit"]);
		});
	});

	describe("When a pair can compact", () => {
		it("compacts a pair after the collaboration window advances", () => {
			// Example: acknowledging inserts x/y allows A <-- B to become AB without changing content.
			// Setup: A inserts x, B inserts y. Later C/D acknowledge A/B.
			// A <-- B <-- C <-- D <-- HEAD becomes A+B <-- C <-- D <-- HEAD.
			const fixture = setupTree();
			fixture.author((root) => root.insertAtEnd("x"));
			const a = fixture.sequence();
			fixture.author((root) => root.insertAtEnd("y"));
			const b = fixture.sequence();
			assert(fixture.provider.minimumSequenceNumber < fixture.provider.sequenceNumber);
			fixture.advancePast(b);
			const parent = a.parent;
			const before = [...fixture.view.root];

			// Act
			fixture.tree.kernel.compactHistory([[a, b]]);

			// Verify
			assert.equal(b.parent, parent);
			assert.deepEqual([...fixture.view.root], before);
		});

		it("compacts a pair after its fork is disposed", () => {
			// Example: dispose the fork protecting inserts x/y, then combine them into one retained commit.
			// Setup: A inserts x; B inserts y. Release the fork at B, then age A/B.
			const fixture = setupTree();
			fixture.author((root) => root.insertAtEnd("x"));
			const a = fixture.sequence();
			fixture.author((root) => root.insertAtEnd("y"));
			const b = fixture.sequence();
			const fork = fixture.view.fork();
			fixture.advancePast(b);
			fork.dispose();
			const parent = a.parent;
			const content = [...fixture.view.root];

			// Act
			fixture.tree.kernel.compactHistory([[a, b]]);

			// Verify
			assert.equal(b.parent, parent);
			assert.deepEqual([...fixture.view.root], content);
		});
	});

	describe("Compacting different ops", () => {
		type Root = ReturnType<typeof setupTree>["view"]["root"];
		const pairs: {
			name: string;
			example: string;
			first: (root: Root) => void;
			second: (root: Root) => void;
			expected: string[];
		}[] = [
			{
				name: "insert + insert",
				example: "[a,b,c] -> [a,b,c,x] -> [a,b,c,x,y]",
				first: (root) => root.insertAtEnd("x"),
				second: (root) => root.insertAtEnd("y"),
				expected: ["a", "b", "c", "x", "y"],
			},
			{
				name: "insert + delete the inserted value",
				example: "[a,b,c] -> [a,b,c,x] -> [a,b,c]",
				first: (root) => root.insertAtEnd("x"),
				second: (root) => root.removeAt(3),
				expected: ["a", "b", "c"],
			},
			{
				name: "insert + replace the inserted value",
				example: "[a,b,c] -> [a,b,c,x] -> [a,b,c,y]",
				first: (root) => root.insertAtEnd("x"),
				second: (root) => {
					root.removeAt(3);
					root.insertAtEnd("y");
				},
				expected: ["a", "b", "c", "y"],
			},
			{
				name: "insert + move the inserted value",
				example: "[a,b,c] -> [a,b,c,x] -> [x,a,b,c]",
				first: (root) => root.insertAtEnd("x"),
				second: (root) => root.moveToStart(3),
				expected: ["x", "a", "b", "c"],
			},
			{
				name: "delete + delete",
				example: "[a,b,c] -> [b,c] -> [c]",
				first: (root) => root.removeAt(0),
				second: (root) => root.removeAt(0),
				expected: ["c"],
			},
			{
				name: "delete + insert at the same position",
				example: "[a,b,c] -> [a,c] -> [a,x,c]",
				first: (root) => root.removeAt(1),
				second: (root) => root.insertAt(1, "x"),
				expected: ["a", "x", "c"],
			},
			{
				name: "move + delete the moved value",
				example: "[a,b,c] -> [b,c,a] -> [b,c]",
				first: (root) => root.moveToEnd(0),
				second: (root) => root.removeAt(2),
				expected: ["b", "c"],
			},
			{
				name: "move + move the same value back",
				example: "[a,b,c] -> [b,c,a] -> [a,b,c]",
				first: (root) => root.moveToEnd(0),
				second: (root) => root.moveToStart(2),
				expected: ["a", "b", "c"],
			},
			{
				name: "transaction + delete",
				example: "[a,b,c] -> [a,b,c,x,y] in one transaction -> [a,b,c,y]",
				first: (root) => {
					root.insertAtEnd("x");
					root.insertAtEnd("y");
				},
				second: (root) => root.removeAt(3),
				expected: ["a", "b", "c", "y"],
			},
		];
		for (const pair of pairs) {
			// Example: each pair's data above spells out the initial, intermediate and expected arrays.
			it(`replays ${pair.name} as one commit with identical content`, () => {
				// Setup: the example above defines A's and B's effects on [a,b,c].
				// A <-- B <-- C <-- D <-- HEAD; C/D only advance collaboration.
				const fixture = setupTree();
				const separate = createReplayView(fixture);
				const combined = createReplayView(fixture);
				try {
					fixture.author(pair.first);
					const a = fixture.sequence();
					fixture.author(pair.second);
					const b = fixture.sequence();
					replayCommit(separate, a);
					replayCommit(separate, b);
					assert.deepEqual([...separate.root], pair.expected, pair.example);
					fixture.advancePast(b);

					// Act: replace A/B with A+B, then apply that one commit to the initial tree.
					fixture.tree.kernel.compactHistory([[a, b]]);
					replayCommit(combined, b);

					// Verify
					assert.deepEqual([...combined.root], pair.expected, pair.example);
				} finally {
					separate.dispose();
					combined.dispose();
				}
			});
		}

		it("replays a previously combined insert/move plus its later deletion as one no-op", () => {
			// Example: inserting x, moving it, and deleting it composes to the original [a,b,c].
			// Setup: A inserts x, B moves x to the front, C deletes x.
			// [a,b,c] -> [a,b,c,x] -> [x,a,b,c] -> [a,b,c].
			// First compact A/B: A+B <-- C <-- ... <-- HEAD.
			const fixture = setupTree();
			const combined = createReplayView(fixture);
			try {
				fixture.author((root) => root.insertAtEnd("x"));
				const a = fixture.sequence();
				fixture.author((root) => root.moveToStart(3));
				const b = fixture.sequence();
				fixture.author((root) => root.removeAt(0));
				const c = fixture.sequence();
				fixture.advancePast(c);
				fixture.tree.kernel.compactHistory([[a, b]]);

				// Act: compact A+B with C, then replay A+B+C on the initial tree.
				fixture.tree.kernel.compactHistory([[b, c]]);
				replayCommit(combined, c);

				// Verify
				assert.deepEqual([...combined.root], ["a", "b", "c"]);
			} finally {
				combined.dispose();
			}
		});
	});

	describe("Composing undo and redo changes", () => {
		for (const deletion of [false, true]) {
			it(`replays ${deletion ? "delete" : "insert"} followed by its undo as one no-op`, () => {
				// Example: insert x then undo, or delete a then undo; either combined edit keeps [a,b,c].
				// Setup: A inserts x (or deletes a), B undoes A.
				// [a,b,c] -> [a,b,c,x] (or [b,c]) -> [a,b,c].
				// A <-- B <-- C <-- D <-- HEAD becomes A+B <-- C <-- D <-- HEAD.
				const fixture = setupTree();
				const combined = createReplayView(fixture);
				const stacks = createTestUndoRedoStacks(fixture.tree.kernel.checkout.events);
				try {
					fixture.author((root) => (deletion ? root.removeAt(0) : root.insertAtEnd("x")));
					const a = fixture.sequence();
					const undo = stacks.undoStack.pop() ?? assert.fail("Expected A's undo");
					undo.revert();
					const b = fixture.sequence();
					assert.deepEqual([...fixture.view.root], ["a", "b", "c"]);
					// Saved revertibles own forks. Release them before testing composition.
					stacks.unsubscribe();
					fixture.advancePast(b);

					// Act
					fixture.tree.kernel.compactHistory([[a, b]]);
					replayCommit(combined, b);

					// Verify: A+B has no net effect, including when undo restores deleted data.
					assert.deepEqual([...combined.root], ["a", "b", "c"]);
				} finally {
					stacks.unsubscribe();
					combined.dispose();
				}
			});
		}

		it("replays an undo/redo pair without changing the already inserted content", () => {
			// Example: after inserting x, combining its undo and redo must still leave [a,b,c,x].
			// Setup: A inserts x, B undoes A, C redoes A.
			// A <-- B <-- C <-- ... <-- HEAD becomes A <-- B+C <-- ... <-- HEAD.
			// B+C applied after A must keep [a,b,c,x].
			const fixture = setupTree();
			const stacks = createTestUndoRedoStacks(fixture.tree.kernel.checkout.events);
			fixture.author((root) => root.insertAtEnd("x"));
			fixture.sequence();
			const combined = createReplayView(fixture);
			try {
				const undo = stacks.undoStack.pop() ?? assert.fail("Expected A's undo");
				undo.revert();
				const b = fixture.sequence();
				const redo = stacks.redoStack.pop() ?? assert.fail("Expected B's redo");
				redo.revert();
				const c = fixture.sequence();
				assert.deepEqual([...fixture.view.root], ["a", "b", "c", "x"]);
				stacks.unsubscribe();
				fixture.advancePast(c);

				// Act
				fixture.tree.kernel.compactHistory([[b, c]]);
				replayCommit(combined, c);

				// Verify
				assert.deepEqual([...combined.root], ["a", "b", "c", "x"]);
			} finally {
				stacks.unsubscribe();
				combined.dispose();
			}
		});
	});

	describe("Undo and redo after compaction", () => {
		for (const action of ["retain undo", "undo deletion", "redo deletion"] as const) {
			// Example: A inserts x, B inserts y, C deletes a and has a saved undo.
			// Base <-- A <-- B <-- C becomes Base <-- AB <-- C; C's undo/redo must still work.
			it(
				action === "retain undo"
					? "preserves a saved undo and its fork when compacting an older pair"
					: action === "undo deletion"
						? "restores a deleted value with its saved undo after older history is compacted"
						: "reapplies a deletion with redo after older history is compacted",
				() => {
					// Setup
					const initial = setupTree();
					initial.author((root) => root.insertAtEnd("x"));
					const parent = initial.sequence();
					initial.author((root) => root.insertAtEnd("y"));
					const target = initial.sequence();
					const fixture = { ...initial, parent, target };
					const checkout = fixture.tree.kernel.checkout;
					const stacks = createTestUndoRedoStacks(checkout.events);
					const forks: ReturnType<typeof checkout.mainBranch.fork>[] = [];
					const unsubscribeFork = checkout.mainBranch.events.on("fork", (fork) => {
						forks.push(fork);
					});
					try {
						fixture.view.root.removeAt(0);
						unsubscribeFork();
						const protectedCommit = fixture.sequence();
						const undo =
							stacks.undoStack.at(-1) ?? assert.fail("Expected the deletion's undo");
						const retainedFork = forks[0] ?? assert.fail("Expected the revertible's fork");
						assert.equal(retainedFork.getHead().revision, protectedCommit.revision);
						let forkDisposed = false;
						retainedFork.events.on("dispose", () => {
							forkDisposed = true;
						});
						const protectedParent = protectedCommit.parent;
						const protectedChange = protectedCommit.change;

						fixture.author((root) => root.insertAtEnd("z"));
						fixture.sequence();
						fixture.advancePast(protectedCommit);
						const content = [...fixture.view.root];
						const grandparent = fixture.parent.parent;
						const sequenceNumber = fixture.provider.sequenceNumber;
						assert.equal(undo.status, RevertibleStatus.Valid);
						assert.equal(forkDisposed, false);
						assert(protectedParent !== undefined);
						const history = captureHistoryState(fixture);

						// C's revertible needs C's original change, so B/C must be rejected.
						assert.equal(
							fixture.tree.kernel.compactHistory([[protectedParent, protectedCommit]]),
							0,
						);
						assert.deepEqual(captureHistoryState(fixture), history);

						if (action !== "retain undo") {
							assert.equal(
								fixture.tree.kernel.compactHistory([[fixture.parent, fixture.target]]),
								1,
							);
						}
						if (action === "redo deletion") {
							undo.revert();
							fixture.sequence();
						}

						// Act
						if (action === "retain undo") {
							assert.equal(
								fixture.tree.kernel.compactHistory([[fixture.parent, fixture.target]]),
								1,
							);
						} else if (action === "undo deletion") {
							undo.revert();
							fixture.sequence();
						} else {
							const redo = stacks.redoStack.at(-1) ?? assert.fail("Expected the undo's redo");
							redo.revert();
							fixture.sequence();
						}

						// Verify
						const expected = action === "undo deletion" ? ["a", ...content] : content;
						assert.deepEqual([...fixture.view.root], expected);
						assert.deepEqual([...fixture.other.root], expected);
						assert.equal(fixture.target.parent, grandparent);
						assert.equal(protectedCommit.parent, protectedParent);
						assert.equal(protectedCommit.change, protectedChange);
						assert(
							captureHistoryState(fixture).commits.some(
								({ commit }) => commit === protectedCommit,
							),
						);
						assert.equal(forkDisposed, action !== "retain undo");
						if (action === "retain undo") {
							assert.equal(retainedFork.getHead().revision, protectedCommit.revision);
							assert.equal(undo.status, RevertibleStatus.Valid);
							assert.equal(fixture.provider.sequenceNumber, sequenceNumber);
							assert.equal(fixture.provider.peekNextMessage(), undefined);
						}
					} finally {
						unsubscribeFork();
						stacks.unsubscribe();
						fixture.view.dispose();
						fixture.other.dispose();
					}
				},
			);
		}

		// Example: Client 2 compacts inserts x/y; client 1 retains A and sends an undo that removes only x.
		it("receives an undo from a client whose history was not compacted", () => {
			// Setup
			const fixture = setupTree();
			const stacks = createTestUndoRedoStacks(fixture.tree.kernel.checkout.events);
			fixture.author((root) => root.insertAtEnd("x"));
			fixture.sequence();
			const peerA = fixture.peer.kernel.getTrunkHead();
			const undo = stacks.undoStack.pop() ?? assert.fail("Expected the insert's undo");
			// Keep this undo's local fork, but do not capture revertibles for later edits.
			stacks.unsubscribe();
			try {
				fixture.author((root) => root.insertAtEnd("y"));
				const b = fixture.sequence();
				const peerB = fixture.peer.kernel.getTrunkHead();
				assert.equal(peerB.parent, peerA);
				fixture.advancePast(b);
				const before = [...fixture.view.root];
				const uncompactedHistory = captureHistoryState(fixture);
				const sequenceNumber = fixture.provider.sequenceNumber;
				assert.equal(undo.status, RevertibleStatus.Valid);

				// The peer has no local undo fork, so it can combine the same sequenced edits.
				fixture.peer.kernel.compactHistory([[peerA, peerB]]);

				assert.equal(peerB.parent, peerA.parent);
				assert.deepEqual([...fixture.other.root], before);
				assert.deepEqual(captureHistoryState(fixture), uncompactedHistory);
				assert.equal(fixture.provider.sequenceNumber, sequenceNumber);
				assert.equal(fixture.provider.peekNextMessage(), undefined);
				assert.equal(undo.status, RevertibleStatus.Valid);

				// The author uses its original commit to submit a new undo edit to the peer.
				// Act
				undo.revert();
				assert(fixture.provider.peekNextMessage() !== undefined);
				fixture.provider.synchronizeMessages();

				// Verify
				const expected = before.filter((value) => value !== "x");
				assert.deepEqual([...fixture.view.root], expected);
				assert.deepEqual([...fixture.other.root], expected);
				assert(fixture.provider.sequenceNumber > sequenceNumber);
				assert.equal(peerB.parent, peerA.parent);
			} finally {
				if (undo.status !== RevertibleStatus.Disposed) {
					undo.dispose();
				}
				stacks.unsubscribe();
				fixture.view.dispose();
				fixture.other.dispose();
			}
		});

		for (const action of ["sequence", "undo", "redo"] as const) {
			// Example: compact x/y, then append z; undo removes only z and redo restores only z.
			it(`${action === "sequence" ? "sequences" : action === "undo" ? "undoes" : "redoes"} a later insertion without changing the earlier compacted history`, () => {
				// Setup
				const fixture = setupInsertedHistory();
				fixture.tree.kernel.compactHistory([[fixture.parent, fixture.target]]);
				const before = [...fixture.view.root];
				const head = fixture.tree.kernel.checkout.getLocationHead();
				const stacks = createTestUndoRedoStacks(fixture.tree.kernel.checkout.events);
				try {
					fixture.author((root) => root.insertAtEnd("z"));
					if (action !== "sequence") {
						fixture.sequence();
					}
					if (action === "redo") {
						const undo = stacks.undoStack.pop() ?? assert.fail("Expected insertion undo");
						undo.revert();
						fixture.sequence();
					}
					// Act
					if (action === "undo") {
						const undo = stacks.undoStack.pop() ?? assert.fail("Expected insertion undo");
						undo.revert();
					} else if (action === "redo") {
						const redo = stacks.redoStack.pop() ?? assert.fail("Expected insertion redo");
						redo.revert();
					}
					fixture.sequence();
					// Verify
					const expected = action === "undo" ? before : [...before, "z"];
					assert.deepEqual([...fixture.view.root], expected);
					assert.deepEqual([...fixture.other.root], expected);
					if (action === "sequence") {
						assert.equal(fixture.tree.kernel.getTrunkHead().parent, head);
					}
				} finally {
					stacks.unsubscribe();
				}
			});
		}

		it("inverts both operations in a composed insert/delete commit", () => {
			// Example: invert the combined insertion of x and deletion of a to restore [a,b,c].
			// Setup: A inserts x, B deletes a; A+B changes [a,b,c] to [b,c,x].
			// Its inverse must remove x AND restore a, not merely undo B.
			const fixture = setupTree();
			const combined = createReplayView(fixture);
			const separate = createReplayView(fixture);
			try {
				fixture.author((root) => root.insertAtEnd("x"));
				const a = fixture.sequence();
				fixture.author((root) => root.removeAt(0));
				const b = fixture.sequence();
				// Control: undoing B then A separately restores the initial content.
				replayCommit(separate, a);
				replayCommit(separate, b);
				for (const commit of [b, a]) {
					const inverseRevision = fixture.provider
						.getCompressor(fixture.tree)
						.generateCompressedId();
					const separateInverse = separate.checkout.mainBranch.changeFamily.rebaser.invert(
						tagChange(commit.change, commit.revision),
						false,
						inverseRevision,
					);
					separate.checkout.mainBranch.apply(
						tagChange(separateInverse, inverseRevision),
						CommitKind.Default,
						undefined,
					);
				}
				assert.deepEqual([...separate.root], ["a", "b", "c"]);
				fixture.advancePast(b);
				fixture.tree.kernel.compactHistory([[a, b]]);
				replayCommit(combined, b);
				assert.deepEqual([...combined.root], ["b", "c", "x"]);
				const revision = fixture.provider.getCompressor(fixture.tree).generateCompressedId();

				// Act
				const inverse = combined.checkout.mainBranch.changeFamily.rebaser.invert(
					tagChange(b.change, b.revision),
					false,
					revision,
				);
				combined.checkout.mainBranch.apply(
					tagChange(inverse, revision),
					CommitKind.Default,
					undefined,
				);

				// Verify
				assert.deepEqual([...combined.root], ["a", "b", "c"]);
			} finally {
				separate.dispose();
				combined.dispose();
			}
		});
	});

	describe("Transaction rollback", () => {
		for (const compact of [false, true]) {
			// Re-enable the compacting case when main compaction preserves fork transaction checkpoints.
			const test = compact ? it.skip : it;
			test(`preserves a fork transaction checkpoint ${compact ? "when main compacts history" : "without compaction"}`, () => {
				// Example: abort "fork transaction edit" after optional x/y compaction on main.
				// Setup: only the fork has an active transaction and a removed-root checkpoint.
				const { tree, view, parent, target } = setupDetachedHistory();
				view.root.insertAtEnd("before transaction");
				const expectedContent = [...view.root];
				const forkCheckout = tree.kernel.checkout.fork();
				const fork = viewCheckout(forkCheckout, config);
				try {
					forkCheckout.transaction.start();
					fork.root.insertAtEnd("fork transaction edit");
					assert.equal(tree.kernel.checkout.transaction.size, 0);
					assert.equal(forkCheckout.transaction.size, 1);
					// Act: optionally compact main while the fork's checkpoint remains active.
					if (compact) {
						assert.equal(tree.kernel.compactHistory([[parent, target]]), 1);
					}
					// Verify
					assert.doesNotThrow(() => forkCheckout.getRemovedRoots());

					// Act: abort only the fork's transaction.
					forkCheckout.transaction.abort();
					// Verify: both views retain the pre-transaction content and valid removed roots.
					assert.deepEqual([...fork.root], expectedContent);
					assert.deepEqual([...view.root], expectedContent);
					assert.doesNotThrow(() => tree.kernel.checkout.getRemovedRoots());
					assert.doesNotThrow(() => forkCheckout.getRemovedRoots());
				} finally {
					fork.dispose();
				}
			});
		}

		it("defers detached compaction so abort cannot restore deleted repair data", () => {
			// Example: defer x/y compaction during "transaction edit", abort it, then retry with deleted a intact.
			// Setup
			const { tree, view, parent, target } = setupDetachedHistory();
			const checkout = tree.kernel.checkout;
			view.root.insertAtEnd("before transaction");
			checkout.transaction.start();
			view.root.insertAtEnd("transaction edit");
			const before = captureHistoryState({ tree });
			// Act / Verify: compaction must not alter history while the checkpoint is active.
			assert.equal(tree.kernel.compactHistory([[parent, target]]), 0);
			assert.deepEqual(captureHistoryState({ tree }), before);
			// Act
			checkout.transaction.abort();
			// Verify: abort restores content without losing the detached root for a.
			assert.deepEqual([...view.root], ["b", "c", "x", "y", "before transaction"]);
			assert.deepEqual(
				checkout.getRemovedRoots().map((root) => root[2].value),
				["a"],
			);
			// Act / Verify: retry succeeds after the checkpoint is released.
			assert.equal(tree.kernel.compactHistory([[parent, target]]), 1);
			assert.doesNotThrow(() => checkout.getRemovedRoots());
			assert.deepEqual([...view.root], ["b", "c", "x", "y", "before transaction"]);
		});

		it("skips compaction inside an active transaction and allows retry afterward", () => {
			// Example: x/y compaction returns zero inside a transaction, then one after it completes.
			// Setup
			const fixture = setupInsertedHistory();
			const tree = fixture.tree.kernel;
			const pairs = [[fixture.parent, fixture.target] as const];
			const before = captureHistoryState(fixture);
			fixture.view.runTransaction(() => {
				// Act / Verify
				assert.equal(tree.compactHistory(pairs), 0);
			});
			// Verify
			assert.deepEqual(captureHistoryState(fixture), before);
			// Act / Verify: retry outside the transaction.
			assert.equal(tree.compactHistory(pairs), 1);
		});

		for (const nested of [false, true]) {
			for (const outcome of ["commit", "abort"] as const) {
				it(`preserves ${nested ? "nested" : "outer"} transaction ${outcome} when compaction is deferred`, () => {
					// Example: add "transaction edit" and delete c; deferred compaction must match pre-transaction compaction.
					// Setup: define equivalent histories with compaction before or after the transaction.
					function run(compactDuringTransaction: boolean) {
						const fixture = setupDeletedHistory();
						const { tree, view, other, provider, parent, target } = fixture;
						if (!compactDuringTransaction) {
							assert.equal(tree.kernel.compactHistory([[parent, target]]), 1);
						}
						const checkout = tree.kernel.checkout;
						checkout.transaction.start();
						view.root.insertAtEnd("transaction edit");
						if (nested) {
							checkout.transaction.start();
						}
						view.root.removeAt(0);
						if (compactDuringTransaction) {
							assert.equal(tree.kernel.compactHistory([[parent, target]]), 0);
						}
						if (nested) {
							checkout.transaction.commit();
						}
						checkout.transaction[outcome]();
						if (compactDuringTransaction) {
							assert.equal(tree.kernel.compactHistory([[parent, target]]), 1);
						}
						provider.synchronizeMessages();
						assert.deepEqual([...view.root], [...other.root]);
						view.root.insertAtEnd("after transaction");
						fixture.advanceCollaboration(10);
						assert.deepEqual([...view.root], [...other.root]);
						return {
							content: [...view.root],
							removedRoots: checkout.getRemovedRoots().map((root) => root[2]),
						};
					}

					// Act / Verify: committing or aborting either nesting level yields the same content and repair data.
					assert.deepEqual(run(true), run(false));
				});
			}
		}

		it("aborting a later transaction preserves the sequenced compacted history", () => {
			// Example: aborting a later insertion of z must keep the previously compacted inserts x/y.
			// Setup: A+B contains inserts x/y. T temporarily appends z.
			const fixture = setupInsertedHistory();
			fixture.tree.kernel.compactHistory([[fixture.parent, fixture.target]]);
			const checkout = fixture.tree.kernel.checkout;
			const before = captureHistoryState(fixture);
			const content = [...fixture.view.root];
			checkout.transaction.start();
			fixture.view.root.insertAtEnd("z");

			// Act: abort T, not the already-sequenced A+B.
			checkout.transaction.abort();
			fixture.provider.synchronizeMessages();

			// Verify: T leaves no retained commit or content change.
			assert.deepEqual(captureHistoryState(fixture), before);
			assert.deepEqual([...fixture.view.root], content);
			assert.deepEqual([...fixture.other.root], content);
		});
	});

	describe("Restoring compacted history", () => {
		describe("Restore equivalence", () => {
			// Here A is the retained initialization [a,b,c], then B/C insert or delete.
			// Extend Base <-- A <-- B <-- C with D before restoring, so there is later work to undo.
			// Compact B/C into BC, then compare restoring A or C with an uncompacted control.
			function setupHistory(pair: "insert+insert" | "delete+delete") {
				const fixture = setupTree();
				const a = fixture.tree.kernel.getTrunkHead();
				fixture.author((root) =>
					pair === "insert+insert" ? root.insertAtEnd("x") : root.removeAt(0),
				);
				const b = fixture.sequence();
				fixture.author((root) =>
					pair === "insert+insert" ? root.insertAtEnd("y") : root.removeAt(0),
				);
				const c = fixture.sequence();
				fixture.author((root) => root.insertAtEnd("d"));
				const d = fixture.sequence();
				assert.equal(b.parent, a);
				assert.equal(c.parent, b);
				assert.equal(d.parent, c);
				assert(a.revision !== "root" && c.revision !== "root");
				const compressor = fixture.provider.getCompressor(fixture.tree);
				const targets = {
					A: {
						commit: a,
						revision: compressor.decompress(a.revision),
						expected: ["a", "b", "c"],
					},
					C: {
						commit: c,
						revision: compressor.decompress(c.revision),
						expected: pair === "insert+insert" ? ["a", "b", "c", "x", "y"] : ["c"],
					},
				};
				// D and later acknowledgment edits advance collaboration without trimming A.
				fixture.advancePast(c);
				return { fixture, a, b, c, d, targets };
			}

			function restore(
				fixture: Fixture,
				revision: string,
				method: "rewindTo" | "revertTo",
			): string[] {
				if (method === "rewindTo") {
					const fork = fixture.view.fork();
					fork.rewindTo(revision);
					const rewoundContent = [...fork.root];
					// Dispose only after success so broken-checkout cleanup cannot mask a restore error.
					fork.dispose();
					return rewoundContent;
				}

				fixture.view.revertTo(revision);
				fixture.provider.synchronizeMessages();
				return [...fixture.view.root];
			}

			// Re-enable when rewinding across compacted history no longer hits assertion 0xdad.
			it.skip("rewindTo on main-branch forks restores the same revision before and after compaction", () => {
				// Example: rewind to initialization A before and after compacting inserts x/y into BC.
				// Setup: establish the uncompacted rewind result and release its protecting fork.
				const { fixture, b, c, targets } = setupHistory("insert+insert");
				const content = [...fixture.view.root];
				const head = fixture.tree.kernel.getTrunkHead();
				const before = fixture.view.fork();
				before.rewindTo(targets.A.revision);
				assert.deepEqual([...before.root], targets.A.expected);
				assert.equal(before.branchHistory.getHead()?.revision, targets.A.revision);
				// The rewound fork must not protect B/C from compaction.
				before.dispose();
				assert.deepEqual([...fixture.view.root], content);
				assert.equal(fixture.tree.kernel.getTrunkHead(), head);

				// Act: compact B/C and rewind a fresh private fork to the same revision A.
				assert.equal(fixture.tree.kernel.compactHistory([[b, c]]), 1);

				const after = fixture.view.fork();
				after.rewindTo(targets.A.revision);
				// Verify: the fork reaches A without moving either shared client's content or head.
				assert.deepEqual([...after.root], targets.A.expected);
				assert.equal(after.branchHistory.getHead()?.revision, targets.A.revision);
				assert.deepEqual([...fixture.view.root], content);
				assert.deepEqual([...fixture.other.root], content);
				assert.equal(fixture.tree.kernel.getTrunkHead(), head);
				// Dispose only after success so broken-checkout cleanup cannot mask a rewind error.
				after.dispose();
			});

			for (const pair of ["insert+insert", "delete+delete"] as const) {
				describe(pair, () => {
					for (const method of ["rewindTo", "revertTo"] as const) {
						describe(method, () => {
							if (method === "rewindTo") {
								// Example: A <-- BC <-- D; rewinding a fork to C must not move either shared client.
								it(`${pair}: rewind to the compacted survivor changes only the private fork`, () => {
									// Setup
									const { fixture, b, c, targets } = setupHistory(pair);
									fixture.tree.kernel.compactHistory([[b, c]]);
									const content = [...fixture.view.root];
									const head = fixture.tree.kernel.getTrunkHead();
									const sequenceNumber = fixture.provider.sequenceNumber;
									const fork = fixture.view.fork();
									try {
										// Act
										fork.rewindTo(targets.C.revision);
										// Verify
										assert.equal(fork.branchHistory.getHead()?.revision, targets.C.revision);
										assert.deepEqual([...fixture.view.root], content);
										assert.deepEqual([...fixture.other.root], content);
										assert.equal(fixture.tree.kernel.getTrunkHead(), head);
										assert.equal(fixture.provider.sequenceNumber, sequenceNumber);
										assert.equal(fixture.provider.peekNextMessage(), undefined);
									} finally {
										fork.dispose();
									}
								});
							} else {
								// Example: A <-- BC <-- D; reverting to C appends a new commit R after the current head.
								it(`${pair}: revert to the compacted survivor appends and sequences a new revision`, () => {
									// Setup
									const { fixture, b, c, targets } = setupHistory(pair);
									fixture.tree.kernel.compactHistory([[b, c]]);
									const head = fixture.tree.kernel.getTrunkHead();
									// Act
									fixture.view.revertTo(targets.C.revision);
									const queued = fixture.provider.peekNextMessage();
									fixture.provider.synchronizeMessages();
									// Verify
									assert(queued !== undefined);
									const newHead = fixture.tree.kernel.getTrunkHead();
									assert.equal(newHead.parent, head);
									assert.notEqual(newHead.revision, head.revision);
									assert(newHead.revision !== "root");
									assert.notEqual(
										fixture.provider.getCompressor(fixture.tree).decompress(newHead.revision),
										targets.C.revision,
									);
									assert.deepEqual([...fixture.other.root], [...fixture.view.root]);
								});
							}

							for (const target of ["A", "C"] as const) {
								/**
								 * Selects the restore-equivalence cases that the prototype currently supports.
								 * @remarks
								 * Both rewindTo(A) cases are skipped: crossing the composed B/C change invokes
								 * rollback inversion, whose single-revision requirement asserts 0xdad.
								 * A is still retained, so this is not an unavailable-target failure.
								 * Re-enable when multi-revision rollback matches the uncompacted control.
								 */
								const test = method === "rewindTo" && target === "A" ? it.skip : it;
								// Example: A <-- B <-- C <-- D becomes A <-- BC <-- D; restore A or C's content.
								test(`${pair}: ${method} to ${target} matches uncompacted history`, () => {
									// Setup: establish an uncompacted control before testing the composed history.
									const baseline = setupHistory(pair);
									const compacted = setupHistory(pair);
									try {
										assert.notEqual(baseline.fixture.tree, compacted.fixture.tree);
										assert.deepEqual(
											[...baseline.fixture.view.root],
											[...compacted.fixture.view.root],
										);
										const expected = baseline.targets[target].expected;
										const baselineResult = restore(
											baseline.fixture,
											baseline.targets[target].revision,
											method,
										);
										assert.deepEqual(
											baselineResult,
											expected,
											"Uncompacted restore must succeed first",
										);

										compacted.fixture.tree.kernel.compactHistory([[compacted.b, compacted.c]]);
										assert.equal(compacted.c.parent, compacted.a);
										assert.equal(compacted.d.parent, compacted.c);
										assert.equal(baseline.c.parent, baseline.b);
										for (const point of Object.values(compacted.targets)) {
											assert(
												captureHistoryState(compacted.fixture).commits.some(
													({ commit }) => commit === point.commit,
												),
												"Both restore targets must remain retained after compaction",
											);
										}

										// Act
										const compactedResult = restore(
											compacted.fixture,
											compacted.targets[target].revision,
											method,
										);
										// Verify
										assert.deepEqual(compactedResult, baselineResult);
										assert.deepEqual(compactedResult, expected);
									} finally {
										baseline.fixture.view.dispose();
										baseline.fixture.other.dispose();
										compacted.fixture.view.dispose();
										compacted.fixture.other.dispose();
									}
								});
							}
						});
					}
				});
			}
		});

		it("rejects rewind to an absorbed revision", () => {
			// Example: after A/B becomes AB, rewinding to absorbed A must reject without changing the fork.
			// Setup: A inserts x, B inserts y. A disappears from A+B's ancestry.
			const fixture = setupInsertedHistory();
			assert(fixture.parent.revision !== "root");
			const absorbed = fixture.provider
				.getCompressor(fixture.tree)
				.decompress(fixture.parent.revision);
			fixture.tree.kernel.compactHistory([[fixture.parent, fixture.target]]);
			const fork = fixture.view.fork();
			const before = [...fork.root];
			try {
				// Act / Verify
				assert.throws(() => fork.rewindTo(absorbed), /No commit found/);
				assert.deepEqual([...fork.root], before);
			} finally {
				fork.dispose();
			}
		});

		/**
		 * Skipped: revertTo rejects the absorbed revision with UsageError, but also breaks the view.
		 * Re-enable when this rejection leaves the view usable without submitting an edit.
		 */
		it.skip("keeps the view usable after rejecting revertTo an absorbed revision", () => {
			// Example: reverting to absorbed A rejects without changing content or submitting an edit.
			// Setup: Base <-- A <-- B becomes Base <-- AB; A is no longer a restore target.
			const fixture = setupInsertedHistory();
			assert(fixture.parent.revision !== "root");
			const absorbed = fixture.provider
				.getCompressor(fixture.tree)
				.decompress(fixture.parent.revision);
			assert.equal(fixture.tree.kernel.compactHistory([[fixture.parent, fixture.target]]), 1);
			const before = captureHistoryState(fixture);
			const content = [...fixture.view.root];

			// Act / Verify
			// The missing-target search can stop at initialization's schema change first.
			assert.throws(() => fixture.view.revertTo(absorbed), UsageError);
			assert.deepEqual(captureHistoryState(fixture), before);
			assert.deepEqual([...fixture.view.root], content);
			assert.equal(fixture.provider.peekNextMessage(), undefined);
		});

		/**
		 * Verifies that a restore callback cannot use history rewritten after it was obtained.
		 * @remarks
		 * Skipped: compaction does not invalidate the callback's captured history.
		 * Invoking it reaches internal assertion 0x7ce rather than throwing the expected UsageError.
		 * Re-enable when history invalidation rejects stale callbacks before they apply changes.
		 */
		it.skip("rejects a restore callback captured before its history was compacted", () => {
			// Example: a callback captured before inserts x/y are compacted must reject the rewritten history.
			// Setup: A inserts x, B inserts y. Save a callback that restores the initial [a,b,c].
			const { tree, view, parent, target } = setupInsertedHistory();
			let initial = view.branchHistory.getHead();
			while (initial?.getParent() !== undefined) {
				initial = initial.getParent();
			}
			const revert = initial?.revertTo ?? assert.fail("Expected a retained restore callback");
			const content = [...view.root];
			tree.kernel.compactHistory([[parent, target]]);

			// Act / Verify: invoking the saved callback must reject the rewritten history.
			assert.throws(() => revert(), UsageError);
			assert.deepEqual([...view.root], content);
		});
	});

	describe("Custom metadata", () => {
		// Example: A has {group:"a"}, B has {group:"b"}; AB retains both trees and flattens to group:"b".
		it("preserves both original trees with target metadata taking precedence", () => {
			// Setup
			const fixture = setupTree();
			fixture.author((root) => root.insertAtEnd("x"), { group: "a" });
			const a = fixture.sequence();
			fixture.author((root) => root.insertAtEnd("y"), { group: "b" });
			const b = fixture.sequence();
			const older = a.customMetadata;
			const newer = b.customMetadata;
			fixture.advancePast(b);

			// Act
			fixture.tree.kernel.compactHistory([[a, b]]);
			// Verify
			assert.deepEqual(b.customMetadata, {
				metadata: undefined,
				children: [older, newer],
			});
			assert.deepEqual(flattenCustomMetadata(b.customMetadata), { group: "b" });
		});
	});

	describe("Known lifecycle failures", () => {
		/**
		 * Verifies that trimming composed deletion history releases its detached content.
		 * @remarks
		 * Skipped: compaction does not update checkout cleanup bookkeeping for the absorbed revision.
		 * The detached root containing "a" remains after the history is trimmed.
		 * Re-enable when cleanup tracks all detached roots owned by the composed history.
		 */
		it.skip("releases both deleted roots when composed deletions leave the retention window", () => {
			// Example: after compacting deletions of a and b, trimming their history releases both detached roots.
			// Setup: A deletes a, B deletes b: [a,b,c] -> [b,c] -> [c].
			// Retain six commits; later ops will move A+B beyond that limit.
			const { tree, peer, advanceCollaboration, parent, target } = setupDeletedHistory();

			// Act
			tree.kernel.compactHistory([[parent, target]]);
			advanceCollaboration(10);

			// Verify: trimming A+B must collect both deleted roots.
			assert.deepEqual(peer.kernel.checkout.getRemovedRoots(), []);
			assert.deepEqual(tree.kernel.checkout.getRemovedRoots(), []);
		});

		/**
		 * Verifies detached-content cleanup after compaction during a later transaction.
		 * @remarks
		 * Skipped: aborting the later transaction and trimming history still leave the detached root
		 * containing "a"; cleanup bookkeeping does not follow the absorbed deletion.
		 * The kernel now skips compaction during active transactions before reaching this historical failure.
		 * Re-enable when compaction and transaction rollback preserve cleanup ownership together.
		 */
		it.skip("releases composed deletion roots after aborting a transaction active during compaction", () => {
			// Example: compact deletions of a/b, abort a later insertion, then trim both detached roots.
			// Setup: A deletes a, B deletes b; T appends "transaction edit".
			// A <-- B <-- ... <-- T <-- HEAD becomes A+B <-- ... <-- T <-- HEAD.
			// Aborting T must not restore cleanup ownership to the removed A commit.
			const { tree, peer, view, advanceCollaboration, parent, target } = setupDeletedHistory();
			const checkout = tree.kernel.checkout;
			checkout.transaction.start();
			view.root.insertAtEnd("transaction edit");

			tree.kernel.compactHistory([[parent, target]]);
			checkout.transaction.abort();
			// Act: move the compacted deletions outside the retention window.
			advanceCollaboration(10);

			// Verify: collect detached roots just as on the uncompacted peer.
			assert.deepEqual(peer.kernel.checkout.getRemovedRoots(), []);
			assert.deepEqual(checkout.getRemovedRoots(), []);
		});
	});

	describe("Summary compatibility", () => {
		/**
		 * Verifies rejection before mutation when the configured readers cannot support combined history.
		 * @remarks
		 * Skipped: the compaction entry point has no reader-compatibility gate, so the expected UsageError
		 * is not thrown for this older format configuration.
		 * Re-enable after adding a supported-version check that leaves the tree usable on rejection.
		 */
		it.skip("rejects compaction before mutation when readers use v2.117", () => {
			// Example: a v2.117 reader configuration rejects x/y compaction and still accepts a later edit.
			// Setup: A inserts x, B inserts y; collaboration permits a v2.117 reader.
			// A <-- B <-- ... <-- HEAD must remain unchanged after rejection.
			const { tree, view, provider, parent, target } = setupInsertedHistory(
				FluidClientVersion.v2_117,
			);
			const before = view.branchHistory.length;

			// Act / Verify
			assert.throws(() => tree.kernel.compactHistory([[parent, target]]), UsageError);

			assert.equal(view.branchHistory.length, before);
			assert.doesNotThrow(() => view.root.insertAtEnd("still usable"));
			provider.synchronizeMessages();
			assert.equal(view.root.at(-1), "still usable");
		});
	});
});
