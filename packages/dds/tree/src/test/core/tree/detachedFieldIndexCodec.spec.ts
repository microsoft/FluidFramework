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
	supportsGroupedDetaches,
	type ForestRootId,
	makeDetachedFieldIndex,
	makeDetachedNodeId,
	type RevisionTag,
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
	DetachedFieldSummary,
	DetachedNodeRange,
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
import {
	assertIsSessionId,
	mintRevisionTag,
	testIdCompressor,
	testRevisionTagCodec,
} from "../../utils.js";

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

	for (const format of detachedFieldIndexCodecBuilder.registry) {
		if (supportsGroupedDetaches(format.formatVersion)) {
			continue;
		}
		it(`rejects grouped fields only at legacy codec version ${format.formatVersion}`, () => {
			const index = makeDetachedFieldIndex();
			const revision = mintRevisionTag();
			const id = makeDetachedNodeId(revision, 0);
			const root = index.createRange(id, revision, 3);
			const codec = format.codec({
				jsonValidator: FormatValidatorBasic,
				revisionTagCodec: testRevisionTagCodec,
				idCompressor: testIdCompressor,
			});
			const summary = index.getSummaryData();
			assert.throws(() => codec.encode(summary));
			index.updateLatestRevision(makeDetachedNodeId(revision, 1), undefined);
			assert.throws(() => codec.encode(index.getSummaryData()));
			index.deleteRange(root, { start: 0, end: 2 });
			assert.doesNotThrow(() => codec.encode(index.getSummaryData()));
			assert.deepEqual(index.getLocation(makeDetachedNodeId(revision, 2)), {
				root,
				index: 0,
			});
		});
	}

	describe("detachedFieldIndex range codec", () => {
		const version = DetachedFieldIndexFormatVersion.v3;
		const rawCodec = makeDetachedNodeToFieldCodecRange(testRevisionTagCodec, testIdCompressor);
		const codec = withSchemaValidation(FormatRange, rawCodec, FormatValidatorBasic);
		const schema = extractJsonValidator(FormatValidatorBasic).compile(FormatRange);

		function jsonRoundTrip(value: JsonCompatibleReadOnly): JsonCompatibleReadOnly {
			return JSON.parse(JSON.stringify(value)) as JsonCompatibleReadOnly;
		}

		const range = (
			minor: number,
			count: number,
			major: RevisionTag = "root",
		): DetachedNodeRange => ({ id: makeDetachedNodeId(major, minor), count });
		const field = (root: number, ...ranges: DetachedNodeRange[]): DetachedFieldSummary => ({
			root: brand(root),
			ranges,
		});

		function assertSummaryEqual(
			actual: DetachedFieldSummaryData,
			expected: DetachedFieldSummaryData,
		): void {
			const byRoot = (a: DetachedFieldSummary, b: DetachedFieldSummary): number =>
				a.root - b.root;
			assert.equal(actual.maxId, expected.maxId);
			assert.deepEqual([...actual.fields].sort(byRoot), [...expected.fields].sort(byRoot));
		}

		it("round-trips singleton fields through the shared summary representation", () => {
			const index = makeDetachedFieldIndex();
			index.createRange(makeDetachedNodeId("root", 10), "root");
			index.createRange(makeDetachedNodeId("root", 11), "root");
			const summary = index.getSummaryData();
			const loaded = makeDetachedFieldIndex();
			loaded.loadData(codec.decode(jsonRoundTrip(codec.encode(summary))));
			assertSummaryEqual(loaded.getSummaryData(), summary);
		});

		const revision = testIdCompressor.generateCompressedId();
		const encodedRevision = testRevisionTagCodec.encode(revision);
		const unfinalized = createIdCompressor(
			assertIsSessionId("00000000-0000-4000-b000-000000000001"),
			SerializationVersion.V3,
		);
		const unfinalizedRevision = unfinalized.generateCompressedId();
		const validCases: readonly {
			name: string;
			fields: readonly DetachedFieldSummary[];
			maxId: number;
			data: JsonCompatibleReadOnly;
			idCompressor?: IIdCompressor;
		}[] = [
			{ name: "empty index", fields: [], maxId: -1, data: [] },
			{ name: "empty index with allocated IDs", fields: [], maxId: 42, data: [] },
			{
				name: "node-index order differs from minor-ID order",
				fields: [field(4, range(15, 3), range(10, 3)), field(2, range(-2, 1))],
				maxId: 4,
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
			},
			{
				name: "a million nodes in one record",
				fields: [field(0, range(0, 1_000_000))],
				maxId: 0,
				data: [["root", [[0, 0, 0, 1_000_000]]]],
			},
			{
				name: "fields with interleaved root and finalized revisions",
				fields: [
					field(2, range(10, 2)),
					field(1, range(0, 1, revision)),
					field(0, range(0, 3)),
				],
				maxId: 2,
				data: [
					[
						"root",
						[
							[10, 2, 0, 2],
							[0, 0, 0, 3],
						],
					],
					[encodedRevision, [[0, 1, 0, 1]]],
				],
			},
			{
				name: "unfinalized revision",
				fields: [field(0, range(0, 1)), field(1, range(0, 2, unfinalizedRevision))],
				maxId: 1,
				data: [
					["root", [[0, 0, 0, 1]]],
					[unfinalized.decompress(unfinalizedRevision), [[0, 1, 0, 2]]],
				],
				idCompressor: unfinalized,
			},
			{
				name: "an A-B-A revision field",
				fields: [field(0, range(10, 2), range(0, 3, revision), range(12, 1))],
				maxId: 42,
				data: [
					[
						"root",
						[
							[10, 0, 0, 2],
							[12, 0, 5, 1],
						],
					],
					[encodedRevision, [[0, 0, 2, 3]]],
				],
			},
		];
		describe("encoding and JSON round-trips", () => {
			for (const {
				name,
				fields,
				maxId,
				data,
				idCompressor = testIdCompressor,
			} of validCases) {
				it(name, () => {
					const caseCodec = detachedFieldIndexCodecBuilder.build({
						revisionTagCodec: new RevisionTagCodec(idCompressor),
						idCompressor,
						jsonValidator: FormatValidatorBasic,
						minVersionForCollab: FluidClientVersion.v3_18,
					});
					const summary: DetachedFieldSummaryData = { fields, maxId: brand(maxId) };
					const before = structuredClone(summary);
					const encoded = caseCodec.encode(summary);
					assert.deepEqual(encoded, { version, data, maxId });
					assertSummaryEqual(caseCodec.decode(jsonRoundTrip(encoded)), summary);
					assert.deepEqual(summary, before);
				});
			}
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
			assertSummaryEqual(codec.decode(encoded), {
				fields: [field(1, range(10, 2), range(20, 1)), field(0, range(0, 1))],
				maxId: brand(1),
			});
		});

		describe("rejects malformed encoded data", () => {
			const valid = { version, data: [["root", [[0, 0, 0, 1]]]], maxId: 0 };
			const invalid: readonly [name: string, encoded: JsonCompatibleReadOnly][] = [
				["incorrect version", { ...valid, version: 2 }],
				["non-array data", { ...valid, data: "not an array" }],
				["additional property", { ...valid, extra: true }],
				["missing data", { version, maxId: 0 }],
				["invalid maxId", { ...valid, maxId: -2 }],
			];
			const invalidRanges: readonly [name: string, entry: JsonCompatibleReadOnly][] = [
				["missing range count", [0, 0, 0]],
				["extra range item", [0, 0, 0, 1, 2]],
				["fractional minor ID", [0.5, 0, 0, 1]],
				["invalid forest-field ID", [0, -2, 0, 1]],
				["negative node index", [0, 0, -1, 1]],
				["zero count", [0, 0, 0, 0]],
				["fractional count", [0, 0, 0, 0.5]],
			];
			for (const [name, encoded] of [
				...invalid,
				...invalidRanges.map(
					([caseName, entry]) => [caseName, { ...valid, data: [["root", [entry]]] }] as const,
				),
			]) {
				it(name, () => {
					assert.equal(schema.check(encoded), false);
					assert.throws(() => codec.decode(encoded));
				});
			}
		});

		const invalidRootRanges: readonly [name: string, ranges: JsonCompatibleReadOnly][] = [
			[
				"overlapping detached node IDs",
				[
					[0, 0, 0, 3],
					[2, 1, 0, 2],
				],
			],
			[
				"duplicate detached node IDs",
				[
					[0, 0, 0, 1],
					[0, 1, 0, 1],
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
			[
				"unordered field records",
				[
					[5, 0, 2, 2],
					[0, 0, 0, 2],
				],
			],
		];
		const invalidData: readonly (readonly [name: string, data: JsonCompatibleReadOnly])[] = [
			...invalidRootRanges.map(([name, ranges]) => [name, [["root", ranges]]] as const),
			["malformed revision", [["not a revision", [[0, 0, 0, 1]]]]],
			["unfinalized numeric revision", [[-1, [[0, 0, 0, 1]]]]],
			[
				"duplicate revisions",
				[
					["root", [[0, 0, 0, 1]]],
					["root", [[0, 1, 0, 1]]],
				],
			],
			[
				"stable and finalized aliases of the same revision",
				[
					[encodedRevision, [[0, 0, 0, 1]]],
					[testIdCompressor.decompress(revision), [[0, 1, 0, 1]]],
				],
			],
			[
				"overlapping node indices across revisions",
				[
					["root", [[0, 0, 0, 2]]],
					[encodedRevision, [[0, 0, 1, 1]]],
				],
			],
			[
				"missing node indices across revisions",
				[
					["root", [[0, 0, 0, 2]]],
					[encodedRevision, [[0, 0, 3, 1]]],
				],
			],
		];
		describe("rejects invalid relationships without schema validation", () => {
			for (const [name, data] of invalidData) {
				it(name, () => {
					const encoded = { version, data, maxId: 1 };
					assert.equal(schema.check(encoded), true);
					assert.throws(() => rawCodec.decode(encoded));
				});
			}
		});

		describe("rejects invalid fields on encode", () => {
			const invalidFields: readonly [name: string, fields: DetachedFieldSummary[]][] = [
				["empty field", [field(0)]],
				["duplicate field IDs", [field(0, range(0, 1)), field(0, range(1, 1))]],
				["overlapping IDs", [field(0, range(0, 3)), field(1, range(2, 1))]],
				["field ID beyond maxId", [field(2, range(0, 1))]],
			];
			for (const [name, fields] of invalidFields) {
				it(name, () => assert.throws(() => rawCodec.encode({ fields, maxId: brand(1) })));
			}
			it("zero count fails schema validation", () => {
				assert.throws(() =>
					codec.encode({ fields: [field(0, range(0, 0))], maxId: brand(0) }),
				);
			});
		});

		for (const [minVersionForCollab, expectedVersion] of [
			[FluidClientVersion.v2_0, 1],
			[FluidClientVersion.v2_52, 2],
			["3.17.0", 2],
			[FluidClientVersion.v3_18, 3],
		] as const) {
			it(`selects format ${expectedVersion} for client ${minVersionForCollab} without restricting readers`, () => {
				const options = {
					minVersionForCollab,
					jsonValidator: FormatValidatorBasic,
					idCompressor: testIdCompressor,
					revisionTagCodec: testRevisionTagCodec,
				};
				const production = detachedFieldIndexCodecBuilder.build(options);
				assert.equal(production.writeVersion, expectedVersion);
				assert.deepEqual(production.encode({ fields: [], maxId: brand(-1) }), {
					version: expectedVersion,
					data: [],
					maxId: -1,
				});
				assert.deepEqual(production.decode({ version, data: [], maxId: -1 }), {
					fields: [],
					maxId: -1,
				});
				assert.equal(production.writeVersion, expectedVersion);
				assert.throws(() =>
					production.decode({ version: "vRangeExperimental", data: [], maxId: -1 }),
				);
			});
		}

		it("validates range overrides and honors explicit compatibility acknowledgment", () => {
			const options = {
				minVersionForCollab: FluidClientVersion.v2_52,
				jsonValidator: FormatValidatorBasic,
				idCompressor: testIdCompressor,
				revisionTagCodec: testRevisionTagCodec,
				writeVersionOverrides: new Map([[detachedFieldIndexCodecBuilder.name, version]]),
			};
			assert.throws(
				() => detachedFieldIndexCodecBuilder.build(options),
				/only compatible back to client version/,
			);
			for (const compatibleOptions of [
				{ ...options, minVersionForCollab: FluidClientVersion.v3_18 },
				{ ...options, allowPossiblyIncompatibleWriteVersionOverrides: true },
			]) {
				assert.equal(
					detachedFieldIndexCodecBuilder.build(compatibleOptions).writeVersion,
					version,
				);
			}
			for (const legacy of [
				DetachedFieldIndexFormatVersion.v1,
				DetachedFieldIndexFormatVersion.v2,
			]) {
				assert.equal(
					detachedFieldIndexCodecBuilder.build({
						...options,
						minVersionForCollab: FluidClientVersion.v3_18,
						writeVersionOverrides: new Map([[detachedFieldIndexCodecBuilder.name, legacy]]),
					}).writeVersion,
					legacy,
				);
			}
		});

		it("rejects the unpublished experimental writer even with compatibility acknowledgment", () => {
			assert.throws(() =>
				detachedFieldIndexCodecBuilder.build({
					minVersionForCollab: FluidClientVersion.v3_18,
					jsonValidator: FormatValidatorBasic,
					idCompressor: testIdCompressor,
					revisionTagCodec: testRevisionTagCodec,
					writeVersionOverrides: new Map([
						[detachedFieldIndexCodecBuilder.name, "vRangeExperimental"],
					]),
					allowPossiblyIncompatibleWriteVersionOverrides: true,
				}),
			);
		});
	});
});
