# Sea Conformance

`sea-conformance` provides implementation-independent checks for `sea-core` storage and session contracts.
Call the suites from your implementation's async tests with a fresh factory per invocation.
For the session suite, supply two fresh memberships sharing an empty document.
The suites panic on contract violations; see [`src/lib.rs`](src/lib.rs) for generic bounds and panic conditions.

## Coverage

| Suite | Contract coverage | Consumers |
| --- | --- | --- |
| `run_view_conformance` | Exclusive opening, complete-tree publication, compatible handles after publication and reopening, distinct equal appends, snapshots, ordered bounded/live reads. | Memory and both file modes. |
| `run_snapshot_archive_conformance` | Exact/inclusive lookup, publication order, compatible handles, sparse bounds. | Memory and both file modes. |
| `run_session_conformance` | Explicit initialization, snapshot identity across publication, load and exact retry, live suffix delivery, distinct equal submissions, ordered replay, independent close. | Sequencer, compression, encryption. |

The optional PostgreSQL and Azure service tests also invoke all three suites.

`run_view_conformance` checks that a missing direct blob or node child is identified without publishing its parent and that repair permits retry.
Foreign handles, damaged published trees, backend-specific future bounds, resource lifetimes, runtime ownership, cancellation settlement, reconciliation failures, publisher fencing, ambiguity, corruption, and durability require implementation-local tests.
Do not infer those properties from the memory backend or a conformance-suite pass.

## Relationships and Limits

Cross-layer stacks belong to [integration tests](../sea-integration-tests/README.md).
Server tests cover native transports across storage modes; [TypeScript tests](../../packages/sea-typescript/README.md#validation) and the [browser harness](../../tests/webtransport-browser/README.md) cover generated bindings and browser lifecycle.

## Validation

From `rust-service/`:

```bash
cargo test -p sea-conformance
RUSTDOCFLAGS='-D warnings' cargo doc -p sea-conformance --no-deps
```
