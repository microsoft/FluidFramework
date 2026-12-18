/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	type ICollection,
	type IDb,
	type IDeliState,
	MongoCheckpointRepository,
} from "@fluidframework/server-services-core";
import { Provider } from "nconf";
import { rimraf } from "rimraf";

import { getDbFactory } from "../services";

/**
 * Test database document
 */
interface ITestDocument {
	documentId: string;
	tenantId: string;
}

/**
 * Test delta
 */
interface ITestDelta {
	documentId: string;
	tenantId: string;
	operation: {
		sequenceNumber: number;
	};
}

/**
 * DB factory test configuration
 */
interface ITestConfig {
	// config.json values used as part of the test
	value: {
		db: {
			inMemory: boolean;
			path?: string;
		};
	};

	// dispose method to allow the config to do any cleanup - i.e. delete the temporary
	// directory used by leveldb
	dispose: () => Promise<void>;
}

/**
 * Factory to create per database configurations for the tests
 */
interface IConfigFactory {
	name: string;
	create: () => ITestConfig;
}

/**
 * Helper function to create a test document to store in the DB
 */
function createTestDocument(tenantId: string, documentId: string): ITestDocument {
	return {
		documentId,
		tenantId,
	};
}

/**
 * Helper function to create a test delta to store in the DB
 */
function createTestDelta(tenantId: string, documentId: string, sequenceNumber: number): ITestDelta {
	return {
		tenantId,
		documentId,
		operation: {
			sequenceNumber,
		},
	};
}

describe("Tinylicious", () => {
	describe("Services", () => {
		const configFactories = new Array<IConfigFactory>(
			{
				name: "inMemoryCollection",
				create: () => ({
					value: {
						db: {
							inMemory: true,
						},
					},
					dispose: async () => {},
				}),
			},
			{
				name: "levelDb",
				create: () => {
					const levelDir = fs.mkdtempSync(path.join(os.tmpdir(), "level-"));

					return {
						value: {
							db: {
								inMemory: false,
								path: levelDir,
							},
						},
						dispose: async () => {
							await rimraf(levelDir);
						},
					};
				},
			},
		);

		for (const configFactory of configFactories) {
			describe(configFactory.name, () => {
				const testTenantId = "test";
				const testDocumentId = "document";

				let config: ITestConfig;
				let db: IDb;

				beforeEach(async () => {
					config = configFactory.create();
					const provider = new Provider().defaults(config.value);
					const dbFactory = await getDbFactory(provider);

					db = await dbFactory.connect(false);
				});

				afterEach(async () => {
					await db.close();
					await config.dispose();
				});

				describe("documents", () => {
					let c: ICollection<ITestDocument>;

					beforeEach(async () => {
						c = db.collection<ITestDocument>("documents");
					});

					it("findAll - empty", async () => {
						assert.deepStrictEqual(await c.findAll(), []);
					});

					it("findAll - nonempty", async () => {
						const obj1 = createTestDocument(testTenantId, "document1");
						const obj2 = createTestDocument(testTenantId, "document2");
						await c.insertOne(obj1);
						await c.insertOne(obj2);
						assert.deepStrictEqual(await c.findAll(), [obj1, obj2]);
					});

					it("findOne - missing", async () => {
						const obj = createTestDocument(testTenantId, testDocumentId);
						await c.insertOne(obj);
						assert.deepStrictEqual(
							await c.findOne({
								tenantId: testTenantId,
								documentId: "missing",
							}),
							null,
						);
					});

					it("findOne - present", async () => {
						const obj = createTestDocument(testTenantId, testDocumentId);
						await c.insertOne(obj);
						const found = await c.findOne({
							tenantId: testTenantId,
							documentId: testDocumentId,
						});

						assert.deepStrictEqual(found, obj);
					});

					// Deli and Scribe write their checkpoints to the same document through separate collections.
					it("update - keeps concurrent updates of different fields", async () => {
						const query = { tenantId: testTenantId, documentId: testDocumentId };
						await c.insertOne(createTestDocument(testTenantId, testDocumentId));
						await Promise.all([
							c.update(query, { deli: "deli" }, undefined),
							db
								.collection<ITestDocument>("documents")
								.update(query, { scribe: "scribe" }, undefined),
						]);

						assert.deepStrictEqual(await c.findOne(query), {
							...query,
							deli: "deli",
							scribe: "scribe",
						});
					});
				});

				describe("deltas", () => {
					let c: ICollection<ITestDelta>;

					beforeEach(async () => {
						c = db.collection<ITestDelta>("deltas");
					});

					it("find/findOne - with range query", async () => {
						const obj = createTestDelta(testTenantId, testDocumentId, 5);

						await c.insertOne(obj);

						const queries = [
							{
								"tenantId": testTenantId,
								"documentId": testDocumentId,
								"operation.sequenceNumber": 5,
							},
							{
								"tenantId": testTenantId,
								"documentId": testDocumentId,
								"operation.sequenceNumber": { $gt: 4 },
							},
							{
								"tenantId": testTenantId,
								"documentId": testDocumentId,
								"operation.sequenceNumber": { $lt: 6 },
							},
						];

						for (const query of queries) {
							assert.deepStrictEqual(await c.find(query, {}), [obj]);
							assert.deepStrictEqual(await c.findOne(query), obj);
						}
					});

					it("find/findOne - multiple documents", async () => {
						const first = createTestDelta(testTenantId, testDocumentId, 1);
						const second = createTestDelta(testTenantId, testDocumentId, 2);

						await c.insertOne(first);
						await c.insertOne(second);

						const query = {
							tenantId: testTenantId,
							documentId: testDocumentId,
						};

						assert.deepStrictEqual(await c.find(query, {}), [first, second]);
						assert.deepStrictEqual(await c.findOne(query), first);
					});

					it("find - with sort", async () => {
						const obj10 = createTestDelta(testTenantId, testDocumentId, 10);
						const obj15 = createTestDelta(testTenantId, testDocumentId, 15);

						await c.insertOne(obj10);
						await c.insertOne(obj15);

						const query = {
							"tenantId": testTenantId,
							"documentId": testDocumentId,
							"operation.sequenceNumber": { $gt: 4 },
						};

						assert.deepStrictEqual(
							await c.find(query, {
								"operation.sequenceNumber": 1,
							}),
							[obj10, obj15],
						);
					});

					// The routerlicious driver fetches ops with an exclusive lower bound, so asking for the ops
					// of a document from the very beginning (sequence number 1) translates to `{ $gt: 0 }`.
					// If that isn't treated as a range query the server returns no ops at all and clients can
					// never catch up (e.g. waitContainerToCatchUp never resolves).
					it("find - from the beginning of the document", async () => {
						const deltas = [1, 2, 3].map((sequenceNumber) =>
							createTestDelta(testTenantId, testDocumentId, sequenceNumber),
						);
						for (const delta of deltas) {
							await c.insertOne(delta);
						}

						const query = {
							"tenantId": testTenantId,
							"documentId": testDocumentId,
							"operation.sequenceNumber": { $gt: 0 },
						};

						assert.deepStrictEqual(
							await c.find(query, { "operation.sequenceNumber": 1 }),
							deltas,
						);
					});

					it("find - from the beginning of the document with an upper bound", async () => {
						const deltas = [1, 2, 3].map((sequenceNumber) =>
							createTestDelta(testTenantId, testDocumentId, sequenceNumber),
						);
						for (const delta of deltas) {
							await c.insertOne(delta);
						}

						const query = {
							"tenantId": testTenantId,
							"documentId": testDocumentId,
							"operation.sequenceNumber": { $gt: 0, $lt: 3 },
						};

						assert.deepStrictEqual(
							await c.find(query, { "operation.sequenceNumber": 1 }),
							deltas.slice(0, 2),
						);
					});

					// Scribe removes the ops it no longer needs with inclusive range queries.
					it("find - with inclusive range query", async () => {
						const deltas = [1, 2, 3, 4].map((sequenceNumber) =>
							createTestDelta(testTenantId, testDocumentId, sequenceNumber),
						);
						await c.insertMany(deltas, false);

						const query = {
							"tenantId": testTenantId,
							"documentId": testDocumentId,
							"operation.sequenceNumber": { $gte: 2, $lte: 3 },
						};

						assert.deepStrictEqual(
							await c.find(query, { "operation.sequenceNumber": 1 }),
							deltas.slice(1, 3),
						);
					});

					it("find - returns the retained tail after pruning past the fetch limit", async () => {
						const query = { tenantId: testTenantId, documentId: testDocumentId };
						const deltas = [4000, 4001, 4002].map((sequenceNumber) =>
							createTestDelta(testTenantId, testDocumentId, sequenceNumber),
						);
						await c.insertMany(deltas, false);
						await c.deleteMany({
							...query,
							"operation.sequenceNumber": { $lte: 4000 },
						});

						assert.deepStrictEqual(await c.find(query, {}), deltas.slice(1));
					});

					it('find - excludes ops of a document whose ID is the queried ID followed by "!"', async () => {
						const deltas = [createTestDelta(testTenantId, "a", 1)];
						await c.insertMany(
							[...deltas, createTestDelta(testTenantId, "a!E", 1)],
							false,
						);

						assert.deepStrictEqual(
							await c.find({ tenantId: testTenantId, documentId: "a" }, {}),
							deltas,
						);
					});

					it("deleteMany - numeric equality removes only the matching op", async () => {
						const query = { tenantId: testTenantId, documentId: testDocumentId };
						const deltas = [1, 2, 3].map((sequenceNumber) =>
							createTestDelta(testTenantId, testDocumentId, sequenceNumber),
						);
						await c.insertMany(deltas, false);
						const filter = { ...query, "operation.sequenceNumber": 2 };
						assert.deepStrictEqual(await c.find(filter, {}), [deltas[1]]);
						await c.deleteMany(filter);

						assert.deepStrictEqual(await c.find(query, {}), [deltas[0], deltas[2]]);
					});

					it("deleteMany - with range query", async () => {
						const otherDocumentId = "other";
						const deltas = [1, 2, 3, 4, 5].map((sequenceNumber) =>
							createTestDelta(testTenantId, testDocumentId, sequenceNumber),
						);
						const otherDeltas = [1, 2, 3].map((sequenceNumber) =>
							createTestDelta(testTenantId, otherDocumentId, sequenceNumber),
						);
						await c.insertMany([...deltas, ...otherDeltas], false);

						await c.deleteMany({
							"documentId": testDocumentId,
							"operation.sequenceNumber": { $lte: 2 },
							"tenantId": testTenantId,
						});
						await c.deleteMany({
							"documentId": testDocumentId,
							"operation.sequenceNumber": { $gte: 5 },
							"tenantId": testTenantId,
						});

						const findDeltas = async (documentId: string) =>
							c.find(
								{
									"tenantId": testTenantId,
									documentId,
									"operation.sequenceNumber": { $gt: 0 },
								},
								{ "operation.sequenceNumber": 1 },
							);
						assert.deepStrictEqual(
							await findDeltas(testDocumentId),
							deltas.slice(2, 4),
						);
						assert.deepStrictEqual(await findDeltas(otherDocumentId), otherDeltas);
					});

					it("deleteMany - applies every bound of a range", async () => {
						const query = { tenantId: testTenantId, documentId: testDocumentId };
						const deltas = [0, 1, 2, 3, 4, 5].map((sequenceNumber) =>
							createTestDelta(testTenantId, testDocumentId, sequenceNumber),
						);
						await c.insertMany(deltas, false);
						await c.deleteMany({
							...query,
							"operation.sequenceNumber": { $gt: 1, $gte: 4 },
						});
						await c.deleteMany({
							...query,
							"operation.sequenceNumber": { $lt: 3, $lte: 0 },
						});

						assert.deepStrictEqual(await c.find(query, {}), deltas.slice(1, 4));
					});

					it("deleteMany - keeps ops excluded by a field that is not indexed", async () => {
						const query = { tenantId: testTenantId, documentId: testDocumentId };
						const deltas = [1, 2].map((sequenceNumber) =>
							createTestDelta(testTenantId, testDocumentId, sequenceNumber),
						);
						await c.insertMany(deltas, false);
						const deleteP = c.deleteMany({
							...query,
							"operation.sequenceNumber": { $lte: 2 },
							"operation.clientId": "other",
						});

						// LevelDB selects values only by their indexed fields, so it rejects other fields.
						await (configFactory.name === "levelDb"
							? assert.rejects(deleteP, /indexed/)
							: deleteP);
						assert.deepStrictEqual(await c.find(query, {}), deltas);
					});

					it("deleteMany - keeps ops of another document with the same key prefix", async () => {
						// LevelDB keys join the IDs with "!", so both documents' keys start with "tenant!a!document!".
						const deltas = [1, 2].map((sequenceNumber) =>
							createTestDelta("tenant", "a!document", sequenceNumber),
						);
						const otherDeltas = [3, 4].map((sequenceNumber) =>
							createTestDelta("tenant!a", "document", sequenceNumber),
						);
						await c.insertMany([...deltas, ...otherDeltas], false);
						await c.deleteMany({
							"tenantId": "tenant",
							"documentId": "a!document",
							"operation.sequenceNumber": { $lte: 4 },
						});

						assert.deepStrictEqual(
							await c.find({ tenantId: "tenant!a", documentId: "document" }, {}),
							otherDeltas,
						);
					});
				});

				// The local orderer opens this collection for every document, even when local checkpoints are disabled.
				describe("checkpoints", () => {
					function getRepository(): MongoCheckpointRepository {
						return new MongoCheckpointRepository(db.collection("checkpoints"), "deli");
					}

					it("findOne - missing", async () => {
						assert.strictEqual(
							await getRepository().getCheckpoint(testDocumentId, testTenantId),
							null,
						);
					});

					if (configFactory.name === "levelDb") {
						it("reads a new checkpoint after reopening the database", async () => {
							const checkpoint: IDeliState = {
								clients: undefined,
								durableSequenceNumber: 1,
								logOffset: 0,
								sequenceNumber: 1,
								signalClientConnectionNumber: 0,
								expHash1: "hash",
								lastSentMSN: undefined,
								nackMessages: undefined,
								checkpointTimestamp: 1,
							};
							await getRepository().writeCheckpoint(
								testDocumentId,
								testTenantId,
								checkpoint,
							);
							await db.close();

							const provider = new Provider().defaults(config.value);
							const factory = await getDbFactory(provider);
							db = await factory.connect(false);
							const stored = await getRepository().getCheckpoint(
								testDocumentId,
								testTenantId,
							);
							assert(stored !== null);
							assert.strictEqual(stored.documentId, testDocumentId);
							assert.strictEqual(stored.deli, JSON.stringify(checkpoint));
						});
					}
				});
			});
		}

		// Writes to LevelDB report their failures through callbacks, which must not be dropped.
		it("levelDb - insertMany fails when the write fails", async () => {
			const levelDir = fs.mkdtempSync(path.join(os.tmpdir(), "level-"));
			try {
				const provider = new Provider().defaults({
					db: { inMemory: false, path: levelDir },
				});
				const db = await (await getDbFactory(provider)).connect(false);
				const c = db.collection<ITestDelta>("deltas");
				await db.close();

				await assert.rejects(c.insertMany([createTestDelta("test", "document", 1)], false));
			} finally {
				await rimraf(levelDir);
			}
		});
	});
});
