---
"@fluidframework/server-lambdas": minor
"@fluidframework/server-memory-orderer": minor
"@fluidframework/server-services-core": minor
"__section": fix
---

Scribe retains messages after a failed checkpoint, and the in-memory orderer reports unsaved messages

If a global checkpoint write fails without a local fallback, Scribe keeps the messages it needs to recover from the previous checkpoint.

Large message queues no longer overflow the call stack, and the in-memory orderer logs errors that it previously discarded.
When clients connect before document creation, Scribe now processes messages and responds to summary requests.

The orderer checks storage before retrying failed writes and retries only missing messages.
`hasPendingWork()` includes unconfirmed writes, and `close()` waits up to two seconds for writes before completing cleanup.
Lambdas that fail to start after `close()` are no longer scheduled to restart.
Handle a rejected promise if cleanup fails or messages are missing or have an unknown write outcome.
Broadcasts can continue after storage failures, so clients that load from storage may still be unable to catch up.
