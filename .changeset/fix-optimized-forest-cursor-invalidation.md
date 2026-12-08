---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Fix stale reads when using the optimized forest

Fixes incorrect reads and out-of-bounds edits when working with forked trees using `ForestTypeOptimized`.
