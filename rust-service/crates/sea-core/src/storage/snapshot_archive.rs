//! Independent snapshot publication storage.
//!
//! Snapshots carry blob and event availability handles at this API boundary.
//! The archive owns publication history, while [`super::SeaView`] establishes that referenced
//! content and events are available before publication.

use async_trait::async_trait;

use crate::{BlobTreeId, EventPosition};

use super::{Archive, Snapshot, StorageHandle};

/// An ordered [`Archive`] of immutable snapshot publications without pruning.
///
/// Each snapshot's position is its event handle's identity. Positions are unique and strictly
/// increasing, but reads may use any [`EventPosition`] bound, even one without a publication.
/// The initial empty state has no snapshot publication.
///
/// Lookups and reads provide handles compatible with the associated blob and event
/// stores; an implementation must establish that evidence or return an error.
/// A missing dependency of an existing publication is a consistency failure, not an absent snapshot.
/// Handles are API values; this contract prescribes no persisted representation.
#[async_trait]
pub trait SnapshotArchive:
    Archive<
        Position = EventPosition,
        Item = Snapshot<Self::BlobHandle, Self::EventHandle>,
        Append = Snapshot<Self::BlobHandle, Self::EventHandle>,
        AppendResult = (),
    >
{
    /// Availability handle for a snapshot's complete state tree.
    type BlobHandle: StorageHandle<Id = BlobTreeId>;

    /// Availability handle for the event boundary represented by a snapshot.
    type EventHandle: StorageHandle<Id = EventPosition>;

    /// Returns the snapshot at this exact archive position, or `None` if no publication exists there.
    ///
    /// Use this lookup to reconcile an ambiguous append because each position is unique.
    async fn get_snapshot_at(
        &self,
        position: EventPosition,
    ) -> Result<Option<Snapshot<Self::BlobHandle, Self::EventHandle>>, Self::Error>;

    /// Returns the newest snapshot within an optional inclusive event-position bound.
    ///
    /// `None` selects the newest available snapshot without an upper bound.
    /// Returns `None` when no publication qualifies.
    async fn latest_at_or_before(
        &self,
        position: Option<EventPosition>,
    ) -> Result<Option<Snapshot<Self::BlobHandle, Self::EventHandle>>, Self::Error>;
}
