/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export {
	type DownPath,
	toDownPath,
} from "./editableTreeBinder.js";
export { allowsValue, assertAllowedValue, isTreeValue } from "./valueUtilities.js";
export { StringSequenceCursor, cursorForStringSequence } from "./stringSequenceCursor.js";

export {
	ForestSummarizer,
	forestCodecBuilder,
	ForestFormatVersion,
} from "./forest-summary/index.js";
export {
	cursorForMapTreeField,
	cursorForMapTreeNode,
	mapTreeFromCursor,
	mapTreeFieldFromCursor,
	type MinimalMapTreeNodeView,
	mapTreeFieldsWithField,
	mapTreeWithField,
	type MapTreeFieldViewGeneric,
	type MapTreeNodeViewGeneric,
	type MinimalFieldMap,
} from "./mapTreeCursor.js";
export { buildForest } from "./object-forest/index.js";
export { ComparisonForest } from "./comparison-forest/index.js";
export {
	SchemaSummarizer,
	schemaCodecBuilder,
} from "./schema-index/index.js";
export {
	stackTreeNodeCursor,
	type CursorAdapter,
	prefixPath,
	prefixFieldPath,
	type CursorWithNode,
	stackTreeFieldCursor,
} from "./treeCursorUtils.js";
export {
	cursorForJsonableTreeNode,
	cursorForJsonableTreeField,
	jsonableTreeFromCursor,
	jsonableTreeFromFieldCursor,
	jsonableTreeFromForest,
	forestsEqual,
	assertForestsEqual,
} from "./treeTextCursor.js";
export {
	buildNodeComparator,
	type NodeComparator,
} from "./cursorComparator.js";

import * as SequenceField from "./sequence-field/index.js";
// eslint-disable-next-line unicorn/prefer-export-from -- fixing requires `export * as` (breaks API-Extractor) or named exports (changes public API)
export { SequenceField };

export {
	isNeverField,
	ModularEditBuilder,
	type FieldEditDescription as EditDescription,
	type FieldChangeHandler,
	type FieldChangeRebaser,
	type FieldEditor,
	type FieldChangeMap,
	type FieldChange,
	type FieldChangeset,
	type ToDelta,
	type ModularChangeset,
	makeModularChangeCodecFamily,
	type NodeChangeComposer,
	type NodeChangeInverter,
	type NodeChangeRebaser,
	type NodeChangePruner,
	type ComposeNodeManager,
	type InvertNodeManager,
	type RebaseNodeManager,
	NodeMoveType,
	FlexFieldKind,
	type FullSchemaPolicy,
	allowsRepoSuperset,
	type StoredSchemaUpgradeIncompatibility,
	type SchemaIncompatibilityLocation,
	SchemaComparisonMode,
	compareSchemaVersions,
	SchemaVersionComparison,
	type GenericChangeset,
	genericFieldKind,
	type HasFieldChanges,
	type NodeExistsConstraint,
	ModularChangeFamily,
	EncodedModularChangesetV1,
	EncodedModularChangesetV2,
	updateRefreshers,
	type NodeId,
	type FieldChangeEncodingContext,
	type FieldChangeDecodingContext,
	type FieldKindConfiguration,
	type FieldKindConfigurationEntry,
	isNeverTree,
	DefaultAtomIdAliasAllocator,
	DefaultRevisionReplacer,
	ModularChangeFormatVersion,
	minimizeModularChangeset,
	isModularChangesetValid,
} from "./modular-schema/index.js";

export { mapRootChanges } from "./deltaUtils.js";

export {
	type TreeChunk,
	chunkTree,
	chunkField,
	chunkFieldRange,
	chunkFieldSingle,
	buildChunkedForest,
	defaultChunkPolicy,
	type FieldBatch,
	type FieldBatchCodec,
	FieldBatchFormatVersion,
	makeTreeChunker,
	fieldBatchCodecBuilder,
	FieldBatchDecodingContext,
	type FieldBatchEncodingContext,
	emptyChunk,
	combineChunks,
	type IncrementalEncodingPolicy,
	defaultIncrementalEncodingPolicy,
	type IncrementalDecoder,
	type IncrementalEncoder,
} from "./chunked-forest/index.js";

export {
	compareLocalNodeIdentifiers,
	createNodeIdentifierManager,
	isStableNodeIdentifier,
	type LocalNodeIdentifier,
	MockNodeIdentifierManager,
	type NodeIdentifierManager,
	nodeKeyTreeIdentifier,
	type StableNodeIdentifier,
} from "./node-identifier/index.js";

export {
	FieldKinds,
	type DefaultChangeProcessingContext,
	type DefaultChangeset,
	DefaultChangeFamily,
	DefaultEditBuilder,
	type IDefaultEditBuilder,
	type ValueFieldEditBuilder,
	type OptionalFieldEditBuilder,
	type SequenceFieldEditBuilder,
	defaultSchemaPolicy,
	fieldKinds,
	fieldKindConfigurations,
	intoDelta,
	relevantRemovedRoots,
	getCodecTreeForModularChangeFormat,
} from "./default-schema/index.js";

export {
	SchemaValidationError,
	type SchemaValidationErrorDetails,
	isNodeInSchema,
	isFieldInSchema,
	throwOutOfSchema,
} from "./schemaChecker.js";

export {
	type FlexTreeOptionalField,
	type FlexTreeRequiredField,
	type FlexTreeSequenceField,
	type FlexTreeContext,
	type FlexTreeHydratedContext,
	type FlexTreeTypedField,
	type FlexTreeEntity,
	type FlexTreeField,
	type FlexTreeNode,
	TreeStatus,
	Context,
	type FlexTreeNodeEvents,
	type FlexTreeUnknownUnboxed,
	isFlexTreeNode,
	ContextSlot,
	// Internal
	flexTreeMarker,
	assertFlexTreeEntityNotFreed,
	flexTreeSlot,
	getSchemaAndPolicy,
	LazyEntity,
	treeStatusFromAnchorCache,
	indexForAt,
	FlexTreeEntityKind,
	type FlexibleNodeContent,
	type FlexibleFieldContent,
	type FlexTreeHydratedContextMinimal,
	type HydratedFlexTreeNode,
	getOrCreateHydratedFlexTreeNode,
	currentObserver,
	withObservation,
	type Observer,
} from "./flex-tree/index.js";

export { TreeCompressionStrategy } from "./treeCompressionUtils.js";

export { valueSchemaAllows } from "./valueUtilities.js";

export { DetachedFieldIndexSummarizer } from "./detachedFieldIndexSummarizer.js";

export { makeSchemaChangeCodec, EncodedSchemaChange } from "./schema-edits/index.js";

export {
	type SchemaChangeset,
	CompareAndSwapSchemaChangeset,
} from "./schema-change-family/index.js";

export { makeMitigatedChangeFamily } from "./mitigatedChangeFamily.js";

export {
	type KeyFinder,
	AnchorTreeIndex,
	KeyFinderDependencyScope,
	hasElement,
	type TreeIndex,
	type TreeIndexNodes,
} from "./indexing/index.js";

export {
	type ChangeAtomIdBTree,
	newChangeAtomIdBTree,
	getFromChangeAtomIdMap,
	setInChangeAtomIdMap,
} from "./changeAtomIdBTree.js";
