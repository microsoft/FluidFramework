/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, fail, oob, unreachableCase } from "@fluidframework/core-utils/internal";
import { UsageError } from "@fluidframework/telemetry-utils/internal";

import type { SchemaVersions } from "../../core/index.js";
import { getOrCreate } from "../../util/index.js";
import type { MakeNominal } from "../../util/index.js";
import {
	type AllowedTypesFullEvaluated,
	NodeKind,
	StagedSchemaUpgradePolicy,
	type TreeNodeSchema,
} from "../core/index.js";
import { type FieldSchemaAlpha, type ImplicitFieldSchema, FieldKind } from "../fieldSchema.js";
import {
	isArrayNodeSchema,
	isMapNodeSchema,
	isObjectNodeSchema,
	isRecordNodeSchema,
	type ArrayNodeSchema,
	type MapNodeSchema,
	type ObjectNodeSchema,
	type RecordNodeSchema,
} from "../node-kinds/index.js";
import type { SchemaType, SimpleNodeSchema } from "../simpleSchema.js";
import { toUnhydratedSchema, transformSimpleSchema } from "../toStoredSchema.js";
import { getRootSchemaDerivedData, toInitialSchema, type TreeSchema } from "../treeSchema.js";
import { walkFieldSchema } from "../walkFieldSchema.js";

import { SchemaIdentityInternal, type SchemaIdentity } from "./schemaIdentity.js";

/**
 * Options when constructing a tree view.
 * @public
 */
export interface ITreeConfigurationOptions {
	/**
	 * If `true`, the tree will perform additional validation of content against its stored schema
	 * and throw an error if the new content doesn't match the expected schema.
	 *
	 * @defaultValue `false`.
	 *
	 * @remarks
	 * Currently most cases already have some schema validation, so this is mainly for additional validation which may be useful when debugging issues,
	 * working with untyped APIs, or when the small performance overhead is a non-issue.
	 *
	 * Enabling schema validation has a performance penalty when inserting new content into the tree because
	 * additional checks are done. Enable this option only in scenarios where you are ok with that operation being a
	 * bit slower.
	 *
	 * For additional validation in more cases, see {@link ForestTypeExpensiveDebug}.
	 */
	enableSchemaValidation?: boolean;

	/**
	 * A flag used to opt into strict rules ensuring that the schema avoids cases which can make the type of nodes ambiguous when importing or exporting data.
	 * @defaultValue `false`.
	 *
	 * @remarks
	 * When this is true, it ensures that the compile time type safety for data when constructing nodes is sufficient to ensure that the runtime behavior will not give node data ambiguity errors.
	 *
	 * This ensures that the canonical JSON-like representation of all unions in the tree are lossless and unambiguous.
	 * This canonical JSON-like representation consists of arrays, plain old JavaScript objects with string keys, booleans, numbers (excluding NaN, -0 and infinities), strings, null and {@link @fluidframework/core-interfaces#IFluidHandle}s.
	 * It is compatible with the node creation APIs (such as schema class constructors) and is also compatible with JSON assuming any IFluidHandles get special handling (since they are not JSON compatible).
	 * Currently these cases can cause ambiguity in a union:
	 *
	 * - More than one ArrayNode type: it's impossible to tell which array type is intended in the case of empty arrays (`[]`).
	 *
	 * - More than one MapNode type: it's impossible to tell which map type is intended in the case of an empty map (`{}`).
	 *
	 * - Both a MapNode and an ArrayNode: this case is not a problem for the canonical JSON representation, but is an issue when constructing from an Iterable, which is supported for both MapNode and ArrayNode.
	 *
	 * - Both a MapNode and an ObjectNode: when the input is valid for the ObjectNode, the current parser always considers it ambiguous with being a MapNode.
	 *
	 * - ObjectNodes which have fields (required or optional) which include all required fields of another ObjectNode: currently each ObjectNode is differentiated by the presence of its required fields.
	 *
	 * This check is conservative: some complex cases may error if the current simple algorithm cannot show no ambiguity is possible.
	 * This check may become more permissive over time.
	 *
	 * @example Ambiguous schema (with `preventAmbiguity: false`), and how to disambiguate it using {@link Unhydrated} nodes:
	 * ```typescript
	 * const schemaFactory = new SchemaFactory("com.example");
	 * class Feet extends schemaFactory.object("Feet", { length: schemaFactory.number }) {}
	 * class Meters extends schemaFactory.object("Meters", { length: schemaFactory.number }) {}
	 * const config = new TreeViewConfiguration({
	 * 	// This combination of schemas can lead to ambiguous cases and will error if `preventAmbiguity` is true.
	 * 	schema: [Feet, Meters],
	 * 	preventAmbiguity: false,
	 * });
	 * const view = tree.viewWith(config);
	 * // This is invalid since it is ambiguous which type of node is being constructed:
	 * // view.initialize({ length: 5 });
	 * // To work, an explicit type can be provided by using an {@link Unhydrated} Node:
	 * view.initialize(new Meters({ length: 5 }));
	 * ```
	 *
	 * @example Schema disambiguated by adjusting field names, validated with `preventAmbiguity: true:`
	 * ```typescript
	 * const schemaFactory = new SchemaFactory("com.example");
	 * class Feet extends schemaFactory.object("Feet", { length: schemaFactory.number }) {}
	 * class Meters extends schemaFactory.object("Meters", {
	 * 	// To avoid ambiguity when parsing unions of Feet and Meters, this renames the length field to "meters".
	 * 	// To preserve compatibility with existing data from the ambiguous case,
	 * 	// `{ key: "length" }` is set, so when persisted in the tree "length" is used as the field name.
	 * 	meters: schemaFactory.required(schemaFactory.number, { key: "length" }),
	 * }) {}
	 * const config = new TreeViewConfiguration({
	 * 	// This combination of schemas is not ambiguous because `Feet` and `Meters` have different required keys.
	 * 	schema: [Feet, Meters],
	 * 	preventAmbiguity: true,
	 * });
	 * const view = tree.viewWith(config);
	 * // This now works, since the field is sufficient to determine this is a `Meters` node.
	 * view.initialize({ meters: 5 });
	 * ```
	 *
	 * @privateRemarks
	 * In the future, we can support lossless round tripping via the canonical JSON-like representation above when unambiguous.
	 * This could be done via methods added to `Tree` to export and import such objects, which would give us a place to explicitly define the type of this representation.
	 *
	 * To make this more permissive in the future we can:
	 *
	 * - Make unhydratedFlexTreeFromInsertable more permissive (ex: allow disambiguation based on leaf type)
	 * - Update this check to more tightly match unhydratedFlexTreeFromInsertable
	 * - Add options to help schema authors disambiguate their types, such as "constant fields" which are not persisted, and always have a constant value.
	 *
	 * The above examples exist in executable form in this files tests, and should be updated there then copied back here.
	 */
	readonly preventAmbiguity?: boolean;
}

const defaultTreeConfigurationOptions: Required<ITreeConfigurationOptions> = {
	enableSchemaValidation: false,
	preventAmbiguity: false,
};

/**
 * Property-bag configuration for {@link TreeViewConfiguration} construction.
 * @public
 */
export interface ITreeViewConfiguration<
	TSchema extends ImplicitFieldSchema = ImplicitFieldSchema,
> extends ITreeConfigurationOptions {
	/**
	 * The schema which the application wants to view the tree with.
	 * @remarks
	 * Use {@link SchemaFactory} to construct the schema.
	 * Changes to this schema between different versions have important compatibility implications.
	 * See the {@link https://fluidframework.com/docs/data-structures/tree/schema-evolution | documentation on schema evolution} for more details.
	 */
	readonly schema: TSchema;
}

/**
 * Property-bag configuration for {@link TreeViewConfigurationAlpha} construction.
 * @input
 * @alpha
 */
export interface ITreeViewConfigurationAlpha<
	TSchema extends ImplicitFieldSchema = ImplicitFieldSchema,
> extends ITreeViewConfiguration<TSchema> {
	/**
	 * Automatically upgrades the stored schema after a schema change makes the view incompatible, if a permitted upgrade can restore compatibility.
	 * @remarks
	 * After a view is opened or initialized, another client can change the stored schema and make that view incompatible.
	 * Set this option to `true` to restore compatibility without an application call to {@link TreeView.upgradeSchema}.
	 * This option only handles later schema changes; use {@link (TreeViewAlpha:namespace).openExisting} or {@link (TreeViewAlpha:namespace).initializeNew} to open or initialize the view.
	 *
	 * To avoid editing during event callbacks and to let pending runtime disposal finish, the upgrade runs in a later task after the schema change.
	 * Until that task runs, event listeners can observe an incompatible view and must check {@link TreeView.compatibility} before reading the root.
	 * If the upgrade restores compatibility, it raises another {@link TreeViewEvents.schemaChanged} event followed by {@link TreeViewEvents.rootChanged}, so listeners can read the root again.
	 *
	 * Before applying an upgrade, the view rechecks compatibility and uses the configured staged upgrade policy.
	 * It leaves already-viewable schemas and schemas that cannot be upgraded unchanged; in the latter case, the application must handle the incompatibility.
	 * An applied upgrade changes the shared document and can affect other clients.
	 *
	 * The option applies for the lifetime of the view: disposing the view or its owning runtime cancels any pending upgrade.
	 * Forked views inherit the setting and handle schema changes on their own branches.
	 * If an automatic upgrade fails, the failure is reported through telemetry and the view remains in a failed state rather than throwing from the queued task.
	 * @defaultValue `false`
	 */
	readonly autoUpgradeSchema?: boolean;

	/**
	 * Policy selecting staged schema upgrades to enable when initializing or upgrading a document.
	 *
	 * @remarks
	 * Use this policy to control which staged upgrades this client may enable, for example based on a feature flag.
	 *
	 * @see {@link SchemaStaticsBeta.staged} and {@link SchemaStaticsAlpha.stagedOptional} for what enabling each kind of upgrade permits.
	 *
	 * @defaultValue {@link StagedSchemaUpgradePolicyFactory.restrictive}
	 *
	 * @example Enabling specific staged upgrades
	 * ```typescript
	 * const config = new TreeViewConfigurationAlpha({
	 *   schema: MySchema,
	 *   stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(myUpgrade),
	 * });
	 * ```
	 */
	readonly stagedUpgradePolicy?: StagedSchemaUpgradePolicy;

	/**
	 * Specifies the schema identity for runtime hashing and application-defined versions.
	 *
	 * @remarks
	 * {@link identifySchema} provides application-defined versions only,
	 * while {@link identifySchemaWithHash} also enables hash checks and hash telemetry.
	 * {@link SchemaVersions} describes application version requirements and upgrade rules.
	 */
	readonly schemaIdentity?: SchemaIdentity;
}

/**
 * Configuration for {@link ViewableTree.viewWith}.
 *
 * @see {@link TreeViewConfigurationAlpha} for additional alpha APIs
 * @see {@link (asAlpha:4)} to access alpha APIs on this configuration
 *
 * @sealed @public
 */
export class TreeViewConfiguration<
	const TSchema extends ImplicitFieldSchema = ImplicitFieldSchema,
> implements Required<ITreeViewConfiguration<TSchema>>
{
	protected _typeCheck!: MakeNominal;

	/**
	 * {@inheritDoc ITreeViewConfiguration.schema}
	 */
	public readonly schema!: TSchema;

	/**
	 * {@inheritDoc ITreeConfigurationOptions.enableSchemaValidation}
	 */
	public readonly enableSchemaValidation!: boolean;

	/**
	 * {@inheritDoc ITreeConfigurationOptions.preventAmbiguity}
	 */
	public readonly preventAmbiguity!: boolean;

	/**
	 * Construct a new {@link TreeViewConfiguration}.
	 *
	 * @param props - Property bag of configuration options.
	 *
	 * @remarks
	 * Performing this construction deeply validates the provided schema.
	 * This means that when this constructor is called, all {@link LazyItem} {@link TreeNodeSchema} references will be evaluated (using {@link evaluateLazySchema}).
	 * This means that the declarations for all transitively reachable {@link TreeNodeSchema} must be available at this time.
	 *
	 * For example, a schema reachable from this configuration cannot reference this configuration during its declaration,
	 * since this would be a cyclic dependency that will cause an error when constructing this configuration.
	 */
	public constructor(props: ITreeViewConfiguration<TSchema>) {
		if (this.constructor === TreeViewConfiguration) {
			// Ensure all TreeViewConfiguration instances are actually TreeViewConfigurationAlpha, allowing `asAlpha` to work correctly.
			// If everything in TreeViewConfigurationAlpha is stabilized and this is removed, the `!` on the properties above should be removed to restore better type safety.
			return new TreeViewConfigurationAlpha(props);
		}
		assert(
			// The type cast here is needed to avoid this assert narrowing "this" to never, breaking the code below.
			(this.constructor as unknown) === TreeViewConfigurationAlpha,
			0xc9e /* Invalid configuration class constructed. */,
		);

		const config = { ...defaultTreeConfigurationOptions, ...props };
		this.schema = config.schema;
		this.enableSchemaValidation = config.enableSchemaValidation;
		this.preventAmbiguity = config.preventAmbiguity;

		// Collect ambiguity errors so validation failures encountered during this walk take priority.
		// Reachable identifier uniqueness is checked later when the derived root graph is requested.
		const ambiguityErrors: string[] = [];

		// Configuration-specific validation must visit every field, independently of cached component data.
		walkFieldSchema(config.schema, {
			allowedTypes({ types }: AllowedTypesFullEvaluated): void {
				checkUnion(
					types.map((t) => t.type),
					config.preventAmbiguity,
					ambiguityErrors,
				);
			},
		});

		if (ambiguityErrors.length > 0) {
			// Duplicate errors are common since when two types conflict, both orders error:
			const deduplicated = new Set(ambiguityErrors);
			throw new UsageError(`Ambiguous schema found:\n${[...deduplicated].join("\n")}`);
		}
	}
}

/**
 * {@link TreeViewConfiguration} extended with some alpha APIs.
 *
 * @see {@link (asAlpha:4)} to access these APIs on an existing {@link TreeViewConfiguration}
 *
 * @sealed @alpha
 */
export class TreeViewConfigurationAlpha<
		const TSchema extends ImplicitFieldSchema = ImplicitFieldSchema,
	>
	extends TreeViewConfiguration<TSchema>
	implements TreeSchema
{
	public readonly root: FieldSchemaAlpha;
	public readonly definitions: ReadonlyMap<
		string,
		SimpleNodeSchema<SchemaType.View> & TreeNodeSchema
	>;

	/**
	 * {@inheritDoc ITreeViewConfigurationAlpha.stagedUpgradePolicy}
	 */
	public readonly stagedUpgradePolicy: StagedSchemaUpgradePolicy;

	/**
	 * {@inheritDoc ITreeViewConfigurationAlpha.autoUpgradeSchema}
	 */
	public readonly autoUpgradeSchema: boolean;

	/**
	 * {@inheritDoc ITreeViewConfigurationAlpha.schemaIdentity}
	 */
	public readonly schemaIdentity: ITreeViewConfigurationAlpha["schemaIdentity"];

	/**
	 * Returns the application-defined versions configured through {@link TreeViewConfigurationAlpha.schemaIdentity},
	 * or `undefined` if none were supplied.
	 */
	public get schemaVersion(): SchemaVersions | undefined {
		return this.schemaIdentity?.schemaVersion;
	}

	// TODO: Consider an async creator so identifySchemaWithHashAlpha can use native Web Crypto
	// hashing APIs,
	// saving approximately 2 KB of compressed bundle size.
	// This is worth pursuing if there is another reason to make configuration creation async,
	// rather than introducing async creation solely for the bundle size savings.
	public constructor(props: ITreeViewConfigurationAlpha<TSchema>) {
		super(props);
		const { treeSchema } = getRootSchemaDerivedData(this.schema);
		this.root = treeSchema.root;
		this.definitions = treeSchema.definitions;

		this.stagedUpgradePolicy =
			props.stagedUpgradePolicy ?? StagedSchemaUpgradePolicy.restrictive;
		this.autoUpgradeSchema = props.autoUpgradeSchema ?? false;
		if (props.schemaIdentity !== undefined) {
			this.schemaIdentity = SchemaIdentityInternal.extract(props.schemaIdentity);
		}

		// Eagerly perform these conversions to surface errors sooner.
		toInitialSchema(this.root, this.stagedUpgradePolicy, this.schemaVersion);
		transformSimpleSchema(treeSchema, toUnhydratedSchema);
	}
}

/**
 * Pretty print a set of types for use in error messages.
 */
function formatTypes(allowed: Iterable<TreeNodeSchema>): string {
	// Use JSON.stringify to quote and escape identifiers.
	// Don't just use a single array JSON.stringify since that omits spaces between items
	return `[${Array.from(allowed, (s) => JSON.stringify(s.identifier)).join(", ")}]`;
}

/**
 * Check if union contents are valid (shallowly).
 *
 * @param union - The union of {@link TreeNodeSchema} to check.
 * @param preventAmbiguity - If true, detect cases documented in {@link ITreeConfigurationOptions.preventAmbiguity}, reporting them to `ambiguityErrors`.
 * @param ambiguityErrors - An array into which this function inserts any ambiguity errors, see {@link ITreeConfigurationOptions.preventAmbiguity}.
 *
 * @remarks
 * Includes checks for non-ambiguity errors as well: such as duplicate schemas in the union.
 * Any non-ambiguity errors are thrown as exceptions: `UsageError`s if causable by incorrect API use, and asserts if violating internal invariants.
 */
export function checkUnion(
	union: Iterable<TreeNodeSchema>,
	preventAmbiguity: boolean,
	ambiguityErrors: string[],
): void {
	const checked: Set<TreeNodeSchema> = new Set();
	const maps: MapNodeSchema[] = [];
	const arrays: ArrayNodeSchema[] = [];
	const records: RecordNodeSchema[] = [];
	const objects: ObjectNodeSchema[] = [];

	// Map from key to schema using that key
	const allObjectKeys: Map<string, Set<TreeNodeSchema>> = new Map();

	for (const schema of union) {
		if (checked.has(schema)) {
			throw new UsageError(`Duplicate schema in allowed types: ${schema.identifier}`);
		}
		checked.add(schema);

		switch (schema.kind) {
			case NodeKind.Leaf: {
				// nothing to do
				break;
			}
			case NodeKind.Object: {
				assert(isObjectNodeSchema(schema), 0xbde /* Expected object schema. */);
				objects.push(schema);
				for (const key of schema.fields.keys()) {
					getOrCreate(allObjectKeys, key, () => new Set()).add(schema);
				}
				break;
			}
			case NodeKind.Array: {
				assert(isArrayNodeSchema(schema), 0xbdf /* Expected array schema. */);
				arrays.push(schema);
				break;
			}
			case NodeKind.Map: {
				assert(isMapNodeSchema(schema), 0xbe0 /* Expected map schema. */);
				maps.push(schema);
				break;
			}
			case NodeKind.Record: {
				assert(isRecordNodeSchema(schema), 0xbe1 /* Expected record schema. */);
				records.push(schema);
				break;
			}
			default: {
				unreachableCase(schema.kind);
			}
		}
	}

	if (!preventAmbiguity) {
		// All remaining checks are for the preventAmbiguity case, so skip them if not enabled.
		return;
	}

	if (arrays.length > 1) {
		ambiguityErrors.push(
			`More than one kind of array allowed within union (${formatTypes(arrays)}). This would require type disambiguation which is not supported by arrays during import or export.`,
		);
	}

	if (maps.length > 1) {
		ambiguityErrors.push(
			`More than one kind of map allowed within union (${formatTypes(maps)}). This would require type disambiguation which is not supported by maps during import or export.`,
		);
	}

	if (records.length > 1) {
		ambiguityErrors.push(
			`More than one kind of record allowed within union (${formatTypes(records)}). This would require type disambiguation which is not supported by records during import or export.`,
		);
	}

	if (maps.length > 0 && arrays.length > 0) {
		ambiguityErrors.push(
			`Both a map and an array allowed within union (${formatTypes([...arrays, ...maps])}). Both can be implicitly constructed from iterables like arrays, which are ambiguous when the array is empty.`,
		);
	}

	const nodeKindListEntries = [];
	if (objects.length > 0) {
		nodeKindListEntries.push("objects");
	}
	if (maps.length > 0) {
		nodeKindListEntries.push("maps");
	}
	if (records.length > 0) {
		nodeKindListEntries.push("records");
	}
	if (nodeKindListEntries.length > 1) {
		const nodeKindListString =
			nodeKindListEntries.length === 2
				? `${nodeKindListEntries[0] ?? oob()} and ${nodeKindListEntries[1] ?? oob()}`
				: `${nodeKindListEntries.slice(0, -1).join(", ")}, and ${nodeKindListEntries[nodeKindListEntries.length - 1]}`;
		ambiguityErrors.push(
			`A combination of ${nodeKindListString} is allowed within union (${formatTypes([...objects, ...maps, ...records])}). These can be constructed from objects and can be ambiguous.`,
		);
	}

	// Check for objects which fully overlap:
	for (const schema of objects) {
		// All objects which might be ambiguous relative to `schema`.
		const possiblyAmbiguous = new Set(objects);

		// A schema can't be ambiguous with itself
		possiblyAmbiguous.delete(schema);

		// For each field of schema, remove schema from possiblyAmbiguous that do not have that field
		for (const [key, field] of schema.fields) {
			if (field.kind === FieldKind.Required) {
				const withKey = allObjectKeys.get(key) ?? fail(0xb35 /* missing schema */);
				for (const candidate of possiblyAmbiguous) {
					if (!withKey.has(candidate)) {
						possiblyAmbiguous.delete(candidate);
					}
				}
			}
		}

		if (possiblyAmbiguous.size > 0) {
			// TODO: make this check more permissive.
			// Allow using the type of the field to disambiguate, at least for leaf types.
			// Add "constant" fields which can be used to disambiguate even more cases without adding persisted data: maybe make them optional in constructor?
			// Consider separating unambiguous implicit construction format from constructor arguments at type level, allowing constructor to superset the implicit construction options (ex: optional constant fields).
			// The policy here however must remain at least as conservative as shallowCompatibilityTest in src/simple-tree/unhydratedFlexTreeFromInsertable.ts.

			ambiguityErrors.push(
				`The required fields of ${JSON.stringify(schema.identifier)} are insufficient to differentiate it from the following types: ${formatTypes(possiblyAmbiguous)}. For objects to be considered unambiguous, each must have required fields that do not all occur on any other object in the union.`,
			);
		}
	}
}
