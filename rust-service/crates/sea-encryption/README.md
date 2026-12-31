# Sea Encryption

`sea-encryption` transparently encrypts application-event payloads and blob leaves through `EncryptionSession<S, K, N>` using AES-256-GCM-SIV.
Each payload has an independent authenticated envelope; the wrapped session continues to own positions, blob-tree identities, snapshot lineage, operation recovery, cancellation, and backpressure.

## Envelope And Errors

The envelope authenticates its magic, format/algorithm versions, event-or-blob context, non-secret key identifier, nonce, and ciphertext.
The distinct contexts prevent swapping a stored event with a blob.
`ENVELOPE_OVERHEAD` is the fixed overhead; ciphertext length equals plaintext length.

| Failure | Classification |
| --- | --- |
| Malformed, truncated, context-swapped, or authentication-failing envelope | `CorruptEnvelope` / `Corrupt` |
| Missing key or nonce-source failure | `Unavailable` |
| Encryption failure or closed append authority | `Rejected` |
| Underlying session error | Original classification |

Historical-key lookup precedes authentication.
A structurally valid envelope naming an unavailable key returns `Unavailable`, including when that identifier was tampered with.
If the key is available, authentication rejects a changed identifier even when it resolves to the same key bytes.

## Keys And Nonces

`KeyProvider::active_key` selects new-write keys; `key_for_id` must retain all historical keys needed for reads.
`KeyId` is public; `EncryptionKey` redacts debug output and zeroizes on drop.
`OsNonceSource` uses the operating system's cryptographically secure random generator.
Injected sources must provide a fresh nonce per payload/key; deterministic sources are for tests only.

## Submission And Recovery

Each submission encrypts independently with a fresh nonce and is admitted under the current author membership.
Equal plaintext submissions are distinct events; the wrapper performs no committed-event lookup or ciphertext reuse.
Author operations are serialized across wrapper clones.
Append admission reserves FIFO order on first poll, so a later caller cannot overtake an already-waiting submission when the gate is released.
Cancelling a waiter before it acquires the gate consumes no nonce and does not revoke authority.
This also preserves ordering when an outer policy decorator hands off concurrent submissions.
An admitted append that fails or is cancelled leaves the wrapper terminal; a later append cannot bypass that state even when the inner session never received the cancelled request.
Close, or the next attempted append, drives inner closure and its durable departure barrier.
The departure record applies to announced memberships.
Uncertain writes are never blindly resubmitted to storage, and a rejection never triggers a retry.
Recovery follows the `SeaAuthorSession` contract: replay through the terminal departure to identify the accepted prefix, then transform only the unaccepted suffix for submission under a fresh session.

## Reads And Composition

The wrapper buffers one complete payload with no size limit; untrusted inputs need an outer limit.
Reads decrypt on poll without a background task or extra stream buffer.
Decryption errors do not rewind the underlying stream's delivery progress.
The body APIs deliberately use their materializing compatibility defaults over decrypted reads and loads.
No plaintext body is returned before authentication completes, and raw inner ciphertext bodies are not forwarded.

Membership metadata, ordered nodes, event metadata, and snapshot metadata pass through unchanged so the server can validate membership, ordering, and reachability.
Node batches preserve the inner frame limit and report missing children by stored identity.
For compression plus encryption, wrap an `EncryptionSession` in `CompressionSession` so compression processes plaintext first.
Snapshot identities and publisher participation/fences pass through unchanged, and loads decrypt the direct live suffix.
Blob identities and handles identify stored ciphertext; node references remain in that stored identity space.
Reusing a stored node preserves its identity. Encrypting an application names blob again can change every rebuilt ancestor.
Dropping a forwarded coordination stream revokes its underlying registration.

## Content identity and deduplication

Uploading the same plaintext twice normally produces different ciphertext and therefore different stored blob identities.
Rebuilding a tree with a new leaf identity also changes the identities of its ancestors.
If you already have a valid reference to unchanged content, reuse it instead of uploading the plaintext again.
This preserves the stored identity without encryption work or a search for matching content.
The [optional Fluid subtree reuse plan](../../SUBTREE_REUSE_PLAN.md) describes how the driver could preserve more of these references.

Two other options for blob uploads are independent of that driver work.
Neither is implemented or required by this crate:

- A bounded cache could map plaintext digests to stored identities within a document and key scope.
  Hits could avoid encryption and upload while references remain valid. Reuse would be visible to the store.
- A separate deterministic authenticated encryption policy could make equal inputs produce equal ciphertext within a defined scope.
  This would reveal equality even across independent uploads and would require its own confidentiality review.
  It is not a change to the fresh-nonce contract of this implementation.

Neither option applies to event submission. Equal event payloads remain distinct submissions.

## Validation

From `rust-service/`:

```console
cargo test -p sea-encryption --all-targets --all-features
cargo clippy -p sea-encryption --all-targets --all-features -- -D warnings
RUSTDOCFLAGS="-D warnings" cargo doc -p sea-encryption --all-features --no-deps
```

Tests cover session conformance, compression composition, nonce use, key rotation, terminal append failures, envelope corruption/context separation, and key redaction.
See [Development](../../DEVELOPMENT.md) for workspace validation and documentation requirements.
