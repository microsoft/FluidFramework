use sea_core::{ClassifiedError, ErrorKind};
use std::{error::Error, fmt};

/// Failure from local multi-user sequencing or its trusted backend.
///
/// Backend failures retain their original [`sea_core::ErrorKind`].
/// Rejected input and closed memberships are definitive outcomes; malformed committed envelopes are corruption.
#[derive(Debug)]
pub enum SessionError<E> {
    /// The trusted backend failed.
    Storage(E),
    /// An already-opened blob body failed while a materialized compatibility read consumed it.
    BlobRead(std::io::Error),
    /// Independent notification that the storage opening is no longer valid.
    StorageInvalidated(std::sync::Arc<E>),
    /// Only this live subscription was revoked; author and sibling authority are unchanged.
    SubscriptionRevoked,
    /// The supplied root or event does not identify an available dependency in this document.
    InvalidSnapshotReference(&'static str),
    /// Caller input conflicts with current authoritative session state.
    Rejected(&'static str),
    /// A committed private sequencer envelope is malformed or inconsistent.
    Corrupt(&'static str),
    /// This local session has been closed.
    Closed,
    /// The runtime could not establish a safe committed prefix.
    /// Treat the outcome as ambiguous and reopen for recovery before further mutation.
    RecoveryRequired,
}

impl<E: fmt::Display> fmt::Display for SessionError<E> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Storage(error) => write!(formatter, "storage failed: {error}"),
            Self::BlobRead(error) => write!(formatter, "blob body read failed: {error}"),
            Self::StorageInvalidated(error) => {
                write!(formatter, "storage opening invalidated: {error}")
            }
            Self::SubscriptionRevoked => formatter.write_str("live subscription revoked"),
            Self::InvalidSnapshotReference(message) => formatter.write_str(message),
            Self::Rejected(message) => write!(formatter, "session rejected operation: {message}"),
            Self::Corrupt(message) => write!(formatter, "sequencer log is corrupt: {message}"),
            Self::Closed => formatter.write_str("session is closed"),
            Self::RecoveryRequired => formatter.write_str("sequencer recovery is required"),
        }
    }
}

impl<E: Error + 'static> Error for SessionError<E> {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Storage(error) => Some(error),
            Self::BlobRead(error) => Some(error),
            Self::StorageInvalidated(error) => Some(error.as_ref()),
            Self::SubscriptionRevoked
            | Self::InvalidSnapshotReference(_)
            | Self::Rejected(_)
            | Self::Corrupt(_)
            | Self::Closed
            | Self::RecoveryRequired => None,
        }
    }
}

impl<E: ClassifiedError> ClassifiedError for SessionError<E> {
    fn kind(&self) -> ErrorKind {
        match self {
            Self::Storage(error) => error.kind(),
            Self::BlobRead(_) => ErrorKind::Unavailable,
            Self::StorageInvalidated(error) => error.kind(),
            Self::InvalidSnapshotReference(_) => ErrorKind::InvalidPosition,
            Self::SubscriptionRevoked | Self::Rejected(_) | Self::Closed => ErrorKind::Rejected,
            Self::Corrupt(_) => ErrorKind::Corrupt,
            Self::RecoveryRequired => ErrorKind::Ambiguous,
        }
    }
}
