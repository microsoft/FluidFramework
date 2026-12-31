# Iteration 0021 Retrospective

## What We Expected

Rechecking unchanged boundaries alongside ordered-tree and provider changes was expected to require more effort than incremental review.

## What We Observed

Five workstreams covered 218 boundaries rather than the planning estimate of 80-120. The user authorized one production repair. Independent review challenged four assertions, all addressed.

## Costly Issues and Dead Ends

For each substantial effort sink, record the trigger, attempted approaches, evidence that stopped the work, approximate impact, root cause if known, and prevention or faster diagnostic for next time. Use `none` only after reviewing all workstream notable-event tables.

[Integration](phase-2/integration.md) records missing TypeScript and Tinylicious dependencies, Clippy and formatting fixes. The [remote report](phase-2/remote.md) distinguishes a broken lease from a lease acquired by another owner. Fixed delays were insufficient for container readiness.

## Agentic Development Findings

Isolated file edits and coordinator-owned guarded checks kept source batches attributable. The generated-binding cases passed standalone but needed integration with the existing test runner. The independent review found that invoking a relevant test does not imply that the tested decision determines its result.

## Practices to Keep, Change, or Stop

Keep the nearest-test requirement and test fallback alternatives with distinct outcomes. Check service readiness before the provider suites. Use existing integration fixtures instead of standalone commands when they expose the same boundary.

## Durable Lessons

The [learning index](../../LEARNINGS.md) records the opening-versus-demand probe. The controlled release test captures cancellation locally.

## Open Questions

Actual provider outage behavior, power loss and intermittent native timeouts remain qualified by [known issues](../../../KNOWN_ISSUES.md). No new readiness or performance claim follows from these passing checks.
