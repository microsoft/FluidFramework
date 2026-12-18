/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { TreeCheckout } from "../../../shared-tree/index.js";

import {
	atMost,
	generateSharedTreeHistories,
	type SharedTreeOperationGenerator,
} from "./historyGeneration.js";
import { createNodCheckout } from "./nodTree.js";
import {
	moveAndRemoveEditsFromCheckout,
	moveAndRemoveEditGenerator,
} from "./moveAndRemoveWorkload.js";

function observeForks<TConfig>(
	source: SharedTreeOperationGenerator<TConfig>,
	events: string[],
): SharedTreeOperationGenerator<TConfig> {
	return function* (state, depth, config) {
		for (const operation of source(state, depth, config)) {
			yield {
				description: operation.description,
				apply: (child: TreeCheckout) => {
					events.push(`create ${depth}`);
					child.events.on("dispose", () => {
						events.push(`dispose ${depth}`);
					});
					operation.apply(child);
				},
			};
		}
	};
}

describe("SharedTree axiom infrastructure: history generation", () => {
	let parent: TreeCheckout;
	beforeEach(() => {
		parent = createNodCheckout();
	});
	afterEach(() => {
		parent.dispose();
	});

	it("generated operations are serializable", () => {
		const descriptors = [...moveAndRemoveEditsFromCheckout(parent, 0)];
		// eslint-disable-next-line unicorn/prefer-structured-clone -- Verify a JSON serialization roundtrip, not general cloning.
		assert.deepEqual(JSON.parse(JSON.stringify(descriptors)), descriptors);
	});

	it("operation generation is deterministic", () => {
		const descriptors1 = [...moveAndRemoveEditsFromCheckout(parent, 0)];
		const descriptors2 = [...moveAndRemoveEditsFromCheckout(parent, 0)];
		assert.deepEqual(JSON.stringify(descriptors1), JSON.stringify(descriptors2));
	});

	it("yields one empty history for length zero", () => {
		assert.deepEqual([...generateSharedTreeHistories(parent, () => [], 0, {})], [[]]);
	});

	it("asserts when no operations are available", () => {
		assert.throws(
			() => [...generateSharedTreeHistories(parent, () => [], 1, {})],
			/No histories generated with the requested length of 1/,
		);
	});

	it("asserts and disposes forks when no history reaches the requested length", () => {
		const events: string[] = [];
		const source = observeForks(atMost(1, moveAndRemoveEditGenerator), events);
		assert.throws(
			() => [...generateSharedTreeHistories(parent, source, 4, {})],
			/No histories generated with the requested length of 4/,
		);
		assert.deepEqual(events, [
			"create 0",
			"create 1",
			"create 2",
			"dispose 2",
			"dispose 1",
			"dispose 0",
		]);
	});

	it("disposes all exploration forks on completion", () => {
		const events: string[] = [];
		const source = observeForks(moveAndRemoveEditGenerator, events);
		const _evaluated = [...generateSharedTreeHistories(parent, source, 2, {})];
		const createdCount = events.filter((event) => event.startsWith("create")).length;
		const disposedCount = events.filter((event) => event.startsWith("dispose")).length;
		assert.equal(disposedCount, createdCount);
	});

	it("disposes nested forks in descendant-first order on early exit", () => {
		const events: string[] = [];
		const source = observeForks(moveAndRemoveEditGenerator, events);
		for (const history of generateSharedTreeHistories(parent, source, 2, {})) {
			assert.equal(history.length, 2);
			assert.deepEqual(events, ["create 0", "create 1"]);
			break;
		}
		assert.deepEqual(events, ["create 0", "create 1", "dispose 1", "dispose 0"]);
	});
});
