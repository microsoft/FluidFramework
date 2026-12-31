/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { createCoalescableRanges, type HasCount } from "../../util/index.js";

describe("CoalescableRanges", () => {
	it("starts empty and appends the first record without consulting the policy", () => {
		const ranges = createCoalescableRanges<HasCount>(() =>
			assert.fail("There is no previous record to coalesce"),
		);
		const data: readonly HasCount[] = ranges.data;
		assert.deepEqual(data, []);

		const first = { count: 2 };
		ranges.append(first);
		assert.equal(ranges.data, data);
		assert.deepEqual(data, [first]);
		assert.equal(data[0], first);
	});

	it("only coalesces compatible neighboring ranges at the tail", () => {
		const ranges = createCoalescableRanges<{ start: number; count: number }>(
			(previous, next) => previous.start + previous.count === next.start,
		);
		const data = ranges.data;
		const first = { start: 0, count: 2 };
		const second = { start: 10, count: 3 };
		ranges.append(first);
		ranges.append(second);
		assert.deepEqual(data, [first, second]);
		assert.equal(data[1], second);

		ranges.append({ start: 13, count: 2 });
		ranges.append({ start: 15, count: 4 });
		assert.deepEqual(data, [first, { start: 10, count: 9 }]);
		assert.equal(data[0], first);

		const last = { start: 2, count: 1 };
		ranges.append(last);
		assert.deepEqual(data, [first, { start: 10, count: 9 }, last]);
		assert.equal(ranges.data, data);
	});

	it("retains the previous record's extra fields without modifying frozen inputs", () => {
		const ranges = createCoalescableRanges<HasCount & { label: string; metadata: object }>(
			() => true,
		);
		const metadata = {};
		const first = Object.freeze({ count: 2, label: "first", metadata });
		const second = Object.freeze({ count: 3, label: "second", metadata: {} });
		const third = Object.freeze({ count: 4, label: "third", metadata: {} });
		ranges.append(first);
		ranges.append(second);
		const merged = ranges.data[0];
		assert.deepEqual(merged, { count: 5, label: "first", metadata });
		assert.notEqual(merged, first);
		assert.equal(merged.metadata, metadata);

		ranges.append(third);
		assert.deepEqual(ranges.data, [{ count: 9, label: "first", metadata }]);
		assert.deepEqual(merged, { count: 5, label: "first", metadata });
		assert.deepEqual([first.count, second.count, third.count], [2, 3, 4]);
	});
});
