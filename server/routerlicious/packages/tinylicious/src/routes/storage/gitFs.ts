/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";

import { Lumberjack } from "@fluidframework/server-services-telemetry";

async function writeFile(...args: Parameters<typeof fs.promises.writeFile>): Promise<void> {
	const [filename, data, options] = args;
	if (
		typeof filename !== "string" ||
		!/[\\/]objects[\\/][0-9a-f]{2}[\\/][0-9a-f]{38}$/u.test(filename)
	) {
		return fs.promises.writeFile(...args);
	}

	// A loose object's final name must not become visible until all its bytes are written.
	const temporaryPath = path.join(path.dirname(filename), `tmp_obj_${randomUUID()}`);
	const mode = typeof options === "object" ? options?.mode : undefined;
	const handle = await fs.promises.open(temporaryPath, "wx", mode);
	let failed = false;
	let failure: unknown;
	try {
		try {
			await fs.promises.writeFile(handle, data, options);
		} finally {
			await handle.close();
		}
		try {
			// A hard link publishes without replacing another writer's completed object.
			await fs.promises.link(temporaryPath, filename);
		} catch (error) {
			if (
				typeof error !== "object" ||
				error === null ||
				!("code" in error) ||
				error.code !== "EEXIST"
			) {
				throw error;
			}
		}
	} catch (error) {
		failed = true;
		failure = error;
	}
	try {
		await fs.promises.unlink(temporaryPath);
	} catch (error) {
		if (failed) {
			Lumberjack.error("Failed to remove temporary Git object", { temporaryPath }, error);
		} else {
			failed = true;
			failure = error;
		}
	}
	if (failed) {
		throw failure;
	}
}

export const gitFs: typeof fs = {
	...fs,
	promises: { ...fs.promises, writeFile },
};
