# Sea WASM Bindings

This crate provides shared WebAssembly (WASM) session bindings for browser and Node.js consumers.
Consumers use [sea-typescript](../../packages/sea-typescript/README.md), which owns generated artifacts and their loaders; `sea-webtransport` retains only transport and protocol responsibilities.

## Session Adapter and Bindings

The [session adapter](src/session.rs) is available on native and WASM targets.
The [JavaScript bindings](src/bindings.rs) and [signal adapters](src/signals.rs) compile only for WASM.
The [core session contracts](../sea-core/src/session.rs) define archive, author, and snapshot behavior; this crate adapts those contracts rather than defining another session model.

The transport-independent session adapter exposes typed identities and hides concrete error types.
Its Rust body APIs forward reads and uploads without collecting them in the adapter.
The underlying session controls admission and materialization.
Upload reader errors remain distinct from classified service failures.
The JavaScript-facing byte APIs still use materialized payloads.
Storage, transport, and decorator construction remain separate from session operations.
`publishSnapshot` forwards the supplied identities directly, without reading the tree or history.
The receiving service validates the dependencies. The JavaScript API reports invalid snapshot references as rejected input.

The neutral bindings expose `getBlobTrees` and independent `events` and `content` streams from `load`.
Both streams are cancellation-owned; consumers must observe content errors independently of event progress.
Session options carry the initial loading hint through remote opening.
Repeat that hint in `load` to consume the opening selection without a second request.
`putNode` copies an ordered array of typed identities without taking ownership of the JavaScript objects.
Callers can repeat the same object in multiple positions and reuse it after publication.
`nodeId` computes the canonical identity locally, without claiming availability.
Use `sizeNodeBatch` on the same session as `putNodes`, which validates input extents and copies identities before returning a promise.
The generated binding returns an empty array on success or owned missing identities on a repairable miss.
The [neutral wrapper](../../packages/sea-typescript/README.md) copies and frees those identities and exposes a discriminated result.
`getNode` returns the same sequence, including repeated references.
Streamed nodes expose `kind: "node"` and `children`. `SeaTreeId.node` constructs a node identity.
`getBlobTrees`, `load`, and the session options accept a numeric child prefix and extra-item budget.
Single-blob and single-node reads are convenience adapters over the core content stream, not separate wire operations.
Unlike `putNode`, the generated `getBlobTrees` takes ownership of each root object.
Pass separate objects for repeated roots. The TypeScript wrapper creates these objects for you.
Equal typed identities can be reused across sessions, but the receiving service checks availability in its own document.

Opening options contain reference and compression settings, not a caller-selected session identity.
`SeaSession.sessionId` exposes the allocated document-scoped `u64` as eight big-endian bytes, matching delivered event identities without JavaScript number precision loss.
The identity is captured before compression or other decorators erase the concrete local/remote session type.
`reportProgress` forwards a safe reference for future submissions without appending an event.
The neutral TypeScript wrapper orders reports with submissions and membership announcements.

## Signals and Ownership

`SeaSession.openSignals` creates a separately closable neutral signal connection with `send`, `next`, and `close`.
The factory is retained outside archive decorators, so signal bytes and membership metadata are not compressed or encrypted by those decorators.
Memory sessions share document rooms; remote sessions use the transport signal factory.
Closing a session closes its live signal connections, while closing only signals leaves archive access available.
Generated values retain pending borrows until calls settle; the TypeScript wrapper must not free a connection during a pending receive.
The [core signal contract](../sea-core/src/signals.rs) defines delivery and membership semantics independently of the archive.

## Features and Entry Points

Default features are empty; Cargo features select optional dependencies and binding factories.

| Feature | Capability |
| --- | --- |
| `memory` | `SeaMemoryService` creates independent in-memory document namespaces. |
| `webtransport` | `openWebTransport` opens a browser WebTransport session and never falls back. |
| `websocket-stream` | `openRemote` selects a fixed initial WebTransport or WebSocket transport using the same session adapter. |
| `compression` | Makes the compression decorator available; session options explicitly enable it. |

`websocket-stream` forwards the socket capability to `sea-webtransport`; neither memory-only nor minimal WebTransport builds include it.
A memory-only build does not depend on `sea-webtransport`; a WebTransport-only build does not depend on local storage, sequencers, or payload decorators.

## Validation

From `rust-service/`:

```bash
cargo test -p sea-wasm --features memory,compression
cargo check -p sea-wasm --no-default-features --features memory --target wasm32-unknown-unknown
```

Use the workspace's browser compiler flags when enabling `webtransport` for WASM.
The [development guide](../../DEVELOPMENT.md) defines the workspace validation gates.
Generated memory and browser tests cover signal routing, unchanged archive history, concurrent-read rejection, and closing a pending read.
The [raw generated-binding tests](../../tests/sea-integration-tests/src/test/wasmBindings.spec.ts) bypass TypeScript wrapper guards to check Rust-owned input rejection, concurrent event reads, and signal cleanup on session close.
They run with the integration harness's Mocha suite after generating the memory bundle.
These raw binding checks isolate terminal author errors and synchronous batch copying from TypeScript validation.