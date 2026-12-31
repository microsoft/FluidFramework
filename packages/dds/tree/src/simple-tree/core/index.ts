/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export {
	isTreeNode,
	TreeNodeKernel,
	getKernel,
	tryGetTreeNodeSchema,
	type InnerNode,
	tryDisposeTreeNode,
	getInnerNode,
	treeNodeFromAnchor,
	getSimpleNodeSchemaFromInnerNode,
	SimpleContextSlot,
	withBufferedTreeEvents,
} from "./treeNodeKernel.js";
export {
	type WithType,
	schemaIdentifierBrand,
	typeSchemaSymbol,
	contentSchemaSymbol,
} from "./withType.js";
export {
	type Unhydrated,
	type InternalTreeNode,
} from "./types.js";
export {
	TreeNode,
	privateToken,
	inPrototypeChain,
} from "./treeNode.js";
export {
	NodeKind,
	isTreeNodeSchemaClass,
	privateDataSymbol,
	getTreeNodeSchemaPrivateData,
	CompatibilityLevel,
} from "./treeNodeSchema.js";
export type {
	TreeNodeSchema,
	TreeNodeSchemaClass,
	TreeNodeSchemaNonClass,
	TreeNodeSchemaCore,
	TreeNodeSchemaBoth,
	NodeSchemaMetadata,
	TreeLeafValue,
	InsertableTypedNode,
	NodeBuilderData,
	NodeFromSchema,
	TreeNodeSchemaCorePrivate,
	TreeNodeSchemaPrivateData,
	TreeNodeSchemaInitializedData,
	FlexContent,
} from "./treeNodeSchema.js";
export {
	isAnnotatedAllowedTypes,
	isAnnotatedAllowedType,
	normalizeAllowedTypes,
	normalizeAndEvaluateAnnotatedAllowedTypes,
	normalizeToAnnotatedAllowedType,
	markSchemaMostDerived,
	evaluateLazySchema,
	createSchemaUpgrade,
	AnnotatedAllowedTypesInternal,
	normalizeAllowedTypesInternal,
	SchemaUpgrade,
} from "./allowedTypes.js";
export type {
	AnnotatedAllowedType,
	AllowedTypesFullEvaluated,
	ImplicitAllowedTypes,
	AllowedTypesMetadata,
	AllowedTypes,
	TreeNodeFromImplicitAllowedTypes,
	InsertableTreeNodeFromImplicitAllowedTypes,
	InsertableTreeNodeFromAllowedTypes,
	Input,
	UnannotateAllowedTypesList,
	AllowedTypeMetadata,
	AnnotatedAllowedTypes,
	AnnotateAllowedTypesList,
	AllowedTypesFullInternal,
	AllowedTypesFull,
	AllowedTypesFullFromMixed,
	NumberKeys,
} from "./allowedTypes.js";
export {
	walkAllowedTypes,
	walkNodeSchema,
	walkSchema,
	type SchemaVisitor,
	type IncrementalSchemaVisitor,
} from "./walkSchema.js";
export { Context, HydratedContext } from "./context.js";
export {
	unknownSchema,
	type UnknownSchema,
	type AllowedTypesAlpha,
	type ImplicitAllowedTypesAlpha,
	type AllowedTypesWithUnknown,
	type AllowedTypesFullFromMixedAlpha,
} from "./unknownSchema.js";
export {
	getOrCreateNodeFromInnerNode,
	getOrCreateNodeFromInnerUnboxedNode,
} from "./getOrCreateNode.js";
export {
	UnhydratedFlexTreeField,
	UnhydratedFlexTreeNode,
	createUnhydratedFlexTreeNode,
	UnhydratedGeneralNode,
	UnhydratedObjectNode,
	UnhydratedSequenceField,
	UnhydratedContext,
	createField,
} from "./unhydratedFlexTree.js";
export type {
	LazyItem,
	FlexList,
	FlexListToUnion,
	ExtractItemType,
} from "./flexList.js";
export { isLazy } from "./flexList.js";
export {
	TreeNodeValid,
	type MostDerivedData,
	createTreeNodeSchemaPrivateData,
	isClassBasedSchema,
} from "./treeNodeValid.js";
export type { SimpleNodeSchemaBase } from "./simpleNodeSchemaBase.js";
export {
	type StoredSchemaGenerationOptions,
	StagedSchemaUpgradePolicy,
	type StagedSchemaUpgradePolicyFactory,
	ExpectStored,
	type SimpleSchemaTransformationOptions,
	Unchanged,
} from "./toStored.js";
