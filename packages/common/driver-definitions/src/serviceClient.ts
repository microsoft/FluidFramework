/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	ErasedBaseType,
	ITelemetryBaseLogger,
} from "@fluidframework/core-interfaces/internal";

/**
 * This file defines the external facing API for the {@link ServiceClient} and related types.
 * See {@link ServiceClient} for an overview of this API surface and its design direction.
 */

// #region Registry types

/**
 * A collection of entries looked up by a `type` string.
 * @remarks
 * Use of a function for this allows a few things that most collections would not:
 * 1. It's possible to generate placeholder / error values on demand.
 * 2. It makes loading from some external registry on demand practical.
 * 3. The lookup can throw an exception if appropriate (this would typically indicate a bug and produce a fatal error).
 * 4. Generation of values can be lazy, and even asynchronous if `T` allows for a promise.
 *
 * This flexibility lets the implementer decide how to handle requests for unknown types.
 * They can produce placeholders, assert, fall back to a generic implementation etc.
 * @typeParam T - The type of entry produced for any given `type` string.
 * @input
 * @alpha
 */
export type Registry<T> = (type: string) => T;

/**
 * A strongly typed key for a {@link Registry}.
 * Use with {@link lookupInRegistry}.
 * @remarks
 * Used to look up a `TIn` in a `Registry<TIn>`, and produce a `TOut` from it.
 * @typeParam TOut - The type produced by {@link RegistryKey.adapt} from a looked-up entry.
 * @typeParam TIn - The type of the entries in the {@link Registry} this key is used with.
 * @privateRemarks
 * This is currently input and sealed, meaning effectively type erased since the design might change.
 * @input
 * @sealed
 * @alpha
 */
export interface RegistryKey<TOut, TIn = unknown> {
	/**
	 * Identifier to provide to the {@link Registry}.
	 */
	readonly type: string;

	/**
	 * Convert a value from the registry to the desired output type.
	 * @remarks
	 * How this is done is up to the implementation.
	 *
	 * This might be a type guard which throws if the input is not valid.
	 * Or it could be a conversion, an identity function, or something else.
	 *
	 * @param value - The value from the registry.
	 * @returns The converted value.
	 */
	adapt(value: TIn): TOut;
}

/**
 * Lookup an entry in a {@link Registry} using a {@link RegistryKey}.
 * @typeParam TOut - The type produced from the looked-up entry.
 * @typeParam TIn - The type of the entries in `registry`.
 * @alpha
 */
export function lookupInRegistry<TOut, TIn>(
	registry: Registry<TIn>,
	key: RegistryKey<TOut, TIn>,
): TOut {
	return key.adapt(registry(key.type));
}

/**
 * Creates a simple {@link RegistryKey} which does no type conversion.
 * @typeParam T - The type of the registry entry, which is returned unchanged by the key.
 * @alpha
 */
export function createBasicRegistryKey<T>(type: string): RegistryKey<T, T> {
	return {
		type,
		adapt: (value) => value,
	};
}

// #endregion

// #region ServiceClient types

/**
 * Oldest Fluid Framework client version that must be able to open and process documents written
 * by a service client.
 * @remarks
 * A string in SemVer format indicating a specific stable version of the Fluid Framework client package.
 *
 * Service clients use this value to select write formats and features. Clients using this version
 * or newer must be able to open and process documents written by the service client. Choosing an
 * older version may limit the features and write formats the application can use to those
 * supported by that version.
 *
 * Cannot exceed the version of any Fluid Framework client package in use by the local client.
 *
 * @privateRemarks
 * This is similar to, and a subset of, the `OldestSupportedClientVersion` type in `@fluidframework/runtime-definitions`.
 * This differs in that:
 * - This is `alpha` instead of `public`.
 * - This is available to drivers due to its location in `driver-definitions` instead of `runtime-definitions`.
 * - Patch versions cannot be set: a given minor release is not guaranteed to be greater or equal compat wise to all patches of the previous release, so we do not enable features based on patch versions (instead fall back to the next minor if needed).
 * Therefore allowing patch versions here could be misleading and could lead to bugs.
 *
 * @input
 * @alpha
 */
export type OldestSupportedServiceClientVersion = `${2 | 3}.${bigint}.0`;

/**
 * Strips patch and prerelease from a SemVer string, returning only the major and minor version with a ".0" patch.
 * @remarks
 * This formats a version in the same style used by {@link OldestSupportedServiceClientVersion}, specifying only the major and minor versions,
 * which are the portions used for feature selection.
 * @typeParam major - The major version number of `version` as a string, preserved in the result type.
 * @typeParam minor - The minor version number of `version` as a string, preserved in the result type.
 * @privateRemarks
 * This fills a similar role as cleanedPackageVersion in `@fluidframework/runtime-utils`.
 * It can be used to workaround our generated pkgVersion values being invalid
 * `OldestSupportedServiceClientVersion` on CI due to prerelease or patched release branches.
 * @alpha
 */
export function featureVersion<major extends `${bigint}`, minor extends `${bigint}`>(
	version: `${major}.${minor}.${bigint}-${string}` | `${major}.${minor}.${bigint}`,
): `${major}.${minor}.0` {
	// The SemVer package could be used to parse this version, but it wouldn't gain us anything, and would just make it harder to determine that the down casting below is valid.
	// Since we have a strongly typed string input, we know exactly which formats are allowed, so we don't need its more general parsing and validation either.
	// If we wanted to preserve the patch or prerelease version, that would require more complex parsing and would justify using the SemVer package, but we don't need that here.
	const parsed = version.split(".");
	return `${parsed[0] as major}.${parsed[1] as minor}.0`;
}

/**
 * Options for configuring a {@link ServiceClient}.
 * @remarks
 * These are the options which apply to all services.
 *
 * Individual services will extend with additional options.
 *
 * @input
 * @alpha
 */
export interface ServiceOptions {
	/**
	 * Optional logger that receives telemetry from containers created or loaded by this client.
	 */
	readonly logger?: ITelemetryBaseLogger;

	/**
	 * Oldest Fluid Framework client version that must be able to open and process documents written
	 * by the service client.
	 *
	 * @remarks
	 * Choosing an older version may limit the features and write formats the application can use to
	 * those supported by that version.
	 *
	 */
	readonly oldestSupportedClient: OldestSupportedServiceClientVersion;
}

/**
 * A {@link RegistryKey} for a {@link DataStoreKind}.
 * @remarks
 * This is implemented by {@link DataStoreKind}, but alternative implementations can be used if needed.
 *
 * If you want lazy loading and need a key that does not eagerly load the {@link DataStoreKind}, an alternative {@link DataStoreKey} can be implemented.
 * @typeParam T - The type to expose from the {@link DataStoreKind} this key resolves to.
 * @typeParam TAll - The type covering all {@link DataStoreKind}s in the {@link Registry} this key is used with.
 * @privateRemarks
 * TODO: A built in common pattern for the lazy key case should be provided.
 * TODO: things probably break if "adapt" does anything except throw or return the result from the input promise.
 * @input
 * @alpha
 */
export type DataStoreKey<T, TAll = unknown> = RegistryKey<
	Promise<DataStoreKind<T>>,
	Promise<DataStoreKind<TAll>>
>;

/**
 * A context which has a registry and can create data stores using it.
 * @typeParam TConstraint - The allowed output types, used to constrain root creation.
 * @sealed
 * @alpha
 */
export interface DataStoreCreator<TConstraint = unknown> {
	/**
	 * Create a new detached data store `T` which can be attached to the {@link FluidContainer}.
	 * by adding a handle to a data store or shared object which is already attached to the {@link FluidContainer}.
	 * @remarks
	 * `kind` will be looked up in the {@link Registry} used to create or load this {@link DataStoreCreator}.
	 * It is up to that registry to decide how it handles unknown types, for example by throwing an exception or returning a placeholder.
	 * @typeParam T - type implemented by the data store to expose in the result, as defined by `kind`.
	 */
	createDataStore<T extends TConstraint>(kind: DataStoreKey<T>): Promise<T>;
}

/**
 * A Fluid container.
 * @remarks
 * A document which can be stored to or loaded from a Fluid service using a {@link ServiceClient}.
 *
 * @typeParam TData - The type of the container's root data store, exposed via {@link FluidContainer.data}.
 * @privateRemarks
 * This will likely end up needing many of IFluidContainer's APIs, like disconnect, connectionState, events etc.
 * Before adding them though, care should be taken to consider if they can be improved or simplified.
 * For example maybe a single status enum for `detached -> attaching -> dirty -> saved -> closed` would be good.
 * Or maybe `detached -> attaching -> attached -> closed` and a timer for how long since the last unsaved change was created.
 *
 * The underlying IContainer has a lifecycle which includes both a closed and disposed state.
 * This should be avoidable: the closed but not disposed state exists so its possible to read out some state at that time.
 * We have made the close remove all the timers, so the the dispose step should be unnecessary and we can just have a single closed state.
 *
 * @sealed
 * @alpha
 */
export interface FluidContainer<TData = unknown>
	extends DataStoreCreator,
		ErasedBaseType<readonly ["FluidContainer", TData]> {
	/**
	 * The unique identifier for this container within its service.
	 * @remarks
	 * `undefined` if the container has not yet been attached to a service.
	 * This can be used to load another instance of this container from the service using {@link ServiceClient.loadContainer}.
	 */
	readonly id?: string | undefined;

	/**
	 * The root data store of the container.
	 * @remarks
	 * The type of the root data store is defined by the {@link DataStoreKind} used to create the container.
	 */
	readonly data: TData;

	/**
	 * Close the container, stopping all networking and cancelling runtime timers.
	 *
	 * @remarks
	 * After calling `close()`, the container's data can still be read but no further operations can be sent.
	 * @privateRemarks
	 * TODO: we should document the what the expected behavior is if one tries to modify the data after close, or tries to call close multiple times.
	 * TODO: we also likely want to have a way to detect if closed and events for on close.
	 * TODO: ensure this truly closes all timers: it seems like we might still leak some related to the summarizer.
	 * TODO: we should clarify how this interacts with unsaved content including inprogress summaries,
	 * and likely also provide an async API with some options for how to handle that.
	 */
	close(): void;
}

/**
 * A Fluid container with an associated {@link ServiceClient} it can attach to.
 * @typeParam TData - The type of the container's root data store.
 * @sealed
 * @alpha
 */
export interface FluidContainerWithService<TData = unknown> extends FluidContainer<TData> {
	/**
	 * Attaches this container to the associated service client.
	 *
	 * The returned promise resolves once the container is attached: the container from the promise is the same one passed in as the argument.
	 */
	attach(): Promise<FluidContainerAttached<TData>>;

	// This could expose access to the ServiceClient if needed.
}

/**
 * A Fluid container that has been attached to a service.
 * @typeParam TData - The type of the container's root data store.
 * @sealed
 * @alpha
 */
export interface FluidContainerAttached<TData = unknown> extends FluidContainer<TData> {
	/**
	 * {@inheritdoc FluidContainer.id}
	 */
	readonly id: string;
}

/**
 * Defines a {@link https://en.wikipedia.org/wiki/Kind_(type_theory) | kind} of data store, allowing creating and loading instances of it.
 * @remarks
 * A `DataStoreKind` acts as the factory and type descriptor for a category of data store:
 * it defines the `type` used to identify the data store in a {@link DataStoreRegistry},
 * and the `T` API surface that instances of that data store expose.
 *
 * Provide a `DataStoreKind` to {@link ServiceClient.(createContainer:1)} or {@link DataStoreCreator.createDataStore}
 * to create new instances, and to {@link ServiceClient.loadContainer} to load existing ones.
 *
 * A `DataStoreKind` is not constructed directly.
 * Use a framework-provided shared object kind, such as {@link @fluidframework/tree#SharedTreeAlpha},
 * or use {@link @fluidframework/shared-object-base#defineDataStore} to define a composite data store whose root is another kind.
 * More specific helpers are also available,
 * such as {@link @fluidframework/tree#defineTreeDataStore} for a {@link @fluidframework/tree#TreeView}-backed data store.
 *
 * To use a shared object directly as the container root or another container-level item,
 * set {@link ServiceOptions.oldestSupportedClient} to `3.17.0` or later.
 * Older clients can still read shared objects stored as DDS children of a data store.
 *
 * Since it implements {@link DataStoreKey}, a `DataStoreKind` can also be used directly as the key to look
 * itself up in a {@link Registry}.
 * @typeParam T - The API surface that instances of this data store kind expose.
 * @sealed
 * @alpha
 */
export interface DataStoreKind<out T = unknown>
	extends DataStoreKey<T>,
		ErasedBaseType<readonly ["DataStoreKind", T]> {}

/**
 * A registry of {@link DataStoreKind}s.
 * @typeParam T - The type covering all {@link DataStoreKind}s in the registry.
 * @input
 * @alpha
 */
export type DataStoreRegistry<out T = unknown> = Registry<Promise<DataStoreKind<T>>>;

/**
 * A connection to a Fluid storage service.
 * @remarks
 * The Fluid Framework provides a couple of different API surfaces for working with Fluid services, containers, and data stores:
 *
 * 1. The `@legacy @beta` "encapsulated API", which (despite its name) is problematic for leaking lots of Fluid Framework implementation details.
 * 2. The `@public` "declarative API", defined in `@fluidframework/fluid-static` and exposed through service-specific clients such as {@link @fluidframework/azure-client#AzureClient} and {@link @fluidframework/odsp-client#OdspClient},
 * hides the underlying loader and runtime abstractions,
 * but makes some opinionated choices about how the root of the container is setup, and has limited expressiveness.
 * As a result of these limitations, there is no viable path for existing documents made with the "encapsulated API" to migrate to the "declarative API".
 * 3. The `@alpha` "ServiceClient" API, aims to provide the best of both APIs:
 * the flexibility to work with existing documents while encapsulating Fluid Framework details, and being simple and easy to use.
 * It is intended as a path forward for users of either of the other APIs, eventually to replace both of them.
 * It is also a work in progress. An overview of it is below.
 *
 * A user of the `ServiceClient` API can obtain a client from a service-specific API, such as {@link @fluidframework/tinylicious-driver#createTinyliciousServiceClient}.
 * For in-memory use, call {@link @fluidframework/local-driver#startEphemeralService} and use the returned service's {@link @fluidframework/local-driver#LocalService.defaultClient | defaultClient},
 * or call its {@link @fluidframework/local-driver#LocalService.newClient | newClient} method to create a client with custom options.
 *
 * From that a {@link FluidContainer} is {@link ServiceClient.(createContainer:1)|created} or {@link ServiceClient.loadContainer|loaded}.
 * The container's content takes the form of {@link DataStoreKind|data stores}.
 *
 * All code interacting through this surface within a single client must use a single copy of each Fluid Framework client package.
 * This matches the public declarative API model, rather than the more permissive legacy layering model.
 * See {@link https://github.com/microsoft/FluidFramework/blob/main/LayerCompatibilityUnified.md | the unified layer compatibility policy}.
 *
 * @privateRemarks
 * The long-term design intent is to converge on a single exposed, eventually public Fluid Framework client API surface,
 * incorporating existing application-facing data APIs and replacing the competing container and data-store abstractions.
 *
 * Migration should be incremental for existing applications, without requiring an immediate rewrite or any changes to their persisted document layouts.
 * As needed, APIs can be added to both:
 * 1. Supporting mixing code using the new API with existing legacy code to enable incremental migration.
 * These should be tagged `@legacy` and eventually be deprecated and removed.
 * 2. Supporting existing documents in the new APIs which were created using the legacy API using patterns no longer recommended or supported by the default/main non-legacy API surface.
 * These should be tagged `@legacy`, and eventually get stabilized to `@public` (while still `@legacy`), and never removed.
 * These will include support for custom named channels and a data store compatible with fluid-static's layout.
 * The goal is to provide those options without exposing legacy factories, contexts, or runtime interfaces,
 * so applications can eventually remove their remaining dependencies on the `@legacy @beta` and `fluid-static` API surface without abandoning existing documents.
 * Once migration paths cover existing uses, the superseded legacy APIs could be deprecated and then removed in a future major version,
 * while retaining the narrowly scoped old-document interoperability helpers that are still needed.
 *
 * Keeping the implementation details behind a smaller, clearer API boundary should make future internal changes substantially easier,
 * without forcing corresponding changes on applications.
 *
 * TODO:
 * Before stabilizing any of this past beta, evaluate whether this single-copy package requirement must be relaxed, and if so how.
 * Whatever rule is chosen (relaxed or not) should be enforced at both compile time and run time as much as possible.
 *
 * TODO:
 * Fault isolation should be considered in this API design.
 * When are exceptions recoverable and how?
 * Likely we can fault isolate exceptions to containers in most cases,
 * and containers can indicate their status by being closed or disposed.
 * Non fatal errors should not be exceptions.
 * @sealed
 * @alpha
 */
export interface ServiceClient {
	/**
	 * Creates a detached container associated with this service client.
	 * @typeParam T - The type of the container's root data store, as defined by `root`.
	 * @param root - A {@link DataStoreKind} to use for the root.
	 * @remarks
	 * This overload is a shorthand for a simple case of {@link ServiceClient.(createContainer:2)}
	 * where a single item registry is produced which contains only the root.
	 * This is usable only when the root {@link DataStoreKind} is available eagerly (e.g. not lazy loaded),
	 * and when the container does not need a registry for creating additional data stores beyond the root.
	 * @privateRemarks
	 * TODO: As this is a detached container, it should be able to be created synchronously.
	 *
	 * TODO: Provide more general alternative to this in the form of a service-independent `createContainer` free function.
	 * It would work with a `ServiceClient.attachContainer<T>(detached: FluidContainer<T>): Promise<FluidContainerAttached<T>>`
	 * which returns a promise that resolves once the detached container has been attached
	 * (pointing to the same container object, but with the new type).
	 *
	 * Challenges:
	 *
	 * Currently the service must be provided at creation time because `IContainer.attach` does not accept a service client,
	 * making it unclear whether a truly service-independent path is feasible in the near term.
	 */
	createContainer<T>(root: DataStoreKind<T>): Promise<FluidContainerWithService<T>>;

	/**
	 * Creates a detached container associated with this service client.
	 * @typeParam T - The type of the container's root data store, as defined by `root`.
	 * @param root - A {@link DataStoreKey} used to look up the root's {@link DataStoreKind} from `registry`.
	 * @param registry - The {@link DataStoreRegistry} supplying the {@link DataStoreKind} for the root and any other data stores the container may need to create.
	 * @remarks
	 * Use this overload when the root {@link DataStoreKind} is not available eagerly (e.g. for lazy loading),
	 * or when the container needs a registry for creating additional data stores beyond the root.
	 */
	createContainer<T>(
		root: DataStoreKey<T>,
		registry: DataStoreRegistry,
	): Promise<FluidContainerWithService<T>>;

	/**
	 * A shorthand for {@link ServiceClient.(createContainer:1)} followed by {@link FluidContainerWithService.attach}.
	 * @remarks
	 * Due to current implementation limitations making container creation async and service specific,
	 * creating then attaching one is a bit verbose with two awaits that are messy to include inline.
	 * This provides a convenient way to create and attach a container in a single step.
	 * @privateRemarks
	 * TODO: We should fix ergonomics issues that make this helpful,
	 * then remove (or deprecate) this method in favor of `service.attach(createContainer(root))` as a better orthogonalized API.
	 * See private remarks on {@link ServiceClient.(createContainer:1)}.
	 */
	createAttachedContainer<T>(root: DataStoreKind<T>): Promise<FluidContainerAttached<T>>;

	/**
	 * A shorthand for {@link ServiceClient.(createContainer:2)} followed by {@link FluidContainerWithService.attach}.
	 * @remarks
	 * Due to current implementation limitations making container creation async and service specific,
	 * creating then attaching one is a bit verbose with two awaits that are messy to include inline.
	 * This provides a convenient way to create and attach a container in a single step.
	 */
	createAttachedContainer<T>(
		root: DataStoreKey<T>,
		registry: DataStoreRegistry,
	): Promise<FluidContainerAttached<T>>;

	/**
	 * Loads an existing container from the service.
	 * @typeParam T - The type of the container's root data store.
	 * @param id - The unique identifier of the container to load.
	 * @param root - The {@link DataStoreKind} for the root, or a registry which will be used to look up the root based on its type.
	 *
	 * @throws a {@link @fluidframework/telemetry-utils#UsageError} if the DataStoreKind's type (either the root directly or looked up from the registry) does not match the type of the root data store in the container.
	 *
	 * @privateRemarks
	 * The ability to provide a registry here means that it's possible to:
	 * 1. Load a container which might have a few different possible roots, for example because of versioning.
	 * 2. Generate the DataStoreKind on demand based on the type: this approach could be used for things like debug tools which can load any possible container.
	 * 3. Generating the DataStoreKind if the type is unrecognized, for example to provide a placeholder which might support some minimal functionality (like debug inspection, and summary).
	 *
	 * The ability to provide just a single DataStoreKind<T> is purely a convenience to make it cleaner to use this in simple cases.
	 */
	loadContainer<T>(
		id: string,
		root: DataStoreKind<T> | DataStoreRegistry<T>,
	): Promise<FluidContainerAttached<T>>;
}

// #endregion
