# Iteration 0021 Charter

Status: active
Source commit: `b8b11f1f60af94c81d5b3f3d3e9ccad75d069f33`
Coordinator: Copilot SDK assistant. Local commits and final integration into rust-service approved; no push.

## Questions and Hypotheses

The user requested full reassessment of all 18 Cargo members including unchanged code.
Recheck [0020](../0020/quality-inventory.md) and its inherited evidence rather than assuming prior acceptance.
For each area below, could a consumer-visible decision regress unnoticed? Compare its contract with the closest assertion and isolate the decision with a focused check when necessary.

## Active Workstreams

Wave 1 runs concurrently from kickoff, without runtime prerequisites. Each owner writes only the listed package paths under rust-service and its report. Dependencies remain read-only.

| Owner | Writable packages | Responsibilities |
| --- | --- | --- |
| foundations | `crates/sea-core/`, `crates/sea-memory/`, `crates/sea-content-addressed/`, `crates/sea-file/`, `crates/sea-conformance/` | Ordered identity and availability, storage publication, archive reads, durability and recovery, resource policy, factories and shared laws |
| remote | `crates/sea-remote/`, `crates/sea-postgres/`, `crates/sea-azure/` | Journal replay and publication, provider fencing, ambiguous writes, ownership and recovery |
| sessions | `crates/sea-sequencer/`, `crates/sea-signals/`, `crates/sea-compression/`, `crates/sea-encryption/` | Dependency resolution, append settlement, checkpoint replay, snapshot election, delivery, relay lifetime and transform composition |
| transport | `crates/sea-webtransport/`, `crates/sea-webtransport-server/` | Framing, publication and prefetch, limits, transport adapters, host admission, cancellation, settlement and shutdown |
| consumers | `crates/sea-wasm/`, `crates/sea-integration-tests/`, `crates/sea-benchmarks/`, `examples/sea-counter/` | Binding conversion and ownership, composition, measurement correctness, snapshot and replay consumers |

The coordinator owns shared records, root guides and integration. Wave 2 independently reviews frozen integrated repairs and dispositions across the same scope before Phase 3.

## Deferred Scope

No member excluded. Estimate 80-120 boundaries and several hours plus checks, not a cutoff. Repair all localized documentation and test gaps; no redesign or behavior change authorized.

During review the user authorized one exception: [preserve remote release tracking across cancelled reopen](../../decisions/0033-remote-release-tracking.md).

## Shared Validation

Use [canonical gates](../../../DEVELOPMENT.md#canonical-rust-checks) by changed surface, including documentation and policy, focused tests, affected suites and direct dependents. Run extended validation for affected consumer boundaries. No additional gates or retained machine artifacts.

## Contract and Test Evidence

Report each owning decision, consumer, precise promise, nearest discriminating test and disposition in inventory format. Distinguish implementation diagnosis from shared laws and composition; justify omissions.

## Risks and Escalation

Start with recent ordered-tree changes and durable and remote publication, then cancellation and recovery before ordinary composition. Preserve timeout evidence per [known issues](../../../KNOWN_ISSUES.md).
Escalate ambiguity, redesign or coverage blockers without dropping independent review. Stop after complete accounting, validated repairs, independent review and Phase 3.
