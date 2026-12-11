/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import fs from "node:fs";
import path from "node:path";

import { snapshotSchemaCompatibility } from "../../index.js";
// import { snapshotSchemaCompatibility } from "@fluidframework/tree/beta";

// The TreeViewConfiguration the application uses, which contains the application's schema.
import { treeViewConfiguration } from "./schema.js";
// The next version of the application which will be released.
import { packageVersion } from "./version.js";

// Provide some way to run the check in "update" mode when updating snapshots is intended.
const regenerateSnapshots = process.argv.includes("--snapshot");

// These semver-named snapshots describe view configurations, not every stored document state.
// For composed upgrades, record actual stored schema with exportStoredSchemaSnapshot(tree.exportSimpleSchema())
// and compare it with explicitly configured clients using checkStoredSchemaCompatibility.
// See ../simple-tree/api/composedSchemaSnapshots.spec.ts for accepted upgrade histories and runtime checks.
// Its composed-schema-snapshots directory uses stable scenario identifiers and explicit application versions.
// Keep those files separate from schema-snapshots: the existing loader expects semver filenames.
// Add new scenario identifiers instead of overwriting released states.
// The enabled-experimental-object scenario checks incompatible changes to an already-enabled type
// and compatible finalization of that type from staged to ordinary allowed.
// Stored snapshots also retain definitions needed by detached content and references without definitions.
// View snapshots do not restore staged optionality, policy callbacks, or upgrade token identity.
// Historical views checked under today's runtime do not establish compatibility of old deployed runtimes.

// Setup the actual test. In this case using Mocha syntax.
describe("schema", () => {
	it("schema compatibility", () => {
		// Select a path to save the snapshots in.
		// This will depend on how your application organizes its test data.
		const snapshotDirectory = path.join(
			import.meta.dirname,
			"../../../src/test/snapshotCompatibilityCheckerExample/schema-snapshots",
		);
		snapshotSchemaCompatibility({
			snapshotDirectory,
			fileSystem: { ...fs, ...path },
			version: packageVersion,
			minVersionForCollaboration: "2.0.0",
			schema: treeViewConfiguration,
			mode: regenerateSnapshots ? "update" : "assert",
		});
	});
});
