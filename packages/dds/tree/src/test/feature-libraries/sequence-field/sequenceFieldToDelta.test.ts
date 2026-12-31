/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert, fail } from "node:assert";

import { deepFreeze } from "@fluidframework/test-runtime-utils/internal";

import {
	type ChangesetLocalId,
	type DeltaDetachedNodeId,
	type DeltaFieldChanges,
	type DeltaFieldMap,
	type DeltaMark,
	type FieldKey,
	type RevisionTag,
	tagChange,
} from "../../../core/index.js";
import { type NodeId, SequenceField as SF } from "../../../feature-libraries/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { sequenceFieldToDelta } from "../../../feature-libraries/sequence-field/sequenceFieldToDelta.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { Changeset } from "../../../feature-libraries/sequence-field/types.js";
import { brand } from "../../../util/index.js";
import { TestChange } from "../../testChange.js";
import { TestNodeId } from "../../testNodeId.js";
import { assertFieldChangesEqual, mintRevisionTag } from "../../utils.js";

import { ChangeMaker as Change, MarkMaker as Mark } from "./testEdits.js";
import { inlineRevision, toDelta } from "./utils.js";

const moveId = brand<ChangesetLocalId>(4242);
const moveId2 = brand<ChangesetLocalId>(4343);
const tag: RevisionTag = mintRevisionTag();
const tag1: RevisionTag = mintRevisionTag();
const tag2: RevisionTag = mintRevisionTag();
const fooField = brand<FieldKey>("foo");
const cellId = { revision: tag1, localId: brand<ChangesetLocalId>(0) };
const deltaNodeId: DeltaDetachedNodeId = { major: cellId.revision, minor: cellId.localId };

function toDeltaShallow(change: Changeset): DeltaFieldChanges {
	deepFreeze(change);
	return sequenceFieldToDelta(change, () => fail("Unexpected call to child ToDelta"));
}

const nodeId1: NodeId = { localId: brand(1) };
const childChange1 = TestNodeId.create(nodeId1, TestChange.mint([0], 1));
const childChange1Delta = TestChange.toDelta(tagChange(childChange1.testChange, tag));
const detachId = { major: tag, minor: 42 };

export const emptyFieldChanges: DeltaFieldChanges = { marks: [] };

export function testToDelta(): void {
	describe("toDelta", () => {
		it("empty mark list", () => {
			const actual = toDeltaShallow([]);
			assert.deepEqual(actual, emptyFieldChanges);
		});

		it("child change", () => {
			const actual = toDelta(inlineRevision(Change.modify(0, childChange1), tag));
			const expected: DeltaFieldChanges = { marks: [{ count: 1, fields: childChange1Delta }] };
			assert.deepEqual(actual, expected);
		});

		it("child change under removed node", () => {
			const modify = [Mark.modify(childChange1, { revision: tag, localId: brand(42) })];
			const actual = toDelta(inlineRevision(modify, tag));
			assertFieldChangesEqual(actual, emptyFieldChanges);
		});

		it("empty child change", () => {
			const actual = toDelta(
				Change.modify(0, TestNodeId.create(nodeId1, TestChange.emptyChange)),
			);
			assert.deepEqual(actual, emptyFieldChanges);
		});

		it.skip("insert", () => {
			const changeset = Change.insert(0, 1, tag);
			const expected = {
				local: { marks: [{ count: 1, attach: { major: tag, minor: 0 } }] },
			};
			const actual = toDelta(changeset);
			assert.deepStrictEqual(actual, expected);
		});

		it.skip("revive => restore", () => {
			const changeset = Change.revive(0, 1, { revision: tag, localId: brand(0) }, tag2);
			const actual = toDelta(changeset);
			const expected: DeltaFieldChanges = {
				marks: [
					{
						count: 1,
						attach: { major: tag, minor: 0 },
					},
				],
			};
			assertFieldChangesEqual(actual, expected);
		});

		it.skip("revive and modify => restore and modify", () => {
			const nodeId: NodeId = { localId: brand(0) };
			const changeset = [
				Mark.revive(1, { revision: tag, localId: brand(0) }, { changes: nodeId }),
			];
			const fieldChanges = new Map([[fooField, emptyFieldChanges]]);
			const deltaFromChild = (child: NodeId): DeltaFieldMap => {
				assert.deepEqual(child, nodeId);
				return fieldChanges;
			};
			const actual = sequenceFieldToDelta(changeset, deltaFromChild);
			const expected: DeltaFieldChanges = {
				marks: [
					{
						count: 1,
						attach: { major: tag, minor: 0 },
					},
				],
			};
			assertFieldChangesEqual(actual, expected);
		});

		it("remove", () => {
			const changeset = [Mark.detach(10, brand(42))];
			const expected: DeltaFieldChanges = {
				marks: [
					{
						count: 10,
						detach: detachId,
					},
				],
			};
			const actual = toDelta(inlineRevision(changeset, tag));
			assert.deepStrictEqual(actual, expected);
		});

		it.skip("remove with override", () => {
			const detachIdOverride: SF.CellId = { revision: tag2, localId: brand(1) };
			const changeset = [Mark.detach(10, brand(42), { cellRename: detachIdOverride })];
			const expected: DeltaFieldChanges = {
				marks: [
					{
						count: 10,
						detach: { major: tag2, minor: 1 },
					},
				],
			};
			const actual = toDelta(inlineRevision(changeset, tag));
			assert.deepStrictEqual(actual, expected);
		});

		it("move", () => {
			const changeset = [
				{ count: 42 },
				Mark.moveOut(10, moveId),
				{ count: 8 },
				Mark.moveIn(10, moveId),
			];
			const moveOut: DeltaMark = {
				detach: { minor: moveId },
				count: 10,
			};
			const moveIn: DeltaMark = {
				attach: { minor: moveId },
				count: 10,
			};
			const expected: DeltaFieldChanges = {
				marks: [{ count: 42 }, moveOut, { count: 8 }, moveIn],
			};
			const actual = toDelta(changeset);
			assert.deepStrictEqual(actual, expected);
		});

		it("multiple moves from different revisions", () => {
			const changeset = [
				Mark.moveOut(10, { revision: tag1, localId: moveId }),
				Mark.moveIn(10, { revision: tag1, localId: moveId }),
				Mark.moveOut(2, { revision: tag2, localId: moveId }),
				Mark.moveIn(2, { revision: tag2, localId: moveId }),
				Mark.moveOut(3, { revision: tag1, localId: moveId2 }),
				Mark.moveIn(3, { revision: tag1, localId: moveId2 }),
			];
			const moveOut1: DeltaMark = {
				detach: { major: tag1, minor: moveId },
				count: 10,
			};
			const moveIn1: DeltaMark = {
				attach: { major: tag1, minor: moveId },
				count: 10,
			};
			const moveOut2: DeltaMark = {
				detach: { major: tag2, minor: moveId },
				count: 2,
			};
			const moveIn2: DeltaMark = {
				attach: { major: tag2, minor: moveId },
				count: 2,
			};
			const moveOut3: DeltaMark = {
				detach: { major: tag1, minor: moveId2 },
				count: 3,
			};
			const moveIn3: DeltaMark = {
				attach: { major: tag1, minor: moveId2 },
				count: 3,
			};
			const expected: DeltaFieldChanges = {
				marks: [moveOut1, moveIn1, moveOut2, moveIn2, moveOut3, moveIn3],
			};
			const actual = toDelta(changeset);
			assert.deepStrictEqual(actual, expected);
		});

		it("multiple changes", () => {
			const changeset: Changeset = [
				Mark.detach(10, brand(42)),
				{ count: 3 },
				Mark.attach(1, brand(52)),
				{ count: 1 },
				Mark.modify(childChange1),
			];
			const del: DeltaMark = {
				count: 10,
				detach: detachId,
			};
			const ins: DeltaMark = {
				count: 1,
				attach: { major: tag, minor: 52 },
			};
			const expected: DeltaFieldChanges = {
				marks: [del, { count: 3 }, ins, { count: 1 }, { count: 1, fields: childChange1Delta }],
			};
			const actual = toDelta(inlineRevision(changeset, tag));
			assert.deepStrictEqual(actual, expected);
		});

		it("insert and modify => insert", () => {
			const changeset = [Mark.attach(1, brand(0), { changes: childChange1 })];
			const buildId = { major: tag, minor: 0 };
			const expected: DeltaFieldChanges = { marks: [{ count: 1, attach: buildId }] };
			const actual = toDelta(inlineRevision(changeset, tag));
			assertFieldChangesEqual(actual, expected);
		});

		it("modify and remove => remove", () => {
			const changeset = [Mark.detach(1, brand(42), { changes: childChange1 })];
			const expected: DeltaFieldChanges = {
				marks: [{ count: 1, detach: detachId, fields: childChange1Delta }],
			};
			const actual = toDelta(inlineRevision(changeset, tag));
			assertFieldChangesEqual(actual, expected);
		});

		it("modify and move-out => move-out", () => {
			const changeset = [Mark.moveOut(1, moveId, { changes: childChange1 })];
			const expected: DeltaFieldChanges = {
				marks: [
					{ count: 1, detach: { major: tag, minor: moveId }, fields: childChange1Delta },
				],
			};
			const actual = toDelta(inlineRevision(changeset, tag));
			assertFieldChangesEqual(actual, expected);
		});

		it("insert and modify w/ move-in => insert", () => {
			const nodeId: NodeId = { localId: brand(0) };

			const changeset = [Mark.attach(1, brand(0), { changes: nodeId })];
			const nestedMoveDelta = new Map([
				[fooField, { marks: [{ attach: { minor: moveId }, count: 42 }] }],
			]);
			const buildId = { minor: 0 };
			const expected: DeltaFieldChanges = { marks: [{ count: 1, attach: buildId }] };
			const deltaFromChild = (child: NodeId): DeltaFieldMap => {
				assert.deepEqual(child, nodeId);
				return nestedMoveDelta;
			};
			const actual = sequenceFieldToDelta(changeset, deltaFromChild);
			assertFieldChangesEqual(actual, expected);
		});

		describe("Transient changes", () => {
			// TODO: Should test revives and returns in addition to inserts and moves
			it("insert & remove", () => {
				const changeset = [Mark.detach(2, brand(2), { cellId: { localId: brand(0) } })];
				const delta = toDelta(changeset);
				assertFieldChangesEqual(delta, emptyFieldChanges);
			});

			it("insert & move", () => {
				const [moveOut, moveIn] = Mark.move(2, brand(2));
				const changeset: Changeset = [
					{ ...moveOut, cellId: { localId: brand(0) } },
					{ count: 1 },
					moveIn,
				];
				const delta = toDelta(changeset);
				const buildId = { minor: 0 };
				const id = { minor: 2 };
				const expected: DeltaFieldChanges = {
					marks: [{ count: 1 }, { count: 2, attach: id }],
				};
				assertFieldChangesEqual(delta, expected);
			});

			it("move & remove", () => {
				const [moveOut, moveIn] = Mark.move(2, brand(0));
				const changeset = [moveOut, { count: 1 }, Mark.rename(2, brand(2), brand(4))];
				const delta = toDelta(changeset);

				const id = { minor: 0 };
				const expected: DeltaFieldChanges = { marks: [{ count: 2, detach: id }] };
				assertFieldChangesEqual(delta, expected);
			});

			it("insert & move & remove", () => {
				const [moveOut, moveIn] = Mark.move(2, brand(2));
				const changeset: Changeset = [
					Mark.rename(2, brand(0), brand(2)),
					{ count: 1 },
					Mark.rename(2, brand(4), brand(6)),
				];
				const delta = toDelta(changeset);
				assertFieldChangesEqual(delta, emptyFieldChanges);
			});

			it.skip("move & move & move", () => {
				const changeset = [
					Mark.moveOut(2, brand(0)),
					{ count: 1 },
					Mark.rename(2, brand(2), brand(2)),
					Mark.rename(2, brand(4), brand(4)),
					{ count: 1 },
					Mark.moveIn(2, brand(4)),
				];
				const delta = toDelta(changeset);

				const id = { minor: 0 };
				const expected: DeltaFieldChanges = {
					marks: [
						{ count: 2, detach: id },
						{ count: 1 },
						{ count: 1 },
						{ count: 2, attach: id },
					],
				};
				assertFieldChangesEqual(delta, expected);
			});
		});

		it("move removed node", () => {
			const move = [
				Mark.moveIn(1, brand(0)),
				{ count: 1 },
				Mark.moveOut(1, brand(0), { cellId }),
			];

			const actual = toDelta(move);
			const expected: DeltaFieldChanges = { marks: [{ count: 1, attach: { minor: 0 } }] };
			assertFieldChangesEqual(actual, expected);
		});

		describe("Idempotent changes", () => {
			it("remove", () => {
				const deletion = [Mark.detach(1, brand(0), { cellId })];
				const actual = toDelta(inlineRevision(deletion, tag));
				assertFieldChangesEqual(actual, emptyFieldChanges);
			});

			it("modify and remove", () => {
				const deletion = [Mark.detach(1, brand(0), { cellId, changes: childChange1 })];
				const actual = toDelta(inlineRevision(deletion, tag));
				assertFieldChangesEqual(actual, emptyFieldChanges);
			});

			it("redundant revive", () => {
				const changeset = [
					Mark.pin(1, brand(0)),
					Mark.pin(1, brand(1), { changes: childChange1 }),
				];
				const actual = toDelta(inlineRevision(changeset, tag));
				const expected: DeltaFieldChanges = {
					marks: [{ count: 1 }, { count: 1, fields: childChange1Delta }],
				};
				assertFieldChangesEqual(actual, expected);
			});
		});
	});
}
