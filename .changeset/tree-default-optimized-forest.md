---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Use the optimized SharedTree forest by default

Tree-shaken default bundles omit the reference forest.
To keep using `ObjectForest`, the previous default, use `configuredSharedTreeBeta({ forest: ForestTypeReference })`.
