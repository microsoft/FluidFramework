---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Preserve stored schema definitions for detached content

Copying a stored simple schema now preserves definitions that are unreachable from the root and allowed-type references without definitions.
Such references permit no nodes of the missing type.
Stored-only copying also rejects view-only staging annotations and unknown optional-field settings in all definitions, including unreachable ones.
