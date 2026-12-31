# Iteration 0021: foundations Report

Status: reviewed; coordinator validation recorded below
Branch: `rust-service-iteration-0021-foundations`
Worktree: `/workspaces/FluidFramework-rust-service-iteration-0021-foundations`
Base commit: `9a3ece8b98afb3fd62e9374bc22ae86910b7b69e` (coordinator verified clean kickoff; approved source `b8b11f1f60af94c81d5b3f3d3e9ccad75d069f33`)
Final commit: None by delegate; coordinator owns validation and commits.
Agent or owner: foundations quality agent
Model and tool version: unknown; repository pins Rust 1.98.1
Instruction source: [foundations](instructions/foundations.md) at kickoff `9a3ece8b98afb3fd62e9374bc22ae86910b7b69e`
Session or transcript reference: none
Started and finished: 2026-12-31 00:51 UTC; finish unknown

## Outcome

Rechecked all five assigned crates, including the unchanged boundaries in the 0020 foundations inventory.
Found local gaps in ordered batch framing and repair, resource ownership, snapshot identity, file wakeups and settlement evidence.
The changes affect documentation, unit tests and assertions in the reusable conformance suites only.
The assessment is based on source and assertion inspection, not execution by the delegate.

## Hypothesis Results

Can a consumer-visible decision regress undetected?
Start with ordered identity and durable publication because they affect persisted dependencies, then recovery, resource lifetimes and the remaining factories and shared laws.
Yes. For example, `BlobStore::put_node` discards the missing identity, so an assertion on its error alone cannot tell whether `publish_node` returned the correct missing child to the sequencer.
Also, a blocking worker completion can wake a stream task even if the opening never notifies its reader list.
The tests below isolate these decisions without disabling any wakeups or altering storage behavior.

## Deliverables and Commits

One uncommitted batch. Paths under `rust-service/crates/`:

- `sea-core/src/{blob.rs,blob_tree.rs,node_batch.rs,policy.rs,factory.rs,factory/tests/policy_tests.rs,storage/tests.rs}`
- `sea-memory/src/document.rs`
- `sea-file/src/storage.rs`
- `sea-content-addressed/{README.md,src/storage.rs}`
- `sea-conformance/{README.md,src/lib.rs}`

The only other edit is this report. No change to manifests, locks, running code or shared fixture inputs.

## Validation Evidence

Coordinator validation at handoff: scoped formatting and `cargo test --locked -p sea-core -p sea-memory -p sea-content-addressed -p sea-file -p sea-conformance --all-features` passed (191 tests), with no Cargo lockfile change.
See [integration](integration.md) for combined checks and final disposition. The delegate's notes below describe the handoff before validation.

Commands for the coordinator from `rust-service/`, after checkout guards and scoped format write.
No terminal commands or mutations were run by the delegate. Test selectors below are the validation handoff, not passing results.
Keep file fixtures under a checkout-local target directory using the coordinator's command-local environment.

```sh
cargo fmt -p sea-core -p sea-file -p sea-memory -p sea-content-addressed -p sea-conformance
cargo test -p sea-core --lib --all-features -- incremental_identity_includes_every_chunk_in_order decoding_consumes_one_counted_node_and_rejects_truncation batch_payload_appends_canonical_nodes_or_leaves_the_prefix_unchanged exact_frame_count_and_first_occurrence_order single_root_reads_reject_missing_and_mismatched_first_items factory_and_dynamic_facets_preserve_identities_and_errors batch_permit_covers_duplicates_through_source_cancellation streamed_permit_precedes_input_and_preserves_read_and_source_errors view_batch_dependency_error_follows_only_a_fully_successful_prefix
cargo test -p sea-file --lib --all-features -- node_miss_identifies_the_absent_child_and_allows_ordered_retry streamed_upload_cancellation_and_short_input_do_not_publish opened_file_bodies_finish_after_shutdown_or_poison byte_offset_bounds_and_snapshot_lookup_survive_reopen_without_checkpoint event_resolution_checks_the_entire_frame_after_a_matching_prefix cursor_publication_failure_poisons_a_synced_batch_until_recovery publication_and_poison_wake_registered_readers_without_worker_wakes
cargo test -p sea-memory -p sea-content-addressed --lib --all-features -- blob_handles_check_document_provenance_and_closure trait_publication_and_resolution_validate_transitive_content
cargo test -p sea-memory -p sea-file -p sea-sequencer -p sea-compression -p sea-encryption --all-features -- conformance
cargo test -p sea-core -p sea-memory -p sea-content-addressed -p sea-file -p sea-conformance --all-features
cargo fmt --all -- --check
cargo clippy -p sea-core -p sea-memory -p sea-content-addressed -p sea-file -p sea-conformance --all-targets --all-features -- -D warnings
RUSTDOCFLAGS='-D warnings' cargo doc -p sea-core -p sea-memory -p sea-content-addressed -p sea-file -p sea-conformance --all-features --no-deps
node scripts/check-documentation.mjs
```

The conformance library requires caller tests. Its other direct dependents are `sea-postgres`, `sea-azure` and `sea-webtransport-server`.
Use `cargo test -p sea-postgres -p sea-azure -p sea-webtransport-server -p sea-sequencer -p sea-compression -p sea-encryption --all-features` for dependent suites.
Report optional service tests `conformance_and_recovery` and `conformance_across_segment_rollover` separately if configured; a skipped fixture is not provider evidence.
All other edits are private tests or comments, with no runtime change for other dependents.
Apply the charter's integrated workspace gates and root `pnpm policy-check --path rust-service`; retain any native connection timeout independently of retries.

## Behavioral Contracts and Test Layers


`Repaired` rows propose acceptance only after coordinator validation. The validation column identifies the owning suite or inspection; command status is recorded separately.
Unqualified prose quotes come from the named owner's crate README. Code paths refer to its `src/` unless qualified.
In particular, `sea-sequencer/src/session.rs` converts a direct miss to `UploadOutcome::Missing`, checks `resolve_position` before accepting snapshot dependencies, and publishes checkpoints separately.
`sea-webtransport/src/protocol.rs` consumes counted nodes; `sea-wasm/src/bindings.rs` sizes batches and reads single roots.
`sea-webtransport-server/src/resource_policy.rs` waits on both durable pressure stages.
Transport and binding tests exercise framing and conversion, not storage internals. Physical power loss is not simulated here.

See [reviewed boundaries](../quality-inventory.md#reviewed-boundaries) for the 55 rows from this report.

## Notable Events

Record an event when a hypothesis is falsified, three similar attempts fail, substantial effort is lost, human intervention is needed, a workaround appears, or a reusable technique is discovered.

| Type | Attempt or event | Evidence | Impact | Resolution or state | Reusable lesson |
| --- | --- | --- | --- | --- | --- |
| Evidence gap | Checked whether a stream task wake proves a storage wake | `common.rs` moves polling to a worker, whose completion has its own wake path | Consumer counts cannot isolate opening notification | Added an independent registration in `storage.rs` | Observe the owning notification before a scheduler can supply an alternative wake. |
| Documentation conflict | Compared staging advice with `publish_new` and the restart fixture | Existing names are skipped rather than terminal | Conflicting retry guidance | Removed the conflicting sentence | Check both collision paths, not just failed cleanup. |

## Contract and Integration Friction

The generic suites depend on concrete callers for execution. No new shared semantic choice, fixture, or workaround.

## Human Interventions

None.

## Measurements

No performance, binary size or dependency changes measured. Elapsed effort unknown.

## Proposed Decisions

None. Assertions exercise existing promises; they do not add a shared law or change an API.

## Candidate Skills and Process Changes

No new skill. When a task can wake through a join handle, isolate owner notifications with a separate registration.

## Remaining Work and Risks

Coordinator formatting, validation, commit mapping and independent review remain. No unreviewed assigned responsibility or known local repair deferred.
The work does not qualify physical power loss, establish a cause for the known native timeout, or certify external service availability.
