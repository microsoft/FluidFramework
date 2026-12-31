---
"@fluidframework/container-runtime": minor
"__section": fix
---
Staged changes are reported correctly after rollback

When `orderSequentially` rolls back all staged changes, `hasStagedChanges` now returns `false` and the runtime emits `hasStagedChangesChanged` with `false`.
If earlier staged changes remain, `hasStagedChanges` stays `true` and no additional event fires.
