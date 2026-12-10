---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Invalid `customMetadata` in `runTransaction`, `runTransactionAsync`, and `revertTo` no longer breaks the checkout

Passing non-serializable or non-object `customMetadata` to `TreeViewAlpha.runTransaction`, `TreeViewAlpha.runTransactionAsync`, or `TreeViewAlpha.revertTo` now throws a recoverable `UsageError` without putting the checkout into a broken state.
