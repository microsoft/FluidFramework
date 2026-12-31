/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { Tree, type TreeCheckout } from "../../../shared-tree/index.js";

import type { SharedTreeTestOperation } from "./changeGeneration.js";
import {
	getAllNods,
	Nod,
	NodArray,
	nodeLocation,
	nodViewConfiguration,
	type FieldLocation,
	type NodSequenceFieldKey,
} from "./nodTree.js";

/**
 * Serializable move and remove edit descriptor.
 */
export interface MoveAndRemoveEditDescriptor {
	readonly node: string;
	readonly src: FieldLocation;
	readonly dst: FieldLocation;
}

/**
 * Enumerate valid candidates in a stable order from the checkout's current forest.
 */
export function* moveAndRemoveEditsFromCheckout(
	checkout: TreeCheckout,
	depth: number,
): IterableIterator<MoveAndRemoveEditDescriptor> {
	const view = checkout.viewWithInternal(nodViewConfiguration, false);
	try {
		const allNods = new Map<string, Nod>();
		const ancestors = new Set<Nod>();
		getAllNods(view.root, allNods);
		yield* editsFromNod(view.root, allNods, ancestors);
	} finally {
		view.dispose();
	}
}

function* editsFromNod(
	node: Nod,
	allNods: Map<string, Nod>,
	ancestors: Set<Nod>,
): IterableIterator<MoveAndRemoveEditDescriptor> {
	ancestors.add(node);
	yield* descriptorsFromNodField(node, "l", allNods, ancestors);
	yield* descriptorsFromNodField(node, "r", allNods, ancestors);
	ancestors.delete(node);
}

function* descriptorsFromNodField(
	parent: Nod,
	fieldKey: NodSequenceFieldKey,
	allNods: Map<string, Nod>,
	ancestors: Set<Nod>,
): IterableIterator<MoveAndRemoveEditDescriptor> {
	const childCount = parent[fieldKey].length;
	if (childCount === 0) {
		// Do not move nodes into empty arrays
		return;
	}
	for (const [id, node] of allNods.entries()) {
		if (!ancestors.has(node)) {
			const src = nodeLocation(node);
			if (src.parent === parent.id && src.field === fieldKey) {
				// Do not move nodes within the same field of the same parent
				continue;
			}
			yield {
				node: id,
				src,
				dst: { parent: parent.id, field: fieldKey, index: 0 },
			};
			yield {
				node: id,
				src,
				dst: { parent: parent.id, field: fieldKey, index: childCount },
			};
		}
	}
}

/**
 * Apply a descriptor through simple-tree nodes resolved from the target checkout.
 */
function applyEdit(checkout: TreeCheckout, operation: MoveAndRemoveEditDescriptor): void {
	const view = checkout.viewWithInternal(nodViewConfiguration, false);
	try {
		const allNods = new Map<string, Nod>();
		getAllNods(view.root, allNods);
		const moved = allNods.get(operation.node);
		const srcParent = allNods.get(operation.src.parent);
		const dstParent = allNods.get(operation.dst.parent);
		assert(moved !== undefined, "Moved node not found");
		assert(srcParent !== undefined, "Source parent not found");
		assert(dstParent !== undefined, "Destination parent not found");
		const srcField = srcParent[operation.src.field];
		const dstField = dstParent[operation.dst.field];
		assert(Tree.is(srcField, NodArray), "Source field must be a NodArray");
		assert(Tree.is(dstField, NodArray), "Destination field must be a NodArray");
		view.runTransaction(() => {
			dstField.moveToIndex(operation.dst.index, operation.src.index, srcField);
			dstField.removeAt(Tree.key(moved) as number);
		});
	} finally {
		view.dispose();
	}
}

/**
 * Convert serializable descriptors to callbacks for the existing change-capture helper.
 * Descriptions are JSON so a retained history also records its operation intentions.
 */
export function* moveAndRemoveEditGenerator(
	checkout: TreeCheckout,
	depth: number,
): IterableIterator<SharedTreeTestOperation> {
	for (const operation of moveAndRemoveEditsFromCheckout(checkout, depth)) {
		yield {
			description: { ...operation, src: { ...operation.src }, dst: { ...operation.dst } },
			apply: (child) => applyEdit(child, operation),
		};
	}
}
