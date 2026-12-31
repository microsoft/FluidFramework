# Iteration 0021: transport Report

Status: reviewed; coordinator validation recorded below
Branch: `rust-service-iteration-0021-transport`
Worktree: `/workspaces/FluidFramework-rust-service-iteration-0021-transport`
Base commit: `9a3ece8b98afb3fd62e9374bc22ae86910b7b69e` (coordinator verified clean kickoff from `b8b11f1f60af94c81d5b3f3d3e9ccad75d069f33`)
Final commit: None by worker; coordinator owns validation and commits.
Agent or owner: Copilot transport quality agent
Model and tool version: unknown; workspace pins Rust 1.98.1
Instruction source: [transport](instructions/transport.md) at `9a3ece8b98afb3fd62e9374bc22ae86910b7b69e`
Session or transcript reference: none
Started and finished: 2026-12-31T00:51:26Z; finish unknown

## Outcome

Reassessed both assigned crates, including unchanged code, against the [charter](../charter.md).
The review identified gaps in the evidence for peer negotiation, batch retries, recovery credits, signal routing, upload failure, namespace selection, reconnect grace and listener shutdown.
The changes affect tests and documentation only. No behavior change, public signature change or shared fixture was needed.

## Hypothesis Results

Initial hypothesis: cancellation or settlement could lose a resource despite successful end-to-end traffic.
Supported as an evidence gap, not a demonstrated production failure.
For example, checking membership after cleanup cannot distinguish prompt signal and snapshot release from release after author grace.
The new test observes succession and signal re-registration while cleanup is pending.
By contrast, the [0020 cleanup deferral](../../0020/phase-2/transport.md#shared-client-and-wire-contracts) is superseded:
the current framed stream appends cleanup failures and the mutation layer classifies the initiating timeout.
The original intermittent native connection timeout remains unattributed; preserve first-failure evidence on recurrence.

## Deliverables and Commits

One uncommitted batch based on the kickoff above. In addition to this report:

- `crates/sea-webtransport/README.md`, `src/client/mod.rs`, `src/client/deadline_tests.rs`, `src/protocol.rs`, `src/native.rs`, `src/native_load.rs` within the client crate.
- `crates/sea-webtransport-server/src/server.rs`, `src/protocol/host.rs`, `src/protocol/dispatch.rs`, `tests/document_host.rs` within the server crate.

No new files, generated outputs, dependencies or lockfile edits by the worker.

## Validation Evidence

Independent review follow-up: `616997b83cc` adds a dropped receive waiter in the WASM lifecycle example and two-chunk Chromium probe. The extended gate reported `pending-receive`.

Coordinator validation at handoff: scoped formatting and `cargo test --locked -p sea-webtransport -p sea-webtransport-server --all-features` passed (214 tests), with no Cargo lockfile change.
See [integration](integration.md) for combined checks and final disposition. The delegate's notes below describe the handoff before validation.

Source inspection only by the worker; no shell, task, mutation, or passing command result claimed.
The coordinator owns `sea-0021-transport-fmt` and `sea-0021-transport-test`, including identity and lockfile checks.
Run the following from `rust-service/` after scoped formatting, keeping the default Cargo target serial:

```text
cargo test -p sea-webtransport --lib --all-features -- --exact client::tests::batch_limit_uses_the_smaller_opening_ceiling protocol::tests::both_opening_directions_reject_inconsistent_peer_limits native::tests::batch_deadline_splits_only_immutable_multi_node_uploads native::tests::batch_deadline_stops_after_three_bisections_even_with_multiple_nodes_left native::tests::a_different_hint_leaves_the_opening_load_for_a_matching_caller native::loading::consumption_returns_exact_channel_credit_but_terminal_markers_do_not client::deadline_tests::signal_pump_falls_back_only_on_explicit_nonadmission
cargo test -p sea-webtransport-server --lib --all-features -- --exact server::tests::batch_rejects_an_unretrievable_suffix_before_dispatch server::tests::refused_upload_still_requires_a_complete_body_before_reuse server::tests::rejected_streamed_upload_drains_only_its_remaining_body server::tests::storage_flush_timeout_and_failure_never_report_drained protocol::host::tests::connection_loss_releases_signals_and_nomination_before_author_grace protocol::dispatch::tests::buffering_a_truncated_reader_reports_failure_instead_of_partial_content
cargo test -p sea-webtransport-server --test document_host --all-features -- --exact direct_sessions_preserve_typed_capabilities_and_errors_across_backends
cargo fmt -p sea-webtransport -p sea-webtransport-server -- --check
cargo clippy -p sea-webtransport -p sea-webtransport-server --all-targets --all-features -- -D warnings
cargo test -p sea-webtransport -p sea-webtransport-server --all-features
RUSTDOCFLAGS='-D warnings' cargo doc -p sea-webtransport -p sea-webtransport-server --all-features --no-deps
cargo test -p sea-integration-tests -p sea-benchmarks -p sea-wasm --all-features
node scripts/check-documentation.mjs
```

Expect 7, 6 and 1 focused tests respectively. The integration coordinator owns workspace gates including `./test.sh --extended` for the platform evidence and repository-root `pnpm policy-check --path rust-service`.
No retained machine-readable outputs requested.

## Behavioral Contracts and Test Layers

`C` is `sea-webtransport`, `S` is `sea-webtransport-server`.
Quotations are from the indicated owner's `README.md` unless another source is named.
The validation column points to this report's selectors and checks, not an assertion that commands ran.
`repaired` is proposed for integration only after those checks pass.
Focused checks are local to the named crate, including public host tests in its `tests/` directory.
Storage, sequencer and relay conformance cannot distinguish wire admission, routing, deadline or stream ownership failures.
The native network factory integration test adds real shared-host and pass-through composition; JavaScript promises and socket buffers require the generated and platform layers.

See [reviewed boundaries](../quality-inventory.md#reviewed-boundaries) for the 65 rows from this report.

## Notable Events

Record an event when a hypothesis is falsified, three similar attempts fail, substantial effort is lost, human intervention is needed, a workaround appears, or a reusable technique is discovered.

| Type | Attempt or event | Evidence | Impact | Resolution or state | Reusable lesson |
| --- | --- | --- | --- | --- | --- |
| Prior hypothesis rejected | Rechecked the deferred cleanup classification | `FramedStream::cancel_on_error` and the author, snapshot and content cleanup tests above | The old deferral no longer describes the checkout | No duplicate repair | Check the initiating reason and secondary failures separately. |
| Masked decision | Checked path selection with both recipe and raw readers | The previous durable reopen used the same recipe twice | An extra path suffix could go undetected | Added direct namespace lookup for both file modes | Use an independent consumer when symmetric errors cancel. |
| Documentation mismatch | Compared retry and stream prose with both endpoints | Bounded immutable batch retries coexist with no mutation retries; server author dispatch can overlap | Blanket prohibitions obscured valid behavior | Qualified the client guide | Distinguish the client's strategy from the server's admission rules. |

## Contract and Integration Friction

The server checks the complete unsolicited frame against 256 KiB; the client pump separately checks payload length and the negotiated ordinary frame limit.
The sender's complete-frame ceiling is not evidence of identical receiver rejection.
No change to peer acceptance is proposed. Revisit if independent receiver enforcement is required.
The core policy, file pressure observation, sequencing and JavaScript ownership remain with their respective owners.

## Human Interventions

None during this workstream.

## Measurements

No performance campaign or dependency change. Elapsed effort, token counts and final formatted size unknown.

## Proposed Decisions

None. No shared behavior or API change.

## Candidate Skills and Process Changes

No new skill. When both sides use one helper, test also with a raw peer or independent backend to avoid symmetric false positives.

## Remaining Work and Risks

Only the listed edits remain for coordinator formatting, validation, integration mapping and independent review.
No liveness mutation was attempted. If a native open times out, retain the first failure, opening trace and worker timing per `KNOWN_ISSUES.md`; do not infer a cause from a rerun.
The platform gate, not the focused Cargo suite alone, establishes browser behavior.
