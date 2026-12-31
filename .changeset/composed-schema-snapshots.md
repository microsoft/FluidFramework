---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Snapshot composed document schemas separately from view configurations

The alpha APIs `exportStoredSchemaSnapshot`, `importStoredSchemaSnapshot`, and `checkStoredSchemaCompatibility` record actual stored schema states and compare them directionally against explicitly configured clients.
They retain all stored definitions, including those needed by detached content, unresolved allowed-type references, and application-defined schema versions.
View snapshots still do not restore staged upgrade policies or upgrade token identities.
