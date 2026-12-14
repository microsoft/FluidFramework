/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { StableId } from "@fluidframework/id-compressor";
import type { Static } from "typebox";
import * as Type from "typebox/type";

import { brandedIntegerType } from "../../util/index.js";
import type { EncodedRevisionTag } from "../rebase/index.js";

import { DetachedFieldIndexFormatVersion } from "./detachedFieldIndexFormatCommon.js";
import { StableOrFinalRevisionTag } from "./detachedFieldIndexFormatV2.js";
import type { ForestRootId } from "./detachedFieldIndexTypes.js";

const forestFieldId = brandedIntegerType<ForestRootId>({
	minimum: -1,
	maximum: Number.MAX_SAFE_INTEGER,
});

const nonnegativeInteger = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const positiveInteger = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

/**
 * An encoded association that a range of detached node IDs maps to a (same-length) range of nodes in a forest field.
 *
 * Index 0: starting detached minor ID
 * Index 1: forest field ID
 * Index 2: starting node index within that field
 * Index 3: node count
 *
 * The containing tuple supplies the revision (i.e. major ID) for the detached node IDs.
 */
export const FieldRange = Type.Tuple([
	Type.Integer(),
	forestFieldId,
	nonnegativeInteger,
	positiveInteger,
]);

export type FieldRange = Static<typeof FieldRange>;

/**
 * Represents all field ranges that a single revision affects.
 *
 * Index 0: the revision tag for the detached node IDs
 * Index 1: the array of field ranges that were changed, encoded as an array of {@link FieldRange}s.
 */
const SingleRevisionAffectedRanges = Type.Tuple([
	Type.Unsafe<EncodedRevisionTag | StableId>(StableOrFinalRevisionTag),
	Type.Array(FieldRange),
]);

/**
 * Compact detached field ranges.
 * `data` contains at most one entry per revision, in no prescribed revision order.
 * A field's records can be spread across multiple revision entries.
 * This can happen in practice, for example, when one client deletes a range (allocating a new detached field)
 * while another client concurrently moves content into that range.
 *
 * Within a revision's range array, records for different fields can interleave.
 * For each fixed revision and field, the records occur in increasing node-index order, not necessarily minor-ID order.
 * These records can have gaps in node-index coverage that are filled by records from other revisions.
 * Across all revisions, each field's records must cover consecutive node indices starting at zero, without overlaps.
 * There is no global field order or requirement that a field's records appear consecutively in `data`.
 */
export const FormatRange = Type.Object(
	{
		version: Type.Literal(DetachedFieldIndexFormatVersion.vRangeExperimental),
		data: Type.Array(SingleRevisionAffectedRanges),
		maxId: forestFieldId,
	},
	{ additionalProperties: false },
);

export type FormatRange = Static<typeof FormatRange>;
