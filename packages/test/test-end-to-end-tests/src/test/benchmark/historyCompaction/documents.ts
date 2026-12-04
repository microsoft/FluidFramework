/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/** Plain data that can initialize a small example or a scaled benchmark document. */
export interface CompactionDocumentRow {
	id: number;
	value: string;
}

/** An authored edit, independent of a particular DDS or service fixture. */
export type CompactionDocumentEdit =
	| { operation: "replace-value"; index: number; rowId: number; value: string }
	| { operation: "insert-row"; index: number; rowId: number; value: string }
	| { operation: "delete-row"; index: number; rowId: number };

export interface CompactionDocument {
	name: string;
	initialRows: CompactionDocumentRow[];
	edits: CompactionDocumentEdit[];
	expectedRows: CompactionDocumentRow[];
}

/**
 * Creates a replacement-heavy document and one with temporary inserted rows.
 * Replacements overwrite row values (for example, row 0: initial, then edit 0, then edit 10).
 * Insert/delete pairs append a temporary row and remove it; an odd edit count leaves the last row.
 * The defaults are small examples; callers can scale the same scenarios for measurements.
 */
export function createCompactionDocuments(
	rowCount = 10,
	editCount = 12,
): CompactionDocument[] {
	const payload = "document content ".repeat(8);
	const initialRows = Array.from({ length: rowCount }, (_, id) => ({ id, value: payload }));
	const editedRows = Math.min(rowCount, 32);
	const replacements: CompactionDocumentEdit[] = Array.from(
		{ length: editCount },
		(_, index) => ({
			operation: "replace-value",
			index: index % editedRows,
			rowId: index % editedRows,
			value: `${index}:${payload}`,
		}),
	);
	const insertDeletes: CompactionDocumentEdit[] = Array.from(
		{ length: editCount },
		(_, index) =>
			index % 2 === 0
				? {
						operation: "insert-row",
						index: rowCount,
						rowId: rowCount + index / 2,
						value: `${index}:${payload}`,
					}
				: { operation: "delete-row", index: rowCount, rowId: rowCount + (index - 1) / 2 },
	);
	const remainingInsert = insertDeletes.at(-1);
	return [
		{
			name: "replacements",
			initialRows,
			edits: replacements,
			expectedRows: initialRows.map(({ id, value }) => {
				const lastEdit = editCount - 1 - ((editCount - 1 - id) % editedRows);
				return {
					id,
					value: id < editedRows && id < editCount ? `${lastEdit}:${payload}` : value,
				};
			}),
		},
		{
			name: "insert-delete",
			initialRows: initialRows.map((row) => ({ ...row })),
			edits: insertDeletes,
			expectedRows: [
				...initialRows.map((row) => ({ ...row })),
				...(remainingInsert?.operation === "insert-row"
					? [{ id: remainingInsert.rowId, value: remainingInsert.value }]
					: []),
			],
		},
	];
}
