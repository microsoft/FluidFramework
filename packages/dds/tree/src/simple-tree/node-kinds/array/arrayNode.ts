/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	FluidIterableIterator,
	FluidReadonlyArray,
} from "@fluidframework/core-interfaces";
import { Lazy, oob, fail, assert, clamp } from "@fluidframework/core-utils/internal";
import { UsageError } from "@fluidframework/telemetry-utils/internal";

import { EmptyKey, ObjectNodeStoredSchema, type DeltaMark } from "../../../core/index.js";
import type {
	FlexibleFieldContent,
	FlexTreeNode,
	FlexTreeSequenceField,
} from "../../../feature-libraries/index.js";
import { FieldKinds, isTreeValue } from "../../../feature-libraries/index.js";
import {
	brand,
	validateIndex,
	validateIndexRange,
	type JsonCompatibleReadOnlyObject,
} from "../../../util/index.js";
import type { CollectionSchemaOptionsAlpha, System_Unsafe } from "../../api/index.js";
import {
	kernelSlot,
	CompatibilityLevel,
	type WithType,
	schemaIdentifierBrand,
	NodeKind,
	type TreeNode,
	type InternalTreeNode,
	type TreeNodeSchema,
	typeSchemaSymbol,
	getSimpleNodeSchemaFromInnerNode,
	getInnerNode,
	getInnerNodeFromTarget,
	type TreeNodeSchemaClass,
	getKernel,
	type UnhydratedFlexTreeNode,
	UnhydratedSequenceField,
	getOrCreateNodeFromInnerUnboxedNode,
	normalizeAllowedTypes,
	type ImplicitAllowedTypes,
	type InsertableTreeNodeFromImplicitAllowedTypes,
	type NodeSchemaMetadata,
	type TreeLeafValue,
	type TreeNodeFromImplicitAllowedTypes,
	TreeNodeValid,
	type MostDerivedData,
	type TreeNodeSchemaInitializedData,
	type TreeNodeSchemaCorePrivate,
	privateDataSymbol,
	createTreeNodeSchemaPrivateData,
	type FlexContent,
	type TreeNodeSchemaPrivateData,
	AnnotatedAllowedTypesInternal,
} from "../../core/index.js";
import {
	getTreeNodeSchemaInitializedData,
	getUnhydratedContext,
} from "../../createContext.js";
import { nullSchema } from "../../leafNodeSchema.js";
import { prepareArrayContentForInsertion } from "../../prepareForInsertion.js";
import type { SchemaType, SimpleAllowedTypeAttributes } from "../../simpleSchema.js";
import {
	type FactoryContent,
	type InsertableContent,
	unhydratedFlexTreeFromInsertable,
	unhydratedFlexTreeFromInsertableNode,
} from "../../unhydratedFlexTreeFromInsertable.js";

import type {
	ArrayNodeCustomizableSchema,
	ArrayNodePojoEmulationSchema,
	ArrayNodeSchema,
} from "./arrayNodeTypes.js";

/**
 * A covariant base type for {@link (TreeArrayNode:interface)}.
 *
 * This provides the readonly subset of TreeArrayNode functionality, and is used as the source interface for moves since that needs to be covariant.
 * @privateRemarks
 * Ideally this would just include `TreeNode, WithType<string, NodeKind.Array>` in the extends list but https://github.com/microsoft/TypeScript/issues/16936 prevents that from compiling.
 * As a workaround around for this TypeScript limitation, the conflicting type intersection is wrapped in `Awaited` (which has no effect on the type in this case) which allows it to compile.
 * @system @sealed @public
 */
export interface ReadonlyArrayNode<out T = TreeNode | TreeLeafValue>
	extends FluidReadonlyArray<T>,
		Awaited<TreeNode & WithType<string, NodeKind.Array>> {}

/**
 * A {@link TreeNode} which implements 'readonly T[]' and the array mutation APIs.
 *
 * @typeParam TAllowedTypes - Schema for types which are allowed as members of this array.
 * @typeParam T - Use Default: Do not specify. Type of values to read from the array.
 * @typeParam TNew - Use Default: Do not specify. Type of values to write into the array.
 * @typeParam TMoveFrom - Use Default: Do not specify. Type of node from which children can be moved into this array.
 *
 * @see {@link TreeArrayNodeAlpha} for additional alpha APIs
 * @see {@link (asAlpha:5)} to access alpha APIs on this node
 *
 * @sealed @public
 */
export interface TreeArrayNode<
	TAllowedTypes extends System_Unsafe.ImplicitAllowedTypesUnsafe = ImplicitAllowedTypes,
	out T = [TAllowedTypes] extends [ImplicitAllowedTypes]
		? TreeNodeFromImplicitAllowedTypes<TAllowedTypes>
		: TreeNodeFromImplicitAllowedTypes<ImplicitAllowedTypes>,
	in TNew = [TAllowedTypes] extends [ImplicitAllowedTypes]
		? InsertableTreeNodeFromImplicitAllowedTypes<TAllowedTypes>
		: InsertableTreeNodeFromImplicitAllowedTypes<ImplicitAllowedTypes>,
	in TMoveFrom = ReadonlyArrayNode,
> extends ReadonlyArrayNode<T> {
	/**
	 * Inserts new item(s) at a specified location.
	 *
	 * @remarks
	 * All items inserted by a single call to this method are inserted consecutively.
	 * The order of the inserted items relative to other concurrently inserted items at the same location is only partially specified:
	 * Concurrently inserting `[A, B]` and `[X, Y]` at the same location may yield
	 * either `[A, B, X, Y]` or `[X, Y, A, B]`, regardless of the order in which those edits are sequenced.
	 * No other interleavings are possible. (e.g. `[A, X, B, Y]` is not possible.)
	 *
	 * @param index - The index at which to insert `value`.
	 * @param value - The content to insert.
	 * @throws Throws if `index` is not in the range [0, `array.length`).
	 */
	insertAt(index: number, ...value: readonly (TNew | IterableTreeArrayContent<TNew>)[]): void;

	/**
	 * Inserts new item(s) at the start of the array.
	 * @remarks
	 * Equivalent to `insertAt(0, ...value)`:
	 * see {@link (TreeArrayNode:interface).insertAt} for details, including merge semantics with concurrent edits.
	 * @param value - The content to insert.
	 */
	insertAtStart(...value: readonly (TNew | IterableTreeArrayContent<TNew>)[]): void;

	/**
	 * Inserts new item(s) at the end of the array.
	 * @remarks
	 * Equivalent to `insertAt(array.length, ...value)`:
	 * see {@link (TreeArrayNode:interface).insertAt} for details, including merge semantics with concurrent edits.
	 * @param value - The content to insert.
	 */
	insertAtEnd(...value: readonly (TNew | IterableTreeArrayContent<TNew>)[]): void;

	/**
	 * Inserts new item(s) at the end of the array.
	 *
	 * @remarks
	 * Unlike `Array.prototype.push`, this method does not return the new length of the array.
	 *
	 * Equivalent to `insertAt(array.length, ...value)`:
	 * see {@link (TreeArrayNode:interface).insertAt} for details, including merge semantics with concurrent edits.
	 *
	 * @param value - The content to insert.
	 */
	push(...value: readonly (TNew | IterableTreeArrayContent<TNew>)[]): void;

	/**
	 * Removes the item at the specified location.
	 * @param index - The index at which to remove the item.
	 * @throws Throws if `index` is not in the range [0, `array.length`).
	 * @remarks
	 * The item to remove is determined when this method is called, not when the resulting edit is sequenced.
	 * This means that, once the edit is sequenced, the item being removed may no longer be at `index`,
	 * and may in fact no longer be in this array at all (for example, if a concurrent edit moved it to another array).
	 * This operation removes that item from wherever it then resides.
	 */
	removeAt(index: number): void;

	/**
	 * Removes all items between the specified indices.
	 * @param start - The starting index of the range to remove (inclusive). Defaults to the start of the array.
	 * @param end - The ending index of the range to remove (exclusive). Defaults to `array.length`.
	 * @throws Throws if `start` is not in the range [0, `array.length`].
	 * @throws Throws if `end` is less than `start`.
	 * If `end` is not supplied or is greater than the length of the array, all items after `start` are removed.
	 *
	 * @remarks
	 * The default values for start and end are computed when this is called,
	 * and thus the behavior is the same as providing them explicitly, even with respect to merge resolution with concurrent edits.
	 * For example, two concurrent transactions both emptying the array with `node.removeRange()` then inserting an item,
	 * will merge to result in the array having both inserted items.
	 */
	removeRange(start?: number, end?: number): void;

	/**
	 * Moves the specified item to the start of the array.
	 * @param sourceIndex - The index of the item to move.
	 * @throws Throws if `sourceIndex` is not in the range [0, `array.length`).
	 */
	moveToStart(sourceIndex: number): void;

	/**
	 * Moves the specified item to the start of the array.
	 * @param sourceIndex - The index of the item to move.
	 * @param source - The source array to move the item out of.
	 * @throws Throws if `sourceIndex` is not in the range [0, `array.length`).
	 */
	moveToStart(sourceIndex: number, source: TMoveFrom): void;

	/**
	 * Moves the specified item to the end of the array.
	 * @param sourceIndex - The index of the item to move.
	 * @throws Throws if `sourceIndex` is not in the range [0, `array.length`).
	 */
	moveToEnd(sourceIndex: number): void;

	/**
	 * Moves the specified item to the end of the array.
	 * @param sourceIndex - The index of the item to move.
	 * @param source - The source array to move the item out of.
	 * @throws Throws if `sourceIndex` is not in the range [0, `array.length`).
	 */
	moveToEnd(sourceIndex: number, source: TMoveFrom): void;

	/**
	 * Moves the specified item to the desired location in the array.
	 *
	 * WARNING - This API is easily misused.
	 * Please read the documentation for the `destinationGap` parameter carefully.
	 *
	 * @param destinationGap - The location *between* existing items that the moved item should be moved to.
	 *
	 * WARNING - `destinationGap` describes a location between existing items *prior to applying the move operation*.
	 *
	 * For example, if the array contains items `[A, B, C]` before the move, the `destinationGap` must be one of the following:
	 *
	 * - `0` (between the start of the array and `A`'s original position)
	 *
	 * - `1` (between `A`'s original position and `B`'s original position)
	 *
	 * - `2` (between `B`'s original position and `C`'s original position)
	 *
	 * - `3` (between `C`'s original position and the end of the array)
	 *
	 * So moving `A` between `B` and `C` would require `destinationGap` to be `2`.
	 *
	 * This interpretation of `destinationGap` makes it easy to specify the desired destination relative to a sibling item that is not being moved,
	 * or relative to the start or end of the array:
	 *
	 * - Move to the start of the array: `array.moveToIndex(0, ...)` (see also `moveToStart`)
	 *
	 * - Move to before some item X: `array.moveToIndex(indexOfX, ...)`
	 *
	 * - Move to after some item X: `array.moveToIndex(indexOfX + 1`, ...)
	 *
	 * - Move to the end of the array: `array.moveToIndex(array.length, ...)` (see also `moveToEnd`)
	 *
	 * This interpretation of `destinationGap` does however make it less obvious how to move an item relative to its current position:
	 *
	 * - Move item B before its predecessor: `array.moveToIndex(indexOfB - 1, ...)`
	 *
	 * - Move item B after its successor: `array.moveToIndex(indexOfB + 2, ...)`
	 *
	 * Notice the asymmetry between `-1` and `+2` in the above examples.
	 * In such scenarios, it can often be easier to approach such edits by swapping adjacent items:
	 * If items A and B are adjacent, such that A precedes B,
	 * then they can be swapped with `array.moveToIndex(indexOfA, indexOfB)`.
	 *
	 * @param sourceIndex - The index of the item to move.
	 * @throws Throws if any of the input indices are not in the range [0, `array.length`).
	 */
	moveToIndex(destinationGap: number, sourceIndex: number): void;

	/**
	 * Moves the specified item to the desired location in the array.
	 *
	 * WARNING - This API is easily misused.
	 * Please read the documentation for the `destinationGap` parameter carefully.
	 *
	 * @param destinationGap - The location *between* existing items that the moved item should be moved to.
	 *
	 * WARNING - `destinationGap` describes a location between existing items *prior to applying the move operation*.
	 *
	 * For example, if the array contains items `[A, B, C]` before the move, the `destinationGap` must be one of the following:
	 *
	 * - `0` (between the start of the array and `A`'s original position)
	 *
	 * - `1` (between `A`'s original position and `B`'s original position)
	 *
	 * - `2` (between `B`'s original position and `C`'s original position)
	 *
	 * - `3` (between `C`'s original position and the end of the array)
	 *
	 * So moving `A` between `B` and `C` would require `destinationGap` to be `2`.
	 *
	 * This interpretation of `destinationGap` makes it easy to specify the desired destination relative to a sibling item that is not being moved,
	 * or relative to the start or end of the array:
	 *
	 * - Move to the start of the array: `array.moveToIndex(0, ...)` (see also `moveToStart`)
	 *
	 * - Move to before some item X: `array.moveToIndex(indexOfX, ...)`
	 *
	 * - Move to after some item X: `array.moveToIndex(indexOfX + 1`, ...)
	 *
	 * - Move to the end of the array: `array.moveToIndex(array.length, ...)` (see also `moveToEnd`)
	 *
	 * This interpretation of `destinationGap` does however make it less obvious how to move an item relative to its current position:
	 *
	 * - Move item B before its predecessor: `array.moveToIndex(indexOfB - 1, ...)`
	 *
	 * - Move item B after its successor: `array.moveToIndex(indexOfB + 2, ...)`
	 *
	 * Notice the asymmetry between `-1` and `+2` in the above examples.
	 * In such scenarios, it can often be easier to approach such edits by swapping adjacent items:
	 * If items A and B are adjacent, such that A precedes B,
	 * then they can be swapped with `array.moveToIndex(indexOfA, indexOfB)`.
	 *
	 * @param sourceIndex - The index of the item to move.
	 * @param source - The source array to move the item out of.
	 * @throws Throws if any of the source index is not in the range [0, `array.length`),
	 * or if the index is not in the range [0, `array.length`].
	 */
	moveToIndex(destinationGap: number, sourceIndex: number, source: TMoveFrom): void;

	/**
	 * Moves the specified items to the start of the array.
	 * @param sourceStart - The starting index of the range to move (inclusive).
	 * @param sourceEnd - The ending index of the range to move (exclusive)
	 * @throws Throws if either of the input indices are not in the range [0, `array.length`) or if `sourceStart` is greater than `sourceEnd`.
	 * if any of the input indices are not in the range [0, `array.length`], or if `sourceStart` is greater than `sourceEnd`.
	 */
	moveRangeToStart(sourceStart: number, sourceEnd: number): void;

	/**
	 * Moves the specified items to the start of the array.
	 * @param sourceStart - The starting index of the range to move (inclusive).
	 * @param sourceEnd - The ending index of the range to move (exclusive)
	 * @param source - The source array to move items out of.
	 * @throws Throws if the types of any of the items being moved are not allowed in the destination array,
	 * if either of the input indices are not in the range [0, `array.length`) or if `sourceStart` is greater than `sourceEnd`.
	 * if any of the input indices are not in the range [0, `array.length`], or if `sourceStart` is greater than `sourceEnd`.
	 */
	moveRangeToStart(sourceStart: number, sourceEnd: number, source: TMoveFrom): void;

	/**
	 * Moves the specified items to the end of the array.
	 * @param sourceStart - The starting index of the range to move (inclusive).
	 * @param sourceEnd - The ending index of the range to move (exclusive)
	 * @throws Throws if either of the input indices are not in the range [0, `array.length`) or if `sourceStart` is greater than `sourceEnd`.
	 * if any of the input indices are not in the range [0, `array.length`], or if `sourceStart` is greater than `sourceEnd`.
	 */
	moveRangeToEnd(sourceStart: number, sourceEnd: number): void;

	/**
	 * Moves the specified items to the end of the array.
	 * @param sourceStart - The starting index of the range to move (inclusive).
	 * @param sourceEnd - The ending index of the range to move (exclusive)
	 * @param source - The source array to move items out of.
	 * @throws Throws if the types of any of the items being moved are not allowed in the destination array,
	 * if either of the input indices are not in the range [0, `array.length`) or if `sourceStart` is greater than `sourceEnd`.
	 * if any of the input indices are not in the range [0, `array.length`], or if `sourceStart` is greater than `sourceEnd`.
	 */
	moveRangeToEnd(sourceStart: number, sourceEnd: number, source: TMoveFrom): void;

	/**
	 * Moves the specified items to the desired location within the array.
	 *
	 * WARNING - This API is easily misused.
	 * Please read the documentation for the `destinationGap` parameter carefully.
	 *
	 * @param destinationGap - The location *between* existing items that the moved item should be moved to.
	 *
	 * WARNING - `destinationGap` describes a location between existing items *prior to applying the move operation*.
	 *
	 * For example, if the array contains items `[A, B, C]` before the move, the `destinationGap` must be one of the following:
	 *
	 * - `0` (between the start of the array and `A`'s original position)
	 *
	 * - `1` (between `A`'s original position and `B`'s original position)
	 *
	 * - `2` (between `B`'s original position and `C`'s original position)
	 *
	 * - `3` (between `C`'s original position and the end of the array)
	 *
	 * So moving `A` between `B` and `C` would require `destinationGap` to be `2`.
	 *
	 * This interpretation of `destinationGap` makes it easy to specify the desired destination relative to a sibling item that is not being moved,
	 * or relative to the start or end of the array:
	 *
	 * - Move to the start of the array: `array.moveToIndex(0, ...)` (see also `moveToStart`)
	 *
	 * - Move to before some item X: `array.moveToIndex(indexOfX, ...)`
	 *
	 * - Move to after some item X: `array.moveToIndex(indexOfX + 1`, ...)
	 *
	 * - Move to the end of the array: `array.moveToIndex(array.length, ...)` (see also `moveToEnd`)
	 *
	 * This interpretation of `destinationGap` does however make it less obvious how to move an item relative to its current position:
	 *
	 * - Move item B before its predecessor: `array.moveToIndex(indexOfB - 1, ...)`
	 *
	 * - Move item B after its successor: `array.moveToIndex(indexOfB + 2, ...)`
	 *
	 * Notice the asymmetry between `-1` and `+2` in the above examples.
	 * In such scenarios, it can often be easier to approach such edits by swapping adjacent items:
	 * If items A and B are adjacent, such that A precedes B,
	 * then they can be swapped with `array.moveToIndex(indexOfA, indexOfB)`.
	 *
	 * @param sourceStart - The starting index of the range to move (inclusive).
	 * @param sourceEnd - The ending index of the range to move (exclusive)
	 * @throws Throws if any of the input indices are not in the range [0, `array.length`) or if `sourceStart` is greater than `sourceEnd`.
	 * if any of the input indices are not in the range [0, `array.length`], or if `sourceStart` is greater than `sourceEnd`.
	 */
	moveRangeToIndex(destinationGap: number, sourceStart: number, sourceEnd: number): void;

	/**
	 * Moves the specified items to the desired location within the array.
	 *
	 * WARNING - This API is easily misused.
	 * Please read the documentation for the `destinationGap` parameter carefully.
	 *
	 * @param destinationGap - The location *between* existing items that the moved item should be moved to.
	 *
	 * WARNING - `destinationGap` describes a location between existing items *prior to applying the move operation*.
	 *
	 * For example, if the array contains items `[A, B, C]` before the move, the `destinationGap` must be one of the following:
	 *
	 * - `0` (between the start of the array and `A`'s original position)
	 *
	 * - `1` (between `A`'s original position and `B`'s original position)
	 *
	 * - `2` (between `B`'s original position and `C`'s original position)
	 *
	 * - `3` (between `C`'s original position and the end of the array)
	 *
	 * So moving `A` between `B` and `C` would require `destinationGap` to be `2`.
	 *
	 * This interpretation of `destinationGap` makes it easy to specify the desired destination relative to a sibling item that is not being moved,
	 * or relative to the start or end of the array:
	 *
	 * - Move to the start of the array: `array.moveToIndex(0, ...)` (see also `moveToStart`)
	 *
	 * - Move to before some item X: `array.moveToIndex(indexOfX, ...)`
	 *
	 * - Move to after some item X: `array.moveToIndex(indexOfX + 1`, ...)
	 *
	 * - Move to the end of the array: `array.moveToIndex(array.length, ...)` (see also `moveToEnd`)
	 *
	 * This interpretation of `destinationGap` does however make it less obvious how to move an item relative to its current position:
	 *
	 * - Move item B before its predecessor: `array.moveToIndex(indexOfB - 1, ...)`
	 *
	 * - Move item B after its successor: `array.moveToIndex(indexOfB + 2, ...)`
	 *
	 * Notice the asymmetry between `-1` and `+2` in the above examples.
	 * In such scenarios, it can often be easier to approach such edits by swapping adjacent items:
	 * If items A and B are adjacent, such that A precedes B,
	 * then they can be swapped with `array.moveToIndex(indexOfA, indexOfB)`.
	 *
	 * @param sourceStart - The starting index of the range to move (inclusive).
	 * @param sourceEnd - The ending index of the range to move (exclusive)
	 * @param source - The source array to move items out of.
	 * @throws Throws if the types of any of the items being moved are not allowed in the destination array,
	 * if any of the input indices are not in the range [0, `array.length`], or if `sourceStart` is greater than `sourceEnd`.
	 */
	moveRangeToIndex(
		destinationGap: number,
		sourceStart: number,
		sourceEnd: number,
		source: TMoveFrom,
	): void;

	/**
	 * Returns a custom IterableIterator which throws usage errors if concurrent editing and iteration occurs.
	 */
	values(): FluidIterableIterator<T>;
}

/**
 * {@link (TreeArrayNode:interface)} with additional alpha APIs.
 *
 * @see {@link (asAlpha:5)} to access these APIs on an existing {@link (TreeArrayNode:interface)}
 *
 * @alpha @sealed
 */
export interface TreeArrayNodeAlpha<
	TAllowedTypes extends System_Unsafe.ImplicitAllowedTypesUnsafe = ImplicitAllowedTypes,
	out T = [TAllowedTypes] extends [ImplicitAllowedTypes]
		? TreeNodeFromImplicitAllowedTypes<TAllowedTypes>
		: TreeNodeFromImplicitAllowedTypes<ImplicitAllowedTypes>,
	in TNew = [TAllowedTypes] extends [ImplicitAllowedTypes]
		? InsertableTreeNodeFromImplicitAllowedTypes<TAllowedTypes>
		: InsertableTreeNodeFromImplicitAllowedTypes<ImplicitAllowedTypes>,
> extends TreeArrayNode<TAllowedTypes, T, TNew> {
	/**
	 * Returns the item located at the specified index.
	 * @param index - The zero-based index of the item to retrieve.
	 * Negative indices count back from the last item in the array: for `index < 0`, `index + array.length` is used.
	 * @returns The item at the specified index, or `undefined` if the index is out of bounds.
	 */
	at(index: number): T | undefined;

	/**
	 * Returns the last item in the array for which the given type guard returns `true`,
	 * searching from the last item to the first.
	 * @remarks
	 * The array's length is captured when the search begins; items are read live as the search progresses.
	 * If `predicate` edits the array, behavior matches {@link https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/findLast | Array.prototype.findLast}.
	 * @typeParam S - The subtype of `T` asserted by the `predicate` type guard.
	 * @param predicate - Evaluated once per item, starting from the last item and moving towards the first, until it returns `true`.
	 * Receives the item, its index, and the array being searched.
	 * @param thisArg - If provided, used as `this` when invoking `predicate`.
	 * @returns The last item for which `predicate` returns `true` (narrowed to the guarded type), or `undefined` if there is no such item.
	 */
	findLast<S extends T>(
		predicate: (value: T, index: number, array: readonly T[]) => value is S,
		thisArg?: unknown,
	): S | undefined;

	/**
	 * Returns the last item in the array for which the given predicate returns a truthy value,
	 * searching from the last item to the first.
	 * @remarks
	 * The array's length is captured when the search begins; items are read live as the search progresses.
	 * If `predicate` edits the array, behavior matches {@link https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/findLast | Array.prototype.findLast}.
	 * @param predicate - Evaluated once per item, starting from the last item and moving towards the first, until it returns a truthy value.
	 * Receives the item, its index, and the array being searched.
	 * @param thisArg - If provided, used as `this` when invoking `predicate`.
	 * @returns The last item for which `predicate` returns a truthy value, or `undefined` if there is no such item.
	 */
	findLast(
		predicate: (value: T, index: number, array: readonly T[]) => unknown,
		thisArg?: unknown,
	): T | undefined;

	/**
	 * Returns the index of the last item in the array for which the given predicate returns a truthy value,
	 * searching from the last item to the first.
	 * @remarks
	 * The array's length is captured when the search begins; items are read live as the search progresses.
	 * If `predicate` edits the array, behavior matches {@link https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/findLastIndex | Array.prototype.findLastIndex}.
	 * @param predicate - Evaluated once per item, starting from the last item and moving towards the first, until it returns a truthy value.
	 * Receives the item, its index, and the array being searched.
	 * @param thisArg - If provided, used as `this` when invoking `predicate`.
	 * @returns The index of the last item for which `predicate` returns a truthy value, or `-1` if there is no such item.
	 */
	findLastIndex(
		predicate: (value: T, index: number, array: readonly T[]) => unknown,
		thisArg?: unknown,
	): number;

	/**
	 * Removes the last item from the array and returns it.
	 * @returns The removed item, or `undefined` if the array is empty (in which case the array is not modified).
	 * @remarks
	 * Equivalent to `removeAt(array.length - 1)`, additionally returning the removed item:
	 * see {@link (TreeArrayNode:interface).removeAt} for details, including merge semantics with concurrent edits.
	 * In particular, the item removed is the one that is last at the time this method is called,
	 * not the one that is last at the time the resulting edit is sequenced.
	 */
	pop(): T | undefined;

	/**
	 * Removes the first item from the array and returns it.
	 * @returns The removed item, or `undefined` if the array is empty (in which case the array is not modified).
	 * @remarks
	 * Equivalent to `removeAt(0)`, additionally returning the removed item:
	 * see {@link (TreeArrayNode:interface).removeAt} for details, including merge semantics with concurrent edits.
	 * In particular, the item removed is the one that is first at the time this method is called,
	 * not the one that is first at the time the resulting edit is sequenced.
	 */
	shift(): T | undefined;

	/**
	 * Inserts new item(s) at the start of the array.
	 *
	 * @param value - The content to insert.
	 * @remarks
	 * Unlike `Array.prototype.unshift`, this method does not return the new length of the array.
	 *
	 * All items inserted by a single call to this method are inserted consecutively.
	 * The order of the inserted items relative to other concurrently inserted items is fully specified:
	 * Concurrently unshifting `[A, B]` and `[X, Y]` will yield `[A, B, X, Y]` if the edit unshifting `[A, B]`
	 * is sequenced after the edit unshifting `[X, Y]`.
	 */
	unshift(...value: readonly (TNew | IterableTreeArrayContent<TNew>)[]): void;

	/**
	 * Removes existing item(s) and/or adds new item(s).
	 * @param start - The index at which to start changing the array. If negative, it is treated as `array.length + start`.
	 * Must be a positive in bounds index or a negative index such that `array.length + start` is a positive in bounds index.
	 * @param deleteCount - The number of item(s) to remove. If not provided, it defaults to the end of the array.
	 * Must be a non-negative integer no greater than the number of items from `start` to the end of the array.
	 * @param items - The item(s) to insert at `start`.
	 * @returns An array containing the item(s) that were removed.
	 * @remarks
	 * See {@link (TreeArrayNode:interface).insertAt} for the merge semantics of the inserted items.
	 */
	splice(
		start: number,
		deleteCount?: number,
		...items: readonly (TNew | IterableTreeArrayContent<TNew>)[]
	): T[];
}

/**
 * A {@link TreeNode} which implements 'readonly T[]' and the array mutation APIs.
 * @public
 */
export const TreeArrayNode = {
	/**
	 * Wrap an iterable of items to inserted as consecutive items in a array.
	 * @remarks
	 * The object returned by this function can be inserted into a {@link (TreeArrayNode:interface)}.
	 * Its contents will be inserted consecutively in the corresponding location in the array.
	 * @example
	 * ```ts
	 * array.insertAtEnd(TreeArrayNode.spread(iterable))
	 * ```
	 */
	spread: <T>(content: Iterable<T>) => create(content),
} as const;

/**
 * Package internal construction API.
 * Use {@link (TreeArrayNode:variable).spread} to create an instance of this type instead.
 */
let create: <T>(content: Iterable<T>) => IterableTreeArrayContent<T>;

/**
 * Used to insert iterable content into a {@link (TreeArrayNode:interface)}.
 * Use {@link (TreeArrayNode:variable).spread} to create an instance of this type.
 * @sealed @public
 */
export class IterableTreeArrayContent<T> implements Iterable<T> {
	static {
		create = <T2>(content: Iterable<T2>) => new IterableTreeArrayContent(content);
	}

	private constructor(private readonly content: Iterable<T>) {}

	/**
	 * Iterates over content for nodes to insert.
	 */
	public [Symbol.iterator](): Iterator<T> {
		return this.content[Symbol.iterator]();
	}
}

/**
 * Given a array node proxy, returns its underlying LazySequence field.
 */
function getSequenceField(arrayNode: ReadonlyArrayNode): FlexTreeSequenceField {
	return getInnerNode(arrayNode).getBoxed(EmptyKey) as FlexTreeSequenceField;
}

// For compatibility, we are initially implement 'readonly T[]' by applying the Array.prototype methods
// to the array node proxy.  Over time, we should replace these with efficient implementations on LazySequence
// to avoid re-entering the proxy as these methods access 'length' and the indexed properties.
//
// For brevity, the current implementation dynamically builds a property descriptor map from a list of
// Array functions we want to re-expose via the proxy.

const arrayPrototypeKeys = [
	"concat",
	"entries",
	"every",
	"filter",
	"find",
	"findIndex",
	"flat",
	"flatMap",
	"forEach",
	"includes",
	"indexOf",
	"join",
	"keys",
	"lastIndexOf",
	"map",
	"reduce",
	"reduceRight",
	"slice",
	"some",
	"toLocaleString",
	"toString",

	// "copyWithin",
	// "fill",
	// "length",
	// "pop",
	// "push",
	// "reverse",
	// "shift",
	// "sort",
	// "splice",
	// "unshift",
] as const;

/**
 * {@link TreeNodeValid}, but modified to add members from Array.prototype named in {@link arrayPrototypeKeys}.
 * @privateRemarks
 * Since a lot of scratch types and values are involved with creating this,
 * it's generating using an immediately invoked function expression (IIFE).
 * This is a common JavaScript pattern for cases like this to avoid cluttering the scope.
 */
const TreeNodeWithArrayFeatures = (() => {
	/**
	 * {@link TreeNodeValid}, but modified to add members from Array.prototype named in {@link arrayPrototypeKeys}.
	 */
	abstract class TreeNodeWithArrayFeaturesUntyped<
		const T extends ImplicitAllowedTypes,
	> extends TreeNodeValid<Iterable<InsertableTreeNodeFromImplicitAllowedTypes<T>>> {}

	// Modify TreeNodeWithArrayFeaturesUntyped to add the members from Array.prototype
	for (const key of arrayPrototypeKeys) {
		Object.defineProperty(TreeNodeWithArrayFeaturesUntyped.prototype, key, {
			value: Array.prototype[key],
		});
	}

	return TreeNodeWithArrayFeaturesUntyped as unknown as typeof NodeWithArrayFeatures;
})();

/**
 * Type of {@link TreeNodeValid}, but with array members added to the instance type.
 *
 * TypeScript has a rule that `Base constructors must all have the same return type.ts(2510)`.
 * This means that intersecting two types with different constructors to create a type with a more constrained constructor (ex: more specific return type)
 * is not supported.
 *
 * TypeScript also has a limitation that there is no way to replace or remove just the constructor of a type without losing all the private and protected members.
 * See https://github.com/microsoft/TypeScript/issues/35416 for details.
 *
 * TypeScript also does not support explicitly specifying the instance type in a class definition as the constructor return type.
 *
 * Thus to replace the instance type, while preserving the protected static members of TreeNodeValid,
 * the only option seems to be actually declaring a class with all the members explicitly inline.
 *
 * To avoid incurring any bundle size / runtime overhead from this and having to stub out the function bodies,
 * the class uses `declare`.
 * TypeScript does not support `declare` inside scopes, so this is not inside the function scope above.
 *
 * The members of this class were generated using the "implement interface" refactoring.
 * Since that refactoring does not add `public`, the lint to require it is disabled for this section of the file.
 * To update this class delete all members and reapply the "implement interface" refactoring.
 * As these signatures get formatted to be over three times as many lines with prettier (which is not helpful), it is also suppressed.
 */
/* eslint-disable @typescript-eslint/explicit-member-accessibility, @typescript-eslint/no-explicit-any */
// prettier-ignore
// eslint-disable-next-line @typescript-eslint/no-unused-vars
declare abstract class NodeWithArrayFeatures<Input, T>
	extends TreeNodeValid<Input>
	implements Pick<FluidReadonlyArray<T>, (typeof arrayPrototypeKeys)[number]>
{
	concat(...items: ConcatArray<T>[]): T[];
	concat(...items: (T | ConcatArray<T>)[]): T[];
	entries(): FluidIterableIterator<[number, T]>;
	every<S extends T>(
		predicate: (value: T, index: number, array: readonly T[]) => value is S,
		thisArg?: any,
	): this is FluidReadonlyArray<S>;
	every(
		predicate: (value: T, index: number, array: readonly T[]) => unknown,
		thisArg?: any,
	): boolean;
	filter<S extends T>(
		predicate: (value: T, index: number, array: readonly T[]) => value is S,
		thisArg?: any,
	): S[];
	filter(
		predicate: (value: T, index: number, array: readonly T[]) => unknown,
		thisArg?: any,
	): T[];
	find<S extends T>(
		predicate: (value: T, index: number, obj: readonly T[]) => value is S,
		thisArg?: any,
	): S | undefined;
	find(
		predicate: (value: T, index: number, obj: readonly T[]) => unknown,
		thisArg?: any,
	): T | undefined;
	findIndex(
		predicate: (value: T, index: number, obj: readonly T[]) => unknown,
		thisArg?: any,
	): number;
	flat<A, D extends number = 1>(this: A, depth?: D | undefined): FlatArray<A, D>[];
	flatMap<U, This = undefined>(
		callback: (this: This, value: T, index: number, array: T[]) => U | readonly U[],
		thisArg?: This | undefined,
	): U[];
	forEach(
		callbackfn: (value: T, index: number, array: readonly T[]) => void,
		thisArg?: any,
	): void;
	includes(searchElement: T, fromIndex?: number | undefined): boolean;
	indexOf(searchElement: T, fromIndex?: number | undefined): number;
	join(separator?: string | undefined): string;
	keys(): FluidIterableIterator<number>;
	lastIndexOf(searchElement: T, fromIndex?: number | undefined): number;
	map<U>(callbackfn: (value: T, index: number, array: readonly T[]) => U, thisArg?: any): U[];
	reduce(
		callbackfn: (
			previousValue: T,
			currentValue: T,
			currentIndex: number,
			array: readonly T[],
		) => T,
	): T;
	reduce(
		callbackfn: (
			previousValue: T,
			currentValue: T,
			currentIndex: number,
			array: readonly T[],
		) => T,
		initialValue: T,
	): T;
	reduce<U>(
		callbackfn: (
			previousValue: U,
			currentValue: T,
			currentIndex: number,
			array: readonly T[],
		) => U,
		initialValue: U,
	): U;
	reduceRight(
		callbackfn: (
			previousValue: T,
			currentValue: T,
			currentIndex: number,
			array: readonly T[],
		) => T,
	): T;
	reduceRight(
		callbackfn: (
			previousValue: T,
			currentValue: T,
			currentIndex: number,
			array: readonly T[],
		) => T,
		initialValue: T,
	): T;
	reduceRight<U>(
		callbackfn: (
			previousValue: U,
			currentValue: T,
			currentIndex: number,
			array: readonly T[],
		) => U,
		initialValue: U,
	): U;
	slice(start?: number | undefined, end?: number | undefined): T[];
	some(
		predicate: (value: T, index: number, array: readonly T[]) => unknown,
		thisArg?: any,
	): boolean;
	toLocaleString(): string;
	toString(): string;
}
/* eslint-enable @typescript-eslint/explicit-member-accessibility, @typescript-eslint/no-explicit-any */

/**
 * Attempts to coerce the given property key to a canonical non-negative integer index.
 * @param key - The property key to coerce.
 */
export function asIndex(key: string | symbol): number | undefined {
	if (typeof key !== "string") {
		return undefined;
	}

	// TODO: It may be worth a '0' <= ch <= '9' check before calling 'Number' to quickly
	// reject 'length' as an index, or even parsing integers ourselves.
	const asNumber = Number(key);
	if (!Number.isInteger(asNumber)) {
		return undefined;
	}

	// Check that the original string is the same after converting to a number and back again.
	// This prevents keys like "5.0", "0x5", " 5" from coercing to 5, and keys like " " or "" from coercing to 0.
	const asString = String(asNumber);
	if (asString !== key) {
		return undefined;
	}

	// TODO: See 'matrix/range.ts' for fast integer coercing + range check.
	return 0 <= asNumber ? asNumber : undefined;
}

/**
 * Returns the index represented by `key` if it is within the field's bounds.
 * @param key - The property key to coerce.
 * @param field - The field whose length bounds the index.
 * @remarks
 * Accepts the field rather than its length so the length is queried only when the key represents an index.
 * Computing the length can be expensive for some field implementations.
 */
export function asIndexWithinBounds(
	key: string | symbol,
	field: Pick<readonly unknown[], "length">,
): number | undefined {
	const index = asIndex(key);
	return index !== undefined && index < field.length ? index : undefined;
}

/**
 * Create a proxy which implements the {@link TreeArrayNode} API.
 * @param allowAdditionalProperties - If true, setting of unexpected properties will be forwarded to the target object.
 * Otherwise setting of unexpected properties will error.
 * @param proxyTarget - Target object of the proxy. Must provide an own `length` value property
 * (which is not used but must exist for getOwnPropertyDescriptor invariants) and the array functionality from {@link arrayNodePrototype}.
 * Controls the prototype exposed by the produced proxy.
 * @param dispatchTarget - provides the functionally of the node, implementing all fields.
 */
function createArrayNodeProxy(
	allowAdditionalProperties: boolean,
	proxyTarget: object,
	dispatchTarget: object,
): TreeArrayNode {
	// To satisfy 'deepEquals' level scrutiny, the target of the proxy must be an array literal in order
	// to pass 'Object.getPrototypeOf'.  It also satisfies 'Array.isArray' and 'Object.prototype.toString'
	// requirements without use of Array[Symbol.species], which is potentially on a path to deprecation.
	const proxy: TreeArrayNode = new Proxy<TreeArrayNode>(proxyTarget as TreeArrayNode, {
		get: (target, key, receiver) => {
			if (key === kernelSlot) {
				return Reflect.get(target, key) as unknown;
			}
			const field = getInnerNodeFromTarget(target, receiver).getBoxed(
				EmptyKey,
			) as FlexTreeSequenceField;
			const index = asIndex(key);
			if (index !== undefined) {
				const known = field.knownNodeAt?.(index);
				if (known !== undefined) {
					return getOrCreateNodeFromInnerUnboxedNode(known);
				}
			}
			const maybeIndex = index !== undefined && index < field.length ? index : undefined;

			if (maybeIndex === undefined) {
				if (key === "length") {
					return field.length;
				}

				// In NodeJS 22, assert.strict.deepEqual started special casing well known constructors like Array.
				// That made this necessary, ensuring that in POJO mode, TreeArrayNode are still deepEqual to arrays.
				if (key === "constructor") {
					return proxyTarget.constructor;
				}

				// If the property is a function on Array.prototype but not on the dispatch target,
				// return a function that throws a descriptive TypeError when called.
				if (
					typeof key === "string" &&
					!(key in dispatchTarget) &&
					key in Array.prototype &&
					typeof (Array.prototype as unknown as Record<string, unknown>)[key] === "function"
				) {
					return () => {
						throw new TypeError(
							`ArrayNode does not support '${key}'. Use the ArrayNode API (e.g., insertAt, removeAt, moveToIndex, splice).`,
						);
					};
				}

				// Pass the proxy as the receiver here, so that any methods on
				// the prototype receive `proxy` as `this`.
				return Reflect.get(dispatchTarget, key, receiver) as unknown;
			}

			return getOrCreateNodeFromInnerUnboxedNode(field.atIndex(maybeIndex));
		},
		set: (target, key, newValue, receiver) => {
			if (key === "length") {
				// To allow "length" to look like "length" on an array, getOwnPropertyDescriptor has to report it as a writable value.
				// This means the proxy target must provide a length value, but since it can't use getters and setters, it can't be correct.
				// Therefor length has to be handled in this proxy.
				// Since it's not actually mutable, return false so setting it will produce a type error.
				return false;
			}

			// 'Symbol.isConcatSpreadable' may be set on an Array instance to modify the behavior of
			// the concat method.  We allow this property to be added to the dispatch object.
			if (key === Symbol.isConcatSpreadable) {
				return Reflect.set(dispatchTarget, key, newValue, receiver);
			}

			// Array nodes treat all non-negative integer indexes as array access.
			// Do not check bounds: indexing past the end must not create additional session local properties.
			const maybeIndex = asIndex(key);
			if (maybeIndex !== undefined) {
				// For MVP, we otherwise disallow setting properties (mutation is only available via the array node mutation APIs).
				// To ensure a clear and actionable error experience, we will throw explicitly here, rather than just returning false.
				throw new UsageError(
					"Cannot set indexed properties on array nodes. Use array node mutation APIs to alter the array.",
				);
			}
			return allowAdditionalProperties ? Reflect.set(target, key, newValue, receiver) : false;
		},
		has: (target, key) => {
			if (key === kernelSlot) {
				return false;
			}
			const field = getSequenceField(proxy);
			const maybeIndex = asIndexWithinBounds(key, field);
			return maybeIndex !== undefined || Reflect.has(dispatchTarget, key);
		},
		ownKeys: (target) => {
			const field = getSequenceField(proxy);

			// TODO: Would a lazy iterator to produce the indexes work / be more efficient?
			// TODO: Need to surface 'Symbol.isConcatSpreadable' as an own key.
			const keys: (string | symbol)[] = Array.from(
				{ length: field.length },
				(_, index) => `${index}`,
			);

			if (allowAdditionalProperties) {
				keys.push(...Reflect.ownKeys(target).filter((key) => key !== kernelSlot));
			} else {
				keys.push("length");
			}
			return keys;
		},
		getOwnPropertyDescriptor: (target, key) => {
			const field = getSequenceField(proxy);
			const maybeIndex = asIndexWithinBounds(key, field);
			if (maybeIndex !== undefined) {
				const val = field.atIndex(maybeIndex);
				// To satisfy 'deepEquals' level scrutiny, the property descriptor for indexed properties must
				// be a simple value property (as opposed to using getter) and declared writable/enumerable/configurable.
				return {
					value: getOrCreateNodeFromInnerUnboxedNode(val),
					writable: true, // For MVP, setting indexed properties is reported as allowed here (for deep equals compatibility noted above), but not actually supported.
					enumerable: true,
					configurable: true,
				};
			} else if (key === "length") {
				// To satisfy 'deepEquals' level scrutiny, the property descriptor for 'length' must be a simple
				// value property (as opposed to using getter) and be declared writable / non-configurable.
				return {
					value: field.length,
					writable: true,
					enumerable: false,
					configurable: false,
				};
			} else if (key === kernelSlot) {
				return undefined;
			}
			return Reflect.getOwnPropertyDescriptor(dispatchTarget, key);
		},
		defineProperty(target, key, attributes) {
			if (key === kernelSlot) {
				return Reflect.defineProperty(target, key, attributes);
			}
			const maybeIndex = asIndex(key);
			if (maybeIndex !== undefined) {
				throw new UsageError("Shadowing of array indices is not permitted.");
			}
			return Reflect.defineProperty(dispatchTarget, key, attributes);
		},
	});
	return proxy;
}

type Insertable<T extends ImplicitAllowedTypes> = readonly (
	| InsertableTreeNodeFromImplicitAllowedTypes<T>
	| IterableTreeArrayContent<InsertableTreeNodeFromImplicitAllowedTypes<T>>
)[];

abstract class CustomArrayNodeBase<const T extends ImplicitAllowedTypes>
	extends TreeNodeWithArrayFeatures<
		Iterable<InsertableTreeNodeFromImplicitAllowedTypes<T>>,
		TreeNodeFromImplicitAllowedTypes<T>
	>
	implements TreeArrayNode<T>
{
	// Indexing must be provided by subclass.
	[k: number]: TreeNodeFromImplicitAllowedTypes<T>;

	public static readonly kind = NodeKind.Array;

	protected abstract get childSchema(): ImplicitAllowedTypes;
	protected abstract get allowedTypes(): ReadonlySet<TreeNodeSchema>;

	public abstract override get [typeSchemaSymbol](): TreeNodeSchemaClass<
		string,
		NodeKind.Array
	>;

	public constructor(
		input?: Iterable<InsertableTreeNodeFromImplicitAllowedTypes<T>> | InternalTreeNode,
	) {
		super(input ?? []);
	}

	#mapTreesFromFieldData(value: Insertable<T>): FlexibleFieldContent {
		const sequenceField = getSequenceField(this);
		const content = value as readonly (
			| InsertableContent
			| IterableTreeArrayContent<InsertableContent>
		)[];

		const contentArray = content.flatMap((c): InsertableContent[] =>
			c instanceof IterableTreeArrayContent ? [...c] : [c],
		);

		const kernel = getKernel(this);
		const flexContext = kernel.getInnerNode().context;
		assert(
			flexContext === kernel.context.flexContext,
			0xc14 /* Expected flexContext to match */,
		);
		const innerSchema = kernel.context.flexContext.schema.nodeSchema.get(
			brand(kernel.schema.identifier),
		);
		assert(
			innerSchema instanceof ObjectNodeStoredSchema,
			0xc15 /* Expected ObjectNodeStoredSchema */,
		);
		const fieldSchema = innerSchema.getFieldSchema(EmptyKey);

		const mapTrees = prepareArrayContentForInsertion(
			contentArray,
			this.childSchema,
			sequenceField.context,
			fieldSchema.types,
		);

		return mapTrees;
	}

	public toJSON(): unknown {
		// This override causes the class instance to `JSON.stringify` as `[a, b]` rather than `{0: a, 1: b}`.
		return [...(this as unknown as TreeArrayNode)];
	}

	// Instances of this class are used as the dispatch object for the proxy,
	// and thus its set of keys is used to implement `has` (for the `in` operator) for the non-numeric cases.
	// Therefore it must include `length`,
	// even though this "length" is never invoked (due to being shadowed by the proxy provided own property).
	public get length(): number {
		return fail(0xadb /* Proxy should intercept length */);
	}

	public [Symbol.iterator](): FluidIterableIterator<TreeNodeFromImplicitAllowedTypes<T>> {
		return this.values();
	}

	// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
	public get [Symbol.unscopables]() {
		// This might not be the exact right set of values, but it only matters for `with` clauses which are deprecated and are banned in strict mode, so it shouldn't matter much.
		// See https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Statements/with for details.
		return Array.prototype[Symbol.unscopables];
	}

	public at(
		this: TreeArrayNode<T>,
		index: number,
	): TreeNodeFromImplicitAllowedTypes<T> | undefined {
		const field = getSequenceField(this);
		const val = field.at(index);

		if (val === undefined) {
			return val;
		}

		return getOrCreateNodeFromInnerUnboxedNode(val) as TreeNodeFromImplicitAllowedTypes<T>;
	}
	public findLast<S extends TreeNodeFromImplicitAllowedTypes<T>>(
		predicate: (
			value: TreeNodeFromImplicitAllowedTypes<T>,
			index: number,
			array: readonly TreeNodeFromImplicitAllowedTypes<T>[],
		) => value is S,
		thisArg?: unknown,
	): S | undefined;
	public findLast(
		predicate: (
			value: TreeNodeFromImplicitAllowedTypes<T>,
			index: number,
			array: readonly TreeNodeFromImplicitAllowedTypes<T>[],
		) => unknown,
		thisArg?: unknown,
	): TreeNodeFromImplicitAllowedTypes<T> | undefined;
	public findLast(
		predicate: (
			value: TreeNodeFromImplicitAllowedTypes<T>,
			index: number,
			array: readonly TreeNodeFromImplicitAllowedTypes<T>[],
		) => unknown,
		thisArg?: unknown,
	): TreeNodeFromImplicitAllowedTypes<T> | undefined {
		const array = this as readonly TreeNodeFromImplicitAllowedTypes<T>[];
		for (let index = this.length - 1; index >= 0; index--) {
			const value = this.at(index) as TreeNodeFromImplicitAllowedTypes<T>;
			const matched = Boolean(predicate.call(thisArg, value, index, array));
			if (matched) {
				return value;
			}
		}
		return undefined;
	}
	public findLastIndex(
		predicate: (
			value: TreeNodeFromImplicitAllowedTypes<T>,
			index: number,
			array: readonly TreeNodeFromImplicitAllowedTypes<T>[],
		) => unknown,
		thisArg?: unknown,
	): number {
		const array = this as readonly TreeNodeFromImplicitAllowedTypes<T>[];
		for (let index = this.length - 1; index >= 0; index--) {
			const value = this.at(index) as TreeNodeFromImplicitAllowedTypes<T>;
			const matched = Boolean(predicate.call(thisArg, value, index, array));
			if (matched) {
				return index;
			}
		}
		return -1;
	}
	public insertAt(index: number, ...value: Insertable<T>): void {
		const field = getSequenceField(this);
		validateIndex(index, field, "TreeArrayNode.insertAt", true);
		const content = this.#mapTreesFromFieldData(value);
		field.editor.insert(index, content);
	}
	public insertAtStart(...value: Insertable<T>): void {
		this.insertAt(0, ...value);
	}
	public insertAtEnd(...value: Insertable<T>): void {
		this.insertAt(this.length, ...value);
	}
	public push(...value: Insertable<T>): void {
		this.insertAt(this.length, ...value);
	}
	public unshift(...value: Insertable<T>): void {
		this.insertAt(0, ...value);
	}
	public pop(): TreeNodeFromImplicitAllowedTypes<T> | undefined {
		const value = this.at(-1);
		if (value !== undefined) {
			this.removeAt(this.length - 1);
		}
		return value;
	}
	public shift(): TreeNodeFromImplicitAllowedTypes<T> | undefined {
		const value = this.at(0);
		if (value !== undefined) {
			this.removeAt(0);
		}
		return value;
	}
	public removeAt(index: number): void {
		const field = getSequenceField(this);
		validateIndex(index, field, "TreeArrayNode.removeAt");
		field.editor.remove(index, 1);
	}
	public removeRange(start?: number, end?: number): void {
		const field = getSequenceField(this);
		const { length, editor } = field;
		const removeStart = start ?? 0;
		validateIndex(removeStart, field, "TreeArrayNode.removeRange", true);

		const removeEnd = Math.min(length, end ?? length);
		validateIndexRange(removeStart, removeEnd, field, "TreeArrayNode.removeRange");

		editor.remove(removeStart, removeEnd - removeStart);
	}
	public splice(
		start: number,
		deleteCount?: number,
		...items: Insertable<T>
	): TreeNodeFromImplicitAllowedTypes<T>[] {
		const field = getSequenceField(this);
		const length = field.length;
		const actualStart = start < 0 ? Math.max(length + start, 0) : Math.min(start, length);
		const actualDeleteCount =
			deleteCount === undefined
				? length - actualStart
				: Math.min(Math.max(deleteCount, 0), length - actualStart);
		validateIndexRange(
			actualStart,
			actualStart + actualDeleteCount,
			field,
			"TreeArrayNode.splice",
		);
		const removed: TreeNodeFromImplicitAllowedTypes<T>[] = [];
		for (let index = actualStart; index < actualStart + actualDeleteCount; index++) {
			removed.push(
				getOrCreateNodeFromInnerUnboxedNode(
					field.atIndex(index),
				) as TreeNodeFromImplicitAllowedTypes<T>,
			);
		}

		const innerNode = getInnerNode(this);
		const transaction = innerNode.isHydrated()
			? innerNode.context.checkout.transaction
			: undefined;
		transaction?.start();
		try {
			this.removeRange(actualStart, actualStart + actualDeleteCount);
			if (items.length > 0) {
				this.insertAt(actualStart, ...items);
			}
			transaction?.commit();
		} catch (error) {
			transaction?.abort();
			throw error;
		}
		return removed;
	}

	public moveToStart(sourceIndex: number, source?: ReadonlyArrayNode): void {
		const sourceArray = source ?? this;
		const sourceField = getSequenceField(sourceArray);
		validateIndex(sourceIndex, sourceField, "TreeArrayNode.moveToStart");
		this.moveRangeToIndex(0, sourceIndex, sourceIndex + 1, source);
	}
	public moveToEnd(sourceIndex: number, source?: ReadonlyArrayNode): void {
		const sourceArray = source ?? this;
		const sourceField = getSequenceField(sourceArray);
		validateIndex(sourceIndex, sourceField, "TreeArrayNode.moveToEnd");
		this.moveRangeToIndex(this.length, sourceIndex, sourceIndex + 1, source);
	}
	public moveToIndex(
		destinationGap: number,
		sourceIndex: number,
		source?: ReadonlyArrayNode,
	): void {
		const sourceArray = source ?? this;
		const sourceField = getSequenceField(sourceArray);
		const destinationField = getSequenceField(this);
		validateIndex(destinationGap, destinationField, "TreeArrayNode.moveToIndex", true);
		validateIndex(sourceIndex, sourceField, "TreeArrayNode.moveToIndex");
		this.moveRangeToIndex(destinationGap, sourceIndex, sourceIndex + 1, source);
	}
	public moveRangeToStart(
		sourceStart: number,
		sourceEnd: number,
		source?: ReadonlyArrayNode,
	): void {
		validateIndexRange(
			sourceStart,
			sourceEnd,
			source ?? getSequenceField(this),
			"TreeArrayNode.moveRangeToStart",
		);
		this.moveRangeToIndex(0, sourceStart, sourceEnd, source);
	}
	public moveRangeToEnd(
		sourceStart: number,
		sourceEnd: number,
		source?: ReadonlyArrayNode,
	): void {
		validateIndexRange(
			sourceStart,
			sourceEnd,
			source ?? getSequenceField(this),
			"TreeArrayNode.moveRangeToEnd",
		);
		this.moveRangeToIndex(this.length, sourceStart, sourceEnd, source);
	}
	public moveRangeToIndex(
		destinationGap: number,
		sourceStart: number,
		sourceEnd: number,
		source?: ReadonlyArrayNode,
	): void {
		const destinationField = getSequenceField(this);
		const destinationSchema = this.allowedTypes;
		const kernel = getKernel(this);
		const destinationStored = (
			kernel.context.flexContext.schema.nodeSchema.get(brand(kernel.schema.identifier)) ??
			fail(0xc16 /* missing schema for array node */)
		).getFieldSchema(EmptyKey).types;
		const sourceField = source === undefined ? destinationField : getSequenceField(source);

		validateIndex(destinationGap, destinationField, "TreeArrayNode.moveRangeToIndex", true);
		validateIndexRange(
			sourceStart,
			sourceEnd,
			source ?? destinationField,
			"TreeArrayNode.moveRangeToIndex",
		);

		// TODO: determine support for move across different sequence types
		if (sourceField !== destinationField) {
			for (let i = sourceStart; i < sourceEnd; i++) {
				const sourceNode = sourceField.boxedAt(i) ?? oob();
				const sourceSchema = getSimpleNodeSchemaFromInnerNode(sourceNode);
				if (!destinationSchema.has(sourceSchema)) {
					throw new UsageError(
						`Type ${sourceNode.type} in source sequence is not allowed in destination.`,
					);
				}
				if (!destinationStored.has(sourceNode.type)) {
					// TODO: better and centralized messages for missing staged schema updates.
					throw new UsageError(
						`Type ${sourceNode.type} in source sequence is not allowed in destination's stored schema: this would likely require upgrading the document to permit a staged schema.`,
					);
				}
			}
		}

		const destinationContext = destinationField.context;
		const sourceContext = sourceField.context;
		if (sourceContext.isHydrated() !== destinationContext.isHydrated()) {
			throw new UsageError(
				destinationContext.isHydrated()
					? "Cannot move elements from an unhydrated array to a hydrated array."
					: "Cannot move elements from a hydrated array to an unhydrated array.",
			);
		}
		if (destinationContext.isHydrated() && sourceContext !== destinationContext) {
			throw new UsageError("Cannot move elements between two different TreeViews.");
		}

		const movedCount = sourceEnd - sourceStart;
		if (movedCount === 0) {
			// The merge semantics allow no-oping empty moves,
			// and doing so helps align hydrated and unhydrated move behaviors
			// as they would differ in how they handle empty moves otherwise.
			return;
		}

		if (destinationContext.isHydrated()) {
			destinationContext.checkout.editor.move(
				sourceField.getFieldPath(),
				sourceStart,
				movedCount,
				destinationField.getFieldPath(),
				destinationGap,
			);
		} else {
			assert(
				sourceField instanceof UnhydratedSequenceField,
				0xda6 /* Expected an unhydrated source field after validating move contexts */,
			);
			assert(
				destinationField instanceof UnhydratedSequenceField,
				0xcd5 /* destinationField should be unhydrated since we're in the else branch of isHydrated() check */,
			);

			// Use native move which handles the operation atomically for within-field moves
			// to ensure only a single event is emitted per affected field.
			destinationField.editor.move(
				sourceStart,
				movedCount,
				destinationGap,
				sourceField === destinationField ? undefined : sourceField,
			);
		}
	}

	public values(): FluidIterableIterator<TreeNodeFromImplicitAllowedTypes<T>> {
		return this.generateValues(getKernel(this).generationNumber);
	}
	private *generateValues(
		initialLastUpdatedStamp: number,
	): Generator<TreeNodeFromImplicitAllowedTypes<T>> {
		const kernel = getKernel(this);
		if (initialLastUpdatedStamp !== kernel.generationNumber) {
			throw new UsageError(`Concurrent editing and iteration is not allowed.`);
		}
		for (let i = 0; ; i++) {
			// Resolve the field again after each yield: an unhydrated array may have been hydrated.
			const field = getSequenceField(this);
			if (i >= field.length) {
				return;
			}
			yield getOrCreateNodeFromInnerUnboxedNode(
				field.atIndex(i),
			) as TreeNodeFromImplicitAllowedTypes<T>;
			if (initialLastUpdatedStamp !== kernel.generationNumber) {
				throw new UsageError(`Concurrent editing and iteration is not allowed.`);
			}
		}
	}
}

/**
 * Define a {@link TreeNodeSchema} for a {@link (TreeArrayNode:interface)}.
 *
 * @param name - Unique identifier for this schema including the factory's scope.
 * @param persistedMetadata - Optional persisted metadata for the object node schema.
 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
export function arraySchema<
	TName extends string,
	const T extends ImplicitAllowedTypes,
	const ImplicitlyConstructable extends boolean,
	const TCustomMetadata = unknown,
>(
	identifier: TName,
	info: T,
	implicitlyConstructable: ImplicitlyConstructable,
	customizable: boolean,
	nodeOptions: CollectionSchemaOptionsAlpha<TCustomMetadata>,
) {
	type Output = ArrayNodeCustomizableSchema<
		TName,
		T,
		ImplicitlyConstructable,
		TCustomMetadata
	> &
		ArrayNodePojoEmulationSchema<TName, T, ImplicitlyConstructable, TCustomMetadata> &
		TreeNodeSchemaCorePrivate;

	const persistedMetadata = nodeOptions?.persistedMetadata;
	const normalizedTypes = normalizeAllowedTypes(info);
	const lazyAllowedTypesIdentifiers = new Lazy(
		() => new Set(normalizedTypes.evaluate().map((type) => type.identifier)),
	);
	const lazySimpleAllowedTypes = new Lazy(() => {
		return AnnotatedAllowedTypesInternal.evaluateSimpleAllowedTypes(normalizedTypes);
	});

	let privateData: TreeNodeSchemaPrivateData | undefined;

	// This class returns a proxy from its constructor to handle numeric indexing.
	// Alternatively it could extend a normal class which gets tons of numeric properties added.
	class Schema extends CustomArrayNodeBase<T> {
		public static override prepareInstance<T2>(
			this: typeof TreeNodeValid<T2>,
			instance: TreeNodeValid<T2>,
			flexNode: FlexTreeNode,
		): TreeNodeValid<T2> {
			const proxyTarget = customizable ? instance : [];

			if (customizable) {
				// Since proxy reports this as a "non-configurable" property, it must exist on the underlying object used as the proxy target, not as an inherited property.
				// This should not get used as the proxy should intercept all use.
				Object.defineProperty(instance, "length", {
					value: Number.NaN,
					writable: true,
					enumerable: false,
					configurable: false,
				});
			}
			return createArrayNodeProxy(customizable, proxyTarget, instance) as unknown as Schema;
		}

		public static override buildRawNode<T2>(
			this: typeof TreeNodeValid<T2>,
			instance: TreeNodeValid<T2>,
			input: T2,
		): UnhydratedFlexTreeNode {
			return unhydratedFlexTreeFromInsertable(input as object, this as typeof Schema);
		}

		public static get allowedTypesIdentifiers(): ReadonlySet<string> {
			return lazyAllowedTypesIdentifiers.value;
		}

		public static get simpleAllowedTypes(): ReadonlyMap<
			string,
			SimpleAllowedTypeAttributes<SchemaType.View>
		> {
			return lazySimpleAllowedTypes.value;
		}

		protected static override constructorCached: MostDerivedData | undefined = undefined;

		protected static override oneTimeSetup(): TreeNodeSchemaInitializedData {
			// First run, do extra validation.
			// TODO: provide a way for TreeConfiguration to trigger this same validation to ensure it gets run early.
			// Scan for shadowing inherited members which won't work, but stop scan early to allow shadowing built in (which seems to work ok).
			{
				let prototype: object = this.prototype;
				// There isn't a clear cleaner way to author this loop.
				while (prototype !== Schema.prototype) {
					// Search prototype keys and check for positive integers. Throw if any are found.
					// Shadowing of index properties on array nodes is not supported.
					for (const key of Object.getOwnPropertyNames(prototype)) {
						const maybeIndex = asIndex(key);
						if (maybeIndex !== undefined) {
							throw new UsageError(
								`Schema ${identifier} defines an inherited index property "${key.toString()}" which shadows a possible array index. Shadowing of array indices is not permitted.`,
							);
						}
					}

					// Since this stops at the array node base schema, it should never see a null prototype, so this case is safe.
					// Additionally, if the prototype chain is ever messed up such that the array base schema is not in it,
					// the null that would show up here does at least ensure this code throws instead of hanging.
					prototype = Reflect.getPrototypeOf(prototype) as object;
				}
			}
			const schema = this as ArrayNodeSchema;

			return getTreeNodeSchemaInitializedData(this, {
				shallowCompatibilityTest: (data: FactoryContent): CompatibilityLevel =>
					shallowCompatibilityTest(data, schema),
				toFlexContent: (
					data: FactoryContent,
					allowedTypes: ReadonlySet<TreeNodeSchema>,
				): FlexContent => arrayToFlexContent(data, schema),
			});
		}

		public static readonly identifier = identifier;
		public static readonly info = info;
		public static readonly implicitlyConstructable: ImplicitlyConstructable =
			implicitlyConstructable;
		public static get childTypes(): ReadonlySet<TreeNodeSchema> {
			return normalizedTypes.evaluateSet();
		}
		public static readonly metadata: NodeSchemaMetadata<TCustomMetadata> =
			nodeOptions.metadata ?? {};
		public static readonly persistedMetadata: JsonCompatibleReadOnlyObject | undefined =
			persistedMetadata;

		public get [schemaIdentifierBrand](): TName {
			return identifier;
		}
		public get [typeSchemaSymbol](): Output {
			return Schema.constructorCached?.constructor as unknown as Output;
		}

		protected get childSchema(): T {
			return info;
		}
		protected get allowedTypes(): ReadonlySet<TreeNodeSchema> {
			return normalizedTypes.evaluateSet();
		}

		public static get [privateDataSymbol](): TreeNodeSchemaPrivateData {
			return (privateData ??= createTreeNodeSchemaPrivateData(
				this,
				[normalizedTypes],
				nodeOptions.fieldProps,
			));
		}
	}

	const output: Output = Schema;
	return output;
}

/**
 * Transforms data for a child of an array.
 * @param child - The tree data to be transformed.
 * @param allowedTypes - The set of types allowed by the parent context. Used to validate the input tree.
 */
function arrayChildToFlexTree(
	child: InsertableContent,
	allowedTypes: ReadonlySet<TreeNodeSchema>,
): UnhydratedFlexTreeNode {
	// We do not support undefined sequence entries.
	// If we encounter an undefined entry, use null instead if supported by the schema, otherwise throw.
	let childWithFallback = child;
	if (child === undefined) {
		if (allowedTypes.has(nullSchema)) {
			childWithFallback = null;
		} else {
			throw new TypeError(`Received unsupported array entry value: ${child}.`);
		}
	}
	return unhydratedFlexTreeFromInsertableNode(childWithFallback, allowedTypes);
}

/**
 * {@link TreeNodeSchemaInitializedData.toFlexContent} for Array nodes.
 *
 * @param data - The tree data to be transformed. Must be an iterable.
 * @param schema - The schema to comply with.
 */
function arrayToFlexContent(data: FactoryContent, schema: ArrayNodeSchema): FlexContent {
	if (!(typeof data === "object" && data !== null && Symbol.iterator in data)) {
		// eslint-disable-next-line @typescript-eslint/no-base-to-string
		throw new UsageError(`Input data is incompatible with Array schema: ${data}`);
	}

	const allowedChildTypes = normalizeAllowedTypes(schema.info);

	const mappedData = Array.from(data, (child) =>
		arrayChildToFlexTree(child, allowedChildTypes.evaluateSet()),
	);

	const context = getUnhydratedContext(schema).flexContext;

	// Array nodes have a single `EmptyKey` field:
	const fieldsEntries =
		mappedData.length === 0
			? []
			: ([
					[
						EmptyKey,
						new UnhydratedSequenceField(
							context,
							FieldKinds.sequence.identifier,
							EmptyKey,
							mappedData,
						),
					],
				] as const);

	return [
		{
			type: brand(schema.identifier),
		},
		new Map(fieldsEntries),
	];
}

/**
 * {@link TreeNodeSchemaInitializedData.shallowCompatibilityTest} for Array nodes.
 */
function shallowCompatibilityTest(
	data: FactoryContent,
	schema: ArrayNodeSchema,
): CompatibilityLevel {
	if (isTreeValue(data)) {
		return CompatibilityLevel.None;
	}

	if (data instanceof Map) {
		// Maps are iterable, so type checking does allow constructing an ArrayNode from a map if the ArrayNode's type is an array that includes the key and value types of the map.
		return CompatibilityLevel.Low;
	}

	if (Symbol.iterator in data) {
		return CompatibilityLevel.Normal;
	}

	return CompatibilityLevel.None;
}

/**
 * A location in a {@link (TreeArrayNode:interface)}.
 * @remarks
 * Tracks a location even as the array is mutated.
 * How this is adjusted for edits depends on the specific anchor being used.
 * See {@link createArrayInsertionAnchor} for one way to create such an anchor.
 * @privateRemarks
 * This being sealed is not important for its current behaviors as nothing downcasts this,
 * however it is possible we might want to add additional members in the future:
 * sealing this ensures that such additions are a non-breaking change.
 * Things we might want to add include status (for example if its deleted) or events (for example to notify when its index changes).
 * Some specific anchors might even want to add additional method members for things like confidence
 * (so we can indicate when the anchor goes from being truly robust to a heuristic guess due to an edit).
 * @alpha
 * @sealed
 */
export interface ArrayPlaceAnchor {
	/**
	 * The current index within the array that this anchor refers to.
	 * @remarks
	 * This value is updated as the array is edited in a way that depends on the specific anchor implementation.
	 * Outside change-event callbacks, this index is a value from 0 to the current length of the array (inclusive).
	 * If used as the index to insert content into the array, this means it can point to any location in the array,
	 * including just after the last child.
	 * During change-event callbacks, the index can temporarily be stale or outside these bounds.
	 * See {@link createArrayInsertionAnchor} for details.
	 * @throws A {@link @fluidframework/telemetry-utils#UsageError} if the anchor has been {@link ArrayPlaceAnchor.dispose | disposed}.
	 */
	get index(): number;

	/**
	 * Stop tracking this anchor and release any resources it holds.
	 * @remarks
	 * If you own this anchor, call this when it is no longer needed (for example when a tracked cursor position is discarded).
	 * Interacting with an anchor (including reading its properties) after it has been disposed is invalid and will throw.
	 * Disposing an already disposed anchor has no effect.
	 * @throws A {@link @fluidframework/telemetry-utils#UsageError} may be thrown when attempting to dispose a borrowed anchor.
	 * Borrowed anchors must not be disposed by the caller.
	 */
	dispose(): void;
}

/**
 * Create an {@link ArrayPlaceAnchor} tracking an insertion point in the array which is currently at the provided index.
 *
 * @param node - The array node to anchor into.
 * @param currentIndex - The current index of the place to track.
 * @remarks
 * This anchor will track the logical position in the array across changes.
 * As long as the subsection of the array surrounding the anchor point is not edited,
 * this anchor will move with them, keeping its relative position to those children fixed.
 * How exactly it behaves when the adjacent portion of the array is modified is subject to change.
 * Outside change-event callbacks, this reports a valid index to insert content at (which can be the index after the last item in the array).
 *
 * This is intended to track a location that might be used for an insertion point (for example in a text editor): future changes to its details should
 * make it behave better for such uses.
 *
 * In rare cases the tracked index cannot be updated precisely and the anchor falls back to best-effort behavior:
 * after change-event delivery completes, it reports a valid in-bounds index, but that index may no longer correspond to the same logical position
 * as before the change (this can happen when an incremental delta is unavailable for a change, such as during a
 * schema change). Consumers that require an accurate position across such changes should re-derive it from their
 * own state rather than relying solely on this anchor.
 *
 * During change-event callbacks, an anchor can temporarily report a stale index even though the tree already reflects the changes.
 * This can occur during individual edits as well as merged batches.
 * The stale index can be outside the current array bounds.
 * After the synchronous edit or merge returns, the index is updated, subject to the best-effort limitations described above.
 * @privateRemarks
 * The index is maintained incrementally from the shallow (insert/remove) delta delivered by the array node's
 * `childrenChangedAfterBatch` event: inserts and removes before the anchor point shift it, while edits after it
 * (or a removal of the span it sits between) leave it in place. This keeps the anchor pinned to the gap between
 * children even when the child originally at its index is removed.
 *
 * The best-effort behavior noted in the public remarks is the no-delta path: when the composed delta is unavailable
 * (see {@link NodeChangedDataDelta.delta}), the exact shift is unknown so the index is only clamped back into range.
 * This is intentionally weak rather than reintroducing a per-edit O(n) snapshot of the array to diff old-vs-new
 * (which would defeat the point of delta-based tracking) for a case that is rare and, for this alpha API, acceptable
 * to degrade. A stronger fallback could instead let a consumer that already maintains the array contents re-seed the
 * anchor's position on this path, so it lives with the consumer that has the data instead of being duplicated here.
 *
 * TODO: The no-delta case above is one of several places whose behavior is limited by changes for which a composed
 * delta cannot be produced (see {@link NodeChangedDataDelta.delta}). The underlying eventing limitation should be
 * fixed so a delta is always available; when adding new code constrained by it, note it here (or track it centrally)
 * so the full set of affected call sites is known and can be prioritized.
 *
 * TODO: Restore anchor positions across transaction rollback and undo of removals.
 * Removal collapses anchors inside the removed span, losing their original offsets.
 * Reinserting the removed content does not restore those offsets, even when a transaction rolls back.
 * For example, removing [0, 3) moves an anchor at index 1 to 0; rollback restores the content but moves the anchor to 3, not 1.
 * The extrinsic range tracker compensates for nested transaction rollback by restoring saved endpoints after the rollback.
 * Standalone insertion anchors do not have that protection.
 *
 * TODO: Fix or improve the event ordering that causes the stale indices described above.
 * This may require better APIs for applications to control update ordering between dependent content.
 * See the skipped tests for this function covering array listeners registered before the anchor and descendant events during merges.
 *
 * When stabilized, this should probably become a method on {@link (TreeArrayNode:interface)}.
 * Future versions of this should use rebaser / changeset logic to do a better job of tracking a location across removals or reinsertion.
 * How this would work, especially for unhydrated nodes is not yet clear.
 * @alpha
 */
export function createArrayInsertionAnchor(
	node: TreeArrayNode,
	currentIndex: number,
): ArrayPlaceAnchor {
	// An out-of-range or non-integer index is a usage error. An index equal to the array length is valid
	// (it points just past the last child).
	const field = getInnerNode(node).getBoxed(EmptyKey);
	validateIndex(currentIndex, field, "createArrayInsertionAnchor", /* allowOnePastEnd */ true);
	let trackedIndex = currentIndex;

	const kernel = getKernel(node);
	let off: (() => void) | undefined = kernel.events.on(
		"childrenChangedAfterBatch",
		({ fieldMarks }) => {
			const marks = fieldMarks.get(EmptyKey);
			// This event fires after the change is applied, so the field reflects the post-edit length.
			const length = getInnerNode(node).getBoxed(EmptyKey).length;
			if (marks === undefined) {
				// No-delta path: the composed delta is unavailable, so the exact shift is unknown. Keep the
				// index valid by clamping it to the current length (best-effort). See this function's
				// @privateRemarks for when this happens and why the fallback is intentionally weak.
				trackedIndex = clamp(trackedIndex, 0, length);
				return;
			}
			// Clamp defensively so a malformed or partial delta can never push the tracked index outside the
			// valid insertion range while the anchor is live (adjustIndexForArrayDelta has no final clamp).
			trackedIndex = clamp(adjustIndexForArrayDelta(trackedIndex, marks), 0, length);
		},
	);

	return {
		get index() {
			if (off === undefined) {
				throw new UsageError("Cannot read the index of a disposed ArrayPlaceAnchor.");
			}
			return trackedIndex;
		},
		dispose() {
			off?.();
			off = undefined;
		},
	};
}

/**
 * Compute the new index of an {@link ArrayPlaceAnchor} after applying a shallow array delta.
 * @remarks
 * The marks cover the array's sequence field in order. `readPosition` walks the pre-edit array as the marks are
 * consumed while `index` stays fixed at the anchor's pre-edit location; comparing the two (both in pre-edit
 * coordinates) shifts `newIndex` to keep the anchor in the same gap between children as content is inserted or
 * removed around it. Each mark is a removal (`detach`), an insertion (`attach`), or a retain (neither); a mark may
 * carry both `detach` and `attach`, which is handled as a removal followed by an insertion. The per-mark behavior is
 * commented inline below.
 */
function adjustIndexForArrayDelta(index: number, marks: readonly DeltaMark[]): number {
	let readPosition = 0;
	let newIndex = index;
	for (const mark of marks) {
		// A removal consumes pre-edit content: if it lies entirely before the anchor it pulls the anchor left,
		// and if it contains the anchor's position the anchor collapses to the start of the removed span.
		if (mark.detach !== undefined) {
			const removeEnd = readPosition + mark.count;
			if (removeEnd <= index) {
				newIndex -= mark.count;
			} else if (readPosition < index) {
				newIndex -= index - readPosition;
			}
			readPosition += mark.count;
		}
		if (mark.attach !== undefined) {
			// Content inserted at or before the anchor pushes it right; inserting exactly at the anchor leaves the
			// anchor after the new content (insertion-point behavior). Inserted content is new, so it does not
			// advance the pre-edit read position.
			if (readPosition <= index) {
				newIndex += mark.count;
			}
		} else if (mark.detach === undefined) {
			// Retain: existing content that was neither inserted nor removed.
			readPosition += mark.count;
		}
	}
	return newIndex;
}
