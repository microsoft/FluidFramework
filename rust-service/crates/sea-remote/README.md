# Sea Remote

Shared native storage adapter for the [PostgreSQL](../sea-postgres/README.md) and [Azure](../sea-azure/README.md) backends.
Applications normally construct one of those backends instead of implementing this crate's journal interface.
Neither provider client is a dependency of this crate or of `sea-core`.

The adapter implements all document storage components over an exclusively owned, ordered record journal.
Records use the `SEAREM03` ordered-node format and a content checksum.
Earlier records are incompatible. Use fresh storage rather than mixing formats.
Recovery validates the complete history and its blob, event, and snapshot dependencies.
Nodes must follow their children, events must follow their referenced trees, and each snapshot must follow both its root and its event and advance the snapshot head.
Resolving a tree checks the stored identities of all reachable nodes and leaves.
Archive positions are consecutive event ordinals; snapshot positions are sparse event ordinals.
Blob payloads remain in remote storage, while an opening retains indexes of content identities and event record locations.
Opening scans all records, including blob payloads, in bounded pages.
This initial implementation favors verifiable recovery over fast opening of large histories.
No history or content is pruned.
Each encoded record, including its four-byte provider length allowance, is limited to 4 MiB; oversized requests fail before publication.

Event batches are split into groups of at most 128 records and 4 MiB including provider framing.
The PostgreSQL and Azure providers commit each group atomically; a larger batch can commit only an input prefix.
An invalid input preserves preceding successful groups and prevents later inputs from being attempted.
An uncertain group reports ambiguous results for that group and stops publication.
Grouping does not change document identities or record encoding.

Components, streams, and availability handles retain exclusive writer ownership.
Handles are compatible only with their original opening.
Dropping the last owner schedules asynchronous release.
Reopening through the same factory waits for that release; another process may briefly receive a conflict while release is pending.
Cancelling a reopen while it waits for release leaves the release tracked.
The next same-factory reopen, `flush`, or `shutdown` still waits for completion and reports any release error.
Keep the Tokio runtime alive through `shutdown` to observe release errors.
`shutdown` closes admission, drains operations, and invalidates retained components.
`flush` waits for admitted operations; it reports uncertainty rather than inventing a reconciliation boundary.

Cancellation after starting a journal mutation poisons the opening.
An uncertain append is never retried, and all later observations fail until reopening.
Recovery must acquire provider-enforced ownership before scanning, so delayed old requests cannot extend recovered history.
Reads reject nonempty ranges with bounds beyond the head at first poll with `InvalidPosition`.
Event readers fetch at most 128 records and 4 MiB per page, using recorded lengths to bound retained data.
Delivery, not prefetch, advances stream progress.
Known opening failure or shutdown stops delivery even when a page is already buffered.
Previously validated immutable records can finish delivery before a remotely revoked opening is detected at the next page boundary.
Recovery checks ownership after scanning, and authoritative heads and page fetches check provider ownership remotely.
A failed ownership check invalidates the opening even if the provider later responds.
Mutations rely on ownership enforced by the provider write itself.
Live readers poll at the end of the known history and retain no background read task.
Storage errors preserve the common SEA classification and include diagnostic context.

Provider service tests run the shared conformance suite.
Run `cargo test -p sea-remote` for format and adapter regression tests.
