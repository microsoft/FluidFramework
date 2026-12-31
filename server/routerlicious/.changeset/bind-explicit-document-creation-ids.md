---
"@fluidframework/server-routerlicious-base": minor
"@fluidframework/server-services-shared": minor
"__section": fix
---

Require document-scoped tokens for caller-selected document IDs

When `alfred:enforceServerGeneratedDocumentId` is `false`, creating a document with an explicit `id` requires a token whose `documentId` matches that ID and whose scopes include `doc:read` and `doc:write`.
Caller-selected IDs must be strings and cannot contain path separators, a colon, or be `.` or `..`.
Creation with an omitted or empty ID continues to use a server-generated ID.
When server-generated IDs are enforced, the supplied ID remains ignored.

The self-hosted migration tool now signs creation tokens for each destination document ID.

Document creation rejects an existing document with HTTP 409 before uploading its initial summary.
Initial whole-summary publication also rejects an existing document reference, including concurrent creation attempts, instead of replacing its contents.
