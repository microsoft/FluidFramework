/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { validateAssertionError } from "@fluidframework/test-runtime-utils/internal";

import {
	EmptyKey,
	CursorLocationType,
	clonePath,
	type FieldKey,
	type ChunkedCursor,
	type TreeNodeSchemaIdentifier,
	tryGetStringSequence,
} from "../../../core/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { BasicChunk } from "../../../feature-libraries/chunked-forest/basicChunk.js";
import {
	ChunkCursor,
	ChunkSequenceCursor,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/chunked-forest/chunkCursor.js";
// eslint-disable-next-line import-x/no-internal-modules
import { dummyRoot } from "../../../feature-libraries/chunked-forest/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { SequenceChunk } from "../../../feature-libraries/chunked-forest/sequenceChunk.js";
import {
	TreeShape,
	UniformChunk,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/chunked-forest/uniformChunk.js";
import { cursorForStringSequence, type TreeChunk } from "../../../feature-libraries/index.js";
import { numberSchema, stringSchema } from "../../../simple-tree/index.js";
import { brand, StringSequence } from "../../../util/index.js";

import {
	numberSequenceField,
	numericBasicChunk,
	validateChunkCursor,
	WrapperChunk,
} from "./fieldCursorTestUtilities.js";

/**
 * Shared traversal through {@link ChunkCursor} and the field-only contract of {@link ChunkSequenceCursor}.
 * @remarks
 * {@link SequenceChunk} cursor integration is intentionally covered here, alongside mixed-format and nested-sequence traversal.
 * {@link BasicChunk} and {@link UniformChunk} cursor conformance suites remain in `basicChunk.spec.ts` and `uniformChunk.spec.ts`.
 * Editing traversal and sequence write-back are covered in `chunkEditTraversal.spec.ts`.
 */
describe("chunkCursor", () => {
	describe("ChunkSequenceCursor", () => {
		it("exposes an empty root field without inline-node operations", () => {
			const cursor = new ChunkSequenceCursor([]);
			assert.equal(cursor.mode, CursorLocationType.Fields);
			assert.equal(cursor.atChunkRoot(), true);
			assert.equal(cursor.getFieldLength(), 0);
			assert.deepEqual(cursor.getFieldChunks(), []);
			assert.deepEqual(cursor.getFieldPath(), { parent: undefined, field: dummyRoot });
			assert.equal("enterNode" in cursor, false);
		});

		it("forks borrowed field storage and applies path prefixes", () => {
			const chunk = numericBasicChunk(1);
			const chunks = [chunk];
			const key: FieldKey = brand("field");
			const cursor = new ChunkSequenceCursor(chunks, key);
			const fork = cursor.fork();
			assert.notEqual(fork, cursor);
			assert.equal(fork.getFieldChunks(), chunks);
			assert.equal(fork.getFieldKey(), key);
			assert.equal(fork.getFieldLength(), 1);
			assert.equal(chunk.isShared(), false);
			const parent = { parent: undefined, parentField: dummyRoot, parentIndex: 2 };
			assert.deepEqual(cursor.getFieldPath({ parent, rootFieldOverride: EmptyKey }), {
				parent,
				field: EmptyKey,
			});
			assert.deepEqual(fork.getFieldPath(), { parent: undefined, field: key });
			chunk.referenceRemoved();
		});
	});

	describe("ChunkCursor", () => {
		it("forwards string storage through fallback cursors with the enclosing chunk offset", () => {
			const type: TreeNodeSchemaIdentifier = brand(stringSchema.identifier);
			const sequence = StringSequence.fromString("ab");
			const shape = new TreeShape(type, true, []).withTopLevelLength(2);
			const inner = new UniformChunk(shape, ["a", "b"]);
			const wrapped = new (class extends WrapperChunk {
				public override cursor(): ChunkedCursor {
					return cursorForStringSequence(type, sequence, this);
				}
			})(inner);
			const chunk = new SequenceChunk([numericBasicChunk(), wrapped, numericBasicChunk()]);
			const cursor = chunk.cursor();
			cursor.enterNode(0);
			assert.equal(tryGetStringSequence(cursor), undefined);
			assert(cursor.nextNode());
			assert.equal(tryGetStringSequence(cursor), sequence);
			assert.equal(cursor.chunkStart, 1);
			assert.equal(cursor.chunkLength, 2);
			const fork = cursor.fork();
			assert(cursor.nextNode());
			assert.equal(cursor.value, "b");
			assert.equal(tryGetStringSequence(cursor), sequence);
			assert(cursor.nextNode());
			assert.equal(tryGetStringSequence(cursor), undefined);
			assert.equal(tryGetStringSequence(fork), sequence);
			assert.equal(fork.value, "a");
			assert(cursor.seekNodes(-2));
			assert.equal(tryGetStringSequence(cursor), sequence);
			assert.equal(cursor.value, "a");
			cursor.enterField(EmptyKey);
			assert.equal(cursor.firstNode(), false);
			cursor.exitField();
			assert.equal(tryGetStringSequence(cursor), sequence);
			chunk.referenceRemoved();
			inner.referenceRemoved();
		});

		it("keeps local root lengths through inline fields, fallback cursors, forks, and boundary exits", () => {
			const leaf = new TreeShape(brand(numberSchema.identifier), true, []);
			const shape = new TreeShape(brand("parent"), false, [[EmptyKey, leaf, 2]]);
			const uniform = new UniformChunk(shape.withTopLevelLength(3), [1, 2, 3, 4, 5, 6]);
			const local = uniform.cursor();
			local.enterNode(1);
			local.enterField(EmptyKey);
			assert.equal(local.getFieldLength(), 2);
			assert.equal(local.rootLength, 3);
			assert.equal(local.fork().rootLength, 3);
			// This wrapper exposes only a complete cursor, not the local-adapter contract.
			class CompleteCursorOnlyChunk extends WrapperChunk {
				public override cursor(): ReturnType<WrapperChunk["cursor"]> {
					const complete = super.cursor();
					Object.defineProperty(complete, "rootLength", { value: undefined });
					return complete;
				}
			}
			const wrapper = new CompleteCursorOnlyChunk(uniform);
			uniform.referenceRemoved();
			const root = new BasicChunk(
				brand("root"),
				new Map([
					[
						EmptyKey,
						[numericBasicChunk(0), new SequenceChunk([wrapper, numericBasicChunk(7)])],
					],
				]),
			);
			const cursor = root.cursor();
			cursor.enterNode(0);
			cursor.enterField(EmptyKey);
			cursor.enterNode(2);
			cursor.enterField(EmptyKey);
			assert.equal(cursor.getFieldLength(), 2);
			const fork = cursor.fork();
			cursor.enterNode(1);
			assert.equal(cursor.value, 4);
			cursor.exitNode();
			cursor.exitField();
			assert(cursor.nextNode());
			assert.equal(cursor.fieldIndex, 3);
			assert(cursor.nextNode());
			assert.equal(cursor.fieldIndex, 4);
			assert.equal(cursor.value, 7);
			assert(cursor.seekNodes(-3));
			assert.equal(cursor.fieldIndex, 1);
			cursor.enterField(EmptyKey);
			assert(cursor.firstNode());
			assert.equal(cursor.value, 1);
			fork.enterNode(0);
			assert.equal(fork.value, 3);
			fork.exitNode();
			fork.exitField();
			assert(fork.nextNode());
			assert.equal(fork.fieldIndex, 3);
			assert(fork.nextNode());
			assert.equal(fork.fieldIndex, 4);
			assert.equal(fork.value, 7);
			assert.equal(cursor.value, 1);
			cursor.exitNode();
			cursor.exitField();
			cursor.exitNode();
			assert.equal(cursor.getFieldLength(), 5);
			cursor.exitField();
			assert.equal(cursor.nextNode(), false);
			assert.equal(cursor.getFieldLength(), 1);
			root.referenceRemoved();
		});

		it("prepares owned storage before obtaining an adapter and rejects editing forks", () => {
			const original = numericBasicChunk(1);
			const replacement = numericBasicChunk(2);
			const chunks: TreeChunk[] = [original];
			const calls: string[] = [];
			let adapter: ReturnType<BasicChunk["getEditCursor"]> | undefined;
			const cursor = new ChunkCursor(new ChunkSequenceCursor(chunks), {
				prepareChunk: (owned, index) => {
					assert.equal(owned, chunks);
					assert.equal(index, 0);
					calls.push("prepare");
					chunks[0] = replacement;
					original.referenceRemoved();
					return { chunk: replacement, indexOfChunk: 0, indexWithinChunk: 0 };
				},
				cursorForChunk: (chunk) => {
					assert.equal(chunk, replacement);
					assert.equal(original.isUnreferenced(), true);
					calls.push("adapter");
					adapter = replacement.getEditCursor();
					return adapter;
				},
				releaseChunk: () => {
					adapter?.release();
					adapter = undefined;
				},
			});
			assert(cursor.firstNode());
			assert.equal(cursor.value, 2);
			assert.deepEqual(calls, ["prepare", "adapter"]);
			assert.throws(
				() => cursor.fork(),
				validateAssertionError("Editing navigation must not be forked"),
			);
			assert.equal(cursor.restoreOwningField(), 0);
			assert.equal(cursor.getFieldLength(), 1);
			cursor.releaseNavigation();
			assert.throws(() => cursor.value, validateAssertionError("Cursor has been freed"));
			assert.equal(replacement.isUnreferenced(), false);
			replacement.referenceRemoved();
		});

		it("retains specialized inline reads when uniform chunks also support editing", () => {
			class CountingUniformChunk extends UniformChunk {
				public firstNodeCalls = 0;

				public override cursor(): ReturnType<UniformChunk["cursor"]> {
					const localCursor = super.cursor();
					const firstNode = localCursor.firstNode.bind(localCursor);
					localCursor.firstNode = () => {
						this.firstNodeCalls++;
						return firstNode();
					};
					return localCursor;
				}
			}
			const key: FieldKey = brand("value");
			const leaf = new TreeShape(brand(numberSchema.identifier), true, []);
			const shape = new TreeShape(brand("object"), false, [[key, leaf, 1]]);
			const chunk = new CountingUniformChunk(shape.withTopLevelLength(2), [1, 2]);
			const cursor = ChunkCursor.fromChunks([chunk]);
			cursor.enterNode(1);
			cursor.enterField(key);
			assert(cursor.firstNode());
			assert.equal(cursor.value, 2);
			assert.equal(chunk.firstNodeCalls, 1);
			const editor = chunk.getEditCursor();
			assert.equal(editor.getFieldChunks, undefined);
			editor.release();
			chunk.referenceRemoved();
		});

		it("refreshes inline capabilities after reset and releases them on clear without changing forks", () => {
			class ResettableCursor extends ChunkCursor {
				public select(chunk: TreeChunk): void {
					this.reset(new ChunkSequenceCursor([chunk]));
				}

				public clear(): void {
					this.clearTraversal();
				}
			}
			const basic = numericBasicChunk(1);
			const shape = new TreeShape(brand(numberSchema.identifier), true, []);
			const uniform = new UniformChunk(shape.withTopLevelLength(2), [2, 3]);
			const cursor = new ResettableCursor(new ChunkSequenceCursor([basic]));
			assert(cursor.firstNode());
			assert.equal(cursor.value, 1);
			const basicFork = cursor.fork();
			cursor.select(uniform);
			assert.throws(
				() => cursor.value,
				validateAssertionError("Expected an inline-node adapter"),
			);
			assert(cursor.firstNode());
			assert.equal(cursor.value, 2);
			const uniformFork = cursor.fork();
			cursor.clear();
			assert.throws(() => cursor.value, validateAssertionError("Cursor has been freed"));
			assert.equal(basicFork.value, 1);
			assert.equal(uniformFork.value, 2);
			cursor.select(basic);
			assert(cursor.firstNode());
			assert.equal(cursor.value, 1);
			basic.referenceRemoved();
			uniform.referenceRemoved();
		});

		it("atRoot, not nested", () => {
			const chunk: BasicChunk = new BasicChunk(
				brand("Foo"),
				new Map([[EmptyKey, [numericBasicChunk()]]]),
			);
			const cursor = chunk.cursor();
			assert(cursor.atChunkRoot());
			cursor.enterNode(0);
			assert(cursor.atChunkRoot());
			cursor.enterField(EmptyKey);
			assert(!cursor.atChunkRoot());
			cursor.enterNode(0);
			assert(!cursor.atChunkRoot());
		});

		it("atRoot, nested", () => {
			const child0 = numericBasicChunk();
			const child1 = new WrapperChunk(numericBasicChunk());
			const chunk = new SequenceChunk([child0, child1]);
			// The wrapper forwards an ordinary cursor rather than exposing the local-adapter contract.
			const cursor = chunk.cursor();
			assert(cursor.atChunkRoot());
			cursor.enterNode(1);
			assert(cursor.atChunkRoot());
			cursor.enterField(EmptyKey);
			assert(!cursor.atChunkRoot());
		});

		it("getField resolves parent via chunk array index when preceded by a multi-node chunk", () => {
			// A root field with 3 logical nodes split across 2 chunks:
			// chunks[0]: UniformChunk with 2 number nodes.
			// chunks[1]: BasicChunk holding a single subField leaf.
			const numberShape = new TreeShape(brand(numberSchema.identifier), true, []);
			const uniform = new UniformChunk(numberShape.withTopLevelLength(2), [10, 20]);

			const subField: FieldKey = brand("subField");
			const subLeaf = new BasicChunk(brand(numberSchema.identifier), new Map(), 42);
			const trailingBasic = new BasicChunk(
				brand("Trailing"),
				new Map([[subField, [subLeaf]]]),
			);

			const cursor = ChunkCursor.fromChunks([uniform, trailingBasic]);

			// Node index 2 belongs to chunk array index 1 (the trailing BasicChunk).
			cursor.enterNode(2);

			// Field access must use the selected chunk, not index the chunk array by node index.
			cursor.enterField(subField);
			assert.equal(cursor.getFieldLength(), 1);
			cursor.firstNode();
			assert.equal(cursor.value, 42);
		});

		it("getField resolves parent via chunk array index when preceded by two multi-node chunks", () => {
			// Root field with 5 logical nodes across 3 chunks:
			// chunks[0]: UniformChunk with 2 number nodes.
			// chunks[1]: UniformChunk with 2 number nodes.
			// chunks[2]: BasicChunk with a single subField leaf.
			const numberShape = new TreeShape(brand(numberSchema.identifier), true, []);
			const uniformA = new UniformChunk(numberShape.withTopLevelLength(2), [10, 20]);
			const uniformB = new UniformChunk(numberShape.withTopLevelLength(2), [30, 40]);

			const subField: FieldKey = brand("subField");
			const subLeaf = new BasicChunk(brand(numberSchema.identifier), new Map(), 99);
			const trailingBasic = new BasicChunk(
				brand("Trailing"),
				new Map([[subField, [subLeaf]]]),
			);

			const cursor = ChunkCursor.fromChunks([uniformA, uniformB, trailingBasic]);

			// Node index 4 belongs to chunk array index 2 (the trailing BasicChunk).
			cursor.enterNode(4);

			// Field access must use the selected chunk, not index the chunk array by node index.
			cursor.enterField(subField);
			assert.equal(cursor.getFieldLength(), 1);
			cursor.firstNode();
			assert.equal(cursor.value, 99);
		});

		describe("sequence boundaries", () => {
			it("reuses the owning field array while scanning siblings in both directions", () => {
				let fieldLookups = 0;
				class CountedChunk extends BasicChunk {
					public override get fields(): ReadonlyMap<FieldKey, readonly TreeChunk[]> {
						fieldLookups++;
						return super.fields;
					}
				}
				const children = Array.from({ length: 100 }, (_, index) => numericBasicChunk(index));
				const root = new CountedChunk(brand("parent"), new Map([[EmptyKey, children]]));
				const cursor = root.cursor();
				cursor.enterNode(0);
				cursor.enterField(EmptyKey);
				assert(cursor.firstNode());
				for (let index = 0; index < children.length; index++) {
					assert.equal(cursor.value, index);
					assert.equal(cursor.nextNode(), index + 1 < children.length);
				}
				cursor.enterNode(children.length - 1);
				for (let index = children.length - 1; index >= 0; index--) {
					assert.equal(cursor.value, index);
					assert.equal(cursor.seekNodes(-1), index > 0);
				}
				assert(fieldLookups < 10, `Expected bounded field lookups, observed ${fieldLookups}`);
				root.referenceRemoved();
			});

			it("jumps to nodes without scanning through the chunk list", () => {
				let lengthReads = 0;
				class CountedChunk extends UniformChunk {
					public override get topLevelLength(): number {
						lengthReads++;
						return super.topLevelLength;
					}
				}
				const shape = new TreeShape(brand(numberSchema.identifier), true, []);
				const chunks = Array.from(
					{ length: 4096 },
					(_, index) =>
						new CountedChunk(shape.withTopLevelLength(2), [index * 2, index * 2 + 1]),
				);
				const root = new SequenceChunk(chunks);
				const cursor = root.cursor();
				lengthReads = 0;
				// The stride is arbitrary but odd, so positions do not repeat before all 8192 are visited.
				const stride = 7919;
				for (let i = 0; i < 100; i++) {
					const index = (i * stride) % 8192;
					assert.equal(cursor.getFieldLength(), 8192);
					cursor.enterNode(index);
					assert.equal(cursor.value, index);
					const destination = 8191 - index;
					assert(cursor.seekNodes(destination - index));
					assert.equal(cursor.value, destination);
					assert.equal(cursor.fieldIndex, destination);
					cursor.exitNode();
				}
				assert(lengthReads < 1000, `Unexpected sibling scans: ${lengthReads} length reads`);
				root.referenceRemoved();
			});

			it("scans sibling chunks with linear length lookups in both directions", () => {
				let lengthReads = 0;
				/** Counts length queries to detect repeated scans of previously visited sibling chunks. */
				class CountedChunk extends WrapperChunk implements TreeChunk {
					public override get topLevelLength(): number {
						lengthReads++;
						return super.topLevelLength;
					}
				}
				const chunks = Array.from({ length: 200 }, (_, index) => {
					const leaf = numericBasicChunk(index);
					const counted = new CountedChunk(leaf);
					leaf.referenceRemoved();
					return counted;
				});
				const root = new SequenceChunk(chunks);
				const cursor = root.cursor();
				assert(cursor.firstNode());
				for (let index = 0; index < chunks.length; index++) {
					assert.equal(cursor.value, index);
					assert.equal(cursor.nextNode(), index + 1 < chunks.length);
				}
				cursor.enterNode(chunks.length - 1);
				for (let index = chunks.length - 1; index >= 0; index--) {
					assert.equal(cursor.value, index);
					assert.equal(cursor.seekNodes(-1), index > 0);
				}
				assert(
					lengthReads < chunks.length * 20,
					`Expected linear traversal, observed ${lengthReads} length reads`,
				);
				root.referenceRemoved();
			});

			it("skips empty sequence chunks across forward and backward boundaries", () => {
				const root = new SequenceChunk([
					new SequenceChunk([]),
					numericBasicChunk(1),
					new SequenceChunk([new SequenceChunk([])]),
					numericBasicChunk(2),
					new SequenceChunk([]),
				]);
				const cursor = root.cursor();
				assert(cursor.firstNode());
				assert.equal(cursor.value, 1);
				assert(cursor.nextNode());
				assert.equal(cursor.value, 2);
				assert(cursor.seekNodes(-1));
				assert.equal(cursor.value, 1);
				assert.equal(cursor.seekNodes(-1), false);
				assert.equal(cursor.getFieldLength(), 2);
				root.referenceRemoved();
			});

			for (const depth of [1, 4, 8, 64]) {
				it(`preserves logical paths and independent forks through ${depth} sequence layers`, () => {
					const key: FieldKey = brand("child");
					const shape = new TreeShape(brand(numberSchema.identifier), true, []);
					let nested: TreeChunk = new SequenceChunk([
						new UniformChunk(shape.withTopLevelLength(2), [10, 20]),
						new BasicChunk(brand("parent"), new Map([[key, [numericBasicChunk(30)]]])),
					]);
					for (let layer = 0; layer < depth; layer++) {
						nested = new SequenceChunk([nested]);
					}
					const root = new SequenceChunk([
						numericBasicChunk(0),
						nested,
						numericBasicChunk(40),
					]);
					const cursor = root.cursor();
					assert.equal(cursor.getFieldLength(), 5);
					cursor.enterNode(2);
					assert.equal(cursor.value, 20);
					assert.equal(cursor.fieldIndex, 2);
					assert.equal(cursor.chunkStart, 1);
					assert.equal(cursor.chunkLength, 2);
					const fork = cursor.fork();
					assert.equal(cursor.nextNode(), true);
					assert.deepEqual(clonePath(cursor.getPath()), {
						parent: undefined,
						parentField: dummyRoot,
						parentIndex: 3,
					});
					cursor.enterField(key);
					cursor.enterNode(0);
					assert.equal(cursor.value, 30);
					assert.deepEqual(clonePath(cursor.getPath()), {
						parent: { parent: undefined, parentField: dummyRoot, parentIndex: 3 },
						parentField: key,
						parentIndex: 0,
					});
					assert.equal(fork.value, 20);
					assert.equal(fork.seekNodes(-2), true);
					assert.equal(fork.value, 0);
					cursor.exitNode();
					cursor.exitField();
					assert.equal(cursor.nextNode(), true);
					assert.equal(cursor.value, 40);
					assert.equal(cursor.nextNode(), false);
					assert.equal(cursor.getFieldLength(), 5);
					root.referenceRemoved();
				});
			}
			it("root", () => {
				validateChunkCursor(new SequenceChunk([numericBasicChunk(0)]), numberSequenceField(1));
				validateChunkCursor(
					new SequenceChunk([numericBasicChunk(0), numericBasicChunk(1)]),
					numberSequenceField(2),
				);
				validateChunkCursor(
					new SequenceChunk([
						numericBasicChunk(0),
						numericBasicChunk(1),
						numericBasicChunk(2),
					]),
					numberSequenceField(3),
				);
			});

			it("nested", () => {
				validateChunkCursor(
					new SequenceChunk([new SequenceChunk([numericBasicChunk(0)])]),
					numberSequenceField(1),
				);
				validateChunkCursor(
					new SequenceChunk([numericBasicChunk(0), new SequenceChunk([numericBasicChunk(1)])]),
					numberSequenceField(2),
				);
				validateChunkCursor(
					new SequenceChunk([
						new SequenceChunk([numericBasicChunk(0)]),
						new SequenceChunk([numericBasicChunk(1)]),
					]),
					numberSequenceField(2),
				);
				validateChunkCursor(
					new SequenceChunk([
						numericBasicChunk(0),
						new SequenceChunk([
							new SequenceChunk([numericBasicChunk(1), numericBasicChunk(2)]),
						]),
					]),
					numberSequenceField(3),
				);
			});

			it("nested at offset", () => {
				validateChunkCursor(
					new SequenceChunk([numericBasicChunk(0), new SequenceChunk([numericBasicChunk(1)])]),
					numberSequenceField(2),
				);
			});

			it("double nested at offset", () => {
				validateChunkCursor(
					new SequenceChunk([
						numericBasicChunk(0),
						new SequenceChunk([new SequenceChunk([numericBasicChunk(1)])]),
					]),
					numberSequenceField(2),
				);
			});
		});
	});
});
