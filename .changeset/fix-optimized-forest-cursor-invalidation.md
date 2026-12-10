---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Fix reads that returned a fork's root before it was merged

When using `ForestTypeOptimized`, reading the original view's root could return a value set only on a fork.
For example, this could happen if you forked the view, ran a transaction on the original with a `nodeInDocument` precondition but no edits, and then replaced the fork's root.
