# Decision 0032: Use Identities at the Session Boundary

Status: accepted
Date: 2026-12-29
Iteration: Session identities, Phase 1
Owners: Sea session and storage maintainers
Supersedes: none
Superseded by: none

## Context

The session contract required callers to supply availability handles even when publishing remotely.
The WASM client fetched a root and scanned event history to obtain handles that the wire protocol reduced to identities.
The receiving service still had to resolve both identities against its own document.

## Decision Drivers

Preserve publication ordering, document-local validation, membership boundaries, authority, and exact retries without speculative client reads.
Keep the existing wire request and JavaScript interface.

## Options and Evidence

Adding an identity overload would leave two session contracts and require decorators to support both.
The [protocol](../../crates/sea-webtransport/src/protocol.rs) already represents the dependencies by identity.
Storage handles remain useful because [storage](../../crates/sea-core/src/storage/referenceable_store.rs) can establish availability and enforce provenance.

## Decision

Use `BlobTreeId` and `SessionSnapshot` throughout [sessions](../../crates/sea-core/src/session.rs).
The sequencer resolves the referenced tree and event against its current view and passes storage handles to `SeaView` for publication.

## Consequences

Rust session callers use returned identities directly instead of resolving or extracting handles.
Identities are reusable across clients but grant no publisher authority and make no availability promise in another document.
Storage callers retain their existing contract.

## Validation and Follow-Up

The [WebSocket test](../../packages/sea-typescript/src/test/websocket.spec.ts) counts sends through generated WASM.
[Local session tests](../../packages/sea-typescript/src/test/session.spec.ts) exercise missing dependencies and reuse after upload.
The [network factory test](../../crates/sea-integration-tests/tests/session_composition.rs) checks cross-session and membership boundaries.
