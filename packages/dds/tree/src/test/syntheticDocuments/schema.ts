/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { SchemaFactory, TreeViewConfiguration } from "../../simple-tree/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { FormattedTextTest } from "../text/formattedTextTest.js";
import { Table } from "../tablePerformanceTestUtilities.js";

const sf = new SchemaFactory("test.historyFixture");

/** Fixed-depth groups reuse the existing formatted-text and table test schemas. */
export class Group extends sf.object("Group", {
	texts: sf.array(FormattedTextTest.Tree),
	tables: sf.array(Table),
}) {}

/** Generic structured content with one metadata counter for acknowledgment edits. */
export class Document extends sf.object("Document", {
	revision: sf.number,
	groups: sf.array(Group),
}) {}

export const configuration = new TreeViewConfiguration({
	schema: Document,
	enableSchemaValidation: true,
});
