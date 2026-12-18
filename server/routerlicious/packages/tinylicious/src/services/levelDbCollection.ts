/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { ICollection } from "@fluidframework/server-services-core";
import * as charwise from "charwise";
import * as _ from "lodash";

export interface ICollectionProperty {
	indexes: string[]; // Index structure for the collection.
	limit?: number; // Range query maximum fetch. If set, last index should be a number.
}

/**
 * Helper function to read a sublevel stream and return a promise for an array of the results.
 */
async function readStream<T>(stream): Promise<T[]> {
	const entries: T[] = [];

	return new Promise<T[]>((resolve, reject) => {
		stream.on("data", (data: T) => {
			entries.push(data);
		});

		stream.on("end", () => {
			resolve(entries);
		});

		stream.on("error", (error) => {
			reject(error);
		});
	});
}

/**
 * Helper function to wait for a sublevel operation that only reports completion through a callback.
 * @remarks Sublevel write operations return nothing, and report errors as "error" events when no callback is given.
 */
export async function callbackToPromise(
	operation: (callback: (error?: unknown) => void) => void,
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		operation((error) => (error ? reject(error) : resolve()));
	});
}

function getValueByKey(propertyBag, key: string) {
	const keys = key.split(".");
	let v = propertyBag;
	for (const splitKey of keys) {
		v = v[splitKey];
	}
	return v;
}

export class Collection<T> implements ICollection<T> {
	/**
	 * The last pending update of each key, which the next update of that key waits for (see `serializeUpdate`).
	 */
	private readonly pendingUpdates = new Map<string, Promise<void>>();

	constructor(
		private readonly db: any,
		private readonly property: ICollectionProperty,
	) {}

	public aggregate(pipeline: any, options?: any): any {
		throw new Error("Method Not Implemented");
	}

	public async updateMany(filter: any, set: any, addToSet: any): Promise<void> {
		throw new Error("Method Not Implemented");
	}
	public async distinct(key: any, query: any): Promise<any> {
		throw new Error("Method Not Implemented");
	}

	public async find(query: any, sort?: any): Promise<T[]> {
		return this.findInternal(query, sort);
	}

	public async findAll(): Promise<T[]> {
		return readStream(this.db.createValueStream());
	}

	// eslint-disable-next-line @rushstack/no-new-null
	public findOne(query: any): Promise<T | null> {
		return this.findOneInternal(query);
	}

	public async update(filter: any, set: any, addToSet: any): Promise<void> {
		return this.serializeUpdate(filter, async () => {
			const value = await this.findOneInternal(filter);
			if (value) {
				// eslint-disable-next-line import-x/namespace
				_.extend(value, set);
				return this.insertOne(value);
			} else {
				throw new Error("Not found");
			}
		});
	}

	public async findAndUpdate(query: any, value: any): Promise<{ value: any; existing: boolean }> {
		throw new Error("Method Not Implemented");
	}

	public async upsert(filter: any, set: any, addToSet: any): Promise<void> {
		return this.serializeUpdate(filter, async () => {
			const value = await this.findOneInternal(filter);
			if (value) {
				// eslint-disable-next-line import-x/namespace
				_.extend(value, set);
				return this.insertOne(value);
			} else {
				// Checkpoint writes supply the key in the filter, not in the update.
				return this.insertOne({ ...filter, ...set });
			}
		});
	}

	public async insertOne(value: any): Promise<any> {
		return this.insertOneInternal(value);
	}

	public async findOrCreate(query: any, value: any): Promise<{ value: any; existing: boolean }> {
		return this.serializeUpdate(query, async () => {
			const existing = await this.findOneInternal(query);
			if (existing) {
				return { value: existing, existing: true };
			} else {
				const item = await this.insertOneInternal(value);
				return { value: item, existing: false };
			}
		});
	}

	public async insertMany(values: any[], ordered: boolean): Promise<void> {
		const batchValues: { type: "put"; key: string; value: any }[] = [];
		for (const value of values) {
			batchValues.push({
				type: "put",
				key: this.getKey(value),
				value,
			});
		}
		return callbackToPromise((callback) => this.db.batch(batchValues, callback));
	}

	public async deleteOne(filter: any): Promise<any> {
		return callbackToPromise((callback) => this.db.del(this.getKey(filter), callback));
	}

	public async deleteMany(filter: any): Promise<any> {
		// Keys only encode indexed fields, so a filter on any other field would delete values it excludes.
		const unindexedFields = Object.keys(filter).filter(
			(field) => !this.property.indexes.includes(field),
		);
		if (unindexedFields.length > 0) {
			throw new Error(
				`deleteMany only supports indexed fields, not: ${unindexedFields.join(", ")}`,
			);
		}

		if (this.property.limit === undefined) {
			// Without a range index, a filter identifies at most one value.
			return this.deleteOne(filter);
		}

		const entries = await readStream<{ key: string; value: unknown }>(
			this.db.createReadStream(this.getRangeKeys(filter)),
		);
		// Keys join IDs without escaping "!", so the range can also contain the keys of another document.
		const identityIndexes = this.property.indexes.slice(0, -1);
		const keys = entries
			.filter(({ value }) =>
				identityIndexes.every((index) => getValueByKey(value, index) === filter[index]),
			)
			.map(({ key }) => key);
		await callbackToPromise((callback) =>
			this.db.batch(
				keys.map((key) => ({ type: "del", key })),
				callback,
			),
		);
	}

	public async createIndex(index: any, unique: boolean): Promise<void> {
		return;
	}

	/**
	 * Runs an operation that reads and then writes the value matching a filter after the earlier such operations on
	 * that value, since an operation that interleaves with another can overwrite its changes.
	 */
	private async serializeUpdate<TResult>(
		filter: any,
		operation: () => Promise<TResult>,
	): Promise<TResult> {
		const key = this.getQueryKey(filter, this.property.indexes.length);
		const previous = this.pendingUpdates.get(key);
		const result = previous === undefined ? operation() : previous.then(operation);
		const pending = result.then(
			() => undefined,
			() => undefined,
		);
		this.pendingUpdates.set(key, pending);
		try {
			return await result;
		} finally {
			if (this.pendingUpdates.get(key) === pending) {
				this.pendingUpdates.delete(key);
			}
		}
	}

	private async insertOneInternal(value: any): Promise<any> {
		await new Promise<void>((resolve, reject) => {
			this.db.put(this.getKey(value), value, (error) => {
				if (error) {
					reject(error);
				} else {
					resolve();
				}
			});
		});

		return value;
	}

	private async findOneInternal(query: any): Promise<T | null> {
		const values = await this.findInternal(query);
		if (values.length <= 0) {
			return null;
		}
		return values[0];
	}

	// Generate an insertion key for a value based on index structure.
	private getKey(value: any) {
		const values: any[] = [];
		for (const key of this.property.indexes) {
			const innerValue = getValueByKey(value, key);
			// Leveldb does lexicographic comparison. We need to encode a number for numeric comparison.
			values.push(isNaN(innerValue) ? innerValue : charwise.encode(Number(innerValue)));
		}

		return values.join("!");
	}

	private async findInternal(query: any, sort?: any): Promise<T[]> {
		if (this.property.limit !== undefined) {
			const valueStream = this.db.createValueStream({
				...this.getRangeKeys(query),
				limit: this.property.limit,
			});

			return readStream(valueStream);
		} else {
			const key = this.getQueryKey(query, this.property.indexes.length);
			return new Promise<T[]>((resolve, reject) => {
				this.db.get(key, (err, val) => {
					if (err) {
						if (err.notFound) {
							resolve([]);
						} else {
							reject(err);
						}
					} else {
						resolve([val]);
					}
				});
			});
		}
	}

	/**
	 * Generates the key prefix for a query from the values it specifies for the first `indexCount` indexes.
	 */
	private getQueryKey(query: any, indexCount: number): string {
		const indexes = this.property.indexes;
		const queryValues: any[] = [];
		for (let i = 0; i < indexCount; ++i) {
			const queryValue = query[indexes[i]];
			if (queryValue !== undefined) {
				queryValues.push(
					isNaN(queryValue) ? queryValue : charwise.encode(Number(queryValue)),
				);
			}
		}
		return queryValues.join("!");
	}

	/**
	 * Generates the inclusive key range for a query on a collection whose last index is a number.
	 * Values must satisfy every bound. A missing upper bound leaves that end of the range open, but a missing lower
	 * bound starts it at 0: sequence numbers aren't negative, and keys below that can belong to another document
	 * whose ID is the queried ID followed by "!" (for example "a!E" for "a").
	 * The stream limits the number of results, not the sequence numbers, since earlier ops may have been pruned.
	 */
	private getRangeKeys(query: any): { gte: string; lte: string } {
		const indexes = this.property.indexes;
		const condition = query[indexes[indexes.length - 1]];
		if (typeof condition === "number") {
			const exactKey = this.getQueryKey(query, indexes.length);
			return { gte: exactKey, lte: exactKey };
		}

		const key = this.getQueryKey(query, indexes.length - 1);
		// Sequence numbers are integers, so exclusive bounds become the adjacent inclusive bounds.
		const from = Math.max(
			typeof condition?.$gt === "number" ? condition.$gt + 1 : 0,
			typeof condition?.$gte === "number" ? condition.$gte : 0,
		);
		const to = Math.min(
			typeof condition?.$lt === "number" ? condition.$lt - 1 : Number.MAX_SAFE_INTEGER,
			typeof condition?.$lte === "number" ? condition.$lte : Number.MAX_SAFE_INTEGER,
		);

		return {
			gte: `${key}!${charwise.encode(Number(from))}`,
			lte: `${key}!${charwise.encode(Number(to))}`,
		};
	}
}
