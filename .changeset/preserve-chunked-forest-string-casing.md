---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Preserve the casing of ID-like strings in the optimized forest

When using `ForestTypeOptimized`, a string field now keeps its exact spelling even if it differs only in case from an ID already known to the tree.
