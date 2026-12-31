/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import {
	CheckpointService,
	DefaultServiceConfiguration,
	type IScribe,
	LambdaCloseType,
	MongoDocumentRepository,
	MongoManager,
} from "@fluidframework/server-services-core";
import {
	MessageFactory,
	TestCollection,
	TestContext,
	TestDbFactory,
	TestDeltaManager,
	TestKafka,
	TestNotImplementedCheckpointRepository,
	TestTenantManager,
} from "@fluidframework/server-test-utils";
import Sinon from "sinon";

import {
	CheckpointManager,
	ScribeLambda,
	ScribeLambdaFactory,
	SummaryWriterFactory,
} from "../../scribe";

describe("Scribe checkpoint pruning", () => {
	const tenantId = "tenant";
	const previous: IScribe = {
		logOffset: -1,
		minimumSequenceNumber: 0,
		sequenceNumber: 0,
		protocolState: {
			members: [],
			minimumSequenceNumber: 0,
			proposals: [],
			sequenceNumber: 0,
			values: [],
		},
		lastClientSummaryHead: undefined,
		lastSummarySequenceNumber: 0,
		validParentSummaries: undefined,
		isCorrupt: false,
		protocolHead: 0,
		checkpointTimestamp: 0,
	};
	const next: IScribe = {
		...previous,
		logOffset: 3,
		sequenceNumber: 3,
		protocolHead: 2,
		protocolState: { ...previous.protocolState, sequenceNumber: 2 },
	};

	function setup(localEnabled = false) {
		const documents = new TestCollection(
			["a", "b"].map((documentId) => ({
				documentId,
				tenantId,
				scribe: JSON.stringify(previous),
			})),
		);
		const repository = new MongoDocumentRepository(documents);
		const local = new TestNotImplementedCheckpointRepository();
		const service = new CheckpointService(local, repository, localEnabled);
		const messages = new TestCollection([]);
		const context = new TestContext();
		const insert = Sinon.spy(messages, "insertMany");
		const prune = Sinon.spy(messages, "deleteMany");
		const update = Sinon.stub(documents, "update").callThrough();
		const read = Sinon.spy(documents, "findOne");
		function write(documentId: string, markAsCorrupt = false) {
			const manager = new CheckpointManager(
				context,
				tenantId,
				documentId,
				repository,
				messages,
				undefined,
				false,
				false,
				service,
			);
			const factory = new MessageFactory(documentId, "client", tenantId);
			factory.createSequencedOperation(); // Skip sequence number zero.
			const ops = Array.from({ length: 3 }, () => factory.createSequencedOperation());
			return manager.write(
				{ ...next, isCorrupt: markAsCorrupt },
				next.protocolHead,
				ops,
				false,
				true,
				markAsCorrupt,
			);
		}
		return {
			repository,
			local,
			service,
			messages,
			context,
			insert,
			prune,
			update,
			read,
			write,
		};
	}

	it("can restart from the previous checkpoint when another document's write succeeds", async () => {
		const { repository, service, messages, context, update, prune, write } = setup();
		update
			.withArgs(Sinon.match({ documentId: "a" }))
			.rejects(new Error("Global checkpoint failed"));
		await Promise.all([write("a"), write("b")]);

		const factory = new ScribeLambdaFactory(
			new MongoManager(new TestDbFactory({})),
			repository,
			messages,
			new TestKafka().createProducer(),
			new TestDeltaManager(),
			new TestTenantManager(),
			DefaultServiceConfiguration,
			false,
			false,
			false,
			[],
			true,
			service,
			true,
			true,
			2000,
			2000,
			new SummaryWriterFactory(),
		);
		const restarted = await factory.create({ tenantId, documentId: "a" }, context);
		assert(restarted instanceof ScribeLambda);
		restarted.close(LambdaCloseType.Stop);
		assert.deepEqual(
			messages.collection
				.filter((row) => row.documentId === "a")
				.map((row) => row.operation.sequenceNumber),
			[1, 2, 3],
		);
		assert.equal(prune.callCount, 1);
		assert.equal(prune.firstCall.args[0].documentId, "b");
	});

	it("keeps the healthy insert, checkpoint and prune order without a verification read", async () => {
		const { messages, insert, update, prune, read, write } = setup();
		await write("a");
		Sinon.assert.callOrder(insert, update, prune);
		Sinon.assert.calledOnce(insert);
		Sinon.assert.calledOnce(update);
		Sinon.assert.calledOnce(prune);
		Sinon.assert.notCalled(read);
		assert.deepEqual(
			messages.collection.map((row) => row.operation.sequenceNumber),
			[3],
		);
	});

	it("retains ops if the global corruption marker could not be saved", async () => {
		const { update, prune, write } = setup();
		update.rejects(new Error("Global checkpoint failed"));
		await write("a", true);
		Sinon.assert.notCalled(prune);
	});

	it("still prunes after a successful local fallback", async () => {
		const { local, update, prune, write } = setup(true);
		update.rejects(new Error("Global checkpoint failed"));
		const fallback = Sinon.stub(local, "writeCheckpoint").resolves();
		await write("a");
		Sinon.assert.callOrder(update, fallback, prune);
		Sinon.assert.calledOnce(prune);
	});

	it("propagates a failed local fallback without pruning", async () => {
		const { local, update, prune, write } = setup(true);
		update.rejects(new Error("Global checkpoint failed"));
		const failure = new Error("Local checkpoint failed");
		Sinon.stub(local, "writeCheckpoint").rejects(failure);
		await assert.rejects(write("a"), (error) => error === failure);
		Sinon.assert.notCalled(prune);
	});
});
