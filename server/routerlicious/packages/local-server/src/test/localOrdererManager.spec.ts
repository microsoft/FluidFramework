/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { LocalOrderer, PubSub } from "@fluidframework/server-memory-orderer";
import type { IHistorian } from "@fluidframework/server-services-client";
import { type IDb, MongoDatabaseManager, MongoManager } from "@fluidframework/server-services-core";
import {
	DebugLogger,
	TestDbFactory,
	TestDocumentStorage,
	TestHistorian,
	TestNotImplementedDocumentRepository,
	TestTenantManager,
} from "@fluidframework/server-test-utils";
import Sinon from "sinon";

import { LocalOrdererManager } from "../localOrdererManager";

import { flushMacrotasks, trackPromise, waitFor, withTimeout } from "./testUtils";

const tenantId = "tenant";
const documentId = "document";

function createManager(createHistorian?: (database: IDb) => Promise<IHistorian>): {
	manager: LocalOrdererManager;
	storage: TestDocumentStorage;
} {
	const testDbFactory = new TestDbFactory({});
	const mongoManager = new MongoManager(testDbFactory);
	const databaseManager = new MongoDatabaseManager(
		false,
		mongoManager,
		mongoManager,
		"nodes",
		"documents",
		"checkpoints",
		"deltas",
		"scribeDeltas",
	);
	const storage = new TestDocumentStorage(
		databaseManager,
		new TestTenantManager(undefined, undefined, testDbFactory.testDatabase),
	);
	const documentRepository = new TestNotImplementedDocumentRepository();
	Sinon.replace(documentRepository, "updateOne", Sinon.fake.resolves(undefined));
	const manager = new LocalOrdererManager(
		storage,
		databaseManager,
		async () =>
			createHistorian === undefined
				? new TestHistorian(testDbFactory.testDatabase)
				: createHistorian(testDbFactory.testDatabase),
		DebugLogger.create("fluid-server:LocalOrdererManagerTest"),
		undefined,
		new PubSub(),
		documentRepository,
	);
	return { manager, storage };
}

describe("LocalOrdererManager", () => {
	afterEach(() => {
		Sinon.restore();
	});

	it("retries orderer creation after a failure", async () => {
		const { manager, storage } = createManager();
		const failure = new Error("transient getOrCreateDocument failure");
		const getOrCreateDocument = Sinon.stub(storage, "getOrCreateDocument");
		getOrCreateDocument.onFirstCall().rejects(failure);
		getOrCreateDocument.callThrough();

		await assert.rejects(
			manager.getOrderer(tenantId, documentId),
			(error) => error === failure,
		);

		await manager.getOrderer(tenantId, documentId);
		assert.equal(await manager.hasPendingWork(), false);

		await manager.close();
		// Closing again is a no-op.
		await manager.close();
	});

	it("rejects requests after close without creating orderers", async () => {
		const { manager } = createManager();
		const loadSpy = Sinon.spy(LocalOrderer, "load");
		await manager.close();

		await assert.rejects(manager.getOrderer(tenantId, documentId));
		await assert.rejects(manager.getCheckpointSequenceNumber(tenantId, documentId));
		assert(loadSpy.notCalled, "no orderer should be created after close");
	});

	it("reports pending work while an orderer is being created", async () => {
		const { manager, storage } = createManager();
		let openGate: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		const getOrCreateDocument = Sinon.stub(storage, "getOrCreateDocument");
		getOrCreateDocument.callsFake(async (...args) => {
			await gate;
			return getOrCreateDocument.wrappedMethod.apply(storage, args);
		});

		const ordererP = manager.getOrderer(tenantId, documentId);
		assert.equal(
			await withTimeout(manager.hasPendingWork(), "hasPendingWork during creation"),
			true,
		);

		openGate();
		await ordererP;
		assert.equal(await manager.hasPendingWork(), false);

		await manager.close();
	});

	it("close does not wait for lambdas that never start", async () => {
		const { manager } = createManager(async (database) => {
			const historian = new TestHistorian(database);
			// Holds the scribe lambda's start forever.
			Sinon.stub(historian, "getRef").returns(new Promise(() => {}));
			return historian;
		});
		const loadSpy = Sinon.spy(LocalOrderer, "load");
		const closeSpy = Sinon.spy(LocalOrderer.prototype, "close");

		const orderer = trackPromise(manager.getOrderer(tenantId, documentId));
		await waitFor(() => loadSpy.called, "orderer load should start");
		const created = await loadSpy.firstCall.returnValue;
		await flushMacrotasks();
		assert.equal(orderer.state, "pending", "orderer creation should wait for its lambdas");

		await withTimeout(manager.close(), "close with a lambda that never starts");

		await waitFor(() => orderer.state !== "pending", "pending creation should settle");
		assert.equal(orderer.state, "rejected");
		assert(closeSpy.calledOn(created), "the partially started orderer should be closed");
	});
});
