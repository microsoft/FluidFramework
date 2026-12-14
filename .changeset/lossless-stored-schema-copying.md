---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Preserve stored schema declarations when copying

Stored simple-schema copying preserves all supplied definitions, including definitions that can describe detached content even when unreachable from the root.
It also preserves allowed-type references without definitions, which permit no nodes of the missing type, and retains schema versions and persisted metadata.
