/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import * as path from "node:path";

import { Lumberjack } from "@fluidframework/server-services-telemetry";
import type { Response } from "express";
import type nconf from "nconf";

/**
 * Helper function to handle a promise that should be returned to the user
 */
export function handleResponse<T>(
	resultP: Promise<T>,
	response: Response,
	cache = true,
	status: number = 200,
	handler: (value: T) => void = (value) => value,
) {
	resultP.then(handler).then(
		(result) => {
			if (cache) {
				response.setHeader("Cache-Control", "public, max-age=31536000");
			}

			response.status(status).json(result);
		},
		(error) => {
			Lumberjack.error(
				"Tinylicious storage request failed",
				{ method: response.req.method, path: response.req.path },
				error,
			);
			response.status(400).json(error);
		},
	);
}

export function getGitDir(store: nconf.Provider, tenantId: string) {
	const directory = store.get("storage");
	return path.join(directory, `./${tenantId}`);
}
