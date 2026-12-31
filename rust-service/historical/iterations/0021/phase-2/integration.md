# Iteration 0021 Phase 2 Integration

Status: in progress
Integration branch: `rust-service-iteration-0021`
Iteration base commit: `9a3ece8b98afb3fd62e9374bc22ae86910b7b69e`
Integration commit: `327c4b6922d8052517bf9914c140d94044173b31` after independent review.

## Accepted Work

All five source commits share the kickoff and were merged together. Path inspection against kickoff confirmed ownership of the packages in the [charter](../charter.md) and each corresponding report.

| Branch suffix | Commit | Boundaries | Passed at handoff |
| --- | --- | ---: | ---: |
| [foundations](foundations.md) | ae6ef1ea888 | 55 | 191 |
| [remote](remote.md) | 7d8871c3294 | 23 | 26 plus 14 service cases |
| [sessions](sessions.md) | 539ca0d4656 | 44 | 139 |
| [transport](transport.md) | 3b0059a4f91 | 65 | 214 |
| [consumers](consumers.md) | 2476fb9c7f0 | 31 | 69 plus 8 benchmark-script cases |

The source reports record delegate observations at handoff. Coordinator results here supersede pending validation notes.

## Rejected or Deferred Work

No rejected batches or deferred repairs. The [inventory](../quality-inventory.md) distinguishes two reviewed exclusions from missing coverage.

## Conflict Resolution and Adaptation

No merge conflict. Clippy rejected similar channel names; renamed the input in the load-credit test.
The two standalone generated-binding cases passed with Node, but the extended harness did not select the new file.
Moved them to [the existing Mocha suite](../../../../tests/sea-integration-tests/src/test/wasmBindings.spec.ts) and reused its cleanup fixture. This supersedes the consumers report’s standalone command.
Biome required formatting the added test. No runtime change outside [Decision 0033](../../../decisions/0033-remote-release-tracking.md).

## Validation Evidence

Kickoff: `validate 0021 start`, `node scripts/check-documentation.mjs`, staged whitespace checks and `pnpm policy-check --path rust-service` passed in the primary checkout.
All six sibling checkouts started clean at the kickoff commit.
The coordinator verified a registered process task against the remote checkout, including branch, commit, status and lockfile.
Workers use file tools only; autonomous task access and cancellation isolation are not assumed.

The fresh integration checkout passed documentation checks but failed policy because TypeScript was not installed.
`pnpm install --frozen-lockfile --offline` restored local dependencies, both shared lockfiles remained unchanged and policy passed on 829 files.
This prerequisite check does not replace validation of integrated edits.

Passed `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --all-features -- -D warnings`, `RUSTDOCFLAGS='-D warnings' cargo doc --workspace --all-features --no-deps`, `cargo build --workspace --all-targets`, `node scripts/check-documentation.mjs` and root `pnpm policy-check --path rust-service`.
Native builds used `CARGO_PROFILE_DEV_DEBUG=0` for disk space.
The first `./test.sh --extended` passed native and browser checks but failed Tinylicious setup. Installing the separate Routerlicious workspace offline with its frozen lockfile resolved that prerequisite.
The extended gate passed after restoration and again after adapting and formatting the binding tests: native tests, generated packages, package-owned tests, integration, benchmark correctness and Chromium matrix.
No shared lockfile changes or retained measurement artifacts.
The provider fixtures required readiness checks rather than a fixed delay. After correcting the Azurite lease fixture all 14 opt-in tests passed, including after the release fix.

## Contract and Regression Review

[Remote storage](../../../../crates/sea-remote/README.md) promises that cancelling a reopen leaves release tracked.
The controlled test failed against kickoff because flush skipped the outstanding release, and passed with the registry entry retained across the wait.
The [inventory](../quality-inventory.md) maps each decision to its promise and evidence. Conformance tests cover substitutability, not queue ownership, provider transactions or wire framing.

## Cross-Workstream Findings

Stored identities cross the publication, transform and transport boundaries. Frame limits, cancellation and dependency validation must be checked at each distinct owner; a successful round trip does not establish each decision.

## Independent Review

A fresh read-only reviewer inspected the integrated snapshot `4eae090a068` against kickoff across all 18 members, sampling assertions rather than replaying the entire audit.
It confirmed the scope of the release fix but identified four insufficient checks.

- Remote `8112ee7161c`: holding a release pending did not prove failed flush or failed reopen. Both now check the exact error and provider open count, including retry after the failed reopen.
- Consumers `5d4c4edecb0`: an immediately successful memory flush could mask a missing call. The pipeline test now controls completion and failure independently of shutdown.
- Transport `616997b83cc`: clone disposal and EOF did not prove pending promise retention. The WASM example drops a waiter; the browser verifies both queued chunks arrive in order.
- Coordinator: a demand fallback could return identical content if the initial hint were lost. Opening before publication distinguishes the original stream from a later successful snapshot lookup.

All three follow-up commits merged without conflict. Both focused cancellation tests, all three pipeline tests, the WASM example check and the two explicit Mocha binding cases passed.
The final formatting, strict Clippy, rustdoc, all-target build and extended gates passed again, including 636 native tests and Chromium's `pending-receive` evidence.

## Artifact Check

All five reports and 218 unique rows accounted for. No active worker commands or temporary process tasks remain.
For each suffix below, the branch was `rust-service-iteration-0021-<suffix>` and the checkout was `/workspaces/FluidFramework-rust-service-iteration-0021-<suffix>`.
The coordinator checked exact paths, branches, empty tracked and untracked status, and ancestry in `327c4b6922d`.
Only ignored Cargo targets remained; no required evidence depended on them.
Normal worktree removal succeeded for foundations `ae6ef1ea888`, remote `8112ee7161c`, sessions `539ca0d4656`, transport `616997b83cc` and consumers `5d4c4edecb0`.
All five directories and registrations were absent afterward.
The integration checkout remains required until the final local fast-forward and must then pass the same checks.
