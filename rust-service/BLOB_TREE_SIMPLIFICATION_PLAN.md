# Ordered blob trees in Sea

**Status:** Implemented through `a5ad73e4be9`. This document records the implementation plan and [acceptance results](#acceptance-results).
This is a breaking change to the Snapshotted Event Archive (Sea).
Deploy matching clients and servers with fresh storage. No archive migration is included.

## Goal

Sea needs to know which content an event or snapshot keeps reachable.
It does not need to know what applications call the edges between objects.
Replace named directories with ordered sequences of typed child references.
Keep names in the Fluid driver, where they can use the same compression and encryption as other application data.
The service still sees tree structure, child order, identities, and stored sizes.

Success means simpler Sea storage and protocol code without losing existing handle reuse or requiring a network round trip per directory to load a snapshot.
Do not add a path query language, combine leaves and nodes into a new payload type, or change how backends lay out files.
The [file backend](crates/sea-file/src/storage.rs) already derives paths from content identities.

Preserve the distinction between reusing an existing reference and rebuilding equivalent content.
Direct publication already reuses subtree handles. Flattened Fluid publication expands tree handles and can continue to rebuild those directories.
Decorators need not produce identical stored bytes for equivalent inputs.
In particular, freshly encrypted names can change the identity of every rebuilt ancestor and increase storage use.
This is an accepted limitation, not a release blocker for ordered trees.
The [optional subtree reuse plan](SUBTREE_REUSE_PLAN.md) addresses the driver separately.
Changing [encryption or cross-summary deduplication](crates/sea-encryption/README.md#content-identity-and-deduplication) is out of scope.

## Sea content contract

- Keep `BlobId` for a binary leaf and `BlobTreeId` for a typed reference to either a leaf or a node.
  Replace `BlobDirectory` and `BlobDirectoryId` with `BlobTreeNode` and `BlobTreeNodeId`.
- A node is an immutable sequence of `BlobTreeId` values.
  Indices start at zero and are implicit.
  Empty nodes and repeated references are valid.
  Preserve order and multiplicity even when a read returns each distinct item only once.
- Encode a node as a big-endian `u32` child count followed by one byte for the kind and 32 bytes for the stored identity of each child.
  Keep tags `0` for a leaf and `1` for a node.
  The canonical size is `4 + 33 * child_count` bytes.
  Use checked arithmetic and validate the extent and applicable limits before allocating from an untrusted count.
  Reject unknown tags, truncated records, and trailing bytes.
- Give nodes a new identity domain in the [content codec](crates/sea-core/src/blob.rs).
  Hash the canonical bytes in sequence order.
  Keep leaf identity unchanged.
  Never sort or deduplicate the stored sequence.
- Preserve the existing publication guarantee: all referenced content must be available before accepting a dependent event or snapshot.
  Check every edge for reachability, including edges to application metadata, without inspecting leaf payloads.

**Compatibility:** Change the wire version and persistent format identifiers together.
Also increment the [loading hint payload version](crates/sea-webtransport/src/protocol.rs) from 1 to 2.
Decode the prefix only for version 2. Treat version 1 like other unsupported hints (prefetch disabled), not as a numeric prefix.
An old `true` byte would otherwise decode as `1`, changing all-leaf prefetch to first-position prefetch.
Reject incompatible peers and old archives explicitly before interpreting their content or modifying them.
A new hash domain alone cannot distinguish formats at open time, and an empty old directory and an empty new node have identical encoded bytes.
Use fresh storage for the new service. Do not silently reset, migrate, or dual-read old data.

## Prefetch contract

Replace `include_descendant_blobs` in [BlobTreeHint](crates/sea-core/src/blob_tree.rs) with `blob_child_prefix: u32` (`blobChildPrefix` in TypeScript).
Keep `max_extra_items` independent.
At **each** visited node, consider every node child and each leaf whose index is less than the prefix.
Count positions among all children, not just leaves.

| Prefix | Eligible descendants, subject to existing limits |
| --- | --- |
| `0` (Sea default) | Nodes only |
| `1` | Nodes and leaves at index zero |
| `n` | Nodes and leaves in the first `n` child positions |
| `u32::MAX` | All nodes and leaves |

For example, with `[node A, blob B, node C]` and prefix `1`, visit A and C but skip B.
Apply the same rule inside A and C.
Index zero has no special meaning to Sea.

Keep the [sequencer's breadth-first traversal](crates/sea-sequencer/src/blob_tree.rs), explicit-root priority, and item, byte, and work limits.
Charge work for each inspected edge, including skipped and repeated edges.
Apply eligibility before deduplication so a skipped occurrence cannot suppress a later eligible occurrence.
Explicit roots do not depend on the prefix. A completed response still need not contain every requested item or descendant.

## Fluid driver contract

Keep version tags, path encoding, and operation-local prefetch handling inside the Fluid driver.
They require no further Sea API, binding, storage, or protocol changes beyond the ordered nodes and prefix hint above.

### Named directories

Expose raw node reads and writes on [SeaDriverClient](packages/sea-driver/src/wasmClient.ts) instead of passing named Sea entries across that interface.
For a targeted read, return the child references **and** the requested child content if the response included it.
Match that content by typed identity, not response position.
Pass it directly to the consumer rather than requiring a second lookup through the shared cache.
Use one Fluid codec for both the [flattened summary builder](packages/sea-driver/src/sessionClient.ts) and the [direct incremental summary builder](packages/sea-driver/src/storage.ts).
Each builder creates one writer per summary and passes it through all recursive writes.
The writer owns the map from encoded names lists to pending or completed uploads.
Discard the map when the summary succeeds or fails.

For `n` named children, write a node with `n + 1` children:

```text
0  blob containing the UTF-8 JSON array ["attributes","channels","metadata"]
1  blob for attributes
2  node for channels
3  blob for metadata
```

Sort name and child pairs by JavaScript UTF-16 code unit order, without locale comparison or normalization.
Encode the sorted names with `JSON.stringify` and UTF-8.
Name `i` identifies child `i + 1`.
An empty Fluid directory contains one blob with `[]`; a zero-child Sea node is not a valid Fluid directory.
The codec and direct tree writer preserve empty directories.
The existing flattened summary API represents only paths to blobs, so it still omits empty directories.
Do not add placeholder entries or change that API to preserve them.

Use the same segment check on both write paths, handle resolution, and directory decoding.
Reject empty segments, `.` and `..`, and segments containing `/` or NUL.
Reject unpaired UTF-16 surrogates before encoding paths and after parsing names, including escaped JSON strings.
Otherwise UTF-8 encoding can silently replace a name with one containing `U+FFFD`.
Decode flattened paths as strict UTF-8 with `ignoreBOM: true` so a leading `U+FEFF` remains part of the first segment.
Apply this to path decoders, not unrelated payload decoders.
Reject a missing or non-blob names child, invalid UTF-8 or JSON, a non-array, non-string entries, a count mismatch, invalid segments, duplicates, or names out of order.
Accept equivalent JSON whitespace and escaping.
Treat names as data throughout snapshot and full-summary reconstruction.
Use dictionaries without inherited keys for every level, including the root, so names such as `constructor` and `__proto__` work like any other name.
Do not expose metadata as summary entries or require Sea to validate Fluid data.

### Snapshot roots

| Mode | Published root |
| --- | --- |
| Fluid with projection metadata | Two-child node `[projection blob, summary root node]` |
| Direct mode without projection metadata | Summary root node itself |

Return snapshot metadata and `publishedRoot` without fetching content.
Keep the [latency probe](packages/sea-driver/src/delta.ts) on this metadata-only path.
Resolve `summaryRoot` on demand at the [session client](packages/sea-driver/src/sessionClient.ts) boundary.
Use the same resolver for opening, latest, and historical snapshots.
In direct mode the roots coincide. In projected mode validate the wrapper's arity and child kinds before using either child.
Keep the snapshot version ID unchanged.
For projected snapshots, `getVersions` returns the published root in `IVersion.treeId` with an explicit driver-only tag, such as `w:<hex>`.
Direct versions and raw summary digests remain untagged.
In `getSnapshotTree`, validate the tag and digest, then resolve a tagged wrapper as part of reading the summary.
Reject malformed tagged identifiers. Use `summaryRoot` for parent summary reads and handle resolution.
`fetchSummary` accepts only a summary root. Never infer a wrapper from an arbitrary digest or child count.
In [downloadSummary](packages/sea-driver/src/storage.ts), resolve a snapshot handle through the same resolver before calling `fetchSummary`.
Preserve the raw summary digest path when no snapshot matches. Do not reinterpret a failed wrapper read as a raw digest.
Remove insertion, collision checks, and filtering for `.sea-fluid-projection` in the [session client](packages/sea-driver/src/sessionClient.ts).
Changing only the projection must not require reading or rebuilding the summary root.

### Event attachments

In [direct SharedTree submission](packages/sea-tree/src/directSharedTree.ts), keep the handle-to-digest mapping in the event payload.
Upload one raw Sea node containing only the attachment references for reachability, bypassing the named summary writer.
Omit the node when there are no attachments.
This avoids a redundant names upload before submitting the event.

### Summary upload and recovery

- In [direct incremental publication](packages/sea-driver/src/storage.ts), resolve handles against the base summary and reuse referenced subtree identities without re-encoding descendants.
  Collect names lists while preparing rebuilt directories and schedule them alongside application leaves under the same concurrency limit.
- In flattened Fluid publication, keep the existing path-to-blob handoff after application leaf uploads.
  Collect names lists from the assembled paths and upload them with bounded concurrency before publishing nodes.
  Do not require this path to overlap names uploads with the earlier leaf phase.
- In both builders, share one upload per distinct encoded names list within a summary, including concurrent uploads.
  Publish a node only after all its child uploads have succeeded.
  Use the returned stored identity. Do not assume that equal plaintext yields equal encrypted identities.
  Do not add a persistent names cache or fetch previous metadata solely to avoid an upload.
- Select hints per request as described below.
  Treat names and projection blobs as ordinary content for all budgets.
  Do not increase existing limits to compensate for extra objects.
- During opening and full summary reconstruction, consume useful prefetched nodes and names directly from the response, including descendants not explicitly requested.
  Discover child nodes from typed references without waiting for names.
  Track results by typed identity for the current load so eviction from the shared cache cannot force a repeat traversal.
  Process responses incrementally, retain only needed reconstruction state, and release it on completion, failure, cancellation, or session replacement.
  Do not create an unbounded second payload cache or retain unrelated leaves.
  Collect missing metadata identities across directories and fetch them in bounded batches through the existing `readContents` path.
  Retain requested results independently of cache eviction, retry omitted roots, and propagate read failures.
  Resolve paths once the corresponding names are available.
  For individual handle lookups, read only the required path and share reads of common ancestors.
- Preserve the [SharedTree snapshot representation](packages/sea-tree/src/snapshotBlobs.ts) above the driver, including logical handle paths and lazy attachment reads.

### Direct opening load

Make `loadDirectSnapshot` return the reconstructed summary entries with the snapshot metadata.
The [direct SharedTree loader](packages/sea-tree/src/directSharedTree.ts) uses those entries instead of issuing a separate `fetchSummary` call.
The opening operation owns the reconstruction state from the first prefetched item until reconstruction finishes, not just until the content stream ends.
Feed the opening stream into that state as items arrive, independently of live event delivery.
Keep only the opening metadata needed for subsequent session coordination in the session's memoized opening result.
Do not retain the entries there or rebuild the summary for callers that only need the event stream.

### Request-specific prefetch

Pass the hint into the content read instead of applying the session's loading hint to every request.
Group queued reads by session and effective hint before combining requests or sharing pending results.
The extra-item budget applies to the entire request, not to each root.
Keep targeted reads that need one extra item per distinct root separate, even when their hints match.
The Fluid loading policy selects the prefix for a full load, overriding any caller-supplied prefix when lazy or eager mode is selected.
The [standard projected Fluid client factory](packages/sea-driver/src/serviceClient.ts) selects lazy loading by default, with prefix `1` and the same default budget of 4096 extra items as direct loading.
Apply this policy to summary reconstruction, not metadata probes or targeted wrapper reads.
Preserve the caller's `maxExtraItems` budget, including zero.
Without a selected policy, retain the caller's hint and Sea defaults.
Keep explicit prefetch disablement effective for all reads.

| Request | `blobChildPrefix` | `maxExtraItems` |
| --- | --- | --- |
| Lazy snapshot load | `1` | Configured budget |
| Eager snapshot load | `u32::MAX` | Configured budget |
| Single handle path segment or wrapper for projection restoration | `1` | At most `1`, within the configured budget |
| Wrapper followed by a summary tree read | `0` | At most `1`, within the configured budget |
| Wrapper for summary root identity only | `0` | `0` |
| Explicit batch of missing metadata blobs | `0` | `0` |

For a valid directory or wrapper, the first child is the metadata blob.
With one extra item, breadth-first traversal can return it alongside the node without fetching sibling subtrees, even in eager mode.
Consume that result directly even when the cache is disabled.
If the response omits the blob, request it explicitly before resolving the next segment or restoring projection state.

Do not fetch the projection checkpoint merely to resolve a version or read a summary.
With prefix `0` and one extra item, traversal skips the projection blob and can return the summary root node.
Pass that node directly to summary reconstruction if present; otherwise fetch it by identity.
For an identity-only lookup, the wrapper itself suffices.
When one operation resolves and reads a summary, keep the prefetched root within that operation.
`getVersions` needs only snapshot metadata, not even an identity-only wrapper read.
The tagged identity lets a later `getSnapshotTree(version)` combine the wrapper and root read without relying on cache retention between calls.

## Implementation sequence

These are dependency steps, not separate releases. Update dependent callers with each contract change.
Do not introduce a temporary compatibility API to make intermediate builds pass.

1. **Capture the baseline.** Record the comparison revision, build settings, workloads, and results below before changing formats.
   Retain small old-format fixtures for rejection tests, including an archive without any named entries.
2. **Change the core and storage.** Replace the codec, types, storage traits, and [conformance laws](crates/sea-conformance/).
   Update content-addressed, memory, buffered and durable file, and remote storage, including PostgreSQL and Azure.
   Replace name-based resource charges with checked accounting for references and actual retained buffers.
   Verify recovery and format rejection before moving to network testing.
3. **Carry the contract through sessions and clients.** Update traversal, decorators, [protocol framing](crates/sea-webtransport/src/protocol.rs), server dispatch, both transports, [WebAssembly bindings](crates/sea-wasm/src/bindings.rs), and the [TypeScript client](packages/sea-typescript/src/).
   Cover both opening loads and explicit tree reads.
   Regenerate bindings through the normal build and update benchmark producers and fixtures.
4. **Move naming into Fluid.** Implement the shared codec, summary-scoped writer, positional wrapper, request-specific hints, batched fallback, and incremental path resolution.
   Update driver interfaces, direct SharedTree consumers, test doubles, and the [driver loading examples](packages/sea-driver/README.md) together.
   Regenerate affected TypeScript API reports through `build:api-reports` and verify the driver no longer depends on named Sea entries.
5. **Validate and document.** Run the affected checks in [Development](DEVELOPMENT.md).
   Update [Sea architecture](SEA_ARCHITECTURE.md), package guides, examples, and format documentation.
   Remove obsolete directory-name validation, error variants, reserved names, and boolean hints from Sea.
   Report remaining uses of named directories by layer and explain any exceptions.

## Acceptance evidence

| Boundary | Required evidence |
| --- | --- |
| Codec and storage | Exact bytes and identities for empty, mixed, reordered, and repeated children; malformed count and tag rejection; missing-child publication failure; restart and old-format rejection without mutation. |
| Sessions and wire | Matching native and browser results for prefixes `0`, `1`, `2`, and maximum; mixed positions, nested nodes, skipped then eligible references, explicit roots, budget truncation, and incompatible peers. Verify version 2 hint round trips, malformed payload rejection, and disabled prefetch for version 1 and unknown versions. |
| Fluid | Verify empty-directory round trips through the codec and direct writer, and unchanged omission in flattened summaries. Round-trip quotes, backslashes, Unicode ordering, and the former reserved name. Reject malformed layouts and invalid segments on both write paths and read. Accept equivalent JSON. Verify both snapshot modes, latest and historical reads, and projection-only changes. |
| Name collisions | In both builders distinguish `x` from `\uFEFFx` at the start of a path. Preserve `U+FFFD` and valid surrogate pairs. Reject lone high and low surrogates instead of mapping them to existing names. |
| Dictionary keys | Round-trip `constructor/x`, `__proto__/x`, and `toString` through both `getSnapshotTree` and `downloadSummary`. Verify each name is an own entry at its intended level. |
| Event attachments | Verify attachment reachability and handle resolution after replay. Require no names upload, no node for an empty attachment list, and no additional pre-submit round trips relative to the baseline. |
| Targeted reads | With one extra item available, sufficient response space, and an empty or disabled cache, require one request per uncached path segment or projection restoration and no sibling subtree fetches. Exercise concurrent reads with equal and different hints. Verify explicit fallback when metadata is omitted or prefetch is disabled. |
| Wrapper reads | Count requests on the projected `getVersions` then `getSnapshotTree(version)` path with caching disabled. Require no content reads for probes or version listing. With sufficient budget, fetch wrapper and summary root node together once without downloading the projection. Verify untagged summary digests and reject malformed tags. |
| Summary downloads | Exercise `downloadSummary` with projected snapshot handles, direct snapshots, and raw summary digests. Verify malformed wrappers fail without a fallback read. |
| Projected defaults | Load a deep summary through the standard factory. Verify bounded lazy prefetch avoids one request per level when the response fits, and that an explicit zero budget disables extras without changing the result. |
| Incremental upload | In direct mode verify unchanged subtree IDs and no descendant uploads for reused handles. In flattened mode verify equivalent summary contents after handle expansion. In both modes count names uploads for repeated lists, including concurrent publication, and require no extra base reads solely for deduplication. |
| Loading | Exercise disabled, partial, and complete prefetch with zero and small caches. In a wide fixture that fits one batch, verify one request for all missing names, not one per directory. Verify lazy attachments stay lazy. |
| Prefetch retention | With caching disabled, load a deep chain that fits in one response and require no per-level refetch. With default caching, load a wide tree whose nodes alone fit the object limit but whose nodes plus distinct names blobs exceed it. Keep the full fixture within the prefetch budget. Verify no repeat reads of prefetched nodes or names, record peak memory, and check cleanup on cancellation. |
| Direct opening | Exercise both retention fixtures through the direct SharedTree loader, including a stream that finishes before reconstruction. Verify no second summary fetch, no retained entries after handoff, and continued event delivery with and without a snapshot. |
| Composition | Exercise publication, reload, and recovery with compression through the Fluid driver. In [Rust session composition tests](crates/sea-integration-tests/tests/session_composition.rs), use Fluid-shaped names and projection blobs with encryption alone and with compression. Verify metadata round trips and reuse of stored references, not equality after re-encryption. No TypeScript encryption support is required. |

Use the [snapshot integration harness](tests/sea-integration-tests/README.md) and the [streaming measurements](BLOB_STREAMING_PLAN.md) as the comparison method.
Run matched baseline and candidate publications and loads with fresh equivalent documents on durable file storage, both transports, lazy and eager policies, 1 MiB and 10 MiB SharedTree snapshots, and zero and 100 ms added round-trip time.
Time full and incremental publication separately, from the start of summary upload through publication acknowledgment.
Include a workload with many rebuilt directories and distinct names lists to expose serialized metadata uploads.
Verify loaded content on every run.
Use at least five paired runs per configuration and investigate median publication or tree-ready latency regressions above 15% before acceptance.
Do not infer tail latency from these samples.

Report node bytes **and** total stored and transferred bytes including names, object counts, upload and fetch requests, incremental summary reuse, and load latency.
Compare production code size and allocation costs separately for Sea and the driver.
Distinguish measured savings from the fixed-width size calculation.
Record unavailable backend checks and unresolved regressions explicitly.

## Acceptance results

Compared `528ee8bb491` with `a5ad73e4be9` using the durable file backend and direct SharedTree in Chromium.
The matrix covered WebTransport and WebSocket, lazy and eager loading, 1 and 10 MiB summaries, a separate 128 KiB attachment, and zero and 100 ms added round-trip time.
Each configuration had five matched runs per revision.
The final campaign used preserved baseline measurements with warm operating system caches.
Runs were not interleaved across revisions, so changes in host conditions can affect the comparison.
Publication timing covered upload through acknowledgment, excluding summary construction.
The additional 1 MiB stress case rebuilt 128 extra directories with 64 distinct intermediate names lists.

| Measurement | Matched pairs | Change in configuration medians |
| --- | ---: | ---: |
| Tree-ready latency | 80 | -13.42% to +5.46% |
| Full and incremental publication latency, including stress | 240 | -65.65% to +8.10% |
| Load traffic, both directions including protocol overhead | 80 | +0.11% to +0.37% |

All measured loads and publication checks passed. No latency median crossed the 15% investigation threshold.
The largest slowdown was full publication in the zero-delay WebTransport eager stress case (760 to 822 ms).
Full publication without stress at 100 ms improved by 47% to 63%.
The slowest relative load was eager 10 MiB WebTransport at 100 ms (median 1,835 to 1,935 ms).
One 6,014 ms sample showed slower stream delivery for an unknown reason and was retained.
The 10 MiB lazy WebSocket load at 100 ms remained slow (about 24 seconds on both revisions).
These samples do not establish tail latency or throughput.

The neutral codec became simpler, but the Fluid layout did not save space in this workload.
For 4,096 references with eight-byte names in the baseline, an isolated Rust allocator probe measured 184,324 versus 135,172 encoded bytes and 4,777 versus one allocation during decoding.
This comparison excludes driver metadata.
Many actual summary nodes are small enough that an extra 33-byte reference costs more than the inline names it replaces.

| Durable load fixture | Directory to node bytes | Separate names bytes | Content object count | Total stored content bytes, including file envelopes |
| --- | ---: | ---: | ---: | ---: |
| 1 MiB | 5,566 to 6,846 | 440 | 117 to 128 | 1,200,963 to 1,203,046 |
| 10 MiB | 45,242 to 56,670 | 2,100 | 981 to 992 | 10,794,403 to 10,808,294 |

All names arrived during opening. Both revisions issued two explicit tree requests in lazy loads (one batch and one attachment read) and none in eager loads.
Normal full publication kept 81 or 657 node uploads and added ten names uploads to 42 or 330 application blob uploads.
Normal incremental publication retained all 32 or 320 referenced subtree identities.
It kept 17 node uploads, increased blob uploads from 10 to 20, and used four targeted tree requests instead of one broad request.
These are driver calls, not counts of network frames or internal WebAssembly reads.

The initial driver implementation at `7ce79e4413c` allocated more JavaScript heap memory during reconstruction than the baseline.
We compared hex, Base64, BigInt, and binary string keys on the same graphs.
The driver now maps each byte of a 32-byte digest to one code unit for internal lookups, without changing serialized identifiers.
Explicit arguments to `String.fromCharCode` avoided the temporary allocations measured with argument spread.

| Lazy reconstruction | Baseline | Before key optimization | Final |
| --- | ---: | ---: | ---: |
| Estimated JavaScript allocation, 1 MiB fixture | 1.32 MB | 1.89 MB | 0.32 MB |
| Estimated JavaScript allocation, 10 MiB fixture | 10.41 MB | 14.81 MB | 2.21 MB |
| Chromium reconstruction time, 10 MiB fixture | 10.90 ms | 14.53 ms | 3.63 ms |

These are medians of six trials replaying decoded opening content from the measured archives, with every reconstructed path and digest verified.
Node.js V8 heap sampling included collected objects. It measures allocation volume, not peak memory or external buffer storage.
Timing ran separately without profiling. The replay excludes transport, WebAssembly, payload downloads, and application deserialization.

Approximate implementation source counts fell by 127 lines across Sea and grew by 388 across the Fluid driver and direct SharedTree packages.
These physical line counts include comments but exclude generated sources, dedicated tests, benchmarks, conformance, and trailing Rust test modules.
The benefit is a smaller neutral contract and fewer codec allocations, not less code overall.

The extended integration suite passed, including browser transports. Live Azure and PostgreSQL checks were not run.
During publication measurements, nine shutdowns per revision cancelled a connection after the grace period.
All 240 durable restarts and reloads verified the latest state.
Both revisions still read event history to resolve positions during WebAssembly publication.
The optional [subtree reuse work](SUBTREE_REUSE_PLAN.md) remains separate.
