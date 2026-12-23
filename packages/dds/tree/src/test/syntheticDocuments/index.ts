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
	type HistoryMeasurements,
	type HistorySnapshot,
} from "./fixture.js";
export {
	defaultShape,
	editDocument,
	generateDocument,
	type DocumentShape,
} from "./generate.js";
export {
	ChildGroups,
	configuration,
	Document,
	DocumentWrapper,
	getDocument,
	Group,
} from "./schema.js";
