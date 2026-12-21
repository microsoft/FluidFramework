/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { UsageError } from "@fluidframework/telemetry-utils/internal";

import type {
	ImplicitFieldSchema,
	InitializeOptions,
	RunTransactionParamsAlpha,
} from "../simple-tree/index.js";

import type { SchematizingSimpleTreeView } from "./schematizingTreeView.js";
import { canInitialize } from "./schematizeTree.js";

type InitializingView = Pick<
	SchematizingSimpleTreeView<ImplicitFieldSchema>,
	"checkout" | "disposed"
>;

/**
 * Snapshots alpha initialization metadata before content is prepared.
 * @remarks
 * Reading the initialization option can invoke application getters, so defer it to the checkout's guarded metadata snapshot.
 * Those getters must run before hydration preparation because they can access unhydrated input nodes.
 * After they run, recheck the view in case a getter disposed it.
 * @param view - The view being initialized.
 * @param options - The alpha initialization options to snapshot.
 * @returns Transaction options containing only the snapshotted initialization metadata.
 */
export function prepareAlphaInitializeOptions(
	view: InitializingView,
	options: InitializeOptions,
): Pick<RunTransactionParamsAlpha, "customMetadata"> {
	const customMetadata = view.checkout.snapshotCustomMetadata({
		get customMetadata() {
			return options.initialCommitMetadata;
		},
	});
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
