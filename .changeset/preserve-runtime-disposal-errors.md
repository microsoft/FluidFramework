---
"@fluidframework/container-loader": minor
"__section": fix
---
Preserve the error passed to runtime disposal

When a container is disposed with an error, the loader now passes the normalized error to the runtime so it retains the original error type and retry information when available.
