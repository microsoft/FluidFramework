/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";
import type { IIdCompressor } from "@fluidframework/id-compressor";

import type { CodecAndSchema } from "../../codec/index.js";
import type { NestedMap } from "../../util/index.js";
import type { RevisionTagCodec } from "../rebase/index.js";

import { MajorCodec } from "./detachedFieldIndexCodecV2.js";
import { DetachedFieldIndexFormatVersion } from "./detachedFieldIndexFormatCommon.js";
import { FormatRange } from "./detachedFieldIndexFormatRange.js";
import type {
	DetachedFieldRangeSummaryData,
	DetachedFieldSummaryEntry,
	ForestRootId,
	Major,
	Minor,
} from "./detachedFieldIndexTypes.js";

type FieldRange = FormatRange["data"][number][1][number];
type FieldCoverage = Map<ForestRootId, { major: Major; end: number }>;

/**
 * Creates a standalone range codec, without registering a production read or write version.
 * Encoding sorts records by node index within each field without modifying the input.
 */
export function makeDetachedNodeToFieldCodecRange(
	revisionTagCodec: RevisionTagCodec,
	idCompressor: IIdCompressor,
): CodecAndSchema<DetachedFieldRangeSummaryData> {
	const majorCodec = new MajorCodec(revisionTagCodec, idCompressor);
	return {
		schema: FormatRange,
		encode: (summary: DetachedFieldRangeSummaryData): FormatRange => {
			const data: FormatRange["data"] = [];
			const coverage: FieldCoverage = new Map();
			for (const [major, entries] of summary.data) {
				const fields = new Map<ForestRootId, FieldRange[]>();
				for (const [minor, { root, index = 0, count = 1 }] of entries) {
					let fieldRanges = fields.get(root);
					if (fieldRanges === undefined) {
						fieldRanges = [];
						fields.set(root, fieldRanges);
					}
					fieldRanges.push([minor, root, index, count]);
				}
				const ranges = [...fields.values()].flatMap((records) =>
					records.sort((a, b) => a[2] - b[2]),
				);
				validateRanges(major, ranges, summary.maxId, coverage);
				data.push([majorCodec.encode(major), ranges]);
			}
			return {
				version: DetachedFieldIndexFormatVersion.vRangeExperimental,
				data,
				maxId: summary.maxId,
			};
		},
		decode: (encoded: FormatRange): DetachedFieldRangeSummaryData => {
			const data: NestedMap<Major, Minor, DetachedFieldSummaryEntry> = new Map();
			const coverage: FieldCoverage = new Map();
			for (const [revision, ranges] of encoded.data) {
				const major = majorCodec.decode(revision);
				assert(!data.has(major), "Summary contains a duplicate major ID");
				validateRanges(major, ranges, encoded.maxId, coverage);
				const inner = new Map<Minor, DetachedFieldSummaryEntry>();
				for (const [minor, root, index, count] of ranges) {
					inner.set(minor, coverage.get(root)?.end === 1 ? { root } : { root, index, count });
				}
				data.set(major, inner);
			}
			return { data, maxId: encoded.maxId };
		},
	};
}

/**
 * Checks relationships between schema-valid ranges without expanding them into individual nodes.
 */
function validateRanges(
	major: Major,
	ranges: readonly FieldRange[],
	maxId: ForestRootId,
	coverage: FieldCoverage,
): void {
	let lastDetachedId: number | undefined;
	for (const [minor, root, index, count] of [...ranges].sort((a, b) => a[0] - b[0])) {
		const last = minor + (count - 1);
		assert(
			Number.isSafeInteger(last) && Number.isSafeInteger(index + count),
			"Detached field range endpoint exceeds safe integer bounds",
		);
		assert(root <= maxId, "Forest field ID exceeds summary maxId");
		assert(
			lastDetachedId === undefined || minor > lastDetachedId,
			"Summary contains overlapping detached node IDs",
		);
		lastDetachedId = last;
	}
	for (const [, root, index, count] of ranges) {
		const field = coverage.get(root);
		assert(
			field === undefined || field.major === major,
			"Summary contains multiple major IDs in one forest field",
		);
		assert(
			index === (field?.end ?? 0),
			"Summary forest field ranges must be ordered and contiguous",
		);
		coverage.set(root, { major, end: index + count });
	}
}
