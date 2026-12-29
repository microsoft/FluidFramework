/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { isReadonlyArray } from "../../util/index.js";
import {
	AnnotatedAllowedTypesInternal,
	unknownSchema,
	type AllowedTypesAlpha,
	type AllowedTypesWithUnknown,
	type ImplicitAllowedTypesAlpha,
	type ImplicitAllowedTypes,
	type AnnotatedAllowedType,
	type LazyItem,
	type TreeNodeSchema,
	type UnknownSchema,
	type AllowedTypesMetadata,
	type AllowedTypesFullFromMixedAlpha,
	type AllowedTypesFullFromMixed,
	type AnnotatedAllowedTypes,
} from "../core/index.js";

import type { Unenforced, UnannotateAllowedTypesListUnsafe } from "./typesUnsafe.js";

/**
 * Removes the alpha marker from schema lists while retaining its view-only policy.
 */
export function normalizeUnknownAllowedTypes<const T extends ImplicitAllowedTypes>(
	types: T,
): T;
export function normalizeUnknownAllowedTypes<
	const T extends Unenforced<ImplicitAllowedTypesAlpha>,
	TRecursive extends boolean = false,
>(types: T): AllowedTypesWithUnknown<T, NoInfer<TRecursive>>;
export function normalizeUnknownAllowedTypes(types: unknown): unknown {
	return isReadonlyArray(types) && types.includes(unknownSchema)
		? AnnotatedAllowedTypesInternal.createUnannotated(types as AllowedTypesAlpha)
		: types;
}

/**
 * Normalizes annotated alpha lists without losing staged upgrades or list metadata.
 */
export function normalizeUnknownAnnotatedAllowedTypes<
	const T extends readonly (AnnotatedAllowedType | LazyItem<TreeNodeSchema>)[],
>(types: T, metadata?: AllowedTypesMetadata): AllowedTypesFullFromMixed<T>;
export function normalizeUnknownAnnotatedAllowedTypes<
	const T extends readonly (AnnotatedAllowedType | LazyItem<TreeNodeSchema> | UnknownSchema)[],
>(types: T, metadata?: AllowedTypesMetadata): AllowedTypesFullFromMixedAlpha<T>;
export function normalizeUnknownAnnotatedAllowedTypes<
	const T extends readonly Unenforced<
		AnnotatedAllowedType | LazyItem<TreeNodeSchema> | UnknownSchema
	>[],
>(
	types: T,
	metadata?: AllowedTypesMetadata,
): AllowedTypesWithUnknown<UnannotateAllowedTypesListUnsafe<T>, true> & AnnotatedAllowedTypes;
export function normalizeUnknownAnnotatedAllowedTypes(
	types: readonly unknown[],
	metadata: AllowedTypesMetadata = {},
): unknown {
	const concrete = types.filter(
		(type): type is AnnotatedAllowedType | LazyItem<TreeNodeSchema> => type !== unknownSchema,
	);
	return AnnotatedAllowedTypesInternal.createMixed(
		concrete,
		metadata,
		types.includes(unknownSchema),
	);
}
