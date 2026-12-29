# Sea Architecture

Sea separates durable document state, multi-user coordination, transport, and application policy.
The core traits are independent of storage backends, network transports, and application frameworks.
For setup and usage, start with the [README](README.md); for package dependencies, see [workspace architecture](WORKSPACE_ARCHITECTURE.md).

## Ephemeral Messaging

[`sea-core::signals`](crates/sea-core/src/signals.rs) defines document-bound messaging separately from archive and author authority.
[`sea-signals`](crates/sea-signals/README.md) provides a bounded memory-only relay with atomic initial membership and live joins/leaves.
Signals have no persistence, replay, event position, or ordering relationship with document operations.
Reliable live delivery is the default; opt-in best effort permits datagrams, loss, reordering, and reliable fallback independently on each network hop.
The host owns document access and identity admission; the relay does not interpret application payloads.
WASM/TypeScript factories expose independent connections; the Fluid adapter uses reliable messages and live read-only audience membership while leaving writer quorum sequenced.
See [Decision 0017](historical/decisions/0017-document-signals.md) for compatibility, limits, and validation boundaries.

## System Layers

```mermaid
flowchart TD
	Application[Application or Adapter] --> Session[SeaSession]
	Session --> Decorators[Optional Session Decorators]
	Session --> Sequencer[Sequencer]
	Decorators --> Sequencer
	Sequencer --> View[SeaView]
	Factory[SeaStorage Factory] -->|creates or opens| View
	View --> Blobs[BlobStore]
	View --> Events[EventArchive]
	View --> Snapshots[SnapshotArchive]
```

Applications use the session contracts locally or through WebTransport.
The sequencer turns an exclusively opened document into a shared service for multiple clients.
Optional session decorators add compression, encryption, or remote access without changing the application's session interface.

## Minimum Progress and Optional Optimization

Design content transfers so that a caller can make progress even when neither side uses optional optimizations.
Separate three parts of the contract:

- **Requirements** define what success guarantees and what a partial result must tell the caller to do next.
- **Hints** suggest how to save bandwidth or round trips. A sender can omit them, and a receiver can ignore them.
  Version hints independently so that an unsupported version can fall back to the behavior without a hint.
- **Limits** bound resource use. Enforce mandatory limits independently of hints.
  If an operation cannot meet its minimum guarantee within those limits, report an explicit failure rather than an empty success.

For example, a successful [blob-tree read](crates/sea-core/src/session.rs) with a nonempty request returns at least the first requested root.
The service can return more roots and prefetch eligible descendants within its budgets.
The caller tracks which identities arrived and explicitly requests any it still needs.
Even if a cache prediction is wrong, it cannot suppress the first requested root or substitute for evidence that content is available.

The same principle guides the proposed [batch node publication API](BATCH_NODE_PUBLICATION_PLAN.md).
If missing dependencies block publication, report at least one missing dependency that the caller did not already supply in the batch.
Reporting more can save round trips, but the caller must not assume the list is exhaustive.
This lets a caller that has the missing content supply it and retry without requiring the service to discover every missing item at once.
Speculation changes what gets sent first, never whether a published reference must resolve.

Test callers with hints ignored, caches disabled, and only the minimum progress guaranteed by each response.
Test services with inaccurate cache predictions as well as accurate ones.

## Document Storage

The [`sea-core::storage`](crates/sea-core/src/storage/mod.rs) module defines independently useful components and their composition into a document:

| Abstraction | Role |
| --- | --- |
| [`BlobStore`](crates/sea-core/src/storage/blob_store.rs) | Stores immutable, content-addressed blobs and ordered nodes. |
| [`EventArchive`](crates/sea-core/src/storage/event_archive.rs) | Stores ordered, opaque application events. |
| [`SnapshotArchive`](crates/sea-core/src/storage/snapshot_archive.rs) | Stores materialized state associated with committed event positions. |
| [`Archive`](crates/sea-core/src/storage/ordered_archive.rs) | Common append-only history contract for event and snapshot archives, with bounded reads and live streams. |
| [`SeaStorage`](crates/sea-core/src/storage/mod.rs) | Allocates document identities and creates or reopens one exclusive writable set of components per document. |
| [`SeaView`](crates/sea-core/src/storage/mod.rs) | Composes those components into a document reader/writer and enforces cross-component dependencies. This is a concrete type, not a trait. |

The key composition rule is that referenced data must be available before a reference to it is published: blob trees before dependent events, and events before dependent snapshots.
Recovery must preserve those dependencies as well as event order.
[`ReferenceableStore` and `StorageHandle`](crates/sea-core/src/storage/referenceable_store.rs) express this distinction between a value's identity and evidence that a store can make it available.
This lets `SeaView` coordinate publication without requiring a distributed transaction across its components.

[Memory](crates/sea-memory/README.md) and [buffered/durable file](crates/sea-file/README.md) backends implement `SeaStorage` with different persistence guarantees.
[PostgreSQL](crates/sea-postgres/README.md) and [Azure/Azurite](crates/sea-azure/README.md) provide optional remote implementations with service-enforced writer fencing.
They share [journal component and recovery logic](crates/sea-remote/README.md), but keep provider dependencies in separate crates.
Storage does not manage client membership or publisher election; those belong to the session layer.
Neither layer deduplicates event submissions.

### Snapshots and Replay

A snapshot represents application state through a committed event.
That event's `EventPosition` identifies the snapshot's version within the document.
Applications reconstruct state by loading a snapshot and replaying subsequent events, then continue receiving live events.
[`LoadStart`](crates/sea-core/src/storage/mod.rs) controls the starting point, including replay from the beginning without a snapshot.

Sea stores snapshot content but does not interpret it or decide when to generate it.
Applications own both responsibilities, including representing nonempty initial state in the event history.
See the [core contracts](crates/sea-core/README.md) for snapshot selection and read semantics.

## Multi-User Sessions

The [`sea-core::session`](crates/sea-core/src/session.rs) traits separate three capabilities above storage:

| Trait | Role |
| --- | --- |
| `SeaArchive` | Content access, snapshot loading, and event history with live delivery. |
| `SeaAuthorSession` | Ordered event submission, terminal-prefix recovery, and author membership lifecycle. Extends `SeaArchive`. |
| `SeaSnapshotCoordinator` | Snapshot participation, publisher authority, and conditional publication. Extends `SeaArchive`. |
| `SeaSession` | Marker trait for types implementing `SeaArchive`, `SeaAuthorSession`, and `SeaSnapshotCoordinator`. Adds no methods; automatically implemented for types satisfying those traits. |

Content puts return `BlobTreeId`. Snapshot publication, selection, and loads use `SessionSnapshot { root, at_event }`.
These identities name dependencies, not authority or proof of availability.
The receiving sequencer resolves them against its own document; only storage uses availability handles.
See [Decision 0032](historical/decisions/0032-session-identities.md).

[`sea-sequencer`](crates/sea-sequencer/README.md) implements these contracts over one exclusive `SeaView`, shared across client memberships.
It owns author identity, reference validation, event ordering, and snapshot publication authority.
Persisted numeric session reservations and immutable event positions survive recovery; active memberships and publisher authority do not.
Independent internal checkpoints restore the applied boundary, durable floor, session-ID reservation, and outstanding announcements before replaying a bounded event tail.
Recovery settles departures for prior sessions and resets runtime-only lag-window history before admitting fresh sessions.
File storage restores settled-tail cursors without scanning older journal payloads; content is hash-addressed and events use byte offsets with predecessor traversal.
Sparse snapshot lookup uses binary search over fixed-width records.
Application snapshots do not control this recovery path.
Clients identify their own accepted submissions by session and application-event ordinal, not by a separate Sea operation ID.
Sessions can opt into ordered durable announcements with immutable public metadata.
Close and replacement append departures; recovery appends departures for outstanding announcements before new sessions are admitted.
These generic joined/left records share the application event order; Fluid identity and quorum interpretation remain in the driver.
The typed `DocumentHost` owns document runtime management, including recovery and shared document factories.
`SeaProtocolHost` adapts that typed host to the network protocol.

The experimental [`sea-core::factory`](crates/sea-core/src/factory.rs) boundary composes a document factory and a complete session decorator before local session allocation.
Its pass-through implementation delegates cancellation and closure to the source without adding a lifecycle owner.
Embedded hosts select session decorators explicitly; their default setup enables live caching without a resource-policy decorator.
The server executable enables storage-pressure waiting and reader shedding by default for both listeners, with an explicit opt-out.
These are soft resource targets, not hard total-memory bounds.
Direct Rust construction and the local generated WASM memory service remain explicit direct paths.
The native/browser [`WebTransportSessionFactory`](crates/sea-webtransport/README.md) opens independent connections to one fixed document through the same contract.
Session creation is separate from network stream admission and incarnation binding.
See the [server guide](crates/sea-webtransport-server/README.md) for current resource-policy defaults, limits, and configuration constraints.
The [soft-budget policy decision](historical/decisions/0029-document-soft-budget-policy.md) records the design rationale; pass-through does not implement the policy.

Snapshot participants may observe only (`ReadOnly`), let Sea select a publisher (`SeaSelected`), or use application-owned election (`ClientSelected`).
Client-selected publishers suppress Sea selection.
Selection grants publication authority; it does not schedule snapshot generation.
The [session contracts](crates/sea-core/src/session.rs) define lifecycle, recovery, and publication rules.

## Optional Session Decorators

Session decorators wrap sessions, preserving the same API surface while adding functionality.
Decorators can be stacked in application-chosen order, including repeated layers.
Their order determines where and how operations are transformed.

### Transport

[`sea-webtransport`](crates/sea-webtransport/README.md) carries the session contracts over [WebTransport](https://developer.mozilla.org/en-US/docs/Web/API/WebTransport) and supports both native and browser clients.

TODO: sea-webtransport is supposed to support single round trip document loads, including op streaming. Make sure this actually works (including getting needed blobs), and note it here and it the web-transport readme, citing the APi used to do this (SeaSession::load?).

[`sea-webtransport-server`](crates/sea-webtransport-server/README.md) owns endpoint binding, connection acceptance, document routing, transport liveness, TLS, and shutdown.
It consumes the shared protocol; the production client does not depend on the server, sequencer, or storage implementations.

### Payload Decorators

| Decorator | Role |
| --- | --- |
| [`CompressionSession`](crates/sea-compression/README.md) | Compresses event payloads and blob content. |
| [`EncryptionSession`](crates/sea-encryption/README.md) | Encrypts and authenticates event payloads and blob content. |

These decorators transform application-event payloads and blob leaves.
Membership, node identities, child order, sizes, and snapshot metadata remain visible.
Sea interprets no child names. Applications can store names in ordinary leaves that use the same decorators as other content.

## Application Adapters

Some adapters which wrap sessions to implement different APIs are provided.

[`sea-wasm`](crates/sea-wasm/README.md) owns shared JavaScript-facing session bindings and feature-gated concrete stack construction.
Local memory, browser WebTransport, and compressed sessions use the same binding implementation and typed identities.
[`sea-typescript`](packages/sea-typescript/README.md) is the non-Fluid-specific application entrypoint and sole owner of generated artifacts, lazy initialization, and capability-specific factories.
Its APIs contain no Fluid projection or SharedTree dependencies.
Fluid projection belongs to `sea-driver`, which consumes injected neutral session factories; direct SharedTree integration remains above that layer.
Cargo features determine included capabilities, session options enable supported decorators, and loaders select artifacts without changing service semantics.

[`SeaDriver`](packages/sea-driver/README.md) is a Fluid driver, allowing Fluid applications to run on Sea. It maps Fluid sequence numbers, messages, summaries, blob trees, and reconnection behavior onto the Sea model.

`DirectSharedTreeClient` skips most of the Fluid runtime logic and directly integrates Sea events into SharedTree for much lower overhead.
It also can apply batched updates to the tree for much faster handling of op backlogs (regular Fluid drivers could do this, but currently do not beyond their limited op bunching). The direct SharedTree integration used Sea's built in service assisted summarizer selection instead of Fluid's.

TODO: Direct shared tree integration needs summary support. Maybe initially use a separate tree as thats known to work and just having one it likely to break due to current assumptions in SharedTree.
TODO: Direct shared tree integration should ideally not need a separate summary tree, and should be able to work off the existing tree, but this is not implemented.

## Contract Validation

[`sea-conformance`](crates/sea-conformance/README.md) defines observable laws shared by implementations of the core contracts.
Focused tests validate behavior owned by each crate; integration and browser tests validate composition across boundaries.
Follow the [documentation policy](DEVELOPMENT.md#documentation-policy) and [behavioral test policy](DEVELOPMENT.md#behavioral-test-policy) when making changes.
Record a [decision](historical/decisions/) when changing shared semantics, public contracts, protocol behavior, crate responsibilities, or application integration policy.
