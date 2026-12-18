---
"@fluidframework/server-memory-orderer": minor
"__section": fix
---

The in-memory orderer handles large backlogs and reports unsaved messages

Large message queues no longer overflow the call stack, and the orderer logs errors that it previously discarded.
When clients connect before document creation, Scribe now processes messages and responds to summary requests.

The orderer checks storage before retrying failed writes and retries only missing messages.
`hasPendingWork()` includes unconfirmed writes, and `close()` waits up to two seconds for writes before completing cleanup.
Lambdas that fail to start after `close()` are no longer scheduled to restart.
Handle a rejected promise if cleanup fails or messages are missing or have an unknown write outcome.
Broadcasts can continue after storage failures, so clients that load from storage may still be unable to catch up.
