# Iteration 0021 Skill Review

## Evidence Reviewed

Reviewed the quality and coordination instructions at kickoff, the [five workstream reports and integration results](phase-2/integration.md), [retrospective](retrospective.md) and [0020 triggers](../0020/skill-review.md#next-review-triggers).

## Candidate Skills or Changes

Workers proposed independent peers, owner-specific wakeups and bypassing wrapper validation. Fresh review found fallback masking even where topical tests existed. The existing discriminating-test requirement covers these cases.

## Decisions

Keep the concrete state-change example in the learning index. Reject a separate skill for these fixtures. Defer autonomous task scheduling changes: coordinator-run tasks do not prove delegate isolation. No conflicting execution evidence, repeated stale handoff or short browser path issue warranted a new rule.

## Applied Changes

Added the [learning observation](../../LEARNINGS.md) and linked its validation. No skill, template, gate or policy change. The package harness already documents the separate Routerlicious install.

## Next Review Triggers

Revisit if a later review finds the same masking mechanism despite a controlled alternative, or if tool scheduling or cancellation evidence changes.
