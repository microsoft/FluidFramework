/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export type {
	ITreeViewConfiguration,
	ITreeConfigurationOptions,
	ITreeViewConfigurationAlpha,
} from "./configuration.js";
export type { SchemaVersionMap, SchemaVersions } from "../../core/index.js";
export {
	TreeViewConfiguration,
	TreeViewConfigurationAlpha,
} from "./configuration.js";
export {
	computeSchemaHash,
	identifySchemaWithHash,
	type IdentifySchemaWithHashOptions,
} from "./schemaHash.js";
export {
	identifySchema,
	type IdentifySchemaOptions,
	type SchemaIdentity,
	SchemaIdentityInternal,
} from "./schemaIdentity.js";
export type {
	CommitRevision,
	ITree,
	TreeView,
	ViewableTree,
	ViewableTreeAlpha,
	TreeViewEvents,
	SchemaCompatibilityStatus,
	SchemaCompatibilityStatusBeta,
	CompatibilityResult,
	SchemaViewIncompatibility,
	SchemaViewToleratedDiscrepancy,
	SchemaUpgradeIncompatibility,
	SchemaDiscrepancy,
	SchemaDiscrepancyFieldLocation,
	SchemaIncompatibilityReason,
	SchemaAllowedTypesDiscrepancy,
	SchemaFieldKindDiscrepancy,
	SchemaValueSchemaDiscrepancy,
	SchemaNodeKindDiscrepancy,
	SchemaUpgradeAllowedTypesIncompatibility,
	SchemaUpgradeFieldKindIncompatibility,
	SchemaUpgradeValueSchemaIncompatibility,
	SchemaUpgradeNodeKindIncompatibility,
	SchemaUpgradeMissingNodeSchemaIncompatibility,
	SchemaUpgradeUnsatisfiedNodeSchemaIncompatibility,
	SchemaUpgradeVersionIncompatibility,
	SchemaUpgradeViewIncompatibility,
	TreeViewSchemaVersions,
	TreeViewBeta,
	UntypedTreeView,
	UntypedTreeViewAlpha,
	TreeBranchEvents,
	TreeBranchEventsBeta,
	TreeBranchCommitMetadata,
	TreeBranchHistory,
	TreeContextBeta,
	TreeContextAlpha,
	ITreeAlpha,
} from "./tree.js";
export {
	asTreeViewAlpha,
	TreeViewAlpha,
	type InitializeOptions,
	type ViewExistingFailure,
	type ViewExistingResult,
	type ViewExistingSuccess,
	type ViewTreeIncompatibilities,
} from "./treeViewAlpha.js";
export type {
	TreeLocation,
	TextLocationNode,
	CapturedTreeLocation,
	TreeGapCaptureOptions,
	ResolvedTreeLocation,
	TreeLocationResolution,
	TreeLocationResolver,
} from "./locations.js";
export { isTextLocationNode, textLocationArray } from "./locations.js";
export { type SchemaStatics, schemaStatics } from "./schemaStatics.js";
export {
	SchemaFactory,
	SchemaFactoryAlpha,
	SchemaFactoryBeta,
	scoped,
	type ScopedSchemaName,
	type ObjectSchemaOptionsAlpha,
	type ObjectSchemaOptionsBeta,
	type ObjectSchemaOptions,
	type NodeSchemaOptions,
	type NodeSchemaOptionsAlpha,
	type SchemaFactory_base,
} from "./schemaFactory.js";
export type { SchemaStaticsBeta } from "./schemaFactoryBeta.js";
export type { SchemaStaticsAlpha, NodeProvider } from "./schemaFactoryAlpha.js";
export type {
	CollectionFieldPropsAlpha,
	CollectionSchemaOptionsAlpha,
} from "./schemaFactoryOptions.js";
export {
	type SchemaFactoryOptions,
	type SchemaFactoryBetaOptions,
	type SchemaFactoryAlphaOptions,
} from "./schemaFactoryOptions.js";
export {
	eraseSchemaDetails,
	eraseSchemaDetailsSubclassable,
} from "./eraseSchemaDetails.js";
export type {
	ErasedSchema,
	ErasedNode,
	ErasedSchemaSubclassable,
} from "./eraseSchemaDetails.js";
export type {
	ValidateRecursiveSchema,
	FixRecursiveArraySchema,
	ValidateRecursiveSchemaTemplate,
	FixRecursiveRecursionLimit,
} from "./schemaFactoryRecursive.js";
export { allowUnused } from "./schemaFactoryRecursive.js";
export {
	adaptEnum,
	enumFromStrings,
	singletonSchema,
	createCustomizedFluidFrameworkScopedFactory,
} from "./schemaCreationUtilities.js";
export {
	getIdentifierFromNode,
	getPropertyKeyFromStoredKey,
	getStoredKey,
	treeNodeApi,
	type TreeNodeApi,
	tryGetSchema,
} from "./treeNodeApi.js";
export { createFromCursor } from "./create.js";
export {
	type DirtyTreeStatus,
	trackDirtyNodes,
	type DirtyTreeMap,
} from "./dirtyIndex.js";
export {
	type JsonSchemaId,
	type JsonSchemaType,
	type JsonObjectNodeSchema,
	type JsonArrayNodeSchema,
	type JsonMapNodeSchema,
	type JsonLeafNodeSchema,
	type JsonSchemaRef,
	type JsonRefPath,
	type JsonNodeSchema,
	type JsonNodeSchemaBase,
	type JsonTreeSchema,
	type JsonFieldSchema,
	type JsonLeafSchemaType,
	type JsonRecordNodeSchema,
	type JsonStringKeyPatternProperties,
} from "./jsonSchema.js";
export type { TreeSchemaEncodingOptions } from "./getJsonSchema.js";
export { getJsonSchema } from "./getJsonSchema.js";
export { getSimpleSchema } from "./getSimpleSchema.js";
export {
	checkSchemaCompatibility,
	isSchemaUpgradeAllowed,
} from "./schemaCompatibilityTester.js";
export { type StagedUpgradeStatus } from "./schemaCompatibilityTester.js";
export type {
	Unenforced,
	FieldSchemaAlphaUnsafe,
	ArrayNodeCustomizableSchemaUnsafe,
	MapNodeCustomizableSchemaUnsafe,
	System_Unsafe,
	TreeRecordNodeUnsafe,
	UnannotateAllowedTypeUnsafe,
	AnnotatedAllowedTypeUnsafe,
	AnnotatedAllowedTypesUnsafe,
	AllowedTypesFullUnsafe,
	AllowedTypesFullFromMixedUnsafe,
	UnannotateAllowedTypesListUnsafe,
	AnnotateAllowedTypesListUnsafe,
	FieldHasDefaultAlphaUnsafe,
	InsertableObjectFromSchemaRecordAlphaUnsafe,
} from "./typesUnsafe.js";

export {
	type VerboseTreeNode,
	type VerboseTree,
	applySchemaToParserOptions,
	cursorFromVerbose,
	verboseFromCursor,
	replaceVerboseTreeHandles,
} from "./verboseTree.js";

export {
	type TreeEncodingOptions,
	customFromCursorStored,
	type CustomTreeNode,
	type CustomTreeValue,
	tryStoredSchemaAsArray,
	replaceHandles,
	type HandleConverter,
	KeyEncodingOptions,
	type TreeParsingOptions,
	type TreeImportOptions,
	type TreeFieldFilter,
} from "./customTree.js";

export {
	type ConciseTree,
	conciseFromCursor,
	replaceConciseTreeHandles,
} from "./conciseTree.js";

export { cloneTree } from "./cloneTree.js";
export type {
	ArrayNodeDeltaOp,
	ArrayNodeInsertOp,
	ArrayNodeRemoveOp,
	ArrayNodeRetainOp,
	ArrayNodeTreeChangedDeltaOp,
	ArrayNodeTreeChangedRetainOp,
	NodeChangedData,
	NodeChangedDataDelta,
	NodeChangedDataProperties,
	NodeChangedDataTreeDelta,
	TreeChangeEventsBeta,
} from "./treeChangeEventsBeta.js";
export {
	createTreeIndex,
	type TreeIndexKeyFieldSelector,
	type TreeIndexKey,
} from "./simpleTreeIndex.js";
export {
	createIdentifierIndex,
	type IdentifierIndex,
} from "./identifierIndex.js";

export {
	extractPersistedSchema,
	comparePersistedSchema,
} from "./storedSchema.js";

export {
	type NoChangeConstraint,
	type NodeInDocumentConstraint,
	rollback,
	type RunTransactionParamsAlpha,
	type RunTransactionParamsBeta,
	type TransactionCallbackStatusAlpha,
	type TransactionCallbackStatusBeta,
	type TransactionConstraint,
	type TransactionConstraintAlpha,
	type TransactionConstraintBeta,
	type TransactionPostProcessor,
	type TransactionResultFailed,
	type TransactionResultSuccess,
	type TransactionValueResult,
	type TransactionVoidResult,
	type VoidTransactionCallbackStatusAlpha,
	type VoidTransactionCallbackStatusBeta,
	type WithValue,
} from "./transactionTypes.js";

export {
	generateSchemaFromSimpleSchema,
	generateSchemaDefinitions,
} from "./schemaFromSimple.js";
export type { TreeChangeEvents } from "./treeChangeEvents.js";
export {
	incrementalEncodingPolicyForAllowedTypes,
	incrementalSummaryHint,
} from "./incrementalAllowedTypes.js";
export {
	encodeSchemaCompatibilitySnapshot,
	decodeSchemaCompatibilitySnapshot,
} from "./simpleSchemaCodec.js";
export {
	exportStoredSchemaSnapshot,
	importStoredSchemaSnapshot,
	checkStoredSchemaCompatibility,
	exportCompatibilitySchemaSnapshot,
	importCompatibilitySchemaSnapshot,
	checkCompatibility,
	snapshotSchemaCompatibility,
	type SnapshotFileSystem,
	type SnapshotSchemaCompatibilityOptions,
} from "./snapshotCompatibilityChecker.js";
