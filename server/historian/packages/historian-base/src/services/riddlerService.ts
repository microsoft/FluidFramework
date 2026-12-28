/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { ITokenClaims } from "@fluidframework/protocol-definitions";
import {
	BasicRestWrapper,
	isNetworkError,
	NetworkError,
	type RestWrapper,
	validateTokenClaimsExpiration,
} from "@fluidframework/server-services-client";
import type {
	ITenantConfig,
	ITenantConfigManager,
	ICache,
	IInvalidTokenError,
} from "@fluidframework/server-services-core";
import {
	BaseTelemetryProperties,
	Lumberjack,
	getGlobalTelemetryContext,
} from "@fluidframework/server-services-telemetry";
import { logHttpMetrics } from "@fluidframework/server-services-utils";
import { decode } from "jsonwebtoken";
import { v4 as uuid } from "uuid";

import { getRequestErrorTranslator } from "../utils";

import type { ITenantService } from "./definitions";
import type { INamespacedTenantCacheKey, RedisTenantCache } from "./redisTenantCache";

/**
 * Namespaces tenant details separately from verified-token markers.
 */
function getTenantDetailsCacheKey(tenantId: string): INamespacedTenantCacheKey {
	return { namespace: "tenantDetails", key: tenantId };
}

/**
 * Namespaces verified-token markers separately from tenant details and raw-key entries.
 */
function getVerifiedTokenCacheKey(token: string): INamespacedTenantCacheKey {
	return { namespace: "verifiedToken", key: token };
}

export class RiddlerService implements ITenantService, ITenantConfigManager {
	private readonly restWrapper: RestWrapper;
	constructor(
		endpoint: string,
		private readonly cache: RedisTenantCache,
		private readonly maxTokenLifetimeSec: number,
		private readonly redisCacheForInvalidToken?: ICache,
	) {
		this.restWrapper = new BasicRestWrapper(
			endpoint,
			undefined,
			undefined,
			undefined,
			{
				"Accept": "application/json",
				"Content-Type": "application/json",
			},
			undefined,
			undefined,
			undefined,
			() =>
				getGlobalTelemetryContext().getProperties().correlationId ??
				uuid() /* getCorrelationId */,
			() => getGlobalTelemetryContext().getProperties() /* getTelemetryContextProperties */,
			undefined /* refreshTokenIfNeeded */,
			logHttpMetrics,
			() => getGlobalTelemetryContext().getProperties().serviceName ?? "" /* serviceName */,
		);
	}

	public async getTenant(
		tenantId: string,
		token: string,
		includeDisabledTenant = false,
	): Promise<ITenantConfig> {
		const [tenant] = await Promise.all([
			this.getTenantDetails(tenantId, includeDisabledTenant),
			this.verifyToken(tenantId, token, includeDisabledTenant),
		]);
		return tenant;
	}

	public async deleteFromCache(tenantId: string, token: string): Promise<boolean> {
		const results = await Promise.all([
			this.cache.delete(getTenantDetailsCacheKey(tenantId)),
			this.cache.delete(getVerifiedTokenCacheKey(token)),
		]);

		return results.every(Boolean);
	}

	private async getTenantDetails(
		tenantId: string,
		includeDisabledTenant = false,
	): Promise<ITenantConfig> {
		const lumberProperties = { [BaseTelemetryProperties.tenantId]: tenantId };
		const cacheKey = getTenantDetailsCacheKey(tenantId);
		const cachedDetail = await this.cache.get(cacheKey).catch((error) => {
			Lumberjack.error(`Error fetching tenant details from cache`, lumberProperties, error);
			return undefined;
		});
		if (cachedDetail) {
			Lumberjack.verbose(`Resolving tenant details from cache`, lumberProperties);
			return JSON.parse(cachedDetail) as ITenantConfig;
		}
		const tenantUrl = `/api/tenants/${tenantId}`;
		const details = await this.restWrapper
			.get<ITenantConfig>(tenantUrl, { includeDisabledTenant })
			.catch(getRequestErrorTranslator(tenantUrl, "GET", lumberProperties));
		this.cache.set(cacheKey, JSON.stringify(details)).catch((error) => {
			Lumberjack.error(`Error caching tenant details to redis`, lumberProperties, error);
		});
		return details;
	}

	public async getTenantStorageName(tenantId: string): Promise<string> {
		const tenantConfig = await this.getTenantDetails(tenantId);
		const result = tenantConfig?.customData?.storageName as string;
		if (!result) {
			Lumberjack.error(`Tenant storage name not found`, {
				[BaseTelemetryProperties.tenantId]: tenantId,
			});
		}
		return result;
	}

	private throwInvalidTokenErrorAsNetworkError(cachedInvalidTokenError: string): void {
		try {
			const errorObject: IInvalidTokenError = JSON.parse(cachedInvalidTokenError);
			const networkError = new NetworkError(
				errorObject.code,
				errorObject.message,
				false,
				false,
				undefined,
				"InvalidTokenCache",
			);
			throw networkError;
		} catch (error: unknown) {
			if (isNetworkError(error)) {
				throw error;
			}
			// Do not throw an error if the cached invalid token error is not a valid JSON
			Lumberjack.error("Failed to parse cached invalid token error", {}, error);
		}
	}

	private async verifyToken(
		tenantId: string,
		token: string,
		includeDisabledTenant = false,
	): Promise<void> {
		const lumberProperties = { [BaseTelemetryProperties.tenantId]: tenantId };
		if (this.redisCacheForInvalidToken) {
			const cachedInvalidTokenError = await this.redisCacheForInvalidToken.get(token);
			if (cachedInvalidTokenError) {
				this.throwInvalidTokenErrorAsNetworkError(cachedInvalidTokenError);
			}
		}
		const cacheKey = getVerifiedTokenCacheKey(token);
		const cachedToken = await this.cache.exists(cacheKey).catch((error) => {
			Lumberjack.error(`Error fetching token from cache`, lumberProperties, error);
			return false;
		});

		if (cachedToken) {
			Lumberjack.verbose(`Resolving token from cache`, lumberProperties);
			return;
		}

		const tokenValidationUrl = `/api/tenants/${tenantId}/validate`;
		try {
			await this.restWrapper
				.post(tokenValidationUrl, { token }, { includeDisabledTenant })
				.catch(getRequestErrorTranslator(tokenValidationUrl, "POST", lumberProperties));

			const claims = decode(token) as ITokenClaims;
			const tokenLifetimeInMSec = validateTokenClaimsExpiration(
				claims,
				this.maxTokenLifetimeSec,
			);

			let tokenLifetimeInSec = Math.floor(tokenLifetimeInMSec / 1000);
			// in case the service clock is behind, reducing the lifetime of token by 5%
			// to avoid using an expired token.
			if (tokenLifetimeInSec) {
				tokenLifetimeInSec = Math.round(
					tokenLifetimeInSec - (tokenLifetimeInSec * 5) / 100,
				);
			}
			this.cache.set(cacheKey, "", tokenLifetimeInSec).catch((error) => {
				Lumberjack.error(`Error caching token to redis`, lumberProperties, error);
			});
		} catch (error: unknown) {
			if (isNetworkError(error)) {
				// In case of a 401 or 403 error, we cache the token in the invalid token cache
				// to avoid hitting the endpoint again with the same token.
				if (error.code === 401 || error.code === 403) {
					const errorToCache: IInvalidTokenError = {
						code: error.code,
						message: error.message,
					};
					// Cache the token in the invalid token cache
					// to avoid hitting the endpoint again with the same token.
					this.redisCacheForInvalidToken
						?.set(token, JSON.stringify(errorToCache))
						.catch((err) => {
							Lumberjack.error(
								`Error caching invalid token error to redis`,
								lumberProperties,
								err,
							);
						});
				}
			}

			// Re-throw the error to maintain the original error handling behavior
			throw error;
		}
	}
}
