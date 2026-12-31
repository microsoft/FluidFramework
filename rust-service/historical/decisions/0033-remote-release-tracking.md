# Decision 0033: Preserve pending remote release across cancelled reopen

Status: accepted
Date: 2026-12-31
Iteration: 0021
Owners: User and iteration coordinator
Supersedes: none
Superseded by: none

## Context

[Iteration 0021](../iterations/0021/charter.md) originally authorized only documentation and test repairs.
The [remote audit](../iterations/0021/phase-2/remote.md) found that reopening a document removed the previous owner's release from the registry before waiting for it.
Cancelling the wait could leave a later reopen or shutdown unaware of pending work.

## Decision Drivers

A cancelled waiter must not transfer responsibility for completing provider cleanup to callers.
Preserve exclusive ownership and observable release failures without changing provider protocols.

## Options and Evidence

Documenting the limitation alone leaves correct operation dependent on the caller keeping an unrelated future alive.
Keeping the release discoverable while waiting preserves the same-factory guarantee.

## Decision

The user expanded the repair scope to preserve release tracking when a reopen is cancelled and to test that transition under controlled scheduling.
No other production change is authorized.

## Consequences

Later operations can still observe pending cleanup.
This does not change cross-factory fencing, guarantee provider availability or require a storage migration.

## Validation and Follow-Up

See the [remote regression evidence](../iterations/0021/phase-2/remote.md#validation-evidence).
Recheck cancellation if the registry or worker shutdown protocol changes.
