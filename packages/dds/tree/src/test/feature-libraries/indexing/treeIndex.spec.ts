/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { UsageError } from "@fluidframework/telemetry-utils/internal";
import { validateUsageError } from "@fluidframework/test-runtime-utils/internal";

import {
	forEachNode,
	type AnchorNode,
	type FieldKey,
	type IEditableForest,
	type ITreeSubscriptionCursor,
	type TreeValue,
} from "../../../core/index.js";
import {
	type FlexTreeNode,
	AnchorTreeIndex,
	isTreeValue,
} from "../../../feature-libraries/index.js";
import { getOrCreateHydratedFlexTreeNode } from "../../../feature-libraries/index.js";
import type { SchematizingSimpleTreeView } from "../../../shared-tree/index.js";
import { Tree } from "../../../shared-tree/index.js";
import {
	type DirtyTreeStatus,
	getInnerNode,
	SchemaFactory,
	trackDirtyNodes,
	TreeViewConfiguration,
	type TreeNode,
} from "../../../simple-tree/index.js";
import { getOrCreateNodeFromInnerNode } from "../../../simple-tree/index.js";
import { brand, disposeSymbol, getOrCreate } from "../../../util/index.js";
import { createTestUndoRedoStacks, getView, TestTreeProviderLite } from "../../utils.js";

function readStringField(cursor: ITreeSubscriptionCursor, fieldKey: FieldKey): string {
	cursor.enterField(fieldKey);
	cursor.enterNode(0);
	const { value } = cursor;
	cursor.exitNode();
	cursor.exitField();
	assert(typeof value === "string");
	return value;
}

describe("tree indexes", () => {
	/** The field key under which the parentId node puts its identifier */
	const parentKey: FieldKey = brand("parentKey");
	/** The identifier of the parent node */
	const parentId = "parentId";
	/** The field key under which the childId node puts its identifier */
	const childKey: FieldKey = brand("childKey");
	/** The identifier of the child node */
	const childId = "childId";

	const sf = new SchemaFactory("tree-indexes");
	class IndexableChild extends sf.object("IndexableChild", {
		childKey: sf.string,
	}) {}

	class IndexableParent extends sf.object("IndexableParent", {
		parentKey: sf.string,
		child: sf.optional(IndexableChild),
	}) {}

	function createView(child?: IndexableChild) {
		const config = new TreeViewConfiguration({ schema: IndexableParent });
		const view = getView(config);
		view.initialize({ parentKey: parentId, child });

		return { view, parent: view.root };
	}

	function getOrCreateTreeNode(
		anchorNode: AnchorNode,
		forest: IEditableForest,
		root: SchematizingSimpleTreeView<typeof IndexableParent>,
	): TreeNode | TreeValue {
		const cursor = forest.allocateCursor();
		forest.moveCursorToPath(anchorNode, cursor);
		const flexNode = getOrCreateHydratedFlexTreeNode(root.getFlexTreeContext(), cursor);
		cursor.free();
		return getOrCreateNodeFromInnerNode(flexNode);
	}

	function createIndex(root: SchematizingSimpleTreeView<typeof IndexableParent>) {
		const anchorIds = new Map<AnchorNode, number>();
		const { forest } = root.checkout;
		let indexedAnchorNodeCount = 0;

		const index = new AnchorTreeIndex(
			forest,
			// Return a separate indexing function for each kind of node (parent and child).
			// These functions are very similar and could be collapsed into a single function,
			// but having them be separate better demonstrates the indexer function pattern.
			(schemaId) => {
				if (schemaId === IndexableParent.identifier) {
					return (cursor) => readStringField(cursor, parentKey);
				}
				if (schemaId === IndexableChild.identifier) {
					return (cursor) => readStringField(cursor, childKey);
				}
			},
			(anchorNodes) => {
				return anchorNodes.map((a) =>
					getOrCreate(anchorIds, a, () => indexedAnchorNodeCount++),
				);
			},
			(anchorNode: AnchorNode) => {
				const simpleTree = getOrCreateTreeNode(anchorNode, forest, root);
				if (!isTreeValue(simpleTree)) {
					return Tree.status(simpleTree);
				}
			},
		);

		return {
			index,
			assertContents(...expected: [key: string, ...values: readonly TreeNode[]][]): void {
				function assertSameElements(
					actual: Iterable<unknown>,
					expectedSet: Iterable<unknown>,
				): void {
					assert.deepEqual(new Set(actual), new Set(expectedSet));
				}

				const expectedEntries = expected.map(
					([key, ...nodes]) =>
						[
							key,
							nodes.map((f) => {
								const flexNode: FlexTreeNode = getInnerNode(f);
								assert(flexNode.isHydrated());
								return getOrCreate(
									anchorIds,
									flexNode.anchorNode,
									() => indexedAnchorNodeCount++,
								);
							}),
						] as const,
				);

				// Check that the index reports the expected size
				assert.equal(index.size, expectedEntries.length);

				// Check that all expected entries are present
				for (const [key, expectedNodes] of expectedEntries) {
					assert.equal(index.has(key), true);
					const nodes = index.get(key);
					assert(nodes !== undefined);
					assertSameElements(nodes, expectedNodes);
				}

				// Check that all iterators exactly match expected entries
				assertSameElements(
					index.keys(),
					expectedEntries.map(([key]) => key),
				);
				assertSameElements(
					index.values(),
					expectedEntries.map(([_, value]) => value),
				);
				assertSameElements(index.entries(), expectedEntries);
				assertSameElements(index, expectedEntries);

				const set = new Map(expectedEntries);
				// eslint-disable-next-line unicorn/no-array-for-each -- Testing forEach API (third param is the map)
				index.forEach((value, key, i) => {
					assert.equal(i, index);
					assert.deepEqual(value, set.get(key));
					set.delete(key);
				});
				assert.equal(set.size, 0);
			},
		};
	}

	it("can look up nodes in an initial tree", () => {
		const { view, parent } = createView(new IndexableChild({ childKey: childId }));
		const { assertContents } = createIndex(view);
		const child = parent.child;
		assert(child !== undefined);
		assertContents([parentId, parent], [childId, child]);
	});

	it("can look up an inserted node", () => {
		const { view, parent } = createView(); // create a parent with no child
		const { assertContents } = createIndex(view);
		parent.child = new IndexableChild({ childKey: childId });
		const child = parent.child;
		assert(child !== undefined);
		assertContents([parentId, parent], [childId, child]);
	});

	describe("can re-index nodes in the spine of a replaced value", () => {
		// schemas for the nested objects
		class Egg extends sf.object("Egg", {
			color: sf.string,
		}) {}
		class Bird extends sf.object("Bird", {
			eggs: sf.array(Egg),
		}) {}
		class Nest extends sf.object("Nest", {
			bird: sf.required(Bird),
		}) {}

		class Root extends sf.object("Tree", {
			nests: sf.array(Nest),
		}) {}

		// creates an index that indexes all nests on the most common color of eggs they hold
		function createNestIndex(root: SchematizingSimpleTreeView<typeof Root>) {
			const anchorIds = new Map<AnchorNode, number>();
			const { forest } = root.checkout;
			let indexedAnchorNodeCount = 0;

			const index = new AnchorTreeIndex(
				forest,
				(schemaId) => {
					if (schemaId === Nest.identifier) {
						return (cursor) => {
							const colors = new Map<string, number>();

							cursor.enterField(brand("bird"));
							cursor.enterNode(0);
							cursor.enterField(brand("eggs"));
							cursor.enterNode(0);
							cursor.enterField(brand("")); // enter the array of eggs

							forEachNode(cursor, () => {
								cursor.enterField(brand("color"));
								cursor.enterNode(0);
								const color = cursor.value;
								assert(typeof color === "string");

								// increment or initialize color count in the map
								colors.set(color, (colors.get(color) ?? 0) + 1);

								cursor.exitNode();
								cursor.exitField(); // exit "color"
							});

							cursor.exitField(); // exit the array of eggs
							cursor.exitNode(); // exit the array node
							cursor.exitField(); // exit "eggs" field
							cursor.exitNode(); // exit "Bird" node
							cursor.exitField(); // exit "bird" field

							// Early exit if no colors were found
							if (colors.size === 0) {
								throw new Error("there should be no empty nests for these tests");
							}

							// Find the color with the maximum count
							let maxColor = "";
							let maxCount = 0;
							for (const [color, count] of colors) {
								if (count > maxCount) {
									maxColor = color;
									maxCount = count;
								}
							}

							return maxColor;
						};
					}
				},
				(anchorNodes) => {
					return anchorNodes.map((a) =>
						getOrCreate(anchorIds, a, () => indexedAnchorNodeCount++),
					);
				},
				(anchorNode: AnchorNode) => {
					const cursor = forest.allocateCursor();
					forest.moveCursorToPath(anchorNode, cursor);
					const flexNode = getOrCreateHydratedFlexTreeNode(root.getFlexTreeContext(), cursor);
					cursor.free();
					const simpleTree = getOrCreateNodeFromInnerNode(flexNode);
					if (!isTreeValue(simpleTree)) {
						return Tree.status(simpleTree);
					}
				},
			);

			return {
				index,
				assertContents(...expected: [key: string, ...values: readonly TreeNode[]][]): void {
					function assertSameElements(
						actual: Iterable<unknown>,
						expectedSet: Iterable<unknown>,
					): void {
						assert.deepEqual(new Set(actual), new Set(expectedSet));
					}

					const expectedEntries = expected.map(
						([key, ...nodes]) =>
							[
								key,
								nodes.map((f) => {
									const flexNode: FlexTreeNode = getInnerNode(f);
									assert(flexNode.isHydrated());
									return getOrCreate(
										anchorIds,
										flexNode.anchorNode,
										() => indexedAnchorNodeCount++,
									);
								}),
							] as const,
					);

					// Check that the index reports the expected size
					assert.equal(index.size, expectedEntries.length);

					// Check that all expected entries are present
					for (const [key, expectedNodes] of expectedEntries) {
						assert.equal(index.has(key), true);
						const nodes = index.get(key);
						assert(nodes !== undefined);
						assertSameElements(nodes, expectedNodes);
					}

					// Check that all iterators exactly match expected entries
					assertSameElements(
						index.keys(),
						expectedEntries.map(([key]) => key),
					);
					assertSameElements(
						index.values(),
						expectedEntries.map(([_, value]) => value),
					);
					assertSameElements(index.entries(), expectedEntries);
					assertSameElements(index, expectedEntries);

					const set = new Map(expectedEntries);
					// eslint-disable-next-line unicorn/no-array-for-each -- Testing forEach API (third param is the map)
					index.forEach((value, key, i) => {
						assert.equal(i, index);
						assert.deepEqual(value, set.get(key));
						set.delete(key);
					});
					assert.equal(set.size, 0);
				},
			};
		}

		it("when a node is replaced", () => {
			const config = new TreeViewConfiguration({ schema: Root });
			const view = getView(config);
			const nest = new Nest({ bird: { eggs: [{ color: "blue" }, { color: "red" }] } });
			view.initialize({ nests: [nest] });

			const { assertContents } = createNestIndex(view);
			assertContents(["blue", nest]);

			// change the color of the blue egg so that the nest should now be indexed on "red"
			nest.bird.eggs[0].color = "red";
			assertContents(["red", nest]);
		});

		it("when a node is added", () => {
			const config = new TreeViewConfiguration({ schema: Root });
			const view = getView(config);
			const nest = new Nest({ bird: { eggs: [{ color: "blue" }, { color: "red" }] } });
			view.initialize({ nests: [nest] });

			const { assertContents } = createNestIndex(view);
			assertContents(["blue", nest]);

			// insert another red egg so that the nest should now be indexed on "red"
			nest.bird.eggs.insertAtEnd({ color: "red" });
			assertContents(["red", nest]);
		});

		it("when a node is detached", () => {
			const config = new TreeViewConfiguration({ schema: Root });
			const view = getView(config);
			const nest = new Nest({ bird: { eggs: [{ color: "blue" }, { color: "red" }] } });
			view.initialize({ nests: [nest] });

			const { assertContents } = createNestIndex(view);
			assertContents(["blue", nest]);

			// remove the blue egg so that the nest should now be indexed on "red"
			nest.bird.eggs.removeAt(0);
			assertContents(["red", nest]);
		});

		it("tracks a nested edit to a removed tree before it is restored", () => {
			const view = getView(new TreeViewConfiguration({ schema: Root }));
			const nest = new Nest({ bird: { eggs: [{ color: "blue" }] } });
			view.initialize({ nests: [nest] });
			const egg = nest.bird.eggs[0];
			const fork = view.fork();
			fork.root.nests[0].bird.eggs[0].color = "green";

			const { undoStack, unsubscribe } = createTestUndoRedoStacks(view.checkout.events);
			view.root.nests.removeAt(0);
			const undo = undoStack.pop() ?? assert.fail("Expected deletion undo");

			// Start tracking after removal to observe only the merged edit.
			const dirty = new Map<TreeNode, DirtyTreeStatus>();
			const stopTracking = trackDirtyNodes(view, dirty);
			const { index, assertContents } = createNestIndex(view);
			view.merge(fork);
			assert.equal(dirty.get(nest), undefined);
			assert.equal(dirty.get(egg), "changed");
			assertContents();
			assert.deepEqual(
				new Set([...index.allEntries()].map(([key]) => key)),
				new Set(["green"]),
			);

			undo.revert();
			assertContents(["green", nest]);
			stopTracking();
			index.dispose();
			unsubscribe();
			view.dispose();
		});
	});

	it("does not include nodes that are detached when the index is created", () => {
		const { view, parent } = createView(new IndexableChild({ childKey: childId }));
		const child = parent.child;
		assert(child !== undefined);
		parent.child = undefined;
		const { assertContents } = createIndex(view);
		assertContents([parentId, parent]);
	});

	it("does not include a removed node", () => {
		const { view, parent } = createView(new IndexableChild({ childKey: childId }));
		const { assertContents } = createIndex(view);
		const child = parent.child;
		assert(child !== undefined);
		parent.child = undefined;
		assertContents([parentId, parent]);
	});

	it("can look up multiple nodes with the same key", () => {
		// Give the child the same ID as the parent (`parentId` rather than `childId`)
		const { view, parent } = createView(new IndexableChild({ childKey: parentId }));
		const { assertContents } = createIndex(view);
		const child = parent.child;
		assert(child !== undefined);
		assertContents([parentId, parent, child]);
	});

	it("throw if given a key finder that does not return a cursor's path", () => {
		const { view, parent } = createView(new IndexableChild({ childKey: childId }));
		const { forest } = view.checkout;
		let constructionError: Error | undefined;

		assert.throws(
			() =>
				new AnchorTreeIndex(
					forest,
					(schemaId) => {
						if (schemaId === IndexableParent.identifier) {
							return (cursor) => readStringField(cursor, parentKey);
						}
						if (schemaId === IndexableChild.identifier) {
							// return a key finder that modifies the cursor
							return (cursor) => {
								cursor.exitNode();
								cursor.exitField();
								return "test";
							};
						}
					},
					() => 3,
					(anchorNode: AnchorNode) => {
						const simpleTree = getOrCreateTreeNode(anchorNode, forest, view);
						if (!isTreeValue(simpleTree)) {
							return Tree.status(simpleTree);
						}
					},
				),
			(error: Error) => {
				constructionError = error;
				return error.message === "key finder should be pure and functional";
			},
		);

		assert.throws(
			() => {
				parent.child = new IndexableChild({ childKey: "replacement" });
			},
			(error: Error) => error instanceof UsageError && error.cause === constructionError,
		);
	});

	it("cannot be read after a key finder throws while updating", () => {
		const { view, parent } = createView(new IndexableChild({ childKey: childId }));
		const { forest } = view.checkout;
		const updateError = new Error("key finder update failed");
		let failKeyFinder = false;
		const index = new AnchorTreeIndex(
			forest,
			(schemaId) => {
				if (schemaId === IndexableParent.identifier) {
					return (cursor) => readStringField(cursor, parentKey);
				}
				if (schemaId === IndexableChild.identifier) {
					return (cursor) => {
						if (failKeyFinder) {
							throw updateError;
						}
						return readStringField(cursor, childKey);
					};
				}
			},
			() => 3,
			(anchorNode: AnchorNode) => {
				const simpleTree = getOrCreateTreeNode(anchorNode, forest, view);
				if (!isTreeValue(simpleTree)) {
					return Tree.status(simpleTree);
				}
			},
		);

		failKeyFinder = true;
		const child = parent.child;
		assert(child !== undefined);
		assert.throws(() => {
			child.childKey = "replacement";
		}, updateError);
		const validateBrokenIndexError = validateUsageError(/invalid state by another error/);
		assert.throws(
			() => index.get(childId),
			(error: Error) => {
				assert.equal(error.cause, updateError);
				return validateBrokenIndexError(error);
			},
		);
	});

	it("cannot be used once disposed", () => {
		const { view } = createView(new IndexableChild({ childKey: childId }));
		const { index } = createIndex(view);
		index.dispose();

		assert.throws(() => [...index.allEntries()]);
		assert.throws(() => [...index.entries()]);
		// eslint-disable-next-line unicorn/no-array-for-each -- Testing forEach API on disposed index
		assert.throws(() => index.forEach(() => {}));
		assert.throws(() => index.get(childId));
		assert.throws(() => index.has(childId));
		assert.throws(() => [...index.keys()]);
		assert.throws(() => index.size);
		assert.throws(() => [...index.values()]);
	});

	it("does not receive updates once disposed", () => {
		const { view, parent } = createView(new IndexableChild({ childKey: childId }));
		const { index } = createIndex(view);
		index.dispose();

		parent.child = new IndexableChild({ childKey: parentId });
		assert.throws(() => index.get(parentId));
	});

	it("can be disposed only once", () => {
		const { view } = createView(new IndexableChild({ childKey: childId }));
		const { index } = createIndex(view);
		index[disposeSymbol]();
		assert.throws(() => index[disposeSymbol]());

		// check that disposal works using either api call
		const { view: view2 } = createView(new IndexableChild({ childKey: childId }));
		const { index: index2 } = createIndex(view2);
		index2.dispose();
		assert.throws(() => index2.dispose());
	});

	it("completely removes rekeyed nodes when they are garbage collected", () => {
		const provider = new TestTreeProviderLite(1);
		const tree = provider.trees[0];
		const view = tree.kernel.viewWith(
			new TreeViewConfiguration({ schema: IndexableParent, enableSchemaValidation: true }),
		);
		view.initialize(
			new IndexableParent({
				parentKey: parentId,
				child: new IndexableChild({ childKey: childId }),
			}),
		);
		provider.synchronizeMessages();
		const { index } = createIndex(view);
		const { index: indexToDispose } = createIndex(view);
		const parent = view.root;
		const child = parent.child;
		assert(child !== undefined);
		child.childKey = "updated";
		assert.equal(index.has(childId), false);
		indexToDispose.dispose();
		parent.child = undefined;
		provider.synchronizeMessages();
		// check that the detached child still exists on the index
		assert.deepEqual(
			[...index.allEntries()],
			[
				[parentId, [0]],
				["updated", [1]],
			],
		);
		// send an edit so that the detached node is garbage collected
		parent.child = new IndexableChild({ childKey: parentId });
		provider.synchronizeMessages();
		// check that the detached child is removed from the index
		assert.deepEqual([...index.allEntries()], [[parentId, [0, 2]]]);
	});
});
