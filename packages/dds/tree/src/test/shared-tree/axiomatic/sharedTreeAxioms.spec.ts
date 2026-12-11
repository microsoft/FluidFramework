/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { describeStress, StressMode } from "@fluid-private/stochastic-test-utils";

import { moveAndRemoveEditGenerator } from "./moveAndRemoveWorkload.js";
import { createNodCheckout } from "./nodTree.js";
import { numberEditGenerator } from "./numberFieldWorkload.js";
import { withRevertToOperations } from "./revertToGeneration.js";
import { atMost } from "./historyGeneration.js";
import { schemaEditGenerator } from "./schemaWorkload.js";
import { testSharedTreeAxioms } from "./sharedTreeAxioms.js";
import { rebaseOperations } from "./rebaseGeneration.js";

describeStress("SharedTree axiom tests", ({ stressMode }) => {
	// This suite exercises the logic that maintains backward compatibility with ModularChangeFamily formats older than ModularChangeFormatVersion.vDetachedRoots.
	testSharedTreeAxioms({
		title: "move and remove in sequence fields",
		createCheckout: createNodCheckout,
		prelude: {
			length: 1,
			generateOperations: atMost(4, moveAndRemoveEditGenerator),
		},
		generateOperations: rebaseOperations(
			withRevertToOperations(atMost(4, moveAndRemoveEditGenerator), 1),
			1,
		),
		numberOfEditsToVerifyCompositionApplication: stressMode === StressMode.Short ? 4 : 6,
		numberOfEditsToVerifyCompositionAssociativity: stressMode === StressMode.Short ? 4 : 6,
		config: {},
	});
	testSharedTreeAxioms({
		title: "edit Nod.number fields",
		createCheckout: createNodCheckout,
		generateOperations: numberEditGenerator,
		config: {},
	});
	testSharedTreeAxioms({
		title: "edit Nod.evolving schema",
		createCheckout: createNodCheckout,
		generateOperations: schemaEditGenerator,
		config: {},
		knownFailures: {
			"rebase over empty sandwich":
				"Rebasing over a schema change drops the rebased change, so rebasing over its rollback and then the original cannot restore it.",
		},
	});
});
