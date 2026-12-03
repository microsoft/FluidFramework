/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { type RevisionInfo, type RevisionTag, makeAnonChange } from "../../../core/index.js";
import type { NodeId, SequenceField as SF } from "../../../feature-libraries/index.js";

// eslint-disable-next-line import-x/no-internal-modules
import { isDetach, isPin } from "../../../feature-libraries/sequence-field/utils.js";
import { brand } from "../../../util/index.js";
import { TestChange } from "../../testChange.js";
import { TestNodeId } from "../../testNodeId.js";
import { mintRevisionTag } from "../../utils.js";

import { cases, ChangeMaker as Change, MarkMaker as Mark } from "./testEdits.js";
import {
	areComposable,
	assertChangesetsEqual,
	testCompose as compose,
	composeNoVerify,
	shallowCompose,
	tagChangeInline,
} from "./utils.js";

const tag1: RevisionTag = mintRevisionTag();
const tag2: RevisionTag = mintRevisionTag();
const tag3: RevisionTag = mintRevisionTag();
const tag4: RevisionTag = mintRevisionTag();
const revInfos: RevisionInfo[] = [
	{ revision: tag1 },
	{ revision: tag2 },
	{ revision: tag3 },
	{ revision: tag4 },
];

export function testCompose(): void {
	describe("Compose", () => {
		describe("associativity of triplets", () => {
			const entries = Object.entries(cases);
			// A and B each act as the base of a composition. The test manager cannot
			// look up detached node changes for detaches or pins in the base.
			const bases = entries.filter(
				([, change]) => !change.some((mark) => isDetach(mark) || isPin(mark)),
			);
			for (const a of bases) {
				const taggedA = tagChangeInline(a[1], tag1);
				for (const b of bases) {
					const taggedB = tagChangeInline(b[1], tag2);
					for (const c of entries) {
						const taggedC = tagChangeInline(c[1], tag3);
						const title = `((${a[0]}, ${b[0]}), ${c[0]}) === (${a[0]}, (${b[0]}, ${c[0]}))`;
						if (!areComposable([taggedA, taggedB, taggedC])) {
							continue;
						}
						it(title, () => {
							const ab = composeNoVerify([taggedA, taggedB]);
							const left = composeNoVerify([makeAnonChange(ab), taggedC], revInfos);
							const bc = composeNoVerify([taggedB, taggedC]);
							const right = composeNoVerify([taggedA, makeAnonChange(bc)], revInfos);
							assertChangesetsEqual(left, right, true);
						});
					}
				}
			}
		});

		it("no changes", () => {
			const actual = shallowCompose([]);
			assertChangesetsEqual(actual, cases.no_change);
		});

		it("populates cell revision info", () => {
			const tomb = tagChangeInline([Mark.tomb(tag1, brand(0))], tag2);
			const insert = tagChangeInline([Mark.attach(1, brand(0))], tag1);
			const expected = [Mark.attach(1, { revision: tag1, localId: brand(0) })];
			const actual = shallowCompose([tomb, insert]);
			assert.deepEqual(actual, expected);
		});

		it("modify ○ modify", () => {
			const childChangeA = TestNodeId.create({ localId: brand(0) }, TestChange.mint([0], 1));
			const childChangeB = TestNodeId.create(
				{ localId: brand(1) },
				TestChange.mint([0, 1], 2),
			);
			const childChangeAB = TestNodeId.composeChild(childChangeA, childChangeB);
			const modifyA = [Mark.modify(childChangeA)];
			const modifyB = [Mark.modify(childChangeB)];
			const expected = [Mark.modify(childChangeAB)];
			const actual = compose([makeAnonChange(modifyA), makeAnonChange(modifyB)]);
			assertChangesetsEqual(actual, expected);
		});

		it("modify ○ remove", () => {
			const changes = TestNodeId.create({ localId: brand(1) }, TestChange.mint([0, 1], 2));

			const modify = Change.modify(0, changes);
			const deletion = Change.remove(0, 1, tag1);
			const actual = shallowCompose([makeAnonChange(modify), makeAnonChange(deletion)]);
			const expected = [Mark.detach(1, brand(0), { changes, revision: tag1 })];
			assertChangesetsEqual(actual, expected);
		});

		it("modify ○ insert", () => {
			const childChange = TestNodeId.create({ localId: brand(3) }, TestChange.mint([0, 1], 2));

			const modify = Change.modify(0, childChange);
			const insert = Change.insert(0, 1, tag1, { localId: brand(2), revision: tag1 });
			const expected = [
				Mark.attach(1, { localId: brand(2), revision: tag1 }, { revision: tag1 }),
				Mark.modify(childChange),
			];
			const actual = shallowCompose([makeAnonChange(modify), makeAnonChange(insert)]);
			assertChangesetsEqual(actual, expected);
		});

		it("revive ○ insert", () => {
			const revive = Change.revive(0, 5, { revision: tag1, localId: brand(0) }, tag1);
			const insert = Change.insert(0, 1, tag2, { localId: brand(2), revision: tag2 });
			// TODO: test with merge-right policy as well
			const expected = [
				Mark.attach(1, { localId: brand(2), revision: tag2 }, { revision: tag2 }),
				Mark.revive(5, { revision: tag1, localId: brand(0) }, { revision: tag1 }),
			];
			const actual = shallowCompose([makeAnonChange(revive), makeAnonChange(insert)]);
			assertChangesetsEqual(actual, expected);
		});

		it("insert ○ insert", () => {
			const insertA = [
				Mark.attach(1, brand(1), { revision: tag1 }),
				{ count: 2 },
				Mark.attach(2, brand(2), { revision: tag2 }),
			];

			const insertB = [
				Mark.attach(1, brand(4), { revision: tag3 }),
				{ count: 4 },
				Mark.attach(1, brand(5), { revision: tag4 }),
			];
			const actual = shallowCompose(
				[makeAnonChange(insertA), makeAnonChange(insertB)],
				revInfos,
			);
			const expected = [
				Mark.attach(1, brand(4), { revision: tag3 }),
				Mark.attach(1, brand(1), { revision: tag1 }),
				{ count: 2 },
				Mark.attach(1, brand(2), { revision: tag2 }),
				Mark.attach(1, brand(5), { revision: tag4 }),
				Mark.attach(1, brand(3), { revision: tag2 }),
			];
			assertChangesetsEqual(actual, expected);
		});

		it("modify ○ revive", () => {
			const childChange = TestNodeId.create({ localId: brand(1) }, TestChange.mint([0, 1], 2));

			const modify = Change.modify(0, childChange);
			const revive = Change.revive(0, 2, { revision: tag1, localId: brand(0) }, tag1);
			const expected = [
				Mark.revive(2, { revision: tag1, localId: brand(0) }, { revision: tag1 }),
				Mark.modify(childChange),
			];
			const actual = shallowCompose([makeAnonChange(modify), makeAnonChange(revive)]);
			assertChangesetsEqual(actual, expected);
		});

		it("reviveAA ○ reviveB => BAA", () => {
			const reviveAA = [
				Mark.tomb(tag2),
				Mark.revive(2, { revision: tag1, localId: brand(1) }, { revision: tag2 }),
			];
			const reviveB = Change.revive(0, 1, { revision: tag2, localId: brand(0) }, tag2);
			const expected = [
				Mark.revive(1, { revision: tag2, localId: brand(0) }, { revision: tag2 }),
				Mark.revive(2, { revision: tag1, localId: brand(1) }, { revision: tag2 }),
			];
			const actual = shallowCompose([makeAnonChange(reviveAA), makeAnonChange(reviveB)]);
			assertChangesetsEqual(actual, expected);
		});

		it("reviveA ○ reviveBB => BAB", () => {
			const reviveA = [
				Mark.tomb(tag2),
				Mark.revive(1, { revision: tag1, localId: brand(1) }, { revision: tag2 }),
				Mark.tomb(tag2, brand(1)),
			];
			const reviveB1 = Change.revive(0, 1, { revision: tag2, localId: brand(0) }, tag2);
			const reviveB2 = Change.revive(2, 1, { revision: tag2, localId: brand(1) }, tag2);
			const expected = [
				Mark.revive(1, { revision: tag2, localId: brand(0) }, { revision: tag2 }),
				Mark.revive(1, { revision: tag1, localId: brand(1) }, { revision: tag2 }),
				Mark.revive(1, { revision: tag2, localId: brand(1) }, { revision: tag2 }),
			];
			const actual = shallowCompose([
				makeAnonChange(reviveA),
				makeAnonChange(reviveB1),
				makeAnonChange(reviveB2),
			]);
			assertChangesetsEqual(actual, expected);
		});

		it("reviveAA ○ reviveB => AAB", () => {
			const reviveA = [
				Mark.revive(2, { revision: tag1, localId: brand(0) }, { revision: tag1 }),
				Mark.tomb(tag2),
			];
			const reviveB = Change.revive(2, 1, { revision: tag2, localId: brand(0) }, tag2);
			const expected = [
				Mark.revive(2, { revision: tag1, localId: brand(0) }, { revision: tag1 }),
				Mark.revive(1, { revision: tag2, localId: brand(0) }, { revision: tag2 }),
			];
			const actual = shallowCompose([makeAnonChange(reviveA), makeAnonChange(reviveB)]);
			assertChangesetsEqual(actual, expected);
		});

		it("revive ○ redundant revive", () => {
			const reviveA = Change.revive(0, 2, { revision: tag1, localId: brand(0) }, tag1);
			const reviveB = Change.pin(0, 2, { revision: tag1, localId: brand(0) }, tag1);
			const expected = [
				Mark.revive(2, { revision: tag1, localId: brand(0) }, { revision: tag1 }),
			];
			const actual = shallowCompose([tagChangeInline(reviveA, tag2), makeAnonChange(reviveB)]);
			assertChangesetsEqual(actual, expected);
		});

		it("modify ○ return", () => {
			const changes = TestNodeId.create(
				{ revision: tag3, localId: brand(2) },
				TestChange.mint([], 42),
			);
			const modify = tagChangeInline(Change.modify(3, changes), tag3);
			const ret = tagChangeInline(
				Change.return(
					3,
					2,
					0,
					{ revision: tag1, localId: brand(2) },
					{ revision: tag1, localId: brand(0) },
					tag4,
				),
				tag4,
			);
			const actual = shallowCompose([modify, ret]);
			const expected = [
				Mark.returnTo(
					2,
					{ revision: tag4, localId: brand(0) },
					{ revision: tag1, localId: brand(0) },
				),
				{ count: 3 },
				Mark.moveOut(1, brand(0), {
					revision: tag4,
					changes,
					cellRename: { revision: tag1, localId: brand(2) },
				}),
				Mark.moveOut(1, brand(1), {
					revision: tag4,
					cellRename: { revision: tag1, localId: brand(3) },
				}),
			];
			assertChangesetsEqual(actual, expected);
		});

		it("adjacent detached modifies 1", () => {
			// Starting state [A B]
			// Revision 1 removes A
			// Revision 2 removes B
			// Revision 3 modifies A
			// Revision 4 modifies B
			const nodeChange1: NodeId = { revision: tag3, localId: brand(1) };
			const nodeChange2: NodeId = { revision: tag4, localId: brand(2) };
			const detach1: SF.CellId = { revision: tag1, localId: brand(0) };
			const detach2: SF.CellId = { revision: tag2, localId: brand(0) };

			const modify1 = [Mark.modify(nodeChange1, detach1), Mark.tomb(tag2)];
			const modify2 = [Mark.modify(nodeChange2, detach2)];
			const actual = shallowCompose([
				tagChangeInline(modify1, tag3),
				tagChangeInline(modify2, tag4),
			]);

			const expected = [Mark.modify(nodeChange1, detach1), Mark.modify(nodeChange2, detach2)];

			assertChangesetsEqual(actual, expected);
		});

		it("adjacent detached modifies 2", () => {
			// Starting state [A B]
			// Revision 1 removes B
			// Revision 2 removes A
			// Revision 3 modifies B
			// Revision 4 modifies A
			const nodeChange1: NodeId = { revision: tag3, localId: brand(2) };
			const nodeChange2: NodeId = { revision: tag4, localId: brand(3) };
			const detach1: SF.CellId = { revision: tag1, localId: brand(1) };
			const detach2: SF.CellId = { revision: tag2, localId: brand(0) };

			const modify1 = [Mark.tomb(tag2), Mark.modify(nodeChange1, detach1)];
			const modify2 = [Mark.modify(nodeChange2, detach2)];
			const actual = shallowCompose([
				tagChangeInline(modify1, tag3),
				tagChangeInline(modify2, tag4),
			]);

			const expected = [Mark.modify(nodeChange2, detach2), Mark.modify(nodeChange1, detach1)];

			assertChangesetsEqual(actual, expected);
		});

		it("adjacent detached modifies 3", () => {
			// Starting state [A B]
			// Revision 1 removes A
			// Revision 2 removes B
			// Revision 3 modifies B
			// Revision 4 modifies A
			const nodeChange1: NodeId = { revision: tag3, localId: brand(2) };
			const nodeChange2: NodeId = { revision: tag4, localId: brand(3) };
			const detach1: SF.CellId = { revision: tag1, localId: brand(0) };
			const detach2: SF.CellId = { revision: tag2, localId: brand(0) };

			const modify1 = [Mark.modify(nodeChange1, detach2)];
			const modify2 = [Mark.modify(nodeChange2, detach1), Mark.tomb(tag2)];
			const actual = shallowCompose([
				tagChangeInline(modify1, tag3),
				tagChangeInline(modify2, tag4),
			]);

			const expected = [Mark.modify(nodeChange2, detach1), Mark.modify(nodeChange1, detach2)];

			assertChangesetsEqual(actual, expected);
		});

		it("adjacent detached modifies 4", () => {
			// Starting state [A B]
			// Revision 1 removes B
			// Revision 2 removes A
			// Revision 3 modifies A
			// Revision 4 modifies B
			const nodeChange1: NodeId = { revision: tag3, localId: brand(2) };
			const nodeChange2: NodeId = { revision: tag4, localId: brand(3) };

			const detach1: SF.CellId = { revision: tag1, localId: brand(1) };
			const detach2: SF.CellId = { revision: tag2, localId: brand(0) };

			const modify1 = [Mark.modify(nodeChange1, detach2)];
			const modify2 = [Mark.tomb(tag2), Mark.modify(nodeChange2, detach1)];
			const actual = shallowCompose([
				tagChangeInline(modify1, tag3),
				tagChangeInline(modify2, tag4),
			]);

			const expected = [Mark.modify(nodeChange1, detach2), Mark.modify(nodeChange2, detach1)];

			assertChangesetsEqual(actual, expected);
		});

		describe("empty cell ordering", () => {
			const tombA = Mark.tomb(tag1, brand(1));
			const tombB = Mark.tomb(tag1, brand(2));

			const nodeIdA: NodeId = { revision: tag1, localId: brand(4) };
			const nodeIdB: NodeId = { revision: tag1, localId: brand(5) };

			describe("cells named in the same earlier revision", () => {
				it("A ○ A", () => {
					const id1: NodeId = { revision: tag2, localId: brand(0) };
					const id2: NodeId = { revision: tag3, localId: brand(1) };

					const markA = Mark.modify(TestNodeId.create(id1, TestChange.mint([], 1)), {
						revision: tag1,
						localId: brand(1),
					});
					const markB = Mark.modify(TestNodeId.create(id2, TestChange.mint([1], 2)), {
						revision: tag1,
						localId: brand(1),
					});

					const changeX = tagChangeInline([markA], tag2);
					const changeY = tagChangeInline([markB], tag3);
					const composedAB = compose([changeX, changeY]);

					const expected = [
						Mark.modify(TestNodeId.create(id1, TestChange.mint([], [1, 2])), {
							revision: tag1,
							localId: brand(1),
						}),
					];
					assertChangesetsEqual(composedAB, expected);
				});

				it("A ○ B", () => {
					const markA = Mark.modify(nodeIdA, { revision: tag1, localId: brand(1) });
					const markB = Mark.modify(nodeIdB, { revision: tag1, localId: brand(2) });

					const changeA = tagChangeInline([markA, tombB], tag2);
					const changeB = tagChangeInline([tombA, markB], tag3);
					const composedAB = shallowCompose([changeA, changeB]);

					const expected = [markA, markB];
					assertChangesetsEqual(composedAB, expected);
				});

				it("B ○ A", () => {
					const markA = Mark.modify(nodeIdA, { revision: tag1, localId: brand(1) });
					const markB = Mark.modify(nodeIdB, { revision: tag1, localId: brand(2) });

					const changeA = tagChangeInline([markA, tombB], tag2);
					const changeB = tagChangeInline([tombA, markB], tag3);
					const composedBA = shallowCompose([changeB, changeA]);

					const expected = [markA, markB];
					assertChangesetsEqual(composedBA, expected);
				});
			});

			describe("cells named in different earlier revisions", () => {
				it("older A ○ newer B", () => {
					const markA = Mark.modify(nodeIdA, { revision: tag1, localId: brand(1) });
					const markB = Mark.modify(nodeIdB, {
						revision: tag2,
						localId: brand(2),
					});

					const changeX = tagChangeInline([markA, Mark.tomb(tag2, brand(2))], tag3);
					const changeY = tagChangeInline([markB], tag4);
					const composedXY = shallowCompose([changeX, changeY]);

					const expected = [markA, markB];
					assertChangesetsEqual(composedXY, expected);
				});

				it("newer A ○ older B", () => {
					const markA = Mark.modify(nodeIdA, {
						revision: tag2,
						localId: brand(1),
					});
					const markB = Mark.modify(nodeIdB, { revision: tag1, localId: brand(2) });

					const changeX = tagChangeInline([markA], tag3);
					const changeY = tagChangeInline([Mark.tomb(tag2, brand(1)), markB], tag4);
					const composedXY = shallowCompose([changeX, changeY]);

					const expected = [markA, markB];
					assertChangesetsEqual(composedXY, expected);
				});

				it("older B ○ newer A", () => {
					const markB = Mark.modify(nodeIdB, { revision: tag1, localId: brand(2) });
					const markA = Mark.modify(nodeIdA, {
						revision: tag2,
						localId: brand(1),
					});

					const changeX = tagChangeInline([Mark.tomb(tag2, brand(1)), markB], tag3);
					const changeY = tagChangeInline([markA], tag4);
					const composedXY = shallowCompose([changeX, changeY]);

					const expected = [markA, markB];
					assertChangesetsEqual(composedXY, expected);
				});

				it("newer B ○ older A", () => {
					const markB = Mark.modify(nodeIdB, {
						revision: tag2,
						localId: brand(2),
					});
					const markA = Mark.modify(nodeIdA, { revision: tag1, localId: brand(1) });

					const changeX = tagChangeInline([markB], tag3);
					const changeY = tagChangeInline([markA, Mark.tomb(tag2, brand(2))], tag4);
					const composedXY = shallowCompose([changeX, changeY]);

					const expected = [markA, markB];
					assertChangesetsEqual(composedXY, expected);
				});
			});

			describe("both cells named in their own change", () => {
				it("B ○ A - no tombs", () => {
					const cellA = Mark.attach(1, {
						revision: tag1,
						localId: brand(1),
					});
					const cellB = Mark.attach(1, {
						revision: tag2,
						localId: brand(2),
					});

					const composed = shallowCompose(
						[makeAnonChange([cellB]), makeAnonChange([cellA])],
						[{ revision: tag2 }, { revision: tag2 }],
					);

					const expected = [cellA, cellB];
					assertChangesetsEqual(composed, expected);
				});

				it("C ○ A - with tomb for B", () => {
					const cellA = Mark.modify(nodeIdA, { revision: tag2, localId: brand(1) });
					const cellC = Mark.attach(1, { revision: tag3, localId: brand(3) });

					const composed = shallowCompose(
						[makeAnonChange([tombB, cellC]), makeAnonChange([cellA])],
						[{ revision: tag2 }, { revision: tag3 }],
					);

					const expected = [cellA, tombB, cellC];
					assertChangesetsEqual(composed, expected);
				});
			});

			describe("cell for earlier change named earlier - cell for later change named in later change", () => {
				it("B ○ A", () => {
					const markB = Mark.modify(nodeIdB, {
						revision: tag1,
						localId: brand(2),
					});
					const markA = Mark.attach(1, {
						revision: tag3,
						localId: brand(1),
					});

					const changeX = tagChangeInline([markB], tag2);
					const changeY = tagChangeInline([markA], tag3);
					const composedXY = shallowCompose([changeX, changeY]);

					const expected = [markA, markB];
					assertChangesetsEqual(composedXY, expected);
				});
			});
		});
	});
}
