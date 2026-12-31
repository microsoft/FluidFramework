#![doc = include_str!("../README.md")]

use std::error::Error;

pub mod archive;
pub mod blob;
pub mod blob_body;
pub mod blob_tree;
pub mod factory;
pub mod monitored_stream;
pub mod node_batch;
pub mod policy;
pub mod session;
pub mod signals;
pub mod snapshot;
pub mod storage;

pub use archive::{
    CommittedEvent, Event, EventPosition, EventSubmission, SessionCommittedEvent, SessionId,
    SessionStream, ValueError,
};
pub use blob::{
    BlobId, BlobTreeError, BlobTreeId, BlobTreeIdKind, BlobTreeNode, BlobTreeNodeId,
    CONTENT_ID_BYTES,
};
pub use blob_body::{BlobBody, BlobReader, BlobUploadError};
pub use blob_tree::{
    BlobTreeBodyItem, BlobTreeBodyStream, BlobTreeHint, BlobTreeItem, BlobTreeReadError,
    BlobTreeStream, MAX_BLOB_TREE_BYTES, MAX_BLOB_TREE_ITEMS, MAX_BLOB_TREE_ROOTS,
    MAX_BLOB_TREE_WORK, SeaArchiveExt,
};
pub use monitored_stream::{
    BoxMonitoredStream, MonitoredStream, MonitoredStreamItem, MonitoredStreamProgress,
    MonitoredStreamStatus, boxed_monitored_stream, map_monitored_stream,
};
pub use session::{
    SeaArchive, SeaAuthorSession, SeaSession, SeaSnapshotCoordinator, SessionBodyLoad, SessionLoad,
    SessionSnapshot, SnapshotCoordination,
};
pub use snapshot::SnapshotParticipation;

/// Returns the checksum that storage backends keep beside a persisted record
/// to detect corruption when the record is not addressed by its content.
///
/// This is not a content identity.
/// Use [`BlobId`] or [`BlobTreeNodeId`] to address content.
#[must_use]
pub fn checksum(bytes: &[u8]) -> [u8; 32] {
    *blake3::hash(bytes).as_bytes()
}

/// A monitored stream of ordered archive events.
pub type ArchiveEventStream<E> = BoxMonitoredStream<SessionCommittedEvent, EventPosition, E>;

#[cfg(not(target_arch = "wasm32"))]
/// Thread-safety required from native session implementations.
pub trait SessionBounds: Send + Sync {}

#[cfg(not(target_arch = "wasm32"))]
impl<T: Send + Sync> SessionBounds for T {}

#[cfg(target_arch = "wasm32")]
/// Marker allowing browser sessions to remain single-threaded.
pub trait SessionBounds {}

#[cfg(target_arch = "wasm32")]
impl<T> SessionBounds for T {}

/// Common classified error associated with one Sea service surface.
pub trait SeaService: SessionBounds {
    /// Classified service error.
    type Error: ClassifiedError;
}

/// Persistence guarantees associated with successful publication.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Durability {
    /// Visible to readers in this process, with no persistence guarantee.
    Memory,
    /// Accepted by an operating-system-backed store, possibly in a process-local write buffer.
    /// Orderly persistence requires the backend's flush/shutdown contract; crashes or later
    /// write failures can lose acknowledged data and prevent recovery.
    Buffered,
    /// Persisted according to the implementation's documented crash guarantee.
    Durable,
}

/// Stable classes used by clients without erasing implementation details.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ErrorKind {
    /// A position or token is malformed, foreign, or beyond the committed head.
    InvalidPosition,
    /// A formerly valid position is no longer retained.
    StalePosition,
    /// The requested update conflicts with current committed state.
    Conflict,
    /// The implementation definitively refused the operation.
    Rejected,
    /// The operation may have committed even though no acknowledgement was returned.
    Ambiguous,
    /// The implementation cannot currently serve the operation.
    Unavailable,
    /// Persisted data failed structural or integrity validation.
    Corrupt,
}

/// An implementation error with a stable client-facing classification.
pub trait ClassifiedError: Error + Send + Sync + 'static {
    /// Returns the implementation-independent failure category.
    fn kind(&self) -> ErrorKind;
}
