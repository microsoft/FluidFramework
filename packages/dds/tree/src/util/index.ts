/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export {
	collectContiguousRanges,
	type IndexRange,
	replaceArrayRange,
	validateIndex,
	validateIndexRange,
	validatePositiveIndex,
	validateSafeInteger,
} from "./arrayUtilities.js";
export {
	brand,
	type Brand,
	BrandedType,
	type NameFromBranded,
	type ValueFromBranded,
	brandConst,
	type Values,
	strictEnum,
	unbrand,
} from "./brand.js";
export { brandedIntegerType, brandedNumberType, brandedStringType } from "./typeboxBrand.js";
export { memoizeSchemaFactory, stringKeyRecord, typeboxInterface } from "./typebox.js";
export {
	brandOpaque,
	extractFromOpaque,
	type ExtractFromOpaque,
	type Opaque,
} from "./opaque.js";
export {
	deleteFromNestedMap,
	getOrAddInNestedMap,
	getOrDefaultInNestedMap,
	forEachInNestedMap,
	type NestedMap,
	type ReadonlyNestedMap,
	SizedNestedMap,
	populateNestedMap,
	setInNestedMap,
	tryAddToNestedMap,
	tryGetFromNestedMap,
	mapNestedMap,
	nestedMapToFlatList,
	nestedMapFromFlatList,
	getOrCreateInNestedMap,
} from "./nestedMap.js";
export {
	addToNestedSet,
	type NestedSet,
	nestedSetContains,
	populatedNestedSet,
} from "./nestedSet.js";
export { MapOfSets } from "./mapOfSets.js";
export { type OffsetList, OffsetListFactory } from "./offsetList.js";
export type {
	areSafelyAssignable,
	Contravariant,
	Covariant,
	eitherIsAny,
	EnforceTypeCheckTests,
	Invariant,
	isAny,
	isAssignableTo,
	isStrictSubset,
	MakeNominal,
	requireFalse,
	requireTrue,
	requireAssignableTo,
	areOnlyKeys,
} from "./typeCheck.js";
export { StackyIterator } from "./stackyIterator.js";
export {
	asMutable,
	balancedReduce,
	compareSets,
	getOrAddEmptyToMap,
	getOrCreate,
	isJsonObject,
	isReadonlyArray,
	type JsonCompatible,
	type JsonCompatibleObject,
	type JsonCompatibleReadOnly,
	type JsonCompatibleReadOnlyObject,
	JsonCompatibleReadOnlySchema,
	makeArray,
	mapIterable,
	filterIterable,
	type Mutable,
	type Populated,
	type RecursiveReadonly,
	assertValidIndex,
	assertValidRange,
	assertNonNegativeSafeInteger,
	objectToMap,
	invertMap,
	oneFromIterable,
	disposeSymbol,
	type IDisposable,
	capitalize,
	assertValidRangeIndices,
	transformObjectMap,
	compareNumbers,
	comparePartialNumbers,
	compareStrings,
	comparePartialStrings,
	find,
	count,
	getLast,
	hasSome,
	hasSingle,
	defineLazyCachedProperty,
	copyPropertyIfDefined as copyProperty,
	iterableHasSome,
} from "./utils.js";
export { ReferenceCountedBase, type ReferenceCounted } from "./referenceCounting.js";
export { StringPiece, StringSequence, stringBufferSize } from "./stringStorage.js";

export type {
	_RecursiveTrick,
	RestrictiveReadonlyRecord,
	RestrictiveStringRecord,
	_InlineTrick,
	FlattenKeys,
	IsUnion,
	UnionToIntersection,
	UnionToTuple,
	PopUnion,
} from "./typeUtils.js";

export { unsafeArrayToTuple } from "./typeUtils.js";

export {
	type BrandedKey,
	type BrandedKeyContent,
	type BrandedMapSubset,
	getOrCreateSlotContent,
	brandedSlot,
} from "./brandedMap.js";

export {
	RangeMap,
	type RangeMapEntry,
	type RangeQueryResult,
	type RangeQueryResultFragment,
	newIntegerRangeMap,
	areAdjacentIntegerRanges,
} from "./rangeMap.js";

export {
	type HasCount,
	type CoalescableRanges,
	createCoalescableRanges,
} from "./coalescableRanges.js";

export {
	type IdAllocator,
	idAllocatorFromMaxId,
	idAllocatorFromState,
	type IdAllocationState,
	fakeIdAllocator,
} from "./idAllocator.js";

export {
	Breakable,
	type WithBreakable,
	breakingMethod,
	throwIfBroken,
	breakingClass,
} from "./breakable.js";

export {
	type TupleBTree,
	newTupleBTree,
	mergeTupleBTrees,
	createTupleComparator,
} from "./bTreeUtils.js";

export { cloneWithReplacements } from "./cloneWithReplacements.js";

export { readAndParseSnapshotBlob } from "./readSnapshotBlob.js";

export {
	type OriginatorlessEncodedId,
	type OriginatorDependentEncodedId,
	type IdentifierHealingConfig,
	EncodedIdType,
	encodePossiblyCompressedId,
	type IdEncodingContext,
	type EncodedId,
	decodeOriginatorlessEncodedId,
	decodeEncodedIdWithOriginator,
	tryDecodeEncodedIdWithoutSession,
	forceDecodeEncodedIdWithoutSession,
	decompressIdentifierIfNeeded,
	IdDecodingContext,
	type IdDecoderOptionsOriginatorless,
	type IdDecoderOptionsWithOriginator,
} from "./compressedIds.js";

export { merge, hasConflict, type ObjectTransform } from "./objMerge.js";
