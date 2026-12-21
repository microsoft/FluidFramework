/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { UsageError } from "@fluidframework/telemetry-utils/internal";

import type { ImplicitFieldSchema, InitializeOptions } from "../simple-tree/index.js";

import type { SchematizingSimpleTreeView } from "./schematizingTreeView.js";
import { canInitialize } from "./schematizeTree.js";

type InitializingView = Pick<
	SchematizingSimpleTreeView<ImplicitFieldSchema>,
	"checkout" | "disposed"
>;

/**
 * Snapshots alpha initialization metadata before content is prepared.
 * @remarks
 * Metadata getters can access unhydrated input nodes, so they must run before hydration preparation records those nodes.
 * Since getters can also dispose the view, recheck it before continuing.
 * @param view - The view being initialized.
 * @param options - The alpha initialization options to snapshot.
 * @returns Only the supported initialization options, with their metadata snapshotted.
 */
export function prepareAlphaInitializeOptions(
	view: InitializingView,
	options: InitializeOptions,
): InitializeOptions {
	const customMetadata = view.checkout.snapshotCustomMetadata(options);
	checkAlphaInitialization(view);
	return { customMetadata };
}

/**
 * Checks that alpha initialization can continue after application callbacks.
 * @param view - The view being initialized.
 */
export function checkAlphaInitialization(view: InitializingView): void {
	view.checkout.breaker.use();
	if (view.disposed) {
		throw new UsageError("Cannot initialize a disposed TreeView.");
	}
	if (!canInitialize(view.checkout)) {
		throw new UsageError("Tree cannot be initialized more than once.");
	}
}
