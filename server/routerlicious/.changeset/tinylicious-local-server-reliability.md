---
"tinylicious": minor
"@fluidframework/server-local-server": minor
"__section": fix
---
Improve local document reads, storage reliability, and shutdown

Tinylicious now reads in-memory ops by document, removes summarized ops, and reads only the requested summary path.
Concurrent readers no longer see partially written Git objects.
On-disk storage now supports checkpoints and reports write failures.

Tinylicious and the local server now disconnect clients and close document orderers during shutdown.
Cleanup failures can cause `close()` to reject, and Tinylicious limits how long it waits for each shutdown step.
Dispose containers before closing the local server to avoid reconnection attempts.
