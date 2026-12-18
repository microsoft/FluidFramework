/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import {
	unreachableCase,
	fail,
	transformMapValues,
	assert,
} from "@fluidframework/core-utils/internal";
import { UsageError } from "@fluidframework/telemetry-utils/internal";

import {
	EmptyKey,
	LeafNodeStoredSchema,
	MapNodeStoredSchema,
	ObjectNodeStoredSchema,
	type FieldKey,
	type FieldKindIdentifier,
	type TreeFieldStoredSchema,
	type TreeNodeSchemaIdentifier,
	type TreeNodeStoredSchema,
	type TreeStoredSchema,
	type TreeTypeSet,
} from "../core/index.js";
import { FieldKinds, type FlexFieldKind } from "../feature-libraries/index.js";
import {
	brand,
	filterIterable,
	getOrCreate,
	mapIterable,
	type JsonCompatibleReadOnlyObject,
} from "../util/index.js";

import {
	ExpectStored,
	NodeKind,
	SchemaUpgrade,
	StagedSchemaUpgradePolicy,
	Unchanged,
	// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Used by TSDoc links.
	type TreeNodeSchema,
	type SimpleSchemaTransformationOptions,
	type StoredSchemaGenerationOptions,
} from "./core/index.js";
import { FieldKind } from "./fieldSchema.js";
import type {
	SchemaType,
	SimpleAllowedTypeAttributes,
	SimpleAllowedTypes,
	SimpleArrayNodeSchema,
	SimpleFieldSchema,
	SimpleLeafNodeSchema,
	SimpleMapNodeSchema,
	SimpleNodeSchema,
	SimpleObjectNodeSchema,
	SimpleRecordNodeSchema,
	SimpleTreeSchema,
} from "./simpleSchema.js";

// TODO: this file, src/simple-tree/api/storedSchema.ts and src/simple-tree/core/toStored.ts should be refactored to group the logic more logically.
// The content of src/simple-tree/api/storedSchema.ts should probably removed from the API surface, replaced by simple schema snapshotting APIs.
// The logic from this file for converting stored-simple-schema to the persisted format can be moved to its own file.
// The simple-schema related logic from this file and src/simple-tree/core/toStored.ts can be unified and `toStoredSchema` and its other ImplicitFieldSchema consuming variants should probably be removed in favor of acting on TreeSchema and SimpleTreeSchema directly.

function isStagedSchemaUpgradePolicy(
	stagedSchemaUpgrades: Iterable<SchemaUpgrade> | StagedSchemaUpgradePolicy,
): stagedSchemaUpgrades is StagedSchemaUpgradePolicy {
	return (
		typeof stagedSchemaUpgrades === "object" &&
		"includeStaged" in stagedSchemaUpgrades &&
		"includeStagedOptional" in stagedSchemaUpgrades
	);
}

/**
 * Resolves a collection of staged schema upgrades into stored-schema generation options.
 * @remarks
 * If `stagedSchemaUpgrades` is omitted, returns restrictive options.
 */
export function resolveStoredSchemaGenerationOptions(
	stagedSchemaUpgrades?: Iterable<SchemaUpgrade> | StagedSchemaUpgradePolicy,
): StagedSchemaUpgradePolicy {
	if (stagedSchemaUpgrades === undefined) {
		return StagedSchemaUpgradePolicy.restrictive;
	}

	if (isStagedSchemaUpgradePolicy(stagedSchemaUpgrades)) {
		return stagedSchemaUpgrades;
	}

	return StagedSchemaUpgradePolicy.enabledStagedUpgrades(...stagedSchemaUpgrades);
}

/**
 * Permissive staged schema upgrade policy used for unhydrated node schema generation.
 * @remarks
 * This allows as much as possible, relying on further validation when inserting the content.
 *
 * TODO: this should get additional options to enable support for unknown optional fields.
 */
export const toUnhydratedSchema: StagedSchemaUpgradePolicy =
	StagedSchemaUpgradePolicy.permissive;

/**
 * Converts a {@link SimpleTreeSchema} from `SchemaType.View` to `SchemaType.Stored`.
 */
export function transformSimpleSchema(
	schema: SimpleTreeSchema<SchemaType.View>,
	options: StagedSchemaUpgradePolicy,
): SimpleTreeSchema<SchemaType.Stored>;

/**
 * Copies stored declarations from a {@link SimpleTreeSchema}.
 * @remarks
 * Preserves all stored definitions and allowed-type references, including references without definitions.
 * Rejects view-only staging annotations and unknown optional-field settings.
 */
export function transformSimpleSchema(
	schema: SimpleTreeSchema,
	options: ExpectStored,
): SimpleTreeSchema<SchemaType.Stored>;

/**
 * Copies a {@link SimpleTreeSchema}.
 */
export function transformSimpleSchema<T extends SchemaType>(
	schema: SimpleTreeSchema<T>,
	options: Unchanged,
): SimpleTreeSchema<T>;

/**
 * Converts a {@link SimpleTreeSchema}.
 */
export function transformSimpleSchema(
	schema: SimpleTreeSchema,
	options: SimpleSchemaTransformationOptions,
): SimpleTreeSchema;

/**
 * TODO:#38722 When runtime schema upgrades are implemented, this will need to be updated to check if
 * a staged allowed type has been upgraded and if so, include it in the conversion.
 */
export function transformSimpleSchema(
	schema: SimpleTreeSchema,
	options: SimpleSchemaTransformationOptions,
): SimpleTreeSchema {
	const root = filterFieldAllowedTypes(schema.root, options);
	if (options === ExpectStored) {
		// Detached content can use definitions unreachable from the root; missing definitions permit no nodes.
		// Copy stored declarations without a reachability walk.
		return {
			root,
			definitions: transformMapValues(schema.definitions, (node) =>
				transformSimpleNodeSchema(node, options),
			),
			...(schema.schemaVersion === undefined ? {} : { schemaVersion: schema.schemaVersion }),
		};
	}
	const simpleNodeSchema = new Map<string, SimpleNodeSchema>();
	const queue = [...root.simpleAllowedTypes.keys()];
	for (const identifier of queue) {
		getOrCreate(simpleNodeSchema, identifier, (id) => {
			const nodeSchema = schema.definitions.get(id) ?? fail(0xca8 /* missing schema */);
			const transformed = transformSimpleNodeSchema(nodeSchema, options);
			const kind = transformed.kind;
			switch (kind) {
				case NodeKind.Leaf: {
					break;
				}
				case NodeKind.Array:
				case NodeKind.Map:
				case NodeKind.Record: {
					for (const type of transformed.simpleAllowedTypes.keys()) {
						queue.push(type);
					}
					break;
				}
				case NodeKind.Object: {
					for (const fieldSchema of transformed.fields.values()) {
						for (const type of fieldSchema.simpleAllowedTypes.keys()) {
							queue.push(type);
						}
					}
					break;
				}
				default: {
					unreachableCase(kind);
				}
			}
			return transformed;
		});
	}
	// Copy simpleNodeSchema, but in the order from the original schema.definitions
	// Currently we do not specify anything about the order of definitions, but it is nicer to have a stable order and some tests rely on it.
	const definitions = new Map<string, SimpleNodeSchema>(
		mapIterable(
			filterIterable(schema.definitions.keys(), (id) => simpleNodeSchema.has(id)),
			(id) => [id, simpleNodeSchema.get(id) ?? fail(0xca9 /* missing schema */)],
		),
	);
	assert(
		definitions.size === simpleNodeSchema.size,
		0xcaa /* Reachable schema missing from input TreeSchema */,
	);
	return {
		root,
		definitions,
		...(schema.schemaVersion === undefined ? {} : { schemaVersion: schema.schemaVersion }),
	};
}

/**
 * Convert a {@link SimpleTreeSchema} for a stored schema into a {@link TreeStoredSchema}.
 * @remarks
 * This only supports simple schemas that are already logically stored schemas.
 * @privateRemarks
 * To correctly support view schema here, this would need to filter out unreferenced schema after excluding staged schema.
 * @see {@link ExpectStored}.
 */
export function simpleStoredSchemaToStoredSchema(
	treeSchema: SimpleTreeSchema<SchemaType.Stored>,
): TreeStoredSchema {
	const result: TreeStoredSchema = {
		nodeSchema: transformMapValues(treeSchema.definitions, (schema) =>
			getStoredSchema(schema),
		) as Map<TreeNodeSchemaIdentifier, TreeNodeStoredSchema>,
		rootFieldSchema: convertField(treeSchema.root),
		...(treeSchema.schemaVersion === undefined
			? {}
			: { schemaVersion: treeSchema.schemaVersion }),
	};
	return result;
}

/**
 * Converts a view {@link SimpleFieldSchema} into a {@link TreeFieldStoredSchema}, as {@link toStoredSchema} does for the root field.
 */
export function toStoredFieldSchema(
	field: SimpleFieldSchema<SchemaType.View>,
	options: StagedSchemaUpgradePolicy,
): TreeFieldStoredSchema {
	return convertField(
		filterFieldAllowedTypes(field, options) as SimpleFieldSchema<SchemaType.Stored>,
	);
}

/**
 * The stored schema of a view node schema without staged schema upgrades, shared by every root it is reachable from.
 * @remarks
 * Only for node schema which have no staged allowed types or staged optional fields, and so whose stored schema is the same for every {@link StagedSchemaUpgradePolicy}.
 * Sharing them means that the roots of a schema (such as the roots content is created or imported under, and the root of a view)
 * hold one stored schema for each node schema, rather than one each.
 */
export function getSharedNodeStoredSchema(
	schema: SimpleNodeSchema<SchemaType.View>,
): TreeNodeStoredSchema {
	return getOrCreate(sharedNodeStoredSchemas, schema, () =>
		getStoredSchema(transformSimpleNodeSchema(schema, StagedSchemaUpgradePolicy.restrictive)),
	);
}

/**
 * Cache for {@link getSharedNodeStoredSchema}.
 */
const sharedNodeStoredSchemas = new WeakMap<
	SimpleNodeSchema<SchemaType.View>,
	TreeNodeStoredSchema
>();

/**
 * Convert a {@link SimpleFieldSchema} into a {@link TreeFieldStoredSchema}.
 */
export function convertField(
	schema: SimpleFieldSchema<SchemaType.Stored>,
): TreeFieldStoredSchema {
	const kind: FieldKindIdentifier =
		convertFieldKind.get(schema.kind)?.identifier ?? fail(0xae3 /* Invalid field kind */);
	const types = convertAllowedTypes(schema.simpleAllowedTypes);
	return { kind, types, persistedMetadata: schema.persistedMetadata };
}

/**
 * A map that converts {@link FieldKind} to {@link FlexFieldKind}.
 */
export const convertFieldKind: ReadonlyMap<FieldKind, FlexFieldKind> = new Map<
	FieldKind,
	FlexFieldKind
>([
	[FieldKind.Optional, FieldKinds.optional],
	[FieldKind.Required, FieldKinds.required],
	[FieldKind.Identifier, FieldKinds.identifier],
]);

/**
 * Converts a {@link TreeNodeSchema} into a {@link TreeNodeStoredSchema}.
 * @privateRemarks
 * TODO: Persist node metadata once schema FormatV2 is supported.
 */
export function getStoredSchema(
	schema: SimpleNodeSchema<SchemaType.Stored>,
): TreeNodeStoredSchema {
	const kind = schema.kind;
	switch (kind) {
		case NodeKind.Leaf: {
			return new LeafNodeStoredSchema(schema.leafKind);
		}
		case NodeKind.Map:
		case NodeKind.Record: {
			const types = convertAllowedTypes(schema.simpleAllowedTypes);
			return new MapNodeStoredSchema(
				{
					kind: FieldKinds.optional.identifier,
					types,
					persistedMetadata: schema.persistedMetadata,
				},
				// TODO: Find a way to avoid injecting persistedMetadata twice in these constructor calls.
				schema.persistedMetadata,
			);
		}
		case NodeKind.Array: {
			return arrayNodeStoredSchema(schema.simpleAllowedTypes, schema.persistedMetadata);
		}
		case NodeKind.Object: {
			const fields: Map<FieldKey, TreeFieldStoredSchema> = new Map();
			for (const fieldSchema of schema.fields.values()) {
				fields.set(brand(fieldSchema.storedKey), convertField(fieldSchema));
			}
			return new ObjectNodeStoredSchema(fields, schema.persistedMetadata);
		}
		default: {
			unreachableCase(kind);
		}
	}
}

/**
 * Converts a {@link SimpleNodeSchema} from view to stored.
 */
export function transformSimpleNodeSchema(
	schema: SimpleNodeSchema<SchemaType.View>,
	options: StagedSchemaUpgradePolicy,
): SimpleNodeSchema<SchemaType.Stored>;

/**
 * Converts a {@link SimpleNodeSchema}.
 */
export function transformSimpleNodeSchema(
	schema: SimpleNodeSchema,
	options: SimpleSchemaTransformationOptions,
): SimpleNodeSchema;

/**
 * Copies a node's fields and metadata according to the transformation options.
 * @remarks
 * Performs a shallow transformation: child types remain identifiers and referenced node definitions are not converted.
 * Persisted metadata values are retained by reference; view-only metadata follows the selected transformation options.
 */
export function transformSimpleNodeSchema(
	schema: SimpleNodeSchema,
	options: SimpleSchemaTransformationOptions,
): SimpleNodeSchema {
	const metadata = {
		persistedMetadata: schema.persistedMetadata,
		metadata: preservesViewData(options)
			? {
					custom: schema.metadata.custom,
					description: schema.metadata.description,
				}
			: {},
	};
	const kind = schema.kind;
	switch (kind) {
		case NodeKind.Leaf: {
			return {
				kind,
				leafKind: schema.leafKind,
				...metadata,
			} satisfies SimpleLeafNodeSchema;
		}
		case NodeKind.Array:
		case NodeKind.Map:
		case NodeKind.Record: {
			return {
				kind,
				...metadata,
				simpleAllowedTypes: filterAllowedTypes(schema.simpleAllowedTypes, options),
			} satisfies SimpleMapNodeSchema | SimpleRecordNodeSchema | SimpleArrayNodeSchema;
		}
		case NodeKind.Object: {
			return {
				kind,
				...metadata,
				fields: transformMapValues(schema.fields, (f) => ({
					...filterFieldAllowedTypes(f, options),
					storedKey: f.storedKey,
				})),
				allowUnknownOptionalFields: filterViewData(options, schema.allowUnknownOptionalFields),
			} satisfies SimpleObjectNodeSchema;
		}
		default: {
			unreachableCase(kind);
		}
	}
}

function arrayNodeStoredSchema(
	schema: SimpleAllowedTypes<SchemaType.Stored>,
	persistedMetadata: JsonCompatibleReadOnlyObject | undefined,
): ObjectNodeStoredSchema {
	const field = {
		kind: FieldKinds.sequence.identifier,
		types: convertAllowedTypes(schema),
		persistedMetadata,
	};
	const fields = new Map([[EmptyKey, field]]);
	return new ObjectNodeStoredSchema(fields, persistedMetadata);
}

/**
 * Converts a {@link SimpleAllowedTypes} to a stored schema.
 * @param schema - The schema to convert.
 * @param options - The options to use for filtering.
 * @returns The converted stored schema.
 */
export function filterAllowedTypes(
	schema: SimpleAllowedTypes,
	options: SimpleSchemaTransformationOptions,
): SimpleAllowedTypes {
	const filtered: Map<string, SimpleAllowedTypeAttributes> = new Map();
	for (const [type, data] of schema) {
		if (options === Unchanged) {
			filtered.set(type, { isStaged: data.isStaged });
		} else if (allowedTypeFilter(data, options)) {
			filtered.set(type, { isStaged: undefined });
		}
	}
	return filtered;
}

function filterFieldAllowedTypes(
	f: SimpleFieldSchema,
	options: SimpleSchemaTransformationOptions,
): SimpleFieldSchema {
	if (options === ExpectStored && f.isStagedOptional !== undefined) {
		throw new UsageError(
			"Expected stored schema, but a field contains view-only staged optionality.",
		);
	}
	const isStagedOptional =
		preservesViewData(options) && f.isStagedOptional instanceof SchemaUpgrade
			? f.isStagedOptional
			: undefined;
	return {
		kind: getStoredFieldKind(f, options),
		persistedMetadata: f.persistedMetadata,
		metadata: preservesViewData(options)
			? {
					custom: f.metadata.custom,
					description: f.metadata.description,
				}
			: {},
		simpleAllowedTypes: filterAllowedTypes(f.simpleAllowedTypes, options),
		...(isStagedOptional === undefined ? {} : { isStagedOptional }),
	};
}

/**
 * Returns the field kind to use in the stored schema for the given view field schema.
 * @remarks
 * For {@link SchemaFactoryAlpha.stagedOptional | staged optional} fields, the stored field kind is Required
 * when the staged optional is not being included (i.e., restrictive options).
 */
function getStoredFieldKind(
	f: SimpleFieldSchema,
	options: SimpleSchemaTransformationOptions,
): FieldKind {
	if (!isStoredFromView(options)) {
		return f.kind;
	}
	const { isStagedOptional } = f;
	if (isStagedOptional === undefined || isStagedOptional === false) return f.kind;
	// isStagedOptional is a SchemaUpgrade — use includeStagedOptional to decide the stored kind.
	return options.includeStagedOptional(isStagedOptional) ? f.kind : FieldKind.Required;
}

/**
 * Converts a stored {@link SimpleAllowedTypes} to a {@link TreeTypeSet}.
 */
function convertAllowedTypes(schema: SimpleAllowedTypes<SchemaType.Stored>): TreeTypeSet {
	return new Set(schema.keys() as Iterable<TreeNodeSchemaIdentifier>);
}

/**
 * Filters an allowed type based on the provided options.
 * @param allowedType - The allowed type to filter.
 * @param options - The options to use for filtering.
 * @returns Whether the allowed type passes the filter.
 */
function allowedTypeFilter(
	data: SimpleAllowedTypeAttributes,
	options: StoredSchemaGenerationOptions,
): boolean {
	if (options === ExpectStored) {
		if (data.isStaged !== undefined) {
			throw new UsageError(
				"Failed to covert view schema to stored schema. The simple schema provided was indicated to be a stored schema by the use of `ExpectStored`, but view schema specific content was encountered which requires a `StagedSchemaUpgradePolicy` to process.",
			);
		}
		return true;
	}

	if (data.isStaged === undefined) {
		throw new UsageError(
			"Failed to covert view schema to stored schema. The simple schema provided as the view schema was actually a stored schema. If this was intended, use `ExpectStored` for the `StoredSchemaGenerationOptions` to indicate the input is already a stored schema and only a format conversion is required.",
		);
	}

	// If the allowed type is staged, only include it if the options allow it.
	if (data.isStaged === false) {
		return true;
	}

	return options.includeStaged(data.isStaged);
}

function isStoredFromView(
	options: SimpleSchemaTransformationOptions,
): options is StagedSchemaUpgradePolicy {
	return typeof options === "object" && "includeStaged" in options;
}

function filterViewData<T>(
	options: SimpleSchemaTransformationOptions,
	data: T,
): T | undefined {
	if (options === ExpectStored && data !== undefined) {
		throw new UsageError(
			"Expected stored schema, but a node contains view-only schema information.",
		);
	}
	return preservesViewData(options) ? data : undefined;
}

/**
 * Determines if the provided options indicate that view specific data should be preserved.
 * @remarks
 * This assumes that stored simple schema should not contain view specific data.
 * Therefore the only case where what this returns should matter is when the input schema is view schema
 * (and thus there might be view specific data).
 */
function preservesViewData(options: SimpleSchemaTransformationOptions): boolean {
	// As noted above in the doc comment, the only case we care about the return value is when the input is a view schema.
	// There are two such cases: isStoredFromView where we return false, and Unchanged when applied to a view schema, where we return true.
	// It does not matter what we return in other cases, so for simplicity they just end up as "true".
	return isStoredFromView(options) ? false : true;
}
