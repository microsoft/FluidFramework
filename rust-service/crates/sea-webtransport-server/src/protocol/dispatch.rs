//! Sea protocol dispatch over an already-open typed session.

use std::sync::Arc;

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::{StreamExt as _, stream};
use sea_core::{
    BlobTreeBodyItem, EventPosition, MonitoredStreamItem, MonitoredStreamStatus, SessionSnapshot,
    archive::{EventSubmission, SnapshotParticipation as ArchiveSnapshotParticipation},
    session::{SeaArchive, SeaAuthorSession, SeaSnapshotCoordinator},
    storage::LoadStart,
};

use sea_webtransport::protocol;

use super::{
    SeaConnectionService, SeaContentResponse, SeaContentStream, SeaLoadStreams, SeaResponseStream,
    error_response, invalid,
};

/// Dispatches requests to one already-open session, never a connection's replacement session.
/// The connection host validates authority before handing this dispatcher to a logical stream.
pub struct SessionDispatcher<S: sea_core::SeaService> {
    session: Arc<S>,
}

impl<S: sea_core::SeaService> SessionDispatcher<S> {
    /// Wraps one already-open session.
    #[must_use]
    pub const fn new(session: Arc<S>) -> Self {
        Self { session }
    }
}

#[async_trait]
impl<S> SeaConnectionService for SessionDispatcher<S>
where
    S: SeaArchive + SeaAuthorSession + SeaSnapshotCoordinator + Send + Sync + 'static,
{
    async fn bind_session(
        self: Arc<Self>,
        _authority: &[u8],
    ) -> Result<Arc<dyn SeaConnectionService>, protocol::Response> {
        Err(invalid(
            "session dispatcher cannot admit connection streams",
        ))
    }

    async fn connection_closed(&self, _allow_reconnect_grace: bool) {
        let _ = self.session.close().await;
    }

    async fn open_event_stream(
        &self,
        _request: protocol::Request,
    ) -> Result<SeaLoadStreams, protocol::Response> {
        Err(invalid("event stream must be opened by the service host"))
    }

    async fn event_stream(
        &self,
        resume_after: Option<u64>,
        hint: protocol::LoadingHint,
    ) -> Result<SeaLoadStreams, protocol::Response> {
        if hint == protocol::LoadingHint::skip_opening_load() {
            return Ok(SeaLoadStreams {
                events: Box::pin(stream::empty()),
                content: Box::pin(stream::empty()),
            });
        }
        let hint = hint.decode().map_err(|error| invalid(&error.to_string()))?;
        let load = self
            .session
            .load_bodies(
                resume_after.map_or(LoadStart::LatestSnapshot, |position| {
                    LoadStart::ReplayAtLeastAllAfter(EventPosition::new(position))
                }),
                hint,
            )
            .await
            .map_err(error_response)?;
        let snapshot = stream::iter(
            load.snapshot
                .map(|snapshot| protocol::Response::LoadSnapshot(snapshot_to_wire(&snapshot))),
        );
        Ok(SeaLoadStreams {
            events: Box::pin(snapshot.chain(load.events.map(event_response))),
            content: Box::pin(stream::unfold(
                (Some(load.content), false),
                |(items, delivered_root)| async move {
                    let mut items = items?;
                    let response = match items.next().await? {
                        Ok(item) => opening_content(item, delivered_root),
                        Err(error) => error_response(error).into(),
                    };
                    let remaining = response.is_tree_item().then_some(items);
                    Some((response, (remaining, true)))
                },
            )),
        })
    }

    /// Every author-request error ends append authority, including input conversion failures.
    async fn author_request(&self, request: protocol::Request) -> protocol::Response {
        let response = match request {
            // The connection validated authority before binding this dispatcher.
            protocol::Request::OpenAuthorStream { .. } => protocol::Response::Acknowledged,
            protocol::Request::Submit { .. }
            | protocol::Request::ReportProgress { .. }
            | protocol::Request::AnnounceMembership { .. }
            | protocol::Request::Close => match self.single_response(request).await {
                Ok(response) | Err(response) => response,
            },
            _ => invalid("request is not valid on an open author stream"),
        };
        if matches!(response, protocol::Response::Error { .. }) {
            let _ = self.session.close().await;
        }
        response
    }

    async fn snapshot_stream(
        &self,
        request: protocol::Request,
    ) -> Result<SeaResponseStream, protocol::Response> {
        let protocol::Request::OpenSnapshotStream { participation, .. } = request else {
            return Err(invalid("snapshot stream requires OpenSnapshotStream"));
        };
        let stream = self
            .session
            .coordinate_snapshots(snapshot_participation_from_wire(participation))
            .await
            .map_err(error_response)?;
        Ok(Box::pin(stream.map(|item| match item {
            Ok(state) => protocol::Response::SnapshotCoordination {
                latest: state.latest.map(EventPosition::get),
                fence: state.fence,
            },
            Err(error) => error_response(error),
        })))
    }

    async fn snapshot_request(&self, request: protocol::Request) -> protocol::Response {
        match request {
            protocol::Request::Close => protocol::Response::Acknowledged,
            protocol::Request::PublishSnapshot {
                fence,
                expected_parent,
                at_event,
                root,
            } => {
                match self
                    .publish_snapshot(fence, expected_parent, at_event, root)
                    .await
                {
                    Ok(response) | Err(response) => response,
                }
            }
            protocol::Request::LatestSnapshot => match self.single_response(request).await {
                Ok(response) | Err(response) => response,
            },
            _ => invalid("request is not valid on an open snapshot stream"),
        }
    }

    async fn revoke_snapshot_publisher(&self) {
        let _ = self.session.revoke_snapshot_publisher().await;
    }

    async fn open_content_stream(&self, request: protocol::Request) -> protocol::Response {
        if matches!(request, protocol::Request::OpenContentStream { .. }) {
            protocol::Response::Acknowledged
        } else {
            invalid("content stream requires OpenContentStream")
        }
    }

    async fn upload_blob(
        &self,
        body: sea_core::BlobBody,
    ) -> Result<SeaContentStream, protocol::Response> {
        let response = self.store_blob(body).await?;
        Ok(Box::pin(stream::once(async move { response.into() })))
    }

    async fn content_request(
        &self,
        request: protocol::Request,
    ) -> Result<SeaContentStream, protocol::Response> {
        if let protocol::Request::GetBlobTrees { roots, hint } = request {
            let hint = hint.decode().map_err(|error| invalid(&error.to_string()))?;
            let required_root = roots.first().copied();
            let items = self.session.open_blob_trees(roots, hint);
            return Ok(Box::pin(stream::unfold(
                (items, required_root, false),
                |(mut items, required_root, done)| async move {
                    if done {
                        return None;
                    }
                    let error = match items.next().await {
                        Some(Ok(item)) if required_root.is_none_or(|id| id == item.id()) => {
                            let response = blob_tree_to_wire(item, usize::MAX)
                                .unwrap_or_else(oversized_content);
                            return Some((response, (items, None, false)));
                        }
                        Some(Err(error)) => error_response(error),
                        None if required_root.is_none() => return None,
                        _ => invalid("content traversal omitted its first root"),
                    };
                    Some((error.into(), (items, None, true)))
                },
            )));
        }
        if let protocol::Request::Read { after, stop_after } = request {
            let stream = self.session.read(
                after.map(EventPosition::new),
                stop_after.map(EventPosition::new),
            );
            return Ok(Box::pin(stream.map(|item| event_response(item).into())));
        }
        self.single_response(request).await.map(|response| {
            Box::pin(stream::once(async move { response.into() })) as SeaContentStream
        })
    }
}

/// Opening replay and explicit history reads carry the same events and progress.
fn event_response(
    item: Result<
        MonitoredStreamItem<sea_core::SessionCommittedEvent, EventPosition>,
        impl sea_core::ClassifiedError,
    >,
) -> protocol::Response {
    match item {
        Ok(MonitoredStreamItem::Item(event)) => session_event_to_wire(&event),
        Ok(MonitoredStreamItem::Progress(progress)) => protocol::Response::StreamProgress {
            previous: progress.previous.map(EventPosition::get),
            latest_known: progress.latest_known.map(EventPosition::get),
            status: stream_status_to_wire(progress.status),
        },
        Err(error) => error_response(error),
    }
}

const fn stream_status_to_wire(status: MonitoredStreamStatus) -> protocol::StreamStatus {
    match status {
        MonitoredStreamStatus::StreamingBacklog => protocol::StreamStatus::StreamingBacklog,
        MonitoredStreamStatus::AwaitingNewItems => protocol::StreamStatus::AwaitingNewItems,
        MonitoredStreamStatus::FallenBehind => protocol::StreamStatus::FallenBehind,
    }
}

impl<S> SessionDispatcher<S>
where
    S: SeaArchive + SeaAuthorSession + SeaSnapshotCoordinator,
{
    async fn store_blob(
        &self,
        body: sea_core::BlobBody,
    ) -> Result<protocol::Response, protocol::Response> {
        let id = match body {
            sea_core::BlobBody::Bytes(bytes) => {
                self.session.put_blob(bytes).await.map_err(error_response)?
            }
            body @ sea_core::BlobBody::Reader { .. } => self
                .session
                .put_blob_body(body)
                .await
                .map_err(error_response)?,
        };
        Ok(protocol::Response::ContentStored { id })
    }

    /// Forwards both identities for validation by the receiving session.
    async fn publish_snapshot(
        &self,
        fence: Option<u64>,
        expected_parent: Option<u64>,
        at_event: u64,
        root: sea_core::BlobTreeId,
    ) -> Result<protocol::Response, protocol::Response> {
        let snapshot = self
            .session
            .publish_snapshot(
                expected_parent.map(EventPosition::new),
                fence,
                SessionSnapshot {
                    root,
                    at_event: EventPosition::new(at_event),
                },
            )
            .await
            .map_err(error_response)?;
        Ok(protocol::Response::Snapshot(Some(snapshot_to_wire(
            &snapshot,
        ))))
    }

    #[allow(clippy::too_many_lines)]
    async fn single_response(
        &self,
        request: protocol::Request,
    ) -> Result<protocol::Response, protocol::Response> {
        match request {
            protocol::Request::OpenSignalStream(_) | protocol::Request::SendSignal(_) => {
                Err(invalid("signals require a signal stream"))
            }
            protocol::Request::AnnounceMembership { metadata } => {
                let position = self
                    .session
                    .announce_membership(Bytes::from(metadata))
                    .await
                    .map_err(error_response)?;
                Ok(protocol::Response::EventCommitted {
                    position: position.get(),
                })
            }
            protocol::Request::ReportProgress { reference } => {
                self.session
                    .report_progress(EventPosition::new(reference))
                    .await
                    .map_err(error_response)?;
                Ok(protocol::Response::Acknowledged)
            }
            protocol::Request::Submit { reference, event } => {
                let receipt = self
                    .session
                    .submit(EventSubmission {
                        reference: reference.map(EventPosition::new),
                        event: event.into(),
                    })
                    .await
                    .map_err(error_response)?;
                Ok(protocol::Response::EventCommitted {
                    position: receipt.get(),
                })
            }
            protocol::Request::GetSnapshot { .. } | protocol::Request::LatestSnapshot => {
                let start = if let protocol::Request::GetSnapshot { id } = request {
                    LoadStart::ReplayAtLeastAllAfter(EventPosition::new(id))
                } else {
                    LoadStart::LatestSnapshot
                };
                let snapshot = self
                    .session
                    .get_snapshot(start)
                    .await
                    .map_err(error_response)?;
                Ok(protocol::Response::Snapshot(
                    snapshot.as_ref().map(snapshot_to_wire),
                ))
            }
            protocol::Request::Close => {
                self.session.close().await.map_err(error_response)?;
                Ok(protocol::Response::Acknowledged)
            }
            protocol::Request::OpenEventStream { .. }
            | protocol::Request::OpenAuthorStream { .. }
            | protocol::Request::OpenSnapshotStream { .. }
            | protocol::Request::PublishSnapshot { .. }
            | protocol::Request::OpenContentStream { .. }
            | protocol::Request::GetBlobTrees { .. }
            | protocol::Request::LoadCredit { .. }
            | protocol::Request::CancelLoadContent
            | protocol::Request::CancelLoadEvents
            | protocol::Request::Read { .. } => {
                Err(invalid("request is not valid for this logical stream"))
            }
            protocol::Request::PutBlob { payload } => {
                self.store_blob(Bytes::from(payload).into()).await
            }
            protocol::Request::PutNode { node } => self
                .session
                .put_node(node)
                .await
                .map(|id| protocol::Response::ContentStored { id })
                .map_err(error_response),
            protocol::Request::PutNodes(nodes) => self
                .session
                .put_nodes(nodes)
                .await
                .map(protocol::Response::NodesUploaded)
                .map_err(error_response),
        }
    }
}

/// Only an oversized speculative descendant can be omitted without an error.
fn opening_content(item: BlobTreeBodyItem, delivered_root: bool) -> SeaContentResponse {
    match blob_tree_to_wire(item, protocol::LOAD_CONTENT_MAX_ITEM_BYTES) {
        Some(response) => response,
        None if delivered_root => protocol::Response::LoadContentComplete.into(),
        None => oversized_content(),
    }
}

/// A required item must either fit or fail explicitly.
fn oversized_content() -> SeaContentResponse {
    invalid("load content item exceeds the bounded frame ceiling").into()
}

/// Returns `None` if the item cannot fit, before encoding nodes or consuming readers.
/// Demand limits belong to the listener; opening delivery has an additional fixed ceiling.
fn blob_tree_to_wire(item: BlobTreeBodyItem, ceiling: usize) -> Option<SeaContentResponse> {
    let id = item.id();
    let length = match &item {
        BlobTreeBodyItem::Blob { body, .. } => body.len(),
        BlobTreeBodyItem::Node { node, .. } => node.encoded_len() as u64,
    };
    protocol::encode_blob_tree_prefix(
        protocol::StreamRole::Content,
        id,
        length,
        protocol::Limits::uniform(ceiling),
    )
    .ok()?;
    Some(match item {
        BlobTreeBodyItem::Blob { id, body } => SeaContentResponse::Blob {
            id: *id.as_bytes(),
            body,
        },
        BlobTreeBodyItem::Node { node, .. } => protocol::Response::BlobTree {
            id,
            payload: node.as_bytes().to_vec(),
        }
        .into(),
    })
}

fn session_event_to_wire(event: &sea_core::archive::SessionCommittedEvent) -> protocol::Response {
    protocol::Response::LoadEvent(Box::new(protocol::StreamEvent {
        kind: match event.kind {
            sea_core::archive::SessionEventKind::Application => {
                protocol::SessionEventKind::Application
            }
            sea_core::archive::SessionEventKind::Joined => protocol::SessionEventKind::Joined,
            sea_core::archive::SessionEventKind::Left => protocol::SessionEventKind::Left,
        },
        position: event.committed.position.get(),

        session: event.session_id.get(),

        reference: event.reference.map(EventPosition::get),
        minimum_reference: event.minimum_reference.map(EventPosition::get),
        event: (&event.committed.event).into(),
    }))
}

const fn snapshot_participation_from_wire(
    participation: protocol::SnapshotParticipation,
) -> ArchiveSnapshotParticipation {
    match participation {
        protocol::SnapshotParticipation::ReadOnly => ArchiveSnapshotParticipation::ReadOnly,
        protocol::SnapshotParticipation::SeaSelected => ArchiveSnapshotParticipation::SeaSelected,
        protocol::SnapshotParticipation::ClientSelected => {
            ArchiveSnapshotParticipation::ClientSelected
        }
    }
}

fn snapshot_to_wire(snapshot: &SessionSnapshot) -> protocol::Snapshot {
    protocol::Snapshot {
        at_event: snapshot.at_event.get(),
        root: snapshot.root,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use futures_util::StreamExt as _;
    use sea_core::storage::SeaStorage as _;
    use sea_memory::MemoryStorage;
    use sea_sequencer::session::LocalSequencer;

    use super::{SeaContentResponse, SessionDispatcher};
    use sea_webtransport::protocol;

    use crate::SeaConnectionService;

    /// Recovers a fresh in-memory document for one dispatcher test.
    async fn sequencer() -> Arc<LocalSequencer<MemoryStorage>> {
        let (_, view) = MemoryStorage::new().create_view().await.unwrap();
        LocalSequencer::<MemoryStorage>::recover(view)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn file_dispatch_retains_unread_bodies_for_demand_and_selected_load() {
        for durable in [false, true] {
            let root = std::env::temp_dir().join(format!(
                "sea-body-dispatch-{}-{durable}",
                std::process::id()
            ));
            if durable {
                check_file_dispatch(&root, sea_file::DurableStorage::open(&root).unwrap()).await;
            } else {
                check_file_dispatch(&root, sea_file::FileStorage::open(&root).unwrap()).await;
            }
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    /// Exercises the owned-body boundary with published files, not a pending overlay.
    #[allow(clippy::too_many_lines)]
    async fn check_file_dispatch<S: sea_core::storage::SeaStorage + 'static>(
        root: &std::path::Path,
        storage: S,
    ) {
        use sea_core::{SeaArchive as _, SeaAuthorSession as _, SeaSnapshotCoordinator as _};
        let (_, view) = storage.create_view().await.unwrap();
        let sequencer = LocalSequencer::<S>::recover(view).await.unwrap();
        let session =
            sea_core::factory::PassThroughSession::new(sequencer.open_session(None).await.unwrap());
        let payload = vec![7; 128 * 1024];
        let id = session
            .put_blob(bytes::Bytes::from(payload.clone()))
            .await
            .unwrap();
        let position = session
            .submit(sea_core::EventSubmission {
                reference: None,
                event: sea_core::Event {
                    payload: bytes::Bytes::new(),
                    blob_tree: Some(id),
                },
            })
            .await
            .unwrap();
        let coordination = session
            .coordinate_snapshots(sea_core::SnapshotParticipation::ClientSelected)
            .await
            .unwrap();
        session
            .publish_snapshot(
                None,
                None,
                sea_core::SessionSnapshot {
                    root: id,
                    at_event: position,
                },
            )
            .await
            .unwrap();
        storage.flush().await.unwrap();
        let directory = std::fs::read_dir(root)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| {
                path.extension()
                    .is_some_and(|extension| extension == "content")
            })
            .unwrap();
        let file = std::fs::read_dir(directory)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let dispatcher = SessionDispatcher::new(Arc::new(session));
        let request = protocol::Request::GetBlobTrees {
            roots: vec![id],
            hint: protocol::LoadingHint::default(),
        };
        let mut demand = dispatcher.content_request(request.clone()).await.unwrap();
        let mut load = dispatcher
            .event_stream(None, protocol::LoadingHint::default())
            .await
            .unwrap();
        assert!(
            matches!(load.events.next().await, Some(protocol::Response::LoadSnapshot(snapshot)) if snapshot.root == id)
        );
        for response in [
            demand.next().await.unwrap(),
            load.content.next().await.unwrap(),
        ] {
            let SeaContentResponse::Blob { body, .. } = response else {
                panic!("expected body")
            };
            assert!(matches!(body, sea_core::BlobBody::Reader { .. }));
            assert_eq!(body.collect().await.unwrap(), payload);
        }
        assert!(demand.next().await.is_none());
        assert!(load.content.next().await.is_none());
        let mut delayed = dispatcher.content_request(request).await.unwrap();
        let SeaContentResponse::Blob { body, .. } = delayed.next().await.unwrap() else {
            panic!("expected body")
        };
        std::fs::OpenOptions::new()
            .write(true)
            .open(&file)
            .unwrap()
            .set_len(0)
            .unwrap();
        assert_eq!(
            body.collect().await.unwrap_err().kind(),
            std::io::ErrorKind::UnexpectedEof
        );
        let large_length = sea_core::MAX_BLOB_TREE_BYTES as u64 + 1;
        std::fs::OpenOptions::new()
            .write(true)
            .open(file)
            .unwrap()
            .set_len(large_length)
            .unwrap();
        let mut large_demand = dispatcher
            .content_request(protocol::Request::GetBlobTrees {
                roots: vec![id],
                hint: protocol::LoadingHint::default(),
            })
            .await
            .unwrap();
        let Some(SeaContentResponse::Blob { body, .. }) = large_demand.next().await else {
            panic!("transport configuration, not dispatch defaults, owns the demand frame limit")
        };
        assert_eq!(body.len(), large_length);
        drop((body, large_demand));
        let mut oversized = dispatcher.session.open_blob_trees(
            vec![
                id,
                sea_core::BlobTreeId::from(sea_core::BlobId::for_bytes(b"absent")),
            ],
            sea_core::BlobTreeHint::default(),
        );
        let sea_core::BlobTreeBodyItem::Blob { body, .. } =
            oversized.next().await.unwrap().unwrap()
        else {
            panic!("expected blob")
        };
        assert_eq!(body.len(), large_length);
        assert!(oversized.next().await.is_none());
        drop((body, oversized));
        drop((delayed, demand, load, coordination, dispatcher));
        sequencer.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn malformed_append_closes_authority_before_queued_submission() {
        let sequencer = sequencer().await;
        let session = sequencer.open_session(None).await.unwrap();
        let observer = sequencer.open_session(None).await.unwrap();
        let dispatcher = SessionDispatcher::new(Arc::new(session));
        let observer = SessionDispatcher::new(Arc::new(observer));
        dispatcher
            .author_request(protocol::Request::AnnounceMembership {
                metadata: Vec::new(),
            })
            .await;
        for reference in [Some(u64::MAX), None] {
            assert!(matches!(
                dispatcher
                    .author_request(protocol::Request::Submit {
                        reference,
                        event: protocol::Event {
                            payload: Vec::new(),
                            blob_tree: None
                        },
                    })
                    .await,
                protocol::Response::Error { .. }
            ));
        }
        let mut events = observer
            .event_stream(None, protocol::LoadingHint::default())
            .await
            .unwrap();
        let mut kinds = Vec::new();
        while let Some(response) = events.next().await {
            match response {
                protocol::Response::LoadEvent(event) => kinds.push(event.kind),
                protocol::Response::StreamProgress {
                    status: protocol::StreamStatus::AwaitingNewItems,
                    ..
                } => break,
                _ => {}
            }
        }
        assert_eq!(
            kinds,
            vec![
                protocol::SessionEventKind::Joined,
                protocol::SessionEventKind::Left
            ]
        );
    }

    #[tokio::test]
    async fn buffering_a_truncated_reader_reports_failure_instead_of_partial_content() {
        let content = SeaContentResponse::Blob {
            id: [0; 32],
            body: sea_core::BlobBody::Reader {
                length: 4,
                reader: Box::pin(&b"abc"[..]),
            },
        };
        assert!(matches!(
            content.into_buffered().await,
            protocol::Response::Error {
                kind: protocol::ErrorKind::Unavailable,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn closing_old_snapshot_stream_preserves_replacement() {
        let sequencer = sequencer().await;
        let session = sequencer.open_session(None).await.unwrap();
        let dispatcher = SessionDispatcher::new(Arc::new(session));
        let opening = protocol::Request::OpenSnapshotStream {
            authority: Vec::new(),
            participation: protocol::SnapshotParticipation::SeaSelected,
        };
        let old = dispatcher.snapshot_stream(opening.clone()).await.unwrap();
        let mut replacement = dispatcher.snapshot_stream(opening).await.unwrap();
        let Some(protocol::Response::SnapshotCoordination { fence, .. }) = replacement.next().await
        else {
            panic!("replacement must be nominated");
        };
        assert_eq!(
            dispatcher.snapshot_request(protocol::Request::Close).await,
            protocol::Response::Acknowledged
        );
        drop(old);
        let mut uploaded = dispatcher
            .content_request(protocol::Request::PutBlob {
                payload: b"state".to_vec(),
            })
            .await
            .unwrap();
        let Some(SeaContentResponse::Message(protocol::Response::ContentStored { id })) =
            uploaded.next().await
        else {
            panic!("blob missing");
        };
        let protocol::Response::EventCommitted { position } = dispatcher
            .author_request(protocol::Request::Submit {
                reference: None,
                event: protocol::Event {
                    payload: Vec::new(),
                    blob_tree: Some(id),
                },
            })
            .await
        else {
            panic!("event missing");
        };
        assert!(matches!(
            dispatcher
                .snapshot_request(protocol::Request::PublishSnapshot {
                    fence,
                    expected_parent: None,
                    at_event: position,
                    root: id,
                })
                .await,
            protocol::Response::Snapshot(Some(_))
        ));
    }

    #[tokio::test]
    async fn dispatches_typed_role_operations() {
        let sequencer = sequencer().await;
        let session = sequencer.open_session(None).await.unwrap();
        let dispatcher = SessionDispatcher::new(Arc::new(session));

        let mut stored = dispatcher
            .content_request(protocol::Request::PutBlob {
                payload: b"content".to_vec(),
            })
            .await
            .expect("blob upload response");
        let SeaContentResponse::Message(protocol::Response::ContentStored { id }) = dispatcher
            .content_request(protocol::Request::PutBlob {
                payload: b"content-2".to_vec(),
            })
            .await
            .expect("second blob upload response")
            .next()
            .await
            .expect("second blob identity")
        else {
            panic!("blob upload should return its identity");
        };
        assert!(matches!(
            stored.next().await,
            Some(SeaContentResponse::Message(
                protocol::Response::ContentStored { .. }
            ))
        ));
        let mut fetched = dispatcher
            .content_request(protocol::Request::GetBlobTrees {
                roots: vec![id],
                hint: protocol::LoadingHint::default(),
            })
            .await
            .expect("blob fetch response");
        let protocol::Response::BlobTree {
            id: fetched_id,
            payload,
        } = fetched
            .next()
            .await
            .expect("blob fetch payload")
            .into_buffered()
            .await
        else {
            panic!("blob fetch should return bytes");
        };
        assert_eq!(fetched_id, id);
        assert_eq!(payload, b"content-2");
        assert!(fetched.next().await.is_none());

        let protocol::Response::EventCommitted { position } = dispatcher
            .author_request(protocol::Request::Submit {
                reference: None,
                event: protocol::Event {
                    payload: b"event".to_vec(),
                    blob_tree: None,
                },
            })
            .await
        else {
            panic!("submission should commit");
        };
        assert!(position > 0);
        assert_eq!(
            dispatcher
                .author_request(protocol::Request::ReportProgress {
                    reference: position
                })
                .await,
            protocol::Response::Acknowledged
        );

        let mut load = dispatcher
            .event_stream(None, protocol::LoadingHint::default())
            .await
            .expect("load stream");
        assert!(matches!(
            load.next().await,
            Some(protocol::Response::StreamProgress {
                status: protocol::StreamStatus::StreamingBacklog,
                ..
            })
        ));
        assert!(matches!(
            load.next().await,
            Some(protocol::Response::LoadEvent(event)) if event.position == position
        ));
        assert!(matches!(
            load.next().await,
            Some(protocol::Response::StreamProgress {
                previous: Some(previous),
                latest_known: Some(latest_known),
                status: protocol::StreamStatus::AwaitingNewItems,
            }) if previous == position && latest_known == position
        ));
    }

    #[tokio::test]
    async fn joined_and_left_positions_are_valid_snapshot_dependencies() {
        let sequencer = sequencer().await;
        let actor = SessionDispatcher::new(Arc::new(sequencer.open_session(None).await.unwrap()));
        let observer =
            SessionDispatcher::new(Arc::new(sequencer.open_session(None).await.unwrap()));
        assert!(matches!(
            actor
                .author_request(protocol::Request::AnnounceMembership {
                    metadata: Vec::new(),
                })
                .await,
            protocol::Response::EventCommitted { .. }
        ));
        assert_eq!(
            actor.author_request(protocol::Request::Close).await,
            protocol::Response::Acknowledged
        );
        let mut events = observer
            .event_stream(None, protocol::LoadingHint::default())
            .await
            .unwrap();
        let mut positions = Vec::new();
        while let Some(response) = events.next().await {
            match response {
                protocol::Response::LoadEvent(event) => {
                    positions.push((event.kind, event.position));
                }
                protocol::Response::StreamProgress {
                    status: protocol::StreamStatus::AwaitingNewItems,
                    ..
                } => break,
                _ => {}
            }
        }
        assert_eq!(
            positions.iter().map(|(kind, _)| *kind).collect::<Vec<_>>(),
            vec![
                protocol::SessionEventKind::Joined,
                protocol::SessionEventKind::Left,
            ]
        );
        let mut coordination = observer
            .snapshot_stream(protocol::Request::OpenSnapshotStream {
                authority: Vec::new(),
                participation: protocol::SnapshotParticipation::SeaSelected,
            })
            .await
            .unwrap();
        let Some(protocol::Response::SnapshotCoordination { fence, .. }) =
            coordination.next().await
        else {
            panic!("observer must be nominated");
        };
        let mut uploaded = observer
            .content_request(protocol::Request::PutBlob {
                payload: b"membership snapshot".to_vec(),
            })
            .await
            .unwrap();
        let Some(SeaContentResponse::Message(protocol::Response::ContentStored { id: root })) =
            uploaded.next().await
        else {
            panic!("blob missing");
        };
        let mut expected_parent = None;
        for (_, position) in positions {
            assert_eq!(
                observer
                    .snapshot_request(protocol::Request::PublishSnapshot {
                        fence,
                        expected_parent,
                        at_event: position,
                        root,
                    })
                    .await,
                protocol::Response::Snapshot(Some(protocol::Snapshot {
                    at_event: position,
                    root,
                }))
            );
            expected_parent = Some(position);
        }
    }

    #[tokio::test]
    async fn snapshot_publication_rejects_unresolved_dependencies_before_publication() {
        let sequencer = sequencer().await;
        let session = sequencer.open_session(None).await.unwrap();
        let dispatcher = SessionDispatcher::new(Arc::new(session));
        let mut coordination = dispatcher
            .snapshot_stream(protocol::Request::OpenSnapshotStream {
                authority: Vec::new(),
                participation: protocol::SnapshotParticipation::SeaSelected,
            })
            .await
            .unwrap();
        let Some(protocol::Response::SnapshotCoordination { fence, .. }) =
            coordination.next().await
        else {
            panic!("publisher must be nominated");
        };
        let mut uploaded = dispatcher
            .content_request(protocol::Request::PutBlob {
                payload: b"snapshot".to_vec(),
            })
            .await
            .unwrap();
        let Some(SeaContentResponse::Message(protocol::Response::ContentStored { id })) =
            uploaded.next().await
        else {
            panic!("blob missing");
        };
        for (root, message) in [
            (
                sea_core::BlobTreeId::from([0; 32]),
                "snapshot tree is unavailable",
            ),
            (id, "snapshot event is unavailable"),
        ] {
            assert_eq!(
                dispatcher
                    .snapshot_request(protocol::Request::PublishSnapshot {
                        fence,
                        expected_parent: None,
                        at_event: u64::MAX,
                        root,
                    })
                    .await,
                protocol::Response::Error {
                    kind: protocol::ErrorKind::Invalid,
                    message: message.to_owned(),
                }
            );
            assert_eq!(
                dispatcher
                    .snapshot_request(protocol::Request::LatestSnapshot)
                    .await,
                protocol::Response::Snapshot(None)
            );
        }
    }

    #[tokio::test]
    async fn blob_tree_fetch_preserves_identity_and_can_truncate_descendants() {
        let sequencer = sequencer().await;
        let dispatcher =
            SessionDispatcher::new(Arc::new(sequencer.open_session(None).await.unwrap()));
        let Some(SeaContentResponse::Message(protocol::Response::ContentStored { id: leaf })) =
            dispatcher
                .content_request(protocol::Request::PutBlob {
                    payload: b"leaf".to_vec(),
                })
                .await
                .unwrap()
                .next()
                .await
        else {
            panic!("missing leaf")
        };
        let Some(SeaContentResponse::Message(protocol::Response::ContentStored { id: root })) =
            dispatcher
                .content_request(protocol::Request::PutNode {
                    node: sea_core::BlobTreeNode::new(vec![leaf; 2]),
                })
                .await
                .unwrap()
                .next()
                .await
        else {
            panic!("missing node")
        };
        for (max_extra_items, expected) in [(0, 1), (1, 2)] {
            let responses: Vec<_> = dispatcher
                .content_request(protocol::Request::GetBlobTrees {
                    roots: vec![root],
                    hint: protocol::LoadingHint::encode(sea_core::BlobTreeHint {
                        blob_child_prefix: u32::MAX,
                        max_extra_items,
                    })
                    .unwrap(),
                })
                .await
                .unwrap()
                .then(SeaContentResponse::into_buffered)
                .collect()
                .await;
            assert_eq!(responses.len(), expected);
            let protocol::Response::BlobTree { id, payload } = &responses[0] else {
                panic!("missing root")
            };
            assert_eq!(*id, root);
            let node = sea_core::BlobTreeNode::decode(payload).unwrap();
            assert_eq!(node.children(), &[leaf; 2]);
            if expected == 2 {
                assert_eq!(
                    responses[1],
                    protocol::Response::BlobTree {
                        id: leaf,
                        payload: b"leaf".to_vec()
                    }
                );
            }
        }
        let mut missing = dispatcher
            .content_request(protocol::Request::GetBlobTrees {
                roots: vec![sea_core::BlobTreeId::from([0; 32])],
                hint: protocol::LoadingHint::default(),
            })
            .await
            .unwrap();
        assert!(matches!(
            missing.next().await,
            Some(SeaContentResponse::Message(
                protocol::Response::Error { .. }
            ))
        ));
        assert!(missing.next().await.is_none());
    }

    #[tokio::test]
    async fn load_content_uses_the_initially_selected_snapshot() {
        let sequencer = sequencer().await;
        let dispatcher =
            SessionDispatcher::new(Arc::new(sequencer.open_session(None).await.unwrap()));
        let mut coordination = dispatcher
            .snapshot_stream(protocol::Request::OpenSnapshotStream {
                authority: Vec::new(),
                participation: protocol::SnapshotParticipation::SeaSelected,
            })
            .await
            .unwrap();
        let Some(protocol::Response::SnapshotCoordination { fence, .. }) =
            coordination.next().await
        else {
            panic!("missing publisher");
        };
        let mut previous = None;
        let mut selected = None;
        for bytes in [b"first".to_vec(), b"second".to_vec()] {
            let Some(SeaContentResponse::Message(protocol::Response::ContentStored { id: root })) =
                dispatcher
                    .content_request(protocol::Request::PutBlob {
                        payload: bytes.clone(),
                    })
                    .await
                    .unwrap()
                    .next()
                    .await
            else {
                panic!("missing root")
            };
            let protocol::Response::EventCommitted { position } = dispatcher
                .author_request(protocol::Request::Submit {
                    reference: None,
                    event: protocol::Event {
                        payload: Vec::new(),
                        blob_tree: Some(root),
                    },
                })
                .await
            else {
                panic!("missing event")
            };
            assert!(matches!(
                dispatcher
                    .snapshot_request(protocol::Request::PublishSnapshot {
                        fence,
                        expected_parent: previous,
                        at_event: position,
                        root,
                    })
                    .await,
                protocol::Response::Snapshot(Some(_))
            ));
            if selected.is_none() {
                selected = Some((
                    dispatcher
                        .event_stream(None, protocol::LoadingHint::default())
                        .await
                        .unwrap(),
                    root,
                    position,
                    bytes,
                ));
            }
            previous = Some(position);
        }
        let (mut load, root, position, bytes) = selected.unwrap();
        assert_eq!(
            load.events.next().await,
            Some(protocol::Response::LoadSnapshot(protocol::Snapshot {
                at_event: position,
                root
            }))
        );
        assert_eq!(
            load.content.next().await.unwrap().into_buffered().await,
            protocol::Response::BlobTree {
                id: root,
                payload: bytes
            }
        );
        assert!(load.content.next().await.is_none());
        for reference in [None, Some(position)] {
            let mut skipped = dispatcher
                .event_stream(reference, protocol::LoadingHint::skip_opening_load())
                .await
                .unwrap();
            assert!(skipped.content.next().await.is_none());
            assert!(skipped.events.next().await.is_none());
        }
    }

    #[tokio::test]
    async fn oversized_prefetch_is_rejected_before_encoding_and_boundary_is_exact() {
        let limit = protocol::LOAD_CONTENT_MAX_ITEM_BYTES;
        let payload = vec![0; limit - 40];
        let item = sea_core::BlobTreeBodyItem::Blob {
            id: sea_core::BlobId::for_bytes(&payload),
            body: bytes::Bytes::from(payload).into(),
        };
        let response = super::opening_content(item, false).into_buffered().await;
        assert_eq!(
            protocol::encode_response_frame(
                protocol::StreamRole::Event,
                &response,
                protocol::Limits::default(),
            )
            .unwrap()
            .len(),
            limit
        );
        let payload = vec![0; limit - 39];
        let item = sea_core::BlobTreeBodyItem::Blob {
            id: sea_core::BlobId::for_bytes(&payload),
            body: bytes::Bytes::from(payload).into(),
        };
        assert!(matches!(
            super::opening_content(item, false),
            SeaContentResponse::Message(protocol::Response::Error { .. })
        ));
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn snapshot_prefetch_truncates_large_descendants_but_demand_fetch_succeeds() {
        let sequencer = sequencer().await;
        let dispatcher =
            SessionDispatcher::new(Arc::new(sequencer.open_session(None).await.unwrap()));
        let Some(SeaContentResponse::Message(protocol::Response::ContentStored { id: leaf })) =
            dispatcher
                .content_request(protocol::Request::PutBlob {
                    payload: vec![0; protocol::LOAD_CONTENT_MAX_ITEM_BYTES],
                })
                .await
                .unwrap()
                .next()
                .await
        else {
            panic!("missing leaf")
        };
        let Some(SeaContentResponse::Message(protocol::Response::ContentStored { id: root })) =
            dispatcher
                .content_request(protocol::Request::PutNode {
                    node: sea_core::BlobTreeNode::new(vec![leaf]),
                })
                .await
                .unwrap()
                .next()
                .await
        else {
            panic!("missing node")
        };
        let mut coordination = dispatcher
            .snapshot_stream(protocol::Request::OpenSnapshotStream {
                authority: Vec::new(),
                participation: protocol::SnapshotParticipation::SeaSelected,
            })
            .await
            .unwrap();
        let Some(protocol::Response::SnapshotCoordination { fence, .. }) =
            coordination.next().await
        else {
            panic!("missing publisher");
        };
        let protocol::Response::EventCommitted { position } = dispatcher
            .author_request(protocol::Request::Submit {
                reference: None,
                event: protocol::Event {
                    payload: Vec::new(),
                    blob_tree: Some(root),
                },
            })
            .await
        else {
            panic!("missing event")
        };
        assert!(matches!(
            dispatcher
                .snapshot_request(protocol::Request::PublishSnapshot {
                    fence,
                    expected_parent: None,
                    at_event: position,
                    root,
                })
                .await,
            protocol::Response::Snapshot(Some(_))
        ));
        let mut load = dispatcher
            .event_stream(
                None,
                protocol::LoadingHint::encode(sea_core::BlobTreeHint {
                    blob_child_prefix: u32::MAX,
                    max_extra_items: 1,
                })
                .unwrap(),
            )
            .await
            .unwrap();
        assert!(
            matches!(load.content.next().await, Some(SeaContentResponse::Message(protocol::Response::BlobTree { id, .. })) if id == root)
        );
        assert!(matches!(
            load.content.next().await,
            Some(SeaContentResponse::Message(
                protocol::Response::LoadContentComplete
            ))
        ));
        assert!(load.content.next().await.is_none());
        assert!(matches!(
            load.events.next().await,
            Some(protocol::Response::LoadSnapshot(_))
        ));
        let mut demand = dispatcher
            .content_request(protocol::Request::GetBlobTrees {
                roots: vec![leaf],
                hint: protocol::LoadingHint::default(),
            })
            .await
            .unwrap();
        assert!(
            matches!(demand.next().await, Some(SeaContentResponse::Blob { id, body }) if sea_core::BlobTreeId::from(id) == leaf && body.len() == protocol::LOAD_CONTENT_MAX_ITEM_BYTES as u64)
        );
        assert!(demand.next().await.is_none());
    }
}
