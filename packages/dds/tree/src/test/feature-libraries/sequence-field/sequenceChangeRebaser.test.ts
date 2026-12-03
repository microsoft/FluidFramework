/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { describeStress, StressMode } from "@fluid-private/stochastic-test-utils";
import { assert } from "@fluidframework/core-utils/internal";
import { deepFreeze } from "@fluidframework/test-runtime-utils/internal";

import { currentVersion } from "../../../codec/index.js";
import {
	type ChangesetLocalId,
	type RevisionTag,
	type TaggedChange,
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
	type FieldEditDescription,
	type NodeId,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/modular-schema/index.js";
import {
	ModularChangeFamily,
	rebaseRevisionMetadataFromInfo,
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
	invertDeep,
	rebaseDeepTagged,
	withoutTombstonesDeep,
	assertWrappedChangesetsEqual,
	composeDeep,
	type WrappedChange,
	inlineRevision,
} from "./utils.js";

const sequence = defaultFieldKinds.sequence;

// TODO: Rename these to make it clear which ones are used in `testChanges`.
const tag1: RevisionTag = mintRevisionTag();
const tag2: RevisionTag = mintRevisionTag();
const tag3: RevisionTag = mintRevisionTag();
const tag5: RevisionTag = mintRevisionTag();
const tag6: RevisionTag = mintRevisionTag();
const tag7: RevisionTag = mintRevisionTag();
const tag8: RevisionTag = mintRevisionTag();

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
		// The field-level test managers cannot invert or rebase over structural edits.
		const bases = testChanges.filter(([name]) => name === "NoOp" || name === "NestedChange");
		/**
		 * This test simulates rebasing over an do-inverse pair.
		 */
		describe("A ↷ [B, B⁻¹] === A", () => {
			for (const [name1, makeChange1] of testChanges) {
				for (const [name2, makeChange2] of bases) {
					it(`(${name1} ↷ ${name2}) ↷ ${name2}⁻¹ => ${name1}`, () => {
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

		/**
		 * This test simulates rebasing over an do-undo pair.
		 * It is different from the above in two ways:
		 * - The undo(B) changeset bears a different RevisionTag than B
		 * - The inverse produced by undo(B) is not a rollback
		 */
		describe("A ↷ [B, undo(B)] => A", () => {
			for (const [name1, makeChange1] of testChanges) {
				for (const [name2, makeChange2] of bases) {
					const title = `${name1} ↷ [${name2}), undo(${name2}] => ${name1}`;
					it(title, () => {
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
				for (const [name2, makeChange2] of bases) {
					const title = `${name1} ↷ [${name2}, ${name2}⁻¹, ${name2}] => ${name1} ↷ ${name2}`;
					it(title, () => {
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

		describe("(A ↷ B) ↷ C === A ↷ (B ○ C)", () => {
			// The fixtures do not supply sequential input contexts for nested changes in B and C.
			for (const [name, makeChange] of testChanges) {
				it(`${name} ↷ [NoOp, NoOp]`, () => {
					const a = tagWrappedChangeInline(makeChange(1, 1), tag5);
					const b = tagWrappedChangeInline(ChangesetWrapper.create([]), tag6);
					const c = tagWrappedChangeInline(ChangesetWrapper.create([]), tag7);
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

					assertWrappedChangesetsEqual(rebasedOverComposition.change, rebasedIndividually);
				});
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
