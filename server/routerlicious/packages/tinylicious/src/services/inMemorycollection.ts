/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { ICollection } from "@fluidframework/server-services-core";
import * as _ from "lodash";

// TODO consider https://github.com/kofrasa/mingo for handling queries

/**
 * A value stored in a {@link Collection}.
 */
interface IRow<T> {
	/**
	 * Position of the row in the order values were inserted into the collection.
	 */
	readonly insertionOrder: number;

	/**
	 * Key (see {@link getGroupKey}) of the group the row is stored in.
	 */
	groupKey: string;

	readonly value: T;
}

const rangeOperators = ["$gt", "$gte", "$lt", "$lte"] as const;

/**
 * Numeric bounds of a range condition, such as `{ $gt: 0, $lt: 10 }`.
 */
type Range = Partial<Record<(typeof rangeOperators)[number], number>>;

/**
 * Key of the group holding the rows that don't have both a string `tenantId` and a string `documentId`.
 */
const ungroupedKey = "";

/**
 * Returns the key of the group holding the rows of the given tenant and document.
 */
function getGroupKey(tenantId: unknown, documentId: unknown): string {
	return typeof tenantId === "string" && typeof documentId === "string"
		? JSON.stringify([tenantId, documentId])
		: ungroupedKey;
}

function getRowGroupKey(value: unknown): string {
	const { tenantId, documentId } = (value ?? {}) as { tenantId?: unknown; documentId?: unknown };
	return getGroupKey(tenantId, documentId);
}

/**
 * Reads a property whose key may be a dot-separated path, returning `undefined` if any parent is missing.
 */
function getValueByKey(propertyBag: unknown, key: string): unknown {
	let value = propertyBag;
	for (const splitKey of key.split(".")) {
		value = (value as Record<string, unknown> | null | undefined)?.[splitKey];
	}
	return value;
}

/**
 * Returns the bounds of a range condition, or `undefined` if the condition is matched by equality instead.
 */
function getRange(condition: unknown): Range | undefined {
	if (typeof condition !== "object" || condition === null) {
		return undefined;
	}

	let range: Range | undefined;
	for (const operator of rangeOperators) {
		// A bound of 0 is meaningful and must be distinguished from an absent bound. For example the
		// routerlicious driver asks for the ops of a document from the very beginning with `{ $gt: 0 }`;
		// treating that as "not a range query" would degrade it to an equality match and return no ops at
		// all, leaving clients unable to ever catch up.
		const bound: unknown = (condition as Record<string, unknown>)[operator];
		if (typeof bound === "number") {
			range = { ...range, [operator]: bound };
		}
	}
	return range;
}

function isInRange(value: any, range: Range): boolean {
	return (
		(range.$gt === undefined || value > range.$gt) &&
		(range.$gte === undefined || value >= range.$gte) &&
		(range.$lt === undefined || value < range.$lt) &&
		(range.$lte === undefined || value <= range.$lte)
	);
}

/**
 * Returns the fields a filter requires to have specific values.
 * Like Mongo, an upsert that matches nothing inserts these fields along with the update.
 */
function getEqualityFields(filter: Record<string, unknown>): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const [key, condition] of Object.entries(filter)) {
		const isOperator =
			typeof condition === "object" &&
			condition !== null &&
			Object.keys(condition).some((conditionKey) => conditionKey.startsWith("$"));
		if (!isOperator && !key.startsWith("$") && !key.includes(".")) {
			fields[key] = condition;
		}
	}
	return fields;
}

/**
 * In-memory collection supporting the subset of Mongo queries used by Tinylicious: equality on (possibly
 * dot-separated) keys, and numeric ranges using `$gt`, `$gte`, `$lt` and `$lte`.
 *
 * @remarks
 * Tinylicious keeps the ops of every document in the same collection for the lifetime of the process, so rows are
 * grouped by tenant and document. Queries that specify both a `tenantId` and a `documentId` (which is how ops,
 * documents and checkpoints are looked up) only visit the rows of that document, rather than every row.
 * Rows are grouped when they are inserted or updated through the collection.
 */
export class Collection<T> implements ICollection<T> {
	/**
	 * Rows grouped by tenant and document. The rows of each group are in insertion order.
	 */
	private readonly groups = new Map<string, IRow<T>[]>();

	private nextInsertionOrder = 0;

	public aggregate(pipeline: any, options?: any): any {
		throw new Error("Method Not Implemented");
	}

	public async updateMany(filter: any, set: any, addToSet: any): Promise<void> {
		throw new Error("Method Not Implemented");
	}

	public async distinct(key: any, query: any): Promise<any> {
		throw new Error("Method Not Implemented");
	}

	public async findAndUpdate(query: any, value: any): Promise<{ value: any; existing: boolean }> {
		throw new Error("Method Not Implemented");
	}

	public async find(query: any, sort?: any): Promise<T[]> {
		return this.findInternal(query, sort);
	}

	public async findAll(): Promise<T[]> {
		return this.getAllRows().map((row) => row.value);
	}

	public findOne(query: any): Promise<T> {
		// Resolves to null when nothing matches, matching the other collection implementations.
		return Promise.resolve(this.findOneInternal(query) as T);
	}

	public async update(filter: any, set: any, addToSet: any): Promise<void> {
		const row = this.findOneRow(filter);
		if (!row) {
			throw new Error("Not found");
		}
		this.extendRow(row, set);
	}

	public async upsert(filter: any, set: any, addToSet: any): Promise<void> {
		const row = this.findOneRow(filter);
		if (row) {
			this.extendRow(row, set);
		} else {
			this.insertOneInternal({ ...getEqualityFields(filter), ...set } as T);
		}
	}

	public async insertOne(value: any): Promise<any> {
		if (this.findOneRow(value) !== undefined) {
			return "existing object";
		}

		return this.insertOneInternal(value);
	}

	public async findOrCreate(query: any, value: any): Promise<{ value: any; existing: boolean }> {
		const existing = this.findOneRow(query);
		if (existing) {
			return { value: existing.value, existing: true };
		}

		return { value: this.insertOneInternal(value), existing: false };
	}

	public async insertMany(values: any[], ordered: boolean): Promise<void> {
		for (const value of values) {
			this.insertOneInternal(value);
		}
	}

	public async deleteOne(filter: any): Promise<any> {
		const row = this.findOneRow(filter);
		if (row === undefined) {
			return null;
		}
		this.removeRows([row]);
		return row.value;
	}

	public async deleteMany(filter: any): Promise<any> {
		const rows = this.findRows(filter);
		this.removeRows(rows);
		return rows.map((row) => row.value);
	}

	public async createIndex(index: any, unique: boolean): Promise<void> {
		return;
	}

	private insertOneInternal(value: T): T {
		const row: IRow<T> = {
			insertionOrder: this.nextInsertionOrder++,
			groupKey: getRowGroupKey(value),
			value,
		};
		// Appending keeps each group in insertion order, since insertion order only increases.
		this.getOrCreateGroup(row.groupKey).push(row);
		return value;
	}

	private findOneInternal(query: any): T | null {
		return this.findOneRow(query)?.value ?? null;
	}

	private findOneRow(query: any): IRow<T> | undefined {
		if (query._id) {
			// Rows are matched by `_id` alone, ignoring any other fields of the query.
			let first: IRow<T> | undefined;
			for (const group of this.groups.values()) {
				const row = group.find(
					(candidate) => getValueByKey(candidate.value, "_id") === query._id,
				);
				if (
					row !== undefined &&
					(first === undefined || row.insertionOrder < first.insertionOrder)
				) {
					first = row;
				}
			}
			return first;
		}

		return this.findRows(query)[0];
	}

	private findInternal(query: any, sort?: any): T[] {
		const values = this.findRows(query).map((row) => row.value);

		if (sort && Object.keys(sort).length === 1) {
			const sortKey = Object.keys(sort)[0];
			const direction = sort[sortKey] === 1 ? 1 : -1;
			values.sort(
				(a, b) =>
					direction *
					((getValueByKey(a, sortKey) as number) - (getValueByKey(b, sortKey) as number)),
			);
		}

		return values;
	}

	/**
	 * Returns the rows matching a query, in insertion order.
	 */
	private findRows(query: any): IRow<T>[] {
		let rows = this.getCandidateRows(query);
		for (const key of Object.keys(query)) {
			const condition: unknown = query[key];
			// Falsy conditions are ignored, e.g. `{ documentId: "" }` matches every document.
			if (!condition) {
				continue;
			}
			const range = getRange(condition);
			rows = rows.filter((row) => {
				const propertyValue = getValueByKey(row.value, key);
				return range === undefined
					? propertyValue === condition
					: isInRange(propertyValue, range);
			});
		}
		return rows;
	}

	/**
	 * Returns a new array of the rows that could match a query, in insertion order.
	 */
	private getCandidateRows(query: any): IRow<T>[] {
		const tenantId: unknown = query.tenantId;
		const documentId: unknown = query.documentId;
		// Only non-empty strings narrow the search, since falsy conditions are ignored (see findRows).
		if (
			typeof tenantId === "string" &&
			tenantId !== "" &&
			typeof documentId === "string" &&
			documentId !== ""
		) {
			return [...(this.groups.get(getGroupKey(tenantId, documentId)) ?? [])];
		}
		return this.getAllRows();
	}

	/**
	 * Returns a new array of all rows, in insertion order.
	 */
	private getAllRows(): IRow<T>[] {
		const rows: IRow<T>[] = [];
		for (const group of this.groups.values()) {
			for (const row of group) {
				rows.push(row);
			}
		}
		if (this.groups.size > 1) {
			rows.sort((a, b) => a.insertionOrder - b.insertionOrder);
		}
		return rows;
	}

	private getOrCreateGroup(groupKey: string): IRow<T>[] {
		let group = this.groups.get(groupKey);
		if (group === undefined) {
			group = [];
			this.groups.set(groupKey, group);
		}
		return group;
	}

	private removeRows(rows: readonly IRow<T>[]): void {
		const removed = new Set(rows);
		for (const groupKey of new Set(rows.map((row) => row.groupKey))) {
			const remaining = (this.groups.get(groupKey) ?? []).filter((row) => !removed.has(row));
			if (remaining.length === 0) {
				this.groups.delete(groupKey);
			} else {
				this.groups.set(groupKey, remaining);
			}
		}
	}

	private extendRow(row: IRow<T>, set: any): void {
		_.extend(row.value, set);

		// Keep the row in the group matching its (possibly updated) tenant and document.
		const groupKey = getRowGroupKey(row.value);
		if (groupKey !== row.groupKey) {
			this.removeRows([row]);
			row.groupKey = groupKey;
			const group = this.getOrCreateGroup(groupKey);
			group.splice(_.sortedIndexBy(group, row, "insertionOrder"), 0, row);
		}
	}
}
