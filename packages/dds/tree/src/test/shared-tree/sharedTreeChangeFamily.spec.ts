/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert, fail } from "node:assert";

import {
	deepFreeze,
	validateAssertionError,
} from "@fluidframework/test-runtime-utils/internal";

import { currentVersion, type CodecWriteOptions } from "../../codec/index.js";
import {
	CommitKind,
	type DeltaDetachedNodeId,
	type TaggedChange,
	type TreeStoredSchema,
	makeAnonChange,
	revisionMetadataSourceFromInfo,
	rootFieldKey,
	storedEmptyFieldSchema,
	tagChange,
} from "../../core/index.js";
import {
	DefaultEditBuilder,
	ModularChangeFamily,
	type ModularChangeset,
	type TreeChunk,
	fieldKinds,
	intoDelta,
	DefaultRevisionReplacer,
	type FieldBatchCodec,
	FieldBatchFormatVersion,
	CompareAndSwapSchemaChangeset,
	type SchemaChangeset,
} from "../../feature-libraries/index.js";
import {
	ConstraintStatus,
	getConstraintStatus,
	SharedTreeChangeFamily,
	updateRefreshers,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../shared-tree/sharedTreeChangeFamily.js";
import type {
	SharedTreeChange,
	SharedTreeInnerChange,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../shared-tree/sharedTreeChangeTypes.js";
import {
	SchemaFactory,
	StagedSchemaUpgradePolicy,
	toStoredSchema,
} from "../../simple-tree/index.js";
import { ajvValidator } from "../codec/index.js";
import {
	checkoutWithContent,
	chunkFromJsonTrees,
	expectJsonTree,
	expectSchemaEqual,
	failCodecFamily,
	mintRevisionTag,
	testRevisionTagCodec,
} from "../utils.js";
// eslint-disable-next-line import-x/no-internal-modules -- The feature-libraries index does not export the widening changeset.
import { WideningSchemaChangeset } from "../../feature-libraries/schema-change-family/schemaChangeTypes.js";

const modularChanges: ModularChangeset[] = [];
const codecOptions: CodecWriteOptions = {
	jsonValidator: ajvValidator,
	minVersionForCollab: currentVersion,
};
const fieldBatchCodec: FieldBatchCodec = {
	encode: () => assert.fail("Unexpected encode"),
	decode: () => assert.fail("Unexpected decode"),
	writeVersion: FieldBatchFormatVersion.v2,
};

const modularFamily = new ModularChangeFamily(fieldKinds, failCodecFamily, codecOptions);
const defaultEditor = new DefaultEditBuilder(
	modularFamily,
	mintRevisionTag,
	(taggedChange) => modularChanges.push(taggedChange.change),
	codecOptions,
);

const rootField = { parent: undefined, field: rootFieldKey };
// Side effects results in `dataChanges` being populated
// The enter/exit transaction calls are used to ensure the first two change use the same local IDs in their change atoms.
// Specifically, `exitTransaction` resets the local ID space.
defaultEditor.enterTransaction();
defaultEditor.valueField(rootField).set(chunkFromJsonTrees(["X"]));
defaultEditor.exitTransaction();
defaultEditor.valueField(rootField).set(chunkFromJsonTrees(["Y"]));
defaultEditor.sequenceField(rootField).remove(0, 1);
defaultEditor.move(rootField, 0, 1, rootField, 0);
defaultEditor.addNoChangeConstraint();

const modularDataChange1 = modularChanges[0];
const modularDataChange2 = modularChanges[1];
const modularDataChange3 = modularChanges[2];
const modularDataChange4 = modularChanges[3];
const modularConstraint = modularChanges[4];
// This rebased change now refers to an ID introduced in dataChange3
const rebasedDataChange4 = modularFamily.rebaser.rebase(
	makeAnonChange(modularDataChange4),
	makeAnonChange(modularDataChange3),
	revisionMetadataSourceFromInfo([]),
);

const treeDataChange1: SharedTreeChange = {
	changes: [{ type: "data", innerChange: modularDataChange1 }],
};
const treeDataChange2: SharedTreeChange = {
	changes: [{ type: "data", innerChange: modularDataChange2 }],
};
const treeConstraint: SharedTreeChange = {
	changes: [{ type: "data", innerChange: modularConstraint }],
};
const emptySchema: TreeStoredSchema = {
	nodeSchema: new Map(),
	rootFieldSchema: storedEmptyFieldSchema,
};
const nullSchema: TreeStoredSchema = toStoredSchema(
	SchemaFactory.optional(SchemaFactory.null),
	StagedSchemaUpgradePolicy.restrictive,
);
const numberSchema: TreeStoredSchema = toStoredSchema(
	SchemaFactory.optional(SchemaFactory.number),
	StagedSchemaUpgradePolicy.restrictive,
);
const numberOrStringSchema: TreeStoredSchema = toStoredSchema(
	SchemaFactory.optional([SchemaFactory.number, SchemaFactory.string]),
	StagedSchemaUpgradePolicy.restrictive,
);
const innerSchemaChange = new CompareAndSwapSchemaChangeset(emptySchema, emptySchema);
const treeSchemaChange: SharedTreeChange = {
	changes: [{ type: "schema", innerChange: innerSchemaChange }],
};
const emptyTreeChange: SharedTreeChange = {
	changes: [],
};

const sharedTreeFamily = new SharedTreeChangeFamily(
	testRevisionTagCodec,
	fieldBatchCodec,
	codecOptions,
);

describe("SharedTreeChangeFamily", () => {
	// TODO: This test composes two changesets with the same revision, which is not supported.
	it.skip("composition composes runs of data changes", () => {
		assert.deepEqual(
			sharedTreeFamily.compose([
				makeAnonChange(treeDataChange1),
				makeAnonChange(treeDataChange2),
				makeAnonChange(treeSchemaChange),
				makeAnonChange(treeDataChange1),
				makeAnonChange(treeDataChange2),
				makeAnonChange(treeDataChange2),
			]),
			{
				changes: [
					{
						type: "data",
						innerChange: modularFamily.compose([
							makeAnonChange(modularDataChange1),
							makeAnonChange(modularDataChange2),
						]),
					},
					treeSchemaChange.changes[0],
					{
						type: "data",
						innerChange: modularFamily.compose([
							makeAnonChange(modularDataChange1),
							makeAnonChange(modularDataChange2),
							makeAnonChange(modularDataChange2),
						]),
					},
				],
			},
		);
	});

	it("empty changes result in no-op rebases", () => {
		assert.deepEqual(
			sharedTreeFamily.rebase(
				makeAnonChange(treeSchemaChange),
				makeAnonChange(emptyTreeChange),
				revisionMetadataSourceFromInfo([]),
			),
			treeSchemaChange,
		);

		assert.deepEqual(
			sharedTreeFamily.rebase(
				makeAnonChange(treeDataChange1),
				makeAnonChange(emptyTreeChange),
				revisionMetadataSourceFromInfo([]),
			),
			treeDataChange1,
		);
	});

	it("schema edits cause all concurrent changes to conflict", () => {
		assert.deepEqual(
			sharedTreeFamily.rebase(
				makeAnonChange(treeSchemaChange),
				makeAnonChange(treeDataChange1),
				revisionMetadataSourceFromInfo([]),
			),
			{
				changes: [],
			},
		);

		assert.deepEqual(
			sharedTreeFamily.rebase(
				makeAnonChange(treeDataChange1),
				makeAnonChange(treeSchemaChange),
				revisionMetadataSourceFromInfo([]),
			),
			{
				changes: [],
			},
		);

		assert.deepEqual(
			sharedTreeFamily.rebase(
				makeAnonChange(treeSchemaChange),
				makeAnonChange(treeSchemaChange),
				revisionMetadataSourceFromInfo([]),
			),
			{
				changes: [],
			},
		);
	});

	it("rejects reverting schema changes", () => {
		assert.throws(
			() =>
				sharedTreeFamily.invert(makeAnonChange(treeSchemaChange), false, mintRevisionTag()),
			validateAssertionError(/Reverting schema changes is not supported/),
		);
	});

	describe("without schema edits should behave identically to ModularChangeFamily", () => {
		it("when composing", () => {
			assert.deepEqual(
				sharedTreeFamily.compose([
					makeAnonChange(treeDataChange1),
					makeAnonChange(treeDataChange2),
				]),
				{
					changes: [
						{
							type: "data",
							innerChange: modularFamily.compose([
								makeAnonChange(modularDataChange1),
								makeAnonChange(modularDataChange2),
							]),
						},
					],
				},
			);
		});

		it("when rebasing", () => {
			assert.deepEqual(
				sharedTreeFamily.rebase(
					makeAnonChange(treeDataChange1),
					makeAnonChange(treeDataChange2),
					revisionMetadataSourceFromInfo([]),
				),
				{
					changes: [
						{
							type: "data",
							innerChange: modularFamily.rebase(
								makeAnonChange(modularDataChange1),
								makeAnonChange(modularDataChange2),
								revisionMetadataSourceFromInfo([]),
							),
						},
					],
				},
			);
		});

		for (const isRollback of [true, false]) {
			it(`when inverting (isRollback = ${isRollback})`, () => {
				const tag = mintRevisionTag();
				const inverted = sharedTreeFamily.invert(
					makeAnonChange(treeDataChange1),
					isRollback,
					tag,
				);

				const expected = {
					changes: [
						{
							type: "data",
							innerChange: modularFamily.invert(
								makeAnonChange(modularDataChange1),
								isRollback,
								tag,
							),
						},
					],
				};

				assert.deepEqual(inverted, expected);
			});
		}
	});

	describe("updateRefreshers", () => {
		// The tests below heavily mock the inputs to updateRefreshers.
		// This is done to simplify the tests, but it also has the effect of reducing their dependency on the
		// ModularChangeset format and on the behavior of the helper functions that operate on it.
		interface MockChange {
			/** The IDs of the nodes that are relevant to this change. This is the test input. */
			readonly relevant?: DeltaDetachedNodeId[];
			/** The refreshers associated with this change. This is the test output. */
			readonly refreshers?: string[];
		}

		const idInForest1: DeltaDetachedNodeId = { minor: 1 };
		const idInForest2: DeltaDetachedNodeId = { minor: 2 };
		const idNotInForest: DeltaDetachedNodeId = { minor: 3 };
		const refresher1: TreeChunk = "refresher1" as unknown as TreeChunk;
		const refresher2: TreeChunk = "refresher2" as unknown as TreeChunk;
		const schemaChange: SharedTreeInnerChange = {
			type: "schema",
			innerChange: "MockSchemaChange" as unknown as SchemaChangeset,
		};

		function updateDataChangeRefreshers(
			change: ModularChangeset,
			getDetachedNode: (id: DeltaDetachedNodeId) => TreeChunk | undefined,
			removedRoots: Iterable<DeltaDetachedNodeId>,
			requireRefreshers: boolean,
		): ModularChangeset {
			const mockChange = change as unknown as MockChange;
			const relevantToChange = new Set<DeltaDetachedNodeId>(mockChange.relevant ?? []);
			const refreshers: string[] = [];
			for (const id of removedRoots) {
				// Check that the removed root is indeed relevant to the change
				assert.equal(relevantToChange.has(id), true);
				const tree = getDetachedNode(id);
				if (tree === undefined) {
					if (requireRefreshers) {
						throw new Error("Missing tree");
					}
				} else {
					refreshers.push(tree as unknown as string);
				}
			}
			const updated: MockChange = {
				...mockChange,
				refreshers,
			};
			return updated as unknown as ModularChangeset;
		}
		function testUpdateRefreshers(mocks: readonly MockChange[]): string[][] {
			const input: SharedTreeChange = sharedTreeChangeFromMocks(mocks);
			deepFreeze(input);
			const updated = updateRefreshers(
				input,
				// Mock for getDetachedNode
				(id): TreeChunk | undefined => {
					switch (id) {
						case idInForest1: {
							return refresher1;
						}
						case idInForest2: {
							return refresher2;
						}
						default: {
							return undefined;
						}
					}
				},
				// Mock for relevantRemovedRootsFromDataChange
				(change: ModularChangeset): DeltaDetachedNodeId[] =>
					(change as unknown as MockChange).relevant ?? [],
				updateDataChangeRefreshers,
			);
			return refreshersFromSharedTreeChange(updated);
		}
		function sharedTreeChangeFromMocks(mocks: readonly MockChange[]): SharedTreeChange {
			const changes: SharedTreeInnerChange[] = [];
			for (const mock of mocks) {
				changes.push({
					type: "data",
					innerChange: mock as unknown as ModularChangeset,
				});
				changes.push(schemaChange);
			}
			return { changes };
		}
		function refreshersFromSharedTreeChange(change: SharedTreeChange): string[][] {
			const result: string[][] = [];
			for (const innerChange of change.changes) {
				if (innerChange.type === "data") {
					const mockChange = innerChange.innerChange as unknown as MockChange;
					result.push(mockChange.refreshers ?? []);
				}
			}
			return result;
		}

		it("updates all data changes", () => {
			const input: MockChange[] = [{ relevant: [idInForest1] }, { relevant: [idInForest2] }];
			const updated = testUpdateRefreshers(input);
			assert.deepEqual(updated, [[refresher1], [refresher2]]);
		});
		it("excludes refreshers from later changes if they are included in earlier changes", () => {
			const input: MockChange[] = [
				{ relevant: [idInForest1] },
				{ relevant: [idInForest1, idInForest2] },
				{ relevant: [idInForest1, idInForest2] },
			];
			const updated = testUpdateRefreshers(input);
			assert.deepEqual(updated, [[refresher1], [refresher2], []]);
		});
		it("throws for missing refreshers in first data change", () => {
			const input: MockChange[] = [{ relevant: [idNotInForest] }];
			assert.throws(() => testUpdateRefreshers(input));
		});
		it("tolerates missing refreshers in later data changes", () => {
			const input: MockChange[] = [
				{ relevant: [idInForest1] },
				{ relevant: [idNotInForest, idInForest2] },
			];
			const updated = testUpdateRefreshers(input);
			assert.deepEqual(updated, [[refresher1], [refresher2]]);
		});
	});

	describe("changeRevision", () => {
		it("handles local ID collisions across separate changes", () => {
			function getIds(change: SharedTreeChange): [DeltaDetachedNodeId, DeltaDetachedNodeId] {
				const change1 = change.changes[0];
				const change3 = change.changes[2];
				assert.equal(change1.type, "data");
				assert.equal(change3.type, "data");
				const delta1 = intoDelta(tagChange(change1.innerChange, undefined));
				const delta3 = intoDelta(tagChange(change3.innerChange, undefined));
				const id1 = delta1.build?.[0]?.id ?? fail("Missing id");
				const id3 = delta3.build?.[0]?.id ?? fail("Missing id");
				return [id1, id3];
			}
			const input: SharedTreeChange = {
				changes: [
					{ type: "data", innerChange: modularDataChange1 },
					{ type: "schema", innerChange: innerSchemaChange },
					{ type: "data", innerChange: modularDataChange2 },
				],
			};
			// Check the test setup is correct
			{
				const [a, b] = getIds(input);
				assert.notEqual(a.major, b.major);
				assert.equal(a.minor, b.minor);
			}
			const newRevision = mintRevisionTag();
			const updated = sharedTreeFamily.changeRevision(
				input,
				new DefaultRevisionReplacer(newRevision, sharedTreeFamily.getRevisions(input)),
			);
			// Check the revision change had the intended effect
			{
				const [a, b] = getIds(updated);
				assert.equal(a.major, newRevision);
				assert.equal(b.major, newRevision);
				assert.notEqual(a.minor, b.minor);
			}
		});

		it("keeps atom IDs consistent across separate changes", () => {
			function checkConsistency(change: SharedTreeChange): void {
				const change1 = change.changes[0];
				const change3 = change.changes[2];
				assert.equal(change1.type, "data");
				assert.equal(change3.type, "data");
				const delta1 = intoDelta(tagChange(change1.innerChange, undefined));
				const delta3 = intoDelta(tagChange(change3.innerChange, undefined));
				const detachedNodeId = delta1.fields?.get(rootFieldKey)?.marks[0]?.detach;
				const reference = delta3.fields?.get(rootFieldKey)?.marks[0]?.attach;
				assert.notEqual(reference, undefined);
				assert.deepEqual(reference, detachedNodeId);
			}
			const input: SharedTreeChange = {
				changes: [
					{ type: "data", innerChange: modularDataChange3 },
					{ type: "schema", innerChange: innerSchemaChange },
					{ type: "data", innerChange: rebasedDataChange4 },
				],
			};
			checkConsistency(input);
			const newRevision = mintRevisionTag();
			const updated = sharedTreeFamily.changeRevision(
				input,
				new DefaultRevisionReplacer(newRevision, sharedTreeFamily.getRevisions(input)),
			);
			checkConsistency(updated);
		});
	});
	describe("getConstraintStatus", () => {
		it("returns Satisfied for a change that has no constraint violations", () => {
			const status = getConstraintStatus(treeDataChange1);
			assert.equal(status, ConstraintStatus.Satisfied);
		});
		it("returns ExplicitViolation for a change that has explicit constraint violations", () => {
			const hasViolatedExplicitConstraint = sharedTreeFamily.rebaser.rebase(
				makeAnonChange(treeConstraint),
				makeAnonChange(treeDataChange1),
				revisionMetadataSourceFromInfo([]),
			);
			const status = getConstraintStatus(hasViolatedExplicitConstraint);
			assert.equal(status, ConstraintStatus.ExplicitViolation);
		});
		it("returns ImplicitViolation for a data change rebased over a schema change", () => {
			const dataOverSchema = sharedTreeFamily.rebaser.rebase(
				makeAnonChange(treeDataChange1),
				makeAnonChange(treeSchemaChange),
				revisionMetadataSourceFromInfo([]),
			);
			const status = getConstraintStatus(dataOverSchema);
			assert.equal(status, ConstraintStatus.ImplicitViolation);
		});
		it("returns ImplicitViolation for a schema change rebased over a data change", () => {
			const schemaOverData = sharedTreeFamily.rebaser.rebase(
				makeAnonChange(treeSchemaChange),
				makeAnonChange(treeDataChange1),
				revisionMetadataSourceFromInfo([]),
			);
			const status = getConstraintStatus(schemaOverData);
			assert.equal(status, ConstraintStatus.ImplicitViolation);
		});
		it("returns ImplicitViolation for a schema change rebased over a schema change", () => {
			const schemaOverSchema = sharedTreeFamily.rebaser.rebase(
				makeAnonChange(treeSchemaChange),
				makeAnonChange(treeSchemaChange),
				revisionMetadataSourceFromInfo([]),
			);
			const status = getConstraintStatus(schemaOverSchema);
			assert.equal(status, ConstraintStatus.ImplicitViolation);
		});
		it("returns ImplicitViolation for a data change with a violated constraint that is rebased over a schema change", () => {
			const hasViolatedExplicitConstraint = sharedTreeFamily.rebaser.rebase(
				makeAnonChange(treeConstraint),
				makeAnonChange(treeDataChange1),
				revisionMetadataSourceFromInfo([]),
			);
			const hasBothKindsOfViolations = sharedTreeFamily.rebaser.rebase(
				makeAnonChange(hasViolatedExplicitConstraint),
				makeAnonChange(treeSchemaChange),
				revisionMetadataSourceFromInfo([]),
			);
			const status = getConstraintStatus(hasBothKindsOfViolations);
			assert.equal(status, ConstraintStatus.ImplicitViolation);
		});
	});

	describe("rebasing data or schema changes", () => {
		it("rebases a data change over a compatible schema change", () => {
			// Rebase `undefined -> 42` over `[number] -> [number | string]`
			// The new value 42 is valid in both the original and the widened schema.
			const { setRootChange, allowStrings } = makeSetRootAndWideningChanges();
			const rebased = sharedTreeFamily.rebaser.rebase(
				setRootChange,
				allowStrings,
				revisionMetadataSourceFromInfo([]),
			);

			const checkout = checkoutWithContent({ schema: numberSchema, initialTree: undefined });
			checkout.mainBranch.apply(allowStrings, CommitKind.Default, undefined);
			expectSchemaEqual(checkout.storedSchema, numberOrStringSchema);
			checkout.mainBranch.apply(
				tagChange(rebased, setRootChange.revision),
				CommitKind.Default,
				undefined,
			);

			// For now, we drop the change, but once rebasing preserves the set across this widening, the root will contain 42.
			expectJsonTree(checkout, []);
			assert.equal(getConstraintStatus(rebased), ConstraintStatus.ImplicitViolation);
		});

		it("rebases a data change over an incompatible schema change", () => {
			// Rebase `undefined -> 42` over `[number] -> [null]`
			// The new value 42 is valid in the original schema but not the new schema.
			const setRootChange = makeSetRootChange();
			const nullSchemaChange = tagChange(
				makeCompareAndSwapChange(numberSchema, nullSchema),
				mintRevisionTag(),
			);
			const rebased = sharedTreeFamily.rebaser.rebase(
				setRootChange,
				nullSchemaChange,
				revisionMetadataSourceFromInfo([]),
			);

			const checkout = checkoutWithContent({ schema: numberSchema, initialTree: undefined });
			checkout.mainBranch.apply(nullSchemaChange, CommitKind.Default, undefined);
			expectSchemaEqual(checkout.storedSchema, nullSchema);
			checkout.mainBranch.apply(
				tagChange(rebased, setRootChange.revision),
				CommitKind.Default,
				undefined,
			);

			expectJsonTree(checkout, []);
			assert.equal(getConstraintStatus(rebased), ConstraintStatus.ImplicitViolation);
		});

		it("rebases a schema change over a data change", () => {
			// Rebase `[number] -> [number | string]` over `undefined -> 42`.
			const { setRootChange, allowStrings } = makeSetRootAndWideningChanges();
			const rebased = sharedTreeFamily.rebaser.rebase(
				allowStrings,
				setRootChange,
				revisionMetadataSourceFromInfo([]),
			);

			const checkout = checkoutWithContent({ schema: numberSchema, initialTree: undefined });
			checkout.mainBranch.apply(setRootChange, CommitKind.Default, undefined);
			expectJsonTree(checkout, [42]);
			checkout.mainBranch.apply(
				tagChange(rebased, allowStrings.revision),
				CommitKind.Default,
				undefined,
			);

			// Once rebasing preserves the widening, the schema will also allow strings.
			expectSchemaEqual(checkout.storedSchema, numberSchema);
			expectJsonTree(checkout, [42]);
			assert.equal(getConstraintStatus(rebased), ConstraintStatus.ImplicitViolation);
		});

		it("rebases a schema change over a schema change", () => {
			// Rebase `[] -> [number | string]` over `[] -> [number]`.
			const allowNumbersAndStrings = makeAnonChange(
				makeWideningChange(emptySchema, numberOrStringSchema),
			);
			const allowNumbers = tagChange(
				makeWideningChange(emptySchema, numberSchema),
				mintRevisionTag(),
			);
			const rebased = sharedTreeFamily.rebaser.rebase(
				allowNumbersAndStrings,
				allowNumbers,
				revisionMetadataSourceFromInfo([]),
			);

			const checkout = checkoutWithContent({ schema: emptySchema, initialTree: undefined });
			checkout.mainBranch.apply(allowNumbers, CommitKind.Default, undefined);
			expectSchemaEqual(checkout.storedSchema, numberSchema);
			checkout.mainBranch.apply(
				tagChange(rebased, mintRevisionTag()),
				CommitKind.Default,
				undefined,
			);

			// Once rebasing preserves the wider proposal, the schema will also allow strings.
			expectSchemaEqual(checkout.storedSchema, numberSchema);
			assert.equal(getConstraintStatus(rebased), ConstraintStatus.ImplicitViolation);
		});

		it("rebasing a schema change over a temporarily incompatible schema leaves it conflicted", () => {
			// Rebase `[] -> [number | string]` over `[] -> [null] -> [number]`.
			// The proposed schema conflicts with [null] but is strictly wider than [number].
			const rebasingChange = makeAnonChange(
				makeWideningChange(emptySchema, numberOrStringSchema),
			);

			const addNullSchema = tagChange(
				makeWideningChange(emptySchema, nullSchema),
				mintRevisionTag(),
			);

			const replaceNullWithNumber = tagChange(
				makeCompareAndSwapChange(nullSchema, numberSchema),
				mintRevisionTag(),
			);

			const rebasedOverNull = sharedTreeFamily.rebaser.rebase(
				rebasingChange,
				addNullSchema,
				revisionMetadataSourceFromInfo([]),
			);

			const rebasedOverNumber = sharedTreeFamily.rebaser.rebase(
				makeAnonChange(rebasedOverNull),
				replaceNullWithNumber,
				revisionMetadataSourceFromInfo([]),
			);

			// Check that a checkout's stored schema evolves as expected as we apply the changes
			const checkout = checkoutWithContent({ schema: emptySchema, initialTree: undefined });
			checkout.mainBranch.apply(addNullSchema, CommitKind.Default, undefined);
			expectSchemaEqual(checkout.storedSchema, nullSchema);
			checkout.mainBranch.apply(replaceNullWithNumber, CommitKind.Default, undefined);
			expectSchemaEqual(checkout.storedSchema, numberSchema);
			checkout.mainBranch.apply(
				tagChange(rebasedOverNumber, mintRevisionTag()),
				CommitKind.Default,
				undefined,
			);

			// Once the second rebase can clear the conflict, the final schema will allow number | string.
			expectSchemaEqual(checkout.storedSchema, numberSchema);
			assert.equal(getConstraintStatus(rebasedOverNull), ConstraintStatus.ImplicitViolation);
			assert.equal(getConstraintStatus(rebasedOverNumber), ConstraintStatus.ImplicitViolation);
		});

		it("rebasing a data change over a temporarily incompatible schema leaves it conflicted", () => {
			// Rebase `undefined -> 42` over `[number] -> [] -> [number | string]`.
			const setRootChange = makeSetRootChange();
			const emptySchemaChange = tagChange(
				makeCompareAndSwapChange(numberSchema, emptySchema),
				mintRevisionTag(),
			);
			const allowNumbersAndStrings = tagChange(
				makeWideningChange(emptySchema, numberOrStringSchema),
				mintRevisionTag(),
			);

			const rebasedOverEmpty = sharedTreeFamily.rebaser.rebase(
				setRootChange,
				emptySchemaChange,
				revisionMetadataSourceFromInfo([]),
			);
			const rebasedOverNumberOrString = sharedTreeFamily.rebaser.rebase(
				tagChange(rebasedOverEmpty, setRootChange.revision),
				allowNumbersAndStrings,
				revisionMetadataSourceFromInfo([]),
			);

			const checkout = checkoutWithContent({ schema: numberSchema, initialTree: undefined });
			checkout.mainBranch.apply(emptySchemaChange, CommitKind.Default, undefined);
			expectSchemaEqual(checkout.storedSchema, emptySchema);
			checkout.mainBranch.apply(allowNumbersAndStrings, CommitKind.Default, undefined);
			expectSchemaEqual(checkout.storedSchema, numberOrStringSchema);
			checkout.mainBranch.apply(
				tagChange(rebasedOverNumberOrString, setRootChange.revision),
				CommitKind.Default,
				undefined,
			);

			// In the future, once the second rebase can resolve the conflict, the root will contain 42.
			expectJsonTree(checkout, []);
			assert.equal(getConstraintStatus(rebasedOverEmpty), ConstraintStatus.ImplicitViolation);
			assert.equal(
				getConstraintStatus(rebasedOverNumberOrString),
				ConstraintStatus.ImplicitViolation,
			);
		});

		function makeSchemaChange(innerChange: SchemaChangeset): SharedTreeChange {
			return { changes: [{ type: "schema", innerChange }] };
		}

		function makeCompareAndSwapChange(
			input: TreeStoredSchema,
			proposed: TreeStoredSchema,
		): SharedTreeChange {
			return makeSchemaChange(new CompareAndSwapSchemaChangeset(input, proposed));
		}

		function makeWideningChange(
			input: TreeStoredSchema,
			proposed: TreeStoredSchema,
		): SharedTreeChange {
			return makeSchemaChange(new WideningSchemaChangeset(input, proposed));
		}

		function makeSetRootChange(): TaggedChange<SharedTreeChange> {
			let setRootChange: TaggedChange<SharedTreeChange> | undefined;
			const editor = sharedTreeFamily.buildEditor(mintRevisionTag, (change) => {
				// Capture the edit from a builder rather than constructing it manually (this does not apply it to any checkout).
				setRootChange = change;
			});
			editor.optionalField(rootField).set(chunkFromJsonTrees([42]), true);
			assert(setRootChange !== undefined);
			return setRootChange;
		}

		function makeSetRootAndWideningChanges() {
			const setRootChange = makeSetRootChange();
			const allowNumberOrString = tagChange(
				makeWideningChange(numberSchema, numberOrStringSchema),
				mintRevisionTag(),
			);
			return { setRootChange, allowStrings: allowNumberOrString };
		}
	});
});
