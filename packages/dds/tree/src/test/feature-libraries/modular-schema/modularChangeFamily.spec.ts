/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { SessionId } from "@fluidframework/id-compressor";
import { deepFreeze as deepFreezeBase } from "@fluidframework/test-runtime-utils/internal";
import { BTree } from "@tylerbu/sorted-btree-es6";

import {
	type CodecWriteOptions,
	currentVersion,
	type IJsonCodec,
	makeCodecFamily,
} from "../../../codec/index.js";
import {
	makeAnonChange,
	type RevisionTag,
	tagChange,
	type TaggedChange,
	type FieldKindIdentifier,
	type FieldKey,
	revisionMetadataSourceFromInfo,
	type DeltaFieldChanges,
	type DeltaRoot,
	type DeltaDetachedNodeId,
	type DetachedNodeRange,
	mapCursorField,
	type ChangeEncodingContext,
	Multiplicity,
	type RevisionInfo,
	type NormalizedFieldUpPath,
	type NormalizedUpPath,
	RebaseValidation,
} from "../../../core/index.js";
import {
	type FieldChangeHandler,
	genericFieldKind,
	type ModularChangeset,
	FlexFieldKind,
	type TreeChunk,
	fieldBatchCodecBuilder,
	type NodeId,
	type FieldKindConfiguration,
	type FieldKindConfigurationEntry,
	makeModularChangeCodecFamily,
	ModularChangeFamily,
	type EncodedModularChangesetV2,
	type FieldChangeRebaser,
	type FieldEditor,
	type EditDescription,
	DefaultRevisionReplacer,
	fieldKindConfigurations,
	newChangeAtomIdBTree,
	ModularChangeFormatVersion,
	NodeMoveType,
	relevantRemovedRoots,
} from "../../../feature-libraries/index.js";
import {
	type EncodedModularChangesetV1,
	type EncodedNodeChangeset,
	type FieldChangeEncodingContext,
	type FieldChangeDecodingContext,
	intoDelta,
	type GlobalEditDescription,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/modular-schema/index.js";
import {
	updateRefreshers,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/modular-schema/modularChangeFamily.js";
import type {
	NodeChangeset,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/modular-schema/modularChangeTypes.js";
import {
	brand,
	brandConst,
	type RangeQueryResult,
	nestedMapFromFlatList,
	tryGetFromNestedMap,
} from "../../../util/index.js";
import { ajvValidator } from "../../codec/index.js";
import { fieldJsonCursor } from "../../json/index.js";
import {
	type EncodingTestData,
	assertDeltaEqual,
	chunkFromJsonTrees,
	makeEncodingTestSuite,
	mintRevisionTag,
	testChangeReceiver,
	testIdCompressor,
	testRevisionTagCodec,
	treeChunkFromCursor,
} from "../../utils.js";
// eslint-disable-next-line import-x/no-internal-modules
import { removeAliases } from "../../../feature-libraries/modular-schema/modularChangeUtils.js";

import { type ValueChangeset, valueField } from "./basicRebasers.js";
import {
	assertEqual,
	assertModularChangesetsEqual,
	assertModularChangesetsEqualIgnoreRebaseVersion,
	Change,
} from "./modularChangesetUtil.js";

type SingleNodeChangeset = NodeId | undefined;
const singleNodeRebaser: FieldChangeRebaser<SingleNodeChangeset> = {
	compose: (change1, change2, composeChild) =>
		change1 === undefined && change2 === undefined
			? undefined
			: composeChild(change1, change2),
	invert: (change) => change,
	filterEdits: (change: SingleNodeChangeset) => change,
	rebase: (change, base, rebaseChild) => rebaseChild(change, base),
	prune: (change, pruneChild) => (change === undefined ? undefined : pruneChild(change)),
	replaceRevisions: (change, replacer) =>
		change === undefined ? undefined : replacer.getUpdatedAtomId(change),
};

const singleNodeEditor: FieldEditor<SingleNodeChangeset> = {
	buildChildChanges: (changes: Iterable<[number, NodeId]>): SingleNodeChangeset => {
		const changesArray = [...changes];
		assert(changesArray.length <= 1, "This field kind only supports one node in its field");
		return changesArray[0] === undefined ? undefined : changesArray[0][1];
	},
};

const emptyEncodedChange = "";
const singleNodeCodec: IJsonCodec<
	SingleNodeChangeset,
	EncodedNodeChangeset | "",
	EncodedNodeChangeset | "",
	FieldChangeEncodingContext,
	FieldChangeDecodingContext
> = {
	encode: (change, context) => {
		return change === undefined ? emptyEncodedChange : context.encodeNode(change);
	},

	decode: (encoded, context) => {
		return encoded === emptyEncodedChange ? undefined : context.decodeNode(encoded);
	},
};

const singleNodeHandler: FieldChangeHandler<SingleNodeChangeset> = {
	rebaser: singleNodeRebaser,
	codecsFactory: (revisionTagCodec) => makeCodecFamily([[1, singleNodeCodec]]),
	editor: singleNodeEditor,
	intoDelta: (change, deltaFromChild): DeltaFieldChanges => ({
		marks: [{ count: 1, fields: change === undefined ? undefined : deltaFromChild(change) }],
	}),

	// We create changesets by composing an empty single node field with a change to the child.
	// We don't want the temporarily empty single node field to be pruned away leaving us with a generic field instead.
	isEmpty: (change) => false,
	getNestedChanges: (change) =>
		change === undefined
			? []
			: [{ nodeId: change, inputRootId: undefined, detachId: undefined }],
	createEmpty: () => undefined,
	getCrossFieldKeys: (_change) => [],
	ensureCompatibility: (change) => change,
};

const singleNodeField = new FlexFieldKind(
	brandConst("SingleNode")<FieldKindIdentifier>(),
	Multiplicity.Single,
	{ changeHandler: singleNodeHandler, allowMonotonicUpgradeFrom: new Set() },
);

export const fieldKindConfiguration: FieldKindConfiguration = new Map<
	FieldKindIdentifier,
	FieldKindConfigurationEntry
>([
	[singleNodeField.identifier, { kind: singleNodeField, formatVersion: 1 }],
	[valueField.identifier, { kind: valueField, formatVersion: 1 }],
]);

const fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind> = new Map(
	[singleNodeField, valueField].map((field) => [field.identifier, field]),
);

const codecOptions: CodecWriteOptions = {
	jsonValidator: ajvValidator,
	minVersionForCollab: currentVersion,
};

const codec = makeModularChangeCodecFamily(
	new Map(
		[...fieldKindConfigurations.keys()].map((version) => [version, fieldKindConfiguration]),
	),
	testRevisionTagCodec,
	fieldBatchCodecBuilder.build(codecOptions),
	codecOptions,
);
const family = new ModularChangeFamily(fieldKinds, codec, codecOptions);

const tag1: RevisionTag = mintRevisionTag();
const tag2: RevisionTag = mintRevisionTag();
const tag3: RevisionTag = mintRevisionTag();
const tag4: RevisionTag = mintRevisionTag();

const fieldA: FieldKey = brand("a");
const fieldB: FieldKey = brand("b");

const valueChange1a: ValueChangeset = { old: 0, new: 1 };
const valueChange1b: ValueChangeset = { old: 0, new: 2 };
const valueChange2: ValueChangeset = { old: 1, new: 2 };

const nodeId1: NodeId = { localId: brand(1) };
const nodeId2: NodeId = { localId: brand(2) };

const pathA: NormalizedFieldUpPath = { parent: undefined, field: fieldA };
const pathA0: NormalizedUpPath = {
	detachedNodeId: undefined,
	parent: undefined,
	parentField: fieldA,
	parentIndex: 0,
};
const pathB: NormalizedFieldUpPath = { parent: undefined, field: fieldB };
const pathB0: NormalizedUpPath = {
	detachedNodeId: undefined,
	parent: undefined,
	parentField: fieldB,
	parentIndex: 0,
};
const pathA0A: NormalizedFieldUpPath = { parent: pathA0, field: fieldA };
const pathA0B: NormalizedFieldUpPath = { parent: pathA0, field: fieldB };
const pathB0A: NormalizedFieldUpPath = { parent: pathB0, field: fieldA };

const mainEditor = family.buildEditor(mintRevisionTag, () => undefined);
const rootChange1a = removeAliases(
	mainEditor.buildChanges([
		{
			type: "field",
			field: pathA,
			fieldKind: singleNodeField.identifier,
			change: brand(undefined),
			revision: tag1,
		},
		{
			type: "field",
			field: pathA0A,
			fieldKind: valueField.identifier,
			change: brand(valueChange1a),
			revision: tag1,
		},
		{
			type: "field",
			field: pathB,
			fieldKind: valueField.identifier,
			change: brand(valueChange2),
			revision: tag1,
		},
	]),
);

const rootChange1aGeneric: ModularChangeset = removeAliases(
	mainEditor.buildChanges([
		{
			type: "field",
			field: pathA0A,
			fieldKind: valueField.identifier,
			change: brand(valueChange1a),
			revision: tag1,
		},
		{
			type: "field",
			field: pathB,
			fieldKind: valueField.identifier,
			change: brand(valueChange2),
			revision: tag1,
		},
	]),
);

const rootChange1b: ModularChangeset = removeAliases(
	mainEditor.buildChanges([
		{
			type: "field",
			field: pathA,
			fieldKind: singleNodeField.identifier,
			change: brand(undefined),
			revision: tag1,
		},
		{
			type: "field",
			field: pathA0A,
			fieldKind: valueField.identifier,
			change: brand(valueChange1b),
			revision: tag1,
		},
		{
			type: "field",
			field: pathA0B,
			fieldKind: valueField.identifier,
			change: brand(valueChange1a),
			revision: tag1,
		},
	]),
);

const rootChange1bGeneric: ModularChangeset = removeAliases(
	mainEditor.buildChanges([
		{
			type: "field",
			field: pathA0A,
			fieldKind: valueField.identifier,
			change: brand(valueChange1b),
			revision: tag1,
		},
		{
			type: "field",
			field: pathA0B,
			fieldKind: valueField.identifier,
			change: brand(valueChange1a),
			revision: tag1,
		},
	]),
);

const rebasedChange: ModularChangeset = removeAliases(
	Change.build(
		{ family, maxId: rootChange1b.maxId },
		Change.field(
			fieldA,
			singleNodeField.identifier,
			singleNodeField.changeHandler.createEmpty(),
			Change.nodeWithId(
				0,
				{ localId: brand(2) },
				Change.field(fieldA, valueField.identifier, valueChange2),
				Change.field(fieldB, valueField.identifier, valueChange1a),
			),
		),
	),
);

const rebasedChangeGeneric: ModularChangeset = removeAliases(
	Change.build(
		{ family, maxId: rootChange1bGeneric.maxId },
		Change.field(
			fieldA,
			genericFieldKind.identifier,
			genericFieldKind.changeHandler.createEmpty(),
			Change.nodeWithId(
				0,
				{ localId: brand(4) },
				Change.field(fieldA, valueField.identifier, valueChange2),
				Change.field(fieldB, valueField.identifier, valueChange1a),
			),
		),
	),
);

const genericChangeRebasedOverSpecific: ModularChangeset = removeAliases(
	Change.build(
		{ family, maxId: rootChange1bGeneric.maxId },
		Change.field(
			fieldA,
			singleNodeField.identifier,
			singleNodeField.changeHandler.createEmpty(),
			Change.nodeWithId(
				0,
				{ localId: brand(4) },
				Change.field(fieldA, valueField.identifier, valueChange2),
				Change.field(fieldB, valueField.identifier, valueChange1a),
			),
		),
	),
);

const rootChange2: ModularChangeset = removeAliases(
	mainEditor.buildChanges([
		{
			type: "field",
			field: pathA,
			fieldKind: singleNodeField.identifier,
			change: brand(undefined),
			revision: tag2,
		},
		{
			type: "field",
			field: pathA0A,
			fieldKind: valueField.identifier,
			change: brand(valueChange2),
			revision: tag2,
		},
		{
			type: "field",
			field: pathA0B,
			fieldKind: valueField.identifier,
			change: brand(valueChange1a),
			revision: tag2,
		},
	]),
);

const rootChange2Generic: ModularChangeset = removeAliases(
	mainEditor.buildChanges([
		{
			type: "field",
			field: pathA0A,
			fieldKind: valueField.identifier,
			change: brand(valueChange2),
			revision: tag2,
		},
		{
			type: "field",
			field: pathA0B,
			fieldKind: valueField.identifier,
			change: brand(valueChange1a),
			revision: tag2,
		},
	]),
);

const rootChange3: ModularChangeset = removeAliases(
	mainEditor.buildChanges([
		{
			type: "field",
			field: pathA,
			fieldKind: singleNodeField.identifier,
			change: brand(undefined),
			revision: tag3,
		},
		{
			type: "field",
			field: pathA0A,
			fieldKind: valueField.identifier,
			change: brand(valueChange1a),
			revision: tag3,
		},
	]),
);

const rootChange4: ModularChangeset = removeAliases(
	family.compose([
		tagChangeInline(rootChange3, tag4),
		makeAnonChange(buildExistsConstraint(pathA0)),
	]),
);

const dummyRevisionTag = mintRevisionTag();

const rootChangeWithoutNodeFieldChanges: ModularChangeset = family.compose([
	tagChangeInline(
		buildChangeset([
			{
				type: "field",
				field: pathA,
				fieldKind: singleNodeField.identifier,
				change: brand(undefined),
				revision: dummyRevisionTag,
			},
		]),
		dummyRevisionTag,
	),
	makeAnonChange(buildExistsConstraint(pathA0)),
]);

const objectNode = chunkFromJsonTrees([{}]);
const node1Chunk = chunkFromJsonTrees([1]);
const nodesChunk = treeChunkFromCursor(fieldJsonCursor([{}, {}]));

describe("ModularChangeFamily", () => {
	describe("buildChanges", () => {
		for (const [name, field] of [
			["at the root", pathA],
			["under a node", pathA0A],
		] as const) {
			it(`builds a single field edit ${name}, with built content, as composing them would`, () => {
				const build: GlobalEditDescription = {
					type: "global",
					revision: tag1,
					builds: newChangeAtomIdBTree([[[tag1, brand(0)], node1Chunk]]),
				};
				const edit: EditDescription = {
					type: "field",
					field,
					fieldKind: valueField.identifier,
					change: brand(valueChange1a),
					revision: tag1,
				};
				// Each editor allocates node IDs from 0, so both changesets use the same IDs.
				const built = family
					.buildEditor(mintRevisionTag, () => undefined)
					.buildChanges([build, edit]);
				const separateEditor = family.buildEditor(mintRevisionTag, () => undefined);
				const composed = family.compose([
					makeAnonChange(separateEditor.buildChanges([build])),
					makeAnonChange(separateEditor.buildChanges([edit])),
				]);
				assertEqual(
					removeAliases(built),
					removeAliases({ ...composed, revisions: [{ revision: tag1 }] }),
				);
				assert(built.builds?.size === 1);
			});
		}

		it("keeps the earliest of several builds of the same ID, as composing them would", () => {
			const builds = [node1Chunk, nodesChunk].map(
				(chunk): GlobalEditDescription => ({
					type: "global",
					revision: tag1,
					builds: newChangeAtomIdBTree([[[tag1, brand(0)], chunk]]),
				}),
			);
			const edit: EditDescription = {
				type: "field",
				field: pathA,
				fieldKind: valueField.identifier,
				change: brand(valueChange1a),
				revision: tag1,
			};
			const built = family
				.buildEditor(mintRevisionTag, () => undefined)
				.buildChanges([...builds, edit]);
			const separateEditor = family.buildEditor(mintRevisionTag, () => undefined);
			const composed = family.compose(
				[...builds, edit].map((change) =>
					makeAnonChange(separateEditor.buildChanges([change])),
				),
			);
			assertEqual(
				removeAliases(built),
				removeAliases({ ...composed, revisions: [{ revision: tag1 }] }),
			);
			assert.equal(built.builds?.get([tag1, brand(0)]), node1Chunk);
		});
	});

	describe("compose", () => {
		const composedValues: ValueChangeset = { old: 0, new: 2 };

		const composedNodeChange: NodeChangeset = {
			fieldChanges: new Map([
				[
					fieldA,
					{
						fieldKind: valueField.identifier,
						change: brand(composedValues),
					},
				],
				[
					fieldB,
					{
						fieldKind: valueField.identifier,
						change: brand(valueChange1a),
					},
				],
			]),
		};

		it("prioritizes earlier build entries when faced with duplicates", () => {
			const change1: ModularChangeset = {
				...Change.empty(),
				builds: newChangeAtomIdBTree([
					[[undefined as RevisionTag | undefined, brand(0)], node1Chunk],
				]),
			};
			const change2: ModularChangeset = {
				...Change.empty(),
				builds: newChangeAtomIdBTree([
					[
						[undefined as RevisionTag | undefined, brand(0)],
						treeChunkFromCursor(fieldJsonCursor([2])),
					],
				]),
			};

			assertEqual(family.compose([makeAnonChange(change1), makeAnonChange(change2)]), change1);
		});

		it("compose specific ○ specific", () => {
			const expectedRevision: RevisionInfo[] = [{ revision: tag1 }, { revision: tag2 }];
			const expectedCompose = {
				...tagChangeInline(
					Change.build(
						{ family, maxId: rootChange2.maxId },
						Change.field(
							fieldA,
							singleNodeField.identifier,
							singleNodeField.changeHandler.createEmpty(),
							Change.node(
								0,
								Change.field(fieldA, valueField.identifier, composedValues),
								Change.field(fieldB, valueField.identifier, valueChange1a),
							),
						),
						Change.field(fieldB, valueField.identifier, valueChange2),
					),
					tag1,
				).change,
				revisions: expectedRevision,
			};

			const composed = removeAliases(
				family.compose([makeAnonChange(rootChange1a), makeAnonChange(rootChange2)]),
			);

			assertEqual(composed, expectedCompose);
		});

		it("compose specific ○ generic", () => {
			const expectedRevision: RevisionInfo[] = [{ revision: tag1 }, { revision: tag2 }];
			const expectedCompose = {
				...tagChangeInline(
					Change.build(
						{ family, maxId: rootChange2Generic.maxId },
						Change.field(
							fieldA,
							singleNodeField.identifier,
							singleNodeField.changeHandler.createEmpty(),
							Change.node(
								0,
								Change.field(fieldA, valueField.identifier, composedValues),
								Change.field(fieldB, valueField.identifier, valueChange1a),
							),
						),
						Change.field(fieldB, valueField.identifier, valueChange2),
					),
					tag1,
				).change,
				revisions: expectedRevision,
			};

			const composed = removeAliases(
				family.compose([makeAnonChange(rootChange1a), makeAnonChange(rootChange2Generic)]),
			);

			assertEqual(composed, expectedCompose);
		});

		it("compose generic ○ specific", () => {
			const expectedRevision: RevisionInfo[] = [{ revision: tag1 }, { revision: tag2 }];
			const expectedCompose = {
				...tagChangeInline(
					Change.build(
						{ family, maxId: rootChange2.maxId },
						Change.field(
							fieldA,
							singleNodeField.identifier,
							singleNodeField.changeHandler.createEmpty(),
							Change.nodeWithId(
								0,
								{ localId: brand(1) },
								Change.field(fieldA, valueField.identifier, composedValues),
								Change.field(fieldB, valueField.identifier, valueChange1a),
							),
						),
						Change.field(fieldB, valueField.identifier, valueChange2),
					),
					tag1,
				).change,
				revisions: expectedRevision,
			};

			const composed = removeAliases(
				family.compose([makeAnonChange(rootChange1aGeneric), makeAnonChange(rootChange2)]),
			);

			assertEqual(composed, expectedCompose);
		});

		it("compose generic ○ generic", () => {
			const expectedRevision: RevisionInfo[] = [{ revision: tag1 }, { revision: tag2 }];
			const expectedCompose = {
				...tagChangeInline(
					Change.build(
						{ family, maxId: rootChange2Generic.maxId },
						Change.field(
							fieldA,
							genericFieldKind.identifier,
							genericFieldKind.changeHandler.createEmpty(),
							Change.nodeWithId(
								0,
								{ localId: brand(1) },
								Change.field(fieldA, valueField.identifier, composedValues),
								Change.field(fieldB, valueField.identifier, valueChange1a),
							),
						),
						Change.field(fieldB, valueField.identifier, valueChange2),
					),
					tag1,
				).change,
				revisions: expectedRevision,
			};

			const composed = removeAliases(
				family.compose([
					makeAnonChange(rootChange1aGeneric),
					makeAnonChange(rootChange2Generic),
				]),
			);

			assertEqual(composed, expectedCompose);
		});

		it("compose tagged changes", () => {
			const change1 = tagChangeInline(
				buildChangeset([
					{
						type: "field",
						field: pathA,
						fieldKind: valueField.identifier,
						change: brand(valueChange1a),
						revision: tag1,
					},
				]),
				tag1,
			);

			const change2 = tagChangeInline(
				buildChangeset([
					{
						type: "field",
						field: pathB,
						fieldKind: singleNodeField.identifier,
						change: brand(undefined),
						revision: tag2,
					},
					{
						type: "field",
						field: pathB0A,
						fieldKind: valueField.identifier,
						change: brand(valueChange2),
						revision: tag2,
					},
				]),
				tag2,
			);

			deepFreeze(change1);
			deepFreeze(change2);
			const composed = family.compose([change1, change2]);

			const nodeId: NodeId = { revision: tag2, localId: brand(0) };
			const expected = Change.build(
				{
					family,
					maxId: change2.change.maxId,
					revisions: [{ revision: tag1 }, { revision: tag2 }],
				},
				Change.field(fieldA, valueField.identifier, valueChange1a),
				Change.field(
					fieldB,
					singleNodeField.identifier,
					singleNodeField.changeHandler.createEmpty(),
					Change.nodeWithId(
						0,
						nodeId,
						Change.field(fieldA, valueField.identifier, valueChange2),
					),
				),
			);

			assertEqual(composed, expected);
		});

		it("build ○ matching destroy = ε", () => {
			const change1: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					builds: newChangeAtomIdBTree([
						[[undefined, brand(0)], node1Chunk],
						[[tag2, brand(0)], node1Chunk],
					]),
				},
				tag1,
			);

			const change2: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					destroys: newChangeAtomIdBTree([
						[[tag1, brand(0)], 1],
						[[undefined, brand(0)], 1],
					]),
				},
				tag2,
			);

			deepFreeze(change1);
			deepFreeze(change2);
			const composed = family.compose([change1, change2]);

			const expected: ModularChangeset = {
				...Change.empty(),
				revisions: [{ revision: tag1 }, { revision: tag2 }],
			};

			assertEqual(composed, expected);
		});

		it("destroy ○ matching build = ε", () => {
			const change1: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					destroys: newChangeAtomIdBTree([
						[[tag1, brand(0)], 1],
						[[undefined, brand(0)], 1],
					]),
				},
				tag2,
			);

			const change2: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					builds: newChangeAtomIdBTree([
						[[undefined, brand(0)], node1Chunk],
						[[tag2, brand(0)], node1Chunk],
					]),
				},
				tag1,
			);

			deepFreeze(change1);
			deepFreeze(change2);
			const composed = family.compose([change1, change2]);

			const expected: ModularChangeset = {
				...Change.empty(),
				revisions: [{ revision: tag2 }, { revision: tag1 }],
			};

			assertEqual(composed, expected);
		});

		it("non-matching builds and destroys", () => {
			const change1: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					builds: newChangeAtomIdBTree([
						[[undefined, brand(0)], node1Chunk],
						[[tag3, brand(0)], node1Chunk],
					]),
					destroys: newChangeAtomIdBTree([
						[[undefined, brand(1)], 1],
						[[tag3, brand(1)], 1],
					]),
				},
				tag1,
			);

			const change2: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					builds: newChangeAtomIdBTree([
						[[undefined, brand(2)], node1Chunk],
						[[tag3, brand(2)], node1Chunk],
					]),
					destroys: newChangeAtomIdBTree([
						[[undefined, brand(3)], 1],
						[[tag3, brand(3)], 1],
					]),
				},
				tag2,
			);

			deepFreeze(change1);
			deepFreeze(change2);
			const composed = family.compose([change1, change2]);

			const expected: ModularChangeset = {
				...Change.empty(),
				builds: newChangeAtomIdBTree([
					[[tag1 as RevisionTag | undefined, brand(0)], node1Chunk],
					[[tag2, brand(2)], node1Chunk],
					[
						[
							tag3,

							brand(0),
						],
						node1Chunk,
					],
					[[tag3, brand(2)], node1Chunk],
				]),
				destroys: newChangeAtomIdBTree([
					[[tag1 as RevisionTag | undefined, brand(1)], 1],
					[[tag2, brand(3)], 1],
					[[tag3, brand(1)], 1],
					[[tag3, brand(3)], 1],
				]),
				revisions: [{ revision: tag1 }, { revision: tag2 }],
			};

			assertEqual(composed, expected);
		});

		it("refreshers", () => {
			const change1: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					refreshers: newChangeAtomIdBTree([
						[[tag3 as RevisionTag | undefined, brand(0)], node1Chunk],
					]),
				},
				tag1,
			);

			const change2: TaggedChange<ModularChangeset> = tagChange(
				{
					...Change.empty(),
					refreshers: newChangeAtomIdBTree([
						[[undefined, brand(2)], node1Chunk],
						[[tag3, brand(2)], node1Chunk],
					]),
					revisions: [{ revision: tag2 }],
				},
				undefined,
			);

			deepFreeze(change1);
			deepFreeze(change2);
			const composed = family.compose([change1, change2]);

			const expected: ModularChangeset = {
				...Change.empty(),
				refreshers: newChangeAtomIdBTree([
					[[undefined, brand(2)], node1Chunk],
					[[tag3, brand(0)], node1Chunk],
					[[tag3, brand(2)], node1Chunk],
				]),
				revisions: [{ revision: tag1 }, { revision: tag2 }],
			};

			assertEqual(composed, expected);
		});

		it("refreshers with the same detached node id", () => {
			const change1: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					refreshers: newChangeAtomIdBTree([
						[[tag3 as RevisionTag | undefined, brand(0)], node1Chunk],
					]),
				},
				tag1,
			);

			const change2: TaggedChange<ModularChangeset> = tagChange(
				{
					...Change.empty(),
					refreshers: newChangeAtomIdBTree([
						[[tag3 as RevisionTag | undefined, brand(0)], objectNode],
					]),
					revisions: [{ revision: tag2 }],
				},
				undefined,
			);

			deepFreeze(change1);
			deepFreeze(change2);
			const composed = family.compose([change1, change2]);

			const expected: ModularChangeset = {
				...Change.empty(),
				refreshers: newChangeAtomIdBTree([
					[[tag3 as RevisionTag | undefined, brand(0)], node1Chunk],
				]),
				revisions: [{ revision: tag1 }, { revision: tag2 }],
			};

			assertEqual(composed, expected);
		});

		it("keeps the earliest refresher for each detached node ID across overlapping chunks", () => {
			const earlier = newChangeAtomIdBTree<TreeChunk>([
				[[tag3, brand(10)], chunkFromJsonTrees(["A"])],
				[[tag3, brand(13)], chunkFromJsonTrees(["D", "E", "F"])],
				[[tag3, brand(18)], chunkFromJsonTrees(["I"])],
			]);
			const later = newChangeAtomIdBTree<TreeChunk>([
				[[tag3, brand(10)], chunkFromJsonTrees(["edited A", "B", "C"])],
				[
					[tag3, brand(14)],
					chunkFromJsonTrees(["edited E", "edited F", "G", "H", "edited I", "J"]),
				],
			]);
			const composed = family.compose(
				[earlier, later].map((refreshers) =>
					makeAnonChange({ ...Change.empty(), refreshers }),
				),
			);
			assert.deepEqual(
				composed.refreshers
					?.toArray()
					.map(([[, id], chunk]) => [
						id,
						mapCursorField(chunk.cursor(), (node) => node.value),
					]),
				[
					[10, ["A"]],
					[11, ["B", "C"]],
					[13, ["D", "E", "F"]],
					[16, ["G", "H"]],
					[18, ["I"]],
					[19, ["J"]],
				],
			);
		});
	});

	describe("invert", () => {
		const valueInverse1: ValueChangeset = { old: 1, new: 0 };
		const valueInverse2: ValueChangeset = { old: 2, new: 1 };

		it("specific", () => {
			const revisionForInvert = mintRevisionTag();
			const expectedInverse: ModularChangeset = {
				...buildChangeset([
					{
						type: "field",
						field: pathA,
						fieldKind: singleNodeField.identifier,
						change: brand(undefined),
						revision: tag1,
					},
					{
						type: "field",
						field: pathA0A,
						fieldKind: valueField.identifier,
						change: brand(valueInverse1),
						revision: tag1,
					},
					{
						type: "field",
						field: pathB,
						fieldKind: valueField.identifier,
						change: brand(valueInverse2),
						revision: tag1,
					},
				]),
				revisions: [{ revision: revisionForInvert }],
			};

			assertEqual(
				family.invert(makeAnonChange(rootChange1a), false, revisionForInvert),
				expectedInverse,
			);
		});

		it("generic", () => {
			const revisionForInvert = mintRevisionTag();
			const expectedInverse: ModularChangeset = {
				...tagChangeInline(
					Change.build(
						{ family, maxId: rootChange1aGeneric.maxId },
						Change.field(
							fieldA,
							genericFieldKind.identifier,
							genericFieldKind.changeHandler.createEmpty(),
							Change.nodeWithId(
								0,
								{ localId: brand(1) },
								Change.field(fieldA, valueField.identifier, valueInverse1),
							),
						),
						Change.field(fieldB, valueField.identifier, valueInverse2),
					),
					tag1,
				).change,
				revisions: [{ revision: revisionForInvert }],
			};

			assertEqual(
				family.invert(makeAnonChange(rootChange1aGeneric), false, revisionForInvert),
				expectedInverse,
			);
		});

		it("build => destroy but only for rollback", () => {
			const change1: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					builds: newChangeAtomIdBTree([
						[[undefined, brand(0)], node1Chunk],
						[[tag2, brand(1)], node1Chunk],
					]),
				},
				tag1,
			);
			deepFreeze(change1);
			const revisionForInvert = mintRevisionTag();
			const actualRollback = family.invert(change1, true, revisionForInvert);
			const actualUndo = family.invert(change1, false, revisionForInvert);

			const expectedRollback: ModularChangeset = {
				...Change.empty(),
				destroys: newChangeAtomIdBTree([
					[[tag1 as RevisionTag | undefined, brand(0)], 1],
					[[tag2, brand(1)], 1],
				]),
				revisions: [{ revision: revisionForInvert, rollbackOf: tag1 }],
			};
			const expectedUndo: ModularChangeset = tagChangeInline(
				Change.empty(),
				revisionForInvert,
			).change;

			assertEqual(actualRollback, expectedRollback);
			assertEqual(actualUndo, expectedUndo);
		});
	});

	describe("rebase", () => {
		it("rebase specific ↷ specific", () => {
			const rebased = family.rebase(
				makeAnonChange(rootChange1b),
				makeAnonChange(rootChange1a),
				revisionMetadataSourceFromInfo([]),
			);
			const tagForCompare = mintRevisionTag();
			assertEqual(
				tagChangeInline(rebased, tagForCompare),
				tagChangeInline(rebasedChange, tagForCompare),
			);
		});

		it("rebase specific ↷ generic", () => {
			const rebased = family.rebase(
				makeAnonChange(rootChange1b),
				makeAnonChange(rootChange1aGeneric),
				revisionMetadataSourceFromInfo([]),
			);
			const tagForCompare = mintRevisionTag();
			assertEqual(
				tagChangeInline(rebased, tagForCompare),
				tagChangeInline(rebasedChange, tagForCompare),
			);
		});

		it("rebase generic ↷ specific", () => {
			const rebased = family.rebase(
				makeAnonChange(rootChange1bGeneric),
				makeAnonChange(rootChange1a),
				revisionMetadataSourceFromInfo([]),
			);
			const tagForCompare = mintRevisionTag();
			assertEqual(
				tagChangeInline(rebased, tagForCompare),
				tagChangeInline(genericChangeRebasedOverSpecific, tagForCompare),
			);
		});

		it("rebase generic ↷ generic", () => {
			const rebased = family.rebase(
				makeAnonChange(rootChange1bGeneric),
				makeAnonChange(rootChange1aGeneric),
				revisionMetadataSourceFromInfo([]),
			);
			const tagForCompare = mintRevisionTag();
			assertEqual(
				tagChangeInline(rebased, tagForCompare),
				tagChangeInline(rebasedChangeGeneric, tagForCompare),
			);
		});
	});

	describe("intoDelta", () => {
		it("fieldChanges", () => {
			const nodeDelta: DeltaFieldChanges = {
				marks: [
					{
						count: 1,
						fields: new Map([
							[fieldA, { marks: [{ count: 1, detach: { minor: 0 }, attach: { minor: 1 } }] }],
						]),
					},
				],
			};

			const expectedDelta: DeltaRoot = {
				fields: new Map([
					[fieldA, nodeDelta],
					[fieldB, { marks: [{ count: 1, detach: { minor: 1 }, attach: { minor: 2 } }] }],
				]),
			};

			const actual = intoDelta(makeAnonChange(rootChange1a), family.fieldKinds);
			assertDeltaEqual(actual, expectedDelta);
		});

		it("builds", () => {
			const change1: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					builds: newChangeAtomIdBTree([
						[[undefined, brand(1)], node1Chunk],
						[
							[
								tag2,

								brand(2),
							],
							node1Chunk,
						],
						[[tag2, brand(3)], nodesChunk],
					]),
				},
				tag1,
			);

			const expectedDelta: DeltaRoot = {
				build: [
					{ id: { major: tag1, minor: 1 }, trees: node1Chunk },
					{ id: { major: tag2, minor: 2 }, trees: node1Chunk },
					{ id: { major: tag2, minor: 3 }, trees: nodesChunk },
				],
			};

			const actual = intoDelta(change1, family.fieldKinds);
			assertDeltaEqual(actual, expectedDelta);
		});

		it("destroys", () => {
			const change1: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					destroys: newChangeAtomIdBTree([
						[[undefined, brand(1)], 1],
						[[tag2, brand(2)], 1],
						[[tag2, brand(3)], 10],
					]),
				},
				tag1,
			);

			const expectedDelta: DeltaRoot = {
				destroy: [
					{ id: { major: tag1, minor: 1 }, count: 1 },
					{ id: { major: tag2, minor: 2 }, count: 1 },
					{ id: { major: tag2, minor: 3 }, count: 10 },
				],
			};

			const actual = intoDelta(change1, family.fieldKinds);
			assertDeltaEqual(actual, expectedDelta);
		});

		it("refreshers", () => {
			const change1: TaggedChange<ModularChangeset> = tagChangeInline(
				{
					...Change.empty(),
					refreshers: newChangeAtomIdBTree([
						[[undefined, brand(1)], node1Chunk],
						[[tag2, brand(2)], node1Chunk],
						[[tag2, brand(3)], nodesChunk],
					]),
				},
				tag1,
			);

			const expectedDelta: DeltaRoot = {
				refreshers: [
					{ id: { major: tag1, minor: 1 }, trees: node1Chunk },
					{ id: { major: tag2, minor: 2 }, trees: node1Chunk },
					{ id: { major: tag2, minor: 3 }, trees: nodesChunk },
				],
			};

			const actual = intoDelta(change1, family.fieldKinds);
			assertDeltaEqual(actual, expectedDelta);
		});
	});

	describe("relevant removed roots", () => {
		const field = { nodeId: undefined, field: brand<FieldKey>("foo") };
		it("keeps a large attach range compact even when a node inside it is edited", () => {
			const change = Change.empty();
			change.crossFieldKeys.set(
				{ revision: tag1, localId: brand(0), target: NodeMoveType.Attach },
				1_000_000,
				field,
			);
			change.rootNodes.nodeChanges.set([tag1, brand(10)], { localId: brand(0) });
			assert.deepEqual(
				[...relevantRemovedRoots(change)],
				[{ id: { major: tag1, minor: 0 }, count: 1_000_000 }],
			);
		});

		it("keeps missing attach spans and revision boundaries separate", () => {
			const change = Change.empty();
			change.crossFieldKeys.set(
				{ revision: tag1, localId: brand(0), target: NodeMoveType.Attach },
				10,
				field,
			);
			change.crossFieldKeys.set(
				{ revision: tag1, localId: brand(3), target: NodeMoveType.Detach },
				4,
				field,
			);
			change.rootNodes.oldToNewId.set({ revision: tag2, localId: brand(0) }, 5, {
				revision: tag2,
				localId: brand(10),
			});
			assert.deepEqual(
				new Set(relevantRemovedRoots(change)),
				new Set([
					{ id: { major: tag1, minor: 0 }, count: 3 },
					{ id: { major: tag1, minor: 7 }, count: 3 },
					{ id: { major: tag2, minor: 0 }, count: 5 },
				]),
			);
		});

		it("excludes nodes detached by the change from the middle of a rename range", () => {
			const change = Change.empty();
			change.rootNodes.oldToNewId.set({ revision: tag1, localId: brand(10) }, 5, {
				revision: tag1,
				localId: brand(20),
			});
			change.crossFieldKeys.set(
				{ revision: tag1, localId: brand(11), target: NodeMoveType.Detach },
				2,
				field,
			);
			assert.deepEqual(
				[...relevantRemovedRoots(change)],
				[
					{ id: { major: tag1, minor: 10 }, count: 1 },
					{ id: { major: tag1, minor: 13 }, count: 2 },
				],
			);
		});
	});

	describe("update refreshers", () => {
		const aMajor = mintRevisionTag();
		const a1 = { major: aMajor, minor: 1 };
		const a2 = { major: aMajor, minor: 2 };
		const bMajor = mintRevisionTag();
		const b1 = { major: bMajor, minor: 1 };

		const node2 = fieldJsonCursor([2]);
		const node2Chunk = treeChunkFromCursor(node2);
		const node3 = fieldJsonCursor([3]);
		const node3Chunk = treeChunkFromCursor(node3);

		const nodesArray: [DeltaDetachedNodeId, TreeChunk][] = [
			[a1, node1Chunk],
			[a2, node2Chunk],
			[b1, node3Chunk],
		];
		const nodeMap = nestedMapFromFlatList(
			nodesArray.map(([{ major, minor }, chunk]) => [major, minor, chunk]),
		);

		const getDetachedNodes = ({
			major,
			minor,
		}: DeltaDetachedNodeId): RangeQueryResult<TreeChunk | undefined> => {
			return { value: tryGetFromNestedMap(nodeMap, major, minor), length: 1 };
		};
		const ranges = (ids: DeltaDetachedNodeId[]): DetachedNodeRange[] =>
			ids.map((id) => ({ id, count: 1 }));

		it("preserves no-change constraints", () => {
			const input: ModularChangeset = {
				...Change.empty(),
				noChangeConstraint: { violated: false },
				noChangeConstraintOnRevert: { violated: false },
			};

			const updated = updateRefreshers(input, getDetachedNodes, []);
			assert.deepEqual(updated, input);
		});

		it("preserves relevant refreshers that are present in the input", () => {
			const input: ModularChangeset = {
				...Change.empty(),
				refreshers: newChangeAtomIdBTree([
					[[aMajor as RevisionTag | undefined, brand(2)], node2Chunk],
				]),
			};

			const expected: ModularChangeset = {
				...Change.empty(),
				refreshers: newChangeAtomIdBTree([
					[[aMajor as RevisionTag | undefined, brand(2)], node2Chunk],
				]),
			};

			const withBuilds = updateRefreshers(input, getDetachedNodes, ranges([a2]));
			assertEqual(withBuilds, expected);
		});

		it("removes irrelevant refreshers that are present in the input", () => {
			const input: ModularChangeset = {
				...Change.empty(),
				refreshers: newChangeAtomIdBTree([
					[[aMajor as RevisionTag | undefined, brand(1)], node1Chunk],
					[[aMajor, brand(2)], node2Chunk],
					[[bMajor, brand(1)], node3Chunk],
				]),
			};

			const expected: ModularChangeset = Change.empty();
			const filtered = updateRefreshers(input, getDetachedNodes, []);
			assertEqual(filtered, expected);
		});

		it("recognizes chunks in the builds array with length longer than one", () => {
			assert.equal(nodesChunk.topLevelLength, 2);
			const input: ModularChangeset = {
				...Change.empty(),
				builds: newChangeAtomIdBTree([
					[[aMajor as RevisionTag | undefined, brand(3)], nodesChunk],
				]),
			};

			const expected: ModularChangeset = {
				...Change.empty(),
				builds: newChangeAtomIdBTree([
					[[aMajor as RevisionTag | undefined, brand(3)], nodesChunk],
				]),
			};

			const withBuilds = updateRefreshers(
				input,
				getDetachedNodes,
				ranges([{ major: aMajor, minor: 4 }]),
			);
			assertEqual(withBuilds, expected);
		});

		describe("attempts to add relevant refreshers that are missing from the input", () => {
			it("adds the missing refresher if the detached node is available", () => {
				const input: ModularChangeset = Change.empty();

				const expected: ModularChangeset = {
					...Change.empty(),
					refreshers: newChangeAtomIdBTree([
						[[aMajor as RevisionTag | undefined, brand(1)], node1Chunk],
						[[aMajor, brand(2)], node2Chunk],
						[[bMajor, brand(1)], node3Chunk],
					]),
				};

				const withBuilds = updateRefreshers(input, getDetachedNodes, ranges([a1, a2, b1]));
				assertEqual(withBuilds, expected);
			});

			it("replaces outdated refreshers", () => {
				const input: ModularChangeset = {
					...Change.empty(),
					refreshers: newChangeAtomIdBTree([
						[[aMajor as RevisionTag | undefined, brand(1)], node2Chunk],
						[[aMajor, brand(2)], node1Chunk],
					]),
				};

				const expected: ModularChangeset = {
					...Change.empty(),
					refreshers: newChangeAtomIdBTree([
						[[aMajor as RevisionTag | undefined, brand(1)], node1Chunk],
						[[aMajor, brand(2)], node2Chunk],
					]),
				};

				const filtered = updateRefreshers(input, getDetachedNodes, ranges([a1, a2]));
				assertEqual(filtered, expected);
			});

			it("does not add a refresher that is present in the builds", () => {
				const input: ModularChangeset = {
					...Change.empty(),
					builds: newChangeAtomIdBTree([
						[[aMajor as RevisionTag | undefined, brand(1)], node1Chunk],
						[[aMajor, brand(2)], node2Chunk],
						[[bMajor, brand(1)], node3Chunk],
					]),
				};

				const expected: ModularChangeset = {
					...Change.empty(),
					builds: newChangeAtomIdBTree([
						[[aMajor as RevisionTag | undefined, brand(1)], node1Chunk],
						[[aMajor, brand(2)], node2Chunk],
						[[bMajor, brand(1)], node3Chunk],
					]),
				};

				const withBuilds = updateRefreshers(input, getDetachedNodes, ranges([a1, a2, b1]));
				assertEqual(withBuilds, expected);
			});

			it("throws if the detached node is not available and requireRefreshers is true", () => {
				const input: ModularChangeset = Change.empty();
				assert.throws(() => updateRefreshers(input, getDetachedNodes, ranges([{ minor: 2 }])));
			});
		});

		for (const count of [3, 1000]) {
			it(`retrieves ${count} consecutive nodes with one callback`, () => {
				const chunk = chunkFromJsonTrees(Array.from({ length: count }, (_, i) => i));
				const queries: DetachedNodeRange[] = [];
				const updated = updateRefreshers(
					Change.empty(),
					(id, requestedCount) => {
						queries.push({ id, count: requestedCount });
						return { value: chunk, length: count };
					},
					[{ id: a1, count }],
				);
				assert.deepEqual(queries, [{ id: a1, count }]);
				assert.equal(updated.refreshers?.size, 1);
				assert.equal(updated.refreshers.get([aMajor, brand(1)]), chunk);
				chunk.referenceRemoved();
			});
		}

		it("splits at partial build coverage and missing prefixes without overwriting overlaps", () => {
			const input: ModularChangeset = {
				...Change.empty(),
				builds: newChangeAtomIdBTree([[[aMajor, brand(3)], nodesChunk]]),
			};
			const queries: DetachedNodeRange[] = [];
			const updated = updateRefreshers(
				input,
				(id, count) => {
					queries.push({ id, count });
					switch (id.minor) {
						case 1: {
							return { value: nodesChunk, length: 2 };
						}
						case 5: {
							return { value: undefined, length: 2 };
						}
						case 7: {
							return { value: node3Chunk, length: 1 };
						}
						default: {
							assert.fail("Unexpected detached node ID");
						}
					}
				},
				[
					{ id: a1, count: 7 },
					{ id: a2, count: 6 },
				],
				false,
			);
			assert.deepEqual(queries, [
				{ id: a1, count: 2 },
				{ id: { major: aMajor, minor: 5 }, count: 3 },
				{ id: { major: aMajor, minor: 7 }, count: 1 },
			]);
			assert.deepEqual(updated.refreshers?.toArray(), [
				[[aMajor, 1], nodesChunk],
				[[aMajor, 7], node3Chunk],
			]);
		});

		it("rejects invalid prefixes and mismatched chunk lengths", () => {
			for (const length of [0, -1, 0.5, 3]) {
				assert.throws(() =>
					updateRefreshers(
						Change.empty(),
						() => ({ value: undefined, length }),
						[{ id: a1, count: 2 }],
						false,
					),
				);
			}
			assert.throws(() =>
				updateRefreshers(Change.empty(), () => ({ value: node1Chunk, length: 2 }), [
					{ id: a1, count: 2 },
				]),
			);
		});
	});

	describe("Encoding", () => {
		function assertEquivalent(change1: ModularChangeset, change2: ModularChangeset) {
			assertModularChangesetsEqual(change1, change2, fieldKinds, {
				ignoreRebaseVersion: true,
				ignoreRevertConstraints: true,
			});
		}

		const sessionId = "session1" as SessionId;
		const context: ChangeEncodingContext = {
			originatorId: sessionId,
			isSummary: false,
			revision: tag1,
			idCompressor: testIdCompressor,
		};
		for (const version of family.codecs.getSupportedFormats()) {
			describe(`revision metadata in version ${version}`, () => {
				const jsonCodec = family.codecs.resolve(version);

				it("maxId accounts for IDs allocated during decoding", () => {
					const change = inlineRevision(rootChange1a, tag1);
					const encoded = jsonCodec.encode(change, context);
					const decoded = jsonCodec.decode(encoded, context);
					assert(decoded.maxId !== undefined);
					for (const [[, localId]] of decoded.nodeChanges.entries()) {
						assert(localId <= decoded.maxId, "Decoded node ID exceeds maxId");
					}
				});

				it("preserves multiple revisions and rollback metadata without a context revision", () => {
					const revisions: RevisionInfo[] = [
						{ revision: tag1 },
						{ revision: tag2, rollbackOf: tag1 },
						{ revision: tag3 },
					];
					const change: ModularChangeset = { ...rootChange1a, revisions };
					const untaggedContext: ChangeEncodingContext = { ...context, revision: undefined };
					const encoded = jsonCodec.encode(change, untaggedContext);
					const decoded = jsonCodec.decode(encoded, untaggedContext);
					assert.deepEqual(decoded.revisions, revisions);
					assertEquivalent(decoded, change);
				});

				it("encodes a revisionless changeset with cheap validation and decodes the context revision", () => {
					RebaseValidation.runWithLevel(RebaseValidation.Level.Cheap, () => {
						const change: ModularChangeset = { ...rootChange1a, revisions: undefined };
						const encoded = jsonCodec.encode(change, context);
						const decoded = jsonCodec.decode(encoded, context);
						assert.deepEqual(decoded.revisions, [{ revision: tag1 }]);
						assertEquivalent(decoded, { ...change, revisions: [{ revision: tag1 }] });
					});
				});
			});
		}

		const encodingTestDataForAllVersions: EncodingTestData<
			ModularChangeset,
			EncodedModularChangesetV1,
			ChangeEncodingContext
		> = {
			successes: [
				["without constraint", inlineRevision(rootChange1a, tag1), context],
				["with constraint", inlineRevision(rootChange3, tag1), context],
				[
					"with violated constraint",
					inlineRevision({ ...buildChangeset([]), constraintViolationCount: 42 }, tag1),
					context,
				],
				[
					"with builds",
					inlineRevision(
						{
							...buildChangeset([]),
							builds: newChangeAtomIdBTree([
								[[undefined, brand(1)], node1Chunk],
								[[tag2, brand(2)], nodesChunk],
							]),
						},
						tag1,
					),
					context,
				],
				[
					"with refreshers",
					inlineRevision(
						{
							...buildChangeset([]),
							refreshers: newChangeAtomIdBTree([
								[[undefined, brand(1)], node1Chunk],
								[[tag2, brand(2)], nodesChunk],
							]),
						},
						tag1,
					),
					context,
				],
				["with node existence constraint", inlineRevision(rootChange4, tag1), context],
				[
					"without node field changes",
					inlineRevision(rootChangeWithoutNodeFieldChanges, tag1),
					context,
				],
			],
		};

		const encodingTestDataV5AndUp: EncodingTestData<
			ModularChangeset,
			EncodedModularChangesetV2,
			ChangeEncodingContext
		> = {
			successes: [
				...encodingTestDataForAllVersions.successes,
				[
					"with no change constraint",
					inlineRevision(
						{
							...buildChangeset([]),
							noChangeConstraint: { violated: false },
						},
						tag1,
					),
					context,
				],
				[
					"with violated no change constraint",
					inlineRevision(
						{
							...buildChangeset([]),
							noChangeConstraint: { violated: true },
						},
						tag1,
					),
					context,
				],
			],
		};

		makeEncodingTestSuite(family.codecs, encodingTestDataForAllVersions, assertEquivalent, [
			ModularChangeFormatVersion.v3,
			ModularChangeFormatVersion.v4,
		]);
		makeEncodingTestSuite(family.codecs, encodingTestDataV5AndUp, assertEquivalent, [
			ModularChangeFormatVersion.v5,
		]);
		makeEncodingTestSuite(
			family.codecs,
			encodingTestDataV5AndUp,
			(a, b) => assertModularChangesetsEqualIgnoreRebaseVersion(a, b, fieldKinds),
			[ModularChangeFormatVersion.vDetachedRoots],
		);
	});

	it("build child change", () => {
		const [changeReceiver, getChanges] = testChangeReceiver(family);
		const editor = family.buildEditor(mintRevisionTag, changeReceiver);
		const path: NormalizedUpPath = {
			detachedNodeId: undefined,
			parent: undefined,
			parentField: fieldA,
			parentIndex: 0,
		};

		editor.submitChange(
			{ parent: path, field: fieldB },
			valueField.identifier,
			brand(valueChange1a),
			tag1,
		);
		const changes = getChanges();

		const expectedChange = tagChangeInline(
			Change.build(
				{ family, maxId: 0 },
				Change.field(
					fieldA,
					genericFieldKind.identifier,
					genericFieldKind.changeHandler.createEmpty(),
					Change.node(0, Change.field(fieldB, valueField.identifier, valueChange1a)),
				),
			),
			tag1,
		);

		assertEqual(changes, [expectedChange.change]);
	});
});

function inlineRevision(change: ModularChangeset, revision: RevisionTag): ModularChangeset {
	return family.changeRevision(
		change,
		new DefaultRevisionReplacer(revision, family.getRevisions(change)),
	);
}

function tagChangeInline(
	change: ModularChangeset,
	revision: RevisionTag,
): TaggedChange<ModularChangeset> {
	return tagChange(inlineRevision(change, revision), revision);
}

function deepFreeze(object: object) {
	deepFreezeBase(object, (obj) => {
		if (obj instanceof BTree) {
			obj.freeze();
			return false;
		}
		return true;
	});
}

function buildChangeset(edits: EditDescription[]): ModularChangeset {
	const editor = family.buildEditor(mintRevisionTag, () => undefined);
	return editor.buildChanges(edits);
}

function buildExistsConstraint(path: NormalizedUpPath): ModularChangeset {
	const edits: ModularChangeset[] = [];
	const editor = family.buildEditor(mintRevisionTag, (taggedChange) =>
		edits.push(taggedChange.change),
	);
	editor.addNodeExistsConstraint(path, mintRevisionTag());
	return edits[0];
}
