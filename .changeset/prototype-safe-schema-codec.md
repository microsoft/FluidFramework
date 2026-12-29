---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Preserve prototype-sensitive names in schema compatibility snapshots

Schema compatibility snapshots now preserve object field keys and schema identifiers named `__proto__`, including allowed-type references, when encoded and decoded through JSON.
Previously, these entries could be omitted, causing the decoded schema to differ from the original schema.
