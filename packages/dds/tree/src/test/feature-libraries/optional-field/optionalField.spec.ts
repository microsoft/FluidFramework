/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { describeStress, StressMode } from "@fluid-private/stochastic-test-utils";
import {
	and,
	createNodCheckout,
	nod,
	optionalFieldEditGenerator,
	rebaseOperations,
	testSharedTreeAxioms,
	revertToGenerator,
	// eslint-disable-next-line import-x/no-internal-modules -- Reuse the SharedTree axiom workload infrastructure.
} from "../../shared-tree/axiomatic/index.js";

import { testRebaserAxioms } from "./optionalChangeRebaser.test.js";

describeStress("optionalField", ({ stressMode }) => {
	testRebaserAxioms();
	testSharedTreeAxioms({
		title: "shared tree axioms",
		createCheckout: () => createNodCheckout(() => nod("root")),
		generateOperations: and(
			rebaseOperations(optionalFieldEditGenerator, 2),
			revertToGenerator(2),
		),
		prelude: {
			length: 3,
			generateOperations: optionalFieldEditGenerator,
		},
		config: {},
		knownFailures: {
			"rebase right-distributivity":
				"AB#89060: Optional field composition does not preserve the node-targeting detach needed for a propper pin when composing a replacement with its revert",
		},
		numberOfEditsToVerifyCompositionApplication: stressMode === StressMode.Short ? 3 : 4,
		numberOfEditsToVerifyCompositionAssociativity: stressMode === StressMode.Short ? 3 : 4,
	});
});
