---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Use the optimized SharedTree forest by default

Tree-shaken default bundles omit the reference forest.
Use `configuredSharedTreeBeta({ forest: ForestTypeReference })` to opt back in.
