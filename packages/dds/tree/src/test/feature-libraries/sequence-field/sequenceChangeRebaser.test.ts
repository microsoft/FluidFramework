/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict } from "node:assert";

import { describeStress, StressMode } from "@fluid-private/stochastic-test-utils";
import { assert } from "@fluidframework/core-utils/internal";
import { deepFreeze } from "@fluidframework/test-runtime-utils/internal";

import { currentVersion } from "../../../codec/index.js";
import {
	type ChangesetLocalId,
	type RevisionInfo,
	type RevisionTag,
	type TaggedChange,
	emptyDelta,
	makeAnonChange,
	rootFieldKey,
	tagChange,
	tagRollbackInverse,
} from "../../../core/index.js";
import {
	fieldKindConfigurations,
	fieldKinds,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/default-schema/defaultFieldKinds.js";
import {
	type DefaultChangeset,
	FieldKinds as defaultFieldKinds,
	fieldBatchCodecBuilder,
} from "../../../feature-libraries/index.js";
import {
	makeModularChangeCodecFamily,
	rebaseRevisionMetadataFromInfo,
	type FieldEditDescription,
	type NodeId,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/modular-schema/index.js";
import {
	ModularChangeFamily,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/modular-schema/modularChangeFamily.js";
// eslint-disable-next-line import-x/no-internal-modules
import type * as SF from "../../../feature-libraries/sequence-field/types.js";
import type { CodecWriteOptions } from "../../../index.js";
import {
	type IdAllocator,
	brand,
	idAllocatorFromMaxId,
	makeArray,
} from "../../../util/index.js";
import { ChangesetWrapper } from "../../changesetWrapper.js";
import { ajvValidator } from "../../codec/index.js";
import type { ChildStateGenerator, FieldStateTree } from "../../exhaustiveRebaserUtils.js";
import { runExhaustiveComposeRebaseSuite } from "../../rebaserAxiomaticTests.js";
import { TestChange } from "../../testChange.js";
import { chunkFromJsonTrees, mintRevisionTag, testRevisionTagCodec } from "../../utils.js";
// eslint-disable-next-line import-x/no-internal-modules
import { defaultFieldRebaser } from "../default-field-kinds/defaultChangesetUtil.js";

import { ChangeMaker as Change, MarkMaker as Mark } from "./testEdits.js";
import {
	areRebasable,
	assertChangesetsEqual,
	testCompose,
	testInvert,
	prune,
	rebaseOverChanges,
	rebaseTagged,
	composeShallow,
	invertDeep,
	rebaseDeepTagged,
	withoutTombstonesDeep,
	assertWrappedChangesetsEqual,
	composeDeep,
	type WrappedChange,
	withoutTombstones,
	tagChangeInline,
	inlineRevision,
	toDeltaWrapped,
} from "./utils.js";

const sequence = defaultFieldKinds.sequence;

// TODO: Rename these to make it clear which ones are used in `testChanges`.
const tag0: RevisionTag = mintRevisionTag();
const tag1: RevisionTag = mintRevisionTag();
const tag2: RevisionTag = mintRevisionTag();
const tag3: RevisionTag = mintRevisionTag();
const tag4: RevisionTag = mintRevisionTag();
const tag5: RevisionTag = mintRevisionTag();
const tag6: RevisionTag = mintRevisionTag();
const tag7: RevisionTag = mintRevisionTag();
const tag8: RevisionTag = mintRevisionTag();

const id0: ChangesetLocalId = brand(0);

export interface IdRange {
	id: ChangesetLocalId;
	count: number;
}

function withAdjacentTombstones(
	marks: readonly SF.Mark[],
	type: SF.Mark["type"],
	maxId: number,
): SF.Mark[] {
	const hasEffectType = (m: SF.Mark): boolean => m.type === type;
	const output = [...marks];
	let markIdx = marks.findIndex(hasEffectType);
	assert(
		markIdx !== -1 && !marks.slice(markIdx + 1).some(hasEffectType),
		"Expected to find exactly one mark with the given type",
	);
	const mark = marks[markIdx];
	// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
	const cellId = mark.cellId!;
	const countBefore = cellId.localId;
	if (countBefore > 0) {
		output.splice(markIdx, 0, Mark.tomb(cellId.revision, brand(0), countBefore));
		markIdx += 1;
	}
	const countAfter = maxId + 1 - countBefore - mark.count;
	if (countAfter > 0) {
		output.splice(
			markIdx + 1,
			0,
			Mark.tomb(cellId.revision, brand(cellId.localId + mark.count), countAfter),
		);
	}
	return output;
}

const nodeId1: NodeId = { localId: brand(1) };
const nodeId2: NodeId = { localId: brand(2) };
const nodeId3: NodeId = { localId: brand(3) };

const testChanges: [
	string,
	(index: number, maxIndex: number) => ChangesetWrapper<SF.Changeset>,
][] = [
	[
		"NestedChange",
		(i) =>
			ChangesetWrapper.create(Change.modify(i, nodeId1), [nodeId1, TestChange.mint([], 1)]),
	],
	[
		"NestedChangeUnderRemovedNode",
		(i, max) =>
			ChangesetWrapper.create(
				[
					...(i > 0 ? [{ count: i }] : []),
					...withAdjacentTombstones(
						[Mark.modify(nodeId2, { revision: tag1, localId: brand(i) })],
						undefined,
						max,
					),
				],
				[nodeId2, TestChange.mint([], 1)],
			),
	],
	[
		"MAttach",
		(i) =>
			ChangesetWrapper.create(
				[
					...(i > 0 ? [Mark.skip(i)] : []),
					Mark.attach(1, brand(42), {
						changes: nodeId3,
					}),
				],
				[nodeId3, TestChange.mint([], 2)],
			),
	],
	[
		"Attach",
		(i) =>
			ChangesetWrapper.create(
				Change.insert(i, 2, undefined /* revision */, { localId: brand(42) }),
			),
	],
	["NoOp", (i) => ChangesetWrapper.create([])],
	[
		"TransientInsert",
		(i) =>
			ChangesetWrapper.create([
				...(i > 0 ? [Mark.skip(i)] : []),
				Mark.detach(1, brand(0), { cellId: { localId: brand(0) } }),
			]),
	],
	["Detach", (i) => ChangesetWrapper.create(Change.remove(i, 2, undefined /* revision */))],
	[
		"Revive",
		(i, max) =>
			ChangesetWrapper.create([
				Mark.skip(2),
				...withAdjacentTombstones(
					[Mark.revive(2, { revision: tag1, localId: brand(i) })],
					"Attach",
					max,
				),
			]),
	],
	[
		"TransientRevive",
		(i) =>
			ChangesetWrapper.create([
				...(i > 0 ? [Mark.skip(i)] : []),
				Mark.detach(1, brand(0), {
					cellId: {
						revision: tag1,
						localId: brand(0),
					},
				}),
			]),
	],
	[
		"Pin",
		(i) =>
			ChangesetWrapper.create(
				Change.pin(2, 2, { revision: tag2, localId: brand(i) }, undefined /* revision */),
			),
	],
	["MoveOut", (i) => ChangesetWrapper.create(Change.move(i, 2, 1, undefined /* revision */))],
	["MoveIn", (i) => ChangesetWrapper.create(Change.move(1, 2, i, undefined /* revision */))],
	[
		"ReturnFrom",
		(i, max) =>
			ChangesetWrapper.create(
				withAdjacentTombstones(
					Change.return(
						i,
						2,
						1,
						{ revision: tag3, localId: brand(i + 2) },
						{ revision: tag3, localId: brand(i) },
						undefined /* revision */,
					),
					"Attach",
					max,
				),
			),
	],
	[
		"ReturnTo",
		(i, max) =>
			ChangesetWrapper.create(
				withAdjacentTombstones(
					Change.return(
						1,
						2,
						i,
						{ revision: tag3, localId: brand(i + 2) },
						{ revision: tag3, localId: brand(i) },
						undefined /* revision */,
					),
					"Attach",
					max,
				),
			),
	],
];
deepFreeze(testChanges);

export function testRebaserAxioms(): void {
	describe("Rebaser Axioms", () => {
		/**
		 * This test simulates rebasing over an do-inverse pair.
		 */
		describe("A ↷ [B, B⁻¹] === A", () => {
			for (const [name1, makeChange1] of testChanges) {
				for (const [name2, makeChange2] of testChanges) {
					if (
						(name1.startsWith("Revive") && name2.startsWith("ReturnTo")) ||
						(name1.startsWith("ReturnTo") && name2.startsWith("Revive")) ||
						(name1.startsWith("Transient") && name2.startsWith("Transient")) ||
						(name1.endsWith("UnderRemovedNode") && name2.startsWith("Return")) ||
						(name1.startsWith("Return") && name2.endsWith("UnderRemovedNode")) ||
						(name1.startsWith("Return") && name2.startsWith("Transient")) ||
						(name1.startsWith("Transient") && name2.startsWith("Return"))
					) {
						// These cases are malformed because the test changes are missing tombstones to properly order the marks
						continue;
					}
					if (name1.startsWith("Return") && name2.startsWith("Return")) {
						// These cases are malformed because changesets have inconsistent description of empty cells locations
						continue;
					}
					// TODO: Update the field-only fixtures for detached-root changesets.
					const itFn = ["NestedChange", "NoOp"].includes(name2) ? it : it.skip;
					itFn(`(${name1} ↷ ${name2}) ↷ ${name2}⁻¹ => ${name1}`, () => {
						const maxOffset = 4;
						for (let offset1 = 1; offset1 <= maxOffset; ++offset1) {
							for (let offset2 = 1; offset2 <= maxOffset; ++offset2) {
								const change1 = tagWrappedChangeInline(makeChange1(offset1, maxOffset), tag7);
								const change2 = tagWrappedChangeInline(makeChange2(offset2, maxOffset), tag5);
								if (!areRebasable(change1.change.fieldChange, change2.change.fieldChange)) {
									continue;
								}
								const inv = tagWrappedChangeInline(invertDeep(change2, tag6), tag6, tag5);
								const r1 = rebaseDeepTagged(change1, change2);
								const r2 = rebaseDeepTagged(r1, inv);

								assertWrappedChangesetsEqual(
									withoutTombstonesDeep(r2.change),
									withoutTombstonesDeep(change1.change),
								);
							}
						}
					});
				}
			}
		});

		// Hand-crafted version of the above tests to add coverage for returns
		it.skip("Return ↷ [Return, Return⁻¹] === Return", () => {
			const move = tagChange(Mark.move(1, { revision: tag0, localId: brand(0) }), tag0);
			const r = tagChange(testInvert(move, tag3, false), tag3);
			const base1 = tagChange(testInvert(move, tag1, false), tag1);
			const base2 = tagChange(testInvert(base1, tag2, true), tag2);
			const actual = rebaseOverChanges(r, [base1, base2]);
			assertChangesetsEqual(actual.change, r.change);
		});

		/**
		 * This test simulates rebasing over an do-undo pair.
		 * It is different from the above in two ways:
		 * - The undo(B) changeset bears a different RevisionTag than B
		 * - The inverse produced by undo(B) is not a rollback
		 * TODO: Reactivate and fix tests.
		 */
		describe("A ↷ [B, undo(B)] => A", () => {
			for (const [name1, makeChange1] of testChanges) {
				for (const [name2, makeChange2] of testChanges) {
					if (
						(name1.startsWith("Revive") && name2.startsWith("ReturnTo")) ||
						(name1.startsWith("ReturnTo") && name2.startsWith("Revive")) ||
						(name1.startsWith("Transient") && name2.startsWith("Transient")) ||
						(name1.startsWith("Return") && name2.startsWith("Transient")) ||
						(name1.endsWith("UnderRemovedNode") && name2.startsWith("Return")) ||
						(name1.startsWith("Return") && name2.endsWith("UnderRemovedNode")) ||
						(name1.startsWith("Transient") && name2.startsWith("Return"))
					) {
						// These cases are malformed because the test changes are missing tombstones to properly order the marks
						continue;
					}
					if (name1.startsWith("Return") && name2.startsWith("Return")) {
						// These cases are malformed because changesets have inconsistent description of empty cells locations
						continue;
					}
					const title = `${name1} ↷ [${name2}), undo(${name2}] => ${name1}`;
					const itFn = ["NestedChange", "NoOp"].includes(name2) ? it : it.skip;
					itFn(title, () => {
						const maxOffset = 4;
						for (let offset1 = 1; offset1 <= maxOffset; ++offset1) {
							for (let offset2 = 1; offset2 <= maxOffset; ++offset2) {
								const change1 = tagWrappedChangeInline(makeChange1(offset1, maxOffset), tag7);
								const change2 = tagWrappedChangeInline(makeChange2(offset2, maxOffset), tag5);
								if (!areRebasable(change1.change.fieldChange, change2.change.fieldChange)) {
									continue;
								}
								const inv = tagWrappedChangeInline(invertDeep(change2, tag6), tag6);
								const r1 = rebaseDeepTagged(change1, change2);
								const r2 = rebaseDeepTagged(r1, inv);
								assertWrappedChangesetsEqual(
									withoutTombstonesDeep(r2.change),
									withoutTombstonesDeep(change1.change),
								);
							}
						}
					});
				}
			}
		});

		/**
		 * This test simulates sandwich rebasing:
		 * a change is first rebased over the inverse of a change it took for granted
		 * then rebased over the updated version of that change (the same as the original in our case).
		 *
		 * The first rebase (A ↷ B) is purely for the purpose of manufacturing a change to which we can
		 * apply the inverse of some change.
		 */
		describe("(A ↷ B) ↷ [B⁻¹, B] === A ↷ B", () => {
			for (const [name1, makeChange1] of testChanges) {
				for (const [name2, makeChange2] of testChanges) {
					const title = `${name1} ↷ [${name2}, ${name2}⁻¹, ${name2}] => ${name1} ↷ ${name2}`;
					if (
						(name1.startsWith("Revive") && name2.startsWith("ReturnTo")) ||
						(name1.startsWith("ReturnTo") && name2.startsWith("Revive")) ||
						(name1.endsWith("UnderRemovedNode") && name2.startsWith("Return")) ||
						(name1.startsWith("Return") && name2.endsWith("UnderRemovedNode")) ||
						((name1.startsWith("Transient") || name2.startsWith("Transient")) &&
							(name1.startsWith("Return") || name2.startsWith("Return")))
					) {
						// These cases are malformed because the test changes are missing tombstones to properly order the marks
						continue;
					}
					if (name1.startsWith("Return") && name2.startsWith("Return")) {
						// These cases are malformed because changesets have inconsistent description of empty cells locations
						continue;
					}
					const itFn = ["NestedChange", "NoOp"].includes(name2) ? it : it.skip;
					itFn(title, () => {
						const maxOffset = 4;
						for (let offset1 = 1; offset1 <= maxOffset; ++offset1) {
							for (let offset2 = 1; offset2 <= maxOffset; ++offset2) {
								const change1 = tagWrappedChangeInline(makeChange1(offset1, maxOffset), tag8);
								const change2 = tagWrappedChangeInline(makeChange2(offset2, maxOffset), tag5);
								if (!areRebasable(change1.change.fieldChange, change2.change.fieldChange)) {
									continue;
								}
								const inverse2 = tagWrappedChangeInline(
									invertDeep(change2, tag6),
									tag6,
									change2.revision,
								);
								const r1 = rebaseDeepTagged(change1, change2);
								const r2 = rebaseDeepTagged(r1, inverse2);
								const r3 = rebaseDeepTagged(r2, change2);
								assertWrappedChangesetsEqual(
									withoutTombstonesDeep(r3.change),
									withoutTombstonesDeep(r1.change),
								);
							}
						}
					});
				}
			}
		});

		describe("A ○ A⁻¹ === ε", () => {
			for (const [name, makeChange] of testChanges) {
				it.skip(`${name} ○ ${name}⁻¹ === ε`, () => {
					const change = makeChange(0, 0);
					const taggedChange = tagWrappedChangeInline(change, tag5);
					const inv = invertDeep(taggedChange, tag6);
					const changes = [
						taggedChange,
						tagWrappedChangeInline(inv, tag6, taggedChange.revision),
					];
					const actual = composeDeep(changes);
					const delta = toDeltaWrapped(actual);
					strict.deepEqual(delta, emptyDelta);
				});
			}
		});

		describe("A⁻¹ ○ A === ε", () => {
			for (const [name, makeChange] of testChanges) {
				it.skip(`${name}⁻¹ ○ ${name} === ε`, () => {
					const change = makeChange(0, 0);
					const taggedChange = tagWrappedChangeInline(change, tag5);
					const inv = tagWrappedChangeInline(
						invertDeep(taggedChange, tag6),
						tag6,
						taggedChange.revision,
					);
					const changes = [inv, taggedChange];
					const actual = composeDeep(changes);
					const delta = toDeltaWrapped(actual);
					strict.deepEqual(delta, emptyDelta);
				});
			}
		});

		describe("(A ↷ B) ↷ C === A ↷ (B ○ C)", () => {
			// TODO: Support testing changesets with node changes.
			// Currently node changes in B and C will incorrectly have the same input context, which is not correct.
			const shallowTestChanges = testChanges.filter(
				(change) => !["NestedChange", "MInsert"].includes(change[0]),
			);

			const changesTargetingDetached = new Set([
				"Revive",
				"TransientRevive",
				"ConflictedRevive",
				"ReturnFrom",
				"ReturnTo",
				"NestedChangeUnderRemovedNode",
			]);

			const tombstoneFreeTestChanges = shallowTestChanges.filter(
				(change) => !changesTargetingDetached.has(change[0]),
			);

			for (const [nameA, makeChange1] of shallowTestChanges) {
				for (const [nameB, makeChange2] of shallowTestChanges) {
					for (const [nameC, makeChange3] of tombstoneFreeTestChanges) {
						const title = `${nameA} ↷ [${nameB}, ${nameC}]`;
						if (changesTargetingDetached.has(nameA) && changesTargetingDetached.has(nameB)) {
							// Some of these tests are malformed as the change targeting the older cell
							// should have tombstones describing its position relative to the newer cell.
						} else {
							const itFn = nameB === "NoOp" && nameC === "NoOp" ? it : it.skip;
							itFn(title, () => {
								const a = tagWrappedChangeInline(makeChange1(1, 1), tag5);
								const b = tagWrappedChangeInline(makeChange2(1, 1), tag6);
								const c = tagWrappedChangeInline(makeChange3(1, 1), tag7);
								const a2 = rebaseDeepTagged(a, b);
								const rebasedIndividually = rebaseDeepTagged(a2, c).change;
								const bc = composeDeep([b, c]);
								const rebasedOverComposition = rebaseDeepTagged(
									a,
									makeAnonChange(bc),
									rebaseRevisionMetadataFromInfo(
										[{ revision: tag6 }, { revision: tag7 }, { revision: tag5 }],
										tag5,
										[tag6, tag7],
									),
								);

								assertWrappedChangesetsEqual(
									rebasedOverComposition.change,
									rebasedIndividually,
								);
							});
						}
					}
				}
			}
		});
	});
}

interface NodeState {
	/**
	 * Unique ID associated with the node.
	 */
	id: number;
	/**
	 * The list of intentions that have been applied to this subtree.
	 * This is used to generate new nested changes for a node.
	 */
	nested: number[];
}

interface TestState {
	/**
	 * Represents the state of the sequence field.
	 */
	currentState: NodeState[];
	config: TestConfig;
}

interface TestConfig {
	/**
	 * The maximum length that the sequence should be as part of the test.
	 */
	maxLength: number;
	/**
	 * An array of node counts to operate on. For instance, passing [1, 3] would generate inserts, moves, and
	 * removes that operate on one node at a time and then 3 nodes at a time.
	 */
	numNodes: number[];
	allocator: IdAllocator;
}

type SequenceFieldTestState = FieldStateTree<TestState, DefaultChangeset>;

const codecOptions: CodecWriteOptions = {
	jsonValidator: ajvValidator,
	minVersionForCollab: currentVersion,
};

const codec = makeModularChangeCodecFamily(
	fieldKindConfigurations,
	testRevisionTagCodec,
	fieldBatchCodecBuilder.build(codecOptions),
	codecOptions,
);
const family = new ModularChangeFamily(fieldKinds, codec, codecOptions);
const editor = family.buildEditor(mintRevisionTag, () => undefined);

/**
 * See {@link ChildStateGenerator}
 */
const generateChildStates: ChildStateGenerator<TestState, DefaultChangeset> = function* (
	state: SequenceFieldTestState,
	tagFromIntention: (intention: number) => RevisionTag,
	idAllocator: IdAllocator,
): Iterable<SequenceFieldTestState> {
	const { currentState, config } = state.content;

	// TODO: support for undoing earlier edits
	// Undo the most recent edit
	if (state.mostRecentEdit !== undefined) {
		assert(state.parent?.content !== undefined, "Must have parent state to undo");
		const undoIntention = idAllocator.allocate();
		const undoTag = tagFromIntention(undoIntention);
		const modularEdit = family.invert(state.mostRecentEdit.changeset, false, undoTag);
		yield {
			content: state.parent.content,
			mostRecentEdit: {
				changeset: tagChange(modularEdit, undoTag),
				intention: undoIntention,
				description: `Undo(${state.mostRecentEdit.description})`,
			},
			parent: state,
		};
	}

	for (const nodeCount of config.numNodes) {
		// Insert nodeCount nodes
		if (nodeCount + currentState.length <= config.maxLength) {
			const inserted = makeArray(nodeCount, () => ({
				id: config.allocator.allocate(),
				nested: [],
			}));
			const insertedString = inserted.map((n) => n.id).join(",");
			for (let i = 0; i <= currentState.length; i += 1) {
				const insertIntention = idAllocator.allocate();
				const insertRevision = tagFromIntention(insertIntention);
				const newState = [...currentState];
				newState.splice(i, 0, ...inserted);

				const localId: ChangesetLocalId = brand(idAllocator.allocate(nodeCount));
				const build = editor.buildTrees(
					localId,
					chunkFromJsonTrees(inserted.map((n) => n.id)),
					insertRevision,
				);
				const fieldChange = Change.insert(i, nodeCount, insertRevision, {
					localId,
					revision: insertRevision,
				});
				const fieldEdit: FieldEditDescription = {
					type: "field",
					field: { parent: undefined, field: rootFieldKey },
					fieldKind: sequence.identifier,
					change: brand(fieldChange),
					revision: insertRevision,
				};
				const modularEdit = editor.buildChanges(
					[build, fieldEdit],
					brand(idAllocator.getMaxId()),
				);
				yield {
					content: {
						currentState: newState,
						config,
					},
					mostRecentEdit: {
						changeset: tagChange(modularEdit, insertRevision),
						intention: insertIntention,
						description: `Add(${insertedString}@${i})`,
					},
					parent: state,
				};
			}
		}

		const maxDetachIndex = currentState.length - nodeCount;

		// Remove nodeCount nodes
		for (let iSrc = 0; iSrc <= maxDetachIndex; iSrc += 1) {
			const stateWithoutDetached = [...currentState];
			const detached = stateWithoutDetached.splice(iSrc, nodeCount);
			const detachedString = detached.map((n) => n.id).join(",");
			const removeIntention = idAllocator.allocate();
			const removeRevision = tagFromIntention(removeIntention);
			const fieldRemoveEdit: FieldEditDescription = {
				type: "field",
				field: { parent: undefined, field: rootFieldKey },
				fieldKind: sequence.identifier,
				change: brand(
					Change.remove(
						iSrc,
						nodeCount,
						removeRevision,
						brand(idAllocator.allocate(nodeCount)),
					),
				),
				revision: removeRevision,
			};
			const modularRemoveEdit = editor.buildChanges(
				[fieldRemoveEdit],
				brand(idAllocator.getMaxId()),
			);
			yield {
				content: {
					currentState: stateWithoutDetached,
					config,
				},
				mostRecentEdit: {
					changeset: tagChange(modularRemoveEdit, removeRevision),
					intention: removeIntention,
					description: `Del(${detachedString})`,
				},
				parent: state,
			};

			// Move nodeCount nodes
			for (let iDst = 0; iDst <= currentState.length; iDst += 1) {
				const moveInIntention = idAllocator.allocate();
				const moveRevision = tagFromIntention(moveInIntention);
				const newState = [...stateWithoutDetached];
				let adjustedDst = iDst;
				if (adjustedDst > iSrc) {
					if (adjustedDst > iSrc + nodeCount) {
						adjustedDst -= nodeCount;
					} else {
						adjustedDst = iSrc;
					}
				}
				newState.splice(adjustedDst, 0, ...detached);
				const fieldMoveEdit: FieldEditDescription = {
					type: "field",
					field: { parent: undefined, field: rootFieldKey },
					fieldKind: sequence.identifier,
					change: brand(
						Change.move(
							iSrc,
							nodeCount,
							iDst,
							moveRevision,
							brand(idAllocator.allocate(nodeCount)),
						),
					),
					revision: moveRevision,
				};
				const modularMoveEdit = editor.buildChanges(
					[fieldMoveEdit],
					brand(idAllocator.getMaxId()),
				);
				yield {
					content: {
						currentState: newState,
						config,
					},
					mostRecentEdit: {
						changeset: tagChange(modularMoveEdit, moveRevision),
						intention: moveInIntention,
						description: `Mov(${detachedString})To${iDst}`,
					},
					parent: state,
				};
			}
		}
	}

	// Make nested changes to a node
	for (let i = 0; i < currentState.length; i += 1) {
		const modifyIntention = idAllocator.allocate();
		const modifyRevision = tagFromIntention(modifyIntention);
		const nestedChange = config.allocator.allocate();
		const newState = [...currentState];
		const node = currentState[i];
		newState.splice(i, 1, { ...node, nested: [...node.nested, nestedChange] });
		const shallowFieldEdit: FieldEditDescription = {
			type: "field",
			field: { parent: undefined, field: rootFieldKey },
			fieldKind: sequence.identifier,
			// This no-op change is used to force ModularChangeFamily to generate a shallow sequence changeset with a child change.
			// Otherwise, it would generate a generic changeset with a child change.
			change: brand(sequence.changeHandler.createEmpty()),
			revision: modifyRevision,
		};
		const nestedFieldEdit: FieldEditDescription = {
			type: "field",
			field: {
				parent: {
					parent: undefined,
					parentField: rootFieldKey,
					parentIndex: i,
					detachedNodeId: undefined,
				},
				field: brand("foo"),
			},
			fieldKind: sequence.identifier,
			change: brand(Change.remove(0, 1, modifyRevision, brand(idAllocator.allocate()))),
			revision: modifyRevision,
		};
		const modularEdit = editor.buildChanges(
			[shallowFieldEdit, nestedFieldEdit],
			brand(idAllocator.getMaxId()),
		);
		yield {
			content: {
				currentState: newState,
				config,
			},
			mostRecentEdit: {
				changeset: tagChange(modularEdit, modifyRevision),
				intention: modifyIntention,
				description: `Mod(${nestedChange}on${node.id})`,
			},
			parent: state,
		};
	}
};

export function testStateBasedRebaserAxioms(): void {
	describeStress("State-based Rebaser Axioms", function ({ stressMode }) {
		this.timeout(stressMode === StressMode.Short ? 5000 : 120_000);
		const allocator = idAllocatorFromMaxId();
		const startingLength = 2;
		const startingState: NodeState[] = makeArray(startingLength, () => ({
			id: allocator.allocate(),
			nested: [],
		}));
		runExhaustiveComposeRebaseSuite(
			[
				{
					content: {
						currentState: startingState,
						config: { maxLength: 7, numNodes: [2], allocator },
					},
				},
			],
			generateChildStates,
			defaultFieldRebaser,
			{
				groupSubSuites: true,
				numberOfEditsToVerifyAssociativity: stressMode === StressMode.Short ? 3 : 4,
				skipRebaseOverCompose: false,
			},
		);
	});
}

export function testSandwichRebasing(): void {
	describe("Sandwich Rebasing", () => {
		it.skip("Nested inserts rebasing", () => {
			const insertA = tagChangeInline(Change.insert(0, 2, tag1), tag1);
			const insertB = tagChangeInline(Change.insert(1, 1, tag2), tag2);
			const inverseA = tagChangeInline(
				testInvert(insertA, undefined /* revision */),
				tag3,
				insertA.revision,
			);
			const insertB2 = rebaseTagged(insertB, inverseA);
			const insertB3 = rebaseTagged(insertB2, insertA);
			assertChangesetsEqual(insertB3.change, insertB.change);
		});

		it.skip("(Insert, remove) ↷ adjacent insert", () => {
			const insertT = tagChangeInline(Change.insert(0, 1, tag1), tag1);
			const insertA = tagChangeInline(Change.insert(0, 1, tag2), tag2);
			const removeB = tagChangeInline(Change.remove(0, 1, tag3), tag3);
			const insertA2 = rebaseTagged(insertA, insertT);
			const inverseA = tagChangeInline(
				testInvert(insertA, undefined /* revision */),
				tag4,
				insertA.revision,
			);
			const removeB2 = rebaseOverChanges(removeB, [inverseA, insertT, insertA2]);
			assertChangesetsEqual(removeB2.change, removeB.change);
		});

		it.skip("Nested inserts composition", () => {
			const insertA = tagChangeInline(Change.insert(0, 2, tag1), tag1);
			const insertB = tagChangeInline(Change.insert(1, 1, tag2), tag2);
			const inverseA = tagChangeInline(
				testInvert(insertA, undefined /* revision */),
				tag3,
				insertA.revision,
			);
			const inverseB = tagChangeInline(
				testInvert(insertB, undefined /* revision */),
				tag4,
				insertB.revision,
			);

			const composed = testCompose([inverseB, inverseA, insertA, insertB]);
			assertChangesetsEqual(composed, []);
		});

		it.skip("Nested inserts ↷ adjacent insert", () => {
			const insertX = tagChangeInline(Change.insert(0, 1, tag1), tag1);
			const insertA = tagChangeInline(Change.insert(1, 2, tag2), tag2);
			const insertB = tagChangeInline(Change.insert(2, 1, tag4), tag4);
			const inverseA = tagChangeInline(
				testInvert(insertA, undefined /* revision */),
				tag3,
				insertA.revision,
			);
			const insertA2 = rebaseTagged(insertA, insertX);
			const insertB2 = rebaseTagged(insertB, inverseA);
			const insertB3 = rebaseTagged(insertB2, insertX);
			const insertB4 = rebaseTagged(insertB3, insertA2);
			assertChangesetsEqual(
				insertB4.change,
				tagChangeInline(Change.insert(3, 1, tag4), tag4).change,
			);
		});

		it.skip("[Remove AC, Revive AC] ↷ Insert B", () => {
			const addB = tagChangeInline(Change.insert(1, 1, tag1), tag1);
			const delAC = tagChangeInline(Change.remove(0, 2, tag2), tag2);
			const revAC = tagChangeInline(
				Change.revive(0, 2, { revision: tag2, localId: id0 }, tag4),
				tag4,
			);
			const delAC2 = rebaseTagged(delAC, addB);
			const invDelAC = testInvert(delAC, tag3);
			const revAC2 = rebaseTagged(revAC, tagChangeInline(invDelAC, tag3, delAC2.revision));
			const revAC3 = rebaseTagged(revAC2, addB);
			const revAC4 = rebaseTagged(revAC3, delAC2);
			// The rebased versions of the local edits should still cancel-out
			const actual = testCompose([delAC2, revAC4]);
			assertChangesetsEqual(actual, []);
		});

		it.skip("sandwich rebase [move, undo]", () => {
			const move = tagChangeInline(Change.move(1, 1, 0, tag1), tag1);
			const undo = tagChangeInline(testInvert(move, tag2, false), tag2);
			const moveRollback = tagChangeInline(testInvert(move, tag3, true), tag3, tag1);
			const rebasedUndo = rebaseOverChanges(undo, [moveRollback, move]);
			assertChangesetsEqual(rebasedUndo.change, undo.change);
		});

		it.skip("remove ↷ two inverse inserts", () => {
			// Given a branch with three changes:
			// A: Insert x at index 0
			// B: Insert y at index 0
			// C: Remove y
			// This test simulates rebasing C back to the trunk.

			const changeC = tagChangeInline([Mark.detach(1, brand(0))], tag3);

			const rollbackTag2 = mintRevisionTag();
			const changeB = tagChangeInline([Mark.attach(1, brand(0))], tag2);
			const inverseB = tagChangeInline(testInvert(changeB, rollbackTag2), rollbackTag2, tag2);

			const rollbackTag1 = mintRevisionTag();
			const changeA = tagChangeInline([Mark.attach(1, brand(0))], tag1);
			const inverseA = tagChangeInline(testInvert(changeA, rollbackTag1), rollbackTag1, tag1);

			const revInfos: RevisionInfo[] = [
				{ revision: rollbackTag2, rollbackOf: tag2 },
				{ revision: rollbackTag1, rollbackOf: tag1 },
				{ revision: tag1 },
				{ revision: tag2 },
			];

			const cRebasedToTrunk = rebaseOverChanges(changeC, [inverseB, inverseA], revInfos);
			const expected = [
				Mark.detach(1, brand(0), {
					cellId: { revision: tag2, localId: brand(0) },
					revision: tag3,
				}),
				Mark.tomb(tag1),
			];
			assertChangesetsEqual(cRebasedToTrunk.change, expected);
		});

		it.skip("[insert, insert] ↷ insert", () => {
			const insertT = tagChangeInline([Mark.attach(1, brand(0))], tag1);
			const insertA = tagChangeInline([Mark.attach(1, brand(0))], tag2);
			const insertA2 = rebaseOverChanges(insertA, [insertT]);
			const inverseA = tagChangeInline(testInvert(insertA, tag4), tag4, tag2);
			const insertB = tagChangeInline([{ count: 1 }, Mark.attach(1, brand(0))], tag3);
			const insertB2 = rebaseOverChanges(insertB, [inverseA, insertT, insertA2]);
			const expected = [{ count: 1 }, Mark.attach(1, { revision: tag3, localId: brand(0) })];
			assertChangesetsEqual(insertB2.change, expected);
		});

		it.skip("[revive, insert] ↷ no change", () => {
			const reviveA = tagChangeInline(
				[Mark.revive(2, { revision: tag1, localId: brand(0) })],
				tag2,
			);
			const insertB = tagChangeInline([Mark.skip(1), Mark.attach(1, brand(0))], tag3);
			const inverseA = tagChangeInline(testInvert(reviveA, tag4), tag4, tag2);
			const insertB2 = rebaseOverChanges(insertB, [inverseA, reviveA]);
			const expected = [Mark.skip(1), Mark.attach(1, { revision: tag3, localId: brand(0) })];

			assertChangesetsEqual(insertB2.change, expected);
		});
	});
}

export function testSandwichComposing(): void {
	describe("Sandwich composing", () => {
		it.skip("insert ↷ redundant remove", () => {
			const insertA = tagChangeInline([Mark.attach(1, { localId: brand(0) })], tag3);
			const uninsertA = tagChangeInline(testInvert(insertA, tag4), tag4, tag3);
			const redundantRemoveT = tagChangeInline(
				[Mark.detach(1, brand(0), { cellId: { revision: tag1, localId: brand(0) } })],
				tag2,
			);

			const composed = testCompose([uninsertA, redundantRemoveT, insertA]);
			const expected = [
				Mark.skip(1),
				Mark.detach(
					1,
					{ revision: tag2, localId: brand(0) },
					{ cellId: { revision: tag1, localId: brand(0) } },
				),
			];

			assertChangesetsEqual(composed, expected);
		});

		it.skip("[insert, insert] ↷ adjacent remove", () => {
			const removeT = tagChangeInline([Mark.detach(1, brand(0))], tag1);
			const insertA = tagChangeInline([Mark.skip(1), Mark.attach(1, brand(0))], tag2);
			const insertA2 = rebaseTagged(insertA, removeT);
			const inverseA = tagChangeInline(testInvert(insertA, tag4), tag4, tag2);
			const insertB = tagChangeInline([Mark.skip(1), Mark.attach(1, brand(0))], tag3);
			const insertB2 = rebaseOverChanges(insertB, [inverseA, removeT, insertA2]);
			const TAB = testCompose([removeT, insertA2, insertB2]);
			const AiTAB = testCompose(
				[inverseA, makeAnonChange(TAB)],
				[
					{ revision: tag4, rollbackOf: tag2 },
					{ revision: tag1 },
					{ revision: tag2 },
					{ revision: tag3 },
				],
			);

			const expected = [
				Mark.detach(1, { revision: tag1, localId: brand(0) }),
				Mark.attach(1, { revision: tag3, localId: brand(0) }),
			];

			assertChangesetsEqual(AiTAB, expected);
		});

		it.skip("[removeB, reviveB, reviveA] ↷ []", () => {
			// Note: this test presupposes the existence of a cell A, located before cell B, emptied by tag1
			const removeB = tagChangeInline([Mark.detach(1, brand(1))], tag2);
			const reviveB = tagChangeInline(
				[Mark.revive(1, { revision: tag2, localId: brand(1) })],
				tag3,
			);
			const reviveA = tagChangeInline(
				[Mark.revive(1, { revision: tag1, localId: brand(0) })],
				tag4,
			);
			const inverseRemoveB = tagChangeInline(
				testInvert(removeB, tag5),
				tag5,
				removeB.revision,
			);
			const inverseReviveB = tagChangeInline(
				testInvert(reviveB, tag6),
				tag6,
				reviveB.revision,
			);
			const inverseReviveA = tagChangeInline(
				testInvert(reviveA, tag7),
				tag7,
				reviveA.revision,
			);

			// The composition computation is broken up is steps that force us down more challenging code paths.
			// Specifically, the composition of reviveB with the composition of parts 3 to 6.
			const sandwichParts3to6 = testCompose([inverseRemoveB, removeB, reviveB, reviveA]);
			const sandwichParts2to6 = testCompose([
				inverseReviveB,
				makeAnonChange(sandwichParts3to6),
			]);
			const sandwichParts1to6 = testCompose([
				inverseReviveA,
				makeAnonChange(sandwichParts2to6),
			]);
			assertChangesetsEqual(sandwichParts1to6, []);
		});

		it.skip("[move, move, modify, move] ↷ [del]", () => {
			const nodeId: NodeId = { localId: brand(4) };
			const [mo1, mi1] = Mark.move(1, brand(1));
			const move1 = tagChangeInline([mi1, mo1], tag1);
			const [mo2, mi2] = Mark.move(1, brand(2));
			const move2 = tagChangeInline([mi2, mo2], tag2);
			const mod = tagChangeInline([Mark.modify(nodeId)], tag3);
			const [mo3, mi3] = Mark.move(1, brand(3));
			const move3 = tagChangeInline([mi3, mo3], tag4);
			const del = tagChangeInline([Mark.detach(1, brand(0))], tag0);
			const return1 = tagChangeInline(testInvert(move1, tag5), tag5, move1.revision);
			const return2 = tagChangeInline(testInvert(move2, tag6), tag6, move2.revision);
			const unMod = tagChangeInline(testInvert(mod, tag7), tag7, mod.revision);
			const return3 = tagChangeInline(testInvert(move3, tag8), tag8, move3.revision);
			const move1Rebased = rebaseTagged(move1, del);
			const changes = [return3, unMod, return2, return1, del, move1Rebased, move2, mod, move3];

			const sandwich = composeShallow(changes);
			const pruned = prune(sandwich, (id) => undefined);
			const noTombstones = withoutTombstones(pruned);
			assertChangesetsEqual(noTombstones, []);
		});
	});
}

export function testComposedSandwichRebasing(): void {
	describe("Composed sandwich rebasing", () => {
		it.skip("Nested inserts ↷ []", () => {
			const insertA = tagChangeInline(Change.insert(0, 2, tag1), tag1);
			const insertB = tagChangeInline(Change.insert(1, 1, tag2), tag2);
			const inverseA = tagChangeInline(testInvert(insertA, tag3), tag3, insertA.revision);
			const sandwich = testCompose([inverseA, insertA]);
			const insertB2 = rebaseTagged(insertB, makeAnonChange(sandwich));
			assertChangesetsEqual(insertB2.change, insertB.change);
		});
	});
}

export function testExamples(): void {
	describe("Examples", () => {
		it.skip("a detach can end up with neighboring tombstones", () => {
			const revive = tagChangeInline(
				[Mark.revive(1, { revision: tag1, localId: brand(0) })],
				tag3,
			);
			const concurrentRemove = tagChangeInline([Mark.detach(1, brand(42))], tag2);
			const rebasedRevive = rebaseTagged(revive, concurrentRemove);
			const redetach = testInvert(rebasedRevive, tag4);
			const expected = [
				Mark.detach(1, brand(0), {
					cellRename: { revision: tag1, localId: brand(0) },
					revision: tag4,
				}),
				Mark.tomb(tag2, brand(42)),
			];
			assertChangesetsEqual(redetach, expected);
		});
	});
}

function tagWrappedChangeInline(
	change: WrappedChange,
	revision: RevisionTag,
	rollbackOf?: RevisionTag,
): TaggedChange<WrappedChange> {
	const inlined = inlineRevisionWrapped(change, revision);
	return rollbackOf === undefined
		? tagChange(inlined, revision)
		: tagRollbackInverse(inlined, revision, rollbackOf);
}

function inlineRevisionWrapped(change: WrappedChange, revision: RevisionTag): WrappedChange {
	return ChangesetWrapper.inlineRevision(change, revision, inlineRevision);
}
