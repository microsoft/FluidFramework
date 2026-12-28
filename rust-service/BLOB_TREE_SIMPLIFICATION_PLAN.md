# Ordered blob trees in Sea

**Status:** Design agreed; implementation pending.
This plan describes a breaking change to the Snapshotted Event Archive (Sea).
It does not describe the current format.

## Goal

Sea needs to know which content an event or snapshot keeps reachable.
It does not need to know what applications call the edges between objects.
Replace named directories with ordered sequences of typed child references.
Keep names in the Fluid driver, where they can use the same compression and encryption as other application data.
The service still sees tree structure, child order, identities, and stored sizes.

Success means simpler Sea storage and protocol code without losing incremental summary reuse or requiring a network round trip per directory to load a snapshot.
Do not add a path query language, combine leaves and nodes into a new payload type, or change how backends lay out files.
The [file backend](crates/sea-file/src/storage.rs) already derives paths from content identities.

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

### Named directories

Use one driver codec for flattened summaries and direct incremental summaries.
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

Check Fluid path segments in the driver on write and read.
Reject a missing or non-blob names child, invalid UTF-8 or JSON, a non-array, non-string entries, a count mismatch, invalid segments, duplicates, or names out of order.
Accept equivalent JSON whitespace and escaping.
Do not expose metadata as summary entries or require Sea to validate Fluid data.

### Snapshot roots

| Mode | Published root |
| --- | --- |
| Fluid with projection metadata | Two-child node `[projection blob, summary root node]` |
| Direct mode without projection metadata | Summary root node itself |

Use the session mode, not a guess based on child count, to select the layout.
Validate the wrapper's arity and child kinds before restoring projection state.
Keep the published snapshot identity distinct from the summary root used for path resolution.
Remove insertion, collision checks, and filtering for `.sea-fluid-projection` in the [session client](packages/sea-driver/src/sessionClient.ts).
Changing only the projection must not require reading or rebuilding the summary root.

### Upload and recovery

- In [incremental summary publication](packages/sea-driver/src/storage.ts), resolve handles against the base summary and reuse referenced subtree identities without re-encoding descendants.
  For rebuilt directories, share one upload per distinct encoded names list within a summary, including concurrent uploads.
  Use the returned stored identity. Do not assume that equal plaintext yields equal encrypted identities.
  Do not add a persistent names cache or fetch previous metadata solely to avoid an upload.
- Request prefix `1` for lazy Fluid loads and `u32::MAX` for eager loads when prefetch is enabled.
  Treat names and projection blobs as ordinary content for all budgets.
  Do not increase existing limits to compensate for extra objects.
- During full summary reconstruction, discover child nodes from typed references without waiting for names.
  Collect missing metadata identities across directories and fetch them in bounded batches through the existing `readContents` path.
  Retain requested results independently of cache eviction, retry omitted roots, and propagate read failures.
  Resolve paths once the corresponding names are available.
  For individual handle lookups, read only the required path and share reads of common ancestors.
- Preserve the [SharedTree snapshot representation](packages/sea-tree/src/snapshotBlobs.ts) above the driver, including logical handle paths and lazy attachment reads.
  Keep application event references reachable without introducing named edges in Sea.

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
4. **Move naming into Fluid.** Implement the shared codec, per-upload deduplication, positional wrapper, batched fallback, and incremental path resolution.
   Update the driver and direct SharedTree consumers and their tests together.
5. **Validate and document.** Run the affected checks in [Development](DEVELOPMENT.md).
   Update [Sea architecture](SEA_ARCHITECTURE.md), package guides, examples, and format documentation.
   Remove obsolete directory-name validation, error variants, reserved names, and boolean hints from Sea.
   Report remaining uses of named directories by layer and explain any exceptions.

## Acceptance evidence

| Boundary | Required evidence |
| --- | --- |
| Codec and storage | Exact bytes and identities for empty, mixed, reordered, and repeated children; malformed count and tag rejection; missing-child publication failure; restart and old-format rejection without mutation. |
| Sessions and wire | Matching native and browser results for prefixes `0`, `1`, `2`, and maximum; mixed positions, nested nodes, skipped then eligible references, explicit roots, budget truncation, and incompatible peers. |
| Fluid | Round trips for empty directories, quotes, backslashes, Unicode ordering, and the former reserved name; reject malformed layouts and accept equivalent JSON. Verify both snapshot modes and projection-only changes. |
| Incremental upload | Count names uploads for repeated lists, including concurrent publication. Verify unchanged subtree IDs, no descendant uploads for reused handles, and no extra base reads solely for deduplication. |
| Loading | Exercise disabled, partial, and complete prefetch with zero and small caches. In a wide fixture that fits one batch, verify one request for all missing names, not one per directory. Verify lazy attachments stay lazy. |
| Composition | Repeat representative publication and reload cases with compression and encryption, including reconnect and recovery. Verify application metadata follows the ordinary blob path. |

Use the [snapshot integration harness](tests/sea-integration-tests/README.md) and the [streaming measurements](BLOB_STREAMING_PLAN.md) as the comparison method.
Run matched baseline and candidate loads with fresh equivalent documents on durable file storage, both transports, lazy and eager policies, 1 MiB and 10 MiB SharedTree snapshots, and zero and 100 ms added round-trip time.
Verify loaded content on every run.
Use at least five paired runs per configuration and investigate median tree-ready regressions above 15% before acceptance.
Do not infer tail latency from these samples.

Report node bytes **and** total stored and transferred bytes including names, object counts, upload and fetch requests, incremental summary reuse, and load latency.
Compare production code size and allocation costs separately for Sea and the driver.
Distinguish measured savings from the fixed-width size calculation.
Record unavailable backend checks and unresolved regressions explicitly.
