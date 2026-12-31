---
"@fluidframework/server-routerlicious-base": minor
"__section": fix
---

Generate document creation responses only after storage succeeds

Document creation waits for storage to succeed before generating a creation token or caching session information.
Failed creation requests no longer update the session cache.
Legacy document ID responses and token and discovery responses keep their existing formats.
