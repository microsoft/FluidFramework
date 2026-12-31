/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { Router } from "express";
import * as git from "isomorphic-git";
import type nconf from "nconf";

import { queryParamToString } from "../../../utils";
import { getBlob } from "../git/blobs";
import { gitFs as fs } from "../gitFs";
import * as utils from "../utils";

export async function getContent(
	store: nconf.Provider,
	tenantId: string,
	authorization: string,
	path: string,
	ref: string,
): Promise<any> {
	if (ref === "") {
		return undefined;
	}
	const options = { fs, dir: utils.getGitDir(store, tenantId) };
	let oid: string;
	try {
		oid = await git.resolveRef({ ...options, ref });
	} catch (error) {
		// The recursive walker treated an unresolved ref as an empty tree.
		if (error instanceof git.Errors.NotFoundError) {
			return undefined;
		}
		throw error;
	}
	let { tree } = await git.readTree({ ...options, oid });
	const segments = path.split("/");
	for (const [index, segment] of segments.entries()) {
		const entry = tree.find((candidate) => candidate.path === segment);
		if (entry === undefined) {
			return undefined;
		}
		if (index === segments.length - 1) {
			return getBlob(store, tenantId, authorization, entry.oid, true);
		}
		if (entry.type !== "tree") {
			return undefined;
		}
		({ tree } = await git.readTree({ ...options, oid: entry.oid }));
	}
}

export function create(store: nconf.Provider): Router {
	const router: Router = Router();

	router.get("/repos/:ignored?/:tenantId/contents/*", (request, response) => {
		const contentP = getContent(
			store,
			request.params.tenantId,
			request.get("Authorization") ?? "",
			request.params[0],
			queryParamToString(request.query.ref) ?? "",
		);

		utils.handleResponse(contentP, response, false);
	});

	return router;
}
