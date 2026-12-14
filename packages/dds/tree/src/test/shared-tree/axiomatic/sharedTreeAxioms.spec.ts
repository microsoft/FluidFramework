/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { describeStress, StressMode } from "@fluid-private/stochastic-test-utils";

import { moveAndRemoveEditGenerator } from "./moveAndRemoveWorkload.js";
import { createNodCheckout } from "./nodTree.js";
import { numberEditGenerator } from "./numberFieldWorkload.js";
import { and, atMost } from "./historyGeneration.js";
import { schemaEditGenerator } from "./schemaWorkload.js";
import { testSharedTreeAxioms } from "./sharedTreeAxioms.js";
import { rebaseOperations } from "./rebaseGeneration.js";

describeStress("SharedTree axiom tests", ({ stressMode }) => {
	// This suite tests the internal consistency of the SharedTreeChangeFamily
	testSharedTreeAxioms({
		title: "schema and data edits",
		createCheckout: createNodCheckout,
		generateOperations: and(atMost(1, schemaEditGenerator), atMost(1, numberEditGenerator)),
		config: {},
		knownFailures: {
			"rebase over empty sandwich":
				"Rebasing a schema change (or rebasing over a schema change) drops the rebased change, so rebasing over its rollback and then the original cannot restore it.",
		},
	});

	// This suite exercises the logic that maintains additional information needed for backward compatibility with ModularChangeFamily formats older than ModularChangeFormatVersion.vDetachedRoots.
	// Specifically, it tests edits that change the associated field of a (possibly detached) node where the associated source and destination fields may themselves be under a detached root.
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

	// This suite exercises the logic that maintains additional information needed for backward compatibility with ModularChangeFamily formats older than ModularChangeFormatVersion.vDetachedRoots.
	// Specifically, it tests nested edits under a node that may be concurrently detached (either directly or indirectly) via an operation that changes its associated field.
	testSharedTreeAxioms({
		createCheckout: createNodCheckout,
		prelude: {
			length: 3,
			generateOperations: atMost(2, moveAndRemoveEditGenerator),
		},
		title: "nested changes over move and remove",
		generateOperations: rebaseOperations(numberEditGenerator, 3),
		numberOfEditsToVerifyCompositionApplication: stressMode === StressMode.Short ? 3 : 4,
		numberOfEditsToVerifyCompositionAssociativity: stressMode === StressMode.Short ? 3 : 4,
		config: {},
	});
});
