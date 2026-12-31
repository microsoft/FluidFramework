//! Stateless compression adapters for session facets.
//!
//! Each read item decodes without replay-global state.
//! See the [crate documentation](crate) for payload, identity, and error semantics.

use crate::{CompressionError, CompressionSession, compress_payload, decompress_payload};
use async_trait::async_trait;
use bytes::Bytes;
use futures_util::StreamExt;
use sea_core::{
    BlobTreeHint, BlobTreeId, BlobTreeItem, BlobTreeNode, BlobTreeStream, EventPosition,
    SessionSnapshot,
    archive::{EventSubmission, SessionCommittedEvent, SessionStream, SnapshotParticipation},
    map_monitored_stream,
    session::{
        SeaArchive, SeaAuthorSession, SeaSnapshotCoordinator, SessionLoad, SnapshotCoordination,
    },
    storage::{ArchiveStream, LoadStart},
};

/// Decodes data while leaving the source's positions, progress, and error classification intact.
fn decode<Error: sea_core::ClassifiedError>(
    source: ArchiveStream<SessionCommittedEvent, EventPosition, Error>,
) -> ArchiveStream<SessionCommittedEvent, EventPosition, CompressionError<Error>> {
    map_monitored_stream(
        source,
        |mut event| {
            if event.kind == sea_core::archive::SessionEventKind::Application {
                event.committed.event.payload = decompress_payload(&event.committed.event.payload)
                    .map_err(CompressionError::Corrupt)?;
            }
            Ok(event)
        },
        CompressionError::Store,
    )
}

/// Transforms verified stored leaves without reinterpreting their encoded identities.
fn decode_content<E: sea_core::ClassifiedError>(
    source: BlobTreeStream<E>,
) -> BlobTreeStream<CompressionError<E>> {
    Box::pin(
        source.map(|item| match item.map_err(CompressionError::Store)? {
            BlobTreeItem::Blob { id, bytes } => Ok(BlobTreeItem::Blob {
                id,
                bytes: decompress_payload(&bytes).map_err(CompressionError::Corrupt)?,
            }),
            node @ BlobTreeItem::Node { .. } => Ok(node),
        }),
    )
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Session: SeaArchive> SeaArchive for CompressionSession<Session> {
    fn read(
        &self,
        after: Option<EventPosition>,
        stop: Option<EventPosition>,
    ) -> ArchiveStream<SessionCommittedEvent, EventPosition, Self::Error> {
        decode(self.inner.read(after, stop))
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
            .map_err(CompressionError::Store)?;
        Ok(SessionLoad {
            snapshot: loaded.snapshot,
            content: decode_content(loaded.content),
            events: decode(loaded.events),
        })
    }
    async fn get_snapshot(&self, start: LoadStart) -> Result<Option<SessionSnapshot>, Self::Error> {
        self.inner
            .get_snapshot(start)
            .await
            .map_err(CompressionError::Store)
    }
    async fn put_blob(&self, payload: Bytes) -> Result<BlobTreeId, Self::Error> {
        self.inner
            .put_blob(compress_payload(&payload).map_err(CompressionError::Encode)?)
            .await
            .map_err(CompressionError::Store)
    }
    fn get_blob_trees(
        &self,
        roots: Vec<BlobTreeId>,
        hint: BlobTreeHint,
    ) -> BlobTreeStream<Self::Error> {
        decode_content(self.inner.get_blob_trees(roots, hint))
    }
    async fn put_node(&self, node: BlobTreeNode) -> Result<BlobTreeId, Self::Error> {
        self.inner
            .put_node(node)
            .await
            .map_err(CompressionError::Store)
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
            .map_err(CompressionError::Store)
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Session: SeaAuthorSession> SeaAuthorSession for CompressionSession<Session> {
    async fn announce_membership(&self, metadata: Bytes) -> Result<EventPosition, Self::Error> {
        self.inner
            .announce_membership(metadata)
            .await
            .map_err(CompressionError::Store)
    }
    async fn submit(&self, mut submission: EventSubmission) -> Result<EventPosition, Self::Error> {
        submission.event.payload = match compress_payload(&submission.event.payload) {
            Ok(payload) => payload,
            Err(error) => {
                let _ = self.inner.close().await;
                return Err(CompressionError::Encode(error));
            }
        };
        self.inner
            .submit(submission)
            .await
            .map_err(CompressionError::Store)
    }
    async fn close(&self) -> Result<(), Self::Error> {
        self.inner.close().await.map_err(CompressionError::Store)
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Session: SeaSnapshotCoordinator> SeaSnapshotCoordinator for CompressionSession<Session> {
    async fn coordinate_snapshots(
        &self,
        participation: SnapshotParticipation,
    ) -> Result<SessionStream<SnapshotCoordination, Self::Error>, Self::Error> {
        let source = self
            .inner
            .coordinate_snapshots(participation)
            .await
            .map_err(CompressionError::Store)?;
        Ok(Box::pin(
            source.map(|item| item.map_err(CompressionError::Store)),
        ))
    }
    async fn publish_snapshot(
        &self,
        parent: Option<EventPosition>,
        fence: Option<u64>,
        snapshot: SessionSnapshot,
    ) -> Result<SessionSnapshot, Self::Error> {
        self.inner
            .publish_snapshot(parent, fence, snapshot)
            .await
            .map_err(CompressionError::Store)
    }
    async fn revoke_snapshot_publisher(&self) -> Result<(), Self::Error> {
        self.inner
            .revoke_snapshot_publisher()
            .await
            .map_err(CompressionError::Store)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sea_core::BlobTreeIdKind;
    use sea_core::archive::SessionEventKind;
    use sea_core::{BlobId, SeaArchiveExt};
    use sea_core::{ClassifiedError, ErrorKind, Event, MonitoredStreamItem, storage::SeaStorage};
    use sea_memory::MemoryStorage;
    use sea_sequencer::session::LocalSequencer;

    /// Recovers a fresh in-memory document for each test.
    async fn new_runtime() -> std::sync::Arc<LocalSequencer<MemoryStorage>> {
        let (_, view) = MemoryStorage::new()
            .create_view()
            .await
            .expect("create an isolated in-memory document");
        LocalSequencer::recover(view)
            .await
            .expect("recover the empty in-memory document")
    }

    /// Returns the next event without treating source progress as data.
    async fn next_event<E: std::fmt::Debug>(
        events: &mut ArchiveStream<SessionCommittedEvent, EventPosition, E>,
    ) -> SessionCommittedEvent {
        while let Some(item) = events.next().await {
            if let MonitoredStreamItem::Item(event) = item.unwrap() {
                return event;
            }
        }
        panic!("expected an event");
    }

    #[tokio::test]
    async fn payload_transforms_preserve_control_metadata_and_stored_tree_identities() {
        let runtime = new_runtime().await;
        let raw = runtime.open_session(None).await.unwrap();
        let wrapped = CompressionSession::new(raw.clone());
        let payload = Bytes::from_static(b"application payload");
        let blob = wrapped.put_blob(payload.clone()).await.unwrap();
        let BlobTreeIdKind::Blob(id) = blob.kind() else {
            panic!("expected blob")
        };
        let stored = raw.get_blob(id).await.unwrap();
        assert_ne!(stored, payload);
        assert_eq!(decompress_payload(&stored).unwrap(), payload);
        assert_eq!(BlobId::for_bytes(&stored), id);
        assert_eq!(wrapped.get_blob(id).await.unwrap(), payload);
        let body = wrapped
            .open_blob_trees(vec![blob], BlobTreeHint::default())
            .next()
            .await
            .unwrap()
            .unwrap();
        let sea_core::BlobTreeBodyItem::Blob { body, .. } = body else {
            panic!("expected blob")
        };
        assert!(matches!(body, sea_core::BlobBody::Bytes(_)));
        assert_eq!(body.collect().await.unwrap(), payload);
        let node = BlobTreeNode::new(vec![blob]);
        let root = wrapped.put_node(node.clone()).await.unwrap();
        let BlobTreeIdKind::Node(node_id) = root.kind() else {
            panic!("expected node")
        };
        assert_eq!(raw.get_node(node_id).await.unwrap(), node);
        assert_eq!(wrapped.get_node(node_id).await.unwrap(), node);
        let mut content = wrapped.get_blob_trees(
            vec![root],
            BlobTreeHint {
                blob_child_prefix: u32::MAX,
                max_extra_items: 1,
            },
        );
        assert_eq!(
            content.next().await.unwrap().unwrap(),
            BlobTreeItem::Node {
                id: node_id,
                node: node.clone(),
            }
        );
        assert_eq!(
            content.next().await.unwrap().unwrap(),
            BlobTreeItem::Blob {
                id,
                bytes: payload.clone(),
            }
        );
        assert!(content.next().await.is_none());
        let joined = wrapped
            .announce_membership(Bytes::from_static(b"public"))
            .await
            .unwrap();
        let position = wrapped
            .submit(EventSubmission {
                reference: Some(joined),
                event: Event {
                    payload: payload.clone(),
                    blob_tree: Some(root),
                },
            })
            .await
            .unwrap();
        let mut encoded = raw.read(None, Some(position));
        let mut decoded = wrapped.read(None, Some(position));
        let control = next_event(&mut encoded).await;
        assert_eq!(control.kind, SessionEventKind::Joined);
        assert_eq!(
            control.committed.event.payload,
            Bytes::from_static(b"public")
        );
        assert_eq!(next_event(&mut decoded).await, control);
        let mut application = next_event(&mut encoded).await;
        assert_ne!(application.committed.event.payload, payload);
        assert_eq!(
            decompress_payload(&application.committed.event.payload).unwrap(),
            payload
        );
        application.committed.event.payload = payload;
        assert_eq!(next_event(&mut decoded).await, application);
        assert_eq!(decoded.progress().previous, Some(position));
    }

    #[tokio::test]
    async fn load_and_coordination_forward_identities_fences_and_registration_lifetime() {
        let runtime = new_runtime().await;
        let raw = runtime.open_session(None).await.unwrap();
        let wrapped = CompressionSession::new(raw.clone());
        let root = wrapped
            .put_blob_body(Bytes::from_static(b"snapshot").into())
            .await
            .unwrap();
        let submission = EventSubmission {
            reference: None,
            event: Event {
                payload: Bytes::from_static(b"event"),
                blob_tree: Some(root),
            },
        };
        let first = wrapped.submit(submission.clone()).await.unwrap();
        let snapshot = SessionSnapshot {
            root,
            at_event: first,
        };
        let mut authority = wrapped
            .coordinate_snapshots(SnapshotParticipation::SeaSelected)
            .await
            .unwrap();
        let fence = authority.next().await.unwrap().unwrap().fence;
        assert!(fence.is_some());
        assert!(matches!(
            wrapped.publish_snapshot(None, None, snapshot).await,
            Err(CompressionError::Store(_))
        ));
        let published = wrapped
            .publish_snapshot(None, fence, snapshot)
            .await
            .unwrap();
        assert_eq!(published.root, root);
        assert_eq!(published.at_event, first);
        assert_eq!(
            wrapped
                .get_snapshot(LoadStart::LatestSnapshot)
                .await
                .unwrap()
                .unwrap()
                .root,
            root
        );
        let mut loaded = wrapped
            .load(LoadStart::LatestSnapshot, BlobTreeHint::default())
            .await
            .unwrap();
        assert_eq!(loaded.snapshot.unwrap().at_event, first);
        let content = loaded.content.next().await.unwrap().unwrap();
        assert_eq!(content.id(), root);
        assert!(matches!(content, BlobTreeItem::Blob { bytes, .. } if bytes == b"snapshot"[..]));
        assert!(loaded.content.next().await.is_none());
        let mut bodies = wrapped
            .load_bodies(LoadStart::LatestSnapshot, BlobTreeHint::default())
            .await
            .unwrap();
        let sea_core::BlobTreeBodyItem::Blob { id, body } =
            bodies.content.next().await.unwrap().unwrap()
        else {
            panic!("expected snapshot leaf")
        };
        assert_eq!(BlobTreeId::from(id), root);
        assert_eq!(body.collect().await.unwrap(), b"snapshot"[..]);
        let second = wrapped.submit(submission.clone()).await.unwrap();
        let suffix = next_event(&mut loaded.events).await;
        assert_eq!(next_event(&mut bodies.events).await, suffix);
        assert_eq!(suffix.committed.position, second);
        assert_eq!(suffix.committed.event, submission.event);
        assert_eq!(loaded.events.progress().previous, Some(second));
        drop(authority);
        assert!(raw.publish_snapshot(None, fence, snapshot).await.is_err());
        let authority = wrapped
            .coordinate_snapshots(SnapshotParticipation::ClientSelected)
            .await
            .unwrap();
        wrapped.revoke_snapshot_publisher().await.unwrap();
        assert!(raw.publish_snapshot(None, None, snapshot).await.is_err());
        drop(authority);
        let missing = BlobId::for_bytes(b"missing");
        assert_eq!(
            wrapped.get_blob(missing).await.unwrap_err().kind(),
            raw.get_blob(missing).await.unwrap_err().kind()
        );
        wrapped.close().await.unwrap();
        assert!(raw.submit(submission).await.is_err());
    }

    #[tokio::test]
    async fn node_batch_preserves_inner_frame_limit_and_external_miss() {
        use sea_core::{factory::SessionFactory, node_batch::UploadOutcome};
        let factory = sea_sequencer::factory::LocalSessionFactory::new(new_runtime().await)
            .with_node_frame_limit(1024);
        let wrapped = CompressionSession::new(factory.open_session(None).await.unwrap().session);
        let missing = BlobTreeId::from(BlobId::for_bytes(b"absent"));
        assert_eq!(wrapped.node_frame_limit(), 1024);
        assert_eq!(
            wrapped
                .put_nodes(vec![BlobTreeNode::new(vec![missing])])
                .await
                .unwrap(),
            UploadOutcome::Missing(missing, Vec::new())
        );
    }

    #[tokio::test]
    async fn session_conformance() {
        let runtime = new_runtime().await;
        let first = CompressionSession::new(runtime.open_session(None).await.unwrap());
        let second = CompressionSession::new(runtime.open_session(None).await.unwrap());
        sea_conformance::run_session_conformance(&first, &second).await;
    }

    #[tokio::test]
    async fn malformed_stored_frames_are_corrupt_and_advance_delivery_progress() {
        let runtime = new_runtime().await;
        let raw = runtime.open_session(None).await.unwrap();
        let malformed_blob = raw
            .put_blob(Bytes::from_static(b"not a zlib frame"))
            .await
            .unwrap();
        let position = raw
            .submit(EventSubmission {
                reference: None,
                event: Event {
                    payload: Bytes::from_static(b"not a zlib frame"),
                    blob_tree: None,
                },
            })
            .await
            .unwrap();
        let wrapped = CompressionSession::new(raw);
        let BlobTreeIdKind::Blob(id) = malformed_blob.kind() else {
            panic!("expected blob")
        };
        assert_eq!(
            wrapped.get_blob(id).await.unwrap_err().kind(),
            ErrorKind::Corrupt
        );
        let mut invalid = wrapped.read(None, Some(EventPosition::new(u64::MAX)));
        assert_eq!(
            invalid.next().await.unwrap().unwrap_err().kind(),
            ErrorKind::InvalidPosition
        );
        let mut events = wrapped.read(None, Some(position));
        assert!(matches!(
            events.next().await,
            Some(Ok(MonitoredStreamItem::Progress(_)))
        ));
        assert_eq!(
            events.next().await.unwrap().unwrap_err().kind(),
            ErrorKind::Corrupt
        );
        assert_eq!(events.progress().previous, Some(position));
        assert!(matches!(
            events.next().await,
            Some(Ok(MonitoredStreamItem::Progress(_)))
        ));
        assert!(events.next().await.is_none());
    }
}
