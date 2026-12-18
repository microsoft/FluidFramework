/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	ICollaborationSession,
	ICollaborationSessionManager,
} from "@fluidframework/server-services-core";
import type {
	IRedisClientConnectionManager,
	IRedisParameters,
} from "@fluidframework/server-services-utils";

/**
 * {@link ICollaborationSession} with shortened key names for storage in Redis.
 *
 * @remarks
 * Does not include {@link ICollaborationSession.documentId} and {@link ICollaborationSession.tenantId} because
 * they are used as the Redis hashmap key.
 */
interface IShortCollaborationSession {
	/**
	 * {@link ICollaborationSession.firstClientJoinTime}
	 */
	fjt: number;
	/**
	 * {@link ICollaborationSession.latestClientJoinTime}
	 */
	ljt: number | undefined;
	/**
	 * {@link ICollaborationSession.lastClientLeaveTime}
	 */
	llt: number | undefined;
	/**
	 * {@link ICollaborationSession.telemetryProperties}
	 */
	tp: {
		/**
		 * {@link ICollaborationSessionTelemetryProperties.hadWriteClient}
		 */
		hwc: boolean;
		/**
		 * {@link ICollaborationSessionTelemetryProperties.totalClientsJoined}
		 */
		tlj: number;
		/**
		 * {@link ICollaborationSessionTelemetryProperties.maxConcurrentClients}
		 */
		mcc: number;
		/**
		 * {@link ICollaborationSessionTelemetryProperties.sessionOpCount}
		 */
		soc?: number;
		/**
		 * {@link ICollaborationSessionTelemetryProperties.sessionSignalCount}
		 */
		ssc?: number;
	};
}

/**
 * Options for {@link RedisCollaborationSessionManager} that tune specific behaviors.
 * @internal
 */
export interface IRedisCollaborationSessionManagerOptions {
	/**
	 * Maximum number of sessions to scan at once when calling {@link RedisCollaborationSessionManager.getAllSessions}.
	 * The expected return size of a given session is less than 200 bytes, including the key.
	 * @defaultValue 800 - Intended to keep each scan result under 200KB (which would be ~1000 sessions).
	 */
	maxScanBatchSize: number;
	/**
	 * Delay in milliseconds between scan pages, after their callbacks complete.
	 *
	 * @defaultValue 0
	 * @remarks
	 * A positive value enables paced scans with page-level backpressure.
	 * Zero preserves the streaming behavior.
	 * The value must be finite and nonnegative.
	 */
	scanBatchDelayMs?: number;
}

const defaultRedisCollaborationSessionManagerOptions: IRedisCollaborationSessionManagerOptions = {
	maxScanBatchSize: 800,
};

/**
 * Manages the set of collaboration sessions in a Redis hashmap.
 * @internal
 */
export class RedisCollaborationSessionManager implements ICollaborationSessionManager {
	/**
	 * Redis hashmap key.
	 */
	private readonly prefix: string = "collaboration-session";
	private readonly options: IRedisCollaborationSessionManagerOptions;

	constructor(
		private readonly redisClientConnectionManager: IRedisClientConnectionManager,
		parameters?: IRedisParameters,
		options?: Partial<IRedisCollaborationSessionManagerOptions>,
	) {
		this.options = { ...defaultRedisCollaborationSessionManagerOptions, ...options };
		const scanBatchDelayMs = this.options.scanBatchDelayMs ?? 0;
		if (!Number.isFinite(scanBatchDelayMs) || scanBatchDelayMs < 0) {
			throw new RangeError("Session scan delay must be a nonnegative finite number");
		}
		if (parameters?.prefix !== undefined) {
			this.prefix = parameters.prefix;
		}

		redisClientConnectionManager.addErrorHandler(
			undefined, // lumber properties
			"Collaboration Session Manager Redis Error", // error message
		);
	}

	public async addOrUpdateSession(session: ICollaborationSession): Promise<void> {
		const key = this.getFieldKey(session);
		await this.redisClientConnectionManager
			.getRedisClient()
			.hset(this.prefix, key, JSON.stringify(this.getShortSession(session)));
	}

	public async removeSession(
		session: Pick<ICollaborationSession, "tenantId" | "documentId">,
	): Promise<void> {
		const key = this.getFieldKey(session);
		await this.redisClientConnectionManager.getRedisClient().hdel(this.prefix, key);
	}

	public async getSession(
		session: Pick<ICollaborationSession, "tenantId" | "documentId">,
	): Promise<ICollaborationSession | undefined> {
		const key = this.getFieldKey(session);
		const sessionJson = await this.redisClientConnectionManager
			.getRedisClient()
			.hget(this.prefix, key);
		if (sessionJson === null) {
			return undefined;
		}

		return this.getFullSession(key, JSON.parse(sessionJson));
	}

	public async getAllSessions(limit?: number): Promise<ICollaborationSession[]> {
		const sessions: ICollaborationSession[] = [];
		await this.iterateAllSessions(async (session: ICollaborationSession) => {
			sessions.push(session);
		}, limit);
		return sessions;
	}

	public async iterateAllSessions<T>(
		callback: (session: ICollaborationSession) => Promise<T>,
		limit?: number,
	): Promise<T[]> {
		const scanBatchDelayMs = this.options.scanBatchDelayMs ?? 0;
		if (scanBatchDelayMs > 0) {
			return this.iterateAllSessionsPaced(callback, scanBatchDelayMs, limit);
		}
		// Use HSCAN to iterate over te key:value pairs of the hashmap
		// in batches to get all sessions with minimal impact on Redis.
		const sessionJsonScanStream = this.redisClientConnectionManager
			.getRedisClient()
			.hscanStream(this.prefix, { count: this.options.maxScanBatchSize });

		return new Promise((resolve, reject) => {
			const callbackPs: Promise<T>[] = [];
			let processedCount = 0;
			sessionJsonScanStream.on("data", (result: string[]) => {
				if (result.length === 0) {
					// When redis scan is done, it pushes null to the stream.
					// This should only trigger the "end" event, but we should check for it to be safe.
					return;
				}
				if (!Array.isArray(result) || result.length % 2 !== 0) {
					throw new Error("Invalid scan result");
				}
				// The scan stream emits an array of alternating field keys and values.
				// For example, a hashmap like { key1: value1, key2: value2 } would emit ["key1", "value1", "key2", "value2"].
				for (let i = 0; i < result.length; i += 2) {
					const fieldKey = result[i];
					const sessionJson = result[i + 1];
					const fullSession = this.getFullSession(fieldKey, JSON.parse(sessionJson));
					// Call the callback for each session.
					// We do not await the callback here to allow for concurrent processing of sessions.
					callbackPs.push(callback(fullSession));
					processedCount++;
					if (limit !== undefined && processedCount >= limit) {
						// If we have reached the limit, end the stream early.
						sessionJsonScanStream.destroy();
						resolve(Promise.all(callbackPs));
						return;
					}
				}
			});
			sessionJsonScanStream.on("end", () => {
				resolve(Promise.all(callbackPs));
			});
			sessionJsonScanStream.on("error", (error) => {
				reject(error);
			});
		});
	}

	private async iterateAllSessionsPaced<T>(
		callback: (session: ICollaborationSession) => Promise<T>,
		scanBatchDelayMs: number,
		limit?: number,
	): Promise<T[]> {
		const results: T[] = [];
		let cursor = "0";
		do {
			const [nextCursor, entries] = await this.redisClientConnectionManager
				.getRedisClient()
				.hscan(this.prefix, cursor, "COUNT", this.options.maxScanBatchSize);
			cursor = nextCursor;
			if (!Array.isArray(entries) || entries.length % 2 !== 0) {
				throw new Error("Invalid scan result");
			}
			const sessions: ICollaborationSession[] = [];
			for (let i = 0; i < entries.length; i += 2) {
				sessions.push(this.getFullSession(entries[i], JSON.parse(entries[i + 1])));
				if (limit !== undefined && results.length + sessions.length >= limit) {
					break;
				}
			}
			const pageResults = await Promise.all(
				sessions.map(async (session) => callback(session)),
			);
			for (const result of pageResults) {
				results.push(result);
			}
			if (limit !== undefined && results.length >= limit) {
				return results;
			}
			if (cursor !== "0") {
				await new Promise<void>((resolve) => setTimeout(resolve, scanBatchDelayMs));
			}
		} while (cursor !== "0");
		return results;
	}

	private getShortSession(session: ICollaborationSession): IShortCollaborationSession {
		return {
			fjt: session.firstClientJoinTime,
			llt: session.lastClientLeaveTime,
			ljt: session.latestClientJoinTime,
			tp: {
				hwc: session.telemetryProperties.hadWriteClient,
				tlj: session.telemetryProperties.totalClientsJoined,
				mcc: session.telemetryProperties.maxConcurrentClients,
				soc: session.telemetryProperties.sessionOpCount,
				ssc: session.telemetryProperties.sessionSignalCount,
			},
		};
	}

	private getFullSession(
		fieldKey: string,
		shortSession: IShortCollaborationSession,
	): ICollaborationSession {
		return {
			...this.getTenantIdDocumentIdFromFieldKey(fieldKey),
			firstClientJoinTime: shortSession.fjt,
			latestClientJoinTime: shortSession.ljt,
			lastClientLeaveTime: shortSession.llt,
			telemetryProperties: {
				hadWriteClient: shortSession.tp.hwc,
				totalClientsJoined: shortSession.tp.tlj,
				maxConcurrentClients: shortSession.tp.mcc,
				sessionOpCount: shortSession.tp.soc,
				sessionSignalCount: shortSession.tp.ssc,
			},
		};
	}

	private getFieldKey(session: Pick<ICollaborationSession, "tenantId" | "documentId">): string {
		return `${session.tenantId}:${session.documentId}`;
	}

	private getTenantIdDocumentIdFromFieldKey(fieldKey: string): {
		tenantId: string;
		documentId: string;
	} {
		const [tenantId, documentId] = fieldKey.split(":");
		return { tenantId, documentId };
	}
}
