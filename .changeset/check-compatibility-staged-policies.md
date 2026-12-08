---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Honor staged upgrade policies when checking schema compatibility

`checkCompatibility` now uses the document configuration's staged upgrade policy to derive its initial stored schema and the client configuration's policy to determine which upgrades are permitted.
Previously, it ignored both policies and used restrictive defaults, which could produce incorrect compatibility results.
The comparison represents a document initialized from the supplied configuration, not its later upgrade history.
