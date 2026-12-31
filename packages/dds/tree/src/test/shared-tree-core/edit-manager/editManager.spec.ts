/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { testCodec } from "./editManagerCodecs.test.js";
import { testCompaction } from "./editManagerCompaction.test.js";
import { testCorrectness } from "./editManagerCorrectness.test.js";
import { testPerf } from "./editManagerPerf.test.js";

describe("EditManager", () => {
	testCodec();
	testCorrectness();
	testCompaction();
	testPerf();
});
