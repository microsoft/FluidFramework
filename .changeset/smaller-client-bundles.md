---
"fluid-framework": minor
"@fluidframework/azure-client": minor
"@fluidframework/odsp-client": minor
"@fluidframework/container-loader": minor
"@fluidframework/container-runtime": minor
"@fluidframework/tree": minor
"__section": other
---
Reduced the size of minified client bundles

Client packages now use native JavaScript private members for more of their internal state and methods.
This lets minifiers shorten those names without renaming public properties.
The size reduction depends on the application's imports and bundler; no application changes are required.
