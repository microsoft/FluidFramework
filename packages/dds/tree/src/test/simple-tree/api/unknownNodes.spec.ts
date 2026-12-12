/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { UsageError } from "@fluidframework/telemetry-utils/internal";

import { asAlpha } from "../../../api.js";
import { TreeAlpha, exportSimpleSchema } from "../../../shared-tree/index.js";
import {
	cloneTree,
	isTreeNode,
	NodeKind,
	SchemaFactory,
	SchemaFactoryAlpha,
	AnnotatedAllowedTypesInternal,
	StagedSchemaUpgradePolicy,
	treeNodeApi as Tree,
	TreeViewConfiguration,
	TreeViewConfigurationAlpha,
	type TreeNode,
	toInitialSchema,
	isArrayNodeSchema,
	type AllowedTypes,
} from "../../../simple-tree/index.js";
import { TestTreeProviderLite } from "../../utils.js";

describe("unknown nodes", () => {
	const scope = "unknownNodes";
	const newerFactory = new SchemaFactory(scope);
	const olderFactory = new SchemaFactory(scope);

	class UnknownObject extends newerFactory.object("UnknownObject", {
		value: newerFactory.string,
	}) {}

	class ViewOnlyObject extends olderFactory.object("ViewOnlyObject", {
		value: olderFactory.string,
	}) {}

	class NewArray extends newerFactory.array("Array", [newerFactory.string, UnknownObject]) {}

	class OldArray extends olderFactory.array(
		"Array",
		allowUnknownTypes([olderFactory.string, ViewOnlyObject]),
	) {}

	function allowUnknownTypes<const Types extends AllowedTypes>(types: Types): Readonly<Types> {
		return AnnotatedAllowedTypesInternal.createUnannotated(types, {
			allowUnknownTypes: true,
		});
	}

	function generatedNode(value: unknown, identifier: string): TreeNode {
		assert(isTreeNode(value));
		assert.equal(Tree.schema(value).identifier, identifier);
		return value;
	}

	function createArrayViews() {
		const provider = new TestTreeProviderLite(2);
		const newer = provider.trees[0].viewWith(new TreeViewConfiguration({ schema: NewArray }));
		newer.initialize(new NewArray(["known", new UnknownObject({ value: "before" })]));
		provider.synchronizeMessages();

		const olderConfig = new TreeViewConfigurationAlpha({ schema: OldArray });
		const older = provider.trees[1].viewWith(olderConfig);
		return { newer, older, provider, olderConfig };
	}

	it("materializes stored-only content with generated schemas while reusing application classes", () => {
		const { older } = createArrayViews();

		assert.equal(older.compatibility.canView, true);
		assert.equal(older.root[0], "known");
		assert(older.root instanceof OldArray);
		assert.equal(Tree.schema(older.root), OldArray);
		const node = generatedNode(older.root[1], UnknownObject.identifier);
		assert.equal(Tree.schema(node).kind, NodeKind.Object);
		assert.notEqual(Tree.schema(node), UnknownObject);
		assert.equal(TreeAlpha.child(node, "value"), "before");
		assert.equal(older.root[1], node);
	});

	it("limits writes to the view and stored schema intersection", () => {
		const { older } = createArrayViews();

		older.root.insertAtEnd("also known");
		assert.throws(
			() => older.root.insertAtEnd(new ViewOnlyObject({ value: "not stored" })),
			/schema/,
		);
		assert.deepEqual([...older.root], ["known", older.root[1], "also known"]);
	});

	it("rejects a root replacement whose type is not stored without changing the root", () => {
		const provider = new TestTreeProviderLite(2);
		const newer = provider.trees[0].viewWith(
			new TreeViewConfiguration({ schema: [newerFactory.string, UnknownObject] }),
		);
		newer.initialize("known");
		provider.synchronizeMessages();
		const config = new TreeViewConfigurationAlpha({
			schema: allowUnknownTypes([olderFactory.string, ViewOnlyObject]),
		});
		const older = provider.trees[1].viewWith(config);
		assert.throws(() => {
			older.root = new ViewOnlyObject({ value: "not stored" });
		}, UsageError);
		assert.equal(older.root, "known");
	});

	it("does not add generated definitions to the declared or stored schema", () => {
		const expectedStored = toInitialSchema(NewArray);
		const { older, olderConfig, provider } = createArrayViews();
		generatedNode(older.root[1], UnknownObject.identifier);
		assert.equal(olderConfig.definitions.has(UnknownObject.identifier), false);
		assert.deepEqual(toInitialSchema(NewArray), expectedStored);
		assert.deepEqual(
			provider.trees[1].exportSimpleSchema(),
			exportSimpleSchema(expectedStored),
		);

		older.dispose();
		class StrictOldArray extends olderFactory.array("Array", [
			olderFactory.string,
			ViewOnlyObject,
		]) {}
		const strict = provider.trees[1].viewWith(
			new TreeViewConfiguration({ schema: StrictOldArray }),
		);
		assert.equal(strict.compatibility.canView, false);
	});

	it("clones generated nodes without widening destination allowed types", () => {
		const { older } = createArrayViews();
		const node = generatedNode(older.root[1], UnknownObject.identifier);
		const clone = generatedNode(cloneTree(node), UnknownObject.identifier);

		assert.notEqual(clone, node);
		assert.equal(Tree.schema(clone), Tree.schema(node));
		assert.equal(TreeAlpha.child(clone, "value"), "before");
		assert.throws(() => older.root.insertAtEnd(clone as never), UsageError);
		assert.equal(older.root.length, 2);
	});

	it("does not partially apply a splice that violates the destination schema", () => {
		const { older } = createArrayViews();

		assert.throws(
			() => asAlpha(older.root).splice(0, 1, new ViewOnlyObject({ value: "not stored" })),
			UsageError,
		);
		assert.equal(older.root[0], "known");
	});

	it("propagates changes originating inside unknown nodes", () => {
		const { newer, older, provider } = createArrayViews();
		const unknownNode = older.root[1];
		const node = generatedNode(unknownNode, UnknownObject.identifier);

		let treeChanged = 0;
		Tree.on(older.root, "treeChanged", () => {
			treeChanged += 1;
		});

		const unknown = newer.root[1];
		assert(unknown instanceof UnknownObject);
		unknown.value = "after";
		provider.synchronizeMessages();
		assert.equal(treeChanged, 1);
		assert.equal(older.root[1], unknownNode);
		assert.equal(TreeAlpha.child(node, "value"), "after");
	});

	it("allows deletion and in-place reorder of unknown nodes", () => {
		const { older } = createArrayViews();
		const unknownNode = older.root[1];

		older.root.moveToStart(1);
		assert.equal(older.root[0], unknownNode);
		older.root.removeAt(0);
		assert.equal(older.root.length, 1);
	});

	it("rejects moving unknown nodes to a destination that disallows their type", () => {
		const newFactory = new SchemaFactory(`${scope}.move`);
		const oldFactory = new SchemaFactory(`${scope}.move`);

		class Unknown extends newFactory.object("Unknown", {}) {}
		class NewItems extends newFactory.array("Items", [newFactory.string, Unknown]) {}
		class OldItems extends oldFactory.array("Items", allowUnknownTypes([oldFactory.string])) {}
		class NewRoot extends newFactory.object("Root", {
			left: NewItems,
			right: NewItems,
		}) {}
		class OldRoot extends oldFactory.object("Root", {
			left: OldItems,
			right: OldItems,
		}) {}

		const provider = new TestTreeProviderLite(2);
		const newer = provider.trees[0].viewWith(new TreeViewConfiguration({ schema: NewRoot }));
		newer.initialize({
			left: [new Unknown({})],
			right: [],
		});
		provider.synchronizeMessages();

		const olderConfig = new TreeViewConfigurationAlpha({ schema: OldRoot });
		const older = provider.trees[1].viewWith(olderConfig);
		generatedNode(older.root.left[0], Unknown.identifier);

		assert.throws(
			() => older.root.right.moveToEnd(0, older.root.left),
			/not allowed in destination/,
		);
		assert.equal(older.root.left.length, 1);
		assert.equal(older.root.right.length, 0);
	});

	describe("known containers with unknown descendants", () => {
		const newFactory = new SchemaFactory(`${scope}.nestedUnknown`);
		const oldFactory = new SchemaFactory(`${scope}.nestedUnknown`);

		class Unknown extends newFactory.object("Unknown", {}) {}
		class NewContainer extends newFactory.object("Container", {
			child: Unknown,
		}) {}
		class OldContainer extends oldFactory.object("Container", {
			child: allowUnknownTypes([oldFactory.string]),
		}) {}
		class NewItems extends newFactory.array("Items", NewContainer) {}
		class OldItems extends oldFactory.array("Items", OldContainer) {}
		class NewRoot extends newFactory.object("Root", {
			left: NewItems,
			right: NewItems,
		}) {}
		class OldRoot extends oldFactory.object("Root", {
			left: OldItems,
			right: OldItems,
		}) {}

		function createNestedUnknownView(): OldRoot {
			const provider = new TestTreeProviderLite(2);
			const newer = provider.trees[0].viewWith(new TreeViewConfiguration({ schema: NewRoot }));
			newer.initialize({
				left: [new NewContainer({ child: new Unknown({}) })],
				right: [],
			});
			provider.synchronizeMessages();

			const olderConfig = new TreeViewConfigurationAlpha({ schema: OldRoot });
			return provider.trees[1].viewWith(olderConfig).root;
		}

		it("preserves generated descendants through repeated cloning and insertion", () => {
			const root = createNestedUnknownView();
			const original = root.left[0];
			assert(original !== undefined);
			const first = cloneTree<typeof OldContainer>(original);
			const second = cloneTree<typeof OldContainer>(first);
			const child = generatedNode(first.child, Unknown.identifier);
			assert.equal(Tree.schema(second.child), Tree.schema(child));
			assert.notEqual(second.child, first.child);
			assert(first instanceof OldContainer);
			root.right.insertAtEnd(second);
			generatedNode(root.right[0]?.child, Unknown.identifier);
		});

		it("moves a known container with generated descendants to an allowed location", () => {
			const root = createNestedUnknownView();
			const container = root.left[0];
			root.right.moveToEnd(0, root.left);
			assert.equal(root.left.length, 0);
			assert.equal(root.right[0], container);
			generatedNode(container?.child, Unknown.identifier);
		});
	});

	describe("generated recursive containers", () => {
		const newFactory = new SchemaFactory(`${scope}.generated`);
		const oldFactory = new SchemaFactory(`${scope}.generated`);
		class NewKnown extends newFactory.object("Known", { value: newFactory.number }) {}
		class Known extends oldFactory.object("Known", { value: oldFactory.number }) {
			public double(): number {
				return this.value * 2;
			}
		}
		class NewRecursive extends newFactory.arrayRecursive("Recursive", [
			() => NewRecursive,
			NewKnown,
		]) {}
		class NewRoot extends newFactory.object("Root", {
			known: NewKnown,
			generated: NewRecursive,
		}) {}
		class OldRoot extends oldFactory.object("Root", {
			known: Known,
			generated: oldFactory.required(allowUnknownTypes([])),
		}) {}

		function createGeneratedView() {
			const provider = new TestTreeProviderLite(2);
			const newer = provider.trees[0].viewWith(new TreeViewConfiguration({ schema: NewRoot }));
			newer.initialize({
				known: { value: 1 },
				generated: new NewRecursive([
					new NewRecursive([new NewKnown({ value: 3 })]),
					new NewRecursive([]),
				]),
			});
			provider.synchronizeMessages();
			const config = new TreeViewConfigurationAlpha({ schema: OldRoot });
			const view = provider.trees[1].viewWith(config);
			const array = generatedNode(view.root.generated, NewRecursive.identifier);
			const schema = Tree.schema(array);
			assert(isArrayNodeSchema(schema));
			assert(Tree.is(array, schema));
			return { view, array, schema };
		}

		it("resolves generated references to application classes and methods", () => {
			const { view, array, schema } = createGeneratedView();
			const nested = array[0];
			assert(Tree.is(nested, schema));
			const known = nested[0];
			assert(known instanceof Known);
			assert.equal(known.double(), 6);
			assert.equal(Tree.schema(known), Tree.schema(view.root.known));
		});

		it("clones and inserts generated subtrees where their runtime schemas allow them", () => {
			const { array, schema } = createGeneratedView();
			const nested = array[0];
			assert(Tree.is(nested, schema));
			const clone = cloneTree(nested);
			assert(Tree.is(clone, schema));
			array.insertAtEnd(clone as never);
			assert.equal(array[2], clone);
			const known = clone[0];
			assert(known instanceof Known);
			assert.equal(known.double(), 6);
		});

		it("moves generated nodes between locations that allow their schema", () => {
			const { array, schema } = createGeneratedView();
			const source = array[0];
			const destination = array[1];
			assert(Tree.is(source, schema));
			assert(Tree.is(destination, schema));
			destination.moveToEnd(0, array);
			assert.equal(array.length, 1);
			assert.equal(destination[0], source);
		});
	});

	describe("container locations", () => {
		const newFactory = new SchemaFactoryAlpha(`${scope}.containers`);
		const oldFactory = new SchemaFactoryAlpha(`${scope}.containers`);

		class Unknown extends newFactory.object("Unknown", {
			value: newFactory.string,
		}) {}
		class ViewOnly extends oldFactory.object("ViewOnly", {
			value: oldFactory.string,
		}) {}
		class NewItems extends newFactory.array("Items", Unknown) {}
		class OldItems extends oldFactory.array("Items", allowUnknownTypes([ViewOnly])) {}
		class NewMap extends newFactory.map("Map", Unknown) {}
		class OldMap extends oldFactory.map("Map", allowUnknownTypes([ViewOnly])) {}
		class NewRecord extends newFactory.record("Record", Unknown) {}
		class OldRecord extends oldFactory.record("Record", allowUnknownTypes([ViewOnly])) {}
		class NewRoot extends newFactory.object("Root", {
			required: Unknown,
			optional: newFactory.optional(Unknown),
			array: NewItems,
			map: NewMap,
			record: NewRecord,
		}) {}
		class OldRoot extends oldFactory.object("Root", {
			required: allowUnknownTypes([ViewOnly]),
			optional: oldFactory.optional(allowUnknownTypes([ViewOnly])),
			array: OldItems,
			map: OldMap,
			record: OldRecord,
		}) {}

		function createContainerView(): OldRoot {
			const provider = new TestTreeProviderLite(2);
			const newer = provider.trees[0].viewWith(new TreeViewConfiguration({ schema: NewRoot }));
			newer.initialize({
				required: { value: "required" },
				optional: { value: "optional" },
				array: [{ value: "array" }],
				map: new Map([["key", { value: "map" }]]),
				record: { key: { value: "record" } },
			});
			provider.synchronizeMessages();

			const olderConfig = new TreeViewConfigurationAlpha({ schema: OldRoot });
			return provider.trees[1].viewWith(olderConfig).root;
		}

		const cases: readonly [string, string, (root: OldRoot) => unknown][] = [
			["required fields", "required", (root) => root.required],
			["optional fields", "optional", (root) => root.optional],
			["arrays", "array", (root) => root.array[0]],
			["maps", "map", (root) => root.map.get("key")],
			["records", "record", (root) => root.record.key],
		];

		for (const [location, expected, read] of cases) {
			it(`supports ${location}`, () => {
				const node = generatedNode(read(createContainerView()), Unknown.identifier);
				assert.equal(TreeAlpha.child(node, "value"), expected);
			});
		}

		const writes: readonly [string, (root: OldRoot, node: ViewOnly) => void][] = [
			[
				"required fields",
				(root, node) => {
					root.required = node;
				},
			],
			[
				"optional fields",
				(root, node) => {
					root.optional = node;
				},
			],
			["arrays", (root, node) => root.array.insertAtEnd(node)],
			[
				"maps",
				(root, node) => {
					root.map.set("key", node);
				},
			],
			[
				"records",
				(root, node) => {
					root.record.key = node;
				},
			],
		];
		for (const [location, write] of writes) {
			it(`rejects view-only writes to ${location} without changing content`, () => {
				const root = createContainerView();
				const before = TreeAlpha.exportVerbose(root);
				assert.throws(() => write(root, new ViewOnly({ value: "not stored" })), UsageError);
				assert.deepEqual(TreeAlpha.exportVerbose(root), before);
			});
		}
	});

	it("materializes an entirely generated object, array, and map graph at the root", () => {
		const factory = new SchemaFactory(`${scope}.generatedGraph`);
		class Items extends factory.array("Items", UnknownObject) {}
		class Values extends factory.map("Values", UnknownObject) {}
		class Root extends factory.object("Root", { items: Items, values: Values }) {}
		const provider = new TestTreeProviderLite(2);
		const newer = provider.trees[0].viewWith(new TreeViewConfiguration({ schema: Root }));
		newer.initialize({
			items: [{ value: "array" }],
			values: new Map([["key", { value: "map" }]]),
		});
		provider.synchronizeMessages();
		const config = new TreeViewConfigurationAlpha({
			schema: factory.required(allowUnknownTypes([])),
		});
		const older = provider.trees[1].viewWith(config);
		const root = generatedNode(older.root, Root.identifier);
		const items = generatedNode(TreeAlpha.child(root, "items"), Items.identifier);
		const values = generatedNode(TreeAlpha.child(root, "values"), Values.identifier);
		const arrayChild = generatedNode(TreeAlpha.child(items, 0), UnknownObject.identifier);
		const mapChild = generatedNode(TreeAlpha.child(values, "key"), UnknownObject.identifier);
		assert.equal(Tree.schema(items).kind, NodeKind.Array);
		assert.equal(Tree.schema(values).kind, NodeKind.Map);
		assert.equal(TreeAlpha.child(arrayChild, "value"), "array");
		assert.equal(TreeAlpha.child(mapChild, "value"), "map");
		const clone = generatedNode(cloneTree(root), Root.identifier);
		assert.deepEqual(TreeAlpha.exportVerbose(clone), TreeAlpha.exportVerbose(root));
	});

	it("supports an unknown leaf at a root with no known view types", () => {
		const factory = new SchemaFactory(`${scope}.empty`);
		const provider = new TestTreeProviderLite(2);
		const newer = provider.trees[0].viewWith(
			new TreeViewConfiguration({ schema: factory.number }),
		);
		newer.initialize(42);
		provider.synchronizeMessages();

		const olderConfig = new TreeViewConfigurationAlpha({
			schema: factory.required(allowUnknownTypes([])),
		});
		const older = provider.trees[1].viewWith(olderConfig);

		assert.equal(older.root, 42);
		assert.equal(Tree.schema(older.root), factory.number);
		const unknownRoot = older.root;
		assert.throws(() => {
			older.root = unknownRoot;
		}, UsageError);
	});

	it("unboxes stored-only leaves consistently in array and generic reads", () => {
		const newFactory = new SchemaFactory(`${scope}.leafArray`);
		const oldFactory = new SchemaFactory(`${scope}.leafArray`);
		class NewLeafArray extends newFactory.array("Array", [
			newFactory.string,
			newFactory.number,
			newFactory.null,
		]) {}
		class OldLeafArray extends oldFactory.array(
			"Array",
			allowUnknownTypes([oldFactory.string]),
		) {}

		const provider = new TestTreeProviderLite(2);
		const newer = provider.trees[0].viewWith(
			new TreeViewConfiguration({ schema: NewLeafArray }),
		);
		newer.initialize(["known", 42, null]);
		provider.synchronizeMessages();

		const olderConfig = new TreeViewConfigurationAlpha({ schema: OldLeafArray });
		const older = provider.trees[1].viewWith(olderConfig);
		const unknownNode = older.root[1];

		assert.equal(unknownNode, 42);
		assert.equal([...older.root][1], unknownNode);
		assert.equal(TreeAlpha.child(older.root, 1), unknownNode);
		assert.equal([...TreeAlpha.children(older.root)][1]?.[1], unknownNode);
		assert.equal(TreeAlpha.child(older.root, 2), null);
		assert.deepEqual(TreeAlpha.children(older.root), [
			[0, "known"],
			[1, 42],
			[2, null],
		]);
	});

	it("rejects arbitrary unknown initialization without changing the document", () => {
		const factory = new SchemaFactory(`${scope}.initialization`);
		const config = new TreeViewConfigurationAlpha({
			schema: factory.required(allowUnknownTypes([])),
		});
		const provider = new TestTreeProviderLite();
		const view = provider.trees[0].viewWith(config);
		const arbitraryUnknown: unknown = {};

		assert.throws(() => view.initialize(arbitraryUnknown as never), UsageError);
		assert.equal(view.compatibility.canInitialize, true);
	});

	it("supports recursive schemas", () => {
		const newFactory = new SchemaFactory(`${scope}.recursive`);
		const oldFactory = new SchemaFactory(`${scope}.recursive`);

		class Unknown extends newFactory.object("Unknown", {}) {}
		class NewRecursive extends newFactory.arrayRecursive("Recursive", [
			() => NewRecursive,
			Unknown,
		]) {}
		const oldTypes: readonly [() => typeof OldRecursive] = allowUnknownTypes([
			() => OldRecursive,
		]);
		class OldRecursive extends oldFactory.arrayRecursive("Recursive", oldTypes) {}

		const provider = new TestTreeProviderLite(2);
		const newer = provider.trees[0].viewWith(
			new TreeViewConfiguration({ schema: NewRecursive }),
		);
		newer.initialize(new NewRecursive([new NewRecursive([new Unknown({})])]));
		provider.synchronizeMessages();

		const olderConfig = new TreeViewConfigurationAlpha({ schema: OldRecursive });
		const older = provider.trees[1].viewWith(olderConfig);

		const nested = older.root[0];
		assert(nested instanceof OldRecursive);
		generatedNode(nested[0], Unknown.identifier);
	});

	it("integrates with staged allowed-type upgrades", () => {
		const newFactory = new SchemaFactoryAlpha(`${scope}.staged`);
		const oldFactory = new SchemaFactoryAlpha(`${scope}.staged`);

		class Unknown extends newFactory.object("Unknown", {}) {}
		const stagedUnknown = SchemaFactoryAlpha.staged(Unknown);
		const unknownUpgrade = stagedUnknown.metadata.stagedSchemaUpgrade;
		assert(unknownUpgrade !== undefined);

		class StagedArray extends newFactory.array(
			"Array",
			SchemaFactoryAlpha.types([newFactory.string, stagedUnknown]),
		) {}
		class BaseArray extends oldFactory.array("Array", oldFactory.string) {}
		class OlderArray extends oldFactory.array(
			"Array",
			allowUnknownTypes([oldFactory.string]),
		) {}

		const provider = new TestTreeProviderLite(3);
		const base = provider.trees[0].viewWith(new TreeViewConfiguration({ schema: BaseArray }));
		base.initialize(["known"]);
		provider.synchronizeMessages();

		const olderConfig = new TreeViewConfigurationAlpha({ schema: OlderArray });
		const older = provider.trees[2].viewWith(olderConfig);
		assert.equal(older.root[0], "known");

		const upgrading = provider.trees[1].viewWith(
			new TreeViewConfigurationAlpha({
				schema: StagedArray,
				stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(unknownUpgrade),
			}),
		);
		upgrading.upgradeSchema();
		upgrading.root.insertAtEnd(new Unknown({}));
		provider.synchronizeMessages();

		assert.equal(older.root[0], "known");
		generatedNode(older.root[1], Unknown.identifier);
	});
});
