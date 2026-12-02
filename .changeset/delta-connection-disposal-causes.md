---
"@fluidframework/container-loader": minor
"__section": fix
---

Preserve the cause of delta connection disposal

When a disconnect or NACK causes the loader to dispose of the delta connection, interrupted operations receive the normalized error and its retry information when available.
