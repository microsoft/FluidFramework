/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";

import { Lumberjack } from "@fluidframework/server-services-telemetry";

const linkUnsupportedCodes = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"]);

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "string"
		? error.code
		: undefined;
}

async function writeFile(...args: Parameters<typeof fs.promises.writeFile>): Promise<void> {
	const [filename, data, options] = args;
	// Ref names can't have a component starting with ".", so only loose objects match this path.
	if (
		typeof filename !== "string" ||
		!/[\\/]\.git[\\/]objects[\\/][0-9a-f]{2}[\\/][0-9a-f]{38}$/u.test(filename)
	) {
		return fs.promises.writeFile(...args);
	}

	// A loose object's final name must not become visible until all its bytes are written.
	const temporaryPath = path.join(path.dirname(filename), `tmp_obj_${randomUUID()}`);
	const mode = typeof options === "object" ? options?.mode : undefined;
	const handle = await fs.promises.open(temporaryPath, "wx", mode);
	let failed = false;
	let failure: unknown;
	let temporaryMoved = false;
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
			const code = errorCode(error);
			if (code !== "EEXIST") {
				if (code === undefined || !linkUnsupportedCodes.has(code)) {
					throw error;
				}
				try {
					// Complete objects with the same name have the same content, so replacement is safe.
					await fs.promises.rename(temporaryPath, filename);
					temporaryMoved = true;
				} catch (renameError) {
					if (["EIO", "ENOSPC"].includes(errorCode(renameError) ?? "")) {
						throw renameError;
					}
					// A competing writer may have published while rename was blocked by a reader.
					let existing: fs.Stats;
					try {
						existing = await fs.promises.stat(filename);
					} catch (statError) {
						throw errorCode(statError) === "ENOENT" ? renameError : statError;
					}
					if (!existing.isFile()) {
						throw renameError;
					}
				}
			}
		}
	} catch (error) {
		failed = true;
		failure = error;
	}
	if (!temporaryMoved) {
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
	}
	if (failed) {
		throw failure;
	}
}

export const gitFs: typeof fs = {
	...fs,
	promises: { ...fs.promises, writeFile },
};
