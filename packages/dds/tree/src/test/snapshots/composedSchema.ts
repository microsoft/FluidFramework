/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import fs from "node:fs";
import path from "node:path";

import * as semver from "semver-ts";

import type { TreeStoredSchema } from "../../core/index.js";
// eslint-disable-next-line import-x/no-internal-modules -- Convert runtime stored schema without reconstructing a view.
import { exportSimpleSchema } from "../../shared-tree/sharedTree.js";
import {
	checkStoredSchemaCompatibility,
	exportStoredSchemaSnapshot,
	getSchemaUpgradeCandidate,
	importStoredSchemaSnapshot,
	isSchemaUpgradeAllowed,
	toInitialSchema,
	TreeViewConfigurationAlpha,
	type ITreeViewConfigurationAlpha,
	type SchemaCompatibilityStatusBeta,
} from "../../simple-tree/index.js";
// eslint-disable-next-line import-x/no-internal-modules -- Test the same conversion used by runtime schema generation.
import { simpleStoredSchemaToStoredSchema } from "../../simple-tree/toStoredSchema.js";
import type { JsonCompatibleReadOnly } from "../../util/index.js";

/**
 * An explicit accepted document history. Failed upgrade candidates never become document states.
 */
export class ComposedSchemaHistory {
	private constructor(public readonly stored: TreeStoredSchema) {}

	public static initialize(config: ITreeViewConfigurationAlpha): ComposedSchemaHistory {
		return new ComposedSchemaHistory(
			toInitialSchema(
				config.schema,
				config.stagedUpgradePolicy,
				config.schemaIdentity?.schemaVersion,
			),
		);
	}

	public static load(snapshot: JsonCompatibleReadOnly): ComposedSchemaHistory {
		return new ComposedSchemaHistory(
			simpleStoredSchemaToStoredSchema(importStoredSchemaSnapshot(snapshot)),
		);
	}

	public snapshot(): JsonCompatibleReadOnly {
		return exportStoredSchemaSnapshot(exportSimpleSchema(this.stored));
	}

	public compare(
		client: ITreeViewConfigurationAlpha,
	): Omit<SchemaCompatibilityStatusBeta, "canInitialize"> {
		return checkStoredSchemaCompatibility(this.snapshot(), client);
	}

	public upgrade(client: ITreeViewConfigurationAlpha): ComposedSchemaHistory {
		const config = new TreeViewConfigurationAlpha(client);
		const status = this.compare(config);
		assert(status.upgrade.isCompatible, JSON.stringify(status.upgrade));
		const candidate = getSchemaUpgradeCandidate(
			config,
			this.stored,
			config.stagedUpgradePolicy,
		);
		assert(isSchemaUpgradeAllowed(config, this.stored, candidate));
		return new ComposedSchemaHistory(candidate);
	}
}

/**
 * Persists named document states separately from semver-named view snapshots.
 * Update mode adds missing scenarios but never overwrites historical states.
 */
export function snapshotComposedSchema(
	directory: string,
	id: string,
	appVersion: string,
	history: ComposedSchemaHistory,
	update: boolean,
): ComposedSchemaHistory {
	assert(
		/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id),
		"Expected a stable, kebab-case scenario identifier.",
	);
	assert(
		semver.valid(appVersion) !== null,
		"Expected an explicit semantic application version.",
	);
	const scenario = { id, appVersion, snapshot: history.snapshot() };
	const encoded = `${JSON.stringify(scenario, undefined, "\t")}\n`;
	const file = path.join(directory, `${id}.json`);
	if (update && !fs.existsSync(file)) {
		fs.mkdirSync(directory, { recursive: true });
		fs.writeFileSync(file, encoded, "utf8");
	}
	const saved = JSON.parse(fs.readFileSync(file, "utf8")) as typeof scenario;
	assert.deepEqual(
		saved,
		JSON.parse(encoded),
		`Stored schema scenario ${id} changed; add a new identifier instead.`,
	);
	return ComposedSchemaHistory.load(saved.snapshot);
}
