/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { IFluidLoadable, FluidObject } from "@fluidframework/core-interfaces";
import {
	type ISharedObjectRegistry,
	FluidDataStoreRuntime,
} from "@fluidframework/datastore/internal";
import type { IFluidDataStoreRuntime } from "@fluidframework/datastore-definitions/internal";
import {
	type Registry,
	type DataStoreKind,
	type DataStoreRegistry,
	lookupInRegistry,
} from "@fluidframework/driver-definitions/internal";
import type {
	IFluidDataStoreContext,
	IFluidDataStoreChannel,
} from "@fluidframework/runtime-definitions/internal";
import { DataStoreKindImplementation } from "@fluidframework/runtime-utils/internal";
import { usageError } from "@fluidframework/telemetry-utils/internal";

import type {
	ISharedObjectKind,
	SharedObjectKey,
	SharedObjectKindAlpha,
} from "./sharedObject.js";
import type { ISharedObject } from "./types.js";

/**
 * This file provides the implementation of {@link @fluidframework/driver-definitions#DataStoreKind}
 * and is therefore a key part of the implementation of the {@link @fluidframework/driver-definitions#ServiceClient} API surface.
 *
 * Note that much of the API surface beyond {@link defineDataStore} could be removed/deduplicated
 * if the unification noted in the TODOs in {@link SharedObjectRegistry} is implemented.
 */

/**
 * A convenience helper for creating a {@link @fluidframework/driver-definitions#DataStoreRegistry} from an iterable of data store kinds or lazy getters for them.
 * @remarks
 * The iterable is consumed immediately, but each lazy getter runs only when its type is first requested.
 * @typeParam T - The output type shared by the registered kinds.
 * Inferred for homogeneous entries; specify a common type or union for heterogeneous entries.
 * @param entries - Kinds, or type identifiers and their lazy loaders.
 * @returns A registry that loads each lazy entry at most once and
 * rejects lookups for unknown types or loaders that return a {@link @fluidframework/driver-definitions#DataStoreKind}
 * with a different {@link @fluidframework/driver-definitions#RegistryKey."type" | type}.
 * @throws A usage error if the entries contain duplicate type identifiers.
 * @alpha
 */
export function dataStoreRegistryFromIterable<T = unknown>(
	entries: Iterable<
		DataStoreKind<T> | { type: string; kind: () => Promise<DataStoreKind<T>> }
	>,
): DataStoreRegistry<T> {
	const map = new Map<string, () => Promise<DataStoreKind<T>>>();
	for (const entry of entries) {
		if (map.has(entry.type)) {
			throw usageError(
				0xeaa /* Duplicate data store type: {…} */,
				() => `Duplicate data store type: ${entry.type}`,
			);
		}

		let mapEntry: () => Promise<DataStoreKind<T>>;
		if (DataStoreKindImplementation.guard(entry)) {
			mapEntry = async () => entry;
		} else {
			// Guard fails to fully exclude DataStoreKind<T> on this branch, so we need to cast, but it should be safe.
			const loader = (entry as { kind: () => Promise<DataStoreKind<T>> }).kind.bind(entry);
			// Only invoke the loader once, but do so lazily when first requested (not now).
			// This requires a lazily populated cached promise:
			let lazyLoadPromise: Promise<DataStoreKind<T>> | undefined;
			mapEntry = async () => (lazyLoadPromise ??= Promise.resolve().then(loader));
		}
		map.set(entry.type, mapEntry);
	}
	return async (type) => {
		const load = map.get(type);
		if (load === undefined) {
			throw usageError(
				0xeab /* Unknown data store type: {…} */,
				() => `Unknown data store type: ${type}`,
			);
		}
		const kind = await load();
		if (kind.type !== type) {
			throw usageError(
				0xeac /* Mismatched data store type. Expected: {…}, got: {…} */,
				() => `Mismatched data store type. Expected: ${type}, got: ${kind.type}`,
			);
		}
		return kind;
	};
}

/**
 * A {@link @fluidframework/driver-definitions#Registry} of shared object kinds that can be created or loaded within a data store.
 * @remarks
 * Supports lazy code loading in a limited way (a single lazy load per registry).
 * @privateRemarks
 * TODO: The framework provided SharedObjects should be exposed in a way indistinguishable from custom sub-data stores.
 * This can be done by unifying the DataStoreKind and SharedObjectKindAlpha types.
 * For now, this would mean having DataStoreKind extend SharedObjectKindAlpha, since we can allow a data store in all places SharedObjects are allowed,
 * but do not allow SharedObjects at the root.
 * Fixing this, and allowing shared objects at the root (maybe use a trivial wrapper data store) could simplify things, allowing data stores and Containers to share some types (like how they create detached contents, have registries, have a root etc).
 *
 * Part of this unification could be to relax the output from the factories / registries. Allowing the output to be an arbitrary type, which might be a promise, and might not be one could help.
 * Removal of the IFluidLoadable requirement, and allowing the returned type to expose handles to itself however it wants (or not at all) might be viable and simplify typing and allow for strongly typed handles at creation time at least).
 * Maybe when Registry(type) gives a promise, it could instead give a factory which outputs a promise wrapped type? The check that the provided creation key is valid for that factory can be deferred until the promise resolves.
 *
 * Idea: creation key can have an interface that subsets the factory / SharedObjectKindAlpha / DataStoreKind so they can be used, or some branded key (string, and/or object with stronger identity what knows the type string) can be used.
 * Have Key interface contain validation function to check that the factory used (or maybe the value produced from it) is valid for that key.
 * During load, validation would simply check the factory's type string matches the key's type string.
 * When using SharedObjectKindAlpha or DataStoreKind, validation can check factory object identity against key.
 *
 * Goal: Mostly unify container, data store and shared object abstractions.
 * Maybe unify a bit with service client since it also has a way to create detached things with an initialized root then attach them.
 * SharedObjects are just built in leaf data stores.
 *
 * @input
 * @alpha
 */
export type SharedObjectRegistry = () => Promise<
	Registry<SharedObjectKindAlpha<IFluidLoadable>>
>;

/**
 * Creates a {@link SharedObjectRegistry} from an iterable of {@link SharedObjectKindAlpha}s or async getters for them.
 * @alpha
 */
export function sharedObjectRegistryFromIterable(
	entries: Iterable<
		| SharedObjectKindAlpha<IFluidLoadable>
		| { type: string; kind: () => Promise<SharedObjectKindAlpha<IFluidLoadable>> }
	>,
): SharedObjectRegistry {
	return async () => {
		const map = new Map<string, SharedObjectKindAlpha<IFluidLoadable>>();
		for (const entry of entries) {
			if ("kind" in entry) {
				map.set(entry.type, await entry.kind());
			} else {
				map.set(asSharedObjectKind(entry).getFactory().type, entry);
			}
		}
		return (type: string) => {
			const entry = map.get(type);
			if (entry === undefined) {
				throw usageError(
					0xead /* Unknown shared object type: {…} */,
					() => `Unknown shared object type: ${type}`,
				);
			}
			return entry;
		};
	};
}

/**
 * Options which define how to construct a particular {@link @fluidframework/driver-definitions#DataStoreKind}.
 * @remarks
 * Use {@link defineDataStore} to create a {@link @fluidframework/driver-definitions#DataStoreKind} from these options.
 * @input
 * @alpha
 */
export interface DataStoreOptions<in out TRoot extends IFluidLoadable, out TOutput> {
	/**
	 * The type identifier for the data object factory.
	 * @remarks
	 * Persisted identifier which specifies which {@link @fluidframework/driver-definitions#DataStoreKind} to use when loading it.
	 * @privateRemarks
	 * Equivalent to `DataObjectFactoryProps.type`.
	 */
	readonly type: string;

	/**
	 * The registry of shared object kinds (including other data stores) that can be loaded or created within this data store.
	 *
	 * TODO: actually allow this to contain data stores.
	 */
	readonly registry: SharedObjectRegistry;

	/**
	 * Create the initial content of the data store, and return the root shared object.
	 * @privateRemarks
	 * TODO:
	 * This requires the caller to produce a single root shared object (which is keyed by {@link rootSharedObjectId}).
	 * This should be fine for new code, but code migrated from legacy APIs might need more flexibility.
	 * Such use-cases could be accommodated providing a legacy alternative to `defineDataStore` where `instantiateFirstTime` and `view` directly expose access to named root shared objects.
	 * This should be easy to implement, but is currently not included.
	 */
	instantiateFirstTime(
		rootCreator: SharedObjectCreator<TRoot>,
		context: DataStoreContext,
	): Promise<TRoot>;

	/**
	 * Construct a view of the data store's root shared object.
	 *
	 * @param root - The root shared object of the data store, created by `instantiateFirstTime` (though possibly created by another client and loaded by this one).
	 * @param context - A {@link DataStoreContext} that can be used to create additional shared objects.
	 */
	view(root: TRoot, context: DataStoreContext): Promise<TOutput>;
}

/**
 * Creates a {@link @fluidframework/driver-definitions#DataStoreKind} from {@link DataStoreOptions}.
 * @alpha
 */
export function defineDataStore<T, TRoot extends IFluidLoadable>(
	options: DataStoreOptions<TRoot, T>,
): DataStoreKind<T> {
	return new DataStoreKindImplementation<T>({
		type: options.type,
		async instantiateDataStore(
			context: IFluidDataStoreContext,
			existing: boolean,
		): Promise<IFluidDataStoreChannel> {
			return createDataStore(context, existing, options);
		},
	});
}

/**
 * Casts a {@link SharedObjectKindAlpha} to its encapsulated {@link ISharedObjectKind} view.
 *
 * @remarks
 * {@link SharedObjectKindAlpha} is a sealed type,
 * so we can assume it implements {@link ISharedObjectKind} and down cast to it.
 */
function asSharedObjectKind<T extends IFluidLoadable>(
	kind: SharedObjectKindAlpha<T>,
): ISharedObjectKind<T> {
	const candidate = kind as unknown as Partial<ISharedObjectKind<T>>;
	// Sanity check to help catch misuse since SharedObjectKindAlpha is typed structurally and seems implementable.
	if (typeof candidate.getFactory !== "function" || typeof candidate.create !== "function") {
		throw usageError(
			0xeae /* Invalid SharedObjectKindAlpha: this type is sealed and may not have custom implementations. */,
		);
	}
	return candidate as ISharedObjectKind<T>;
}

function convertRegistry(
	lookup: Registry<SharedObjectKindAlpha<IFluidLoadable>>,
): ISharedObjectRegistry {
	return {
		get: (type: string) => {
			const entry = lookup(type);
			return asSharedObjectKind(entry).getFactory();
		},
	};
}

/**
 * Data stores keep their shared objects inside channels which get names.
 * This is the name of the channel which we conventionally use for the root shared object of a data store in most cases.
 * @remarks
 * There can be other named channels, or the root could use a different name, but we are trying to migrate away from such patterns.
 * Currently the DataStoreKind pattern used in this file follows and requires this convention,
 * but we may relax that in the future for interop with legacy data if necessary.
 */
const rootSharedObjectId = "root";

/**
 * Creates a data store channel.
 * @param context - The data store context.
 * @param existing - Whether the data store already exists. When true, this loads it, when false a new one is created.
 * @param options - The data store options.
 * @returns A promise that resolves to the created data store channel.
 * @remarks
 * Currently this is limited to data stores which have a single named channel,
 * which must have the {@link rootSharedObjectId} and is attached at creation time.
 * This limitation may be relaxed in the future.
 */
async function createDataStore<T, TRoot extends IFluidLoadable>(
	context: IFluidDataStoreContext,
	existing: boolean,
	options: DataStoreOptions<TRoot, T>,
): Promise<IFluidDataStoreChannel> {
	const sharedObjectRegistry = await options.registry();
	const runtime: FluidDataStoreRuntime = new FluidDataStoreRuntime(
		context,
		convertRegistry(sharedObjectRegistry),
		existing,
		async (runtimeInner: IFluidDataStoreRuntime) => {
			const innerContext: DataStoreContext = {
				async createSharedObject<T2 extends IFluidLoadable>(
					key: SharedObjectKey<T2>,
				): Promise<T2> {
					const kind = lookupInRegistry(sharedObjectRegistry, key);
					// Create detached channel.
					return asSharedObjectKind(kind).create(runtimeInner);
				},
			};

			let createdRoot: TRoot | undefined;

			const rootCreator: SharedObjectCreator<TRoot> = {
				async createSharedObject<T2 extends TRoot>(key: SharedObjectKey<T2>): Promise<T2> {
					// Create named channel under the root id.
					// Error if called twice.
					if (createdRoot !== undefined) {
						throw usageError(0xeaf /* Root shared object already created */);
					}
					const kind = lookupInRegistry(sharedObjectRegistry, key);
					const result = asSharedObjectKind(kind).create(runtimeInner, rootSharedObjectId);

					// Every shared object is also an ISharedObject;
					const rootSharedObject = result as IFluidLoadable as ISharedObject;
					// bind the newly created root so it becomes part of this data store.
					rootSharedObject.bindToContext();

					createdRoot = result;
					return result;
				},
			};

			let root: TRoot | undefined;
			if (existing) {
				// getChannel returns the type-erased IChannel; the registered root kind guarantees it is a TRoot.
				root = (await runtimeInner.getChannel(rootSharedObjectId)) as IFluidLoadable as TRoot;
			} else {
				root = await options.instantiateFirstTime(rootCreator, innerContext);
				if (root !== createdRoot) {
					throw usageError(
						0xeb0 /* instantiateFirstTime did not return root created with rootCreator */,
					);
				}
			}

			// view returns the data store's output type; the runtime only needs it as an opaque FluidObject entry point.
			return (await options.view(root, innerContext)) as unknown as FluidObject;
		},
	);

	return runtime;
}

/**
 * Creates instances of SharedObjectKinds.
 * @privateRemarks
 * See IFluidContainer.create.
 * @sealed
 * @alpha
 */
export interface SharedObjectCreator<TConstraint = IFluidLoadable> {
	/**
	 * Create an instance of `kind`, which must be registered in the registry of the surrounding data store.
	 */
	createSharedObject<T extends TConstraint>(kind: SharedObjectKey<T>): Promise<T>;
}

/**
 * Contextual information about a data store which is provided when instantiating or loading it.
 * @privateRemarks
 * TODO: this can expose more contextual information about the data store as needed.
 * @sealed
 * @alpha
 */
export interface DataStoreContext extends SharedObjectCreator {}
