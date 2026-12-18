/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { ForestTypeOptimized, Tree, type TreeCheckout } from "../../../shared-tree/index.js";
import {
	TreeViewConfiguration,
	toInitialSchema,
	type ValidateRecursiveSchema,
	SchemaFactoryAlpha,
} from "../../../simple-tree/index.js";
import {
	checkoutWithContent,
	fieldCursorFromInsertable,
	testIdCompressor,
} from "../../utils.js";

export type NodSequenceFieldKey = "l" | "r";
export type NodFieldKey = NodSequenceFieldKey | "opt";

const sf = new SchemaFactoryAlpha("axioms");
export class Nod extends sf.objectRecursive("Nod", {
	/** Unique identifier for the node. Not intended to be edited. */
	id: sf.required(sf.string),
	l: sf.requiredRecursive([() => NodArray]),
	r: sf.requiredRecursive([() => NodArray]),
	opt: sf.optionalRecursive([() => Nod]),
	/**
	 * A meaningless value whose sole purpose is to offer an easy avenue for generated edits to make changes to required fields.
	 */
	number: sf.required(sf.number),
	/**
	 * This field is intended have its schema changed by generated edits.
	 */
	evolving: sf.optional(sf.types([sf.string, sf.staged(sf.number), sf.staged(sf.boolean)])),
}) {}
{
	type _check = ValidateRecursiveSchema<typeof Nod>;
}
export class NodArray extends sf.arrayRecursive("NodArray", [() => Nod]) {}
{
	type _check = ValidateRecursiveSchema<typeof NodArray>;
}

export function nod(id: string, l?: Nod[], r?: Nod[]): Nod {
	return new Nod({ id, number: 1, l: new NodArray(l), r: new NodArray(r) });
}
export const nodViewConfiguration = new TreeViewConfiguration({ schema: Nod });

/**
 * Create a JSON object root containing two arrays and an initially absent optional property.
 * The caller owns the checkout.
 */
export function createNodCheckout(
	initialTreeGenerator: () => Nod = makeInitialTree,
): TreeCheckout {
	return checkoutWithContent(
		{
			schema: toInitialSchema(Nod),
			initialTree: fieldCursorFromInsertable(Nod, initialTreeGenerator()),
		},
		{ forestType: ForestTypeOptimized, idCompressor: testIdCompressor },
	);
}

export function makeInitialTree(): Nod {
	return nod(
		"root",
		[nod("L1"), nod("L2", [nod("LL")], [])],
		[nod("R1"), nod("R2", [], [nod("RR")])],
	);
}

export interface FieldLocation {
	readonly parent: string;
	readonly field: NodFieldKey;
	readonly index: number;
}

export function getAllNods(node: Nod, allNods: Map<string, Nod>): void {
	allNods.set(node.id, node);
	for (const child of node.l) {
		getAllNods(child, allNods);
	}
	if (node.opt !== undefined) {
		getAllNods(node.opt, allNods);
	}
	for (const child of node.r) {
		getAllNods(child, allNods);
	}
}

export function nodeLocation(node: Nod): FieldLocation {
	const parent = Tree.parent(node);
	if (Tree.is(parent, NodArray)) {
		const parentNod = Tree.parent(parent);
		assert(Tree.is(parentNod, Nod), "NodArray must be under a Nod");
		const field = parentNod.l === parent ? "l" : "r";
		const index = parent.indexOf(node);
		return { parent: parentNod.id ?? node.id, field, index };
	} else {
		assert(Tree.is(parent, Nod), "Optional Nod must be under a Nod");
		return { parent: parent.id ?? node.id, field: "opt", index: 0 };
	}
}
