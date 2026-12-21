/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { Listenable } from "@fluidframework/core-interfaces";
import { assert } from "@fluidframework/core-utils/internal";
import { UsageError } from "@fluidframework/telemetry-utils/internal";

import type { JsonCompatibleReadOnlyObject } from "../../util/index.js";
import type { SchemaUpgrade } from "../core/index.js";
import type {
	ImplicitFieldSchema,
	InsertableField,
	InsertableTreeFieldFromImplicitField,
	ReadableField,
	ReadSchema,
} from "../fieldSchema.js";
import type { UnsafeUnknownSchema } from "../unsafeUnknownSchema.js";

import type { TreeViewConfiguration } from "./configuration.js";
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
 * Options for annotating the commit that initializes a new tree.
 *
 * @remarks
 * Pass these options to {@link (TreeViewAlpha:interface).initialize} when you already have a view,
 * or to {@link (TreeViewAlpha:namespace).initializeNew} to create the view and initialize the tree together.
 *
 * @input @alpha
 */
export interface InitializeOptions {
	/**
	 * Application-defined metadata to attach to the initialization commit.
	 *
	 * @remarks
	 * The metadata is attached to the same commit that sets the initial stored schema and content,
	 * so you do not need to wrap initialization in an outer transaction to annotate tree creation.
	 * As with other transaction metadata, its value follows the serialization, retention, and collaboration-version rules described in {@link RunTransactionParamsAlpha.customMetadata}.
	 * The value is snapshotted before the initial content is prepared; invalid metadata is rejected before the tree is changed, so you can retry initialization.
	 *
	 * To persist and replicate the metadata, set `minVersionForCollab` to `"2.117.0"` or later.
	 * Keeping it available after attachment or later summary loads also requires retaining the creation commit through {@link SharedTreeOptions.retainHistory | retainHistory}.
	 * With the default retention policy, the attach summary can trim that commit and its metadata.
	 *
	 * A numeric retention limit must cover the creation commit and any subsequent commits you need to keep alongside it;
	 * for example, `1` covers creation alone, but is insufficient after another detached edit.
	 * Set `retainHistory` to `true` to retain all available history, at the cost of increasing memory usage and document size over time.
	 * Since retention is local to each SharedTree instance, apply the policy to clients that need this history or can write summaries.
	 * Increasing retention cannot recover metadata whose commit has already been trimmed.
	 */
	readonly initialCommitMetadata?: JsonCompatibleReadOnlyObject;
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
	 * Call this only when this view's {@link SchemaCompatibilityStatus.canInitialize} is true.
	 * When creating a container, initialize its tree before attaching the container so other clients cannot open the tree before it is ready.
	 *
	 * Initialization records the stored schema and content together in a single commit.
	 * The stored schema includes staged schema upgrades declared by {@link ITreeViewConfigurationAlpha.stagedUpgradePolicy}.
	 * To attach information about tree creation to that commit, pass {@link InitializeOptions.initialCommitMetadata | options.initialCommitMetadata}.
	 *
	 * If the initial content fails schema validation, you can retry on the same view with valid content.
	 * An already initialized tree cannot be initialized again: this method throws without changing the tree or invalidating the view.
	 *
	 * @param content - The content to initialize the tree with.
	 * @param options - Options for annotating the initialization commit.
	 */
	initialize(content: InsertableField<TSchema>, options?: InitializeOptions): void;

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
	 * If the tree is viewable as-is, this function does not make any changes to it.
	 * Otherwise, if a schema upgrade is required to make the tree viewable with the client's view schema, an upgrade is applied immediately before returning the view to the caller.
	 * Applying a schema upgrade results in an update to the underlying shared document, which can affect other clients.
	 *
	 * A successful result means the view is usable when this function returns.
	 * Another client can later change the stored schema; this function does not automatically upgrade the tree again.
	 * When {@link TreeViewEvents.schemaChanged} fires, discard any cached root and check {@link SchemaCompatibilityStatus.canView | view.compatibility.canView}.
	 * If it is true, read {@link TreeView.root | view.root} again; no upgrade is needed.
	 * If it is false but {@link SchemaCompatibilityStatus.canUpgrade | view.compatibility.canUpgrade} is true,
	 * call {@link TreeView.upgradeSchema | view.upgradeSchema()} after the event handler returns to make the view usable again.
	 * If both are false, this view can neither read nor edit the tree.
	 *
	 * @param tree - An existing, initialized tree with no active view.
	 * @param config - The view schema and its configuration.
	 * @typeParam TRoot - The schema for the root field of the tree.
	 * @returns A result with `canView: true` and a view you own, or `canView: false` and diagnostics you can log.
	 * @throws An error with `errorType: "usageError"` if the tree is uninitialized or already has an active view.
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
		const view = asTreeViewAlpha(tree.viewWith(config));
		try {
			const status = view.compatibility;
			if (status.canInitialize) {
				throw new UsageError("Cannot view an existing tree before it has been initialized.");
			}

			// Upgrade the schema if it is required for the view to be compatible.
			if (!status.view.isCompatible) {
				if (!status.upgrade.isCompatible) {
					const incompatibilities = {
						view: status.view.incompatibilities,
						upgrade: status.upgrade.incompatibilities,
					};
					view.dispose();
					return { canView: false, incompatibilities };
				}
				view.upgradeSchema();
				assert(
					view.compatibility.canView,
					0xe89 /* A permitted schema upgrade must make the view usable */,
				);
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
	 * This function creates a view using `config` and initializes the tree's stored schema and content in a single commit.
	 * To record information about tree creation on that commit, pass {@link InitializeOptions.initialCommitMetadata | options.initialCommitMetadata};
	 * you do not need to wrap initialization in an outer transaction.
	 *
	 * When creating a container, prefer to initialize its tree before attaching it so other clients cannot open the tree before it is ready.
	 * You can also initialize a new tree added to an already attached container.
	 *
	 * An already-initialized tree is rejected without changing its schema or content.
	 * If the initial content does not match the schema, no view is retained and you can retry with valid content.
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
	 * @param options - Options for annotating the initialization commit.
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
		options?: InitializeOptions,
	): TreeViewAlpha<TRoot> {
		const view = asTreeViewAlpha(tree.viewWith(config));
		try {
			view.initialize(initialContent as InsertableField<TRoot>, options);
			assert(
				view.compatibility.canView,
				0xe8a /* A newly initialized tree must support its own view schema */,
			);
			return view;
		} catch (error) {
			if (!view.disposed) {
				view.dispose();
			}
			throw error;
		}
	}
}
