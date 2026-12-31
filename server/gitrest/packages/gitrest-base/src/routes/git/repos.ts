/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { NetworkError } from "@fluidframework/server-services-client";
import { handleResponse } from "@fluidframework/server-services-shared";
import { Router } from "express";

import {
	Constants,
	getRepoManagerParamsFromRequest,
	type IRepositoryManagerFactory,
	logAndThrowApiError,
} from "../../utils";

/**
 * Creates document storage backfill and legacy repository compatibility routes.
 */
export function create(repoManagerFactory: IRepositoryManagerFactory): Router {
	const router: Router = Router();

	router.post("/repos/:owner/:repo/internal/document-storage/backfill", (request, response) => {
		const params = getRepoManagerParamsFromRequest(request);
		const result = (async () => {
			const routing = request.get(Constants.StorageRoutingIdHeader)?.split(":");
			if (routing?.length !== 2 || routing.some((part) => part.length === 0)) {
				throw new NetworkError(400, "Invalid document storage routing identity.", false);
			}
			if (params.isEphemeralContainer === true) {
				throw new NetworkError(400, "Durable document storage is required.", false);
			}
			if (repoManagerFactory.backfillDocumentStorage === undefined) {
				throw new NetworkError(501, "Document storage backfill is not configured.", false);
			}
			await repoManagerFactory.backfillDocumentStorage(params);
		})().catch((error) => logAndThrowApiError(error, request, params));
		handleResponse(result, response, undefined, undefined, 204);
	});

	/**
	 * Acknowledges legacy repository creation requests without accessing storage.
	 * Document repositories are created by write APIs.
	 */
	router.post("/:owner/repos", (request, response, next) => {
		return response.status(201).send();
	});

	/**
	 * Acknowledges legacy repository lookup requests without accessing storage.
	 * The returned name identifies the legacy tenant repository, not a document repository.
	 */
	router.get("/repos/:owner/:repo", (request, response, next) => {
		const result = { name: request.params.repo };

		return response.status(200).json(result);
	});

	return router;
}
