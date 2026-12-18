/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { isStableId } from "@fluidframework/id-compressor/internal";
import {
	MockHandle,
	validateAssertionError,
	validateUsageError,
} from "@fluidframework/test-runtime-utils/internal";

import { FluidClientVersion } from "../../../codec/index.js";
import { type DeltaMark, type NormalizedUpPath, rootFieldKey } from "../../../core/index.js";
import {
	currentObserver,
	defaultSchemaPolicy,
	jsonableTreeFromFieldCursor,
	MockNodeIdentifierManager,
	TreeStatus,
	type StableNodeIdentifier,
} from "../../../feature-libraries/index.js";
import { FieldKinds } from "../../../feature-libraries/index.js";
import { asAlpha } from "../../../api.js";
import {
	createIndependentTreeAlpha,
	independentView,
	exportVerboseFiltered,
	SchematizingSimpleTreeView,
	TreeAlpha,
	TreeBeta,
	type TreeCheckout,
} from "../../../shared-tree/index.js";
/* eslint-disable import-x/no-internal-modules */
import {
	deltaMarksToArrayOpsWithRetain,
	tryGetSchema,
} from "../../../simple-tree/api/treeNodeApi.js";
/* eslint-enable import-x/no-internal-modules */
// eslint-disable-next-line import-x/no-internal-modules
import { fieldCursorFromVerbose } from "../../../simple-tree/api/verboseTree.js";
import {
	Context,
	createField,
	UnhydratedContext,
	UnhydratedFlexTreeNode,
	UnhydratedGeneralNode,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../simple-tree/core/index.js";
import {
	createTreeNodeFromInner,
	getInnerNode,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../simple-tree/core/treeNodeKernel.js";
// eslint-disable-next-line import-x/no-internal-modules
import { getUnhydratedContext } from "../../../simple-tree/createContext.js";
// eslint-disable-next-line import-x/no-internal-modules
import { SchemaComponent } from "../../../simple-tree/treeSchema.js";
import {
	type ArrayNodeDeltaOp,
	type ArrayNodeTreeChangedDeltaOp,
	type InsertableField,
	type InsertableTreeNodeFromImplicitAllowedTypes,
	isTreeNode,
	KeyEncodingOptions,
	type NodeFromSchema,
	StagedSchemaUpgradePolicy,
	SchemaFactory,
	SchemaFactoryAlpha,
	toInitialSchema,
	toStoredSchema,
	type TransactionVoidResult,
	treeNodeApi as Tree,
	type TreeChangeEvents,
	type TreeFieldFilter,
	type TreeLeafValue,
	type TreeNode,
	type TreeView,
	TreeViewConfiguration,
	unhydratedFlexTreeFromInsertable,
	type UnsafeUnknownSchema,
	type VerboseTree,
} from "../../../simple-tree/index.js";
import {
	booleanSchema,
	handleSchema,
	nullSchema,
	numberSchema,
	stringSchema,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../simple-tree/leafNodeSchema.js";
import { brand, type areSafelyAssignable, type requireTrue } from "../../../util/index.js";
import { ajvValidator } from "../../codec/index.js";
import {
	AllowsUnknownOptionalFields,
	HasMinimalValueField,
	hasUnknownOptionalFieldsDocument,
	Minimal,
	testDocumentIndependentView,
	testDocuments,
	testSimpleTrees,
} from "../../testTrees.js";
import {
	checkoutWithContent,
	chunkFromJsonableTrees,
	fieldCursorFromInsertable,
	getView,
	testIdCompressor,
	TestTreeProviderLite,
	type TreeStoredContentStrict,
} from "../../utils.js";
import { describeHydration, getViewForForkedBranch, hydrate } from "../utils.js";

const schema = new SchemaFactoryAlpha("com.example");

class Point extends schema.object("Point", {}) {}

describe("treeNodeApi", () => {
	describeHydration(
		"trackObservations",
		(init) => {
			it("no reads", () => {
				class Point2D extends schema.object("Point", {
					x: schema.number,
				}) {}
				const node = init(Point2D, { x: 0 });

				const out = TreeAlpha.trackObservations(
					() => assert.fail(),
					() => "x",
				);
				node.x = 1;
				assert.equal(out.result, "x");
			});

			it("field read, unhydrated", () => {
				class PointX extends schema.object("Point", {
					x: schema.number,
				}) {}
				const node = init(PointX, { x: 0 });
				const invalidations: string[] = [];

				const out = TreeAlpha.trackObservations(
					() => invalidations.push("Read X"),
					() => node.x,
				);
				assert.deepEqual(invalidations, []);
				assert.equal(out.result, 0);
				node.x = 2;
				assert.deepEqual(invalidations, ["Read X"]);
				node.x = 3;
				assert.deepEqual(invalidations, ["Read X", "Read X"]);
				out.unsubscribe();
				node.x = 4;
				assert.deepEqual(invalidations, ["Read X", "Read X"]);
			});

			it("optional field unhydrated", () => {
				class PointX extends schema.object("Point", {
					x: SchemaFactory.optional(schema.number),
				}) {}
				const node = init(PointX, {});
				const invalidations: string[] = [];

				const out = TreeAlpha.trackObservations(
					() => invalidations.push("Read keys"),
					() => [...Object.keys(node)],
				);
				assert.deepEqual(invalidations, []);
				assert.deepEqual(out.result, []);
				node.x = 2;
				assert.deepEqual(invalidations, ["Read keys"]);
			});

			it("parent unhydrated", () => {
				class PointX extends schema.object("Point", {}) {}
				const node = init(PointX, {});

				assert.throws(
					() => {
						TreeAlpha.trackObservations(
							() => assert.fail(),
							() => [Tree.parent(node)],
						);
					},
					validateUsageError(/parent/),
				);
			});

			describe("array", () => {
				class Numbers extends schema.array("Array", schema.number) {}
				it("read cases", () => {
					const node = init(Numbers, []);
					const invalidations: Set<string> = new Set();

					TreeAlpha.trackObservations(
						() => invalidations.add("length"),
						() => node.length,
					);
					TreeAlpha.trackObservations(
						() => invalidations.add("children"),
						() => TreeAlpha.children(node),
					);
					TreeAlpha.trackObservations(
						() => invalidations.add("in"),
						() => 0 in node,
					);
					TreeAlpha.trackObservations(
						() => invalidations.add("child"),
						() => TreeAlpha.child(node, 0),
					);
					TreeAlpha.trackObservations(
						() => invalidations.add("exportCompressed"),
						() =>
							TreeAlpha.exportCompressed(node, {
								minVersionForCollab: FluidClientVersion.v2_0,
							}),
					);
					TreeAlpha.trackObservations(
						() => invalidations.add("exportConcise"),
						() => TreeBeta.exportConcise(node, {}),
					);
					TreeAlpha.trackObservations(
						() => invalidations.add("exportVerbose"),
						() => TreeAlpha.exportVerbose(node, {}),
					);

					// Should not invalidate:
					TreeAlpha.trackObservations(
						() => invalidations.add("is"),
						() => Tree.is(node, Numbers),
					);

					assert.deepEqual(invalidations, new Set());
					node.insertAtStart(1);
					assert.deepEqual(
						invalidations,
						new Set([
							"length",
							"children",
							"in",
							"child",
							"exportCompressed",
							"exportConcise",
							"exportVerbose",
						]),
					);
				});
			});

			it("multiple nodes", () => {
				class Component extends schema.object("Component", {
					value: schema.number,
				}) {}

				class Point2d extends schema.object("Point", {
					x: Component,
					y: Component,
				}) {}

				const node = init(Point2d, { x: { value: 1 }, y: { value: 2 } });

				const log: string[] = [];

				TreeAlpha.trackObservations(
					() => log.push("node.x"),
					() => node.x,
				);

				TreeAlpha.trackObservations(
					() => log.push("node.y"),
					() => node.y,
				);

				TreeAlpha.trackObservations(
					() => log.push("node.x.value"),
					() => node.x.value,
				);

				TreeAlpha.trackObservations(
					() => log.push("node.y.value"),
					() => node.y.value,
				);

				const x = node.x;
				const y = node.y;

				TreeAlpha.trackObservations(
					() => log.push("x.value"),
					() => x.value,
				);

				TreeAlpha.trackObservations(
					() => log.push("y.value"),
					() => y.value,
				);

				TreeAlpha.trackObservationsOnce(
					() => log.push("x.parent"),
					() => Tree.parent(x),
				);

				TreeAlpha.trackObservationsOnce(
					() => log.push("y.parent"),
					() => Tree.parent(y),
				);

				TreeAlpha.trackObservations(
					() => log.push("deep"),
					() => currentObserver?.observeNodeDeep(getInnerNode(node)),
				);

				log.push("change: x.value");
				node.x.value = 3;

				log.push("change: y");
				node.y = new Component({ value: 4 });

				assert.deepEqual(log, [
					"change: x.value",
					"node.x.value",
					"x.value",
					"deep",
					"change: y",
					"node.y",
					"node.y.value",
					"y.parent",
					"deep",
				]);
			});

			it("aliased fields", () => {
				class Point2d extends schema.object("Point", {
					x: SchemaFactory.required(schema.number, { key: "X" }),
					y: schema.number,
				}) {}

				const node = init(Point2d, { x: 1, y: 2 });

				const log: string[] = [];

				TreeAlpha.trackObservations(
					() => log.push("x"),
					() => node.x,
				);

				TreeAlpha.trackObservations(
					() => log.push("y"),
					() => node.y,
				);

				log.push("change: x");
				node.x = 3;

				log.push("change: y");
				node.y = 4;

				assert.deepEqual(log, ["change: x", "x", "change: y", "y"]);
			});
		},
		() => {
			it("example 1", () => {
				const factory = new SchemaFactory("com.example");
				class MyNode extends factory.object("MyNode", {
					someChild: [() => Child],
				}) {}

				class Child extends factory.object("Child", {
					bar: SchemaFactory.number,
					baz: SchemaFactory.number,
				}) {}

				const nodeA = new MyNode({ someChild: { bar: 3, baz: 4 } });
				const nodeB = new MyNode({ someChild: { bar: 3, baz: 4 } });

				let cachedFoo: undefined | number;

				function foo(): number {
					// Compute and cache this "foo" value, and clear the cache when the fields read in the callback to compute it change.
					cachedFoo ??= TreeAlpha.trackObservationsOnce(
						() => {
							cachedFoo = undefined;
						},
						() => nodeA.someChild.bar + nodeB.someChild.baz,
					).result;
					return cachedFoo;
				}

				assert.equal(cachedFoo, undefined);
				assert.equal(foo(), 7);
				assert.equal(cachedFoo, 7);
				nodeA.someChild.bar = 0;
				assert.equal(cachedFoo, undefined);
				assert.equal(foo(), 4);

				function fooManual(): number {
					// Compute and cache this "foo" value, and clear the cache when the fields read in the callback to compute it change.
					if (cachedFoo === undefined) {
						cachedFoo = nodeA.someChild.bar + nodeB.someChild.baz;
						const invalidate = (): void => {
							cachedFoo = undefined;
							for (const u of unsubscribe) {
								u();
							}
						};
						const unsubscribe: (() => void)[] = [
							TreeBeta.on(nodeA, "nodeChanged", (data) => {
								if (data.changedProperties.has("someChild")) {
									invalidate();
								}
							}),
							TreeBeta.on(nodeB, "nodeChanged", (data) => {
								if (data.changedProperties.has("someChild")) {
									invalidate();
								}
							}),
							TreeBeta.on(nodeA.someChild, "nodeChanged", (data) => {
								if (data.changedProperties.has("bar")) {
									invalidate();
								}
							}),
							TreeBeta.on(nodeB.someChild, "nodeChanged", (data) => {
								if (data.changedProperties.has("baz")) {
									invalidate();
								}
							}),
						];
					}
					return cachedFoo;
				}

				nodeA.someChild.bar = 3;
				assert.equal(cachedFoo, undefined);
				assert.equal(fooManual(), 7);
				assert.equal(cachedFoo, 7);
				nodeA.someChild.bar = 0;
				assert.equal(cachedFoo, undefined);
				assert.equal(fooManual(), 4);
			});

			it("example 2", () => {
				const factory = new SchemaFactory("com.example");
				class Vector extends factory.object("Vector", {
					x: SchemaFactory.number,
					y: SchemaFactory.number,
				}) {
					#length: number | undefined = undefined;
					public length(): number {
						if (this.#length === undefined) {
							const result = TreeAlpha.trackObservationsOnce(
								() => {
									this.#length = undefined;
								},
								() => Math.hypot(this.x, this.y),
							);
							this.#length = result.result;
						}
						return this.#length;
					}
				}
				const vec = new Vector({ x: 3, y: 4 });
				assert.equal(vec.length(), 5);
				vec.x = 0;
				assert.equal(vec.length(), 4);
			});
		},
	);

	describe("is", () => {
		it("is", () => {
			const config = new TreeViewConfiguration({ schema: [Point, schema.number] });
			const view = getView(config);
			view.initialize({});
			const { root } = view;
			assert(Tree.is(root, Point));
			assert(root instanceof Point);
			assert(!Tree.is(root, schema.number));
			assert(Tree.is(5, schema.number));
			assert(!Tree.is(root, schema.number));
			assert(!Tree.is(5, Point));

			const NotInDocument = schema.object("never", {});
			// Using a schema that is not in the document works:
			assert(!Tree.is(root, NotInDocument));
		});

		it("`is` can narrow polymorphic leaf field content", () => {
			const config = new TreeViewConfiguration({ schema: [schema.number, schema.string] });
			const view = getView(config);
			view.initialize("x");
			const { root } = view;
			if (Tree.is(root, schema.number)) {
				const _check: number = root;
				assert.fail();
			} else {
				const value: string = root;
				assert.equal(value, "x");
			}
		});

		it("`is` can narrow polymorphic combinations of value and objects", () => {
			const config = new TreeViewConfiguration({ schema: [Point, schema.string] });
			const view = getView(config);
			view.initialize("x");
			const { root } = view;
			if (Tree.is(root, Point)) {
				const _check: Point = root;
				assert.fail();
			} else {
				const value: string = root;
				assert.equal(value, "x");
			}
		});

		it("`is` can handle leaves", () => {
			// true case for primitive
			assert(Tree.is(5, schema.number));
			// non-leaf primitives
			assert(!Tree.is(BigInt(5), schema.number));
			assert(!Tree.is(Symbol(), schema.number));
			// non-node objects
			assert(!Tree.is({}, schema.number));
			assert(!Tree.is(Tree, schema.null));
			// node to leaf
			assert(!Tree.is(hydrate(Point, {}), schema.number));
			// null: its a special case since its sorta an object
			assert(!Tree.is(null, schema.number));
			assert(Tree.is(null, schema.null));
			// handle: its a special case since it is an object but not a node
			assert(!Tree.is(null, schema.handle));
			assert(Tree.is(new MockHandle(1), schema.handle));
		});

		it("supports allowed types", () => {
			assert(!Tree.is(5, []));
			assert(!Tree.is(5, [schema.string]));
			assert(Tree.is(5, [schema.string, schema.number]));
		});

		it("errors on base type", () => {
			const Base = schema.object("Test", {});
			class Derived extends Base {}
			const node = new Derived({});
			// Check instanceof alternative works:
			assert(node instanceof Base);
			assert.throws(
				() => Tree.is(node, Base),
				validateUsageError(
					/Two schema classes were used \(CustomObjectNode and Derived\) which derived from the same SchemaFactory generated class \("com.example.Test"\)/,
				),
			);
		});
	});

	describe("schema", () => {
		it("primitives", () => {
			assert.equal(Tree.schema(5), numberSchema);
			assert.equal(Tree.schema(""), stringSchema);
			assert.equal(Tree.schema(true), booleanSchema);
			assert.equal(Tree.schema(new MockHandle(5)), handleSchema);
			assert.equal(Tree.schema(null), nullSchema);
			assert.equal(tryGetSchema({}), undefined);
		});

		it("unhydrated node", () => {
			assert.equal(Tree.schema(new Point({})), Point);
			const nodePojo = schema.object("Node", {});
			assert.equal(Tree.schema(new nodePojo({})), nodePojo);
		});

		it("hydrated node", () => {
			assert.equal(Tree.schema(hydrate(Point, {})), Point);
		});
	});

	describeHydration("upward path", (init) => {
		for (const [name, keyApi] of [
			["key", (n: TreeNode): string | undefined | number => Tree.key(n)],
			["key2", (n: TreeNode): string | undefined | number => TreeAlpha.key2(n)],
		] as const) {
			it(name, () => {
				class Child extends schema.object("Child", {
					x: Point,
					y: schema.optional(Point, { key: "stable-y" }),
				}) {}
				class Root extends schema.array("Root", Child) {}
				const root = init(Root, [
					{ x: {}, y: undefined },
					{ x: {}, y: {} },
				]);

				// This is this how we handle root keys.
				// Seems odd for detached fields other than root to have `rootFieldKey` key though.
				// Exactly which key is given in this case is undocumented, it could change in the future.
				// TreeAlpha.key2 just gives undefined, which is documented.
				const rootKey = name === "key" ? rootFieldKey : undefined;

				assert.equal(keyApi(root), rootKey);
				assert.equal(keyApi(root[0]), 0);
				assert.equal(keyApi(root[0].x), "x");
				assert.equal(keyApi(root[1]), 1);
				assert.equal(keyApi(root[1].x), "x");
				assert(root[1].y !== undefined);
				assert.equal(keyApi(root[1].y), "y");

				const added = new Child({ x: {}, y: {} });

				assert.equal(keyApi(added), rootKey);

				// Check index is updated after insert.
				root.insertAtStart(added);
				assert.equal(keyApi(root[2]), 2);
				assert.equal(keyApi(added), 0);

				// Check index is updated after removal.
				root.removeRange(0, 1);
				assert.equal(keyApi(root[1]), 1);
				assert.equal(keyApi(added), rootKey);
			});
		}

		it("parent", () => {
			class Child extends schema.object("Child", { x: Point }) {}
			class Root extends schema.array("Root", Child) {}
			const config = new TreeViewConfiguration({ schema: Root });
			const view = getView(config);
			const root = new Root([{ x: {} }, { x: {} }]);
			view.initialize(root);

			assert.equal(Tree.parent(root), undefined);
			assert.equal(Tree.parent(root[0]), root);
			assert.equal(Tree.parent(root[1]), root);
			assert.equal(Tree.parent(root[1].x), root[1]);

			const added = new Child({ x: {} });

			assert.equal(Tree.parent(added), undefined);
			root.insertAtStart(added);
			assert.equal(Tree.parent(added), root);
			root.removeRange(0, 1);
			assert.equal(Tree.parent(added), undefined);

			view.dispose();
			assert.throws(
				() => Tree.parent(root),
				validateUsageError(/Cannot access a deleted node/),
			);
		});

		it("key", () => {
			class Child extends schema.object("Child", { x: Point }) {}
			class Root extends schema.array("Root", Child) {}
			const config = new TreeViewConfiguration({ schema: Root });
			const view = getView(config);
			const root = new Root([{ x: {} }, { x: {} }]);
			view.initialize(root);

			assert.equal(Tree.key(root), rootFieldKey);
			assert.equal(Tree.key(root[0]), 0);
			assert.equal(Tree.key(root[1]), 1);
			assert.equal(Tree.key(root[1].x), "x");

			const added = new Child({ x: {} });

			assert.equal(Tree.key(added), rootFieldKey);
			root.insertAtStart(added);
			assert.equal(Tree.key(added), 0);
			root.removeRange(0, 1);
			assert.equal(Tree.key(added), rootFieldKey);

			view.dispose();
			assert.throws(() => Tree.key(root), validateUsageError(/Cannot access a deleted node/));
		});
	});

	it("treeStatus", () => {
		class Root extends schema.object("Root", { x: Point }) {}
		const config = new TreeViewConfiguration({ schema: Root });
		const view = getView(config);
		view.initialize({ x: {} });
		const { root } = view;
		const child = root.x;
		const newChild = new Point({});
		assert.equal(Tree.status(root), TreeStatus.InDocument);
		assert.equal(Tree.status(child), TreeStatus.InDocument);
		assert.equal(Tree.status(newChild), TreeStatus.New);
		root.x = newChild;
		assert.equal(Tree.status(root), TreeStatus.InDocument);
		assert.equal(Tree.status(child), TreeStatus.Removed);
		assert.equal(Tree.status(newChild), TreeStatus.InDocument);

		view.dispose();
		assert.equal(Tree.status(root), TreeStatus.Deleted);
		assert.equal(Tree.status(child), TreeStatus.Deleted);
		assert.equal(Tree.status(newChild), TreeStatus.Deleted);

		// TODO: test Deleted status when caused by removal from the tree + expiring from removed status.
	});

	describe("child", () => {
		describe("object", () => {
			it("Simple", () => {
				class TestObject extends schema.object("TestObject", {
					foo: schema.string,
					bar: schema.optional(schema.string),
					"0": schema.number,
					"1": SchemaFactory.optional(schema.number),
				}) {}
				const config = new TreeViewConfiguration({ schema: TestObject });
				const view = getView(config);
				view.initialize({
					foo: "test",
					0: 42,
				});
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, "foo"), "test");
				assert.equal(TreeAlpha.child(tree, 0), 42);
				assert.equal(TreeAlpha.child(tree, "0"), 42);

				assert.equal(TreeAlpha.child(tree, "bar"), undefined);
				assert.equal(TreeAlpha.child(tree, 1), undefined);
				assert.equal(TreeAlpha.child(tree, "1"), undefined);

				assert.equal(TreeAlpha.child(tree, "baz"), undefined);
				assert.equal(TreeAlpha.child(tree, 2), undefined);
				assert.equal(TreeAlpha.child(tree, "2"), undefined);
			});

			it("IDs of unhydrated nodes are considered", () => {
				class TestObject extends schema.object("TestObject", {
					id: schema.identifier,
				}) {}
				const tree: TestObject = new TestObject({});

				assert(TreeAlpha.child(tree, "id") !== undefined);
			});

			it("Fields are accessed by property key and not stored key", () => {
				class TestObject extends schema.object("TestObject", {
					foo: SchemaFactory.optional(schema.string, { key: "bar" }),
				}) {}
				const tree: TestObject = new TestObject({
					foo: "Hello world!",
				});

				assert(TreeAlpha.child(tree, "foo") === "Hello world!");
				assert(TreeAlpha.child(tree, "bar") === undefined);
			});

			it("Unknown optional fields not considered", () => {
				class TestObjectOld extends schema.object(
					"TestObject",
					{
						foo: schema.string,
					},
					{
						allowUnknownOptionalFields: true,
					},
				) {}

				class TestObjectNew extends schema.object("TestObject", {
					foo: schema.string,
					bar: schema.optional(schema.string),
				}) {}

				const oldViewConfig = new TreeViewConfiguration({
					schema: TestObjectOld,
				});
				const newViewConfig = new TreeViewConfiguration({
					schema: TestObjectNew,
				});

				const checkoutWithNewSchema = checkoutWithInitialTree(
					newViewConfig,
					new TestObjectNew({ foo: "Hello", bar: "World" }),
				);

				const viewWithOldSchema = new SchematizingSimpleTreeView(
					checkoutWithNewSchema,
					oldViewConfig,
					new MockNodeIdentifierManager(),
				);

				assert(viewWithOldSchema.compatibility.canView);

				const tree = viewWithOldSchema.root;

				assert.equal(TreeAlpha.child(tree, "foo"), "Hello");
				assert.equal(TreeAlpha.child(tree, "bar"), undefined);
			});

			it("Subclass properties are not considered", () => {
				class TestObject extends schema.object("TestObject", {
					foo: schema.string,
				}) {
					public readonly bar: string = "Bar";
				}
				const config = new TreeViewConfiguration({ schema: TestObject });
				const view = getView(config);
				view.initialize({
					foo: "test",
				});
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, "bar"), undefined);
			});

			it("Shadowed properties", () => {
				class TestObject extends schema.object("TestObject", {
					toString: schema.string,
				}) {}
				const config = new TreeViewConfiguration({ schema: TestObject });
				const view = getView(config);
				view.initialize({
					toString: "test",
				});
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, "toString"), "test");
			});

			it("Recursive", () => {
				class TestObject extends schema.objectRecursive("TestObject", {
					label: schema.string,
					data: schema.optionalRecursive([() => TestObject]),
				}) {}
				const config = new TreeViewConfiguration({ schema: TestObject });
				const view = getView(config);
				view.initialize(
					new TestObject({
						label: "A",
						data: new TestObject({
							label: "B",
							data: new TestObject({
								label: "C",
								data: undefined,
							}),
						}),
					}),
				);
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, "label"), "A");
				assert.equal(TreeAlpha.child(tree, "foo"), undefined);
				assert.equal(TreeAlpha.child(tree, 0), undefined);

				const b = TreeAlpha.child(tree, "data");
				assert(b !== undefined && isTreeNode(b));

				assert.equal(TreeAlpha.child(b, "label"), "B");
				assert.equal(TreeAlpha.child(b, "foo"), undefined);
				assert.equal(TreeAlpha.child(b, 0), undefined);

				const c = TreeAlpha.child(b, "data");
				assert(c !== undefined && isTreeNode(c));

				assert.equal(TreeAlpha.child(c, "label"), "C");
				assert.equal(TreeAlpha.child(c, "data"), undefined);
				assert.equal(TreeAlpha.child(c, "foo"), undefined);
				assert.equal(TreeAlpha.child(c, 0), undefined);
			});
		});

		describe("map", () => {
			it("Simple", () => {
				class TestMap extends schema.map("TestObject", schema.string) {}
				const config = new TreeViewConfiguration({ schema: TestMap });
				const view = getView(config);
				view.initialize({
					foo: "Hello",
					0: "World",
				});
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, "foo"), "Hello");
				assert.equal(TreeAlpha.child(tree, "0"), "World");
				assert.equal(TreeAlpha.child(tree, 0), undefined); // Numeric keys are not supported by Map nodes

				assert.equal(TreeAlpha.child(tree, "bar"), undefined);
				assert.equal(TreeAlpha.child(tree, "1"), undefined);
				assert.equal(TreeAlpha.child(tree, 1), undefined);
			});

			it("Subclass properties are not considered", () => {
				class TestMap extends schema.map("TestObject", schema.string) {
					public readonly bar: string = "Bar";
				}
				const config = new TreeViewConfiguration({ schema: TestMap });
				const view = getView(config);
				view.initialize({
					foo: "Hello",
					0: "World",
				});
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, "bar"), undefined);
			});

			it("Recursive", () => {
				class TestMap extends schema.mapRecursive("TestObject", [
					schema.string,
					() => TestMap,
				]) {}
				const config = new TreeViewConfiguration({ schema: TestMap });
				const view = getView(config);
				view.initialize(
					new TestMap({
						label: "A",
						data: new TestMap({
							label: "B",
							data: new TestMap({
								label: "C",
							}),
						}),
					}),
				);
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, "label"), "A");
				assert.equal(TreeAlpha.child(tree, "foo"), undefined);
				assert.equal(TreeAlpha.child(tree, 0), undefined);

				const b = TreeAlpha.child(tree, "data");
				assert(b !== undefined && isTreeNode(b));

				assert.equal(TreeAlpha.child(b, "label"), "B");
				assert.equal(TreeAlpha.child(b, "foo"), undefined);
				assert.equal(TreeAlpha.child(b, 0), undefined);

				const c = TreeAlpha.child(b, "data");
				assert(c !== undefined && isTreeNode(c));

				assert.equal(TreeAlpha.child(c, "label"), "C");
				assert.equal(TreeAlpha.child(c, "data"), undefined);
				assert.equal(TreeAlpha.child(c, "foo"), undefined);
				assert.equal(TreeAlpha.child(c, 0), undefined);
			});
		});

		describe("record", () => {
			it("Simple", () => {
				class TestRecord extends schema.record("TestRecord", schema.string) {}
				const config = new TreeViewConfiguration({ schema: TestRecord });
				const view = getView(config);
				view.initialize({
					foo: "Hello",
					0: "World",
				});
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, "foo"), "Hello");
				assert.equal(TreeAlpha.child(tree, "0"), "World");
				assert.equal(TreeAlpha.child(tree, 0), "World");

				assert.equal(TreeAlpha.child(tree, "bar"), undefined);
				assert.equal(TreeAlpha.child(tree, "1"), undefined);
				assert.equal(TreeAlpha.child(tree, 1), undefined);
			});

			it("Recursive", () => {
				class TestRecord extends schema.recordRecursive("TestRecord", [
					schema.string,
					() => TestRecord,
				]) {}
				const config = new TreeViewConfiguration({ schema: TestRecord });
				const view = getView(config);
				view.initialize(
					new TestRecord({
						label: "A",
						data: new TestRecord({
							label: "B",
							data: new TestRecord({
								label: "C",
							}),
						}),
					}),
				);
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, "label"), "A");
				assert.equal(TreeAlpha.child(tree, "foo"), undefined);
				assert.equal(TreeAlpha.child(tree, 0), undefined);

				const b = TreeAlpha.child(tree, "data");
				assert(b !== undefined && isTreeNode(b));

				assert.equal(TreeAlpha.child(b, "label"), "B");
				assert.equal(TreeAlpha.child(b, "foo"), undefined);
				assert.equal(TreeAlpha.child(b, 0), undefined);

				const c = TreeAlpha.child(b, "data");
				assert(c !== undefined && isTreeNode(c));

				assert.equal(TreeAlpha.child(c, "label"), "C");
				assert.equal(TreeAlpha.child(c, "data"), undefined);
				assert.equal(TreeAlpha.child(c, "foo"), undefined);
				assert.equal(TreeAlpha.child(c, 0), undefined);
			});
		});

		describe("array", () => {
			it("Simple", () => {
				class TestArray extends schema.array("TestObject", schema.string) {}
				const config = new TreeViewConfiguration({ schema: TestArray });
				const view = getView(config);
				view.initialize(["Hello", "World"]);
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, 0), "Hello");
				assert.equal(TreeAlpha.child(tree, "0"), "Hello");
				assert.equal(TreeAlpha.child(tree, 1), "World");
				assert.equal(TreeAlpha.child(tree, "1"), "World");
				assert.equal(TreeAlpha.child(tree, 2), undefined);
				assert.equal(TreeAlpha.child(tree, "2"), undefined);
				assert.equal(TreeAlpha.child(tree, "foo"), undefined);
				assert.equal(TreeAlpha.child(tree, ""), undefined);
			});

			it("Subclass properties are not considered", () => {
				class TestArray extends schema.array("TestObject", schema.string) {
					public readonly bar: string = "Bar";
				}
				const config = new TreeViewConfiguration({ schema: TestArray });
				const view = getView(config);
				view.initialize(["Hello", "World"]);
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, "bar"), undefined);
			});

			it("Recursive", () => {
				class TestArray extends schema.arrayRecursive("TestObject", [
					schema.string,
					() => TestArray,
				]) {}
				const config = new TreeViewConfiguration({ schema: TestArray });
				const view = getView(config);
				view.initialize(
					new TestArray(["Hello", new TestArray(["World", new TestArray(["!"])])]),
				);
				const tree = view.root;

				assert.equal(TreeAlpha.child(tree, 0), "Hello");
				assert.equal(TreeAlpha.child(tree, "foo"), undefined);
				assert.equal(TreeAlpha.child(tree, 2), undefined);

				const root1 = TreeAlpha.child(tree, 1);
				assert(root1 !== undefined && isTreeNode(root1));

				assert.equal(TreeAlpha.child(root1, 0), "World");
				assert.equal(TreeAlpha.child(root1, "foo"), undefined);
				assert.equal(TreeAlpha.child(root1, 2), undefined);

				const child1 = TreeAlpha.child(root1, 1);
				assert(child1 !== undefined && isTreeNode(child1));

				assert.equal(TreeAlpha.child(child1, 0), "!");
				assert.equal(TreeAlpha.child(child1, "foo"), undefined);
				assert.equal(TreeAlpha.child(child1, 1), undefined);
			});
		});

		it("Throws if provided a disposed node", () => {
			class TestObject extends schema.object("TestObject", {
				foo: schema.string,
			}) {}
			const config = new TreeViewConfiguration({ schema: TestObject });
			const view = getView(config);
			view.initialize({
				foo: "test",
			});
			const tree = view.root;

			// Dispose the tree view
			view.dispose();

			assert.throws(
				() => TreeAlpha.child(tree, "foo"),
				validateUsageError(/Cannot access a deleted node/),
			);
		});

		it("parent of child is original node", () => {
			class TestChildObject extends schema.object("TestChildObject", {}) {}
			class TestObject extends schema.object("TestObject", {
				data: TestChildObject,
			}) {}

			const config = new TreeViewConfiguration({ schema: TestObject });
			const view = getView(config);
			view.initialize({
				data: {},
			});
			const tree = view.root;

			const child = TreeAlpha.child(tree, "data");
			assert(child !== undefined && isTreeNode(child));
			assert.equal(Tree.parent(child), tree);
		});
	});

	describe("children", () => {
		describe("object", () => {
			function getObjectSchema() {
				return schema.object("TestObject", {
					foo: schema.optional(schema.string),
					bar: schema.optional(schema.string),
					"0": SchemaFactory.optional(schema.number),
				});
			}

			function initializeObjectTree(
				input: InsertableTreeNodeFromImplicitAllowedTypes<ReturnType<typeof getObjectSchema>>,
			) {
				class TestObject extends getObjectSchema() {}
				const config = new TreeViewConfiguration({ schema: TestObject });
				const view = getView(config);
				view.initialize(input);

				return { TestObject, tree: view.root };
			}

			it("Empty", () => {
				const { tree } = initializeObjectTree({});

				const children = [...TreeAlpha.children(tree)];
				assert.equal(children.length, 0);
			});

			it("Non-empty", () => {
				const { tree } = initializeObjectTree({
					foo: "test",
					0: 42,
				});

				const children = new Map<string | number, TreeNode | TreeLeafValue>(
					TreeAlpha.children(tree),
				);
				assert.equal(children.size, 2);
				assert.equal(children.get("foo"), "test");
				assert.equal(children.get("0"), 42);
			});

			it("Unknown optional fields not included", () => {
				class TestObjectOld extends schema.objectAlpha(
					"TestObject",
					{
						foo: schema.string,
					},
					{
						allowUnknownOptionalFields: true,
					},
				) {}

				class TestObjectNew extends schema.objectAlpha("TestObject", {
					foo: schema.string,
					bar: schema.optional(schema.string),
				}) {}

				const checkoutWithNewSchema = checkoutWithInitialTree(
					new TreeViewConfiguration({
						schema: TestObjectNew,
					}),
					new TestObjectNew({ foo: "Hello", bar: "World" }),
				);

				const viewWithOldSchema = new SchematizingSimpleTreeView(
					checkoutWithNewSchema,
					new TreeViewConfiguration({
						schema: TestObjectOld,
					}),
					new MockNodeIdentifierManager(),
				);

				assert(viewWithOldSchema.compatibility.canView);

				const tree = viewWithOldSchema.root;

				const children = new Map<string | number, TreeNode | TreeLeafValue>(
					TreeAlpha.children(tree),
				);
				assert.equal(children.size, 1);
				assert.equal(children.get("foo"), "Hello");
				assert.equal(children.get("bar"), undefined); // The extra property should not be included
			});

			it("ID fields of unhydrated nodes are included", () => {
				class TestObject extends schema.object("TestObject", {
					id: schema.identifier,
				}) {}
				const tree: TestObject = new TestObject({});

				const children = [...TreeAlpha.children(tree)];
				assert(children.length === 1);
				assert(children[0][0] === "id");
				assert(children[0][1] !== undefined);
			});

			it("Fields with stored keys are returned with their property keys", () => {
				class TestObject extends schema.object("TestObject", {
					foo: SchemaFactory.optional(schema.string, { key: "bar" }),
				}) {}
				const tree: TestObject = new TestObject({
					foo: "Hello world!",
				});

				const children = [...TreeAlpha.children(tree)];
				assert(children.length === 1);
				assert(children[0][0] === "foo");
				assert(children[0][1] === "Hello world!");
			});

			it("Subclass properties are not included", () => {
				class TestObject extends schema.object("TestObject", {
					foo: schema.optional(schema.string),
				}) {
					public readonly bar: string = "Bar"; // Subclass property
				}
				const config = new TreeViewConfiguration({ schema: TestObject });
				const view = getView(config);
				view.initialize({
					foo: "test",
				});
				const tree = view.root;

				const children = new Map<string | number, TreeNode | TreeLeafValue>(
					TreeAlpha.children(tree),
				);
				assert.equal(children.size, 1);
				assert.equal(children.get("bar"), undefined);
			});

			it("Shadowed properties are included", () => {
				class TestObject extends schema.object("TestObject", {
					toString: schema.string,
				}) {}
				const config = new TreeViewConfiguration({ schema: TestObject });
				const view = getView(config);
				view.initialize({
					toString: "test",
				});
				const tree = view.root;

				const children = new Map<string | number, TreeNode | TreeLeafValue>(
					TreeAlpha.children(tree),
				);
				assert.equal(children.size, 1);
				assert.equal(children.get("toString"), "test");
			});

			it("Recursive", () => {
				class TestObject extends schema.objectRecursive("TestObject", {
					label: schema.string,
					data: schema.optionalRecursive([() => TestObject]),
				}) {}
				const config = new TreeViewConfiguration({ schema: TestObject });
				const view = getView(config);
				view.initialize(
					new TestObject({
						label: "A",
						data: new TestObject({
							label: "B",
							data: new TestObject({
								label: "C",
							}),
						}),
					}),
				);
				const tree = view.root;

				const rootChildren = [...TreeAlpha.children(tree)];
				assert.equal(rootChildren.length, 2);
				assert.deepEqual(rootChildren[0], ["label", "A"]);
				assert.equal(rootChildren[1][0], "data");
				const sub1Node = rootChildren[1][1];
				assert(sub1Node !== undefined && isTreeNode(sub1Node));

				const sub1Children = [...TreeAlpha.children(sub1Node)];
				assert.equal(sub1Children.length, 2);
				assert.deepEqual(sub1Children[0], ["label", "B"]);
				assert.equal(sub1Children[1][0], "data");
				const sub2Node = sub1Children[1][1];
				assert(sub2Node !== undefined && isTreeNode(sub2Node));

				const sub2Children = [...TreeAlpha.children(sub2Node)];
				assert.equal(sub2Children.length, 1);
				assert.deepEqual(sub2Children[0], ["label", "C"]);
			});
		});

		describe("map", () => {
			function getMapSchema() {
				return schema.map("TestMap", schema.string);
			}

			function initializeMapTree(
				input: InsertableTreeNodeFromImplicitAllowedTypes<ReturnType<typeof getMapSchema>>,
			) {
				class TestMap extends getMapSchema() {}
				const config = new TreeViewConfiguration({ schema: TestMap });
				const view = getView(config);
				view.initialize(input);

				return { TestMap, tree: view.root };
			}

			it("empty", () => {
				const { tree } = initializeMapTree({});

				const children = [...TreeAlpha.children(tree)];
				assert.equal(children.length, 0);
			});

			it("non-empty", () => {
				const { tree } = initializeMapTree({
					foo: "Hello",
					bar: "World",
				});

				const children = new Map<string | number, TreeNode | TreeLeafValue>(
					TreeAlpha.children(tree),
				);
				assert.equal(children.size, 2);
				assert.equal(children.get("foo"), "Hello");
				assert.equal(children.get("bar"), "World");
			});

			it("Subclass properties are not included", () => {
				class TestMap extends schema.map("TestMap", schema.string) {
					public readonly bar: string = "Bar"; // Subclass property
				}
				const config = new TreeViewConfiguration({ schema: TestMap });
				const view = getView(config);
				view.initialize({
					foo: "test",
				});
				const tree = view.root;

				const children = new Map<string | number, TreeNode | TreeLeafValue>(
					TreeAlpha.children(tree),
				);
				assert.equal(children.size, 1);
				assert.equal(children.get("bar"), undefined);
			});

			it("Recursive", () => {
				class TestMap extends schema.mapRecursive("TestMap", [schema.string, () => TestMap]) {}
				const config = new TreeViewConfiguration({ schema: TestMap });
				const view = getView(config);
				view.initialize(
					new TestMap({
						label: "A",
						data: new TestMap({
							label: "B",
							data: new TestMap({
								label: "C",
							}),
						}),
					}),
				);
				const tree = view.root;

				const rootChildren = [...TreeAlpha.children(tree)];
				assert.equal(rootChildren.length, 2);
				assert.deepEqual(rootChildren[0], ["label", "A"]);
				assert.equal(rootChildren[1][0], "data");
				const sub1Node = rootChildren[1][1];
				assert(sub1Node !== undefined && isTreeNode(sub1Node));

				const sub1Children = [...TreeAlpha.children(sub1Node)];
				assert.equal(sub1Children.length, 2);
				assert.deepEqual(sub1Children[0], ["label", "B"]);
				assert.equal(sub1Children[1][0], "data");
				const sub2Node = sub1Children[1][1];
				assert(sub2Node !== undefined && isTreeNode(sub2Node));

				const sub2Children = [...TreeAlpha.children(sub2Node)];
				assert.equal(sub2Children.length, 1);
				assert.deepEqual(sub2Children[0], ["label", "C"]);
			});
		});

		describe("array", () => {
			function getArraySchema() {
				return schema.array("TestArray", schema.string);
			}

			function initializeArrayTree(
				input: InsertableTreeNodeFromImplicitAllowedTypes<ReturnType<typeof getArraySchema>>,
			) {
				class TestArray extends getArraySchema() {}
				const config = new TreeViewConfiguration({ schema: TestArray });
				const view = getView(config);
				view.initialize(input);

				return { TestArray, tree: view.root };
			}

			it("empty", () => {
				const { tree } = initializeArrayTree([]);

				const children = [...TreeAlpha.children(tree)];
				assert.equal(children.length, 0);
			});

			it("non-empty", () => {
				const { tree } = initializeArrayTree(["Hello", "World"]);

				const children = new Map<string | number, TreeNode | TreeLeafValue>(
					TreeAlpha.children(tree),
				);
				assert.equal(children.size, 2);
				assert.equal(children.get(0), "Hello");
				assert.equal(children.get(1), "World");
			});

			it("Subclass properties are not included", () => {
				class TestArray extends schema.array("TestArray", schema.string) {
					public readonly bar: string = "Bar"; // Subclass property
				}
				const config = new TreeViewConfiguration({ schema: TestArray });
				const view = getView(config);
				view.initialize(["Hello", "World"]);
				const tree = view.root;

				const children = new Map<string | number, TreeNode | TreeLeafValue>(
					TreeAlpha.children(tree),
				);
				assert.equal(children.size, 2);
				assert.equal(children.get("bar"), undefined);
			});

			it("Recursive", () => {
				class TestArray extends schema.arrayRecursive("TestArray", [
					schema.string,
					() => TestArray,
				]) {}
				const config = new TreeViewConfiguration({ schema: TestArray });
				const view = getView(config);
				view.initialize(
					new TestArray(["Hello", new TestArray(["World", new TestArray(["!"])])]),
				);
				const tree = view.root;

				const rootChildren = [...TreeAlpha.children(tree)];
				assert.equal(rootChildren.length, 2);
				assert.deepEqual(rootChildren[0], [0, "Hello"]);

				const sub1Node = rootChildren[1][1];
				assert(sub1Node !== undefined && isTreeNode(sub1Node));

				const sub1Children = [...TreeAlpha.children(sub1Node)];
				assert.equal(sub1Children.length, 2);
				assert.deepEqual(sub1Children[0], [0, "World"]);

				const sub2Node = sub1Children[1][1];
				assert(sub2Node !== undefined && isTreeNode(sub2Node));

				const sub2Children = [...TreeAlpha.children(sub2Node)];
				assert.equal(sub2Children.length, 1);
				assert.deepEqual(sub2Children[0], [0, "!"]);
			});
		});

		it("Throws if provided a disposed node", () => {
			class TestObject extends schema.object("TestObject", {
				foo: schema.string,
			}) {}
			const config = new TreeViewConfiguration({ schema: TestObject });
			const view = getView(config);
			view.initialize({
				foo: "test",
			});
			const tree = view.root;

			// Dispose the tree view
			view.dispose();

			assert.throws(
				() => {
					const children = TreeAlpha.children(tree);
					for (const [key, child] of children) {
						// Accessing the first child should result in an error
					}
				},
				validateUsageError(/Cannot access a deleted node/),
			);
		});

		it("parent of each child is original node", () => {
			class TestChildObject extends schema.object("TestChildObject", {}) {}
			class TestArray extends schema.array("TestObject", TestChildObject) {}

			const config = new TreeViewConfiguration({ schema: TestArray });
			const view = getView(config);
			view.initialize([
				new TestChildObject({}),
				new TestChildObject({}),
				new TestChildObject({}),
			]);
			const tree = view.root;

			const children = [...TreeAlpha.children(tree)];
			assert(children.length === 3);
			for (const [, child] of children) {
				assert(isTreeNode(child));
				assert.equal(Tree.parent(child), tree);
			}
		});
	});

	describe("hasUnknownChildren", () => {
		for (const testKind of ["hydrated", "unhydrated"] as const) {
			/**
			 * Gets the root of the test document, as a hydrated or unhydrated node.
			 */
			const getRoot = (testCase: (typeof testDocuments)[number]): unknown => {
				const view = testDocumentIndependentView(testCase);
				return testKind === "hydrated" ? view.root : TreeBeta.clone(view.root);
			};

			describe(testKind, () => {
				it("is false for test documents without unknown optional fields", () => {
					for (const testCase of testDocuments) {
						const root = getRoot(testCase);
						if (testCase.hasUnknownOptionalFields !== true && isTreeNode(root)) {
							assert.equal(TreeAlpha.hasUnknownChildren(root), false, testCase.name);
						}
					}
				});

				it("is true for a test document with unknown optional fields at the root", () => {
					const root = getRoot(hasUnknownOptionalFieldsDocument);
					assert(isTreeNode(root));
					assert.equal(TreeAlpha.hasUnknownChildren(root), true);
				});
			});
		}

		it("compares stored keys, not property keys", () => {
			// `renamed` is a known property with stored key `renamedKey`.
			// The unknown field `other` has stored key `renamed`.
			const factoryNew = new SchemaFactoryAlpha("hasUnknownChildrenKeys");
			class KeysNew extends factoryNew.object("Keys", {
				renamed: factoryNew.optional(factoryNew.string, { key: "renamedKey" }),
				other: factoryNew.optional(factoryNew.string, { key: "renamed" }),
			}) {}
			const factoryOld = new SchemaFactoryAlpha("hasUnknownChildrenKeys");
			class KeysOld extends factoryOld.object(
				"Keys",
				{ renamed: factoryOld.optional(factoryOld.string, { key: "renamedKey" }) },
				{ allowUnknownOptionalFields: true },
			) {}

			function hasUnknownChildren(content: KeysNew): boolean {
				const view = testDocumentIndependentView({
					ambiguous: false,
					schema: KeysOld,
					schemaData: toInitialSchema(KeysNew),
					treeFactory: () =>
						jsonableTreeFromFieldCursor(fieldCursorFromInsertable(KeysNew, content)),
				});
				assert(isTreeNode(view.root));
				return TreeAlpha.hasUnknownChildren(view.root);
			}

			assert.equal(hasUnknownChildren(new KeysNew({ renamed: "known" })), false);
			assert.equal(
				hasUnknownChildren(new KeysNew({ renamed: "known", other: "unknown" })),
				true,
			);
		});
	});

	describe("shortID", () => {
		it("returns local id when an identifier fieldkind exists.", () => {
			const schemaWithIdentifier = schema.object("parent", {
				identifier: schema.identifier,
			});
			const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
			const view = getView(config);
			const nodeKeyManager = view.nodeKeyManager;
			const id = nodeKeyManager.stabilizeNodeIdentifier(
				nodeKeyManager.generateLocalNodeIdentifier(),
			);
			view.initialize({ identifier: id });

			assert.equal(Tree.shortId(view.root), nodeKeyManager.localizeNodeIdentifier(id));
		});
		it("returns undefined when an identifier fieldkind does not exist.", () => {
			const schemaWithIdentifier = schema.object("parent", {
				identifier: schema.string,
			});
			const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
			const view = getView(config);
			view.initialize({ identifier: "testID" });

			assert.equal(Tree.shortId(view.root), undefined);
		});
		it("returns the uncompressed identifier value when the provided identifier is an invalid stable id.", () => {
			const schemaWithIdentifier = schema.object("parent", {
				identifier: schema.identifier,
			});
			const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
			const view = getView(config);
			view.initialize({ identifier: "invalidUUID" });

			assert.equal(Tree.shortId(view.root), "invalidUUID");
		});
		it("returns the uncompressed identifier value when the provided identifier is a valid stable id, but unknown by the idCompressor.", () => {
			const schemaWithIdentifier = schema.object("parent", {
				identifier: schema.identifier,
			});
			// Create a valid stableNodeKey which is not known by the tree's idCompressor.
			const nodeKeyManager = new MockNodeIdentifierManager();
			const stableNodeKey = nodeKeyManager.stabilizeNodeIdentifier(
				nodeKeyManager.generateLocalNodeIdentifier(),
			);

			const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
			const view = getView(config);
			view.initialize({ identifier: stableNodeKey });

			assert.equal(Tree.shortId(view.root), stableNodeKey);
		});
		it("errors if multiple identifiers exist on the same node", () => {
			const config = new TreeViewConfiguration({
				schema: schema.object("parent", {
					identifier: schema.identifier,
					identifier2: schema.identifier,
				}),
			});

			const view = getView(config);
			view.initialize({
				identifier: "a",
				identifier2: "b",
			});
			assert.throws(
				() => Tree.shortId(view.root),
				validateAssertionError(/node has more than one identifier/),
			);
		});

		it("Returns undefined for non-object nodes", () => {
			const config = new TreeViewConfiguration({
				schema: schema.array("parent", schema.number),
			});
			const view = getView(config);
			view.initialize([1, 2, 3]);
			assert.equal(Tree.shortId(view.root), undefined);
		});

		describe("unhydrated", () => {
			class HasIdentifier extends schema.object("HasIdentifier", {
				identifier: schema.identifier,
			}) {}
			it("returns uncompressed string for unhydrated nodes", () => {
				const node = new HasIdentifier({ identifier: "x" });
				assert.equal(Tree.shortId(node), "x");
			});
			it("accessing defaulted", () => {
				const node = new HasIdentifier({});
				assert(typeof Tree.shortId(node) === "string");
			});

			// TODO: this policy seems questionable, but its whats implemented, and is documented in TreeStatus.new
			it("returns string when unhydrated then local id when hydrated", () => {
				const config = new TreeViewConfiguration({ schema: HasIdentifier });
				const view = getView(config);
				const nodeKeyManager = view.nodeKeyManager;
				view.initialize({});
				const identifier = view.root.identifier;
				const shortId = Tree.shortId(view.root);
				assert.equal(
					shortId,
					nodeKeyManager.localizeNodeIdentifier(identifier as StableNodeIdentifier),
				);

				const node = new HasIdentifier({ identifier });
				assert.equal(Tree.shortId(node), identifier);
				view.root = node;
				assert.equal(Tree.shortId(node), shortId);
			});
		});
	});

	describe("identifier", () => {
		it("returns stable id when an identifier fieldkind exists.", () => {
			const schemaWithIdentifier = schema.object("parent", {
				identifier: schema.identifier,
			});

			const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
			const view = getView(config);
			const nodeKeyManager = view.nodeKeyManager;
			const id = nodeKeyManager.stabilizeNodeIdentifier(
				nodeKeyManager.generateLocalNodeIdentifier(),
			);
			view.initialize({ identifier: id });

			assert.equal(TreeAlpha.identifier(view.root), id);
		});

		it("returns undefined when an identifier fieldkind does not exist.", () => {
			const schemaWithIdentifier = schema.object("parent", {
				identifier: schema.string,
			});
			const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
			const view = getView(config);
			view.initialize({ identifier: "testID" });

			assert.equal(TreeAlpha.identifier(view.root), undefined);
		});

		it("returns the original identifier value when the provided identifier is a valid stable id, but unknown by the idCompressor.", () => {
			const schemaWithIdentifier = schema.object("parent", {
				identifier: schema.identifier,
			});
			// Create a valid stableNodeKey which is not known by the tree's idCompressor.
			const nodeKeyManager = new MockNodeIdentifierManager();
			const stableNodeKey = nodeKeyManager.stabilizeNodeIdentifier(
				nodeKeyManager.generateLocalNodeIdentifier(),
			);

			const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
			const view = getView(config);
			view.initialize({ identifier: stableNodeKey });

			assert.equal(TreeAlpha.identifier(view.root), stableNodeKey);
		});

		it("errors if multiple identifiers exist on the same node", () => {
			const config = new TreeViewConfiguration({
				schema: schema.object("parent", {
					identifier: schema.identifier,
					identifier2: schema.identifier,
				}),
			});

			const view = getView(config);
			view.initialize({
				identifier: "a",
				identifier2: "b",
			});
			assert.throws(
				() => TreeAlpha.identifier(view.root),
				validateAssertionError(/node has more than one identifier/),
			);
		});

		it("Returns undefined for non-object nodes", () => {
			const config = new TreeViewConfiguration({
				schema: schema.array("parent", schema.number),
			});
			const view = getView(config);
			view.initialize([1, 2, 3]);
			assert.equal(TreeAlpha.identifier(view.root), undefined);
		});

		describe("unhydrated", () => {
			it("accessing defaulted", () => {
				class HasIdentifier extends schema.object("HasIdentifier", {
					identifier: schema.identifier,
				}) {}
				const node = new HasIdentifier({});
				assert(typeof TreeAlpha.identifier(node) === "string");
			});
		});

		describe("getShort", () => {
			it("returns local id when an identifier fieldkind exists.", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.identifier,
				});

				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);
				const nodeKeyManager = view.nodeKeyManager;
				const id = nodeKeyManager.stabilizeNodeIdentifier(
					nodeKeyManager.generateLocalNodeIdentifier(),
				);
				view.initialize({ identifier: id });

				assert.equal(
					TreeAlpha.identifier.getShort(view.root),
					nodeKeyManager.localizeNodeIdentifier(id),
				);
			});

			it("returns undefined when an identifier fieldkind does not exist.", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.string,
				});
				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);
				view.initialize({ identifier: "testID" });

				assert.equal(TreeAlpha.identifier.getShort(view.root), undefined);
			});

			it("returns the undefined when the provided identifier is an invalid stable id.", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.identifier,
				});
				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);
				view.initialize({ identifier: "invalidUUID" });

				assert.equal(TreeAlpha.identifier.getShort(view.root), undefined);
			});

			it("returns the undefined when the provided identifier is a valid stable id, but unknown by the idCompressor.", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.identifier,
				});
				// Create a valid stableNodeKey which is not known by the tree's idCompressor.
				const nodeKeyManager = new MockNodeIdentifierManager();
				const stableNodeKey = nodeKeyManager.stabilizeNodeIdentifier(
					nodeKeyManager.generateLocalNodeIdentifier(),
				);

				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);
				view.initialize({ identifier: stableNodeKey });

				assert.equal(TreeAlpha.identifier.getShort(view.root), undefined);
			});

			it("errors if multiple identifiers exist on the same node", () => {
				const config = new TreeViewConfiguration({
					schema: schema.object("parent", {
						identifier: schema.identifier,
						identifier2: schema.identifier,
					}),
				});

				const view = getView(config);
				view.initialize({
					identifier: "a",
					identifier2: "b",
				});
				assert.throws(
					() => TreeAlpha.identifier.getShort(view.root),
					validateAssertionError(/node has more than one identifier/),
				);
			});

			it("Returns undefined for non-object nodes", () => {
				const config = new TreeViewConfiguration({
					schema: schema.array("parent", schema.number),
				});
				const view = getView(config);
				view.initialize([1, 2, 3]);
				assert.equal(TreeAlpha.identifier.getShort(view.root), undefined);
			});

			describe("unhydrated", () => {
				class HasIdentifier extends schema.object("HasIdentifier", {
					identifier: schema.identifier,
				}) {}
				it("returns undefined for unhydrated nodes", () => {
					const node = new HasIdentifier({ identifier: "x" });
					assert.equal(TreeAlpha.identifier.getShort(node), undefined);
				});
				it("returns undefined accessing defaulted for unhydrated nodes", () => {
					const node = new HasIdentifier({});
					assert.equal(TreeAlpha.identifier.getShort(node), undefined);
				});

				// TODO: this policy seems questionable, but its whats implemented, and is documented in TreeStatus.new as well as `TreeIdentifierUtils.getShort`
				it("returns undefined when unhydrated then local id when hydrated", () => {
					const config = new TreeViewConfiguration({ schema: HasIdentifier });
					const view = getView(config);
					view.initialize({});
					const identifier = view.root.identifier;
					const nodeKeyManager = view.nodeKeyManager;
					const shortId = TreeAlpha.identifier.getShort(view.root);
					assert.equal(
						shortId,
						nodeKeyManager.localizeNodeIdentifier(identifier as StableNodeIdentifier),
					);

					const node = new HasIdentifier({ identifier });
					assert.equal(TreeAlpha.identifier.getShort(node), undefined);
					view.root = node;
					assert.equal(TreeAlpha.identifier.getShort(node), shortId);
				});
			});
		});

		describe("shorten", () => {
			it("returns the local identifier for a known, stable identifier.", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.identifier,
				});

				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);
				const nodeKeyManager = view.nodeKeyManager;
				const id = nodeKeyManager.stabilizeNodeIdentifier(
					nodeKeyManager.generateLocalNodeIdentifier(),
				);
				view.initialize({ identifier: id });

				assert.equal(
					TreeAlpha.identifier.shorten(view, id),
					nodeKeyManager.localizeNodeIdentifier(id),
				);
			});

			it("returns undefined for a valid, but unknown stable identifier", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.string,
				});
				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);
				view.initialize({ identifier: "testID" });

				// create an nodeKeyManager unknown by the view.
				const nodeKeyManager = new MockNodeIdentifierManager();
				const id = nodeKeyManager.stabilizeNodeIdentifier(
					nodeKeyManager.generateLocalNodeIdentifier(),
				);
				const test = TreeAlpha.identifier.shorten(view, id);
				assert.equal(TreeAlpha.identifier.shorten(view, id), undefined);
			});

			it("returns undefined when the provided identifier is an invalid stable id.", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.identifier,
				});

				const invalidId = "invalidUUID";
				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);
				view.initialize({ identifier: invalidId });

				assert.equal(TreeAlpha.identifier.shorten(view, invalidId), undefined);
			});

			it("returns the original stable id when shortened and then lengthened.", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.identifier,
				});

				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);
				const nodeKeyManager = view.nodeKeyManager;
				const id = nodeKeyManager.stabilizeNodeIdentifier(
					nodeKeyManager.generateLocalNodeIdentifier(),
				);
				view.initialize({ identifier: id });

				const localId = TreeAlpha.identifier.shorten(view, id);
				assert(typeof localId === "number");
				assert.equal(TreeAlpha.identifier.lengthen(view, localId), id);
			});
		});

		describe("lengthen", () => {
			it("returns the stable identifier for a known, local identifier.", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.identifier,
				});

				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);

				const nodeKeyManager = view.nodeKeyManager;
				const localId = nodeKeyManager.generateLocalNodeIdentifier();
				const id = nodeKeyManager.stabilizeNodeIdentifier(localId);
				view.initialize({ identifier: id });

				assert.equal(TreeAlpha.identifier.lengthen(view, localId as unknown as number), id);
			});

			it("unknown local identifier, throws usage error", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.string,
				});
				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);
				view.initialize({ identifier: "testID" });
				assert.throws(() => TreeAlpha.identifier.lengthen(view, 98));
			});

			it("returns the original local id when lengthened and then shortened.", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.identifier,
				});

				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);
				const nodeKeyManager = view.nodeKeyManager;
				const id = nodeKeyManager.generateLocalNodeIdentifier();
				assert(typeof id === "number");
				const stableId = TreeAlpha.identifier.lengthen(view, id);

				view.initialize({ identifier: stableId });

				assert.equal(TreeAlpha.identifier.shorten(view, stableId), id);
			});
		});

		describe("create", () => {
			it("generates and returns a stable identifier.", () => {
				const schemaWithIdentifier = schema.object("parent", {
					identifier: schema.identifier,
				});

				const config = new TreeViewConfiguration({ schema: schemaWithIdentifier });
				const view = getView(config);

				const generatedIdentifier = TreeAlpha.identifier.create(view);
				const shortIdentifier = TreeAlpha.identifier.shorten(view, generatedIdentifier);
				assert(typeof shortIdentifier === "number");
			});
		});
	});

	describe("on", () => {
		it("Editing a node without an anchor still triggers 'treeChanged' event above it", () => {
			// Notes:
			// * For this bug to occur, the edit must change a node that does not have an anchor (and thus hasn't been viewed yet).
			// * Using the public API this can only be done via collaborative editing or branch merging.
			const sf = new SchemaFactory(undefined);
			class Child extends sf.object("Child", {
				value: sf.number,
			}) {}
			class Parent extends sf.object("Parent", {
				node: Child,
			}) {}

			const config = new TreeViewConfiguration({ schema: Parent });
			const provider = new TestTreeProviderLite(2);
			const [tree1, tree2] = provider.trees;
			// Initialize the first tree with a value of "0"
			const view1 = tree1.viewWith(config);
			view1.initialize(
				new Parent({
					node: new Child({
						value: 0,
					}),
				}),
			);
			provider.synchronizeMessages();
			const view2 = tree2.viewWith(config);
			// Count the number of times treeChanged fires
			let invalidations = 0;
			Tree.on(view2.root, "treeChanged", () => {
				invalidations += 1;
			});
			// Change the first tree to a value of "3"
			view1.root.node.value = 3;
			// Remove the no longer needed view1 to simplify debugging.
			view1.dispose();
			provider.synchronizeMessages();
			// Ensure that the second tree received the change...
			assert.equal(view2.root.node.value, 3);
			// ...and also that the event fired
			assert.equal(invalidations, 1);
		});

		describe("object node", () => {
			const sf = new SchemaFactory("object-node-in-root");
			class MyObject extends sf.object("object", {
				myNumber: sf.number,
			}) {}
			class TreeSchema extends sf.object("root", {
				rootObject: MyObject,
			}) {}

			// Leave test name empty so we just get "hydrated" and "unhydrated" from `describeHydration`
			describeHydration("", (initializeTree) => {
				function check(
					eventName: keyof TreeChangeEvents,
					mutate: (root: NodeFromSchema<typeof TreeSchema>) => void,
					expectedFirings: number = 1,
				) {
					it(`.on('${eventName}') subscribes and unsubscribes correctly`, () => {
						const root = initializeTree(TreeSchema, {
							rootObject: {
								myNumber: 1,
							},
						});
						const log: unknown[][] = [];

						const unsubscribe = Tree.on(root, eventName, (...args: unknown[]) => {
							log.push(args);
						});

						mutate(root);

						assert.equal(log.length, expectedFirings, `'${eventName}' should fire.`);

						unsubscribe();
						mutate(root);

						assert.equal(log.length, expectedFirings, `'${eventName}' should NOT fire.`);
					});
				}

				check(
					"nodeChanged",
					(root) =>
						(root.rootObject = new MyObject({
							myNumber: 2,
						})),
				);
				check("treeChanged", (root) => root.rootObject.myNumber++, 1);

				it(`change to direct fields triggers both 'nodeChanged' and 'treeChanged'`, () => {
					const root = initializeTree(TreeSchema, {
						rootObject: {
							myNumber: 1,
						},
					});

					let shallowChanges = 0;
					let deepChanges = 0;
					Tree.on(root, "nodeChanged", () => shallowChanges++);
					Tree.on(root, "treeChanged", () => deepChanges++);

					root.rootObject = new MyObject({
						myNumber: 2,
					});

					assert.equal(shallowChanges, 1, `nodeChanged should fire.`);
					assert.equal(deepChanges, 1, `treeChanged should fire.`);
				});

				it(`change to descendant fields only triggers 'treeChanged'`, () => {
					const root = initializeTree(TreeSchema, {
						rootObject: {
							myNumber: 1,
						},
					});

					let shallowChanges = 0;
					let deepChanges = 0;
					Tree.on(root, "nodeChanged", () => shallowChanges++);
					Tree.on(root, "treeChanged", () => deepChanges++);

					root.rootObject.myNumber++;

					assert.equal(shallowChanges, 0, `nodeChanged should NOT fire.`);
					assert.equal(deepChanges, 1, `treeChanged should fire.`);
				});
			});

			it(`changing optional field triggers 'nodeChanged' and 'treeChanged'`, () => {
				class TestObject extends sf.object("root", {
					child: sf.optional(sf.number),
				}) {}

				const testNode = new TestObject({});

				const log: string[] = [];

				TreeBeta.on(testNode, "nodeChanged", (changed) => {
					log.push(`nodeChanged: ${JSON.stringify([...changed.changedProperties])}`);
				});

				TreeBeta.on(testNode, "treeChanged", () => {
					log.push(`treeChanged`);
				});

				// Assign new value to empty optional field
				testNode.child = 1;
				assert.deepEqual(log, ['nodeChanged: ["child"]', `treeChanged`]);

				log.length = 0; // Clear log

				// Overwrite optional field
				testNode.child = 2;
				assert.deepEqual(log, ['nodeChanged: ["child"]', `treeChanged`]);

				log.length = 0; // Clear log

				// Clear optional field
				testNode.child = undefined;
				assert.deepEqual(log, ['nodeChanged: ["child"]', `treeChanged`]);

				log.length = 0; // Clear log

				// Hydrate the node to confirm hydration does not trigger events,
				// that events registered before hydration continue to work, and that events on hydrated nodes work as expected.
				hydrate(TestObject, testNode);

				assert.deepEqual(log, []);

				// Assign new value to empty optional field
				testNode.child = 1;
				assert.deepEqual(log, ['nodeChanged: ["child"]', `treeChanged`]);

				log.length = 0; // Clear log

				// Overwrite optional field
				testNode.child = 2;
				assert.deepEqual(log, ['nodeChanged: ["child"]', `treeChanged`]);

				log.length = 0; // Clear log

				// Clear optional field
				testNode.child = undefined;
				assert.deepEqual(log, ['nodeChanged: ["child"]', `treeChanged`]);
			});

			describe("unknown optional fields", () => {
				// The newer schema has the `extra` field. The older schema does not.
				// `extra` uses a custom stored key, to check that events report the stored key.
				const factoryNew = new SchemaFactoryAlpha("unknownOptionalFields");
				class PersonNew extends factoryNew.object("Person", {
					known: factoryNew.optional(factoryNew.string),
					extra: factoryNew.optional(factoryNew.string, { key: "extraKey" }),
				}) {}
				const factoryOld = new SchemaFactoryAlpha("unknownOptionalFields");
				class PersonOld extends factoryOld.object(
					"Person",
					{ known: factoryOld.optional(factoryOld.string) },
					{ allowUnknownOptionalFields: true },
				) {}

				/**
				 * Two clients sharing the same document, one with each schema.
				 */
				interface Clients {
					/**
					 * Provider for both clients. Call `synchronizeMessages` to deliver edits between them.
					 */
					readonly provider: TestTreeProviderLite;
					/**
					 * View of the client with the newer schema. Edits to `extra` are made through this view.
					 */
					readonly viewNew: TreeView<typeof PersonNew>;
					/**
					 * Data of each `nodeChanged` event on the root of the client with the older schema, in order.
					 */
					readonly events: readonly unknown[];
				}

				/**
				 * Creates a client with the newer schema and a client with the older schema, sharing the same document.
				 * Records the `nodeChanged` events on the older client's root.
				 */
				function setup(): Clients {
					const provider = new TestTreeProviderLite(2);
					const viewNew = provider.trees[0].viewWith(
						new TreeViewConfiguration({ schema: PersonNew }),
					);
					viewNew.initialize(new PersonNew({}));
					provider.synchronizeMessages();
					const viewOld = provider.trees[1].viewWith(
						new TreeViewConfiguration({ schema: PersonOld }),
					);
					const events: unknown[] = [];
					TreeBeta.on(viewOld.root, "nodeChanged", (data) => events.push(data));
					return { provider, viewNew, events };
				}

				it("nodeChanged reports only unknown optional fields", () => {
					const { provider, viewNew, events } = setup();

					viewNew.root.extra = "x";
					provider.synchronizeMessages();

					assert.deepEqual(events, [
						{ changedProperties: new Set(), changedUnknownProperties: new Set(["extraKey"]) },
					]);
				});

				it("nodeChanged reports known and unknown optional fields changed in the same batch", () => {
					const { provider, viewNew, events } = setup();

					(viewNew as SchematizingSimpleTreeView<typeof PersonNew>).runTransaction(() => {
						viewNew.root.known = "a";
						viewNew.root.extra = "b";
					});
					provider.synchronizeMessages();

					assert.deepEqual(events, [
						{
							changedProperties: new Set(["known"]),
							changedUnknownProperties: new Set(["extraKey"]),
						},
					]);
				});
			});
		});

		describeHydration("array node", (initializeTree) => {
			const sf = new SchemaFactory("array-node-tests");
			class myObject extends sf.object("object", {
				myNumber: sf.number,
			}) {}
			const treeSchema = sf.array("root", myObject);

			function check(
				eventName: keyof TreeChangeEvents,
				mutate: (root: NodeFromSchema<typeof treeSchema>) => void,
				expectedFirings: number = 1,
			) {
				it(`.on('${eventName}') subscribes and unsubscribes correctly`, () => {
					const root = initializeTree(treeSchema, [
						{
							myNumber: 1,
						},
					]);
					const log: unknown[][] = [];

					const unsubscribe = Tree.on(root, eventName, (...args: unknown[]) => {
						log.push(args);
					});

					mutate(root);

					assert.equal(log.length, expectedFirings, `'${eventName}' should fire.`);

					unsubscribe();
					mutate(root);

					assert.equal(log.length, expectedFirings, `'${eventName}' should NOT fire.`);
				});
			}

			check("nodeChanged", (root) => root.insertAtEnd({ myNumber: 2 }));
			check("treeChanged", (root) => root[0].myNumber++, 1);

			it(`change to descendant fields only triggers 'treeChanged'`, () => {
				const root = initializeTree(treeSchema, [
					{
						myNumber: 1,
					},
				]);

				let shallowChanges = 0;
				let deepChanges = 0;
				Tree.on(root, "nodeChanged", () => shallowChanges++);
				Tree.on(root, "treeChanged", () => deepChanges++);

				root[0].myNumber++;

				// nodeChanged does not fire for deep changes (element property changes)
				// regardless of hydration state — only shallow array changes (insert/remove/move)
				// trigger nodeChanged.
				assert.equal(shallowChanges, 0, `nodeChanged should not fire for deep changes.`);
				assert.equal(deepChanges, 1, `treeChanged should fire.`);
			});

			it(`move between array nodes triggers both 'nodeChanged' and 'treeChanged' the correct number of times on source and target nodes`, () => {
				const testSchema = sf.object("root", {
					array1: sf.array(sf.number),
					array2: sf.array(sf.number),
				});
				const root = initializeTree(testSchema, {
					array1: [1],
					array2: [2],
				});

				let a1ShallowChanges = 0;
				let a1DeepChanges = 0;
				let a2ShallowChanges = 0;
				let a2DeepChanges = 0;
				Tree.on(root.array1, "nodeChanged", () => a1ShallowChanges++);
				Tree.on(root.array1, "treeChanged", () => a1DeepChanges++);
				Tree.on(root.array2, "nodeChanged", () => a2ShallowChanges++);
				Tree.on(root.array2, "treeChanged", () => a2DeepChanges++);

				root.array2.moveToEnd(0, root.array1);

				assert.deepEqual(root.array1, []);
				assert.deepEqual(root.array2, [2, 1]);
				assert.equal(a1ShallowChanges, 1, `nodeChanged should fire once.`);
				assert.equal(a1DeepChanges, 1, `treeChanged should fire once.`);
				assert.equal(a2ShallowChanges, 1, `nodeChanged should fire once.`);
				assert.equal(a2DeepChanges, 1, `treeChanged should fire once.`);
			});

			it(`all operations on the node trigger 'nodeChanged' and 'treeChanged' the correct number of times`, () => {
				const testSchema = sf.array("listRoot", sf.number);
				const root = initializeTree(testSchema, []);

				let shallowChanges = 0;
				let deepChanges = 0;
				Tree.on(root, "treeChanged", () => {
					deepChanges++;
				});
				Tree.on(root, "nodeChanged", () => {
					shallowChanges++;
				});

				// Insert single item
				root.insertAtStart(1);
				assert.equal(shallowChanges, 1);
				assert.equal(deepChanges, 1);

				// Insert multiple items
				root.insertAtEnd(2, 3);
				assert.equal(shallowChanges, 2);
				assert.equal(deepChanges, 2);

				// Move one item within the same node
				root.moveToEnd(0);
				assert.equal(shallowChanges, 3);
				assert.equal(deepChanges, 3);

				// Move multiple items within the same node
				root.moveRangeToEnd(0, 2);
				assert.equal(shallowChanges, 4);
				assert.equal(deepChanges, 4);

				// Remove single item
				root.removeAt(0);
				assert.equal(shallowChanges, 5);
				assert.equal(deepChanges, 5);

				// Remove multiple items
				root.removeRange(0, 2);
				assert.equal(shallowChanges, 6);
				assert.equal(deepChanges, 6);
			});
		});

		describeHydration("map node", (initializeTree) => {
			const sf = new SchemaFactory("map-node-in-root");
			class myObject extends sf.object("object", {
				myNumber: sf.number,
			}) {}
			const treeSchema = sf.map("root", myObject);

			function check(
				eventName: keyof TreeChangeEvents,
				mutate: (root: NodeFromSchema<typeof treeSchema>) => void,
				expectedFirings: number = 1,
			) {
				it(`.on('${eventName}') subscribes and unsubscribes correctly`, () => {
					const root = initializeTree(
						treeSchema,
						new Map([
							[
								"a",
								{
									myNumber: 1,
								},
							],
						]),
					);
					const log: unknown[][] = [];

					const unsubscribe = Tree.on(root, eventName, (...args: unknown[]) => {
						log.push(args);
					});

					mutate(root);

					assert.equal(log.length, expectedFirings, `'${eventName}' should fire.`);

					unsubscribe();
					mutate(root);

					assert.equal(log.length, expectedFirings, `'${eventName}' should NOT fire.`);
				});
			}

			check("nodeChanged", (root) => root.set("a", { myNumber: 2 }));
			check(
				"treeChanged",
				(root) => {
					const mapEntry = root.get("a");
					if (mapEntry === undefined) {
						throw new Error("Map entry for key 'a' not found");
					}
					mapEntry.myNumber++;
				},
				1,
			);

			it(`change to direct fields triggers both 'nodeChanged' and 'treeChanged'`, () => {
				const root = initializeTree(
					treeSchema,
					new Map([
						[
							"a",
							{
								myNumber: 1,
							},
						],
					]),
				);

				let shallowChanges = 0;
				let deepChanges = 0;
				Tree.on(root, "nodeChanged", () => shallowChanges++);
				Tree.on(root, "treeChanged", () => deepChanges++);

				root.set("a", { myNumber: 2 });

				assert.equal(shallowChanges, 1, `nodeChanged should fire.`);
				assert.equal(deepChanges, 1, `treeChanged should fire.`);
			});

			it(`change to descendant fields only triggers 'treeChanged'`, () => {
				const root = initializeTree(
					treeSchema,
					new Map([
						[
							"a",
							{
								myNumber: 1,
							},
						],
					]),
				);

				let shallowChanges = 0;
				let deepChanges = 0;
				Tree.on(root, "nodeChanged", () => shallowChanges++);
				Tree.on(root, "treeChanged", () => deepChanges++);

				const mapEntry = root.get("a");
				if (mapEntry === undefined) {
					throw new Error("Map entry for key 'a' not found");
				}
				mapEntry.myNumber++;

				assert.equal(shallowChanges, 0, `nodeChanged should NOT fire.`);
				assert.equal(deepChanges, 1, `treeChanged should fire.`);
			});
		});

		// Change events don't apply to leaf nodes since they don't have fields that change, they are themselves replaced
		// by other leaf nodes.

		it(`all kinds of changes trigger 'nodeChanged' and 'treeChanged' the correct number of times`, () => {
			const sf = new SchemaFactory("object-node-in-root");
			const innerObject = sf.object("inner-object", { innerProp: sf.number });
			class map extends sf.map("map", sf.number) {}
			class list extends sf.array("list", sf.number) {}
			const outerObject = sf.object("outer-object", {
				objectProp: sf.optional(innerObject),
				mapProp: sf.optional(map),
				arrayProp: sf.optional(list),
				valueProp: sf.optional(sf.number),
			});
			const treeSchema = sf.object("root", {
				rootObject: outerObject,
			});

			const root = hydrate(treeSchema, {
				rootObject: {
					objectProp: undefined,
					mapProp: undefined,
					arrayProp: undefined,
					valueProp: undefined,
				},
			});

			let shallowChanges = 0;
			let deepChanges = 0;
			// Deep changes subscription on the root
			Tree.on(root, "treeChanged", () => {
				deepChanges++;
			});
			// Shallow changes subscription on the object property of the root
			Tree.on(root.rootObject, "nodeChanged", () => {
				shallowChanges++;
			});

			let deepActionsSoFar = 0;
			let shallowActionsSoFar = 0;

			function actAndVerify(
				action: () => void,
				deepActionsIncrement: number,
				shallowActionsIncrement: number,
			) {
				action();
				deepActionsSoFar += deepActionsIncrement;
				shallowActionsSoFar += shallowActionsIncrement;
				assert.equal(shallowChanges, shallowActionsSoFar);
				assert.equal(deepChanges, deepActionsSoFar);
			}

			// Attach value node
			actAndVerify(() => (root.rootObject.valueProp = 1), 1, 1);
			// Replace value node
			actAndVerify(() => (root.rootObject.valueProp = 2), 1, 1);
			// Detach value node
			actAndVerify(() => (root.rootObject.valueProp = undefined), 1, 1);

			// Attach object node
			actAndVerify(
				() => (root.rootObject.objectProp = new innerObject({ innerProp: 1 })),
				1,
				1,
			);
			// Replace object node
			actAndVerify(
				() => (root.rootObject.objectProp = new innerObject({ innerProp: 2 })),
				1,
				1,
			);
			// Detach object node
			actAndVerify(() => (root.rootObject.objectProp = undefined), 1, 1);

			// Attach map node
			actAndVerify(() => (root.rootObject.mapProp = new map(new Map([["a", 1]]))), 1, 1);
			// Replace map node
			actAndVerify(() => (root.rootObject.mapProp = new map(new Map([["b", 2]]))), 1, 1);
			// Set key on map node (we set it above, we know it's good even if it's optional)
			actAndVerify(() => root.rootObject.mapProp?.set("c", 3), 1, 0); // The node at mapProp isn't changing so no shallow change on rootObject
			// Delete key on map node (we set it above, we know it's good even if it's optional)
			actAndVerify(() => root.rootObject.mapProp?.delete("c"), 1, 0); // The node at mapProp isn't changing so no shallow change on rootObject
			// Detach map node
			actAndVerify(() => (root.rootObject.mapProp = undefined), 1, 1);

			// Attach array node
			actAndVerify(() => (root.rootObject.arrayProp = new list([1])), 1, 1);
			// Replace array node
			actAndVerify(() => (root.rootObject.arrayProp = new list([2])), 1, 1);
			// Insert into array node (we set it above, we know it's good even if it's optional)
			actAndVerify(() => root.rootObject.arrayProp?.insertAtEnd(3), 1, 0); // The node at arrayProp isn't changing so no shallow change on rootObject
			// Move within array node (we set it above, we know it's good even if it's optional)
			actAndVerify(() => root.rootObject.arrayProp?.moveToEnd(0), 1, 0); // The node at arrayProp isn't changing so no shallow change on rootObject
			// Remove from array node (we set it above, we know it's good even if it's optional)
			actAndVerify(() => root.rootObject.arrayProp?.removeAt(0), 1, 0); // The node at arrayProp isn't changing so no shallow change on rootObject
			// Detach array node
			actAndVerify(() => (root.rootObject.arrayProp = undefined), 1, 1);
		});

		it(`batched changes to several direct fields trigger 'nodeChanged' and 'treeChanged' the correct number of times`, () => {
			const rootNode: NormalizedUpPath = {
				detachedNodeId: undefined,
				parent: undefined,
				parentField: rootFieldKey,
				parentIndex: 0,
			};

			const sf = new SchemaFactory("object-node-in-root");
			const treeSchema = sf.object("root", {
				prop1: sf.number,
				prop2: sf.number,
			});

			const view = getView(new TreeViewConfiguration({ schema: treeSchema }));
			view.initialize({ prop1: 1, prop2: 1 });
			const { root, checkout } = view;

			let shallowChanges = 0;
			let deepChanges = 0;
			Tree.on(root, "nodeChanged", () => shallowChanges++);
			Tree.on(root, "treeChanged", () => deepChanges++);

			const branch = checkout.fork();
			branch.editor
				.valueField({ parent: rootNode, field: brand("prop1") })
				.set(chunkFromJsonableTrees([{ type: brand(numberSchema.identifier), value: 2 }]));
			branch.editor
				.valueField({ parent: rootNode, field: brand("prop2") })
				.set(chunkFromJsonableTrees([{ type: brand(numberSchema.identifier), value: 2 }]));

			checkout.merge(branch);

			assert.equal(root.prop1, 2, "'prop2' value did not change as expected");
			assert.equal(root.prop2, 2, "'prop2' value did not change as expected");
			// Changes should be batched so we should only get one firing of each event type.
			assert.equal(deepChanges, 1, "'treeChanged' should only fire once");
			assert.equal(shallowChanges, 1, "'nodeChanged' should only fire once");
		});

		it(`'nodeChanged' and 'treeChanged' fire in the correct order`, () => {
			// The main reason this test exists is to ensure that the fact that a node (and its ancestors) might be visited
			// during the detach pass of the delta visit even if they're not being mutated during that pass, doesn't cause
			// the 'treeChanged' event to fire before the 'nodeChanged' event, which could be an easily introduced bug when
			// updating the delta visit code for the anchorset.
			const sf = new SchemaFactory("test");
			class innerObject extends sf.object("inner", { value: sf.number }) {}
			class treeSchema extends sf.object("root", {
				prop1: innerObject,
			}) {}

			const view = getView(new TreeViewConfiguration({ schema: treeSchema }));
			view.initialize({ prop1: { value: 1 } });

			let nodeChanged = false;
			let treeChanged = false;
			// Asserts in the event handlers validate the order of the events we expect
			Tree.on(view.root.prop1, "nodeChanged", () => {
				assert(nodeChanged === false, "nodeChanged should not have fired yet");
				assert(treeChanged === false, "treeChanged should not have fired yet");
				nodeChanged = true;
			});
			Tree.on(view.root.prop1, "treeChanged", () => {
				assert(nodeChanged === true, "nodeChanged should have fired before treeChanged");
				assert(treeChanged === false, "treeChanged should not have fired yet");
				treeChanged = true;
			});

			view.root.prop1.value = 2;

			// Validate changes actually took place and all listeners fired
			assert.equal(view.root.prop1.value, 2, "'prop1' value did not change as expected");
			assert.equal(nodeChanged, true, "'nodeChanged' should have fired");
			assert.equal(treeChanged, true, "'treeChanged' should have fired");
		});

		it(`'nodeChanged' includes the names of changed properties (objectNode)`, () => {
			const sf = new SchemaFactory("test");
			class TestNode extends sf.object("root", {
				prop1: sf.optional(sf.number),
				prop2: sf.optional(sf.number),
				prop3: sf.optional(sf.number),
			}) {}

			const view = getView(new TreeViewConfiguration({ schema: TestNode }));
			view.initialize({ prop1: 1, prop2: 2 });
			const root = view.root;

			// Using property names here instead of string checks that strong typing works.
			const eventLog: ReadonlySet<"prop1" | "prop2" | "prop3">[] = [];
			TreeBeta.on(root, "nodeChanged", ({ changedProperties }) => {
				eventLog.push(changedProperties);
			});

			const { forkView, forkCheckout } = getViewForForkedBranch(view);

			// The implementation details of the kinds of changes that can happen inside the tree are not exposed at this layer.
			// But since we know them, try to cover all of them.
			forkView.root.prop1 = 2; // Replace
			forkView.root.prop2 = undefined; // Detach
			forkView.root.prop3 = 3; // Attach

			view.checkout.merge(forkCheckout);

			assert.deepEqual(eventLog, [new Set(["prop1", "prop2", "prop3"])]);
		});

		it(`'nodeChanged' strong typing`, () => {
			// Check compile time type checking of property names

			const sf = new SchemaFactory("test");
			class ObjectAB extends sf.object("AB", {
				A: sf.optional(sf.number),
				B: sf.optional(sf.number),
			}) {}

			class ObjectBC extends sf.object("BC", {
				B: sf.optional(sf.number),
				C: sf.optional(sf.number),
			}) {}

			class Map1 extends sf.map("Map1", sf.number) {}

			class Array1 extends sf.array("Array1", sf.number) {}

			const ab = new ObjectAB({});
			const bc = new ObjectBC({});
			const map1 = new Map1({});
			const array = new Array1([]);

			TreeBeta.on(ab, "nodeChanged", (data) => {
				const x = data.changedProperties;
				type _check = requireTrue<areSafelyAssignable<typeof x, ReadonlySet<"A" | "B">>>;
			});

			// @ts-expect-error Incorrect variance (using method syntax for "nodeChanged" makes this build when it shouldn't: this is a regression test for that issue)
			TreeBeta.on(ab, "nodeChanged", (data: { changedProperties: ReadonlySet<"A"> }) => {
				const x = data.changedProperties;
			});

			function oneOf<T extends readonly unknown[]>(...items: T): T[number] {
				return items[0];
			}

			function out<T>(data: { changedProperties: ReadonlySet<T> }) {
				return data.changedProperties;
			}

			function outOpt<T>(data: { changedProperties?: ReadonlySet<T> }) {
				return data.changedProperties;
			}

			function outDelta(data: { delta: readonly ArrayNodeDeltaOp[] | undefined }) {
				return data.delta;
			}

			// Strong types work
			TreeBeta.on(ab, "nodeChanged", out<"A" | "B">);
			TreeBeta.on(ab, "nodeChanged", out<string>);
			// Weakly typed (optional changedProperties) callback works
			TreeBeta.on(ab, "nodeChanged", outOpt<string>);
			TreeBeta.on(ab as TreeNode, "nodeChanged", outOpt<string>);

			// @ts-expect-error Check these test utils work
			TreeBeta.on(ab, "nodeChanged", out<"A">);
			// @ts-expect-error Check these test utils work
			TreeBeta.on(ab, "nodeChanged", out<"A", "B", "C">);
			// @ts-expect-error Check these test utils work
			TreeBeta.on(ab as TreeNode, "nodeChanged", out<"A">);

			// Union cases

			TreeBeta.on(oneOf(ab, bc), "nodeChanged", out<"A" | "B" | "C">);
			TreeBeta.on(oneOf(ab, map1), "nodeChanged", out<string>);
			// @ts-expect-error Check map is included
			TreeBeta.on(oneOf(ab, map1), "nodeChanged", out<"A" | "B">);

			// Array nodes provide delta payloads instead of changedProperties.
			// @ts-expect-error Array node payloads do not include changedProperties.
			TreeBeta.on(array, "nodeChanged", out<string>);
			// Existing callbacks using the optional beta property remain compatible.
			TreeBeta.on(array, "nodeChanged", outOpt<string>);
			TreeBeta.on(array, "nodeChanged", outDelta);
			TreeBeta.on(array, "treeChanged", outDelta);
		});

		it(`'nodeChanged' strong typing example`, () => {
			const factory = new SchemaFactory("example");
			class Point2d extends factory.object("Point2d", {
				x: factory.number,
				y: factory.number,
			}) {}

			const point = new Point2d({ x: 0, y: 0 });

			TreeBeta.on(point, "nodeChanged", (data) => {
				const changed: ReadonlySet<"x" | "y"> = data.changedProperties;
				if (changed.has("x")) {
					// ...
				}
			});

			TreeBeta.on(point, "nodeChanged", (data) => {
				// @ts-expect-error Strong typing for changed properties of object nodes detects incorrect keys:
				if (data.changedProperties.has("z")) {
					// ...
				}
			});
		});

		it(`'nodeChanged' includes the names of changed properties (mapNode)`, () => {
			const sf = new SchemaFactory("test");
			class TestNode extends sf.map("root", [sf.number]) {}

			const view = getView(new TreeViewConfiguration({ schema: TestNode }));
			view.initialize(
				new Map([
					["key1", 1],
					["key2", 2],
				]),
			);
			const root = view.root;

			const eventLog: ReadonlySet<string>[] = [];
			TreeBeta.on(root, "nodeChanged", ({ changedProperties }) =>
				eventLog.push(changedProperties),
			);

			const { forkView, forkCheckout } = getViewForForkedBranch(view);

			// The implementation details of the kinds of changes that can happen inside the tree are not exposed at this layer.
			// But since we know them, try to cover all of them.
			forkView.root.set("key1", 0); // Replace existing key
			forkView.root.delete("key2"); // Remove a key
			forkView.root.set("key3", 3); // Add new key

			view.checkout.merge(forkCheckout);

			assert.deepEqual(eventLog, [new Set(["key1", "key2", "key3"])]);
		});

		it(`'nodeChanged' does not include changedProperties for arrayNode (provides delta instead)`, () => {
			const sf = new SchemaFactory("test");
			class TestNode extends sf.array("root", [sf.number]) {}

			const view = getView(new TreeViewConfiguration({ schema: TestNode }));
			view.initialize([1, 2]);
			const root = view.root;

			let eventCount = 0;
			TreeBeta.on(root, "nodeChanged", (data) => {
				eventCount++;
				// Array nodes provide delta, not changedProperties
				assert.equal("changedProperties" in data, false);
				assert.equal("delta" in data, true);
			});

			const { forkView, forkCheckout } = getViewForForkedBranch(view);

			// The implementation details of the kinds of changes that can happen inside the tree are not exposed at this layer.
			// But since we know them, try to cover all of them.
			forkView.root.insertAtEnd(3); // Append to array
			forkView.root.removeAt(0); // Remove from array
			forkView.root.moveRangeToEnd(0, 1); // Move within array

			view.checkout.merge(forkCheckout);

			assert.equal(eventCount, 1);
		});

		describe("deltaMarksToArrayOpsWithRetain", () => {
			const detachedNodeId = { minor: 0 };
			const buildRetain = (count: number, subtreeChanged: boolean) => ({
				type: "retain" as const,
				count,
				subtreeChanged,
			});

			const cases: readonly {
				name: string;
				marks: readonly DeltaMark[];
				postEditLength: number;
				expected: readonly ArrayNodeTreeChangedDeltaOp[];
			}[] = [
				{
					name: "empty array",
					marks: [],
					postEditLength: 0,
					expected: [],
				},
				{
					name: "omitted unchanged suffix",
					marks: [],
					postEditLength: 3,
					expected: [{ type: "retain", count: 3, subtreeChanged: false }],
				},
				{
					name: "explicit full retain",
					marks: [{ count: 3 }],
					postEditLength: 3,
					expected: [{ type: "retain", count: 3, subtreeChanged: false }],
				},
				{
					name: "middle insert",
					marks: [{ count: 1 }, { count: 2, attach: detachedNodeId }],
					postEditLength: 5,
					expected: [
						{ type: "retain", count: 1, subtreeChanged: false },
						{ type: "insert", count: 2 },
						{ type: "retain", count: 2, subtreeChanged: false },
					],
				},
				{
					name: "middle remove",
					marks: [{ count: 1 }, { count: 2, detach: detachedNodeId }],
					postEditLength: 3,
					expected: [
						{ type: "retain", count: 1, subtreeChanged: false },
						{ type: "remove", count: 2 },
						{ type: "retain", count: 2, subtreeChanged: false },
					],
				},
				{
					name: "replacement",
					marks: [{ count: 2, attach: detachedNodeId, detach: { minor: 1 } }],
					postEditLength: 4,
					expected: [
						{ type: "remove", count: 2 },
						{ type: "insert", count: 2 },
						{ type: "retain", count: 2, subtreeChanged: false },
					],
				},
				{
					name: "deep change",
					marks: [{ count: 1 }, { count: 1, fields: new Map() }],
					postEditLength: 3,
					expected: [
						{ type: "retain", count: 1, subtreeChanged: false },
						{ type: "retain", count: 1, subtreeChanged: true },
						{ type: "retain", count: 1, subtreeChanged: false },
					],
				},
			];

			for (const { name, marks, postEditLength, expected } of cases) {
				it(name, () => {
					assert.deepEqual(
						deltaMarksToArrayOpsWithRetain(marks, postEditLength, buildRetain),
						expected,
					);
				});
			}

			it("supports retain ops without subtree metadata", () => {
				assert.deepEqual(
					deltaMarksToArrayOpsWithRetain([{ count: 1, fields: new Map() }], 2, (count) => ({
						type: "retain",
						count,
					})),
					[
						{ type: "retain", count: 1 },
						{ type: "retain", count: 1 },
					],
				);
			});

			it("rejects operations beyond the post-edit length", () => {
				assert.throws(
					() => deltaMarksToArrayOpsWithRetain([{ count: 2 }], 1, buildRetain),
					validateAssertionError(/Array delta exceeds post-edit array length/),
				);
			});
		});

		describe(`'nodeChanged' delta payload for array operations`, () => {
			// These tests verify the concrete ArrayNodeDeltaOp values emitted for specific
			// array mutations.  The delta follows Quill-style semantics:
			//   retain  – elements that remain in place
			//   insert  – elements added to the array
			//   remove  – elements removed from the array
			// The operations cover the complete array, including trailing unchanged elements.
			const sf = new SchemaFactory("nodeChanged-delta-content");
			class TestArray extends sf.array("TestArray", [sf.number]) {}

			it(`insertAtEnd emits a leading retain followed by an insert`, () => {
				const view = getView(new TreeViewConfiguration({ schema: TestArray }));
				view.initialize([1, 2, 3]);
				const root = view.root;

				const deltas: (readonly ArrayNodeDeltaOp[] | undefined)[] = [];
				TreeBeta.on(root, "nodeChanged", ({ delta }) => deltas.push(delta));

				root.insertAtEnd(4);

				assert.deepEqual(deltas, [
					[
						{ type: "retain", count: 3 },
						{ type: "insert", count: 1 },
					],
				]);
			});

			it(`insertAt(0) retains the unchanged suffix`, () => {
				const view = getView(new TreeViewConfiguration({ schema: TestArray }));
				view.initialize([1, 2, 3]);
				const root = view.root;

				const deltas: (readonly ArrayNodeDeltaOp[] | undefined)[] = [];
				TreeBeta.on(root, "nodeChanged", ({ delta }) => deltas.push(delta));

				root.insertAt(0, 0);

				assert.deepEqual(deltas, [
					[
						{ type: "insert", count: 1 },
						{ type: "retain", count: 3 },
					],
				]);
			});

			it(`removeAt(0) retains the unchanged suffix`, () => {
				const view = getView(new TreeViewConfiguration({ schema: TestArray }));
				view.initialize([1, 2, 3]);
				const root = view.root;

				const deltas: (readonly ArrayNodeDeltaOp[] | undefined)[] = [];
				TreeBeta.on(root, "nodeChanged", ({ delta }) => deltas.push(delta));

				root.removeAt(0);

				assert.deepEqual(deltas, [
					[
						{ type: "remove", count: 1 },
						{ type: "retain", count: 2 },
					],
				]);
			});

			it(`removeAt(end) emits a leading retain followed by a remove`, () => {
				const view = getView(new TreeViewConfiguration({ schema: TestArray }));
				view.initialize([1, 2, 3]);
				const root = view.root;

				const deltas: (readonly ArrayNodeDeltaOp[] | undefined)[] = [];
				TreeBeta.on(root, "nodeChanged", ({ delta }) => deltas.push(delta));

				root.removeAt(2);

				assert.deepEqual(deltas, [
					[
						{ type: "retain", count: 2 },
						{ type: "remove", count: 1 },
					],
				]);
			});

			it(`moveRangeToEnd(0, 1) emits remove + retain + insert`, () => {
				const view = getView(new TreeViewConfiguration({ schema: TestArray }));
				view.initialize([1, 2, 3]);
				const root = view.root;

				const deltas: (readonly ArrayNodeDeltaOp[] | undefined)[] = [];
				TreeBeta.on(root, "nodeChanged", ({ delta }) => deltas.push(delta));

				root.moveRangeToEnd(0, 1);

				assert.deepEqual(deltas, [
					[
						{ type: "remove", count: 1 },
						{ type: "retain", count: 2 },
						{ type: "insert", count: 1 },
					],
				]);
			});

			it(`deep change alongside removal produces a plain retain op (nodeChanged has no subtree info)`, () => {
				// When an element's nested properties change (but it is not itself
				// inserted or removed) AND another element is removed in the same delta,
				// the marks for the array field include a {fields} mark for the
				// unchanged-at-array-level element. deltaMarksToArrayOps (for nodeChanged)
				// converts that to a plain "retain" op — no subtreeChanged flag, since
				// nodeChanged does not expose subtree information.
				const sf2 = new SchemaFactory("retain-delta");
				class RetainItem extends sf2.object("RetainItem", { value: sf2.number }) {}
				class RetainArray extends sf2.array("RetainArray", [RetainItem]) {}

				const view = getView(new TreeViewConfiguration({ schema: RetainArray }));
				view.initialize([{ value: 1 }, { value: 2 }, { value: 3 }]);
				const root = view.root;

				const deltas: (readonly ArrayNodeDeltaOp[] | undefined)[] = [];
				TreeBeta.on(root, "nodeChanged", ({ delta }) => deltas.push(delta));

				// Use a fork to compose two changes into a single delta: modify
				// element 0's nested property and remove element 1. The merged
				// delta's marks are [{count:1,fields:{...}}, {count:1,detach:id}].
				// For nodeChanged (no subtreeChanged), this produces [retain, remove 1, retain].
				const { forkView, forkCheckout } = getViewForForkedBranch(view);
				forkView.root[0].value = 99;
				forkView.root.removeAt(1);
				view.checkout.merge(forkCheckout);

				assert.deepEqual(deltas, [
					[
						{ type: "retain", count: 1 },
						{ type: "remove", count: 1 },
						{ type: "retain", count: 1 },
					],
				]);
			});

			describeHydration(`nodeChanged delta`, (init) => {
				it(`insertAtEnd fires nodeChanged with correct delta`, () => {
					const root = init(TestArray, [1, 2, 3]);
					const deltas: (readonly ArrayNodeDeltaOp[] | undefined)[] = [];
					TreeBeta.on(root, "nodeChanged", ({ delta }) => deltas.push(delta));
					root.insertAtEnd(4);
					assert.deepEqual(deltas, [
						[
							{ type: "retain", count: 3 },
							{ type: "insert", count: 1 },
						],
					]);
				});

				it(`removeAt fires nodeChanged with correct delta`, () => {
					const root = init(TestArray, [1, 2, 3]);
					const deltas: (readonly ArrayNodeDeltaOp[] | undefined)[] = [];
					TreeBeta.on(root, "nodeChanged", ({ delta }) => deltas.push(delta));
					root.removeAt(0);
					assert.deepEqual(deltas, [
						[
							{ type: "remove", count: 1 },
							{ type: "retain", count: 2 },
						],
					]);
				});

				it(`moveToEnd fires nodeChanged with correct delta`, () => {
					const root = init(TestArray, [1, 2, 3]);
					const deltas: (readonly ArrayNodeDeltaOp[] | undefined)[] = [];
					TreeBeta.on(root, "nodeChanged", ({ delta }) => deltas.push(delta));
					// Move first element to end: [1,2,3] → [2,3,1]
					root.moveToEnd(0);
					assert.deepEqual(deltas, [
						[
							{ type: "remove", count: 1 },
							{ type: "retain", count: 2 },
							{ type: "insert", count: 1 },
						],
					]);
				});
			});

			describe(`'treeChanged' delta payload for array nodes`, () => {
				// The detailed treeChanged event fires for both shallow changes
				// (insert/remove/move) and deep changes (a property of an element changed
				// without any shallow array change). The delta uses subtreeChanged: true to
				// flag elements with deep changes.
				const sfTree = new SchemaFactory("treeChanged-delta-tests");
				class Item extends sfTree.object("Item", { v: sfTree.number }) {}
				class ItemArray extends sfTree.array("ItemArray", [Item]) {}

				it(`deep change fires treeChanged but not nodeChanged`, () => {
					const view = getView(new TreeViewConfiguration({ schema: ItemArray }));
					view.initialize([{ v: 1 }, { v: 2 }, { v: 3 }]);
					const root = view.root;

					const nodeChangedFired: unknown[] = [];
					const treeChangedDeltas: (readonly ArrayNodeTreeChangedDeltaOp[] | undefined)[] = [];
					TreeBeta.on(root, "nodeChanged", (data) => nodeChangedFired.push(data));
					TreeBeta.on(root, "treeChanged", ({ delta }) => treeChangedDeltas.push(delta));

					// Modify a deep property — no shallow change on the array.
					root[0].v = 99;

					assert.equal(
						nodeChangedFired.length,
						0,
						"nodeChanged should not fire for deep change",
					);
					assert.deepEqual(treeChangedDeltas, [
						[
							{ type: "retain", count: 1, subtreeChanged: true },
							{ type: "retain", count: 2, subtreeChanged: false },
						],
					]);
				});

				it(`shallow change fires both nodeChanged and treeChanged independently`, () => {
					const view = getView(new TreeViewConfiguration({ schema: ItemArray }));
					view.initialize([{ v: 1 }, { v: 2 }, { v: 3 }]);
					const root = view.root;

					// Each subscription is verified to fire exactly once, proving they are
					// independent event paths (nodeChanged via childrenChangedAfterBatch
					// with shallow filter; treeChanged via childrenChangedAfterBatch always).
					let nodeChangedCount = 0;
					let treeChangedCount = 0;
					const nodeChangedDeltas: (readonly ArrayNodeDeltaOp[] | undefined)[] = [];
					const treeChangedDeltas: (readonly ArrayNodeTreeChangedDeltaOp[] | undefined)[] = [];
					TreeBeta.on(root, "nodeChanged", ({ delta }) => {
						nodeChangedCount++;
						nodeChangedDeltas.push(delta);
					});
					TreeBeta.on(root, "treeChanged", ({ delta }) => {
						treeChangedCount++;
						treeChangedDeltas.push(delta);
					});

					root.removeAt(2);

					assert.equal(nodeChangedCount, 1);
					assert.equal(treeChangedCount, 1);
					// nodeChanged retain ops have no subtreeChanged field.
					assert.deepEqual(nodeChangedDeltas, [
						[
							{ type: "retain", count: 2 },
							{ type: "remove", count: 1 },
						],
					]);
					// treeChanged retain ops carry subtreeChanged: false for unmodified elements.
					assert.deepEqual(treeChangedDeltas, [
						[
							{ type: "retain", count: 2, subtreeChanged: false },
							{ type: "remove", count: 1 },
						],
					]);
				});

				it(`shallow + deep change fires both nodeChanged and treeChanged`, () => {
					const view = getView(new TreeViewConfiguration({ schema: ItemArray }));
					view.initialize([{ v: 1 }, { v: 2 }, { v: 3 }]);
					const root = view.root;

					const nodeChangedDeltas: (readonly ArrayNodeDeltaOp[] | undefined)[] = [];
					const treeChangedDeltas: (readonly ArrayNodeTreeChangedDeltaOp[] | undefined)[] = [];
					TreeBeta.on(root, "nodeChanged", ({ delta }) => nodeChangedDeltas.push(delta));
					TreeBeta.on(root, "treeChanged", ({ delta }) => treeChangedDeltas.push(delta));

					const { forkView, forkCheckout } = getViewForForkedBranch(view);
					forkView.root[1].v = 42;
					forkView.root.removeAt(2);
					view.checkout.merge(forkCheckout);

					// nodeChanged retain ops have no subtreeChanged field.
					assert.deepEqual(nodeChangedDeltas, [
						[
							{ type: "retain", count: 1 },
							{ type: "retain", count: 1 },
							{ type: "remove", count: 1 },
						],
					]);
					// treeChanged retain ops carry subtreeChanged reflecting deep changes.
					assert.deepEqual(treeChangedDeltas, [
						[
							{ type: "retain", count: 1, subtreeChanged: false },
							{ type: "retain", count: 1, subtreeChanged: true },
							{ type: "remove", count: 1 },
						],
					]);
				});

				it(`multiple elements with deep changes in one transaction each get subtreeChanged: true`, () => {
					const view = getView(new TreeViewConfiguration({ schema: ItemArray }));
					view.initialize([{ v: 1 }, { v: 2 }, { v: 3 }]);
					const root = view.root;

					const treeChangedDeltas: (readonly ArrayNodeTreeChangedDeltaOp[] | undefined)[] = [];
					TreeBeta.on(root, "treeChanged", ({ delta }) => treeChangedDeltas.push(delta));

					// Modify two elements in one transaction — both should appear as separate
					// retain-with-subtreeChanged ops, confirming per-element granularity.
					const { forkView, forkCheckout } = getViewForForkedBranch(view);
					forkView.root[0].v = 10;
					forkView.root[2].v = 30;
					view.checkout.merge(forkCheckout);

					assert.deepEqual(treeChangedDeltas, [
						[
							{ type: "retain", count: 1, subtreeChanged: true },
							{ type: "retain", count: 1, subtreeChanged: false },
							{ type: "retain", count: 1, subtreeChanged: true },
						],
					]);
				});

				it(`unmodified elements produce retain ops with subtreeChanged: false`, () => {
					const view = getView(new TreeViewConfiguration({ schema: ItemArray }));
					view.initialize([{ v: 1 }, { v: 2 }, { v: 3 }]);
					const root = view.root;

					const treeChangedDeltas: (readonly ArrayNodeTreeChangedDeltaOp[] | undefined)[] = [];
					TreeBeta.on(root, "treeChanged", ({ delta }) => treeChangedDeltas.push(delta));

					root.removeAt(2);

					assert.deepEqual(treeChangedDeltas, [
						[
							{ type: "retain", count: 2, subtreeChanged: false },
							{ type: "remove", count: 1 },
						],
					]);
				});

				it(`insert fires treeChanged with an insert op`, () => {
					const view = getView(new TreeViewConfiguration({ schema: ItemArray }));
					view.initialize([{ v: 1 }, { v: 2 }]);
					const root = view.root;

					const treeChangedDeltas: (readonly ArrayNodeTreeChangedDeltaOp[] | undefined)[] = [];
					TreeBeta.on(root, "treeChanged", ({ delta }) => treeChangedDeltas.push(delta));

					root.insertAtEnd({ v: 3 });

					assert.deepEqual(treeChangedDeltas, [
						[
							{ type: "retain", count: 2, subtreeChanged: false },
							{ type: "insert", count: 1 },
						],
					]);
				});

				it(`insertAt(0) retains the unchanged suffix`, () => {
					const view = getView(new TreeViewConfiguration({ schema: ItemArray }));
					view.initialize([{ v: 1 }, { v: 2 }]);
					const root = view.root;

					const treeChangedDeltas: (readonly ArrayNodeTreeChangedDeltaOp[] | undefined)[] = [];
					TreeBeta.on(root, "treeChanged", ({ delta }) => treeChangedDeltas.push(delta));

					root.insertAt(0, { v: 0 });

					assert.deepEqual(treeChangedDeltas, [
						[
							{ type: "insert", count: 1 },
							{ type: "retain", count: 2, subtreeChanged: false },
						],
					]);
				});

				describe(`unhydrated array`, () => {
					// These tests verify that TreeBeta.on("treeChanged") works correctly on
					// unhydrated arrays, exercising #emitDeepChangesToAncestorArrays.
					// For shallow changes (insert/remove/move) on unhydrated arrays, delta is
					// undefined because no field marks are available from the delta pipeline.
					// For deep changes (a child property changed), the synthetic marks injected
					// by #emitDeepChangesToAncestorArrays produce a real delta with subtreeChanged: true.

					it(`deep change fires treeChanged with subtreeChanged: true, not nodeChanged`, () => {
						const root = new ItemArray([{ v: 1 }, { v: 2 }, { v: 3 }]);

						const nodeChangedFired: unknown[] = [];

						const treeChangedDeltas: (readonly ArrayNodeTreeChangedDeltaOp[] | undefined)[] =
							[];
						TreeBeta.on(root, "nodeChanged", (data) => nodeChangedFired.push(data));
						TreeBeta.on(root, "treeChanged", ({ delta }) => treeChangedDeltas.push(delta));

						root[0].v = 99;

						assert.equal(
							nodeChangedFired.length,
							0,
							"nodeChanged should not fire for deep change",
						);
						assert.deepEqual(treeChangedDeltas, [
							[
								{ type: "retain", count: 1, subtreeChanged: true },
								{ type: "retain", count: 2, subtreeChanged: false },
							],
						]);
					});

					it(`deep change at index > 0 produces correct leading retain`, () => {
						// Verifies that #emitDeepChangesToAncestorArrays encodes position correctly:
						// a retain for the elements before the changed one, then subtreeChanged: true.
						const root = new ItemArray([{ v: 1 }, { v: 2 }, { v: 3 }]);

						const treeChangedDeltas: (readonly ArrayNodeTreeChangedDeltaOp[] | undefined)[] =
							[];
						TreeBeta.on(root, "treeChanged", ({ delta }) => treeChangedDeltas.push(delta));

						root[1].v = 99;

						assert.deepEqual(treeChangedDeltas, [
							[
								{ type: "retain", count: 1, subtreeChanged: false },
								{ type: "retain", count: 1, subtreeChanged: true },
								{ type: "retain", count: 1, subtreeChanged: false },
							],
						]);
					});

					it(`shallow change fires treeChanged with correct delta`, () => {
						const root = new ItemArray([{ v: 1 }, { v: 2 }]);

						const treeChangedDeltas: (readonly ArrayNodeTreeChangedDeltaOp[] | undefined)[] =
							[];
						TreeBeta.on(root, "treeChanged", ({ delta }) => treeChangedDeltas.push(delta));

						root.insertAtEnd({ v: 3 });

						assert.deepEqual(treeChangedDeltas, [
							[
								{ type: "retain", count: 2, subtreeChanged: false },
								{ type: "insert", count: 1 },
							],
						]);
					});
				});
			});
		});

		it(`TreeBeta.on 'treeChanged' on a non-array node falls through to base subtree behavior`, () => {
			// Verifies that the beta treeChanged override only applies to array nodes.
			// For object/map/record nodes, TreeBeta.on should behave identically to Tree.on.
			const sfObj = new SchemaFactory("non-array-treeChanged");
			class Inner extends sfObj.object("Inner", { v: sfObj.number }) {}
			class Outer extends sfObj.object("Outer", { inner: Inner }) {}

			const view = getView(new TreeViewConfiguration({ schema: Outer }));
			view.initialize({ inner: { v: 1 } });
			const root = view.root;

			let baseFired = 0;
			let betaFired = 0;
			Tree.on(root, "treeChanged", () => baseFired++);
			TreeBeta.on(root, "treeChanged", () => betaFired++);

			root.inner.v = 42;

			// Both subscriptions should fire exactly once for the subtree change.
			assert.equal(baseFired, 1);
			assert.equal(betaFired, 1);
		});

		it(`'nodeChanged' uses property keys, not stored keys, for the list of changed properties`, () => {
			const sf = new SchemaFactory("test");
			class TestNode extends sf.object("root", {
				prop1: sf.optional(sf.number, { key: "stored-prop1" }),
			}) {}

			const view = getView(new TreeViewConfiguration({ schema: TestNode }));
			view.initialize({ prop1: 1 });
			const root = view.root;

			const eventLog: ReadonlySet<string>[] = [];
			TreeBeta.on(root, "nodeChanged", ({ changedProperties }) =>
				eventLog.push(changedProperties),
			);

			const { forkView, forkCheckout } = getViewForForkedBranch(view);

			forkView.root.prop1 = 2;

			view.checkout.merge(forkCheckout);

			assert.deepEqual(eventLog, [new Set(["prop1"])]);
		});

		describe("editing the tree from within a change event listener throws", () => {
			// Each node-level change event holds the edit lock while it fires, so attempting to
			// edit the tree from within the listener throws a UsageError. Covered for `nodeChanged`
			// and `treeChanged` separately in case their implementations ever diverge.
			const sf = new SchemaFactory("on-edit-throws");
			class TestObject extends sf.object("TestObject", {
				value: sf.number,
			}) {}

			for (const eventName of ["nodeChanged", "treeChanged"] as const) {
				it(`editing from a '${eventName}' listener throws`, () => {
					const view = getView(new TreeViewConfiguration({ schema: TestObject }));
					view.initialize({ value: 0 });

					Tree.on(view.root, eventName, () => {
						view.root.value = 2;
					});

					assert.throws(
						() => (view.root.value = 1),
						validateUsageError("Editing the tree is forbidden during a change event callback"),
					);
				});
			}
		});
	});

	describe("tree.clone", () => {
		class TestPoint extends schema.object("TestPoint", {
			x: schema.number,
			y: schema.number,
			metadata: schema.optional(schema.string),
		}) {}

		class TestRectangle extends schema.object("TestRectangle", {
			topLeft: TestPoint,
			bottomRight: TestPoint,
			innerPoints: schema.array(TestPoint),
		}) {}

		for (const hydrated of [false, true]) {
			it(`clones ${hydrated ? "hydrated" : "unhydrated"} nodes without requesting a default context`, () => {
				class CloneSchema extends schema.object("CloneWithoutDefaultContext", {
					value: schema.number,
				}) {}
				let original: CloneSchema;
				if (hydrated) {
					const view = getView(new TreeViewConfiguration({ schema: CloneSchema }));
					view.initialize({ value: 1 });
					original = view.root;
				} else {
					original = new CloneSchema({ value: 1 });
				}
				const component = SchemaComponent.fromSchema(CloneSchema);
				Object.defineProperty(component, "context", {
					configurable: true,
					get() {
						assert.fail("Cloning must not request the component's default context");
					},
				});
				try {
					const cloned = TreeBeta.clone<typeof CloneSchema>(original);
					assert.deepEqual(cloned, original);
					assert.notStrictEqual(cloned, original);
					const inner = getInnerNode(cloned);
					assert(inner instanceof UnhydratedFlexTreeNode);
					assert.strictEqual(inner.simpleContext.schema, component.definitions);
					assert.strictEqual(
						inner.context.schema.nodeSchema,
						getInnerNode(original).context.schema.nodeSchema,
					);
				} finally {
					Reflect.deleteProperty(component, "context");
				}
			});
		}

		it("clones unhydrated nodes", () => {
			const topLeft = new TestPoint({ x: 1, y: 1 });
			const bottomRight = new TestPoint({ x: 10, y: 10 });
			const rectangle = new TestRectangle({ topLeft, bottomRight, innerPoints: [] });

			// Clone the root rectangle node.
			const clonedRectangle = TreeBeta.clone<typeof TestRectangle>(rectangle);
			assert.deepEqual(rectangle, clonedRectangle, "Root node not cloned properly");
			assert.notEqual(
				rectangle,
				clonedRectangle,
				"Cloned root node object should be different from the original",
			);

			// Clone a node inside the rectangle.
			const clonedTopLeft = TreeBeta.clone<typeof TestPoint>(topLeft);
			assert.deepEqual(topLeft, clonedTopLeft, "Inner node not cloned properly");
			assert.notEqual(topLeft, clonedTopLeft, "Cloned inner node object should be different");

			// Modify the original rectangle and validate that the clone is not modified.
			rectangle.topLeft = new TestPoint({ x: 2, y: 2 });
			assert.deepEqual(
				clonedRectangle.topLeft,
				topLeft,
				"The cloned node should not be modified when the original changes",
			);
		});

		it("clones hydrated nodes", () => {
			const view = getView(new TreeViewConfiguration({ schema: TestRectangle }));

			const topLeft = new TestPoint({ x: 1, y: 1 });
			const bottomRight = new TestPoint({ x: 10, y: 10 });
			view.initialize({ topLeft, bottomRight, innerPoints: [] });
			const rectangle = view.root;

			// Clone the hydrated root rectangle node.
			const clonedRectangle = TreeBeta.clone<typeof TestRectangle>(rectangle);
			assert.deepEqual(rectangle, clonedRectangle, "Root node not cloned properly");
			assert.notEqual(
				rectangle,
				clonedRectangle,
				"Cloned root node object should be different from the original",
			);

			// Create a new node and insert it.
			const innerPoint1 = new TestPoint({ x: 2, y: 2 });
			{
				const clonedPoint1 = TreeBeta.clone<typeof TestPoint>(innerPoint1);
				assert.deepEqual(innerPoint1, clonedPoint1, "Inner node not cloned properly");
				assert.notEqual(
					innerPoint1,
					clonedPoint1,
					"Cloned inner node object should be different",
				);
			}

			rectangle.innerPoints.insertAtEnd(innerPoint1);

			// Clone the new node inside the rectangle.
			const point1 = rectangle.innerPoints.at(0);
			assert(point1 === innerPoint1, "Point not inserted correctly");
			{
				const clonedPoint1 = TreeBeta.clone<typeof TestPoint>(point1);
				assert.deepEqual(point1, clonedPoint1, "Inner node not cloned properly");
				assert.notEqual(point1, clonedPoint1, "Cloned inner node object should be different");
			}

			// Modify the original rectangle and validate that the clone is not modified.
			rectangle.topLeft = new TestPoint({ x: 2, y: 2 });
			assert.deepEqual(
				clonedRectangle.topLeft,
				topLeft,
				"The cloned node should not be modified when the original changes",
			);
		});

		it("clones unhydrated primitive types", () => {
			const point = new TestPoint({ x: 1, y: 1, metadata: "unhydratedPoint" });
			const clonedX = TreeBeta.clone<typeof schema.number>(point.x);
			assert.equal(clonedX, point.x, "Number not cloned properly");

			assert(point.metadata !== undefined, "Metadata not set correctly");
			const clonedMetadata = TreeBeta.clone<typeof schema.string>(point.metadata);
			assert.equal(clonedMetadata, point.metadata, "String not cloned properly");
		});

		it("clones hydrated primitive types", () => {
			const view = getView(new TreeViewConfiguration({ schema: TestRectangle }));

			const topLeft = new TestPoint({ x: 1, y: 1 });
			const bottomRight = new TestPoint({ x: 10, y: 10 });
			view.initialize({ topLeft, bottomRight, innerPoints: [] });

			const topLeftPoint = view.root.topLeft;
			const clonedX = TreeBeta.clone<typeof schema.number>(topLeftPoint.x);
			assert.equal(clonedX, topLeftPoint.x, "Number not cloned properly");

			topLeftPoint.metadata = "hydratedPoint";
			assert(topLeftPoint.metadata !== undefined, "Metadata not set correctly");
			const clonedMetadata = TreeBeta.clone<typeof schema.string>(topLeftPoint.metadata);
			assert.equal(clonedMetadata, topLeftPoint.metadata, "String not cloned properly");
		});

		it("can clone staged types", () => {
			const schemaFactoryAlpha = new SchemaFactoryAlpha("shared tree tests");
			class StagedSchema extends schemaFactoryAlpha.objectAlpha("TestObject", {
				foo: SchemaFactoryAlpha.types([
					SchemaFactoryAlpha.number,
					SchemaFactoryAlpha.staged(SchemaFactoryAlpha.string),
				]),
			}) {}

			const original = new StagedSchema({ foo: "test" });
			const clone = TreeBeta.clone(original);

			expectTreesEqual(original, clone);
		});

		describe("clone uses stored schema from source, breaking insertion of staged types the source lacked", () => {
			const schemaFactoryAlpha = new SchemaFactoryAlpha("shared tree tests");
			class StagedSchema extends schemaFactoryAlpha.objectAlpha("TestObject", {
				foo: SchemaFactoryAlpha.types([
					SchemaFactoryAlpha.number,
					SchemaFactoryAlpha.staged(SchemaFactoryAlpha.string),
				]),
			}) {}
			it("Unhydrated case: staged type is allowed", () => {
				const original = new StagedSchema({ foo: 5 });
				const clone = TreeBeta.clone<typeof StagedSchema>(original);
				expectTreesEqual(original, clone);
				clone.foo = "text";
			});

			it("Hydrated case: staged type is not allowed", () => {
				const view = testDocumentIndependentView({
					ambiguous: false,
					schema: StagedSchema,
					schemaData: toInitialSchema(StagedSchema),
					treeFactory: () =>
						jsonableTreeFromFieldCursor(fieldCursorFromInsertable(StagedSchema, { foo: 5 })),
				});
				const original = view.root;
				assert(Tree.is(original, StagedSchema));

				assert.throws(
					() => (original.foo = "text"),
					validateUsageError(/Tree does not conform to schema/),
				);

				const clone = TreeBeta.clone<typeof StagedSchema>(original);
				expectTreesEqual(original, clone);

				const context = getInnerNode(clone).context;
				const flexSchema =
					context.schema.nodeSchema.get(brand(StagedSchema.identifier)) ?? assert.fail();

				const field = flexSchema.getFieldSchema(brand("foo"));
				assert.deepEqual(field.types, new Set([numberSchema.identifier]));

				// Clone uses the context from the source, which is necessary to ensure that unknown optional fields work correctly (test-documents tests below validate this).
				// This however violates the policy which other unhydrated nodes follow where staged types are allowed until insertion.
				// TODO: AB#45725: This is a known limitation of the current implementation, and we should consider changing it in the future.

				// TODO: AB#45723: despite this edit putting the tree in violating of the stored schema, no error is produced:
				clone.foo = "text";

				// The above corrupted tree is detected as invalid when inserted:
				assert.throws(
					() => (view.root = clone),
					validateUsageError(/Tree does not conform to schema/),
				);

				// Other well formed trees also fail to insert when our of schema in destination:
				const new2 = new StagedSchema({ foo: "text" });
				assert.throws(
					() => (view.root = new2),
					validateUsageError(/Tree does not conform to schema/),
				);
			});

			it("Hydrated case: staged type is not allowed using hydrate", () => {
				const original = hydrate(StagedSchema, { foo: 5 });

				assert.throws(
					() => (original.foo = "text"),
					validateUsageError(/Tree does not conform to schema/),
				);

				const clone = TreeBeta.clone<typeof StagedSchema>(original);
				expectTreesEqual(original, clone);

				// TODO: See AB#45723 and notes in above test. Currently this put the tree out of schema and should throw:
				clone.foo = "text";
			});

			it("Hydrated case after upgrade: staged type is allowed", () => {
				const view = testDocumentIndependentView({
					ambiguous: false,
					schema: StagedSchema,
					schemaData: toStoredSchema(StagedSchema, StagedSchemaUpgradePolicy.permissive),
					treeFactory: () =>
						jsonableTreeFromFieldCursor(fieldCursorFromInsertable(StagedSchema, { foo: 5 })),
				});
				const original = view.root;
				assert(Tree.is(original, StagedSchema));
				const clone = TreeBeta.clone<typeof StagedSchema>(original);
				expectTreesEqual(original, clone);
				clone.foo = "text";
				view.root = clone;
			});
		});

		describe("test-trees", () => {
			for (const testCase of testSimpleTrees) {
				it(testCase.name, () => {
					const tree = TreeAlpha.create<UnsafeUnknownSchema>(testCase.schema, testCase.root());
					const exported = TreeBeta.clone(tree);
					if (isTreeNode(tree)) {
						// New instance
						assert.notEqual(tree, exported);
					}
					expectTreesEqual(tree, exported);
				});
			}
		});

		describe("test-documents", () => {
			for (const testCase of testDocuments) {
				it(testCase.name, () => {
					const view = testDocumentIndependentView(testCase);
					// Clone hydrated into unhydrated.
					const exported = TreeBeta.clone(view.root);
					expectTreesEqual(exported, view.root);
					// Clone unhydrated into another unhydrated.
					const exported2 = TreeBeta.clone(view.root);
					expectTreesEqual(exported2, view.root);
				});
			}
		});
	});

	// create is mostly the same as node constructors which have their own tests, so just cover the new cases (optional and top level unions) here.
	describe("create", () => {
		it("undefined", () => {
			// Valid
			assert.equal(TreeAlpha.create(schema.optional([]), undefined), undefined);
			// Undefined where not allowed
			assert.throws(
				() => TreeAlpha.create(schema.required([]), undefined as never),
				validateUsageError(/undefined for non-optional field/),
			);
			// Undefined required, not provided
			assert.throws(
				() => TreeAlpha.create(schema.optional([]), 1 as unknown as undefined),
				validateUsageError(/incompatible/),
			);
		});

		it("union", () => {
			// Valid
			assert.equal(TreeAlpha.create([schema.null, schema.number], null), null);
			// invalid
			assert.throws(
				() => TreeAlpha.create([schema.null, schema.number], "x" as unknown as number),
				validateUsageError(/incompatible/),
			);
		});

		// Integration test object complex objects work (mainly covered by tests elsewhere)
		it("object", () => {
			const A = schema.object("A", { x: schema.number });
			const a = TreeAlpha.create(A, { x: 1 });
			assert.deepEqual(a, { x: 1 });
		});

		it("unhydrated object with defaulted read identifier field", () => {
			const A = schema.object("A", { x: schema.identifier });
			const node = TreeAlpha.create(A, { x: undefined });

			// TODO: make this work instead of error:
			const id = node.x;
			// Check allocated id is saved on node, and thus not regenerated on second access.
			assert.equal(id, node.x);
			// Id should be a valid UUID.
			assert(isStableId(id));
			// Since no id compressor is associated with the node, Tree.shortId should give back a UUID string.
			assert.equal(Tree.shortId(node), node.x);

			hydrate(A, node);

			assert.equal(Tree.shortId(node), node.x);
		});

		it("hydrated object with defaulted unread identifier field", () => {
			const A = schema.object("A", { x: schema.identifier });
			const node = TreeAlpha.create(A, { x: undefined });

			hydrate(A, node);
			assert(isStableId(node.x));
			const short = Tree.shortId(node);
			assert.equal(typeof short, "number");
		});

		it("object with explicit identifier field", () => {
			const A = schema.object("A", { x: schema.identifier });
			const node = TreeAlpha.create(A, { x: "id" });
			assert.deepEqual(node, { x: "id" });
		});

		// TODO: implement this case
		it.skip("identifier field", () => {
			const a = TreeAlpha.create(SchemaFactoryAlpha.identifier(), undefined);
			assert(isStableId(a));
		});

		it("reuses existing nodes", () => {
			const A = schema.object("A", {});
			const a = new A({});
			const node = TreeAlpha.create(A, a);
			assert.equal(node, a);

			const Parent = schema.object("P", { child: A });
			const parent = TreeAlpha.create(Parent, { child: a });
			assert.equal(parent.child, a);
		});

		describe("test trees", () => {
			for (const testCase of testSimpleTrees) {
				it(testCase.name, () => {
					// Check create does not error.
					const tree1 = TreeAlpha.create<UnsafeUnknownSchema>(
						testCase.schema,
						testCase.root(),
					);
					// We don't have a lot of ways to check the created tree is correct, so just do some sanity checks. Other more specific tests can cover the details.
					const tree2 = TreeAlpha.create<UnsafeUnknownSchema>(testCase.schema, tree1);
					assert.equal(
						tree1,
						tree2,
						"create should return the same node when given an existing node",
					);
					const tree3 = TreeAlpha.create<UnsafeUnknownSchema>(
						testCase.schema,
						testCase.root(),
					);
					expectTreesEqual(tree1, tree3);
				});
			}
		});
	});

	describe("concise", () => {
		describe("importConcise", () => {
			it("undefined", () => {
				// Valid
				assert.equal(TreeBeta.importConcise(schema.optional([]), undefined), undefined);
				// Undefined where not allowed
				assert.throws(
					() => TreeBeta.importConcise(schema.required([]), undefined),
					validateUsageError(/Got undefined for non-optional field/),
				);
				// Undefined required, not provided
				assert.throws(
					() => TreeBeta.importConcise(schema.optional([]), 1),
					validateUsageError(/incompatible with all of the types allowed/),
				);
			});

			it("union", () => {
				// Valid
				assert.equal(TreeBeta.importConcise([schema.null, schema.number], null), null);
				// invalid
				assert.throws(
					() => TreeBeta.importConcise([schema.null, schema.number], "x"),
					validateUsageError(/The provided data is incompatible/),
				);
			});

			it("object", () => {
				class A extends schema.object("A", { x: schema.number }) {}
				const a = TreeBeta.importConcise(A, { x: 1 });
				expectTreesEqual(a, new A({ x: 1 }));
			});

			it("unsupported number", () => {
				assert.throws(
					() => TreeBeta.importConcise(schema.number, Number.NaN),
					validateUsageError(/Received unsupported numeric value: NaN./),
				);
			});

			it("unsupported number normalized", () => {
				assert.deepEqual(
					TreeBeta.importConcise([schema.number, schema.null], Number.NaN),
					null,
				);
			});

			it("unsupported number as null", () => {
				assert.throws(
					() => TreeBeta.importConcise(schema.null, Number.NaN),
					validateUsageError(
						/The provided data is incompatible with all of the types allowed by the schema/,
					),
				);
			});

			it("unsupported number field", () => {
				class A extends schema.object("A", { x: schema.number }) {}
				const content = { x: Number.NaN };
				assert.throws(
					() => TreeBeta.importConcise(A, content),
					validateUsageError(/Received unsupported numeric value: NaN./),
				);
			});

			it("unsupported number field normalized", () => {
				class A extends schema.object("A", { x: [schema.number, schema.null] }) {}
				const content = { x: Number.NaN };
				TreeAlpha.tagContentSchema(A, content);
				const a = TreeBeta.importConcise(A, content);
				expectTreesEqual(a, new A({ x: null }));
			});

			it("out of schema", () => {
				class A extends schema.object("A", { x: [() => B] }) {}
				class B extends schema.object("B", { x: schema.number }) {}
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const content = { x: TreeAlpha.tagContentSchema(B, {} as any) };
				TreeAlpha.tagContentSchema(A, content);
				assert.throws(
					() => TreeBeta.importConcise(A, content),
					validateUsageError(
						/The provided data is incompatible with all of the types allowed by the schema/,
					),
				);
			});

			it("unsupported number field tagged", () => {
				class A extends schema.object("A", { x: schema.number }) {}
				const content = { x: Number.NaN };
				TreeAlpha.tagContentSchema(A, content);
				assert.throws(
					() => TreeBeta.importConcise(A, content),
					validateUsageError(/Received unsupported numeric value: NaN./),
				);
			});

			it("missing field, tagged", () => {
				class A extends schema.object("A", { x: [() => B] }) {}
				class B extends schema.object("B", {}) {}
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const content = TreeAlpha.tagContentSchema(A, {} as any);
				assert.throws(
					() => TreeBeta.importConcise(A, content),
					validateUsageError(
						/The provided data is incompatible with all of the types allowed by the schema/,
					),
				);
			});

			it("does not use type other than tagged", () => {
				class A extends schema.object("A", { x: [() => B] }) {}
				class B extends schema.object("B", {}) {}
				const content = {};
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				TreeAlpha.tagContentSchema(A, content as any);
				assert.throws(
					() => TreeBeta.importConcise([A, B], content),
					validateUsageError(
						/The provided data is incompatible with all of the types allowed by the schema/,
					),
				);
			});

			// These tests don't really belong here, but they are mostly ensuring that the same validation that importConcise does (checked above) also happens in constructors.
			it("constructors", () => {
				class A extends schema.object("A", { x: [() => B] }) {}
				class B extends schema.object("B", {}) {}
				class C extends schema.object("C", {}) {}

				assert.throws(
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					() => new A({} as any),
					validateUsageError(
						/The provided data is incompatible with all of the types allowed by the schema/,
					),
				);

				assert.throws(
					() => new B(TreeAlpha.tagContentSchema(C, {})),
					validateUsageError(
						/The provided data is incompatible with all of the types allowed by the schema/,
					),
				);

				const content2 = { x: new C({}) as TreeNode as B };
				TreeAlpha.tagContentSchema(A, content2);
				assert.throws(() => new A(content2), validateUsageError(/Expected insertable for/));
			});
		});

		describe("roundtrip", () => {
			for (const testCase of testDocuments) {
				it(testCase.name, () => {
					const view = testDocumentIndependentView(testCase);
					const exported = TreeBeta.exportConcise(view.root);
					if (testCase.ambiguous) {
						assert.throws(
							() => TreeAlpha.importConcise<UnsafeUnknownSchema>(testCase.schema, exported),
							validateUsageError(/compatible with more than one type/),
						);
					} else {
						const imported = TreeAlpha.importConcise<UnsafeUnknownSchema>(
							testCase.schema,
							exported,
						);
						if (!testCase.hasUnknownOptionalFields) {
							expectTreesEqual(view.root, imported);
						}
						const exported2 = TreeBeta.exportConcise(imported);
						assert.deepEqual(exported, exported2);
					}
				});
			}
		});

		describe("export-stored", () => {
			for (const testCase of testDocuments) {
				it(testCase.name, () => {
					const view = testDocumentIndependentView(testCase);
					const exported = TreeBeta.exportConcise(view.root, {
						keys: KeyEncodingOptions.allStoredKeys,
					});
					// We have nothing that imports concise trees with stored keys, so no validation here.

					// Test exporting unhydrated nodes.
					// For nodes with unknown optional fields and thus are picky about the context, this can catch issues with the context.
					const clone = TreeBeta.clone(view.root);
					const exportedClone = TreeBeta.exportConcise(clone, {
						keys: KeyEncodingOptions.allStoredKeys,
					});

					assert.deepEqual(exported, exportedClone);

					const exportedKnown = TreeBeta.exportConcise(view.root, {
						keys: KeyEncodingOptions.knownStoredKeys,
					});
					const exportedCloneKnown = TreeBeta.exportConcise(clone, {
						keys: KeyEncodingOptions.knownStoredKeys,
					});

					assert.deepEqual(exportedKnown, exportedCloneKnown);

					if (testCase.hasUnknownOptionalFields) {
						assert.notDeepEqual(exported, exportedKnown);
					} else {
						assert.deepEqual(exported, exportedKnown);
					}
				});
			}
		});

		it("export-undefined", () => {
			assert.equal(TreeBeta.exportConcise(undefined), undefined);
		});
	});

	describe("verbose", () => {
		describe("importVerbose", () => {
			it("unknown schema: leaf", () => {
				// Input using schema not included in the context
				assert.throws(
					() => TreeAlpha.importVerbose(SchemaFactory.number, "x"),
					validateUsageError(
						/type "com.fluidframework.leaf.string" which is not defined in this context/,
					),
				);
			});

			it("unknown schema: non-leaf", () => {
				const factory = new SchemaFactory("Test");
				class A extends factory.object("A", {}) {}
				class B extends factory.object("B", {}) {}
				// Input using schema not included in the context
				assert.throws(
					() => TreeAlpha.importVerbose(A, { type: B.identifier, fields: {} }),
					validateUsageError(/type "Test.B" which is not defined/),
				);
			});

			it("invalid with known schema", () => {
				const factory = new SchemaFactory("Test");
				class A extends factory.object("A", { a: SchemaFactory.string }) {}
				assert.throws(
					() => TreeAlpha.importVerbose(A, { type: A.identifier, fields: { wrong: "x" } }),
					validateUsageError(
						`Failed to parse VerboseTree due to unexpected key "wrong" on type "Test.A".`,
					),
				);
			});

			it("missing field with default", () => {
				const factory = new SchemaFactory("Test");
				class A extends factory.object("A", { a: factory.identifier }) {}
				assert.throws(
					() => TreeAlpha.importVerbose(A, { type: A.identifier, fields: {} }),
					validateUsageError(/A required field is missing its child/),
				);
			});

			it("undefined", () => {
				// Valid
				assert.equal(TreeAlpha.importVerbose(schema.optional([]), undefined), undefined);
				// Undefined where not allowed
				assert.throws(
					() => TreeAlpha.importVerbose(schema.required([]), undefined),
					validateUsageError(/non-optional/),
				);
				// Undefined required, not provided
				assert.throws(
					() => TreeAlpha.importVerbose(schema.optional([]), 1),
					validateUsageError(/Failed to parse tree/),
				);
			});

			it("union", () => {
				// Valid
				assert.equal(TreeAlpha.importVerbose([schema.null, schema.number], null), null);
				// invalid
				assert.throws(
					() => TreeAlpha.importVerbose([schema.null, schema.number], "x"),
					validateUsageError(/Failed to parse tree/),
				);
			});

			it("object", () => {
				const A = schema.object("A", { x: schema.number });
				const a = TreeAlpha.importVerbose(A, { type: A.identifier, fields: { x: 1 } });
				assert.deepEqual(a, { x: 1 });
			});

			it("errors on unknown disallowed fields", () => {
				const exported: VerboseTree = {
					type: Point.identifier,
					fields: { x: 1 },
				};

				assert.throws(
					() =>
						TreeAlpha.importVerbose(Point, exported, {
							keys: KeyEncodingOptions.knownStoredKeys,
						}),
					validateUsageError('Field "x" is not defined in the schema "com.example.Point".'),
				);
				assert.throws(
					() => TreeAlpha.importVerbose(Point, exported),
					validateUsageError(
						// TODO: Better error message: error should mention that unknown optional fields are not allowed in this context.
						'Failed to parse VerboseTree due to unexpected key "x" on type "com.example.Point".',
					),
				);
			});

			it("unknown optional fields with view", () => {
				const view = testDocumentIndependentView(hasUnknownOptionalFieldsDocument);
				const exported = TreeAlpha.exportVerbose(view.root as AllowsUnknownOptionalFields, {
					keys: KeyEncodingOptions.allStoredKeys,
				});

				const imported = TreeAlpha.importVerbose(AllowsUnknownOptionalFields, exported, {
					keys: KeyEncodingOptions.allStoredKeys,
					view,
				});

				// A document whose stored schema does not allow the unknown optional fields rejects the import.
				const otherView = independentView(
					new TreeViewConfiguration({ schema: AllowsUnknownOptionalFields }),
				);
				otherView.initialize(new AllowsUnknownOptionalFields({}));
				assert.throws(
					() => {
						otherView.root = imported;
					},
					validateUsageError(/Tree does not conform to schema/),
				);

				// The document that supplied the stored schema accepts the import.
				view.root = imported;
				assert.deepEqual(
					TreeAlpha.exportVerbose(view.root as AllowsUnknownOptionalFields, {
						keys: KeyEncodingOptions.allStoredKeys,
					}),
					exported,
				);
			});

			it("errors on a missing view, a view without allStoredKeys, or a view that does not match the schema", () => {
				class OptionalField extends schema.object("A", {
					a: schema.optional(schema.string),
				}) {}
				const otherFactory = new SchemaFactoryAlpha("com.example");
				class RequiredField extends otherFactory.object("A", { a: otherFactory.string }) {}
				const data: VerboseTree = { type: OptionalField.identifier, fields: {} };

				assert.throws(
					() =>
						// @ts-expect-error allStoredKeys requires a view.
						TreeAlpha.importVerbose(OptionalField, data, {
							keys: KeyEncodingOptions.allStoredKeys,
						}),
					validateAssertionError(/requires a view/),
				);

				const tree = createIndependentTreeAlpha();
				const view = asAlpha(
					tree.viewWith(new TreeViewConfiguration({ schema: OptionalField })),
				);
				view.initialize(new OptionalField({}));
				assert.throws(
					() =>
						TreeAlpha.importVerbose(RequiredField, data, {
							keys: KeyEncodingOptions.allStoredKeys,
							view,
						}),
					validateUsageError(
						/is not the same object as the schema with this identifier in the view/,
					),
				);
				assert.throws(
					() =>
						TreeAlpha.importVerbose(OptionalField, data, {
							keys: KeyEncodingOptions.knownStoredKeys,
							// @ts-expect-error A view is allowed only with allStoredKeys.
							view,
						}),
					validateAssertionError(/only when importing with `allStoredKeys`/),
				);
				view.dispose();

				const incompatibleView = asAlpha(
					tree.viewWith(new TreeViewConfiguration({ schema: RequiredField })),
				);
				assert(!incompatibleView.compatibility.canView);
				assert.throws(
					() =>
						TreeAlpha.importVerbose(RequiredField, data, {
							keys: KeyEncodingOptions.allStoredKeys,
							view: incompatibleView,
						}),
					validateUsageError(/cannot view its document/),
				);
			});
		});

		describe("exportVerbose", () => {
			it("unknown optional fields", () => {
				const sf1 = new SchemaFactoryAlpha("com.example");
				class PointUnknown extends sf1.objectAlpha(
					"Point",
					{},
					{ allowUnknownOptionalFields: true },
				) {}

				// Similar pattern to what TreeBeta.clone uses.

				// Context that doesn't know about the unknown field's type
				const dummyContextLimited = getUnhydratedContext(PointUnknown);

				// Context that does know about the unknown field's type
				const dummyContextFull = getUnhydratedContext([PointUnknown, SchemaFactory.number]);

				// Use limited context for view part and full context for flex-tree parts, so that unknown optional fields are unknown in the view schema, but allowed in the flex tree.
				const flexContext = new UnhydratedContext(
					defaultSchemaPolicy,
					dummyContextFull.flexContext.schema.nodeSchema,
				);
				const context: Context = new Context(flexContext, dummyContextLimited.schema);

				// Construct an A node from a flex node which has an extra unknown optional field.
				const field = createField(flexContext, FieldKinds.optional.identifier, brand("x"), [
					unhydratedFlexTreeFromInsertable(1, SchemaFactory.number),
				]);

				const flex = new UnhydratedGeneralNode(
					{ type: brand(PointUnknown.identifier) },
					new Map([[brand("x"), field]]),
					context,
				);
				const node = createTreeNodeFromInner(flex);

				assert.deepEqual(
					TreeAlpha.exportVerbose(node, { keys: KeyEncodingOptions.allStoredKeys }),
					{
						type: PointUnknown.identifier,
						fields: { x: 1 },
					},
				);

				assert.deepEqual(
					TreeAlpha.exportVerbose(node, { keys: KeyEncodingOptions.knownStoredKeys }),
					{
						type: PointUnknown.identifier,
						fields: {},
					},
				);

				assert.deepEqual(
					TreeAlpha.exportVerbose(node, { keys: KeyEncodingOptions.usePropertyKeys }),
					{
						type: PointUnknown.identifier,
						fields: {},
					},
				);
			});

			describe("test-documents", () => {
				for (const testCase of testDocuments) {
					it(testCase.name, () => {
						const view = testDocumentIndependentView(testCase);
						const exported =
							view.root === undefined
								? undefined
								: TreeAlpha.exportVerbose(view.root, {
										keys: KeyEncodingOptions.allStoredKeys,
									});
						const fromView = view.checkout.exportVerbose();

						assert.deepEqual(exported, fromView);

						const jsonable = jsonableTreeFromFieldCursor(
							fieldCursorFromVerbose(exported === undefined ? [] : [exported], {}),
						);
						assert.deepEqual(testCase.treeFactory(testIdCompressor), jsonable);
					});
				}
			});
		});

		describe("roundtrip", () => {
			// These tests don't include any unknown optional fields: see the "test-documents" for those.
			// These tests are mostly redundant with the large set of tests in the "test-documents",
			// but these are simpler and have less dependencies.
			describe("unhydrated test-trees", () => {
				for (const testCase of testSimpleTrees) {
					if (testCase.root() !== undefined) {
						it(testCase.name, () => {
							const tree = TreeAlpha.create<UnsafeUnknownSchema>(
								testCase.schema,
								testCase.root(),
							);
							assert(tree !== undefined);

							const exported = TreeAlpha.exportVerbose(tree);
							const imported = TreeAlpha.importVerbose(testCase.schema, exported);
							expectTreesEqual(tree, imported);

							const exportedStored = TreeAlpha.exportVerbose(tree, {
								keys: KeyEncodingOptions.knownStoredKeys,
							});
							const importedStored = TreeAlpha.importVerbose(testCase.schema, exportedStored, {
								keys: KeyEncodingOptions.knownStoredKeys,
							});
							expectTreesEqual(tree, importedStored);
							expectTreesEqual(imported, importedStored);
						});
					}
				}
			});

			describe("test-documents", () => {
				for (const testKind of ["hydrated", "unhydrated"] as const) {
					describe(testKind, () => {
						for (const testCase of testDocuments) {
							it(testCase.name, () => {
								const view = testDocumentIndependentView(testCase);
								const root = testKind === "hydrated" ? view.root : TreeBeta.clone(view.root);
								expectTreesEqual(view.root, root);
								if (root !== undefined) {
									// Stored keys
									{
										const exported = TreeAlpha.exportVerbose(root, {
											keys: KeyEncodingOptions.allStoredKeys,
										});
										if (testCase.hasUnknownOptionalFields) {
											// is not defined in the schema
											assert.throws(
												() =>
													TreeAlpha.importVerbose(view.schema, exported, {
														keys: KeyEncodingOptions.knownStoredKeys,
													}),
												validateUsageError(/is not defined in the schema/),
											);
										} else {
											const imported = TreeAlpha.importVerbose(view.schema, exported, {
												keys: KeyEncodingOptions.knownStoredKeys,
											});
											expectTreesEqual(root, imported);
										}

										const importedWithView = TreeAlpha.importVerbose(view.schema, exported, {
											keys: KeyEncodingOptions.allStoredKeys,
											view,
										});
										expectTreesEqual(root, importedWithView);

										const exportedKnown = TreeAlpha.exportVerbose(root, {
											keys: KeyEncodingOptions.knownStoredKeys,
										});
										const importedKnown = TreeAlpha.importVerbose(view.schema, exportedKnown, {
											keys: KeyEncodingOptions.knownStoredKeys,
										});
										if (!testCase.hasUnknownOptionalFields) {
											expectTreesEqual(root, importedKnown);
										}
									}

									// property keys
									{
										const exported = TreeAlpha.exportVerbose(root);
										const imported = TreeAlpha.importVerbose(view.schema, exported);
										if (!testCase.hasUnknownOptionalFields) {
											expectTreesEqual(root, imported);
										}
										assert(imported !== undefined);
										const reexported = TreeAlpha.exportVerbose(imported);
										assert.deepEqual(exported, reexported);
									}
								}
							});
						}
					});
				}
			});

			describe("with misaligned view and stored schema", () => {
				it("does not preserve additional optional fields", () => {
					// (because stored keys are not being used, see analogous test in roundtrip-stored)
					const sf1 = new SchemaFactoryAlpha("com.example");
					class Point2D extends sf1.objectAlpha(
						"Point",
						{
							x: sf1.number,
							y: sf1.number,
						},
						{ allowUnknownOptionalFields: true },
					) {}
					class Point3D extends sf1.objectAlpha("Point", {
						x: sf1.number,
						y: sf1.number,
						z: sf1.optional(sf1.number),
					}) {}

					const testTree = new Point3D({ x: 1, y: 2, z: 3 });
					const exported = TreeAlpha.exportVerbose(testTree);

					// TODO:AB#26720 The error here should be more clear:
					// perhaps reference allowUnknownOptionalFields and stored keys specifically.
					assert.throws(
						() => TreeAlpha.importVerbose(Point2D, exported),

						validateUsageError(
							`Failed to parse VerboseTree due to unexpected key "z" on type "com.example.Point".`,
						),
					);
				});
			});
		});

		describe("filter", () => {
			it("filters known fields", () => {
				class FilterChild extends schema.object("FilterChild", {
					a: schema.number,
					b: schema.number,
				}) {}
				class FilterList extends schema.array("FilterList", FilterChild) {}
				class FilterParent extends schema.object("FilterParent", {
					keep: schema.string,
					child: FilterChild,
					list: FilterList,
				}) {}
				const root = hydrate(FilterParent, {
					keep: "a",
					child: { a: 1, b: 2 },
					list: [{ a: 3, b: 4 }],
				});
				const filter: TreeFieldFilter = (parentSchemaIdentifier, storedKey) => {
					switch (storedKey) {
						// Use this filter for the fields of the nodes in these fields.
						case "child":
						case "list": {
							return filter;
						}
						// The field of an array node: include all elements, with all of their content.
						case "": {
							return parentSchemaIdentifier === FilterList.identifier;
						}
						// Read `root` while the export is in the fields of other nodes.
						default: {
							return storedKey === root.keep;
						}
					}
				};
				assert.deepEqual(exportVerboseFiltered(root, {}, filter), {
					type: FilterParent.identifier,
					fields: {
						child: { type: FilterChild.identifier, fields: { a: 1 } },
						list: {
							type: FilterList.identifier,
							fields: [{ type: FilterChild.identifier, fields: { a: 3, b: 4 } }],
						},
					},
				});
				// An omitted array field gives an empty array of elements.
				assert.deepEqual(
					exportVerboseFiltered(root.list, {}, () => false),
					{
						type: FilterList.identifier,
						fields: [],
					},
				);
			});

			it("filters unknown optional fields", () => {
				const view = testDocumentIndependentView(hasUnknownOptionalFieldsDocument);
				const root = view.root as AllowsUnknownOptionalFields;
				const unknownFields = view.unknownFieldSchemas?.get(AllowsUnknownOptionalFields);

				// Include one unknown optional field, with all of its content.
				const includeRecursive: TreeFieldFilter = (parentSchemaIdentifier, storedKey) =>
					storedKey === "recursive";
				assert.deepEqual(
					exportVerboseFiltered(
						root,
						{ keys: KeyEncodingOptions.allStoredKeys },
						includeRecursive,
					),
					{
						type: AllowsUnknownOptionalFields.identifier,
						fields: {
							recursive: {
								type: AllowsUnknownOptionalFields.identifier,
								fields: { leaf: "nested leaf" },
							},
						},
					},
				);

				// Include each unknown optional field, but not the fields of the node in it.
				// The value of a leaf node is always included.
				const omitContent: TreeFieldFilter = (parentSchemaIdentifier, storedKey) =>
					unknownFields?.has(storedKey) === true ? () => false : false;
				assert.deepEqual(
					exportVerboseFiltered(root, { keys: KeyEncodingOptions.allStoredKeys }, omitContent),
					{
						type: AllowsUnknownOptionalFields.identifier,
						fields: {
							recursive: { type: AllowsUnknownOptionalFields.identifier, fields: {} },
							minimal: { type: Minimal.identifier, fields: {} },
							hasMinimalValueField: { type: HasMinimalValueField.identifier, fields: {} },
							leaf: "leaf",
						},
					},
				);
			});
		});
	});

	describe("compressed", () => {
		describe("roundtrip", () => {
			for (const testCase of testSimpleTrees) {
				if (testCase.root() !== undefined) {
					it(testCase.name, () => {
						const tree = TreeAlpha.create<UnsafeUnknownSchema>(
							testCase.schema,
							testCase.root(),
						);
						assert(tree !== undefined);
						const exported = TreeAlpha.exportCompressed(tree, {
							minVersionForCollab: FluidClientVersion.v2_0,
						});
						const imported = TreeAlpha.importCompressed(testCase.schema, exported, {
							jsonValidator: ajvValidator,
						});
						expectTreesEqual(tree, imported);
					});
				}
			}
		});
	});

	describe("tagContentSchema", () => {
		const sf = new SchemaFactory("test");
		class Son extends sf.object("Son", { value: sf.number }) {}
		class Daughter extends sf.object("Daughter", { value: sf.number }) {}
		class Parent extends sf.object("Parent", {
			child: sf.optional([Son, Daughter]),
		}) {}
		it("returns the same value that was passed in", () => {
			const child = { value: 3 };
			const son = TreeAlpha.tagContentSchema(Son, child);
			assert.equal(son, child);
		});

		it("allows leaf types", () => {
			const nullValue = null;
			assert.equal(TreeAlpha.tagContentSchema(schema.null, nullValue), nullValue);
			const booleanValue = true;
			assert.equal(TreeAlpha.tagContentSchema(schema.boolean, booleanValue), booleanValue);
			const numberValue = 3;
			assert.equal(TreeAlpha.tagContentSchema(schema.number, numberValue), numberValue);
			const stringValue = "hello";
			assert.equal(TreeAlpha.tagContentSchema(schema.string, stringValue), stringValue);
			const handleValue = new MockHandle("test");
			assert.equal(TreeAlpha.tagContentSchema(schema.handle, handleValue), handleValue);
		});

		it("tags an object that is otherwise ambiguous", () => {
			const child = { value: 3 };
			// `child` could be either a Son or a Daughter, so we can't disambiguate.
			assert.throws(
				() => {
					hydrate(Parent, { child });
				},
				validateUsageError(/compatible with more than one type/),
			);
			// If we explicitly tag it as a Daughter, it is thereafter interpreted as such.
			const daughter = TreeAlpha.tagContentSchema(Daughter, child);
			const parent = hydrate(Parent, { child: daughter });
			assert(Tree.is(parent.child, Daughter));
		});

		it("tags an array that is otherwise ambiguous", () => {
			class Sons extends sf.array("Sons", Son) {}
			class Daughters extends sf.array("Daughters", Daughter) {}
			class ArrayParent extends sf.object("Parent", {
				children: sf.optional([Sons, Daughters]),
			}) {}
			const children = [{ value: 3 }, { value: 4 }];
			assert.throws(
				() => {
					hydrate(ArrayParent, { children });
				},
				validateUsageError(/compatible with more than one type/),
			);
			const daughters = TreeAlpha.tagContentSchema(Daughters, children);
			const parent = hydrate(ArrayParent, { children: daughters });
			assert(Tree.is(parent.children, Daughters));
		});

		it("tags a map that is otherwise ambiguous", () => {
			class SonMap extends sf.map("SonMap", Son) {}
			class DaughterMap extends sf.map("DaughterMap", Daughter) {}
			class MapParent extends sf.object("Parent", {
				children: sf.optional([SonMap, DaughterMap]),
			}) {}

			const children = {
				a: { value: 3 },
				b: { value: 4 },
			};
			assert.throws(
				() => {
					hydrate(MapParent, { children });
				},
				validateUsageError(/compatible with more than one type/),
			);
			const daughterMap = TreeAlpha.tagContentSchema(DaughterMap, children);
			const parent = hydrate(MapParent, { children: daughterMap });
			assert(Tree.is(parent.children, DaughterMap));
		});

		it("can re-tag an object that has already been tagged", () => {
			const child = { value: 3 };
			const daughter = TreeAlpha.tagContentSchema(Daughter, child);
			const son = TreeAlpha.tagContentSchema(Son, daughter);
			const parent = hydrate(Parent, { child: son });
			assert(Tree.is(parent.child, Son));
		});

		it("does not allow content to be interpreted as other types", () => {
			const child = { value: 3 };
			hydrate(Son, child);
			const daughter = TreeAlpha.tagContentSchema(Daughter, child);
			assert.throws(
				() => hydrate(Son, daughter),
				validateUsageError(/incompatible with all of the types/),
			);
		});

		it("can be used to disambiguate deep trees", () => {
			class Father extends sf.object("Father", {
				child: sf.optional([Son, Daughter]),
			}) {}
			class Mother extends sf.object("Mother", {
				child: sf.optional([Son, Daughter]),
			}) {}
			class GrandParent extends sf.object("GrandParent", {
				parent: sf.optional([Father, Mother]),
			}) {}
			// Ambiguous parent and child
			assert.throws(() => {
				hydrate(GrandParent, {
					parent: {
						child: { value: 3 },
					},
				});
			});
			// Tagged parent, but ambiguous child
			assert.throws(() => {
				hydrate(GrandParent, {
					parent: {
						child: TreeAlpha.tagContentSchema(Son, { value: 3 }),
					},
				});
			});
			// Ambiguous parent, but tagged child
			assert.throws(() => {
				hydrate(GrandParent, {
					parent: TreeAlpha.tagContentSchema(Father, {
						child: { value: 3 },
					}),
				});
			});
			// Both parent and child tagged
			const grandParent = hydrate(GrandParent, {
				parent: TreeAlpha.tagContentSchema(Father, {
					child: TreeAlpha.tagContentSchema(Son, { value: 3 }),
				}),
			});
			assert.ok(Tree.is(grandParent.parent, Father));
			assert.ok(Tree.is(grandParent.parent?.child, Son));
		});
	});

	describe("context", () => {
		const sf = new SchemaFactory(undefined);
		class Obj extends sf.object("Test", { n: sf.number }) {}

		it("for hydrated nodes is the view", () => {
			const obj = hydrate(Obj, { n: 3 });
			const context = TreeAlpha.context(obj);
			assert(context.isView());
			// Compile check: `isView()` should downcast the context to a view
			context.hasRootSchema(Obj); // This is a method on views but not on context
		});

		it("for unhydrated nodes is not a view", () => {
			const obj = new Obj({ n: 3 });
			const context = TreeAlpha.context(obj);
			assert.ok(!context.isView());
		});

		it("has synchronous transaction APIs for both hydrated and unhydrated nodes", () => {
			const hydratedObj = hydrate(Obj, { n: 3 });
			const unhydratedObj = new Obj({ n: 3 });
			for (const obj of [hydratedObj, unhydratedObj]) {
				const context = TreeAlpha.context(obj);
				context.runTransaction(() => {
					obj.n = 4;
				}); // Transaction with no return value
				const value = context.runTransaction(() => ({ value: obj.n })); // Transaction with return value
				assert.ok(value.success);
				assert.equal(obj.n, value.value);
			}
		});

		it("has async transaction APIs for both hydrated and unhydrated nodes", async () => {
			const hydratedObj = hydrate(Obj, { n: 3 });
			const unhydratedObj = new Obj({ n: 3 });
			for (const obj of [hydratedObj, unhydratedObj]) {
				const context = TreeAlpha.context(obj);
				await context.runTransactionAsync(async () => {
					obj.n = 4; // Transaction with no return value
				});
				const value = await context.runTransactionAsync(async () => ({ value: obj.n })); // Transaction with return value
				assert.ok(value.success);
				assert.equal(obj.n, value.value);
			}
		});

		it("can successfully run transactions with constraints", () => {
			const node = hydrate(Obj, { n: 3 });
			const context = TreeAlpha.context(node);
			context.runTransaction(
				() => {
					node.n = 4;
				},
				{
					preconditions: [{ type: "nodeInDocument", node }],
				},
			);
			assert.equal(node.n, 4);
		});

		it("throws if you start a transaction with violated constraints", () => {
			const node = new Obj({ n: 3 });
			const context = TreeAlpha.context(node);
			assert.throws(
				() =>
					context.runTransaction(() => {}, {
						// `obj` belongs to the context, but it is not "in the document"
						preconditions: [{ type: "nodeInDocument", node }],
					}),
				validateAssertionError(/Attempted to add a.*constraint/),
			);
		});

		it("rejects async transactions within existing transactions", async () => {
			const node = new Obj({ n: 3 });
			const context = TreeAlpha.context(node);

			let transactionPromise: Promise<TransactionVoidResult> | undefined;
			const expectedError = validateUsageError(
				/An asynchronous transaction cannot be started while another transaction is already in progress/,
			);

			// Synchronous -> Asynchronous
			context.runTransaction(() => {
				transactionPromise = context.runTransactionAsync(async () => {});
			});

			await assert.rejects(
				transactionPromise ?? assert.fail("Expected transactionPromise to be assigned"),
				expectedError,
			);

			// Asynchronous -> Asynchronous
			await assert.rejects(
				async () =>
					context.runTransactionAsync(async () => {
						transactionPromise = context.runTransactionAsync(async () => {});
						await transactionPromise;
					}),
				expectedError,
			);

			await assert.rejects(
				transactionPromise ?? assert.fail("Expected transactionPromise to be assigned"),
				expectedError,
			);
		});
	});
});

function checkoutWithInitialTree(
	viewConfig: TreeViewConfiguration,
	unhydratedInitialTree: InsertableField<UnsafeUnknownSchema>,
): TreeCheckout {
	const initialTree = fieldCursorFromInsertable<UnsafeUnknownSchema>(
		viewConfig.schema,
		unhydratedInitialTree,
	);
	const treeContent: TreeStoredContentStrict = {
		schema: toInitialSchema(viewConfig.schema),
		initialTree,
	};
	return checkoutWithContent(treeContent);
}

function expectTreesEqual(
	a: TreeNode | TreeLeafValue | undefined,
	b: TreeNode | TreeLeafValue | undefined,
): void {
	if (a === undefined || b === undefined) {
		assert.equal(a === undefined, b === undefined);
		return;
	}

	// Validate the same schema objects are used.
	assert.equal(Tree.schema(a), Tree.schema(b));

	// This should catch all cases, assuming exportVerbose works correctly.
	// Use stored keys so unknown optional fields can be included.
	assert.deepEqual(
		TreeAlpha.exportVerbose(a, {
			keys: KeyEncodingOptions.allStoredKeys,
		}),
		TreeAlpha.exportVerbose(b, {
			keys: KeyEncodingOptions.allStoredKeys,
		}),
	);

	// Since this uses some of the tools to compare trees that this is testing for, perform the comparison in a few ways to reduce risk of a bug making this pass when it shouldn't:
	// This case could have false negatives (two trees with ambiguous schema could export the same concise tree),
	// but should have no false positives since equal trees always have the same concise tree.
	assert.deepEqual(TreeBeta.exportConcise(a), TreeBeta.exportConcise(b));
	assert.deepEqual(TreeAlpha.exportVerbose(a), TreeAlpha.exportVerbose(b));
}
