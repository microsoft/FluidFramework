/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import {
	type ChangesetLocalId,
	type RevisionInfo,
	revisionMetadataSourceFromInfo,
} from "../../../core/index.js";
// eslint-disable-next-line import-x/no-internal-modules -- Test the internal queue directly.
import { ComposeQueue } from "../../../feature-libraries/sequence-field/compose.js";
// eslint-disable-next-line import-x/no-internal-modules -- Use the queue's input type for test fixtures.
import type { Changeset } from "../../../feature-libraries/sequence-field/types.js";
import { brand } from "../../../util/index.js";
import { mintRevisionTag } from "../../utils.js";

import { MarkMaker as Mark } from "./testEdits.js";

function createComposeQueue(
	baseMarks: Changeset,
	newMarks: Changeset,
	revisions: readonly RevisionInfo[],
): ComposeQueue {
	return new ComposeQueue(
		baseMarks,
		newMarks,
		{
			getNewChangesForBaseDetach: (_id, length) => ({ length, value: undefined }),
			composeAttachDetach: () => assert.fail("Unexpected move composition"),
			sendNewChangesToBaseSourceLocation: () => assert.fail("Unexpected moved child change"),
		},
		revisionMetadataSourceFromInfo(revisions),
	);
}

describe("ComposeQueue", () => {
	describe("tryTakeReusablePrefix", () => {
		const baseRevision = mintRevisionTag();
		const newRevision = mintRevisionTag();
		const revisions = [{ revision: baseRevision }, { revision: newRevision }];

		it("reuses multiple base marks and leaves the rest of the new skip after a detach", () => {
			const baseMarks: Changeset = [
				Mark.attach(1, { revision: baseRevision, localId: brand(0) }),
				Mark.attach(1, { revision: baseRevision, localId: brand(3) }),
				Mark.detach(1, brand(5), { revision: baseRevision }),
			];
			const newMarks: Changeset = [
				{ count: 3 },
				Mark.detach(1, brand(0), { revision: newRevision }),
			];
			const expected: Changeset = [
				Mark.attach(1, { revision: baseRevision, localId: brand(0) }),
				Mark.attach(1, { revision: baseRevision, localId: brand(3) }),
				Mark.detach(1, brand(5), { revision: baseRevision }),
				{ count: 1 },
				Mark.detach(1, brand(0), { revision: newRevision }),
			];
			const queue = createComposeQueue(baseMarks, newMarks, revisions);

			const firstPrefix = queue.tryTakeReusablePrefix();
			assert.deepEqual(firstPrefix, expected.slice(0, 2));
			assert.equal(queue.tryTakeReusablePrefix(), undefined);
			const { baseMark } = queue.pop();
			const remainingPrefix = queue.tryTakeReusablePrefix();
			assert.deepEqual(remainingPrefix, expected.slice(3));
			assert.deepEqual([firstPrefix, baseMark, remainingPrefix].flat(), expected);
			assert.equal(queue.isEmpty(), true);
		});

		it("splits a new mark at the end of a base skip", () => {
			const baseMarks: Changeset = [{ count: 2 }];
			const newMarks: Changeset = [Mark.detach(3, brand(0), { revision: newRevision })];
			const expected: Changeset = [
				Mark.detach(2, brand(0), { revision: newRevision }),
				Mark.detach(1, brand(2), { revision: newRevision }),
			];
			const queue = createComposeQueue(baseMarks, newMarks, revisions);

			const firstPrefix = queue.tryTakeReusablePrefix();
			assert.deepEqual(firstPrefix, expected.slice(0, 1));
			const remainingPrefix = queue.tryTakeReusablePrefix();
			assert.deepEqual(remainingPrefix, expected.slice(1));
			assert.deepEqual([firstPrefix, remainingPrefix].flat(), expected);
			assert.equal(queue.isEmpty(), true);
		});

		it("does not consume a base skip when the new mark targets an empty cell", () => {
			const baseMarks: Changeset = [{ count: 1 }];
			const newMarks: Changeset = [
				Mark.attach(1, { revision: newRevision, localId: brand(0) }),
				Mark.detach(2, brand(1), { revision: newRevision }),
			];
			const expected: Changeset = [
				Mark.attach(1, { revision: newRevision, localId: brand(0) }),
				Mark.detach(1, brand(1), { revision: newRevision }),
				Mark.detach(1, brand(2), { revision: newRevision }),
			];
			const queue = createComposeQueue(baseMarks, newMarks, revisions);

			assert.equal(queue.tryTakeReusablePrefix(), undefined);
			const { newMark } = queue.pop();
			assert.deepEqual(newMark, expected[0]);
			const firstPrefix = queue.tryTakeReusablePrefix();
			assert.deepEqual(firstPrefix, expected.slice(1, 2));
			assert.equal(queue.isEmpty(), false);
			const remainingPrefix = queue.tryTakeReusablePrefix();
			assert.deepEqual(remainingPrefix, expected.slice(2));
			assert.deepEqual([newMark, firstPrefix, remainingPrefix].flat(), expected);
			assert.equal(queue.isEmpty(), true);
		});

		it("does not advance either queue when a child change blocks reuse", () => {
			const childEdit = { count: 1, changes: { localId: brand<ChangesetLocalId>(0) } };
			const skip = { count: 1 };
			for (const { baseMarks, newMarks, expected } of [
				{
					baseMarks: [childEdit],
					newMarks: [skip],
					expected: { baseMark: childEdit, newMark: skip },
				},
				{
					baseMarks: [skip],
					newMarks: [childEdit],
					expected: { baseMark: skip, newMark: childEdit },
				},
			]) {
				const queue = createComposeQueue(baseMarks, newMarks, revisions);

				assert.equal(queue.tryTakeReusablePrefix(), undefined);
				assert.deepEqual(queue.pop(), expected);
				assert.equal(queue.isEmpty(), true);
			}
		});

		it("reuses the base tail after the new queue ends", () => {
			const baseMarks: Changeset = [
				Mark.attach(1, { revision: baseRevision, localId: brand(0) }),
			];
			const newMarks: Changeset = [];
			const expected: Changeset = [
				Mark.attach(1, { revision: baseRevision, localId: brand(0) }),
			];
			const queue = createComposeQueue(baseMarks, newMarks, revisions);

			assert.deepEqual(queue.tryTakeReusablePrefix(), expected);
			assert.equal(queue.tryTakeReusablePrefix(), undefined);
			assert.equal(queue.isEmpty(), true);
		});
	});
});
