# Iteration 0021: foundations Instructions

Status: active
Branch: `rust-service-iteration-0021-foundations`
Iteration source commit: `b8b11f1f60af94c81d5b3f3d3e9ccad75d069f33`
Owner: foundations quality agent
Report: `rust-service/historical/iterations/0021/phase-2/foundations.md`
Required environment: Pinned Rust 1.98.1. Use the assigned sibling worktree only.

## Assignment

Ordered identity and availability, storage publication, archive reads, durability and recovery, resource policy, factories and shared laws.
Reassess all consequential boundaries including unchanged code under the [charter](../../charter.md). Can a consumer-visible decision regress without the nearest test detecting it?

For simplification work, edit first and return a frozen uncommitted patch with its base, snapshot identity, tracked and untracked contents, and focused check results.
The coordinator owns assembled checkpoint acceptance; do not commit candidate source changes or seek a separate per-worker approval.

## Ownership

Only `crates/sea-core/`, `crates/sea-memory/`, `crates/sea-content-addressed/`, `crates/sea-file/`, `crates/sea-conformance/` relative to rust-service and the assigned report. All dependencies read-only; no shared fixture or manifest changes.

## Terminal Access

Workspace /workspaces/FluidFramework. Coordinator owns all shell access and validation. Return one file batch and pause for coordinator checks; no autonomous command access. Coordinator tasks sea-0021-foundations-{fmt,test} retain per-run output in the session folder.

Follow the coordination skill's Terminal Coordination and Execution Isolation Recovery sections.
Separate worktrees and execution-subagent IDs do not provide terminal isolation.

- Verify actual delegate tool discovery (`tool_search` when required) and assigned registered-task invocation through `run_task` before promising autonomous edit/test loops.
- If only the coordinator has task access, use parallel file audit/edit batches; return required checks immediately after each edit batch and pause further edits until the coordinator runs task validation, returns attributable results, and re-dispatches. This does not require delegate foreground-terminal access or whole-workstream serialization.

Use assigned process tasks through `run_task` for focused checks and file tools for searches and edits.
Do not edit shared task configuration, run the same task concurrently, or treat an already-running task as a new check.
Return independent batch-ready commands to the coordinator for compound tasks with parallel dependencies; do not defer required immediate post-edit validation to make a batch.
Retain fresh attributable results for each invocation; completed-task output retrieval alone may be blank.

Do not call `run_in_terminal`, including through execution subagents, without exclusive shared-terminal ownership across the parent chat and all descendants.
If task access is unavailable, request a coordinated command turn and record unverified requirements rather than claiming validation passed.
Do not return shared-terminal ownership while a one-shot command remains unresolved.
Record asynchronous server terminal IDs separately and never reuse them for workstream commands.

Use command-local paths and environment, execution-time cwd assertions, and expected branch, HEAD, and status guards.
On foreign output, unexplained exit 130, or ambiguous completion, stop the affected execution route, preserve evidence, and return control to the coordinator for recovery.
Do not retry concurrently, cancel an unverified terminal owner, or report an inconclusive check as passing.

## Expected Evidence

Supply ten-column inventory rows relative to the inventory with links to your report, precise contracts, named discriminating tests, isolated decision and trigger. Explain distinct wider evidence or why a local test is impractical. No machine artifacts.

## Validation

Follow charter gates. Return exact focused selectors, affected suites and dependent checks. Coordinator verifies checkout, lockfiles and outcomes. No liveness mutations.

## Escalation and Stopping Conditions

No review cutoff. Repair all localized documentation and regression gaps. Report shared semantics, behavioral defects, redesigns and blockers immediately; continue independent inspection. Finish after full coverage and validation.

## Reporting Requirements

Use the generated workstream report. Record failed approaches, substantial effort sinks, human interventions, undocumented workarounds, cross-workstream dependencies, and candidate reusable skills while work occurs.
