/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { MapOfSets } from "../../util/index.js";

describe("MapOfSets", () => {
	it("removes emptied keys without affecting other sets and can recreate them", () => {
		const map = new MapOfSets<string | undefined, number>();
		assert.equal(map.get(undefined), undefined);
		assert.equal(map.delete(undefined, 1), false);
		map.add(undefined, 1);
		map.add(undefined, 2);
		map.add("other", 3);

		assert.equal(map.delete(undefined, 1), true);
		assert.deepEqual(map.get(undefined), new Set([2]));
		assert.equal(map.delete(undefined, 2), true);
		assert.equal(map.get(undefined), undefined);
		assert.deepEqual(map.get("other"), new Set([3]));

		map.add(undefined, 4);
		assert.deepEqual(map.get(undefined), new Set([4]));
	});

	it("tracks values by identity and clears all keys", () => {
		const map = new MapOfSets<string, object>();
		const record = {};
		map.add("revision", record);
		map.add("revision", record);
		const values = map.get("revision");
		assert.equal(values?.size, 1);
		assert.equal(values?.has(record), true);
		assert.equal(map.delete("revision", {}), false);
		assert.equal(map.get("revision"), values);

		map.add("other", {});
		map.clear();
		assert.equal(map.get("revision"), undefined);
		assert.equal(map.get("other"), undefined);
	});
});
