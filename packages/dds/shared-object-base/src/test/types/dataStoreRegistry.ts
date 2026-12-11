/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	DataStoreKind,
	ServiceClient,
} from "@fluidframework/driver-definitions/internal";

import { dataStoreRegistryFromIterable, defineDataStore } from "../../dataStoreKind.js";

interface Root {
	value: string;
}

/**
 * Compile-time checks only; this function is not executed.
 */
export function checkRootInference(
	rootKind: DataStoreKind<Root>,
	numberKind: DataStoreKind<number>,
): void {
	const registry = dataStoreRegistryFromIterable<Root | number>([rootKind, numberKind]);
	const identity = defineDataStore({
		type: "identity",
		registry,
		instantiateFirstTime: async (creator) => creator.createDataStore(rootKind),
		view: async (root) => {
			root satisfies Root;
			// @ts-expect-error The inferred root is neither `any` nor the other registered type.
			root satisfies number;
			return root;
		},
	});
	identity satisfies DataStoreKind<Root>;

	defineDataStore<number, Root>({
		type: "explicit",
		registry,
		async instantiateFirstTime(creator) {
			// @ts-expect-error The root creator accepts only kinds that produce Root.
			await creator.createDataStore(numberKind);
			return creator.createDataStore(rootKind);
		},
		view: async (root) => root.value.length,
	});
}

/**
 * Compile-time checks only; this function is not executed.
 */
export async function checkRegistryOutputTypes(
	client: ServiceClient,
	rootKind: DataStoreKind<Root>,
	numberKind: DataStoreKind<number>,
): Promise<readonly [Root, Root, Root | number]> {
	const eager = dataStoreRegistryFromIterable([rootKind]);
	const lazy = dataStoreRegistryFromIterable([
		{ type: rootKind.type, kind: async () => rootKind },
	]);
	const inferred = await client.loadContainer("document", eager);
	const inferredLazy = await client.loadContainer("document", lazy);
	await client.loadContainer<Root>("document", eager);
	await client.loadContainer<Root>("document", lazy);

	const mixed = dataStoreRegistryFromIterable<Root | number>([
		rootKind,
		{ type: numberKind.type, kind: async () => numberKind },
	]);
	const mixedContainer = await client.loadContainer("document", mixed);

	// @ts-expect-error A number-producing kind cannot satisfy a Root-only registry.
	dataStoreRegistryFromIterable<Root>([numberKind]);

	return [inferred.data, inferredLazy.data, mixedContainer.data];
}
