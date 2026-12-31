# Iteration 0021: consumers Report

Status: reviewed; coordinator validation recorded below
Branch: `rust-service-iteration-0021-consumers`
Worktree: `/workspaces/FluidFramework-rust-service-iteration-0021-consumers`
Base commit: `9a3ece8b98afb3fd62e9374bc22ae86910b7b69e` (clean kickoff verified by coordinator)
Final commit: None by delegate; coordinator owns validation and commit.
Agent or owner: Copilot consumers quality agent
Model and tool version: unknown; Rust pin 1.98.1
Instruction source: [consumers](instructions/consumers.md) at `9a3ece8b98afb3fd62e9374bc22ae86910b7b69e`
Session or transcript reference: none
Started and finished: 2026-12-31T00:51:26Z; finish unknown

Hypothesis: Correct final state can mask incorrect binding ownership, recovery selection or measurement attribution.
Reassess all four assigned packages, starting with ordered content and recovery.
Plan: coordinator-run focused selectors, package suites, canonical gates and extended generated-consumer checks.

## Outcome

Reassessed all assigned Rust packages, including unchanged helpers, binaries, the full composition matrix and counter.
Checked the generated consumers separately from native Rust tests. No production logic, dependencies or shared fixtures changed.
Source inspection supports the findings below; runtime acceptance is not claimed.

## Hypothesis Results

Supported. A default ceiling masks lost session-specific sizing. A wrapper can close an author before Rust sees invalid input.
The recovery probe checked rejection counters on the old connections but only awaited a receipt on the new ones.
A missing fixture can be replaced with another valid payload without changing the count.
The corresponding checks below isolate those cases. Rejected the hypothesis that ordinary counter replay alone satisfies snapshot replacement: the existing value 20 differs from its event delta 2.

## Deliverables and Commits

One uncommitted batch from the kickoff above, relative to `rust-service/`:

- `crates/sea-wasm/`: `README.md`, `src/bindings.rs`, `src/session.rs`, new `tests/generated.test.mjs`.
- `crates/sea-integration-tests/`: `README.md`, `tests/session_composition.rs`.
- `crates/sea-benchmarks/`: `README.md`, `src/lib.rs`, `src/main.rs`, `src/bin/checkpoint-no-reader.rs`, `src/bin/session-factory.rs`, `src/bin/storage-pipeline.rs`, `src/bin/presentation-native.rs`, `src/bin/presentation-native/streamed.rs`, new `tests/measurement_output.rs`.
- `examples/sea-counter/`: `README.md`, `src/main.rs`; this report.

## Validation Evidence

Independent review follow-up: `5d4c4edecb0` adds a pending and failing flush fixture. `cargo test -p sea-benchmarks --bin storage-pipeline` passed all three tests. The coordinator also distinguished opening-hint reuse from demand in Chromium and integrated the raw WASM cases into Mocha.

Coordinator validation at handoff: scoped formatting and `cargo test --locked -p sea-wasm -p sea-integration-tests -p sea-benchmarks -p sea-counter --all-features` passed (69 tests), with no Cargo lockfile change.
See [integration](integration.md) for combined checks and final disposition. The delegate's notes below describe the handoff before validation.

File inspection only by delegate; no command exits observed. Coordinator owns formatting and all execution.
Use guarded checkout and worktree-local `TMPDIR` for file fixtures. From `rust-service/`:

```sh
cargo fmt -p sea-wasm -p sea-benchmarks -p sea-integration-tests -p sea-counter
cargo fmt --all -- --check
cargo test -p sea-wasm --features memory,compression --lib -- --exact session::tests::batch_sizing_and_publication_use_the_wrapped_session_limit session::tests::body_load_keeps_the_selected_root_hint_and_event_suffix
cargo test -p sea-integration-tests --test session_composition -- --exact repeated_stress
cargo test -p sea-counter -- --exact tests::decodes_signed_big_endian_values_and_rejects_short_input
cargo test -p sea-benchmarks --all-features --tests -- --exact tests::fixtures_are_deterministic_and_distinct tests::distribution_reports_tail_and_sample_variance tests::payload_verification_accepts_reordering_but_not_duplicate_substitution tests::reopened_session_rejects_wrong_payloads_without_snapshots tests::cache_observations_reject_a_live_subscription tests::replay_checks_identity_receipts_payloads_and_complete_history tests::bounded_single_session_replays_in_order tests::acknowledgments_use_completion_window_not_submission_window tests::shedding_does_not_hide_other_errors_or_missing_acknowledgments streamed::tests::completed_failure_is_reported_while_other_roles_are_pending measured_rows_exclude_warmups_and_identify_the_timed_boundary
cargo clippy -p sea-wasm -p sea-benchmarks -p sea-integration-tests -p sea-counter --all-targets --all-features -- -D warnings
cargo test -p sea-wasm -p sea-benchmarks -p sea-integration-tests -p sea-counter --all-features
RUSTDOCFLAGS='-D warnings' cargo doc -p sea-wasm -p sea-benchmarks -p sea-integration-tests -p sea-counter --all-features --no-deps
node scripts/check-documentation.mjs
node --test scripts/benchmark-gates.test.mjs
```

No other Cargo package depends directly on these packages. Integrated checks per `DEVELOPMENT.md`, including `./test.sh --extended` and root `pnpm policy-check --path rust-service`.
After generating the memory package in the checkout under test, additionally run `node --test crates/sea-wasm/tests/generated.test.mjs` from `rust-service/`; this is not a Mocha selector.
No retained machine output. The CLI regression parses stdout in memory, not a performance dataset.

## Behavioral Contracts and Test Layers

### Reviewed boundary dispositions

Dispositions are proposed, subject to validation.
The owner column identifies the package; unqualified README quotes refer to that package's guide.
Validation labels refer to the commands above: N = native package tests, G = generated memory and browser gates, R = additional raw Node test, B = benchmark gate tests.
Each is requested, not reported as passed. Shared conformance checks substitutability, not a consumer's conversion, composition or measurement decisions.

See [reviewed boundaries](../quality-inventory.md#reviewed-boundaries) for the 31 rows from this report.

## Notable Events

| Type | Attempt or event | Evidence | Impact | Resolution or state | Reusable lesson |
| --- | --- | --- | --- | --- | --- |
| Inherited evidence invalidated | Checked 0020's handle test | `missing_snapshot_dependencies_do_not_publish` now uses typed identities | Old README promised incompatible handles | Replaced with document availability rule | Recheck actual consumer signatures before reusing rows. |
| Masked regression | Traced invalid append through TypeScript | `invokeAuthor` closes on error itself | Could not use that test for Rust closure | Added direct generated session test within owned crate | Bypass independent cleanup before asserting ownership. |

## Contract and Integration Friction

The existing generated Mocha harness is outside delegated paths. Direct coordinator messaging was unavailable; the crate-owned Node test uses the same generated memory artifact without modifying a shared fixture.
No extra transport limits inferred from a successful browser load. Normal content truncation and service-specific materialization remain permitted.

## Human Interventions

None.

## Measurements

Performance and size measurements not applicable. No dependency changes. Elapsed time unknown.

## Proposed Decisions

None. No change to shared semantics or benchmark definitions.

## Candidate Skills and Process Changes

No new skill. The existing instruction to isolate owner decisions applies to validation and cleanup by higher-level wrappers as well.

## Remaining Work and Risks

Coordinator to format, validate the batch including both new test files, reconcile rows with command results, and submit to independent review.
No new runtime defect established. No liveness mutations, timed campaigns, physical durability qualification or browser execution by delegate.
Retain any native or browser timeout evidence under `KNOWN_ISSUES.md`; a passing retry does not explain a failure.
