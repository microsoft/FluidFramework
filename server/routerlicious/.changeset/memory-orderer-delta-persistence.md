---
"@fluidframework/server-memory-orderer": minor
"__section": fix
---

The in-memory orderer now retries, verifies and reports failed writes of sequenced messages

Previously, when writing sequenced messages to the deltas collection failed four times, the in-memory orderer stopped persisting messages for that document without reporting it.
Pending-work checks and close still reported success.
A write that committed before reporting failure, or that committed only some messages, could also leave duplicate messages after the retry.

The in-memory orderer now handles failed writes as follows:

- Before retrying a failed write, it reads the messages back and writes only those that are missing.
  A stored message that differs from the sequenced message, or more than one stored message with the same sequence number, stops persistence for the document.
- Errors that are declared retryable by their producer (a retryable `NetworkError`) are retried until the write succeeds or the orderer closes.
  Locally computed waits are capped at 30 seconds; a longer `retryAfterMs` from the error is honored.
  Other errors keep the previous budget of four attempts.
- Writes for a document run one at a time, in sequence order.
  With asynchronous stores, a backlog of more than 1000 messages is now written one batch after another instead of concurrently.
- `hasPendingWork` reports sequenced messages that are not yet persisted, including after persistence stops for a document.
- `close` waits up to 2 seconds for sequenced messages to be persisted.
  It then rejects if any were not persisted, listing which were not persisted and which have an unknown outcome because their write was still in progress.
  A write that is still in progress is not cancelled; its eventual result is only logged.
- `close` still closes the remaining lambdas and queues if closing one of them throws.
  It then rejects with that error, or, if several steps failed, with an error that lists them all in its `errors` property.

After persistence stops for a document, the orderer still sequences and broadcasts its messages, as before.
Those messages are not persisted, so clients that load the document from storage cannot catch up past them.
Messages waiting to be persisted are held in memory, so memory use grows while storage is unavailable.
