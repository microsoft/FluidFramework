/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { UsageError } from "@fluidframework/telemetry-utils/internal";

import { TreeAlpha } from "../../../shared-tree/index.js";
import {
	cloneTree,
	isUnknownNode,
	SchemaFactory,
	SchemaFactoryAlpha,
	setUnknownTypePolicy,
	StagedSchemaUpgradePolicy,
	treeNodeApi as Tree,
	TreeViewConfiguration,
	TreeViewConfigurationAlpha,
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

	class OldArray extends olderFactory.array("Array", [olderFactory.string, ViewOnlyObject]) {}

	function tolerateAllUnknownTypes(config: TreeViewConfigurationAlpha): void {
		setUnknownTypePolicy(config, {
			allowsUnknownTypes: () => true,
		});
	}

	function createArrayViews() {
		const provider = new TestTreeProviderLite(2);
		const newer = provider.trees[0].viewWith(new TreeViewConfiguration({ schema: NewArray }));
		newer.initialize(new NewArray(["known", new UnknownObject({ value: "before" })]));
		provider.synchronizeMessages();

		const olderConfig = new TreeViewConfigurationAlpha({ schema: OldArray });
		tolerateAllUnknownTypes(olderConfig);
		const older = provider.trees[1].viewWith(olderConfig);
		return { newer, older, provider };
	}

	it("materializes stored-only content as unknown nodes", () => {
		const { older } = createArrayViews();

		assert.equal(older.compatibility.canView, true);
		assert.equal(older.root[0], "known");
		const unknownNode = older.root[1];
		assert.equal(isUnknownNode(unknownNode), true);
		assert.deepEqual(Object.keys(unknownNode as object), []);
		assert.throws(() => Tree.schema(unknownNode));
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

	it("rejects reinserting or cloning unknown nodes", () => {
		const { older } = createArrayViews();
		const unknownNode = older.root[1];

		assert.throws(() => older.root.insertAtEnd(unknownNode as never), /Unknown nodes/);
		assert.throws(() => cloneTree(unknownNode as never), /Unknown nodes/);
	});

	it("does not partially apply a splice that inserts unknown nodes", () => {
		const { older } = createArrayViews();
		const unknownNode = older.root[1];

		assert.throws(
			() =>
				(
					older.root as unknown as {
						splice(start: number, deleteCount: number, ...items: unknown[]): unknown;
					}
				).splice(0, 1, unknownNode),
			/Unknown nodes/,
		);
		assert.equal(older.root[0], "known");
	});

	it("propagates changes originating inside unknown nodes", () => {
		const { newer, older, provider } = createArrayViews();
		const unknownNode = older.root[1];
		assert.equal(isUnknownNode(unknownNode), true);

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
	});

	it("allows deletion and in-place reorder of unknown nodes", () => {
		const { older } = createArrayViews();
		const unknownNode = older.root[1];

		older.root.moveToStart(1);
		assert.equal(older.root[0], unknownNode);
		older.root.removeAt(0);
		assert.equal(older.root.length, 1);
	});

	it("rejects moving unknown nodes to another location", () => {
		const newFactory = new SchemaFactory(`${scope}.move`);
		const oldFactory = new SchemaFactory(`${scope}.move`);

		class Unknown extends newFactory.object("Unknown", {}) {}
		class NewItems extends newFactory.array("Items", [newFactory.string, Unknown]) {}
		class OldItems extends oldFactory.array("Items", oldFactory.string) {}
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
		tolerateAllUnknownTypes(olderConfig);
		const older = provider.trees[1].viewWith(olderConfig);
		assert.equal(isUnknownNode(older.root.left[0]), true);

		assert.throws(
			() => older.root.right.moveToEnd(0, older.root.left),
			/Unknown nodes cannot be moved/,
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
			child: oldFactory.string,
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
			tolerateAllUnknownTypes(olderConfig);
			return provider.trees[1].viewWith(olderConfig).root;
		}

		it("rejects cloning a known container", () => {
			const root = createNestedUnknownView();

			assert.throws(() => cloneTree(root.left[0]), /unknown descendants cannot be cloned/i);
		});

		it("rejects moving a known container to another location", () => {
			const root = createNestedUnknownView();

			assert.throws(() => root.right.moveToEnd(0, root.left), /Unknown nodes cannot be moved/);
			assert.equal(root.left.length, 1);
			assert.equal(root.right.length, 0);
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
		class OldItems extends oldFactory.array("Items", ViewOnly) {}
		class NewMap extends newFactory.map("Map", Unknown) {}
		class OldMap extends oldFactory.map("Map", ViewOnly) {}
		class NewRecord extends newFactory.record("Record", Unknown) {}
		class OldRecord extends oldFactory.record("Record", ViewOnly) {}
		class NewRoot extends newFactory.object("Root", {
			required: Unknown,
			optional: newFactory.optional(Unknown),
			array: NewItems,
			map: NewMap,
			record: NewRecord,
		}) {}
		class OldRoot extends oldFactory.object("Root", {
			required: ViewOnly,
			optional: oldFactory.optional(ViewOnly),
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
			tolerateAllUnknownTypes(olderConfig);
			return provider.trees[1].viewWith(olderConfig).root;
		}

		const cases: readonly [string, (root: OldRoot) => unknown][] = [
			["required fields", (root) => root.required],
			["optional fields", (root) => root.optional],
			["arrays", (root) => root.array[0]],
			["maps", (root) => root.map.get("key")],
			["records", (root) => root.record.key],
		];

		for (const [location, read] of cases) {
			it(`supports ${location}`, () => {
				assert.equal(isUnknownNode(read(createContainerView())), true);
			});
		}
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
			schema: factory.required([]),
		});
		tolerateAllUnknownTypes(olderConfig);
		const older = provider.trees[1].viewWith(olderConfig);

		assert.equal(isUnknownNode(older.root), true);
		assert.notEqual(older.root, 42);
		assert.throws(() => Tree.schema(older.root));
		const unknownRoot = older.root;
		assert.throws(() => {
			older.root = unknownRoot;
		}, /Unknown nodes/);
	});

	it("represents unknown leaves as unknown nodes in array reads", () => {
		const newFactory = new SchemaFactory(`${scope}.leafArray`);
		const oldFactory = new SchemaFactory(`${scope}.leafArray`);
		class NewLeafArray extends newFactory.array("Array", [
			newFactory.string,
			newFactory.number,
		]) {}
		class OldLeafArray extends oldFactory.array("Array", oldFactory.string) {}

		const provider = new TestTreeProviderLite(2);
		const newer = provider.trees[0].viewWith(
			new TreeViewConfiguration({ schema: NewLeafArray }),
		);
		newer.initialize(["known", 42]);
		provider.synchronizeMessages();

		const olderConfig = new TreeViewConfigurationAlpha({ schema: OldLeafArray });
		tolerateAllUnknownTypes(olderConfig);
		const older = provider.trees[1].viewWith(olderConfig);
		const unknownNode = older.root[1];

		assert.equal(isUnknownNode(unknownNode), true);
		assert.notEqual(unknownNode, 42);
		assert.equal([...older.root][1], unknownNode);
		assert.equal(TreeAlpha.child(older.root, 1), unknownNode);
		assert.equal([...TreeAlpha.children(older.root)][1]?.[1], unknownNode);
	});

	it("rejects arbitrary unknown initialization without changing the document", () => {
		const factory = new SchemaFactory(`${scope}.initialization`);
		const config = new TreeViewConfigurationAlpha({
			schema: factory.required([]),
		});
		tolerateAllUnknownTypes(config);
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
		class OldRecursive extends oldFactory.arrayRecursive("Recursive", [() => OldRecursive]) {}

		const provider = new TestTreeProviderLite(2);
		const newer = provider.trees[0].viewWith(
			new TreeViewConfiguration({ schema: NewRecursive }),
		);
		newer.initialize(new NewRecursive([new NewRecursive([new Unknown({})])]));
		provider.synchronizeMessages();

		const olderConfig = new TreeViewConfigurationAlpha({ schema: OldRecursive });
		tolerateAllUnknownTypes(olderConfig);
		const older = provider.trees[1].viewWith(olderConfig);

		const nested = older.root[0];
		assert(nested instanceof OldRecursive);
		assert.equal(isUnknownNode(nested[0]), true);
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

		const provider = new TestTreeProviderLite(3);
		const base = provider.trees[0].viewWith(new TreeViewConfiguration({ schema: BaseArray }));
		base.initialize(["known"]);
		provider.synchronizeMessages();

		const upgrading = provider.trees[1].viewWith(
			new TreeViewConfigurationAlpha({
				schema: StagedArray,
				stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(unknownUpgrade),
			}),
		);
		upgrading.upgradeSchema();
		upgrading.root.insertAtEnd(new Unknown({}));
		provider.synchronizeMessages();

		const olderConfig = new TreeViewConfigurationAlpha({ schema: BaseArray });
		tolerateAllUnknownTypes(olderConfig);
		const older = provider.trees[2].viewWith(olderConfig);

		assert.equal(older.root[0], "known");
		assert.equal(isUnknownNode(older.root[1]), true);
	});
});
