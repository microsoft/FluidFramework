/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import {
	and,
	createNodCheckout,
	nod,
	optionalFieldEditGenerator,
	rebaseOperations,
	testSharedTreeAxioms,
	withRevertToOperations,
	// eslint-disable-next-line import-x/no-internal-modules -- Reuse the SharedTree axiom workload infrastructure.
} from "../../shared-tree/axiomatic/index.js";

import { testRebaserAxioms } from "./optionalChangeRebaser.test.js";

describe("optionalField", () => {
	testRebaserAxioms();
	testSharedTreeAxioms({
		title: "shared tree axioms",
		createCheckout: () => createNodCheckout(() => nod("root")),
		generateOperations: withRevertToOperations(
			and(optionalFieldEditGenerator, rebaseOperations(optionalFieldEditGenerator, 2)),
		),
		prelude: { generateOperations: optionalFieldEditGenerator, length: 2 },
		config: {},
	});
});
