/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { OldestSupportedClientVersion } from "@fluidframework/runtime-definitions/internal";

import { FormatValidatorNoOp, type ICodecOptions } from "../../codec/index.js";
import type { TreeStoredSchema } from "../../core/index.js";
import { schemaCodecBuilder } from "../../feature-libraries/index.js";
import type { JsonCompatible } from "../../util/index.js";
import type { SchemaUpgrade } from "../core/index.js";
import { normalizeFieldSchema, type ImplicitFieldSchema } from "../fieldSchema.js";
import { toStoredSchema } from "../treeSchema.js";

import { TreeViewConfigurationAlpha } from "./configuration.js";
import { checkSchemaCompatibility } from "./schemaCompatibilityTester.js";
import type { SchemaCompatibilityStatusBeta } from "./tree.js";

/**
 * Dumps the "persisted" schema subset of the provided `schema` into a deterministic JSON-compatible, semi-human-readable format.
 *
 * @param schema - The schema to dump.
 * @param minVersionForCollab - The oldest client version which can read the schema: impacts the format used.
 * @param includeStaged - filter for selecting which staged allowed types to include in the output.
 *
 * @remarks
 * This can be used to help inspect schema for debugging, and to save a snapshot of schema to help detect and review changes to an applications schema.
 * This format is also compatible with {@link ViewContent.schema}, {@link comparePersistedSchema} and {@link persistedToSimpleSchema}.
 *
 * This only includes the "persisted" subset of schema information, which means the portion which gets included in documents.
 * It thus uses "persisted" keys, see {@link FieldProps.key}.
 *
 * Use {@link comparePersistedSchema} to check whether your view schema can view or upgrade a document with this persisted schema.
 *
 * @example
 * An application could use this API to generate a `schema.json` file when it first releases,
 * then test that the schema is sill compatible with documents from that version with a test like :
 * ```typescript
 * assert.deepEqual(extractPersistedSchema(MySchema, FluidClientVersion.v2_0), require("./schema.json"));
 * ```
 *
 * @privateRemarks
 * This currently uses the schema summary format, but that could be changed to something more human readable (particularly if the encoded format becomes less human readable).
 * This intentionally does not leak the format types in the API.
 *
 * Public API surface uses "persisted" terminology while internally we use "stored".
 * @alpha
 */
export function extractPersistedSchema(
	schema: ImplicitFieldSchema,
	minVersionForCollab: OldestSupportedClientVersion,
	includeStaged: (upgrade: SchemaUpgrade) => boolean,
): JsonCompatible {
	const stored = toStoredSchema(schema, {
		includeStaged,
		includeStagedOptional: includeStaged,
	});
	return encodeStoredSchema(stored, minVersionForCollab);
}

/**
 * Encodes a stored schema after the caller has selected the allowed types.
 */
export function encodeStoredSchema(
	stored: TreeStoredSchema,
	minVersionForCollab: OldestSupportedClientVersion,
): JsonCompatible {
	const codec = schemaCodecBuilder.build({
		minVersionForCollab,
		jsonValidator: FormatValidatorNoOp,
	});
	return codec.encode(stored) as JsonCompatible;
}

/**
 * Reports the ability of the provided view schema (`view`) to view and/or upgrade a persisted stored schema.
 *
 * @remarks
 * Uses the same schema compatibility checks as {@link TreeView.compatibility} for a document using `persisted` and a view configured with `view` and the default restrictive staged upgrade policy.
 *
 * Schema metadata does not affect compatibility.
 *
 * This function does not accept a staged upgrade policy, nor does it inspect document content.
 *
 * This compares schema constraints available in the persisted format.
 *
 * Staging annotations are available from the view, but are not reconstructed from persisted input.
 * It also uses the persisted format so that this API can be used in tests to compare against saved schema from previous versions of the application.
 *
 * @param persisted - The persisted stored schema of a document.
 * Typically persisted alongside the data and assumed to describe that data.
 * @param view - The view schema being evaluated.
 * This function assumes the a stored schema derived from this view would be generated with the default restrictive staged upgrade policy.
 * @param options - {@link ICodecOptions} used when parsing the provided schema.
 *
 * @returns The compatibility status that a {@link TreeView} using `view` would report for the persisted stored schema.
 * As with {@link SchemaCompatibilityStatusBeta}, check `view` to determine whether the document is accessible
 * and `upgrade` to determine whether a schema upgrade is permitted.
 * Each failed result includes its own `incompatibilities` to explain what prevents that operation.
 * The status omits `canInitialize` because this function compares schemas without opening a document.
 *
 * @example
 * An application could use {@link extractPersistedSchema} to generate a `schema.json` file for various versions of the app,
 * then test that documents using those schemas can be upgraded to work with the current schema using a test like:
 * ```typescript
 * assert(
 * 	comparePersistedSchema(
 * 		require("./schema.json"),
 * 		MySchema,
 * 		{ jsonValidator: typeboxValidator },
 * 	).canUpgrade,
 * );
 * ```
 * @alpha
 */
export function comparePersistedSchema(
	persisted: JsonCompatible,
	view: ImplicitFieldSchema,
	options: ICodecOptions,
): Omit<SchemaCompatibilityStatusBeta, "canInitialize"> {
	const schemaCodec = schemaCodecBuilder.buildDecoder(options);
	const stored = schemaCodec.decode(persisted);
	const config = new TreeViewConfigurationAlpha({
		schema: normalizeFieldSchema(view),
	});
	return checkSchemaCompatibility(config, stored);
}
