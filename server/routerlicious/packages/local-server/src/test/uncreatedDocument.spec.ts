/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import {
	type IClient,
	type IConnected,
	type ISequencedDocumentMessage,
	type ISummaryContent,
	type ISummaryNack,
	type ITokenClaims,
	MessageType,
	ScopeType,
} from "@fluidframework/protocol-definitions";
import { LocalOrderer } from "@fluidframework/server-memory-orderer";
import type { IScribe, IWebSocket } from "@fluidframework/server-services-core";
import { KJUR as jsrsasign } from "jsrsasign";
import Sinon from "sinon";

import {
	type ILocalDeltaConnectionServer,
	LocalDeltaConnectionServer,
} from "../localDeltaConnectionServer";

describe("LocalDeltaConnectionServer with a document that was not created", () => {
	const tenantId = "tenant";
	const documentId = "uncreatedDocument";
	let deltaConnectionServer: ILocalDeltaConnectionServer;

	// Summarizer clients keep the summary:write scope that summarize ops require.
	function connectSummarizer(): [IWebSocket, Promise<IConnected>] {
		const user = { id: "summarizer" };
		const client: IClient = {
			details: { capabilities: { interactive: false }, type: "summarizer" },
			mode: "write",
			permission: [],
			scopes: [],
			user,
		};
		const now = Math.round(new Date().getTime() / 1000);
		const claims: ITokenClaims = {
			documentId,
			scopes: [ScopeType.DocRead, ScopeType.DocWrite, ScopeType.SummaryWrite],
			tenantId,
			user,
			iat: now,
			exp: now + 60 * 60,
			ver: "1.0",
		};
		const token = jsrsasign.jws.JWS.sign(
			null,
			JSON.stringify({ alg: "HS256", typ: "JWT" }),
			claims,
			{ utf8: "key" },
		);
		return deltaConnectionServer.connectWebSocket(tenantId, documentId, token, client, [
			"^0.4.0",
		]);
	}

	beforeEach(() => {
		// Use the default repositories so that scribe checkpoints are persisted and observable.
		deltaConnectionServer = LocalDeltaConnectionServer.create();
	});

	afterEach(async () => {
		await deltaConnectionServer.close();
		Sinon.restore();
	});

	it("scribe persists ops, writes checkpoints, answers summaries and drains its queue", async () => {
		const loadSpy = Sinon.spy(LocalOrderer, "load");
		const [socket, connectedP] = connectSummarizer();
		const sequenced: ISequencedDocumentMessage[] = [];
		socket.on("op", (id: string, msgs: ISequencedDocumentMessage[]) => sequenced.push(...msgs));
		const connected = await connectedP;

		const opCount = 20;
		for (
			let clientSequenceNumber = 1;
			clientSequenceNumber <= opCount;
			clientSequenceNumber++
		) {
			socket.emit("submitOp", connected.clientId, [
				{
					clientSequenceNumber,
					// Runtimes serialize op contents, and scribe parses them as JSON.
					contents: JSON.stringify({ clientSequenceNumber }),
					metadata: undefined,
					referenceSequenceNumber: 0,
					traces: [],
					type: MessageType.Operation,
				},
			]);
		}
		// The document has no summary, so scribe must nack a summary that names a parent summary.
		const summaryContent: ISummaryContent = {
			handle: "missingSummary",
			head: "missingParentSummary",
			message: "summary",
			parents: ["missingParentSummary"],
		};
		socket.emit("submitOp", connected.clientId, [
			{
				clientSequenceNumber: opCount + 1,
				contents: JSON.stringify(summaryContent),
				metadata: undefined,
				referenceSequenceNumber: 0,
				traces: [],
				type: MessageType.Summarize,
			},
		]);

		const orderer = await loadSpy.returnValues[0];
		const { databaseManager } = deltaConnectionServer;
		const observeScribe = async () => {
			const summarize = sequenced.find((msg) => msg.type === MessageType.Summarize);
			const summaryResponse = sequenced.find(
				(msg) =>
					msg.type === MessageType.SummaryAck || msg.type === MessageType.SummaryNack,
			);
			const scribeDeltas = await databaseManager.getScribeDeltaCollection(
				tenantId,
				documentId,
			);
			const persistedSequenceNumbers = (
				await scribeDeltas.find({ tenantId, documentId }, {})
			).map((delta) => delta.operation.sequenceNumber);
			const documents = await databaseManager.getDocumentCollection();
			const document = await documents.findOne({ tenantId, documentId });
			const scribe: IScribe | undefined =
				typeof document?.scribe === "string" && document.scribe !== ""
					? JSON.parse(document.scribe)
					: undefined;
			const maxPersistedSequenceNumber = Math.max(-1, ...persistedSequenceNumbers);
			return {
				summarySequenceNumber: summarize?.sequenceNumber,
				summaryResponse: summaryResponse?.type,
				summaryResponseSequenceNumber: summaryResponse?.sequenceNumber,
				maxPersistedSequenceNumber,
				// Every sequence number from 1 through the maximum was persisted.
				persistedContiguously:
					new Set(persistedSequenceNumbers).size === maxPersistedSequenceNumber,
				checkpointSequenceNumber: scribe?.sequenceNumber,
				checkpointProtocolSequenceNumber: scribe?.protocolState.sequenceNumber,
				checkpointQuorumMembers: scribe?.protocolState.members.length,
				checkpointIsCorrupt: scribe?.isCorrupt,
				queuedDeltas: orderer.deltasKafka.length,
			};
		};
		type ScribeObservation = Awaited<ReturnType<typeof observeScribe>>;
		const waitUntil = async (
			condition: (observed: ScribeObservation) => boolean,
			description: string,
		): Promise<ScribeObservation> => {
			let observed = await observeScribe();
			const deadline = Date.now() + 5000;
			while (!condition(observed) && Date.now() < deadline) {
				await new Promise<void>((resolve) => setTimeout(resolve, 10));
				observed = await observeScribe();
			}
			assert(condition(observed), `${description}: ${JSON.stringify(observed)}`);
			return observed;
		};

		const answered = await waitUntil(
			(observed) =>
				observed.summaryResponseSequenceNumber !== undefined &&
				observed.maxPersistedSequenceNumber >= observed.summaryResponseSequenceNumber &&
				observed.persistedContiguously &&
				observed.checkpointSequenceNumber !== undefined &&
				observed.checkpointSequenceNumber >= observed.summaryResponseSequenceNumber &&
				observed.checkpointIsCorrupt === false &&
				observed.queuedDeltas === 0,
			"scribe should persist every op, checkpoint, answer the summary and drain the queue",
		);
		assert.equal(answered.summaryResponse, MessageType.SummaryNack);
		const summaryNack = sequenced.find((msg) => msg.type === MessageType.SummaryNack);
		assert.equal(
			(summaryNack?.contents as ISummaryNack).summaryProposal.summarySequenceNumber,
			answered.summarySequenceNumber,
		);

		// Once the last client leaves, scribe processes every op through the protocol handler and
		// attempts a service summary, which a document without a summary skips.
		socket.disconnect();
		await waitUntil(
			(observed) =>
				observed.checkpointSequenceNumber !== undefined &&
				// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
				observed.checkpointSequenceNumber > answered.checkpointSequenceNumber! &&
				observed.checkpointProtocolSequenceNumber === observed.checkpointSequenceNumber &&
				observed.maxPersistedSequenceNumber === observed.checkpointSequenceNumber &&
				observed.persistedContiguously &&
				observed.checkpointQuorumMembers === 0 &&
				observed.checkpointIsCorrupt === false &&
				observed.queuedDeltas === 0,
			"scribe should process the client leave through the protocol handler",
		);
	}).timeout(10000);
});
