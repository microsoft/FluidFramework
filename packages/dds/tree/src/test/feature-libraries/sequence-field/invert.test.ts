/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { ChangesetLocalId, RevisionTag } from "../../../core/index.js";
import type { NodeId } from "../../../feature-libraries/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { Changeset } from "../../../feature-libraries/sequence-field/types.js";
import { brand } from "../../../util/index.js";
import { TestChange } from "../../testChange.js";
import { TestNodeId } from "../../testNodeId.js";
import { mintRevisionTag } from "../../utils.js";

import { ChangeMaker as Change, MarkMaker as Mark } from "./testEdits.js";
import {
	testInvert as invertChange,
	assertChangesetsEqual,
	tagChangeInline,
} from "./utils.js";

const tag1: RevisionTag = mintRevisionTag();
const tagForInvert: RevisionTag = mintRevisionTag();

const nodeId1: NodeId = { localId: brand(1) };

const childChange1 = TestNodeId.create(nodeId1, TestChange.mint([0], 1));

function invert(change: Changeset): Changeset {
	return invertChange(tagChangeInline(change, tag1), tagForInvert);
}

export function testInvert(): void {
	describe("Invert", () => {
		it("no changes", () => {
			const input: Changeset = [];
			const expected: Changeset = [];
			const actual = invert(input);
			assertChangesetsEqual(actual, expected);
		});

		it("tombstones", () => {
			const input: Changeset = [Mark.tomb(tag1, brand(0))];
			const expected: Changeset = [Mark.tomb(tag1, brand(0))];
			const actual = invert(input);
			assertChangesetsEqual(actual, expected);
		});

		it("child changes", () => {
			const input = Change.modify(0, nodeId1);
			const expected = Change.modify(0, { ...nodeId1, revision: tag1 });
			const actual = invert(input);
			assertChangesetsEqual(actual, expected);
		});

		it("child changes of removed content", () => {
			const detachEvent = { revision: tag1, localId: brand<ChangesetLocalId>(0) };
			const input = Change.modifyDetached(0, childChange1, detachEvent);
			const actual = invert(input);
			const expected = Change.modifyDetached(
				0,
				{ ...childChange1, revision: tag1 },
				detachEvent,
			);
			assertChangesetsEqual(actual, expected);
		});
	});
}
