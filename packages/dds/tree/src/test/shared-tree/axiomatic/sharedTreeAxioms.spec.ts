/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { moveAndRemoveEditGenerator } from "./moveAndRemoveWorkload.js";
import { createNodCheckout } from "./nodTree.js";
import { testSharedTreeAxioms } from "./sharedTreeAxioms.js";

describe("SharedTree axiom tests", () => {
	describe("move and remove in sequence fields", () => {
		testSharedTreeAxioms(createNodCheckout, moveAndRemoveEditGenerator, {});
	});
});
