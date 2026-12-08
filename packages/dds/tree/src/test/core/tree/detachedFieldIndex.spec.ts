/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import path from "node:path";

import type { IIdCompressor } from "@fluidframework/id-compressor";
import {
	createIdCompressor,
	SerializationVersion,
} from "@fluidframework/id-compressor/internal";

import { FluidClientVersion, type CodecWriteOptions } from "../../../codec/index.js";
import {
	DetachedFieldIndex,
	type DetachedFieldIndexRecord,
	type DetachedFieldSummary,
	expandDetachedFieldRanges,
	type ForestRootId,
	makeDetachedFieldIndex,
	makeDetachedNodeId,
	type RevisionTag,
	RevisionTagCodec,
} from "../../../core/index.js";
import {
	detachedFieldIndexCodecBuilder,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../core/tree/detachedFieldIndexCodecs.js";
// eslint-disable-next-line import-x/no-internal-modules
import { DetachedFieldIndexFormatVersion } from "../../../core/tree/detachedFieldIndexFormatCommon.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { FormatV1 } from "../../../core/tree/detachedFieldIndexFormatV1.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { FormatV2 } from "../../../core/tree/detachedFieldIndexFormatV2.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { DetachedFieldSummaryData } from "../../../core/tree/detachedFieldIndexTypes.js";
import { FormatValidatorBasic } from "../../../external-utilities/index.js";
import {
	type IdAllocator,
	type JsonCompatibleReadOnly,
	brand,
	idAllocatorFromMaxId,
} from "../../../util/index.js";
import { takeJsonSnapshot, useSnapshotDirectory } from "../../snapshots/index.js";
import {
	testIdCompressor,
	testRevisionTagCodec,
	createSnapshotCompressor,
	assertIsSessionId,
	mintRevisionTag,
} from "../../utils.js";

const mintedTag = testIdCompressor.generateCompressedId();
const finalizedTag = testIdCompressor.normalizeToOpSpace(mintedTag);

const unfinalizedIdCompressor = createIdCompressor(
	assertIsSessionId("00000000-0000-4000-b000-000000000000"),
	SerializationVersion.V3,
);

const malformedData: readonly [string, JsonCompatibleReadOnly][] = [
	[
		"missing data",
		{
			version: 1,
			maxId: -1,
		},
	],
	[
		"incorrect version",
		{
			version: 999,
			data: [],
			maxId: -1,
		},
	],
	[
		"additional piece of data in entry",
		{
			version: 1,
			data: [[1, 2, 3, 4]],
			maxId: -1,
		},
	],
	[
		"incorrect data type",
		{
			version: 1,
			data: "incorrect data type",
			maxId: -1,
		},
	],
	[
		"a string",
		JSON.stringify({
			version: 1,
			data: [],
			maxId: -1,
		}),
	],
];

const validV1Data: readonly [string, FormatV1][] = [
	[
		"empty data",
		{
			version: brand(DetachedFieldIndexFormatVersion.v1),
			data: [],
			maxId: brand(-1),
		},
	],
	[
		"revision with a single entry",
		{
			version: brand(DetachedFieldIndexFormatVersion.v1),
			data: [[brand(finalizedTag), 0, brand(1)]],
			maxId: brand(-1),
		},
	],
	[
		"revision with multiple entries",
		{
			version: brand(DetachedFieldIndexFormatVersion.v1),
			data: [
				[
					brand(finalizedTag),
					[
						[1, brand(0)],
						[0, brand(1)],
					],
				],
			],
			maxId: brand(-1),
		},
	],
];
const validV2Data: readonly [string, FormatV2][] = [
	...validV1Data.map(([name, data]): [string, FormatV2] => [
		name,
		{ ...data, version: brand(DetachedFieldIndexFormatVersion.v2) },
	]),
	[
		"revision represented as a StableId",
		{
			version: brand(DetachedFieldIndexFormatVersion.v2),
			data: [[testIdCompressor.decompress(mintedTag), 0, brand(1)]],
			maxId: brand(-1),
		},
	],
];
const validData = new Map<number, readonly [string, FormatV1 | FormatV2][]>([
	[1, validV1Data],
	[2, validV2Data],
]);

interface TestCase {
	readonly name: string;
	readonly data: DetachedFieldSummaryData;
	/** The set of versions that this test case is valid for */
	readonly validFor?: ReadonlySet<number | string>;
	/** The id compressor to use for this test case */
	readonly idCompressor: IIdCompressor;
}

function generateTestCases(
	finalizedCompressor: IIdCompressor,
	unfinalizedCompressor: IIdCompressor,
): TestCase[] {
	const finalizedRevision = finalizedCompressor.generateCompressedId();
	const unfinalizedRevision = unfinalizedCompressor.generateCompressedId();
	const maxId: ForestRootId = brand(42);
	const makeFields = (
		major: RevisionTag,
		entries: readonly (readonly [minor: number, root: number])[],
	): DetachedFieldSummary[] =>
		entries.map(([minor, root]) => ({
			root: brand(root),
			ranges: [{ id: makeDetachedNodeId(major, minor), count: 1 }],
		}));
	return [
		{
			name: "empty",
			data: {
				maxId,
				fields: [],
			},
			idCompressor: finalizedCompressor,
		},
		{
			name: "single range with single node",
			data: {
				maxId,
				fields: makeFields(finalizedRevision, [[0, 1]]),
			},
			idCompressor: finalizedCompressor,
		},
		{
			name: "multiple nodes that do not form a single range",
			data: {
				maxId,
				fields: makeFields(finalizedRevision, [
					[2, 1],
					[0, 2],
					[1, 4],
				]),
			},
			idCompressor: finalizedCompressor,
		},
		{
			name: "multiple nodes that form ranges",
			data: {
				maxId,
				fields: makeFields(finalizedRevision, [
					[1, 2],
					[3, 4],
					[2, 3],
					[7, 6],
					[6, 5],
				]),
			},
			idCompressor: finalizedCompressor,
		},
		{
			name: "Unfinalized id",
			validFor: new Set([DetachedFieldIndexFormatVersion.v2]),
			data: {
				maxId,
				fields: makeFields(unfinalizedRevision, [[0, 1]]),
			},
			idCompressor: unfinalizedCompressor,
		},
	];
}

const defaultCodecWriteOptions: CodecWriteOptions = {
	jsonValidator: FormatValidatorBasic,
	minVersionForCollab: FluidClientVersion.v2_0,
};

function makeDetachedFieldIndexCodec(
	idCompressor: IIdCompressor = testIdCompressor,
	options: CodecWriteOptions = defaultCodecWriteOptions,
) {
	return detachedFieldIndexCodecBuilder.build({
		...options,
		revisionTagCodec: new RevisionTagCodec(idCompressor),
		idCompressor,
	});
}

function invalidSingletonFields(): readonly [name: string, fields: DetachedFieldSummary[]][] {
	const id = makeDetachedNodeId("root", 0);
	const otherId = makeDetachedNodeId("root", 1);
	return [
		["empty range list", [{ root: brand(0), ranges: [] }]],
		["multi-node range", [{ root: brand(0), ranges: [{ id, count: 2 }] }]],
		[
			"multiple ranges in one field",
			[
				{
					root: brand(0),
					ranges: [
						{ id, count: 1 },
						{ id: otherId, count: 1 },
					],
				},
			],
		],
		[
			"duplicate forest-field IDs",
			[
				{ root: brand(0), ranges: [{ id, count: 1 }] },
				{ root: brand(0), ranges: [{ id: otherId, count: 1 }] },
			],
		],
		[
			"duplicate detached node IDs",
			[
				{ root: brand(0), ranges: [{ id, count: 1 }] },
				{ root: brand(1), ranges: [{ id, count: 1 }] },
			],
		],
	];
}

describe("DetachedFieldIndex Codecs", () => {
	it("encodes with a version stamp.", () => {
		const detachedFieldIndex = new DetachedFieldIndex(
			"test",
			idAllocatorFromMaxId() as IdAllocator<ForestRootId>,
		);
		const expected = {
			version: 1,
			data: [],
			maxId: -1,
		};
		const codec = makeDetachedFieldIndexCodec();
		const data = detachedFieldIndex.getSummaryData();
		const encoded = codec.encode(data);
		assert.deepEqual(encoded, expected);
	});

	describe("round-trip through JSON", () => {
		for (const { name, data, idCompressor, validFor } of generateTestCases(
			testIdCompressor,
			unfinalizedIdCompressor,
		)) {
			describe(name, () => {
				for (const codec of detachedFieldIndexCodecBuilder.registry.values()) {
					if (
						validFor !== undefined &&
						codec.formatVersion !== undefined &&
						!validFor.has(codec.formatVersion)
					) {
						continue;
					}
					it(`version ${codec.formatVersion}`, () => {
						const inner = codec.codec({
							...defaultCodecWriteOptions,
							revisionTagCodec: new RevisionTagCodec(idCompressor),
							idCompressor,
						});
						const encoded = inner.encode(data);
						const decoded = inner.decode(encoded);
						assert.deepEqual(decoded, data);
					});
				}
			});
		}
	});

	describe("singleton summary compatibility", () => {
		for (const format of detachedFieldIndexCodecBuilder.registry) {
			const codec = format.codec({
				...defaultCodecWriteOptions,
				revisionTagCodec: testRevisionTagCodec,
				idCompressor: testIdCompressor,
			});

			describe(`loads version ${format.formatVersion} independently of entry order`, () => {
				const expected = new Map([
					[makeDetachedNodeId(mintedTag, 2), 5],
					[makeDetachedNodeId(mintedTag, 0), 1],
					[makeDetachedNodeId("root", 3), 6],
					[makeDetachedNodeId("root", 1), 4],
				]);
				for (const [name, reverseRevisions, reversePairs] of [
					["original order", false, false],
					["reversed revision entries", true, false],
					["reversed minor/root pairs", false, true],
					["both reversed", true, true],
				] as const) {
					it(name, () => {
						const revisionPairs = [
							[2, 5],
							[0, 1],
						];
						const rootPairs = [
							[3, 6],
							[1, 4],
						];
						if (reversePairs) {
							revisionPairs.reverse();
							rootPairs.reverse();
						}
						const data = [
							[finalizedTag, revisionPairs],
							["root", rootPairs],
						];
						if (reverseRevisions) {
							data.reverse();
						}
						const index = makeDetachedFieldIndex();
						index.loadData(codec.decode({ version: format.formatVersion, data, maxId: 7 }));
						assert.deepEqual(
							new Map([...index.ranges()].map(({ id, root }) => [id, root])),
							expected,
						);
						assert.equal(index.getSummaryData().maxId, 7);
					});
				}
			});

			it(`round-trips interleaved field revisions in version ${format.formatVersion}`, () => {
				const majorA = mintRevisionTag();
				const majorB = mintRevisionTag();
				const fields: DetachedFieldSummary[] = [
					{ root: brand(2), ranges: [{ id: makeDetachedNodeId(majorA, 0), count: 1 }] },
					{ root: brand(0), ranges: [{ id: makeDetachedNodeId(majorB, 0), count: 1 }] },
					{ root: brand(1), ranges: [{ id: makeDetachedNodeId(majorA, 1), count: 1 }] },
				];
				const decoded = codec.decode(codec.encode({ fields, maxId: brand(5) }));
				assert.deepEqual(new Set(decoded.fields), new Set(fields));
				assert.equal(decoded.maxId, 5);
				const loaded = makeDetachedFieldIndex();
				loaded.loadData({ ...decoded, fields: [...decoded.fields].reverse() });
				assert.deepEqual(new Set(loaded.getSummaryData().fields), new Set(fields));
			});

			describe(`rejects invalid fields when encoding version ${format.formatVersion}`, () => {
				for (const [name, fields] of invalidSingletonFields()) {
					it(name, () => assert.throws(() => codec.encode({ fields, maxId: brand(1) })));
				}
			});
		}
	});
	describe("loadData", () => {
		const codec = detachedFieldIndexCodecBuilder.build({
			...defaultCodecWriteOptions,
			revisionTagCodec: testRevisionTagCodec,
			idCompressor: testIdCompressor,
		});
		for (const [version, cases] of validData) {
			describe(`accepts correct version ${version} data`, () => {
				for (const [name, data] of cases) {
					it(name, () => {
						codec.decode(data);
					});
				}
			});
		}
		describe("throws on receiving malformed data", () => {
			for (const [name, data] of malformedData) {
				it(name, () => {
					assert.throws(
						() => codec.decode(data),
						"Expected malformed data to throw an error on decode, but it did not.",
					);
				});
			}
		});
	});
	describe("Snapshots", () => {
		const snapshotIdCompressor = createSnapshotCompressor();
		for (const { name, data, idCompressor, validFor } of generateTestCases(
			snapshotIdCompressor,
			unfinalizedIdCompressor,
		)) {
			describe(name, () => {
				for (const format of detachedFieldIndexCodecBuilder.registry) {
					const version = format.formatVersion;
					if (validFor !== undefined && version !== undefined && !validFor.has(version)) {
						continue;
					}
					const dir = path.join("detached-field-index", name);
					useSnapshotDirectory(dir);
					it(`version ${version}`, () => {
						const codec = format.codec({
							...defaultCodecWriteOptions,
							revisionTagCodec: new RevisionTagCodec(idCompressor),
							idCompressor,
						});
						const encoded = codec.encode(data);
						takeJsonSnapshot(encoded);
					});
				}
			});
		}
	});
});

describe("expandDetachedFieldRanges", () => {
	it("projects empty and singleton fields without adding undefined revisions", () => {
		assert.deepEqual([...expandDetachedFieldRanges([])], []);
		const revision = mintRevisionTag();
		const first = makeDetachedNodeId(undefined, 0);
		const second = makeDetachedNodeId(revision, 1);
		assert.deepEqual(
			[
				...expandDetachedFieldRanges([
					{ id: first, root: brand(0), index: 0, count: 1 },
					{
						id: second,
						root: brand(1),
						index: 0,
						count: 1,
						latestRelevantRevision: revision,
					},
				]),
			],
			[
				{ id: first, root: 0, index: 0 },
				{ id: second, root: 1, index: 0, latestRelevantRevision: revision },
			],
		);
	});

	it("preserves IDs, nonzero offsets, and lifetimes when expanding range snapshots", () => {
		const revision = mintRevisionTag();
		const laterRevision = mintRevisionTag();
		const ranges: DetachedFieldIndexRecord[] = [
			{
				id: makeDetachedNodeId(revision, 10),
				root: brand(0),
				index: 3,
				count: 2,
				latestRelevantRevision: revision,
			},
			{
				id: makeDetachedNodeId(revision, 13),
				root: brand(0),
				index: 5,
				count: 1,
				latestRelevantRevision: laterRevision,
			},
			{ id: makeDetachedNodeId(undefined, 20), root: brand(1), index: 2, count: 2 },
		];
		const snapshot = structuredClone(ranges);
		const entries = [...expandDetachedFieldRanges(ranges)];
		assert.deepEqual(entries, [
			{
				id: makeDetachedNodeId(revision, 10),
				root: 0,
				index: 3,
				latestRelevantRevision: revision,
			},
			{
				id: makeDetachedNodeId(revision, 11),
				root: 0,
				index: 4,
				latestRelevantRevision: revision,
			},
			{
				id: makeDetachedNodeId(revision, 13),
				root: 0,
				index: 5,
				latestRelevantRevision: laterRevision,
			},
			{ id: makeDetachedNodeId(undefined, 20), root: 1, index: 2 },
			{ id: makeDetachedNodeId(undefined, 21), root: 1, index: 3 },
		]);
		assert.deepEqual(ranges, snapshot);
	});
});

describe("DetachedFieldIndex methods", () => {
	describe("createEntry", () => {
		it("can retrieve entries after creating", () => {
			const detachedIndex = makeDetachedFieldIndex();
			const revisionTag1 = mintRevisionTag();
			const detachedNodeId1 = makeDetachedNodeId(revisionTag1, 1);

			const revisionTag2 = mintRevisionTag();
			const rootId = detachedIndex.createEntry(detachedNodeId1, revisionTag2);

			const revisionTag3 = mintRevisionTag();
			const detachedNodeId2 = makeDetachedNodeId(revisionTag3, 2);
			assert.deepEqual(detachedIndex.tryGetLocation(detachedNodeId1), {
				root: rootId,
				index: 0,
			});
			assert.deepEqual(detachedIndex.getLocation(detachedNodeId1), {
				root: rootId,
				index: 0,
			});
			assert.equal(detachedIndex.tryGetLocation(detachedNodeId2), undefined);
			assert.throws(() => detachedIndex.getLocation(detachedNodeId2));
			const missingMinor = makeDetachedNodeId(revisionTag1, 2);
			assert.equal(detachedIndex.tryGetLocation(missingMinor), undefined);
			assert.throws(() => detachedIndex.getLocation(missingMinor));
		});

		it("creates multiple rootIds and minorIds when count > 1 is passed in", () => {
			const detachedIndex = makeDetachedFieldIndex();
			const revisionTag1 = mintRevisionTag();
			const detachedNodeId1 = makeDetachedNodeId(revisionTag1, 1);

			const revisionTag2 = mintRevisionTag();
			detachedIndex.createEntry(detachedNodeId1, revisionTag2, 2);

			const rootIds = [...detachedIndex.getRootsLastTouchedByRevision(revisionTag2)];
			assert.equal(rootIds.length, 2);

			const entries = [...detachedIndex.ranges()];
			assert.deepEqual(entries, [
				{
					root: rootIds[0],
					index: 0,
					count: 1,
					latestRelevantRevision: revisionTag2,
					id: detachedNodeId1,
				},
				{
					root: rootIds[1],
					index: 0,
					count: 1,
					latestRelevantRevision: revisionTag2,
					id: { major: detachedNodeId1.major, minor: detachedNodeId1.minor + 1 },
				},
			]);
			for (const { id, root } of entries) {
				assert.deepEqual(detachedIndex.getLocation(id), { root, index: 0 });
			}
		});
	});

	it("ranges returns all created entries", () => {
		const detachedIndex = makeDetachedFieldIndex();

		const revisionTag1 = mintRevisionTag();
		const detachedNodeId1 = makeDetachedNodeId(revisionTag1, 1);
		const detachedNodeId2 = makeDetachedNodeId(undefined, 2);

		const revisionTag2 = mintRevisionTag();
		const rootId1 = detachedIndex.createEntry(detachedNodeId1, revisionTag2);
		const rootId2 = detachedIndex.createEntry(detachedNodeId2, revisionTag2, 2);

		assert.deepEqual(detachedIndex.getLocation(detachedNodeId2), {
			root: rootId2,
			index: 0,
		});
		const entries = [...detachedIndex.ranges()];
		assert.deepEqual(entries, [
			{
				root: rootId1,
				index: 0,
				count: 1,
				latestRelevantRevision: revisionTag2,
				id: detachedNodeId1,
			},
			{
				root: rootId2,
				index: 0,
				count: 1,
				latestRelevantRevision: revisionTag2,
				id: detachedNodeId2,
			},
			{
				root: rootId2 + 1,
				index: 0,
				count: 1,
				latestRelevantRevision: revisionTag2,
				id: makeDetachedNodeId(undefined, 3),
			},
		]);
	});

	it("deleteRootsLastTouchedByRevision removes entries", () => {
		const detachedIndex = makeDetachedFieldIndex();

		const revisionTag1 = mintRevisionTag();
		const detachedNodeId1 = makeDetachedNodeId(revisionTag1, 1);
		const detachedNodeId2 = makeDetachedNodeId(revisionTag1, 2);

		const revisionTag2 = mintRevisionTag();
		detachedIndex.createEntry(detachedNodeId1, revisionTag2);
		detachedIndex.createEntry(detachedNodeId2, revisionTag2, 2);

		const revisionTag3 = mintRevisionTag();
		const detachedNodeId3 = makeDetachedNodeId(revisionTag1, 4);
		const undeletedRootId = detachedIndex.createEntry(detachedNodeId3, revisionTag3);

		detachedIndex.deleteRootsLastTouchedByRevision(revisionTag2);
		assert.equal(detachedIndex.tryGetLocation(detachedNodeId1), undefined);
		assert.equal(detachedIndex.tryGetLocation(detachedNodeId2), undefined);
		assert.equal(detachedIndex.tryGetLocation(makeDetachedNodeId(revisionTag1, 3)), undefined);
		assert.deepEqual(detachedIndex.tryGetLocation(detachedNodeId3), {
			root: undeletedRootId,
			index: 0,
		});
	});

	it("deleteRootsLastTouchedByRevision for an unknown revision does not throw", () => {
		const detachedIndex = makeDetachedFieldIndex();
		const revisionTag1 = mintRevisionTag();
		assert.doesNotThrow(() => detachedIndex.deleteRootsLastTouchedByRevision(revisionTag1));
	});

	it("deleteEntry removes single entry, and throws if entry does not exist", () => {
		const detachedIndex = makeDetachedFieldIndex();

		const revisionTag1 = mintRevisionTag();
		const detachedNodeId1 = makeDetachedNodeId(revisionTag1, 1);

		const revisionTag2 = mintRevisionTag();
		detachedIndex.createEntry(detachedNodeId1, revisionTag2);

		detachedIndex.deleteEntry(detachedNodeId1);
		assert.equal(detachedIndex.tryGetLocation(detachedNodeId1), undefined);
		assert.throws(() => detachedIndex.deleteEntry(detachedNodeId1));
	});

	it("purge removes all entries", () => {
		const detachedIndex = makeDetachedFieldIndex();

		const revisionTag1 = mintRevisionTag();
		const detachedNodeId1 = makeDetachedNodeId(revisionTag1, 1);
		const detachedNodeId2 = makeDetachedNodeId(revisionTag1, 2);

		const revisionTag2 = mintRevisionTag();
		detachedIndex.createEntry(detachedNodeId1, revisionTag2);
		detachedIndex.createEntry(detachedNodeId2, revisionTag2);

		detachedIndex.purge();
		assert.equal([...detachedIndex.ranges()].length, 0);
	});

	it("loadData preserves maxId and entries, and sets latestRelevantRevision to undefined.", () => {
		const detachedIndex = makeDetachedFieldIndex();

		const revisionTag1 = mintRevisionTag();
		const detachedNodeId = makeDetachedNodeId(revisionTag1, 1);

		const revisionTag2 = mintRevisionTag();
		const rootId = detachedIndex.createEntry(detachedNodeId, revisionTag2);

		const codec = makeDetachedFieldIndexCodec();
		const encodedDetachedIndex = codec.encode(detachedIndex.getSummaryData());

		const detachedIndex2 = makeDetachedFieldIndex();
		detachedIndex2.loadData(codec.decode(encodedDetachedIndex));
		assert.deepEqual(detachedIndex2.tryGetLocation(detachedNodeId), {
			root: rootId,
			index: 0,
		});

		// Check that loadData set the latestRelevantRevision to undefined.
		assert.equal([...detachedIndex2.ranges()][0].latestRelevantRevision, undefined);

		// Check that the maxId is preserved, and doesn't reset
		const emptyId = detachedIndex2.createEntry(undefined, undefined);
		assert.equal(rootId + 1, emptyId);
	});

	it("loadData preserves maxId after the highest-numbered field is removed", () => {
		const index = makeDetachedFieldIndex();
		index.createEntry(makeDetachedNodeId("root", 0), undefined, 2);
		index.deleteEntry(makeDetachedNodeId("root", 1));
		const loaded = makeDetachedFieldIndex();
		loaded.loadData(index.getSummaryData());
		assert.equal(loaded.createEntry(), 2);
	});

	describe("loadData rejects invalid fields", () => {
		for (const [name, fields] of invalidSingletonFields()) {
			it(name, () => {
				const index = makeDetachedFieldIndex();
				assert.throws(() => index.loadData({ fields, maxId: brand(42) }));
			});
		}
	});

	it("setRevisionsForLoadedData sets latestRelevantRevision, and throws if called more than once.", () => {
		const detachedIndex = makeDetachedFieldIndex();

		const revisionTag1 = mintRevisionTag();
		const detachedNodeId = makeDetachedNodeId(revisionTag1, 1);

		const revisionTag2 = mintRevisionTag();
		const rootId = detachedIndex.createEntry(detachedNodeId, revisionTag2);

		const codec = makeDetachedFieldIndexCodec();
		const encodedDetachedIndex = codec.encode(detachedIndex.getSummaryData());

		const detachedIndex2 = makeDetachedFieldIndex();
		detachedIndex2.loadData(codec.decode(encodedDetachedIndex));
		assert.deepEqual(detachedIndex2.tryGetLocation(detachedNodeId), {
			root: rootId,
			index: 0,
		});

		// Sets the new revision tag after loading
		const revisionTag3 = mintRevisionTag();
		detachedIndex2.setRevisionsForLoadedData(revisionTag3);
		assert.equal([...detachedIndex2.ranges()][0].latestRelevantRevision, revisionTag3);
		// Check that it was last touched by revisionTag3
		assert.deepEqual(
			[...detachedIndex2.getRootsLastTouchedByRevision(revisionTag3)],
			[rootId],
		);

		// Throws if setRevisionsForLoadedData is called more than once.
		assert.throws(() => detachedIndex2.setRevisionsForLoadedData(mintRevisionTag()));
	});

	describe("getRootsLastTouchedByRevision", () => {
		it("returns rootId, but doesn't work with old revision after calling updateLatestRevision.", () => {
			const detachedIndex = makeDetachedFieldIndex();

			const revisionTag1 = mintRevisionTag();
			const detachedNodeId = makeDetachedNodeId(revisionTag1, 1);

			const revisionTag2 = mintRevisionTag();
			const rootId = detachedIndex.createEntry(detachedNodeId, revisionTag2);
			assert.deepEqual(
				[...detachedIndex.getRootsLastTouchedByRevision(revisionTag2)],
				[rootId],
			);

			const revisionTag3 = mintRevisionTag();
			detachedIndex.updateLatestRevision(detachedNodeId, revisionTag3);
			assert.deepEqual(
				[...detachedIndex.getRootsLastTouchedByRevision(revisionTag3)],
				[rootId],
			);
			assert.deepEqual([...detachedIndex.getRootsLastTouchedByRevision(revisionTag2)], []);
		});
	});

	it("clone copies the maxId and detachedIndex contents, and changes to clone does not affect the original.", () => {
		const detachedIndex = makeDetachedFieldIndex();
		const revisionTag1 = mintRevisionTag();
		const detachedNodeId = makeDetachedNodeId(revisionTag1, 1);

		const revisionTag2 = mintRevisionTag();
		const rootId = detachedIndex.createEntry(detachedNodeId, revisionTag2);

		const detachedIndexClone = detachedIndex.clone();
		assert.deepEqual(detachedIndexClone.tryGetLocation(detachedNodeId), {
			root: rootId,
			index: 0,
		});

		// To check if the maxId from original is preserved
		const emptyId = detachedIndexClone.createEntry(undefined, undefined);
		assert.equal(emptyId, rootId + 1);

		// Check that changes to the clone does not affect the original
		detachedIndexClone.deleteEntry(detachedNodeId);
		assert.equal(detachedIndexClone.tryGetLocation(detachedNodeId), undefined);
		assert.deepEqual(detachedIndex.tryGetLocation(detachedNodeId), { root: rootId, index: 0 });
	});

	it("toFieldKey created different field keys for different root ids", () => {
		const detachedIndex = makeDetachedFieldIndex();
		const revisionTag1 = mintRevisionTag();
		const detachedNodeId = makeDetachedNodeId(revisionTag1, 1);
		const detachedNodeId2 = makeDetachedNodeId(revisionTag1, 2);
		const rootId = detachedIndex.createEntry(detachedNodeId);
		const rootId2 = detachedIndex.createEntry(detachedNodeId2);
		assert.notEqual(detachedIndex.toFieldKey(rootId), detachedIndex.toFieldKey(rootId2));
	});

	describe("checkpoints", () => {
		it("invoking a checkpoint restores the index state", () => {
			const index = makeDetachedFieldIndex();
			const revisionTag1 = mintRevisionTag();
			index.createEntry(makeDetachedNodeId(revisionTag1, 1));

			const originalData = index.getSummaryData();
			const restore = index.createCheckpoint();

			// Make changes to the index
			index.deleteEntry(makeDetachedNodeId(revisionTag1, 1));
			index.createEntry(makeDetachedNodeId(revisionTag1, 2), revisionTag1);
			assert.notDeepEqual(index.getSummaryData(), originalData);

			restore();
			assert.deepEqual(index.getSummaryData(), originalData);
		});

		it("multiple checkpoints can exist for the same index", () => {
			const index = makeDetachedFieldIndex();
			const revisionTag1 = mintRevisionTag();
			index.createEntry(makeDetachedNodeId(revisionTag1, 1));

			const originalData = index.getSummaryData();
			const restore1 = index.createCheckpoint();

			// Make changes to the index
			index.deleteEntry(makeDetachedNodeId(revisionTag1, 1));
			index.createEntry(makeDetachedNodeId(revisionTag1, 2), revisionTag1);
			assert.notDeepEqual(index.getSummaryData(), originalData);

			const changedData = index.getSummaryData();
			const restore2 = index.createCheckpoint();

			restore1();
			assert.deepEqual(index.getSummaryData(), originalData);

			restore2();
			assert.deepEqual(index.getSummaryData(), changedData);
		});

		it("a checkpoint can be restored multiple times", () => {
			const index = makeDetachedFieldIndex();
			const revisionTag1 = mintRevisionTag();
			index.createEntry(makeDetachedNodeId(revisionTag1, 1));

			const originalData = index.getSummaryData();
			const restore = index.createCheckpoint();

			// Make changes to the index
			index.deleteEntry(makeDetachedNodeId(revisionTag1, 1));
			index.createEntry(makeDetachedNodeId(revisionTag1, 2), revisionTag1);
			assert.notDeepEqual(index.getSummaryData(), originalData);

			restore();
			assert.deepEqual(index.getSummaryData(), originalData);

			// Make more changes to the index
			index.createEntry(makeDetachedNodeId(revisionTag1, 3), revisionTag1);
			assert.notDeepEqual(index.getSummaryData(), originalData);

			restore();
			assert.deepEqual(index.getSummaryData(), originalData);
		});
	});

	describe("restore points", () => {
		/**
		 * The index's content, in iteration order, including which roots each revision last touched.
		 */
		function snapshot(index: DetachedFieldIndex, revisions: readonly RevisionTag[]): unknown {
			return {
				ranges: [...index.ranges()],
				summary: index.getSummaryData(),
				byRevision: revisions.map((revision) => [
					...index.getRootsLastTouchedByRevision(revision),
				]),
			};
		}

		it("restore every kind of change exactly, including iteration order", () => {
			const index = makeDetachedFieldIndex();
			const [r1, r2, r3] = [mintRevisionTag(), mintRevisionTag(), mintRevisionTag()];
			index.createEntry(makeDetachedNodeId(r1, 1), r1, 2);
			index.createEntry(makeDetachedNodeId(r2, 1), r2);
			index.createEntry(makeDetachedNodeId(r3, 1), r3, 3);
			const before = snapshot(index, [r1, r2, r3]);

			const point = index.createRestorePoint();
			index.deleteEntry(makeDetachedNodeId(r2, 1));
			index.deleteEntry(makeDetachedNodeId(r1, 1));
			index.updateLatestRevision(makeDetachedNodeId(r3, 2), r1);
			index.createEntry(makeDetachedNodeId(r2, 5), r3);
			index.deleteRootsLastTouchedByRevision(r3);
			assert.notDeepEqual(snapshot(index, [r1, r2, r3]), before);

			point.restore();
			assert.deepEqual(snapshot(index, [r1, r2, r3]), before);
			// A restore point can be restored again after more changes.
			index.createEntry(makeDetachedNodeId(r2, 9), r2);
			point.restore();
			assert.deepEqual(snapshot(index, [r1, r2, r3]), before);
			point.release();
			assert.throws(() => point.restore());
			assert.throws(() => point.release());
		});

		it("nest, keeping the changes of a released inner one for the outer one", () => {
			const index = makeDetachedFieldIndex();
			const [r1, r2] = [mintRevisionTag(), mintRevisionTag()];
			index.createEntry(makeDetachedNodeId(r1, 1), r1);
			const atOuter = snapshot(index, [r1, r2]);
			const outer = index.createRestorePoint();
			index.createEntry(makeDetachedNodeId(r2, 1), r2);
			const atInner = snapshot(index, [r1, r2]);
			const inner = index.createRestorePoint();
			index.deleteEntry(makeDetachedNodeId(r1, 1));
			inner.restore();
			assert.deepEqual(snapshot(index, [r1, r2]), atInner);
			index.deleteEntry(makeDetachedNodeId(r2, 1));
			inner.release();
			outer.restore();
			assert.deepEqual(snapshot(index, [r1, r2]), atOuter);
			outer.release();
		});

		it("restore many deletions from the same revision's entries, in order, at each level of nesting", () => {
			const index = makeDetachedFieldIndex();
			const [r1, r2] = [mintRevisionTag(), mintRevisionTag()];
			index.createEntry(makeDetachedNodeId(r1, 0), r1, 8);
			index.createEntry(makeDetachedNodeId(r2, 0), r2, 2);
			const atOuter = snapshot(index, [r1, r2]);
			const outer = index.createRestorePoint();
			index.deleteEntry(makeDetachedNodeId(r1, 3));
			index.deleteEntry(makeDetachedNodeId(r1, 0));
			index.createEntry(makeDetachedNodeId(r1, 20), r1);
			const atInner = snapshot(index, [r1, r2]);
			const inner = index.createRestorePoint();
			for (const minor of [7, 1, 5, 20]) {
				index.deleteEntry(makeDetachedNodeId(r1, minor));
			}
			index.createEntry(makeDetachedNodeId(r1, 3), r1);
			inner.restore();
			assert.deepEqual(snapshot(index, [r1, r2]), atInner);
			// Deleting every entry of the revision also removes its inner map.
			for (const minor of [1, 2, 4, 5, 6, 7, 20]) {
				index.deleteEntry(makeDetachedNodeId(r1, minor));
			}
			inner.restore();
			assert.deepEqual(snapshot(index, [r1, r2]), atInner);
			index.deleteEntry(makeDetachedNodeId(r1, 2));
			inner.release();
			outer.restore();
			assert.deepEqual(snapshot(index, [r1, r2]), atOuter);
			outer.release();
		});

		it("restore changes which replace the whole index", () => {
			const index = makeDetachedFieldIndex();
			const r1 = mintRevisionTag();
			index.createEntry(makeDetachedNodeId(r1, 1), r1);
			const before = snapshot(index, [r1]);
			const point = index.createRestorePoint();
			index.loadData({ fields: [], maxId: brand(10) });
			index.purge();
			point.restore();
			assert.deepEqual(snapshot(index, [r1]), before);
			point.release();
		});

		for (const [name, replace] of [
			["purge", (index: DetachedFieldIndex) => index.purge()],
			[
				"loadData",
				(index: DetachedFieldIndex) => index.loadData({ fields: [], maxId: brand(10) }),
			],
		] as const) {
			it(`restore entry changes made before ${name}`, () => {
				const index = makeDetachedFieldIndex();
				const [r1, r2] = [mintRevisionTag(), mintRevisionTag()];
				index.createEntry(makeDetachedNodeId(r1, 1), r1);
				index.createEntry(makeDetachedNodeId(r2, 1), r2, 2);
				const before = snapshot(index, [r1, r2]);
				const point = index.createRestorePoint();
				index.createEntry(makeDetachedNodeId(r1, 2), r1);
				index.deleteEntry(makeDetachedNodeId(r2, 1));
				index.deleteEntry(makeDetachedNodeId(r2, 2));
				replace(index);
				point.restore();
				assert.deepEqual(snapshot(index, [r1, r2]), before);
				point.release();
			});
		}
	});
});
