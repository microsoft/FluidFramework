/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { FieldKey } from "../core/index.js";

import { NodeKind, type TreeNodeSchema } from "./core/index.js";
import type { TreeSchema } from "./treeSchema.js";

/**
 * Identifies an allowed-type location in a view schema.
 * @internal
 */
export interface UnknownTypeLocation {
	/**
	 * The node schema containing the field.
	 * Undefined for the document root.
	 */
	readonly parentSchema: TreeNodeSchema | undefined;

	/**
	 * The stored field key.
	 * Undefined for the document root and for map or record fields.
	 */
	readonly fieldKey: FieldKey | undefined;
}

/**
 * View-only policy for tolerating stored node types that are absent from the view schema.
 * @internal
 */
export interface UnknownTypePolicy {
	allowsUnknownTypes(location: UnknownTypeLocation): boolean;
}

const unknownTypePolicies = new WeakMap<TreeSchema, UnknownTypePolicy>();

/**
 * Sets the internal unknown-type policy for a view schema.
 * @remarks
 * This is an API-agnostic test and prototyping hook.
 * The policy is view-only and is not included in stored-schema generation.
 * @internal
 */
export function setUnknownTypePolicy(viewSchema: TreeSchema, policy: UnknownTypePolicy): void {
	unknownTypePolicies.set(viewSchema, policy);
}

/**
 * Gets the internal unknown-type policy for a view schema.
 * @internal
 */
export function getUnknownTypePolicy(viewSchema: TreeSchema): UnknownTypePolicy | undefined {
	return unknownTypePolicies.get(viewSchema);
}

/**
 * Normalizes a field location for unknown-type policy evaluation.
 * @internal
 */
export function normalizeUnknownTypeLocation(
	parentSchema: TreeNodeSchema | undefined,
	fieldKey: FieldKey | undefined,
): UnknownTypeLocation {
	if (parentSchema?.kind === NodeKind.Map || parentSchema?.kind === NodeKind.Record) {
		return { parentSchema, fieldKey: undefined };
	}
	return { parentSchema, fieldKey };
}
