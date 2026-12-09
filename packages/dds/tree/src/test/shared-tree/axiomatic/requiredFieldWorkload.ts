/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { TreeCheckout } from "../../../shared-tree/index.js";

import type { SharedTreeTestOperation } from "./changeGeneration.js";
import { getAllNods, type Nod, nodViewConfiguration } from "./nodTree.js";

/**
 * Serializable edit to a Nod's required numeric field.
 */
export interface NumberEditDescriptor {
	readonly node: string;
	readonly oldValue: number;
	readonly newValue: number;
}

/**
 * Enumerate increment of each Nod's `number` field in a stable order.
 */
function* numberEditsFromCheckout(
	checkout: TreeCheckout,
): IterableIterator<NumberEditDescriptor> {
	const view = checkout.viewWithInternal(nodViewConfiguration, false);
	try {
		const allNods = new Map<string, Nod>();
		getAllNods(view.root, allNods);
		for (const [id, node] of allNods) {
			yield { node: id, oldValue: node.number, newValue: node.number + 1 };
		}
	} finally {
		view.dispose();
	}
}

/**
 * Applies a number edit descriptor.
 */
function applyEdit(checkout: TreeCheckout, operation: NumberEditDescriptor): void {
	const view = checkout.viewWithInternal(nodViewConfiguration, false);
	try {
		const allNods = new Map<string, Nod>();
		getAllNods(view.root, allNods);
		const node = allNods.get(operation.node);
		assert(node !== undefined, "Edited node not found");
		node.number = operation.newValue;
	} finally {
		view.dispose();
	}
}

/**
 * Generate edits on Nod.number fields.
 */
export function* numberEditGenerator(
	checkout: TreeCheckout,
): IterableIterator<SharedTreeTestOperation> {
	for (const operation of numberEditsFromCheckout(checkout)) {
		yield {
			description: JSON.stringify(operation),
			apply: (child) => applyEdit(child, operation),
		};
	}
}
