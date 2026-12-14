---
"@fluidframework/container-loader": minor
"__section": fix
---
Close containers when a new connection reveals incompatible history

The loader now closes a container when it detects that a new connection's join op contradicts history the container knew before connecting.
The container's existing `closed` event reports a non-retryable `fileOverwrittenInStorage` error.
This avoids leaving affected containers waiting for a connection that cannot complete safely.
