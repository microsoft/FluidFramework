/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { describe, expect, it } from "vitest";

// eslint-disable-next-line import/no-internal-modules
import { getModelArchive } from "../../infra/download-doc-models.mjs";

describe("API model archive selection", () => {
	const current = { version: "3", current: true };
	const commit = "a".repeat(40);
	const other = "b".repeat(40);

	it("uses the latest stable release in the current major, not a preview or a different major", () => {
		const tags = [
			`${other}\trefs/tags/client_v4.0.0`,
			`${other}\trefs/tags/client_v3.11.0-rc.1`,
			`${commit}\trefs/tags/client_v3.10.1`,
			`${other}\trefs/tags/client_v3.10.0`,
		].join("\n");
		expect(getModelArchive(current, tags)).toBe(`${commit}.tar.gz`);
	});

	it("uses the commit of an annotated release, not the tag object", () => {
		const tag = "refs/tags/client_v3.10.1";
		const tags = `${commit}\t${tag}^{}\n${other}\t${tag}`;
		expect(getModelArchive(current, tags)).toBe(`${commit}.tar.gz`);
	});

	it("does not fall back to an older major when no stable release exists", () => {
		const tags = `${other}\trefs/tags/client_v2.118.0`;
		expect(() => getModelArchive(current, tags)).toThrow(/No stable .* v3/u);
		expect(getModelArchive({ version: "2" }, tags)).toBe("latest-v2.tar.gz");
	});
});
