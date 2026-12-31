/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { GraphCommit } from "../core/index.js";

/**
 * Caller-selected `[current, target]` pairs of retained main-trunk commits, interpreted in order.
 * The current commit immediately precedes the target after earlier pairs have been applied; the target survives.
 * EditManager checks adjacency and eligibility immediately before applying each pair.
 */
export type CompactionPairs<TChange> = readonly (readonly [
	current: GraphCommit<TChange>,
	target: GraphCommit<TChange>,
])[];
