# @fluidframework/gitrest-base

The `@fluidframework/gitrest-base` package exports base GitRest constructs consumable by service providers.

`git:enableGitDirectoryDiscoveryReuse` defaults to `false`. When enabled, durable
and ephemeral repository managers reuse confirmed root-directory stats only within
their own Git filesystem view. The original storage-facing filesystem, ownership
validation and deletion-marker checks remain uncached.

Creating or updating a Git reference requires a `sha` value with exactly 40 lowercase hexadecimal characters.
Noncanonical values are rejected with HTTP 400 by both the routes and the repository manager.

Initial container-summary uploads create a document reference without replacing an existing one.
A duplicate upload, including a concurrent creation attempt, returns HTTP 409.
Ordinary subsequent summary uploads continue to update the existing reference.
Filesystem providers must honor exclusive `writeFile` creation (`flag: "wx"`) so that a prior existence check is not the only protection against concurrent creators.

## Internal durable-storage operations

Providers initialize new durable ownership in their existing repository factory `create`
operation before writing content. Legacy missing-repository creation (HTTP 400) is unchanged.
A missing durable storage container (HTTP 404) enters this create path only for an initial
summary upload using the existing `initial=true` creation signal. Ordinary summary and object
writes preserve the 404 instead of recreating deleted storage. This rule does not depend on
the initial-summary optimization flag and adds no lookup or client round trip.
The deployment's existing authenticated initial-upload flow is the creation boundary;
this change adds no separate authorization protocol or initialization endpoint.

Providers can implement the optional `IRepositoryManagerFactory.backfillDocumentStorage` hook.
GitRest exposes it at `POST /repos/:owner/:repo/internal/document-storage/backfill`.
This route requires the repository-per-document model and rejects ephemeral containers.
An unconfigured hook returns HTTP 501.
The backfill hook does not open a repository or run during ordinary document reads and writes.

This is a trusted service-to-service operation, not a public client API.
Deployments must restrict access to the route.
Before calling backfill, the caller must validate the tenant, document, and storage account
against the authoritative document record.
The provider hook must validate its routing parameters and write ownership metadata conditionally,
without overwriting a conflicting owner.

If existing durable storage has no ownership metadata, return HTTP 409 with
`internalErrorCode: "DocumentStorageMetadataMissing"` (the server client's
`InternalErrorCode.DocumentStorageMetadataMissing`).
Historian uses this exact code to trigger authoritative validation and conditional backfill.
An error `source` is diagnostic only; older clients replace it in transit.
Other ownership failures must not use the missing-metadata code.
