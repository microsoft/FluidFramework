/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * Test-harness entry point for the documentation examples.
 * staged.ts and rolloutComplete.ts represent successive versions of the same application module,
 * retaining source names and persisted identities. Only these test imports distinguish the versions.
 * stagedOptional.ts is a separate required-to-optional field example, not another whiteboard version.
 *
 * The guides include application source directly, omitting unchanged helpers where appropriate.
 * schemaUpgradeExamples.integration.ts exercises these modules together, including cleanup upgrades
 * of old documents and reopening their results with the staged version.
 */

export { createViewConfiguration as createMechanismConfiguration } from "./policySelection.js";
export {
	RgbColor as RolloutCompleteRgbColor,
	createBoardConfiguration as createRolloutCompleteConfiguration,
} from "./rolloutComplete.js";
export {
	Board,
	createBoardConfiguration,
	Note,
	prepareExistingBoard,
	RgbColor,
	rgbUpgrade,
} from "./staged.js";
export { Item, optionalPolicy } from "./stagedOptional.js";
