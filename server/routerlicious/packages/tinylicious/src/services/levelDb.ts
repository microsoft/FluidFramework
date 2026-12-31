/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { EventEmitter } from "node:events";

import type { ICollection, IDb, IDbFactory } from "@fluidframework/server-services-core";
import { Level } from "level";
import sublevel from "level-sublevel";

import { Collection, callbackToPromise, type ICollectionProperty } from "./levelDbCollection";

const MaxFetchSize = 2000;

export class LevelDb extends EventEmitter implements IDb {
	private readonly db: any;
	private readonly collections = new Map<string, Collection<any>>();

	constructor(private readonly path: string) {
		super();
		this.db = sublevel(
			new Level(this.path, {
				valueEncoding: "json",
			}),
		);
	}

	public async close(): Promise<void> {
		return callbackToPromise((callback) => this.db.close(callback));
	}

	public collection<T>(name: string): ICollection<T> {
		// A collection serializes its own updates, so every user of a collection must share its instance.
		let collection = this.collections.get(name);
		if (collection === undefined) {
			collection = new Collection(this.db.sublevel(name), this.getProperty(name));
			this.collections.set(name, collection);
		}
		return collection as ICollection<T>;
	}

	public async dropCollection(name: string): Promise<boolean> {
		throw new Error("Method Not Implemented");
	}

	// LevelDB is a pure key value storage so we need to know the fields prior to generate insertion key.
	// (similar to createIndex() call in mongodb)
	private getProperty(name: string): ICollectionProperty {
		switch (name) {
			case "deltas": {
				return {
					indexes: ["tenantId", "documentId", "operation.sequenceNumber"],
					limit: MaxFetchSize,
				};
			}
			case "documents": {
				return {
					indexes: ["tenantId", "documentId"],
				};
			}
			case "nodes": {
				return {
					indexes: ["_id"],
				};
			}
			case "scribeDeltas": {
				return {
					indexes: ["tenantId", "documentId", "operation.sequenceNumber"],
					limit: MaxFetchSize,
				};
			}
			case "content": {
				return {
					indexes: ["tenantId", "documentId", "sequenceNumber"],
					limit: MaxFetchSize,
				};
			}
			case "checkpoints": {
				return {
					indexes: ["_id"],
				};
			}
			default: {
				throw new Error(`Collection ${name} not implemented.`);
			}
		}
	}
}

export class LevelDbFactory implements IDbFactory {
	private readonly db: LevelDb;

	constructor(path: string) {
		this.db = new LevelDb(path);
	}

	public async connect(): Promise<IDb> {
		return this.db;
	}
}
