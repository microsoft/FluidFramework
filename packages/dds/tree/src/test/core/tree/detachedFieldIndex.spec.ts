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
	type DetachedFieldSummary,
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

			it(`preserves wire order and allocator state in version ${format.formatVersion}`, () => {
				const index = makeDetachedFieldIndex();
				const majorA = mintRevisionTag();
				const majorB = mintRevisionTag();
				index.createEntry(makeDetachedNodeId(majorA, 2), majorA);
				index.createEntry(makeDetachedNodeId(majorB, 0), majorB);
				index.createEntry(makeDetachedNodeId(majorA, 0), majorA);
				const deletedId = makeDetachedNodeId(majorA, 1);
				index.createEntry(deletedId, majorB);
				index.deleteEntry(deletedId);
				const summary = index.getSummaryData();
				assert.deepEqual(summary, {
					fields: [
						{ root: 0, ranges: [{ id: makeDetachedNodeId(majorA, 2), count: 1 }] },
						{ root: 2, ranges: [{ id: makeDetachedNodeId(majorA, 0), count: 1 }] },
						{ root: 1, ranges: [{ id: makeDetachedNodeId(majorB, 0), count: 1 }] },
					],
					maxId: 3,
				});
				const encoded = codec.encode(summary);
				assert.deepEqual(encoded, {
					version: format.formatVersion,
					data: [
						[
							testRevisionTagCodec.encode(majorA),
							[
								[2, 0],
								[0, 2],
							],
						],
						[testRevisionTagCodec.encode(majorB), 0, 1],
					],
					maxId: 3,
				});
				const decoded = codec.decode(encoded);
				assert.deepEqual(decoded, summary);

				const loaded = makeDetachedFieldIndex();
				loaded.loadData({ ...decoded, fields: [...decoded.fields].reverse() });
				assert.deepEqual(new Set(loaded.getSummaryData().fields), new Set(summary.fields));
				assert(
					[...loaded.entries()].every((entry) => entry.latestRelevantRevision === undefined),
				);
				const latestRevision = mintRevisionTag();
				loaded.setRevisionsForLoadedData(latestRevision);
				assert.deepEqual(
					new Set(loaded.getRootsLastTouchedByRevision(latestRevision)),
					new Set([0, 1, 2]),
				);
				assert.equal(loaded.createEntry(), 4);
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
			});

			it(`rejects grouped or duplicate fields when encoding version ${format.formatVersion}`, () => {
				const id = makeDetachedNodeId(mintRevisionTag(), 0);
				const otherId = makeDetachedNodeId(id.major, 1);
				const invalidFields: DetachedFieldSummary[][] = [
					[{ root: brand(0), ranges: [] }],
					[{ root: brand(0), ranges: [{ id, count: 2 }] }],
					[
						{
							root: brand(0),
							ranges: [
								{ id, count: 1 },
								{ id: otherId, count: 1 },
							],
						},
					],
					[
						{ root: brand(0), ranges: [{ id, count: 1 }] },
						{ root: brand(0), ranges: [{ id: otherId, count: 1 }] },
					],
					[
						{ root: brand(0), ranges: [{ id, count: 1 }] },
						{ root: brand(1), ranges: [{ id, count: 1 }] },
					],
				];
				for (const fields of invalidFields) {
					assert.throws(() => codec.encode({ fields, maxId: brand(1) }));
				}
			});

			it(`preserves legacy duplicate-ID replacement in version ${format.formatVersion}`, () => {
				const decoded = codec.decode({
					version: format.formatVersion,
					data: [
						["root", 5, 0],
						[
							"root",
							[
								[1, 1],
								[1, 2],
							],
						],
					],
					maxId: 2,
				});
				assert.deepEqual(decoded, {
					fields: [{ root: 2, ranges: [{ id: makeDetachedNodeId("root", 1), count: 1 }] }],
					maxId: 2,
				});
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
			assert.equal(detachedIndex.tryGetEntry(detachedNodeId1), rootId);
			assert.equal(detachedIndex.getEntry(detachedNodeId1), rootId);
			assert.equal(detachedIndex.tryGetEntry(detachedNodeId2), undefined);
			assert.throws(() => detachedIndex.getEntry(detachedNodeId2));
		});

		it("creates multiple rootIds and minorIds when count > 1 is passed in", () => {
			const detachedIndex = makeDetachedFieldIndex();
			const revisionTag1 = mintRevisionTag();
			const detachedNodeId1 = makeDetachedNodeId(revisionTag1, 1);

			const revisionTag2 = mintRevisionTag();
			detachedIndex.createEntry(detachedNodeId1, revisionTag2, 2);

			const rootIds = [...detachedIndex.getRootsLastTouchedByRevision(revisionTag2)];
			assert.equal(rootIds.length, 2);

			const entries = [...detachedIndex.entries()];
			assert.deepEqual(entries, [
				{ root: rootIds[0], latestRelevantRevision: revisionTag2, id: detachedNodeId1 },
				{
					root: rootIds[1],
					latestRelevantRevision: revisionTag2,
					id: { major: detachedNodeId1.major, minor: detachedNodeId1.minor + 1 },
				},
			]);
		});
	});

	it("entries returns all created entries", () => {
		const detachedIndex = makeDetachedFieldIndex();

		const revisionTag1 = mintRevisionTag();
		const detachedNodeId1 = makeDetachedNodeId(revisionTag1, 1);
		const detachedNodeId2 = makeDetachedNodeId(undefined, 2);

		const revisionTag2 = mintRevisionTag();
		const rootId1 = detachedIndex.createEntry(detachedNodeId1, revisionTag2);
		const rootId2 = detachedIndex.createEntry(detachedNodeId2, revisionTag2, 2);

		const entries = [...detachedIndex.entries()];
		assert.deepEqual(entries, [
			{ root: rootId1, latestRelevantRevision: revisionTag2, id: detachedNodeId1 },
			{ root: rootId2, latestRelevantRevision: revisionTag2, id: detachedNodeId2 },
			{
				root: rootId2 + 1,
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
		assert.equal(detachedIndex.tryGetEntry(detachedNodeId1), undefined);
		assert.equal(detachedIndex.tryGetEntry(detachedNodeId2), undefined);
		assert.equal(detachedIndex.tryGetEntry(makeDetachedNodeId(revisionTag1, 3)), undefined);
		assert.equal(detachedIndex.tryGetEntry(detachedNodeId3), undeletedRootId);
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
		assert.equal(detachedIndex.tryGetEntry(detachedNodeId1), undefined);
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
		assert.equal([...detachedIndex.entries()].length, 0);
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
		assert.equal(detachedIndex2.tryGetEntry(detachedNodeId), rootId);

		// Check that loadData set the latestRelevantRevision to undefined.
		assert.equal([...detachedIndex2.entries()][0].latestRelevantRevision, undefined);

		// Check that the maxId is preserved, and doesn't reset
		const emptyId = detachedIndex2.createEntry(undefined, undefined);
		assert.equal(rootId + 1, emptyId);
	});

	describe("loadData rejects invalid fields", () => {
		const revision = mintRevisionTag();
		const id = makeDetachedNodeId(revision, 0);
		const otherId = makeDetachedNodeId(revision, 1);
		const invalidFields: readonly [name: string, fields: DetachedFieldSummary[]][] = [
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
		for (const [name, fields] of invalidFields) {
			it(name, () => {
				const index = makeDetachedFieldIndex();
				index.createEntry(id, revision);
				const before = index.getSummaryData();
				const entriesBefore = [...index.entries()];
				assert.throws(() => index.loadData({ fields, maxId: brand(42) }));
				assert.deepEqual(index.getSummaryData(), before);
				assert.deepEqual([...index.entries()], entriesBefore);
				assert.throws(() => index.setRevisionsForLoadedData(revision));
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
		assert.equal(detachedIndex2.tryGetEntry(detachedNodeId), rootId);

		// Sets the new revision tag after loading
		const revisionTag3 = mintRevisionTag();
		detachedIndex2.setRevisionsForLoadedData(revisionTag3);
		assert.equal([...detachedIndex2.entries()][0].latestRelevantRevision, revisionTag3);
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
		assert.equal(detachedIndexClone.tryGetEntry(detachedNodeId), rootId);

		// To check if the maxId from original is preserved
		const emptyId = detachedIndexClone.createEntry(undefined, undefined);
		assert.equal(emptyId, rootId + 1);

		// Check that changes to the clone does not affect the original
		detachedIndexClone.deleteEntry(detachedNodeId);
		assert.equal(detachedIndexClone.tryGetEntry(detachedNodeId), undefined);
		assert.equal(detachedIndex.tryGetEntry(detachedNodeId), rootId);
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
});
