/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";
import type { Static, TSchema } from "typebox";
import * as Type from "typebox/type";

import type { IJsonCodec } from "../../codec/index.js";
import { hasSingle } from "../../util/index.js";

import {
	Format,
	type DetachedFieldIndexFormatVersion,
	type EncodedRootsForRevision,
	type RootRanges,
} from "./detachedFieldIndexFormatCommon.js";
import type {
	DetachedField,
	DetachedFieldSummaryData,
	Major,
} from "./detachedFieldIndexTypes.js";

// Return type is intentionally derived.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
export function makeDetachedFieldIndexCodecFromMajorCodec<
	TEncodedRevisionTag,
	TEncodedRevisionTagSchema extends TSchema,
	TVersion extends DetachedFieldIndexFormatVersion,
>(
	majorCodec: IJsonCodec<Major, TEncodedRevisionTag>,
	version: TVersion,
	encodedRevisionTagSchema: TEncodedRevisionTagSchema,
) {
	// A concrete revision schema lets TypeBox resolve tuple modifiers for the generic revision type.
	const revisionTagSchema = Type.Unsafe<TEncodedRevisionTag>(encodedRevisionTagSchema);
	const formatSchema = Format(version, revisionTagSchema);
	return {
		schema: formatSchema,
		encode: (data: DetachedFieldSummaryData): Static<typeof formatSchema> => {
			const fields = new Set<number>();
			for (const innerMap of data.data.values()) {
				for (const entry of innerMap.values()) {
					assert(
						(entry.count === undefined || (entry.count === 1 && entry.index === 0)) &&
							!fields.has(entry.root),
						"Legacy detached field formats cannot encode grouped fields",
					);
					fields.add(entry.root);
				}
			}
			const rootsForRevisions: EncodedRootsForRevision<typeof revisionTagSchema>[] = [];
			for (const [major, innerMap] of data.data) {
				const encodedRevision = majorCodec.encode(major);
				const rootRanges: RootRanges = [];
				for (const [minor, detachedField] of innerMap) {
					rootRanges.push([minor, detachedField.root]);
				}
				if (hasSingle(rootRanges)) {
					const firstRootRange = rootRanges[0];
					const rootsForRevision: EncodedRootsForRevision<typeof revisionTagSchema> = [
						encodedRevision,
						firstRootRange[0],
						firstRootRange[1],
					];
					rootsForRevisions.push(rootsForRevision);
				} else {
					const rootsForRevision: EncodedRootsForRevision<typeof revisionTagSchema> = [
						encodedRevision,
						rootRanges,
					];
					rootsForRevisions.push(rootsForRevision);
				}
			}
			const encoded: Static<typeof formatSchema> = {
				version,
				data: rootsForRevisions,
				maxId: data.maxId,
			};
			return encoded;
		},
		decode: (parsed: Static<typeof formatSchema>): DetachedFieldSummaryData => {
			const map = new Map<Major, Map<number, DetachedField>>();
			for (const rootsForRevision of parsed.data) {
				const innerMap = new Map<number, DetachedField>();
				if (rootsForRevision.length === 2) {
					for (const [minor, root] of rootsForRevision[1]) {
						innerMap.set(minor, { root });
					}
				} else {
					innerMap.set(rootsForRevision[1], { root: rootsForRevision[2] });
				}
				const revision = rootsForRevision[0];
				map.set(majorCodec.decode(revision), innerMap);
			}
			const fields = new Set<number>();
			for (const entries of map.values()) {
				for (const { root } of entries.values()) {
					assert(
						!fields.has(root),
						"Legacy detached field formats cannot contain grouped fields",
					);
					fields.add(root);
				}
			}
			return {
				data: map,
				maxId: parsed.maxId,
			};
		},
	};
}
