/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { Lazy, unreachableCase, fail } from "@fluidframework/core-utils/internal";
import { UsageError } from "@fluidframework/telemetry-utils/internal";

import {
	NodeKind,
	type TreeNodeSchema,
	type AllowedTypesFull,
	SchemaUpgrade,
} from "../core/index.js";
import { type FieldSchemaAlpha, FieldKind, type FieldProps } from "../fieldSchema.js";
import type {
	SchemaType,
	SimpleAllowedTypeAttributes,
	SimpleFieldSchema,
	SimpleNodeSchema,
	SimpleTreeSchema,
} from "../simpleSchema.js";
import type { TreeSchema } from "../treeSchema.js";

import { SchemaFactoryAlpha } from "./schemaFactory.js";

const factory = new SchemaFactoryAlpha(undefined);

/**
 * Generates runtime schemas from a {@link SimpleTreeSchema}.
 *
 * @remarks
 * Only use this utility when handwritten schemas (produced using {@link SchemaFactory})
 * are unavailable for some or all types.
 * If you have handwritten schemas for every type, use them directly instead.
 *
 * Omit `knownTypes` to generate all definitions with {@link SchemaFactoryAlpha}.
 * To preserve existing classes and methods, pass the available schemas in `knownTypes`.
 * Only definitions not supplied in that map are generated.
 * Generated schemas reuse each type's schema object, including for recursive references.
 *
 * Schemas in `knownTypes` are reused without compatibility checks against `simple`.
 * Their allowed types are unchanged, so check compatibility before viewing stored data.
 *
 * Views created with {@link TreeViewConfiguration} have limited TypeScript type information.
 * When editing through these views, preserve application rules not enforced by the schema.
 *
 * For information missing from {@link SimpleTreeSchema}, this utility chooses defaults.
 * For example, generated object schemas default to rejecting unknown optional fields.
 * Do not use this utility if your application requires other defaults.
 *
 * @param simple - The schema to convert.
 * @param knownTypes - Schemas to reuse and their dependencies, keyed by schema identifiers.
 * Each key must match its schema identifier.
 * Schemas outside {@link SimpleTreeSchema.definitions | simple.definitions} are also retained.
 *
 * @returns A {@link TreeSchema} containing reused and generated definitions.
 *
 * @throws An error with `errorType: "usageError"` if a key differs from its schema identifier.
 *
 * @privateRemarks
 * TODO: Allow callers to choose generation policies for built-in domain types.
 *
 * @alpha
 */
export function generateSchemaFromSimpleSchema(
	simple: SimpleTreeSchema,
	knownTypes?: ReadonlyMap<string, TreeNodeSchema>,
): TreeSchema {
	const context = createSchemaGenerationContext(simple.definitions, knownTypes);
	const root = generateFieldSchema(simple.root, context, undefined);
	return {
		root,
		definitions: evaluateSchemaDefinitions(context),
		// Application versions are preserved without changing unversioned output.
		...(simple.schemaVersion === undefined ? {} : { schemaVersion: simple.schemaVersion }),
	};
}

/**
 * Generates runtime definitions without creating a root field schema.
 *
 * @param definitions - Simple node definitions, keyed by schema identifiers.
 * @param knownTypes - Application schemas to reuse, keyed by their identifiers.
 * @returns A map containing the reused and generated schemas.
 * @internal
 */
export function generateSchemaDefinitions(
	definitions: ReadonlyMap<string, SimpleNodeSchema>,
	knownTypes?: ReadonlyMap<string, TreeNodeSchema>,
): TreeSchema["definitions"] {
	return evaluateSchemaDefinitions(createSchemaGenerationContext(definitions, knownTypes));
}

type Context = ReadonlyMap<string, () => TreeNodeSchema>;

/**
 * Registers shared references before generating schemas so recursive references can resolve.
 */
function createSchemaGenerationContext(
	definitions: ReadonlyMap<string, SimpleNodeSchema>,
	knownTypes?: ReadonlyMap<string, TreeNodeSchema>,
): Context {
	const context = new Map<string, () => TreeNodeSchema>();
	for (const [id, schema] of knownTypes ?? []) {
		if (id !== schema.identifier) {
			throw new UsageError(
				`Known schema key ${JSON.stringify(id)} does not match its identifier ${JSON.stringify(schema.identifier)}.`,
			);
		}
		context.set(id, () => schema);
	}
	for (const [id, schema] of definitions) {
		if (!context.has(id)) {
			const generated = new Lazy(() => generateNode(id, schema, context));
			context.set(id, () => generated.value);
		}
	}
	return context;
}

/**
 * Resolves the registered references into a runtime definition map.
 */
function evaluateSchemaDefinitions(context: Context): TreeSchema["definitions"] {
	const definitions = new Map<string, TreeNodeSchema & SimpleNodeSchema<SchemaType.View>>();
	for (const [id, lazy] of context) {
		definitions.set(id, lazy() as TreeNodeSchema & SimpleNodeSchema<SchemaType.View>);
	}
	return definitions;
}

function generateFieldSchema(
	simple: SimpleFieldSchema,
	context: Context,
	storedKey: string | undefined,
): FieldSchemaAlpha {
	const allowed = generateAllowedTypes(simple.simpleAllowedTypes, context);
	const props: Omit<FieldProps, "defaultProvider"> = {
		metadata: simple.metadata,
		key: storedKey,
	};

	// Using createFieldSchema could work, but would require setting up the default providers.
	switch (simple.kind) {
		case FieldKind.Identifier: {
			return SchemaFactoryAlpha.identifier(props);
		}
		case FieldKind.Optional: {
			return SchemaFactoryAlpha.optional(allowed, props);
		}
		case FieldKind.Required: {
			return SchemaFactoryAlpha.required(allowed, props);
		}
		default: {
			return unreachableCase(simple.kind);
		}
	}
}

function generateAllowedTypes(
	allowed: ReadonlyMap<string, SimpleAllowedTypeAttributes>,
	context: Context,
): AllowedTypesFull {
	const types = Array.from(allowed.entries(), ([id, attributes]) => {
		const schema = context.get(id) ?? fail(0xb5a /* Missing schema */);

		// Keep deprecated types readable where already allowed, without giving upgrades a way to introduce them.
		if (attributes.isDeprecated === true) {
			return factory.deprecated(schema);
		}

		// A staged type needs a new upgrade token in the reconstructed view; an ordinary allowed type needs no annotation.
		return attributes.isStaged instanceof SchemaUpgrade ? factory.staged(schema) : schema;
	});
	// TODO: AB#53315: `AllowedTypesFullFromMixed` does not correctly handle the `(AnnotatedAllowedType | LazyItem<TreeNodeSchema>)[]` case.
	// We have to cast here in order to produce an allowed types list that can be used in tree node factory methods (e.g., `SchemaFactoryAlpha.objectAlpha`).
	return SchemaFactoryAlpha.types(types) as AllowedTypesFull;
}

function generateNode(
	id: string,
	schema: SimpleNodeSchema,
	context: Context,
): TreeNodeSchema & SimpleNodeSchema<SchemaType.View> {
	switch (schema.kind) {
		case NodeKind.Object: {
			const fields = Object.fromEntries(
				Array.from(schema.fields, ([key, field]) => [
					key,
					generateFieldSchema(field, context, field.storedKey),
				]),
			);
			// Here allowUnknownOptionalFields is implicitly defaulting in the case where the input schema does not explicitly specify the value.
			// This is a subjective policy choice: users of this code are expected to handle what ever choice this code makes for cases like this.
			return factory.objectAlpha(id, fields, {
				metadata: schema.metadata,
				allowUnknownOptionalFields: schema.allowUnknownOptionalFields ?? false,
			});
		}
		case NodeKind.Array: {
			return factory.arrayAlpha(id, generateAllowedTypes(schema.simpleAllowedTypes, context), {
				metadata: schema.metadata,
			});
		}
		case NodeKind.Map: {
			return factory.mapAlpha(id, generateAllowedTypes(schema.simpleAllowedTypes, context), {
				metadata: schema.metadata,
			});
		}
		case NodeKind.Record: {
			return factory.recordAlpha(
				id,
				generateAllowedTypes(schema.simpleAllowedTypes, context),
				{ metadata: schema.metadata },
			);
		}
		case NodeKind.Leaf: {
			return (
				SchemaFactoryAlpha.leaves.find((leaf) => leaf.identifier === id) ??
				fail(0xb5b /* Missing schema */)
			);
		}
		default: {
			return unreachableCase(schema);
		}
	}
}
