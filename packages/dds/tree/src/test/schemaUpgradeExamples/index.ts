/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * Test entry point for the schema upgrade examples used in the guides.
 *
 * Two files show successive versions of the same whiteboard schema module:
 * staged.ts shows it during the rollout of RGB note colors; rolloutComplete.ts shows it after rollout.
 * Both versions keep the same export names and stored schema identifiers.
 * The aliases below let tests use both versions together.
 *
 * The other two examples are independent of the whiteboard app and of each other:
 * policySelection.ts shows how to use a feature flag to allow an additional type.
 * stagedOptional.ts shows how to make a required field optional.
 *
 * The guides include application source directly, omitting unchanged helpers where appropriate.
 * schemaUpgradeExamples.integration.ts tests the examples, including upgrading old boards
 * with the post-rollout version and reopening them with the staged version.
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
