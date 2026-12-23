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
	type DetachedNodeRange,
	type TaggedChange,
	type TreeStoredSchema,
	makeAnonChange,
	rebaseChangeOverChanges,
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
	updateRefreshers as updateModularRefreshers,
} from "../../feature-libraries/index.js";
import type { TreeCheckout } from "../../shared-tree/index.js";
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
import type { JsonCompatible, RangeQueryResult } from "../../util/index.js";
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
import {
	NarrowingSchemaChangeset,
	WideningSchemaChangeset,
	// eslint-disable-next-line import-x/no-internal-modules -- The feature-libraries index does not export the narrowing or widening changesets.
} from "../../feature-libraries/schema-change-family/index.js";

import {
	and,
	atMost,
	createNodCheckout,
	numberEditGenerator,
	schemaEditGenerator,
	testSharedTreeAxioms,
} from "./axiomatic/index.js";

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
const numberOrNullSchema: TreeStoredSchema = toStoredSchema(
	SchemaFactory.optional([SchemaFactory.number, SchemaFactory.null]),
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
			/**
			 * The IDs of the nodes that are relevant to this change.
			 * This is the test input.
			 */
			readonly relevant?: DeltaDetachedNodeId[];
			/**
			 * The refreshers associated with this change.
			 * This is the test output.
			 */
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
			getDetachedNodes: (
				id: DeltaDetachedNodeId,
				count: number,
			) => RangeQueryResult<TreeChunk | undefined>,
			removedRoots: Iterable<DetachedNodeRange>,
			requireRefreshers: boolean,
		): ModularChangeset {
			const mockChange = change as unknown as MockChange;
			const relevantToChange = mockChange.relevant ?? [];
			const refreshers: string[] = [];
			for (const { id, count } of removedRoots) {
				// Check that the removed root is indeed relevant to the change
				assert.equal(
					relevantToChange.some((root) => root.major === id.major && root.minor === id.minor),
					true,
				);
				const { value: tree } = getDetachedNodes(id, count);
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
				// Mock for getDetachedNodes
				(id, count): RangeQueryResult<TreeChunk | undefined> => {
					switch (id.minor) {
						case idInForest1.minor: {
							return { value: refresher1, length: count };
						}
						case idInForest2.minor: {
							return { value: refresher2, length: count };
						}
						default: {
							return { value: undefined, length: count };
						}
					}
				},
				// Mock for relevantRemovedRootsFromDataChange
				(change: ModularChangeset): DetachedNodeRange[] =>
					((change as unknown as MockChange).relevant ?? []).map((id) => ({ id, count: 1 })),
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
		it("filters covered spans from later changes without expanding detached node IDs", () => {
			const dataChanges = Array.from({ length: 3 }, () => ({
				...ModularChangeFamily.emptyChange,
			}));
			const relevant: DetachedNodeRange[][] = [
				[{ id: { minor: 100 }, count: 1000 }],
				[{ id: { minor: 0 }, count: 1200 }],
				[{ id: { minor: 0 }, count: 1200 }],
			];
			const queries: DetachedNodeRange[] = [];
			const updated = updateRefreshers(
				{
					changes: dataChanges.flatMap((innerChange) => [
						{ type: "data" as const, innerChange },
						schemaChange,
					]),
				},
				(id, count) => {
					queries.push({ id, count });
					return {
						value: chunkFromJsonTrees(Array.from({ length: count }, (_, i) => id.minor + i)),
						length: count,
					};
				},
				(change) => relevant[dataChanges.indexOf(change)],
				updateModularRefreshers,
			);
			assert.deepEqual(queries, [
				{ id: { minor: 100 }, count: 1000 },
				{ id: { minor: 0 }, count: 100 },
				{ id: { minor: 1100 }, count: 100 },
			]);
			const refreshed = updated.changes.filter((change) => change.type === "data");
			assert.deepEqual(
				refreshed.map((change) => change.innerChange.refreshers?.size ?? 0),
				[1, 2, 0],
			);
			for (const change of refreshed) {
				for (const chunk of change.innerChange.refreshers?.values() ?? []) {
					chunk.referenceRemoved();
				}
			}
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
		/**
		 * Test cases for rebasing data and schema changes.
		 * Each case describes its "true compatibility": whether the change could _possibly_ be applied successfully after rebasing over one or more changes.
		 */
		const cases = {
			dataOverSchema: {
				/**
				 * A data edit rebases over a schema edit.
				 * The resulting schema allows every state permitted by the data edit's authoring schema.
				 */
				compatible: "compatible",
				/**
				 * A data edit rebases over a schema edit.
				 * The resulting schema excludes the value being written, which the data edit's authoring schema allowed.
				 */
				incompatible: "incompatible",
				/**
				 * A conflicted data edit rebases over a schema change.
				 * The resulting schema again allows every state permitted by the data edit's authoring schema.
				 */
				schemaConflictedThenCompatible: "schemaConflictedThenCompatible",
				/**
				 * A data edit conflicts when it rebases over the first schema change.
				 * It then rebases over a second schema change that still excludes the value being written.
				 */
				schemaConflictedThenIncompatible: "schemaConflictedThenIncompatible",
			},
			schemaOverData: {
				/**
				 * A schema change rebases over a data edit.
				 * Its proposed schema allows every state permitted by the data edit's authoring schema.
				 */
				compatible: "compatible",
				/**
				 * A schema change rebases over a data edit.
				 * Its proposed schema excludes the value written by the data edit.
				 */
				incompatible: "incompatible",
				// A second data edit cannot change the schema that made the first data edit incompatible with the proposal.
				// Only a schema change can resolve that conflict.
				// dataConflictedThenCompatible: "dataConflictedThenCompatible",
				/**
				 * A schema change conflicts when it rebases over a data edit.
				 * The next data edit replaces the first value with another value the proposed schema excludes.
				 */
				dataConflictedThenIncompatible: "dataConflictedThenIncompatible",
				/**
				 * A schema-conflicted proposal rebases over a compatible data edit.
				 * The edit adds no data conflict but cannot clear the schema conflict.
				 */
				schemaConflictedThenCompatible: "schemaConflictedThenCompatible",
				/**
				 * A schema-conflicted proposal rebases over an incompatible data edit.
				 * The edit adds a data conflict without clearing the schema conflict.
				 */
				schemaConflictedThenIncompatible: "schemaConflictedThenIncompatible",
				// As with dataConflictedThenCompatible, another data edit leaves the incompatible authoring schema unchanged.
				// dataAndSchemaConflictedThenCompatible: "dataAndSchemaConflictedThenCompatible",
				/**
				 * A proposal with both a data conflict and a schema conflict rebases over another incompatible data edit.
				 * Neither conflict can clear.
				 */
				dataAndSchemaConflictedThenIncompatible: "dataAndSchemaConflictedThenIncompatible",
			},
			schemaOverSchema: {
				/**
				 * A schema change rebases over another schema change.
				 * The proposed schema is compatible with the schema produced by the base change.
				 */
				compatible: "compatible",
				/**
				 * A schema change rebases over another schema change, but their proposals are divergent.
				 * Neither proposed schema allows every state permitted by the other.
				 */
				incompatible: "incompatible",
				/**
				 * A schema change conflicts when it rebases over the first schema change.
				 * It then rebases over a second schema change whose resulting schema is compatible with the proposal.
				 */
				schemaConflictedThenCompatible: "schemaConflictedThenCompatible",
				/**
				 * A schema change conflicts when it rebases over the first schema change.
				 * The second schema change also produces a schema incompatible with the proposal.
				 */
				schemaConflictedThenIncompatible: "schemaConflictedThenIncompatible",
				/**
				 * A schema change conflicts when it rebases over a data edit.
				 * It then rebases over a compatible schema change that can resolve the data conflict.
				 */
				dataConflictedThenCompatibleCanResolve: "dataConflictedThenCompatibleCanResolve",
				/**
				 * A schema change conflicts when it rebases over a data edit.
				 * The next schema change is compatible with the proposal but still permits data the proposal excludes.
				 */
				dataConflictedThenCompatibleCannotResolve: "dataConflictedThenCompatibleCannotResolve",
				/**
				 * A schema change conflicts when it rebases over a data edit.
				 * The next schema change is incompatible with the proposal and still permits data the proposal excludes.
				 */
				dataConflictedThenIncompatibleCannotResolve:
					"dataConflictedThenIncompatibleCannotResolve",
				/**
				 * A schema change conflicts when it rebases over a data edit.
				 * The next schema change can resolve the data conflict, but the schema change itself is incompatible.
				 */
				dataConflictedThenIncompatibleCanResolve: "dataConflictedThenIncompatibleCanResolve",
			},
		} as const;
		type Cases = typeof cases;
		// This checks that the property values match the property names
		cases satisfies { [Group in keyof Cases]: { [Name in keyof Cases[Group]]: Name } };

		/**
		 * The outcome expected for each of the {@link cases} under one rebase policy.
		 * Different policies may produce different outcomes for the same case.
		 * These outcomes show how closely the policy preserves compatible changes (its "fidelity").
		 */
		type ExpectedOutcomes = {
			readonly [Group in keyof Cases]: {
				readonly [Name in keyof Cases[Group]]: "preserved" | "dropped";
			};
		};

		describe("current policy", () => {
			// How these tests work:
			// Each test case sets up the minimal scenario - some combination of rebasing data changes and schema changes with particular properties.
			// At runtime, the expected outcome ("preserved" or "dropped") is injected and the test uses that to determine what rebase outcome it is looking for.
			// This design allows future changes to the rebase policy to be tested by simply updating (or providing a new set of) the expected outcomes without modifying the test logic itself.
			testRebases({
				dataOverSchema: {
					compatible: "dropped",
					incompatible: "dropped",
					schemaConflictedThenCompatible: "dropped",
					schemaConflictedThenIncompatible: "dropped",
				},
				schemaOverData: {
					compatible: "dropped",
					incompatible: "dropped",
					dataConflictedThenIncompatible: "dropped",
					schemaConflictedThenCompatible: "dropped",
					schemaConflictedThenIncompatible: "dropped",
					dataAndSchemaConflictedThenIncompatible: "dropped",
				},
				schemaOverSchema: {
					compatible: "dropped",
					incompatible: "dropped",
					schemaConflictedThenCompatible: "dropped",
					schemaConflictedThenIncompatible: "dropped",
					dataConflictedThenCompatibleCanResolve: "dropped",
					dataConflictedThenCompatibleCannotResolve: "dropped",
					dataConflictedThenIncompatibleCannotResolve: "dropped",
					dataConflictedThenIncompatibleCanResolve: "dropped",
				},
			});
		});

		// This (currently not implemented) policy describes the future behavior we want when schema and data changes properly rebase over each other.
		describe.skip("future policy", () => {
			testRebases({
				dataOverSchema: {
					compatible: "preserved",
					incompatible: "dropped",
					schemaConflictedThenCompatible: "preserved",
					schemaConflictedThenIncompatible: "dropped",
				},
				schemaOverData: {
					compatible: "preserved",
					incompatible: "dropped",
					dataConflictedThenIncompatible: "dropped",
					schemaConflictedThenCompatible: "dropped",
					schemaConflictedThenIncompatible: "dropped",
					dataAndSchemaConflictedThenIncompatible: "dropped",
				},
				schemaOverSchema: {
					compatible: "preserved",
					incompatible: "dropped",
					schemaConflictedThenCompatible: "preserved",
					schemaConflictedThenIncompatible: "dropped",
					dataConflictedThenCompatibleCanResolve: "preserved",
					dataConflictedThenCompatibleCannotResolve: "dropped",
					dataConflictedThenIncompatibleCannotResolve: "dropped",
					dataConflictedThenIncompatibleCanResolve: "dropped",
				},
			});
		});

		function testRebases(expectations: ExpectedOutcomes): void {
			describe("dataOverSchema", () => {
				it(cases.dataOverSchema.compatible, () => {
					// Rebase `undefined -> 42` over `[number] -> [number | string]`
					// The new value 42 is valid in both the original and the widened schema.
					const setRootChange = makeSetRootChange(42);
					const allowNumberOrString = tag(
						makeWideningChange(numberSchema, numberOrStringSchema),
					);
					const rebased = rebase(setRootChange, allowNumberOrString);

					const checkout = checkoutWithContent({
						schema: numberSchema,
						initialTree: undefined,
					});
					apply(checkout, allowNumberOrString);
					expectSchemaEqual(checkout.storedSchema, numberOrStringSchema);
					apply(checkout, tag(rebased, setRootChange.revision));

					const expected = expectations.dataOverSchema.compatible;
					expectJsonTree(checkout, expected === "preserved" ? [42] : []);
					expectSchemaEqual(checkout.storedSchema, numberOrStringSchema);
					expectRebaseStatus(rebased, expected);
				});

				it(cases.dataOverSchema.incompatible, () => {
					// Rebase `undefined -> 42` over `[number] -> [null]`
					// The new value 42 is valid in the original schema but not the new schema.
					const setRootChange = makeSetRootChange(42);
					const nullSchemaChange = tag(makeCompareAndSwapChange(numberSchema, nullSchema));
					const rebased = rebase(setRootChange, nullSchemaChange);

					const checkout = checkoutWithContent({
						schema: numberSchema,
						initialTree: undefined,
					});
					apply(checkout, nullSchemaChange);
					expectSchemaEqual(checkout.storedSchema, nullSchema);
					apply(checkout, tag(rebased, setRootChange.revision));

					const expected = expectations.dataOverSchema.incompatible;
					expectJsonTree(checkout, expected === "preserved" ? [42] : []);
					expectSchemaEqual(checkout.storedSchema, nullSchema);
					expectRebaseStatus(rebased, expected);
				});

				it(cases.dataOverSchema.schemaConflictedThenCompatible, () => {
					// Rebase `undefined -> 42` over `[number] -> [] -> [number | string]`.
					const setRootChange = makeSetRootChange(42);
					const emptySchemaChange = tag(makeCompareAndSwapChange(numberSchema, emptySchema));
					const allowNumbersAndStrings = tag(
						makeWideningChange(emptySchema, numberOrStringSchema),
					);

					const rebasedOverEmpty = rebase(setRootChange, emptySchemaChange);
					assert.equal(
						getConstraintStatus(rebasedOverEmpty),
						ConstraintStatus.ImplicitViolation,
					);
					const rebasedOverNumberOrString = rebase(
						tag(rebasedOverEmpty, setRootChange.revision),
						allowNumbersAndStrings,
					);

					const checkout = checkoutWithContent({
						schema: numberSchema,
						initialTree: undefined,
					});
					apply(checkout, emptySchemaChange);
					expectSchemaEqual(checkout.storedSchema, emptySchema);
					apply(checkout, allowNumbersAndStrings);
					expectSchemaEqual(checkout.storedSchema, numberOrStringSchema);
					apply(checkout, tag(rebasedOverNumberOrString, setRootChange.revision));

					const expected = expectations.dataOverSchema.schemaConflictedThenCompatible;
					expectJsonTree(checkout, expected === "preserved" ? [42] : []);
					expectSchemaEqual(checkout.storedSchema, numberOrStringSchema);
					expectRebaseStatus(rebasedOverNumberOrString, expected);
				});

				it(cases.dataOverSchema.schemaConflictedThenIncompatible, () => {
					// Rebase `undefined -> 42` over `[number] -> [] -> [null]`.
					// The second change widens the empty schema but still does not allow numbers.
					const setRootChange = makeSetRootChange(42);
					const emptySchemaChange = tag(makeCompareAndSwapChange(numberSchema, emptySchema));
					const allowNull = tag(makeWideningChange(emptySchema, nullSchema));

					const rebasedOverEmpty = rebase(setRootChange, emptySchemaChange);
					assert.equal(
						getConstraintStatus(rebasedOverEmpty),
						ConstraintStatus.ImplicitViolation,
					);
					const rebasedOverNull = rebase(
						tag(rebasedOverEmpty, setRootChange.revision),
						allowNull,
					);

					const checkout = checkoutWithContent({
						schema: numberSchema,
						initialTree: undefined,
					});
					apply(checkout, emptySchemaChange);
					expectSchemaEqual(checkout.storedSchema, emptySchema);
					apply(checkout, allowNull);
					expectSchemaEqual(checkout.storedSchema, nullSchema);
					apply(checkout, tag(rebasedOverNull, setRootChange.revision));

					const expected = expectations.dataOverSchema.schemaConflictedThenIncompatible;
					expectJsonTree(checkout, expected === "preserved" ? [42] : []);
					expectSchemaEqual(checkout.storedSchema, nullSchema);
					expectRebaseStatus(rebasedOverNull, expected);
				});
			});

			describe("schemaOverData", () => {
				it(cases.schemaOverData.compatible, () => {
					// Rebase `[number] -> [number | string]` over `undefined -> 42`.
					const setRootChange = makeSetRootChange(42);
					const allowNumberOrString = tag(
						makeWideningChange(numberSchema, numberOrStringSchema),
					);
					const rebased = rebase(allowNumberOrString, setRootChange);

					const checkout = checkoutWithContent({
						schema: numberSchema,
						initialTree: undefined,
					});
					apply(checkout, setRootChange);
					expectJsonTree(checkout, [42]);
					apply(checkout, tag(rebased, allowNumberOrString.revision));

					const expected = expectations.schemaOverData.compatible;
					expectJsonTree(checkout, [42]);
					expectSchemaEqual(
						checkout.storedSchema,
						expected === "preserved" ? numberOrStringSchema : numberSchema,
					);
					expectRebaseStatus(rebased, expected);
				});

				it(cases.schemaOverData.incompatible, () => {
					// Rebase `[number] -> [null]` over `undefined -> 42`.
					const setRootChange = makeSetRootChange(42);
					const nullSchemaChange = tag(makeCompareAndSwapChange(numberSchema, nullSchema));
					const rebased = rebase(nullSchemaChange, setRootChange);

					const checkout = checkoutWithContent({
						schema: numberSchema,
						initialTree: undefined,
					});
					apply(checkout, setRootChange);
					expectJsonTree(checkout, [42]);
					apply(checkout, tag(rebased, nullSchemaChange.revision));

					const expected = expectations.schemaOverData.incompatible;
					expectJsonTree(checkout, [42]);
					expectSchemaEqual(
						checkout.storedSchema,
						expected === "preserved" ? nullSchema : numberSchema,
					);
					expectRebaseStatus(rebased, expected);
				});

				it(cases.schemaOverData.dataConflictedThenIncompatible, () => {
					// Rebase `[number] -> [null]` over `undefined -> 42 -> 43`.
					const nullSchemaChange = tag(makeCompareAndSwapChange(numberSchema, nullSchema));
					const set42 = makeSetRootChange(42);
					const replaceWith43 = makeSetRootChange(43, false);

					const rebasedOver42 = rebase(nullSchemaChange, set42);
					assert.equal(getConstraintStatus(rebasedOver42), ConstraintStatus.ImplicitViolation);
					const rebasedOver43 = rebase(
						tag(rebasedOver42, nullSchemaChange.revision),
						replaceWith43,
					);

					const checkout = checkoutWithContent({
						schema: numberSchema,
						initialTree: undefined,
					});
					apply(checkout, set42);
					expectJsonTree(checkout, [42]);
					apply(checkout, replaceWith43);
					expectJsonTree(checkout, [43]);
					apply(checkout, tag(rebasedOver43, nullSchemaChange.revision));

					const expected = expectations.schemaOverData.dataConflictedThenIncompatible;
					expectJsonTree(checkout, [43]);
					expectSchemaEqual(
						checkout.storedSchema,
						expected === "preserved" ? nullSchema : numberSchema,
					);
					expectRebaseStatus(rebasedOver43, expected);
				});

				it(cases.schemaOverData.schemaConflictedThenCompatible, () => {
					// Rebase `[number | null] -> [number | string]` over `[number | null] -> [number]`, then over `undefined -> 42`.
					const { checkout, conflictedProposal } =
						makeSchemaConflictedProposal(numberOrStringSchema);
					const set42 = makeSetRootChange(42);
					const rebasedOver42 = rebase(conflictedProposal, set42);

					apply(checkout, set42);
					expectJsonTree(checkout, [42]);
					apply(checkout, tag(rebasedOver42, conflictedProposal.revision));

					const expected = expectations.schemaOverData.schemaConflictedThenCompatible;
					expectJsonTree(checkout, [42]);
					expectSchemaEqual(
						checkout.storedSchema,
						expected === "preserved" ? numberOrStringSchema : numberSchema,
					);
					expectRebaseStatus(rebasedOver42, expected);
				});

				it(cases.schemaOverData.schemaConflictedThenIncompatible, () => {
					// Rebase `[number | null] -> [null]` over `[number | null] -> [number]`, then over `undefined -> 42`.
					const { checkout, conflictedProposal } = makeSchemaConflictedProposal(nullSchema);
					const set42 = makeSetRootChange(42);
					const rebasedOver42 = rebase(conflictedProposal, set42);

					apply(checkout, set42);
					expectJsonTree(checkout, [42]);
					apply(checkout, tag(rebasedOver42, conflictedProposal.revision));

					const expected = expectations.schemaOverData.schemaConflictedThenIncompatible;
					expectJsonTree(checkout, [42]);
					expectSchemaEqual(
						checkout.storedSchema,
						expected === "preserved" ? nullSchema : numberSchema,
					);
					expectRebaseStatus(rebasedOver42, expected);
				});

				it(cases.schemaOverData.dataAndSchemaConflictedThenIncompatible, () => {
					// Rebase `[number | null] -> [null]` over `[number | null] -> [number]`, then over `undefined -> 42 -> 43`.
					const { checkout, conflictedProposal } = makeSchemaConflictedProposal(nullSchema);
					const set42 = makeSetRootChange(42);
					const replaceWith43 = makeSetRootChange(43, false);
					const rebasedOver42 = rebase(conflictedProposal, set42);
					expectRebaseStatus(rebasedOver42, "dropped");
					const rebasedOver43 = rebase(
						tag(rebasedOver42, conflictedProposal.revision),
						replaceWith43,
					);

					apply(checkout, set42);
					expectJsonTree(checkout, [42]);
					apply(checkout, replaceWith43);
					expectJsonTree(checkout, [43]);
					apply(checkout, tag(rebasedOver43, conflictedProposal.revision));

					const expected = expectations.schemaOverData.dataAndSchemaConflictedThenIncompatible;
					expectJsonTree(checkout, [43]);
					expectSchemaEqual(
						checkout.storedSchema,
						expected === "preserved" ? nullSchema : numberSchema,
					);
					expectRebaseStatus(rebasedOver43, expected);
				});
			});

			describe("schemaOverSchema", () => {
				it(cases.schemaOverSchema.compatible, () => {
					// Rebase `[] -> [number | string]` over `[] -> [number]`.
					const allowNumbersAndStrings = makeAnonChange(
						makeWideningChange(emptySchema, numberOrStringSchema),
					);
					const allowNumbers = tag(makeWideningChange(emptySchema, numberSchema));
					const rebased = rebase(allowNumbersAndStrings, allowNumbers);

					const checkout = checkoutWithContent({
						schema: emptySchema,
						initialTree: undefined,
					});
					apply(checkout, allowNumbers);
					expectSchemaEqual(checkout.storedSchema, numberSchema);
					apply(checkout, tag(rebased));

					const expected = expectations.schemaOverSchema.compatible;
					expectJsonTree(checkout, []);
					expectSchemaEqual(
						checkout.storedSchema,
						expected === "preserved" ? numberOrStringSchema : numberSchema,
					);
					expectRebaseStatus(rebased, expected);
				});

				it(cases.schemaOverSchema.incompatible, () => {
					// Rebase `[] -> [number | string]` over `[] -> [null]`.
					const allowNumbersAndStrings = makeAnonChange(
						makeWideningChange(emptySchema, numberOrStringSchema),
					);
					const allowNull = tag(makeWideningChange(emptySchema, nullSchema));
					const rebased = rebase(allowNumbersAndStrings, allowNull);

					const checkout = checkoutWithContent({
						schema: emptySchema,
						initialTree: undefined,
					});
					apply(checkout, allowNull);
					expectSchemaEqual(checkout.storedSchema, nullSchema);
					apply(checkout, tag(rebased));

					const expected = expectations.schemaOverSchema.incompatible;
					expectJsonTree(checkout, []);
					expectSchemaEqual(
						checkout.storedSchema,
						expected === "preserved" ? numberOrStringSchema : nullSchema,
					);
					expectRebaseStatus(rebased, expected);
				});

				it(cases.schemaOverSchema.schemaConflictedThenCompatible, () => {
					// Rebase `[] -> [number | string]` over `[] -> [null] -> [number]`.
					// The proposed schema conflicts with [null] but is strictly wider than [number].
					const rebasingChange = makeAnonChange(
						makeWideningChange(emptySchema, numberOrStringSchema),
					);

					const addNullSchema = tag(makeWideningChange(emptySchema, nullSchema));

					const replaceNullWithNumber = tag(
						makeCompareAndSwapChange(nullSchema, numberSchema),
					);

					const rebasedOverNull = rebase(rebasingChange, addNullSchema);
					assert.equal(
						getConstraintStatus(rebasedOverNull),
						ConstraintStatus.ImplicitViolation,
					);

					const rebasedOverNumber = rebase(
						makeAnonChange(rebasedOverNull),
						replaceNullWithNumber,
					);

					// Check that a checkout's stored schema evolves as expected as we apply the changes
					const checkout = checkoutWithContent({
						schema: emptySchema,
						initialTree: undefined,
					});
					apply(checkout, addNullSchema);
					expectSchemaEqual(checkout.storedSchema, nullSchema);
					apply(checkout, replaceNullWithNumber);
					expectSchemaEqual(checkout.storedSchema, numberSchema);
					apply(checkout, tag(rebasedOverNumber));

					const expected = expectations.schemaOverSchema.schemaConflictedThenCompatible;
					expectJsonTree(checkout, []);
					expectSchemaEqual(
						checkout.storedSchema,
						expected === "preserved" ? numberOrStringSchema : numberSchema,
					);
					expectRebaseStatus(rebasedOverNumber, expected);
				});

				it(cases.schemaOverSchema.schemaConflictedThenIncompatible, () => {
					// Rebase `[] -> [null]` over `[] -> [number] -> [number | string]`.
					const allowNull = makeAnonChange(makeWideningChange(emptySchema, nullSchema));
					const allowNumbers = tag(makeWideningChange(emptySchema, numberSchema));
					const allowNumberOrString = tag(
						makeWideningChange(numberSchema, numberOrStringSchema),
					);

					const rebasedOverNumber = rebase(allowNull, allowNumbers);
					assert.equal(
						getConstraintStatus(rebasedOverNumber),
						ConstraintStatus.ImplicitViolation,
					);
					const rebasedOverNumberOrString = rebase(
						makeAnonChange(rebasedOverNumber),
						allowNumberOrString,
					);

					const checkout = checkoutWithContent({
						schema: emptySchema,
						initialTree: undefined,
					});
					apply(checkout, allowNumbers);
					expectSchemaEqual(checkout.storedSchema, numberSchema);
					apply(checkout, allowNumberOrString);
					expectSchemaEqual(checkout.storedSchema, numberOrStringSchema);
					apply(checkout, tag(rebasedOverNumberOrString));

					const expected = expectations.schemaOverSchema.schemaConflictedThenIncompatible;
					expectJsonTree(checkout, []);
					expectSchemaEqual(
						checkout.storedSchema,
						expected === "preserved" ? nullSchema : numberOrStringSchema,
					);
					expectRebaseStatus(rebasedOverNumberOrString, expected);
				});

				it(cases.schemaOverSchema.dataConflictedThenCompatibleCanResolve, () => {
					// Rebase `[number | string] -> [number]` over `undefined -> 42`, then over `[number | string] -> [number]`.
					// The write of 42 is valid under both schemas, but its authoring schema also permits strings.
					const narrowToNumber = tag(
						makeSchemaChange(new NarrowingSchemaChangeset(numberOrStringSchema, numberSchema)),
					);
					const set42 = makeSetRootChange(42);
					const installNumber = tag(
						makeCompareAndSwapChange(numberOrStringSchema, numberSchema),
					);

					const rebasedOver42 = rebase(narrowToNumber, set42);
					assert.equal(getConstraintStatus(rebasedOver42), ConstraintStatus.ImplicitViolation);
					const rebasedOverNumber = rebase(
						tag(rebasedOver42, narrowToNumber.revision),
						installNumber,
					);

					const checkout = checkoutWithContent({
						schema: numberOrStringSchema,
						initialTree: undefined,
					});
					apply(checkout, set42);
					expectJsonTree(checkout, [42]);
					apply(checkout, installNumber);
					expectSchemaEqual(checkout.storedSchema, numberSchema);
					apply(checkout, tag(rebasedOverNumber, narrowToNumber.revision));

					// The base already installed the proposed schema, so only the constraint status distinguishes the outcomes.
					expectJsonTree(checkout, [42]);
					expectSchemaEqual(checkout.storedSchema, numberSchema);
					expectRebaseStatus(
						rebasedOverNumber,
						expectations.schemaOverSchema.dataConflictedThenCompatibleCanResolve,
					);
				});

				it(cases.schemaOverSchema.dataConflictedThenCompatibleCannotResolve, () => {
					// Rebase `[number | string] -> []` over `undefined -> 42`, then over `[number | string] -> [number]`.
					// The number schema allows both an empty root and 42, but the proposal allows only an empty root.
					const requireEmptyRoot = tag(
						makeSchemaChange(new NarrowingSchemaChangeset(numberOrStringSchema, emptySchema)),
					);
					const set42 = makeSetRootChange(42);
					const installNumber = tag(
						makeCompareAndSwapChange(numberOrStringSchema, numberSchema),
					);

					const rebasedOver42 = rebase(requireEmptyRoot, set42);
					assert.equal(getConstraintStatus(rebasedOver42), ConstraintStatus.ImplicitViolation);
					const rebasedOverNumber = rebase(
						tag(rebasedOver42, requireEmptyRoot.revision),
						installNumber,
					);

					const checkout = checkoutWithContent({
						schema: numberOrStringSchema,
						initialTree: undefined,
					});
					apply(checkout, set42);
					expectJsonTree(checkout, [42]);
					apply(checkout, installNumber);
					expectSchemaEqual(checkout.storedSchema, numberSchema);
					apply(checkout, tag(rebasedOverNumber, requireEmptyRoot.revision));

					const expected =
						expectations.schemaOverSchema.dataConflictedThenCompatibleCannotResolve;
					expectJsonTree(checkout, [42]);
					expectSchemaEqual(
						checkout.storedSchema,
						expected === "preserved" ? emptySchema : numberSchema,
					);
					expectRebaseStatus(rebasedOverNumber, expected);
				});

				it(cases.schemaOverSchema.dataConflictedThenIncompatibleCannotResolve, () => {
					// Rebase `[number | null] -> [null]` over `undefined -> 42`, then over `[number | null] -> [number]`.
					// The installed schema allows 42, but the proposal still excludes it.
					checkDataConflictedProposalOverNumber(
						nullSchema,
						expectations.schemaOverSchema.dataConflictedThenIncompatibleCannotResolve,
					);
				});

				it(cases.schemaOverSchema.dataConflictedThenIncompatibleCanResolve, () => {
					// Rebase `[number | null] -> [number | string]` over `undefined -> 42`, then over `[number | null] -> [number]`.
					// The proposal excludes null, but allows every state permitted by the installed number schema.
					checkDataConflictedProposalOverNumber(
						numberOrStringSchema,
						expectations.schemaOverSchema.dataConflictedThenIncompatibleCanResolve,
					);
				});
			});
		}

		function makeSchemaConflictedProposal(proposed: TreeStoredSchema) {
			const proposal = tag(makeCompareAndSwapChange(numberOrNullSchema, proposed));
			const installNumber = tag(makeCompareAndSwapChange(numberOrNullSchema, numberSchema));
			const rebasedOverNumber = rebase(proposal, installNumber);
			expectRebaseStatus(rebasedOverNumber, "dropped");

			const checkout = checkoutWithContent({
				schema: numberOrNullSchema,
				initialTree: undefined,
			});
			apply(checkout, installNumber);
			expectSchemaEqual(checkout.storedSchema, numberSchema);
			return { checkout, conflictedProposal: tag(rebasedOverNumber, proposal.revision) };
		}

		function checkDataConflictedProposalOverNumber(
			proposed: TreeStoredSchema,
			expected: "preserved" | "dropped",
		): void {
			const proposal = tag(makeCompareAndSwapChange(numberOrNullSchema, proposed));
			const set42 = makeSetRootChange(42);
			const installNumber = tag(makeCompareAndSwapChange(numberOrNullSchema, numberSchema));

			const rebasedOver42 = rebase(proposal, set42);
			assert.equal(getConstraintStatus(rebasedOver42), ConstraintStatus.ImplicitViolation);
			// Installing the number schema breaks the proposal's CAS precondition in both cases.
			const rebasedOverNumber = rebase(tag(rebasedOver42, proposal.revision), installNumber);

			const checkout = checkoutWithContent({
				schema: numberOrNullSchema,
				initialTree: undefined,
			});
			apply(checkout, set42);
			expectJsonTree(checkout, [42]);
			apply(checkout, installNumber);
			expectSchemaEqual(checkout.storedSchema, numberSchema);
			apply(checkout, tag(rebasedOverNumber, proposal.revision));
			expectJsonTree(checkout, [42]);
			expectSchemaEqual(
				checkout.storedSchema,
				expected === "preserved" ? proposed : numberSchema,
			);
			expectRebaseStatus(rebasedOverNumber, expected);
		}

		function expectRebaseStatus(
			rebased: SharedTreeChange,
			expected: "preserved" | "dropped",
		): void {
			assert.equal(
				getConstraintStatus(rebased),
				expected === "preserved"
					? ConstraintStatus.Satisfied
					: ConstraintStatus.ImplicitViolation,
			);
		}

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

		function makeSetRootChange(
			value: JsonCompatible,
			wasEmpty = true,
		): TaggedChange<SharedTreeChange> {
			let setRootChange: TaggedChange<SharedTreeChange> | undefined;
			const editor = sharedTreeFamily.buildEditor(mintRevisionTag, (change) => {
				// Capture the edit from a builder rather than constructing it manually (this does not apply it to any checkout).
				setRootChange = change;
			});
			editor.optionalField(rootField).set(chunkFromJsonTrees([value]), wasEmpty);
			assert(setRootChange !== undefined);
			return setRootChange;
		}

		function tag(
			change: SharedTreeChange,
			revision = mintRevisionTag(),
		): TaggedChange<SharedTreeChange> {
			return tagChange(change, revision);
		}

		function rebase(
			change: TaggedChange<SharedTreeChange>,
			over: TaggedChange<SharedTreeChange>,
		): SharedTreeChange {
			return rebaseChangeOverChanges(sharedTreeFamily.rebaser, change, [over]);
		}

		function apply(checkout: TreeCheckout, change: TaggedChange<SharedTreeChange>): void {
			checkout.mainBranch.apply(change, CommitKind.Default, undefined);
		}
	});

	// This suite tests the internal consistency of the SharedTreeChangeFamily rebaser layer.
	testSharedTreeAxioms({
		title: "axioms tests",
		createCheckout: createNodCheckout,
		generateOperations: and(atMost(1, schemaEditGenerator), atMost(1, numberEditGenerator)),
		config: {},
		knownFailures: {
			// This failure to meet the expected axiom `B ↷ (A⁻¹ ○ A) <=> B` means that peers would be at risk of diverging if they attempted to leverage that axiom.
			// For example, if one peer performs a rebase of `B` over `A⁻¹` then rebases the result over `A`, it may not end up with the same change as another peer that notices `(A⁻¹ ○ A)` should cancel out and thefore does not rebase `B` at all.
			// To avoid such a divergence in practice, we ensure that all peers follow the same two rules:
			// 1. Never rebase a branch/change over a branch that contains no concurrent edits. In other words, avoid empty sandwich rebases.
			// 2. Always rebase a branch/change over a branch that contains concurrent edits, even when such edits may cancel out.
			// Note: future versions of the SharedTreeChangeFamily may address this limitation. Even so, the current behavior must be preserved in order to maintain backward compatibility.
			"rebase over empty sandwich":
				"Rebasing a schema change (or rebasing over a schema change) drops the rebased change, so rebasing over its rollback and then the original cannot restore it.",
		},
	});
});
