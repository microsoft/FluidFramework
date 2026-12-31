/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { GraphCommit } from "../../../core/index.js";
import type { SharedTreeChange } from "../../../shared-tree/index.js";

import type { SharedTreeOperationGenerator } from "./historyGeneration.js";

/**
 * Generates reverts to all available older revisions.
 * @param maxSuccessiveRevertTo - Maximum number of consecutive reverts added by this wrapper.
 * Must be a positive integer. Default is 1.
 * @remarks
 * Revert-to operations are yielded from newest to oldest target.
 * Targets have no age limit, but must be retained and supported by the checkout's history API.
 * The current head is excluded because reverting to it does not commit a change.
 */
export function revertToGenerator<TConfig>(
	maxSuccessiveRevertTo: number = 1,
): SharedTreeOperationGenerator<TConfig> {
	assert(
		Number.isInteger(maxSuccessiveRevertTo) && maxSuccessiveRevertTo > 0,
		"Maximum successive revertTo count must be a positive integer",
	);
	const successiveReverts = new WeakMap<GraphCommit<SharedTreeChange>, number>();

	return function* (state) {
		if ((successiveReverts.get(state.mainBranch.getHead()) ?? 0) >= maxSuccessiveRevertTo) {
			return;
		}
		for (
			let target = state.branchHistory.getHead()?.getParent();
			target !== undefined;
			target = target.getParent()
		) {
			if (target.revertTo === undefined) {
				continue;
			}
			const revision = target.revision;
			yield {
				description: { type: "revertTo", revision },
				apply: (child) => {
					const count = successiveReverts.get(child.mainBranch.getHead()) ?? 0;
					child.revertTo(revision);
					successiveReverts.set(child.mainBranch.getHead(), count + 1);
				},
			};
		}
	};
}
