/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { createEmitter } from "@fluid-internal/client-utils";
import type {
	HasListeners,
	IEmitter,
	Listenable,
} from "@fluidframework/core-interfaces/internal";
import { assert, debugAssert } from "@fluidframework/core-utils/internal";
import { tagSchemaArtifacts, UsageError } from "@fluidframework/telemetry-utils/internal";

import {
	anchorSlot,
	rootFieldKey,
	schemaDataIsEmpty,
	type RevertToOptionsAlpha,
	type TreeStoredSchema,
} from "../core/index.js";
import {
	type NodeIdentifierManager,
	defaultSchemaPolicy,
	cursorForMapTreeField,
	Context,
	combineChunks,
	type FlexTreeOptionalField,
	type FlexTreeUnknownUnboxed,
	FieldKinds,
	type FlexTreeRequiredField,
	allowsRepoSuperset,
	compareSchemaVersions,
	SchemaVersionComparison,
} from "../feature-libraries/index.js";
import {
	type ImplicitFieldSchema,
	type SchemaCompatibilityStatusBeta,
	type TreeContextAlpha,
	type TreeViewEvents,
	tryGetTreeNodeForField,
	setField,
	normalizeFieldSchema,
	checkSchemaCompatibility,
	checkGeneratedSchemaCompatibility,
	getRootSchemaDerivedData,
	isSchemaUpgradeAllowed,
	getSchemaUpgradeCandidate,
	type InsertableContent,
	type StagedSchemaUpgradePolicy,
	type TreeViewConfiguration,
	type TreeViewAlpha,
	type InitializeOptions,
	type TreeViewSchemaVersions,
	type InsertableField,
	type ReadableField,
	type ReadSchema,
	type UnsafeUnknownSchema,
	type TreeBranchEvents,
	type VoidTransactionCallbackStatusAlpha,
	type TransactionCallbackStatusAlpha,
	type TransactionVoidResult,
	type TransactionValueResult,
	type RunTransactionParamsAlpha,
	HydratedContext,
	SimpleContextSlot,
	areImplicitFieldSchemaEqual,
	prepareForInsertionContextless,
	type FieldSchema,
	tryDisposeTreeNode,
	type TreeViewConfigurationAlpha,
	toInitialSchema,
	type TreeBranchHistory,
	type TreeLocationResolver,
	type TreeLocation,
	type CapturedTreeLocation,
	type TreeLocationResolution,
	type UntypedTreeViewAlpha,
	type TreeSchema,
	type SchemaUpgrade,
	type StagedUpgradeStatus,
	type ITreeViewConfigurationAlpha,
	SchemaIdentityInternal,
	isObjectNodeSchema,
	FieldKind,
	NodeKind,
	type SchemaType,
	type SimpleObjectFieldSchema,
	type TreeNodeSchema,
	schemaAllowsUnknownTypes,
} from "../simple-tree/index.js";
import {
	type Breakable,
	brand,
	breakingClass,
	disposeSymbol,
	isReadonlyArray,
	type JsonCompatibleReadOnly,
	throwIfBroken,
	type WithBreakable,
} from "../util/index.js";

import { canInitialize, initialize, initializerFromChunk } from "./schematizeTree.js";
import {
	checkAlphaInitialization,
	prepareAlphaInitializeOptions,
} from "./schematizingTreeViewAlpha.js";
import { exportSimpleSchema, getRuntimeSchemaDefinitions } from "./sharedTree.js";
import { type CheckoutBase, TreeCheckout } from "./treeCheckout.js";

/**
 * Gets the {@link TreeContextAlpha.unknownFieldSchemas | unknown field schemas} of `viewSchema` in `storedSchema`.
 * @returns A map from each object node schema in `viewSchema` that has unknown fields
 * to the stored schema of those fields, keyed by stored key.
 * Object node schemas without unknown fields are omitted.
 */
function getUnknownFieldSchemas(
	viewSchema: TreeSchema,
	storedSchema: TreeStoredSchema,
): TreeContextAlpha["unknownFieldSchemas"] {
	const result = new Map<
		TreeNodeSchema,
		ReadonlyMap<string, SimpleObjectFieldSchema<SchemaType.Stored>>
	>();
	const simpleStoredSchema = exportSimpleSchema(storedSchema);
	for (const nodeSchema of viewSchema.definitions.values()) {
		if (!isObjectNodeSchema(nodeSchema) || !nodeSchema.allowUnknownOptionalFields) {
			continue;
		}
		const storedNodeSchema = simpleStoredSchema.definitions.get(nodeSchema.identifier);
		if (storedNodeSchema?.kind !== NodeKind.Object) {
			continue;
		}
		const fields = new Map<string, SimpleObjectFieldSchema<SchemaType.Stored>>();
		for (const [storedKey, fieldSchema] of storedNodeSchema.fields) {
			// Skip fields with no allowed types, such as forbidden fields: they can never have content.
			if (
				!nodeSchema.storedKeyToPropertyKey.has(brand(storedKey)) &&
				fieldSchema.kind === FieldKind.Optional &&
				fieldSchema.simpleAllowedTypes.size > 0
			) {
				fields.set(storedKey, fieldSchema);
			}
		}
		if (fields.size > 0) {
			result.set(nodeSchema, fields);
		}
	}
	return result;
}

/**
 * Creating multiple tree views from the same checkout is not supported. This slot is used to detect if one already
 * exists and error if creating a second.
 */
export const ViewSlot = anchorSlot<TreeContextAlpha>();

/**
 * Whether two results of {@link checkSchemaCompatibility} are equal: they have the same properties, with equal values.
 */
function isSameCompatibility(
	a: ReturnType<typeof checkSchemaCompatibility>,
	b: ReturnType<typeof checkSchemaCompatibility>,
): boolean {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	for (const key of keys) {
		const valueA: unknown = a[key as keyof typeof a];
		const valueB: unknown = b[key as keyof typeof b];
		const same =
			valueA instanceof Map && valueB instanceof Map
				? JSON.stringify([...valueA]) === JSON.stringify([...valueB])
				: JSON.stringify(valueA) === JSON.stringify(valueB);
		if (!same || Object.hasOwn(a, key) !== Object.hasOwn(b, key)) {
			return false;
		}
	}
	return true;
}

function throwIfSchemaIsIncompatible(compatibility: SchemaCompatibilityStatusBeta): void {
	if (compatibility.view.isCompatible) {
		return;
	}

	const resolution = compatibility.canInitialize
		? "The document is uninitialized; call TreeView.initialize() before reading or writing TreeView.root."
		: compatibility.upgrade.isCompatible
			? "The stored schema can be upgraded; call TreeView.upgradeSchema() before reading or writing TreeView.root."
			: "The schemas cannot be upgraded automatically. Use a compatible view schema or explicitly migrate the document schema and data.";
	throw new UsageError(
		`TreeView.root is unavailable because the view schema is incompatible with the stored schema. ${resolution}`,
		tagSchemaArtifacts({
			schemaViewIncompatibilityDetails: JSON.stringify(compatibility.view.incompatibilities),
			schemaUpgradeIncompatibilityDetails: compatibility.upgrade.isCompatible
				? undefined
				: JSON.stringify(compatibility.upgrade.incompatibilities),
		}),
	);
}

/**
 * Implementation of TreeView wrapping a FlexTreeView.
 */
@breakingClass
export class SchematizingSimpleTreeView<
	in out TRootSchema extends ImplicitFieldSchema | UnsafeUnknownSchema,
> implements TreeViewAlpha<TRootSchema>, WithBreakable
{
	/**
	 * This is set to undefined when this object is disposed or the view schema does not support viewing the document's stored schema.
	 *
	 * The view schema may be incompatible with the stored schema. Use `compatibility` to check.
	 */
	#flexTreeContext: Context | undefined;

	/**
	 * Undefined if and only if uninitialized or disposed.
	 */
	#currentCompatibility: SchemaCompatibilityStatusBeta | undefined;
	/**
	 * Cached map of upgrade statuses, computed alongside compatibility.
	 * @remarks Undefined if and only if uninitialized or disposed.
	 */
	#currentEnabledUpgrades: ReadonlyMap<SchemaUpgrade, StagedUpgradeStatus> | undefined;
	/**
	 * Cached {@link SchematizingSimpleTreeView.unknownFieldSchemas}.
	 * @remarks
	 * Computed lazily on first access.
	 * Reset to `undefined` when the stored schema changes or the view is disposed, so the next access recomputes it.
	 */
	#currentUnknownFieldSchemas: TreeContextAlpha["unknownFieldSchemas"] | undefined;
	public readonly events: Listenable<TreeViewEvents & TreeBranchEvents> &
		IEmitter<TreeViewEvents & TreeBranchEvents> &
		HasListeners<TreeViewEvents & TreeBranchEvents> = createEmitter();

	/**
	 * The schema for this view, captured at construction time for compatibility checking.
	 */
	readonly #viewSchema: TreeSchema;
	/**
	 * Stored-schema generation policy from the view configuration, frozen at construction time.
	 */
	readonly #stagedUpgradePolicy: StagedSchemaUpgradePolicy;

	/**
	 * Events to unregister upon flex-tree view disposal.
	 */
	readonly #flexTreeViewUnregisterCallbacks = new Set<() => void>();

	/**
	 * Events to unregister upon disposal.
	 */
	readonly #unregisterCallbacks = new Set<() => void>();

	public disposed = false;
	/**
	 * This is set to true while an edit impacting the document schema is in progress.
	 * This allows suppressing extra rootChanged / schemaChanged events until the edit concludes.
	 * This is useful especially for some initialization edits, since document initialization can involve transient schemas
	 * which are implementation details and should not be exposed to the user.
	 */
	#midUpgrade = false;

	/**
	 * Hydration work deferred until Context has been created.
	 */
	#pendingHydration?: () => void;

	/**
	 * While {@link SchematizingSimpleTreeView.initialize} installs a stored schema generated from a view schema with no staged upgrades,
	 * the stored schema it generated.
	 * @remarks
	 * Every non-empty stored schema installed meanwhile has this schema's node schemas, so compatibility only depends on the root field:
	 * see {@link checkGeneratedSchemaCompatibility}.
	 */
	#initializingSchema: TreeStoredSchema | undefined;

	readonly #rootFieldSchema: FieldSchema;
	public readonly breaker: Breakable;

	public constructor(
		/**
		 * The checkout that supplies the tree content and branch operations for the view.
		 */
		public readonly checkout: CheckoutBase,
		/**
		 * The schema and behavior configuration for the view.
		 */
		public readonly config: TreeViewConfiguration<ReadSchema<TRootSchema>>,
		/**
		 * The manager that generates and stabilizes node identifiers.
		 */
		public readonly nodeKeyManager: NodeIdentifierManager,
		/**
		 * An optional callback to invoke when the view is disposed.
		 */
		private readonly onDispose?: () => void,
		/**
		 * Whether disposing the view also disposes its checkout.
		 * Defaults to the checkout's {@link CheckoutBase.disposesWithView} policy.
		 */
		private readonly disposeCheckoutOnDispose: boolean = checkout.disposesWithView,
	) {
		this.breaker = checkout.breaker;
		if (checkout.forest.anchors.slots.has(ViewSlot)) {
			throw new UsageError("Cannot create a second tree view from the same checkout");
		}
		this.#rootFieldSchema = normalizeFieldSchema(config.schema);

		// All TreeViewConfigurations are TreeViewConfigurationAlpha
		const configAlpha = config as TreeViewConfigurationAlpha<ReadSchema<TRootSchema>>;

		this.#stagedUpgradePolicy = configAlpha.stagedUpgradePolicy;
		const identity =
			configAlpha.schemaIdentity === undefined
				? undefined
				: SchemaIdentityInternal.extract(configAlpha.schemaIdentity);
		if (identity?.expectedHash !== undefined) {
			const { expectedHash, schemaHasher: hasher } = identity;
			assert(hasher !== undefined, 0xde0 /* An expected schema hash requires a hasher. */);
			const actualHash = hasher(
				toInitialSchema(configAlpha.schema, this.#stagedUpgradePolicy),
			);
			if (actualHash !== expectedHash) {
				const versionSuggestion =
					identity.schemaVersion !== undefined && identity.schemaVersion.size > 0
						? " For an intentional schema change, consider increasing the relevant application-defined schema version."
						: "";
				throw new UsageError(
					`Expected schema hash does not match the configured schema. Expected ${JSON.stringify(expectedHash)}, got ${JSON.stringify(actualHash)}.${versionSuggestion}`,
				);
			}
		}
		checkout.forest.anchors.slots.set(ViewSlot, this);

		// Store viewSchema directly from the configuration (TreeViewConfigurationAlpha implements TreeSchema)
		this.#viewSchema = configAlpha;
		this.update();

		this.#unregisterCallbacks.add(
			this.checkout.events.on("changed", (data, getRevertible) => {
				this.events.emit("changed", data, getRevertible);
				this.events.emit("commitApplied", data, getRevertible);
			}),
		);
	}

	public isBranch(): this is UntypedTreeViewAlpha {
		return this.isView();
	}

	public isView(): this is UntypedTreeViewAlpha {
		return true;
	}

	public applyChange(change: JsonCompatibleReadOnly): void {
		this.checkout.applyChange(change);
	}

	public hasRootSchema<TSchema extends ImplicitFieldSchema>(
		schema: TSchema,
	): this is TreeViewAlpha<TSchema> {
		return areImplicitFieldSchemaEqual(this.#rootFieldSchema, schema);
	}

	public get schema(): ReadSchema<TRootSchema> {
		return this.config.schema;
	}

	public get schemaVersion(): TreeViewSchemaVersions {
		return {
			view: this.#viewSchema.schemaVersion,
			stored: this.checkout.storedSchema.schemaVersion,
		};
	}

	// Opt out of `@breakingClass` during validation so the caller can retry on the same view.
	// `runSchemaEdit` still breaks the checkout if initialization fails during the edit.
	@throwIfBroken
	public initialize(content: InsertableField<TRootSchema>, options?: InitializeOptions): void {
		this.ensureUndisposed();

		const compatibility = this.compatibility;
		if (!compatibility.canInitialize) {
			throw new UsageError("Tree cannot be initialized more than once.");
		}

		const transactionOptions =
			options === undefined ? undefined : prepareAlphaInitializeOptions(this, options);
		const schema = toInitialSchema(
			this.config.schema,
			this.#stagedUpgradePolicy,
			this.#viewSchema.schemaVersion,
		);
		const schemaHash = this.computeSchemaHash(schema);

		// Initial schema edits replace the context. Prepare content without it, and hydrate nodes
		// only after the final schema is installed, before exposing the root to event listeners.
		let hydrate: (() => void) | undefined;
		const mapTree = prepareForInsertionContextless(
			content as InsertableContent | undefined,
			this.#rootFieldSchema,
			{
				schema,
				policy: defaultSchemaPolicy,
			},
			this,
			schema.rootFieldSchema,
			(batches, doHydration) => {
				hydrate = () => {
					assert(
						batches.length <= 1,
						0xc75 /* initialize should at most one hydration batch */,
					);
					for (const batch of batches) {
						doHydration(batch, {
							parent: undefined,
							parentField: rootFieldKey,
							parentIndex: 0,
						});
					}
				};
			},
		);

		if (transactionOptions !== undefined) {
			checkAlphaInitialization(this);
		}

		// Reading initial content can run application getters. Recheck before entering the
		// breaking edit scope in case the checkout observed an initialization during preparation.
		if (!canInitialize(this.checkout)) {
			throw new UsageError("Tree cannot be initialized more than once.");
		}

		this.runSchemaEdit(() => {
			assert(this.#pendingHydration === undefined, 0xc74 /* pendingHydration already set */);
			this.#pendingHydration = hydrate;
			this.runTransaction(() => {
				this.#initializingSchema = getRootSchemaDerivedData(this.#viewSchema.root)
					.hasStagedSchema
					? undefined
					: schema;
				try {
					initialize(
						this.checkout,
						schema,
						initializerFromChunk(this.checkout, () => {
							// This must be done after initial schema is set!
							return combineChunks(
								this.checkout.forest.chunkField(
									cursorForMapTreeField(mapTree === undefined ? [] : [mapTree]),
								),
							);
						}),
					);
				} finally {
					this.#initializingSchema = undefined;
				}
			}, transactionOptions);
		});
		if (schemaHash !== undefined) {
			this.breaker.logger?.sendTelemetryEvent({
				eventName: "SchemaInitialized",
				...tagSchemaArtifacts({ schemaHash }),
			});
		}
	}

	public upgradeSchema(): void {
		this.ensureUndisposed();

		const upgradePolicy = this.#stagedUpgradePolicy;
		const storedSchema = this.checkout.storedSchema.clone();
		const newSchema = getSchemaUpgradeCandidate(this.#viewSchema, storedSchema, upgradePolicy);
		// Version ordering can permit non-additive upgrades, which must bypass the checkout's additive-only assertion.
		const isAdditiveSchemaUpgrade = allowsRepoSuperset(
			defaultSchemaPolicy,
			storedSchema,
			newSchema,
		);
		if (!isSchemaUpgradeAllowed(this.#viewSchema, storedSchema, newSchema)) {
			throw new UsageError(
				"Existing stored schema cannot be upgraded to the requested schema (see TreeView.compatibility.canUpgrade).",
				tagSchemaArtifacts({
					schemaUpgradeIncompatibilityDetails: JSON.stringify(
						this.compatibility.upgrade.isCompatible
							? undefined
							: this.compatibility.upgrade.incompatibilities,
					),
				}),
			);
		}
		// Skip an equivalent upgrade only if the current view is already usable.
		if (
			this.compatibility.canView &&
			isAdditiveSchemaUpgrade &&
			allowsRepoSuperset(defaultSchemaPolicy, newSchema, storedSchema) &&
			compareSchemaVersions(storedSchema.schemaVersion, newSchema.schemaVersion) ===
				SchemaVersionComparison.Equal
		) {
			return;
		}

		const schemaHash = this.computeSchemaHash(newSchema);
		this.runSchemaEdit(() =>
			this.checkout.updateSchema(newSchema, isAdditiveSchemaUpgrade ? undefined : true),
		);
		if (schemaHash !== undefined) {
			this.breaker.logger?.sendTelemetryEvent({
				eventName: "SchemaUpgraded",
				...tagSchemaArtifacts({ schemaHash }),
			});
		}
	}

	private computeSchemaHash(schema: TreeStoredSchema): string | undefined {
		const identity = (this.config as Partial<ITreeViewConfigurationAlpha>).schemaIdentity;
		return identity === undefined
			? undefined
			: SchemaIdentityInternal.extract(identity).schemaHasher?.(schema);
	}

	public isStagedUpgradeEnabled(upgrade: SchemaUpgrade): StagedUpgradeStatus {
		if (!this.#currentEnabledUpgrades) {
			this.failDisposed();
		}
		return this.#currentEnabledUpgrades.get(upgrade) ?? "disabled";
	}

	/**
	 * Gets the flex-tree context. Throws when disposed or out of schema.
	 */
	public getFlexTreeContext(): Context {
		this.ensureUndisposed();
		assert(this.#flexTreeContext !== undefined, 0x8c0 /* unexpected getViewOrError */);
		return this.#flexTreeContext;
	}

	public runTransaction<TSuccessValue, TFailureValue>(
		transaction: () => TransactionCallbackStatusAlpha<TSuccessValue, TFailureValue>,
		params?: RunTransactionParamsAlpha,
	): TransactionValueResult<TSuccessValue, TFailureValue>;
	public runTransaction(
		transaction: () => VoidTransactionCallbackStatusAlpha | void,
		params?: RunTransactionParamsAlpha,
	): TransactionVoidResult;
	public runTransaction<TSuccessValue, TFailureValue>(
		transaction: () =>
			| TransactionCallbackStatusAlpha<TSuccessValue, TFailureValue>
			| VoidTransactionCallbackStatusAlpha
			| void,
		params?: RunTransactionParamsAlpha,
	): TransactionValueResult<TSuccessValue, TFailureValue> | TransactionVoidResult {
		this.ensureUndisposed();
		return this.checkout.runTransaction(transaction, params);
	}

	public runTransactionAsync<TSuccessValue, TFailureValue>(
		transaction: () => Promise<TransactionCallbackStatusAlpha<TSuccessValue, TFailureValue>>,
		params?: RunTransactionParamsAlpha,
	): Promise<TransactionValueResult<TSuccessValue, TFailureValue>>;
	public runTransactionAsync(
		transaction: () => Promise<VoidTransactionCallbackStatusAlpha | void>,
		params?: RunTransactionParamsAlpha,
	): Promise<TransactionVoidResult>;
	public async runTransactionAsync<TSuccessValue, TFailureValue>(
		transaction: () => Promise<
			| TransactionCallbackStatusAlpha<TSuccessValue, TFailureValue>
			| VoidTransactionCallbackStatusAlpha
			| void
		>,
		params: RunTransactionParamsAlpha | undefined,
	): Promise<TransactionValueResult<TSuccessValue, TFailureValue> | TransactionVoidResult> {
		this.ensureUndisposed();
		if (this.checkout.transaction.size > 0) {
			// breaker.break() sets brokenBy synchronously before throwing.
			// A plain `throw` inside an async function would be captured as a rejected Promise
			// before @breakingClass could set brokenBy. By setting it here first, the
			// subsequent call to unmountTransaction (also @breakingClass-wrapped) will see the
			// broken state and throw synchronously, propagating out of the outer runTransaction
			// to its caller.
			this.breaker.break(
				new UsageError(
					"An asynchronous transaction cannot be started while another transaction is already in progress.",
				),
			);
		}
		return this.checkout.runTransactionAsync(transaction, params);
	}

	private ensureUndisposed(): void {
		if (this.disposed) {
			this.failDisposed();
		}
	}

	private failDisposed(): never {
		throw new UsageError("Accessed a disposed TreeView.");
	}

	/**
	 * Updates `this.view` and the current compatibility status.
	 * Invoked during initialization and when `this.view` needs to be replaced due to stored schema changes.
	 * Handles re-registering for events to call update in the future.
	 * @remarks
	 * This does not check if the view needs to be replaced, it replaces it unconditionally:
	 * callers should do any checking to detect if it's really needed before calling `update`.
	 * @privateRemarks
	 * This implementation avoids making any edits, which prevents it from being invoked reentrantly.
	 * If implicit initialization (or some other edit) is desired, it should be done outside of this method.
	 */
	private update(): void {
		this.#disposeFlexView();

		this.#currentUnknownFieldSchemas = undefined;
		const compatibility = this.computeCompatibility();
		this.#currentCompatibility = compatibility;

		const anchors = this.checkout.forest.anchors;
		const slots = anchors.slots;

		if (compatibility.view.isCompatible) {
			this.#flexTreeContext = new Context(
				defaultSchemaPolicy,
				this.checkout,
				this.nodeKeyManager,
			);
			assert(!slots.has(SimpleContextSlot), 0xa47 /* extra simple tree context */);
			slots.set(
				SimpleContextSlot,
				new HydratedContext(
					this.#flexTreeContext,
					schemaAllowsUnknownTypes(this.#viewSchema)
						? getRuntimeSchemaDefinitions(
								this.checkout.storedSchema,
								this.#viewSchema.definitions,
							)
						: this.#viewSchema.definitions,
					this.#viewSchema.definitions,
				),
			);

			// Trigger "rootChanged" events if the root changes in the future.
			{
				// Currently there is no good way to do this as FlexTreeField has no events for changes.
				// this.root.on(????)
				// As a workaround for the above, trigger "rootChanged" in "afterBatch".
				// Ideally these events would be just events for changes within the root.
				// TODO: provide a better event: this.view.flexTree.on(????) and/or integrate with with the normal event code paths.

				// Track what the root was before to be able to detect changes.
				// This uses the flex tree root to avoid demanding the simple-tree TreeNode when it might not be hydrated yet.
				let lastRoot: FlexTreeUnknownUnboxed | undefined = (
					this.#flexTreeContext.root as FlexTreeOptionalField
				).content;

				this.#flexTreeViewUnregisterCallbacks.add(
					this.checkout.events.on("afterBatch", () => {
						// In the initialization flow, this event is raised before the correct compatibility w.r.t the new schema is calculated.
						// Accessing `this.root` in that case can throw. It's OK to ignore this because:
						// - The rootChanged event will already be raised at the end of the current upgrade
						// - It doesn't matter that `lastRoot` isn't updated in this case, because `update` will be called again before the upgrade
						//   completes (at which point this callback and the `lastRoot` captured here will be out of scope anyway)
						if (!this.#midUpgrade && lastRoot !== this.#flexRoot.content) {
							lastRoot = this.#flexRoot.content;
							this.events.emit("rootChanged");
						}
					}),
				);
			}
		}

		this.#flexTreeViewUnregisterCallbacks.add(
			// Will dispose the old view (if there is one) when its no longer valid, and create a new one if appropriate.
			this.checkout.storedSchema.events.on("afterSchemaChange", () => this.update()),
		);

		if (!this.#midUpgrade) {
			assert(
				this.#pendingHydration === undefined,
				0xc76 /* no nodes should be pending hydration when triggering events that could access nodes */,
			);
			this.events.emit("schemaChanged");
			this.events.emit("rootChanged");
		}
	}

	/**
	 * Computes the current schema compatibility status and updates the cached enabled upgrades.
	 */
	private computeCompatibility(): SchemaCompatibilityStatusBeta {
		const storedSchema = this.checkout.storedSchema;
		const initializingSchema = this.#initializingSchema;
		const { enabledUpgrades, ...compatibility } =
			initializingSchema === undefined || schemaDataIsEmpty(storedSchema)
				? checkSchemaCompatibility(this.#viewSchema, storedSchema, this.#stagedUpgradePolicy)
				: checkGeneratedSchemaCompatibility(
						this.#viewSchema,
						initializingSchema,
						storedSchema,
					);
		debugAssert(
			() =>
				initializingSchema === undefined ||
				isSameCompatibility(
					{ ...compatibility, enabledUpgrades },
					checkSchemaCompatibility(this.#viewSchema, storedSchema, this.#stagedUpgradePolicy),
				) ||
				"Compatibility of the schema being initialized should match a full comparison",
		);
		this.#currentEnabledUpgrades = enabledUpgrades;
		return {
			...compatibility,
			canInitialize: canInitialize(this.checkout),
		};
	}

	private runSchemaEdit(edit: () => void): void {
		this.#midUpgrade = true;
		try {
			edit();
		} finally {
			this.#midUpgrade = false;
		}
		// Ensure hydration is flushed before events run which could access nodes.
		this.#pendingHydration?.();
		this.#pendingHydration = undefined;
		this.events.emit("schemaChanged");
		this.events.emit("rootChanged");
	}

	#disposeFlexView(): void {
		const anchors = this.checkout.forest.anchors;
		if (this.#flexTreeContext !== undefined) {
			// Cleanup any TreeNodes cached in the AnchorSet when disposing the flex-tree which they wrap.
			for (const anchorNode of anchors) {
				tryDisposeTreeNode(anchorNode);
			}

			this.#flexTreeContext[disposeSymbol]();
			this.#flexTreeContext = undefined;
		}
		for (const unregister of this.#flexTreeViewUnregisterCallbacks) {
			unregister();
		}
		this.#flexTreeViewUnregisterCallbacks.clear();
		anchors.slots.delete(SimpleContextSlot);
	}

	public get unknownFieldSchemas(): TreeContextAlpha["unknownFieldSchemas"] {
		this.ensureUndisposed();
		this.#currentUnknownFieldSchemas ??= getUnknownFieldSchemas(
			this.#viewSchema,
			this.checkout.storedSchema,
		);
		return this.#currentUnknownFieldSchemas;
	}

	public get compatibility(): SchemaCompatibilityStatusBeta {
		if (!this.#currentCompatibility) {
			this.failDisposed();
		}
		return this.#currentCompatibility;
	}

	// Use an instance field so `@breakingClass` does not reject cleanup after a failed initialization or upgrade.
	public readonly dispose = (): void => {
		if (!this.disposed && this.breaker.isBroken) {
			this.#dispose();
		} else {
			// Preserve the normal breaker checks, including marking a healthy checkout broken if cleanup fails.
			this.breaker.run(() => this.#dispose());
		}
	};

	#dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		this.checkout.disposeLocations();
		this.#disposeFlexView();
		for (const unregister of this.#unregisterCallbacks) {
			unregister();
		}
		this.checkout.forest.anchors.slots.delete(ViewSlot);
		this.#currentCompatibility = undefined;
		this.#currentEnabledUpgrades = undefined;
		this.#currentUnknownFieldSchemas = undefined;
		this.onDispose?.();
		if (this.disposeCheckoutOnDispose && !this.checkout.disposed) {
			// Checkouts that are 1:1 with views (e.g. non-shared, non-BranchCheckout) are also disposed
			// when the view is disposed. Multi-view checkouts (BranchCheckout, shared branches) opt out
			// via `disposesWithView` so that disposing one view does not invalidate the checkout for
			// other callers.
			this.checkout.dispose();
		}
	}

	get #flexRoot(): FlexTreeOptionalField | FlexTreeRequiredField {
		this.breaker.use();
		throwIfSchemaIsIncompatible(this.compatibility);
		const view = this.getFlexTreeContext();
		assert(
			view.root.is(FieldKinds.optional) ||
				view.root.is(FieldKinds.required) ||
				view.root.is(FieldKinds.identifier),
			0xc77 /* unexpected root field kind */,
		);
		return view.root;
	}

	public get root(): ReadableField<TRootSchema> {
		return tryGetTreeNodeForField(this.#flexRoot) as ReadableField<TRootSchema>;
	}

	public set root(newRoot: InsertableField<TRootSchema>) {
		this.breaker.use();
		throwIfSchemaIsIncompatible(this.compatibility);
		const view = this.getFlexTreeContext();
		setField(
			view.root,
			this.#rootFieldSchema,
			newRoot as InsertableContent | undefined,
			this.checkout.storedSchema.rootFieldSchema,
		);
	}

	// #region Branching

	public fork(): ReturnType<UntypedTreeViewAlpha["fork"]> &
		SchematizingSimpleTreeView<TRootSchema> {
		return this.checkout.fork().viewWithInternal(this.config, true);
	}

	@throwIfBroken
	public rewindTo(revision: string): void {
		if (!(this.checkout instanceof TreeCheckout)) {
			throw new UsageError(
				"Rewinding is not supported on a branch created by `tree.forkBranch()` or `branch.fork()`, or on its views. Consider `revertTo` instead.",
			);
		}
		this.checkout.rewindTo(revision);
	}

	public revertTo(revision: string, options?: RevertToOptionsAlpha): void {
		this.checkout.revertTo(revision, options);
	}

	public merge(context: UntypedTreeViewAlpha | CheckoutBase, disposeMerged = true): void {
		this.checkout.merge(context, disposeMerged);
	}

	public rebaseOnto(context: UntypedTreeViewAlpha | CheckoutBase): void {
		this.checkout.rebaseOnto(context);
	}

	public isMissingEditsFrom(context: UntypedTreeViewAlpha | CheckoutBase): boolean {
		return this.checkout.isMissingEditsFrom(context);
	}

	public computeNetChangeIfRebasedOnto(
		context: UntypedTreeViewAlpha | CheckoutBase,
	): JsonCompatibleReadOnly | undefined {
		return this.checkout.computeNetChangeIfRebasedOnto(context);
	}

	// #endregion Branching

	public get branchHistory(): TreeBranchHistory {
		return this.checkout.branchHistory;
	}

	public readonly locations: TreeLocationResolver = (() => {
		const getCheckout = (): CheckoutBase => {
			this.ensureUndisposed();
			return this.checkout;
		};
		const checkSchema = (): void => throwIfSchemaIsIncompatible(this.compatibility);
		// Keep usage errors outside breakingClass's method wrappers, as with the other view helpers.
		function capture(location: TreeLocation): CapturedTreeLocation;
		function capture(locations: readonly TreeLocation[]): CapturedTreeLocation[];
		function capture(
			locations: TreeLocation | readonly TreeLocation[],
		): CapturedTreeLocation | CapturedTreeLocation[] {
			const checkout = getCheckout();
			return isReadonlyArray(locations)
				? checkout.locations.capture(locations)
				: checkout.locations.capture(locations);
		}

		function resolve(captured: CapturedTreeLocation): TreeLocationResolution;
		function resolve(captures: readonly CapturedTreeLocation[]): TreeLocationResolution[];
		function resolve(
			captures: CapturedTreeLocation | readonly CapturedTreeLocation[],
		): TreeLocationResolution | TreeLocationResolution[] {
			const checkout = getCheckout();
			checkSchema();
			return isReadonlyArray(captures)
				? checkout.locations.resolve(captures)
				: checkout.locations.resolve(captures);
		}

		return {
			capture,
			resolve,
			captureNode: (node) => capture({ kind: "node", node }),
			captureGap: (node, index, options) =>
				capture({ kind: "sequence", node, index, ...options }),
		};
	})();
}
