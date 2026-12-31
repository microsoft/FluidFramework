/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { Lumberjack } from "@fluidframework/server-services-telemetry";
import type {
	IRedisParameters,
	IRedisClientConnectionManager,
} from "@fluidframework/server-services-utils";

/**
 * Identifies an entry in an explicit tenant-cache category.
 */
export interface INamespacedTenantCacheKey {
	/**
	 * Category stored in a separate Redis namespace from unclassified entries.
	 */
	readonly namespace: "tenantDetails" | "verifiedToken";
	/**
	 * Tenant ID or token text identifying the entry within its category.
	 */
	readonly key: string;
}

/**
 * Caches tenant details and tokens in Redis with expiry.
 *
 * @remarks
 * String keys address unclassified entries.
 * Categorized keys use separate outer namespaces so they cannot overlap unclassified entries.
 */
export class RedisTenantCache {
	private readonly expireAfterSeconds: number = 60 * 60 * 24;
	private readonly prefix: string = "tenant";

	constructor(
		private readonly redisClientConnectionManager: IRedisClientConnectionManager,
		parameters?: IRedisParameters,
	) {
		if (parameters?.expireAfterSeconds) {
			this.expireAfterSeconds = parameters.expireAfterSeconds;
		}

		if (parameters?.prefix) {
			this.prefix = parameters.prefix;
		}

		redisClientConnectionManager.addErrorHandler(undefined, "Redis Tenant Cache Error");
	}

	public async exists(item: string | INamespacedTenantCacheKey): Promise<boolean> {
		try {
			const result = await this.redisClientConnectionManager
				.getRedisClient()
				.exists(this.getKey(item));
			return result >= 1;
		} catch (error) {
			Lumberjack.error("Redis Tenant Cache error in exists", undefined, error);
			// Calling class also has a catch block
			throw error;
		}
	}

	public async set(
		key: string | INamespacedTenantCacheKey,
		value: string = "",
		expireAfterSeconds: number = this.expireAfterSeconds,
	): Promise<void> {
		try {
			const result = await this.redisClientConnectionManager
				.getRedisClient()
				.set(this.getKey(key), value, "EX", expireAfterSeconds);
			if (result !== "OK") {
				throw new Error(result);
			}
		} catch (error) {
			Lumberjack.error("Redis Tenant Cache error in set", undefined, error);
			// Calling class also has a catch block
			throw error;
		}
	}

	public async delete(key: string | INamespacedTenantCacheKey): Promise<boolean> {
		try {
			const result = await this.redisClientConnectionManager
				.getRedisClient()
				.del(this.getKey(key));
			return result === 1;
		} catch (error) {
			Lumberjack.error("Redis Tenant Cache error in delete", undefined, error);
			// Calling class does not have a catch block
			return false;
		}
	}

	public async get(key: string | INamespacedTenantCacheKey): Promise<string | null> {
		try {
			return await this.redisClientConnectionManager.getRedisClient().get(this.getKey(key));
		} catch (error) {
			Lumberjack.error("Redis Tenant Cache error in get", undefined, error);
			// Calling class also has a catch block
			throw error;
		}
	}

	/**
	 * Builds a Redis key, keeping categorized and unclassified entries in disjoint namespaces.
	 */
	private getKey(item: string | INamespacedTenantCacheKey): string {
		if (typeof item === "string") {
			return `${this.prefix}:${item}`;
		}
		return `${this.prefix}-${item.namespace}:${item.key}`;
	}
}
