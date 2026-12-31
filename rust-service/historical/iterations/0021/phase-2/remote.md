# Iteration 0021: remote Report

Status: reviewed; coordinator validation recorded below
Branch: `rust-service-iteration-0021-remote`
Worktree: `/workspaces/FluidFramework-rust-service-iteration-0021-remote`
Base commit: `9a3ece8b98afb3fd62e9374bc22ae86910b7b69e` (clean kickoff verified by coordinator)
Final commit: None by delegate; coordinator owns commits.
Agent or owner: Remote quality agent
Model and tool version: unknown
Instruction source: [Assignment](instructions/remote.md) at kickoff above
Session or transcript reference: none
Started and finished: 2026-12-31T00:51:26Z; finish unknown

## Outcome

Reassessed all three assigned packages, including unchanged implementation, trait defaults, service fixtures and the inherited 0020 and 0018 inventories.
No prior disposition in those inventories establishes the provider decisions below.
The initial audit changed contract prose and tests. The user subsequently approved one localized behavior fix for release tracking across cancellation.

## Hypothesis Results

Test whether provider fencing, publication and recovery decisions can regress independently of shared journal checks.
Plan: inspect promises and nearest assertions, then request focused Cargo cases, affected suites and charter checks through the coordinator.
Confirmed. A provider could lose offset fencing while still rejecting a revoked lease, and return fewer page rows without detecting length substitution.
An opening could trust stale handles with matching IDs even if cross-factory conflicts and round trips continued to pass.

## Deliverables and Commits

Initial batch: this report and `README.md` and `src/tests.rs` in each of `crates/sea-remote`, `crates/sea-azure` and `crates/sea-postgres`.
The approved follow-up changes `crates/sea-remote/src/storage.rs`, its crate guide and tests. The provider crates are unchanged in this follow-up.
No manifest, lockfile, fixture configuration or generated artifact edits.

## Validation Evidence

Independent review follow-up: `8112ee7161c` adds failed flush and failed reopen after cancellation. `cargo test -p sea-remote --lib tests::cancelled_reopen` passed both tests.

Coordinator validation at handoff: scoped formatting and `cargo test --locked -p sea-remote -p sea-postgres -p sea-azure --all-features` passed (26 tests), with no Cargo lockfile change.
See [integration](integration.md) for combined checks and final disposition. The delegate's notes below describe the handoff before validation.

File inspection only by delegate. Coordinator owns execution, result attribution and commit.
Cancellation red/green selector: `cargo test -p sea-remote --lib tests::cancelled_reopen_preserves_the_release_barrier -- --exact`.
Run with the new test against kickoff `storage.rs` and then the fixed file under an external deadline.
The kickoff implementation failed at the pending `flush` assertion (exit 101), not by timeout.
Restoring the fix passed the same single test (exit 0).
After waiting for both disposable services to become ready, `cargo test --locked -p sea-postgres -p sea-azure --all-features --no-fail-fast -- --ignored` passed all 14 cases with PostgreSQL 17 and Azurite 3.35.0 after the lease fixture correction and again after the cancellation fix.
The revised code borrows the entry through the wait and removes it before propagating the settled result, preserving prior release-error consumption.
Coordinator reported 25 default tests passed and 13 of 14 opt-in cases passed on disposable PostgreSQL 17 and Azurite 3.35.0 before the fixture correction.
`failed_segment_renewal_is_terminal_but_does_not_prevent_root_release` failed at the original line 176 because releasing a broken segment lease succeeded.
Rerun `cargo test -p sea-azure --lib tests::failed_segment_renewal_is_terminal_but_does_not_prevent_root_release -- --ignored --exact` before accepting the revised fixture.
The table gives proposed dispositions for integration; accept repairs only after verification.
Selectors below run from `rust-service/` with the coordinator's checkout guards:

- `cargo fmt -p sea-remote -p sea-postgres -p sea-azure` then `cargo fmt --all -- --check`.
- R: `cargo test -p sea-remote --lib tests::`. A: `cargo test -p sea-azure --lib tests::`. P: `cargo test -p sea-postgres --lib tests::`.
- AS: `cargo test -p sea-azure --lib -- --ignored tests::` with dedicated Azure/Azurite settings. Preserve any manifest-write timeout separately per `KNOWN_ISSUES.md`.
- PS: `cargo test -p sea-postgres --lib -- --ignored tests::` with a dedicated database and permission to create a schema.
- Individual cases use `cargo test -p PACKAGE --lib tests::NAME -- --exact` with `--ignored` after `--exact` for AS/PS.
- Complete affected and direct dependent suites: `cargo test -p sea-remote -p sea-postgres -p sea-azure --all-features`. These providers are the only workspace consumers of `sea-remote`; neither provider has another Cargo consumer.
  With service configuration also run `cargo test -p sea-postgres -p sea-azure --test service -- --ignored`.
- Integrated gates per `DEVELOPMENT.md`, including strict Clippy/rustdoc, build, documentation, scoped service tests and repository policy. No generated or transport contract changed.
  No machine-readable output requested. Default Cargo execution skips AS and PS; compilation is not live-service evidence.

## Behavioral Contracts and Test Layers


Unless noted, quotes are from the owning crate's `README.md`; named cases are in its `src/tests.rs`.
R uses a deterministic single-document provider. A uses local parsing and a loopback HTTP peer; AS and PS use provider operations directly because only the service enforces leases or database transactions.
`tests/service.rs` adds cross-factory composition and sequencer recovery; `conformance_and_recovery` and `conformance_across_segment_rollover` check shared laws, not individual provider branches.
No browser or generated client selects these providers directly.

See [reviewed boundaries](../quality-inventory.md#reviewed-boundaries) for the 23 rows from this report.

## Notable Events

Record an event when a hypothesis is falsified, three similar attempts fail, substantial effort is lost, human intervention is needed, a workaround appears, or a reusable technique is discovered.

| Type | Attempt or event | Evidence | Impact | Resolution or state | Reusable lesson |
| --- | --- | --- | --- | --- | --- |
| Masked rejection | Existing Azure invalid length grew into its neighbor | `read_batch` rejects overlap before reading headers | Could pass without the length check | Request one shorter record; separately embed a valid nested frame | Isolate one invalid condition per assertion |
| Cancellation | Followed `open_document` through its release wait | Registry removal survives cancellation | Pending release may escape later barriers | Initially deferred, then fixed under explicit approval with a controlled close result | Trace ownership of waiters across every suspension point |
| Fixture correction | Expected release failure immediately after lease break | Azurite accepted release; `AzureJournal::close` reports release errors, not the prior renewal error | Break alone cannot force the cleanup error path | Acquire a replacement segment lease before renewal. Check stale release conflict, release the replacement with its own ID, then reopen to prove root cleanup | Distinguish a broken lease from a conflicting owner |

## Contract and Integration Friction

`SeaView` checks availability before delegation, so snapshot and handle tests call components directly.
The cancellation observation concerns local release tracking, not an assertion that provider fencing can be bypassed.

## Human Interventions

The user approved expanding the original documentation and test scope to fix cancellation of a pending same-factory reopen.

## Measurements

No performance or dependency measurements applicable. Elapsed effort unknown.

## Proposed Decisions

The coordinator owns the approved scope-expansion decision record. No provider or shared trait changes.

## Candidate Skills and Process Changes

No new skill. Continue the existing independent-decision check for fixtures with multiple possible rejection paths.

## Remaining Work and Risks

Coordinator validation and independent review remain. The seven crate files and this report are the only intentional changes.
A real service is necessary for SQL rollback, lease, and conditional-write evidence; an emulator cannot establish availability-zone durability.
