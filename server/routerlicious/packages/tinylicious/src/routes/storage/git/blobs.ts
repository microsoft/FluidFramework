/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { Uint8ArrayToString } from "@fluidframework/common-utils";
import type { IBlob, ICreateBlobParams, ICreateBlobResponse } from "@fluidframework/gitresources";
import { Lumberjack } from "@fluidframework/server-services-telemetry";
// eslint-disable-next-line import-x/no-deprecated
import { Router } from "express";
import * as git from "isomorphic-git";
import type nconf from "nconf";

import { gitFs as fs } from "../gitFs";
import * as utils from "../utils";

export async function createBlob(
	store: nconf.Provider,
	tenantId: string,
	authorization: string,
	body: ICreateBlobParams,
): Promise<ICreateBlobResponse> {
	const buffer = Buffer.from(body.content, body.encoding);

	const sha = await git.writeBlob({
		fs,
		dir: utils.getGitDir(store, tenantId),
		blob: buffer,
	});

	return {
		sha,
		url: "",
	};
}

export async function getBlob(
	store: nconf.Provider,
	tenantId: string,
	authorization: string,
	sha: string,
	useCache: boolean,
): Promise<IBlob> {
	const gitObj = await git.readBlob({
		fs,
		dir: utils.getGitDir(store, tenantId),
		oid: sha,
	});
	const buffer = gitObj.blob as Buffer;

	const result: IBlob = {
		url: "",
		sha,
		size: buffer.length,
		// eslint-disable-next-line import-x/no-deprecated
		content: Uint8ArrayToString(buffer, "base64"),
		encoding: "base64",
	};

	return result;
}

export function create(store: nconf.Provider): Router {
	const router: Router = Router();

	router.post("/repos/:ignored?/:tenantId/git/blobs", (request, response) => {
		const blobP = createBlob(
			store,
			request.params.tenantId,
			request.get("Authorization") ?? "",
			request.body,
		);

		utils.handleResponse(blobP, response, false, 201);
	});

	/**
	 * Retrieves the given blob from the repository
	 */
	router.get("/repos/:ignored?/:tenantId/git/blobs/:sha", (request, response) => {
		const useCache = !("disableCache" in request.query);
		const blobP = getBlob(
			store,
			request.params.tenantId,
			request.get("Authorization") ?? "",
			request.params.sha,
			useCache,
		);

		utils.handleResponse(blobP, response, useCache);
	});

	/**
	 * Retrieves the given blob as an image
	 */
	router.get("/repos/:ignored?/:tenantId/git/blobs/raw/:sha", (request, response) => {
		const useCache = !("disableCache" in request.query);

		const blobP = getBlob(
			store,
			request.params.tenantId,
			request.get("Authorization") ?? "",
			request.params.sha,
			useCache,
		);

		blobP.then(
			(blob) => {
				if (useCache) {
					response.setHeader("Cache-Control", "public, max-age=31536000");
				}
				response
					.status(200)
					.write(Buffer.from(blob.content, "base64"), () => response.end());
			},
			(error) => {
				Lumberjack.error(
					"Tinylicious raw blob request failed",
					{ method: request.method, path: request.path },
					error,
				);
				response.status(400).json(error);
			},
		);
	});

	return router;
}
