/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { IIdCompressor } from "@fluidframework/id-compressor";
import {
	createIdCompressor,
	SerializationVersion,
} from "@fluidframework/id-compressor/internal";
import type { TNumber, TString } from "typebox";

import {
	detachedFieldIndexCodecBuilder,
	type ForestRootId,
	makeDetachedFieldIndex,
	makeDetachedNodeId,
	RevisionTagCodec,
} from "../../../core/index.js";
import {
	extractJsonValidator,
	FluidClientVersion,
	withSchemaValidation,
} from "../../../codec/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { makeDetachedNodeToFieldCodecRange } from "../../../core/tree/detachedFieldIndexCodecRange.js";
import {
	DetachId,
	ForestRootIdSchema,
	DetachedFieldIndexFormatVersion,
	type EncodedRootsForRevision,
	type Format,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../core/tree/detachedFieldIndexFormatCommon.js";
// eslint-disable-next-line import-x/no-internal-modules
import { FormatRange } from "../../../core/tree/detachedFieldIndexFormatRange.js";
import type {
	DetachedFieldSummaryData,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../core/tree/detachedFieldIndexTypes.js";
import { FormatValidatorBasic } from "../../../external-utilities/index.js";
import {
	brand,
	type areSafelyAssignable,
	type JsonCompatibleReadOnly,
	type requireTrue,
} from "../../../util/index.js";
import { snapshotCodecFormats, useSnapshotDirectory } from "../../snapshots/index.js";
import { assertIsSessionId, testIdCompressor, testRevisionTagCodec } from "../../utils.js";

describe("detachedFieldIndexCodec", () => {
	useSnapshotDirectory("codecFormats");
	it("requires integral IDs while preserving their bounds", () => {
		const validator = extractJsonValidator(FormatValidatorBasic);
		const detach = validator.compile(DetachId);
		const root = validator.compile(ForestRootIdSchema);
		for (const value of [-1, 0, 1, Number.MAX_SAFE_INTEGER]) {
			assert.equal(detach.check(value), true);
			assert.equal(root.check(value), true);
		}
		// Detach IDs have no lower bound; forest root IDs must be at least -1.
		assert.equal(detach.check(-2), true);
		assert.equal(root.check(-2), false);
		// Values close to integers must still be rejected, without a floating-point tolerance.
		for (const value of [1e-11, 1 - 1e-11, 1 + 1e-11, -1 - 1e-11, 0.5]) {
			assert.equal(detach.check(value), false);
			assert.equal(root.check(value), false);
		}
	});

	it("preserves revision and version types in format aliases", () => {
		// Both tuple encodings must retain the supplied revision type and the forest root ID brand.
		type _StringRoots = requireTrue<
			areSafelyAssignable<
				EncodedRootsForRevision<TString>,
				[string, [number, ForestRootId][]] | [string, number, ForestRootId]
			>
		>;
		type _NumberRoots = requireTrue<
			areSafelyAssignable<
				EncodedRootsForRevision<TNumber>,
				[number, [number, ForestRootId][]] | [number, number, ForestRootId]
			>
		>;
		// The enclosing format must also retain the literal version rather than widening it.
		type _StringFormat = requireTrue<
			areSafelyAssignable<
				Format<typeof DetachedFieldIndexFormatVersion.v1, TString>,
				{
					version: typeof DetachedFieldIndexFormatVersion.v1;
					data: EncodedRootsForRevision<TString>[];
					maxId: ForestRootId;
				}
			>
		>;
		type _NumberFormat = requireTrue<
			areSafelyAssignable<
				Format<typeof DetachedFieldIndexFormatVersion.v2, TNumber>,
				{
					version: typeof DetachedFieldIndexFormatVersion.v2;
					data: EncodedRootsForRevision<TNumber>[];
					maxId: ForestRootId;
				}
			>
		>;
	});

	it("formats", () => {
		snapshotCodecFormats(detachedFieldIndexCodecBuilder, {
			// These should not be used during build (just captured), so provide dummy values.
			idCompressor: null as unknown as IIdCompressor,
			revisionTagCodec: null as unknown as RevisionTagCodec,
		});
	});

	describe("detachedFieldIndex range codec", () => {
		const version = DetachedFieldIndexFormatVersion.vRangeExperimental;
		const rawCodec = makeDetachedNodeToFieldCodecRange(testRevisionTagCodec, testIdCompressor);
		const codec = withSchemaValidation(FormatRange, rawCodec, FormatValidatorBasic);
		const schema = extractJsonValidator(FormatValidatorBasic).compile(FormatRange);

		function jsonRoundTrip(value: JsonCompatibleReadOnly): JsonCompatibleReadOnly {
			return JSON.parse(JSON.stringify(value)) as JsonCompatibleReadOnly;
		}

		it("round-trips the singleton index through the shared summary representation", () => {
			const index = makeDetachedFieldIndex();
			index.createEntry(makeDetachedNodeId("root", 10), "root", 2);
			const summary = index.getSummaryData();
			const encoded = codec.encode(summary);
			assert.deepEqual(encoded, {
				version,
				data: [
					[
						"root",
						[
							[10, 0, 0, 1],
							[11, 1, 0, 1],
						],
					],
				],
				maxId: 1,
			});
			const loaded = makeDetachedFieldIndex();
			loaded.loadData(codec.decode(jsonRoundTrip(encoded)));
			assert.deepEqual(loaded.getSummaryData(), summary);
		});

		it("round-trips empty summaries and singleton fields at the ID bounds", () => {
			const summaries: DetachedFieldSummaryData[] = [
				{ fields: [], maxId: brand(-1) },
				{ fields: [], maxId: brand(42) },
				{
					fields: [
						{
							root: brand(-1),
							ranges: [{ id: makeDetachedNodeId("root", Number.MIN_SAFE_INTEGER), count: 1 }],
						},
						{
							root: brand(Number.MAX_SAFE_INTEGER),
							ranges: [{ id: makeDetachedNodeId("root", Number.MAX_SAFE_INTEGER), count: 1 }],
						},
					],
					maxId: brand(Number.MAX_SAFE_INTEGER),
				},
			];
			for (const summary of summaries) {
				assert.deepEqual(codec.decode(jsonRoundTrip(codec.encode(summary))), summary);
			}
			assert.deepEqual(codec.encode(summaries[0]), { version, data: [], maxId: -1 });
		});

		it("derives node indices from ordered ranges without mutating input", () => {
			const summary: DetachedFieldSummaryData = {
				fields: [
					{
						root: brand(4),
						ranges: [
							{ id: makeDetachedNodeId("root", 15), count: 3 },
							{ id: makeDetachedNodeId("root", 10), count: 3 },
						],
					},
					{ root: brand(2), ranges: [{ id: makeDetachedNodeId("root", -2), count: 1 }] },
				],
				maxId: brand(4),
			};
			const before = structuredClone(summary);
			const encoded = codec.encode(summary);
			assert.deepEqual(encoded, {
				version,
				data: [
					[
						"root",
						[
							[15, 4, 0, 3],
							[10, 4, 3, 3],
							[-2, 2, 0, 1],
						],
					],
				],
				maxId: 4,
			});
			const decoded = codec.decode(jsonRoundTrip(encoded));
			assert.deepEqual(decoded, summary);
			assert.deepEqual(summary, before);
			assert.deepEqual(codec.encode(decoded), encoded);
		});

		it("keeps a million nodes in one record", () => {
			const summary: DetachedFieldSummaryData = {
				fields: [
					{
						root: brand(0),
						ranges: [{ id: makeDetachedNodeId("root", 0), count: 1_000_000 }],
					},
				],
				maxId: brand(0),
			};
			const encoded = codec.encode(summary);
			assert.deepEqual(encoded, {
				version,
				data: [["root", [[0, 0, 0, 1_000_000]]]],
				maxId: 0,
			});
			assert.deepEqual(codec.decode(jsonRoundTrip(encoded)), summary);
		});

		it("supports root, finalized, and unfinalized revisions", () => {
			const unfinalized = createIdCompressor(
				assertIsSessionId("00000000-0000-4000-b000-000000000001"),
				SerializationVersion.V3,
			);
			for (const compressor of [testIdCompressor, unfinalized]) {
				const revision = compressor.generateCompressedId();
				const inner = makeDetachedNodeToFieldCodecRange(
					new RevisionTagCodec(compressor),
					compressor,
				);
				const validated = withSchemaValidation(FormatRange, inner, FormatValidatorBasic);
				const summary: DetachedFieldSummaryData = {
					fields: [
						{ root: brand(0), ranges: [{ id: makeDetachedNodeId("root", 0), count: 1 }] },
						{ root: brand(1), ranges: [{ id: makeDetachedNodeId(revision, 0), count: 2 }] },
					],
					maxId: brand(1),
				};
				const encoded = validated.encode(summary);
				assert.deepEqual(encoded, {
					version,
					data: [
						["root", [[0, 0, 0, 1]]],
						[
							compressor === unfinalized
								? compressor.decompress(revision)
								: compressor.normalizeToOpSpace(revision),
							[[0, 1, 0, 2]],
						],
					],
					maxId: 1,
				});
				assert.deepEqual(validated.decode(jsonRoundTrip(encoded)), summary);
			}
		});

		it("groups fields by revision without requiring revision order in memory", () => {
			const revision = testIdCompressor.generateCompressedId();
			const summary: DetachedFieldSummaryData = {
				fields: [
					{ root: brand(2), ranges: [{ id: makeDetachedNodeId("root", 10), count: 2 }] },
					{ root: brand(1), ranges: [{ id: makeDetachedNodeId(revision, 0), count: 1 }] },
					{ root: brand(0), ranges: [{ id: makeDetachedNodeId("root", 0), count: 3 }] },
				],
				maxId: brand(2),
			};
			const encoded = codec.encode(summary);
			assert.deepEqual(encoded, {
				version,
				data: [
					[
						"root",
						[
							[10, 2, 0, 2],
							[0, 0, 0, 3],
						],
					],
					[testIdCompressor.normalizeToOpSpace(revision), [[0, 1, 0, 1]]],
				],
				maxId: 2,
			});
			const decoded = codec.decode(jsonRoundTrip(encoded));
			assert.deepEqual(
				new Map(decoded.fields.map((field) => [field.root, field])),
				new Map(summary.fields.map((field) => [field.root, field])),
			);
		});

		it("allows interleaved fields while preserving order within each field", () => {
			const encoded: FormatRange = {
				version,
				data: [
					[
						"root",
						[
							[10, brand(1), 0, 2],
							[0, brand(0), 0, 1],
							[20, brand(1), 2, 1],
						],
					],
				],
				maxId: brand(1),
			};
			assert.deepEqual(codec.decode(encoded), {
				fields: [
					{
						root: 1,
						ranges: [
							{ id: makeDetachedNodeId("root", 10), count: 2 },
							{ id: makeDetachedNodeId("root", 20), count: 1 },
						],
					},
					{ root: 0, ranges: [{ id: makeDetachedNodeId("root", 0), count: 1 }] },
				],
				maxId: 1,
			});
		});

		it("rejects malformed shapes and scalar bounds through schema validation", () => {
			const valid = { version, data: [["root", [[0, 0, 0, 1]]]], maxId: 0 };
			const invalid: JsonCompatibleReadOnly[] = [
				{ ...valid, version: 2 },
				{ ...valid, data: "not an array" },
				{ ...valid, extra: true },
				{ version, data: [] },
				{ ...valid, maxId: -2 },
				{ ...valid, maxId: Number.MAX_SAFE_INTEGER + 1 },
				{ ...valid, maxId: 0.5 },
				{ ...valid, data: [["root", [[0, 0, 0]]]] },
				{ ...valid, data: [["root", [[0, 0, 0, 1, 2]]]] },
			];
			const invalidScalars: readonly (readonly number[])[] = [
				[0.5],
				[-2, Number.MAX_SAFE_INTEGER + 1, 0.5],
				[-1, Number.MAX_SAFE_INTEGER + 1, 0.5],
				[0, -1, Number.MAX_SAFE_INTEGER + 1, 0.5],
			];
			for (const [position, values] of invalidScalars.entries()) {
				for (const value of [...values, null, "0"]) {
					const range: JsonCompatibleReadOnly[] = [0, 0, 0, 1];
					range[position] = value;
					invalid.push({ ...valid, data: [["root", [range]]] });
				}
			}
			for (const encoded of invalid) {
				assert.equal(schema.check(encoded), false);
				assert.throws(() => codec.decode(encoded));
			}
			assert.throws(() => codec.encode({ fields: [], maxId: brand(-2) }));
		});

		it("rejects malformed and unfinalized encoded revision IDs", () => {
			for (const revision of ["not a revision", -1]) {
				assert.throws(() =>
					codec.decode({ version, data: [[revision, [[0, 0, 0, 1]]]], maxId: 0 }),
				);
			}
		});

		const invalidRanges: readonly [string, [number, number, number, number][]][] = [
			[
				"overlapping detached node IDs",
				[
					[0, 0, 0, 3],
					[2, 1, 0, 2],
				],
			],
			[
				"overlapping field intervals",
				[
					[0, 0, 0, 3],
					[5, 0, 2, 2],
				],
			],
			[
				"duplicate field intervals",
				[
					[0, 0, 0, 2],
					[5, 0, 0, 2],
				],
			],
			[
				"field gap",
				[
					[0, 0, 0, 2],
					[5, 0, 3, 2],
				],
			],
			["nonzero first index", [[0, 0, 1, 2]]],
			["field ID beyond maxId", [[0, 2, 0, 1]]],
		];
		for (const [name, ranges] of invalidRanges) {
			it(`rejects ${name} on decode without schema validation`, () => {
				const encoded = { version, data: [["root", ranges]], maxId: 1 };
				assert.equal(schema.check(encoded), true);
				assert.throws(() => rawCodec.decode(encoded));
			});
		}

		it("rejects empty fields, duplicate field IDs, overlapping IDs, and field IDs beyond maxId on encode", () => {
			const invalidFields: DetachedFieldSummaryData["fields"][] = [
				[{ root: brand(0), ranges: [] }],
				[
					{ root: brand(0), ranges: [{ id: makeDetachedNodeId("root", 0), count: 1 }] },
					{ root: brand(0), ranges: [{ id: makeDetachedNodeId("root", 1), count: 1 }] },
				],
				[
					{ root: brand(0), ranges: [{ id: makeDetachedNodeId("root", 0), count: 3 }] },
					{ root: brand(1), ranges: [{ id: makeDetachedNodeId("root", 2), count: 1 }] },
				],
				[{ root: brand(2), ranges: [{ id: makeDetachedNodeId("root", 0), count: 1 }] }],
			];
			for (const fields of invalidFields) {
				assert.throws(() => rawCodec.encode({ fields, maxId: brand(1) }));
			}
			for (const count of [0, -1, 0.5]) {
				assert.throws(() =>
					codec.encode({
						fields: [
							{ root: brand(0), ranges: [{ id: makeDetachedNodeId("root", 0), count }] },
						],
						maxId: brand(0),
					}),
				);
			}
		});

		it("rejects duplicate IDs and unordered field records on decode", () => {
			for (const ranges of [
				[
					[0, 0, 0, 1],
					[0, 1, 0, 1],
				],
				[
					[5, 0, 2, 2],
					[0, 0, 0, 2],
				],
			]) {
				assert.throws(() => rawCodec.decode({ version, data: [["root", ranges]], maxId: 1 }));
			}
		});

		it("rejects duplicate revisions, including stable and finalized aliases", () => {
			const revision = testIdCompressor.generateCompressedId();
			const finalized = testIdCompressor.normalizeToOpSpace(revision);
			for (const revisions of [
				["root", "root"],
				[finalized, testIdCompressor.decompress(revision)],
			]) {
				assert.throws(
					() =>
						rawCodec.decode({
							version,
							data: revisions.map((major, root) => [major, [[0, root, 0, 1]]]),
							maxId: 1,
						}),
					/duplicate major ID/,
				);
			}
		});

		it("round-trips an A-B-A revision field using explicit persisted node indices", () => {
			const revision = testIdCompressor.generateCompressedId();
			const summary: DetachedFieldSummaryData = {
				fields: [
					{
						root: brand(0),
						ranges: [
							{ id: makeDetachedNodeId("root", 10), count: 2 },
							{ id: makeDetachedNodeId(revision, 0), count: 3 },
							{ id: makeDetachedNodeId("root", 12), count: 1 },
						],
					},
				],
				maxId: brand(42),
			};
			const encoded = codec.encode(summary);
			assert.deepEqual(encoded, {
				version,
				data: [
					[
						"root",
						[
							[10, 0, 0, 2],
							[12, 0, 5, 1],
						],
					],
					[testIdCompressor.normalizeToOpSpace(revision), [[0, 0, 2, 3]]],
				],
				maxId: 42,
			});
			assert.deepEqual(codec.decode(jsonRoundTrip(encoded)), summary);
		});

		it("rejects overlapping or missing node indices across revisions", () => {
			const revision = testIdCompressor.normalizeToOpSpace(
				testIdCompressor.generateCompressedId(),
			);
			for (const index of [0, 1, 3]) {
				assert.throws(
					() =>
						rawCodec.decode({
							version,
							data: [
								["root", [[0, 0, 0, 2]]],
								[revision, [[0, 0, index, 1]]],
							],
							maxId: 0,
						}),
					/must be contiguous/,
				);
			}
		});

		it("leaves production writing unchanged and does not expose a range override", () => {
			for (const [minVersionForCollab, expectedVersion] of [
				[FluidClientVersion.v2_0, 1],
				[FluidClientVersion.v2_52, 2],
			] as const) {
				const options = {
					minVersionForCollab,
					jsonValidator: FormatValidatorBasic,
					idCompressor: testIdCompressor,
					revisionTagCodec: testRevisionTagCodec,
				};
				const production = detachedFieldIndexCodecBuilder.build(options);
				assert.deepEqual(production.encode({ fields: [], maxId: brand(-1) }), {
					version: expectedVersion,
					data: [],
					maxId: -1,
				});
				assert.throws(() => production.decode({ version, data: [], maxId: -1 }));
				assert.throws(() =>
					detachedFieldIndexCodecBuilder.build({
						...options,
						writeVersionOverrides: new Map([[detachedFieldIndexCodecBuilder.name, version]]),
						allowPossiblyIncompatibleWriteVersionOverrides: true,
					}),
				);
			}
		});
	});
});
