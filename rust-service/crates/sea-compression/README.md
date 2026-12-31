# Sea Compression

`sea-compression` transparently compresses application-event payloads and blob leaves through `CompressionSession<S>`.
The wrapped session continues to own event positions, blob-tree identities, snapshot lineage, operation recovery, cancellation, and backpressure.

## Behavior

- Each logical payload is stored as one complete zlib frame, so events and blobs can be decoded independently.
- Deterministic encoding does not deduplicate submissions; each submit is a new event.
- Reads decode application events on poll and preserve source progress even on decoding errors.
  Dropping the reader stops further wrapper work; no background task or additional stream buffer is used.
- Loads preserve the selected snapshot identities and decode the live suffix.
  Body APIs use the materializing compatibility defaults over decoded reads and loads, never raw inner bodies.
- Malformed, truncated, and extended frames produce `ErrorKind::Corrupt`.
- Compression and decompression buffer one complete payload and do not impose a decoded-size bound.
  Untrusted inputs therefore need a limit in another layer.
- Underlying store errors retain their original `ErrorKind`; local encoding failures are `Rejected`.

## Stored Identities and Coordination

Content identities refer to the encoded stored bytes, not plaintext hashes.
Membership metadata, ordered nodes and their references, and snapshot metadata pass through unchanged so the server can validate membership and reachability.
Node batches preserve the inner frame limit and report missing children by stored identity.

The wrapper forwards snapshot publication, publisher participation, fences, and revocation unchanged.
Dropping a forwarded coordination stream revokes its underlying registration.

## Use

For compression plus encryption, wrap an encrypted session in `CompressionSession` so compression processes plaintext first.

```rust
use sea_compression::CompressionSession;

# let session = ();
let compressed = CompressionSession::new(session);
```

## Validation

From `rust-service/`, run `cargo test -p sea-compression`.
Tests cover session conformance, decoding errors, replay, and independent close.
See [Developing `sea-compression`](DEV.md) for all-feature, lint, and documentation checks.
