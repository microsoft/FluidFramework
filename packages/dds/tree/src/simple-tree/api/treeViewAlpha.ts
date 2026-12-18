/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { Listenable } from "@fluidframework/core-interfaces";
import { assert } from "@fluidframework/core-utils/internal";
import { UsageError } from "@fluidframework/telemetry-utils/internal";

import type { SchemaUpgrade } from "../core/index.js";
import type {
	ImplicitFieldSchema,
	InsertableField,
	InsertableTreeFieldFromImplicitField,
	ReadableField,
	ReadSchema,
} from "../fieldSchema.js";
import type { UnsafeUnknownSchema } from "../unsafeUnknownSchema.js";

import { TreeViewConfigurationAlpha, type TreeViewConfiguration } from "./configuration.js";
import type { StagedUpgradeStatus } from "./schemaCompatibilityTester.js";
import type {
	ITree,
	SchemaUpgradeIncompatibility,
	SchemaViewIncompatibility,
	TreeBranchEvents,
	TreeView,
	TreeViewBeta,
	TreeViewEvents,
	TreeViewSchemaVersions,
	UntypedTreeView,
	UntypedTreeViewAlpha,
} from "./tree.js";
import { upgradeSchemaIfNeeded } from "./upgradeSchemaIfNeeded.js";

/**
 * Retrieve the {@link (TreeViewAlpha:interface) | alpha API} for a {@link TreeView}.
 * @remarks
 * This function can be used within the tree package (outside of tests) rather than {@link asAlpha} in order to avoid circular import dependencies.
 */
export function asTreeViewAlpha<TSchema extends ImplicitFieldSchema>(
	view: TreeView<TSchema>,
): TreeViewAlpha<TSchema> {
	return view as TreeViewAlpha<TSchema>;
}

/**
 * The result of opening an initialized tree with {@link (TreeViewAlpha:namespace).openExisting}.
 * @sealed @alpha
 */
export type ViewExistingResult<TRoot extends ImplicitFieldSchema> =
	| ViewExistingSuccess<TRoot>
	| ViewExistingFailure;

/**
 * {@link (TreeViewAlpha:namespace).openExisting} result containing a view that can read and edit the existing tree.
 * @sealed @alpha
 */
export interface ViewExistingSuccess<in out TRoot extends ImplicitFieldSchema> {
	/**
	 * Indicates that the {@link (TreeViewAlpha:namespace).openExisting} result contains a view that was loaded successfully and is usable.
	 */
	readonly canView: true;

	/**
	 * The view owned by the caller. Dispose it when it is no longer needed.
	 */
	readonly view: TreeViewAlpha<TRoot>;
}

/**
 * {@link (TreeViewAlpha:namespace).openExisting} result indicating that the tree cannot be opened with the client's view schema.
 * @sealed @alpha
 */
export interface ViewExistingFailure {
	/**
	 * Indicates that the client's view schema is incompatible with the existing tree's stored schema.
	 *
	 * @remarks
	 * The existing tree cannot be viewed as-is, nor can it be upgraded to be made compatible.
	 * See {@link ViewExistingFailure.incompatibilities} for diagnostic information explaining the incompatibilities.
	 */
	readonly canView: false;

	/**
	 * The discrepancies between the client's view schema and the existing tree's stored schema that prevent the client from opening the tree.
	 */
	readonly incompatibilities: ViewTreeIncompatibilities;
}

/**
 * The reasons the existing tree could be neither viewed as-is nor upgraded to be compatible with the client's view schema.
 *
 * @sealed @alpha
 */
export interface ViewTreeIncompatibilities {
	/**
	 * The list of incompatibilities that prevented viewing the tree as-is.
	 */
	readonly view: readonly SchemaViewIncompatibility[];

	/**
	 * The list of incompatibilities that prevented upgrading the existing tree's stored schema to be compatible with the client's view schema.
	 */
	readonly upgrade: readonly SchemaUpgradeIncompatibility[];
}

/**
 * {@link TreeView} with proposed changes to the schema aware typing to allow use with `UnsafeUnknownSchema`.
 *
 * @see {@link TreeViewBeta} for beta APIs
 * @see {@link (asAlpha:3)} to access these APIs on an existing {@link TreeView}
 * @see {@link asBeta} to access beta APIs on a {@link TreeView}
 *
 * @sealed @alpha
 */
export interface TreeViewAlpha<
	in out TSchema extends ImplicitFieldSchema | UnsafeUnknownSchema,
> extends Omit<
			TreeViewBeta<ReadSchema<TSchema>>,
			"root" | "initialize" | "fork" | "runTransaction" | "runTransactionAsync" | "isView"
		>,
		UntypedTreeViewAlpha {
	/**
	 * Contains the configured and stored application-defined schema versions.
	 *
	 * @remarks
	 * {@link TreeViewSchemaVersions} describes how these maps relate to the view and document.
	 * The {@link TreeViewEvents.schemaChanged} event reports updates to the stored schema.
	 */
	readonly schemaVersion: TreeViewSchemaVersions;

	get root(): ReadableField<TSchema>;

	set root(newRoot: InsertableField<TSchema>);

	/**
	 * Initialize the tree, setting the stored schema to match this view's schema and setting the tree content.
	 *
	 * @remarks
	 * Only valid to call when this view's {@link SchemaCompatibilityStatus.canInitialize} is true.
	 *
	 * If the initial content fails schema validation, you can retry on the same view with valid content.
	 * Calling this method on an already initialized tree throws without changing the tree or invalidating the view.
	 *
	 * Enables staged schema upgrades declared by {@link ITreeViewConfigurationAlpha.stagedUpgradePolicy} when generating the initial stored schema.
	 *
	 * Applications should typically call this function before attaching a `SharedTree`.
	 * @param content - The content to initialize the tree with.
	 */
	initialize(content: InsertableField<TSchema>): void;

	/**
	 * Checks whether a staged schema upgrade has been applied to the document's stored schema.
	 *
	 * @param upgrade - The upgrade token to check.
	 *
	 * @returns The {@link StagedUpgradeStatus} of the upgrade.
	 *
	 * @remarks
	 * Use this to determine whether a document has already been upgraded, for example when deciding
	 * whether to include an upgrade token in the view configuration after a feature flag rollback.
	 *
	 * Results are derived from this view's schema and the existing stored schema.
	 * The full schema is checked even when the view is incompatible with the stored schema, so the
	 * result includes all locations declared by the view schema.
	 */
	isStagedUpgradeEnabled(upgrade: SchemaUpgrade): StagedUpgradeStatus;

	readonly events: Listenable<TreeViewEvents & TreeBranchEvents>;

	// Override the base fork method to return a TreeViewAlpha.
	// Keep the alpha view first so event listeners infer alpha metadata.
	fork(): TreeViewAlpha<TSchema> & ReturnType<UntypedTreeView["fork"]>;
}

const manualUpgradeConfigurations = new WeakMap<
	TreeViewConfiguration,
	TreeViewConfiguration
>();

/**
 * Returns a configuration that leaves initial schema upgrades to the lifecycle helper.
 *
 * @remarks
 * Disabling automatic upgrades during view creation lets each helper enforce its own initialization and failure behavior.
 * The original configuration is reused when automatic upgrades are already disabled; otherwise, a cached copy avoids repeated deep schema validation.
 */
function getManualUpgradeConfiguration<TRoot extends ImplicitFieldSchema>(
	config: TreeViewConfiguration<TRoot>,
): TreeViewConfiguration<TRoot> {
	const configAlpha = config as TreeViewConfigurationAlpha<TRoot>;
	if (!configAlpha.autoUpgradeSchema) {
		return config;
	}
	let manualConfig = manualUpgradeConfigurations.get(config);
	if (manualConfig === undefined) {
		manualConfig = new TreeViewConfigurationAlpha({
			...configAlpha,
			autoUpgradeSchema: false,
		});
		manualUpgradeConfigurations.set(config, manualConfig);
	}
	// Each cached configuration has the same schema type as its key.
	return manualConfig as TreeViewConfiguration<TRoot>;
}

/**
 * Operations for initializing or opening a schema-aware view of a SharedTree.
 *
 * @alpha
 */
export namespace TreeViewAlpha {
	/**
	 * Opens an existing, initialized tree with the provided view configuration.
	 *
	 * @remarks
	 * Use this function when you want to open an initialized document and receive either a usable view or incompatibility diagnostics.
	 * If the stored schema already supports the requested view, opening it does not change the document.
	 * Otherwise, this function applies a permitted upgrade before returning, or returns diagnostics if no upgrade can make the view usable.
	 * This behavior is independent of {@link ITreeViewConfigurationAlpha.autoUpgradeSchema}.
	 * Because an upgrade changes the shared document, it can also affect other clients.
	 *
	 * If you want to inspect compatibility before deciding whether to upgrade, use {@link ViewableTree.viewWith} with automatic upgrades disabled instead.
	 * To create a document rather than open an initialized one, use {@link (TreeViewAlpha:namespace).initializeNew}.
	 *
	 * When a required upgrade would run while the branch is applying a change, the call throws before attempting the edit.
	 * Defer calls that may require an upgrade in response to these change notifications until the callback returns.
	 * Catching this rejection inside the callback keeps the tree usable; an error that escapes a callback can invalidate the tree.
	 *
	 * A successful result means the view is usable when this function returns.
	 * Since another client can later change the stored schema, your application must still handle subsequent compatibility changes.
	 * When {@link TreeViewEvents.schemaChanged} fires, discard any cached root and check {@link SchemaCompatibilityStatus.canView | view.compatibility.canView} before using the view again.
	 * If it is true, read {@link TreeView.root | view.root} again; no upgrade is needed.
	 * If it is false but {@link SchemaCompatibilityStatus.canUpgrade | view.compatibility.canUpgrade} is true, call {@link TreeView.upgradeSchema | view.upgradeSchema()} after the event handler returns to make the view usable again.
	 * If both are false, this view can neither read nor edit the tree.
	 *
	 * @param tree - An existing, initialized tree with no active view.
	 * @param config - The view schema and its configuration.
	 * @typeParam TRoot - The schema for the root field of the tree.
	 * @returns A result with `canView: true` and a view you own, or `canView: false` and diagnostics you can log.
	 * @throws An error with `errorType: "usageError"` if the tree is uninitialized or already has an active view.
	 * @throws An error with `errorType: "usageError"` if an upgrade is required and the branch being viewed is applying a change.
	 * @see {@link (TreeViewAlpha:namespace).initializeNew} to initialize a new tree.
	 *
	 * @privateRemarks
	 * TODO: Automatic handling of schema upgrades in response to later schema changes.
	 * This function currently returns a standard {@link (TreeViewAlpha:interface)}.
	 * This means that while this function will perform any necessary schema upgrades on load, the user is required
	 * to handle any subsequent schema changes that may affect the view's compatibility.
	 * We should consider providing a view implementation that automatically handles schema upgrades in response to
	 * later schema changes, reducing this burden on the user.
	 *
	 * @alpha
	 */
	export function openExisting<TRoot extends ImplicitFieldSchema>(
		tree: ITree,
		config: TreeViewConfiguration<TRoot>,
	): ViewExistingResult<TRoot> {
		const view = asTreeViewAlpha(tree.viewWith(getManualUpgradeConfiguration(config)));
		try {
			const status = view.compatibility;
			if (status.canInitialize) {
				throw new UsageError("Cannot view an existing tree before it has been initialized.");
			}

			const incompatibilities = upgradeSchemaIfNeeded(view);
			if (incompatibilities !== undefined) {
				view.dispose();
				return { canView: false, incompatibilities };
			}
			return { canView: true, view };
		} catch (error) {
			if (!view.disposed) {
				view.dispose();
			}
			throw error;
		}
	}

	/**
	 * Initializes a new tree and returns its editable view.
	 *
	 * @remarks
	 * When creating a container, prefer to initialize its tree before attaching it so other clients cannot open the tree before it is ready.
	 * You can also initialize a new tree added to an already attached container.
	 *
	 * Use this function only to create a new document.
	 * An already-initialized tree is rejected without changing its schema or content, even if {@link ITreeViewConfigurationAlpha.autoUpgradeSchema} is enabled.
	 * To open an initialized tree and apply required upgrades, use {@link (TreeViewAlpha:namespace).openExisting} instead.
	 * If creation fails because the initial content does not match the schema, no view is retained and you can retry with valid content.
	 *
	 * The returned view is ready to use, but another client can later change the stored schema.
	 * When {@link TreeViewEvents.schemaChanged} fires, discard any cached root and check {@link SchemaCompatibilityStatus.canView | view.compatibility.canView}.
	 * If it is true, read {@link TreeView.root | view.root} again; no upgrade is needed.
	 * If it is false but {@link SchemaCompatibilityStatus.canUpgrade | view.compatibility.canUpgrade} is true,
	 * call {@link TreeView.upgradeSchema | view.upgradeSchema()} after the event handler returns to make the view usable again.
	 * If both are false, this view can neither read nor edit the tree.
	 *
	 * @param tree - An uninitialized tree with no active view.
	 * @param config - The view schema used to create the initial stored schema.
	 * @param initialContent - The initial root content. It must conform to the configured schema.
	 * @typeParam TRoot - The schema for the root field of the tree.
	 * @returns A view of the provided tree, which you own. Dispose it when you no longer need it.
	 * @throws An error with `errorType: "usageError"` if the tree is already initialized, has an active view,
	 * or the supplied content does not conform to the schema.
	 * @see {@link (TreeViewAlpha:namespace).openExisting} for an existing tree.
	 *
	 * @privateRemarks
	 * TODO: Automatic handling of schema upgrades in response to later schema changes.
	 * This function currently returns a standard {@link (TreeViewAlpha:interface)}.
	 * This means that while this function guarantees that the returned tree view is initially compatible with the
	 * stored schema, the user is required to handle any subsequent schema changes that may affect the view's compatibility.
	 * We should consider providing a view implementation that automatically handles schema upgrades in response to
	 * later schema changes, reducing this burden on the user.
	 *
	 * @alpha
	 */
	export function initializeNew<TRoot extends ImplicitFieldSchema>(
		tree: ITree,
		config: TreeViewConfiguration<TRoot>,
		initialContent: InsertableTreeFieldFromImplicitField<TRoot>,
	): TreeViewAlpha<TRoot> {
		const view = tree.viewWith(getManualUpgradeConfiguration(config));
		try {
			view.initialize(initialContent);
			assert(
				view.compatibility.canView,
				0xe8a /* A newly initialized tree must support its own view schema */,
			);
			return asTreeViewAlpha(view);
		} catch (error) {
			if (!view.disposed) {
				view.dispose();
			}
			throw error;
		}
	}
}
