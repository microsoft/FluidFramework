/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { IFluidHandle } from "@fluidframework/core-interfaces";
import { assert, fail, unreachableCase } from "@fluidframework/core-utils/internal";
import { isFluidHandle } from "@fluidframework/runtime-utils/internal";
import { usageError } from "@fluidframework/telemetry-utils/internal";

import {
	EmptyKey,
	forEachField,
	inCursorField,
	LeafNodeStoredSchema,
	mapCursorField,
	ObjectNodeStoredSchema,
	type FieldKey,
	type ITreeCursor,
	type TreeNodeSchemaIdentifier,
	type TreeNodeStoredSchema,
	type TreeTypeSet,
} from "../../core/index.js";
import { FieldKinds, valueSchemaAllows } from "../../feature-libraries/index.js";
import { cloneWithReplacements } from "../../util/index.js";
import type { TreeNodeSchema, TreeLeafValue } from "../core/index.js";
import {
	booleanSchema,
	handleSchema,
	nullSchema,
	numberSchema,
	stringSchema,
} from "../leafNodeSchema.js";
import { isObjectNodeSchema } from "../node-kinds/index.js";

import type { UntypedTreeViewAlpha } from "./tree.js";

/**
 * Options for how to interpret or encode a tree when schema information is available.
 * @beta
 * @input
 */
export interface TreeEncodingOptions<TKeyOptions = KeyEncodingOptions> {
	/**
	 * How to handle field keys.
	 * @remarks
	 * Has no effect on {@link NodeKind}s other than {@link NodeKind.Object}.
	 *
	 * {@link ObjectSchemaOptions.allowUnknownOptionalFields|Unknown optional field} will be omitted when using property keys.
	 * @defaultValue {@link KeyEncodingOptions.usePropertyKeys}.
	 */
	readonly keys?: TKeyOptions;
}

/**
 * Options for how to interpret a tree when schema information is available.
 * @alpha
 * @input
 */
export type TreeParsingOptions = TreeEncodingOptions<
	KeyEncodingOptions.usePropertyKeys | KeyEncodingOptions.knownStoredKeys
>;

/**
 * Options for importing a tree.
 * @remarks
 * To import with {@link KeyEncodingOptions.allStoredKeys}, also provide `view`: a view of the document that the tree is for.
 * The tree must then agree with the stored schema of this document, and can be inserted into that document.
 * The tree can then contain the {@link ObjectSchemaOptions.allowUnknownOptionalFields | unknown optional fields} that this stored schema allows.
 *
 * The view must be able to view its document (see {@link SchemaCompatibilityStatus.canView}).
 * The import must use the same schema objects as the view.
 * Each node schema in the schema that you give to the import must come from the {@link TreeViewConfiguration} of the view.
 * If you give a different schema object that has the same identifier, the import throws an error.
 * This occurs also if the two schema objects define the same schema.
 *
 * To get the view of a node in a document, use `TreeAlpha.context(node)` and check {@link TreeContextAlpha.isView | isView()}.
 * @alpha
 * @input
 */
export type TreeImportOptions =
	| (TreeParsingOptions & {
			/**
			 * Allowed only with {@link KeyEncodingOptions.allStoredKeys}.
			 */
			readonly view?: never;
	  })
	| (Required<TreeEncodingOptions<KeyEncodingOptions.allStoredKeys>> & {
			/**
			 * A view of the document that the tree is for.
			 */
			readonly view: UntypedTreeViewAlpha;
	  });

/**
 * Decides if an export includes a field of a node. It can also give a filter for the content of that field.
 * @param parentSchemaIdentifier - The {@link TreeNodeSchemaCore.identifier | identifier} of the schema of the node that has the field.
 * Content in {@link ObjectSchemaOptions.allowUnknownOptionalFields | unknown optional fields} can have a schema that is not in the view schema.
 * @param storedKey - The {@link SimpleObjectFieldSchema.storedKey | stored key} of the field.
 * For map nodes and record nodes, this is the key of the entry.
 * For array nodes, this is the empty string, and the field contains all the elements of the array.
 * If the filter omits this field, the result has an empty array of elements.
 * @returns `false` to omit the field.
 * `true` to include the field with all of its content.
 * Otherwise, the filter to use for the fields of the nodes in this field.
 * A leaf node has no fields, so the result always includes the value of a leaf node in full.
 * @remarks
 * The export calls the filter one time for each field of each node that it visits.
 * For an array node, the export calls the filter one time, for the field that contains all the elements.
 *
 * While the filter runs, it can read the tree, but it must not edit the tree.
 *
 * The filter uses stored keys, regardless of the {@link KeyEncodingOptions} used for the keys of the tree.
 * With {@link KeyEncodingOptions.allStoredKeys}, this lets the filter also select unknown optional fields.
 * The other key options omit unknown optional fields before the export calls the filter.
 */
export type TreeFieldFilter = (
	parentSchemaIdentifier: string,
	storedKey: string,
) => TreeFieldFilter | boolean;

/**
 * Options for how to encode keys in a tree.
 * @beta
 * @input
 */
export enum KeyEncodingOptions {
	/**
	 * Use property keys.
	 * @remarks
	 * Supported for import and export.
	 * {@link ObjectSchemaOptions.allowUnknownOptionalFields|Unknown optional fields} will be omitted when using property keys.
	 */
	usePropertyKeys = "usePropertyKeys",
	/**
	 * Use stored keys, and include {@link ObjectSchemaOptions.allowUnknownOptionalFields|Unknown optional fields}.
	 * @remarks
	 * Supported for import and export.
	 * For import, also provide a view (see {@link TreeImportOptions}).
	 */
	allStoredKeys = "allStoredKeys",
	/**
	 * Use stored keys but do not include {@link ObjectSchemaOptions.allowUnknownOptionalFields | unknown optional fields}.
	 * @remarks
	 * Supported for import and export.
	 * For export, this omits unknown optional fields.
	 * For import, any unexpected fields are errors, regardless of {@link ObjectSchemaOptions.allowUnknownOptionalFields}.
	 */
	knownStoredKeys = "knownStoredKeys",
}

/**
 * Options for how to interpret a `ConciseTree<TCustom>` without relying on schema.
 */
export interface SchemalessParseOptions {
	/**
	 * Converts stored keys into whatever key the tree is using in its encoding.
	 */
	keyConverter?: {
		parse(type: string, inputKey: string): FieldKey;
		encode(type: string, key: FieldKey): string;
	};
}

/**
 * Tree representation with fields as properties and customized handle and child representations.
 */
export type CustomTree<TChild> = CustomTreeNode<TChild> | CustomTreeValue;

/**
 * TreeLeafValue except the handle type is customized.
 */
export type CustomTreeValue = TreeLeafValue;

/**
 * Tree node representation with fields as properties and customized child representation.
 */
export type CustomTreeNode<TChild> = TChild[] | { [key: string]: TChild };

/**
 * Builds an {@link CustomTree} from a cursor in Nodes mode.
 *
 * @param reader - The cursor to read from.
 * @param options - Options for how to interpret the tree.
 * @param storedSchema - Schema which the cursor must comply with.
 * Must be be possible to map to a view schema (mainly that sequences can only occur in the special ArrayNode pattern).
 * Must include even unknown optional fields.
 * @param schema - View schema used to derive the property keys for fields when `options` selects them via {@link TreeEncodingOptions.useStoredKeys}.
 * @param childHandler - Function to handle children of the cursor.
 * @param filter - Selects which fields to include. If `undefined`, all fields are included.
 *
 * @remarks
 * This can handle unknown optional fields only because they are included in the `storedSchema` and `schema` is only needed when using property keys, which also skips unknown optional fields.
 */
export function customFromCursor<TChild>(
	reader: ITreeCursor,
	options: Required<TreeEncodingOptions>,
	storedSchema: ReadonlyMap<string, TreeNodeStoredSchema>,
	schema: ReadonlyMap<string, TreeNodeSchema>,
	childHandler: (
		reader: ITreeCursor,
		options: Required<TreeEncodingOptions>,
		storedSchema: ReadonlyMap<string, TreeNodeStoredSchema>,
		schema: ReadonlyMap<string, TreeNodeSchema>,
		filter?: TreeFieldFilter,
	) => TChild,
	filter?: TreeFieldFilter,
): CustomTree<TChild> {
	const type = reader.type;
	const value = reader.value;

	switch (type) {
		case numberSchema.identifier:
		case booleanSchema.identifier:
		case nullSchema.identifier:
		case stringSchema.identifier: {
			assert(value !== undefined, 0xa50 /* out of schema: missing value */);
			assert(!isFluidHandle(value), 0xa51 /* out of schema: unexpected FluidHandle */);
			return value;
		}
		case handleSchema.identifier: {
			assert(value !== undefined, 0xa52 /* out of schema: missing value */);
			assert(isFluidHandle(value), 0xa53 /* out of schema: expected FluidHandle */);
			return value;
		}
		default: {
			assert(value === undefined, 0xa54 /* out of schema: unexpected value */);
			const nodeSchema =
				storedSchema.get(type) ?? fail(0xb2e /* missing schema for type in cursor */);
			const arrayTypes = tryStoredSchemaAsArray(nodeSchema);

			if (arrayTypes === undefined) {
				const fields: Record<string, TChild> = {};
				forEachField(reader, () => {
					assert(reader.getFieldLength() === 1, 0xa19 /* invalid children number */);
					const storedKey = reader.getFieldKey();
					const key = getKeyFromOptions(options.keys, type, storedKey, schema);
					if (key === undefined) {
						// Skip unknown optional fields when using property keys or only known stored keys.
						return;
					}
					const childFilter = filterField(filter, type, storedKey);
					if (childFilter === false) {
						return;
					}

					reader.enterNode(0);
					fields[key] = childHandler(reader, options, storedSchema, schema, childFilter);
					reader.exitNode();
				});
				return fields;
			} else {
				const childFilter = filterField(filter, type, EmptyKey);
				if (childFilter === false) {
					return [];
				}
				const fields = inCursorField(reader, EmptyKey, () =>
					mapCursorField(reader, () =>
						childHandler(reader, options, storedSchema, schema, childFilter),
					),
				);
				return fields;
			}
		}
	}
}

/**
 * Applies `filter` to the field `storedKey` of a node.
 * @returns `false` if the field is omitted.
 * Otherwise, the filter for the content of the field, or `undefined` to include all of the content.
 */
function filterField(
	filter: TreeFieldFilter | undefined,
	parentSchemaIdentifier: string,
	storedKey: string,
): TreeFieldFilter | false | undefined {
	if (filter === undefined) {
		return undefined;
	}
	const childFilter = filter(parentSchemaIdentifier, storedKey);
	return childFilter === true ? undefined : childFilter;
}

/**
 * Returns the key if one should be used, and undefined if the field should be omitted/skipped.
 *
 * @param schema - Collection of known view schema.
 * If `options` is not `KeyEncodingOptions.allStoredKeys`, this must provide the schema for the `type`.
 * Note that if using this to perform a recursive walk, and `schema` has all view schema reachable from the starting type,
 * then it should be safe to use the same schema map on every invocation since types missing from it will only be
 * encountered after traversing unknown optional fields which for which this will return undefined.
 *
 * @remarks
 * Asserts that if encountering an unknown optional field, the schema allows them.
 * This is not robustly validated in all cases: when in allStoredKeys, it is not checked
 * (since the view schema might not even be available).
 */
function getKeyFromOptions(
	options: KeyEncodingOptions,
	type: TreeNodeSchemaIdentifier,
	storedKey: FieldKey,
	schema: ReadonlyMap<string, TreeNodeSchema>,
): string | undefined {
	switch (options) {
		case KeyEncodingOptions.allStoredKeys: {
			// Since this case might be inside of an unknown optional field,
			// it must not depend on there being a view schema.
			// Fortunately, its possible to implement this case without one.
			return storedKey;
		}
		case KeyEncodingOptions.usePropertyKeys:
		case KeyEncodingOptions.knownStoredKeys: {
			// Both these cases avoid traversing into unknown optional fields,
			// so a view schema should be available.
			const viewSchema =
				schema.get(type) ?? fail(0xbff /* missing schema for type in cursor */);
			if (isObjectNodeSchema(viewSchema)) {
				const propertyKey = viewSchema.storedKeyToPropertyKey.get(storedKey);
				if (propertyKey === undefined) {
					assert(
						viewSchema.allowUnknownOptionalFields,
						0xc00 /* found unknown field where not allowed */,
					);
					// Skip unknown optional fields when using property keys or only known stored keys.
					return undefined;
				} else {
					return options === KeyEncodingOptions.usePropertyKeys ? propertyKey : storedKey;
				}
			} else {
				return storedKey;
			}
		}
		default: {
			unreachableCase(options);
		}
	}
}

/**
 * Builds an {@link CustomTree} from a cursor in Nodes mode.
 * @remarks
 * Uses stored keys and stored schema.
 */
export function customFromCursorStored<TChild>(
	reader: ITreeCursor,
	schema: ReadonlyMap<TreeNodeSchemaIdentifier, TreeNodeStoredSchema>,
	childHandler: (
		reader: ITreeCursor,
		schema: ReadonlyMap<TreeNodeSchemaIdentifier, TreeNodeStoredSchema>,
	) => TChild,
): CustomTree<TChild> {
	const type = reader.type;
	const nodeSchema = schema.get(type) ?? fail(0xb30 /* missing schema for type in cursor */);

	if (nodeSchema instanceof LeafNodeStoredSchema) {
		assert(valueSchemaAllows(nodeSchema.leafValue, reader.value), 0xa9c /* invalid value */);
		return reader.value;
	}

	assert(reader.value === undefined, 0xa9d /* out of schema: unexpected value */);

	const arrayTypes = tryStoredSchemaAsArray(nodeSchema);
	if (arrayTypes !== undefined) {
		const field = inCursorField(reader, EmptyKey, () =>
			mapCursorField(reader, () => childHandler(reader, schema)),
		);
		return field;
	}

	const fields: Record<string, TChild> = {};
	forEachField(reader, () => {
		const children = mapCursorField(reader, () => childHandler(reader, schema));
		if (children.length === 1) {
			const storedKey = reader.getFieldKey();
			// Length is checked above.
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			fields[storedKey] = children[0]!;
		} else {
			assert(children.length === 0, 0xa9e /* invalid children number */);
		}
	});
	return fields;
}

/**
 * Checks if `schema` could correspond to a simple-tree array node.
 * If it is an array schema, returns the allowed types for the array field.
 * Otherwise returns `undefined`.
 * @remarks
 * If the schema was defined by the public API, this will be accurate since there is no way to define an object node with a sequence field.
 */
export function tryStoredSchemaAsArray(schema: TreeNodeStoredSchema): TreeTypeSet | undefined {
	if (schema instanceof ObjectNodeStoredSchema) {
		const empty = schema.getFieldSchema(EmptyKey);
		if (empty.kind === FieldKinds.sequence.identifier) {
			// This assert can only be hit by schema created not using the public API surface.
			// If at some point this case needs to be tolerated, it can be replaced by "return undefined"
			assert(schema.objectNodeFields.size === 1, 0xa9f /* invalid schema */);
			return empty.types;
		}
	}
}

/**
 * Options for how to transcode handles.
 * @remarks
 * Can be applied using {@link replaceHandles}.
 * @alpha
 */
export type HandleConverter<TCustom> = (data: IFluidHandle) => TCustom;

/**
 * Clones tree, replacing any handles.
 * @remarks
 * This can be useful converting data containing handles to JSON compatible formats,
 * or just asserting that data does not contain handles.
 *
 * Reversing this replacement depends on how the replacer encodes handles, and can often be impossible if the replacer
 * does not have all the necessary context to restore the handles
 * (e.g. if the handles are something insufficiently descriptive,
 * if data referenced by the handle got garbage collected,
 * if the encoded form of the handle can't be differentiated from other data,
 * or the replacer doesn't have access to the correct Fluid container to to restore them from).
 *
 * Code attempting to reverse this replacement may want to use {@link cloneWithReplacements}.
 * @alpha
 */
export function replaceHandles<T>(tree: unknown, replacer: HandleConverter<T>): unknown {
	return cloneWithReplacements(tree, "", (key, value) => {
		// eslint-disable-next-line unicorn/prefer-ternary
		if (isFluidHandle(value)) {
			return { clone: false, value: replacer(value) };
		} else {
			return { clone: true, value };
		}
	});
}

/**
 * Throws a `UsageError` indicating that a type is unknown in the current context.
 */
export function unknownTypeError(type: string): never {
	throw usageError(
		0xee2 /* Failed to parse tree due to occurrence of type {…} which is not defined in this context. */,
		() =>
			`Failed to parse tree due to occurrence of type ${JSON.stringify(type)} which is not defined in this context.`,
	);
}
