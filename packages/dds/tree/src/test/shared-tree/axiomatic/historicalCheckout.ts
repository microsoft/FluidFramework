/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { TaggedChange } from "../../../core/index.js";
import type { SharedTreeChange, TreeCheckout } from "../../../shared-tree/index.js";

/**
 * An ancestor checkout and the changes from that ancestor to the original head.
 */
export interface HistoricalCheckout {
	/** The caller owns this checkout and must dispose it. */
	readonly checkout: TreeCheckout;
	/** Borrowed changes in chronological order. Do not mutate or release their chunk references. */
	readonly changes: readonly TaggedChange<SharedTreeChange>[];
}

/**
 * Fork a checkout at the ancestor `count` commits before its current head.
 * @param state - The checkout to inspect. It is not edited or disposed.
 * @param count - Number of commits to step back. Must be a nonnegative integer.
 * @returns An owned checkout and the intervening changes, or `undefined` if insufficient history is retained.
 * @remarks
 * The retained history boundary can be used as an ancestor, including the initial root commit.
 * Unlike reverting, moving the fork to the ancestor does not create a commit.
 * Keep the original checkout alive while using the returned changes.
 */
export function forkAtAncestor(
	state: TreeCheckout,
	count: number,
): HistoricalCheckout | undefined {
	assert(
		Number.isInteger(count) && count >= 0,
		"Ancestor count must be a nonnegative integer",
	);
	assert.equal(state.transaction.size, 0, "Cannot inspect history during a transaction");
	const changes: TaggedChange<SharedTreeChange>[] = [];
	let ancestor = state.mainBranch.getHead();
	for (let index = 0; index < count; index++) {
		if (ancestor.wasTrimmed || ancestor.parent === undefined) {
			return undefined;
		}
		changes.push(ancestor);
		ancestor = ancestor.parent;
	}
	changes.reverse();

	const checkout = state.fork();
	if (count === 0) {
		return { checkout, changes };
	}
	const previousBranch = checkout.mainBranch;
	const historicalBranch = previousBranch.fork(ancestor);
	try {
		// Switching also supports the root sentinel, which has no public revision ID for rewindTo.
		checkout.switchBranch(historicalBranch);
		return { checkout, changes };
	} catch (error) {
		try {
			checkout.dispose();
		} finally {
			historicalBranch.dispose();
		}
		throw error;
	} finally {
		previousBranch.dispose();
	}
}
