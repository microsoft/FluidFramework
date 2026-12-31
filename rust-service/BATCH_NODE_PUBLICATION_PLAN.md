# Batch publication of blob-tree nodes

**Status:** Implemented in protocol version 16. See [validation results](#validation-results).
Baseline: `fff61a7e2dc`, after [session identities](historical/decisions/0032-session-identities.md).

## Goal

Publish a dependency-ordered set of nodes in one request when it fits the limits and all external dependencies are available.
Let clients reference content they expect the document to contain without first checking or downloading it.
Keep the service correct even if it stops at the first missing child and the client has no cache.

The [summary writer](packages/sea-driver/src/summaryCodec.ts) currently uploads leaves, then waits for each level of nodes before starting the next.
The [node encoding](crates/sea-core/src/blob.rs) already determines a node's identity from its ordered child identities.
Once the writer knows the stored leaf identities, it can compute every parent identity locally.
It need not wait for the service to acknowledge each child before constructing its parent.

## Publication contract

Add one operation to the [session archive](crates/sea-core/src/session.rs).
The following names illustrate the contract, not final Rust declarations.

```rust
async fn put_nodes(&self, nodes: Vec<BlobTreeNode>) -> Result<UploadOutcome, Self::Error>;

enum UploadOutcome {
    Complete,
    Missing(NonEmpty<BlobTreeId>),
}
```

- Supply nodes before parents that refer to them.
  A child not supplied in the batch is an external dependency, either a blob or a node.
  A batch may contain independent roots, shared subtrees, repeated references and empty nodes.
  An empty batch completes without work.
- `Complete` guarantees that every supplied node and its transitive dependencies are available in this document.
  It does not publish a snapshot, append an event or confer authority.
- `Missing` identifies at least one distinct external child that was absent when checked.
  Every reported identity must be a missing direct child of a supplied node.
  Never report a supplied but blocked node as a dependency the caller must resend.
  The list need not be exhaustive or ordered.
- The service may stop at the first miss.
  It need not inspect an absent subtree, commit an entire batch atomically, or report which writes succeeded.
  After any partial result, cancellation or lost response, some nodes may already be available.
  Retrying immutable nodes is safe.
  No outcome permits a dangling publication.
- Reject malformed requests, forward references within the batch, admission failures and exceeded limits explicitly.
  Do not translate corruption, authorization failures or unavailable storage into `Missing`.
  Do not return `Complete` for a truncated request.

For example, a batch contains `A = [X]` and `B = [A, Y]`.
If both external children are absent, reporting only `X` is sufficient.
Reporting `X` and `Y` is also valid; reporting `A` is not.
If `X` is itself a node, supplying it can reveal another missing dependency.
The service cannot infer the children of an absent node from its identity.

### Recovery and limits

Keep recovery stateless on the service.
The client can publish missing content first and retry the original batch, or prepend the missing nodes in dependency order if the enlarged batch fits.
If the client cannot supply a requested identity, surface it to the caller instead of retrying indefinitely.
Do not assume that a client holds all descendants of an existing handle.
Set finite operation-wide budgets for attempts and cumulative bytes, including nested repairs and resubmissions across batch splits.
Stop on repeated misses without progress and return the outstanding identities when recovery exhausts its budget.
Correctness must not depend on recognizing a previous attempt.

Use one Rust definition of the structural limits for local sessions, wire endpoints and the TypeScript writer.
Start with at most 256 input nodes and 8 distinct reported misses per batch, as in the prototype.
Use the effective frame limit for request and response bytes.
Bound total references by the remaining request bytes divided by the 33-byte canonical reference size after accounting for framing and node counts.
Reduce the missing list to fit the response, never below one on a miss.
Account for decoded allocations, identity indexing and work on repeated references, not just unique content.
Validate counts and extents before allocating from them.
Index supplied identities and check ordering before publication so a later entry cannot be mistaken for an external miss.
Preserve repeated child positions; coalesce identical submitted nodes before ordering checks, using their first occurrence.
Keep the existing per-node retrieval size check.
Use a compact count followed by self-delimiting canonical nodes so a singleton request adds less overhead than its demand response.
Require every otherwise admissible and retrievable singleton to fit, including a response with one typed miss.
Do not fall back to an untyped single-node rejection.
Test the largest admissible node with its last child absent.

Communicate the server's frame ceiling on the existing session opening exchange; use the smaller of the client and server ceilings.
Do not assume the WebAssembly default matches a configured server.
Expose a Rust-backed sizing helper that selects a fitting prefix from ordered child counts without copying the whole summary into WebAssembly.
Reject a nonempty input that cannot fit its first node.
Test asymmetric ceilings and the exact split point, including framing.
Dynamic admission can still reject a structurally valid batch.

Split large uploads into bounded dependency-first batches.
Wait for prerequisite batches to complete before relying on them in another request.
Do not require the service to buffer a complete summary or maintain state between requests.
Separate limits from [optional optimizations](SEA_ARCHITECTURE.md#minimum-progress-and-optional-optimization).
No new hint format is needed initially.

## Implementation checkpoints

### 1. Preserve missing identities at the storage boundary

Keep [storage publication](crates/sea-core/src/storage/blob_store.rs) single-node and retain storage handles on success.
Expose a typed missing-child result from the existing validation pass.
Keep one implementation of publication per backend; adapt the existing single-node contract to its current rejection behavior.
Do not infer missing children from error strings or add a successful-path existence query per child.

- [Memory](crates/sea-memory/src/document.rs): retain the child that failed the map lookup.
- [File](crates/sea-file/src/storage.rs): cover buffered and durable validation, including pending content.
  Treat a miss as a recoverable rejection, not an ambiguous mutation that invalidates the opening.
- [Remote](crates/sea-remote/src/storage.rs): distinguish missing node children during publication from invalid journal replay or ordering failures.
  This path serves both Azure and PostgreSQL.
- [Content-addressed storage](crates/sea-content-addressed/src/storage.rs): distinguish an absent direct child from a missing descendant of an already published child.
  Preserve transitive integrity checks and report damaged published content as corruption.
  Share a visited set across children of one node so repeated references do not trigger repeated verification of the same large subtree.
  Input limits bound request processing, not the size of a reachable stored tree.
  Measure verification work separately and do not promise a bound on transitive reads based on frame size.

Test each backend with a missing blob, a missing node, duplicate children, retry after repair and an already available node.
Verify that a failed parent is not visible, earlier content remains usable and the opening still accepts writes.
For stores that verify published trees, test loss of a direct child of an already published parent as well as loss of a deeper descendant.
Neither is an ordinary miss when verifying that parent.

### 2. Add bounded session and transport publication

Implement the minimal receiver as ordered single-node writes with early return on a missing child.
Add one batch write request to [policy admission](crates/sea-core/src/policy.rs).
Before suspending with the input, reserve one pending request and its entire retained byte cost, including duplicates, node storage and any retained index.
Apply node restrictions to all inputs before forwarding; do not wait with a partially acquired set of per-node permits.
Extend the policy permit lifetime specifically for batches: hold it through the policy wait **and** the entire forwarded batch future.
Unlike a single write, entering the source does not transfer the unprocessed suffix to storage.
Do not detach that suffix into a worker on cancellation.
Release the permit on refusal, completion or cancellation; storage retains its own charge for any current write that outlives the caller.
Preserve the existing permit lifetime for non-batch operations.
Charge each retry independently.
Policy denial forwards nothing and does not terminate append authority.
Test concurrent blocked batches, denial and cancellation against the [server budgets](crates/sea-webtransport-server/src/resource_policy.rs).
Stall both at the policy wait and separately inside the first small storage write with a large remaining suffix.
Verify that further admissions respect the aggregate budget and capacity returns after cancellation.
Forward batches through factories, policy and payload decorators without turning a remote batch into individual network calls.
Keep the existing single-node operation for callers that want the stored identity or ordinary rejection.

Add a distinct [protocol](crates/sea-webtransport/src/protocol.rs) request and a normal completion or missing response on the existing content stream.
Use canonical node encodings and typed identities.
Update protocol version checks and fixtures together; an unsupported operation is not an ignorable hint.
Preserve stream reuse only after a complete response and release budgets on cancellation or failure.
Do not use the prototype's blob envelope or diagnostic error text as wire formats.

Test exact limits and one over, malformed and truncated frames, invalid ordering, duplicate nodes, nonempty missing results, cancellation and lost acknowledgments.
Verify single-node behavior, policy denial, same-session recovery, document isolation and unchanged event and snapshot semantics.
Exercise slow storage against the [finite request deadline](crates/sea-webtransport/src/lib.rs).
The node limit is a ceiling, not a target: if a timed-out immutable batch is retried, split it into smaller ordered batches within the original recovery budget.
Surface a singleton timeout rather than extending deadlines or retrying unrelated operations.
An interrupted remote mutation can require reopening the document.
Preserve that failure classification; idempotence does not make an invalidated opening reusable.

### 3. Expose local identity computation and batch upload

Use the Rust node codec in [WebAssembly bindings](crates/sea-wasm/src/bindings.rs) and expose both operations in the [neutral TypeScript package](packages/sea-typescript/src/index.ts).
Do not add a second hashing implementation to the driver.
Computing an identity requires neither a network request nor proof of availability.
Compare local identities with single-node publication for empty, mixed-kind, reordered and repeated inputs.
Verify ownership of reused inputs and validate malformed responses before retry.

Exercise local sessions and real WebSocket and WebTransport clients.
Count requests: one fitting batch with available children requires one publication request, no preflight reads and no per-node acknowledgments.
Test compression and randomized encryption using the stored leaf identities returned by the decorators.
Re-uploading plaintext must not be assumed to reproduce an absent stored identity.

### 4. Migrate Fluid summary publication

Preserve bounded leaf concurrency, summary-scoped names sharing and the [ordered tree layout](BLOB_TREE_SIMPLIFICATION_PLAN.md).
Replace the per-level network waits with local child-first construction and bounded batch submission.
Compute identities first, deduplicate the nodes to publish, then order them by dependencies between those identities before splitting.
Directory traversal order alone is insufficient: a handle in an early branch can name a node reconstructed in a later branch.
Test that alias in both a single batch and across a split without fetching the reused subtree.
Pin sizing and submission to the [same archive session](packages/sea-driver/src/sessionClient.ts).
After reconnecting to the same document, size remaining work against the new session's limits.
Share the writer across projected Fluid and direct SharedTree publication.
Preserve wrapper layout, handle resolution, event attachments and lazy reads.
Do not publish the snapshot until all required content is available.

Exercise a receiver that returns only one miss and a client with no predictions.
Then compare grouped missing results and selective sibling resends as optional optimizations.
Test nested misses, unavailable handle content, inaccurate predictions, multiple batches and retries after disconnection.
Verify the exact root and reload the logical summary after each successful case.
Do not add a persistent cache, change [subtree handle reuse](SUBTREE_REUSE_PLAN.md), or require speculation for normal summary publication.

## Performance evidence and acceptance

An isolated prototype used Node.js, generated WebSocket bindings, an optimized durable-file server and sequential node writes.
It carried canonical nodes in an experimental blob request and returned missing identities through diagnostic text.
The measurements include local node encoding and hashing for batches, but exclude leaf upload, snapshot coordination and reload.
The single-node comparison used up to eight concurrent writes per level.
These are synthetic node publication medians, not end-to-end SharedTree results.

| Workload | Requests, single to batch | 0 ms added round-trip time, single to batch | 100 ms added round-trip time, single to batch |
| --- | ---: | ---: | ---: |
| 16-level chain | 16 to 1 | 35 to 35 ms | 1,655 to 139 ms |
| 64 siblings and parent | 65 to 1 | 156 to 139 ms | 1,765 to 231 ms |
| Four changed ancestors with 64 existing subtrees | 4 to 1 | 10 to 9 ms | 414 to 110 ms |

With four of the 64 subtrees absent under one parent at 100 ms, resending all 64 up front took 121 ms.
Sending only the changed nodes and repairing one reported miss at a time took 532 ms.
Reporting all four misses took 221 ms; reporting one and resending its sibling group took 220 ms.
Speculation saved bytes in the grouped cases but cost a round trip.
Do not make sibling resends mandatory or assume that misses cluster.

Before accepting the implementation:

1. Repeat these workloads with production framing, fresh documents and five or more repetitions per case at 0, 40 and 100 ms added round-trip time.
   Compare identical roots and verify every uploaded node outside the timed interval.
   Include scattered misses, shared subtrees, a batch split and a node close to the frame limit.
2. Compare full and incremental summaries in both Fluid paths against the baseline with matching server and client builds.
   Measure node publication and end-to-end acknowledgment separately.
   Verify durable reloads and unchanged lazy attachment behavior.
3. Record requests, round trips, bytes in both directions, retry counts, peak memory, storage growth and median latency.
   Verify that network waits for fitting batches no longer scale with depth.
   Investigate median regressions above 15% and explain any material increase in memory or traffic before acceptance.
4. Run the applicable [development checks](DEVELOPMENT.md), including the extended browser and integration gate.
   Record the revisions, commands, transport, storage mode and any untested providers.

Defer mixed blob and node uploads, backend-specific batch writes, cache inventories and a general bidirectional synchronization protocol.
Revisit them only if measurements identify remaining costs that justify the added contracts.

## Validation results

Compared `fff61a7e2dc` with the implementation based on `e6a7557e8ce` using matched release servers, Node.js WebSocket clients, generated WebAssembly and durable file storage.
Each revision ran five trials per workload at 0, 40 and 100 ms added round-trip time on isolated loopback, with fresh documents.
The 180 pairs produced identical summary or node identities and identical stored content sizes.
No end-to-end median increased by more than 15% in this comparison.
These are separate runs, not interleaved samples or tail latency measurements.

The driver fixture used 16 directories with one nested 64 KiB leaf each, then changed one leaf and referenced the other 15 directories by handle.
Times include upload through acknowledgment, including proposal submission for projected incremental summaries, but not application summary generation.
Both versions of each summary were read after a server restart.
Metadata reconstruction transferred less than one payload's size before explicit reads verified all leaves.

| Driver path | Median at 0 ms, before to after | Median at 40 ms | Median at 100 ms | Node phase at 100 ms |
| --- | ---: | ---: | ---: | ---: |
| Direct full | 156 to 161 ms | 850 to 559 ms | 2,025 to 1,222 ms | 948 to 170 ms |
| Direct incremental | 20 to 20 ms | 265 to 184 ms | 629 to 424 ms | 311 to 108 ms |
| Projected full | 174 to 166 ms | 974 to 689 ms | 2,320 to 1,530 ms | 943 to 171 ms |
| Projected incremental | 38 to 38 ms | 967 to 647 ms | 2,352 to 1,552 ms | 914 to 109 ms |

An earlier run at zero added delay showed a regression in the full-summary node phase alone:
61.88 to 80.69 ms direct (+30.4%) and 64.28 to 82.43 ms projected (+28.2%).
The final separate runs showed smaller increases: 61.88 to 68.06 ms direct (+10.0%) and 64.28 to 65.83 ms projected (+2.4%).
To check sensitivity to run timing, we repeated both revisions in six paired blocks of three trials per path, reversing execution order each block.
All 72 additional pairs matched identities and stored sizes and passed restart verification.
With the final driver, paired full-summary node medians were 73.71 to 68.60 ms direct (-6.9%) and 75.52 to 68.10 ms projected (-9.8%).
Incremental node medians fell by 9.2% and 11.0% respectively.
End-to-end medians decreased by 4.2% to 5.8% across these four zero-delay cases.

The unchanged baseline itself took 17.5% to 19.1% longer in the paired runs than in the original full-summary node measurements.
We cannot reliably attribute the differences on loopback to batching.
The receiver still awaits each durable node write in order, whereas the old client could overlap sibling requests.
This may cost time on loopback; the measurements do not isolate that cost.
We accept this tradeoff rather than complicate the receiver: the regression did not persist in paired runs, and at 40 and 100 ms all four end-to-end medians fell by at least 29%.

The node phase spans the first summary node request through the last response, excluding projection wrapping and local preparation before the first request.
Separate 100 ms traces counted the longest chain of nonoverlapping node requests through response completion.
Full and projected incremental uploads fell from 33 requests in nine rounds to one request in one round.
Direct incremental uploads fell from three requests in three rounds to one.
The 16-level chain took 1,663 to 136 ms (16 rounds to one), the wide tree 1,770 to 243 ms (17 rounds to one), and 258 nodes 7,776 to 762 ms (66 rounds to two).
A single near-4 MiB node still required one round; batching does not eliminate payload transfer costs.
At 100 ms, median sampled peak client and server resident memory for the driver workloads stayed below 99 MB and 15 MB respectively on both revisions.
These process samples are not allocation counts.

With four missing children among 64, the minimum receiver required five requests, including four repairs.
At 100 ms, clustered misses took 528 ms versus 2,058 ms for individual writes that resent all siblings.
Repeating ancestors increased sent WebSocket payload bytes from 7,280 to 12,700 while received bytes fell from 2,992 to 208.
Separate experiments with the initial version 16 build showed why recovery policy remains optional:
an experimental receiver checking additional external children needed two requests for either distribution (226 to 229 ms).
Resending only the affected sibling group took two requests for clustered misses but five for scattered misses, sending 23,200 bytes in the latter case.
Sending all siblings in one batch took about 126 ms when the sender already held them.

In isolated instrumented tests, one and 4,096 references to a 64-object subtree each required 64 object verifications in the content-addressed store.
With a 2.8 s delay per memory-store node write, the native client's five-second deadline split a two-node request into two successful singleton attempts.
The parent was readable after 10.6 s total.
The extended suite covered browser transports; live Azure and PostgreSQL providers were not tested.
