/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import chalk from "chalk";
import { download } from "dill-cli";
import fs from "fs-extra";
import { simpleGit } from "simple-git";

import docsVersions from "../config/docs-versions.mjs";

const artifactUrlBase = "https://storage.fluidframework.com/api-extractor-json";

/**
 * A release build can publish its commit archive before the release is tagged,
 * leaving the `latest-v*` alias on an older release.
 *
 * @param {{ version: string, current?: boolean }} config - The documentation version.
 * @param {string} tags - Client tags from `git ls-remote`, sorted by descending version.
 * @returns {string} The published API model archive name.
 */
export function getModelArchive({ version, current }, tags) {
	if (!current) {
		return `latest-v${version}.tar.gz`;
	}

	// For annotated tags, the peeled commit sorts before the tag object.
	const stableTag = new RegExp(
		String.raw`^([0-9a-f]{40})\trefs/tags/client_v(${version}\.\d+\.\d+)(?:\^\{\})?$`,
		"m",
	);
	const release = stableTag.exec(tags);
	if (release === null) {
		throw new Error(`No stable Fluid Framework client release found for v${version}.`);
	}
	const [, commit, releaseVersion] = release;
	console.log(`Using API models from client_v${releaseVersion} (${commit}).`);
	return `${commit}.tar.gz`;
}

async function downloadDocModels() {
	const { currentVersion, otherVersions } = docsVersions;
	// Website builds can use shallow checkouts without local tags.
	const tags = await simpleGit().listRemote([
		"--tags",
		"--sort=-version:refname",
		"https://github.com/microsoft/FluidFramework.git",
		`refs/tags/client_v${currentVersion.version}.*`,
	]);

	await Promise.all(
		[currentVersion, ...otherVersions].map(async (config) => {
			const url = `${artifactUrlBase}/${getModelArchive(config, tags)}`;
			const destination = config.apiDocs.inputPath;
			await fs.emptyDir(destination);
			await download(url, { downloadDir: destination, extract: true });
		}),
	);
}

if (import.meta.main) {
	try {
		await downloadDocModels();
		console.log(chalk.green("API doc model artifacts downloaded!"));
	} catch (error) {
		console.error(chalk.red("Could not download API doc model artifacts:"), error);
		process.exitCode = 1;
	}
}
