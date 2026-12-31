/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { Collection } from "../services/inMemorycollection";

interface ITestDelta {
	documentId: string;
	tenantId: string;
	operation: {
		sequenceNumber: number;
	};
}

function createTestDelta(tenantId: string, documentId: string, sequenceNumber: number): ITestDelta {
	return { tenantId, documentId, operation: { sequenceNumber } };
}

describe("Tinylicious", () => {
	describe("Services", () => {
		describe("inMemoryCollection", () => {
			const tenantId = "tenant";

			it("find - skips ops from other tenants and documents", async () => {
				const c = new Collection<ITestDelta>();
				const target = createTestDelta(tenantId, "a", 1);
				let unrelatedReads = 0;
				const unrelated = (tenant: string, id: string): ITestDelta => ({
					...createTestDelta(tenant, id, 1),
					get documentId() {
						unrelatedReads++;
						return id;
					},
				});
				await c.insertMany(
					[unrelated("other", "a"), target, unrelated(tenantId, "b")],
					false,
				);
				unrelatedReads = 0;

				const found = await c.find({
					"documentId": "a",
					tenantId,
					"operation.sequenceNumber": { $gt: 0 },
				});
				assert.deepStrictEqual(found, [target]);
				assert.strictEqual(unrelatedReads, 0);
			});

			it("deleteMany - prunes inclusive ranges only for the requested tenant and document", async () => {
				const c = new Collection<ITestDelta>();
				const deltas = [0, 1, 2, 3].map((n) => createTestDelta(tenantId, "a", n));
				const others = [
					createTestDelta("other", "a", 0),
					createTestDelta(tenantId, "b", 3),
				];
				await c.insertMany([...deltas, ...others], false);

				const filter = { tenantId, documentId: "a" };
				assert.deepStrictEqual(
					await c.deleteMany({ ...filter, "operation.sequenceNumber": { $lte: 0 } }),
					[deltas[0]],
				);
				assert.deepStrictEqual(
					await c.deleteMany({ ...filter, "operation.sequenceNumber": { $gte: 2 } }),
					deltas.slice(2),
				);
				assert.deepStrictEqual(await c.findAll(), [deltas[1], ...others]);
			});

			it("keeps insertion order when values of different documents are interleaved", async () => {
				const c = new Collection<ITestDelta>();
				const inserted = [
					createTestDelta(tenantId, "a", 1),
					createTestDelta(tenantId, "b", 1),
					createTestDelta(tenantId, "a", 2),
					createTestDelta(tenantId, "b", 2),
				];
				await c.insertMany(inserted, false);

				assert.deepStrictEqual(await c.findAll(), inserted);
				assert.deepStrictEqual(await c.find({ tenantId }), inserted);
				assert.deepStrictEqual(await c.find({ tenantId, documentId: "" }), inserted);
				assert.deepStrictEqual(await c.find({ tenantId, documentId: "a" }), [
					inserted[0],
					inserted[2],
				]);
			});

			it("findAll - changing the result array does not delete stored rows", async () => {
				const c = new Collection<ITestDelta>();
				const delta = createTestDelta(tenantId, "a", 1);
				await c.insertOne(delta);
				(await c.findAll()).pop();
				assert.deepStrictEqual(await c.findAll(), [delta]);
			});

			it("find - sorting results does not reorder the collection", async () => {
				const c = new Collection<ITestDelta>();
				const inserted = [3, 1, 2].map((sequenceNumber) =>
					createTestDelta(tenantId, "a", sequenceNumber),
				);
				await c.insertMany(inserted, false);

				const sorted = await c.find({}, { "operation.sequenceNumber": 1 });

				assert.deepStrictEqual(
					sorted.map((delta) => delta.operation.sequenceNumber),
					[1, 2, 3],
				);
				assert.deepStrictEqual(await c.findAll(), inserted);
			});

			it("find - matches nothing when a nested key's parent is missing", async () => {
				const c = new Collection<Partial<ITestDelta>>();
				const delta = createTestDelta(tenantId, "a", 1);
				await c.insertMany([{ tenantId, documentId: "a" }, delta], false);

				assert.deepStrictEqual(await c.find({ "operation.sequenceNumber": { $gt: 0 } }), [
					delta,
				]);
			});

			it("upsert - inserts the filter's fields and then updates the same value", async () => {
				const c = new Collection<Record<string, unknown>>();
				const filter = { _id: "a-deli", documentId: "a", tenantId };

				await c.upsert(filter, { deli: "1" }, undefined);
				await c.upsert(filter, { deli: "2" }, undefined);

				assert.deepStrictEqual(await c.findAll(), [{ ...filter, deli: "2" }]);
				assert.deepStrictEqual(await c.findOne(filter), { ...filter, deli: "2" });
			});

			it("update - finds the value by its updated document afterwards", async () => {
				const c = new Collection<Record<string, unknown>>();
				await c.insertOne({ tenantId, documentId: "a", value: 1 });

				await c.update({ tenantId, documentId: "a" }, { documentId: "b" }, undefined);

				assert.strictEqual(await c.findOne({ tenantId, documentId: "a" }), null);
				assert.deepStrictEqual(await c.findOne({ tenantId, documentId: "b" }), {
					tenantId,
					documentId: "b",
					value: 1,
				});
			});
		});
	});
});
