/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { PackageJson } from "@fluidframework/build-tools";
import execa from "execa";

/**
 * The output of `pnpm -r list` is an array of objects of this shape.
 */
export interface PnpmListEntry {
	name: string;
	version: string;
	path: string;
	private: boolean;
}

/**
 * Runs `pnpm -r list --depth=-1 --json` in the given directory and returns the parsed output.
 *
 * @param directory - The directory to run pnpm in.
 * @returns an array of PnpmListEntry objects, one for each package in the output.
 */
export async function pnpmList(directory: string): Promise<PnpmListEntry[]> {
	const raw = await execa(`pnpm`, [`-r`, `list`, `--depth=-1`, `--json`], {
		cwd: directory,
	});

	if (raw.stdout === undefined) {
		throw new Error(`No output from pnpm list.`);
	}

	const parsed = JSON.parse(raw.stdout) as PnpmListEntry[];
	return parsed;
}

/**
 * Orders listed packages with their workspace dependencies first, independent of pnpm's list order.
 *
 * @remarks
 * Cyclic dependencies retain a traversal order because they have no topological ordering.
 * The input array is not modified.
 *
 * TODO: Delete this compatibility helper and its tests once all workspaces use pnpm 12.22.0+.
 */
export function sortPnpmPackages(
	packages: readonly PnpmListEntry[],
	manifests: ReadonlyMap<
		string,
		Pick<PackageJson, "dependencies" | "devDependencies" | "optionalDependencies">
	>,
): PnpmListEntry[] {
	const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
	const visited = new Set<string>();
	const sorted: PnpmListEntry[] = [];

	function visit(pkg: PnpmListEntry): void {
		if (visited.has(pkg.name)) {
			return;
		}
		visited.add(pkg.name);
		const manifest = manifests.get(pkg.name);
		const dependencies = {
			...manifest?.dependencies,
			...manifest?.devDependencies,
			...manifest?.optionalDependencies,
		};
		for (const name of Object.keys(dependencies)) {
			const dependency = byName.get(name);
			if (dependency !== undefined) {
				visit(dependency);
			}
		}
		sorted.push(pkg);
	}

	for (const pkg of packages) {
		visit(pkg);
	}
	return sorted;
}
