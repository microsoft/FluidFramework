/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { getOrCreate } from "./utils.js";

/**
 * Maps keys to nonempty sets, creating sets on insertion and removing them when their last value is deleted.
 */
export class MapOfSets<K, V> {
	readonly #map = new Map<K, Set<V>>();

	/**
	 * Returns a live readonly view of the values for a key, or undefined if none are stored.
	 * Reading does not create a set.
	 */
	public get(key: K): ReadonlySet<V> | undefined {
		return this.#map.get(key);
	}

	public add(key: K, value: V): void {
		getOrCreate(this.#map, key, () => new Set<V>()).add(value);
	}

	/**
	 * Deletes a value and removes the key if its set becomes empty.
	 * Returns whether the value was present.
	 */
	public delete(key: K, value: V): boolean {
		const values = this.#map.get(key);
		if (values === undefined) {
			return false;
		}
		const deleted = values.delete(value);
		if (values.size === 0) {
			this.#map.delete(key);
		}
		return deleted;
	}

	public clear(): void {
		this.#map.clear();
	}
}
