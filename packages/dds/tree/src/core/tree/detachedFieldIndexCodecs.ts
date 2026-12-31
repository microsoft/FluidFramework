/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { unreachableCase } from "@fluidframework/core-utils/internal";
import type { IIdCompressor } from "@fluidframework/id-compressor";
import { oldestSupportedClientVersionFloor } from "@fluidframework/runtime-utils/internal";

import {
	VersionDispatchingCodecBuilder,
	FluidClientVersion,
	type CodecWriteOptions,
	type ICodecOptions,
} from "../../codec/index.js";
import { unbrand } from "../../util/index.js";
import type { RevisionTagCodec } from "../rebase/index.js";

import { makeDetachedNodeToFieldCodecRange } from "./detachedFieldIndexCodecRange.js";
import { makeDetachedNodeToFieldCodecV1 } from "./detachedFieldIndexCodecV1.js";
import { makeDetachedNodeToFieldCodecV2 } from "./detachedFieldIndexCodecV2.js";
import { DetachedFieldIndexFormatVersion } from "./detachedFieldIndexFormatCommon.js";

type BuildData = ICodecOptions & {
	readonly revisionTagCodec: RevisionTagCodec;
	readonly idCompressor: IIdCompressor;
};

export const detachedFieldIndexCodecBuilder = VersionDispatchingCodecBuilder.build(
	"DetachedFieldIndex",
	[
		{
			minVersionForCollab: oldestSupportedClientVersionFloor,
			formatVersion: DetachedFieldIndexFormatVersion.v1,
			codec: (buildData: BuildData) =>
				makeDetachedNodeToFieldCodecV1(buildData.revisionTagCodec, buildData.idCompressor),
		},
		{
			minVersionForCollab: FluidClientVersion.v2_52,
			formatVersion: DetachedFieldIndexFormatVersion.v2,
			codec: (buildData: BuildData) =>
				makeDetachedNodeToFieldCodecV2(buildData.revisionTagCodec, buildData.idCompressor),
		},
		{
			minVersionForCollab: FluidClientVersion.v3_18,
			formatVersion: DetachedFieldIndexFormatVersion.v3,
			codec: (buildData: BuildData) =>
				makeDetachedNodeToFieldCodecRange(buildData.revisionTagCodec, buildData.idCompressor),
		},
	],
);

/**
 * Whether the detached-index format can encode multiple nodes in one detached field.
 */
export function supportsGroupedDetaches(version: DetachedFieldIndexFormatVersion): boolean {
	switch (version) {
		case unbrand(DetachedFieldIndexFormatVersion.v1):
		case unbrand(DetachedFieldIndexFormatVersion.v2): {
			return false;
		}
		case unbrand(DetachedFieldIndexFormatVersion.v3): {
			return true;
		}
		default: {
			unreachableCase(version);
		}
	}
}

/**
 * Builds the detached-index codec for one document. Once a summary uses the range format,
 * the writer must preserve it even if no grouped fields remain at the time of the next summary.
 */
export function buildDetachedFieldIndexSummaryCodec(
	options: BuildData & CodecWriteOptions,
): ReturnType<typeof detachedFieldIndexCodecBuilder.build> {
	return detachedFieldIndexCodecBuilder.build(
		options,
		(current, decoded) => supportsGroupedDetaches(decoded) && decoded > current,
	);
}
