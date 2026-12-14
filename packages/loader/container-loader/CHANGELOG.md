# @fluidframework/container-loader

## 3.17.0

### Minor Changes

#### Disconnected containers are released without waiting for the noop timer ([#28933](https://github.com/microsoft/FluidFramework/pull/28933)) [8c89eda75d2](https://github.com/microsoft/FluidFramework/commit/8c89eda75d2d638a592c57bff5cb35289fb4acee)

After a container processed an op, it kept an internal noop timer that ran for up to two seconds, even if the container disconnected, closed, or was disposed in the meantime.
That timer kept the container and its runtime in memory until it expired.
The timer is now cleared when the container disconnects, so a closed or disposed container can be released immediately.
Noop behavior is unchanged because no noop is sent for ops processed before a disconnect.

#### Reference-mode capture now includes structural contents for offline loading ([#28681](https://github.com/microsoft/FluidFramework/pull/28681)) [b3cd0b4bbf1](https://github.com/microsoft/FluidFramework/commit/b3cd0b4bbf14e2d30b5215f6d783f77a33c820ed)

`captureFullContainerState` with `blobCaptureMode: "reference"` now includes structural blob contents, fixing offline structural loads that previously failed because those contents were omitted.
Reference captures are larger; attachment payloads remain omitted and require live storage to read.

Both capture modes now preserve non-UTF-8 structural blob contents instead of corrupting them during serialization.
Captures containing these binary blobs, and state reserialized from them, require updated loaders; older loaders cannot read them, including during application rollback.

#### Close containers when a new connection reveals incompatible history ([#28177](https://github.com/microsoft/FluidFramework/pull/28177)) [f54ab2d1a9a](https://github.com/microsoft/FluidFramework/commit/f54ab2d1a9a9370820a6defa8719bbfb2238f3c5)

The loader now closes a container when it detects that a new connection's join op contradicts history the container knew before connecting.
The container's existing `closed` event reports a non-retryable `fileOverwrittenInStorage` error.
This avoids leaving affected containers waiting for a connection that cannot complete safely.

## 3.16.0

### Minor Changes

#### Preserve the cause of delta connection disposal ([#28867](https://github.com/microsoft/FluidFramework/pull/28867)) [bcf7a32d985](https://github.com/microsoft/FluidFramework/commit/bcf7a32d9852dee2c7180be62cf1f9ebaab5ac6a)

When a disconnect or NACK causes the loader to dispose of the delta connection, interrupted operations receive the normalized error and its retry information when available.

#### Wait for known updates when loading an older snapshot ([#28811](https://github.com/microsoft/FluidFramework/pull/28811)) [9af815ba937](https://github.com/microsoft/FluidFramework/commit/9af815ba9370d53213ee36642d9d196dba0ad110)

Loading a container now preserves the latest known sequence number when the service connection completes before snapshot initialization.
This prevents catch-up checks from reporting completion before updates already known to the connection have been processed.

#### Container runtimes receive more error details during disposal ([#28891](https://github.com/microsoft/FluidFramework/pull/28891)) [12491ccc7b8](https://github.com/microsoft/FluidFramework/commit/12491ccc7b896db025e6e28233c22fa72bb1f2ae)

If you implement the legacy [`IRuntime`](https://fluidframework.com/docs/api/container-definitions/iruntime-interface), its [`dispose(error)` method](https://fluidframework.com/docs/api/core-interfaces/idisposable-interface#dispose-methodsignature) now receives the original Fluid error rather than a new `Error` containing only its message.
This lets your implementation inspect the Fluid error type and any retry information the error carries.
If you use the standard runtime, these details can appear in `ContainerRuntimeDisposed` telemetry.

#### Reduced the size of minified client bundles ([#28881](https://github.com/microsoft/FluidFramework/pull/28881)) [892e3171f93](https://github.com/microsoft/FluidFramework/commit/892e3171f936747d99d8906b54d19aba048ad488)

Client packages now use native JavaScript private members for more of their internal state and methods.
This lets minifiers shorten those names without renaming public properties.
The size reduction depends on the application's imports and bundler; no application changes are required.

## 3.15.0

Dependency updates only.

## 3.14.0

Dependency updates only.

## 3.13.0

### Minor Changes

#### Preserve unreferenced data stores and attachments in captured container state ([#28680](https://github.com/microsoft/FluidFramework/pull/28680)) [606251d1cbd](https://github.com/microsoft/FluidFramework/commit/606251d1cbd278a670b06d987f7797f0be176be0)

With the default `"inline"` blob capture mode, `captureFullContainerState` retains all structural snapshot contents, including unreferenced data stores and their DDSs.
This lets a resumed session process operations that reference these stores again without fetching historical structural blobs from storage.
Default inline capture also retains GC-unreferenced attachment payloads, since restoring a data store reference does not emit another `BlobAttach` operation.
Capture does not reliably omit attachment blobs that garbage collection has tombstoned or deleted; their contents may still be included, so do not rely on capture to remove them.

In both `"inline"` and `"reference"` modes, `captureFullContainerState` now rejects containers that declare loading groups anywhere in the snapshot, including in unreferenced subtrees; previously those subtrees were ignored.
If capture is rejected for loading groups, use a regular online container load instead; this capture API does not yet support those containers.

#### Container state capture is available on the legacy beta API surface ([#28272](https://github.com/microsoft/FluidFramework/pull/28272)) [be01c89dbec](https://github.com/microsoft/FluidFramework/commit/be01c89dbec159a3e09cb9e396321dbb47ba4cbf)

You can now import [`captureFullContainerState`](https://fluidframework.com/docs/api/container-loader/#capturefullcontainerstate-function) and [`ICaptureFullContainerStateProps`](https://fluidframework.com/docs/api/container-loader/icapturefullcontainerstateprops-interface) from `@fluidframework/container-loader/legacy`.
These APIs capture container state using driver services without loading a runtime.
Their behavior is unchanged, and they remain available from the legacy alpha entrypoint.

```typescript
import {
  captureFullContainerState,
  type ICaptureFullContainerStateProps,
} from "@fluidframework/container-loader/legacy";

// ...
const options: ICaptureFullContainerStateProps = {
  urlResolver,
  documentServiceFactory,
  request,
};
const pendingLocalState = await captureFullContainerState(options);
```

#### Capture reusable container state ([#28703](https://github.com/microsoft/FluidFramework/pull/28703)) [de4a4dd235b](https://github.com/microsoft/FluidFramework/commit/de4a4dd235b3bf6d42661e4d8cf11de7aaa397e1)

The new `ContainerAlpha.serializeAttached` method makes capturing an attached container's state more convenient.
For attached containers, callers explicitly choose whether to include unsequenced local changes.
With `includePendingLocalState: false`, `serializeAttached` omits local changes and session-specific state and the returned state can safely be used to load multiple containers connected to the original document.
`includePendingLocalState: true` has the same behavior and restrictions as `getPendingLocalState`: close the source container before loading the state, never load the same state more than once, and replace stored state after each reconnect.
In both cases, pending-state capture must be enabled when the container is created or loaded: the client must be interactive, and the `Fluid.Container.enableOfflineFull` configuration flag must not be `false` (it defaults to `true`).
Otherwise, `serializeAttached` throws a `UsageError`.

```typescript
import { asLegacyAlpha } from "@fluidframework/container-loader/legacy/alpha";

const containerAlpha = asLegacyAlpha(container);
const state = await containerAlpha.serializeAttached({
  includePendingLocalState: false,
});
// Safe: reuse the serialized state for multiple instances of the same document.
const first = await loader.resolve(request, state);
const second = await loader.resolve(request, state);
```

For detached or attaching containers, continue to use the existing `serialize()` method.
Serialization while attaching is not supported by `serializeAttached`.

## 3.12.0

Dependency updates only.

## 3.11.0

Dependency updates only.

## 3.10.0

### Minor Changes

#### On-demand summaries can return an acknowledged snapshot version ([#28613](https://github.com/microsoft/FluidFramework/pull/28613)) [5f18a5c07b8](https://github.com/microsoft/FluidFramework/commit/5f18a5c07b823f9c96ca6c17f6c51d9cd6c922f3)

`loadAndSummarize` creates a summary and waits for service acknowledgement.
It returns an `AcknowledgedSummary` with required `version` and `referenceSequenceNumber` fields, and rejects on error.
Use `version` with `LoaderHeader.version` to load the acknowledged snapshot.
The reference sequence number comes from the matching summary proposal and identifies the document state captured by the summary.

```typescript
import { LoaderHeader } from "@fluidframework/container-definitions/legacy";
import {
  loadExistingContainer,
  loadAndSummarize,
} from "@fluidframework/container-loader/legacy";

// props supplies the loader services and request.
const { version, referenceSequenceNumber } = await loadAndSummarize(props);
const container = await loadExistingContainer({
  ...props,
  request: {
    ...props.request,
    headers: { ...props.request.headers, [LoaderHeader.version]: version },
  },
});
// Use container, then dispose it when finished.
```

`loadAndSummarize` rejects if summarization cannot recover from NACK, timeout, or premature container termination.
The runtime handles summary-stage retries.
The loader retries every failed attempt once with a fresh container, regardless of error retryability.
A fresh load can succeed if a transient condition has resolved, but recovery is not guaranteed.
Both returned values identify the successful attempt.
The summarizer container is disposed before the promise settles.

`loadSummarizerContainerAndMakeSummary` returns `summaryResults.summaryInfo.handle`, which identifies the broadcast summary proposal.
It is not guaranteed to identify an acknowledged snapshot that can be loaded with `LoaderHeader.version`.
Use the `version` returned by `loadAndSummarize` when an acknowledged snapshot version is required.

#### On-demand summarization API is now beta ([#28546](https://github.com/microsoft/FluidFramework/pull/28546)) [2a411f38e16](https://github.com/microsoft/FluidFramework/commit/2a411f38e168c300844d8d6d96e153225ac5cdbe)

[`loadSummarizerContainerAndMakeSummary`](https://fluidframework.com/docs/api/container-loader/#loadsummarizercontainerandmakesummary-function) is promoted from `@alpha` to `@beta`, together with [`ILoadSummarizerContainerProps`](https://fluidframework.com/docs/api/container-loader/iloadsummarizercontainerprops-typealias), [`LoadSummarizerSummaryResult`](https://fluidframework.com/docs/api/container-loader/loadsummarizersummaryresult-typealias), [`OnDemandSummaryResults`](https://fluidframework.com/docs/api/container-loader/ondemandsummaryresults-interface), and [`SummaryStage`](https://fluidframework.com/docs/api/container-loader/summarystage-typealias).
These APIs can now be imported from `@fluidframework/container-loader/legacy`.

## 3.7.0

### Minor Changes

#### Binary summary blob contents can no longer include neighboring bytes in Node.js when a Buffer is a view into a larger allocation ([#28485](https://github.com/microsoft/FluidFramework/pull/28485)) [c3f918bb7b2](https://github.com/microsoft/FluidFramework/commit/c3f918bb7b22e509086f01d5c877ef3c459a15dd)

In Node.js, binary summary blob content provided as a `Buffer` which covered only part of its underlying memory could be converted into an `ArrayBuffer` containing the underlying memory rather than just the blob's bytes.
For example: a small pooled `Buffer` or the result of `subarray`.
This affected snapshots produced from detached container summaries and files created via the ODSP driver from a detached summary, and could result in extra or unrelated bytes being stored with a blob.

Only the bytes belonging to the blob are now included.
Browser environments were not affected.

## 3.6.0

Dependency updates only.

## 3.5.0

Dependency updates only.

## 3.4.0

Dependency updates only.

## 3.3.0

### Minor Changes

#### Point-in-time load failures now release container resources reliably ([#28291](https://github.com/microsoft/FluidFramework/pull/28291)) [7a887467c64](https://github.com/microsoft/FluidFramework/commit/7a887467c641e072728a2cb3312037d8227ae837)

Failed point-in-time loads now dispose their temporary containers, including when the container
becomes unavailable during read-only setup or operation replay. Cancellation and lifecycle errors
are preserved while the container resources and event listeners are cleaned up.

## 3.2.0

Dependency updates only.

## 3.1.0

Dependency updates only.

## 3.0.0

### Minor Changes

#### Removal of direct CommonJS support ([#28124](https://github.com/microsoft/FluidFramework/pull/28124)) [0f84e3b8878](https://github.com/microsoft/FluidFramework/commit/0f84e3b8878a5e75b2253976d98fd963bbd9db88)

Direct `require()` import is no longer directly supported.
Package is transpiled as ECMAScript Module.

See [Removal of direct CommonJS support in v3.0](https://github.com/microsoft/FluidFramework/issues/27444) for more information.

#### Full container state capture now includes recently sequenced operations ([#28009](https://github.com/microsoft/FluidFramework/pull/28009)) [6a2354f2146](https://github.com/microsoft/FluidFramework/commit/6a2354f2146440e6cbb8121957c4558cb47f6d5b)

`captureFullContainerState` now connects to the delta stream and catches up through the latest operation known when the connection is established.
This prevents captured state from omitting operations that have been broadcast over the websocket but have not yet reached delta storage.

#### Require modern TypeScript module resolution ([#27970](https://github.com/microsoft/FluidFramework/pull/27970)) [325e2016ca9](https://github.com/microsoft/FluidFramework/commit/325e2016ca9978d4a1f7552c97ba34feac9df41f)

Fluid Framework Client packages no longer include type declaration compatibility entrypoints for TypeScript's legacy Node10 resolution mode (`"moduleResolution": "node"` or `"node10"`).
Applications upgrading to Fluid Framework 3.0 must use one of the following supported configurations:

- `"module": "Node16"` with `"moduleResolution": "Node16"`
- `"module": "NodeNext"` with `"moduleResolution": "NodeNext"`
- `"module": "ESNext"` with `"moduleResolution": "Bundler"`

Existing public package entrypoints exposed through `package.json` exports, including `/alpha`, `/beta`, and `/legacy`, remain available under supported module resolution modes.

See [Removal of Node10 resolutions in v3.0](https://github.com/microsoft/FluidFramework/issues/27457) for more information.

#### Add reference-only capture for reusable container baselines ([#28006](https://github.com/microsoft/FluidFramework/pull/28006)) [4374770404e](https://github.com/microsoft/FluidFramework/commit/4374770404ee485456abc128c3266f24f25251c3)

[`captureFullContainerState`](https://fluidframework.com/docs/api/container-loader/#capturefullcontainerstate-function) now accepts a `blobCaptureMode` option. The default `"inline"` mode remains self-contained, while `"reference"` omits structural and attachment blob payloads so repeated online loads can fetch them from live storage.

```typescript
const baseline = await captureFullContainerState({
  urlResolver,
  documentServiceFactory,
  request,
  blobCaptureMode: "reference",
});

const container = await loadExistingContainer({
  ...loaderProps,
  request,
  pendingLocalState: baseline,
});
```

#### Client packages now target ES2022 ([#27846](https://github.com/microsoft/FluidFramework/pull/27846)) [91c78541bdd](https://github.com/microsoft/FluidFramework/commit/91c78541bddcbca5d6c5f357b023eeaee617d885)

The TypeScript compilation `target` and `lib` for the Fluid Framework client packages have been raised from ES2021/ES2020 to **ES2022**.
The published JavaScript now uses ES2022 language features (with correspondingly less down-leveling), so consuming these packages requires a runtime that supports ES2022.
All actively supported Node.js versions and evergreen browsers already meet this requirement.

Note that Fluid Framework has not officially supported targets older than ES2022 since before 2.0: this is documented in [ClientRequirements.md](https://github.com/microsoft/FluidFramework/blob/main/ClientRequirements.md) as well as the README for every client package.

It is possible this change could impact users of less up to date JavaScript runtimes.
Impacted users can use a tool like [babel](https://babeljs.io/) to transpile out unsupported language features.

#### Pending local state uses Fluid-owned iterator types ([#27908](https://github.com/microsoft/FluidFramework/pull/27908)) [5035f7cfed4](https://github.com/microsoft/FluidFramework/commit/5035f7cfed4dedec8ded17b29be97f91f2a4b675)

[`PendingLocalStateStore`](https://fluidframework.com/docs/api/container-loader/pendinglocalstatestore-class) iteration methods now return [`FluidIterableIterator`](https://fluidframework.com/docs/api/core-interfaces/fluiditerableiterator-interface) instead of TypeScript's built-in iterator types.
This prevents changes to TypeScript's standard iterator interfaces from affecting the container loader API.

##### Migration

The returned iterators continue to support `next()`, spreading, and `for...of`.
Methods available only on newer built-in iterator types are not available.

```typescript
for (const [key, pendingState] of pendingLocalStateStore.entries()) {
  // ...
}
```

#### Build with TypeScript 6 ([#28052](https://github.com/microsoft/FluidFramework/pull/28052)) [7ab015c49de](https://github.com/microsoft/FluidFramework/commit/7ab015c49deec84833cdfe1fb5e1606b901f6e81)

FluidFramework Client SDK is now built using TypeScript 6. Consumers should build with TypeScript v6 or v7 or compatible tooling.

## 2.116.0

Dependency updates only.

## 2.115.0

Dependency updates only.

## 2.114.0

Dependency updates only.

## 2.113.0

Dependency updates only.

## 2.112.0

Dependency updates only.

## 2.111.0

### Minor Changes

#### Fix container crash when read-only mode is forced from a connected event handler ([#27637](https://github.com/microsoft/FluidFramework/pull/27637)) [32bbb06cf7f](https://github.com/microsoft/FluidFramework/commit/32bbb06cf7f7a59075624cc48c89c81b7687d890)

Forcing a container into read-only mode synchronously from within a "connected" event handler could leave an internal catch-up monitor in an inconsistent state, causing a later reconnection to fail with an assert ("catchUpMonitor should be gone", `0x3eb`).

This occurred when a client established an already-caught-up read connection and application code reacted to the resulting connection transition by disconnecting (for example, by forcing read-only mode). The catch-up monitor is now stored before it can synchronously notify listeners, so a re-entrant disconnect during the connection transition is handled correctly and subsequent reconnections proceed normally.

## 2.110.0

### Minor Changes

#### Remove deprecated ILoaderOptions.enableOfflineLoad ([#27574](https://github.com/microsoft/FluidFramework/pull/27574)) [daf022b3f36](https://github.com/microsoft/FluidFramework/commit/daf022b3f36560cf52ce9586f95c5843dea99900)

The `enableOfflineLoad` property has been removed from `ILoaderOptions` in `@fluidframework/container-definitions`.
This property was previously marked `@deprecated Do not use.`

The legacy `Fluid.Container.enableOfflineLoad` config-provider feature gate has also been removed from `@fluidframework/container-loader`.
Offline load is now unconditionally enabled for interactive clients; it can still be controlled via the `Fluid.Container.enableOfflineFull` config.

**Migration:** Remove any usage of `enableOfflineLoad` from `ILoaderOptions` objects.
No replacement is needed — offline load is on by default.

## 2.103.0

### Minor Changes

#### Deprecate ICreateAndLoadContainerProps in favor of composable building blocks ([#27347](https://github.com/microsoft/FluidFramework/pull/27347)) [4091373ee5a](https://github.com/microsoft/FluidFramework/commit/4091373ee5a60204d5f08736eede03af242fc425)

`ICreateAndLoadContainerProps` is now `@deprecated`. It remains as a structurally-identical alias and the props types that previously extended it (`ILoadExistingContainerProps`, `ICreateDetachedContainerProps`, `IRehydrateDetachedContainerProps`) now extend the building blocks directly, so no caller migration is required for those.

Callers writing new props types should compose from the building blocks directly:

```ts
import type {
  IContainerHostProps,
  IContainerDriverServices,
} from "@fluidframework/container-loader/legacy";

// Equivalent to the old ICreateAndLoadContainerProps
type MyProps = IContainerHostProps & IContainerDriverServices;

// Add only what you need
interface MyHostOnlyProps extends IContainerHostProps {
  readonly extraOption: boolean;
}
```

- `IContainerHostProps` covers the code loader plus optional policy / observability fields (`options`, `scope`, `logger`, `configProvider`, `protocolHandlerBuilder`, `allowReconnect`, `clientDetailsOverride`).
- `IContainerDriverServices` covers the `urlResolver` + `documentServiceFactory` pair.

`ICreateAndLoadContainerProps` will be removed in a future major release.

## 2.102.0

Dependency updates only.

## 2.101.0

Dependency updates only.

## 2.100.0

### Minor Changes

#### Node 22 is now the minimum supported Node.js version ([#27116](https://github.com/microsoft/FluidFramework/pull/27116)) [e8214d29663](https://github.com/microsoft/FluidFramework/commit/e8214d29663f5ee98d737daed82506a25d8de8d0)

All Fluid Framework client packages now require Node.js 22 or later. This aligns with the standing Node upgrade policy as Node 20 reaches end-of-life on April 30, 2026.

## 2.93.0

Dependency updates only.

## 2.92.0

Dependency updates only.

## 2.91.0

Dependency updates only.

## 2.90.0

Dependency updates only.

## 2.83.0

Dependency updates only.

## 2.82.0

Dependency updates only.

## 2.81.0

Dependency updates only.

## 2.80.0

Dependency updates only.

## 2.74.0

Dependency updates only.

## 2.73.0

Dependency updates only.

## 2.72.0

Dependency updates only.

## 2.71.0

Dependency updates only.

## 2.70.0

Dependency updates only.

## 2.63.0

Dependency updates only.

## 2.62.0

Dependency updates only.

## 2.61.0

Dependency updates only.

## 2.60.0

Dependency updates only.

## 2.53.0

Dependency updates only.

## 2.52.0

Dependency updates only.

## 2.51.0

Dependency updates only.

## 2.50.0

Dependency updates only.

## 2.43.0

### Minor Changes

#### The reason parameter on the disconnect event is now optional to allow for clean, non-error disconnections ([#24840](https://github.com/microsoft/FluidFramework/pull/24840)) [82a1c5a1362](https://github.com/microsoft/FluidFramework/commit/82a1c5a1362d3362886bdcc12859ce60a2744bdb)

To enable better handling of intentional disconnects (for example [`Container.dispose()`](https://fluidframework.com/docs/api/container-loader/container/dispose)), the `reason` parameter of the `disconnect` event on [`IDocumentDeltaConnectionEvents`](https://fluidframework.com/docs/api/driver-definitions/idocumentdeltaconnectionevents) is being deprecated as a required parameter.

In a future release, the `reason` parameter will become optional.

**Old signature:**

```typescript
listener: (reason: IAnyDriverError) => void
```

**New signature:**

```typescript
listener: (reason?: IAnyDriverError) => void
```

Developers with listeners for the `disconnect` event should update their implementations to handle cases where the `reason` parameter is `undefined`.
This indicates a clean disconnect, which should not be treated as an error.

The breaking change is scheduled to be released in version **2.60**.

## 2.42.0

Dependency updates only.

## 2.41.0

Dependency updates only.

## 2.40.0

### Minor Changes

#### IDetachedBlobStorage (deprecated) has been removed from Loader ([#24490](https://github.com/microsoft/FluidFramework/pull/24490)) [ef47644da8](https://github.com/microsoft/FluidFramework/commit/ef47644da889d13b81c7233c3afe8600eaa1600f)

It is no longer necessary or supported to provide `detachedBlobStorage` to the Loader.
This functionality is now provided by default, and the deprecated `IDetachedBlobStorage` has been removed.

#### IContainer.getContainerPackageInfo has been removed ([#24525](https://github.com/microsoft/FluidFramework/pull/24525)) [15a541265b](https://github.com/microsoft/FluidFramework/commit/15a541265ba6293bf24e95308a5e667d5f7e9794)

`IContainer.getContainerPackageInfo()` was set to be removed in release 2.40.0. To access the package name `getContainerPackageInfo()` provided, use `IFluidCodeDetails.package` returned by `IContainer.getLoadedCodeDetails()`.

See [issue #23898](https://github.com/microsoft/FluidFramework/issues/23898) for more information.

## 2.33.0

Dependency updates only.

## 2.32.0

### Minor Changes

#### Blobs in Detached Container Supported by Default ([#24350](https://github.com/microsoft/FluidFramework/pull/24350)) [fe924a173b](https://github.com/microsoft/FluidFramework/commit/fe924a173b71abd96ba76da787eec3b4c077d32b)

It is no longer necessary or supported to provide `detachedBlobStorage` to the Loader. This functionality is now provided by default, and the deprecated `IDetachedBlobStorage` will be removed in the 2.40.0 release.
The new behavior can be disabled by setting `Fluid.Container.MemoryBlobStorageEnabled` to `false`. This flag will also be removed in the 2.40.0 release if no issues are reported.

## 2.31.0

Dependency updates only.

## 2.30.0

### Minor Changes

#### Deprecated ILoaderOptions have been removed ([#24046](https://github.com/microsoft/FluidFramework/pull/24046)) [24b4c8cf09](https://github.com/microsoft/FluidFramework/commit/24b4c8cf098b499b9b7cd1ea94c2bf627e259956)

Previously `ILoaderOptions` exported from `container-loader` was extending the base `ILoaderOptions` defined in `container-definitions` to add an experimental `summarizeProtocolTree` property which was used to test single-commit summaries. The option is no longer required or in use, so the extended version of `ILoaderOptions` is not needed anymore. Use `@fluidframework/container-definitions#ILoaderOptions` instead.

#### IContainer.getContainerPackageInfo() is now deprecated ([#23840](https://github.com/microsoft/FluidFramework/pull/23840)) [521be72619](https://github.com/microsoft/FluidFramework/commit/521be726198a1f88f4f8f06c0f273528a49d2957)

The `IContainer.getContainerPackageInfo()` function is now deprecated. This API will be removed in version 2.40.0.
Use `IFluidCodeDetails.package` returned by `IContainer.getLoadedCodeDetails()` instead.

See [issue #23898](https://github.com/microsoft/FluidFramework/issues/23898) for details.

## 2.23.0

Dependency updates only.

## 2.22.0

Dependency updates only.

## 2.21.0

Dependency updates only.

## 2.20.0

Dependency updates only.

## 2.13.0

Dependency updates only.

## 2.12.0

### Minor Changes

#### New APIs to create and load containers without using the Loader object ([#22902](https://github.com/microsoft/FluidFramework/pull/22902)) [51a17289c6](https://github.com/microsoft/FluidFramework/commit/51a17289c683ff6666e496878cb6660d21759b16)

##### Overview

Provide standalone APIs to create and load containers instead of using the Loader object to do so. Earlier hosts were
supposed to create the Loader object first and then call methods on it to create and load containers. Now they can just
utilize these APIs directly and get rid of the Loader object.

###### Use `createDetachedContainer` to create a detached container

```typescript
export async function createDetachedContainer(
  createDetachedContainerProps: ICreateDetachedContainerProps,
): Promise<IContainer> {}
```

`ICreateDetachedContainerProps` are the properties that need to be supplied to the above API and include props like
URL Resolver, IDocumentServiceFactory, etc., which were previously used to create the `Loader` object.

###### Use `loadExistingContainer` to load an existing container

```typescript
export async function loadExistingContainer(
  loadExistingContainerProps: ILoadExistingContainerProps,
): Promise<IContainer> {}
```

`ILoadExistingContainerProps` are the properties that need to be supplied to the above API and include props like
URL Resolver, IDocumentServiceFactory, etc., which were earlier used to create the `Loader` object.

###### Use `rehydrateDetachedContainer` to create a detached container from a serializedState of another container

```typescript
export async function rehydrateDetachedContainer(
  rehydrateDetachedContainerProps: IRehydrateDetachedContainerProps,
): Promise<IContainer> {}
```

`IRehydrateDetachedContainerProps` are the properties that need to be supplied to the above API and include props like
URL Resolver, IDocumentServiceFactory, etc., which were earlier used to create the `Loader` object.

###### Note on `ICreateAndLoadContainerProps`.

The props which were used to create the `Loader` object are now moved to the `ICreateAndLoadContainerProps` interface.
`ICreateDetachedContainerProps`, `ILoadExistingContainerProps` and `IRehydrateDetachedContainerProps` which extends
`ICreateAndLoadContainerProps` also contains some additional props which will be used to create and load containers like
`IFluidCodeDetails`, `IRequest`, etc. Previously these were directly passed when calling APIs like
`Loader.createDetachedContainer`, `Loader.resolve` and `Loader.rehydrateDetachedContainerFromSnapshot` on the `Loader`
object. Also, `ILoaderProps.ILoaderOptions` are not replaced with `ICreateAndLoadContainerProps.IContainerPolicies`
since there will be no concept of `Loader`.

## 2.11.0

Dependency updates only.

## 2.10.0

### Minor Changes

#### The inbound and outbound properties have been removed from IDeltaManager ([#22282](https://github.com/microsoft/FluidFramework/pull/22282)) [45a57693f2](https://github.com/microsoft/FluidFramework/commit/45a57693f291e0dc5e91af7f29a9b9c8f82dfad5)

The inbound and outbound properties were [deprecated in version 2.0.0-rc.2.0.0](https://github.com/microsoft/FluidFramework/blob/main/RELEASE_NOTES/2.0.0-rc.2.0.0.md#container-definitions-deprecate-ideltamanagerinbound-and-ideltamanageroutbound) and have been removed from `IDeltaManager`.

`IDeltaManager.inbound` contained functionality that could break core runtime features such as summarization and processing batches if used improperly. Data loss or corruption could occur when `IDeltaManger.inbound.pause()` or `IDeltaManager.inbound.resume()` were called.

Similarly, `IDeltaManager.outbound` contained functionality that could break core runtime features such as generation of batches and chunking. Data loss or corruption could occur when `IDeltaManger.inbound.pause()` or `IDeltaManager.inbound.resume()` were called.

##### Alternatives

- Alternatives to `IDeltaManager.inbound.on("op", ...)` are `IDeltaManager.on("op", ...)`
- Alternatives to calling `IDeltaManager.inbound.pause`, `IDeltaManager.outbound.pause` for `IContainer` disconnect use `IContainer.disconnect`.
- Alternatives to calling `IDeltaManager.inbound.resume`, `IDeltaManager.outbound.resume` for `IContainer` reconnect use `IContainer.connect`.

## 2.5.0

Dependency updates only.

## 2.4.0

Dependency updates only.

## 2.3.0

Dependency updates only.

## 2.2.0

### Minor Changes

#### container-loader: summarizeProtocolTree and its corresponding duplicate ILoaderOptions definition is deprecated ([#21999](https://github.com/microsoft/FluidFramework/pull/21999)) [11ccda1597](https://github.com/microsoft/FluidFramework/commit/11ccda15970a10de00facfebfc060bece4a459ba)

The `summarizeProtocolTree` property in ILoaderOptions was added to test single-commit summaries during the initial
implementation phase. The flag is no longer required and should no longer be used, and is now marked deprecated. If a
driver needs to enable or disable single-commit summaries, it can do so via `IDocumentServicePolicies`.

## 2.1.0

Dependency updates only.

## 2.0.0-rc.5.0.0

### Minor Changes

#### Update to TypeScript 5.4 ([#21214](https://github.com/microsoft/FluidFramework/pull/21214)) [0e6256c722](https://github.com/microsoft/FluidFramework/commit/0e6256c722d8bf024f4325bf02547daeeb18bfa6)

Update package implementations to use TypeScript 5.4.5.

#### container-loader: IDetachedBlobStorage is deprecated and replaced with a default in memory store for detached blobs ([#21144](https://github.com/microsoft/FluidFramework/pull/21144)) [2eebaa1775](https://github.com/microsoft/FluidFramework/commit/2eebaa1775dba0a677a005ba36f6f946c6324c21)

IDetachedBlobStorage will be removed in a future release without a replacement.

When applications load a container without specifying ILoaderServices.detachedBlobStorage, an implementation which stores the blobs in memory will be injected by Fluid.

IDetachedBlobStorage as well as application-defined implementations of it are deprecated and support will be removed for them in a future update.
Applications are recommended to stop providing this property on ILoaderServices.

#### Update to ES 2022 ([#21292](https://github.com/microsoft/FluidFramework/pull/21292)) [68921502f7](https://github.com/microsoft/FluidFramework/commit/68921502f79b1833c4cd6d0fe339bfb126a712c7)

Update tsconfig to target ES 2022.

## 2.0.0-rc.4.0.0

### Major Changes

#### Audience & connection sequencing improvements [96872186d0](https://github.com/microsoft/FluidFramework/commit/96872186d0d0f245c1fece7d19b3743e501679b6)

Here are breaking changes in Audience behavior:

1. IAudience no longer implements EventEmmiter. If you used addListener() or removeListener(), please replace with on() & off() respectively.
2. IAudience interface implements getSelf() method and "selfChanged" event.
3. IContainerContext.audience is no longer optional
4. "connected" events are now raised (various API surfaces - IContainer, IContainerRuntime, IFluidDataStoreRuntime, etc.) a bit later in reconnection sequence for "read" connections - only after client receives its own "join" signal and caught up on ops, which makes it symmetrical with "write" connections.

- If this change in behavior breaks some scenario, please let us know immediately, but you can revert that behavior using the following feature gates:
  - "Fluid.Container.DisableCatchUpBeforeDeclaringConnected"
  - "Fluid.Container.DisableJoinSignalWait"

## 2.0.0-rc.3.0.0

### Major Changes

#### container-definitions: IContainerContext.getSpecifiedCodeDetails() removed [97d68aa06b](https://github.com/microsoft/FluidFramework/commit/97d68aa06bd5c022ecb026655814aea222a062ae)

IContainerContext.getSpecifiedCodeDetails() was deprecated in 0.42 and has now been removed.

#### Packages now use package.json "exports" and require modern module resolution [97d68aa06b](https://github.com/microsoft/FluidFramework/commit/97d68aa06bd5c022ecb026655814aea222a062ae)

Fluid Framework packages have been updated to use the [package.json "exports"
field](https://nodejs.org/docs/latest-v18.x/api/packages.html#exports) to define explicit entry points for both
TypeScript types and implementation code.

This means that using Fluid Framework packages require the following TypeScript settings in tsconfig.json:

- `"moduleResolution": "Node16"` with `"module": "Node16"`
- `"moduleResolution": "Bundler"` with `"module": "ESNext"`

We recommend using Node16/Node16 unless absolutely necessary. That will produce transpiled JavaScript that is suitable
for use with modern versions of Node.js _and_ Bundlers.
[See the TypeScript documentation](https://www.typescriptlang.org/tsconfig#moduleResolution) for more information
regarding the module and moduleResolution options.

**Node10 moduleResolution is not supported; it does not support Fluid Framework's API structuring pattern that is used
to distinguish stable APIs from those that are in development.**

### Minor Changes

#### driver-definitions: update submitSignal content type to string [97d68aa06b](https://github.com/microsoft/FluidFramework/commit/97d68aa06bd5c022ecb026655814aea222a062ae)

Change IDocumentDeltaConnection.submitSignal's content argument type to string which represents actual/known use.

## 2.0.0-rc.2.0.0

### Minor Changes

#### container-loader: Behavior change: IContainer.attach will be made retriable in the next release ([#19246](https://github.com/microsoft/FluidFramework/issues/19246)) [3d5dfb28d4](https://github.com/microsoft/FluidFramework/commits/3d5dfb28d47b55943c6a92ec50530e6fa86b0568)

The `attach` function on IContainer has been modified such that the container stay open on non-fatal errors. On failure of attach the developer should inspect IContainer.closed to see if the container has been closed. If not closed, the developer can retry calling attach.

The functionality is currently behind a configuration `Fluid.Container.RetryOnAttachFailure` which can be set to `true` to enable the new functionality.

In the next release we will default to the new behavior, and it will be possible to disable this behavior by setting `Fluid.Container.RetryOnAttachFailure` to `false`

#### driver-definitions: Deprecate `ISnapshotContents` ([#19314](https://github.com/microsoft/FluidFramework/issues/19314)) [fc731b69de](https://github.com/microsoft/FluidFramework/commits/fc731b69deed4a2987e9b97d8918492d689bafbc)

`ISnapshotContents` is deprecated. It has been replaced with `ISnapshot`.

#### driver-definitions: repositoryUrl removed from IDocumentStorageService ([#19522](https://github.com/microsoft/FluidFramework/issues/19522)) [90eb3c9d33](https://github.com/microsoft/FluidFramework/commits/90eb3c9d33d80e24caa1393a50f414c5602f6aa3)

The `repositoryUrl` member of `IDocumentStorageService` was unused and always equal to the empty string. It has been removed.

#### container-loader: IParsedUrl does not accept null version ([#19854](https://github.com/microsoft/FluidFramework/issues/19854)) [ba6012a927](https://github.com/microsoft/FluidFramework/commits/ba6012a92761022613b31b4638d82054cffb9596)

`IParsedUrl` previously claimed to accept `null` version to indicate that we should not load from a snapshot, but this was internally converted into `undefined` (thereby loading from latest snapshot). The typing has been updated to reflect this reality.

#### Deprecated error-related enums have been removed ([#19067](https://github.com/microsoft/FluidFramework/issues/19067)) [59793302e5](https://github.com/microsoft/FluidFramework/commits/59793302e56784cfb6ace0e6469345f3565b3312)

Error-related enums `ContainerErrorType`, `DriverErrorType`, `OdspErrorType` and `RouterliciousErrorType` were previously
deprecated and are now removed. There are replacement object-based enumerations of `ContainerErrorTypes`,
`DriverErrorTypes`, `OdspErrorTypes` and `RouterliciousErrorTypes`. Refer to the release notes of [Fluid Framework version
2.0.0-internal.7.0.0](https://github.com/microsoft/FluidFramework/releases/tag/client_v2.0.0-internal.7.0.0) for details
on the replacements.

#### container-loader: Internal format of the string returned by container.serialize has changed. ([#18829](https://github.com/microsoft/FluidFramework/issues/18829)) [a10cfd54f5](https://github.com/microsoft/FluidFramework/commits/a10cfd54f5680ccc98cb0aef6832637dfdb005a5)

`serialize` is being changed to align format with similar APIs. There are no changes in external behaviour.

#### container-definitions: ILoaderOptions no longer accepts arbitrary key/value pairs ([#19306](https://github.com/microsoft/FluidFramework/issues/19306)) [741926e225](https://github.com/microsoft/FluidFramework/commits/741926e2253a161504ecc6a6451d8f15d7ac4ed6)

ILoaderOptions has been narrowed to the specific set of supported loader options, and may no longer be used to pass arbitrary key/value pairs through to the runtime.

#### container-definitions: Added containerMetadata prop on IContainer interface ([#19142](https://github.com/microsoft/FluidFramework/issues/19142)) [d0d77f3516](https://github.com/microsoft/FluidFramework/commits/d0d77f3516d67f3c9faedb47b20dbd4e309c3bc2)

Added `containerMetadata` prop on IContainer interface.

#### runtime-definitions: Moved ISignalEnvelope interface to core-interfaces ([#19142](https://github.com/microsoft/FluidFramework/issues/19142)) [d0d77f3516](https://github.com/microsoft/FluidFramework/commits/d0d77f3516d67f3c9faedb47b20dbd4e309c3bc2)

The `ISignalEnvelope` interface has been moved to the @fluidframework/core-interfaces package.

## 2.0.0-rc.1.0.0

### Minor Changes

#### Updated server dependencies ([#19122](https://github.com/microsoft/FluidFramework/issues/19122)) [25366b4229](https://github.com/microsoft/FluidFramework/commits/25366b422918cb43685c5f328b50450749592902)

The following Fluid server dependencies have been updated to the latest version, 3.0.0. [See the full changelog.](https://github.com/microsoft/FluidFramework/releases/tag/server_v3.0.0)

- @fluidframework/gitresources
- @fluidframework/server-kafka-orderer
- @fluidframework/server-lambdas
- @fluidframework/server-lambdas-driver
- @fluidframework/server-local-server
- @fluidframework/server-memory-orderer
- @fluidframework/protocol-base
- @fluidframework/server-routerlicious
- @fluidframework/server-routerlicious-base
- @fluidframework/server-services
- @fluidframework/server-services-client
- @fluidframework/server-services-core
- @fluidframework/server-services-ordering-kafkanode
- @fluidframework/server-services-ordering-rdkafka
- @fluidframework/server-services-ordering-zookeeper
- @fluidframework/server-services-shared
- @fluidframework/server-services-telemetry
- @fluidframework/server-services-utils
- @fluidframework/server-test-utils
- tinylicious

#### Updated @fluidframework/protocol-definitions ([#19122](https://github.com/microsoft/FluidFramework/issues/19122)) [25366b4229](https://github.com/microsoft/FluidFramework/commits/25366b422918cb43685c5f328b50450749592902)

The @fluidframework/protocol-definitions dependency has been upgraded to v3.1.0. [See the full
changelog.](https://github.com/microsoft/FluidFramework/blob/main/common/lib/protocol-definitions/CHANGELOG.md#310)

## 2.0.0-internal.8.0.0

### Major Changes

#### container-loader: Removed request(...) and IFluidRouter from ILoader and Loader [9a451d4946](https://github.com/microsoft/FluidFramework/commits/9a451d4946b5c51a52e4d1ab5bf51e7b285b0d74)

The `request(...)` method and `IFluidRouter` property have been removed from `ILoader` and `Loader`. Instead, after
calling `ILoader.resolve(...)`, call the `getEntryPoint()` method on the returned `IContainer`.

See
[Removing-IFluidRouter.md](https://github.com/microsoft/FluidFramework/blob/main/packages/common/core-interfaces/Removing-IFluidRouter.md)
for more details.

#### container-definitions: Fix ISnapshotTreeWithBlobContents and mark internal [9a451d4946](https://github.com/microsoft/FluidFramework/commits/9a451d4946b5c51a52e4d1ab5bf51e7b285b0d74)

`ISnapshotTreeWithBlobContents` is an internal type that should not be used externally. Additionally, the type didn't
match the usage, specifically in runtime-utils where an `any` cast was used to work around undefined blobContents. The
type has been updated to reflect that blobContents can be undefined.

#### container-loader: Removed requestResolvedObjectFromContainer [9a451d4946](https://github.com/microsoft/FluidFramework/commits/9a451d4946b5c51a52e4d1ab5bf51e7b285b0d74)

The helper function `requestResolvedObjectFromContainer` has been removed. Please remove all calls to it and instead use
the new `entryPoint` pattern. See
[Removing-IFluidRouter.md](https://github.com/microsoft/FluidFramework/blob/main/packages/common/core-interfaces/Removing-IFluidRouter.md)
for more details.

## 2.0.0-internal.7.4.0

Dependency updates only.

## 2.0.0-internal.7.3.0

Dependency updates only.

## 2.0.0-internal.7.2.0

Dependency updates only.

## 2.0.0-internal.7.1.0

### Minor Changes

#### Move `location-redirection-utils` APIs to `container-loader` ([#17554](https://github.com/microsoft/FluidFramework/issues/17554)) [17acf10a71](https://github.com/microsoft/FluidFramework/commits/17acf10a71e51e2490d1df57c89430c1be04c345)

Moves the 2 package exports of `location-redirection-utils` to the `container-loader` package.

Exports from `location-redirection-utils` are now deprecated, and the package itself will be removed in an upcoming release.

## 2.0.0-internal.7.0.0

### Major Changes

#### odsp-driver: Load container in readonly mode when driver throws DriverErrorType.outOfStorage [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

Handle DriverErrorType.outOfStorage error from driver and load the container in readonly mode. Currently there is no
handling and when the join session throws this error, the container will get closed. With this we use NoDeltaStream
object as connection and load the container in read mode, so that it loads properly. We also notify the that the
container is "readonly" through the event on delta manager so that apps can listen to this and show any UX etc. The app
can listen to the event like this:

```ts
container.deltaManager.on(
  "readonly",
  (
    readonly?: boolean,
    readonlyConnectionReason?: { text: string; error?: IErrorBase },
  ) => {
    // error?.errorType will be equal to DriverErrorType.outOfStorage in this case
    // App logic
  },
);
```

#### Dependencies on @fluidframework/protocol-definitions package updated to 3.0.0 [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

This included the following changes from the protocol-definitions release:

- Updating signal interfaces for some planned improvements. The intention is split the interface between signals
  submitted by clients to the server and the resulting signals sent from the server to clients.
  - A new optional type member is available on the ISignalMessage interface and a new ISentSignalMessage interface has
    been added, which will be the typing for signals sent from the client to the server. Both extend a new
    ISignalMessageBase interface that contains common members.
- The @fluidframework/common-definitions package dependency has been updated to version 1.0.0.

#### DEPRECATED: container-loader: Various request related APIs have been deprecated [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

Please remove all calls to the following functions and instead use the new `entryPoint` pattern:

- `requestFluidObject`
- `requestResolvedObjectFromContainer`
- `getDefaultObjectFromContainer`
- `getObjectWithIdFromContainer`
- `getObjectFromContainer`

See [Removing-IFluidRouter.md](https://github.com/microsoft/FluidFramework/blob/main/packages/common/core-interfaces/Removing-IFluidRouter.md) for more details.

#### container-definitions: IContainer's and IDataStore's IFluidRouter capabilities are deprecated [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

`IFluidRouter` and `request({ url: "/" })` on `IContainer` and `IDataStore` are deprecated and will be removed in a future major release. Please migrate all usage to the appropriate `getEntryPoint()` or `entryPoint` APIs.

See [Removing-IFluidRouter.md](https://github.com/microsoft/FluidFramework/blob/main/packages/common/core-interfaces/Removing-IFluidRouter.md) for more details.

#### routerlicious-driver: remove dead blob aggregation concepts and code [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

Dead concepts blob aggregation like `aggregateBlobsSmallerThanBytes` and `minBlobSize` have been removed.

#### Server upgrade: dependencies on Fluid server packages updated to 2.0.1 [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

Dependencies on the following Fluid server package have been updated to version 2.0.1:

- @fluidframework/gitresources: 2.0.1
- @fluidframework/server-kafka-orderer: 2.0.1
- @fluidframework/server-lambdas: 2.0.1
- @fluidframework/server-lambdas-driver: 2.0.1
- @fluidframework/server-local-server: 2.0.1
- @fluidframework/server-memory-orderer: 2.0.1
- @fluidframework/protocol-base: 2.0.1
- @fluidframework/server-routerlicious: 2.0.1
- @fluidframework/server-routerlicious-base: 2.0.1
- @fluidframework/server-services: 2.0.1
- @fluidframework/server-services-client: 2.0.1
- @fluidframework/server-services-core: 2.0.1
- @fluidframework/server-services-ordering-kafkanode: 2.0.1
- @fluidframework/server-services-ordering-rdkafka: 2.0.1
- @fluidframework/server-services-ordering-zookeeper: 2.0.1
- @fluidframework/server-services-shared: 2.0.1
- @fluidframework/server-services-telemetry: 2.0.1
- @fluidframework/server-services-utils: 2.0.1
- @fluidframework/server-test-utils: 2.0.1
- tinylicious: 2.0.1

#### test-utils: provideEntryPoint is required [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

The optional `provideEntryPoint` method has become required on a number of constructors. A value will need to be provided to the following classes:

- `BaseContainerRuntimeFactory`
- `RuntimeFactory`
- `ContainerRuntime` (constructor and `loadRuntime`)
- `FluidDataStoreRuntime`

See [testContainerRuntimeFactoryWithDefaultDataStore.ts](https://github.com/microsoft/FluidFramework/tree/main/packages/test/test-utils/src/testContainerRuntimeFactoryWithDefaultDataStore.ts) for an example implemtation of `provideEntryPoint` for ContainerRuntime.
See [pureDataObjectFactory.ts](https://github.com/microsoft/FluidFramework/tree/main/packages/framework/aqueduct/src/data-object-factories/pureDataObjectFactory.ts#L83) for an example implementation of `provideEntryPoint` for DataStoreRuntime.

Subsequently, various `entryPoint` and `getEntryPoint()` endpoints have become required. Please see [containerRuntime.ts](https://github.com/microsoft/FluidFramework/tree/main/packages/runtime/container-runtime/src/containerRuntime.ts) for example implementations of these APIs.

For more details, see [Removing-IFluidRouter.md](https://github.com/microsoft/FluidFramework/blob/main/packages/common/core-interfaces/Removing-IFluidRouter.md)

#### Minimum TypeScript version now 5.1.6 [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

The minimum supported TypeScript version for Fluid 2.0 clients is now 5.1.6.

#### container-loader: Containers will connect in read-mode by default [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

When a container is loaded, it will connect in read-mode unless it is loaded with a pending state containing stashed ops.

#### container-loader: Container caching in the Loader is removed [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

Container caching in the Loader has been removed. Do not to rely on caching and inform the FluidFramework team ASAP if you cannot do so.

## 2.0.0-internal.6.4.0

Dependency updates only.

## 2.0.0-internal.6.3.0

Dependency updates only.

## 2.0.0-internal.6.2.0

### Minor Changes

#### Temporarily restore id property on IContainerContext ([#16846](https://github.com/microsoft/FluidFramework/issues/16846)) [9825a692dd](https://github.com/microsoft/FluidFramework/commits/9825a692dd27eded214e3978a7fd6028b05e6fab)

The `id` property on `IContainerContext` has been temporarily restored to ease the transition to `2.0.0-internal.6.x`.
It will be removed again in `2.0.0-internal.7.0.0`.

The original deprecation announcement can be found [here](https://github.com/microsoft/FluidFramework/releases/tag/client_v2.0.0-internal.5.2.0).

#### Remove use of @fluidframework/common-definitions ([#16638](https://github.com/microsoft/FluidFramework/issues/16638)) [a8c81509c9](https://github.com/microsoft/FluidFramework/commits/a8c81509c9bf09cfb2092ebcf7265205f9eb6dbf)

The **@fluidframework/common-definitions** package is being deprecated, so the following interfaces and types are now
imported from the **@fluidframework/core-interfaces** package:

- interface IDisposable
- interface IErrorEvent
- interface IErrorEvent
- interface IEvent
- interface IEventProvider
- interface ILoggingError
- interface ITaggedTelemetryPropertyType
- interface ITelemetryBaseEvent
- interface ITelemetryBaseLogger
- interface ITelemetryErrorEvent
- interface ITelemetryGenericEvent
- interface ITelemetryLogger
- interface ITelemetryPerformanceEvent
- interface ITelemetryProperties
- type ExtendEventProvider
- type IEventThisPlaceHolder
- type IEventTransformer
- type ReplaceIEventThisPlaceHolder
- type ReplaceIEventThisPlaceHolder
- type TelemetryEventCategory
- type TelemetryEventPropertyType

## 2.0.0-internal.6.1.0

Dependency updates only.

## 2.0.0-internal.6.0.0

### Major Changes

#### Removed IContainerContext.existing [8abce8cdb4](https://github.com/microsoft/FluidFramework/commits/8abce8cdb4e2832fb6405fb44e393bef03d5648a)

The recommended means of checking for existing changed to the instantiateRuntime param in 2021, and the IContainerContext.existing member was formally deprecated in 2.0.0-internal.2.0.0. This member is now removed.

#### Remove closeAndGetPendingLocalState from IContainer [8abce8cdb4](https://github.com/microsoft/FluidFramework/commits/8abce8cdb4e2832fb6405fb44e393bef03d5648a)

This change removes the deprecated and experimental method closeAndGetPendingLocalState from IContainer. It continues to
exist on IContainerExperimental.

IContainerExperimental is an interface that is easily casted to, which enables partners to access experimental features for testing and evaluation.
Moving the experimental method off IContainer will reduce exposure and churn on that production interface as we iterate
on and finalize our experimental features.

Experimental features should not be used in production environments.

#### Loader container caching off by default [8abce8cdb4](https://github.com/microsoft/FluidFramework/commits/8abce8cdb4e2832fb6405fb44e393bef03d5648a)

Loader container caching will now be off by default and the ability to control it is deprecated. Loader caching is deprecated and will be removed in a future release, as well as all caching functionality of containers. Please try not to rely on caching and inform us if you cannot do so.

If you run into trouble with this behavior, please report it ASAP to the FluidFramework team and use the following options (available in this release only) to unblock you:

- set `ILoaderProps.options.cache` to `true` when constructing a `Loader` object (see the `ILoaderOptions` interface)
- set `[LoaderHeader.cache]` header to `true` when requesting a container

#### getPendingLocalState and closeAndGetPendingLocalState are now async [8abce8cdb4](https://github.com/microsoft/FluidFramework/commits/8abce8cdb4e2832fb6405fb44e393bef03d5648a)

getPendingLocalState and closeAndGetPendingLocalState are now async to allow uploading blobs to attach to a DDS (in closing scenario). There is a new parameter in those methods at the container/runtime layer "notifyImminentClosure" which is true only when closing and ensures uploading blobs fast resolve and get attached. Once we apply stashed ops to new container, blob will try to reupload and we will know where to place its references.

#### Upgraded typescript transpilation target to ES2020 [8abce8cdb4](https://github.com/microsoft/FluidFramework/commits/8abce8cdb4e2832fb6405fb44e393bef03d5648a)

Upgraded typescript transpilation target to ES2020. This is done in order to decrease the bundle sizes of Fluid Framework packages. This has provided size improvements across the board for ex. Loader, Driver, Runtime etc. Reduced bundle sizes helps to load lesser code in apps and hence also helps to improve the perf.If any app wants to target any older versions of browsers with which this target version is not compatible, then they can use packages like babel to transpile to a older target.

#### `Loader.resolve()` throws if `LoaderHeader.sequenceNumber` and `IContainerLoadMode.opsBeforeReturn` do not match [8abce8cdb4](https://github.com/microsoft/FluidFramework/commits/8abce8cdb4e2832fb6405fb44e393bef03d5648a)

Calling `Loader.resolve()` will now throw an error if `LoaderHeader.sequenceNumber` is defined but `IContainerLoadMode.opsBeforeReturn` is not set to "sequenceNumber". Vice versa, `Loader.resolve()` will also throw an error if `IContainerLoadMode.opsBeforeReturn` is set to "sequenceNumber" but `LoaderHeader.sequenceNumber` is not defined.

#### IDeltaManager members disposed and dispose() removed [8abce8cdb4](https://github.com/microsoft/FluidFramework/commits/8abce8cdb4e2832fb6405fb44e393bef03d5648a)

IDeltaManager members disposed and dispose() were deprecated in 2.0.0-internal.5.3.0 and have now been removed.

#### Request APIs deprecated on ILoader [8abce8cdb4](https://github.com/microsoft/FluidFramework/commits/8abce8cdb4e2832fb6405fb44e393bef03d5648a)

The `request` API (associated with the `IFluidRouter` interface) has been deprecated on `ILoader` and `Loader`.
Please migrate all usage to using the `IContainer.request(...)` method if using a dynamic request URL, or to the `IContainer.getEntryPoint()` method if trying to obtain the application-specified root object.

**Note:** The `IContainer.request(...)` method will be deprecated in an upcoming release, so do not rely on this method for a long-term solution (the APIs around `entryPoint` and `getEntryPoint()` will become required and available for usage in its place).

After calling `ILoader.resolve(...)`, call the `request(...)` method on the returned `IContainer` with a corresponding request URL. For converting a request URL from `Loader` to `Container`, use the `IUrlResolver` passed into the `Loader`'s constructor.
The following is an example of what this change may look like:

```
// OLD
const request: IRequest;
const urlResolver = new YourUrlResolver();
const loader = new Loader({ urlResolver, ... });

await loader.resolve(request);
const response = loader.request(request);
```

```
// NEW
const request: IRequest;
const urlResolver = new YourUrlResolver();
const loader = new Loader({ urlResolver, ... });

const container = await loader.resolve(request);
const resolvedUrl: IRequest = urlResolver.resolve(request);

// Parse the `resolvedUrl.url` property as necessary before passing to `container.request(...)`
// For an example, see the `Loader.resolveCore(...)` method
const parsedResolvedUrl = // implement parse logic here
const response = container.request(parsedResolvedUrl);
```

Status on removal of the request pattern is tracked in [Removing-IFluidRouter.md](https://github.com/microsoft/FluidFramework/blob/main/packages/common/core-interfaces/Removing-IFluidRouter.md)

## 2.0.0-internal.5.4.0

Dependency updates only.

## 2.0.0-internal.5.3.0

### Minor Changes

#### Move closeAndGetPendingLocalState to IContainerExperimental ([#16302](https://github.com/microsoft/FluidFramework/issues/16302)) [93151af787](https://github.com/microsoft/FluidFramework/commits/93151af787b76e547cf3460df47f81832131db8c)

This change deprecates the experimental method closeAndGetPendingLocalState on IContainer and moves it to IContainerExperimental.
IContainerExperimental is an interface that is easily casted to, which enables partners to access experimental features for testing and evaluation.
Moving the experimental method off IContainer will reduce exposure and churn on that production interface as we iterate on and finalize our experimental features.
Experimental features should not be used in production environments.

## 2.0.0-internal.5.2.0

### Minor Changes

#### IContainerContext members deprecated ([#16180](https://github.com/microsoft/FluidFramework/issues/16180)) [bf6a26cfe6](https://github.com/microsoft/FluidFramework/commits/bf6a26cfe6ac58386f2c9af260603a15b03ba84f)

IContainerContext members disposed, dispose(), serviceConfiguration, and id have been deprecated and will be removed in an upcoming release.

disposed - The disposed state on the IContainerContext is not meaningful to the runtime.

dispose() - The runtime is not permitted to dispose the IContainerContext, this results in an inconsistent system state.

serviceConfiguration - This property is redundant, and is unused by the runtime. The same information can be found via `deltaManager.serviceConfiguration` on this object if it is necessary.

id - The docId is already logged by the IContainerContext.taggedLogger for telemetry purposes, so this is generally unnecessary for telemetry. If the id is needed for other purposes it should be passed to the consumer explicitly.

## 2.0.0-internal.5.1.0

Dependency updates only.

## 2.0.0-internal.5.0.0

### Major Changes

#### IContainer.dispose is now required [96484ac6c2](https://github.com/microsoft/FluidFramework/commits/96484ac6c24fed60f79d717616cb9072ab476488)

`IContainer.dispose` is now a required method. This method should dispose any resources and switch the container to a
permanently disconnected state.

See the
[Closure](https://github.com/microsoft/FluidFramework/blob/main/packages/loader/container-loader/README.md#closure)
section of Loader README.md for more details.

#### Calling `IContainer.close(...)` will no longer dispose the container runtime, document service, or document storage service. [8b242fdc79](https://github.com/microsoft/FluidFramework/commits/8b242fdc796714cf1da9ad3f90d02efb122af0c2)

If the container is not expected to be used after the `close(...)` call, replace it instead with a
`IContainer.dispose(...)` call (this should be the most common case). Using `IContainer.dispose(...)` will no longer
switch the container to "readonly" mode and relevant code should instead listen to the Container's "disposed" event.

If you intend to pass your own critical error to the container, use `IContainer.close(...)`. Once you are done using the
container, call `IContainer.dispose(...)`.

See the [Closure](packages/loader/container-loader/README.md#Closure) section of Loader README.md for more details.

## 2.0.0-internal.4.4.0

Dependency updates only.

## 2.0.0-internal.4.1.0

### Minor Changes

#### Container-loader deprecations ([#14891](https://github.com/microsoft/FluidFramework/pull-requests/14891)) [961e96f3c9](https://github.com/microsoft/FluidFramework/commits/961e96f3c92d1dcf9575e56c703fe1779af5442d)

The following types in the @fluidframework/container-loader package are not used by, or necessary to use our public api, so will be removed from export in the next major release:

- IContainerLoadOptions
- IContainerConfig
- IPendingContainerState
- ISerializableBlobContents
