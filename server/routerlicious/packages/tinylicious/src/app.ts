/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// eslint-disable-next-line import-x/no-deprecated
import type { TypedEventEmitter } from "@fluidframework/common-utils";
import type { ICollaborationSessionEvents } from "@fluidframework/server-lambdas";
import type { IDocumentStorage, MongoManager } from "@fluidframework/server-services-core";
import { RestLessServer } from "@fluidframework/server-services-shared";
import { Lumberjack } from "@fluidframework/server-services-telemetry";
import { json, urlencoded } from "body-parser";
import compression from "compression";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { Router } from "express";
import safeStringify from "json-stringify-safe";
import morgan from "morgan";
import type { Provider } from "nconf";
import * as winston from "winston";

import { create as createRoutes } from "./routes";

// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const split = require("split");

/**
 * Basic stream logging interface for libraries that require a stream to pipe output to (re: Morgan)
 */
const stream = split().on("data", (message) => {
	winston.info(message);
});

/**
 * Returns the error to log for a failed request.
 * @remarks Body parser errors include the request body, and their messages can quote it, so only their status and
 * type are logged.
 */
function getLoggedError(error: unknown): unknown {
	const { body, status, type } = (error ?? {}) as {
		body?: unknown;
		status?: unknown;
		type?: unknown;
	};
	if (body === undefined) {
		return error;
	}
	return Object.assign(new Error("Failed to parse the request body"), { status, type });
}

export function create(
	config: Provider,
	storage: IDocumentStorage,
	mongoManager: MongoManager,
	// eslint-disable-next-line import-x/no-deprecated
	collaborationSessionEventEmitter: TypedEventEmitter<ICollaborationSessionEvents> | undefined,
) {
	// Maximum REST request size
	const requestSize = config.get("alfred:restJsonSize");

	// Express app configuration
	const app = express();

	// initialize RestLess server translation
	const restLessMiddleware: () => express.RequestHandler = () => {
		const restLessServer = new RestLessServer();
		return (req, res, next) => {
			restLessServer
				.translate(req, res)
				.then(() => next())
				.catch(next);
		};
	};
	app.use(restLessMiddleware());

	// Running behind iisnode
	app.set("trust proxy", 1);

	app.use(compression());
	app.use(morgan(config.get("logger:morganFormat"), { stream }));

	app.use(cookieParser());
	app.use(json({ limit: requestSize }));
	app.use(urlencoded({ limit: requestSize, extended: false }));

	// Bind routes
	const routes = createRoutes(config, mongoManager, storage, collaborationSessionEventEmitter);

	app.use(cors());
	app.use(routes.storage);
	app.use(routes.ordering);

	// Basic Help Message
	app.use(
		Router().get("/", (req, res) => {
			res.status(200).send(
				"This is Tinylicious. Learn more at https://github.com/microsoft/FluidFramework/tree/main/server/routerlicious/packages/tinylicious",
			);
		}),
	);

	// Catch 404 and forward to error handler
	app.use((req, res, next) => {
		const err = new Error("Not Found");
		(err as any).status = 404;
		next(err);
	});

	// Error handlers
	app.use((err, req, res, next) => {
		Lumberjack.error(
			"Tinylicious request failed",
			{ method: req.method, path: req.path },
			getLoggedError(err),
		);
		res.status(err.status || 500);
		res.json({ error: safeStringify(err), message: err.message });
	});

	return app;
}
