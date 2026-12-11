---
"tinylicious": minor
"__section": fix
---
Tinylicious stays responsive and uses less memory in long-running sessions

Tinylicious previously slowed down and used more memory the longer it ran, which could cause timeouts in large test runs.
It also had problems starting up with on-disk storage and when shutting down.
The following issues have been fixed:

- Fetching a document's ops no longer takes longer as the server accumulates ops from other documents.
- Ops that are no longer needed are now removed from memory instead of being kept for the lifetime of the server.
- Clients can now connect when ops are stored on disk (when `db.inMemory` is `false`).
- When storing data on disk, Tinylicious now waits for writes and deletes to finish and reports failures, instead of continuing before they complete.
- Stopping Tinylicious now also closes its documents' orderers and its database, and waits a bounded amount of time for open connections to close.
- Tinylicious now exits with an error code after an uncaught exception, instead of reporting a clean exit.
- Failed requests now log the underlying error on the server without changing HTTP response status codes or bodies.
- Fetching one file from a summary no longer traverses unrelated subtrees.
