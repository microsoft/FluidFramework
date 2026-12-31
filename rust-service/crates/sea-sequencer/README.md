# Sea Sequencer

`sea-sequencer::session` provides multi-user sessions over one exclusively owned `sea_core::storage::SeaView`.
The `sea_core::session` traits define content/history, author, and snapshot-coordination facets; `SeaSession` is their convenience marker.

## Runtime

Move a view into `session::LocalSequencer::<Storage>::recover`, then call `open_session` for each author connection.
Recovery restores the [internal checkpoint](#internal-checkpoints) and replays only the bounded suffix after its applied position.
It rejects checkpoints ahead of the archive head, malformed envelopes, and invalid references.
Active authority and publisher selection are runtime-local.

`open_session` allocates a document-scoped, nonzero `u64` identity; callers can read it with `session_id()` but cannot choose it.
Reservations cover up to 256 consecutive values and are checkpointed before any identity in the range is exposed.
Recovery skips the reservation's unused remainder; identities are never reused, and exhaustion rejects allocation without wrapping.
Sessions are independent; opening another session does not close an earlier one.
Sea stores session incarnations, not author identities; applications own attribution in payloads or public membership metadata.

`announce_membership` optionally publishes immutable public member metadata in the same archive order as application events.
Announced memberships receive a service-authored departure on close, shutdown, or recovery; unannounced memberships produce no control records.
Recovery closes outstanding announcements before admitting fresh sessions.

`factory::LocalSessionFactory` exposes this allocation boundary through `sea_core::factory::SessionFactory`.
Constructing or cloning it does not allocate a membership.
`PassThroughFactory::new(LocalSessionFactory::new(sequencer.clone()))` opts into the experimental pass-through decorator while preserving all session facets.
Direct construction remains available.
Neither path promises automatic cleanup when a session handle or pending operation is dropped.
The document-policy direction is recorded in [Decision 0029](../../historical/decisions/0029-document-soft-budget-policy.md); pressure and lifecycle policy are not implemented by pass-through.

All sessions share one view and mutation order:

```mermaid
flowchart TB
	Gate[Ordered admission into bounded queue] --> Persist[Persist ordered prefix]
	Persist --> Apply[Apply metadata, then acknowledge]
	Persist -->|Uncertain outcome| Recover[Settle or recover]
```

Admission is bounded to 256 queued plus in-flight entries and 4 MiB of charged input bytes, including identities and envelope allowance.
Admission copies each retained payload into an exact-sized backing allocation so a small `Bytes` slice cannot pin a larger caller allocation in the queue or in-flight entry.
Allocator overhead and temporary batch encoding are additional bounded costs; waiting callers retain their inputs, so hosts must also bound outstanding requests.
Oversized inputs terminate their session; full queues backpressure before admission.
A retained, cooperatively polled future performs persistence without holding the runtime mutex or spawning a task.
It yields after completed work to avoid starving receipt delivery.
Lifecycle and snapshot operations block admission, drain the queue, then hold the runtime mutex during their control I/O.
Closing a session is idempotent across clones, removes its minimum-reference contribution and publisher registration, and does not close another session.
Closing the last session does not close the runtime.
`shutdown` first settles pending work, closes all memberships, and releases the view even when closed session handles remain alive.
Operations already holding resources and backend streams or availability handles may retain ownership according to their contracts; drop these before assuming reopening is possible.

## Delivery

Application events store sequencer metadata in a private envelope and arrive as `SessionEventKind::Application`, without a separate operation identity.
Opt-in membership transitions use a distinct persisted envelope and arrive as `SessionEventKind::Joined` and `SessionEventKind::Left`.
Exact announcement retries return the original position; changing metadata is rejected.
Membership metadata is public control data and is not transformed by payload compression or encryption.
Publisher observations use coalescing watch streams because intermediate publisher states need not all be delivered.

Storage-backed `read` lazily opens a bounded or live monitored stream for gap-free delivery and preserves backend error classification.
After initialization, progress observations consult the backend even between reader polls; draining the last known item does not leave a stale backlog status.
Closing a membership terminates its initialized storage-backed reads, including finite reads.
Cached unbounded reads register at creation, so closure also terminates subscriptions that have not been polled.

### Loading and Content Traversal

`load(start, hint)` and `load_bodies` use `LoadStart` to select an optional `SessionSnapshot` once.
Both return the snapshot, its lazy content stream, and the live event suffix without an atomic captured head.
`load_bodies` returns owned leaf sources instead of bytes; `open_blob_trees` also exposes them for demand reads.

Content traversal opens one body at a time, relies on storage to verify node identities, and visits unique typed IDs breadth-first after all explicit roots.
Ordinary blob reads trust the backend's integrity policy without recomputing blob hashes.
Declared body lengths count toward traversal's byte budget without reading rejected or omitted payloads.
The byte-returning APIs collect the same traversal one leaf at a time, reporting deferred I/O failures as `SessionError::BlobRead`.
Each request accepts at most 4,096 explicit roots and returns at most 4,096 unique items.
Traversal inspects at most 65,536 edges, including skipped and repeated references, and stops at a soft 16 MiB response limit.
The first root is returned even if it exceeds that byte limit, ensuring progress; subsequent omitted identities can be requested explicitly.
At every node, only leaves in the first `blob_child_prefix` positions qualify, counting all child kinds.
Selection precedes deduplication, so a skipped occurrence cannot suppress a later eligible one.
The hint can further limit additional unique items without suppressing explicit roots.
Dropping a content stream cancels its pending traversal without affecting the event stream.
Already-yielded bodies retain their backend resources independently of the traversal or session; closing the session prevents further traversal admission but does not revoke those bodies.

### Experimental Shared Live Cache

`LocalSequencer::recover` remains storage-backed.
`recover_with_live_cache` explicitly opts every unbounded read on that opening into one revocable cache, including direct reads and `load` suffixes.
The cache enforces no automatic lag limit or resource policy: a stalled subscriber can retain unbounded history.
Do not enable it for production workloads.
Backends without `Archive::observe_invalidation` support are rejected before recovery starts.

Publication occurs at `Runtime::apply`, after backend acknowledgement and successful metadata application.
Application events, ordered joins and leaves, idle-ready appends, and retained batches use the same path.
Recovery starts a fresh cache at the recovered frontier without retaining replayed history.
Finite reads remain storage-backed.
Unbounded historical reads use finite storage segments without a retention claim, then atomically attach using their last delivered position.
A reclaimed handoff range causes another finite read from the delivered cursor with a cooperative yield, not a gap, duplicate, or retained historical suffix.

Progress can precede buffered data and never advances that cursor.
Cached delivery reports a discovered frontier before returning items from that frontier, including after an idle wait.
It drains that discovered prefix before reporting a newer frontier, so continuing publication cannot starve data with progress updates.
Historical reads preserve backend `FallenBehind` observations.
Cached discovery reports `FallenBehind` when more than one unread entry is retained, using entry counts rather than numeric differences between positions.
After the reported frontier is delivered, the progress snapshot clears `FallenBehind`; it reports `AwaitingNewItems` only after the next empty-cache observation.

#### Retention and Revocation

The decoder borrows the encoded record to parse metadata and copies only the application payload or membership metadata into one exact-sized allocation.
Cached entries and returned `Bytes` handles share that allocation without copying the payload again or retaining the encoded record.
`live_cache_stats` reports subscription and live-claim counts, retained entry count, exact payload backing bytes, and allocated entry capacity.
Counts and payload bytes are maintained on ownership changes; snapshots do not scan retained events or subscriptions.
Payload bytes exclude entry metadata, registry overhead, storage allocations, and downstream handles already returned to callers.
No claims means no retained entries or entry capacity; returned handles can independently keep their allocation alive.

`read_with_live_cache_revocation` pairs a stream with its neutral `LiveReadRevocation`.
`live_read_revocations` also exposes capabilities for ordinary direct reads, without requiring a factory or decorator.
Revocation synchronously removes only that subscription and reports `SessionError::SubscriptionRevoked`; there is no storage fallback or automatic rejoin.
Drop, membership close, shutdown, and independent backend invalidation remove ownership without another subscriber poll.
Author authority, sibling subscriptions, and snapshot participation are not revoked by subscription-only revocation.

#### Cache Pressure

`live_cache_pressure()` returns a cloneable, opening-local observer, or `None` when caching is disabled.
Its `current()` samples the same ownership counts.
`wait_above(entries, payload_bytes)` waits for either count to exceed its target; `wait_below` waits for both counts to be at or below their targets.
Zero targets are valid.
These are advisory soft targets: observations can change immediately and do not reserve capacity, reject writes, revoke subscriptions, or change reclamation.
Required entries remain retained above the targets; unneeded entries are still reclaimed immediately.
The observer holds no cache entries or storage ownership and does not follow a replacement opening.
Failure and shutdown return the opening's classified terminal error; dropping the cache returns `Closed`.
Waits register before sampling and coalesce changes without retaining an event backlog.
Cancelling a wait removes only its registration.
Pressure-only notifications are separate from reader readiness, so dequeue does not reschedule sibling readers.
Progress is cache dequeue, not transport delivery: returned payload handles and in-flight sends are excluded and need separate downstream accounting.

`revoke_lagging(entries, payload_bytes)` explicitly rechecks the targets and revokes one live subscription with the oldest unread cursor if either target is exceeded.
It leaves historical and caught-up readers alone and cannot close author membership or revoke snapshot authority.
Selection and ownership removal are atomic; notifications occur after releasing the cache lock.

#### Synchronization

The cache's short synchronous lock covers publication, delivered cursors, handoff, and reclamation, never I/O.
Lock order is runtime then cache then subscription terminal state; cache and storage invalidation callbacks never enter the runtime or storage.
The storage observer invokes callbacks outside its own lock.
Coalesced notifications wake readers for both publication and installed retained work.
An actively polled cached reader can drive cancelled application batches and already-retained runtime controls without archive polling or a task per document.
Reader control polling releases its runtime and lifecycle guards before returning pending; a parked read cannot hold either guard until another poll.
Control-future readiness also notifies the cache, so another cancelled driver cannot take away the reader's wakeup.
Reads do not start failed-member cleanup or new checkpoint/control I/O; ordinary lifecycle operations retain that responsibility.
Delivery never gates admission or cleanup and does not change control-I/O serialization or the writer-reference floor.

Focused regressions run with `cargo test -p sea-sequencer live_cache_tests`.

## Ordered Append and Recovery

The required append contract is strict order and termination at the first failure.
Accepted application events form a prefix of the submissions on one append stream.
A rejection, invalid request, or transport failure ends that stream's authority; later queued submissions must not be accepted.
Concurrent local callers must poll submission futures in their intended order; constructing futures or spawning tasks in that order is not sufficient.
Cloned handles share a per-membership admission gate: submissions first polled in sequence keep that order across capacity waits, so a smaller successor cannot bypass a waiting input.
Native builds disable Tokio cooperative-budget yielding only for the first gate acquisition; the remaining work stays cooperative, and WASM needs no Tokio runtime.
The gate releases on queue admission, not persistence, and waiting for it holds no runtime/lifecycle lock.
Close can therefore drain admitted work without waiting for unadmitted callers.
Batches preserve admission order, including multiple distinct submissions from one session.

| Outcome | Required behavior |
| --- | --- |
| Invalid prepared entry | Revoke its session; earlier prepared work may settle, later same-session entries are rejected. |
| Cancel before admission | Remove the waiting input; successors may proceed without revoking membership. |
| Cancel after admission | Revoke membership, even before dispatch; dispatched work may still commit its prefix. |
| Failed session with queued work | Reject undispatched entries; settle the retained backend future. |
| Missing batch results | Reject without resubmission. |
| Ambiguous multi-entry results | Poison the runtime until recovery. |
| Success | Apply the committed prefix to runtime metadata before acknowledging; readers expose backend commits, never queue admission. |

Each event retains its session identity and the reference position describing the sequenced history known when it was constructed.
Earlier application events from that session identify its preceding local work.
SEA treats payloads as opaque and cannot adjust an event for a different submission context.

For announced sessions, the durable leave record is the final sequencing barrier.
It follows every accepted event from that session, and no event from that session may be accepted afterward.
Closing an append stream must settle admitted work before writing its leave.
Unknown storage outcomes must block progress or require recovery, never produce a leave that falsely claims finality.
Connection loss alone is not proof of completion; server failure detection and cleanup must establish that barrier.
An independent read session can replay through the leave even when the old connection and its reads have ended.

To recover non-idempotent application events:

1. Read the old session's history through its leave record.
2. Count its application events to determine the accepted submission prefix; joins and leaves do not count.
3. Reconcile the accepted history with local state.
4. Transform the unaccepted suffix as required by the application and submit it under a fresh session.

The reader needs the relevant session history, or equivalent prefix accounting in a snapshot.
Lost acknowledgments do not change the committed prefix.
See [Submission Identity and Settlement](#submission-identity-and-settlement) for identity and ambiguity handling.
Announcement failures also revoke authority; transport dispatch terminates malformed author requests before they reach the sequencer.
Clients and decorators enforce the same failed-prefix rule.
The Fluid driver's explicit recovery helper verifies the old terminal prefix and requires an application-owned suffix transformation under a fresh session.
Normal Fluid containers delegate pending-state processing and rebasing to the runtime.
See [known issues](../../KNOWN_ISSUES.md) for remaining implementation limits.

## Minimum Reference Floor

The document-wide minimum reference is a durable, nondecreasing admission floor, independent of membership.
Each event carries its reference; every new application append is checked, including submissions with no reference.
A submission below the committed floor terminates its stream; a reader may still open behind the floor to catch up.
Slow writers must catch up and transform their unaccepted suffix under a fresh session.

Application/membership envelopes persist the resulting floor atomically with their events, making advances ordered for live and replay readers.
Failed appends do not advance it; recovery rejects decreasing, forward, or context-inconsistent metadata and restores the floor before admitting mutations.
Only committed advances are enforceable; policy heuristics and debouncing must not affect correctness.

The private [`ReferenceFloorPolicy`](src/reference_floor.rs) trait separates the advancement heuristic from admission and persistence.
The `ActivePolicy` alias selects the implementation at compile time.
The sequencer shares its bounded reference validation cache with the policy and falls back to storage to validate older positions.
The current policy combines cooperative member progress with a 1024-entry lag window, requiring 64 committed entries beyond the current floor before a window advance.
Members can report progress between submissions. The sequencer accepts only positions in its recent committed cache and ignores older or unknown hints without reading storage.
Reports update only the reporting membership's volatile declaration. They never append events or advance the floor by themselves.
Once a member at or behind the floor rules out cooperative advancement, the policy skips the rest of the membership scan and still considers the lag window.
Positions are opaque ordered values; numeric spacing does not affect this policy.
Only the final candidate in a storage batch may advance the floor, preventing speculative advances from rejecting another entry in that batch.
Earlier entries carry the frozen committed floor; an invalid final candidate defers advancement.
An advance cannot exceed its carrying event's reference or lower the floor.
Idle readers cannot indefinitely pin progressing writers; quiescent documents need no timer or extra append.

Snapshots retain their exact event boundary, whose immutable envelope retains the floor at publication.
Any committed session-event position can serve as a snapshot boundary, including `Joined` and `Left` membership records; the boundary need not be an application submission.
The current backend retains that event and all history; snapshot consumers can read the boundary event, and recovery restores the internal checkpoint and suffix before admitting mutations.
Any future compaction must preserve this floor metadata with the snapshot rather than discard the boundary envelope.
The Fluid adapter maps the floor into its dense sequence space.

Persisted application/membership encodings are `SEAQ6`/`SEAM5` with fixed-width numeric session identities; earlier envelopes are rejected.
[WebTransport](../sea-webtransport/README.md) introduced allocated identities in opening responses in protocol version 11; rebuild clients and servers together.
There is no supported data migration from the experimental earlier formats.

## Internal Checkpoints

The `SEAC3` checkpoint contains the exact applied position, durable minimum-reference floor, outstanding announcement envelopes, and the inclusive session-allocation reservation.
Recovery clears the runtime-only lag window after publishing outstanding departures without lowering the committed floor.
Announcement state scales with outstanding memberships; the sequencer retains no historical session or submission set.
Historical reference checks use the storage resolver when a position is outside the recent window.

Before admitting another batch or lifecycle event, 256 applied entries trigger publication.
With batches limited to 256 entries, at most 511 event entries follow the last sequencer checkpoint.
Reservation publication captures the same exact applied prefix and does not invent an event position.
Publication failure or cancellation stops mutation until reopening; failures cannot silently extend the tail.
On cache-enabled openings this also terminates cached delivery and pressure observation with `RecoveryRequired`, without waiting for another operation.
The same checkpoint cadence applies to departures during recovery, before the sequencer grants fresh authority.

Internal metadata publication is independent of application snapshots and publisher nomination.
File storage maintains fixed-size settled-tail cursors independently of sequencer checkpoints; hash-addressed content and byte-offset events need no reconstructed historical index.
Memory storage keeps its already resident history and retains its in-process consistency validation on reopening.
See the [checkpoint design and evidence](../../historical/CHECKPOINT_PLAN.md) for publication ordering, tests, and implementation costs.

## Submission Identity and Settlement

Each submit call is new, even when its payload and reference equal an earlier submission.
The sequencer assigns no operation IDs, exposes no operation-ID lookup or submission deduplication API, and retains no historical submission-deduplication index.
A client recognizes its own accepted submissions by session and application-event ordinal; other events have immutable archive positions.
Applications may carry their own identifiers in opaque payloads without Sea interpreting them.
Blob identities in submissions are resolved through the current view before publication; wire identities never fabricate availability handles.
The sequencer never resubmits an append internally.
For an ambiguous singleton append, it obtains an authoritative head and scans the bounded candidate range.
An exact committed envelope resolves success; a complete settled empty range yields a definitive rejection.
Under the required prefix contract, rejection terminates the old append stream; recovery and transformed resubmission belong to the caller.
A failed head or incomplete scan yields `RecoveryRequired` and prevents further mutations or claims of absence.
Ambiguous grouped persistence requires reopening instead of per-entry reordering or replay.

Event appends and snapshot publication use owned mutation futures retained across caller cancellation.
Dropping a caller future does not drop that backend future or treat cancellation as settlement.
The next state-dependent operation, including close or shutdown, drives the same future to settlement before continuing.
There is no background task or assumed executor, including on WASM; with no further operation, cancelled work may remain pending.
Dropping the whole runtime can still cancel its retained future: the owner must then follow backend settlement/recovery rules before acquiring a replacement view.
An unreconcilable runtime must be discarded and recovered; it cannot use `shutdown` to claim successful settlement.
Internal checkpoint publication is different: cancellation requires reopening rather than resuming a retained future, as described in [Internal Checkpoints](#internal-checkpoints).

## Snapshots

The snapshot's event position is its document-scoped version identity.
Nonempty initial application state is an explicit initialization event referencing its uploaded tree followed by a normal snapshot, not an initial-snapshot exception.
Fluid's sequence-number mapping remains its adapter's responsibility.
After settling prior work and checking publisher authority, the sequencer resolves both identities in the current view.
An unavailable tree or event fails before publication. For a new snapshot, `SeaView` establishes availability with those storage handles before appending the snapshot.

New publication requires an expected parent equal to the latest version and an advancing event position.
Exact position/root retries return the stored publication even after later snapshots; another root at that position conflicts.
There is no separate snapshot-operation-ID index.
Returned ambiguity is resolved only when lookup confirms the requested position/root.
Absence or lookup failure does not establish publication settlement, so it yields `RecoveryRequired` rather than permitting an unsafe retry.

`coordinate_snapshots` registers client-selected, Sea-selected, or read-only participation.
Client-selected publishers suppress Sea nomination; otherwise the eligible session with the lowest numeric identity is nominated.
Nomination changes issue a fresh checked fence, preventing stale authority from becoming valid again.
Publication checks authority at admission; revoking a stream does not roll back an already admitted mutation.
Dropping a coordination stream revokes its own registration synchronously and notifies remaining publishers.
Replacing a registration does not allow an older stream's eventual drop to revoke the replacement.

## Validation

From `rust-service/`:

```bash
cargo test -p sea-sequencer
cargo rustc -p sea-sequencer --lib -- -D missing-docs
RUSTDOCFLAGS="-D warnings" cargo doc -p sea-sequencer --all-features --no-deps
```

Tests cover session conformance, membership, ordered admission, snapshots, floors, and recovery.
[`src/fault_tests.rs`](src/fault_tests.rs) exercises rejection, ambiguous commits, cancellation, retained ownership, and bounded batching.
Admission probes establish actual queue entry rather than inferring it from a scheduler yield.
