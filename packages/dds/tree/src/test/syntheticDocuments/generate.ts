/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { makeRandom, type IRandom } from "@fluid-private/stochastic-test-utils";

import { asAlpha } from "../../api.js";
import type { TreeView } from "../../simple-tree/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { getRandomEnglishString } from "../domains/json/jsonGeneratorUtils.js";
// eslint-disable-next-line import-x/no-internal-modules
import { FormattedTextTest } from "../text/formattedTextTest.js";
import { Column, Row, Table } from "../tablePerformanceTestUtilities.js";

import {
	ChildGroups,
	configuration,
	Document,
	DocumentWrapper,
	getDocument,
	Group,
} from "./schema.js";

/**
 * Sets how much content to generate and how deeply to nest it.
 *
 * @remarks
 * Content counts must be positive safe integers.
 * Nesting depths must be nonnegative safe integers.
 * With both depths set to zero, the document is shallow:
 * ```text
 * Document [revision metadata]
 * +-- Group [formatted text, table]
 * +-- Group [formatted text, table]
 * `-- Group [formatted text, table]
 * ```
 * Nesting adds parent nodes without copying text or tables.
 * These are synthetic test shapes, not proven examples of typical customer documents.
 *
 * @example Both depths set to two:
 * ```text
 * DocumentWrapper
 * `-- DocumentWrapper
 *     `-- Document [revision metadata]
 *         `-- Structural group
 *             `-- Structural group
 *                 +-- Group [formatted text, table]
 *                 +-- Group [formatted text, table]
 *                 `-- Group [formatted text, table]
 * ```
 */
export interface DocumentShape {
	/**
	 * Number of groups containing text and tables.
	 * Extra parent groups do not count toward this number.
	 */
	readonly groups: number;
	readonly textsPerGroup: number;
	readonly textLength: number;
	readonly tablesPerGroup: number;
	readonly rows: number;
	readonly columns: number;
	/**
	 * Number of extra wrappers above the document.
	 *
	 * @remarks
	 * Each wrapper adds one node and one level.
	 * The whole document, including its metadata, moves deeper without changing its content.
	 *
	 * @defaultValue 0
	 * @example A document nesting depth of two:
	 * ```text
	 * DocumentWrapper
	 * `-- DocumentWrapper
	 *     `-- Document [revision metadata]
	 *         +-- Group [formatted text, table]
	 *         +-- Group [formatted text, table]
	 *         `-- Group [formatted text, table]
	 * ```
	 */
	readonly documentNestingDepth: number;
	/**
	 * Number of extra parent-group levels above the groups with text and tables.
	 *
	 * @remarks
	 * All original content groups stay together at the bottom.
	 * Parent groups have child groups but empty text and table arrays.
	 * Child-group arrays also add tree levels, so this value is not the full tree depth.
	 *
	 * @defaultValue 0
	 * @example A group nesting depth of two:
	 * ```text
	 * Document [revision metadata]
	 * `-- Structural group
	 *     `-- Structural group
	 *         +-- Group [formatted text, table]
	 *         +-- Group [formatted text, table]
	 *         `-- Group [formatted text, table]
	 * ```
	 */
	readonly groupNestingDepth: number;
}

export const defaultShape: DocumentShape = {
	groups: 3,
	textsPerGroup: 4,
	textLength: 32,
	tablesPerGroup: 1,
	rows: 10,
	columns: 4,
	documentNestingDepth: 0,
	groupNestingDepth: 0,
};

/** Generates bounded random strings using the existing JSON test utilities. */
function text(random: IRandom, length: number): string {
	return getRandomEnglishString(random, false, length, length);
}

/** Creates fresh, unhydrated content. No history is created by generation alone. */
export function generateDocument(
	shape: DocumentShape,
	random: IRandom,
): Document | DocumentWrapper {
	for (const [name, value] of Object.entries(shape)) {
		const isDepth = name === "documentNestingDepth" || name === "groupNestingDepth";
		if (!Number.isSafeInteger(value) || value < (isDepth ? 0 : 1)) {
			throw new RangeError(
				`${name} must be a ${isDepth ? "nonnegative" : "positive"} safe integer`,
			);
		}
	}
	let groups = Array.from(
		{ length: shape.groups },
		() =>
			new Group({
				texts: Array.from({ length: shape.textsPerGroup }, () => {
					const value = FormattedTextTest.Tree.fromString(text(random, shape.textLength));
					value.formatRange(0, Math.min(4, shape.textLength), { bold: true });
					return value;
				}),
				tables: Array.from({ length: shape.tablesPerGroup }, () => {
					const columns = Array.from(
						{ length: shape.columns },
						() => new Column({ id: random.uuid4() }),
					);
					return Table.create({
						columns,
						rows: Array.from(
							{ length: shape.rows },
							() =>
								new Row({
									id: random.uuid4(),
									cells: Object.fromEntries(
										columns.map((column) => [column.id, text(random, 12)]),
									),
								}),
						),
					});
				}),
			}),
	);
	for (let depth = 0; depth < shape.groupNestingDepth; depth++) {
		groups = [new Group({ texts: [], tables: [], children: new ChildGroups(groups) })];
	}
	let root: Document | DocumentWrapper = new Document({ revision: 0, groups });
	for (let depth = 0; depth < shape.documentNestingDepth; depth++) {
		root = new DocumentWrapper({ content: root });
	}
	return root;
}

/**
 * Runs a balanced schedule of text, formatting, collection, table, and metadata edits.
 * One edit is one transaction. Each call restarts the schedule; retain the seed to replay it.
 */
export function editDocument(
	view: TreeView<typeof configuration.schema>,
	count: number,
	seed: number = 42,
): void {
	if (!Number.isSafeInteger(count) || count < 0) {
		throw new RangeError("count must be a nonnegative safe integer");
	}
	const random = makeRandom(seed);
	const document = getDocument(view.root);
	const pending = [...document.groups];
	const groups: Group[] = [];
	for (const group of pending) {
		if (group.texts.length > 0 && group.tables.length > 0) {
			groups.push(group);
		}
		if (group.children !== undefined) {
			for (const child of group.children) {
				pending.push(child);
			}
		}
	}
	for (let edit = 0; edit < count; edit++) {
		asAlpha(view).runTransaction(() => {
			const cycle = Math.floor(edit / 10);
			const group = groups[cycle % groups.length];
			const value = group.texts[cycle % group.texts.length];
			const table = group.tables[cycle % group.tables.length];
			switch (edit % 10) {
				case 0: {
					value.insertAt(value.characterCount(), text(random, 4));
					break;
				}
				case 1: {
					value.removeRange(value.characterCount() - 4, value.characterCount());
					break;
				}
				case 2: {
					const previous = value.fullString()[0];
					const next = text(random, 1);
					value.removeRange(0, 1);
					value.insertAt(0, next === previous ? (next === "a" ? "b" : "a") : next);
					break;
				}
				case 3: {
					const bold = value.charactersWithFormatting()[0]?.format.bold ?? false;
					value.formatRange(0, Math.min(4, value.characterCount()), { bold: !bold });
					break;
				}
				case 4: {
					group.texts.insertAtEnd(FormattedTextTest.Tree.fromString(text(random, 32)));
					break;
				}
				case 5: {
					group.texts.removeAt(0);
					break;
				}
				case 6: {
					table.insertRows(
						[
							{
								cells: Object.fromEntries(
									table.columns.map((column) => [column.id, text(random, 12)]),
								),
							},
						],
						0,
					);
					break;
				}
				case 7: {
					const row = table.rows[cycle % table.rows.length];
					const column = table.columns[cycle % table.columns.length];
					const previous = table.getCell({ row, column });
					const next = text(random, 12);
					table.setCell(row, column, next === previous ? `${next}a` : next);
					break;
				}
				case 8: {
					table.removeRows(table.rows.length - 1, 1);
					break;
				}
				case 9: {
					document.revision++;
					break;
				}
				default: {
					break;
				}
			}
		});
	}
}
