/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { TaggedChange } from "../../../core/index.js";
import type { SharedTreeChange, TreeCheckout } from "../../../shared-tree/index.js";

import {
	generateSharedTreeChanges,
	type SharedTreeTestOperation,
} from "./changeGeneration.js";
import type { JsonCompatibleReadOnly } from "../../../util/index.js";

/**
 * Generate candidate operations from a checkout, a zero-based depth, and a configuration.
 */
export type SharedTreeOperationGenerator<TConfig> = (
	state: TreeCheckout,
	depth: number,
	config: TConfig,
) => Iterable<SharedTreeTestOperation>;

/**
 * Combine operation generators by yielding their candidates in argument order.
 * @param generators - Generators to invoke with the same checkout, depth, and configuration.
 * @remarks
 * Enumeration is lazy and preserves each generator's operation order without removing duplicates.
 * Closing the combined iterator closes the active source iterator without invoking later generators.
 * No generators produces an empty sequence.
 */
export function and<TConfig>(
	...generators: SharedTreeOperationGenerator<TConfig>[]
): SharedTreeOperationGenerator<TConfig> {
	return function* (state, depth, config) {
		for (const generator of generators) {
			yield* generator(state, depth, config);
		}
	};
}

/**
 * Limit each invocation of an operation generator to its first `max` operations.
 * @param operations - The generator to limit. Its arguments and operation order are preserved.
 * @param max - Maximum number of operations to yield. Must be a positive integer.
 * @remarks
 * Operations are generated lazily. The source iterator is closed when the limit is reached
 * or when the returned iterator is closed early.
 */
export function atMost<TConfig>(
	max: number,
	operations: SharedTreeOperationGenerator<TConfig>,
): SharedTreeOperationGenerator<TConfig> {
	assert(Number.isInteger(max) && max > 0, "Operation limit must be a positive integer");
	return function* (state, depth, config) {
		let count = 0;
		for (const operation of operations(state, depth, config)) {
			yield operation;
			count++;
			if (count === max) {
				return;
			}
		}
	};
}

/**
 * A complete committed change and the description of the operation that authored it.
 */
export interface NamedSharedTreeChange extends TaggedChange<SharedTreeChange> {
	readonly description: JsonCompatibleReadOnly;
}

/**
 * An ordered history of committed changes, without live exploration checkouts.
 */
export type SharedTreeHistory = readonly NamedSharedTreeChange[];

/**
 * Enumerate histories containing exactly `length` committed changes.
 * @param parent - The initial checkout, which is not edited or disposed by this function.
 * @param operations - Candidates derived from the current checkout and zero-based depth.
 * @param length - A nonnegative integer. Zero yields one empty history.
 * @param config - Configuration passed to the operation generator at each depth.
 * @remarks
 * Candidates must submit exactly one commit; invalid candidates fail enumeration.
 * Full enumeration asserts that at least one history of the requested length is generated.
 * Each descendant is explored before advancing the owning change iterator, so its ancestor forks remain alive.
 * Completion, failure, and iterator closure release all exploration forks.
 * Captured changes are borrowed data; do not mutate them or release their chunk references.
 */
export function* generateSharedTreeHistories<TConfig>(
	parent: TreeCheckout,
	operations: SharedTreeOperationGenerator<TConfig>,
	length: number,
	config: TConfig,
): IterableIterator<SharedTreeHistory> {
	assert(
		Number.isInteger(length) && length >= 0,
		"History length must be a nonnegative integer",
	);
	let generatedHistory = false;

	function* visit(
		state: TreeCheckout,
		history: SharedTreeHistory,
	): IterableIterator<SharedTreeHistory> {
		if (history.length === length) {
			generatedHistory = true;
			yield history;
			return;
		}
		for (const candidate of generateSharedTreeChanges(
			state,
			operations(state, history.length, config),
		)) {
			yield* visit(candidate.checkout, [
				...history,
				{ ...candidate.change, description: candidate.description },
			]);
		}
	}

	yield* visit(parent, []);
	assert(generatedHistory, `No histories generated with the requested length of ${length}`);
}
