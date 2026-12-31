# @fluidframework/sea-tree

Use this package to host a SharedTree kernel directly on the Sea service without a Fluid container runtime.
It depends on SharedTree, the ID compressor, and the transport-neutral client contracts in [sea-driver](../sea-driver/README.md).
The supplied client must support `openDirectSession` and `loadDirectSnapshot`, as `SeaSessionDriverClient` does.

See the [client bundle size report](../../CLIENT_BUNDLE_SIZE_REPORT.md) for the JavaScript savings from direct hosting and the WebAssembly cost of each transport compared with Tinylicious and conventional Fluid clients.
The [native application proposal](../../NATIVE_APPLICATION_SUPPORT.md) explains how a future Rust client could collaborate with this TypeScript host without a JavaScript engine.

## Entry Point

All exports are `@internal`; there is no supported public API yet.

```typescript
import { DirectSharedTreeClient } from "@fluidframework/sea-tree/internal";
import type { SeaDriverClient } from "@fluidframework/sea-driver/internal";

export async function createTree(client: SeaDriverClient): Promise<DirectSharedTreeClient> {
	return DirectSharedTreeClient.create(client, new Uint8Array(), 64, 1024 * 1024, true);
}
```

Configure the returned `tree` with a SharedTree view and schema.
Use the returned `documentId` when opening a peer with `createDocument` set to `false`.
Opening an existing document loads its latest direct-host summary and replays the remaining operations before `create()` returns, so the caller can configure a view immediately.
`waitForIdle()` waits for the host's current local submissions to be acknowledged and applied; it does not wait for another client to catch up.
Dispose views when finished, then call `dispose()` to stop subscription processing and disconnect the client.

## Guarantees and Limits

The host submits SharedTree messages with their ID creation ranges and applies sequenced operations in bounded batches.
It uses Sea positions directly as SharedTree sequence numbers, without a Fluid projection or position-mapping tables.
Positions can be sparse and can start at zero.
Each position and reference must convert losslessly to a JavaScript safe integer (at most `Number.MAX_SAFE_INTEGER`, or 2^53 - 1); larger values cause an assertion failure rather than rounding.
An absent reference uses -1, which precedes every Sea position.
Subscription and submission failures trigger automatic reconnect with bounded retry frequency.
`connectionState`, `pendingOperationCount`, and `lastError` expose progress and failures.
Use `onStatusChange()` to observe changes without polling.
Background failures from an earlier connection do not overwrite the current status after disconnect, reconnect, or disposal.
Failures in the current connection are still reported.

This is not a Fluid driver or container implementation.
The host retains the existing tree and application views during reconnect.
With `SeaSessionDriverClient`, it reads only events after its last applied cursor and keeps that reader for live delivery.
It does not reload a summary or replay edits already incorporated into the tree.
It announces author membership, waits for terminal history to establish the old accepted prefix, applies accepted edits exactly once, and asks SharedTree to re-encode only the unaccepted suffix.
The host retains only the author of the current pending prefix and whether it has left, not the history of local or peer memberships.
ID-compressor ranges are reset only after that terminal proof.
Call `disconnect()` to pause transport explicitly and `reconnect()` to resume.
Automatic recovery requires a client that supports authoritative membership, such as `SeaSessionDriverClient`.
Invalid canonical history or a failed kernel transformation stops the host in the `error` state rather than retrying it.

Pending edits are held only in memory.
Closing or reloading a tab before its edits synchronize loses those edits; this is not offline stashing or crash recovery.

The direct host checks progress on delivery. It reports applied remote edits on the author stream after one second since the last declaration, or after 100 ms when at least 64 remote edits have accumulated.
Local edits carry their reference instead. Reports wait for outstanding edits to be acknowledged, coalesce during backpressure and require no idle timer.
Reports do not append events. They allow the next committed event to advance the collaboration window even when some users only observe.

The nominated client publishes a SharedTree summary after 100 applied application operations or five seconds without new application operations.
The optional sixth argument to `create()` configures `summaryMaxOperations`, `summaryIdleMs`, and `shouldEncodeIncrementally`.
Only acknowledged state is summarized; local pending edits defer publication.
Unchanged state is not repeatedly summarized, and failed publication is reported and retried after the idle interval.
Snapshots include finalized ID-compressor state and the last applied Sea position, and publication uses the current nomination fence and expected parent.
`summaryCount`, `lastSummarySequenceNumber`, and `loadedFromSummary` expose snapshot activity.
`summarize()` requests publication immediately when eligible.
Set `shouldEncodeIncrementally` to `incrementalEncodingPolicyForAllowedTypes(configuration)` from `@fluidframework/tree/alpha` to use your schema's `incrementalSummaryHint` annotations.
The host uses the optimized forest and compressed incremental encoding with minimum collaboration version 2.74.
Without a supplied policy, forest fields are not split into reusable chunks.
The first summary establishes a full baseline; subsequent summaries reuse unchanged schema blobs and selected forest chunks.
The storage adapter resolves handles against the last summary this kernel loaded or successfully published.
It preserves existing directory identities without reading or uploading the referenced subtree.
Each published root still describes a complete snapshot, not a delta chain.
Failed or ambiguous publication does not advance this baseline, and observing another client's snapshot does not establish one.
The publication parent and nomination fence remain independent of the handle-resolution baseline.
Loading reads only the snapshot's suffix; reconnect reads only after the last applied position.
Both reuse the opening snapshot/replay/live stream instead of making separate snapshot and history requests.
The opening returns reconstructed entries directly, without a second summary request.
The host uses `fetchBlobs`, when available, to load all unique summary blobs before invoking SharedTree's loader.
The load retains these results independently of the driver's bounded cache, so cache eviction cannot cause another read during kernel loading.
Application blob payloads remain lazy unless `blobLoading: "eager"` is selected.
Clients without bulk-read support retain on-demand loading with deduplicated reads.
SharedTree's bounded chunk-reading schedule then consumes local results rather than imposing network request waves.
The host sets the driver's opening hint to match `blobLoading`, with up to 4,096 extra objects by default.
An explicit driver `maxExtraItems` overrides that budget; zero disables speculative descendants.
The editor opts into eager loading; recursive prefetch is not required for correctness.
Lazy opening selects the first child blob (directory names) while eager opening selects all child blobs.
The host's storage adapter batches missing nodes and names separately during recovery.
Direct snapshot metadata uses version 4.
Version 2 and 3 SharedTree summaries in the current Sea format remain readable; their next summary establishes a new full baseline in the new storage layout.
Old Sea archives using named service directories are incompatible.
Version 4 loads restore chunk tracking and can reuse chunks immediately.
Version 1 snapshots containing dense Fluid sequence numbers are rejected, not migrated; create a fresh document when using that older format.
Old direct hosts cannot load version 4 snapshots or resolve application blob handles; update all clients before collaborating with the new host.

## Blob Handles

`host.createBlob(bytes)` copies the supplied bytes and immediately returns an `ILocalFluidHandle<ArrayBuffer>`.
Store it in a SharedTree field that permits `SchemaFactory.handle`.
Upload starts in a microtask, so callers can observe `payloadState: "pending"` and subscribe to `payloadShared` or `payloadShareFailed`.
Upload failures set `payloadShareError` and the host's `lastError`.
Call `sharePayload()` to retry after a failure.
Operations that reference a pending handle wait for its upload before submission; reconnect retries referenced uploads through pending-edit recovery.
`waitForIdle()` waits for referenced uploads through those operations, not for unused background uploads.

Every read returns an independent buffer.
Locally created bytes and successfully read payloads stay usable through that handle while offline or after host disposal.
Uncached reads require a connected host.
Pending uploads, local bytes, and unsynchronized edits are not persisted across tab closure.
To copy a blob to another document, read it and pass the bytes to the other host's `createBlob()`.
Foreign-document handles and non-blob Fluid-object handles are rejected.

The default `blobLoading: "lazy"` first discovers directories, then bulk-loads summary data only.
`blobLoading: "eager"` also prefetches and retains application blob payloads before opening completes.
Both policies work independently of the driver's bounded content cache.

Events keep the handle-to-digest mapping in the payload and retain the referenced blobs in one raw Sea node.
Events with no attachments need no node, and neither case requires a names blob.
Each summary blob is stored in a logical directory with `.content` and, when needed, a `.handles` directory of native Sea blob references.
Fluid's serializer detects the references while producing the summary.
Incremental reuse retains the whole directory, including edges required by unchanged chunks or retained edit history.
Uploaded but unreferenced blobs do not become snapshot edges.
Application events also carry native blob-tree edges and a handle-to-digest table.
This describes reachability; it does not add a service garbage collector or promise immediate deletion of unreachable uploads.

The [neutral package](../sea-typescript/README.md) supplies concrete sessions for the package-owned collaboration test.
The [integration harness](../../tests/sea-integration-tests/README.md) supplies browser comparison benchmarks.

## Development

From the repository root:

```bash
pnpm --dir rust-service/packages/sea-tree run build
pnpm --dir rust-service/packages/sea-tree test
```

The build checks TypeScript, API reports, formatting, lint, and exports.
Mocha tests collaboration, summary scheduling and suffix-only loading, sparse positions, numeric limits, incompatible formats, offline edits, lost acknowledgments, and failed transport cleanup through the package entrypoint.
To build and test in one step, run `pnpm exec fluid-build rust-service/packages/sea-tree --task test:mocha:esm` from the repository root.
The harness retains the direct SharedTree benchmarks and includes this package test in its aggregate command.
