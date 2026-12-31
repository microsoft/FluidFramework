//! Multi-user session runtime over one exclusively owned document view.
//!
//! [`crate::session::LocalSequencer`] restores a checkpoint and replays its bounded committed suffix.
//! Reopening skips unused reserved identities and closes outstanding announcements.
//! Callers must open fresh [`crate::session::LocalSession`] memberships.
//!
//! A bounded application ring separates admission from persistence; lifecycle barriers drain it.
//! One runtime mutex serializes membership changes and committed metadata.
//! After caller cancellation, a later operation drives the retained event append or snapshot publication future to completion.
//! Failed bounded reconciliation and cancelled internal checkpoint publication instead block mutation
//! with [`crate::session::SessionError::RecoveryRequired`] until the view is discarded and recovered.
//!
//! Default event delivery uses the view's monitored archive streams directly.
//! Explicit cache-enabled openings use shared, revocable live delivery after storage replay.
//! Dropping a snapshot coordination stream synchronously revokes its lease.
//! Client-selected publishers suppress Sea nomination; each nomination change issues a fresh fence.

#[cfg(test)]
#[path = "fault_tests.rs"]
mod fault_tests;

#[path = "pipeline.rs"]
mod pipeline;

#[path = "reference_floor.rs"]
mod reference_floor;
use reference_floor::{ActivePolicy, ReferenceFloorPolicy};

#[path = "checkpoint.rs"]
mod checkpoint;

#[path = "blob_tree.rs"]
mod blob_tree;
#[path = "live_cache.rs"]
mod live_cache;
#[path = "live_read.rs"]
mod live_read;
#[path = "storage_read.rs"]
mod storage_read;

pub use live_cache::{LiveCachePressure, LiveCacheStats, LiveReadRevocation};

use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::Arc,
};

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::{StreamExt, stream};
use sea_core::{
    BlobTreeHint, BlobTreeId, BlobTreeNode, BlobTreeStream, ClassifiedError, CommittedEvent,
    ErrorKind, Event, EventPosition, MonitoredStreamItem, SessionSnapshot,
    archive::{
        EventSubmission, SessionCommittedEvent, SessionEventKind, SessionId, SessionStream,
        SnapshotParticipation,
    },
    factory::SessionFuture,
    session::{
        SeaArchive, SeaAuthorSession, SeaSnapshotCoordinator, SessionLoad, SnapshotCoordination,
    },
    storage::{
        ArchiveStream, BlobStore, LoadStart, ReferenceableStore, SeaStorage, SeaView, Snapshot,
        StorageHandle,
    },
};
use tokio::sync::{Mutex, RwLockWriteGuard, watch};

use crate::codec::{decode_committed, encode_membership, encode_submission};
pub use crate::error::SessionError;

/// Cooperative retry without requiring a native executor or a per-document task.
async fn yield_once() {
    let mut yielded = false;
    std::future::poll_fn(|context| {
        if yielded {
            std::task::Poll::Ready(())
        } else {
            yielded = true;
            context.waker().wake_by_ref();
            std::task::Poll::Pending
        }
    })
    .await;
}

/// An experimental live stream paired with its subscription-only revocation capability.
pub type RevocableLiveRead<E> = (
    ArchiveStream<SessionCommittedEvent, EventPosition, SessionError<E>>,
    LiveReadRevocation,
);

/// View supplied by a document factory, moved into the sequencer.
type View<Storage> = SeaView<
    <Storage as SeaStorage>::Blobs,
    <Storage as SeaStorage>::Events,
    <Storage as SeaStorage>::Snapshots,
>;

/// An owned mutation remains pollable after cancellation of its caller.
type MutationFuture<Error> = SessionFuture<'static, Result<EventPosition, SessionError<Error>>>;

/// Runtime-owned publisher registration; stream cancellation revokes it synchronously.
struct Publisher {
    /// Requested publication policy.
    participation: SnapshotParticipation,
    /// Stream-held liveness token, independent of backend lifetime choices.
    alive: std::sync::Weak<()>,
    /// Registration identity prevents stale streams from observing replacement authority.
    registration: u64,
    /// Latest state for this registration.
    updates: watch::Sender<SnapshotCoordination>,
}

/// One logical membership; clones observe the same closure signal.
struct Membership {
    /// Reference declared on open, by the last committed submission or by a progress report.
    declared_reference: Option<EventPosition>,
    /// Membership closure ends initialized storage-backed reads.
    closed: watch::Sender<bool>,
    /// Cancellation or failure revokes append authority before asynchronous settlement.
    failed: Arc<std::sync::atomic::AtomicBool>,
}

/// Marks an admitted append terminal if its caller exits without a successful result.
struct AppendGuard(Option<Arc<std::sync::atomic::AtomicBool>>);

impl AppendGuard {
    /// Successful settlement leaves the session eligible for later submissions.
    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for AppendGuard {
    fn drop(&mut self) {
        if let Some(failed) = &self.0 {
            failed.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
}

/// One retained control mutation and its optional encoded event.
struct PendingControl<Error> {
    /// Owned backend work; never dropped merely because its requesting future was dropped.
    future: MutationFuture<Error>,
    /// Encoded event used to rebuild authoritative state after settlement.
    event: Option<Event>,
}

/// Share the reference validation cache with the policy, retaining at least a recovery tail.
fn position_window() -> usize {
    ActivePolicy::HISTORY.max(checkpoint::INTERVAL + pipeline::ENTRY_LIMIT)
}

/// Authoritative mutable session state serialized across all clients.
struct Runtime<Storage: SeaStorage> {
    /// Optional delivery ownership, independent of sequencing and durable reference floors.
    live_cache: Option<Arc<live_cache::LiveCache<Storage::Error>>>,
    /// Removed only by explicit shutdown after pending work settles.
    view: Option<Arc<View<Storage>>>,
    /// Active session memberships, not persisted as application events.
    members: BTreeMap<SessionId, Membership>,
    /// Persisted announcements whose departure has not committed, including recovered sessions.
    announced: BTreeMap<SessionId, SessionCommittedEvent>,
    /// Bounded recent event positions for live floor policy; reset after recovery ends old sessions.
    recent_positions: VecDeque<EventPosition>,
    /// Last event incorporated into durable sequencer state, independent of the live policy window.
    applied_through: Option<EventPosition>,
    /// Applied records since the last successful internal publication.
    since_checkpoint: usize,
    /// Highest durably reserved session ID, including unused IDs that recovery must skip.
    session_id_reserved_through: u64,
    /// Next unexposed identity in the current reservation; `None` denotes exhaustion.
    next_session: Option<u64>,
    /// Durable document-wide admission floor restored from ordered committed metadata.
    minimum_reference: Option<EventPosition>,
    /// Retained lifecycle or snapshot mutation; application batches belong to the pipeline.
    pending_control: Option<PendingControl<Storage::Error>>,
    /// A failed reconciliation prevents mutation or a false terminal departure.
    recovery_required: bool,
    /// Publisher state is synchronous so dropping a stream can revoke its authority immediately.
    publishers: Arc<std::sync::Mutex<Publishers>>,
}

/// Publisher coordination without asynchronous work on stream drop.
#[derive(Default)]
struct Publishers {
    /// Live session registrations.
    entries: BTreeMap<SessionId, Publisher>,
    /// Current nomination, unique across registration changes within this runtime.
    nominee: Option<(SessionId, u64, u64)>,
    /// Last issued value in the monotonic registration/fencing sequence; exhaustion rejects registration.
    last_issued_fence: u64,
    /// Latest committed snapshot version.
    latest: Option<EventPosition>,
}

impl Publishers {
    /// Recomputes authority after membership, registration, publication, or stream cancellation.
    fn refresh(&mut self) {
        self.entries
            .retain(|_, publisher| publisher.alive.strong_count() != 0);
        let client_selected = self
            .entries
            .values()
            .any(|publisher| publisher.participation == SnapshotParticipation::ClientSelected);
        let candidate = if client_selected {
            None
        } else {
            self.entries
                .iter()
                .find(|(_, publisher)| {
                    publisher.participation == SnapshotParticipation::SeaSelected
                })
                .map(|(session, publisher)| (session.clone(), publisher.registration))
        };
        if self
            .nominee
            .as_ref()
            .map(|(session, registration, _)| (session.clone(), *registration))
            != candidate
        {
            self.nominee = candidate.and_then(|(session, registration)| {
                self.last_issued_fence = self.last_issued_fence.checked_add(1)?;
                Some((session, registration, self.last_issued_fence))
            });
        }
        for (session, publisher) in &self.entries {
            publisher.updates.send_replace(SnapshotCoordination {
                latest: self.latest,
                fence: self
                    .nominee
                    .as_ref()
                    .filter(|(nominee, _, _)| nominee == session)
                    .map(|(_, _, fence)| *fence),
            });
        }
    }
}

/// Drop guard revokes only the registration it created.
struct PublisherLease {
    /// Coordination state, containing no storage authority.
    publishers: Arc<std::sync::Mutex<Publishers>>,
    /// Owning logical session.
    session: SessionId,
    /// Unique registration identity.
    registration: u64,
    /// Keeps this registration live until stream drop.
    _alive: Arc<()>,
}

impl Drop for PublisherLease {
    fn drop(&mut self) {
        let mut publishers = self.publishers.lock().expect("publisher lock");
        if publishers
            .entries
            .get(&self.session)
            .is_some_and(|publisher| publisher.registration == self.registration)
        {
            publishers.entries.remove(&self.session);
            publishers.refresh();
        }
    }
}

impl<Storage: SeaStorage + 'static> Runtime<Storage> {
    /// Stops further mutation and terminates cached delivery without settling pending work.
    fn require_recovery(&mut self) {
        self.recovery_required = true;
        if let Some(cache) = &self.live_cache {
            cache.terminate(live_cache::Terminal::RecoveryRequired);
        }
    }

    /// Adds independent readiness only for experimental readers; default control futures are unchanged.
    fn retain_control(
        &self,
        future: MutationFuture<Storage::Error>,
    ) -> MutationFuture<Storage::Error> {
        if let Some(cache) = &self.live_cache {
            live_cache::notify_control(cache, future)
        } else {
            future
        }
    }

    /// Validates against the frozen committed floor; only the final candidate may advance it.
    async fn prepare_submission(
        &mut self,
        session: &SessionId,
        submission: &EventSubmission,
        floor: Option<EventPosition>,
        advance_floor: bool,
    ) -> Result<Event, SessionError<Storage::Error>> {
        self.member(session)?;
        self.view()?;
        if !self.known_reference(submission.reference).await? {
            return Err(SessionError::Rejected(
                "reference is not an application event",
            ));
        }
        if submission.reference < floor {
            return Err(SessionError::Rejected(
                "reference precedes the committed minimum",
            ));
        }
        let minimum = if advance_floor {
            self.proposed_minimum(Some(session), submission.reference)
        } else {
            floor
        };
        Ok(Event {
            payload: encode_submission(
                session,
                submission.reference,
                minimum,
                &submission.event.payload,
            )?,
            blob_tree: submission.event.blob_tree,
        })
    }

    /// Checks historical references through storage instead of retaining all archive positions.
    async fn known_reference(
        &mut self,
        reference: Option<EventPosition>,
    ) -> Result<bool, SessionError<Storage::Error>> {
        let Some(position) = reference else {
            return Ok(true);
        };
        if Some(position) > self.applied_through {
            return Ok(false);
        }
        if self.recent_positions.binary_search(&position).is_ok() {
            return Ok(true);
        }
        Ok(self
            .view()?
            .resolve_position(position)
            .await
            .map_err(SessionError::Storage)?
            .is_some())
    }

    /// Publishes an exact applied prefix before admitting work beyond the bounded tail policy.
    async fn checkpoint_if_due(&mut self) -> Result<(), SessionError<Storage::Error>> {
        if self.since_checkpoint < checkpoint::INTERVAL {
            return Ok(());
        }
        self.publish_checkpoint().await
    }

    /// Invalidates mutation during publication so cancellation cannot silently extend the tail.
    async fn publish_checkpoint(&mut self) -> Result<(), SessionError<Storage::Error>> {
        if self.recovery_required {
            return Err(SessionError::RecoveryRequired);
        }
        let checkpoint = checkpoint::Checkpoint {
            session_id_reserved_through: self.session_id_reserved_through,
            minimum_reference: self.minimum_reference,
            applied_through: self.applied_through,
            announced: self.announced.clone(),
        }
        .encode()?;
        let view = self.view()?;
        self.recovery_required = true;
        let mut cache_guard = live_cache::RecoveryGuard(self.live_cache.clone());
        view.publish_checkpoint(checkpoint)
            .await
            .map_err(SessionError::Storage)?;
        self.since_checkpoint = 0;
        self.recovery_required = false;
        cache_guard.0 = None;
        Ok(())
    }

    /// Bound a speculative proposal independently of the policy's advancement heuristic.
    fn proposed_minimum(
        &self,
        author: Option<&SessionId>,
        reference: Option<EventPosition>,
    ) -> Option<EventPosition> {
        let members = self.members.iter().filter_map(|(identity, member)| {
            (Some(identity) != author).then_some(member.declared_reference)
        });
        let proposal = ActivePolicy::propose(
            self.minimum_reference,
            &self.recent_positions,
            members.chain(std::iter::once(reference)),
        );
        self.minimum_reference.max(proposal.min(reference))
    }

    /// Records settled events and validates reference floors and membership transitions.
    fn apply(&mut self, record: &CommittedEvent) -> Result<(), SessionError<Storage::Error>> {
        let committed = decode_committed(record)?;
        if committed.minimum_reference < self.minimum_reference
            || committed.minimum_reference > committed.reference
            || committed.minimum_reference > self.applied_through
        {
            return Err(SessionError::Corrupt("invalid minimum reference floor"));
        }
        if committed.reference > self.applied_through {
            return Err(SessionError::Corrupt("reference is not a preceding event"));
        }
        if committed.session_id.get() > self.session_id_reserved_through {
            return Err(SessionError::Corrupt(
                "session exceeds persisted reservation",
            ));
        }
        if Some(record.position) <= self.applied_through {
            return Err(SessionError::Corrupt("out-of-order committed position"));
        }
        if committed.kind == SessionEventKind::Application
            && let Some(member) = self.members.get_mut(&committed.session_id)
        {
            member.declared_reference = committed.reference;
        }
        if self.recent_positions.len() == position_window() {
            self.recent_positions.pop_front();
        }
        self.recent_positions.push_back(record.position);
        self.applied_through = Some(record.position);
        self.since_checkpoint += 1;
        self.minimum_reference = committed.minimum_reference;
        match committed.kind {
            SessionEventKind::Application => {}
            SessionEventKind::Joined => {
                if self
                    .announced
                    .insert(committed.session_id.clone(), committed.clone())
                    .is_some()
                {
                    return Err(SessionError::Corrupt("duplicate membership announcement"));
                }
            }
            SessionEventKind::Left => {
                self.announced
                    .remove(&committed.session_id)
                    .ok_or(SessionError::Corrupt("departure without announcement"))?;
                self.remove_member(&committed.session_id);
            }
        }
        if let Some(cache) = &self.live_cache {
            cache.publish(&committed);
        }
        Ok(())
    }

    /// Revokes local membership, active reads, and publisher authority without writing a departure.
    /// Safe to repeat when applying a departure after local close.
    fn remove_member(&mut self, session: &SessionId) {
        if let Some(cache) = &self.live_cache {
            cache.close_session(session);
        }
        if let Some(member) = self.members.remove(session) {
            member.closed.send_replace(true);
        }
        let mut publishers = self.publishers.lock().expect("publisher lock");
        publishers.entries.remove(session);
        publishers.refresh();
    }

    /// Retains and settles one service-authored membership mutation.
    /// For departures, the caller has already removed the member's reference contribution.
    async fn append_membership(
        &mut self,
        session: &SessionId,
        kind: SessionEventKind,
        metadata: &[u8],
    ) -> Result<EventPosition, SessionError<Storage::Error>> {
        self.checkpoint_if_due().await?;
        let reference = self.applied_through;
        let minimum = self.proposed_minimum(None, reference);
        let event = Event {
            payload: encode_membership(session, kind, reference, minimum, metadata)?,
            blob_tree: None,
        };
        let view = self.view()?;
        let input = event.clone();
        self.pending_control = Some(PendingControl {
            event: Some(event),
            future: self.retain_control(Box::pin(async move {
                append_once::<Storage>(&view, input).await
            })),
        });
        if let Some(cache) = &self.live_cache {
            cache.notify();
        }
        self.settle_control().await?;
        Ok(self.applied_through.expect("settled membership position"))
    }

    /// Ends local authority, then commits a departure if the membership was announced.
    async fn close_member(
        &mut self,
        session: &SessionId,
    ) -> Result<(), SessionError<Storage::Error>> {
        self.remove_member(session);
        if self.announced.contains_key(session)
            && let Err(error) = self
                .append_membership(session, SessionEventKind::Left, &[])
                .await
        {
            self.require_recovery();
            return Err(error);
        }
        Ok(())
    }

    /// Drives a retained mutation to settlement before allowing another state-dependent operation.
    async fn settle(&mut self) -> Result<(), SessionError<Storage::Error>> {
        let result = self.settle_control().await;
        if self.recovery_required {
            return result;
        }
        let failed = self
            .members
            .iter()
            .filter(|(_, member)| !member.active())
            .map(|(session, _)| session.clone())
            .collect::<Vec<_>>();
        for session in failed {
            self.close_member(&session).await?;
        }
        result
    }

    /// Settles only backend work; callers drain failed memberships before admitting new work.
    async fn settle_control(&mut self) -> Result<(), SessionError<Storage::Error>> {
        if self.recovery_required {
            return Err(SessionError::RecoveryRequired);
        }
        if let Some(pending) = &mut self.pending_control {
            let result = pending.future.as_mut().await;
            let pending = self.pending_control.take().expect("settled mutation");
            if matches!(
                &result,
                Err(SessionError::RecoveryRequired | SessionError::Corrupt(_))
            ) {
                self.require_recovery();
            }
            let position = result?;
            if let Some(event) = pending.event {
                if let Err(error) = self.apply(&CommittedEvent { position, event }) {
                    self.require_recovery();
                    return Err(error);
                }
            } else {
                let mut publishers = self.publishers.lock().expect("publisher lock");
                publishers.latest = Some(position);
                publishers.refresh();
            }
        }
        Ok(())
    }

    /// Clones the active view only for an operation; never lends writer authority to callers.
    fn view(&self) -> Result<Arc<View<Storage>>, SessionError<Storage::Error>> {
        self.view.clone().ok_or(SessionError::Closed)
    }

    /// Rejects missing memberships and authority revoked by failure or cancellation.
    /// Callers remain responsible for settling any prior work their operation depends on.
    fn member(&self, session: &SessionId) -> Result<&Membership, SessionError<Storage::Error>> {
        self.members
            .get(session)
            .filter(|member| member.active())
            .ok_or(SessionError::Closed)
    }
}

impl Membership {
    /// Failed appends revoke authority even before the membership is removed.
    fn active(&self) -> bool {
        !self.failed.load(std::sync::atomic::Ordering::SeqCst)
    }
}

/// One runtime multiplexing an exclusively owned view into logical sessions.
pub struct LocalSequencer<Storage: SeaStorage> {
    /// Explicit experiment activation; all unbounded reads use this single registry.
    live_cache: Option<Arc<live_cache::LiveCache<Storage::Error>>>,
    /// Keeps independent backend invalidation registered for the opening lifetime.
    _invalidation: Option<sea_core::storage::InvalidationRegistration>,
    /// The sole owner of mutation sequencing and session membership.
    runtime: Arc<Mutex<Runtime<Storage>>>,
    /// Bounded admission, retained persistence work, and lifecycle exclusion.
    pipeline: pipeline::Pipeline<Storage>,
}

impl<Storage: SeaStorage + 'static> LocalSequencer<Storage> {
    /// Allocates a document-scoped numeric identity only after persisting its reservation.
    ///
    /// # Errors
    /// Rejects invalid references, exhausted identities, or unavailable checkpoint publication.
    ///
    /// # Panics
    /// Panics if an internal allocation invariant or a publisher-state lock is violated.
    pub async fn open_session(
        self: &Arc<Self>,
        reference: Option<EventPosition>,
    ) -> Result<LocalSession<Storage>, SessionError<Storage::Error>> {
        let _barrier = self.barrier().await;
        let mut runtime = self.runtime.lock().await;
        runtime.settle().await?;
        if !runtime.known_reference(reference).await? {
            return Err(SessionError::Rejected("invalid session reference"));
        }
        let ordinal = runtime
            .next_session
            .ok_or(SessionError::Rejected("session identity exhausted"))?;
        if ordinal > runtime.session_id_reserved_through {
            runtime.session_id_reserved_through = ordinal.saturating_add(255);
            runtime.publish_checkpoint().await?;
        }
        runtime.next_session = ordinal.checked_add(1);
        let session = SessionId::new(ordinal).expect("allocated identity is nonzero");
        let (closed, _) = watch::channel(false);
        runtime.members.insert(
            session.clone(),
            Membership {
                declared_reference: reference,
                closed,
                failed: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            },
        );
        Ok(LocalSession {
            sequencer: self.clone(),
            session,
            node_frame_limit: sea_core::node_batch::DEFAULT_FRAME_BYTES,
            admission: Arc::new(Mutex::new(())),
        })
    }

    /// Excludes admission and settles every accepted application before lifecycle work.
    async fn barrier(&self) -> RwLockWriteGuard<'_, ()> {
        let guard = self.pipeline.gate.write().await;
        self.pipeline.drain(&self.runtime).await;
        guard
    }

    /// Restores a checkpoint and replays the bounded committed suffix after it.
    /// Active membership is runtime-local; recovery requires fresh logical sessions.
    ///
    /// # Errors
    /// Returns backend failures, malformed records, or invalid membership transitions.
    /// # Panics
    /// Panics if an internal publisher-state lock was poisoned.
    pub async fn recover(view: View<Storage>) -> Result<Arc<Self>, SessionError<Storage::Error>> {
        Self::recover_inner(view, false).await
    }

    /// Recovers with the experimental shared live-read cache enabled for every unbounded read.
    ///
    /// Retention is unbounded until slow subscriptions are dropped or explicitly revoked.
    /// Finite reads and historical replay remain storage-backed.
    ///
    /// # Errors
    /// Returns recovery failures or rejects backends without independent invalidation signals,
    /// which cached readers need to detect failure without polling storage.
    /// # Panics
    /// Panics if an internal state lock is poisoned.
    pub async fn recover_with_live_cache(
        view: View<Storage>,
    ) -> Result<Arc<Self>, SessionError<Storage::Error>> {
        Self::recover_inner(view, true).await
    }

    /// Reports cache-owned allocations only; default openings return `None`.
    ///
    /// # Panics
    /// Panics if the cache state lock is poisoned.
    pub fn live_cache_stats(&self) -> Option<LiveCacheStats> {
        self.live_cache.as_ref().map(|cache| cache.stats())
    }

    /// Observes soft-budget pressure without retaining this opening or its cache.
    /// Default storage-backed openings return `None`; targets are selected by each observer.
    pub fn live_cache_pressure(&self) -> Option<LiveCachePressure<Storage::Error>> {
        self.live_cache
            .as_ref()
            .map(live_cache::LiveCache::pressure)
    }

    /// Issues neutral revocation capabilities for every current live subscription.
    /// Historical subscriptions are included, but do not retain cache entries.
    ///
    /// # Panics
    /// Panics if the cache state lock is poisoned.
    pub fn live_read_revocations(&self) -> Vec<LiveReadRevocation> {
        self.live_cache
            .as_ref()
            .map_or_else(Vec::new, live_cache::LiveCache::revocations)
    }

    /// Restores the applied prefix and closes outstanding memberships before enabling live delivery.
    async fn recover_inner(
        view: View<Storage>,
        enabled: bool,
    ) -> Result<Arc<Self>, SessionError<Storage::Error>> {
        let view = Arc::new(view);
        let live_cache = enabled.then(live_cache::LiveCache::new);
        let invalidation = if let Some(cache) = &live_cache {
            let weak = Arc::downgrade(cache);
            Some(
                view.observe_invalidation(Arc::new(move |error| {
                    if let Some(cache) = weak.upgrade() {
                        cache.terminate(live_cache::Terminal::Storage(error));
                    }
                }))
                .ok_or(SessionError::Rejected(
                    "backend does not support independent invalidation",
                ))?,
            )
        } else {
            None
        };
        if let Some(cache) = &live_cache {
            cache.recovered(None)?;
        }
        let recovered = view
            .checkpoint()
            .await
            .map_err(SessionError::Storage)?
            .map(checkpoint::Checkpoint::decode)
            .transpose()?
            .unwrap_or_default();
        let after = recovered.applied_through;
        let mut runtime = Runtime {
            live_cache: None,
            minimum_reference: recovered.minimum_reference,
            view: Some(view.clone()),
            members: BTreeMap::new(),
            announced: recovered.announced,
            recent_positions: VecDeque::new(),
            applied_through: after,
            since_checkpoint: 0,
            session_id_reserved_through: recovered.session_id_reserved_through,
            next_session: recovered.session_id_reserved_through.checked_add(1),
            pending_control: None,
            recovery_required: false,
            publishers: Arc::new(std::sync::Mutex::new(Publishers::default())),
        };
        let head = view.head().await.map_err(SessionError::Storage)?;
        if after > head {
            return Err(SessionError::Corrupt("checkpoint exceeds archive head"));
        }
        if let Some(head) = head {
            // Each record has two references and the final batch can cross the checkpoint interval.
            const MAX_VERIFIED: usize = 2 * (checkpoint::INTERVAL + pipeline::ENTRY_LIMIT);
            let mut records = view.read(after, Some(head));
            // The tail can repeat a pre-checkpoint floor on every record.
            // Keep verified positions separate from the live policy window.
            let mut verified = BTreeSet::new();
            while let Some(item) = records.next().await {
                if let MonitoredStreamItem::Item(record) = item.map_err(SessionError::Storage)? {
                    let event = decode_committed(&record)?;
                    for position in [event.reference, event.minimum_reference]
                        .into_iter()
                        .flatten()
                    {
                        if verified.contains(&position) {
                            continue;
                        }
                        if !runtime.known_reference(Some(position)).await? {
                            return Err(SessionError::Corrupt("invalid recovered reference"));
                        }
                        if Some(position) <= after && verified.len() < MAX_VERIFIED {
                            verified.insert(position);
                        }
                    }
                    runtime.apply(&record)?;
                }
            }
        }
        let latest = view
            .get_snapshot(LoadStart::LatestSnapshot)
            .await
            .map_err(SessionError::Storage)?;
        runtime.publishers.lock().expect("publisher lock").latest =
            latest.map(|snapshot| snapshot.at_event.id());
        for session in runtime.announced.keys().cloned().collect::<Vec<_>>() {
            runtime.close_member(&session).await?;
        }
        runtime.recent_positions.clear();
        if let Some(cache) = &live_cache {
            cache.recovered(runtime.applied_through)?;
        }
        runtime.live_cache = live_cache.clone();
        Ok(Arc::new(Self {
            live_cache,
            _invalidation: invalidation,
            runtime: Arc::new(Mutex::new(runtime)),
            pipeline: pipeline::Pipeline::new(),
        }))
    }

    /// Settles retained backend work, closes every session, and releases the owned view.
    /// Backend-dependent resources retained by independent streams may still prevent reopening.
    ///
    /// # Errors
    /// Returns a pending mutation failure or an unresolved outcome requiring recovery.
    /// # Panics
    /// Panics if an internal publisher-state lock was poisoned.
    pub async fn shutdown(&self) -> Result<(), SessionError<Storage::Error>> {
        let _barrier = self.barrier().await;
        let mut runtime = self.runtime.lock().await;
        runtime.settle().await?;
        for session in runtime.members.keys().cloned().collect::<Vec<_>>() {
            runtime.close_member(&session).await?;
        }
        runtime
            .publishers
            .lock()
            .expect("publisher lock")
            .entries
            .clear();
        runtime.view.take();
        if let Some(cache) = &self.live_cache {
            cache.terminate(live_cache::Terminal::Closed);
        }
        Ok(())
    }
}

/// Cloneable membership in one shared runtime; close affects only this membership.
pub struct LocalSession<Storage: SeaStorage> {
    /// Shared sequencing owner, not independent storage authority.
    sequencer: Arc<LocalSequencer<Storage>>,
    /// Structural budget; the transport may impose a lower limit per connection.
    pub(crate) node_frame_limit: usize,

    /// Unique connection identity for this membership.
    session: SessionId,
    /// Orders this membership's submissions through capacity waits, but not completion.
    admission: Arc<Mutex<()>>,
}

impl<Storage: SeaStorage> Clone for LocalSession<Storage> {
    fn clone(&self) -> Self {
        Self {
            sequencer: self.sequencer.clone(),

            session: self.session.clone(),
            node_frame_limit: self.node_frame_limit,
            admission: self.admission.clone(),
        }
    }
}

impl<Storage: SeaStorage + 'static> LocalSession<Storage> {
    /// Creates an experimental live read together with its subscription-only revoke capability.
    /// Ordinary unbounded `read` and `load` use the same registry and revocation contract.
    ///
    /// # Errors
    /// Rejects cache-disabled openings. Read initialization failures remain stream items.
    /// # Panics
    /// Panics if a cache lock is poisoned or subscription identities are exhausted.
    pub fn read_with_live_cache_revocation(
        &self,
        after: Option<EventPosition>,
    ) -> Result<RevocableLiveRead<Storage::Error>, SessionError<Storage::Error>> {
        let cache = self
            .sequencer
            .live_cache
            .as_ref()
            .ok_or(SessionError::Rejected("live cache is disabled"))?;
        Ok(live_read::read(self.clone(), cache, after))
    }

    /// Returns this membership's stable, sequencer-allocated identity.
    #[must_use]
    pub fn session_id(&self) -> &SessionId {
        &self.session
    }

    /// Publishes this membership once in archive order, retaining opaque public member metadata.
    /// Close and recovery publish an ordered departure.
    /// Exact retries return the original position; metadata cannot change within a membership.
    /// As with application appends, failure or cancellation after admission ends append authority.
    ///
    /// # Errors
    /// Returns closed-session, conflicting metadata, storage, or settlement errors.
    /// # Panics
    /// Panics if an internal publisher-state lock was poisoned.
    pub async fn announce_membership(
        &self,
        metadata: Bytes,
    ) -> Result<EventPosition, SessionError<Storage::Error>> {
        let _barrier = self.sequencer.barrier().await;
        let mut runtime = self.sequencer.runtime.lock().await;
        runtime.settle().await?;
        let mut guard = AppendGuard(Some(runtime.member(&self.session)?.failed.clone()));
        let result = self.announce_inner(&mut runtime, metadata).await;
        if result.is_ok() {
            guard.disarm();
        }
        drop(guard);
        if result.is_err() && !runtime.recovery_required {
            runtime.close_member(&self.session).await?;
        }
        result
    }

    /// Reuses the original position only for an exact metadata retry.
    async fn announce_inner(
        &self,
        runtime: &mut Runtime<Storage>,
        metadata: Bytes,
    ) -> Result<EventPosition, SessionError<Storage::Error>> {
        if let Some(announced) = runtime.announced.get(&self.session) {
            return if announced.committed.event.payload == metadata {
                Ok(announced.committed.position)
            } else {
                Err(SessionError::Rejected("membership metadata cannot change"))
            };
        }
        runtime
            .append_membership(&self.session, SessionEventKind::Joined, &metadata)
            .await
    }

    /// Submits once; failure or cancellation after admission ends this session's accepted prefix.
    async fn submit(
        &self,
        submission: EventSubmission,
    ) -> Result<EventPosition, SessionError<Storage::Error>> {
        #[cfg(not(target_arch = "wasm32"))]
        let admission = tokio::task::unconstrained(self.admission.lock()).await;
        #[cfg(target_arch = "wasm32")]
        let admission = self.admission.lock().await;
        let needs_settlement = {
            let runtime = self.sequencer.runtime.lock().await;
            runtime.pending_control.is_some()
                || runtime.members.values().any(|member| !member.active())
        };
        if needs_settlement {
            let _barrier = self.sequencer.barrier().await;
            self.sequencer.runtime.lock().await.settle().await?;
        }
        let result = self
            .sequencer
            .pipeline
            .submit(
                &self.sequencer.runtime,
                admission,
                self.session.clone(),
                submission,
            )
            .await;
        if result.is_err() {
            let _barrier = self.sequencer.barrier().await;
            let mut runtime = self.sequencer.runtime.lock().await;
            if !runtime.recovery_required {
                runtime.settle().await?;
            }
        }
        result
    }

    /// Closes this membership idempotently without closing the shared runtime.
    async fn close(&self) -> Result<(), SessionError<Storage::Error>> {
        let _barrier = self.sequencer.barrier().await;
        let mut runtime = self.sequencer.runtime.lock().await;
        if !runtime.members.contains_key(&self.session)
            && !runtime.announced.contains_key(&self.session)
        {
            return Ok(());
        }
        runtime.settle().await?;
        runtime.close_member(&self.session).await
    }

    /// Obtains a view only after validating current membership and settling prior work.
    async fn view(&self) -> Result<Arc<View<Storage>>, SessionError<Storage::Error>> {
        let _barrier = self.sequencer.barrier().await;
        let mut runtime = self.sequencer.runtime.lock().await;
        runtime.settle().await?;
        runtime.member(&self.session)?;
        runtime.view()
    }
}

impl<Storage: SeaStorage + 'static> sea_core::SeaService for LocalSession<Storage> {
    type Error = SessionError<Storage::Error>;
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Storage: SeaStorage + 'static> SeaAuthorSession for LocalSession<Storage> {
    async fn report_progress(&self, reference: EventPosition) -> Result<(), Self::Error> {
        let mut runtime = self.sequencer.runtime.lock().await;
        // Hints never cause archive reads. Ignore stale, unknown and not-yet-settled positions.
        let recent = runtime.recent_positions.binary_search(&reference).is_ok();
        let member = runtime
            .members
            .get_mut(&self.session)
            .filter(|member| member.active())
            .ok_or(SessionError::Closed)?;
        if recent {
            member.declared_reference = member.declared_reference.max(Some(reference));
        }
        Ok(())
    }

    async fn announce_membership(&self, metadata: Bytes) -> Result<EventPosition, Self::Error> {
        Self::announce_membership(self, metadata).await
    }
    async fn submit(&self, submission: EventSubmission) -> Result<EventPosition, Self::Error> {
        Self::submit(self, submission).await
    }
    async fn close(&self) -> Result<(), Self::Error> {
        Self::close(self).await
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Storage: SeaStorage + 'static> SeaArchive for LocalSession<Storage> {
    /// Storage reads initialize lazily; experimental unbounded reads register for revocation immediately.
    fn read(
        &self,
        after: Option<EventPosition>,
        stop_after: Option<EventPosition>,
    ) -> ArchiveStream<SessionCommittedEvent, EventPosition, Self::Error> {
        if stop_after.is_none()
            && let Some(cache) = &self.sequencer.live_cache
        {
            return live_read::read(self.clone(), cache, after).0;
        }
        storage_read::read(self.clone(), after, stop_after)
    }

    async fn load(
        &self,
        start: LoadStart,
        hint: BlobTreeHint,
    ) -> Result<SessionLoad<Self::Error>, Self::Error> {
        let loaded = self.load_bodies(start, hint).await?;
        Ok(SessionLoad {
            snapshot: loaded.snapshot,
            content: blob_tree::materialize(loaded.content),
            events: loaded.events,
        })
    }

    async fn load_bodies(
        &self,
        start: LoadStart,
        hint: BlobTreeHint,
    ) -> Result<sea_core::SessionBodyLoad<Self::Error>, Self::Error> {
        let snapshot = self.get_snapshot(start).await?;
        let after = snapshot.map(|snapshot| snapshot.at_event);
        let roots = snapshot.map(|snapshot| snapshot.root).into_iter().collect();
        Ok(sea_core::SessionBodyLoad {
            snapshot,
            content: self.open_blob_trees(roots, hint),
            events: self.read(after, None),
        })
    }

    async fn get_snapshot(&self, start: LoadStart) -> Result<Option<SessionSnapshot>, Self::Error> {
        self.view()
            .await?
            .get_snapshot(start)
            .await
            .map(|stored| {
                stored.map(|snapshot| SessionSnapshot {
                    root: snapshot.root.id(),
                    at_event: snapshot.at_event.id(),
                })
            })
            .map_err(SessionError::Storage)
    }
    async fn put_blob(&self, payload: Bytes) -> Result<BlobTreeId, Self::Error> {
        self.view()
            .await?
            .blobs()
            .put_blob(payload)
            .await
            .map(|handle| handle.id())
            .map_err(SessionError::Storage)
    }
    #[cfg(not(target_arch = "wasm32"))]
    async fn put_blob_body(
        &self,
        body: sea_core::BlobBody,
    ) -> Result<BlobTreeId, sea_core::BlobUploadError<Self::Error>> {
        self.view()
            .await
            .map_err(sea_core::BlobUploadError::Source)?
            .blobs()
            .put_blob_body(body)
            .await
            .map(|handle| handle.id())
            .map_err(|error| error.map_source(SessionError::Storage))
    }
    fn get_blob_trees(
        &self,
        roots: Vec<BlobTreeId>,
        hint: BlobTreeHint,
    ) -> BlobTreeStream<Self::Error> {
        blob_tree::materialize(self.open_blob_trees(roots, hint))
    }
    fn open_blob_trees(
        &self,
        roots: Vec<BlobTreeId>,
        hint: BlobTreeHint,
    ) -> sea_core::BlobTreeBodyStream<Self::Error> {
        blob_tree::open(self.clone(), roots, hint)
    }
    async fn put_node(&self, node: BlobTreeNode) -> Result<BlobTreeId, Self::Error> {
        self.view()
            .await?
            .blobs()
            .put_node(node)
            .await
            .map(|handle| handle.id())
            .map_err(SessionError::Storage)
    }

    fn node_frame_limit(&self) -> usize {
        self.node_frame_limit
    }

    async fn put_nodes(
        &self,
        nodes: Vec<BlobTreeNode>,
    ) -> Result<sea_core::node_batch::UploadOutcome, Self::Error> {
        use sea_core::{
            node_batch::{self, UploadOutcome},
            storage::NodePublication,
        };
        if nodes.is_empty() {
            return Ok(UploadOutcome::Complete);
        }
        let first = node_batch::validate(&nodes, self.node_frame_limit())
            .map_err(SessionError::Rejected)?;
        let view = self.view().await?;
        for (node, publish) in nodes.into_iter().zip(first) {
            if publish
                && let NodePublication::Missing(id, _) = view
                    .blobs()
                    .publish_node(node)
                    .await
                    .map_err(SessionError::Storage)?
            {
                return Ok(UploadOutcome::Missing(id, Vec::new()));
            }
        }
        Ok(UploadOutcome::Complete)
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Storage: SeaStorage + 'static> SeaSnapshotCoordinator for LocalSession<Storage> {
    async fn coordinate_snapshots(
        &self,
        participation: SnapshotParticipation,
    ) -> Result<SessionStream<SnapshotCoordination, Self::Error>, Self::Error> {
        let _barrier = self.sequencer.barrier().await;
        let mut runtime = self.sequencer.runtime.lock().await;
        runtime.settle().await?;
        runtime.member(&self.session)?;
        let mut publishers = runtime.publishers.lock().expect("publisher lock");
        let registration = publishers
            .last_issued_fence
            .checked_add(1)
            .ok_or(SessionError::Rejected("publisher fence exhausted"))?;
        publishers.last_issued_fence = registration;
        let alive = Arc::new(());
        let (updates, receiver) = watch::channel(SnapshotCoordination::default());
        publishers.entries.insert(
            self.session.clone(),
            Publisher {
                participation,
                alive: Arc::downgrade(&alive),
                registration,
                updates,
            },
        );
        publishers.refresh();
        let lease = PublisherLease {
            publishers: runtime.publishers.clone(),
            session: self.session.clone(),
            registration,
            _alive: alive,
        };
        Ok(Box::pin(stream::unfold(
            (receiver, true, lease),
            |(mut receiver, first, lease)| async move {
                if !first && receiver.changed().await.is_err() {
                    return None;
                }
                let update = receiver.borrow_and_update().clone();
                Some((Ok(update), (receiver, false, lease)))
            },
        )))
    }

    async fn publish_snapshot(
        &self,
        expected_parent: Option<EventPosition>,
        fence: Option<u64>,
        snapshot: SessionSnapshot,
    ) -> Result<SessionSnapshot, Self::Error> {
        let _barrier = self.sequencer.barrier().await;
        let mut runtime = self.sequencer.runtime.lock().await;
        runtime.settle().await?;
        runtime.member(&self.session)?;
        {
            let mut publishers = runtime.publishers.lock().expect("publisher lock");
            publishers.refresh();
            let authorized = match publishers
                .entries
                .get(&self.session)
                .map(|publisher| publisher.participation)
            {
                Some(SnapshotParticipation::ClientSelected) => fence.is_none(),
                Some(SnapshotParticipation::SeaSelected) => publishers
                    .nominee
                    .as_ref()
                    .is_some_and(|(session, _, current)| {
                        session == &self.session && Some(*current) == fence
                    }),
                _ => false,
            };
            if !authorized {
                return Err(SessionError::Rejected(
                    "snapshot publisher is not authorized",
                ));
            }
        }
        let view = runtime.view()?;
        let position = snapshot.at_event;
        let root = view
            .blobs()
            .resolve(snapshot.root)
            .await
            .map_err(SessionError::Storage)?
            .ok_or(SessionError::InvalidSnapshotReference(
                "snapshot tree is unavailable",
            ))?;
        let at_event = view
            .resolve_position(position)
            .await
            .map_err(SessionError::Storage)?
            .filter(|_| Some(position) <= runtime.applied_through)
            .ok_or(SessionError::InvalidSnapshotReference(
                "snapshot event is unavailable",
            ))?;
        if let Some(existing) = view
            .get_snapshot(LoadStart::ReplayAtLeastAllAfter(position))
            .await
            .map_err(SessionError::Storage)?
            && existing.at_event.id() == position
        {
            return if existing.root.id() == snapshot.root {
                Ok(snapshot)
            } else {
                Err(SessionError::Rejected(
                    "snapshot position already has a different root",
                ))
            };
        }
        let latest = runtime.publishers.lock().expect("publisher lock").latest;
        if latest != expected_parent || latest.is_some_and(|latest| position <= latest) {
            return Err(SessionError::Rejected(
                "snapshot parent conflicts or position regresses",
            ));
        }
        let input = Snapshot { root, at_event };
        runtime.pending_control = Some(PendingControl {
            event: None,
            future: runtime.retain_control(Box::pin(async move {
                match view.publish_snapshot(&input).await {
                    Ok(()) => Ok(position),
                    Err(error) if error.kind() == ErrorKind::Ambiguous => {
                        let existing = view
                            .get_snapshot(LoadStart::ReplayAtLeastAllAfter(position))
                            .await
                            .map_err(|_| SessionError::RecoveryRequired)?;
                        match existing {
                            Some(existing)
                                if existing.at_event.id() == position
                                    && existing.root.id() == input.root.id() =>
                            {
                                Ok(position)
                            }
                            Some(existing) if existing.at_event.id() == position => Err(
                                SessionError::Corrupt("ambiguous publication has a different root"),
                            ),
                            _ => Err(SessionError::RecoveryRequired),
                        }
                    }
                    Err(error) => Err(SessionError::Storage(error)),
                }
            })),
        });
        if let Some(cache) = &runtime.live_cache {
            cache.notify();
        }
        runtime.settle().await?;
        Ok(snapshot)
    }

    /// Removes current registration without cancelling an already admitted snapshot publication.
    async fn revoke_snapshot_publisher(&self) -> Result<(), Self::Error> {
        let runtime = self.sequencer.runtime.lock().await;
        let mut publishers = runtime.publishers.lock().expect("publisher lock");
        publishers.entries.remove(&self.session);
        publishers.refresh();
        Ok(())
    }
}

/// Appends once and reconciles a returned ambiguous result; never resubmits the event.
async fn append_once<Storage: SeaStorage>(
    view: &View<Storage>,
    event: Event,
) -> Result<EventPosition, SessionError<Storage::Error>> {
    let tree = match event.blob_tree {
        Some(id) => Some(
            view.blobs()
                .resolve(id)
                .await
                .map_err(SessionError::Storage)?
                .ok_or(SessionError::Rejected("event tree unavailable"))?,
        ),
        None => None,
    };
    let before = view.head().await.map_err(SessionError::Storage)?;
    match view.append(event.payload.clone(), tree.as_ref()).await {
        Ok(handle) => Ok(handle.id()),
        Err(error) if error.kind() == ErrorKind::Ambiguous => {
            let head = view
                .head()
                .await
                .map_err(|_| SessionError::RecoveryRequired)?;
            if let Some(head) = head {
                let mut records = view.read(before, Some(head));
                while let Some(item) = records.next().await {
                    if let MonitoredStreamItem::Item(record) =
                        item.map_err(|_| SessionError::RecoveryRequired)?
                    {
                        if record.event == event {
                            return Ok(record.position);
                        }
                        return Err(SessionError::Corrupt(
                            "unexpected concurrent archive writer",
                        ));
                    }
                }
            }
            Err(SessionError::Rejected("append settled without commitment"))
        }
        Err(error) => Err(SessionError::Storage(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sea_core::BlobTreeIdKind;
    use sea_core::{BlobId, SeaArchiveExt};
    use sea_core::{MonitoredStreamStatus, storage::DocumentId};
    use sea_memory::MemoryStorage;

    /// Creates a fresh document with the default storage-backed sequencer.
    /// The caller retains storage ownership for reopening and lifetime checks.
    pub(super) async fn create_sequencer<Storage: SeaStorage + 'static>(
        storage: &Storage,
    ) -> (DocumentId, Arc<LocalSequencer<Storage>>) {
        let (id, view) = storage.create_view().await.unwrap();
        let sequencer = LocalSequencer::<Storage>::recover(view).await.unwrap();
        (id, sequencer)
    }

    /// Reacquires an existing document after the test releases its previous opening.
    pub(super) async fn reopen<Storage: SeaStorage + 'static>(
        storage: &Storage,
        id: &DocumentId,
    ) -> Arc<LocalSequencer<Storage>> {
        let view = storage.open_view(id).await.unwrap().expect("known view");
        LocalSequencer::<Storage>::recover(view).await.unwrap()
    }

    #[tokio::test]
    async fn committed_minimum_survives_new_members_and_recovery() {
        let storage = MemoryStorage::new();
        let (id, runtime) = create_sequencer(&storage).await;
        let first = member(&runtime).await;
        first.announce_membership(Bytes::new()).await.unwrap();
        let initial = first.submit(submission(b"initial")).await.unwrap();
        let mut advancing = submission(b"advance");
        advancing.reference = Some(initial);
        let advanced = first.submit(advancing).await.unwrap();
        let mut history = first.read(Some(initial), Some(advanced));
        assert_eq!(
            data(&mut history).await.unwrap().minimum_reference,
            Some(initial)
        );
        drop(history);
        first.close().await.unwrap();
        let stale = member(&runtime).await;
        stale.announce_membership(Bytes::new()).await.unwrap();
        assert!(
            stale
                .submit(submission(b"missing-reference"))
                .await
                .is_err()
        );
        assert!(matches!(
            stale.submit(submission(b"queued")).await,
            Err(SessionError::Closed)
        ));
        drop((stale, first, runtime));
        let recovered = reopen(&storage, &id).await;
        let fresh = member(&recovered).await;
        let mut below = submission(b"below-floor");
        below.reference = Some(initial);
        assert!(fresh.submit(below).await.is_err());
        let valid = recovered.open_session(None).await.unwrap();
        let observer = member(&recovered).await;
        let mut replay = observer.read(None, None);
        let mut minimum = None;
        for _ in 0..6 {
            let event = data(&mut replay).await.unwrap();
            assert!(event.minimum_reference >= minimum);
            minimum = event.minimum_reference;
        }
        assert!(minimum >= Some(advanced));
        drop(replay);
        let mut current = submission(b"current-context");
        current.reference = minimum;
        valid.submit(current).await.unwrap();
    }

    #[tokio::test]
    async fn progress_only_affects_subsequent_commits_and_is_scoped_to_live_members() {
        let storage = MemoryStorage::new();
        let (id, runtime) = create_sequencer(&storage).await;
        let observer = member(&runtime).await;
        let writer = member(&runtime).await;
        let first = writer.submit(submission(b"one")).await.unwrap();
        observer
            .report_progress(EventPosition::new(u64::MAX))
            .await
            .unwrap();
        let mut input = submission(b"two");
        input.reference = Some(first);
        let second = writer.submit(input).await.unwrap();
        observer.report_progress(second).await.unwrap();
        observer.report_progress(first).await.unwrap();
        assert_eq!(runtime.runtime.lock().await.minimum_reference, None);

        let mut next = submission(b"three");
        next.reference = Some(second);
        let third = writer.submit(next).await.unwrap();
        let mut history = writer.read(None, Some(third));
        for (position, minimum) in [(first, None), (second, None), (third, Some(second))] {
            let event = data(&mut history).await.unwrap();
            assert_eq!(event.committed.position, position);
            assert_eq!(event.minimum_reference, minimum);
        }
        assert!(data(&mut history).await.is_none());
        observer.close().await.unwrap();
        assert!(matches!(
            observer.report_progress(third).await,
            Err(SessionError::Closed)
        ));
        writer.report_progress(third).await.unwrap();
        drop((history, writer, observer, runtime));
        let recovered = reopen(&storage, &id).await;
        assert_eq!(
            recovered.runtime.lock().await.minimum_reference,
            Some(second)
        );
    }

    #[tokio::test]
    async fn idle_members_cannot_pin_the_debounced_reference_window() {
        let storage = MemoryStorage::new();
        let (_, runtime) = create_sequencer(&storage).await;
        let idle = member(&runtime).await;
        let writer = member(&runtime).await;
        let mut reference = None;
        let mut advances = Vec::new();
        for _ in 0..1152 {
            reference = Some(
                writer
                    .submit(EventSubmission {
                        reference,
                        event: Event {
                            payload: Bytes::new(),
                            blob_tree: None,
                        },
                    })
                    .await
                    .unwrap(),
            );
            let floor = runtime.runtime.lock().await.minimum_reference;
            if advances.last().copied().flatten() != floor {
                advances.push(floor);
            }
        }
        assert_eq!(
            advances,
            vec![Some(EventPosition::new(64)), Some(EventPosition::new(128))]
        );
        assert!(idle.submit(submission(b"too-old")).await.is_err());
    }

    #[tokio::test]
    async fn snapshot_boundary_retains_its_floor_after_recovery() {
        let storage = MemoryStorage::new();
        let (id, runtime) = create_sequencer(&storage).await;
        let writer = member(&runtime).await;
        let participation = writer
            .coordinate_snapshots(SnapshotParticipation::ClientSelected)
            .await
            .unwrap();
        let initial = writer.submit(submission(b"initial")).await.unwrap();
        let mut advancing = submission(b"advance");
        advancing.reference = Some(initial);
        let advanced = writer.submit(advancing).await.unwrap();
        let root = writer
            .put_blob(Bytes::from_static(b"snapshot"))
            .await
            .unwrap();
        writer
            .publish_snapshot(
                None,
                None,
                SessionSnapshot {
                    root,
                    at_event: advanced,
                },
            )
            .await
            .unwrap();
        drop((participation, writer, runtime));
        let recovered = reopen(&storage, &id).await;
        let reader = member(&recovered).await;
        let loaded = reader
            .load(LoadStart::LatestSnapshot, BlobTreeHint::default())
            .await
            .unwrap();
        let boundary = loaded.snapshot.unwrap().at_event;
        assert_eq!(boundary, advanced);
        let mut event = reader.read(Some(initial), Some(boundary));
        assert_eq!(
            data(&mut event).await.unwrap().minimum_reference,
            Some(initial)
        );
        assert_eq!(
            recovered.runtime.lock().await.minimum_reference,
            Some(initial)
        );
    }

    #[tokio::test]
    async fn announced_membership_orders_departure_on_close_and_recovery() {
        let storage = MemoryStorage::new();
        let (id, runtime) = create_sequencer(&storage).await;
        let observer = member(&runtime).await;
        let first = member(&runtime).await;
        let joined = first
            .announce_membership(Bytes::from_static(b"metadata"))
            .await
            .unwrap();
        assert_eq!(
            first
                .announce_membership(Bytes::from_static(b"metadata"))
                .await
                .unwrap(),
            joined
        );
        let edit = first.submit(submission(b"first")).await.unwrap();
        assert!(joined < edit);
        let mut history = observer.read(None, None);
        assert_eq!(
            data(&mut history).await.unwrap().kind,
            SessionEventKind::Joined
        );
        assert_eq!(
            data(&mut history).await.unwrap().kind,
            SessionEventKind::Application
        );
        assert!(first.announce_membership(Bytes::new()).await.is_err());
        assert!(matches!(
            first.submit(submission(b"after-conflict")).await,
            Err(SessionError::Closed)
        ));
        first.close().await.unwrap();
        first.close().await.unwrap();
        let departed = data(&mut history).await.unwrap();
        assert_eq!(departed.kind, SessionEventKind::Left);
        assert!(edit < departed.committed.position);

        let second = member(&runtime).await;
        second.announce_membership(Bytes::new()).await.unwrap();
        let replacement = runtime.open_session(None).await.unwrap();
        assert_eq!(
            data(&mut history).await.unwrap().kind,
            SessionEventKind::Joined
        );
        assert!(
            runtime
                .runtime
                .lock()
                .await
                .members
                .contains_key(&second.session)
        );
        second.close().await.unwrap();
        assert_eq!(
            data(&mut history).await.unwrap().kind,
            SessionEventKind::Left
        );
        assert!(second.submit(submission(b"stale")).await.is_err());
        replacement
            .announce_membership(Bytes::from_static(b"replacement"))
            .await
            .unwrap();
        drop((history, observer, first, second, replacement, runtime));

        let recovered = reopen(&storage, &id).await;
        let observer = member(&recovered).await;
        let mut replay = observer.read(None, None);
        let mut kinds = Vec::new();
        for _ in 0..7 {
            kinds.push(data(&mut replay).await.unwrap().kind);
        }
        assert_eq!(
            kinds,
            vec![
                SessionEventKind::Joined,
                SessionEventKind::Application,
                SessionEventKind::Left,
                SessionEventKind::Joined,
                SessionEventKind::Left,
                SessionEventKind::Joined,
                SessionEventKind::Left,
            ]
        );
        let mut application = observer.read(None, Some(edit));
        data(&mut application).await.unwrap();
        assert_eq!(
            data(&mut application).await.unwrap().committed.position,
            edit
        );
    }

    #[tokio::test]
    async fn internal_checkpoints_recover_bounded_tail_and_outstanding_departures() {
        let storage = MemoryStorage::new();
        let (id, runtime) = create_sequencer(&storage).await;
        let writer = member(&runtime).await;
        writer
            .announce_membership(Bytes::from_static(b"writer"))
            .await
            .unwrap();
        let mut reference = None;
        for _ in 0..1400 {
            let mut event = submission(b"event");
            event.reference = reference;
            reference = Some(writer.submit(event).await.unwrap());
        }
        let late = member(&runtime).await;
        late.announce_membership(Bytes::new()).await.unwrap();
        let unannounced = member(&runtime).await;
        let (boundary, floor, head) = {
            let state = runtime.runtime.lock().await;
            assert_eq!(state.recent_positions.len(), position_window());
            let view = state.view().unwrap();
            let checkpoint =
                checkpoint::Checkpoint::decode::<()>(view.checkpoint().await.unwrap().unwrap())
                    .unwrap();
            assert!(
                view.get_snapshot(LoadStart::LatestSnapshot)
                    .await
                    .unwrap()
                    .is_none()
            );
            (
                checkpoint.applied_through.unwrap(),
                state.minimum_reference,
                state.recent_positions.back().copied().unwrap(),
            )
        };
        assert!(head.get() - boundary.get() < 2 * checkpoint::INTERVAL as u64);
        drop((writer, late, unannounced, runtime));
        let recovered = reopen(&storage, &id).await;
        {
            let state = recovered.runtime.lock().await;
            assert!(state.announced.is_empty());
            assert!(state.recent_positions.is_empty());
            assert!(state.applied_through > Some(head));
            assert!(state.minimum_reference >= floor);
            assert!(state.since_checkpoint <= 2 * checkpoint::INTERVAL);
        }
        let reader = member(&recovered).await;
        let mut departures = reader.read(Some(head), Some(EventPosition::new(head.get() + 2)));
        for _ in 0..2 {
            assert_eq!(
                data(&mut departures).await.unwrap().kind,
                SessionEventKind::Left
            );
        }
        assert!(data(&mut departures).await.is_none());
    }

    #[tokio::test]
    async fn recovery_rejects_a_checkpoint_ahead_of_the_archive() {
        let (_, view) = MemoryStorage::new().create_view().await.unwrap();
        let checkpoint = checkpoint::Checkpoint {
            applied_through: Some(EventPosition::new(1)),
            ..checkpoint::Checkpoint::default()
        };
        view.publish_checkpoint(checkpoint.encode::<()>().unwrap())
            .await
            .unwrap();
        assert!(matches!(
            LocalSequencer::<MemoryStorage>::recover(view).await,
            Err(SessionError::Corrupt("checkpoint exceeds archive head"))
        ));
    }

    #[tokio::test]
    async fn checkpoint_at_head_recovers_without_live_policy_history() {
        let storage = MemoryStorage::new();
        let (id, runtime) = create_sequencer(&storage).await;
        let writer = member(&runtime).await;
        let first = writer.submit(submission(b"first")).await.unwrap();
        let mut second = submission(b"second");
        second.reference = Some(first);
        let head = writer.submit(second).await.unwrap();
        runtime
            .runtime
            .lock()
            .await
            .publish_checkpoint()
            .await
            .unwrap();
        drop((writer, runtime));
        let recovered = reopen(&storage, &id).await;
        {
            let mut state = recovered.runtime.lock().await;
            assert!(state.recent_positions.is_empty());
            assert_eq!(state.applied_through, Some(head));
            assert_eq!(state.minimum_reference, Some(first));
            assert_eq!(state.since_checkpoint, 0);
            assert!(state.known_reference(Some(first)).await.unwrap());
        }
        let fresh = member(&recovered).await;
        let mut next = submission(b"next");
        next.reference = Some(head);
        let next = fresh.submit(next).await.unwrap();
        let state = recovered.runtime.lock().await;
        assert_eq!(
            state.recent_positions.iter().copied().collect::<Vec<_>>(),
            vec![next]
        );
        assert_eq!(state.applied_through, Some(next));
        assert!(state.minimum_reference >= Some(first));
    }

    #[tokio::test]
    async fn allocation_reserves_before_exposure_and_skips_unused_ids_after_restart() {
        let storage = MemoryStorage::new();
        let (id, runtime) = create_sequencer(&storage).await;
        let first = runtime.open_session(None).await.unwrap();
        assert_eq!(first.session_id().as_bytes().as_ref(), 1_u64.to_be_bytes());
        let checkpoint = {
            let state = runtime.runtime.lock().await;
            checkpoint::Checkpoint::decode::<()>(
                state.view().unwrap().checkpoint().await.unwrap().unwrap(),
            )
            .unwrap()
        };
        assert_eq!(checkpoint.session_id_reserved_through, 256);
        assert!(checkpoint.applied_through.is_none());
        drop((first, runtime));
        let runtime = reopen(&storage, &id).await;
        let next = runtime.open_session(None).await.unwrap();
        assert_eq!(next.session_id().as_bytes().as_ref(), 257_u64.to_be_bytes());
        assert!(runtime.runtime.lock().await.recent_positions.is_empty());
        drop(next);
        {
            let mut state = runtime.runtime.lock().await;
            state.session_id_reserved_through = u64::MAX;
            state.next_session = Some(u64::MAX);
            state.publish_checkpoint().await.unwrap();
        }
        let last = runtime.open_session(None).await.unwrap();
        assert_eq!(
            last.session_id().as_bytes().as_ref(),
            u64::MAX.to_be_bytes()
        );
        assert!(runtime.open_session(None).await.is_err());
        drop((last, runtime));
        let runtime = reopen(&storage, &id).await;
        assert!(runtime.open_session(None).await.is_err());
    }

    /// Produces one stable application submission for session tests.
    pub(super) fn submission(value: &'static [u8]) -> EventSubmission {
        EventSubmission {
            reference: None,
            event: Event {
                payload: Bytes::from_static(value),
                blob_tree: None,
            },
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_sessions_deliver_each_submission_once_with_lazy_errors_and_progress() {
        let storage = MemoryStorage::new();
        let (id, runtime) = create_sequencer(&storage).await;
        let first = member(&runtime).await;
        let second = member(&runtime).await;
        let mut live = first.read(None, None);
        assert_eq!(live.progress().previous, None);
        assert!(matches!(
            live.next().await,
            Some(Ok(MonitoredStreamItem::Progress(_)))
        ));
        let mut tasks = Vec::new();
        for index in 0..32 {
            let session = if index % 2 == 0 {
                first.clone()
            } else {
                second.clone()
            };
            tasks.push(tokio::spawn(async move {
                let payload = Bytes::from(index.to_string());
                session
                    .submit(EventSubmission {
                        reference: None,
                        event: Event {
                            payload,
                            blob_tree: None,
                        },
                    })
                    .await
                    .unwrap()
            }));
        }
        let mut positions = BTreeSet::new();
        for task in tasks {
            positions.insert(task.await.unwrap());
        }
        assert_eq!(positions.len(), 32);
        assert_eq!(live.progress().latest_known, positions.last().copied());
        assert_eq!(live.progress().status, MonitoredStreamStatus::FallenBehind);
        for expected in &positions {
            let event = data(&mut live).await.unwrap();
            assert_eq!(event.committed.position, *expected);
            assert_eq!(live.progress().previous, Some(*expected));
            let progress = live.progress();
            assert!(progress.latest_known >= progress.previous);
            if progress.status == MonitoredStreamStatus::FallenBehind {
                assert!(progress.previous < progress.latest_known);
            }
        }
        assert!(
            matches!(live.next().await, Some(Ok(MonitoredStreamItem::Progress(progress)))
            if progress.status == MonitoredStreamStatus::AwaitingNewItems && progress.previous == progress.latest_known)
        );
        let mut invalid = first.read(None, Some(EventPosition::new(u64::MAX)));
        assert_eq!(
            invalid.progress().status,
            MonitoredStreamStatus::StreamingBacklog
        );
        assert_eq!(
            invalid.next().await.unwrap().unwrap_err().kind(),
            ErrorKind::InvalidPosition
        );
        assert!(invalid.next().await.is_none());
        first.close().await.unwrap();
        second.close().await.unwrap();
        assert!(
            storage.open_view(&id).await.is_err(),
            "runtime, not its membership count, owns the view"
        );
        drop((live, invalid));
        runtime.shutdown().await.unwrap();
        assert!(storage.open_view(&id).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn recovery_rejects_inconsistent_floor_reservation_and_membership_metadata() {
        let session = SessionId::new(1).unwrap();
        let first = EventPosition::new(1);
        let encode = |reference, floor| {
            encode_submission::<sea_memory::MemoryStorageError>(
                &session, reference, floor, b"payload",
            )
            .unwrap()
        };
        let joined = encode_membership::<sea_memory::MemoryStorageError>(
            &session,
            SessionEventKind::Joined,
            None,
            None,
            b"member",
        )
        .unwrap();
        let left = encode_membership::<sea_memory::MemoryStorageError>(
            &session,
            SessionEventKind::Left,
            None,
            None,
            b"",
        )
        .unwrap();
        for (records, expected) in [
            (
                vec![encode(Some(first), None)],
                "invalid recovered reference",
            ),
            (
                vec![encode(None, None), encode(None, Some(first))],
                "invalid minimum reference floor",
            ),
            (
                vec![
                    encode(None, None),
                    encode(Some(first), Some(first)),
                    encode(Some(first), None),
                ],
                "invalid minimum reference floor",
            ),
            (
                vec![
                    encode_submission::<sea_memory::MemoryStorageError>(
                        &SessionId::new(257).unwrap(),
                        None,
                        None,
                        b"unreserved",
                    )
                    .unwrap(),
                ],
                "session exceeds persisted reservation",
            ),
            (
                vec![joined.clone(), joined],
                "duplicate membership announcement",
            ),
            (vec![left], "departure without announcement"),
        ] {
            let storage = MemoryStorage::new();
            let (_, view) = storage.create_view().await.unwrap();
            view.publish_checkpoint(
                checkpoint::Checkpoint {
                    session_id_reserved_through: 256,
                    ..checkpoint::Checkpoint::default()
                }
                .encode::<()>()
                .unwrap(),
            )
            .await
            .unwrap();
            for record in records {
                view.append(record, None).await.unwrap();
            }
            assert!(
                matches!(
                    LocalSequencer::<MemoryStorage>::recover(view).await,
                    Err(SessionError::Corrupt(reason)) if reason == expected
                ),
                "{expected}"
            );
        }
    }

    #[tokio::test]
    async fn recovery_rejects_malformed_records_but_preserves_equal_submissions() {
        let storage = MemoryStorage::new();
        let (_, malformed) = storage.create_view().await.unwrap();
        malformed
            .append(Bytes::from_static(b"not a sequencer record"), None)
            .await
            .unwrap();
        assert!(matches!(
            LocalSequencer::<MemoryStorage>::recover(malformed).await,
            Err(SessionError::Corrupt(_))
        ));
        let (_, duplicate) = storage.create_view().await.unwrap();
        let payload = encode_submission::<sea_memory::MemoryStorageError>(
            &SessionId::new(1).unwrap(),
            None,
            None,
            b"payload",
        )
        .unwrap();
        duplicate
            .publish_checkpoint(
                checkpoint::Checkpoint {
                    session_id_reserved_through: 256,
                    ..checkpoint::Checkpoint::default()
                }
                .encode::<()>()
                .unwrap(),
            )
            .await
            .unwrap();
        duplicate.append(payload.clone(), None).await.unwrap();
        duplicate.append(payload, None).await.unwrap();
        let recovered = LocalSequencer::<MemoryStorage>::recover(duplicate)
            .await
            .unwrap();
        let observer = member(&recovered).await;
        let mut replay = observer.read(None, None);
        let first = data(&mut replay).await.unwrap();
        let second = data(&mut replay).await.unwrap();
        assert_eq!(first.committed.event, second.committed.event);
        assert_eq!(first.session_id, second.session_id);
        assert!(first.committed.position < second.committed.position);
    }

    /// Opens a fresh member with no declared reference.
    pub(super) async fn member<Storage: SeaStorage + 'static>(
        runtime: &Arc<LocalSequencer<Storage>>,
    ) -> LocalSession<Storage> {
        runtime.open_session(None).await.unwrap()
    }

    /// Returns data while allowing an implementation to emit progress first.
    pub(super) async fn data<Error: std::fmt::Debug>(
        stream: &mut ArchiveStream<SessionCommittedEvent, EventPosition, Error>,
    ) -> Option<SessionCommittedEvent> {
        while let Some(item) = stream.next().await {
            if let MonitoredStreamItem::Item(event) = item.unwrap() {
                return Some(event);
            }
        }
        None
    }

    #[tokio::test]
    async fn session_conformance() {
        let storage = MemoryStorage::new();
        let (_, runtime) = create_sequencer(&storage).await;
        let first = member(&runtime).await;
        let second = member(&runtime).await;
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            sea_conformance::run_session_conformance(&first, &second),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn membership_positions_are_valid_snapshot_boundaries() {
        let storage = MemoryStorage::new();
        let (_, runtime) = create_sequencer(&storage).await;
        let publisher = member(&runtime).await;
        let participant = member(&runtime).await;
        let root = publisher.put_blob(Bytes::new()).await.unwrap();
        let _registration = publisher
            .coordinate_snapshots(SnapshotParticipation::ClientSelected)
            .await
            .unwrap();
        let joined = participant.announce_membership(Bytes::new()).await.unwrap();
        participant.close().await.unwrap();
        let mut events = publisher.read(None, None);
        let mut parent = None;
        for kind in [SessionEventKind::Joined, SessionEventKind::Left] {
            let event = data(&mut events).await.unwrap();
            assert_eq!(event.kind, kind);
            if kind == SessionEventKind::Joined {
                assert_eq!(event.committed.position, joined);
            }
            let at_event = event.committed.position;
            let receipt = publisher
                .publish_snapshot(parent, None, SessionSnapshot { root, at_event })
                .await
                .unwrap();
            assert_eq!(receipt.at_event, event.committed.position);
            let stored = publisher
                .get_snapshot(LoadStart::LatestSnapshot)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(stored.at_event, event.committed.position);
            assert_eq!(stored.root, root);
            parent = Some(event.committed.position);
        }
    }

    #[tokio::test]
    async fn snapshot_parent_position_and_publisher_fences_are_session_policy() {
        let storage = MemoryStorage::new();
        let (_, runtime) = create_sequencer(&storage).await;
        let first = member(&runtime).await;
        let second = member(&runtime).await;
        let root = first.put_blob(Bytes::new()).await.unwrap();
        let initial = first.submit(submission(b"initial")).await.unwrap();
        let snapshot = SessionSnapshot {
            root,
            at_event: initial,
        };
        assert!(first.publish_snapshot(None, None, snapshot).await.is_err());
        let mut nomination = first
            .coordinate_snapshots(SnapshotParticipation::SeaSelected)
            .await
            .unwrap();
        let fence = nomination.next().await.unwrap().unwrap().fence.unwrap();
        let client = second
            .coordinate_snapshots(SnapshotParticipation::ClientSelected)
            .await
            .unwrap();
        assert!(
            first
                .publish_snapshot(None, Some(fence), snapshot)
                .await
                .is_err()
        );
        drop(client);
        let new_fence = nomination.next().await.unwrap().unwrap().fence.unwrap();
        assert_ne!(fence, new_fence);
        assert!(
            first
                .publish_snapshot(None, Some(fence), snapshot)
                .await
                .is_err()
        );
        first
            .publish_snapshot(None, Some(new_fence), snapshot)
            .await
            .unwrap();
        let skipped = second.submit(submission(b"skipped")).await.unwrap();
        let next_position = second.submit(submission(b"next")).await.unwrap();
        let next = SessionSnapshot {
            root,
            at_event: next_position,
        };
        assert!(
            first
                .publish_snapshot(None, Some(new_fence), next)
                .await
                .is_err()
        );
        first
            .publish_snapshot(Some(initial), Some(new_fence), next)
            .await
            .unwrap();
        assert!(matches!(
            first
                .publish_snapshot(
                    Some(next_position),
                    Some(new_fence),
                    SessionSnapshot {
                        root,
                        at_event: skipped
                    },
                )
                .await,
            Err(SessionError::Rejected(_))
        ));
        first
            .publish_snapshot(None, Some(new_fence), snapshot)
            .await
            .unwrap();
        let different = first
            .put_blob(Bytes::from_static(b"different"))
            .await
            .unwrap();
        assert!(matches!(
            first
                .publish_snapshot(
                    Some(next_position),
                    Some(new_fence),
                    SessionSnapshot {
                        root: different,
                        at_event: snapshot.at_event
                    }
                )
                .await,
            Err(SessionError::Rejected(
                "snapshot position already has a different root"
            ))
        ));
        assert_registration_replacement(&first, nomination, snapshot, new_fence).await;
    }

    /// Dropping an older stream cannot revoke a newer registration for the same session.
    async fn assert_registration_replacement(
        first: &LocalSession<MemoryStorage>,
        nomination: SessionStream<
            SnapshotCoordination,
            SessionError<sea_memory::MemoryStorageError>,
        >,
        retry: SessionSnapshot,
        new_fence: u64,
    ) {
        let mut replacement = first
            .coordinate_snapshots(SnapshotParticipation::SeaSelected)
            .await
            .unwrap();
        drop(nomination);
        let fence = replacement.next().await.unwrap().unwrap().fence.unwrap();
        assert_ne!(fence, new_fence);
        first
            .publish_snapshot(None, Some(fence), retry)
            .await
            .unwrap();
        drop(replacement);
        assert!(
            first
                .publish_snapshot(None, Some(fence), retry)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn read_only_observes_publication_without_competing_for_nomination() {
        let (_, runtime) = create_sequencer(&MemoryStorage::new()).await;
        let observer = member(&runtime).await;
        let earlier = member(&runtime).await;
        let later = member(&runtime).await;
        let mut updates = observer
            .coordinate_snapshots(SnapshotParticipation::ReadOnly)
            .await
            .unwrap();
        let mut later_updates = later
            .coordinate_snapshots(SnapshotParticipation::SeaSelected)
            .await
            .unwrap();
        let old = later_updates.next().await.unwrap().unwrap().fence.unwrap();
        let mut earlier_updates = earlier
            .coordinate_snapshots(SnapshotParticipation::SeaSelected)
            .await
            .unwrap();
        let fence = earlier_updates
            .next()
            .await
            .unwrap()
            .unwrap()
            .fence
            .unwrap();
        assert_ne!(old, fence);
        assert_eq!(later_updates.next().await.unwrap().unwrap().fence, None);
        let snapshot = SessionSnapshot {
            root: earlier.put_blob(Bytes::new()).await.unwrap(),
            at_event: earlier.submit(submission(b"boundary")).await.unwrap(),
        };
        for supplied in [None, Some(fence)] {
            assert!(matches!(
                observer.publish_snapshot(None, supplied, snapshot).await,
                Err(SessionError::Rejected(_))
            ));
        }
        earlier
            .publish_snapshot(None, Some(fence), snapshot)
            .await
            .unwrap();
        let update = updates.next().await.unwrap().unwrap();
        assert_eq!(update.latest, Some(snapshot.at_event));
        assert_eq!(update.fence, None);
        earlier.revoke_snapshot_publisher().await.unwrap();
        let next = later_updates.next().await.unwrap().unwrap().fence.unwrap();
        assert_ne!(next, old);
        earlier
            .submit(submission(b"author still live"))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn closing_the_nominee_transfers_snapshot_authority_with_a_fresh_fence() {
        let storage = MemoryStorage::new();
        let (_, runtime) = create_sequencer(&storage).await;
        let first = member(&runtime).await;
        let second = member(&runtime).await;
        let mut first_nomination = first
            .coordinate_snapshots(SnapshotParticipation::SeaSelected)
            .await
            .unwrap();
        let first_fence = first_nomination
            .next()
            .await
            .unwrap()
            .unwrap()
            .fence
            .unwrap();
        let mut second_nomination = second
            .coordinate_snapshots(SnapshotParticipation::SeaSelected)
            .await
            .unwrap();
        assert_eq!(second_nomination.next().await.unwrap().unwrap().fence, None);
        assert_eq!(
            first_nomination.next().await.unwrap().unwrap().fence,
            Some(first_fence)
        );

        first.close().await.unwrap();

        assert!(first_nomination.next().await.is_none());
        let second_fence = second_nomination
            .next()
            .await
            .unwrap()
            .unwrap()
            .fence
            .unwrap();
        assert!(second_fence > first_fence);
    }

    #[tokio::test]
    async fn direct_reads_close_with_membership_and_load_policies_preserve_replay() {
        use futures_util::FutureExt;
        let storage = MemoryStorage::new();
        let (_, runtime) = create_sequencer(&storage).await;
        let first = member(&runtime).await;
        let second = member(&runtime).await;
        let mut live = first
            .load(LoadStart::Beginning, BlobTreeHint::default())
            .await
            .unwrap()
            .events;
        assert!(matches!(
            live.next().await,
            Some(Ok(MonitoredStreamItem::Progress(_)))
        ));
        assert!(live.next().now_or_never().is_none());
        let position = second.submit(submission(b"event")).await.unwrap();
        assert_eq!(data(&mut live).await.unwrap().committed.position, position);
        let authority = second
            .coordinate_snapshots(SnapshotParticipation::ClientSelected)
            .await
            .unwrap();
        let root = second.put_blob(Bytes::new()).await.unwrap();
        second
            .publish_snapshot(
                None,
                None,
                SessionSnapshot {
                    root,
                    at_event: position,
                },
            )
            .await
            .unwrap();
        for policy in [
            LoadStart::LatestSnapshot,
            LoadStart::ReplayAtLeastAllAfter(position),
        ] {
            let loaded = first.load(policy, BlobTreeHint::default()).await.unwrap();
            assert_eq!(loaded.snapshot.unwrap().at_event, position);
            assert_eq!(loaded.events.progress().previous, Some(position));
        }
        let mut beginning = first
            .load(LoadStart::Beginning, BlobTreeHint::default())
            .await
            .unwrap();
        assert!(beginning.snapshot.is_none());
        assert_eq!(
            data(&mut beginning.events)
                .await
                .unwrap()
                .committed
                .position,
            position
        );
        let replacement = runtime.open_session(Some(position)).await.unwrap();
        assert!(
            runtime
                .runtime
                .lock()
                .await
                .members
                .contains_key(&first.session)
        );
        let mut finite = first.read(None, Some(position));
        assert!(matches!(
            finite.next().await,
            Some(Ok(MonitoredStreamItem::Progress(_)))
        ));
        assert_eq!(finite.progress().previous, None);
        first.close().await.unwrap();
        assert!(live.next().await.is_none());
        assert!(finite.next().await.is_none());
        assert_eq!(finite.progress().previous, None);
        assert!(first.submit(submission(b"stale")).await.is_err());
        let mut retained = second.read(Some(position), None);
        assert!(matches!(
            retained.next().await,
            Some(Ok(MonitoredStreamItem::Progress(_)))
        ));
        replacement.close().await.unwrap();
        second.submit(submission(b"surviving")).await.unwrap();
        assert_eq!(
            data(&mut retained).await.unwrap().committed.event.payload,
            Bytes::from_static(b"surviving")
        );
        runtime.shutdown().await.unwrap();
        assert!(retained.next().await.is_none());
        drop(authority);
    }

    #[tokio::test]
    async fn recovery_preserves_positions_and_snapshots_without_deduplicating_submissions() {
        let storage = MemoryStorage::new();
        let (id, runtime) = create_sequencer(&storage).await;
        let first = member(&runtime).await;
        let position = first.submit(submission(b"original")).await.unwrap();
        let authority = first
            .coordinate_snapshots(SnapshotParticipation::ClientSelected)
            .await
            .unwrap();
        let root = first.put_blob(Bytes::new()).await.unwrap();
        first
            .publish_snapshot(
                None,
                None,
                SessionSnapshot {
                    root,
                    at_event: position,
                },
            )
            .await
            .unwrap();
        assert!(first.submit(submission(b"conflict")).await.unwrap() > position);
        runtime.shutdown().await.unwrap();
        drop((first, authority, runtime));
        let recovered = reopen(&storage, &id).await;
        let reconnected = recovered.open_session(Some(position)).await.unwrap();
        assert!(reconnected.submit(submission(b"original")).await.unwrap() > position);
        assert_eq!(
            reconnected
                .get_snapshot(LoadStart::LatestSnapshot)
                .await
                .unwrap()
                .unwrap()
                .at_event,
            position
        );
        let foreign = member(&recovered).await;
        assert!(foreign.submit(submission(b"original")).await.unwrap() > position);
        let mut absent = submission(b"invalid");
        absent.reference = Some(EventPosition::new(999));
        assert!(foreign.submit(absent).await.is_err());
    }

    #[tokio::test]
    async fn batch_prevalidates_order_and_only_reports_external_children() {
        use sea_core::node_batch::UploadOutcome;
        let storage = MemoryStorage::new();
        let (_, runtime) = create_sequencer(&storage).await;
        let session = member(&runtime).await;
        let (_, other) = create_sequencer(&storage).await;
        let foreign = member(&other).await;
        let missing = foreign
            .put_blob(Bytes::from_static(b"external"))
            .await
            .unwrap();
        let empty = BlobTreeNode::default();
        let child = BlobTreeNode::new(vec![missing]);
        let parent = BlobTreeNode::new(vec![BlobTreeId::from(child.id()); 2]);
        assert!(
            session
                .put_nodes(vec![empty.clone(), parent.clone(), child.clone()])
                .await
                .is_err()
        );
        assert!(session.get_node(empty.id()).await.is_err());
        let batch = vec![empty.clone(), child.clone(), parent.clone(), child];
        assert_eq!(
            session.put_nodes(batch.clone()).await.unwrap(),
            UploadOutcome::Missing(missing, vec![])
        );
        assert_eq!(session.get_node(empty.id()).await.unwrap(), empty);
        assert!(session.get_node(parent.id()).await.is_err());
        session
            .put_blob(Bytes::from_static(b"external"))
            .await
            .unwrap();
        for nodes in [batch.clone(), batch, vec![]] {
            assert_eq!(
                session.put_nodes(nodes).await.unwrap(),
                UploadOutcome::Complete
            );
        }
        assert_eq!(session.get_node(parent.id()).await.unwrap(), parent);
        assert!(
            session
                .get_snapshot(LoadStart::LatestSnapshot)
                .await
                .unwrap()
                .is_none()
        );
        assert!(foreign.get_node(parent.id()).await.is_err());
    }

    #[tokio::test]
    async fn content_facade_returns_stored_identities_and_requires_live_membership() {
        let storage = MemoryStorage::new();
        let (_, runtime) = create_sequencer(&storage).await;
        let session = member(&runtime).await;
        let peer = member(&runtime).await;
        let payload = Bytes::from_static(b"content");
        let blob = session.put_blob(payload.clone()).await.unwrap();
        let BlobTreeIdKind::Blob(id) = blob.kind() else {
            panic!("expected blob")
        };
        assert_eq!(id, BlobId::for_bytes(&payload));
        assert_eq!(session.get_blob(id).await.unwrap(), payload);
        let node = BlobTreeNode::new(vec![blob]);
        let root = session.put_node(node.clone()).await.unwrap();
        let BlobTreeIdKind::Node(node_id) = root.kind() else {
            panic!("expected node")
        };
        assert_eq!(session.get_node(node_id).await.unwrap(), node);
        session.close().await.unwrap();
        assert!(matches!(
            session.get_blob(id).await,
            Err(sea_core::BlobTreeReadError::Source(SessionError::Closed))
        ));
        assert!(matches!(
            session.put_node(node).await,
            Err(SessionError::Closed)
        ));
        assert_eq!(peer.get_blob(id).await.unwrap(), payload);
    }

    #[tokio::test]
    async fn two_sessions_share_one_view_and_close_independently() {
        let storage = MemoryStorage::new();
        let (id, sequencer) = create_sequencer(&storage).await;
        let first = sequencer.open_session(None).await.unwrap();
        let second = sequencer.open_session(None).await.unwrap();
        assert!(storage.open_view(&id).await.is_err());
        let first_position = first.submit(submission(b"one")).await.unwrap();
        first.clone().close().await.unwrap();
        assert!(first.submit(submission(b"closed")).await.is_err());
        let second_position = second.submit(submission(b"two")).await.unwrap();
        assert!(first_position < second_position);
        assert!(second.submit(submission(b"two")).await.unwrap() > second_position);
        sequencer.shutdown().await.unwrap();
        assert!(second.submit(submission(b"after shutdown")).await.is_err());
        assert!(storage.open_view(&id).await.unwrap().is_some());
    }
}
