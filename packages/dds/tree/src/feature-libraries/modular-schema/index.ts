/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export {
	SchemaComparisonMode,
	SchemaVersionComparison,
	allowsRepoSuperset,
	compareSchemaVersions,
	allowsTreeSchemaIdentifierSuperset,
	allowsFieldSuperset,
	allowsTreeSuperset,
	allowsMultiplicitySuperset,
} from "./comparison.js";
export type {
	SchemaIncompatibilityLocation,
	StoredSchemaUpgradeIncompatibility,
} from "./schemaIncompatibility.js";
export { isNeverField, isNeverTree } from "./isNeverTree.js";
export {
	type ComposeNodeManager,
	type CrossFieldMap,
	type CrossFieldQuerySet,
	type DetachedNodeEntry,
	type InvertNodeManager,
	NodeMoveType,
	type RebaseNodeManager,
	setInCrossFieldMap,
} from "./crossFieldQueries.js";
export {
	EncodedRevisionInfo,
	EncodedModularChangesetV1,
	EncodedNodeChangeset,
} from "./modularChangeFormatV1.js";
export { EncodedModularChangesetV2 } from "./modularChangeFormatV2.js";
export { FlexFieldKind, type FullSchemaPolicy } from "./fieldKind.js";
export {
	type ChildChangeInfo,
	EditFilterStatus,
	type FilterAttachFunc,
	type FilterAttachResult,
	type FilterDetachFunc,
	type FilterDetachResult,
	type FieldChangeHandler,
	type FieldChangeEncodingContext,
	type FieldChangeDecodingContext,
	type FieldChangeRebaser,
	type FieldEditor,
	type AtomIdAliasAllocator,
	type NodeChangeComposer,
	type NodeChangeInverter,
	type NodeChangeRebaser,
	type NodeChangePruner,
	referenceFreeFieldChangeRebaser,
	type RebaseRevisionMetadata,
	type ToDelta,
	NodeAttachState,
} from "./fieldChangeHandler.js";
export type {
	CrossFieldKey,
	CrossFieldKeyRange,
	FieldChange,
	FieldChangeMap,
	FieldChangeset,
	HasFieldChanges,
	ModularChangeset,
	NodeExistsConstraint,
	NodeId,
	RebaseVersion,
} from "./modularChangeTypes.js";
export {
	convertGenericChange,
	genericChangeHandler,
	genericFieldKind,
} from "./genericFieldKind.js";
export type { GenericChangeset } from "./genericFieldKindTypes.js";
export {
	ModularChangeFamily,
	ModularEditBuilder,
	type EditDescription,
	type GlobalEditDescription,
	type FieldEditDescription,
	relevantRemovedRoots,
	updateRefreshers,
} from "./modularChangeFamily.js";
export { rebaseRevisionMetadataFromInfo } from "./rebase.js";
export {
	ModularChangeFormatVersion,
	makeModularChangeCodecFamily,
} from "./modularChangeCodecs.js";
export type {
	FieldKindConfiguration,
	FieldKindConfigurationEntry,
} from "./fieldKindConfiguration.js";
export { DefaultRevisionReplacer } from "./defaultRevisionReplacer.js";
export { minimizeModularChangeset } from "./minimizeModularChange.js";
export { DefaultAtomIdAliasAllocator } from "./defaultAtomIdAliasAllocator.js";
export { isChangesetValid as isModularChangesetValid } from "./modularChangeUtils.js";
export { intoDelta } from "./modularChangeDelta.js";
