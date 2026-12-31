/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { type ISummaryTree, SummaryType } from "@fluidframework/protocol-definitions";
import { type IDocument, MongoDocumentRepository } from "@fluidframework/server-services-core";
import { Lumberjack, TestEngine1 } from "@fluidframework/server-services-telemetry";
import { TestCollection, TestTenantManager } from "@fluidframework/server-test-utils";

import { DocumentStorage } from "../storage";

/** Counts storage allocation attempts to detect writes before duplicate rejection. */
class CountingTenantManager extends TestTenantManager {
	public gitManagerRequests = 0;

	public async getTenantGitManager(
		...args: Parameters<TestTenantManager["getTenantGitManager"]>
	): ReturnType<TestTenantManager["getTenantGitManager"]> {
		this.gitManagerRequests++;
		return super.getTenantGitManager(...args);
	}
}

if (!Lumberjack.isSetupCompleted()) {
	Lumberjack.setup([new TestEngine1()]);
}

describe("DocumentStorage creation", () => {
	const tenantId = "tenant";
	const documentId = "document";
	const summary: ISummaryTree = { type: SummaryType.Tree, tree: {} };
	const document: IDocument = {
		tenantId,
		documentId,
		createTime: Date.now(),
		version: "0.1",
		deli: "",
		scribe: "",
		session: {
			ordererUrl: "http://orderer",
			historianUrl: "http://historian",
			deltaStreamUrl: "http://orderer",
			isSessionAlive: true,
			isSessionActive: true,
		},
	};

	for (const enableWholeSummaryUpload of [false, true]) {
		for (const scheduledDeletionTime of [undefined, "2099-01-01T00:00:00.000Z"]) {
			it(`rejects an existing document before storage access (whole summary: ${enableWholeSummaryUpload}, deletion: ${scheduledDeletionTime})`, async () => {
				const existingDocument = { ...document, scheduledDeletionTime };
				const collection = new TestCollection([existingDocument]);
				const tenantManager = new CountingTenantManager();
				const storage = new DocumentStorage(
					new MongoDocumentRepository(collection),
					tenantManager,
					enableWholeSummaryUpload,
					new TestCollection([]),
					undefined,
				);

				await assert.rejects(
					storage.createDocument(
						tenantId,
						documentId,
						summary,
						0,
						"hash",
						"http://orderer",
						"http://historian",
						"http://orderer",
						[],
					),
					{ code: 409 },
				);
				assert.strictEqual(tenantManager.gitManagerRequests, 0);
				assert.deepStrictEqual(collection.collection, [existingDocument]);
			});
		}
	}

	it("creates a new document and rejects a repeated creation before another upload", async () => {
		const tenantManager = new CountingTenantManager();
		const storage = new DocumentStorage(
			new MongoDocumentRepository(new TestCollection([])),
			tenantManager,
			false,
			new TestCollection([]),
			undefined,
		);
		const createDocument = () =>
			storage.createDocument(
				tenantId,
				documentId,
				summary,
				0,
				"hash",
				"http://orderer",
				"http://historian",
				"http://orderer",
				[],
			);

		const created = await createDocument();
		assert.strictEqual(created.existing, false);
		assert.strictEqual(created.value.documentId, documentId);
		assert.strictEqual(tenantManager.gitManagerRequests, 1);
		await assert.rejects(createDocument(), { code: 409 });
		assert.strictEqual(tenantManager.gitManagerRequests, 1);
		assert.deepStrictEqual(await storage.getDocument(tenantId, documentId), created.value);
	});
});
