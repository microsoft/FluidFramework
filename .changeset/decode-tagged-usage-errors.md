---
"@fluidframework/telemetry-utils": minor
"@fluidframework/tree": minor
"__section": feature
---
Decode tagged SharedTree usage errors without loading explanations in the normal application bundle

Three SharedTree checkout errors now report a diagnostic code instead of their previous message.
They remain usage errors. Use the `errorType` rather than matching prose when classifying errors.
To decode a code locally, import `lookupUsageError` from `@fluidframework/telemetry-utils/beta/usageErrorDiagnostics` in the same version as the client that produced the error.
