/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";
import type { Static, TSchema, TUnsafe } from "typebox";
import * as Type from "typebox/type";

import type { IJsonCodec } from "../../codec/index.js";
import { getOrCreate, hasSingle } from "../../util/index.js";

import { makeDetachedNodeId } from "./deltaUtil.js";
import {
	Format,
	type DetachedFieldIndexFormatVersion,
	type EncodedRootsForRevision,
	type RootRanges,
} from "./detachedFieldIndexFormatCommon.js";
import type {
	DetachedFieldSummaryData,
	DetachedFieldSummary,
	ForestRootId,
	Major,
} from "./detachedFieldIndexTypes.js";

/**
 * Revision tag schemas wrapped by {@link makeDetachedFieldIndexCodecFromMajorCodec}, keyed by the wrapped schema.
 * @remarks Reusing the wrapper lets {@link Format} return the same schema for every codec built from the same revision tag schema.
 */
const unsafeRevisionTagSchemas = new WeakMap<TSchema, TUnsafe>();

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
	const revisionTagSchema = getOrCreate(
		unsafeRevisionTagSchemas,
		encodedRevisionTagSchema,
		(schema) => Type.Unsafe(schema),
	) as TUnsafe<TEncodedRevisionTag>;
	const formatSchema = Format(version, revisionTagSchema);
	return {
		schema: formatSchema,
		encode: (data: DetachedFieldSummaryData): Static<typeof formatSchema> => {
			const fields = new Set<ForestRootId>();
			const rootsByRevision = new Map<Major, Map<number, ForestRootId>>();
			for (const { root, ranges } of data.fields) {
				assert(
					hasSingle(ranges) && ranges[0].count === 1 && !fields.has(root),
					0xe27 /* Legacy detached field formats cannot encode grouped fields */,
				);
				fields.add(root);
				const { id } = ranges[0];
				const roots = getOrCreate(rootsByRevision, id.major, () => new Map());
				assert(
					!roots.has(id.minor),
					0xe28 /* Summary contains a duplicate detached node ID */,
				);
				roots.set(id.minor, root);
			}
			const rootsForRevisions: EncodedRootsForRevision<typeof revisionTagSchema>[] = [];
			for (const [major, roots] of rootsByRevision) {
				const encodedRevision = majorCodec.encode(major);
				const rootRanges: RootRanges = [...roots];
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
			const map = new Map<Major, Map<number, ForestRootId>>();
			for (const rootsForRevision of parsed.data) {
				const innerMap = new Map<number, ForestRootId>();
				if (rootsForRevision.length === 2) {
					for (const [minor, root] of rootsForRevision[1]) {
						innerMap.set(minor, root);
					}
				} else {
					innerMap.set(rootsForRevision[1], rootsForRevision[2]);
				}
				const revision = rootsForRevision[0];
				map.set(majorCodec.decode(revision), innerMap);
			}
			const fields: DetachedFieldSummary[] = [];
			const roots = new Set<ForestRootId>();
			for (const [major, entries] of map) {
				for (const [minor, root] of entries) {
					assert(
						!roots.has(root),
						0xe29 /* Legacy detached field formats cannot contain grouped fields */,
					);
					roots.add(root);
					fields.push({
						root,
						ranges: [{ id: makeDetachedNodeId(major, minor), count: 1 }],
					});
				}
			}
			return {
				fields,
				maxId: parsed.maxId,
			};
		},
	};
}
