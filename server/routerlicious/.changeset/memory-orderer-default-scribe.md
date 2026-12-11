---
"@fluidframework/server-memory-orderer": minor
"__section": fix
---

The in-memory orderer's scribe now processes documents that clients connect to before the documents are created

Previously, when a client connected to a document that had not been created, the in-memory orderer started scribe with sequence state that did not match the first sequenced message.
Scribe then rejected and skipped every message for that document.
It persisted no messages or checkpoints, never acknowledged or rejected summaries, and left messages waiting in the in-memory queue.
Scribe's default state now matches the in-memory orderer's default deli state and the scribe lambda factory's default, so scribe processes these documents in the same way as created documents.
Documents that were created before clients connected are unaffected.
