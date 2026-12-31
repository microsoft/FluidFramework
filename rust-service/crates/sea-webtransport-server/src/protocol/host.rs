//! Sea protocol adaptation and connection-scoped session authority.

use std::{
    collections::BTreeMap,
    sync::{Arc, Weak},
};

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::{StreamExt as _, stream};
use rand_core::{OsRng, RngCore as _};
use sea_core::storage::{DocumentId, SeaStorage};
use sea_core::{EventPosition, archive::SessionId};
use sea_sequencer::factory::LocalSessionFactory;
use sea_webtransport::protocol;
use tokio::{sync::Mutex, time::sleep};

use super::{error_response, invalid};
use crate::{
    DocumentHost, LivenessPolicy, SeaConnectionService, SeaLoadStreams, SeaResponseStream,
    SeaServiceHost, SessionDecorator, SessionDispatcher,
};

/// Backend-independent document/session operations needed by the transport host.
#[async_trait]
trait HostedDocuments: Send + Sync {
    /// Opens a logical membership through the document registry.
    async fn open_session(
        &self,
        document: Vec<u8>,
        intent: protocol::ArchiveIntent,
        reference: Option<EventPosition>,
    ) -> Result<(DocumentId, SessionId, Arc<dyn SeaConnectionService>), protocol::Response>;

    /// Establishes document existence before admitting a signal connection.
    async fn ensure_document(&self, id: &DocumentId) -> Result<(), protocol::Response>;

    /// Completes accepted persistence without stopping sharing listeners.
    async fn flush(&self) -> Result<(), crate::WebTransportError>;

    /// Settles session cleanup and stops storage admission.
    async fn shutdown(&self) -> Result<(), crate::WebTransportError>;
}

#[async_trait]
impl<Storage, D> HostedDocuments for DocumentHost<Storage, D>
where
    Storage: SeaStorage + 'static,
    D: SessionDecorator<LocalSessionFactory<Storage>, Storage::Error>,
{
    async fn open_session(
        &self,
        document: Vec<u8>,
        intent: protocol::ArchiveIntent,
        reference: Option<EventPosition>,
    ) -> Result<(DocumentId, SessionId, Arc<dyn SeaConnectionService>), protocol::Response> {
        let id = match intent {
            protocol::ArchiveIntent::Create if document.is_empty() => {
                self.create_document().await.map_err(error_response)?
            }
            protocol::ArchiveIntent::Create => {
                return Err(invalid("creation does not accept a document identity"));
            }
            protocol::ArchiveIntent::Open if !document.is_empty() => {
                DocumentId::from_bytes(Bytes::from(document))
            }
            protocol::ArchiveIntent::Open => {
                return Err(invalid("opening requires a document identity"));
            }
        };
        let opened = DocumentHost::open_session(self, &id, reference)
            .await
            .map_err(error_response)?;
        Ok((
            id,
            opened.id,
            Arc::new(SessionDispatcher::new(Arc::new(opened.session))),
        ))
    }

    async fn ensure_document(&self, id: &DocumentId) -> Result<(), protocol::Response> {
        DocumentHost::ensure_document(self, id)
            .await
            .map_err(error_response)
    }

    async fn flush(&self) -> Result<(), crate::WebTransportError> {
        DocumentHost::flush(self)
            .await
            .map_err(|error| crate::WebTransportError::StorageShutdown(error.to_string()))
    }

    async fn shutdown(&self) -> Result<(), crate::WebTransportError> {
        DocumentHost::shutdown(self)
            .await
            .map_err(|error| crate::WebTransportError::StorageShutdown(error.to_string()))
    }
}

/// Shared document adapter and protocol-owned ephemeral signal rooms.
struct HostInner {
    /// Erases concrete storage and session types only after protocol conversion.
    documents: Arc<dyn HostedDocuments>,
    /// Rooms shared across listeners, independent of retained document runtimes.
    signals: Mutex<BTreeMap<Vec<u8>, Weak<sea_signals::SignalRoom>>>,
    /// Native-test opening evidence shared with the typed storage host.
    #[cfg(test)]
    trace: crate::host::opening_trace::OpeningTrace,
}

/// Adapts a typed document host to the Sea wire protocol for one or more listeners.
///
/// Clone this adapter when listeners should share signal rooms and document/session policies.
/// Connections retain independent authority tokens and cleanup state.
#[derive(Clone)]
pub struct SeaProtocolHost {
    /// Shared protocol and document ownership across connections and listeners.
    inner: Arc<HostInner>,
}

impl SeaProtocolHost {
    /// Wraps configured typed hosting without initializing storage or opening membership.
    ///
    /// ```
    /// use sea_webtransport_server::{DocumentHost, SeaProtocolHost, SessionSetup, StorageSetup};
    /// let documents = DocumentHost::new(StorageSetup::memory(), SessionSetup::default())?;
    /// let protocol = SeaProtocolHost::new(documents);
    /// # Ok::<(), sea_webtransport_server::LiveCacheRequired>(())
    /// ```
    #[must_use]
    pub fn new<S, D>(documents: DocumentHost<S, D>) -> Self
    where
        S: SeaStorage + 'static,
        D: SessionDecorator<LocalSessionFactory<S>, S::Error>,
    {
        Self {
            inner: Arc::new(HostInner {
                #[cfg(test)]
                trace: documents.opening_trace(),
                documents: Arc::new(documents),
                signals: Mutex::new(BTreeMap::new()),
            }),
        }
    }

    /// Stops document admission and settles storage after all sharing listeners have stopped.
    ///
    /// # Errors
    /// Returns a storage lifecycle error rather than claiming successful persistence.
    pub async fn shutdown(&self) -> Result<(), crate::WebTransportError> {
        self.inner.documents.shutdown().await
    }

    /// Converts wire opening intent and returns a dispatcher for the allocated membership.
    async fn open_session(
        &self,
        document: Vec<u8>,
        intent: protocol::ArchiveIntent,
        reference: Option<EventPosition>,
    ) -> Result<(DocumentId, SessionId, Arc<dyn SeaConnectionService>), protocol::Response> {
        self.inner
            .documents
            .open_session(document, intent, reference)
            .await
    }
}

#[async_trait]
impl SeaServiceHost for SeaProtocolHost {
    async fn flush(&self) -> Result<(), crate::WebTransportError> {
        self.inner.documents.flush().await
    }

    fn connect(&self, liveness: LivenessPolicy) -> Arc<dyn SeaConnectionService> {
        #[cfg(test)]
        self.inner.trace.record("connection: service created");
        Arc::new(HostedConnection {
            signals: Mutex::new(None),
            host: self.clone(),
            session: Arc::new(Mutex::new(None)),
            liveness,
        })
    }
}

struct HostedConnection {
    /// Current signal registration, released before author reconnect grace.
    signals: Mutex<Option<Arc<sea_signals::SignalConnection>>>,
    host: SeaProtocolHost,
    session: Arc<Mutex<Option<HostedSession>>>,
    liveness: LivenessPolicy,
}

/// Fixed session authority with conditional removal from its connection's current slot.
#[derive(Clone)]
struct HostedSession {
    /// Token admitted by this session, never a later replacement token.
    authority: Vec<u8>,
    /// Immutable dispatcher for the admitted session.
    service: Arc<dyn SeaConnectionService>,
    /// Weak registry ownership permits token revocation without retaining the connection.
    current: Weak<Mutex<Option<Self>>>,
    /// Shared test observer for the bound author-opening response.
    #[cfg(test)]
    trace: crate::host::opening_trace::OpeningTrace,
}

#[async_trait]
impl SeaConnectionService for HostedConnection {
    async fn bind_session(
        self: Arc<Self>,
        authority: &[u8],
    ) -> Result<Arc<dyn SeaConnectionService>, protocol::Response> {
        let current = self.session.lock().await;
        match current.as_ref() {
            Some(session) if session.authority == authority => Ok(Arc::new(session.clone())),
            Some(_) => Err(rejected("logical stream authority does not match")),
            None => Err(invalid(
                "OpenEventStream is required before logical streams",
            )),
        }
    }

    async fn signal_datagram(&self, submission: protocol::signals::Submission) {
        use sea_core::signals::SeaSignals as _;
        if let Some(connection) = self.signals.lock().await.as_ref() {
            let _ = connection.send_signal(submission.into()).await;
        }
    }
    async fn open_signals(
        &self,
        opening: protocol::signals::OpenSignals,
    ) -> Result<Arc<sea_signals::SignalConnection>, protocol::Response> {
        if opening.version != protocol::PROTOCOL_VERSION {
            return Err(unsupported_version(opening.version));
        }
        if opening.document.is_empty() {
            return Err(invalid("signal document identity is empty"));
        }
        let mut registration = self.signals.lock().await;
        if registration.is_some() {
            return Err(rejected("signal stream is already open on this connection"));
        }
        let id = DocumentId::from_bytes(Bytes::copy_from_slice(&opening.document));
        self.host.inner.documents.ensure_document(&id).await?;
        let mut rooms = self.host.inner.signals.lock().await;
        rooms.retain(|_, room| room.strong_count() > 0);
        let room = if let Some(room) = rooms
            .get(&opening.document)
            .and_then(std::sync::Weak::upgrade)
        {
            room
        } else {
            let room = sea_signals::SignalRoom::new(sea_signals::SignalLimits::default())
                .map_err(error_response)?;
            rooms.insert(opening.document, Arc::downgrade(&room));
            room
        };
        let connection = room
            .connect(opening.member.into())
            .map_err(error_response)?;
        *registration = Some(connection.clone());
        Ok(connection)
    }

    async fn connection_closed(&self, allow_reconnect_grace: bool) {
        use sea_core::signals::SeaSignals as _;
        if let Some(signals) = self.signals.lock().await.take() {
            let _ = signals.close_signals().await;
        }
        if let Some(session) = self.session.lock().await.clone() {
            session.service.revoke_snapshot_publisher().await;
            if allow_reconnect_grace {
                sleep(self.liveness.reconnect_grace).await;
            }
        }
        if let Some(session) = self.session.lock().await.take() {
            let _ = session
                .service
                .author_request(protocol::Request::Close)
                .await;
        }
    }

    async fn open_event_stream(
        &self,
        request: protocol::Request,
    ) -> Result<SeaLoadStreams, protocol::Response> {
        #[cfg(test)]
        self.host
            .inner
            .trace
            .record("event stream: request received");
        if let protocol::Request::OpenEventStream {
            version,
            archive,
            intent,

            resume_after,
            hint,
        } = request
        {
            if version != protocol::PROTOCOL_VERSION {
                return Err(unsupported_version(version));
            }
            let mut current = self.session.lock().await;
            if let Some(previous) = current.take() {
                let _ = previous
                    .service
                    .author_request(protocol::Request::Close)
                    .await;
            }
            let (document, session, service) = self
                .host
                .open_session(archive, intent, resume_after.map(EventPosition::new))
                .await?;
            let authority = new_authority();
            *current = Some(HostedSession {
                authority: authority.clone(),
                service: Arc::clone(&service),
                current: Arc::downgrade(&self.session),
                #[cfg(test)]
                trace: self.host.inner.trace.clone(),
            });
            let opened = stream::once(async move {
                protocol::Response::EventStreamOpened {
                    // The response encoder narrows this to the listener's configured limit.
                    limits: protocol::Limits::uniform(u32::MAX as usize),
                    session: session.get(),
                    document: document.as_bytes().to_vec(),
                    authority,
                }
            });
            #[cfg(test)]
            self.host.inner.trace.record("event stream: response ready");
            let recovery = service.event_stream(resume_after, hint).await?;
            return Ok(SeaLoadStreams {
                events: Box::pin(opened.chain(recovery.events)),
                content: recovery.content,
            });
        }
        Err(invalid("event stream requires OpenEventStream"))
    }

    async fn event_stream(
        &self,
        _resume_after: Option<u64>,
        _hint: protocol::LoadingHint,
    ) -> Result<SeaLoadStreams, protocol::Response> {
        Err(invalid("event stream must be opened with OpenEventStream"))
    }

    async fn author_request(&self, request: protocol::Request) -> protocol::Response {
        if let protocol::Request::OpenAuthorStream { authority } = request {
            let session = self.session.lock().await;
            return match session.as_ref() {
                Some(session) if session.authority == authority => protocol::Response::Acknowledged,
                Some(_) => rejected("author stream authority does not match"),
                None => invalid("OpenEventStream is required before OpenAuthorStream"),
            };
        }
        let session = if matches!(request, protocol::Request::Close) {
            self.session.lock().await.take()
        } else {
            self.session.lock().await.clone()
        };
        match session {
            Some(session) => session.service.author_request(request).await,
            None => invalid("OpenEventStream is required before author operations"),
        }
    }

    async fn snapshot_stream(
        &self,
        request: protocol::Request,
    ) -> Result<SeaResponseStream, protocol::Response> {
        let protocol::Request::OpenSnapshotStream { ref authority, .. } = request else {
            return Err(invalid("snapshot stream requires OpenSnapshotStream"));
        };
        let session = self.session.lock().await.clone();
        match session {
            Some(session) if session.authority == *authority => {
                session.service.snapshot_stream(request).await
            }
            Some(_) => Err(rejected("snapshot stream authority does not match")),
            None => Err(invalid(
                "OpenEventStream is required before OpenSnapshotStream",
            )),
        }
    }

    async fn snapshot_request(&self, request: protocol::Request) -> protocol::Response {
        let session = self.session.lock().await.clone();
        match session {
            Some(session) => session.service.snapshot_request(request).await,
            None => invalid("OpenEventStream is required before snapshot operations"),
        }
    }

    async fn revoke_snapshot_publisher(&self) {
        if let Some(session) = self.session.lock().await.clone() {
            session.service.revoke_snapshot_publisher().await;
        }
    }

    async fn open_content_stream(&self, request: protocol::Request) -> protocol::Response {
        let protocol::Request::OpenContentStream { ref authority, .. } = request else {
            return invalid("content stream requires OpenContentStream");
        };
        let session = self.session.lock().await.clone();
        match session {
            Some(session) if session.authority == *authority => {
                session.service.open_content_stream(request).await
            }
            Some(_) => rejected("content stream authority does not match"),
            None => invalid("OpenEventStream is required before OpenContentStream"),
        }
    }

    async fn content_request(
        &self,
        request: protocol::Request,
    ) -> Result<super::SeaContentStream, protocol::Response> {
        let session = self.session.lock().await.clone();
        match session {
            Some(session) => session.service.content_request(request).await,
            None => Err(invalid(
                "OpenEventStream is required before content operations",
            )),
        }
    }
}

#[async_trait]
impl SeaConnectionService for HostedSession {
    async fn bind_session(
        self: Arc<Self>,
        _authority: &[u8],
    ) -> Result<Arc<dyn SeaConnectionService>, protocol::Response> {
        Err(invalid("session binding cannot admit connection streams"))
    }

    async fn connection_closed(&self, _allow_reconnect_grace: bool) {
        let _ = self.author_request(protocol::Request::Close).await;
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
        self.service.event_stream(resume_after, hint).await
    }

    async fn author_request(&self, request: protocol::Request) -> protocol::Response {
        let close = matches!(request, protocol::Request::Close);
        #[cfg(test)]
        let opening = matches!(request, protocol::Request::OpenAuthorStream { .. });
        #[cfg(test)]
        if opening {
            self.trace.record("author stream: request received");
        }
        let response = self.service.author_request(request).await;
        #[cfg(test)]
        if opening {
            self.trace.record("author stream: response ready");
        }
        if (close || matches!(response, protocol::Response::Error { .. }))
            && let Some(current) = self.current.upgrade()
        {
            let mut current = current.lock().await;
            if current
                .as_ref()
                .is_some_and(|session| Arc::ptr_eq(&session.service, &self.service))
            {
                *current = None;
            }
        }
        response
    }

    async fn snapshot_stream(
        &self,
        request: protocol::Request,
    ) -> Result<SeaResponseStream, protocol::Response> {
        self.service.snapshot_stream(request).await
    }

    async fn snapshot_request(&self, request: protocol::Request) -> protocol::Response {
        self.service.snapshot_request(request).await
    }

    async fn revoke_snapshot_publisher(&self) {
        self.service.revoke_snapshot_publisher().await;
    }

    async fn open_content_stream(&self, request: protocol::Request) -> protocol::Response {
        self.service.open_content_stream(request).await
    }

    async fn upload_blob(
        &self,
        body: sea_core::BlobBody,
    ) -> Result<super::SeaContentStream, protocol::Response> {
        self.service.upload_blob(body).await
    }

    async fn content_request(
        &self,
        request: protocol::Request,
    ) -> Result<super::SeaContentStream, protocol::Response> {
        self.service.content_request(request).await
    }
}

fn new_authority() -> Vec<u8> {
    let mut authority = vec![0_u8; 32];
    OsRng.fill_bytes(&mut authority);
    authority
}

fn rejected(message: &str) -> protocol::Response {
    protocol::Response::Error {
        kind: protocol::ErrorKind::Rejected,
        message: message.to_owned(),
    }
}

fn unsupported_version(version: u16) -> protocol::Response {
    rejected(&format!("unsupported protocol version {version}"))
}

#[cfg(test)]
mod tests {
    use std::{net::SocketAddr, sync::Arc, time::Duration};

    use bytes::Bytes;
    use futures_util::StreamExt as _;
    use sea_core::{
        BlobTreeId, BlobTreeIdKind, BlobTreeNode, Event, EventPosition, SessionSnapshot,
        archive::{EventSubmission, SnapshotParticipation},
        session::{SeaArchive, SeaAuthorSession, SeaSnapshotCoordinator},
        storage::LoadStart,
    };
    use sea_webtransport::{
        NativeSeaClient, NativeSessionOpen, TransportConfig as ClientTransportConfig, protocol,
    };
    use tokio::time::timeout;
    use wtransport::{
        ClientConfig, Connection, Endpoint, Identity, endpoint::endpoint_side::Client,
    };

    use super::SeaProtocolHost;
    use crate::{
        DocumentHost, LivenessPolicy, SeaConnectionService, SeaServiceHost, SessionSetup,
        ShutdownDisposition, ShutdownMode, StorageSetup, TransportConfig, WebTransportServer,
    };

    /// Builds a direct cached host for the network backend matrix.
    fn test_host(root: &std::path::Path, mode: &str) -> SeaProtocolHost {
        let sessions = SessionSetup::default();
        match mode {
            "memory" => {
                DocumentHost::new(StorageSetup::memory(), sessions).map(SeaProtocolHost::new)
            }
            "buffered-file" => {
                DocumentHost::new(StorageSetup::buffered(root.join("documents")), sessions)
                    .map(SeaProtocolHost::new)
            }
            "durable-file" => {
                DocumentHost::new(StorageSetup::durable(root.join("documents")), sessions)
                    .map(SeaProtocolHost::new)
            }
            _ => panic!("unknown test backend"),
        }
        .unwrap()
    }

    /// Creates an independent path-free memory host.
    fn memory_host() -> SeaProtocolHost {
        SeaProtocolHost::new(
            DocumentHost::new(StorageSetup::memory(), SessionSetup::default()).unwrap(),
        )
    }

    #[tokio::test]
    async fn signal_admission_requires_existing_document_and_one_registration_per_connection() {
        use sea_core::signals::SeaSignals as _;

        let host = memory_host();
        let connection = host.connect(LivenessPolicy::default());
        let mut opening = protocol::signals::OpenSignals {
            version: protocol::PROTOCOL_VERSION,
            document: b"missing".to_vec(),
            member: protocol::signals::Member {
                id: b"member".to_vec(),
                metadata: Vec::new(),
            },
            datagrams: false,
        };
        assert!(matches!(
            connection.open_signals(opening.clone()).await,
            Err(protocol::Response::Error {
                kind: protocol::ErrorKind::Rejected,
                ..
            })
        ));
        let (document, _, session) = host
            .open_session(Vec::new(), protocol::ArchiveIntent::Create, None)
            .await
            .unwrap();
        opening.document = document.as_bytes().to_vec();
        opening.version = 14;
        assert!(matches!(
            connection.open_signals(opening.clone()).await,
            Err(protocol::Response::Error {
                kind: protocol::ErrorKind::Rejected,
                ..
            })
        ));
        opening.version = protocol::PROTOCOL_VERSION;
        let signals = connection.open_signals(opening.clone()).await.unwrap();
        signals.close_signals().await.unwrap();
        assert!(matches!(
            connection.open_signals(opening.clone()).await,
            Err(protocol::Response::Error {
                kind: protocol::ErrorKind::Rejected,
                ..
            })
        ));
        let fresh = host.connect(LivenessPolicy::default());
        fresh.open_signals(opening).await.unwrap();
        fresh.connection_closed(false).await;
        connection.connection_closed(false).await;
        session.connection_closed(false).await;
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn signals_cross_native_connections_without_archive_events() {
        use sea_core::signals::{
            SeaSignals, SignalDelivery, SignalEvent, SignalMember, SignalSubmission,
        };
        let identity = Identity::self_signed(["localhost", "127.0.0.1"]).unwrap();
        let hash = identity.certificate_chain().as_slice()[0].hash();
        let server = WebTransportServer::bind(
            "127.0.0.1:0".parse().unwrap(),
            identity,
            Arc::new(memory_host()),
            TransportConfig::default(),
        )
        .unwrap();
        let address = server.local_addr().unwrap();
        let shutdown = server.shutdown_handle();
        let exercise = async {
            let first = NativeSeaClient::connect(
                format!("https://{address}/sea"),
                hash.clone(),
                ClientTransportConfig::default(),
                NativeSessionOpen {
                    archive: Bytes::new(),
                    intent: protocol::ArchiveIntent::Create,
                    reference: None,
                    hint: sea_core::BlobTreeHint::default(),
                },
            )
            .await
            .unwrap();
            let second = NativeSeaClient::connect(
                format!("https://{address}/sea"),
                hash,
                ClientTransportConfig::default(),
                NativeSessionOpen {
                    archive: first.document().as_bytes().clone(),
                    intent: protocol::ArchiveIntent::Open,
                    reference: None,
                    hint: sea_core::BlobTreeHint::default(),
                },
            )
            .await
            .unwrap();
            let sender = first
                .open_signals(SignalMember {
                    id: Bytes::from_static(b"first"),
                    metadata: Bytes::new(),
                })
                .await
                .unwrap();
            assert!(
                matches!(sender.next_signal().await.unwrap(), Some(SignalEvent::Members(members)) if members.len() == 1)
            );
            let receiver = second
                .open_signals(SignalMember {
                    id: Bytes::from_static(b"second"),
                    metadata: Bytes::new(),
                })
                .await
                .unwrap();
            assert!(
                matches!(receiver.next_signal().await.unwrap(), Some(SignalEvent::Members(members)) if members.len() == 2)
            );
            assert!(matches!(
                sender.next_signal().await.unwrap(),
                Some(SignalEvent::Joined(_))
            ));
            sender
                .send_signal(SignalSubmission {
                    target: None,
                    payload: Bytes::from_static(b"broadcast"),
                    delivery: SignalDelivery::Reliable,
                })
                .await
                .unwrap();
            assert_eq!(
                sender.next_signal().await.unwrap(),
                receiver.next_signal().await.unwrap()
            );
            sender
                .send_signal(SignalSubmission {
                    target: Some(Bytes::from_static(b"second")),
                    payload: Bytes::from_static(b"target"),
                    delivery: SignalDelivery::Reliable,
                })
                .await
                .unwrap();
            assert!(
                matches!(receiver.next_signal().await.unwrap(), Some(SignalEvent::Message(message)) if message.submission.payload == "target")
            );
            for size in [32, 4096] {
                let payload = Bytes::from(vec![7; size]);
                sender
                    .send_signal(SignalSubmission {
                        target: Some(Bytes::from_static(b"second")),
                        payload: payload.clone(),
                        delivery: SignalDelivery::BestEffort,
                    })
                    .await
                    .unwrap();
                assert!(
                    matches!(receiver.next_signal().await.unwrap(), Some(SignalEvent::Message(message)) if message.submission.payload == payload && message.submission.delivery == SignalDelivery::BestEffort)
                );
            }
            let mut history = first
                .load(LoadStart::LatestSnapshot, sea_core::BlobTreeHint::default())
                .await
                .unwrap()
                .events;
            assert!(
                matches!(history.next().await.unwrap().unwrap(), sea_core::MonitoredStreamItem::Progress(progress) if progress.previous.is_none() && progress.latest_known.is_none())
            );
            receiver.close_signals().await.unwrap();
            assert_eq!(
                sender.next_signal().await.unwrap(),
                Some(SignalEvent::Left(Bytes::from_static(b"second")))
            );
            first.close().await.unwrap();
            second.close().await.unwrap();
            shutdown.shutdown(ShutdownMode::Immediate).unwrap();
        };
        let (outcome, ()) = tokio::join!(server.serve_until_shutdown(), async {
            timeout(Duration::from_secs(15), exercise).await.unwrap();
        });
        outcome.unwrap();
    }

    #[tokio::test]
    async fn archive_create_and_open_intent_is_explicit() {
        for mode in ["memory", "buffered-file", "durable-file"] {
            let root = std::env::temp_dir().join(format!(
                "sea-webtransport-archive-intent-{}-{}",
                std::process::id(),
                mode
            ));
            let _ = std::fs::remove_dir_all(&root);
            let host = test_host(&root, mode);
            assert!(
                host.open_session(vec![0; 8], protocol::ArchiveIntent::Open, None)
                    .await
                    .is_err()
            );
            for version in [14, protocol::PROTOCOL_VERSION + 1] {
                assert!(matches!(
                    host.connect(LivenessPolicy::default())
                        .open_event_stream(protocol::Request::OpenEventStream {
                            version,
                            archive: Vec::new(),
                            intent: protocol::ArchiveIntent::Create,
                            resume_after: None,
                            hint: protocol::LoadingHint::default(),
                        })
                        .await,
                    Err(protocol::Response::Error {
                        kind: protocol::ErrorKind::Rejected,
                        ..
                    })
                ));
            }
            let (document, created_id, created) = host
                .open_session(Vec::new(), protocol::ArchiveIntent::Create, None)
                .await
                .unwrap();
            assert!(!document.as_bytes().is_empty());
            assert!(
                host.open_session(
                    document.as_bytes().to_vec(),
                    protocol::ArchiveIntent::Create,
                    None
                )
                .await
                .is_err()
            );
            let (opened_id, opened_session_id, opened) = host
                .open_session(
                    document.as_bytes().to_vec(),
                    protocol::ArchiveIntent::Open,
                    None,
                )
                .await
                .unwrap();
            assert_eq!(document, opened_id);
            assert!(opened_session_id > created_id);
            created.connection_closed(false).await;
            opened.connection_closed(false).await;
            drop((created, opened));

            if mode != "memory" {
                drop(host);
                let recovered = test_host(&root, mode);
                assert!(
                    recovered
                        .open_session(
                            document.as_bytes().to_vec(),
                            protocol::ArchiveIntent::Open,
                            None
                        )
                        .await
                        .is_ok()
                );
            }
            let _ = std::fs::remove_dir_all(root);
        }
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn event_stream_returns_distinct_authority_before_recovery() {
        let host = memory_host();
        let first_connection = host.connect(LivenessPolicy::default());
        let mut first_stream = first_connection
            .open_event_stream(protocol::Request::OpenEventStream {
                version: protocol::PROTOCOL_VERSION,
                archive: Vec::new(),
                intent: protocol::ArchiveIntent::Create,
                resume_after: None,
                hint: protocol::LoadingHint::default(),
            })
            .await
            .expect("first event stream");
        let protocol::Response::EventStreamOpened {
            session: _,
            authority: first_authority,
            document,
            ..
        } = first_stream.next().await.expect("opening authority")
        else {
            panic!("event stream must return its authority first");
        };
        assert_eq!(first_authority.len(), 32);
        assert!(matches!(
            first_connection
                .author_request(protocol::Request::OpenAuthorStream {
                    authority: vec![0; 32],
                })
                .await,
            protocol::Response::Error {
                kind: protocol::ErrorKind::Rejected,
                ..
            }
        ));
        assert_eq!(
            first_connection
                .author_request(protocol::Request::OpenAuthorStream {
                    authority: first_authority.clone(),
                })
                .await,
            protocol::Response::Acknowledged
        );
        assert!(matches!(
            first_stream.next().await,
            Some(protocol::Response::StreamProgress {
                previous: None,
                latest_known: None,
                status: protocol::StreamStatus::AwaitingNewItems,
            })
        ));

        let second = host.connect(LivenessPolicy::default());
        let mut second_stream = second
            .open_event_stream(protocol::Request::OpenEventStream {
                version: protocol::PROTOCOL_VERSION,
                archive: document.clone(),
                intent: protocol::ArchiveIntent::Open,
                resume_after: None,
                hint: protocol::LoadingHint::default(),
            })
            .await
            .expect("second event stream");
        let protocol::Response::EventStreamOpened {
            authority: second_authority,
            ..
        } = second_stream.next().await.expect("second authority")
        else {
            panic!("event stream must return its authority first");
        };
        assert_eq!(second_authority.len(), 32);
        assert_ne!(first_authority, second_authority);

        assert!(
            second
                .snapshot_stream(protocol::Request::OpenSnapshotStream {
                    authority: vec![0; 32],
                    participation: protocol::SnapshotParticipation::SeaSelected,
                })
                .await
                .is_err()
        );
        let mut first_snapshots = first_connection
            .snapshot_stream(protocol::Request::OpenSnapshotStream {
                authority: first_authority,
                participation: protocol::SnapshotParticipation::SeaSelected,
            })
            .await
            .expect("first snapshot stream");
        let protocol::Response::SnapshotCoordination {
            fence: Some(first_fence),
            ..
        } = first_snapshots.next().await.expect("first nomination")
        else {
            panic!("first Sea-selected session must be nominated");
        };
        let mut second_snapshots = second
            .snapshot_stream(protocol::Request::OpenSnapshotStream {
                authority: second_authority,
                participation: protocol::SnapshotParticipation::SeaSelected,
            })
            .await
            .expect("second snapshot stream");
        assert!(matches!(
            second_snapshots.next().await,
            Some(protocol::Response::SnapshotCoordination { fence: None, .. })
        ));
        let crate::SeaContentResponse::Message(protocol::Response::ContentStored {
            id: snapshot_root,
        }) = first_connection
            .content_request(protocol::Request::PutBlob {
                payload: b"state".to_vec(),
            })
            .await
            .unwrap()
            .next()
            .await
            .unwrap()
        else {
            panic!("blob upload");
        };
        let protocol::Response::EventCommitted { position } = first_connection
            .author_request(protocol::Request::Submit {
                reference: None,
                event: protocol::Event {
                    payload: b"initialization".to_vec(),
                    blob_tree: Some(snapshot_root),
                },
            })
            .await
        else {
            panic!("initialization event");
        };
        assert!(matches!(
            second
                .snapshot_request(protocol::Request::PublishSnapshot {
                    fence: Some(first_fence),
                    expected_parent: None,
                    at_event: position,
                    root: snapshot_root,
                })
                .await,
            protocol::Response::Error {
                kind: protocol::ErrorKind::Rejected,
                ..
            }
        ));

        let client_selected = host.connect(LivenessPolicy::default());
        let mut client_events = client_selected
            .open_event_stream(protocol::Request::OpenEventStream {
                version: protocol::PROTOCOL_VERSION,
                archive: document,
                intent: protocol::ArchiveIntent::Open,
                resume_after: None,
                hint: protocol::LoadingHint::default(),
            })
            .await
            .expect("client-selected event stream");
        let protocol::Response::EventStreamOpened {
            authority: client_authority,
            ..
        } = client_events
            .next()
            .await
            .expect("client-selected authority")
        else {
            panic!("client-selected event stream must return authority first");
        };
        let mut client_snapshots = client_selected
            .snapshot_stream(protocol::Request::OpenSnapshotStream {
                authority: client_authority,
                participation: protocol::SnapshotParticipation::ClientSelected,
            })
            .await
            .expect("client-selected snapshot stream");
        assert!(matches!(
            client_snapshots.next().await,
            Some(protocol::Response::SnapshotCoordination { fence: None, .. })
        ));
        assert!(matches!(
            first_snapshots.next().await,
            Some(protocol::Response::SnapshotCoordination { fence: None, .. })
        ));
        assert!(matches!(
            first_connection
                .snapshot_request(protocol::Request::PublishSnapshot {
                    fence: Some(first_fence),
                    expected_parent: None,
                    at_event: position,
                    root: snapshot_root,
                })
                .await,
            protocol::Response::Error {
                kind: protocol::ErrorKind::Rejected,
                ..
            }
        ));
        client_selected.connection_closed(false).await;
        assert!(matches!(
            first_snapshots.next().await,
            Some(protocol::Response::SnapshotCoordination {
                fence: Some(fence),
                ..
            }) if fence > first_fence
        ));

        first_connection.connection_closed(false).await;
        assert!(matches!(
            first_connection
                .author_request(protocol::Request::AnnounceMembership {
                    metadata: Vec::new(),
                })
                .await,
            protocol::Response::Error {
                kind: protocol::ErrorKind::Invalid,
                ..
            }
        ));
        assert!(matches!(
            second_snapshots.next().await,
            Some(protocol::Response::SnapshotCoordination {
                fence: Some(fence),
                ..
            }) if fence > first_fence
        ));
    }

    #[tokio::test]
    async fn concurrent_close_is_idempotent_during_reconnect_grace() {
        let host = memory_host();
        let connection = host.connect(LivenessPolicy {
            reconnect_grace: Duration::from_millis(25),
            ..LivenessPolicy::default()
        });
        let mut events = connection
            .open_event_stream(protocol::Request::OpenEventStream {
                version: protocol::PROTOCOL_VERSION,
                archive: Vec::new(),
                intent: protocol::ArchiveIntent::Create,
                resume_after: None,
                hint: protocol::LoadingHint::default(),
            })
            .await
            .unwrap();
        let protocol::Response::EventStreamOpened {
            session: _,
            authority,
            document,
            ..
        } = events.next().await.expect("event authority")
        else {
            panic!("event stream must return authority");
        };
        assert_eq!(
            connection
                .author_request(protocol::Request::OpenAuthorStream { authority })
                .await,
            protocol::Response::Acknowledged
        );
        assert!(matches!(
            connection
                .author_request(protocol::Request::AnnounceMembership {
                    metadata: b"public member".to_vec(),
                })
                .await,
            protocol::Response::EventCommitted { .. }
        ));
        let observer = host.connect(LivenessPolicy::default());
        let mut peer_events = observer
            .open_event_stream(protocol::Request::OpenEventStream {
                version: protocol::PROTOCOL_VERSION,
                archive: document,
                intent: protocol::ArchiveIntent::Open,
                resume_after: None,
                hint: protocol::LoadingHint::default(),
            })
            .await
            .unwrap();
        assert!(matches!(
            peer_events.next().await,
            Some(protocol::Response::EventStreamOpened { .. })
        ));
        let cleanup = connection.connection_closed(true);
        let explicit = async {
            tokio::task::yield_now().await;
            connection.author_request(protocol::Request::Close).await
        };
        let ((), response) = tokio::join!(cleanup, explicit);
        assert_eq!(response, protocol::Response::Acknowledged);
        connection.connection_closed(false).await;
        let mut membership = Vec::new();
        while membership.len() < 2 {
            if let protocol::Response::LoadEvent(event) = peer_events.next().await.unwrap() {
                membership.push(event.kind);
            }
        }
        assert_eq!(
            membership,
            vec![
                protocol::SessionEventKind::Joined,
                protocol::SessionEventKind::Left
            ]
        );
        observer.connection_closed(false).await;
        assert!(matches!(
            connection
                .author_request(protocol::Request::AnnounceMembership {
                    metadata: Vec::new(),
                })
                .await,
            protocol::Response::Error {
                kind: protocol::ErrorKind::Invalid,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn smaller_peer_can_read_a_document_with_large_blobs() {
        use sea_core::{BlobTreeHint, ClassifiedError, ErrorKind, SeaArchiveExt};

        let identity = Identity::self_signed(["localhost", "127.0.0.1"]).unwrap();
        let hash = identity.certificate_chain().as_slice()[0].hash();
        let server = WebTransportServer::bind(
            "127.0.0.1:0".parse().unwrap(),
            identity,
            Arc::new(memory_host()),
            TransportConfig {
                max_frame_bytes: 1024,
                max_blob_frame_bytes: Some(8192),
                ..TransportConfig::default()
            },
        )
        .unwrap();
        let address = server.local_addr().unwrap();
        let shutdown = server.shutdown_handle();
        let connect = |archive: Bytes, max_blob_frame_bytes| {
            NativeSeaClient::connect(
                format!("https://{address}/sea"),
                hash.clone(),
                ClientTransportConfig {
                    max_frame_bytes: 1024,
                    max_blob_frame_bytes,
                    ..ClientTransportConfig::default()
                },
                NativeSessionOpen {
                    intent: if archive.is_empty() {
                        protocol::ArchiveIntent::Create
                    } else {
                        protocol::ArchiveIntent::Open
                    },
                    archive,
                    reference: None,
                    hint: BlobTreeHint::default(),
                },
            )
        };
        let exercise = async {
            let writer = connect(Bytes::new(), Some(16384)).await.unwrap();
            assert!(writer.put_blob(Bytes::from(vec![1; 8192])).await.is_err());
            let payload = Bytes::from(vec![2; 4096]);
            let leaf = writer.put_blob(payload.clone()).await.unwrap();
            let BlobTreeIdKind::Blob(id) = leaf.kind() else {
                panic!("expected blob")
            };
            assert_eq!(writer.get_blob(id).await.unwrap(), payload);
            let root = writer
                .put_node(BlobTreeNode::new(vec![leaf]))
                .await
                .unwrap();
            let reader = connect(writer.document().as_bytes().clone(), None)
                .await
                .unwrap();
            let mut items = reader.get_blob_trees(
                vec![root],
                BlobTreeHint {
                    blob_child_prefix: 1,
                    max_extra_items: 1,
                },
            );
            assert_eq!(items.next().await.unwrap().unwrap().id(), root);
            assert!(items.next().await.is_none());
            let error = reader
                .get_blob_trees(vec![leaf], BlobTreeHint::default())
                .next()
                .await
                .unwrap()
                .unwrap_err();
            assert_eq!(error.kind(), ErrorKind::Rejected);
            assert!(reader.put_blob(payload).await.is_err());
            assert!(reader.put_blob(Bytes::new()).await.is_ok());
            reader.close().await.unwrap();
            writer.close().await.unwrap();
            shutdown
                .shutdown(ShutdownMode::Drain {
                    timeout: Duration::from_secs(2),
                })
                .unwrap();
        };
        let (result, ()) = tokio::join!(server.serve_until_shutdown(), exercise);
        result.unwrap();
    }

    #[tokio::test]
    async fn native_client_round_trip_in_every_storage_mode() {
        for mode in ["memory", "buffered-file", "durable-file"] {
            native_client_round_trip(mode).await;
        }
    }

    /// The last child of an exactly retrievable node is absent on the first attempt.
    async fn check_maximal_batch(client: &NativeSeaClient) {
        use sea_core::{BlobId, SeaArchiveExt, node_batch::UploadOutcome};

        assert_eq!(client.node_frame_limit(), 4071);
        let leaf = client.put_blob(Bytes::from_static(b"first")).await.unwrap();
        let last = BlobTreeId::from(BlobId::for_bytes(b"last"));
        let mut children = vec![leaf; 125];
        children.push(last);
        let node = BlobTreeNode::new(children);
        assert_eq!(
            client.put_nodes(vec![node.clone()]).await.unwrap(),
            UploadOutcome::Missing(last, Vec::new())
        );
        assert_eq!(
            client.put_blob(Bytes::from_static(b"last")).await.unwrap(),
            last
        );
        assert_eq!(
            client.put_nodes(vec![node.clone()]).await.unwrap(),
            UploadOutcome::Complete
        );
        assert_eq!(client.get_node(node.id()).await.unwrap(), node);
        assert!(
            client
                .put_nodes(vec![BlobTreeNode::new(vec![leaf; 127])])
                .await
                .is_err()
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn bound_stream_operations_and_cleanup_cannot_reach_a_replacement_session() {
        for replace_document in [false, true] {
            let host = memory_host();
            let connection = host.connect(LivenessPolicy::default());
            assert!(matches!(
                connection.clone().bind_session(b"unopened").await,
                Err(protocol::Response::Error {
                    kind: protocol::ErrorKind::Invalid,
                    ..
                })
            ));
            let (authority, document, _events) = open_test_session(&connection, Vec::new()).await;
            let old_author = connection.clone().bind_session(&authority).await.unwrap();
            let old_content = connection.clone().bind_session(&authority).await.unwrap();
            let old_snapshot = connection.clone().bind_session(&authority).await.unwrap();
            assert_eq!(
                old_author
                    .author_request(protocol::Request::OpenAuthorStream {
                        authority: authority.clone(),
                    })
                    .await,
                protocol::Response::Acknowledged
            );
            let old_lease = old_snapshot
                .snapshot_stream(protocol::Request::OpenSnapshotStream {
                    authority: authority.clone(),
                    participation: protocol::SnapshotParticipation::ClientSelected,
                })
                .await
                .unwrap();

            let archive = if replace_document {
                Vec::new()
            } else {
                document
            };
            let (replacement_authority, _, _replacement_events) =
                open_test_session(&connection, archive).await;
            assert_ne!(authority, replacement_authority);
            assert!(matches!(
                connection.clone().bind_session(&authority).await,
                Err(protocol::Response::Error {
                    kind: protocol::ErrorKind::Rejected,
                    ..
                })
            ));
            let replacement = connection
                .clone()
                .bind_session(&replacement_authority)
                .await
                .unwrap();
            let _replacement_lease = replacement
                .snapshot_stream(protocol::Request::OpenSnapshotStream {
                    authority: replacement_authority.clone(),
                    participation: protocol::SnapshotParticipation::ClientSelected,
                })
                .await
                .unwrap();
            let Some(crate::SeaContentResponse::Message(protocol::Response::ContentStored {
                id: root,
            })) = replacement
                .content_request(protocol::Request::PutBlob {
                    payload: b"replacement".to_vec(),
                })
                .await
                .unwrap()
                .next()
                .await
            else {
                panic!("replacement must accept content");
            };
            let protocol::Response::EventCommitted { position } = replacement
                .author_request(protocol::Request::Submit {
                    reference: None,
                    event: protocol::Event {
                        payload: b"replacement".to_vec(),
                        blob_tree: None,
                    },
                })
                .await
            else {
                panic!("replacement must accept submissions");
            };
            assert!(matches!(
                old_author
                    .author_request(protocol::Request::Submit {
                        reference: None,
                        event: protocol::Event {
                            payload: b"stale".to_vec(),
                            blob_tree: None
                        },
                    })
                    .await,
                protocol::Response::Error {
                    kind: protocol::ErrorKind::Rejected,
                    ..
                }
            ));
            assert!(matches!(
                old_content
                    .content_request(protocol::Request::PutBlob {
                        payload: b"stale".to_vec(),
                    })
                    .await,
                Err(protocol::Response::Error {
                    kind: protocol::ErrorKind::Rejected,
                    ..
                })
            ));
            let publication = protocol::Request::PublishSnapshot {
                fence: None,
                expected_parent: None,
                at_event: position,
                root,
            };
            assert!(matches!(
                old_snapshot.snapshot_request(publication.clone()).await,
                protocol::Response::Error {
                    kind: protocol::ErrorKind::Rejected,
                    ..
                }
            ));

            assert_eq!(
                old_author.author_request(protocol::Request::Close).await,
                protocol::Response::Acknowledged
            );
            old_snapshot.revoke_snapshot_publisher().await;
            drop(old_lease);
            assert!(
                connection
                    .clone()
                    .bind_session(&replacement_authority)
                    .await
                    .is_ok(),
                "old cleanup must not revoke the replacement opening token"
            );
            assert!(
                matches!(
                    replacement.snapshot_request(publication).await,
                    protocol::Response::Snapshot(Some(_))
                ),
                "old cleanup must not revoke the replacement registration"
            );
            assert!(
                matches!(
                    replacement
                        .author_request(protocol::Request::Submit {
                            reference: Some(position),
                            event: protocol::Event {
                                payload: b"still open".to_vec(),
                                blob_tree: None
                            },
                        })
                        .await,
                    protocol::Response::EventCommitted { .. }
                ),
                "old author cleanup must not close replacement membership"
            );
            connection.connection_closed(false).await;
        }
    }

    /// Opens or creates a session and retains its event stream independently of its token.
    async fn open_test_session(
        connection: &Arc<dyn SeaConnectionService>,
        archive: Vec<u8>,
    ) -> (Vec<u8>, Vec<u8>, crate::SeaLoadStreams) {
        let intent = if archive.is_empty() {
            protocol::ArchiveIntent::Create
        } else {
            protocol::ArchiveIntent::Open
        };
        let mut events = connection
            .open_event_stream(protocol::Request::OpenEventStream {
                version: protocol::PROTOCOL_VERSION,
                archive,
                intent,
                resume_after: None,
                hint: protocol::LoadingHint::default(),
            })
            .await
            .unwrap();
        let Some(protocol::Response::EventStreamOpened {
            authority,
            document,
            ..
        }) = events.next().await
        else {
            panic!("opening must return session authority");
        };
        (authority, document, events)
    }

    #[tokio::test(start_paused = true)]
    async fn connection_loss_releases_signals_and_nomination_before_author_grace() {
        let host = memory_host();
        let grace = Duration::from_secs(30);
        let first = host.connect(LivenessPolicy {
            reconnect_grace: grace,
            ..LivenessPolicy::default()
        });
        let second = host.connect(LivenessPolicy::default());
        let (authority, document, _events) = open_test_session(&first, Vec::new()).await;
        let (other, _, _peer_events) = open_test_session(&second, document.clone()).await;
        let opening = protocol::signals::OpenSignals {
            version: protocol::PROTOCOL_VERSION,
            document,
            member: protocol::signals::Member {
                id: b"member".to_vec(),
                metadata: Vec::new(),
            },
            datagrams: false,
        };
        let _signals = first.open_signals(opening.clone()).await.unwrap();
        let register = |authority| protocol::Request::OpenSnapshotStream {
            authority,
            participation: protocol::SnapshotParticipation::SeaSelected,
        };
        let mut incumbent = first.snapshot_stream(register(authority)).await.unwrap();
        let mut successor = second.snapshot_stream(register(other)).await.unwrap();
        assert!(matches!(
            incumbent.next().await,
            Some(protocol::Response::SnapshotCoordination { fence: Some(_), .. })
        ));
        assert!(matches!(
            successor.next().await,
            Some(protocol::Response::SnapshotCoordination { fence: None, .. })
        ));
        let started = tokio::time::Instant::now();
        let mut closing = first.connection_closed(true);
        tokio::select! {
            () = &mut closing => panic!("author cleanup finished before election"),
            update = successor.next() => assert!(matches!(
                update,
                Some(protocol::Response::SnapshotCoordination { fence: Some(_), .. })
            )),
        }
        second.open_signals(opening).await.unwrap();
        assert!(started.elapsed() < grace);
        closing.await;
        assert!(started.elapsed() >= grace);
        second.connection_closed(false).await;
    }

    #[tokio::test(start_paused = true)]
    async fn closing_bound_authority_revokes_its_token_without_reconnect_grace() {
        for request in [
            protocol::Request::Close,
            protocol::Request::Read {
                after: None,
                stop_after: None,
            },
        ] {
            let host = memory_host();
            let connection = host.connect(LivenessPolicy::default());
            let (authority, _, _events) = open_test_session(&connection, Vec::new()).await;
            let bound = connection.clone().bind_session(&authority).await.unwrap();
            let response = bound.author_request(request.clone()).await;
            if matches!(request, protocol::Request::Close) {
                assert_eq!(response, protocol::Response::Acknowledged);
            } else {
                assert!(matches!(response, protocol::Response::Error { .. }));
            }
            assert!(
                matches!(
                    connection.clone().bind_session(&authority).await,
                    Err(protocol::Response::Error {
                        kind: protocol::ErrorKind::Invalid,
                        ..
                    })
                ),
                "closed session authority must not admit another stream"
            );
            assert!(
                futures_util::poll!(connection.connection_closed(true)).is_ready(),
                "already-closed membership must not incur reconnect grace"
            );
        }
    }

    #[tokio::test]
    async fn replaced_event_authority_cannot_be_used_by_an_old_author_stream() {
        let identity = Identity::self_signed(["localhost", "127.0.0.1"]).unwrap();
        let hash = identity.certificate_chain().as_slice()[0].hash();
        let server = WebTransportServer::bind(
            "127.0.0.1:0".parse().unwrap(),
            identity,
            Arc::new(memory_host()),
            TransportConfig::default(),
        )
        .unwrap();
        let address = server.local_addr().unwrap();
        let shutdown = server.shutdown_handle();
        let serving = tokio::spawn(server.serve_until_shutdown());
        let (_endpoint, connection) = raw_connection(address, hash).await;
        let (authority, document, old_session, _events) =
            open_raw_event_stream_with_intent(&connection, b"", protocol::ArchiveIntent::Create)
                .await;
        let (mut author, mut receipts) = connection.open_bi().await.unwrap().await.unwrap();
        let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        send_raw_request(
            &mut author,
            protocol::Request::OpenAuthorStream { authority },
        )
        .await;
        assert_eq!(
            read_raw_response(&mut receipts, &mut decoder, protocol::StreamRole::Author).await,
            protocol::Response::Acknowledged
        );
        let (_, replacement, _replacement_events) =
            open_raw_event_stream(&connection, &document).await;
        assert_ne!(old_session, replacement);
        send_raw_request(
            &mut author,
            protocol::Request::Submit {
                reference: None,
                event: protocol::Event {
                    payload: b"old-stream".to_vec(),
                    blob_tree: None,
                },
            },
        )
        .await;
        let response =
            read_raw_response(&mut receipts, &mut decoder, protocol::StreamRole::Author).await;
        connection.close(0_u32.into(), b"reproduction complete");
        shutdown.shutdown(ShutdownMode::Immediate).unwrap();
        serving.await.unwrap().unwrap();
        assert!(
            matches!(
                response,
                protocol::Response::Error {
                    kind: protocol::ErrorKind::Rejected,
                    ..
                }
            ),
            "old session {old_session} author stream committed under replacement {replacement}: {response:?}"
        );
    }

    #[tokio::test]
    async fn immediate_shutdown_releases_session_without_reconnect_grace() {
        let identity = Identity::self_signed(["localhost", "127.0.0.1"]).unwrap();
        let certificate_hash = identity.certificate_chain().as_slice()[0].hash();
        let server = WebTransportServer::bind(
            "127.0.0.1:0".parse::<SocketAddr>().unwrap(),
            identity,
            Arc::new(memory_host()),
            TransportConfig {
                liveness: LivenessPolicy {
                    reconnect_grace: Duration::from_secs(30),
                    ..LivenessPolicy::default()
                },
                ..TransportConfig::default()
            },
        )
        .unwrap();
        let address = server.local_addr().unwrap();
        let shutdown = server.shutdown_handle();
        let measurements = server.measurement_handle();
        let serving = server.serve_until_shutdown();
        let exercise = async {
            let client = NativeSeaClient::connect(
                format!("https://{address}/sea"),
                certificate_hash,
                ClientTransportConfig::default(),
                NativeSessionOpen {
                    archive: Bytes::new(),
                    intent: protocol::ArchiveIntent::Create,
                    reference: None,
                    hint: sea_core::BlobTreeHint::default(),
                },
            )
            .await
            .unwrap();
            shutdown.shutdown(ShutdownMode::Immediate).unwrap();
            client
        };
        let (outcome, client) = tokio::join!(serving, exercise);
        drop(client);
        let outcome = outcome.unwrap();
        assert_eq!(outcome.disposition, ShutdownDisposition::Cancelled);
        assert_eq!(outcome.owned_connections, 1);
        assert_eq!(outcome.cancelled_connections, 1);
        assert_eq!(measurements.snapshot().connection_cleanups, 1);
    }

    #[allow(clippy::too_many_lines)]
    async fn native_client_round_trip(mode: &str) {
        let root = std::env::temp_dir().join(format!(
            "sea-webtransport-server-test-{}-{}",
            std::process::id(),
            mode
        ));
        let _ = std::fs::remove_dir_all(&root);
        let identity = Identity::self_signed(["localhost", "127.0.0.1"]).unwrap();
        let certificate_hash = identity.certificate_chain().as_slice()[0].hash();
        let host = test_host(&root, mode);
        let trace = host.inner.trace.clone();
        let server = WebTransportServer::bind(
            "127.0.0.1:0".parse::<SocketAddr>().unwrap(),
            identity,
            Arc::new(host),
            TransportConfig {
                max_frame_bytes: 4071,
                max_blob_frame_bytes: Some(8 * 1024 * 1024),
                ..TransportConfig::default()
            },
        )
        .unwrap();
        let address = server.local_addr().unwrap();
        let shutdown = server.shutdown_handle();
        let measurements = server.measurement_handle();
        let serving = server.serve_until_shutdown();
        let exercise = async {
            let started = std::time::Instant::now();
            trace.record("client: connect started");
            let client = NativeSeaClient::connect(
                format!("https://{address}/sea"),
                certificate_hash,
                ClientTransportConfig {
                    max_blob_frame_bytes: Some(8 * 1024 * 1024),
                    ..ClientTransportConfig::default()
                },
                NativeSessionOpen {
                    archive: Bytes::new(),
                    intent: protocol::ArchiveIntent::Create,
                    reference: None,
                    hint: sea_core::BlobTreeHint::default(),
                },
            )
            .await
            .unwrap_or_else(|error| {
                panic!(
                    "{} connection failed after {:?}: {error:?}; root: {}; server: {:?}; opening: {:?}",
                    mode,
                    started.elapsed(),
                    root.display(),
                    measurements.snapshot(),
                    trace.snapshot(),
                )
            });
            trace.record("client: connected");
            check_maximal_batch(&client).await;
            {
                use sea_core::{BlobId, SeaArchiveExt as _};
                // Exceed the whole-value preparation budget only on the streaming backend.
                let size = if mode == "durable-file" {
                    6 * 1024 * 1024
                } else {
                    300 * 1024
                };
                let bytes = Bytes::from(vec![23; size]);
                let id = BlobId::for_bytes(&bytes);
                assert_eq!(
                    client.put_blob(bytes.clone()).await.unwrap(),
                    BlobTreeId::from(id)
                );
                assert_eq!(client.get_blob(id).await.unwrap(), bytes);
            }
            let stages = trace.snapshot();
            for stage in [
                "backend: worker queued",
                "backend: worker started",
                "backend: storage initialized",
                "create: worker queued",
                "create: worker started",
                "create: storage view created",
                "create: sequencer recovered",
                "membership: opened",
                "event stream: response ready",
                "author stream: request received",
                "author stream: response ready",
                "client: connected",
            ] {
                assert!(
                    stages.iter().any(|(_, observed)| *observed == stage),
                    "missing opening diagnostic {stage}: {stages:?}"
                );
            }
            let mut events = client
                .load(LoadStart::LatestSnapshot, sea_core::BlobTreeHint::default())
                .await
                .unwrap()
                .events;
            loop {
                let sea_core::MonitoredStreamItem::Progress(progress) =
                    events.next().await.unwrap().unwrap()
                else {
                    panic!("empty document must not deliver events");
                };
                assert!(progress.previous.is_none() && progress.latest_known.is_none());
                if progress.status == sea_core::MonitoredStreamStatus::AwaitingNewItems {
                    break;
                }
            }
            let receipt = client
                .submit(EventSubmission {
                    reference: None,
                    event: Event {
                        payload: Bytes::from_static(b"native-payload"),
                        blob_tree: None,
                    },
                })
                .await
                .unwrap();
            loop {
                if let sea_core::MonitoredStreamItem::Item(event) =
                    events.next().await.unwrap().unwrap()
                {
                    assert_eq!(event.committed.position, receipt);
                    break;
                }
            }
            let old_registration = client
                .coordinate_snapshots(SnapshotParticipation::SeaSelected)
                .await
                .unwrap();
            let mut coordination = client
                .coordinate_snapshots(SnapshotParticipation::SeaSelected)
                .await
                .unwrap();
            drop(old_registration);
            let selected = coordination.next().await.unwrap().unwrap();
            let root = client
                .put_blob(Bytes::from_static(b"snapshot-state"))
                .await
                .unwrap();
            let publish = client.publish_snapshot(
                None,
                selected.fence,
                SessionSnapshot {
                    root,
                    at_event: receipt,
                },
            );
            let observed = async {
                while coordination.next().await.unwrap().unwrap().latest != Some(receipt) {}
            };
            let (published, ()) = timeout(Duration::from_secs(2), async {
                tokio::join!(publish, observed)
            })
            .await
            .expect("publication must not deadlock behind coordination reads");
            assert_eq!(published.unwrap().at_event, receipt);
            drop(coordination);
            client.close().await.unwrap();
            shutdown
                .shutdown(ShutdownMode::Drain {
                    timeout: Duration::from_secs(2),
                })
                .unwrap();
        };
        let (result, ()) = tokio::join!(serving, exercise);
        result.unwrap();
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn server_survives_malformed_and_abandoned_response_streams() {
        let identity = Identity::self_signed(["localhost", "127.0.0.1"]).unwrap();
        let certificate_hash = identity.certificate_chain().as_slice()[0].hash();
        let server = WebTransportServer::bind(
            "127.0.0.1:0".parse::<SocketAddr>().unwrap(),
            identity,
            Arc::new(memory_host()),
            TransportConfig {
                operation_timeout: Duration::from_millis(50),
                ..TransportConfig::default()
            },
        )
        .unwrap();
        let address = server.local_addr().unwrap();
        let shutdown = server.shutdown_handle();
        let serving = server.serve_until_shutdown();
        let exercise = async {
            // Framing failures terminate the offending connection, not the server.
            send_malformed_stream(address, certificate_hash.clone()).await;
            timeout_in_flight_frame(address, certificate_hash.clone()).await;

            malformed_snapshot_stream_releases_publisher(address, certificate_hash.clone()).await;

            // A fresh client proves the server remains usable after both framing failures.
            let client = NativeSeaClient::connect(
                format!("https://{address}/sea"),
                certificate_hash.clone(),
                ClientTransportConfig::default(),
                NativeSessionOpen {
                    archive: Bytes::new(),
                    intent: protocol::ArchiveIntent::Create,
                    reference: None,
                    hint: sea_core::BlobTreeHint::default(),
                },
            )
            .await
            .unwrap();

            // Once committed, submissions and snapshots remain resolvable even when the
            // requester abandons its response stream before reading the acknowledgement.
            unknown_kind_rejects_suffix(address, certificate_hash.clone(), &client).await;
            let receipt =
                abandon_submission_and_resolve(address, certificate_hash.clone(), &client).await;
            abandon_snapshot_and_resolve(address, certificate_hash, &client, receipt).await;
            shutdown
                .shutdown(ShutdownMode::Drain {
                    timeout: Duration::from_secs(2),
                })
                .unwrap();
        };
        let (result, ()) = tokio::join!(serving, exercise);
        result.unwrap();
    }

    async fn malformed_snapshot_stream_releases_publisher(
        address: SocketAddr,
        certificate_hash: wtransport::tls::Sha256Digest,
    ) {
        let (_endpoint, connection) = raw_connection(address, certificate_hash.clone()).await;
        let (authority, document, _, _events) =
            open_raw_event_stream_with_intent(&connection, b"", protocol::ArchiveIntent::Create)
                .await;
        let (mut send, mut receive) = connection.open_bi().await.unwrap().await.unwrap();
        let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        send_raw_request(
            &mut send,
            protocol::Request::OpenSnapshotStream {
                authority,
                participation: protocol::SnapshotParticipation::SeaSelected,
            },
        )
        .await;
        assert_eq!(
            read_raw_response(&mut receive, &mut decoder, protocol::StreamRole::Snapshot).await,
            protocol::Response::Acknowledged
        );
        assert!(matches!(
            read_raw_response(&mut receive, &mut decoder, protocol::StreamRole::Snapshot).await,
            protocol::Response::SnapshotCoordination { fence: Some(_), .. }
        ));

        send_raw_request(
            &mut send,
            protocol::Request::AnnounceMembership {
                metadata: Vec::new(),
            },
        )
        .await;
        timeout(Duration::from_secs(2), send.stopped())
            .await
            .expect("malformed snapshot stream should be stopped");

        let (_observer_endpoint, observer_connection) =
            raw_connection(address, certificate_hash).await;
        let (observer_authority, _, _observer_events) =
            open_raw_event_stream(&observer_connection, &document).await;
        let (mut observer_send, mut observer_receive) =
            observer_connection.open_bi().await.unwrap().await.unwrap();
        let mut observer_decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        send_raw_request(
            &mut observer_send,
            protocol::Request::OpenSnapshotStream {
                authority: observer_authority,
                participation: protocol::SnapshotParticipation::SeaSelected,
            },
        )
        .await;
        assert_eq!(
            read_raw_response(
                &mut observer_receive,
                &mut observer_decoder,
                protocol::StreamRole::Snapshot
            )
            .await,
            protocol::Response::Acknowledged
        );
        assert!(matches!(
            read_raw_response(
                &mut observer_receive,
                &mut observer_decoder,
                protocol::StreamRole::Snapshot
            )
            .await,
            protocol::Response::SnapshotCoordination { fence: Some(_), .. }
        ));
        connection.close(0_u32.into(), b"fault injected");
        observer_connection.close(0_u32.into(), b"test complete");
    }

    async fn send_malformed_stream(
        address: SocketAddr,
        certificate_hash: wtransport::tls::Sha256Digest,
    ) {
        let (_endpoint, connection) = raw_connection(address, certificate_hash).await;
        let (mut send, mut receive) = connection.open_bi().await.unwrap().await.unwrap();
        send.write_all(b"bad!").await.unwrap();

        let _ = send.finish().await;
        let mut response = [0_u8; 1];
        let result = timeout(Duration::from_secs(2), receive.read(&mut response))
            .await
            .expect("malformed stream response should close");
        assert!(matches!(result, Ok(None) | Err(_)));

        timeout(Duration::from_secs(2), connection.closed())
            .await
            .expect("malformed message must close its owning connection");
        connection.close(0_u32.into(), b"fault injected");
    }

    async fn timeout_in_flight_frame(
        address: SocketAddr,
        certificate_hash: wtransport::tls::Sha256Digest,
    ) {
        let (_endpoint, connection) = raw_connection(address, certificate_hash).await;
        let (mut send, receive) = connection.open_bi().await.unwrap().await.unwrap();
        send.write_all(b"SE").await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        drop(send);
        drop(receive);
        connection.close(0_u32.into(), b"in-flight read cancelled");
    }

    async fn unknown_kind_rejects_suffix(
        address: SocketAddr,
        certificate_hash: wtransport::tls::Sha256Digest,
        client: &NativeSeaClient,
    ) {
        let (_endpoint, connection) = raw_connection(address, certificate_hash).await;
        let (authority, _, _events) =
            open_raw_event_stream(&connection, client.document().as_bytes()).await;
        let (mut send, mut receive) = connection.open_bi().await.unwrap().await.unwrap();
        let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        send_raw_request(&mut send, protocol::Request::OpenAuthorStream { authority }).await;
        assert_eq!(
            read_raw_response(&mut receive, &mut decoder, protocol::StreamRole::Author).await,
            protocol::Response::Acknowledged
        );
        send_raw_request(
            &mut send,
            protocol::Request::AnnounceMembership {
                metadata: Vec::new(),
            },
        )
        .await;
        let joined =
            match read_raw_response(&mut receive, &mut decoder, protocol::StreamRole::Author).await
            {
                protocol::Response::EventCommitted { position } => position,
                response => panic!("expected join receipt, got {response:?}"),
            };
        let request = |payload: &[u8]| protocol::Request::Submit {
            reference: None,
            event: protocol::Event {
                payload: payload.to_vec(),
                blob_tree: None,
            },
        };
        send_raw_request(&mut send, request(b"accepted-prefix")).await;
        assert!(matches!(
            read_raw_response(&mut receive, &mut decoder, protocol::StreamRole::Author).await,
            protocol::Response::EventCommitted { .. }
        ));
        let mut suffix = vec![0];
        suffix.extend(
            protocol::encode_request_frame(
                protocol::StreamRole::Author,
                &request(b"rejected-suffix"),
                protocol::Limits::default(),
            )
            .unwrap(),
        );
        send.write_all(&suffix).await.unwrap();
        timeout(Duration::from_secs(2), connection.closed())
            .await
            .expect("invalid kind closes connection");
        timeout(Duration::from_secs(2), async {
            let mut history = client.read(None, None);
            let mut applications = Vec::new();
            let mut session = None;
            while let Some(item) = history.next().await {
                if let sea_core::MonitoredStreamItem::Item(event) = item.unwrap() {
                    if event.committed.position.get() == joined {
                        session = Some(event.session_id.clone());
                    }
                    if session.as_ref() != Some(&event.session_id) {
                        continue;
                    }
                    if event.kind == sea_core::archive::SessionEventKind::Application {
                        applications.push(event.committed.event.payload);
                    }
                    if event.kind == sea_core::archive::SessionEventKind::Left {
                        assert_eq!(applications, vec![Bytes::from_static(b"accepted-prefix")]);
                        return;
                    }
                }
            }
            panic!("missing terminal departure");
        })
        .await
        .expect("accepted prefix and terminal departure survive connection failure");
    }

    async fn abandon_submission_and_resolve(
        address: SocketAddr,
        certificate_hash: wtransport::tls::Sha256Digest,
        client: &NativeSeaClient,
    ) -> EventPosition {
        let (_endpoint, connection) = raw_connection(address, certificate_hash).await;
        let (authority, session, _events) =
            open_raw_event_stream(&connection, client.document().as_bytes()).await;
        let (mut send, mut receive) = connection.open_bi().await.unwrap().await.unwrap();
        let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        send_raw_request(&mut send, protocol::Request::OpenAuthorStream { authority }).await;
        assert_eq!(
            read_raw_response(&mut receive, &mut decoder, protocol::StreamRole::Author).await,
            protocol::Response::Acknowledged
        );
        send_raw_request(
            &mut send,
            protocol::Request::Submit {
                reference: None,
                event: protocol::Event {
                    payload: b"committed-without-ack".to_vec(),
                    blob_tree: None,
                },
            },
        )
        .await;
        send.finish().await.unwrap();
        drop(receive);
        connection.close(0_u32.into(), b"response abandoned");
        timeout(Duration::from_secs(2), async {
            let mut history = client.read(None, None);
            while let Some(item) = history.next().await {
                if let sea_core::MonitoredStreamItem::Item(event) = item.unwrap()
                    && event.session_id.get() == session
                    && event.kind == sea_core::archive::SessionEventKind::Application
                {
                    assert_eq!(
                        event.committed.event.payload.as_ref(),
                        b"committed-without-ack"
                    );
                    return event.committed.position;
                }
            }
            panic!("history ended before committed submission");
        })
        .await
        .expect("submission should remain resolvable after acknowledgement loss")
    }

    async fn abandon_snapshot_and_resolve(
        address: SocketAddr,
        certificate_hash: wtransport::tls::Sha256Digest,
        client: &NativeSeaClient,
        receipt: EventPosition,
    ) {
        let blob = client
            .put_blob(Bytes::from_static(b"snapshot-content"))
            .await
            .unwrap();
        let root = client
            .put_node(BlobTreeNode::new(vec![blob]))
            .await
            .unwrap();
        client.close().await.unwrap();
        let BlobTreeIdKind::Node(root) = root.kind() else {
            panic!("node");
        };
        abandon_raw_snapshot_publication(
            address,
            certificate_hash.clone(),
            client.document().as_bytes(),
            receipt,
            *root.as_bytes(),
        )
        .await;
        let resolver = NativeSeaClient::connect(
            format!("https://{address}/sea"),
            certificate_hash,
            ClientTransportConfig::default(),
            NativeSessionOpen {
                archive: client.document().as_bytes().clone(),
                intent: protocol::ArchiveIntent::Open,
                reference: None,
                hint: sea_core::BlobTreeHint::default(),
            },
        )
        .await
        .unwrap();
        timeout(Duration::from_secs(2), async {
            loop {
                if resolver
                    .get_snapshot(LoadStart::ReplayAtLeastAllAfter(receipt))
                    .await
                    .unwrap()
                    .is_some()
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("snapshot should remain resolvable after acknowledgement loss");
        resolver.close().await.unwrap();
    }

    async fn abandon_raw_snapshot_publication(
        address: SocketAddr,
        certificate_hash: wtransport::tls::Sha256Digest,
        document: &[u8],
        receipt: EventPosition,
        root: [u8; 32],
    ) {
        let (_endpoint, connection) = raw_connection(address, certificate_hash.clone()).await;
        let (authority, _, _events) = open_raw_event_stream(&connection, document).await;
        let (mut send, mut receive) = connection.open_bi().await.unwrap().await.unwrap();
        let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        send_raw_request(
            &mut send,
            protocol::Request::OpenSnapshotStream {
                authority,
                participation: protocol::SnapshotParticipation::SeaSelected,
            },
        )
        .await;
        assert_eq!(
            read_raw_response(&mut receive, &mut decoder, protocol::StreamRole::Snapshot).await,
            protocol::Response::Acknowledged
        );
        let protocol::Response::SnapshotCoordination {
            fence: Some(fence), ..
        } = read_raw_response(&mut receive, &mut decoder, protocol::StreamRole::Snapshot).await
        else {
            panic!("raw snapshot publisher should be nominated");
        };
        send_raw_request(
            &mut send,
            protocol::Request::PublishSnapshot {
                fence: Some(fence),
                expected_parent: None,
                at_event: receipt.get(),
                root: sea_core::BlobTreeId::from(root),
            },
        )
        .await;
        send.finish().await.unwrap();
        drop(receive);
        connection.close(0_u32.into(), b"response abandoned");
    }

    async fn raw_connection(
        address: SocketAddr,
        certificate_hash: wtransport::tls::Sha256Digest,
    ) -> (Endpoint<Client>, Connection) {
        let endpoint = Endpoint::client(
            ClientConfig::builder()
                .with_bind_default()
                .with_server_certificate_hashes([certificate_hash])
                .build(),
        )
        .unwrap();
        let connection = endpoint
            .connect(format!("https://{address}/sea"))
            .await
            .unwrap();
        (endpoint, connection)
    }

    async fn open_raw_event_stream(
        connection: &Connection,
        archive: &[u8],
    ) -> (Vec<u8>, u64, RawLoadStream) {
        let (authority, _, allocated, events) =
            open_raw_event_stream_with_intent(connection, archive, protocol::ArchiveIntent::Open)
                .await;
        (authority, allocated, events)
    }

    async fn open_raw_event_stream_with_intent(
        connection: &Connection,
        archive: &[u8],
        intent: protocol::ArchiveIntent,
    ) -> (Vec<u8>, Vec<u8>, u64, RawLoadStream) {
        let (mut send, mut receive) = connection.open_bi().await.unwrap().await.unwrap();
        send_raw_request(
            &mut send,
            protocol::Request::OpenEventStream {
                version: protocol::PROTOCOL_VERSION,
                archive: archive.to_vec(),
                intent,
                resume_after: None,
                hint: protocol::LoadingHint::default(),
            },
        )
        .await;
        let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        let protocol::Response::EventStreamOpened {
            session,
            authority,
            document,
            ..
        } = read_raw_response(&mut receive, &mut decoder, protocol::StreamRole::Event).await
        else {
            panic!("raw event stream should return authority");
        };
        (
            authority,
            document,
            session,
            RawLoadStream {
                send,
                receive,
                decoder,
            },
        )
    }

    struct RawLoadStream {
        send: wtransport::SendStream,
        receive: wtransport::RecvStream,
        decoder: protocol::NetworkFrameDecoder,
    }

    impl RawLoadStream {
        async fn response(&mut self) -> protocol::Response {
            let response = read_raw_response(
                &mut self.receive,
                &mut self.decoder,
                protocol::StreamRole::Event,
            )
            .await;
            let content = match &response {
                protocol::Response::BlobTree { .. } => Some(true),
                protocol::Response::LoadSnapshot(_)
                | protocol::Response::LoadEvent(_)
                | protocol::Response::StreamProgress { .. } => Some(false),
                _ => None,
            };
            if let Some(content) = content {
                send_raw_request(
                    &mut self.send,
                    protocol::Request::LoadCredit {
                        content,
                        bytes: protocol::load_response_bytes(&response),
                    },
                )
                .await;
            }
            response
        }
    }

    #[tokio::test]
    async fn raw_load_replenishes_event_window_and_completes_empty_content() {
        let identity = Identity::self_signed(["localhost", "127.0.0.1"]).unwrap();
        let hash = identity.certificate_chain().as_slice()[0].hash();
        let server = WebTransportServer::bind(
            "127.0.0.1:0".parse().unwrap(),
            identity,
            Arc::new(memory_host()),
            TransportConfig::default(),
        )
        .unwrap();
        let address = server.local_addr().unwrap();
        let shutdown = server.shutdown_handle();
        let serving = tokio::spawn(server.serve_until_shutdown());
        let (_endpoint, connection) = raw_connection(address, hash).await;
        timeout(Duration::from_secs(5), async {
            let (authority, _, _, mut load) = open_raw_event_stream_with_intent(
                &connection,
                b"",
                protocol::ArchiveIntent::Create,
            )
            .await;
            let (mut author, mut receipts) = connection.open_bi().await.unwrap().await.unwrap();
            let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
            send_raw_request(
                &mut author,
                protocol::Request::OpenAuthorStream { authority },
            )
            .await;
            assert_eq!(
                read_raw_response(&mut receipts, &mut decoder, protocol::StreamRole::Author).await,
                protocol::Response::Acknowledged
            );
            for value in 0..40 {
                send_raw_request(
                    &mut author,
                    protocol::Request::Submit {
                        reference: None,
                        event: protocol::Event {
                            payload: vec![value],
                            blob_tree: None,
                        },
                    },
                )
                .await;
                assert!(matches!(
                    read_raw_response(&mut receipts, &mut decoder, protocol::StreamRole::Author)
                        .await,
                    protocol::Response::EventCommitted { .. }
                ));
            }
            let mut events = 0;
            let mut content_complete = false;
            while events < 40 || !content_complete {
                match load.response().await {
                    protocol::Response::LoadEvent(event) => {
                        assert_eq!(event.event.payload, vec![events]);
                        events += 1;
                    }
                    protocol::Response::LoadContentComplete => {
                        assert!(!content_complete);
                        content_complete = true;
                    }
                    protocol::Response::StreamProgress { .. } => {}
                    response => panic!("unexpected load response: {response:?}"),
                }
            }
        })
        .await
        .expect("event credits must permit delivery beyond the initial window");
        connection.close(0_u32.into(), b"test complete");
        shutdown.shutdown(ShutdownMode::Immediate).unwrap();
        serving.await.unwrap().unwrap();
    }

    async fn send_raw_request(send: &mut wtransport::SendStream, request: protocol::Request) {
        let role = request.stream_role();
        let bytes =
            protocol::encode_request_frame(role, &request, protocol::Limits::default()).unwrap();
        send.write_all(&bytes).await.unwrap();
    }

    async fn read_raw_response(
        receive: &mut wtransport::RecvStream,
        decoder: &mut protocol::NetworkFrameDecoder,
        role: protocol::StreamRole,
    ) -> protocol::Response {
        let mut buffer = [0_u8; 1024];
        loop {
            if let Some(frame) = decoder.next_frame().unwrap() {
                return protocol::decode_response_network_frame(role, &frame).unwrap();
            }
            let count = receive
                .read(&mut buffer)
                .await
                .unwrap()
                .expect("response frame");
            decoder.push(&buffer[..count]);
        }
    }
}
