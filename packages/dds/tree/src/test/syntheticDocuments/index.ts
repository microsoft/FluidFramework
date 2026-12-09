/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export {
	createHistoryFixture,
	loadHistoryFixture,
	measureHistory,
	type HistoryFixture,
	type HistoryFixtureOptions,
	type HistorySnapshot,
} from "./fixture.js";
export {
	defaultShape,
	editDocument,
	generateDocument,
	type DocumentShape,
} from "./generate.js";
export { configuration, Document, Group } from "./schema.js";
