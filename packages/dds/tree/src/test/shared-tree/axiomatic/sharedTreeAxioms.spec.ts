/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { describeStress, StressMode } from "@fluid-private/stochastic-test-utils";

import { moveAndRemoveEditGenerator } from "./moveAndRemoveWorkload.js";
import { createNodCheckout } from "./nodTree.js";
import { numberEditGenerator } from "./numberFieldWorkload.js";
import { atMost } from "./historyGeneration.js";
import { schemaEditGenerator } from "./schemaWorkload.js";
import { testSharedTreeAxioms } from "./sharedTreeAxioms.js";
import { rebaseOperations } from "./rebaseGeneration.js";

describeStress("SharedTree axiom tests", ({ stressMode }) => {
	// This suite exercises the logic that maintains additional information needed for backward compatibility with ModularChangeFamily formats older than ModularChangeFormatVersion.vDetachedRoots.
	// Specifically, it tests edits that change the associated cell and field of a (possibly detached) root.
	testSharedTreeAxioms({
		title: "move and remove over move and remove",
		createCheckout: createNodCheckout,
		prelude: {
			length: 3,
			generateOperations: atMost(1, moveAndRemoveEditGenerator),
		},
		generateOperations: rebaseOperations(moveAndRemoveEditGenerator, 3),
		numberOfEditsToVerifyCompositionApplication: stressMode === StressMode.Short ? 3 : 4,
		numberOfEditsToVerifyCompositionAssociativity: stressMode === StressMode.Short ? 3 : 4,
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
