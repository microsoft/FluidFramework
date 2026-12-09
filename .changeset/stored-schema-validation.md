---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Reject view-only settings in stored-schema conversion

Stored-only simple-schema conversion now rejects staged optionality and unknown optional-field settings when encountered, including explicit `false` markers.
These settings describe view schemas and must not be interpreted as stored-schema declarations.
