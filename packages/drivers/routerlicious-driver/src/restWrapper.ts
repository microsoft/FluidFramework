/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { performanceNow } from "@fluid-internal/client-utils";
import type { ITelemetryBaseProperties } from "@fluidframework/core-interfaces";
import { assert } from "@fluidframework/core-utils/internal";
import type { RateLimiter } from "@fluidframework/driver-utils/internal";
import { GenericNetworkError, NonRetryableError } from "@fluidframework/driver-utils/internal";
import {
	CorrelationIdHeaderName,
	DriverVersionHeaderName,
	RestLessClient,
	getAuthorizationTokenFromCredentials,
} from "@fluidframework/server-services-client";
import type { TelemetryLoggerExt } from "@fluidframework/telemetry-utils/internal";
import {
	PerformanceEvent,
	loggerToMonitoringContext,
	numberFromString,
} from "@fluidframework/telemetry-utils/internal";
import safeStringify from "json-stringify-safe";

import {
	getUrlForTelemetry,
	RouterliciousErrorTypes,
	throwR11sNetworkError,
} from "./errorUtils.js";
import { pkgVersion as driverVersion } from "./packageVersion.js";
import { addOrUpdateQueryParams, type QueryStringType } from "./queryStringUtils.js";
import type { RequestConfig, RawRequestHeaders } from "./request.cjs";
import { RestWrapper } from "./restWrapperBase.js";
import type { ITokenProvider, ITokenResponse } from "./tokens.js";

type AuthorizationHeaderGetter = (token: ITokenResponse) => string;
export type TokenFetcher = (refresh?: boolean) => Promise<ITokenResponse>;

const buildRequestUrl = (requestConfig: RequestConfig): string =>
	requestConfig.baseURL === undefined
		? (requestConfig.url ?? "")
		: `${requestConfig.baseURL ?? ""}${requestConfig.url ?? ""}`;

const buildRequestInitConfig = (requestConfig: RequestConfig): RequestInit => {
	const requestInit: RequestInit = {
		...(requestConfig.method === undefined ? {} : { method: requestConfig.method }),
		// NOTE: Although the RequestHeaders type permits non-string values in the header, here we are
		// guaranteed the requestConfig only has string values in its header.
		headers: requestConfig.headers as Record<string, string>,
		body: requestConfig.data,
	};
	return requestInit;
};

export interface IR11sResponse<T> {
	content: T;
	headers: Map<string, string>;
	propsToLog: ITelemetryBaseProperties;
	requestUrl: string;
}

/**
 * A utility function to create a Routerlicious response without any additional props as we might not have them always.
 * @param content - Response which is equivalent to content.
 * @returns A Routerlicious response without any extra props.
 */
export function createR11sResponseFromContent<T>(content: T): IR11sResponse<T> {
	return {
		content,
		headers: new Map(),
		propsToLog: {},
		requestUrl: "",
	};
}

function headersToMap(headers: Headers): Map<string, string> {
	const newHeaders = new Map<string, string>();
	for (const [key, value] of headers.entries()) {
		newHeaders.set(key, value);
	}
	return newHeaders;
}

export function getPropsToLogFromResponse(headers: {
	// eslint-disable-next-line @rushstack/no-new-null
	get: (id: string) => string | undefined | null;
}): ITelemetryBaseProperties {
	interface LoggingHeader {
		headerName: string;
		logName: string;
	}

	// We rename headers so that otel doesn't scrub them away. Otel doesn't allow
	// certain characters in headers including '-'
	const headersToLog: LoggingHeader[] = [
		{ headerName: CorrelationIdHeaderName, logName: "requestCorrelationId" },
		{ headerName: "content-encoding", logName: "contentEncoding" },
		{ headerName: "content-type", logName: "contentType" },
	];
	const additionalProps: ITelemetryBaseProperties = {
		contentsize: numberFromString(headers.get("content-length")),
	};
	for (const header of headersToLog) {
		const headerValue = headers.get(header.headerName);
		if (headerValue !== undefined && headerValue !== null) {
			additionalProps[header.logName] = headerValue;
		}
	}

	return additionalProps;
}

function getTestRequestKind(path: string): string {
	if (/\/documents\/[^/]+\/session(?:\/|$)/.test(path)) {
		return "sessionDiscovery";
	}
	if (/\/documents(?:\/|$)/.test(path)) {
		return "document";
	}
	return /\/(summaries|blobs|trees|refs|commits|deltas)(?:\/|$)/.exec(path)?.[1] ?? "other";
}

function getTestErrorCodes(error: unknown): string[] {
	const rootCause: unknown = error instanceof Error ? error.cause : undefined;
	const nested: unknown[] =
		rootCause instanceof AggregateError ? rootCause.errors.slice(0, 4) : [];
	return [
		...new Set(
			[error, rootCause, ...nested].flatMap((cause) => {
				if (typeof cause !== "object" || cause === null || !("code" in cause)) {
					return [];
				}
				const { code } = cause;
				return typeof code === "string" &&
					/^(?:E[\dA-Z_]+|UND_ERR_[\dA-Z_]+|CERT_[\dA-Z_]+|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE)$/.test(
						code,
					)
					? [code]
					: [];
			}),
		),
	];
}

let nextTestRequestId = 0;

class RouterliciousRestWrapper extends RestWrapper {
	readonly #restLess = new RestLessClient();
	private readonly testDiagnostics: boolean;
	private token: ITokenResponse | undefined;

	/**
	 * A locally maintained map which saves the number of retries for any REST api call made through restWrapper.
	 * It uses the href of the request url as a key against which it saves the retry counts. Retries are only counted in case of failures.
	 * This feature is added to enable FRS to have more telemetry insights into whether the requests are being retried from same client or multiple.
	 */
	readonly #retryCounter = new Map<string, number>();

	constructor(
		private readonly logger: TelemetryLoggerExt,
		private readonly rateLimiter: RateLimiter,
		private readonly fetchRefreshedToken: TokenFetcher,
		private readonly getAuthorizationHeader: AuthorizationHeaderGetter,
		private readonly useRestLess: boolean,
		baseurl?: string,
		private tokenP?: Promise<ITokenResponse>,
		defaultQueryString: QueryStringType = {},
	) {
		super(baseurl, defaultQueryString);
		this.testDiagnostics =
			loggerToMonitoringContext(logger).config.getBoolean(
				"Fluid.Presence.Test.Diagnostics",
			) === true;
	}

	protected async request<T>(
		requestConfig: RequestConfig,
		statusCode: number,
		canRetry = true,
	): Promise<IR11sResponse<T>> {
		if (requestConfig.params) {
			// delete the retry param, if any. We do this to ensure there is no retry added by any of callers, which would conflict with the one we maintain here in the retryCounter map.
			delete requestConfig.params.retry;
		}

		// Build the complete request url including baseUrl, url and query params. (all except 'retry' query param)
		let completeRequestUrl = addOrUpdateQueryParams(
			buildRequestUrl(requestConfig),
			requestConfig.params ?? {},
		);

		// Check whether this request has been made before or if it is a retry.
		// requestKey is built using the HTTP method appended with the complete URL ommitting the 'retry' param
		const requestKey = `${requestConfig.method ?? ""}|${completeRequestUrl.href}`;
		const requestRetryCount = this.#retryCounter.get(requestKey);
		if (requestRetryCount) {
			completeRequestUrl = addOrUpdateQueryParams(completeRequestUrl, {
				retry: requestRetryCount,
			});
		}

		const testRequestStart = this.testDiagnostics ? performanceNow() : undefined;
		const testRequestDetails =
			testRequestStart === undefined
				? undefined
				: {
						requestId: nextTestRequestId++,
						requestKind: getTestRequestKind(completeRequestUrl.pathname),
						method: requestConfig.method,
						retryCount: requestRetryCount ?? 0,
					};
		if (testRequestDetails !== undefined) {
			this.logger.sendTelemetryEvent({
				eventName: "PresenceTestRequest",
				details: { ...testRequestDetails, outcome: "requestStarted" },
			});
		}
		const config: RequestConfig = {
			...requestConfig,
			headers: await this.generateHeaders(requestConfig.headers),
		};

		// RestLessClient.translate() returns AxiosRequestConfig (from server-services-client),
		// which is structurally compatible with our RequestConfig type.
		const translatedConfig: RequestConfig = this.useRestLess
			? (this.#restLess.translate(config) as RequestConfig)
			: config;
		const fetchRequestConfig = buildRequestInitConfig(translatedConfig);

		const res = await this.rateLimiter.schedule(async () => {
			const perfStart = performanceNow();
			if (testRequestDetails !== undefined && testRequestStart !== undefined) {
				this.logger.sendTelemetryEvent({
					eventName: "PresenceTestRequest",
					details: {
						...testRequestDetails,
						outcome: "fetchStarted",
						setupElapsedMs: perfStart - testRequestStart,
					},
				});
			}
			const result = await fetch(completeRequestUrl, fetchRequestConfig).catch(
				async (error) => {
					// on failure, add the request entry into the retryCounter map to count the subsequent retries, if any
					this.#retryCounter.set(requestKey, requestRetryCount ? requestRetryCount + 1 : 1);
					if (testRequestDetails !== undefined) {
						this.logger.sendTelemetryEvent({
							eventName: "PresenceTestRequest",
							details: {
								...testRequestDetails,
								outcome: "fetchError",
								elapsedMs: performanceNow() - perfStart,
								causeCodes: getTestErrorCodes(error).join(","),
							},
						});
					}

					const telemetryProps = {
						driverVersion,
						retryCount: requestRetryCount,
						url: getUrlForTelemetry(completeRequestUrl.hostname, completeRequestUrl.pathname),
						requestMethod: fetchRequestConfig.method,
					};

					// Browser Fetch throws a TypeError on network error, `node-fetch` throws a FetchError
					const isNetworkError = ["TypeError", "FetchError"].includes(error?.name);
					const errorMessage = isNetworkError
						? `NetworkError: ${error.message}`
						: safeStringify(error);
					// If a service is temporarily down or a browser resource limit is reached, RestWrapper will throw
					// a network error with no status code (e.g. err:ERR_CONN_REFUSED or err:ERR_FAILED) and
					// the error message will start with NetworkError as defined in restWrapper.ts
					// If there exists a self-signed SSL certificates error, throw a NonRetryableError
					// TODO: instead of relying on string matching, filter error based on the error code like we do for websocket connections
					const err = errorMessage.includes("failed, reason: self signed certificate")
						? new NonRetryableError(
								errorMessage,
								RouterliciousErrorTypes.sslCertError,
								telemetryProps,
							)
						: new GenericNetworkError(
								errorMessage,
								errorMessage.startsWith("NetworkError"),
								telemetryProps,
							);
					throw err;
				},
			);
			return {
				response: result,
				duration: performanceNow() - perfStart,
			};
		});

		const response = res.response;
		if (testRequestDetails !== undefined) {
			const correlationId = response.headers.get(CorrelationIdHeaderName);
			this.logger.sendTelemetryEvent({
				eventName: "PresenceTestRequest",
				details: {
					...testRequestDetails,
					outcome: "response",
					elapsedMs: res.duration,
					statusCode: response.status,
					requestCorrelationId:
						correlationId !== null && /^[\w:-]{1,128}$/.test(correlationId)
							? correlationId
							: undefined,
				},
			});
		}
		const headers = headersToMap(response.headers);

		let start = performanceNow();
		const text = await response.text();
		const receiveContentTime = performanceNow() - start;

		const bodySize = text.length;
		start = performanceNow();
		const responseBody: any = response.headers
			.get("content-type")
			?.includes("application/json")
			? JSON.parse(text)
			: text;
		const parseTime = performanceNow() - start;

		// Success
		if (response.ok || response.status === statusCode) {
			// on successful response, remove the entry from the retryCounter map
			this.#retryCounter.delete(requestKey);
			const result = responseBody as T;
			return {
				content: result,
				headers,
				requestUrl: completeRequestUrl.href,
				propsToLog: {
					...getPropsToLogFromResponse(headers),
					bodySize,
					receiveContentTime,
					parseTime,
					fetchTime: res.duration,
				},
			};
		}

		// Failure
		// on failure, add the request entry into the retryCounter map to count the subsequent retries
		this.#retryCounter.set(requestKey, requestRetryCount ? requestRetryCount + 1 : 1);

		if (response.status === 401 && canRetry) {
			// Refresh Authorization header and retry once
			this.token = await this.fetchRefreshedToken(true /* refreshToken */);
			return this.request<T>({ ...config }, statusCode, false);
		}
		if (response.status === 429 && responseBody?.retryAfter > 0) {
			// Retry based on retryAfter[Seconds]
			return new Promise<IR11sResponse<T>>((resolve, reject) =>
				setTimeout(() => {
					// use the original request URL without the retryCount appended
					this.request<T>({ ...config }, statusCode)
						.then(resolve)
						.catch(reject);
				}, responseBody.retryAfter * 1000),
			);
		}

		const responseSummary =
			responseBody === undefined
				? response.statusText
				: typeof responseBody === "string"
					? responseBody
					: safeStringify(responseBody);
		throwR11sNetworkError(
			`R11s fetch error: ${responseSummary}`,
			response.status,
			responseBody?.retryAfter,
			{
				...getPropsToLogFromResponse(headers),
				driverVersion,
				url: getUrlForTelemetry(completeRequestUrl.hostname, completeRequestUrl.pathname),
				requestMethod: fetchRequestConfig.method,
			},
		);
	}

	private async generateHeaders(
		requestHeaders?: RawRequestHeaders | undefined,
	): Promise<RawRequestHeaders> {
		const token = await this.getToken();
		assert(token !== undefined, 0x679 /* token should be present */);
		const headers: RawRequestHeaders = {
			...requestHeaders,
			[DriverVersionHeaderName]: driverVersion,
			// NOTE: If this.authorizationHeader is undefined, should "Authorization" be removed entirely?
			Authorization: this.getAuthorizationHeader(token),
		};
		return headers;
	}

	public async getToken(): Promise<ITokenResponse> {
		if (this.token !== undefined) {
			return this.token;
		}
		const token = await (this.tokenP ?? this.fetchRefreshedToken());
		this.setToken(token);
		this.tokenP = undefined;
		return token;
	}

	public setToken(token: ITokenResponse): void {
		this.token = token;
	}
}

export class RouterliciousStorageRestWrapper extends RouterliciousRestWrapper {
	private constructor(
		logger: TelemetryLoggerExt,
		rateLimiter: RateLimiter,
		fetchToken: TokenFetcher,
		getAuthorizationHeader: AuthorizationHeaderGetter,
		useRestLess: boolean,
		baseurl?: string,
		initialTokenP?: Promise<ITokenResponse>,
		defaultQueryString: QueryStringType = {},
	) {
		super(
			logger,
			rateLimiter,
			fetchToken,
			getAuthorizationHeader,
			useRestLess,
			baseurl,
			initialTokenP,
			defaultQueryString,
		);
	}

	public static load(
		tenantId: string,
		tokenFetcher: TokenFetcher,
		logger: TelemetryLoggerExt,
		rateLimiter: RateLimiter,
		useRestLess: boolean,
		baseurl?: string,
		initialTokenP?: Promise<ITokenResponse>,
	): RouterliciousStorageRestWrapper {
		const defaultQueryString = {};

		const getAuthorizationHeader: AuthorizationHeaderGetter = (
			token: ITokenResponse,
		): string => {
			const credentials = {
				password: token.jwt,
				user: tenantId,
			};
			return getAuthorizationTokenFromCredentials(credentials);
		};

		const restWrapper = new RouterliciousStorageRestWrapper(
			logger,
			rateLimiter,
			tokenFetcher,
			getAuthorizationHeader,
			useRestLess,
			baseurl,
			initialTokenP,
			defaultQueryString,
		);

		return restWrapper;
	}
}

export class RouterliciousOrdererRestWrapper extends RouterliciousRestWrapper {
	private constructor(
		logger: TelemetryLoggerExt,
		rateLimiter: RateLimiter,
		fetchToken: TokenFetcher,
		getAuthorizationHeader: AuthorizationHeaderGetter,
		useRestLess: boolean,
		baseurl?: string,
		initialTokenP?: Promise<ITokenResponse>,
		defaultQueryString: QueryStringType = {},
	) {
		super(
			logger,
			rateLimiter,
			fetchToken,
			getAuthorizationHeader,
			useRestLess,
			baseurl,
			initialTokenP,
			defaultQueryString,
		);
	}

	public static load(
		tokenFetcher: TokenFetcher,
		logger: TelemetryLoggerExt,
		rateLimiter: RateLimiter,
		useRestLess: boolean,
		baseurl?: string,
		initialTokenP?: Promise<ITokenResponse>,
	): RouterliciousOrdererRestWrapper {
		const getAuthorizationHeader: AuthorizationHeaderGetter = (
			token: ITokenResponse,
		): string => {
			return `Basic ${token.jwt}`;
		};

		const restWrapper = new RouterliciousOrdererRestWrapper(
			logger,
			rateLimiter,
			tokenFetcher,
			getAuthorizationHeader,
			useRestLess,
			baseurl,
			initialTokenP,
		);

		return restWrapper;
	}
}

export function toInstrumentedR11sOrdererTokenFetcher(
	tenantId: string,
	documentId: string | undefined,
	tokenProvider: ITokenProvider,
	logger: TelemetryLoggerExt,
): TokenFetcher {
	const fetchOrdererToken = async (refreshToken?: boolean): Promise<ITokenResponse> => {
		return PerformanceEvent.timedExecAsync(
			logger,
			{
				eventName: "FetchOrdererToken",
				docId: documentId,
			},
			async () => {
				const ordererToken = await tokenProvider.fetchOrdererToken(
					tenantId,
					documentId,
					refreshToken,
				);

				return ordererToken;
			},
		);
	};
	return fetchOrdererToken;
}

export function toInstrumentedR11sStorageTokenFetcher(
	tenantId: string,
	documentId: string,
	tokenProvider: ITokenProvider,
	logger: TelemetryLoggerExt,
): TokenFetcher {
	const fetchStorageToken = async (refreshToken?: boolean): Promise<ITokenResponse> => {
		return PerformanceEvent.timedExecAsync(
			logger,
			{
				eventName: "FetchStorageToken",
				docId: documentId,
			},
			async () => {
				// Craft credentials using tenant id and token
				const storageToken = await tokenProvider.fetchStorageToken(
					tenantId,
					documentId,
					refreshToken,
				);

				return storageToken;
			},
		);
	};
	return fetchStorageToken;
}
