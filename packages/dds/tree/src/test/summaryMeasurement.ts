/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { SummaryType, type ISummaryTree } from "@fluidframework/driver-definitions/internal";
import type { ISummaryTreeWithStats } from "@fluidframework/runtime-definitions/internal";
import { calculateStats, getBlobSize } from "@fluidframework/runtime-utils/internal";
import { UsageError } from "@fluidframework/telemetry-utils/internal";

// eslint-disable-next-line import-x/no-internal-modules
import { forestSummaryKey } from "../feature-libraries/forest-summary/summaryFormatCommon.js";
import { EditManagerSummarizer } from "../shared-tree-core/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { summarizablesTreeKey } from "../shared-tree-core/summaryTypes.js";

/**
 * Uncompressed SharedTree-owned summary blob bytes, including customer metadata.
 * Excludes heap memory and the runtime-added `.attributes` wrapper.
 */
export interface SharedTreeSummarySizeStats {
	readonly totalBytes: number;
	readonly forestBytes: number;
	readonly historyBytes: number;
}

/**
 * Measures SharedTree-owned blob payloads in an already-encoded full channel summary.
 * Excludes runtime-added `.attributes`, but includes SharedTree format and customer metadata.
 * @param summary - The snapshot to measure; supplied statistics must match its contents.
 * @returns Component byte counts and their total, not heap size or transport overhead.
 * @throws If component trees are missing or the summary contains handles, attachments, or invalid attributes.
 */
export function measureSharedTreeSummary(
	summary: ISummaryTree | ISummaryTreeWithStats,
): SharedTreeSummarySizeStats {
	function checkFullSummary(subtree: ISummaryTree): void {
		for (const item of Object.values(subtree.tree)) {
			if (item.type === SummaryType.Tree) {
				checkFullSummary(item);
			} else if (item.type !== SummaryType.Blob) {
				throw new UsageError(
					"Size measurements require full summary blobs, not handles or attachments",
				);
			}
		}
	}
	const tree = "summary" in summary ? summary.summary : summary;
	checkFullSummary(tree);
	const indexes = tree.tree[summarizablesTreeKey];
	if (indexes?.type !== SummaryType.Tree) {
		throw new UsageError("Expected a full SharedTree channel summary");
	}
	const forest = indexes.tree[forestSummaryKey];
	const history = indexes.tree[EditManagerSummarizer.key];
	if (forest?.type !== SummaryType.Tree || history?.type !== SummaryType.Tree) {
		throw new UsageError("Expected full SharedTree forest and history summary trees");
	}
	const rawTotalBytes =
		"summary" in summary ? summary.stats.totalBlobSize : calculateStats(tree).totalBlobSize;
	// The datastore runtime adds this wrapper after SharedTree produces its summary.
	const attributes = tree.tree[".attributes"];
	if (attributes !== undefined && attributes.type !== SummaryType.Blob) {
		throw new UsageError("Expected a blob for runtime channel attributes");
	}
	const totalBytes =
		rawTotalBytes - (attributes === undefined ? 0 : getBlobSize(attributes.content));
	const forestBytes = calculateStats(forest).totalBlobSize;
	const historyBytes = calculateStats(history).totalBlobSize;
	return {
		totalBytes,
		forestBytes,
		historyBytes,
	};
}
