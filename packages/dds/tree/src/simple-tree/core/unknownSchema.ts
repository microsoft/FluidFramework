/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { Unenforced } from "../api/index.js";

import type {
	AllowedTypes,
	ImplicitAllowedTypes,
	AllowedTypesFullFromMixed,
	AnnotatedAllowedType,
	AnnotatedAllowedTypes,
} from "./allowedTypes.js";
import type { LazyItem } from "./flexList.js";
import type { TreeNodeSchema } from "./treeNodeSchema.js";

/**
 * The marker exposed by {@link SchemaStaticsAlpha.unknown}.
 *
 * @remarks
 * Include this symbol in an allowed-types list to tolerate types absent from the view schema.
 * It contributes no insertable values and is omitted from stored schema.
 * {@link (TreeAlpha:interface).schema} returns the same symbol for nodes whose schemas are not declared by the view.
 *
 * @alpha
 */
export const unknownSchema: unique symbol = Symbol("fluid.tree.unknown");

/**
 * The type of {@link SchemaStaticsAlpha.unknown}.
 * @alpha
 */
export type UnknownSchema = typeof unknownSchema;

/**
 * An alpha allowed-types list, including the view-only unknown-type marker.
 * @system @alpha
 */
export type AllowedTypesAlpha = readonly (LazyItem<TreeNodeSchema> | UnknownSchema)[];

/**
 * Allowed types accepted by alpha field and collection factories.
 * @system @alpha
 */
export type ImplicitAllowedTypesAlpha = AllowedTypesAlpha | TreeNodeSchema;

/**
 * Concrete allowed types after removing the unknown-type marker.
 *
 * @remarks
 * A marker widens the numeric read index while known tuple entries retain their insertion types.
 * The runtime list contains only concrete schemas and carries the view-only tolerance policy separately.
 *
 * @typeParam T - The alpha allowed-types input.
 * @typeParam TRecursive - Skip whole-schema assignability checks for recursive declarations.
 * @system @alpha
 */
export type AllowedTypesWithUnknown<
	T extends Unenforced<ImplicitAllowedTypesAlpha>,
	TRecursive extends boolean = false,
> = TRecursive extends true
	? T extends readonly unknown[]
		? UnknownSchema extends T[number]
			? {
					readonly [K in `${number}` & keyof T as T[K] extends UnknownSchema
						? never
						: K]: T[K];
				} & AllowedTypes
			: T
		: T
	: T extends ImplicitAllowedTypes
		? T
		: AllowedTypesWithUnknown<T, true>;

/**
 * Normalized annotated allowed types, including an optional unknown-type policy.
 * @typeParam T - The annotated or unannotated entries, optionally including the marker.
 * @system @alpha
 */
export type AllowedTypesFullFromMixedAlpha<
	T extends readonly (AnnotatedAllowedType | LazyItem<TreeNodeSchema> | UnknownSchema)[],
> = T extends readonly (AnnotatedAllowedType | LazyItem<TreeNodeSchema>)[]
	? AllowedTypesFullFromMixed<T>
	: AllowedTypesWithUnknown<{
			readonly [K in keyof T]: T[K] extends AnnotatedAllowedType<infer S> ? S : T[K];
		}> &
			AnnotatedAllowedTypes;
