/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/* eslint-disable import-x/no-internal-modules */

import { strict as assert, fail } from "node:assert";

import {
	type Anchor,
	type AnchorNode,
	EmptyKey,
	type FieldKey,
	type ITreeSubscriptionCursor,
	type MapTree,
	rootFieldKey,
} from "../../../core/index.js";
import { Context } from "../../../feature-libraries/flex-tree/context.js";
import { getCachedField, LazyField } from "../../../feature-libraries/flex-tree/lazyField.js";
import {
	LazyTreeNode,
	getOrCreateHydratedFlexTreeNode,
} from "../../../feature-libraries/flex-tree/lazyNode.js";
import { withObservation } from "../../../feature-libraries/flex-tree/observer.js";
import {
	FieldKinds,
	type FlexTreeField,
	type FlexTreeNode,
} from "../../../feature-libraries/index.js";
import { JsonAsTree } from "../../../jsonDomainSchema.js";
import {
	SchemaFactory,
	TreeViewConfiguration,
	getInnerNode,
	toUpgradeSchema,
} from "../../../simple-tree/index.js";
import {
	createIndependentTreeAlpha,
	ForestTypeOptimized,
	ForestTypeReference,
	Tree,
} from "../../../shared-tree/index.js";
import { stringSchema } from "../../../simple-tree/leafNodeSchema.js";
import { brand, disposeSymbol } from "../../../util/index.js";
import { SharedTreeTestFactory, TestTreeProviderLite } from "../../utils.js";

import { readonlyTreeWithContent } from "./utils.js";

/**
 * Test {@link LazyTreeNode} implementation.
 */
class TestLazyTree extends LazyTreeNode {}

/**
 * Creates an {@link Anchor} and an {@link AnchorNode} for the provided cursor's location.
 */
function createAnchors(
	context: Context,
	cursor: ITreeSubscriptionCursor,
): { anchor: Anchor; anchorNode: AnchorNode } {
	const anchor = context.checkout.forest.anchors.track(cursor.getPath() ?? fail());
	const anchorNode = context.checkout.forest.anchors.locate(anchor) ?? fail();

	return { anchor, anchorNode };
}

describe("LazyNode", () => {
	for (const [name, forest] of [
		["ChunkedForest", ForestTypeOptimized],
		["ObjectForest", ForestTypeReference],
	] as const) {
		for (const boxed of [false, true]) {
			it(`hands off cached ${boxed ? "boxed" : "unboxed"} child cursors after edits (${name})`, () => {
				const sf = new SchemaFactory("cursor-handoff");
				class Item extends sf.object("Item", { value: sf.number }) {}
				class Items extends sf.array("Items", Item) {}
				const view = createIndependentTreeAlpha({ forest }).viewWith(
					new TreeViewConfiguration({ schema: Items }),
				);
				view.initialize([{ value: 1 }, { value: 2 }]);
				const array = view.root;
				const item = array[1];
				const node = getInnerNode(item);
				assert(node instanceof LazyTreeNode);
				const retained = node.cursor;
				const sequence = getInnerNode(array).getBoxed(EmptyKey);
				assert(sequence.is(FieldKinds.sequence));
				array.moveToStart(1);
				assert(!node.context.withCursors.has(node));
				const result = boxed ? sequence.boxedAt(0) : sequence.atIndex(0);
				assert.equal(result, node);
				assert(node.context.withCursors.has(node));
				assert.equal(node.cursor, retained);
				assert.equal(item.value, 2);
				item.value = 3;
				assert(!node.context.withCursors.has(node));
				assert.equal(array[0], item);
				assert.equal(item.value, 3);
				const checkout = node.context.checkout;
				view.dispose();
				assert(node.isFreed());
				assert.equal(node.context.withCursors.size, 0);
				assert.throws(() => node.restoreCursor(retained));
				checkout.dispose();
			});
		}

		it(`hands off cached field cursors only when the parent position is known (${name})`, () => {
			const sf = new SchemaFactory("field-cursor-handoff");
			class Item extends sf.object("Item", { value: sf.number }) {}
			const view = createIndependentTreeAlpha({ forest }).viewWith(
				new TreeViewConfiguration({ schema: Item }),
			);
			view.initialize({ value: 1 });
			const node = getInnerNode(view.root);
			assert(node instanceof LazyTreeNode);
			const key: FieldKey = brand("value");
			const field = node.getBoxed(key);
			assert(field instanceof LazyField);
			const retained = field.cursor;
			view.root.value = 2;
			for (const entity of node.context.withCursors) entity.prepareForEdit();
			assert.equal(node.getBoxed(key), field);
			assert(!node.context.withCursors.has(field));
			const cursor = node.context.checkout.forest.allocateCursor();
			node.context.checkout.forest.tryMoveCursorToNode(node.anchor, cursor);
			assert.equal(getOrCreateHydratedFlexTreeNode(node.context, cursor), node);
			cursor.free();
			assert.equal(node.getBoxed(key), field);
			assert(node.context.withCursors.has(field));
			assert.equal(field.cursor, retained);
			field.prepareForEdit();
			assert.equal(node.tryGetField(key), field);
			assert(node.context.withCursors.has(field));
			assert.equal(field.cursor.getFieldLength(), 1);
			field.prepareForEdit();
			assert.deepEqual([...node], [field]);
			assert(node.context.withCursors.has(field));
			assert.equal(field.cursor, retained);
			assert.equal(view.root.value, 2);
			const checkout = node.context.checkout;
			view.dispose();
			checkout.dispose();
		});

		it(`reads public object properties without boxing fields and preserves observations (${name})`, () => {
			const sf = new SchemaFactory("direct-field-read");
			class Item extends sf.object("Item", { value: sf.number }) {}
			class Root extends sf.object("Root", {
				child: sf.optional(Item),
				value: sf.required(sf.number, { key: "stored-value" }),
				empty: sf.optional(sf.string),
				id: sf.identifier,
			}) {}
			const view = createIndependentTreeAlpha({ forest }).viewWith(
				new TreeViewConfiguration({ schema: Root }),
			);
			view.initialize({ child: { value: 1 }, value: 2, id: "synthetic-id" });
			const root = view.root;
			const node = getInnerNode(root);
			assert(node instanceof LazyTreeNode);
			const observed: FieldKey[] = [];
			withObservation(
				{
					observeNodeDeep: () => assert.fail("unexpected deep observation"),
					observeNodeFields: () => assert.fail("unexpected fields observation"),
					observeParentOf: () => assert.fail("unexpected parent observation"),
					observeNodeField: (parent, key) => {
						assert.equal(parent, node);
						observed.push(key);
					},
				},
				() => {
					assert.equal(root.value, 2);
					assert.equal(root.empty, undefined);
					assert.equal(root.id, "synthetic-id");
					assert(root.child instanceof Item);
				},
			);
			assert.deepEqual(observed, ["stored-value", "empty", "id", "child"]);
			for (const key of observed) assert.equal(getCachedField(node, key), undefined);
			const child = root.child;
			assert(child !== undefined);
			root.value = 4;
			assert.equal(root.child, child);
			assert.equal(child.value, 1);
			Tree.runTransaction(view, () => {
				root.child = undefined;
				assert.equal(root.child, undefined);
				root.value = 9;
				assert.equal(root.value, 9);
				return Tree.runTransaction.rollback;
			});
			assert.equal(root.child, child);
			assert.equal(root.value, 4);
			root.child = undefined;
			assert.equal(root.child, undefined);
			root.child = new Item({ value: 5 });
			assert.notEqual(root.child, child);
			assert.equal(root.child.value, 5);
			const checkout = node.context.checkout;
			view.dispose();
			assert.throws(() => root.value);
			checkout.dispose();
		});

		it(`cached parents follow moves and removal without cursor recovery (${name})`, () => {
			const sf = new SchemaFactory("cached-parents");
			class Item extends sf.object("Item", { value: sf.number }) {}
			class Items extends sf.array("Items", Item) {}
			class Root extends sf.object("Root", { left: Items, right: Items }) {}
			const view = createIndependentTreeAlpha({ forest }).viewWith(
				new TreeViewConfiguration({ schema: Root }),
			);
			view.initialize({ left: [{ value: 1 }, { value: 2 }], right: [] });
			const root = view.root;
			const item = root.left[1];
			const node = getInnerNode(item);
			assert(node instanceof LazyTreeNode);
			const originalField = node.parentField.parent;
			root.right.moveToStart(1, root.left);
			const rightNode = getInnerNode(root.right);
			const destination = rightNode.getBoxed(EmptyKey);
			for (const entity of node.context.withCursors) entity.prepareForEdit();
			let observations = 0;
			withObservation(
				{
					observeNodeDeep: () => assert.fail("unexpected deep observation"),
					observeNodeFields: () => assert.fail("unexpected fields observation"),
					observeNodeField: () => assert.fail("unexpected field observation"),
					observeParentOf: (observed) => {
						assert.equal(observed, node);
						observations++;
					},
				},
				() => {
					assert.deepEqual(node.parentField, { parent: destination, index: 0 });
					assert.equal(destination.parent, rightNode);
				},
			);
			assert.equal(observations, 1);
			assert.equal(node.context.withCursors.size, 0);
			assert.notEqual(destination, originalField);
			assert.equal(Tree.parent(item), root.right);
			assert.equal(Tree.key(item), 0);
			root.right.removeAt(0);
			assert.equal(Tree.parent(item), undefined);
			const checkout = node.context.checkout;
			view.dispose();
			assert.throws(() => node.parentField);
			assert.throws(() => destination.parent);
			checkout.dispose();
		});

		it(`cached fields preserve observation, emptiness and lifetime (${name})`, () => {
			const sf = new SchemaFactory("cached-fields");
			class Item extends sf.object("Item", { value: sf.optional(sf.number) }) {}
			const view = createIndependentTreeAlpha({ forest }).viewWith(
				new TreeViewConfiguration({ schema: Item }),
			);
			view.initialize({});
			const node = getInnerNode(view.root);
			assert(node instanceof LazyTreeNode);
			const key: FieldKey = brand("value");
			const field = node.getBoxed(key);
			for (const entity of node.context.withCursors) entity.prepareForEdit();
			let observations = 0;
			withObservation(
				{
					observeNodeDeep: () => {},
					observeNodeFields: () => {},
					observeParentOf: () => {},
					observeNodeField: (observed, observedKey) => {
						assert.equal(observed, node);
						assert.equal(observedKey, key);
						observations++;
					},
				},
				() => assert.equal(node.getBoxed(key), field),
			);
			assert.equal(observations, 1);
			assert.equal(node.context.withCursors.size, 0);
			assert.equal(node.tryGetField(key), undefined);
			view.root.value = 1;
			assert.equal(node.tryGetField(key), field);
			view.root.value = undefined;
			assert.equal(node.getBoxed(key), field);
			assert.equal(node.tryGetField(key), undefined);
			const checkout = node.context.checkout;
			view.dispose();
			assert.throws(() => node.getBoxed(key));
			checkout.dispose();
		});

		for (const compatible of [true, false]) {
			it(`invalidates cached fields after ${compatible ? "compatible" : "incompatible"} schema replacement (${name})`, () => {
				const sf = new SchemaFactory("schema-dependent-cache");
				class Item extends sf.object("Item", { value: sf.number }) {}
				const view = createIndependentTreeAlpha({ forest }).viewWith(
					new TreeViewConfiguration({ schema: Item }),
				);
				view.initialize({ value: 1 });
				const item = view.root;
				const node = getInnerNode(item);
				assert(node instanceof LazyTreeNode);
				const key: FieldKey = brand("value");
				const field = node.getBoxed(key);
				const checkout = node.context.checkout;
				checkout.updateSchema(toUpgradeSchema(compatible ? Item : [Item, sf.string]));
				assert.throws(() => node.getBoxed(key));
				assert.throws(() => field.length);
				assert.throws(() => item.value);
				assert.equal(view.compatibility.canView, compatible);
				if (!compatible) {
					checkout.updateSchema(toUpgradeSchema(Item), true);
				}
				const replacement = getInnerNode(view.root);
				assert.notEqual(replacement, node);
				assert.notEqual(replacement.getBoxed(key), field);
				assert.equal(view.root.value, 1);
				view.dispose();
				checkout.dispose();
			});
		}

		it(`invalidates cached fields after a remote schema change (${name})`, () => {
			const sf = new SchemaFactory("remote-schema-dependent-cache");
			class Item extends sf.object("Item", { value: sf.number }) {}
			const config = new TreeViewConfiguration({ schema: Item });
			const provider = new TestTreeProviderLite(
				2,
				SharedTreeTestFactory.build(() => {}, undefined, { forest }),
			);
			const [sourceTree, targetTree] = provider.trees;
			assert(sourceTree !== undefined && targetTree !== undefined);
			const source = sourceTree.viewWith(config);
			source.initialize({ value: 1 });
			provider.synchronizeMessages();
			const target = targetTree.viewWith(config);
			const item = target.root;
			const node = getInnerNode(item);
			assert(node instanceof LazyTreeNode);
			const key: FieldKey = brand("value");
			const field = node.getBoxed(key);
			const sourceNode = getInnerNode(source.root);
			assert(sourceNode instanceof LazyTreeNode);
			sourceNode.context.checkout.updateSchema(toUpgradeSchema([Item, sf.string]));
			provider.synchronizeMessages();
			assert.equal(target.compatibility.canView, false);
			assert.throws(() => node.getBoxed(key));
			assert.throws(() => field.length);
			assert.throws(() => item.value);
			source.dispose();
			target.dispose();
		});
	}

	it("cached fields preserve current reads but reject recovery in a broken forest", () => {
		const { context, cursor } = readonlyTreeWithContent({
			schema: JsonAsTree.JsonObject,
			initialTree: { x: 1 },
		});
		const node = context.root.boxedAt(0);
		assert(node !== undefined);
		const field = node.getBoxed(brand("x"));
		const breaker = context.checkout.forest.breaker;
		assert.throws(() => breaker.break(new Error("test break")), /test break/);
		assert.equal(node.getBoxed(brand("x")), field);
		assert(node instanceof LazyTreeNode);
		node.prepareForEdit();
		assert.throws(() => node.getBoxed(brand("x")), /invalid state/);
		breaker.clearError();
		cursor.free();
		context[disposeSymbol]();
	});

	it("does not reuse fields from a disposed context on the same anchors", () => {
		const { context, cursor } = readonlyTreeWithContent({
			schema: JsonAsTree.JsonObject,
			initialTree: { x: 1 },
		});
		const node = context.root.boxedAt(0);
		assert(node instanceof LazyTreeNode);
		const key: FieldKey = brand("x");
		const field = node.getBoxed(key);
		const forest = context.checkout.forest;
		const retainedAnchor = forest.anchors.track(node.anchorNode);
		cursor.free();
		context[disposeSymbol]();
		const replacement = new Context(
			context.schemaPolicy,
			context.checkout,
			context.nodeKeyManager,
		);
		const replacementNode = replacement.root.boxedAt(0);
		assert(replacementNode instanceof LazyTreeNode);
		assert.equal(replacementNode.anchorNode, forest.anchors.locate(retainedAnchor));
		assert.notEqual(replacementNode.getBoxed(key), field);
		assert.throws(() => node.getBoxed(key));
		replacement[disposeSymbol]();
		forest.anchors.forget(retainedAnchor);
	});

	describe("LazyNode", () => {
		it("parent", () => {
			const schemaFactory = new SchemaFactory("test");
			const ParentNode = schemaFactory.map("map", schemaFactory.string);

			const { context, cursor } = readonlyTreeWithContent({
				schema: ParentNode,
				initialTree: { [EmptyKey]: "test" },
			});
			cursor.enterNode(0);

			const { anchor, anchorNode } = createAnchors(context, cursor);

			const node = new TestLazyTree(
				context,
				brand(ParentNode.identifier),
				cursor,
				anchorNode,
				anchor,
			);
			const { index, parent } = node.parentField;
			assert.equal(index, 0);
			assert.equal(parent.key, rootFieldKey);
		});

		it("keys", () => {
			{
				const { context, cursor } = readonlyTreeWithContent({
					schema: JsonAsTree.JsonObject,
					initialTree: {},
				});
				cursor.enterNode(0);
				const { anchor, anchorNode } = createAnchors(context, cursor);
				const node = new TestLazyTree(
					context,
					brand(JsonAsTree.JsonObject.identifier),
					cursor,
					anchorNode,
					anchor,
				);
				assert.deepEqual([...node.keys()], []);
			}
			{
				const { context, cursor } = readonlyTreeWithContent({
					schema: JsonAsTree.JsonObject,
					initialTree: { x: 5 },
				});
				cursor.enterNode(0);
				const { anchor, anchorNode } = createAnchors(context, cursor);
				const node = new TestLazyTree(
					context,
					brand(JsonAsTree.JsonObject.identifier),
					cursor,
					anchorNode,
					anchor,
				);
				assert.deepEqual([...node.keys()], ["x"]);
			}
		});

		it("leaf", () => {
			const { context, cursor } = readonlyTreeWithContent({
				schema: stringSchema,
				initialTree: "Hello world",
			});
			cursor.enterNode(0);

			const { anchor, anchorNode } = createAnchors(context, cursor);

			const node = new LazyTreeNode(
				context,
				brand(stringSchema.identifier),
				cursor,
				anchorNode,
				anchor,
			);

			assert.equal(node.value, "Hello world");
		});
	});
});

function fieldToMapTree(field: FlexTreeField): MapTree[] {
	const results: MapTree[] = [];
	for (const child of field) {
		results.push(nodeToMapTree(child));
	}
	return results;
}

function nodeToMapTree(node: FlexTreeNode): MapTree {
	const fields: Map<FieldKey, MapTree[]> = new Map();
	for (const field of node) {
		fields.set(field.key, fieldToMapTree(field));
	}

	return { fields, type: node.type, value: node.value };
}
