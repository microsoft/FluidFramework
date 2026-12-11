/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import {
	SchemaFactory,
	TreeViewConfiguration,
	treeNodeApi,
	type ValidateRecursiveSchema,
} from "../../simple-tree/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { FormattedTextTest } from "../text/formattedTextTest.js";
import { Table } from "../tablePerformanceTestUtilities.js";

const sf = new SchemaFactory("test.historyFixture");

/**
 * An array of child groups.
 */
export class ChildGroups extends sf.arrayRecursive("ChildGroups", [() => Group]) {}
{
	type _check = ValidateRecursiveSchema<typeof ChildGroups>;
}

/**
 * A group containing formatted text, tables, or child groups.
 * Generated parent groups have child groups but empty text and table arrays.
 */
export class Group extends sf.objectRecursive("Group", {
	texts: sf.array(FormattedTextTest.Tree),
	tables: sf.array(Table),
	children: sf.optionalRecursive([ChildGroups]),
}) {}
{
	type _check = ValidateRecursiveSchema<typeof Group>;
}

/** Generic structured content with one metadata counter for acknowledgment edits. */
export class Document extends sf.object("Document", {
	revision: sf.number,
	groups: sf.array(Group),
}) {}

/**
 * Adds one level above a document without changing its content.
 */
export class DocumentWrapper extends sf.objectRecursive("DocumentWrapper", {
	content: [Document, () => DocumentWrapper],
}) {}
{
	type _check = ValidateRecursiveSchema<typeof DocumentWrapper>;
}

export const configuration = new TreeViewConfiguration({
	schema: [Document, DocumentWrapper],
	enableSchemaValidation: true,
});

/**
 * Finds the document inside any outer wrappers.
 */
export function getDocument(root: Document | DocumentWrapper): Document {
	let current = root;
	while (treeNodeApi.is(current, DocumentWrapper)) {
		current = current.content;
	}
	return current;
}
