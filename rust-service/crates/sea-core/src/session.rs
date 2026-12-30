//! Client-session contracts composed above an exclusive document-storage view.
//!
//! The traits separate direct content and history access ([`crate::session::SeaArchive`]),
//! ordered author submissions ([`crate::session::SeaAuthorSession`]), and
//! conditional snapshot publication ([`crate::session::SeaSnapshotCoordinator`]).
//! [`crate::session::SeaSession`] is the convenience bound for implementations that provide
//! all three facets.
//!
//! Storage supplies ordered archives and availability-bearing handles, but it does not implement
//! membership, ambiguous-result reconciliation, or publisher
//! selection. Session implementations own those policies and must keep received identities distinct
//! from locally resolved [`crate::storage::StorageHandle`] values.
//!
//! Loads intentionally combine a selected snapshot with a live suffix without claiming an atomic
//! captured event head. Closing a membership ends that membership's reads and author authority;
//! backend resources retained by an already-created stream continue to follow the underlying
//! storage contract.

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::StreamExt as _;

pub use crate::blob_tree::{BlobTreeHint, BlobTreeItem, BlobTreeStream};
use crate::storage::{ArchiveStream, LoadStart};
use crate::{
    BlobTreeId, BlobTreeNode, EventPosition,
    archive::{EventSubmission, SessionCommittedEvent, SessionStream, SnapshotParticipation},
};

/// A snapshot described by identities, not proof of availability in a particular document.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SessionSnapshot {
    /// Root of the complete materialized state tree.
    pub root: BlobTreeId,
    /// Last committed event reflected in the state, including membership transitions.
    pub at_event: EventPosition,
}

/// Selected state and a live stream of session events, without a captured event head.
pub struct SessionLoad<Error> {
    /// Selected publication; its event position is its document-scoped version identity.
    /// The position may identify an application event or a committed membership transition.
    pub snapshot: Option<SessionSnapshot>,
    /// Content rooted at the selected snapshot, or an empty stream when no snapshot is selected.
    pub content: BlobTreeStream<Error>,
    /// Ordered events after the selected snapshot, or from the beginning.
    pub events: ArchiveStream<SessionCommittedEvent, EventPosition, Error>,
}

/// One selected load whose content leaves retain owned, known-length body sources.
pub struct SessionBodyLoad<Error> {
    /// The same selected snapshot used to root content and start the event suffix.
    pub snapshot: Option<SessionSnapshot>,
    /// Finite content traversal, independently consumed from events.
    pub content: crate::BlobTreeBodyStream<Error>,
    /// Ordered events after the selected snapshot, or from the beginning.
    pub events: ArchiveStream<SessionCommittedEvent, EventPosition, Error>,
}

/// Latest snapshot identity and this session's currently authorized publication fence.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SnapshotCoordination {
    /// Event position of the newest publication, if any.
    pub latest: Option<EventPosition>,
    /// Authority for the nominated Sea-selected publisher; absent for other sessions.
    pub fence: Option<u64>,
}

/// Content, snapshot selection, and direct monitored history for one logical session.
/// Native implementations are thread-safe; browser implementations may be locally owned.
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
pub trait SeaArchive: crate::SeaService {
    /// Reads an exclusive/inclusive bounded range, or live history without an upper bound.
    /// Initialization is lazy. Closing this membership ends its reads without closing other sessions.
    /// Bounds and backend-dependent read lifetimes follow the storage archive contract.
    fn read(
        &self,
        after: Option<EventPosition>,
        stop_after: Option<EventPosition>,
    ) -> ArchiveStream<SessionCommittedEvent, EventPosition, Self::Error>;
    /// Selects state and starts a live suffix using the same `LoadStart` policy as storage.
    /// Initial application state is an application event, not a special initial snapshot.
    async fn load(
        &self,
        start: LoadStart,
        hint: BlobTreeHint,
    ) -> Result<SessionLoad<Self::Error>, Self::Error>;
    /// Selects one load with owned blob bodies, preserving the snapshot and event suffix.
    ///
    /// The default wraps the materialized load, including any payload transformations.
    /// Transparent decorators should forward this operation while retaining their admission rules.
    async fn load_bodies(
        &self,
        start: LoadStart,
        hint: BlobTreeHint,
    ) -> Result<SessionBodyLoad<Self::Error>, Self::Error> {
        let loaded = self.load(start, hint).await?;
        Ok(SessionBodyLoad {
            snapshot: loaded.snapshot,
            content: Box::pin(loaded.content.map(|item| item.map(BlobTreeItem::into_body))),
            events: loaded.events,
        })
    }
    /// Selects a publication; exact lookup compares the returned event identity with the bound.
    async fn get_snapshot(&self, start: LoadStart) -> Result<Option<SessionSnapshot>, Self::Error>;
    /// Publishes immutable content and returns the stored representation's blob identity.
    async fn put_blob(&self, payload: Bytes) -> Result<BlobTreeId, Self::Error>;

    /// Publishes an exact-length body. The default preserves byte-oriented decorators.
    async fn put_blob_body(
        &self,
        body: crate::BlobBody,
    ) -> Result<BlobTreeId, crate::BlobUploadError<Self::Error>> {
        self.put_blob(body.collect().await?)
            .await
            .map_err(crate::BlobUploadError::Source)
    }
    /// Fetches explicit roots first, then eligible descendants in breadth-first order.
    ///
    /// Typed identities are deduplicated across the request. The hint excludes explicit roots
    /// from its extra-item budget and never suppresses explicit blob roots.
    /// Empty roots return an empty stream. Nonempty successful responses include at least the
    /// first root; failures are explicit stream errors. Normal completion may truncate later
    /// roots or descendants at implementation limits, so consumers must track missing identities.
    /// Ordinary blob reads need not recompute content identities.
    /// An optional validating client or session adapter must check the representation named by
    /// the identity before payload transformation; decoded bytes may have a different identity.
    /// Authenticated decryption must still finish before exposing plaintext.
    fn get_blob_trees(
        &self,
        roots: Vec<BlobTreeId>,
        hint: BlobTreeHint,
    ) -> BlobTreeStream<Self::Error>;
    /// Traverses the same bounded content request with owned known-length blob bodies.
    ///
    /// The default wraps materialized content rather than bypassing transformations or admission.
    /// Normal completion can omit later roots or descendants, as with [`Self::get_blob_trees`].
    fn open_blob_trees(
        &self,
        roots: Vec<BlobTreeId>,
        hint: BlobTreeHint,
    ) -> crate::BlobTreeBodyStream<Self::Error> {
        Box::pin(
            self.get_blob_trees(roots, hint)
                .map(|item| item.map(BlobTreeItem::into_body)),
        )
    }
    /// Publishes a complete node tree and returns its node identity. Missing children prevent publication.
    async fn put_node(&self, node: BlobTreeNode) -> Result<BlobTreeId, Self::Error>;

    /// Complete frame budget for sizing a publication on this session.
    fn node_frame_limit(&self) -> usize {
        crate::node_batch::DEFAULT_FRAME_BYTES
    }

    /// Publishes immutable nodes in child-first order without appending events or snapshots.
    /// Empty input succeeds. A miss, cancellation or lost response may leave a published prefix.
    /// Retry only after repairing external dependencies; ordinary failures are not misses.
    async fn put_nodes(
        &self,
        nodes: Vec<BlobTreeNode>,
    ) -> Result<crate::node_batch::UploadOutcome, Self::Error>;
}

/// Ordered append authority and logical membership lifecycle.
///
/// Required contract: accepted submissions form a prefix of the append stream.
/// The first append failure terminates that session's append authority, including its clones;
/// later queued submissions must not commit. Concurrent callers must establish submission order
/// before calling this API; a transport must preserve its stream's received order.
/// Ordered first polls establish submission order; an implementation that suspends before
/// forwarding must retain that order through its own admission waits.
/// For announced sessions, a durable departure follows all accepted submissions and is final:
/// no application event from that session may follow it, including after recovery.
/// A client replays through that departure, counts its accepted application events, and transforms
/// only the unaccepted suffix for submission under a fresh session. SEA never performs that
/// application-specific transformation. A lost acknowledgment is not evidence of rejection.
/// Cancellation after admission also ends authority; close or subsequent runtime work drives
/// settlement and departure. Cancellation before admission does not establish an accepted request.
/// Clients identify their submissions by session and ordinal among that session's application events.
/// Replay must cover the accepted prefix, or resume with its known application-event count.
/// Committed events are identified by their immutable archive positions; equal inputs are distinct submissions.
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
pub trait SeaAuthorSession: SeaArchive {
    /// Publishes this membership and immutable public metadata in the ordered event archive.
    /// Exact retries return the original position; different metadata is rejected.
    /// Close or recovery appends a service-authored departure before later mutation.
    /// Membership records do not occupy application-submission ordinals.
    /// Metadata is control data like session identities: payload decorators do not protect it.
    /// Sessions that never call this method produce no membership records.
    async fn announce_membership(&self, metadata: Bytes) -> Result<EventPosition, Self::Error>;
    /// Submits one event with the reference state used to construct its payload.
    /// Session order identifies the preceding local submissions; the reference identifies the
    /// sequenced history known to the author. Replay preserves both pieces of information.
    /// Each call is a new submission, even when its input equals an earlier submission.
    /// After failure, replay through the terminal departure before resubmitting the unaccepted suffix.
    /// Storage is never transparently retried. Returned ambiguity requires bounded reconciliation;
    /// cancellation does not establish settlement. Unsafe further mutations must wait or fail.
    async fn submit(&self, submission: EventSubmission) -> Result<EventPosition, Self::Error>;
    /// Idempotently closes this membership and its clones, without invalidating other sessions.
    /// For announced membership, success establishes a durable departure after its accepted prefix.
    /// If settlement is unknown, close must fail rather than publish a false completion barrier.
    async fn close(&self) -> Result<(), Self::Error>;
}

/// Conditional publication and nominated publisher policy, owned above storage.
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
pub trait SeaSnapshotCoordinator: SeaArchive {
    /// Registers publisher participation and observes coalescible latest/fence updates.
    /// Dropping the stream revokes this registration. A new registration replaces the previous one.
    async fn coordinate_snapshots(
        &self,
        participation: SnapshotParticipation,
    ) -> Result<SessionStream<SnapshotCoordination, Self::Error>, Self::Error>;
    /// Publishes under client-selected or current Sea-selected authority.
    /// A new publication must match the expected parent and advance its event position.
    /// The receiving service must establish that the complete root tree and the referenced
    /// event are available in this document before publication. Callers need not read either.
    /// Any committed session event qualifies, including `Joined` or `Left`.
    /// Exact position/root retries return the existing publication even after the parent advances;
    /// another root at that position conflicts. No independent publication operation ID is assigned.
    async fn publish_snapshot(
        &self,
        expected_parent: Option<EventPosition>,
        fence: Option<u64>,
        snapshot: SessionSnapshot,
    ) -> Result<SessionSnapshot, Self::Error>;
    /// Revokes this session's publisher registration without closing its author membership.
    async fn revoke_snapshot_publisher(&self) -> Result<(), Self::Error>;
}

/// Convenience marker for all session facets.
pub trait SeaSession: SeaAuthorSession + SeaSnapshotCoordinator {}

impl<Implementation: SeaAuthorSession + SeaSnapshotCoordinator> SeaSession for Implementation {}
