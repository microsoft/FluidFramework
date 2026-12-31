# Sea Content Addressed

`sea-content-addressed` stores immutable BLAKE3-addressed blobs and ordered nodes on a local filesystem.

`ContentStore` uses `BlobTreeNode` and the typed blob and node identities from `sea-core`.
Use a fresh root: older stores use the same `blobs` and `directories` paths but lack the required `.sea-format` marker for ordered nodes.
`ContentStore::open` synchronizes namespace bindings bottom-up from the canonical root through its filesystem before returning, including newly created ancestor names.
On Unix, synchronization stops before an ancestor on a different device; mount configuration remains outside the store's guarantee.
Initialization propagates creation, metadata, canonicalization, and synchronization failures rather than returning an incompletely initialized store.

## Blob Store

Use `sea_core::storage::BlobStore` and `ReferenceableStore` on `ContentStore` to obtain `storage::ContentHandle` evidence of availability.
The lower-level synchronous methods use identities instead of handles and validate node encoding but not child availability.

Trait methods verify all transitive children before publishing a node and the complete reachable tree when resolving an identity or checking availability.
Each verification visits shared subtrees once across all child positions.
The number of stored objects read depends on the reachable tree, not the request size.
An absent direct dependency of a new node is repairable.
A missing root resolves as absent, but a missing descendant of a published node indicates corruption.
Handles record canonical namespace provenance, do not retain writer ownership, and can be revalidated by a reopened compatible store.
An equal identity from a different namespace does not establish availability.

## Publication and Verification

Blob and node publication writes a same-directory temporary file, synchronizes it, atomically hard-links it to its identity path without replacing existing content, removes the temporary link, and synchronizes the destination directory before acknowledgement.
If another publisher or an interrupted attempt already owns a staging name, publication retries with a fresh name and leaves the existing file untouched.
The format marker follows the same rule, so an abandoned staging file does not block reopening.
After ordinary failures, publication removes only its own temporary file when possible.
An interrupted process can leave a temporary file, which the store does not currently collect.

Repeated publication verifies and reuses an existing immutable object only when its bytes match.
It synchronizes the containing directory before acknowledgement, including when a concurrent publisher installed the object.

Node encoding and identity validation are delegated to `sea-core`.
Reads enforce configured byte limits.
Ordinary blob reads trust published bytes without recomputing their identity; node reads still validate their encoding and identity.
Same-length corruption or a truncated blob can therefore be returned successfully.
Publication collision checks and transitive availability verification still check blob identities.
Consumers requiring content-address validation must verify the stored representation before decoding compression or encryption.

The async `BlobStore::open_blob` operation opens an independent file cursor and captures its length from that same handle.
It uses Tokio's blocking pool for opening and file reads, with at most 64 KiB in the file adapter's read buffer.
This standalone store has no factory-wide worker budget; `sea-file` uses its own shared admission budget instead.
An opened body owns its file independently of the store, sends no appended bytes, and fails if a subsequent short read cannot satisfy the declared extent.
Dropping the body stops further reads, but a dispatched blocking operation can retain its resources until completion.
The async byte-returning operation collects through this same body path.
Existing synchronous operations remain synchronous and require caller-provided execution isolation.

## Limits

The store retains all content; hosts own access control.
Durability claims depend on the host filesystem honoring file and directory synchronization.
Store paths are implementation details except for diagnostics and tests.

See [`src/lib.rs`](src/lib.rs) for the API and its integrity and error-path tests.
[`src/storage.rs`](src/storage.rs) covers closure, provenance, reopening, and missing-dependency classification.

## Validation

From `rust-service/`:

```bash
cargo test -p sea-content-addressed --all-targets --all-features
cargo clippy -p sea-content-addressed --all-targets --all-features -- -D warnings
RUSTDOCFLAGS='-D warnings' cargo doc -p sea-content-addressed --all-features --no-deps
```
