/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { ScopeType } from "@fluidframework/protocol-definitions";
import { IAlfredTenant, NetworkError } from "@fluidframework/server-services-client";
import {
	IDocument,
	MongoDatabaseManager,
	MongoManager,
} from "@fluidframework/server-services-core";
import { StartupCheck } from "@fluidframework/server-services-shared";
import { Lumberjack, TestEngine1 } from "@fluidframework/server-services-telemetry";
import { generateToken } from "@fluidframework/server-services-utils";
import {
	TestCache,
	TestClusterDrainingStatusChecker,
	TestDbFactory,
	TestDocumentStorage,
	TestFluidAccessTokenGenerator,
	TestKafka,
	TestNotImplementedDocumentRepository,
	TestProducer,
	TestRedisClientConnectionManager,
	TestTenantManager,
	TestThrottler,
} from "@fluidframework/server-test-utils";
import { strict as assert } from "assert";
import express from "express";
import nconf from "nconf";
import Sinon from "sinon";
import request from "supertest";
import { Emitter as RedisEmitter } from "@socket.io/redis-emitter";
import * as alfredApp from "../../alfred/app";
import { DeltaService, DocumentDeleteService } from "../../alfred/services";
import { Constants } from "../../utils";
import * as SessionHelper from "../../utils/sessionHelper";

const nodeCollectionName = "testNodes";
const documentsCollectionName = "testDocuments";
const checkpointsCollectionName = "testCheckpoints";
const deltasCollectionName = "testDeltas";
const rawDeltasCollectionName = "testRawDeltas";
const defaultProvider = new nconf.Provider({}).defaults({
	alfred: {
		restJsonSize: 1000000,
	},
	auth: {
		maxTokenLifetimeSec: 1000000,
		enableTokenExpiration: true,
	},
	logger: {
		morganFormat: "json",
	},
	mongo: {
		collectionNames: {
			deltas: deltasCollectionName,
			rawDeltas: rawDeltasCollectionName,
		},
	},
	worker: {
		blobStorageUrl: "http://localhost:3001",
		deltaStreamUrl: "http://localhost:3005",
		serverUrl: "http://localhost:3003",
	},
});

if (!Lumberjack.isSetupCompleted()) {
	Lumberjack.setup([new TestEngine1()]);
}

describe("Routerlicious", () => {
	describe("Alfred", () => {
		describe("API", async () => {
			const appTenant1: IAlfredTenant = {
				id: "default-tenant-1",
				key: "tenant-key-1",
			};
			const appTenant2: IAlfredTenant = {
				id: "default-tenant-2",
				key: "tenant-key-2",
			};
			const defaultAppTenants: IAlfredTenant[] = [appTenant1, appTenant2];
			const defaultTenantManager = new TestTenantManager();
			const document1 = {
				_id: "doc-1",
				tenantId: appTenant1.id,
				documentId: "doc-1",
				content: "Hello, World!",
				session: {
					ordererUrl: defaultProvider.get("worker:serverUrl"),
					deltaStreamUrl: defaultProvider.get("worker:deltaStreamUrl"),
					historianUrl: defaultProvider.get("worker:blobStorageUrl"),
					isSessionAlive: true,
					isSessionActive: true,
				},
			};
			const defaultDbFactory = new TestDbFactory({
				[documentsCollectionName]: [document1],
				[deltasCollectionName]: [],
				[rawDeltasCollectionName]: [],
			});
			const defaultMongoManager = new MongoManager(defaultDbFactory);
			const globalDbEnabled = false;
			const defaultDbManager = new MongoDatabaseManager(
				globalDbEnabled,
				defaultMongoManager,
				defaultMongoManager,
				nodeCollectionName,
				documentsCollectionName,
				checkpointsCollectionName,
				deltasCollectionName,
				rawDeltasCollectionName,
			);
			const defaultStorage = new TestDocumentStorage(defaultDbManager, defaultTenantManager);
			const defaultSingleUseTokenCache = new TestCache();
			const scopes = [ScopeType.DocRead, ScopeType.DocWrite, ScopeType.SummaryWrite];
			const tenantToken1 = `Basic ${generateToken(
				appTenant1.id,
				document1._id,
				appTenant1.key,
				scopes,
			)}`;
			const tenantToken2 = `Basic ${generateToken(
				appTenant2.id,
				document1._id,
				appTenant2.key,
				scopes,
			)}`;
			const tenantToken3 = `Basic ${generateToken(
				appTenant1.id,
				document1._id,
				appTenant1.key,
				scopes,
			)}`;
			const tenantToken4 = `Basic ${generateToken(
				appTenant1.id,
				document1._id,
				appTenant1.key,
				scopes,
			)}`;
			const defaultProducer = new TestProducer(new TestKafka());
			const deltasCollection = await defaultDbManager.getDeltaCollection(
				undefined,
				undefined,
			);
			const defaultDeltaService = new DeltaService(deltasCollection, defaultTenantManager);
			const defaultDocumentRepository = new TestNotImplementedDocumentRepository();
			const defaultDocumentDeleteService = new DocumentDeleteService();
			const defaultRedisClientConnectionManager = new TestRedisClientConnectionManager();
			const defaultCollaborationSessionEventEmitter = new RedisEmitter(
				defaultRedisClientConnectionManager.getRedisClient(),
			);
			let app: express.Application;
			let supertest: request.SuperTest<request.Test>;
			let testFluidAccessTokenGenerator: TestFluidAccessTokenGenerator;
			let testClusterDrainingStatusChecker: TestClusterDrainingStatusChecker;
			describe("throttling", () => {
				const limitTenant = 10;
				const limitCreateDoc = 5;
				const limitGetDeltas = 5;
				const limitGetSession = 5;
				beforeEach(() => {
					const restTenantThrottler = new TestThrottler(limitTenant);
					const restTenantGetDeltasThrottler = new TestThrottler(limitTenant);
					const restTenantCreateDocThrottler = new TestThrottler(limitTenant);
					const restTenantGetSessionThrottler = new TestThrottler(limitTenant);
					const restTenantThrottlers = new Map<string, TestThrottler>();
					restTenantThrottlers.set(
						Constants.generalRestCallThrottleIdPrefix,
						restTenantThrottler,
					);
					restTenantThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restTenantGetDeltasThrottler,
					);
					restTenantThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restTenantCreateDocThrottler,
					);
					restTenantThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restTenantGetSessionThrottler,
					);

					const restCreateDocThrottler = new TestThrottler(limitCreateDoc);
					const restGetDeltasThrottler = new TestThrottler(limitGetDeltas);
					const restGetSessionThrottler = new TestThrottler(limitGetSession);
					const restClusterThrottlers = new Map<string, TestThrottler>();
					restClusterThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restCreateDocThrottler,
					);
					restClusterThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restGetDeltasThrottler,
					);
					restClusterThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restGetSessionThrottler,
					);
					const startupCheck = new StartupCheck();
					testFluidAccessTokenGenerator = new TestFluidAccessTokenGenerator();
					app = alfredApp.create(
						defaultProvider,
						defaultTenantManager,
						restTenantThrottlers,
						restClusterThrottlers,
						defaultSingleUseTokenCache,
						defaultStorage,
						defaultAppTenants,
						defaultDeltaService,
						defaultProducer,
						defaultDocumentRepository,
						defaultDocumentDeleteService,
						startupCheck,
						undefined,
						undefined,
						defaultCollaborationSessionEventEmitter,
						undefined,
						undefined,
						undefined,
						testFluidAccessTokenGenerator,
					);
					supertest = request(app);
				});

				const assertThrottle = async (
					url: string,
					token: string | (() => string) | undefined,
					body: any | undefined,
					method: "get" | "post" | "patch" = "get",
					limit: number = limitTenant,
				): Promise<void> => {
					const tokenProvider =
						typeof token === "function" ? token : () => token ?? "no-token";
					for (let i = 0; i < limit; i++) {
						// we're not interested in making the requests succeed with 200s, so just assert that not 429
						await supertest[method](url)
							.set("Authorization", tokenProvider())
							.send(body)
							.expect((res) => {
								assert.notStrictEqual(res.status, 429);
							});
					}
					await supertest[method](url)
						.set("Authorization", tokenProvider())
						.send(body)
						.expect(429);
				};

				describe("/api/v1", () => {
					it("/ping", async () => {
						await assertThrottle("/api/v1/ping", undefined, undefined);
					});
					it("/tenants/:tenantid/accesstoken", async () => {
						await assertThrottle(
							`/api/v1/tenants/${appTenant1.id}/accesstoken`,
							"Bearer 12345", // Dummy bearer token
							undefined,
							"post",
						);
					});
					it("/:tenantId/:id/root", async () => {
						await assertThrottle(
							`/api/v1/${appTenant1.id}/${document1._id}/root`,
							undefined,
							undefined,
							"patch",
						);
					});
					it("/api/v1/:tenantId/:id/broadcast-signal", async () => {
						await assertThrottle(
							`/api/v1/${appTenant1.id}/${document1._id}/broadcast-signal`,
							"Bearer 12345", // Dummy bearer token
							undefined,
							"post",
						);
					});
				});

				describe("/documents", () => {
					it("/:tenantId/:id", async () => {
						await assertThrottle(
							`/documents/${appTenant2.id}/${document1._id}`,
							tenantToken2,
							undefined,
						);
						await assertThrottle(
							`/documents/${appTenant1.id}/${document1._id}`,
							tenantToken1,
							undefined,
						);
						await supertest
							.get(`/documents/${appTenant1.id}/${document1._id}`)
							.set("Authorization", tenantToken1)
							.expect(429);
					});
					it("/:tenantId", async () => {
						const token = () =>
							`Basic ${generateToken(appTenant1.id, "", appTenant1.key, scopes)}`;
						await assertThrottle(
							`/documents/${appTenant1.id}`,
							token,
							{ id: "" },
							"post",
							limitCreateDoc,
						);
					});
				});

				describe("/deltas", () => {
					it("/raw/:tenantId/:id", async () => {
						await assertThrottle(
							`/deltas/raw/${appTenant2.id}/${document1._id}`,
							tenantToken2,
							undefined,
						);
						await assertThrottle(
							`/deltas/raw/${appTenant1.id}/${document1._id}`,
							tenantToken1,
							undefined,
						);
						await supertest
							.get(`/deltas/raw/${appTenant1.id}/${document1._id}`)
							.set("Authorization", tenantToken1)
							.expect(429);
					});
					it("/:tenantId/:id", async () => {
						await assertThrottle(
							`/deltas/${appTenant1.id}/${document1._id}`,
							tenantToken1,
							undefined,
							"get",
							limitGetDeltas,
						);
						await supertest
							.get(`/deltas/${appTenant1.id}/${document1._id}`)
							.set("Authorization", tenantToken1)
							.expect(429);
					});
					it("/v1/:tenantId/:id", async () => {
						await assertThrottle(
							`/deltas/v1/${appTenant2.id}/${document1._id}`,
							tenantToken2,
							undefined,
						);
						await assertThrottle(
							`/deltas/v1/${appTenant1.id}/${document1._id}`,
							tenantToken1,
							undefined,
						);
						await supertest
							.get(`/deltas/v1/${appTenant1.id}/${document1._id}`)
							.set("Authorization", tenantToken1)
							.expect(429);
					});
					it("/:tenantId/:id/v1", async () => {
						await assertThrottle(
							`/deltas/${appTenant2.id}/${document1._id}/v1`,
							tenantToken2,
							undefined,
						);
						await assertThrottle(
							`/deltas/${appTenant1.id}/${document1._id}/v1`,
							tenantToken1,
							undefined,
						);
						await supertest
							.get(`/deltas/${appTenant1.id}/${document1._id}/v1`)
							.set("Authorization", tenantToken1)
							.expect(429);
					});
				});
			});

			describe("authorization", () => {
				const maxThrottlerLimit = 10;
				beforeEach(() => {
					const restTenantThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantGetDeltasThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantCreateDocThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantGetSessionThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantThrottlers = new Map<string, TestThrottler>();
					restTenantThrottlers.set(
						Constants.generalRestCallThrottleIdPrefix,
						restTenantThrottler,
					);
					restTenantThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restTenantGetDeltasThrottler,
					);
					restTenantThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restTenantCreateDocThrottler,
					);
					restTenantThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restTenantGetSessionThrottler,
					);

					const restClusterCreateDocThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterGetDeltasThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterGetSessionThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterThrottlers = new Map<string, TestThrottler>();
					restClusterThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restClusterCreateDocThrottler,
					);
					restClusterThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restClusterGetDeltasThrottler,
					);
					restClusterThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restClusterGetSessionThrottler,
					);

					const startupCheck = new StartupCheck();
					testFluidAccessTokenGenerator = new TestFluidAccessTokenGenerator();
					app = alfredApp.create(
						defaultProvider,
						defaultTenantManager,
						restTenantThrottlers,
						restClusterThrottlers,
						defaultSingleUseTokenCache,
						defaultStorage,
						defaultAppTenants,
						defaultDeltaService,
						defaultProducer,
						defaultDocumentRepository,
						defaultDocumentDeleteService,
						startupCheck,
						undefined,
						undefined,
						defaultCollaborationSessionEventEmitter,
						undefined,
						undefined,
						undefined,
						testFluidAccessTokenGenerator,
					);
					supertest = request(app);
				});

				describe("/api/v1", () => {
					it("/api/v1/tenants/:tenantid/accesstoken", async () => {
						const body = {
							documentId: "doc-1",
						};

						await supertest
							.post(`/api/v1/tenants/${appTenant1.id}/accesstoken`)
							.set("Authorization", "Bearer 12345")
							.set("Content-Type", "application/json")
							.send(body)
							.expect(201);
					});
					it("/api/v1/tenants/:tenantid/accesstoken missing-bearer-token", async () => {
						const body = {
							documentId: "doc-1",
						};

						await supertest
							.post(`/api/v1/tenants/${appTenant1.id}/accesstoken`)
							.set("Content-Type", "application/json")
							.send(body)
							.expect(400);
					});
					it("/api/v1/tenants/:tenantid/accesstoken invalid-token", async () => {
						const body = {
							documentId: "doc-1",
						};

						await supertest
							.post(`/api/v1/tenants/${appTenant1.id}/accesstoken`)
							.set("Authorization", "Basic 12345")
							.set("Content-Type", "application/json")
							.send(body)
							.expect(400);
					});
					it("/api/v1/:tenantId/:id/broadcast-signal", async () => {
						const body = {
							signalContent: {
								contents: {
									type: "ExternalDataChanged_V1.0.0",
									content: { taskListId: "task-list-1" },
								},
							},
						};

						await supertest
							.post(`/api/v1/${appTenant1.id}/${document1._id}/broadcast-signal`)
							.send(body)
							.set("Authorization", tenantToken1)
							.set("Content-Type", "application/json")
							.expect(200);
					});
					it("/api/v1/:tenantId/:id/broadcast-signal invalid-token", async () => {
						const body = {
							signalContent: {
								contents: {
									type: "ExternalDataChanged_V1.0.0",
									content: { taskListId: "task-list-1" },
								},
							},
						};

						await supertest
							.post(`/api/v1/${appTenant1.id}/${document1._id}/broadcast-signal`)
							.send(body)
							.set("Content-Type", "application/json")
							.expect(403);
					});
				});

				describe("broadcast-signal cache behavior", () => {
					let defaultSessionCache: TestCache;

					beforeEach(() => {
						const restTenantThrottler = new TestThrottler(10);
						const restTenantThrottlers = new Map<string, TestThrottler>();
						restTenantThrottlers.set(
							Constants.generalRestCallThrottleIdPrefix,
							restTenantThrottler,
						);
						const restClusterThrottlers = new Map<string, TestThrottler>();
						const startupCheck = new StartupCheck();
						testFluidAccessTokenGenerator = new TestFluidAccessTokenGenerator();
						defaultSessionCache = new TestCache();
						app = alfredApp.create(
							defaultProvider,
							defaultTenantManager,
							restTenantThrottlers,
							restClusterThrottlers,
							defaultSingleUseTokenCache,
							defaultStorage,
							defaultAppTenants,
							defaultDeltaService,
							defaultProducer,
							defaultDocumentRepository,
							defaultDocumentDeleteService,
							startupCheck,
							undefined,
							undefined,
							defaultCollaborationSessionEventEmitter,
							undefined,
							undefined,
							undefined,
							testFluidAccessTokenGenerator,
							defaultSessionCache,
						);
						supertest = request(app);
					});

					afterEach(() => {
						Sinon.restore();
					});

					const signalBody = {
						signalContent: {
							contents: {
								type: "ExternalDataChanged_V1.0.0",
								content: { taskListId: "task-list-1" },
							},
						},
					};

					it("Cache hit on same cluster returns 200 without calling DB", async () => {
						const cacheKey = SessionHelper.generateCacheKey(
							appTenant1.id,
							document1._id,
						);
						const cachedSession = {
							ordererUrl: defaultProvider.get("worker:serverUrl"),
							deltaStreamUrl: defaultProvider.get("worker:deltaStreamUrl"),
							historianUrl: defaultProvider.get("worker:blobStorageUrl"),
							isSessionAlive: true,
							isSessionActive: true,
						};
						await defaultSessionCache.set(cacheKey, JSON.stringify(cachedSession));

						const getDocumentStub = Sinon.stub(defaultStorage, "getDocument");

						await supertest
							.post(`/api/v1/${appTenant1.id}/${document1._id}/broadcast-signal`)
							.send(signalBody)
							.set("Authorization", tenantToken1)
							.set("Content-Type", "application/json")
							.expect(200);

						assert(
							getDocumentStub.notCalled,
							"getDocument should not be called on a cache hit",
						);
					});

					it("Cache hit for wrong cluster returns 302 without calling DB", async () => {
						const otherClusterUrl = "http://other-cluster:3006";
						const cacheKey = SessionHelper.generateCacheKey(
							appTenant1.id,
							document1._id,
						);
						const cachedSession = {
							ordererUrl: otherClusterUrl,
							deltaStreamUrl: defaultProvider.get("worker:deltaStreamUrl"),
							historianUrl: defaultProvider.get("worker:blobStorageUrl"),
							isSessionAlive: true,
							isSessionActive: true,
						};
						await defaultSessionCache.set(cacheKey, JSON.stringify(cachedSession));

						const getDocumentStub = Sinon.stub(defaultStorage, "getDocument");

						await supertest
							.post(`/api/v1/${appTenant1.id}/${document1._id}/broadcast-signal`)
							.send(signalBody)
							.set("Authorization", tenantToken1)
							.set("Content-Type", "application/json")
							.expect(302);

						assert(
							getDocumentStub.notCalled,
							"getDocument should not be called on a cache hit",
						);
					});

					it("Cache hit with deleted session sentinel returns 404 without calling DB", async () => {
						const cacheKey = SessionHelper.generateCacheKey(
							appTenant1.id,
							document1._id,
						);
						const deletedSentinel = {
							ordererUrl: "",
							deltaStreamUrl: "",
							historianUrl: "",
							isSessionAlive: false,
							isSessionActive: false,
						};
						await defaultSessionCache.set(cacheKey, JSON.stringify(deletedSentinel));

						const getDocumentStub = Sinon.stub(defaultStorage, "getDocument");

						await supertest
							.post(`/api/v1/${appTenant1.id}/${document1._id}/broadcast-signal`)
							.send(signalBody)
							.set("Authorization", tenantToken1)
							.set("Content-Type", "application/json")
							.expect(404);

						assert(
							getDocumentStub.notCalled,
							"getDocument should not be called on a cache hit",
						);
					});

					it("Cache miss falls back to DB and returns 200", async () => {
						// Cache is empty — no set() call
						const getDocumentSpy = Sinon.spy(defaultStorage, "getDocument");

						await supertest
							.post(`/api/v1/${appTenant1.id}/${document1._id}/broadcast-signal`)
							.send(signalBody)
							.set("Authorization", tenantToken1)
							.set("Content-Type", "application/json")
							.expect(200);

						assert(
							getDocumentSpy.calledOnce,
							"getDocument should be called once on a cache miss",
						);
					});
				});

				describe("/documents", () => {
					it("/:tenantId/:id", async () => {
						await supertest
							.get(`/documents/${appTenant1.id}/${document1._id}`)
							.set("Authorization", tenantToken1)
							.expect(200);
					});
					it("/:tenantId/:id-NotFound", async () => {
						const nonExistingDocumentId = "nonExistingDocumentId";
						const tenantToken1OnNonExistingDocument = `Basic ${generateToken(
							appTenant1.id,
							nonExistingDocumentId,
							appTenant1.key,
							scopes,
						)}`;
						await supertest
							.get(`/documents/${appTenant1.id}/${nonExistingDocumentId}`)
							.set("Authorization", tenantToken1OnNonExistingDocument)
							.expect(404);
					});
					it("/:tenantId/:id-invalidToken", async () => {
						await supertest
							.get(`/documents/${appTenant1.id}/${document1._id}`)
							.expect(403);
					});
					it("/:tenantId", async () => {
						await supertest
							.post(`/documents/${appTenant1.id}`)
							.set("Authorization", tenantToken1)
							.send({ id: document1._id })
							.expect((res) => {
								assert.notStrictEqual(res.status, 401);
								assert.notStrictEqual(res.status, 403);
							});
					});
					it("/:tenantId-invalidtoken", async () => {
						await supertest
							.post(`/documents/${appTenant1.id}`)
							.send({ id: document1._id })
							.expect(403);
					});
				});

				describe("/deltas-invalidToken", () => {
					it("/raw/:tenantId/:id", async () => {
						await supertest
							.get(`/deltas/raw/${appTenant2.id}/${document1._id}`)
							.expect(403);
					});
					it("/:tenantId/:id", async () => {
						await supertest
							.get(`/deltas/${appTenant2.id}/${document1._id}`)
							.expect(403);
					});
					it("/v1/:tenantId/:id", async () => {
						await supertest
							.get(`/deltas/v1/${appTenant2.id}/${document1._id}`)
							.expect(403);
					});
					it("/:tenantId/:id/v1", async () => {
						await supertest
							.get(`/deltas/${appTenant2.id}/${document1._id}/v1`)
							.expect(403);
					});
				});
			});

			describe("CorrelationId", () => {
				const correlationIdHeaderName = "x-correlation-id";
				const testCorrelationId = "test-correlation-id";

				const maxThrottlerLimit = 1000000;
				beforeEach(() => {
					const restTenantThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantGetDeltasThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantCreateDocThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantGetSessionThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantThrottlers = new Map<string, TestThrottler>();
					restTenantThrottlers.set(
						Constants.generalRestCallThrottleIdPrefix,
						restTenantThrottler,
					);
					restTenantThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restTenantGetDeltasThrottler,
					);
					restTenantThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restTenantCreateDocThrottler,
					);
					restTenantThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restTenantGetSessionThrottler,
					);

					const restClusterCreateDocThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterGetDeltasThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterGetSessionThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterThrottlers = new Map<string, TestThrottler>();
					restClusterThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restClusterCreateDocThrottler,
					);
					restClusterThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restClusterGetDeltasThrottler,
					);
					restClusterThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restClusterGetSessionThrottler,
					);

					const startupCheck = new StartupCheck();
					testFluidAccessTokenGenerator = new TestFluidAccessTokenGenerator();
					app = alfredApp.create(
						defaultProvider,
						defaultTenantManager,
						restTenantThrottlers,
						restClusterThrottlers,
						defaultSingleUseTokenCache,
						defaultStorage,
						defaultAppTenants,
						defaultDeltaService,
						defaultProducer,
						defaultDocumentRepository,
						defaultDocumentDeleteService,
						startupCheck,
						undefined,
						undefined,
						defaultCollaborationSessionEventEmitter,
						undefined,
						undefined,
						undefined,
						testFluidAccessTokenGenerator,
					);
					supertest = request(app);
				});

				const assertCorrelationId = async (
					url: string,
					method: "get" | "post" | "put" | "patch" | "delete" = "get",
				): Promise<void> => {
					await supertest[method](url)
						.set(correlationIdHeaderName, testCorrelationId)
						.then((res) => {
							assert.strictEqual(
								res.header?.[correlationIdHeaderName],
								testCorrelationId,
							);
						});
				};

				describe("/api/v1", () => {
					it("/ping", async () => {
						await assertCorrelationId("/api/v1/ping");
					});
					it("/tenants/:tenantid/accesstoken", async () => {
						await assertCorrelationId(
							`/api/v1/tenants/${appTenant1.id}/accesstoken`,
							"post",
						);
					});
					it("/:tenantId/:id/root", async () => {
						await assertCorrelationId(
							`/api/v1/${appTenant1.id}/${document1._id}/root`,
							"patch",
						);
					});
					it("/api/v1/:tenantId/:id/broadcast-signal", async () => {
						await assertCorrelationId(
							`/api/v1/${appTenant1.id}/${document1._id}/broadcast-signal`,
							"post",
						);
					});
				});

				describe("/documents", () => {
					it("/:tenantId/:id", async () => {
						await assertCorrelationId(`/documents/${appTenant1.id}/${document1._id}`);
					});
					it("/:tenantId", async () => {
						await assertCorrelationId(`/documents/${appTenant1.id}`, "post");
					});
				});

				describe("/deltas", () => {
					it("/raw/:tenantId/:id", async () => {
						await assertCorrelationId(`/deltas/raw/${appTenant1.id}/${document1._id}`);
					});
					it("/:tenantId/:id", async () => {
						await assertCorrelationId(`/deltas/${appTenant1.id}/${document1._id}`);
					});
					it("/v1/:tenantId/:id", async () => {
						await assertCorrelationId(`/deltas/v1/${appTenant1.id}/${document1._id}`);
					});
					it("/:tenantId/:id/v1", async () => {
						await assertCorrelationId(`/deltas/${appTenant1.id}/${document1._id}/v1`);
					});
				});
			});

			describe("single-use JWTs", () => {
				const limit = 1000000;
				beforeEach(() => {
					const restTenantThrottler = new TestThrottler(limit);
					const restTenantGetDeltasThrottler = new TestThrottler(limit);
					const restTenantCreateDocThrottler = new TestThrottler(limit);
					const restTenantGetSessionThrottler = new TestThrottler(limit);
					const restTenantThrottlers = new Map<string, TestThrottler>();
					restTenantThrottlers.set(
						Constants.generalRestCallThrottleIdPrefix,
						restTenantThrottler,
					);
					restTenantThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restTenantGetDeltasThrottler,
					);
					restTenantThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restTenantCreateDocThrottler,
					);
					restTenantThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restTenantGetSessionThrottler,
					);

					const restClusterCreateDocThrottler = new TestThrottler(limit);
					const restClusterGetDeltasThrottler = new TestThrottler(limit);
					const restClusterGetSessionThrottler = new TestThrottler(limit);
					const restClusterThrottlers = new Map<string, TestThrottler>();
					restClusterThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restClusterCreateDocThrottler,
					);
					restClusterThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restClusterGetDeltasThrottler,
					);
					restClusterThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restClusterGetSessionThrottler,
					);
					const startupCheck = new StartupCheck();
					testFluidAccessTokenGenerator = new TestFluidAccessTokenGenerator();
					app = alfredApp.create(
						defaultProvider,
						defaultTenantManager,
						restTenantThrottlers,
						restClusterThrottlers,
						new TestCache(),
						defaultStorage,
						defaultAppTenants,
						defaultDeltaService,
						defaultProducer,
						defaultDocumentRepository,
						defaultDocumentDeleteService,
						startupCheck,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						testFluidAccessTokenGenerator,
					);
					supertest = request(app);
				});
				describe("/documents", () => {
					it("/:tenantId", async () => {
						const url = `/documents/${appTenant1.id}`;
						await supertest
							.post(url)
							.set("Authorization", tenantToken1)
							.send({ id: "" })
							.expect((res) => {
								assert.notStrictEqual(res.status, 401);
								assert.notStrictEqual(res.status, 403);
							});

						await supertest
							.post(url)
							.set("Authorization", tenantToken1)
							.send({ id: "" })
							.expect(403);
					});
				});
			});

			describe("document creation response ordering", () => {
				let sessionCache: TestCache;
				let signToken: Sinon.SinonStub;
				let cacheSet: Sinon.SinonSpy;

				beforeEach(() => {
					sessionCache = new TestCache();
					signToken = Sinon.stub(defaultTenantManager, "signToken").resolves(
						"creation-token",
					);
					cacheSet = Sinon.spy(sessionCache, "set");
					app = alfredApp.create(
						defaultProvider,
						defaultTenantManager,
						new Map(),
						new Map(),
						new TestCache(),
						defaultStorage,
						defaultAppTenants,
						defaultDeltaService,
						defaultProducer,
						defaultDocumentRepository,
						defaultDocumentDeleteService,
						new StartupCheck(),
						undefined,
						undefined,
						defaultCollaborationSessionEventEmitter,
						undefined,
						undefined,
						undefined,
						undefined,
						sessionCache,
					);
					supertest = request(app);
				});

				afterEach(() => {
					Sinon.restore();
				});

				for (const options of [
					{ generateToken: true, enableDiscovery: false },
					{ generateToken: false, enableDiscovery: true },
					{ generateToken: true, enableDiscovery: true },
				]) {
					it(`does not generate response side effects when storage fails with ${JSON.stringify(
						options,
					)}`, async () => {
						const cachedSession = JSON.stringify(document1.session);
						const cacheKey = SessionHelper.generateCacheKey(
							appTenant1.id,
							document1._id,
						);
						await sessionCache.set(cacheKey, cachedSession);
						cacheSet.resetHistory();
						Sinon.stub(defaultStorage, "createDocument").rejects(
							new NetworkError(503, "Document creation failed"),
						);

						await supertest
							.post(`/documents/${appTenant1.id}`)
							.set("Authorization", tenantToken1)
							.send({ id: document1._id, ...options })
							.expect(503);

						Sinon.assert.notCalled(signToken);
						Sinon.assert.notCalled(cacheSet);
						assert.strictEqual(await sessionCache.get(cacheKey), cachedSession);
					});
				}

				for (const options of [
					{ generateToken: false, enableDiscovery: false },
					{ generateToken: true, enableDiscovery: false },
					{ generateToken: false, enableDiscovery: true },
					{ generateToken: true, enableDiscovery: true },
				]) {
					it(`preserves the response after storage succeeds with ${JSON.stringify(
						options,
					)}`, async () => {
						let creationCompleted = false;
						Sinon.stub(defaultStorage, "createDocument").callsFake(async () => {
							await new Promise<void>((resolve) => setImmediate(resolve));
							creationCompleted = true;
							return {
								existing: false,
								value: {
									...document1,
									version: "0.1",
									createTime: Date.now(),
									scribe: "",
									deli: "",
								},
							};
						});
						signToken.callsFake(async () => {
							assert.ok(creationCompleted, "Token generation must wait for storage");
							return "creation-token";
						});
						const setSessionInCache = SessionHelper.setGetSessionResultInCache;
						Sinon.stub(SessionHelper, "setGetSessionResultInCache").callsFake(
							async (...args) => {
								assert.ok(
									creationCompleted,
									"Session caching must wait for storage",
								);
								await setSessionInCache(...args);
							},
						);
						const response = await supertest
							.post(`/documents/${appTenant1.id}`)
							.set("Authorization", tenantToken1)
							.send({ id: document1._id, ...options })
							.expect(201);
						const session = {
							...document1.session,
							isSessionAlive: false,
							isSessionActive: false,
						};
						if (options.generateToken || options.enableDiscovery) {
							assert.deepStrictEqual(response.body, {
								id: document1._id,
								...(options.generateToken ? { token: "creation-token" } : {}),
								...(options.enableDiscovery ? { session } : {}),
							});
						} else {
							assert.strictEqual(response.body, document1._id);
						}
						assert.strictEqual(signToken.callCount, options.generateToken ? 1 : 0);
						assert.strictEqual(cacheSet.callCount, options.enableDiscovery ? 1 : 0);
						if (options.enableDiscovery) {
							assert.deepStrictEqual(
								JSON.parse(
									await sessionCache.get(
										SessionHelper.generateCacheKey(
											appTenant1.id,
											document1._id,
										),
									),
								),
								session,
							);
						}
					});
				}
			});

			describe("session and discovery", () => {
				let spyGetSession;

				beforeEach(() => {
					const maxThrottlerLimit = 1000000;
					const restTenantThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantGetDeltasThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantCreateDocThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantGetSessionThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantThrottlers = new Map<string, TestThrottler>();
					restTenantThrottlers.set(
						Constants.generalRestCallThrottleIdPrefix,
						restTenantThrottler,
					);
					restTenantThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restTenantGetDeltasThrottler,
					);
					restTenantThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restTenantCreateDocThrottler,
					);
					restTenantThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restTenantGetSessionThrottler,
					);

					const restClusterCreateDocThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterGetDeltasThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterGetSessionThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterThrottlers = new Map<string, TestThrottler>();
					restClusterThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restClusterCreateDocThrottler,
					);
					restClusterThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restClusterGetDeltasThrottler,
					);
					restClusterThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restClusterGetSessionThrottler,
					);

					spyGetSession = Sinon.spy(SessionHelper, "getSession");

					const startupCheck = new StartupCheck();
					testFluidAccessTokenGenerator = new TestFluidAccessTokenGenerator();
					testClusterDrainingStatusChecker = new TestClusterDrainingStatusChecker();
					app = alfredApp.create(
						defaultProvider,
						defaultTenantManager,
						restTenantThrottlers,
						restClusterThrottlers,
						defaultSingleUseTokenCache,
						defaultStorage,
						defaultAppTenants,
						defaultDeltaService,
						defaultProducer,
						defaultDocumentRepository,
						defaultDocumentDeleteService,
						startupCheck,
						undefined,
						undefined,
						undefined,
						testClusterDrainingStatusChecker,
						undefined,
						undefined,
						testFluidAccessTokenGenerator,
					);
					supertest = request(app);
				});

				afterEach(() => {
					Sinon.restore();
				});

				describe("documents", () => {
					it("/:tenantId/session/:id", async () => {
						// Create a new session
						Sinon.stub(defaultDocumentRepository, "updateOne").returns(
							Promise.resolve(),
						);
						Sinon.stub(defaultDocumentRepository, "readOne")
							.onFirstCall()
							.returns(Promise.resolve({} as IDocument))
							.onSecondCall()
							.returns(
								Promise.resolve({
									session: {
										ordererUrl: defaultProvider.get("worker:serverUrl"),
										deltaStreamUrl:
											defaultProvider.get("worker:deltaStreamUrl"),
										historianUrl: defaultProvider.get("worker:blobStorageUrl"),
										isSessionAlive: false,
										isSessionActive: true,
									},
								} as IDocument),
							);

						await supertest
							.get(`/documents/${appTenant1.id}/session/${document1._id}`)
							.set("Authorization", tenantToken1)
							.expect((res) => {
								assert(spyGetSession.calledOnce);
								assert.deepStrictEqual(res.body, {
									ordererUrl: defaultProvider.get("worker:serverUrl"),
									historianUrl: defaultProvider.get("worker:blobStorageUrl"),
									deltaStreamUrl: defaultProvider.get("worker:deltaStreamUrl"),
									isSessionAlive: false,
									isSessionActive: false,
								});
							});

						// Update an existing session
						await supertest
							.get(`/documents/${appTenant1.id}/session/${document1._id}`)
							.set("Authorization", tenantToken1)
							.expect((res) => {
								assert(spyGetSession.calledTwice);
								assert.deepStrictEqual(res.body, {
									ordererUrl: defaultProvider.get("worker:serverUrl"),
									historianUrl: defaultProvider.get("worker:blobStorageUrl"),
									deltaStreamUrl: defaultProvider.get("worker:deltaStreamUrl"),
									isSessionAlive: false,
									isSessionActive: true,
								});
							});

						// Error our when the cluster is draining
						testClusterDrainingStatusChecker.setClusterDrainingStatus(true);
						await supertest
							.get(`/documents/${appTenant1.id}/session/${document1._id}`)
							.set("Authorization", tenantToken1)
							.expect((res) => {
								assert.strictEqual(res.status, 503);
							});
					});
				});
			});

			describe("/deltas-errorHandling", () => {
				let getDeltasStub;

				afterEach(() => {
					// Restore the original method after each test
					if (getDeltasStub) getDeltasStub.restore();
				});

				it("should return 404 when document is not found", async () => {
					getDeltasStub = Sinon.stub(DeltaService.prototype, "getDeltas").rejects(
						new NetworkError(404, "Document not found"),
					);

					const response = await supertest
						.get(`/deltas/raw/${appTenant1.id}/${document1._id}`)
						.set("Authorization", tenantToken1)
						.expect(404);

					assert.strictEqual(response.status, 404);
					assert.strictEqual(response.body, "Document not found");
				});

				it("should return 500 when an internal Non-network error occurs", async () => {
					getDeltasStub = Sinon.stub(DeltaService.prototype, "getDeltas").rejects(
						new Error("Internal Error 499"),
					); // Not a NetworkError, simulating an internal issue

					const response = await supertest
						.get(`/deltas/raw/${appTenant1.id}/${document1._id}`)
						.set("Authorization", tenantToken1)
						.expect(500);

					assert.strictEqual(response.status, 500);
					assert.strictEqual(response.body, "Internal Server Error"); // Modify based on actual error handling
				});

				it("should return 500 when an internal 500 error occurs", async () => {
					getDeltasStub = Sinon.stub(DeltaService.prototype, "getDeltas").rejects(
						new NetworkError(500, "Internal Server Error"),
					);

					const response = await supertest
						.get(`/deltas/raw/${appTenant1.id}/${document1._id}`)
						.set("Authorization", tenantToken1)
						.expect(500);

					assert.strictEqual(response.status, 500);
					assert.strictEqual(response.body, "Internal Server Error");
				});
			});

			describe("functionality", () => {
				const maxThrottlerLimit = 10;
				beforeEach(() => {
					const restTenantThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantGetDeltasThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantCreateDocThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantGetSessionThrottler = new TestThrottler(maxThrottlerLimit);
					const restTenantThrottlers = new Map<string, TestThrottler>();
					restTenantThrottlers.set(
						Constants.generalRestCallThrottleIdPrefix,
						restTenantThrottler,
					);
					restTenantThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restTenantGetDeltasThrottler,
					);
					restTenantThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restTenantCreateDocThrottler,
					);
					restTenantThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restTenantGetSessionThrottler,
					);

					const restClusterCreateDocThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterGetDeltasThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterGetSessionThrottler = new TestThrottler(maxThrottlerLimit);
					const restClusterThrottlers = new Map<string, TestThrottler>();
					restClusterThrottlers.set(
						Constants.createDocThrottleIdPrefix,
						restClusterCreateDocThrottler,
					);
					restClusterThrottlers.set(
						Constants.getDeltasThrottleIdPrefix,
						restClusterGetDeltasThrottler,
					);
					restClusterThrottlers.set(
						Constants.getSessionThrottleIdPrefix,
						restClusterGetSessionThrottler,
					);

					const startupCheck = new StartupCheck();
					testClusterDrainingStatusChecker = new TestClusterDrainingStatusChecker();
					testFluidAccessTokenGenerator = new TestFluidAccessTokenGenerator();
					app = alfredApp.create(
						defaultProvider,
						defaultTenantManager,
						restTenantThrottlers,
						restClusterThrottlers,
						defaultSingleUseTokenCache,
						defaultStorage,
						defaultAppTenants,
						defaultDeltaService,
						defaultProducer,
						defaultDocumentRepository,
						defaultDocumentDeleteService,
						startupCheck,
						undefined,
						undefined,
						defaultCollaborationSessionEventEmitter,
						testClusterDrainingStatusChecker,
						undefined,
						undefined,
						testFluidAccessTokenGenerator,
					);
					supertest = request(app);
				});

				afterEach(() => {
					Sinon.restore();
				});

				describe("/api/v1", () => {
					it("/tenants/:tenantid/accesstoken validate access token exists in response", async () => {
						const body = {
							documentId: "doc-1",
							customClaims: {
								claim1: "value1",
								claim2: "value2",
							},
						};

						await supertest
							.post(`/api/v1/tenants/${appTenant1.id}/accesstoken`)
							.set("Authorization", "Bearer 12345")
							.set("Content-Type", "application/json")
							.send(body)
							.expect((res) => {
								assert.strictEqual(res.status, 201);
								assert.notStrictEqual(res.body.fluidAccessToken, undefined);
							});
					});
					it("/tenants/:tenantid/accesstoken bearer token validation failure", async () => {
						testFluidAccessTokenGenerator.setFailSignatureValidation();
						await supertest
							.post(`/api/v1/tenants/${appTenant1.id}/accesstoken`)
							.set("Authorization", "Bearer 12345")
							.set("Content-Type", "application/json")
							.expect(401);
					});
					it("/tenants/:tenantid/accesstoken authorization failure", async () => {
						testFluidAccessTokenGenerator.setFailAuthorizationValidation();
						await supertest
							.post(`/api/v1/tenants/${appTenant1.id}/accesstoken`)
							.set("Authorization", "Bearer 12345")
							.set("Content-Type", "application/json")
							.expect(403);
					});
				});

				describe("/api/v1/:tenantId/:id/broadcast-signal", () => {
					it("Successful request", async () => {
						const body = {
							signalContent: {
								contents: {
									type: "ExternalDataChanged_V1.0.0",
									content: { taskListId: "task-list-1" },
								},
							},
						};

						await supertest
							.post(`/api/v1/${appTenant1.id}/${document1._id}/broadcast-signal`)
							.send(body)
							.set("Authorization", tenantToken1)
							.set("Content-Type", "application/json")
							.expect(200);
					});

					it("Invalid request content", async () => {
						const body = {
							signalContent: {},
						};

						await supertest
							.post(`/api/v1/${appTenant1.id}/${document1._id}/broadcast-signal`)
							.send(body)
							.set("Authorization", tenantToken1)
							.set("Content-Type", "application/json")
							.expect(400);
					});

					it("Successful request with redirect", async () => {
						const body = {
							signalContent: {
								contents: {
									type: "ExternalDataChanged_V1.0.0",
									content: { taskListId: "task-list-1" },
								},
							},
						};
						const documentHostedInOtherUrl = {
							_id: "doc-1",
							tenantId: appTenant1.id,
							version: "1.0",
							documentId: "doc-1",
							content: "Hello, World!",
							session: {
								ordererUrl: "http://localhost:3006",
								deltaStreamUrl: defaultProvider.get("worker:deltaStreamUrl"),
								historianUrl: defaultProvider.get("worker:blobStorageUrl"),
								isSessionAlive: true,
								isSessionActive: true,
							},
							createTime: Date.now(),
							scribe: "",
							deli: "",
						};

						Sinon.stub(defaultStorage, "getDocument").returns(
							Promise.resolve(documentHostedInOtherUrl),
						);

						await supertest
							.post(
								`/api/v1/${appTenant1.id}/${documentHostedInOtherUrl._id}/broadcast-signal`,
							)
							.send(body)
							.set("Authorization", tenantToken1)
							.set("Content-Type", "application/json")
							.expect(302);
					});

					it("Document not found", async () => {
						const body = {
							signalContent: {
								contents: {
									type: "ExternalDataChanged_V1.0.0",
									content: { taskListId: "task-list-1" },
								},
							},
						};

						const documentNotFound = {
							_id: "doc-1",
							tenantId: appTenant1.id,
							version: "1.0",
							documentId: "doc-1",
							content: "Hello, World!",
							session: {
								ordererUrl: defaultProvider.get("worker:serverUrl"),
								deltaStreamUrl: defaultProvider.get("worker:deltaStreamUrl"),
								historianUrl: defaultProvider.get("worker:blobStorageUrl"),
								isSessionAlive: false,
								isSessionActive: false,
							},
							createTime: Date.now(),
							scribe: "",
							deli: "",
						};

						Sinon.stub(defaultStorage, "getDocument")
							.onFirstCall()
							.returns(Promise.resolve(null))
							.onSecondCall()
							.returns(Promise.resolve(documentNotFound));

						await supertest
							.post(
								`/api/v1/${appTenant1.id}/${documentNotFound._id}/broadcast-signal`,
							)
							.send(body)
							.set("Authorization", tenantToken1)
							.set("Content-Type", "application/json")
							.expect(404);

						await supertest
							.post(
								`/api/v1/${appTenant1.id}/${documentNotFound._id}/broadcast-signal`,
							)
							.send(body)
							.set("Authorization", tenantToken1)
							.set("Content-Type", "application/json")
							.expect(404);
					});
				});

				describe("/documents", () => {
					it("/:tenantId cluster in draining status", async () => {
						testClusterDrainingStatusChecker.setClusterDrainingStatus(true);

						await supertest
							.post(`/documents/${appTenant1.id}`)
							.set("Authorization", tenantToken3)
							.send({ id: document1._id })
							.expect((res) => {
								assert.strictEqual(res.status, 503);
								return true;
							});
					});

					it("/:tenantId cluster not in draining status", async () => {
						await supertest
							.post(`/documents/${appTenant1.id}`)
							.set("Authorization", tenantToken4)
							.send({ id: document1._id })
							.expect((res) => {
								assert.notStrictEqual(res.status, 503);
								return true;
							});
					});
				});
			});

			describe("patchRoot feature flag", () => {
				let spyProducerSend;

				beforeEach(() => {
					spyProducerSend = Sinon.spy(defaultProducer, "send");
				});

				afterEach(() => {
					Sinon.restore();
				});

				const createAppWithPatchRootConfig = (patchRootEnabled: boolean | undefined) => {
					const provider = new nconf.Provider({}).defaults({
						alfred: {
							restJsonSize: 1000000,
							api: {
								patchRoot: patchRootEnabled,
							},
						},
						auth: {
							maxTokenLifetimeSec: 1000000,
							enableTokenExpiration: false,
						},
						logger: {
							morganFormat: "json",
						},
						mongo: {
							collectionNames: {
								deltas: deltasCollectionName,
								rawDeltas: rawDeltasCollectionName,
							},
						},
						worker: {
							blobStorageUrl: "http://localhost:3001",
							deltaStreamUrl: "http://localhost:3005",
							serverUrl: "http://localhost:3003",
						},
					});

					Sinon.stub(defaultStorage, "getDocument").resolves({} as IDocument);

					const restTenantThrottlers = new Map<string, TestThrottler>();

					const restClusterThrottlers = new Map<string, TestThrottler>();

					const startupCheck = new StartupCheck();
					testFluidAccessTokenGenerator = new TestFluidAccessTokenGenerator();
					return alfredApp.create(
						provider,
						defaultTenantManager,
						restTenantThrottlers,
						restClusterThrottlers,
						defaultSingleUseTokenCache,
						defaultStorage,
						defaultAppTenants,
						defaultDeltaService,
						defaultProducer,
						defaultDocumentRepository,
						defaultDocumentDeleteService,
						startupCheck,
						undefined,
						undefined,
						defaultCollaborationSessionEventEmitter,
						undefined,
						undefined,
						undefined,
						testFluidAccessTokenGenerator,
					);
				};

				it("should return 501 when patchRoot is disabled", async () => {
					const testApp = createAppWithPatchRootConfig(false);
					const testSupertest = request(testApp);

					await testSupertest
						.patch(`/api/v1/${appTenant1.id}/${document1._id}/root`)
						// This is a legacy API that checks for access-token also
						.set("Authorization", tenantToken1)
						.set("access-token", tenantToken1.split(" ")[1])
						.send([{ op: "testOp", path: "/testPath", value: "testValue" }])
						.expect(501)
						.expect((res) => {
							assert.strictEqual(res.body.error, "patchRoot API is not implemented");
							assert.strictEqual(
								res.body.message,
								"The PATCH /root endpoint is disabled on this server",
							);
							// Verify that producer.send was never called
							assert(
								spyProducerSend.notCalled,
								"Producer should not be called when patchRoot is disabled",
							);
						});
				});

				it("should process normally when patchRoot is enabled", async () => {
					const testApp = createAppWithPatchRootConfig(true);
					const testSupertest = request(testApp);

					await testSupertest
						.patch(`/api/v1/${appTenant1.id}/${document1._id}/root`)
						// This is a legacy API that checks for access-token also
						.set("Authorization", tenantToken1)
						.set("access-token", tenantToken1.split(" ")[1])
						.send([{ op: "testOp", path: "/testPath", value: "testValue" }])
						.expect(200)
						.expect(() => {
							// Verify that producer.send was called (3 times: join, op, leave)
							assert(
								spyProducerSend.calledThrice,
								"Producer should be called three times for join-op-leave sequence",
							);
						});
				});

				it("should default to enabled when patchRoot is not specified", async () => {
					const testApp = createAppWithPatchRootConfig(undefined);
					const testSupertest = request(testApp);

					await testSupertest
						.patch(`/api/v1/${appTenant1.id}/${document1._id}/root`)
						// This is a legacy API that checks for access-token also
						.set("Authorization", tenantToken1)
						.set("access-token", tenantToken1.split(" ")[1])
						.send([{ op: "testOp", path: "/testPath", value: "testValue" }])
						.expect(200)
						.expect(() => {
							// Verify that producer.send was called (default behavior)
							assert(
								spyProducerSend.calledThrice,
								"Producer should be called by default when flag is not set",
							);
						});
				});

				it("should reject doc:read-only token with 403", async () => {
					const readOnlyToken = `Basic ${generateToken(
						appTenant1.id,
						document1._id,
						appTenant1.key,
						[ScopeType.DocRead],
					)}`;
					const testApp = createAppWithPatchRootConfig(true);
					const testSupertest = request(testApp);

					await testSupertest
						.patch(`/api/v1/${appTenant1.id}/${document1._id}/root`)
						.set("Authorization", readOnlyToken)
						.set("access-token", readOnlyToken.split(" ")[1])
						.send([{ op: "testOp", path: "/testPath", value: "testValue" }])
						.expect(403)
						.expect(() => {
							assert(
								spyProducerSend.notCalled,
								"Producer should not be called for read-only token",
							);
						});
				});

				it("should reject doc:write-only token (missing doc:read) with 403", async () => {
					const writeOnlyToken = `Basic ${generateToken(
						appTenant1.id,
						document1._id,
						appTenant1.key,
						[ScopeType.DocWrite],
					)}`;
					const testApp = createAppWithPatchRootConfig(true);
					const testSupertest = request(testApp);

					await testSupertest
						.patch(`/api/v1/${appTenant1.id}/${document1._id}/root`)
						.set("Authorization", writeOnlyToken)
						.set("access-token", writeOnlyToken.split(" ")[1])
						.send([{ op: "testOp", path: "/testPath", value: "testValue" }])
						.expect(403)
						.expect(() => {
							assert(
								spyProducerSend.notCalled,
								"Producer should not be called for write-only token",
							);
						});
				});
			});
		});
	});
});
