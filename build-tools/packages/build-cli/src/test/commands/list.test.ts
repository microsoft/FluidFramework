/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { getResolvedFluidRoot, type Package } from "@fluidframework/build-tools";
import { expect } from "chai";
import { describe, it } from "mocha";

import type { PackageNamePolicyConfig } from "../../config.js";
import { Context } from "../../library/context.js";
import {
	type Feed,
	feeds,
	packagePublishesToFeed,
} from "../../library/repoPolicyCheck/npmPackages.js";
import { type PnpmListEntry, sortPnpmPackages } from "../../pnpm.js";

/**
 * Calculates the packages that should be published to a feed and returns a map of Feed to the packages that should be
 * published there.
 */
function feedsForPackages(
	packages: Package[],
	config: PackageNamePolicyConfig,
): Map<Feed, Package[]> {
	const mapping = new Map<Feed, Package[]>();
	for (const pkg of packages) {
		for (const feed of feeds) {
			let pkgList = mapping.get(feed);
			if (pkgList === undefined) {
				pkgList = [];
			}

			if (!mapping.has(feed)) {
				mapping.set(feed, []);
			}

			if (packagePublishesToFeed(pkg.name, config, feed)) {
				mapping.get(feed)?.push(pkg);
			}
		}
	}
	return mapping;
}

describe("feeds", () => {
	it("dev and build feed are mutually exclusive", async () => {
		const resolvedRoot = await getResolvedFluidRoot();

		const context = new Context(resolvedRoot);
		const config = context.flubConfig.policy?.packageNames;
		if (config === undefined || config === null) {
			throw new Error(`config is undefined or null`);
		}
		const packages = feedsForPackages(context.packages, config);

		const dev = packages.get("internal-dev")?.map((p) => p.name);
		const build = packages.get("internal-build")?.map((p) => p.name);

		const hasDupes = build?.some((name) => {
			return dev?.includes(name);
		});

		// eslint-disable-next-line @typescript-eslint/no-unused-expressions
		expect(hasDupes).to.be.false;
	});
});

// TODO: Delete these helper-specific tests with sortPnpmPackages once all workspaces use pnpm 12.22.0+.
describe("package publishing order", () => {
	const packages: PnpmListEntry[] = ["a", "b", "c"].map((name) => ({
		name,
		version: "1.0.0",
		path: `/packages/${name}`,
		private: name === "b",
	}));
	const manifests = new Map([
		["a", { dependencies: { b: "workspace:*" } }],
		["b", { dependencies: { c: "workspace:*" } }],
		["c", {}],
	]);

	for (const order of [
		packages,
		[...packages].reverse(),
		[...packages.slice(1), ...packages.slice(0, 1)],
	]) {
		it(`orders dependencies first from ${order.map((pkg) => pkg.name).join(", ")}`, () => {
			const original = [...order];
			const sorted = sortPnpmPackages(order, manifests);
			expect(sorted.map((pkg) => pkg.name)).to.deep.equal(["c", "b", "a"]);
			expect(order).to.deep.equal(original);
		});
	}

	it("keeps dependencies first when a private intermediate package is filtered out", () => {
		const sorted = sortPnpmPackages(packages, manifests).filter((pkg) => !pkg.private);
		expect(sorted.map((pkg) => pkg.name)).to.deep.equal(["c", "a"]);
	});

	it("includes development and optional workspace dependencies but ignores external ones", () => {
		const sorted = sortPnpmPackages(
			packages,
			new Map([
				["a", { devDependencies: { b: "workspace:*", external: "1.0.0" } }],
				["b", { optionalDependencies: { c: "workspace:*" } }],
			]),
		);
		expect(sorted.map((pkg) => pkg.name)).to.deep.equal(["c", "b", "a"]);
	});

	it("does not omit packages or recurse forever when dependencies form a cycle", () => {
		const sorted = sortPnpmPackages(
			packages,
			new Map([
				["a", { dependencies: { b: "workspace:*" } }],
				["b", { dependencies: { a: "workspace:*" } }],
			]),
		);
		expect(sorted.map((pkg) => pkg.name)).to.deep.equal(["b", "a", "c"]);
	});
});
