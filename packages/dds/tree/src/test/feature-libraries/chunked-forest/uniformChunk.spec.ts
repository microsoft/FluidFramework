/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { benchmarkDuration, benchmarkIt } from "@fluid-tools/benchmark";
import type { StableId } from "@fluidframework/id-compressor";
import { validateAssertionError } from "@fluidframework/test-runtime-utils/internal";

import {
	EmptyKey,
	type FieldKey,
	type ITreeCursorSynchronous,
	type PathRootPrefix,
	type UpPath,
} from "../../../core/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { dummyRoot } from "../../../feature-libraries/chunked-forest/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { SequenceChunk } from "../../../feature-libraries/chunked-forest/sequenceChunk.js";
import {
	type ChunkShape,
	TreeShape,
	UniformChunk,
	uniformChunk,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/chunked-forest/uniformChunk.js";
import {
	type TreeChunk,
	cursorForJsonableTreeNode,
	cursorForMapTreeNode,
	jsonableTreeFromCursor,
	mapTreeFromCursor,
} from "../../../feature-libraries/index.js";
import { JsonAsTree } from "../../../jsonDomainSchema.js";
// eslint-disable-next-line import-x/no-internal-modules
import { numberSchema, stringSchema } from "../../../simple-tree/leafNodeSchema.js";
import { brand, makeArray } from "../../../util/index.js";
import { testSpecializedFieldCursor } from "../../cursorTestSuite.js";
// eslint-disable-next-line import-x/no-internal-modules
import { sum } from "../../domains/json/benchmarks.js";
import { cursorToJsonObject, singleJsonCursor } from "../../json/index.js";

import { emptyShape, polygonTree, testData, xField, yField } from "./uniformChunkTestData.js";

// Validate a few aspects of shapes that are easier to verify here than via checking the cursor.
// After the offset rework the position info lives on the shared per-tree `TreeShape.positions`
// rather than on a per-chunk array, so read it from there.
function validateShape(shape: ChunkShape): void {
	const positions = shape.treeShape.positions;
	for (const [positionIndex, info] of positions.entries()) {
		assert.equal(
			info.parent,
			info.indexOfParentPosition === undefined
				? undefined
				: positions[info.indexOfParentPosition],
		);
		for (const [k, v] of info.shape.fields) {
			for (let index = 0; index < v.topLevelLength; index++) {
				// TODO: if we keep all the duplicated position info, inline positionIndex into field offsets to save the addition.
				const offset = v.offset + index * v.shape.positions.length;
				const element = positions[offset + positionIndex];
				assert(element !== undefined);
				assert.equal(element.parentIndex, index);
				assert.equal(element.parentField, k);
				assert.equal(element.parent, info);
			}
		}
	}
}

// Shared shapes for the offset-derivation tests below, so each test doesn't re-declare them.
// A "point" is a JsonObject with two number children (x, y); `arrayOfPoints` is an Array node
// holding a sequence of `pointsPerArray` points.
const numberShape = new TreeShape(brand(numberSchema.identifier), true, []);
const pointShape = new TreeShape(brand(JsonAsTree.JsonObject.identifier), false, [
	[xField, numberShape, 1],
	[yField, numberShape, 1],
]);
function arrayOfPoints(pointsPerArray: number): TreeShape {
	return new TreeShape(brand(JsonAsTree.Array.identifier), false, [
		[EmptyKey, pointShape, pointsPerArray],
	]);
}

/**
 * {@link UniformChunk} storage, inline editing, and cursor conformance.
 * @remarks
 * Cross-format cursor composition is covered in `chunkCursor.spec.ts`.
 * Generic editing, ownership, and normalization around uniform chunks are covered in `chunkEditTraversal.spec.ts`.
 */
describe("uniformChunk", () => {
	describe("editing", () => {
		function editChunk<T>(
			chunk: UniformChunk,
			edit: (cursor: ReturnType<UniformChunk["getEditCursor"]>) => T,
		): T {
			const cursor = chunk.getEditCursor();
			try {
				return edit(cursor);
			} finally {
				cursor.release();
			}
		}
		for (const shared of [false, true]) {
			it(`consumes empty incoming chunks on a zero-length splice (shared: ${shared})`, () => {
				for (const nested of [false, true]) {
					const chunk = new UniformChunk(pointShape.withTopLevelLength(1), [1, 2]);
					const emptyChild = new SequenceChunk([]);
					const incoming = new SequenceChunk([emptyChild]);
					const cursor = chunk.getEditCursor();
					if (nested) {
						cursor.enterNode(0);
						cursor.enterField(xField);
					}
					if (shared) {
						incoming.referenceAdded();
					}
					assert.deepEqual(cursor.trySplice({ start: 0, end: 0 }, [incoming]), []);
					assert.deepEqual(chunk.values, [1, 2]);
					assert.equal(incoming.isShared(), false);
					assert.equal(incoming.isUnreferenced(), !shared);
					assert.equal(emptyChild.isUnreferenced(), !shared);
					if (shared) {
						incoming.referenceRemoved();
					}
					assert.equal(emptyChild.isUnreferenced(), true);
					cursor.release();
					chunk.referenceRemoved();
				}
			});
		}

		it("replaces a nested leaf without changing the chunk shape or values array", () => {
			// Three points are stored as [x0, y0, x1, y1, x2, y2]. Editing the last point exercises a nonzero tree offset.
			const values = [1, 2, 3, 4, 5, 6];
			const chunk = UniformChunk.takeValues(pointShape.withTopLevelLength(3), values);
			const shape = chunk.shape;
			const incoming = new UniformChunk(numberShape.withTopLevelLength(1), [99]);
			const cursor = chunk.getEditCursor();
			cursor.enterNode(2);
			cursor.enterField(xField);
			const removed = cursor.trySplice({ start: 0, end: 1 }, [incoming]);
			assert(removed !== undefined);
			// Value equality alone would also pass if the edit rebuilt the shape or replaced the backing array.
			assert.equal(chunk.shape, shape);
			assert.equal(chunk.values, values);
			assert.deepEqual(values, [1, 2, 3, 4, 99, 6]);
			assert.equal(cursor.getFieldLength(), 1);
			assert.equal(incoming.isUnreferenced(), false);
			const outgoing = removed[0];
			assert(outgoing instanceof UniformChunk);
			// The incoming chunk's storage is reused for the outgoing value, transferring its existing owned reference.
			assert.equal(outgoing, incoming);
			assert.deepEqual(outgoing.values, [5]);
			assert.equal(outgoing.isShared(), false);
			cursor.release();
		});
		it("replaces a nested leaf with a nonzero field offset", () => {
			const chunk = new UniformChunk(pointShape.withTopLevelLength(3), [1, 2, 3, 4, 5, 6]);
			const incoming = new UniformChunk(numberShape.withTopLevelLength(1), [99]);
			const cursor = chunk.getEditCursor();
			cursor.enterNode(2);
			cursor.enterField(yField);
			const removed = cursor.trySplice({ start: 0, end: 1 }, [incoming]);
			assert(removed?.[0] instanceof UniformChunk);
			assert.deepEqual(chunk.values, [1, 2, 3, 4, 5, 99]);
			assert.deepEqual(removed[0].values, [6]);
			removed[0].referenceRemoved();
			cursor.release();
			chunk.referenceRemoved();
		});
		it("replaces a range of root leaves", () => {
			// The range starts inside the chunk and leaves values on both sides, checking the root-field offset calculation.
			const chunk = new UniformChunk(numberShape.withTopLevelLength(4), [0, 1, 2, 3]);
			const incoming = new UniformChunk(numberShape.withTopLevelLength(2), [10, 11]);
			const removed = editChunk(chunk, (cursor) =>
				cursor.trySplice({ start: 1, end: 3 }, [incoming]),
			);
			assert(removed?.[0] instanceof UniformChunk);
			assert.deepEqual(removed[0].values, [1, 2]);
			assert.deepEqual(chunk.values, [0, 10, 11, 3]);
		});
		it("does not consume content or mutate the chunk for unsupported edits", () => {
			const chunk = new UniformChunk(numberShape.withTopLevelLength(2), [1, 2]);
			const stringShape = new TreeShape(brand(stringSchema.identifier), true, []);
			const incoming = new UniformChunk(stringShape.withTopLevelLength(1), ["text"]);
			// Type-changing replacement and length-changing insertion must both leave the input available for fallback.
			assert.equal(
				editChunk(chunk, (cursor) => cursor.trySplice({ start: 0, end: 1 }, [incoming])),
				undefined,
			);
			assert.equal(
				editChunk(chunk, (cursor) => cursor.trySplice({ start: 0, end: 0 }, [incoming])),
				undefined,
			);
			assert.deepEqual(chunk.values, [1, 2]);
			assert.equal(incoming.isUnreferenced(), false);
			assert.equal(incoming.isShared(), false);
		});
		it("accepts null leaf values", () => {
			// Null is stored content, not a missing slot: a nullish fallback when reading values would incorrectly reject it.
			const shape = new TreeShape(brand("null"), true, []);
			const chunk = new UniformChunk(shape.withTopLevelLength(1), [null]);
			const incoming = new UniformChunk(shape.withTopLevelLength(1), [null]);
			assert.notEqual(
				editChunk(chunk, (cursor) => cursor.trySplice({ start: 0, end: 1 }, [incoming])),
				undefined,
			);
			assert.deepEqual(chunk.values, [null]);
		});
		it("decodes incoming compressed IDs and retains the outgoing compressor", () => {
			const shape = new TreeShape(brand(stringSchema.identifier), true, [], true);
			const oldId = "00000000-0000-4000-8000-000000000001" as StableId;
			const newId = "00000000-0000-4000-8000-000000000002" as StableId;
			// Distinct compressors make raw ID swapping invalid. Each stub returns a different string so using the wrong decoder is observable.
			const chunk = new UniformChunk(shape.withTopLevelLength(1), [11], {
				decompress: () => oldId,
			});
			const incoming = new UniformChunk(shape.withTopLevelLength(1), [22], {
				decompress: () => newId,
			});
			const removed = editChunk(chunk, (cursor) =>
				cursor.trySplice({ start: 0, end: 1 }, [incoming]),
			);
			assert(removed?.[0] instanceof UniformChunk);
			assert.equal(removed[0].idCompressor, chunk.idCompressor);
			const outgoingCursor = removed[0].cursor();
			outgoingCursor.enterNode(0);
			assert.equal(outgoingCursor.value, oldId);
			const reader = chunk.cursor();
			reader.enterNode(0);
			assert.equal(reader.value, newId);
			// The incoming ID is stored decoded; outgoing storage retains its original compressor and compressed value.
			assert.deepEqual(chunk.values, [newId]);
		});
		it("requires exclusive ownership", () => {
			const chunk = new UniformChunk(numberShape.withTopLevelLength(1), [1]);
			chunk.referenceAdded();
			assert.throws(
				() => chunk.getEditCursor(),
				validateAssertionError("Editing requires exclusive chunk ownership"),
			);
		});
		it("does not mutate shared incoming storage", () => {
			const chunk = new UniformChunk(numberShape.withTopLevelLength(1), [1]);
			const incoming = new UniformChunk(numberShape.withTopLevelLength(1), [2]);
			// One reference is transferred into the edit; the second represents an owner whose content must remain unchanged.
			incoming.referenceAdded();
			const removed = editChunk(chunk, (cursor) =>
				cursor.trySplice({ start: 0, end: 1 }, [incoming]),
			);
			assert(removed?.[0] instanceof UniformChunk);
			assert.notEqual(removed[0], incoming);
			assert.deepEqual(removed[0].values, [1]);
			assert.deepEqual(chunk.values, [2]);
			assert.deepEqual(incoming.values, [2]);
			// Consuming the edit's reference leaves the other owner alive and now exclusive.
			assert.equal(incoming.isShared(), false);
			assert.equal(incoming.isUnreferenced(), false);
		});
		it("swaps compatible compressed storage without decoding or changing reference counts", () => {
			const shape = new TreeShape(brand(stringSchema.identifier), true, [], true);
			// Matching compressor identity permits raw swaps. Throwing hooks catch hidden decoding or reference churn even if values remain correct.
			const compressor = { decompress: (): never => assert.fail("Unexpected decompression") };
			const chunk = new UniformChunk(shape.withTopLevelLength(1), [11], compressor);
			const incoming = new UniformChunk(shape.withTopLevelLength(1), [22], compressor);
			incoming.referenceRemoved = (): never => assert.fail("Unexpected reference removal");
			incoming.referenceAdded = (): never => assert.fail("Unexpected reference addition");
			const removed = editChunk(chunk, (cursor) =>
				cursor.trySplice({ start: 0, end: 1 }, [incoming]),
			);
			assert.deepEqual(removed, [incoming]);
			assert.deepEqual(chunk.values, [22]);
			assert.deepEqual(incoming.values, [11]);
		});
	});
	describe("shapes", () => {
		/**
		 * The positions of a shape, built from the positions of its child shapes.
		 */
		function referencePositions(shape: TreeShape): unknown[] {
			const output: {
				parentField: FieldKey;
				parentIndex: number;
				indexOfParentField: number | undefined;
				indexOfParentPosition: number | undefined;
				shape: TreeShape;
				topLevelLength: number;
				valueOffset: number;
			}[] = [
				{
					parentField: dummyRoot,
					parentIndex: 0,
					indexOfParentField: undefined,
					indexOfParentPosition: undefined,
					shape,
					topLevelLength: 1,
					valueOffset: 0,
				},
			];
			let values = shape.hasValue ? 1 : 0;
			let fieldIndex = 0;
			for (const [key, child, copies] of shape.fieldsArray) {
				const inner = referencePositions(child) as typeof output;
				const offset = output.length;
				for (let index = 0; index < copies; index++) {
					for (const position of inner) {
						const wasRoot = position.indexOfParentPosition === undefined;
						output.push({
							parentField: position.parentField === dummyRoot ? key : position.parentField,
							parentIndex: wasRoot ? index : position.parentIndex,
							indexOfParentField: position.indexOfParentField ?? fieldIndex,
							indexOfParentPosition: wasRoot
								? 0
								: (position.indexOfParentPosition ?? 0) + index * inner.length + offset,
							shape: position.shape,
							topLevelLength: wasRoot ? copies : position.topLevelLength,
							valueOffset: position.valueOffset + values + child.valuesPerTopLevelNode * index,
						});
					}
				}
				values += child.valuesPerTopLevelNode * copies;
				fieldIndex++;
			}
			return output;
		}

		it("positions are those built from the positions of child shapes", () => {
			const arrays = new TreeShape(brand(JsonAsTree.Array.identifier), false, [
				[EmptyKey, arrayOfPoints(3), 2],
			]);
			const shapes = [
				numberShape,
				pointShape,
				arrayOfPoints(4),
				arrays,
				...testData.map((tree) => tree.dataFactory().shape.treeShape),
			];
			for (const shape of shapes) {
				// The shape's positions are created without creating those of its child shapes first.
				const positions = shape.positions;
				assert.equal(positions.length, shape.nodeCount);
				assert.deepEqual(
					positions.map(
						({
							parentField,
							parentIndex,
							indexOfParentField,
							indexOfParentPosition,
							shape: positionShape,
							topLevelLength,
							valueOffset,
						}) => ({
							parentField,
							parentIndex,
							indexOfParentField,
							indexOfParentPosition,
							shape: positionShape,
							topLevelLength,
							valueOffset,
						}),
					),
					referencePositions(shape),
				);
				for (const position of positions) {
					assert.equal(
						position.parent,
						position.indexOfParentPosition === undefined
							? undefined
							: positions[position.indexOfParentPosition],
					);
				}
				assert.equal(shape.positions, positions);
			}
		});

		for (const tree of testData) {
			it(`validate shape for ${tree.name}`, () => {
				validateShape(tree.dataFactory().shape);
			});
		}

		it("withTopLevelLength caches ChunkShapes for small topLevelLength values", () => {
			const shape = new TreeShape(brand(numberSchema.identifier), true, []);
			// Small values (< 8) should return the same cached instance
			const a1 = shape.withTopLevelLength(1);
			const a2 = shape.withTopLevelLength(1);
			assert.equal(a1, a2);

			const b1 = shape.withTopLevelLength(7);
			const b2 = shape.withTopLevelLength(7);
			assert.equal(b1, b2);

			// Different topLevelLength values should return different instances
			assert.notEqual(a1, b1);

			// Large values (>= 8) should not be cached
			const c1 = shape.withTopLevelLength(8);
			const c2 = shape.withTopLevelLength(8);
			assert.notEqual(c1, c2);
		});

		it("shape with mayContainCompressedIds flag set to true fails if it is not a string leaf node.", () => {
			const validShapeWithFlag = new TreeShape(brand(stringSchema.identifier), true, [], true);
			// Test that a non string leaf node shape with mayContainCompressedIds set to true fails.
			assert.throws(
				() => new TreeShape(brand(numberSchema.identifier), true, [], true),
				validateAssertionError("only strings can opt into maybeCompressedIdLeaf"),
			);
		});

		it("equals distinguishes shapes differing only by mayContainCompressedIds", () => {
			const withIds = new TreeShape(brand(stringSchema.identifier), true, [], true);
			const withoutIds = new TreeShape(brand(stringSchema.identifier), true, [], false);
			assert.equal(withIds.equals(withoutIds), false);
			assert.equal(withoutIds.equals(withIds), false);
			// Self-equality still holds
			assert.equal(withIds.equals(withIds), true);
			assert.equal(withoutIds.equals(withoutIds), true);
		});

		it("mayContainCompressedIds propagates from child shapes to parent shapes", () => {
			const leafWithIds = new TreeShape(brand(stringSchema.identifier), true, [], true);
			const leafWithoutIds = new TreeShape(brand(stringSchema.identifier), true, [], false);

			// Parent with a child that has `mayContainCompressedIds` should also have it.
			const parentWithCompressedChild = new TreeShape(
				brand(JsonAsTree.JsonObject.identifier),
				false,
				[[xField, leafWithIds, 1]],
			);
			assert.equal(parentWithCompressedChild.mayContainCompressedIds, true);

			// Parent with no children that have `mayContainCompressedIds` should not have it.
			const parentWithoutCompressedChild = new TreeShape(
				brand(JsonAsTree.JsonObject.identifier),
				false,
				[[xField, leafWithoutIds, 1]],
			);
			assert.equal(parentWithoutCompressedChild.mayContainCompressedIds, false);

			// Propagation through multiple levels: grandparent should inherit from grandchild.
			const grandparent = new TreeShape(brand(JsonAsTree.Array.identifier), false, [
				[EmptyKey, parentWithCompressedChild, 1],
			]);
			assert.equal(grandparent.mayContainCompressedIds, true);

			// Mixed children: one with and one without compressed IDs.
			const parentWithMixedChildren = new TreeShape(
				brand(JsonAsTree.JsonObject.identifier),
				false,
				[
					[xField, leafWithoutIds, 1],
					[yField, leafWithIds, 1],
				],
			);
			assert.equal(parentWithMixedChildren.mayContainCompressedIds, true);
		});

		it("shares one NodePositionInfo prototype (size 3) and derives values by offset", () => {
			// The prototype holds one NodePositionInfo per node in a single point, in depth-first
			// preorder: [0] = the point (JsonObject root), [1] = x leaf, [2] = y leaf.
			const positions = pointShape.positions;
			assert.equal(positions.length, 3);
			assert.equal(pointShape.valuesPerTopLevelNode, 2);

			// The prototype encodes the topLevelIndex === 0 instance: each leaf's valueOffset is its
			// slot within one point's 2-value slice, and both leaves point back at the root (positions[0]).
			const xInfo = positions[1];
			const yInfo = positions[2];
			assert(xInfo !== undefined && yInfo !== undefined);
			assert.equal(xInfo.parentField, xField);
			assert.equal(xInfo.valueOffset, 0);
			assert.equal(xInfo.indexOfParentPosition, 0);
			assert.equal(yInfo.parentField, yField);
			assert.equal(yInfo.valueOffset, 1);
			assert.equal(yInfo.indexOfParentPosition, 0);

			// nodePositionInfo is pinned to the TreeShape and shared by identity across every chunk length,
			// never copied per-chunk. This is what lets the cursor derive positions instead of
			// storing a per-chunk array.
			const pointCount = 10;
			const shape = pointShape.withTopLevelLength(pointCount);
			assert.equal(shape.treeShape, pointShape);
			assert.equal(shape.treeShape.positions, positions);

			// 10 points laid out flat as [x0, y0, x1, y1, ..., x9, y9], so point i has x = 2i, y = 2i+1.
			const chunk = new UniformChunk(
				shape,
				makeArray(pointCount * 2, (index) => index),
			);
			assert.equal(chunk.shape.treeShape.positions, positions);

			// Each enterNode() routes through moveToPosition, where the offset logic lives. Check the
			// value the cursor lands on against the value we independently expect at that flat slot
			// (point i: x at 2i, y at 2i+1).
			const cursor = chunk.cursor();
			for (let i = 0; i < pointCount; i++) {
				cursor.enterNode(i);

				cursor.enterField(xField);
				cursor.enterNode(0);
				assert.equal(cursor.value, chunk.values[2 * i]);
				cursor.exitNode();
				cursor.exitField();

				cursor.enterField(yField);
				cursor.enterNode(0);
				assert.equal(cursor.value, chunk.values[2 * i + 1]);
				cursor.exitNode();
				cursor.exitField();

				cursor.exitNode();
			}
		});

		it("shares one NodePositionInfo prototype (size 1) and derives leaf values by offset", () => {
			// A leaf is a single-node shape: its prototype holds exactly one NodePositionInfo.
			const positions = numberShape.positions;
			assert.equal(positions.length, 1);
			assert.equal(numberShape.valuesPerTopLevelNode, 1);

			// The prototype encodes the topLevelIndex === 0 instance: the lone entry is a root (no
			// parent) whose value is the first slot of each top-level node's 1-value slice.
			const leafInfo = positions[0];
			assert(leafInfo !== undefined);
			assert.equal(leafInfo.valueOffset, 0);
			assert.equal(leafInfo.parent, undefined);
			assert.equal(leafInfo.indexOfParentPosition, undefined);
			assert.equal(leafInfo.shape, numberShape);

			// The prototype is pinned to the TreeShape and shared by identity across every chunk length,
			// never copied per-chunk.
			const leafCount = 10;
			const shape = numberShape.withTopLevelLength(leafCount);
			assert.equal(shape.treeShape, numberShape);
			assert.equal(shape.treeShape.positions, positions);

			// 10 leaves laid out flat as [v0, v1, ..., v9], so leaf i has value i.
			const chunk = new UniformChunk(
				shape,
				makeArray(leafCount, (index) => index),
			);
			assert.equal(chunk.shape.treeShape.positions, positions);

			// Each enterNode() routes through moveToPosition. With a size-1 prototype this takes the
			// nodeLength === 1 fast path (topLevelIndex = offset, no modulo/division) and selects the
			// single shared prototype entry. Confirm navigation lands on the value we independently
			// know occupies that flat slot: leaf i is at flat index i.
			const cursor = chunk.cursor();
			for (let i = 0; i < leafCount; i++) {
				cursor.enterNode(i);
				assert.equal(cursor.value, chunk.values[i]);
				cursor.exitNode();
			}
		});

		it("does not store a per-node UpPath: paths only exist once materialized", () => {
			const pointCount = 5;
			const chunk = new UniformChunk(
				pointShape.withTopLevelLength(pointCount),
				makeArray(pointCount * 2, (index) => index),
			);

			// The only UpPath-shaped objects the chunk keeps are the shared prototype entries, and
			// they encode the topLevelIndex === 0 instance, not any particular node's real position.
			const xPrototype = pointShape.positions[1];
			assert(xPrototype !== undefined);
			assert.equal(xPrototype.parentIndex, 0);
			assert.equal(xPrototype.parent?.parentIndex, 0);

			// Visit the last point's x leaf, where the real top-level index (4) differs from the prototype's 0.
			const cursor = chunk.cursor();
			cursor.enterNode(pointCount - 1);
			cursor.enterField(xField);
			cursor.enterNode(0);

			// getPath materializes a standalone path on demand, carrying the real position
			// that was never stored anywhere.
			const path1 = cursor.getPath();
			const path2 = cursor.getPath();
			assert(path1 !== undefined && path2 !== undefined);
			assert.deepEqual(path1, path2);
			assert.notEqual(path1, xPrototype);
			assert.equal(path1.parent?.parentIndex, pointCount - 1);
			// Materializing did not mutate the prototype: it still reports its base index 0.
			assert.equal(xPrototype.parent?.parentIndex, 0);
		});

		it("getPath/getFieldPath, with and without a PathRootPrefix (chunk nested in a forest)", () => {
			const pointCount = 4;
			const chunk = new UniformChunk(
				pointShape.withTopLevelLength(pointCount),
				makeArray(pointCount * 2, (index) => index),
			);

			// Simulate this chunk being the contents of `rootKey` (starting at `indexOffset`) under
			// some `grandparent` node elsewhere in a forest.
			const grandparent: UpPath = {
				parent: undefined,
				parentField: brand("g"),
				parentIndex: 7,
			};
			const rootKey: FieldKey = brand("rootField");
			const indexOffset = 10;
			const prefix: PathRootPrefix = {
				parent: grandparent,
				rootFieldOverride: rootKey,
				indexOffset,
			};

			const cursor = chunk.cursor();

			// getFieldPath at the chunk root field, both unprefixed and prefixed.
			const rootField = cursor.getFieldPath();
			assert.equal(rootField.field, dummyRoot);
			assert.equal(rootField.parent, undefined);
			const rootFieldPrefixed = cursor.getFieldPath(prefix);
			assert.equal(rootFieldPrefixed.field, rootKey);
			assert.equal(rootFieldPrefixed.parent, grandparent);

			for (let i = 0; i < pointCount; i++) {
				cursor.enterNode(i);

				// Top-level point with prefix: the uppermost node is rewritten. Index is shifted by
				// indexOffset, field replaced by rootKey, grandparent prepended above the chunk root.
				const pointPath = cursor.getPath(prefix);
				assert(pointPath !== undefined);
				assert.equal(pointPath.parentField, rootKey);
				assert.equal(pointPath.parentIndex, i + indexOffset);
				assert.equal(pointPath.parent, grandparent);

				cursor.enterField(xField);

				// Nested field, unprefixed: key x, parent is the point at its real index i under the root.
				const fieldPath = cursor.getFieldPath();
				assert.equal(fieldPath.field, xField);
				assert.equal(fieldPath.parent?.parentField, dummyRoot);
				assert.equal(fieldPath.parent?.parentIndex, i);

				// Nested field, prefixed: the field key itself is unchanged; only its parent is rewritten.
				const fieldPathPrefixed = cursor.getFieldPath(prefix);
				assert.equal(fieldPathPrefixed.field, xField);
				assert.equal(fieldPathPrefixed.parent?.parentField, rootKey);
				assert.equal(fieldPathPrefixed.parent?.parentIndex, i + indexOffset);
				assert.equal(fieldPathPrefixed.parent?.parent, grandparent);

				cursor.enterNode(0);

				// Nested leaf with prefix: only the uppermost ancestor is rewritten. The leaf
				// keeps its own field/index and its parent carries the offset index + grandparent.
				const xPath = cursor.getPath(prefix);
				assert(xPath !== undefined);
				assert.equal(xPath.parentField, xField);
				assert.equal(xPath.parentIndex, 0);
				assert.equal(xPath.parent?.parentField, rootKey);
				assert.equal(xPath.parent?.parentIndex, i + indexOffset);
				assert.equal(xPath.parent?.parent, grandparent);

				cursor.exitNode();
				cursor.exitField();
				cursor.exitNode();
			}
		});

		it("fork() at a nested position is independent and reproduces path/value", () => {
			const pointsPerArray = 2;
			const arrayShape = arrayOfPoints(pointsPerArray);
			const arrayCount = 3;
			const chunk = new UniformChunk(
				arrayShape.withTopLevelLength(arrayCount),
				makeArray(arrayCount * pointsPerArray * 2, (index) => index),
			);

			// Navigate the original to the y leaf of point 1 in array 2 (a deep, non-zero position).
			const cursor = chunk.cursor();
			cursor.enterNode(2);
			cursor.enterField(EmptyKey);
			cursor.enterNode(1);
			cursor.enterField(yField);
			cursor.enterNode(0);

			const expectedValue = cursor.value;
			const expectedPath = cursor.getPath();
			assert.equal(expectedValue, 11); // array 2 slice starts at 8; point 1's y = 8 + 3.

			const fork = cursor.fork();
			assert.equal(fork.value, expectedValue);
			assert.deepEqual(fork.getPath(), expectedPath);

			// Move the original all the way out and to a different node.
			cursor.exitNode();
			cursor.exitField();
			cursor.exitNode();
			cursor.exitField();
			cursor.exitNode();
			cursor.enterNode(0);

			// The fork still reports its deep position: its derived topLevelIndex/nodePositionInfo were
			// rebuilt from the copied positionIndex and are independent of the original's movement.
			assert.equal(fork.value, expectedValue);
			assert.deepEqual(fork.getPath(), expectedPath);
		});
	});

	testSpecializedFieldCursor<TreeChunk, ITreeCursorSynchronous>({
		cursorName: "uniformChunk",
		builders: {
			withKeys: (keys) => {
				const withKeysShape = new TreeShape(
					brand(JsonAsTree.JsonObject.identifier),
					false,
					keys.map((key) => [key, emptyShape, 1] as const),
				);
				return uniformChunk(withKeysShape.withTopLevelLength(1), []);
			},
		},
		cursorFactory: (data: TreeChunk): ITreeCursorSynchronous => data.cursor(),
		testData,
	});

	const cursorSources = [
		{
			name: "uniformChunk",
			factory: (data: TreeChunk) => {
				const cursor = data.cursor();
				cursor.enterNode(0);
				return cursor;
			},
		},
		{
			name: "jsonable",
			factory: (data: TreeChunk) => {
				const cursor = data.cursor();
				cursor.enterNode(0);
				return cursorForJsonableTreeNode(jsonableTreeFromCursor(cursor));
			},
		},
		{
			name: "mapTree",
			factory: (data: TreeChunk) => {
				const cursor = data.cursor();
				cursor.enterNode(0);
				return cursorForMapTreeNode(mapTreeFromCursor(cursor));
			},
		},
		{
			name: "json",
			factory: (data: TreeChunk) => {
				const cursor = data.cursor();
				cursor.enterNode(0);
				return singleJsonCursor(cursorToJsonObject(cursor));
			},
		},
	];

	for (const { name: cursorName, factory } of cursorSources) {
		describe(`${cursorName} bench`, () => {
			for (const { name, dataFactory: data } of testData) {
				benchmarkIt({
					title: `Sum: '${name}'`,
					...benchmarkDuration({
						benchmarkFnCustom: async (state) => {
							const cursor = factory(data());
							state.timeAllBatches(() => {
								sum(cursor);
							});
						},
					}),
				});
			}

			benchmarkIt({
				title: "Polygon access",
				...benchmarkDuration({
					benchmarkFnCustom: async (state) => {
						const cursor = polygonTree.dataFactory().cursor();
						cursor.enterNode(0);
						state.timeAllBatches(() => {
							let x = 0;
							let y = 0;
							cursor.enterField(EmptyKey);
							for (let inNodes = cursor.firstNode(); inNodes; inNodes = cursor.nextNode()) {
								cursor.enterField(xField);
								cursor.enterNode(0);
								x += cursor.value as number;
								cursor.exitNode();
								cursor.exitField();
								cursor.enterField(yField);
								cursor.enterNode(0);
								y += cursor.value as number;
								cursor.exitNode();
								cursor.exitField();
							}
							cursor.exitField();
							const _result = x + y;
						});
					},
				}),
			});
		});
	}
});
