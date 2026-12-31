/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { CommitKind, mapTaggedChange } from "../../../core/index.js";
import { defaultRevisionMetadataFromChanges } from "../../utils.js";

import { generateSharedTreeChanges } from "./changeGeneration.js";
import { forkAtAncestor } from "./historicalCheckout.js";
import type { SharedTreeOperationGenerator } from "./historyGeneration.js";

/**
 * Generate edits at an ancestor and rebase them over existing history to the current checkout.
 * @param operations - Generates edits at the ancestor checkout with the supplied depth and configuration.
 * @param overCount - Number of existing commits to rebase over. Must be a positive integer. Defaults to 1.
 * @remarks
 * Generates no candidates if fewer than `overCount` commits are retained.
 * Seed the checkout with edits, or combine this generator with ordinary edits, to provide history.
 * Each candidate is rebased over those commits in chronological order and is applicable at the current head.
 * Its operation submits only the rebased change as one commit; existing commits are not replayed or composed into it.
 * Rebases that produce empty changes are still yielded.
 * Enumeration does not edit the supplied checkout and releases its forks on completion, failure, or early closure.
 * Apply yielded operations before advancing or closing the iterator, while captured changes remain available.
 */
export function rebaseOperations<TConfig>(
	operations: SharedTreeOperationGenerator<TConfig>,
	overCount: number = 1,
): SharedTreeOperationGenerator<TConfig> {
	assert(
		Number.isInteger(overCount) && overCount > 0,
		"Rebase count must be a positive integer",
	);
	return function* (state, depth, config) {
		const historical = forkAtAncestor(state, overCount);
		if (historical === undefined) {
			return;
		}
		try {
			const rebaser = state.mainBranch.changeFamily.rebaser;
			for (const original of generateSharedTreeChanges(
				historical.checkout,
				operations(historical.checkout, depth, config),
			)) {
				const metadata = defaultRevisionMetadataFromChanges([
					...historical.changes,
					original.change,
				]);
				let rebased = original.change;
				for (const change of historical.changes) {
					rebased = mapTaggedChange(rebased, rebaser.rebase(rebased, change, metadata));
				}
				yield {
					description: {
						type: "rebase",
						operation: original.description,
						over: historical.changes.map((change) => {
							assert(change.revision !== undefined, "Historical commits must have revisions");
							return change.revision;
						}),
					},
					apply: (child) => {
						child.mainBranch.apply(rebased, CommitKind.Default, undefined);
					},
				};
			}
		} finally {
			historical.checkout.dispose();
		}
	};
}
