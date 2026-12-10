---
"@fluidframework/aqueduct": minor
"@fluidframework/container-loader": minor
"@fluidframework/container-runtime": minor
"@fluidframework/runtime-utils": minor
"__section": other
---
Reduce repeated work when processing ops and creating data stores

Op processing avoids unnecessary allocations in handle detection, quorum updates, and garbage collection telemetry.
Compatibility checks reuse validated versions, and Aqueduct reuses runtime classes when creating data stores.
These optimizations preserve configuration defaults, request routing, and garbage collection behavior.
