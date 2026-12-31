# Sea Core

`sea-core` defines transport- and storage-independent contracts for snapshotted event archives.

## Contracts

- `EventPosition` is an ordered `u64` newtype with a canonical eight-byte encoding. Ordering is meaningful only within one archive; adjacency and a starting value are not part of the contract.
- [`storage`](src/storage/mod.rs) separates content identities from availability handles. `SeaStorage` allocates document IDs and exclusively opens each document's components.
- [`session`](src/session.rs) separates content and history (`SeaArchive`), ordered authors (`SeaAuthorSession`), and conditional snapshot coordination (`SeaSnapshotCoordinator`). `SeaSession` combines all three.
- Event and snapshot streams own their subscriptions and cancel on drop. The author facet owns idempotent logical-session close shared by cloned facets; archive handles require no asynchronous teardown.
- `ErrorKind` exposes stable caller decisions while implementations retain detailed error types.
- `signals::{SeaSignalService, SeaSignals}` separate ephemeral messaging from archive and author authority.

Signal connections receive an initial live membership snapshot, reliable membership changes, and opaque messages.
Broadcast includes self; targeting is document scoped, and missing targets are a successful no-op.
Signals have no event position, persistence, replay, or ordering relationship with archive events.
Reliable delivery is live-only and fails explicitly on receiver overflow; best effort permits loss and reordering.
The [`sea-signals`](../sea-signals/README.md) tests establish these contracts for the local relay;
remote composition is tested by the server and generated browser harness.

## Relationships and Limits

The memory, buffered-file, and durable-file backends implement `SeaStorage`; `sea-conformance` tests their shared laws.
See [`src/lib.rs`](src/lib.rs) for API contracts and [architecture](../../SEA_ARCHITECTURE.md) for layer responsibilities.

## Storage And Sessions

`SeaStorage::create_view` and `SeaStorage::open_view` compose blob, event, and snapshot storage into an exclusive `SeaView`.
The host owns active-document caching and sequencer lifetime.
Use `SeaView::blobs()` for content access and handle resolution, and the view itself for dependency checks and ordered publication.
Snapshot lookup, publication, and loading use `storage::Snapshot<BlobHandle, EventHandle>` with availability handles for the tree and committed event.
The event position identifies the publication; the initial empty state has none.

The view also exposes `CheckpointStore` operations to read and atomically replace opaque internal recovery state.
It shares the document opening and failure discipline but is independent of `SnapshotArchive` and all historical lookup structures.

### Ordered content

`BlobTreeNode` is an immutable sequence of typed references.
The empty sequence and repeated references are valid. Applications own names and other edge metadata.
The canonical node encoding is the concatenation of its 32-byte child identities, without a header.
`BlobTreeNode::children` and `BlobTreeNode::as_bytes` borrow the same storage as typed identities and canonical bytes, respectively.
A batch of nodes precedes each one with a big-endian `u32` child count.
`BlobId` and `BlobTreeNodeId` hash stored blob bytes and canonical node bytes respectively with BLAKE3.
The kind replaces the most significant bit: clear for a blob, set for a node.
Any 32 bytes are therefore a valid `BlobTreeId`, while `BlobId` and `BlobTreeNodeId` reject identities of the other kind.
The optional `serde` feature encodes a `BlobTreeId` as its 32 bytes for wire formats.
Publishing a node requires every referenced object to be available, including ordinary blobs used for application metadata.

### Loading

`get_snapshot` and `load` share these `LoadStart` policies:

| Policy | Snapshot selection |
| --- | --- |
| `Beginning` | None; replay from the beginning. |
| `ReplayAtLeastAllAfter(position)` | Newest at or before the cursor. |
| `LatestSnapshot` | Newest available. |

Selection returns `None` when no snapshot qualifies.
`load` combines selection with a gap-free live suffix, including for an empty archive, without capturing an event head.
Use a selected snapshot plus bounded `read` to reconstruct a fixed event position; drop streams to cancel.

Session `load(start, hint)` also returns a separate finite `content` stream rooted at the selected snapshot.
No selected snapshot means an empty content stream; content polling does not control event polling.
`SeaArchive::get_blob_trees(roots, hint)` returns explicit roots first, followed by breadth-first descendants, deduplicated by typed identity.
`BlobTreeHint::default()` requests no extras; `max_extra_items` counts additional unique objects across the entire request.
At each node, all node children qualify, as do blob children whose zero-based index among **all** children is below `blob_child_prefix`.
Zero selects nodes only, one also selects a blob at index zero, and `u32::MAX` selects all children.
Explicit roots remain eligible regardless of the prefix.
Empty requests produce no items.
A nonempty successful response includes its first root, but normal completion can truncate later roots or descendants at implementation limits.
Track missing identities and request them explicitly; stream completion does not prove complete subtree coverage.

Requests accept up to 4,096 explicit roots, including duplicates.
Responses remain limited to 4,096 unique items and a soft 16 MiB byte budget, with an oversized first root allowed to ensure progress.
Traversal inspects at most 65,536 edges and queues at most 4,096 additional identities, independently of explicit roots.
These are fixed execution budgets, not adaptive resource-pressure detection.
`SeaArchiveExt` provides single-root `get_blob` and `get_node` convenience methods, separate from the session primitives.

Ordinary blob reads may trust published file contents without rehashing them.
Payload decorators retain stored identities while transforming leaf bytes.
An optional validating client or session adapter must therefore verify the stored representation before decoding, rather than hashing decoded bytes against stored IDs.
Authenticated decryption still completes before plaintext is exposed.

### Blob bodies

`open_blob_trees` and `load_bodies` return `BlobTreeBodyStream` and `SessionBodyLoad` respectively, with the same selection rules but owned, known-length `BlobBody` leaves.
Their defaults wrap materialized content, preserving payload decorators' transformations.
`BlobBody::copy_to` sends only the declared extent and rejects early EOF; `collect` returns owned bytes.

For uploads, `SeaArchive::put_blob_body` defaults to collecting the declared extent and calling `put_blob` to preserve transformations.
Native storage can override `BlobStore::put_blob_body` to avoid materialization.
`BlobUploadError` distinguishes an input read failure from a source error, including uncertain publication.

The core depends only on Tokio's I/O traits and utilities, not filesystem or runtime features.
Readers are `Send` on native targets and may be browser-local on WASM.
Dropping a body cannot cancel filesystem work already dispatched by a backend.

### Append Outcomes

`Archive::append_batch` returns results for an input prefix; omitted inputs were not attempted.
Successful results precede errors, and any results after the first error must be ambiguous.
A definitive failure cannot precede a committed entry; grouped persistence can report every attempted entry ambiguous when any prefix may survive.
After settlement, a successful `head` bounds all returned outcomes; poisoned backends must return an error instead of an unsafe bound.
The default implementation appends sequentially and stops at its first error.
`SeaView::append_batch` checks tree capabilities in order and publishes the checked prefix even when a later dependency fails.
Its dependency error is returned only after all preceding entries succeed.

### Opening Invalidation

`Archive::observe_invalidation` is an optional independent terminal-opening capability, also exposed by `SeaView`.
Its default returns `None`, preserving compatibility for third-party archives and making unsupported observation explicit.
Supporting backends return a registration that unregisters on drop.
`InvalidationSource` provides sticky, classified-error-preserving notification, including registration racing or following invalidation.
Callbacks run synchronously outside the source lock and must only update their own state, never reenter storage or wait for I/O.
This lets a cache release ownership and wake live observers without an archive poll or a per-document task.
The capability does not change the normal archive error or lifetime contract.

### Sessions

The session facets add membership, author ordering/recovery, and conditional snapshot coordination using `SeaService`'s native/browser thread-safety bounds.
`SeaArchive::put_blob` and `put_node` return `BlobTreeId` for the stored representation.
`put_nodes` accepts up to 256 nodes, children before parents, including empty nodes and repeated references.
Use `node_batch::fitting_prefix` with the session's `node_frame_limit()` to bound both publication and later retrieval.
`node_batch::encode_into` validates the dependencies before appending the count and ordered nodes.
`node_batch::validate` performs the same checks without constructing a batch payload.
The receiver checks the whole order before writing and uses only the first occurrence of each supplied identity.
`Complete` guarantees availability in this document, not event or snapshot publication.
`Missing` names one to eight distinct absent external children, not necessarily all of them.
Repair known content and retry within a finite budget, or surface unavailable identities to the caller.
Partial publication is possible after a miss or interruption; immutable retries are safe, but a failed opening may require recovery.
Use `SessionSnapshot { root, at_event }` for publication, selection, and loads instead of a storage `Snapshot`.
The receiving service checks the tree and committed position in its own document.
Callers can reuse identities across sessions without reading either dependency or retaining a storage opening.
Initial application state is represented by an application event, not an initial storage snapshot.
Session publication checks expected parents and current client-selected/Sea-selected authority, with exact position/root reconciliation instead of a separate snapshot operation ID.
See [sequencer contracts](../sea-sequencer/README.md) for accepted prefixes and recovery; submissions are not deduplicated.

`SeaAuthorSession::announce_membership` opts into durable joined/left records sharing the application event order.
`SeaAuthorSession::report_progress` lets an observer declare a safe reference without appending an event or consuming a submission ordinal.
Only report applied state after settling earlier submissions, and never advance past a pending edit's reference.
`SessionCommittedEvent::kind` distinguishes application submissions from service-authored membership transitions.
Snapshot publication accepts any committed session-event position, including `Joined` and `Left` membership transitions.
Metadata is immutable public control data; payload decorators do not protect it.
Close, replacement, and recovery settle a departure before later mutation, while unannounced sessions retain submission-only history.
See [the membership decision](../../historical/decisions/0014-ordered-session-membership.md) for recovery, compatibility, and security boundaries.

The [`factory`](src/factory.rs) module defines document-scoped session factories and their decorators.
`SessionFactory` returns the source-allocated identity and a session.
`PassThroughFactory` and `PassThroughSession` add no policy or cleanup ownership.
The decorator returns existing session futures and streams directly, without additional steady-state allocations.
Opening may allocate a future; pending-open cancellation remains the source's responsibility.
Clones retain the source's ownership model, and dropping a wrapper does not promise session closure.
Direct construction remains an explicit path without factory interception.

### Optional Document Policy

The [`policy`](src/policy.rs) module adds `PolicyFactory`, `PolicySession`, and `DocumentPolicy`.
Construction supplies one `Arc<Policy>` per document; factory and session clones share that policy without requiring the policy itself to be cloneable.
Direct session construction does not enable policy; hosts choose whether to compose `PolicyFactory`.
The [native server executable](../sea-webtransport-server/README.md) enables its resource policy by default, with an explicit opt-out.
`PolicyError` preserves concrete source errors and distinguishes policy refusals from terminal wrapper authority.
All facets preserve the source's content and event identities.

The policy admits sessions before source open and wraps successful opens without another suspension.
Before an unbounded `read`, `load`, or `load_bodies`, it synchronously reserves a `ReaderPermit` covering pending loads and the returned live stream.
Bounded reads and standalone snapshot selection bypass reader admission.
Load cancellation or failure, observed stream termination, or stream drop releases the permit.
On observed error or end, streams preserve progress and release the source.
Identity-scoped revocation and retention remain the source/cache's responsibility: a revoked but unpolled stream can retain its permit until dropped even after cache retention ends.
The permit itself holds no source/session capabilities or payloads.

`acquire_write` synchronously reserves a policy-owned RAII permit before any ordering or pressure wait for `submit`, `put_blob`, `put_blob_body`, `put_node`, or nonempty `put_nodes`.
Policies must independently bound waiting requests and charged bytes and reject when either reservation is unavailable.
The borrowed `WriteRequest` exposes the input without requiring encoding or copying.
The policy defines its byte unit; visible `Bytes` lengths do not bound larger shared backing allocations, upstream buffers, or never-polled caller futures.
Cancellation, refusal, or source entry releases the permit.
In two cases the wrapper keeps it past source entry until completion or cancellation because storage does not yet own the remaining input:

- For reader-backed uploads, `WriteRequest::BlobBody` supplies the declared length before any read.
- For node batches, check all restrictions at once and charge the entire batch, including duplicates.

Write permits are neither storage reservations nor an accounting ledger for accepted writes.
`wait_write` can use host-supplied pressure observations; storage remains authoritative under racing writers.

Wrapper clones share FIFO submission ordering, established by first polling admission in the intended caller order.
The ordering turn lasts through the first source poll, not the storage receipt, so pending submissions can fill the source's bounded queue.
The cancellation/failure guard remains active through completion; the source owns ordering and settlement after entry.
The first failed submit makes subsequent wrapper submits terminal across clones.
Canceling before source entry releases waiting ownership without creating acceptance or ending authority.
Canceling after source entry ends wrapper authority while preserving source settlement semantics.
Close bypasses policy and wakes all pre-source writes to refuse; it does not cancel already-entered source work.
The caller or host still owns polling underlying close/reconciliation after rejection or cancellation.
Dropping any wrapper or close future does not promise durable departure, and no autonomous task is created.

Membership announcement, snapshot coordination/publication/revocation, and reads of immutable content bypass write pressure.
This keeps source control and cleanup paths independent of application backpressure.
Reader refusal alone neither terminates authors nor closes sibling subscriptions.
The module has no file-backend dependency, resource-observation network protocol, or second reader-retention registry.

Contributor validation commands are in [`DEV.md`](DEV.md).
