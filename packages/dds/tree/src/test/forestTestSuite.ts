/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import {
	validateAssertionError,
	validateUsageError,
} from "@fluidframework/test-runtime-utils/internal";

import {
	CursorLocationType,
	type DeltaFieldChanges,
	type DeltaFieldMap,
	type DeltaMark,
	type DeltaRoot,
	type DeltaVisitor,
	type DetachedField,
	EmptyKey,
	type FieldKey,
	type FieldUpPath,
	type ForestRootId,
	type IEditableForest,
	type ITreeCursor,
	type ITreeSubscriptionCursor,
	ITreeSubscriptionCursorState,
	type JsonableTree,
	TreeNavigationResult,
	TreeStoredSchemaRepository,
	type TreeStoredSchemaSubscription,
	type UpPath,
	clonePath,
	combineVisitors,
	createAnnouncedVisitor,
	detachedFieldAsKey,
	expandDetachedFieldRanges,
	makeDetachedFieldIndex,
	mapCursorField,
	moveToDetachedField,
	rootFieldKey,
	visitDelta,
} from "../core/index.js";
import {
	cursorForJsonableTreeField,
	jsonableTreeFromCursor,
} from "../feature-libraries/index.js";
import { JsonAsTree } from "../jsonDomainSchema.js";
import {
	booleanSchema,
	numberSchema,
	SchemaFactory,
	stringSchema,
	toInitialSchema,
} from "../simple-tree/index.js";
import { type JsonCompatible, brand } from "../util/index.js";

import { testGeneralPurposeTreeCursor, testTreeSchema } from "./cursorTestSuite.js";
import { initializeForest } from "./feature-libraries/index.js";
import { cursorToJsonObject, fieldJsonCursor, singleJsonCursor } from "./json/index.js";
import { jsonSequenceRootSchema } from "./sequenceRootUtils.js";
import {
	applyTestDelta,
	chunkFromJsonableTrees,
	chunkFromJsonTrees,
	expectEqualFieldPaths,
	expectEqualPaths,
} from "./utils.js";

/**
 * Configuration for the forest test suite.
 */
export interface ForestTestConfiguration {
	factory: (schema: TreeStoredSchemaSubscription) => IEditableForest;

	/**
	 * If true, skip the tests that ensure errors are thrown when applying deltas without clearing cursors.
	 *
	 * @remarks Errors from current cursors during edits are not required by the Forest API specification,
	 * but are nice for debugging.
	 * Performance oriented forest implementations may opt out of this check.
	 * Applications wanting help debugging invalid forest API use should use cursors that include this check.
	 */
	skipCursorErrorCheck?: true;
}

const buildId = { minor: 42 };
const buildId2 = { minor: 442 };
const detachId = { minor: 43 };

const optionalArraySchema = toInitialSchema(SchemaFactory.optional(JsonAsTree.Array));

/** Test handle for checking a forest cursor and its fork against the field or node they started on. */
interface RetainedCursor {
	/**
	 * Compares the cursor passed to `retainCursor` and the fork it creates with a fresh cursor at the saved anchor after the edit.
	 * For example, if the anchor tracks `20` in `[10, 20, 30]`, removing `10` means both cursors should find `20` at index 0.
	 * If the node was destroyed, pass `TreeNavigationResult.NotFound` to check that the anchor no longer resolves and both cursors are cleared.
	 */
	check(expectedLocation?: TreeNavigationResult): void;
	/** Unsubscribe from forest events, free both cursors, and forget the anchor. */
	dispose(): void;
}

/**
 * Takes ownership of a positioned forest cursor and saves an anchor for its current field or node.
 * The helper clears the cursor and its fork on `beforeChange`, as a forest reader would.
 * A check restores only cleared cursors from the anchor; restoring a cursor still marked current would hide a missed notification.
 * @returns A handle the caller must dispose after the last check.
 */
function retainCursor(
	forest: IEditableForest,
	cursor: ITreeSubscriptionCursor,
): RetainedCursor {
	const target =
		cursor.mode === CursorLocationType.Fields
			? { mode: CursorLocationType.Fields as const, anchor: cursor.buildFieldAnchor() }
			: { mode: CursorLocationType.Nodes as const, anchor: cursor.buildAnchor() };
	const cursors = [cursor, cursor.fork()];
	const unsubscribe = forest.events.on("beforeChange", () => {
		for (const retained of cursors) {
			if (retained.state === ITreeSubscriptionCursorState.Current) {
				retained.clear();
			}
		}
	});
	const reposition = (reader: ITreeSubscriptionCursor): TreeNavigationResult =>
		target.mode === CursorLocationType.Fields
			? forest.tryMoveCursorToField(target.anchor, reader)
			: forest.tryMoveCursorToNode(target.anchor, reader);

	return {
		check(expectedLocation = TreeNavigationResult.Ok): void {
			const fresh = forest.allocateCursor();
			try {
				assert.equal(reposition(fresh), expectedLocation);
				for (const retained of cursors) {
					if (expectedLocation === TreeNavigationResult.NotFound) {
						assert.equal(retained.state, ITreeSubscriptionCursorState.Cleared);
						continue;
					}
					// Repositioning a current cursor would hide missed invalidations.
					if (retained.state === ITreeSubscriptionCursorState.Cleared) {
						assert.equal(reposition(retained), TreeNavigationResult.Ok);
					}
					assert.equal(retained.state, ITreeSubscriptionCursorState.Current);
					assert.equal(retained.mode, fresh.mode);
					if (fresh.mode === CursorLocationType.Fields) {
						assert.equal(retained.getFieldLength(), fresh.getFieldLength());
						expectEqualFieldPaths(retained.getFieldPath(), fresh.getFieldPath());
					} else {
						assert.equal(retained.type, fresh.type);
						assert.equal(retained.value, fresh.value);
						assert.equal(retained.fieldIndex, fresh.fieldIndex);
						expectEqualPaths(retained.getPath(), fresh.getPath());
					}
					const snapshot = retained.fork();
					try {
						assert.deepEqual(
							snapshot.mode === CursorLocationType.Fields
								? mapCursorField(snapshot, jsonableTreeFromCursor)
								: jsonableTreeFromCursor(snapshot),
							fresh.mode === CursorLocationType.Fields
								? mapCursorField(fresh, jsonableTreeFromCursor)
								: jsonableTreeFromCursor(fresh),
						);
					} finally {
						snapshot.free();
					}
				}
			} finally {
				fresh.free();
			}
		},
		dispose(): void {
			unsubscribe();
			for (const retained of cursors) {
				retained.free();
			}
			const anchor =
				target.mode === CursorLocationType.Fields ? target.anchor.parent : target.anchor;
			if (anchor !== undefined) {
				forest.forgetAnchor(anchor);
			}
		},
	};
}

/**
 * Generic forest test suite
 */
export function testForest(config: ForestTestConfiguration): void {
	const factory = config.factory;

	const nestedContent: JsonCompatible = {
		x: { foo: 2 },
		y: 1,
	};
	const xField = brand<FieldKey>("x");
	const yField = brand<FieldKey>("y");
	const fooField: FieldKey = brand("foo");

	// Use Json Cursor to insert and extract some Json data
	describe("insert and extract json", () => {
		const testCases: [string, {} | number][] = [
			["primitive", 5],
			["array", [1, 2, 3]],
			["object", { blah: "test" }],
			["nested objects", { blah: { foo: 5 }, baz: [{}, { foo: 3 }] }],
		];
		for (const [name, data] of testCases) {
			it(name, () => {
				const schemaFactory = new SchemaFactory("forest test suite");

				const rootSchema = schemaFactory.optional([JsonAsTree.Array]);
				const schema = new TreeStoredSchemaRepository(toInitialSchema(rootSchema));

				const forest = factory(schema);

				initializeForest(forest, fieldJsonCursor([data]));

				const reader = forest.allocateCursor();
				moveToDetachedField(forest, reader);

				// copy data from reader into json object and compare to data.
				const copy = mapCursorField(reader, cursorToJsonObject);
				reader.free();
				assert.deepEqual(copy, [data]);
			});
		}
	});

	it("cursor use", () => {
		const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
		initializeForest(forest, fieldJsonCursor([[1, 2]]));

		const reader = forest.allocateCursor();
		moveToDetachedField(forest, reader);
		const reader2 = reader.fork();
		// Make sure fork is initialized properly
		assert.deepEqual(reader.getFieldPath(), reader2.getFieldPath());
		assert(reader.firstNode());
		// Make sure forks can move independently
		assert.deepEqual(reader.getPath()?.parent, reader2.getFieldPath().parent);
		assert(reader2.firstNode());
		assert.deepEqual(reader.getPath(), reader2.getPath());
		reader.enterField(EmptyKey);
		reader.enterNode(1);
		assert.equal(reader.value, 2);
		// Move reader two down to the same place, but by a different route.
		reader2.enterField(EmptyKey);
		reader2.enterNode(0);
		assert.equal(reader2.value, 1);
		assert.equal(reader.value, 2);
		assert(reader2.nextNode());
		assert.equal(reader2.value, 2);
		// Test a fork with a longer path and at a node not a field.
		const reader3 = reader2.fork();
		assert.deepEqual(reader.getPath(), reader3.getPath());
		reader.free();
		reader2.free();
	});

	for (const nodeMode of [false, true]) {
		it(`copies cursor positions independently in ${nodeMode ? "node" : "field"} mode`, () => {
			const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
			initializeForest(forest, fieldJsonCursor([[1, 2]]));
			const source = forest.allocateCursor();
			const target = forest.allocateCursor();
			moveToDetachedField(forest, source);
			source.enterNode(0);
			source.enterField(EmptyKey);
			if (nodeMode) source.enterNode(1);
			for (let i = 0; i < 3; i++) {
				target.copyFrom(source);
				assert.equal(target.state, ITreeSubscriptionCursorState.Current);
				if (nodeMode) {
					assert.deepEqual(target.getPath(), source.getPath());
					assert.equal(target.value, 2);
					target.exitNode();
				} else {
					assert.deepEqual(target.getFieldPath(), source.getFieldPath());
					target.enterNode(0);
					assert.equal(target.value, 1);
				}
			}
			target.copyFrom(source);
			source.clear();
			assert.throws(() => target.copyFrom(source));
			target.copyFrom(target);
			assert.equal(
				target.mode,
				nodeMode ? CursorLocationType.Nodes : CursorLocationType.Fields,
			);
			source.free();
			assert.throws(() => target.copyFrom(source));
			target.free();
		});
	}

	it("rejects cursor copying across forests or into freed cursors", () => {
		const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
		const other = factory(new TreeStoredSchemaRepository(optionalArraySchema));
		const source = forest.allocateCursor();
		const target = forest.allocateCursor();
		const foreign = other.allocateCursor();
		moveToDetachedField(forest, source);
		moveToDetachedField(other, foreign);
		assert.throws(() => target.copyFrom(foreign));
		target.free();
		assert.throws(() => target.copyFrom(source));
		source.free();
		foreign.free();
	});

	it("isEmpty: rootFieldKey", () => {
		const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
		assert(forest.isEmpty);
		initializeForest(forest, fieldJsonCursor([[]]));
		assert(!forest.isEmpty);
	});

	it("isEmpty: other root", () => {
		const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
		assert(forest.isEmpty);

		const insert: DeltaFieldChanges = { marks: [{ count: 1, attach: { minor: 1 } }] };
		applyTestDelta(new Map([[brand("different root"), insert]]), forest, {
			build: [{ id: { minor: 1 }, trees: chunkFromJsonTrees([[]]) }],
		});
		assert(!forest.isEmpty);
	});

	it("moving a cursor to the root of an empty forest fails", () => {
		const forest = factory(new TreeStoredSchemaRepository());
		const cursor = forest.allocateCursor();
		moveToDetachedField(forest, cursor);
		assert.equal(cursor.firstNode(), false);
	});

	it("tryMoveCursorToNode", () => {
		const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));

		initializeForest(forest, fieldJsonCursor([[1, 2]]));

		const parentPath: UpPath = {
			parent: undefined,
			parentField: rootFieldKey,
			parentIndex: 0,
		};

		const childPath1: UpPath = {
			parent: parentPath,
			parentField: EmptyKey,
			parentIndex: 0,
		};

		const childPath2: UpPath = {
			parent: parentPath,
			parentField: EmptyKey,
			parentIndex: 1,
		};

		const parentAnchor = forest.anchors.track(parentPath);
		const childAnchor1 = forest.anchors.track(childPath1);
		const childAnchor2 = forest.anchors.track(childPath2);

		const cursor = forest.allocateCursor();
		assert.equal(forest.tryMoveCursorToNode(parentAnchor, cursor), TreeNavigationResult.Ok);
		assert.equal(cursor.value, undefined);
		assert.equal(forest.tryMoveCursorToNode(childAnchor1, cursor), TreeNavigationResult.Ok);
		assert.equal(cursor.value, 1);
		assert.equal(forest.tryMoveCursorToNode(childAnchor2, cursor), TreeNavigationResult.Ok);
		assert.equal(cursor.value, 2);
	});

	it("tryMoveCursorToField", () => {
		const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));

		initializeForest(forest, fieldJsonCursor([[1, 2]]));

		const parentPath: FieldUpPath = {
			parent: undefined,
			field: rootFieldKey,
		};

		const parentNodePath: UpPath = {
			parent: undefined,
			parentField: rootFieldKey,
			parentIndex: 0,
		};

		const childPath: FieldUpPath = {
			parent: parentNodePath,
			field: EmptyKey,
		};

		const parentAnchor = forest.anchors.track(parentNodePath);

		const cursor = forest.allocateCursor();
		assert.equal(
			forest.tryMoveCursorToField({ fieldKey: rootFieldKey, parent: undefined }, cursor),
			TreeNavigationResult.Ok,
		);

		expectEqualFieldPaths(cursor.getFieldPath(), parentPath);
		assert.equal(
			forest.tryMoveCursorToField({ fieldKey: EmptyKey, parent: parentAnchor }, cursor),
			TreeNavigationResult.Ok,
		);
		expectEqualFieldPaths(cursor.getFieldPath(), childPath);
	});

	describe("moveCursorToPath", () => {
		it("moves cursor to specified path.", () => {
			const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
			initializeForest(forest, fieldJsonCursor([[1, 2]]));

			const cursor = forest.allocateCursor();
			const path: UpPath = {
				parent: undefined,
				parentField: rootFieldKey,
				parentIndex: 0,
			};

			forest.moveCursorToPath(path, cursor);
			expectEqualPaths(path, cursor.getPath());
		});
	});

	it("getCursorAboveDetachedFields", () => {
		const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
		initializeForest(forest, fieldJsonCursor([[1, 2]]));

		const forestCursor = forest.allocateCursor();
		moveToDetachedField(forest, forestCursor);
		const expected = mapCursorField(forestCursor, jsonableTreeFromCursor);

		const cursor = forest.getCursorAboveDetachedFields();
		cursor.enterField(rootFieldKey);
		const actual = mapCursorField(cursor, jsonableTreeFromCursor);
		assert.deepEqual(actual, expected);
	});

	it("anchors creation and use", () => {
		const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
		initializeForest(forest, fieldJsonCursor([[1, 2]]));

		const cursor = forest.allocateCursor();
		moveToDetachedField(forest, cursor);
		assert(cursor.firstNode());
		const parentAnchor = cursor.buildAnchor();
		cursor.enterField(EmptyKey);
		cursor.enterNode(0);
		assert.equal(cursor.value, 1);
		const childAnchor1 = cursor.buildAnchor();
		assert(cursor.nextNode());
		const childAnchor2 = cursor.buildAnchor();
		cursor.exitNode();
		cursor.exitField();
		const parentAnchor2 = cursor.buildAnchor();

		const parentPath = clonePath(forest.anchors.locate(parentAnchor));
		const childPath1 = clonePath(forest.anchors.locate(childAnchor1));
		const childPath2 = clonePath(forest.anchors.locate(childAnchor2));
		const parentPath2 = clonePath(forest.anchors.locate(parentAnchor2));

		const expectedParent: UpPath = {
			parent: undefined,
			parentField: rootFieldKey,
			parentIndex: 0,
		};

		assert.deepStrictEqual(parentPath, expectedParent);
		assert.deepStrictEqual(parentPath2, expectedParent);

		const expectedChild1: UpPath = {
			parent: expectedParent,
			parentField: EmptyKey,
			parentIndex: 0,
		};

		const expectedChild2: UpPath = {
			parent: expectedParent,
			parentField: EmptyKey,
			parentIndex: 1,
		};

		assert.deepStrictEqual(childPath1, expectedChild1);
		assert.deepStrictEqual(childPath2, expectedChild2);

		assert.equal(forest.tryMoveCursorToNode(parentAnchor, cursor), TreeNavigationResult.Ok);
		assert.equal(cursor.value, undefined);
		assert.equal(forest.tryMoveCursorToNode(childAnchor1, cursor), TreeNavigationResult.Ok);
		assert.equal(cursor.value, 1);
		assert.equal(forest.tryMoveCursorToNode(childAnchor2, cursor), TreeNavigationResult.Ok);
		assert.equal(cursor.value, 2);

		// Cleanup is not required for this test (since anchor set will go out of scope here),
		// But make sure it works:
		forest.anchors.forget(parentAnchor);
		forest.anchors.forget(childAnchor1);
		forest.anchors.forget(childAnchor2);
		forest.anchors.forget(parentAnchor2);
		assert(forest.anchors.isEmpty());
	});

	it("tryMoveCursorToNode with anchor to deleted node returns NotFound", () => {
		const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));

		initializeForest(forest, fieldJsonCursor([[1, 2]]));

		const cursor = forest.allocateCursor();
		moveToDetachedField(forest, cursor);
		assert(cursor.firstNode());
		cursor.enterField(EmptyKey);
		cursor.enterNode(0);
		const firstNodeAnchor = cursor.buildAnchor();
		cursor.clear();

		const mark: DeltaMark = { count: 1, detach: detachId };
		const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [mark] }]]);
		applyTestDelta(delta, forest, { destroy: [{ id: detachId, count: 1 }] });
		applyTestDelta(delta, forest.anchors, { destroy: [{ id: detachId, count: 1 }] });

		assert.equal(
			forest.tryMoveCursorToNode(firstNodeAnchor, cursor),
			TreeNavigationResult.NotFound,
		);
	});

	it("can destroy detached fields", () => {
		const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
		const content: JsonCompatible[] = [1, 2];
		initializeForest(forest, fieldJsonCursor(content));

		const mark: DeltaMark = {
			count: 1,
			detach: detachId,
		};
		const detachedFieldIndex = makeDetachedFieldIndex();
		const delta: DeltaFieldMap = new Map<FieldKey, DeltaFieldChanges>([
			[rootFieldKey, { marks: [mark] }],
		]);
		applyTestDelta(delta, forest, { detachedFieldIndex });

		const detachedField: DetachedField = brand(
			detachedFieldIndex.toFieldKey(0 as ForestRootId),
		);
		// `1` should be under the detached field
		const reader = forest.allocateCursor();
		moveToDetachedField(forest, reader, detachedField);
		assert(reader.firstNode());
		assert.equal(reader.value, 1);
		assert.equal(reader.nextNode(), false);
		reader.clear();

		forest.acquireVisitor().destroy(detachedFieldAsKey(detachedField), { start: 0, end: 1 });

		// check the detached field no longer exists
		const detachedCursor = forest.allocateCursor();
		moveToDetachedField(forest, detachedCursor, detachedField);
		assert.equal(detachedCursor.getFieldLength(), 0);
	});

	// TODO: AB#89314: This test validates current behavior, but that behavior likely needs to change
	// to support correct handling of any changes that resurrect content previously made part of a cycle
	// (which can happen via undo/redo or from other concurrent edits).
	it("discards a disconnected cycle without losing escaped or unrelated nodes", () => {
		const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
		initializeForest(forest, fieldJsonCursor([["escaped", "stay"], "outside"]));
		const cyclePath: UpPath = {
			parent: undefined,
			parentField: rootFieldKey,
			parentIndex: 0,
		};
		const escaped = forest.anchors.track({
			parent: cyclePath,
			parentField: EmptyKey,
			parentIndex: 0,
		});
		const cycleAnchor = forest.anchors.track(cyclePath);
		const cycleChild = forest.anchors.track({
			parent: cyclePath,
			parentField: EmptyKey,
			parentIndex: 1,
		});
		const cycleNode = forest.anchors.locate(cycleAnchor);
		assert(cycleNode !== undefined);
		let destroyed = false;
		cycleNode.events.on("afterDestroy", () => {
			destroyed = true;
		});
		const outside = forest.anchors.track({
			parent: undefined,
			parentField: rootFieldKey,
			parentIndex: 1,
		});
		const cycleId = { minor: 42 };
		const escapedId = { minor: 44 };
		const unrelatedId = { minor: 45 };
		const index = makeDetachedFieldIndex();
		applyTestDelta(new Map(), forest, {
			build: [{ id: unrelatedId, trees: chunkFromJsonTrees(["detached"]) }],
			detachedFieldIndex: index,
		});
		const unrelatedLocation = index.getLocation(unrelatedId);
		const unrelatedPath: UpPath = {
			parent: undefined,
			parentField: index.toFieldKey(unrelatedLocation.root),
			parentIndex: unrelatedLocation.index,
		};
		const unrelated = forest.anchors.track(unrelatedPath);
		const delta: DeltaRoot = {
			build: [{ id: { minor: 43 }, trees: chunkFromJsonTrees(["incoming"]) }],
			fields: new Map([
				[
					rootFieldKey,
					{
						marks: [
							{
								count: 1,
								detach: cycleId,
								fields: new Map([
									[
										EmptyKey,
										{
											marks: [
												{ count: 1, detach: escapedId },
												{ count: 2, attach: cycleId },
												{ count: 1 },
											],
										},
									],
								]),
							},
							{ count: 1 },
							{ count: 1, attach: escapedId },
						],
					},
				],
			]),
		};
		const visitor = combineVisitors([
			forest.acquireVisitor(),
			forest.anchors.acquireVisitor(),
		]);
		visitDelta(delta, visitor, index, undefined);
		visitor.free();
		const readField = (field: FieldKey): JsonCompatible[] => {
			const cursor = forest.getCursorAboveDetachedFields();
			cursor.enterField(field);
			return mapCursorField(cursor, cursorToJsonObject);
		};
		assert.deepEqual(readField(rootFieldKey), ["outside", "escaped"]);
		expectEqualPaths(forest.anchors.locate(outside), {
			parent: undefined,
			parentField: rootFieldKey,
			parentIndex: 0,
		});
		expectEqualPaths(forest.anchors.locate(escaped), {
			parent: undefined,
			parentField: rootFieldKey,
			parentIndex: 1,
		});
		assert.equal(destroyed, true);
		assert.equal(forest.anchors.locate(cycleAnchor), undefined);
		assert.equal(forest.anchors.locate(cycleChild), undefined);
		const entries = [...expandDetachedFieldRanges(index.ranges())];
		assert.equal(entries.length, 1);
		assert.deepEqual(entries[0].id, unrelatedId);
		assert.deepEqual(
			readField(index.toFieldKey(entries[0].root))[entries[0].index],
			"detached",
		);
		expectEqualPaths(forest.anchors.locate(unrelated), unrelatedPath);
	});

	describe("partial detached ranges", () => {
		const source: FieldKey = brand("partialSource");
		const content: JsonCompatible[] = [{ key: [1, 2] }, "\uD83D\uDE00", "e\u0301", 42];
		const ranges = [
			{ start: 0, end: 2 },
			{ start: 1, end: 3 },
			{ start: 2, end: 4 },
		];
		const readField = (forest: IEditableForest, fieldKey: FieldKey): JsonCompatible[] => {
			const cursor = forest.allocateCursor();
			forest.tryMoveCursorToField({ fieldKey, parent: undefined }, cursor);
			const result = mapCursorField(cursor, cursorToJsonObject);
			cursor.free();
			return result;
		};
		for (const sourceRange of ranges) {
			for (const fork of [false, true]) {
				for (const action of ["attach", "destroy"] as const) {
					it(`${action} [${sourceRange.start}, ${sourceRange.end}) with nested content (fork: ${fork})`, () => {
						const schema = new TreeStoredSchemaRepository(jsonSequenceRootSchema);
						const original = factory(schema);
						initializeForest(original, fieldJsonCursor([{ x: [0] }]));
						const creator = original.acquireVisitor();
						creator.create(content.map(singleJsonCursor), source);
						creator.free();
						const forest = fork ? original.clone(schema) : original;
						const selected = content.slice(sourceRange.start, sourceRange.end);
						const remaining = [
							...content.slice(0, sourceRange.start),
							...content.slice(sourceRange.end),
						];
						const announcements: string[] = [];
						forest.registerAnnouncedVisitor(() =>
							createAnnouncedVisitor({
								beforeAttach: (field, range, destination) => {
									announcements.push("beforeAttach");
									assert.equal(field, source);
									assert.deepEqual(range, sourceRange);
									assert.equal(destination, 1);
									assert.deepEqual(readField(forest, source), content);
								},
								afterAttach: (field, range, destination) => {
									announcements.push("afterAttach");
									assert.equal(field, source);
									assert.deepEqual(range, sourceRange);
									assert.deepEqual(destination, { start: 1, end: 3 });
									assert.deepEqual(readField(forest, source), remaining);
									assert.deepEqual(readField(forest, rootFieldKey), [{ x: [0, ...selected] }]);
								},
								beforeDestroy: (field, range) => {
									announcements.push("beforeDestroy");
									assert.equal(field, source);
									assert.deepEqual(range, sourceRange);
									assert.deepEqual(readField(forest, source), content);
								},
							}),
						);
						const visitor = forest.acquireVisitor();
						if (action === "attach") {
							visitor.enterField(rootFieldKey);
							visitor.enterNode(0);
							visitor.enterField(xField);
							visitor.enterNode(0);
							visitor.enterField(EmptyKey);
							visitor.attach(source, sourceRange, 1);
							visitor.exitField(EmptyKey);
							visitor.exitNode(0);
							visitor.exitField(xField);
							visitor.exitNode(0);
							visitor.exitField(rootFieldKey);
						} else {
							visitor.destroy(source, sourceRange);
						}
						assert.deepEqual(readField(forest, source), remaining);
						visitor.free();
						assert.deepEqual(
							announcements,
							action === "attach" ? ["beforeAttach", "afterAttach"] : ["beforeDestroy"],
						);
						if (fork) {
							assert.deepEqual(readField(original, source), content);
							assert.deepEqual(readField(original, rootFieldKey), [{ x: [0] }]);
						}
					});
				}
			}
		}

		it("edits a child from a distinct source and destroys roots after ascending", () => {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			initializeForest(forest, fieldJsonCursor([{ x: 0 }, { x: 1 }, { x: 2 }]));
			const visitor = forest.acquireVisitor();
			// A detached source may have the same key as the current child field.
			visitor.create([singleJsonCursor(99)], xField);
			visitor.enterField(rootFieldKey);
			visitor.enterNode(1);
			visitor.enterField(xField);
			visitor.detach({ start: 0, end: 1 }, source, detachId, false);
			visitor.attach(xField, { start: 0, end: 1 }, 0);
			visitor.replace(source, { start: 0, end: 1 }, { start: 0, end: 1 }, xField, detachId);
			visitor.destroy(xField, { start: 0, end: 1 });
			visitor.exitField(xField);
			visitor.exitNode(1);
			visitor.destroy(rootFieldKey, { start: 0, end: 1 });
			visitor.exitField(rootFieldKey);
			visitor.free();
			assert.deepEqual(readField(forest, rootFieldKey), [{ x: 1 }, { x: 2 }]);
			assert.deepEqual(readField(forest, source), []);
			assert.deepEqual(readField(forest, xField), []);
		});
	});

	/**
	 * This suite checks that forests assert on invalid deltas.
	 *
	 * Generally asserts like this are not part of the contract we would expect from an interface implementation,
	 * but malformed deltas and corrupted forests are difficult to triage and have a high risk for persisted data corruption,
	 * so we make an exception and ensure the validation is consistent.
	 *
	 * Among other things this ensures that when swapping forest implementations to try and see if the issue is a bug in the forest,
	 * we don't get confusing signals due to missing validation.
	 */
	describe("rejects invalid deltas", () => {
		const detachedField: DetachedField = brand("invalidDeltaSource");
		const detachedKey = detachedFieldAsKey(detachedField);

		function setupForest(): IEditableForest {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			initializeForest(forest, fieldJsonCursor([0, 1, 2, 3, 4]));
			return forest;
		}

		function afterAssert(forest: IEditableForest, visitor: DeltaVisitor): void {
			// Ensure the forest has been put into a broken state due to the edit which failed during application.
			// This helps ensure that once a forest is in an invalid state, and likely out of sync with what is required/assumed,
			// it can't be read, preventing further corruption.
			// This is part of a defense in depth approach:
			// it only matters if there is a bug that resulted in a invalid delta,
			// and the higher level logic applying the delta to the forest
			// should also handle application failure and track its own broken state as needed.
			assert.throws(
				() => forest.isEmpty,
				validateUsageError(/invalid state by another error/),
			);
			assert.throws(
				() => visitor.free(),
				validateUsageError(/invalid state by another error/),
			);
		}

		for (const [name, edit] of [
			[
				"attach",
				(visitor: DeltaVisitor) => visitor.attach(rootFieldKey, { start: 0, end: 1 }, 0),
			],
			[
				"replace",
				(visitor: DeltaVisitor) =>
					visitor.replace(
						rootFieldKey,
						{ start: 0, end: 1 },
						{ start: 0, end: 1 },
						brand("outgoing"),
						detachId,
					),
			],
			[
				"destroy",
				(visitor: DeltaVisitor) => visitor.destroy(rootFieldKey, { start: 0, end: 1 }),
			],
		] as const) {
			it(`rejects ancestor-source ${name} before notifications or mutation`, () => {
				const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
				const content = [{ x: 0 }, { x: 1 }, { x: 2 }];
				initializeForest(forest, fieldJsonCursor(content));
				const notifications: string[] = [];
				forest.registerAnnouncedVisitor(() =>
					createAnnouncedVisitor({
						beforeAttach: () => notifications.push("beforeAttach"),
						beforeReplace: () => notifications.push("beforeReplace"),
						beforeDestroy: () => notifications.push("beforeDestroy"),
					}),
				);
				const visitor = forest.acquireVisitor();
				forest.events.on("beforeChange", () => notifications.push("beforeChange"));
				visitor.enterField(rootFieldKey);
				visitor.enterNode(1);
				visitor.enterField(xField);
				assert.throws(
					() => edit(visitor),
					validateAssertionError(
						"Cannot consume roots from the detached field containing an entered node",
					),
				);
				assert.deepEqual(notifications, []);
				const cursor = forest.allocateCursor();
				moveToDetachedField(forest, cursor);
				assert.deepEqual(mapCursorField(cursor, cursorToJsonObject), content);
				cursor.free();
				visitor.exitField(xField);
				visitor.exitNode(1);
				visitor.exitField(rootFieldKey);
				visitor.free();
			});
		}

		it("rejects destroying a missing detached field", () => {
			const forest = setupForest();
			const visitor = forest.acquireVisitor();

			assert.throws(
				() => visitor.destroy(detachedKey, { start: 0, end: 0 }),
				validateAssertionError("Destroyed field must exist"),
			);
			afterAssert(forest, visitor);
		});

		it("rejects creating an occupied detached field", () => {
			const forest = setupForest();
			const visitor = forest.acquireVisitor();

			assert.throws(
				() => visitor.create([singleJsonCursor(99)], rootFieldKey),
				validateAssertionError("Create destination must be a new empty field"),
			);
			afterAssert(forest, visitor);
		});

		it("rejects attaching from a missing detached field", () => {
			const forest = setupForest();
			const visitor = forest.acquireVisitor();
			visitor.enterField(rootFieldKey);

			assert.throws(
				() => visitor.attach(detachedKey, { start: 0, end: 1 }, 0),
				validateAssertionError("Attach source field must exist"),
			);
			afterAssert(forest, visitor);
		});

		it("rejects attaching beyond the source field", () => {
			const forest = setupForest();
			const visitor = forest.acquireVisitor();
			visitor.create([singleJsonCursor(98), singleJsonCursor(99)], detachedKey);
			visitor.enterField(rootFieldKey);

			assert.throws(
				() => visitor.attach(detachedKey, { start: 1, end: 3 }, 0),
				validateAssertionError(
					/(Range end must be less than or equal to length|Edit range must not exceed field length)/,
				),
			);
			afterAssert(forest, visitor);
		});

		it("rejects attaching beyond the destination field", () => {
			const forest = setupForest();
			const visitor = forest.acquireVisitor();
			visitor.create([singleJsonCursor(99)], detachedKey);
			visitor.enterField(rootFieldKey);

			assert.throws(
				() => visitor.attach(detachedKey, { start: 0, end: 1 }, 6),
				validateAssertionError("Attach destination must not exceed field length"),
			);
			afterAssert(forest, visitor);
		});

		it("rejects attaching a detached field into itself", () => {
			const forest = setupForest();
			const visitor = forest.acquireVisitor();
			visitor.enterField(rootFieldKey);

			assert.throws(
				() => visitor.attach(rootFieldKey, { start: 0, end: 5 }, 0),
				validateAssertionError("Attach source field must be different from current field"),
			);
			afterAssert(forest, visitor);
		});

		it("rejects detaching beyond the source field", () => {
			const forest = setupForest();
			const visitor = forest.acquireVisitor();
			visitor.enterField(rootFieldKey);

			assert.throws(
				() => visitor.detach({ start: 4, end: 6 }, detachedKey, detachId, false),
				validateAssertionError("Detach range must not exceed field length"),
			);
			afterAssert(forest, visitor);
		});

		it("rejects detaching into the source field", () => {
			const forest = setupForest();
			const visitor = forest.acquireVisitor();
			visitor.enterField(rootFieldKey);

			assert.throws(
				() => visitor.detach({ start: 1, end: 2 }, rootFieldKey, detachId, false),
				validateAssertionError(
					"Detach destination field must be different from current field",
				),
			);
			afterAssert(forest, visitor);
		});

		it("rejects detaching into an occupied detached field", () => {
			const forest = setupForest();
			const visitor = forest.acquireVisitor();
			visitor.create([singleJsonCursor(99)], detachedKey);
			visitor.enterField(rootFieldKey);

			assert.throws(
				() => visitor.detach({ start: 1, end: 2 }, detachedKey, detachId, false),
				validateAssertionError("Detach destination must be a new empty field"),
			);
			afterAssert(forest, visitor);
		});

		it("rejects destroying beyond the source field", () => {
			const forest = setupForest();
			const visitor = forest.acquireVisitor();
			visitor.create([singleJsonCursor(98), singleJsonCursor(99)], detachedKey);

			assert.throws(
				() => visitor.destroy(detachedKey, { start: 1, end: 3 }),
				validateAssertionError(
					/(Range end must be less than or equal to length|Edit range must not exceed field length)/,
				),
			);
			afterAssert(forest, visitor);
		});

		it("rejects replacement ranges of different lengths", () => {
			const forest = setupForest();
			const visitor = forest.acquireVisitor();
			visitor.create([singleJsonCursor(98), singleJsonCursor(99)], detachedKey);
			visitor.enterField(rootFieldKey);
			assert.throws(
				() =>
					visitor.replace(
						detachedKey,
						{ start: 0, end: 2 },
						{ start: 1, end: 2 },
						brand("outgoing"),
						detachId,
					),
				validateAssertionError("Replacement lengths must match"),
			);
			afterAssert(forest, visitor);
		});
	});

	describe("can clone", () => {
		it("an empty forest", () => {
			const schema = new TreeStoredSchemaRepository();
			const forest = factory(schema);
			const clone = forest.clone(schema);
			const reader = clone.allocateCursor();
			moveToDetachedField(clone, reader);
			// Expect no nodes under the detached field
			assert.equal(reader.firstNode(), false);
		});

		it("primitive nodes", () => {
			const schema = new TreeStoredSchemaRepository(optionalArraySchema);
			const forest = factory(schema);
			const content: JsonCompatible[] = [1, true, "test"];
			initializeForest(forest, fieldJsonCursor(content));

			const clone = forest.clone(schema);
			const reader = clone.allocateCursor();
			moveToDetachedField(clone, reader);
			assert(reader.firstNode());
			assert.equal(reader.value, 1);
			assert(reader.nextNode());
			assert.equal(reader.value, true);
			assert(reader.nextNode());
			assert.equal(reader.value, "test");
			assert.equal(reader.nextNode(), false);
		});

		it("multiple fields", () => {
			const schema = new TreeStoredSchemaRepository(optionalArraySchema);
			const forest = factory(schema);
			initializeForest(forest, fieldJsonCursor([nestedContent]));

			const clone = forest.clone(schema);
			const reader = clone.allocateCursor();
			moveToDetachedField(clone, reader);
			assert(reader.firstNode());
			const fromClone = cursorToJsonObject(reader);
			assert.deepEqual(nestedContent, fromClone);
		});

		it("clone has an independent anchor set", () => {
			const schema = new TreeStoredSchemaRepository(optionalArraySchema);
			const forest = factory(schema);
			initializeForest(forest, fieldJsonCursor([nestedContent]));

			const clone = forest.clone(schema);

			// The clone must have its own anchor set, not the original's.
			assert.notEqual(clone.anchors, forest.anchors);

			// Anchors built within the clone must resolve in the clone.
			const cloneReader = clone.allocateCursor();
			moveToDetachedField(clone, cloneReader);
			assert(cloneReader.firstNode());
			const cloneAnchor = cloneReader.buildAnchor();
			cloneReader.free();

			const reader = clone.allocateCursor();
			assert.equal(clone.tryMoveCursorToNode(cloneAnchor, reader), TreeNavigationResult.Ok);
		});
	});

	it("editing a cloned forest does not modify the original", () => {
		const schema = new TreeStoredSchemaRepository(jsonSequenceRootSchema);
		const forest = factory(schema);
		const content: JsonableTree[] = [
			{ type: brand(numberSchema.identifier), value: 1 },
			{ type: brand(booleanSchema.identifier), value: true },
			{ type: brand(stringSchema.identifier), value: "test" },
		];
		initializeForest(forest, cursorForJsonableTreeField(content));

		const clone = forest.clone(schema);
		const mark: DeltaMark = { count: 1, detach: detachId };
		const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [mark] }]]);
		applyTestDelta(delta, clone);

		// Check the clone has the new value
		const cloneReader = clone.allocateCursor();
		moveToDetachedField(clone, cloneReader);
		assert(cloneReader.firstNode());
		assert.equal(cloneReader.value, true);

		// Check the original has the old value
		const originalReader = forest.allocateCursor();
		moveToDetachedField(forest, originalReader);
		assert(originalReader.firstNode());
		assert.equal(originalReader.value, 1);
	});

	describe("cursor lifecycle", () => {
		const edits: {
			name: string;
			marks: DeltaMark[];
			build?: number[];
			destroy?: DeltaRoot["destroy"];
			expected: number[];
		}[] = [
			{
				name: "insert",
				marks: [{ count: 1, attach: buildId }],
				build: [40],
				expected: [40, 10, 20, 30],
			},
			{
				name: "remove",
				marks: [{ count: 1, detach: detachId }],
				expected: [20, 30],
			},
			{
				name: "replace",
				marks: [{ count: 1, detach: detachId, attach: buildId }],
				build: [40],
				expected: [40, 20, 30],
			},
			{
				name: "move",
				marks: [{ count: 1, detach: detachId }, { count: 2 }, { count: 1, attach: detachId }],
				expected: [20, 30, 10],
			},
			{
				name: "destroy",
				marks: [{ count: 3, detach: detachId }],
				destroy: [{ id: detachId, count: 3 }],
				expected: [],
			},
		];

		for (const nested of [false, true]) {
			describe(nested ? "nested field" : "root field", () => {
				function fieldCursor(forest: IEditableForest): ITreeSubscriptionCursor {
					const cursor = forest.allocateCursor();
					moveToDetachedField(forest, cursor);
					if (nested) {
						cursor.enterNode(0);
						cursor.enterField(EmptyKey);
					}
					return cursor;
				}

				function watch(forest: IEditableForest): {
					field: RetainedCursor;
					node: RetainedCursor;
				} {
					const field = fieldCursor(forest);
					const node = field.fork();
					node.enterNode(1);
					return {
						field: retainCursor(forest, field),
						node: retainCursor(forest, node),
					};
				}

				for (const prepared of [undefined, "original", "clone"] as const) {
					for (const edited of ["original", "clone"] as const) {
						for (const readAfterPreparation of [false, true]) {
							for (const edit of edits) {
								it(`${edit.name} in ${edited}, prepare ${prepared ?? "neither"}, ${readAfterPreparation ? "immediate" : "deferred"} reads`, () => {
									const schema = new TreeStoredSchemaRepository(jsonSequenceRootSchema);
									const original = factory(schema);
									const content = [10, 20, 30];
									initializeForest(original, fieldJsonCursor(nested ? [content] : content));
									const originalReaders = watch(original);
									const forests = { original, clone: original.clone(schema) };
									const readers = { original: originalReaders, clone: watch(forests.clone) };
									try {
										if (prepared !== undefined) {
											forests[prepared].acquireVisitor().free();
										}
										if (readAfterPreparation) {
											for (const reader of Object.values(readers)) {
												reader.field.check();
												reader.node.check();
											}
										}

										let delta: DeltaFieldMap = new Map([
											[nested ? EmptyKey : rootFieldKey, { marks: edit.marks }],
										]);
										if (nested) {
											delta = new Map([
												[rootFieldKey, { marks: [{ count: 1, fields: delta }] }],
											]);
										}
										const forest = forests[edited];
										applyTestDelta(
											delta,
											{
												acquireVisitor: () =>
													combineVisitors([
														forest.acquireVisitor(),
														forest.anchors.acquireVisitor(),
													]),
											},
											{
												build:
													edit.build === undefined
														? undefined
														: [{ id: buildId, trees: chunkFromJsonTrees(edit.build) }],
												destroy: edit.destroy,
											},
										);

										for (const name of ["original", "clone"] as const) {
											readers[name].field.check();
											readers[name].node.check(
												name === edited && edit.destroy !== undefined
													? TreeNavigationResult.NotFound
													: TreeNavigationResult.Ok,
											);
											const fresh = fieldCursor(forests[name]);
											try {
												assert.deepEqual(
													mapCursorField(fresh, cursorToJsonObject),
													name === edited ? edit.expected : content,
												);
											} finally {
												fresh.free();
											}
										}
									} finally {
										for (const reader of Object.values(readers)) {
											reader.field.dispose();
											reader.node.dispose();
										}
									}
								});
							}
						}
					}
				}
			});
		}
	});

	describe("can apply deltas with", () => {
		if (!config.skipCursorErrorCheck) {
			it("ensures cursors are cleared before applying changes", () => {
				const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
				initializeForest(forest, fieldJsonCursor([1]));
				const cursor = forest.allocateCursor();
				moveToDetachedField(forest, cursor);

				const mark: DeltaMark = { count: 1, detach: detachId };
				const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [mark] }]]);
				assert.throws(() => applyTestDelta(delta, forest));
			});

			it("ensures cursors created in events during delta processing are cleared", () => {
				const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
				initializeForest(forest, fieldJsonCursor([1]));

				const log: string[] = [];
				forest.events.on("beforeChange", () => {
					const cursor = forest.allocateCursor();
					moveToDetachedField(forest, cursor);
					log.push("beforeChange");
				});

				const mark: DeltaMark = { count: 1, detach: detachId };
				const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [mark] }]]);
				assert.throws(() => applyTestDelta(delta, forest));
				assert.deepEqual(log, ["beforeChange"]);
			});
		}

		it("beforeChange events", () => {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			initializeForest(forest, fieldJsonCursor([1]));

			const visitor = forest.acquireVisitor();
			const log: string[] = [];
			forest.events.on("beforeChange", () => {
				log.push("beforeChange");
			});

			const mark: DeltaMark = { count: 1, detach: detachId };
			const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [mark] }]]);
			visitDelta({ fields: delta }, visitor, makeDetachedFieldIndex(), undefined);
			visitor.free();
			assert.deepEqual(log, ["beforeChange"]);
		});

		it("set fields as remove and insert", () => {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			initializeForest(forest, fieldJsonCursor([nestedContent]));

			const setField: DeltaMark = {
				count: 1,
				fields: new Map([
					[xField, { marks: [{ count: 1, detach: detachId, attach: buildId }] }],
				]),
			};
			const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [setField] }]]);
			applyTestDelta(delta, forest, {
				build: [
					{
						id: buildId,
						trees: chunkFromJsonableTrees([
							{
								type: brand(booleanSchema.identifier),
								value: true,
							},
						]),
					},
				],
			});

			const reader = forest.allocateCursor();
			moveToDetachedField(forest, reader);
			assert(reader.firstNode());
			reader.enterField(xField);
			assert.equal(reader.firstNode(), true);
			assert.equal(reader.value, true);
		});

		it("set fields as replace", () => {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			initializeForest(forest, fieldJsonCursor([nestedContent]));
			let replacements = 0;
			forest.registerAnnouncedVisitor(() =>
				createAnnouncedVisitor({
					afterReplace: () => {
						replacements++;
					},
				}),
			);

			const setField: DeltaMark = {
				count: 1,
				fields: new Map([
					[xField, { marks: [{ count: 1, detach: detachId, attach: buildId }] }],
				]),
			};
			const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [setField] }]]);
			applyTestDelta(delta, forest, {
				build: [
					{
						id: buildId,
						trees: chunkFromJsonableTrees([
							{
								type: brand(booleanSchema.identifier),
								value: true,
							},
						]),
					},
				],
			});

			const reader = forest.allocateCursor();
			moveToDetachedField(forest, reader);
			assert(reader.firstNode());
			reader.enterField(xField);
			assert.equal(reader.firstNode(), true);
			assert.equal(reader.value, true);
			assert.equal(replacements, 1);
			reader.free();
		});

		it("replaces from a partial range with consistent announcements, anchors, and detached content", () => {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			initializeForest(forest, fieldJsonCursor([1, 2, 3, 4]));
			const source: FieldKey = brand("incoming");
			const destination: FieldKey = brand("outgoing");
			const creator = forest.acquireVisitor();
			creator.create([9, 10, 11, 12].map(singleJsonCursor), source);
			creator.free();
			const readField = (fieldKey: FieldKey): JsonCompatible[] => {
				const cursor = forest.allocateCursor();
				forest.tryMoveCursorToField({ fieldKey, parent: undefined }, cursor);
				const values = mapCursorField(cursor, cursorToJsonObject);
				cursor.free();
				return values;
			};
			const outgoingAnchor = forest.anchors.track({
				parent: undefined,
				parentField: rootFieldKey,
				parentIndex: 1,
			});
			const incomingAnchor = forest.anchors.track({
				parent: undefined,
				parentField: source,
				parentIndex: 1,
			});
			const sourceSiblingAnchor = forest.anchors.track({
				parent: undefined,
				parentField: source,
				parentIndex: 3,
			});
			const siblingAnchor = forest.anchors.track({
				parent: undefined,
				parentField: rootFieldKey,
				parentIndex: 3,
			});
			const events: string[] = [];
			forest.registerAnnouncedVisitor(() =>
				createAnnouncedVisitor({
					beforeReplace: (incoming, sourceRange, range, outgoing) => {
						events.push("beforeReplace");
						assert.equal(incoming, source);
						assert.deepEqual(sourceRange, { start: 1, end: 3 });
						assert.deepEqual(range, { start: 1, end: 3 });
						assert.equal(outgoing, destination);
						assert.deepEqual(readField(rootFieldKey), [1, 2, 3, 4]);
						assert.deepEqual(readField(source), [9, 10, 11, 12]);
						assert.deepEqual(readField(destination), []);
					},
					afterReplace: () => {
						events.push("afterReplace");
						assert.deepEqual(readField(rootFieldKey), [1, 10, 11, 4]);
						assert.deepEqual(readField(source), [9, 12]);
						assert.deepEqual(readField(destination), [2, 3]);
						expectEqualPaths(forest.anchors.locate(outgoingAnchor), {
							parent: undefined,
							parentField: destination,
							parentIndex: 0,
						});
						expectEqualPaths(forest.anchors.locate(incomingAnchor), {
							parent: undefined,
							parentField: rootFieldKey,
							parentIndex: 1,
						});
						expectEqualPaths(forest.anchors.locate(siblingAnchor), {
							parent: undefined,
							parentField: rootFieldKey,
							parentIndex: 3,
						});
						expectEqualPaths(forest.anchors.locate(sourceSiblingAnchor), {
							parent: undefined,
							parentField: source,
							parentIndex: 1,
						});
					},
				}),
			);
			const visitor = combineVisitors([
				forest.acquireVisitor(),
				forest.anchors.acquireVisitor(),
			]);
			forest.events.on("beforeChange", () => {
				events.push("beforeChange");
				assert.deepEqual(readField(rootFieldKey), [1, 2, 3, 4]);
			});
			visitor.enterField(rootFieldKey);
			visitor.replace(
				source,
				{ start: 1, end: 3 },
				{ start: 1, end: 3 },
				destination,
				detachId,
			);
			visitor.exitField(rootFieldKey);
			visitor.free();
			assert.deepEqual(events, ["beforeReplace", "beforeChange", "afterReplace"]);
			forest.forgetAnchor(outgoingAnchor);
			forest.forgetAnchor(incomingAnchor);
			forest.forgetAnchor(siblingAnchor);
			forest.forgetAnchor(sourceSiblingAnchor);
		});

		it("remove", () => {
			const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
			const content: JsonCompatible[] = [1, 2];
			initializeForest(forest, fieldJsonCursor(content));

			const mark: DeltaMark = {
				count: 1,
				detach: detachId,
			};
			const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [mark] }]]);
			applyTestDelta(delta, forest);

			// Inspect resulting tree: should just have `2`.
			const reader = forest.allocateCursor();
			moveToDetachedField(forest, reader);
			assert(reader.firstNode());
			assert.equal(reader.value, 2);
			assert.equal(reader.nextNode(), false);
		});

		it("a skip", () => {
			const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
			const content: JsonCompatible[] = [1, 2];
			initializeForest(forest, fieldJsonCursor(content));
			const cursor = forest.allocateCursor();
			moveToDetachedField(forest, cursor);
			cursor.firstNode();
			const anchor = cursor.buildAnchor();
			cursor.clear();

			const skip: DeltaMark = { count: 1 };
			const mark: DeltaMark = {
				count: 1,
				detach: detachId,
			};
			const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [skip, mark] }]]);
			applyTestDelta(delta, forest);

			// Inspect resulting tree: should just have `1`.
			const reader = forest.allocateCursor();
			assert.equal(forest.tryMoveCursorToNode(anchor, reader), TreeNavigationResult.Ok);
			assert.equal(reader.value, 1);
			assert.equal(reader.nextNode(), false);
		});

		it("insert", () => {
			const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));
			const content: JsonCompatible[] = [1, 2];
			initializeForest(forest, fieldJsonCursor(content));

			const delta: DeltaFieldMap = new Map([
				[rootFieldKey, { marks: [{ count: 1, attach: buildId }] }],
			]);
			applyTestDelta(delta, forest, {
				build: [{ id: buildId, trees: chunkFromJsonTrees([3]) }],
			});

			const reader = forest.allocateCursor();
			moveToDetachedField(forest, reader);
			assert(reader.firstNode());
			assert.equal(reader.value, 3);
			assert.equal(reader.nextNode(), true);
			assert.equal(reader.value, 1);
			assert.equal(reader.nextNode(), true);
			assert.equal(reader.value, 2);
			assert.equal(reader.nextNode(), false);
		});

		it("move-out under transient node", () => {
			const forest = factory(new TreeStoredSchemaRepository(optionalArraySchema));

			const moveId = { minor: 1 };
			const moveOut: DeltaMark = {
				count: 1,
				detach: moveId,
			};
			const moveIn: DeltaMark = {
				count: 1,
				attach: moveId,
			};
			const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [moveIn] }]]);
			applyTestDelta(delta, forest, {
				build: [{ id: buildId, trees: chunkFromJsonTrees([{ x: 0 }]) }],
				global: [
					{
						id: buildId,
						fields: new Map([[xField, { marks: [moveOut] }]]),
					},
				],
			});

			const reader = forest.allocateCursor();
			moveToDetachedField(forest, reader);
			assert(reader.firstNode());
			assert.equal(reader.value, 0);
			assert.equal(reader.nextNode(), false);
		});

		it("move out and move in", () => {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			initializeForest(forest, fieldJsonCursor([nestedContent]));

			const moveId = { minor: 0 };
			const moveOut: DeltaMark = {
				count: 1,
				detach: moveId,
			};
			const moveIn: DeltaMark = {
				count: 1,
				attach: moveId,
			};
			const modify: DeltaMark = {
				count: 1,
				fields: new Map([
					[xField, { marks: [moveOut] }],
					[yField, { marks: [{ count: 1 }, moveIn] }],
				]),
			};
			const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [modify] }]]);
			applyTestDelta(delta, forest);
			const reader = forest.allocateCursor();
			moveToDetachedField(forest, reader);
			assert(reader.firstNode());
			reader.enterField(xField);
			assert.equal(reader.getFieldLength(), 0);
			reader.exitField();
			reader.enterField(yField);
			assert.equal(reader.getFieldLength(), 2);
		});

		it("insert and modify", () => {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			const content: JsonCompatible[] = [1, 2];
			initializeForest(forest, fieldJsonCursor(content));

			const delta: DeltaFieldMap = new Map([
				[rootFieldKey, { marks: [{ count: 1, attach: buildId }] }],
			]);
			applyTestDelta(delta, forest, {
				build: [
					{
						id: buildId,
						trees: chunkFromJsonableTrees([
							{
								type: brand(numberSchema.identifier),
								value: 3,
							},
						]),
					},
					{
						id: buildId2,
						trees: chunkFromJsonableTrees([
							{
								type: brand(numberSchema.identifier),
								value: 4,
							},
						]),
					},
				],
				global: [
					{
						id: buildId,
						fields: new Map([
							[brand("newField"), { marks: [{ count: 1, attach: buildId2 }] }],
						]),
					},
				],
			});

			const reader = forest.allocateCursor();
			moveToDetachedField(forest, reader);
			assert(reader.firstNode());
			assert.equal(reader.value, 3);
			reader.enterField(brand("newField"));
			assert(reader.firstNode());
			assert.equal(reader.value, 4);
			assert.equal(reader.nextNode(), false);
			reader.exitField();
			assert.equal(reader.nextNode(), true);
			assert.equal(reader.value, 1);
			assert.equal(reader.nextNode(), true);
			assert.equal(reader.value, 2);
			assert.equal(reader.nextNode(), false);
		});

		it("modify and remove", () => {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			initializeForest(forest, fieldJsonCursor([nestedContent]));

			const moveId = { minor: 0 };
			const mark: DeltaMark = {
				count: 1,
				detach: detachId,
				fields: new Map([[xField, { marks: [{ count: 1, detach: moveId }] }]]),
			};
			const delta: DeltaFieldMap = new Map([
				[rootFieldKey, { marks: [mark, { count: 1, attach: moveId }] }],
			]);
			applyTestDelta(delta, forest);

			const reader = forest.allocateCursor();
			moveToDetachedField(forest, reader);
			assert.equal(reader.firstNode(), true);
			assert.equal(reader.value, undefined);
			assert.equal(reader.firstField(), true);
			assert.equal(reader.getFieldKey(), fooField);
		});

		it("modify and move out", () => {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			initializeForest(forest, fieldJsonCursor([nestedContent]));

			const moveId = { minor: 0 };
			const mark: DeltaMark = {
				count: 1,
				fields: new Map([
					[
						xField,
						{
							marks: [
								{
									count: 1,
									detach: moveId,
									fields: new Map([
										[
											fooField,
											{
												marks: [
													{
														count: 1,
														detach: detachId,
														attach: buildId,
													},
												],
											},
										],
									]),
								},
							],
						},
					],
					[yField, { marks: [{ count: 1, attach: moveId }] }],
				]),
			};
			const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [mark] }]]);
			applyTestDelta(delta, forest, {
				build: [{ id: buildId, trees: chunkFromJsonTrees([3]) }],
			});

			const reader = forest.allocateCursor();
			moveToDetachedField(forest, reader);
			assert(reader.firstNode());
			reader.enterField(xField);
			assert.equal(reader.getFieldLength(), 0);
			reader.exitField();
			reader.enterField(yField);
			assert(reader.firstNode());
			reader.enterField(fooField);
			assert(reader.firstNode());
			assert.equal(reader.value, 3);
			reader.exitNode();
			reader.exitField();
			assert.equal(reader.nextNode(), true);
		});
	});

	describe("Does not leave an empty field", () => {
		it("when removing the last node in the field", () => {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			const delta: DeltaFieldMap = new Map([
				[
					rootFieldKey,
					{
						marks: [
							{
								count: 1,
								fields: new Map([
									[
										xField,
										{
											marks: [
												{
													count: 1,
													detach: detachId,
												},
											],
										},
									],
								]),
							},
						],
					},
				],
			]);
			const expected: JsonCompatible[] = [{ y: 1 }];
			initializeForest(forest, fieldJsonCursor([nestedContent]));
			applyTestDelta(delta, forest);
			const readCursor = forest.allocateCursor();
			moveToDetachedField(forest, readCursor);
			const actual = mapCursorField(readCursor, cursorToJsonObject);
			readCursor.free();
			assert.deepEqual(actual, expected);
		});
		it("when moving the last node in the field", () => {
			const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
			initializeForest(forest, fieldJsonCursor([{ x: 2 }]));
			// Move from field x to y:
			const moveId = { minor: 0 };
			const moveOut: DeltaMark = {
				count: 1,
				detach: moveId,
			};
			const moveIn: DeltaMark = {
				count: 1,
				attach: moveId,
			};
			const modify: DeltaMark = {
				count: 1,
				fields: new Map([
					[xField, { marks: [moveOut] }],
					[yField, { marks: [moveIn] }],
				]),
			};
			const delta: DeltaFieldMap = new Map([[rootFieldKey, { marks: [modify] }]]);
			applyTestDelta(delta, forest);
			const expectedCursor = singleJsonCursor({ y: 2 });
			const expected: JsonableTree[] = [jsonableTreeFromCursor(expectedCursor)];
			const readCursor = forest.allocateCursor();
			moveToDetachedField(forest, readCursor);
			const actual = mapCursorField(readCursor, jsonableTreeFromCursor);
			readCursor.free();
			assert.deepEqual(actual, expected);
		});
	});

	it("can register and deregister announced visitors", () => {
		let treesCreated = 0;
		const acquireVisitor = () => {
			return createAnnouncedVisitor({
				afterCreate: () => {
					treesCreated++;
				},
			});
		};

		const forest = factory(new TreeStoredSchemaRepository(jsonSequenceRootSchema));
		const content: JsonCompatible[] = [1, 2];
		initializeForest(forest, fieldJsonCursor(content));

		forest.registerAnnouncedVisitor(acquireVisitor);
		const delta: DeltaFieldMap = new Map([
			[rootFieldKey, { marks: [{ count: 1, attach: buildId }] }],
		]);
		applyTestDelta(delta, forest, {
			build: [{ id: buildId, trees: chunkFromJsonTrees([3]) }],
		});

		forest.deregisterAnnouncedVisitor(acquireVisitor);
		applyTestDelta(delta, forest, {
			build: [{ id: buildId, trees: chunkFromJsonTrees([4]) }],
		});

		assert.equal(treesCreated, 1);
	});

	testGeneralPurposeTreeCursor(
		"forest cursor",
		(data): ITreeCursor => {
			const forest = factory(new TreeStoredSchemaRepository(toInitialSchema(testTreeSchema)));
			initializeForest(forest, cursorForJsonableTreeField([data]));
			const cursor = forest.allocateCursor();
			moveToDetachedField(forest, cursor);
			assert(cursor.firstNode());
			return cursor;
		},
		jsonableTreeFromCursor,
		true,
	);
}
