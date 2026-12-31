/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from '@fluidframework/core-utils/internal';
import { BTree } from '@tylerbu/sorted-btree-es6';

import { compareFiniteNumbers, fail } from './Common.js';

/**
 * A revision corresponds to an index in an `EditLog`.
 *
 * It is associated with the output `RevisionView` of applying the edit at the index to the previous revision.
 * For example:
 *
 * - revision 0 corresponds to the initialRevision.
 *
 * - revision 1 corresponds to the output of editLog[0] applied to the initialRevision.
 * @alpha
 */
export type Revision = number;

/** An evictable entry in circular recency order. A detached entry links to itself. */
class EvictableEntry<TValue> {
	public older: EvictableEntry<TValue> = this;
	public newer: EvictableEntry<TValue> = this;

	public constructor(
		public readonly revision: Revision,
		public value: TValue
	) {}

	public unlink(): void {
		this.older.newer = this.newer;
		this.newer.older = this.older;
		this.older = this;
		this.newer = this;
	}
}

/**
 * A cache of `TValue`s corresponding to `Revision`s.
 *
 * A value is kept in cache if it meets any of the following criteria:
 *
 * - The revision is \>= `retentionWindowStart`
 *
 * - The value has been used recently, meaning getClosestEntry or cacheValue was called with its revision. Note that
 * being returned when a large revision was passed to getClosestEntry does not count.
 *
 * - The value is `retained` meaning it was provided to to constructor in retainedEntries or passed to
 * `cacheRetainedValue`
 */
export class RevisionValueCache<TValue> {
	/**
	 * A cache of entries for revisions.
	 * This is sorted to allow efficient access to the nearest preceding entry (see getClosestEntry).
	 * Contains all cached values, regardless of why they are cached (retained, LRU or window).
	 */
	private readonly sortedEntries = new BTree<Revision, TValue>(undefined, compareFiniteNumbers);

	/**
	 * Index for exact hits outside the retention window.
	 * A hit moves the entry in the ring without deleting and reinserting its map key.
	 */
	private readonly evictableRevisions = new Map<Revision, EvictableEntry<TValue>>();
	/** The next entry after the newest is the oldest. */
	private newest?: EvictableEntry<TValue>;
	private readonly maxEvictableEntries: number;

	/**
	 * The oldest revision that must be retained in memory.
	 */
	private retainedRevision?: Revision;

	public constructor(
		/**
		 * Maximum capacity for evictable cache entries (those neither marked as retained nor within the retention window).
		 * Zero means unlimited.
		 */
		evictableSize: number,
		/**
		 * The first revision within the retention window. All entries with revisions \>= retentionWindowStart will be retained.
		 * Must be \>= 0.
		 */
		private retentionWindowStart: Revision,
		/**
		 * The oldest revision that must be retained in memory.
		 */
		retainedRevision?: [Revision, TValue]
	) {
		assert(retentionWindowStart >= 0, 0x62c /* retentionWindowStart must be initialized >= 0 */);
		if (evictableSize && (typeof evictableSize !== 'number' || evictableSize < 0)) {
			throw new TypeError('max must be a non-negative number');
		}
		this.maxEvictableEntries = evictableSize || Infinity;

		if (retainedRevision !== undefined) {
			this.cacheRetainedValue(retainedRevision[0], retainedRevision[1]);
		}
	}

	/**
	 * @returns if the supplied revision is within the retention window.
	 */
	public isWithinRetentionWindow(revision: Revision): boolean {
		return revision >= this.retentionWindowStart;
	}

	private markRecentlyUsed(entry: EvictableEntry<TValue>): void {
		if (entry === this.newest) {
			return;
		}
		// If entry is the oldest, rotating the ring needs no link updates.
		if (this.newest !== undefined && this.newest.newer !== entry) {
			entry.unlink();
			entry.older = this.newest;
			entry.newer = this.newest.newer;
			entry.newer.older = entry;
			this.newest.newer = entry;
		}
		this.newest = entry;
	}

	private cacheEvictable(revision: Revision, value: TValue): void {
		let entry = this.evictableRevisions.get(revision);
		if (entry !== undefined) {
			entry.value = value;
		} else {
			entry = new EvictableEntry(revision, value);
			this.evictableRevisions.set(revision, entry);
		}
		this.markRecentlyUsed(entry);
		if (this.evictableRevisions.size > this.maxEvictableEntries) {
			const oldest = entry.newer;
			if (oldest.revision >= this.retentionWindowStart) {
				fail('Entries in retention window should never be evicted.');
			}
			if (this.retainedRevision === oldest.revision) {
				fail('Retained entries should not be evicted');
			}
			this.sortedEntries.delete(oldest.revision);
			this.removeEvictable(oldest);
		}
	}

	private removeEvictable(entry: EvictableEntry<TValue>): void {
		if (entry === this.newest) {
			this.newest = entry.older === entry ? undefined : entry.older;
		}
		entry.unlink();
		this.evictableRevisions.delete(entry.revision);
	}

	/**
	 * Sets the new retention window.
	 * @param newRetentionWindowStart - defines the trailing edge (inclusive) of the new retention window.
	 */
	public updateRetentionWindow(newRetentionWindowStart: Revision): void {
		if (newRetentionWindowStart < this.retentionWindowStart) {
			fail('retention window boundary must not move backwards');
		}
		const prevRetentionWindowStart = this.retentionWindowStart;
		this.retentionWindowStart = newRetentionWindowStart;
		const oldWindowEntries: [Revision, TValue][] = [];
		this.sortedEntries.forRange(
			prevRetentionWindowStart,
			this.retentionWindowStart,
			false,
			(windowRevision, windowEntry) => {
				if (this.retainedRevision !== windowRevision) {
					// Adding to the LRU can cause eviction which in turn mutates the b-tree we are enumerating. Thus, store list of
					// old window entries separately.
					oldWindowEntries.push([windowRevision, windowEntry]);
				}
			}
		);
		oldWindowEntries.forEach(([revision, value]) => {
			this.cacheEvictable(revision, value);
		});
	}

	/**
	 * @returns a [cachedRevision, value] where cachedRevision \<= requestedRevision, or undefined if no such revision
	 * is cached.
	 */
	public getClosestEntry(requestedRevision: Revision): [revision: Revision, value: TValue] | undefined {
		const entry = this.evictableRevisions.get(requestedRevision);
		if (entry !== undefined) {
			this.markRecentlyUsed(entry);
			return [requestedRevision, entry.value];
		}
		return this.sortedEntries.getPairOrNextLower(requestedRevision) ?? undefined;
	}

	/**
	 * Caches the supplied value and guarantees it will never be evicted.
	 * Replaces the previously retained value.
	 */
	public cacheRetainedValue(revision: Revision, value: TValue): void {
		if (this.retainedRevision !== undefined) {
			this.sortedEntries.delete(this.retainedRevision);
		}
		const entry = this.evictableRevisions.get(revision);
		if (entry !== undefined) {
			this.removeEvictable(entry);
		}
		this.retainedRevision = revision;
		this.sortedEntries.set(revision, value);
	}

	/**
	 * Caches the supplied value.
	 * The cached value is subject to eviction unless it is within the retention window or was previously added
	 * via `cacheRetainedValue`.
	 * Note that if a non-retained entry starts out within the retention window and passes outside of it due to a call to
	 * updateRetentionWindow it is then subject to eviction.
	 */
	public cacheValue(revision: Revision, value: TValue): void {
		if (this.retainedRevision === revision) {
			return;
		}
		this.sortedEntries.set(revision, value);
		if (revision < this.retentionWindowStart) {
			this.cacheEvictable(revision, value);
		}
	}
}
