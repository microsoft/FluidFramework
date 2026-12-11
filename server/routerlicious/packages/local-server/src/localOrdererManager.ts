/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { type IPubSub, LocalOrderer } from "@fluidframework/server-memory-orderer";
import { GitManager, type IHistorian } from "@fluidframework/server-services-client";
import {
	CheckpointService,
	type ICheckpointRepository,
	type IDatabaseManager,
	type IDocumentRepository,
	type IDocumentStorage,
	type ILogger,
	type IOrderer,
	type IOrdererManager,
	type IServiceConfiguration,
	MongoCheckpointRepository,
	MongoDocumentRepository,
} from "@fluidframework/server-services-core";

import { throwIfErrors } from "./errors";

/**
 * @internal
 */
export class LocalOrdererManager implements IOrdererManager {
	/**
	 * Map of "tenantId/documentId" to the orderer for that document.
	 */
	private readonly ordererMap = new Map<string, Promise<LocalOrderer>>();

	/**
	 * Orderer creations that have not yet settled.
	 */
	private readonly pendingCreations = new Set<Promise<LocalOrderer>>();

	/**
	 * Every orderer loaded by this manager that has not been closed, including ones whose lambdas are still starting.
	 */
	private readonly loadedOrderers = new Set<LocalOrderer>();

	/**
	 * Rejects the waits of orderer creations that are waiting for their lambdas to start.
	 */
	private readonly lambdaStartAborts = new Set<(error: Error) => void>();

	private closed = false;
	private closeP: Promise<void> | undefined;

	constructor(
		private readonly storage: IDocumentStorage,
		private readonly databaseManager: IDatabaseManager,
		private readonly createHistorian: (tenant: string) => Promise<IHistorian>,
		private readonly logger: ILogger,
		private readonly serviceConfiguration?: Partial<IServiceConfiguration>,
		private readonly pubsub?: IPubSub,
		private readonly documentRepository?: IDocumentRepository,
		private readonly checkpointRepository?: ICheckpointRepository,
	) {}

	/**
	 * Closes all local orderers
	 *
	 * @remarks
	 * Once closed, the manager rejects requests for orderers.
	 * Orderer creations waiting for their lambdas to start are aborted, and creations that are still loading are
	 * awaited so that the orderers they produce are closed too.
	 * Every orderer is closed even if closing another one fails; failures are then rethrown.
	 * Closing is idempotent: later calls return the result of the first.
	 */
	public async close(): Promise<void> {
		this.closeP ??= this.closeCore();
		return this.closeP;
	}

	private async closeCore(): Promise<void> {
		this.closed = true;
		this.ordererMap.clear();

		const closedError = new Error("The local orderer manager was closed");
		for (const abort of this.lambdaStartAborts) {
			abort(closedError);
		}
		this.lambdaStartAborts.clear();

		// Loading an orderer cannot be cancelled, so wait for any pending creations to settle. Any orderer they
		// load is added to loadedOrderers and closed below.
		await Promise.allSettled(this.pendingCreations);

		const results = await Promise.allSettled(
			[...this.loadedOrderers].map(async (orderer) => {
				try {
					await orderer.close();
				} finally {
					this.loadedOrderers.delete(orderer);
				}
			}),
		);
		const errors: unknown[] = [];
		for (const result of results) {
			if (result.status === "rejected") {
				errors.push(result.reason);
			}
		}
		throwIfErrors(errors, "Errors occurred while closing local orderers");
	}

	/**
	 * Returns true if there are any received ops that are not yet ordered.
	 */
	public async hasPendingWork(): Promise<boolean> {
		if (this.pendingCreations.size > 0) {
			return true;
		}
		for (const orderer of this.loadedOrderers) {
			if (orderer.hasPendingWork()) {
				return true;
			}
		}
		return false;
	}

	public async getOrderer(tenantId: string, documentId: string): Promise<IOrderer> {
		return this.getLocalOrderer(tenantId, documentId);
	}

	private async getLocalOrderer(tenantId: string, documentId: string): Promise<LocalOrderer> {
		if (this.closed) {
			throw new Error("The local orderer manager is closed");
		}

		const key = this.getOrdererMapKey(tenantId, documentId);

		let orderer = this.ordererMap.get(key);
		if (orderer === undefined) {
			const creation = this.createLocalOrderer(tenantId, documentId);
			orderer = creation;
			this.ordererMap.set(key, creation);
			this.pendingCreations.add(creation);
			creation.then(
				() => {
					this.pendingCreations.delete(creation);
				},
				() => {
					this.pendingCreations.delete(creation);
					// Don't cache the failure, so that a later request can try to create the orderer again.
					// The failure is reported to the callers awaiting this creation.
					if (this.ordererMap.get(key) === creation) {
						this.ordererMap.delete(key);
					}
				},
			);
		}

		return orderer;
	}

	/**
	 * Implements
	 * {@link @fluidframework/server-services-core#IOrdererManager.getCheckpointSequenceNumber}.
	 *
	 */
	public async getCheckpointSequenceNumber(
		tenantId: string,
		documentId: string,
	): Promise<number | undefined> {
		const orderer = await this.getLocalOrderer(tenantId, documentId);
		return orderer.getCheckpointSequenceNumber();
	}

	private async createLocalOrderer(tenantId: string, documentId: string): Promise<LocalOrderer> {
		const historian = await this.createHistorian(tenantId);
		const gitManager = new GitManager(historian);
		const documentRepository =
			this.documentRepository ??
			new MongoDocumentRepository(await this.databaseManager.getDocumentCollection());
		const deliCheckpointRepository =
			this.checkpointRepository ??
			new MongoCheckpointRepository(
				await this.databaseManager.getCheckpointCollection(),
				"deli",
			);

		const scribeCheckpointRepository =
			this.checkpointRepository ??
			new MongoCheckpointRepository(
				await this.databaseManager.getCheckpointCollection(),
				"scribe",
			);

		const deliCheckpointService = new CheckpointService(
			deliCheckpointRepository,
			documentRepository,
			false,
		);
		const scribeCheckpointService = new CheckpointService(
			scribeCheckpointRepository,
			documentRepository,
			false,
		);

		const orderer = await LocalOrderer.load(
			this.storage,
			this.databaseManager,
			tenantId,
			documentId,
			this.logger,
			documentRepository,
			deliCheckpointRepository,
			scribeCheckpointRepository,
			deliCheckpointService,
			scribeCheckpointService,
			gitManager,
			undefined /* ILocalOrdererSetup */,
			this.pubsub,
			undefined /* broadcasterContext */,
			undefined /* scriptoriumContext */,
			undefined /* scribeContext */,
			undefined /* deliContext */,
			undefined /* moiraContext */,
			this.serviceConfiguration,
		);
		// Track the orderer as soon as it exists, so that close() closes it even if it never finishes starting.
		this.loadedOrderers.add(orderer);
		if (this.closed) {
			throw new Error(
				"The local orderer manager was closed while the orderer was being created",
			);
		}

		const lambdas = [
			orderer.broadcasterLambda,
			orderer.deliLambda,
			orderer.scribeLambda,
			orderer.scriptoriumLambda,
		];
		const lambdasStarted = Promise.all(
			lambdas.map(async (lambda) => {
				if (lambda === undefined) {
					throw new Error("We expect lambdas to be defined by now.");
				}
				if (lambda.state === "created") {
					return new Promise<void>((resolve) => lambda.once("started", () => resolve()));
				}
			}),
		);

		// A lambda may never start (for example if its dependencies never respond), so stop waiting if the manager
		// is closed.
		let abort: (error: Error) => void = () => {};
		const aborted = new Promise<never>((resolve, reject) => {
			abort = reject;
		});
		this.lambdaStartAborts.add(abort);
		try {
			await Promise.race([lambdasStarted, aborted]);
		} finally {
			this.lambdaStartAborts.delete(abort);
		}

		return orderer;
	}

	public async removeOrderer(tenantId: string, documentId: string): Promise<void> {
		// No-op for local orderer. Orderer connections are managed separately.
	}

	private getOrdererMapKey(tenantId: string, documentId: string) {
		return `${tenantId}/${documentId}`;
	}
}
