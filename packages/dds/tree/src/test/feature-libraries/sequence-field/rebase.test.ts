/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { type RevisionTag, makeAnonChange } from "../../../core/index.js";

import type {
	Changeset,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/sequence-field/types.js";
import { brand } from "../../../util/index.js";
import { TestChange } from "../../testChange.js";
import { TestNodeId } from "../../testNodeId.js";
import { mintRevisionTag } from "../../utils.js";

import { ChangeMaker as Change, MarkMaker as Mark, cases } from "./testEdits.js";
import {
	assertChangesetsEqual,
	testRebase as rebaseI,
	tagChangeInline,
	withoutTombstones,
} from "./utils.js";

const tag1: RevisionTag = mintRevisionTag();

function rebase(change: Changeset, base: Changeset): Changeset {
	return rebaseI(makeAnonChange(change), tagChangeInline(base, tag1));
}

export function testRebase(): void {
	describe("Rebase", () => {
		describe("no changes ↷ *", () => {
			// Rebasing over structural edits requires detached node data from the modular rebaser.
			for (const [name, testCase] of Object.entries(cases).filter(([, base]) =>
				base.every((mark) => mark.type === undefined),
			)) {
				it(`no changes ↷ ${name}`, () => {
					const actual = rebase([], testCase);
					assertChangesetsEqual(withoutTombstones(actual), cases.no_change);
				});
			}
		});

		describe("* ↷ no changes", () => {
			for (const [name, testCase] of Object.entries(cases)) {
				it(`${name} ↷ no changes`, () => {
					const actual = rebase(testCase, cases.no_change);
					assertChangesetsEqual(actual, testCase);
				});
			}
		});

		it("modify ↷ modify", () => {
			const child1 = TestNodeId.create({ localId: brand(0) }, TestChange.mint([0], 1));
			const child2 = TestNodeId.create({ localId: brand(1) }, TestChange.mint([0], 2));
			const child3 = TestNodeId.create({ localId: brand(1) }, TestChange.mint([0, 1], 2));

			const change1 = Change.modify(0, child1);
			const change2 = Change.modify(0, child2);
			const expected = Change.modify(0, child3);
			const actual = rebase(change2, change1);
			assertChangesetsEqual(actual, expected);
		});

		it("insert ↷ modify", () => {
			const actual = rebase(cases.insert, cases.modify);
			assertChangesetsEqual(actual, cases.insert);
		});

		it("modify insert ↷ modify", () => {
			const actual = rebase(cases.modify_insert, cases.modify);
			assertChangesetsEqual(actual, cases.modify_insert);
		});

		it("remove ↷ modify", () => {
			const actual = rebase(cases.remove, cases.modify);
			assertChangesetsEqual(actual, cases.remove);
		});

		it("revive ↷ modify", () => {
			const child1 = TestNodeId.create({ localId: brand(0) }, TestChange.mint([0], 1));
			const child2 = TestNodeId.create({ localId: brand(1) }, TestChange.mint([0], 2));
			const child3 = TestNodeId.create({ localId: brand(2) }, TestChange.mint([0], 3));

			const revive = [
				Mark.revive(2, { revision: tag1, localId: brand(0) }),
				Mark.skip(2),
				Mark.revive(2, { revision: tag1, localId: brand(2) }),
				Mark.skip(4),
				Mark.revive(2, { revision: tag1, localId: brand(4) }),
			];
			const mods = [
				Mark.modify(child1),
				Mark.skip(2),
				Mark.modify(child2),
				Mark.skip(5),
				Mark.modify(child3),
			];
			const actual = rebase(revive, mods);
			assertChangesetsEqual(actual, revive);
		});
	});
}
