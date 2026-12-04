/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";
import type { IIdCompressor } from "@fluidframework/id-compressor";

import type { CodecAndSchema } from "../../codec/index.js";
import type { RevisionTagCodec } from "../rebase/index.js";

import { makeDetachedNodeId } from "./deltaUtil.js";
import { MajorCodec } from "./detachedFieldIndexCodecV2.js";
import { DetachedFieldIndexFormatVersion } from "./detachedFieldIndexFormatCommon.js";
import { FormatRange } from "./detachedFieldIndexFormatRange.js";
import type {
	DetachedFieldSummaryData,
	DetachedFieldSummaryField,
	DetachedNodeRange,
	ForestRootId,
	Major,
} from "./detachedFieldIndexTypes.js";

type FieldRange = FormatRange["data"][number][1][number];
type IndexedRange = DetachedNodeRange & { readonly index: number };

/**
 * Creates a standalone range codec, without registering a production read or write version.
 * Encoding derives node indices from each field's ordered ranges.
 */
export function makeDetachedNodeToFieldCodecRange(
	revisionTagCodec: RevisionTagCodec,
	idCompressor: IIdCompressor,
): CodecAndSchema<DetachedFieldSummaryData> {
	const majorCodec = new MajorCodec(revisionTagCodec, idCompressor);
	return {
		schema: FormatRange,
		encode: (summary: DetachedFieldSummaryData): FormatRange => {
			const data: FormatRange["data"] = [];
			const revisions = new Map<Major, FieldRange[]>();
			const roots = new Set<ForestRootId>();
			for (const { root, ranges } of summary.fields) {
				assert(!roots.has(root), "Summary contains a duplicate forest field ID");
				roots.add(root);
				assert(root <= summary.maxId, "Forest field ID exceeds summary maxId");
				assert(ranges.length > 0, "Summary contains an empty forest field");
				let index = 0;
				for (const { id, count } of ranges) {
					let records = revisions.get(id.major);
					if (records === undefined) {
						records = [];
						revisions.set(id.major, records);
					}
					records.push([id.minor, root, index, count]);
					index += count;
				}
			}
			for (const [major, records] of revisions) {
				validateDetachedIds(records);
				data.push([majorCodec.encode(major), records]);
			}
			return {
				version: DetachedFieldIndexFormatVersion.vRangeExperimental,
				data,
				maxId: summary.maxId,
			};
		},
		decode: (encoded: FormatRange): DetachedFieldSummaryData => {
			const fields = new Map<ForestRootId, IndexedRange[]>();
			const revisions = new Set<Major>();
			for (const [revision, ranges] of encoded.data) {
				const major = majorCodec.decode(revision);
				assert(!revisions.has(major), "Summary contains a duplicate major ID");
				revisions.add(major);
				validateDetachedIds(ranges);
				for (const [minor, root, index, count] of ranges) {
					assert(root <= encoded.maxId, "Forest field ID exceeds summary maxId");
					let field = fields.get(root);
					if (field === undefined) {
						field = [];
						fields.set(root, field);
					}
					const previous = field.at(-1);
					assert(
						previous?.id.major !== major || index >= previous.index + previous.count,
						"Summary forest field ranges must be ordered within each revision",
					);
					field.push({ id: makeDetachedNodeId(major, minor), index, count });
				}
			}
			const summaryFields: DetachedFieldSummaryField[] = [];
			for (const [root, records] of fields) {
				records.sort((a, b) => a.index - b.index);
				const ranges: DetachedNodeRange[] = [];
				let nextIndex = 0;
				for (const { id, index, count } of records) {
					assert(index === nextIndex, "Summary forest field ranges must be contiguous");
					ranges.push({ id, count });
					nextIndex += count;
				}
				summaryFields.push({ root, ranges });
			}
			return { fields: summaryFields, maxId: encoded.maxId };
		},
	};
}

/**
 * Checks that ranges within a revision have disjoint detached node IDs without expanding them.
 */
function validateDetachedIds(ranges: readonly FieldRange[]): void {
	let lastDetachedId: number | undefined;
	for (const range of [...ranges].sort((a, b) => a[0] - b[0])) {
		const minor = range[0];
		const last = minor + (range[3] - 1);
		assert(
			lastDetachedId === undefined || minor > lastDetachedId,
			"Summary contains overlapping detached node IDs",
		);
		lastDetachedId = last;
	}
}
