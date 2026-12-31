# Sea WebTransport

This crate owns the bounded, versioned Sea wire protocol, one platform-independent client implementation, and native and browser transport primitives.
Native and browser builds share framing, ordered exchanges, logical-stream state machines, recovery, and lifecycle behavior.
They differ only where their environments open connections and read or write bytes.

## Architecture

One document-bound connection supports five bidirectional logical stream roles:

| Role | Purpose |
| --- | --- |
| Event | Open the session; return document ID/authority, selected snapshot, catch-up, progress, live events, and independently consumed prefetched content. |
| Author | Ordered submissions, receipts, and close under session authority. |
| Snapshot | Coalesced notifications and policy-bound publication. |
| Content | Ordered history/content/snapshot lookup; finite calls share a pool of at most four concurrent reusable streams, each monitored read owns its stream. |
| Signal | Independent live membership and messages for an existing document, without archive mutations. |

In protocol version 18, each frame contains a four-byte big-endian length counting the kind and payload bytes, one explicit `MessageKind` byte, then a kind-specific payload.
`PutNode` carries the [canonical node encoding](../sea-core/README.md#ordered-content) directly.
For both `PutNode` and `PutBlob`, each peer checks that the corresponding demand response, including its typed identity and length, fits its frame limit before publication.
`PutNodes` starts with a big-endian `u16` node count.
Each node has a big-endian `u32` child count followed by that many 32-byte child identities.
The child count belongs to the batch framing, not the canonical node encoding.
`NodesUploaded` is empty for completion or carries a canonical node listing missing external children.
The opening response advertises separate ceilings for ordinary frames and demand blob frames.
Clients take the smaller peer value for each ceiling and send both values when opening content streams.
The server also caps both values at its configured limits.
By default both limits are 4 MiB.
Set `TransportConfig::max_blob_frame_bytes` to opt in to larger `PutBlob` and demand `BlobTree` leaf frames, including their framing overhead.
Nodes, batches, events and unsolicited content retain their existing limits.
The limit controls wire bytes, not peak memory.
The server can stream incoming blobs to durable storage; clients still buffer complete download frames.

If a valid root list and its hint do not fit, the session client drops the hint and requests the largest prefix that fits.
It fails if even one root cannot fit or if the first returned item is not the first requested root.
Callers track outstanding identities and request any missing content.
Other payloads use postcard.
The payload must contain exactly one value of that kind, with no trailing bytes.
No-blob submissions and deliveries have distinct kinds and omit the blob option tag; both decode into the same event model as blob-bearing messages.
The decoder accepts fragmentation and coalescing and enforces `max_frame_bytes` before payload decoding.
It also reports the next exact read size, validating the header before requesting payload bytes, so callers can stop at one frame boundary.
Encoded-length accounting belongs to the same codec; WebSocket adapters share the record header and maximum size from the WebSocket envelope module.
An excessive length fails before the remaining frame is read; invalid kinds, roles, or bodies terminate the owning connection without admitting later requests.
Earlier accepted submissions remain committed and recoverable through the session's terminal departure.
The shared client completes each request on a reusable stream before starting the next.
The server also accepts [pipelined author submissions](../sea-webtransport-server/README.md#bounded-author-admission) from peers that send them.
Bounded content responses end with `ResponseComplete`.
Content-stream EOF without that marker is a failed response, not a successful truncated read.
Snapshot coordination and signal notifications are identified by kind and do not complete requests.
Cancelling a response wait makes the affected exchange stream unusable, preventing a stale reply from completing a later request.
The finite-content pool returns a stream only after explicit response completion.
If the pool is empty and has capacity, acquisition starts a pool-owned opening while waiting for any available stream.
A returned stream can satisfy the request without waiting for the new opening.
The opening continues independently and adds its completed stream to the pool for future use.
Idle, borrowed, and opening streams together cannot exceed four.
An opening failure releases its slot and is reported by the next acquisition, even if its original caller has already reused another stream.
Closing or dropping the pool cancels pending openings and discards idle streams.
The request is sent only on the selected stream.
Failure or cancellation drops that stream and releases its admission slot; a subsequent explicit request may open a replacement.
Only native multi-node uploads retry on a request deadline, bisecting in dependency order up to three times per path.
This bounds one call to 15 attempts and four passes over the original bytes plus framing.
Singleton timeouts and service failures propagate without retry. Author submissions remain ordered independently of the content pool.
Monitored progress responses are out-of-band observations and may cut ahead of buffered event responses without reordering those events.

Session identities are the sequencer-allocated nonzero `u64` values introduced in protocol version 11.
Postcard encodes these integers as varints; no alias table or identity reuse is involved.
The protocol retains signals and the durable monotonic reference floor, with no author identities or correlation IDs.
Sea identifies session incarnations and orders their events; applications decide who those sessions represent.
Equal submissions are new events; recovery uses ordered session history through the terminal departure.
Rebuild client and server together; earlier protocol versions are not compatible.
Documents use backend-assigned opaque IDs.
Creation supplies no document ID; the open response returns the ID to retain for subsequent sessions.
Submissions return committed event positions; durability is a backend property.

Snapshots contain a root and committed event position, which is also their document-scoped version.
Any committed session-event position is eligible, including membership `Joined` and `Left` events.
Publication carries the expected parent position and optional nomination fence; the receiver resolves tree and event availability before publishing.
An exact retry at the same position and root succeeds, but a different root at that position fails.
Snapshot lookup selects the newest snapshot at or before its inclusive bound; latest lookup needs no publisher subscription.
There is no empty initial snapshot: applications with initial state must first commit an event.
Loads select the latest or bounded snapshot and then replay the retained suffix without promising an atomic captured head.
The first matching session `load` consumes the snapshot/replay/live stream established at open, avoiding separate snapshot lookup and history-stream handshakes.

## Blob-tree Prefetch

`get_blob_trees(roots, hint)` returns a finite stream of typed blobs and nodes.
Explicit roots precede breadth-first descendants; typed identities are deduplicated within the request.
Version 2 hints encode `blob_child_prefix` and `max_extra_items` as two postcard `u32` values.
The prefix limits which child positions qualify for blob prefetch at each node, not whether explicit blob roots are returned.
A nonempty successful request supplies at least one requested root; callers can request remaining roots after truncation.
Empty roots complete without content.
Completion does not guarantee that the entire reachable tree was transferred.
Storage verifies encoded content before compression or encryption decorators decode it.
A transport above those decorators preserves stored identities while carrying decoded leaves, which need not hash to those identities.

Opening requests carry the same versioned hint and deliver the selected snapshot's content on the existing event stream.
Version 1 and unknown hint versions disable speculative content. A version 1 boolean is never interpreted as a prefix.
The request direction stays open for independent event/content credits and cancellation.
Initial windows permit 8 MiB of charged event bytes and 2 MiB of charged content bytes; each unsolicited content frame is at most 256 KiB.
Both peers charge opaque payload bytes plus a fixed 512-byte allowance for framing, fixed fields, allocations, and queue bookkeeping.
Snapshot and progress messages have only the fixed charge.
Nodes remain encoded while queued, so accounting does not expand their child references.
Separate bounded receivers return the same byte charge on consumption, so an unread content channel cannot fill the event receiver or prevent live events.
Queue slot counts derive from the byte window divided by the minimum charge, plus a terminal slot; they impose no separate item window.
The sender retains at most one lookahead message per channel while waiting for enough bytes.
An event whose charge exceeds the entire event window fails explicitly rather than waiting forever.
These budgets bound queued delivery, not all transport, decoder, or application memory.
Dropping one channel stops its production without cancelling the other; dropping both releases the physical stream.
Content completion and errors are separate from event catch-up.
Traversal also applies independent object, byte, and work limits; truncation leaves ordinary explicit fetches available.
Rebuild both client and server for protocol version 18; version 17 stores the kind of an identity in a separate byte.
Version 14 used incompatible named directories.

## Signal Delivery

`SessionClient::signal_service` returns a document-bound `SeaSignalService`; `open_signals` is its convenience entrypoint.
The low-level client can open a signal stream for an existing document without opening an author stream.
The first observed event is the reliable membership snapshot, even if QUIC datagrams arrive earlier.
Payloads and public metadata are opaque; archive compression and encryption decorators do not transform them.

Reliable is the default delivery mode and always uses the signal byte stream.
Best effort first tries one complete framed datagram when the transport supports it and the encoded frame fits its current maximum size.
Unsupported or oversized messages fall back to the reliable stream before datagram admission.
After admission there is no acknowledgement, retry, retransmission by Sea, or switch to reliable delivery.
Each hop chooses independently: a QUIC sender can reach a WebSocket recipient and a WebSocket sender can reach a QUIC recipient.
Reliable membership/control frames are never sent as datagrams; malformed or non-message inbound datagrams are not routed by the server.
Best effort remains permitted to drop even when one or both hops use reliable fallback.

The client has 64 pending submission slots and 256 received-event slots.
Reliable or membership overflow ends delivery observably; only best-effort messages may be dropped silently.
Exactly one application receive may be pending; cancellation does not consume an event.
Close wakes pending receives and cancels the stream without closing archive access.
The current remote host admits one signal registration per physical connection lifetime.
Re-registration uses a fresh transport connection, so delayed datagrams cannot be attributed to a replacement identity.
Session reconnect in the Fluid adapter already creates that fresh connection; no traffic is replayed.

## Snapshot Participation

Snapshot coordination opens with one immutable policy:

- `ReadOnly` receives accepted-snapshot updates and cannot publish.
- `SeaSelected` publishes only while holding Sea's current nomination fence.
- `ClientSelected` publishes without a Sea fence because the application owns election and scheduling.

Any active client-selected publisher suppresses Sea selection.
When the last client-selected stream leaves, Sea deterministically nominates one active Sea-selected stream if available.
Nomination selects authority; it never requests or schedules snapshot generation.
See [Decision 0012](../../historical/decisions/0012-fluid-snapshot-election-integration.md).

## Lifecycle And Ownership

`SessionClient<Transport>` implements the session facets for native and browser transports.
Its body APIs use materializing compatibility defaults over the existing response decoder.
Remote upstream sessions therefore remain a materialization boundary, including in multi-hop deployments.
Concurrent submissions reserve their author-stream FIFO turn on first poll, including when the native executor's cooperative budget is exhausted.
`SessionClient::open` accepts a configured transport and session parameters; `NativeSeaClient::connect` additionally configures SHA-256 certificate pinning.
Opening also starts snapshot/replay/live delivery.
Consume it with the first `load` that uses the opening hint and matching start: `LatestSnapshot` when opening without a reference, or `ReplayAtLeastAllAfter(reference)` when opening with one.
Read that load's returned events to drain the opening stream.
Other loads and direct `read` calls use separate content streams; they do not drain the opening stream.
`publish_snapshot` sends the supplied identities in one `PublishSnapshot` request on the registered snapshot stream.
It does not fetch the root or scan event history first.

`WebTransportSessionFactory` implements `sea_core::factory::SessionFactory` for one existing `DocumentId`.
Each `open_session(reference)` makes a fresh connection and returns `OpenedSession { id, session }` with the server-assigned identity and the existing concrete client.
It always requests `ArchiveIntent::Open`; create a document separately and retain its returned identity before constructing this factory.
Native construction takes the URL, certificate digest, `TransportConfig`, and document identity.
Browser construction takes the URL, 32-byte certificate pin, protocol limits, and document identity, and uses a non-`Send` open future.
Both paths preserve the existing client errors and pending-open cancellation behavior without retrying or retaining an open task.
Cloning the factory copies settings, not a connection; dropping it does not close returned sessions.
Use `sea_core::factory::PassThroughFactory::new(source)` to decorate this boundary without changing session behavior.

Disconnect and reconnect are explicit.
The generic client's disconnect attempt abandons logical authority and disables future request admission even if physical disconnect fails.
The physical error is propagated; failure does not restore the old session.
Recovery requires an explicitly replaced or reconnected transport and a fresh session handshake.
An author-stream error or cancelled receipt makes that stream terminal before another request can be sent.
An unexpected receipt kind also makes the author stream terminal; it cannot acknowledge a different operation.
The next request or explicit close cancels the failed transport stream; recovery uses a fresh session and the old session's durable departure barrier.
Native `TransportConfig::operation_timeout` applies separately to connection establishment, each logical-stream opening, and each finite request.
Stream opening includes admission, sending the opening frame, and receiving its handshake; snapshot and signal opening also include the initial coordination state and membership snapshot, respectively.
A finite request has one budget for writing and receiving the matching completion, including all interleaved notifications and content frames.
Notifications and trickled bytes do not renew that budget.
Monitored history reads use the request budget through their first response, then become subscriptions.
Event, history, signal, and snapshot subscriptions can wait indefinitely between frames.
Once a receive observes an incomplete frame, its completion has an absolute deadline that survives cancellation of the receive future.
Complete buffered subscription frames do not expire merely because the application pauses consumption.
These are I/O deadlines, not limits on caller-side queueing or mutex acquisition; finite streamed responses include consumer pauses in their request budget.

Timeout attempts to cancel both directions of the affected stream and prevents reuse, even if cancellation fails.
Append, membership-append, and snapshot-publication timeouts report `Ambiguous`, because the peer might have committed without a received acknowledgement or might still commit later.
Cancellation is not rollback.
These mutations are never automatically retried; callers must reconcile uncertain outcomes before deciding what to submit next.
Only immutable multi-node uploads support the bounded deadline retries described above.
The server still enforces its own independent deadlines.
Browser transports retain their existing timeout policy; custom native transports opt in through `ClientTransport::operation_timeout`.

`ClientError<TransportError>` and `SeaClientError` separate their primary typed reason from supplementary errors.
Use `reason()` to match `ClientErrorReason` or `SeaClientErrorReason`; typed recovery can continue to use `ClassifiedError::kind()`.
Cleanup failures appear in `additional_errors()` and never replace the primary reason or change its classification.
Each supplementary error can have its own diagnostics, and generic-to-typed conversion preserves them.
`Display` includes supplementary failures; `Error::source()` follows only the primary causal chain, not later cleanup failures.
Generic transport payloads do not need to implement `Error`; formatting requires `Debug`, and the standard `Error` implementation is available when the payload implements `Error`.
Use `into_parts()` when you need ownership of the reason and diagnostics.

When migrating from the former error enums, construct an error from its reason and match on the reason accessor:

```rust
use sea_core::{ClassifiedError, ErrorKind};
use sea_webtransport::{SeaClientError, SeaClientErrorReason};

let error = SeaClientError::new(SeaClientErrorReason::Closed)
    .with_additional_error(SeaClientError::new(SeaClientErrorReason::UnexpectedResponse));
assert!(matches!(error.reason(), SeaClientErrorReason::Closed));
assert_eq!(error.kind(), ErrorKind::Rejected);
assert_eq!(error.additional_errors().len(), 1);
```

Framed I/O and author error handling share one completed cleanup attempt.
A cleanup deadline is supplementary to the initiating failure; it cannot turn a definite service rejection into an ambiguous mutation.
If the caller drops a future during cleanup, terminal reuse can attempt cleanup again.
Cancellation-only pump shutdown and drop paths remain best-effort and do not expose a request-result error.

Connection loss releases author membership and snapshot participation according to server liveness policy.
Server failure handling preserves the listener for unrelated connections; ordinary logical-stream failure does not imply that the whole connection has closed.
The built-in server binds author, content, and snapshot streams to the session that admitted them.
Replacing a session on the same connection does not transfer authority to old streams, and their cleanup cannot close the replacement session or revoke its snapshot registration.

Snapshot subscriptions own their registrations; replacement/cancellation/drop cannot release a newer registration.
Native/browser-local tasks serialize requests independently of coordination notifications, allowing publication during a pending notification read.
Cancelling a notification wakes its waiter.
Browser reads retain their JavaScript promise across cancelled Rust waiters, since dropping a Rust future does not cancel a JavaScript read.
Dropping the final owner of a browser stream cancels both directions and releases their locks; dropping a clone does not cancel remaining owners.
Failed or cancelled browser establishment closes the partially established connection before fallback.
Explicit browser disconnect closes the underlying WebTransport session.
JavaScript-facing session values and their resource ownership belong to `sea-wasm` and `sea-typescript`, not this transport crate.

The native listener, server dispatch, archive routing, connection liveness, measurements, and shutdown policy belong to the separate [`sea-webtransport-server`](../sea-webtransport-server/) crate.

## Targets And Generated Bindings

The [WASM crate](../sea-wasm/README.md) owns shared session exports and feature-gated stack construction.
The [TypeScript package](../../packages/sea-typescript/README.md) owns generated artifacts, lazy loaders, and neutral application APIs.
This crate is a Rust library on both targets.
Its separate test-only `browser_lifecycle` cdylib supplies ownership controls for [physical-release browser regressions](../../tests/webtransport-browser/README.md#physical-connection-release).
Generate the package-owned web and Node artifacts from the repository root with:

```bash
pnpm --dir rust-service/packages/sea-typescript run build
```

Consumers import package entrypoints, not crate output paths.
The minimal remote configuration excludes local storage, sequencer, compression, and encryption dependencies.
All generated files are build artifacts and must not be edited.

## Optional `WebSocketStream` Fallback

The off-by-default `websocket-stream` Cargo feature adds socket primitives and explicit initial transport selection under `transport::browser_socket`.
`sea-wasm` and `sea-typescript` expose these through neutral sessions.
Strict modes require native `WebSocketStream`; explicit compatibility modes permit ordinary `WebSocket` in Node and browsers, at the cost of receive backpressure.
Generate the package-owned socket artifact from `rust-service/` with:

```bash
node packages/sea-typescript/scripts/build-wasm.mjs websocket
```

Select a transport policy through the package entrypoint:

```javascript
import { openRemote } from "@fluidframework/sea-typescript/internal/websocket";

const session = await openRemote(
  {
    mode: "PreferWebTransport",
    url: webTransportUrl,
    certificateHash: certificateSha256,
    websocketUrl: "wss://your-service.example/sea/websocket",
    timeoutMilliseconds: 5000,
  },
  document,
  {},
);
```

| Mode | Initial attempts, in order | Receive backpressure |
| --- | --- | --- |
| `WebTransport` | WebTransport only | Required |
| `WebSocketStream` | Native `WebSocketStream` only | Required |
| `PreferWebTransport` | WebTransport, then native `WebSocketStream` | Required |
| `WebSocket` | Ordinary WebSocket only | Unavailable |
| `PreferAvailable` | WebTransport, native `WebSocketStream`, ordinary WebSocket | Not guaranteed |

Each attempt gets its own timeout and is closed before fallback, so total selection can take two or three timeout intervals.
Teardown uses `WebSocketStream.close()` once, including when publication completes while a pooled content socket is still connecting.
Aborting and then closing the same unfinished handshake can crash the Chromium renderer.
Fallback permits any initial establishment error; it completes before Sea operations and never switches mid-session or replays requests.
Low-level `connect` is streaming-only; `connectOrdinary` opts into compatibility behavior, reported by `supportsReceiveBackpressure`.
Applications must accept the weakest guarantees their policy permits.
A streaming implementation must actually propagate reader demand to the network; API presence alone is not runtime validation.
Callers opting into automatic fallback must trust both endpoints: the WebTransport pin does not authenticate the independently configured WebSocket TLS proxy.
Only `wss:` URLs are accepted outside loopback; URLs cannot contain credentials, queries, or fragments.

A control socket owns a group, and each logical stream uses its own WebSocket and the group's fixed API choice.
Native `WebSocketStream` preserves independent receive backpressure; ordinary WebSocket cannot pause message delivery when the application stops reading.
Binary DATA records carry at most 64 KiB; FIN is directional EOF, not a WebSocket close.
Close before FIN is cancellation or failure, and closing the owner cancels every child.
Pending reads survive Rust waiter cancellation, and concurrent sends or receives on the same direction are rejected.

The ordinary adapter caps each socket's receive queue at 4 MiB and 256 messages and rejects individual messages larger than a 64 KiB DATA record plus its tag.
Overflow closes and fails the stream; it never silently drops bytes or reports clean EOF.
Slow consumers can therefore fail instead of slowing the sender, and must explicitly reconnect through the application's existing recovery policy.
Uploads throttle admission using `bufferedAmount`, allowing at most two maximum-sized records in the reported native send buffer; this does not restore receive backpressure.
Queue limits are per socket, not per connection, and do not bound already delivered messages, runtime/kernel buffering, or proxy memory.
Node's built-in client sends no Origin: direct local tests require the server's separate, default-off [loopback allowance](../sea-webtransport-server/README.md#optional-websocket-listener).

An awaited write is not a remote application acknowledgment; intermediary buffering is implementation-dependent.
WebSocket has no QUIC datagrams or built-in production authentication.
See the [server setup](../sea-webtransport-server/README.md#optional-websocket-listener) and [browser validation](../../tests/webtransport-browser/README.md#optional-websocketstream-validation).

## Validation

Run from `rust-service/`:

```bash
cargo test -p sea-webtransport --all-targets --all-features
cargo test -p sea-integration-tests --test session_composition network_factory_opens_independent_sessions_and_forwards_facets
cargo clippy -p sea-webtransport --all-targets --all-features -- -D warnings
RUSTDOCFLAGS='-D warnings -D missing_docs' cargo doc -p sea-webtransport --no-deps
```

The end-to-end browser setup is documented in the [browser harness](../../tests/webtransport-browser/README.md).
Tests cover framing, queue policy, native reliable/datagram signals, generated bindings, oversized fallback, mixed transports, and physical release.
The network factory regression uses a real listener and built-in host to check fixed document identity, independent sessions, reference and error forwarding, all session facets, and reuse of snapshot identities across clients through pass-through decoration.
