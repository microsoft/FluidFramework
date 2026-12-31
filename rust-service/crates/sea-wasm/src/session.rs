//! Session adapter erasing concrete service errors.
//!
//! Operations retain the contracts of [`SeaArchive`](sea_core::SeaArchive), [`SeaAuthorSession`](sea_core::SeaAuthorSession), and
//! [`SeaSnapshotCoordinator`](sea_core::SeaSnapshotCoordinator).
//! This module changes only their error representation; it does not add session policy.

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::TryStreamExt as _;
use sea_core::{
    BlobTreeHint, BlobTreeId, BlobTreeNode, BlobTreeStream, ClassifiedError, ErrorKind,
    EventPosition, SeaArchive, SeaAuthorSession, SeaService, SeaSession, SeaSnapshotCoordinator,
    SessionLoad, SessionSnapshot, SnapshotCoordination,
    archive::{EventSubmission, SessionCommittedEvent, SessionStream, SnapshotParticipation},
    map_monitored_stream,
    storage::{ArchiveStream, LoadStart},
};

/// Classified failure exposed independently of a stack's concrete Rust error type.
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct BindingError {
    /// Original service failure classification.
    kind: ErrorKind,
    /// Human-readable diagnostic, without implementation-specific error ownership.
    message: String,
}

impl BindingError {
    /// Preserves the classification and diagnostic of a concrete stack failure.
    #[expect(
        clippy::needless_pass_by_value,
        reason = "map_err supplies the owned error"
    )]
    pub(crate) fn from_error(error: impl ClassifiedError) -> Self {
        Self {
            kind: error.kind(),
            message: error.to_string(),
        }
    }
}

impl ClassifiedError for BindingError {
    fn kind(&self) -> ErrorKind {
        self.kind
    }
}

/// Object-safe session surface shared by all generated stack configurations.
pub type BindingSession = dyn SeaSession<Error = BindingError>;

/// Adapts any existing session stack without duplicating its operations in WASM exports.
pub struct SessionAdapter<Session> {
    /// Concrete storage, transport, or decorator composition.
    inner: Session,
}

impl<Session: SeaSession> SessionAdapter<Session> {
    /// Wraps a concrete stack with the shared binding representation.
    pub const fn new(inner: Session) -> Self {
        Self { inner }
    }
}

impl<Session: SeaSession> SeaService for SessionAdapter<Session> {
    type Error = BindingError;
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Session: SeaSession> SeaArchive for SessionAdapter<Session> {
    fn read(
        &self,
        after: Option<EventPosition>,
        stop_after: Option<EventPosition>,
    ) -> ArchiveStream<SessionCommittedEvent, EventPosition, Self::Error> {
        map_monitored_stream(
            self.inner.read(after, stop_after),
            Ok,
            BindingError::from_error,
        )
    }

    async fn load(
        &self,
        start: LoadStart,
        hint: BlobTreeHint,
    ) -> Result<SessionLoad<Self::Error>, Self::Error> {
        let loaded = self
            .inner
            .load(start, hint)
            .await
            .map_err(BindingError::from_error)?;
        Ok(SessionLoad {
            snapshot: loaded.snapshot,
            content: Box::pin(loaded.content.map_err(BindingError::from_error)),
            events: map_monitored_stream(loaded.events, Ok, BindingError::from_error),
        })
    }

    async fn get_snapshot(&self, start: LoadStart) -> Result<Option<SessionSnapshot>, Self::Error> {
        self.inner
            .get_snapshot(start)
            .await
            .map_err(BindingError::from_error)
    }

    async fn load_bodies(
        &self,
        start: LoadStart,
        hint: BlobTreeHint,
    ) -> Result<sea_core::SessionBodyLoad<Self::Error>, Self::Error> {
        let loaded = self
            .inner
            .load_bodies(start, hint)
            .await
            .map_err(BindingError::from_error)?;
        Ok(sea_core::SessionBodyLoad {
            snapshot: loaded.snapshot,
            content: Box::pin(loaded.content.map_err(BindingError::from_error)),
            events: map_monitored_stream(loaded.events, Ok, BindingError::from_error),
        })
    }

    fn open_blob_trees(
        &self,
        roots: Vec<BlobTreeId>,
        hint: BlobTreeHint,
    ) -> sea_core::BlobTreeBodyStream<Self::Error> {
        Box::pin(
            self.inner
                .open_blob_trees(roots, hint)
                .map_err(BindingError::from_error),
        )
    }

    async fn put_blob(&self, payload: Bytes) -> Result<BlobTreeId, Self::Error> {
        self.inner
            .put_blob(payload)
            .await
            .map_err(BindingError::from_error)
    }

    async fn put_blob_body(
        &self,
        body: sea_core::BlobBody,
    ) -> Result<BlobTreeId, sea_core::BlobUploadError<Self::Error>> {
        self.inner
            .put_blob_body(body)
            .await
            .map_err(|error| error.map_source(BindingError::from_error))
    }

    fn get_blob_trees(
        &self,
        roots: Vec<BlobTreeId>,
        hint: BlobTreeHint,
    ) -> BlobTreeStream<Self::Error> {
        Box::pin(
            self.inner
                .get_blob_trees(roots, hint)
                .map_err(BindingError::from_error),
        )
    }

    async fn put_node(&self, node: BlobTreeNode) -> Result<BlobTreeId, Self::Error> {
        self.inner
            .put_node(node)
            .await
            .map_err(BindingError::from_error)
    }
    fn node_frame_limit(&self) -> usize {
        self.inner.node_frame_limit()
    }
    async fn put_nodes(
        &self,
        nodes: Vec<BlobTreeNode>,
    ) -> Result<sea_core::node_batch::UploadOutcome, Self::Error> {
        self.inner
            .put_nodes(nodes)
            .await
            .map_err(BindingError::from_error)
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Session: SeaSession> SeaAuthorSession for SessionAdapter<Session> {
    async fn announce_membership(&self, metadata: Bytes) -> Result<EventPosition, Self::Error> {
        self.inner
            .announce_membership(metadata)
            .await
            .map_err(BindingError::from_error)
    }
    async fn report_progress(&self, reference: EventPosition) -> Result<(), Self::Error> {
        self.inner
            .report_progress(reference)
            .await
            .map_err(BindingError::from_error)
    }
    async fn submit(&self, submission: EventSubmission) -> Result<EventPosition, Self::Error> {
        self.inner
            .submit(submission)
            .await
            .map_err(BindingError::from_error)
    }

    async fn close(&self) -> Result<(), Self::Error> {
        self.inner.close().await.map_err(BindingError::from_error)
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Session: SeaSession> SeaSnapshotCoordinator for SessionAdapter<Session> {
    async fn coordinate_snapshots(
        &self,
        participation: SnapshotParticipation,
    ) -> Result<SessionStream<SnapshotCoordination, Self::Error>, Self::Error> {
        let stream = self
            .inner
            .coordinate_snapshots(participation)
            .await
            .map_err(BindingError::from_error)?;
        Ok(Box::pin(stream.map_err(BindingError::from_error)))
    }

    async fn publish_snapshot(
        &self,
        expected_parent: Option<EventPosition>,
        fence: Option<u64>,
        snapshot: SessionSnapshot,
    ) -> Result<SessionSnapshot, Self::Error> {
        self.inner
            .publish_snapshot(expected_parent, fence, snapshot)
            .await
            .map_err(BindingError::from_error)
    }

    async fn revoke_snapshot_publisher(&self) -> Result<(), Self::Error> {
        self.inner
            .revoke_snapshot_publisher()
            .await
            .map_err(BindingError::from_error)
    }
}

#[cfg(all(test, feature = "memory", feature = "compression"))]
mod tests {
    use super::*;
    use futures_util::StreamExt as _;
    use sea_core::{BlobTreeIdKind, Event, SeaArchiveExt, storage::SeaStorage};
    use sea_memory::MemoryStorage;
    use sea_sequencer::session::{LocalSequencer, LocalSession};

    /// Opens a fresh independently owned local session for each test stack.
    async fn local_session() -> LocalSession<MemoryStorage> {
        let storage = MemoryStorage::new();
        let (_, view) = storage.create_view().await.unwrap();
        let sequencer = LocalSequencer::recover(view).await.unwrap();
        sequencer.open_session(None).await.unwrap()
    }

    /// Checks content, ordered history, snapshot publication, and loading through one erased session.
    async fn round_trip(session: &BindingSession) {
        let payload = Bytes::from_static(b"shared binding payload");
        let blob = session.put_blob(payload.clone()).await.unwrap();
        let BlobTreeIdKind::Blob(blob_id) = blob.kind() else {
            panic!("expected blob")
        };
        assert_eq!(session.get_blob(blob_id).await.unwrap(), payload);
        let submission = EventSubmission {
            reference: None,
            event: Event {
                payload: payload.clone(),
                blob_tree: Some(blob),
            },
        };
        let position = session.submit(submission.clone()).await.unwrap();
        let second = session.submit(submission).await.unwrap();
        assert!(second > position);
        let mut events = session.read(None, Some(second));
        let mut observed = Vec::new();
        while let Some(item) = events.next().await {
            if let sea_core::MonitoredStreamItem::Item(event) = item.unwrap() {
                assert_eq!(event.committed.event.payload, payload);
                observed.push(event.committed.position);
            }
        }
        assert_eq!(observed, vec![position, second]);
        let mut coordination = session
            .coordinate_snapshots(SnapshotParticipation::ClientSelected)
            .await
            .unwrap();
        coordination.next().await.unwrap().unwrap();
        let snapshot = SessionSnapshot {
            root: blob,
            at_event: position,
        };
        assert_eq!(
            session
                .publish_snapshot(None, None, snapshot)
                .await
                .unwrap(),
            snapshot
        );
        let loaded = session
            .load(LoadStart::LatestSnapshot, BlobTreeHint::default())
            .await
            .unwrap();
        assert_eq!(loaded.snapshot, Some(snapshot));
        session.close().await.unwrap();
    }

    #[tokio::test]
    async fn shared_adapter_supports_memory_and_compression() {
        round_trip(&SessionAdapter::new(local_session().await)).await;
        round_trip(&SessionAdapter::new(
            sea_compression::CompressionSession::new(local_session().await),
        ))
        .await;
    }

    #[tokio::test]
    async fn batch_sizing_and_publication_use_the_wrapped_session_limit() {
        use sea_core::{factory::SessionFactory as _, node_batch};
        use sea_sequencer::factory::LocalSessionFactory;

        let (_, view) = MemoryStorage::new().create_view().await.unwrap();
        let sequencer = LocalSequencer::<MemoryStorage>::recover(view)
            .await
            .unwrap();
        let opened = LocalSessionFactory::new(sequencer)
            .with_node_frame_limit(80)
            .open_session(None)
            .await
            .unwrap();
        let session = SessionAdapter::new(opened.session);
        let leaf = session.put_blob(Bytes::from_static(b"leaf")).await.unwrap();
        let child = BlobTreeNode::new(vec![leaf]);
        let parent = BlobTreeNode::new(vec![leaf, leaf]);
        let (count, _) = node_batch::fitting_prefix([1, 2], session.node_frame_limit()).unwrap();
        assert_eq!(count, 1);
        assert_eq!(
            session.put_nodes(vec![child]).await.unwrap(),
            node_batch::UploadOutcome::Complete
        );
        assert!(session.put_nodes(vec![parent]).await.is_err());
        session.close().await.unwrap();
    }

    #[tokio::test]
    async fn body_load_keeps_the_selected_root_hint_and_event_suffix() {
        use sea_core::{BlobTreeBodyItem, MonitoredStreamItem, MonitoredStreamStatus};

        let session = SessionAdapter::new(local_session().await);
        let bytes = Bytes::from_static(b"state");
        let leaf = session.put_blob(bytes.clone()).await.unwrap();
        let root = session
            .put_node(BlobTreeNode::new(vec![leaf]))
            .await
            .unwrap();
        let _registration = session
            .coordinate_snapshots(SnapshotParticipation::ClientSelected)
            .await
            .unwrap();
        let submission = EventSubmission {
            reference: None,
            event: Event {
                payload: Bytes::new(),
                blob_tree: None,
            },
        };
        let first = session.submit(submission.clone()).await.unwrap();
        let selected = SessionSnapshot {
            root,
            at_event: first,
        };
        session
            .publish_snapshot(None, None, selected)
            .await
            .unwrap();
        let second = session.submit(submission).await.unwrap();
        session
            .publish_snapshot(
                Some(first),
                None,
                SessionSnapshot {
                    root: leaf,
                    at_event: second,
                },
            )
            .await
            .unwrap();
        let hint = BlobTreeHint {
            blob_child_prefix: 1,
            max_extra_items: 1,
        };
        let mut load = session
            .load_bodies(LoadStart::ReplayAtLeastAllAfter(first), hint)
            .await
            .unwrap();
        assert_eq!(load.snapshot, Some(selected));
        let mut positions = Vec::new();
        loop {
            match load.events.next().await.unwrap().unwrap() {
                MonitoredStreamItem::Item(event) => positions.push(event.committed.position),
                MonitoredStreamItem::Progress(progress)
                    if progress.status == MonitoredStreamStatus::AwaitingNewItems =>
                {
                    break;
                }
                MonitoredStreamItem::Progress(_) => {}
            }
        }
        assert_eq!(positions, [second]);
        drop(load.events);
        for mut content in [load.content, session.open_blob_trees(vec![root], hint)] {
            assert_eq!(content.next().await.unwrap().unwrap().id(), root);
            let BlobTreeBodyItem::Blob { id, body } = content.next().await.unwrap().unwrap() else {
                panic!("expected hinted leaf");
            };
            assert_eq!(BlobTreeId::from(id), leaf);
            drop(content);
            assert_eq!(body.collect().await.unwrap(), bytes);
        }
        session.close().await.unwrap();
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[tokio::test]
    async fn body_upload_preserves_input_errors_and_checks_membership_before_reading() {
        use sea_core::{BlobBody, BlobUploadError};

        let short = || BlobBody::Reader {
            length: 1,
            reader: Box::pin(std::io::Cursor::new(b"")),
        };
        let session = SessionAdapter::new(local_session().await);
        assert!(matches!(
            session.put_blob_body(short()).await,
            Err(BlobUploadError::Read(error)) if error.kind() == std::io::ErrorKind::UnexpectedEof
        ));
        session.close().await.unwrap();
        assert!(matches!(
            session.put_blob_body(short()).await,
            Err(BlobUploadError::Source(error)) if error.kind() == ErrorKind::Rejected
        ));
    }

    #[tokio::test]
    async fn shared_adapter_preserves_error_classification() {
        let session = SessionAdapter::new(local_session().await);
        session.close().await.unwrap();
        assert_eq!(
            session
                .put_blob(Bytes::new())
                .await
                .expect_err("closed session must reject writes")
                .kind(),
            ErrorKind::Rejected
        );
    }

    #[tokio::test]
    async fn missing_snapshot_dependencies_do_not_publish() {
        let session = SessionAdapter::new(local_session().await);
        let root = session
            .put_blob(Bytes::from_static(b"snapshot"))
            .await
            .unwrap();
        let at_event = session
            .submit(EventSubmission {
                reference: None,
                event: Event {
                    payload: Bytes::new(),
                    blob_tree: Some(root),
                },
            })
            .await
            .unwrap();
        let _participation = session
            .coordinate_snapshots(SnapshotParticipation::ClientSelected)
            .await
            .unwrap();
        let missing = BlobTreeId::from(sea_core::BlobId::for_bytes(b"absent"));
        for snapshot in [
            SessionSnapshot {
                root: missing,
                at_event,
            },
            SessionSnapshot {
                root,
                at_event: EventPosition::new(u64::MAX),
            },
        ] {
            let error = session
                .publish_snapshot(None, None, snapshot)
                .await
                .unwrap_err();
            assert_eq!(error.kind(), ErrorKind::InvalidPosition);
            assert!(
                session
                    .get_snapshot(LoadStart::LatestSnapshot)
                    .await
                    .unwrap()
                    .is_none()
            );
        }
        let published = session
            .publish_snapshot(None, None, SessionSnapshot { root, at_event })
            .await
            .unwrap();
        assert_eq!(published.at_event, at_event);
        session.close().await.unwrap();
    }
}
