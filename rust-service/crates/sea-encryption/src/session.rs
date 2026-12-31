//! Authenticated-encryption adapters for session facets.
//!
//! See the [crate documentation](crate) for envelope, identity, and recovery semantics.

use crate::{
    EncryptionError, EncryptionSession, KeyProvider, NonceSource, PayloadContext, decrypt_payload,
    encrypt_payload,
};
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

impl<Session: SeaArchive, Keys: KeyProvider + Clone + 'static, Nonces: NonceSource>
    EncryptionSession<Session, Keys, Nonces>
{
    /// Decrypts verified stored leaves while retaining encoded identities and nodes.
    fn decrypt_content(
        &self,
        source: BlobTreeStream<Session::Error>,
    ) -> BlobTreeStream<EncryptionError<Session::Error>> {
        let keys = self.keys.clone();
        Box::pin(
            source.map(move |item| match item.map_err(EncryptionError::Store)? {
                BlobTreeItem::Blob { id, bytes } => Ok(BlobTreeItem::Blob {
                    id,
                    bytes: decrypt_payload(&keys, &bytes, PayloadContext::Blob)?,
                }),
                node @ BlobTreeItem::Node { .. } => Ok(node),
            }),
        )
    }

    /// Decrypts application events on poll and leaves membership records unchanged.
    ///
    /// Each stream retains a key-provider clone and forwards delivery progress without reinterpretation,
    /// including when decryption fails.
    fn decrypt_events(
        &self,
        source: ArchiveStream<SessionCommittedEvent, EventPosition, Session::Error>,
    ) -> ArchiveStream<SessionCommittedEvent, EventPosition, EncryptionError<Session::Error>> {
        let keys = self.keys.clone();
        map_monitored_stream(
            source,
            move |mut event| {
                if event.kind == sea_core::archive::SessionEventKind::Application {
                    event.committed.event.payload = decrypt_payload(
                        &keys,
                        &event.committed.event.payload,
                        PayloadContext::Record,
                    )?;
                }
                Ok(event)
            },
            EncryptionError::Store,
        )
    }
}

impl<Session: SeaAuthorSession, Keys: KeyProvider + Clone + 'static, Nonces: NonceSource>
    EncryptionSession<Session, Keys, Nonces>
{
    /// Reserves FIFO admission on first poll and leaves authority terminal unless the operation succeeds.
    ///
    /// Hold the returned guard through preparation and the inner append, then clear the flag only on success.
    /// Leaving the flag set makes cancellation terminal even before the inner session receives a request.
    async fn begin_append(
        &self,
    ) -> Result<tokio::sync::MutexGuard<'_, bool>, EncryptionError<Session::Error>> {
        #[cfg(not(target_arch = "wasm32"))]
        let mut terminal = tokio::task::unconstrained(self.author_terminal.lock()).await;
        #[cfg(target_arch = "wasm32")]
        let mut terminal = self.author_terminal.lock().await;
        if *terminal {
            let _ = self.inner.close().await;
            return Err(EncryptionError::Closed);
        }
        *terminal = true;
        Ok(terminal)
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Session: SeaArchive, Keys: KeyProvider + Clone + 'static, Nonces: NonceSource> SeaArchive
    for EncryptionSession<Session, Keys, Nonces>
{
    fn read(
        &self,
        after: Option<EventPosition>,
        stop: Option<EventPosition>,
    ) -> ArchiveStream<SessionCommittedEvent, EventPosition, Self::Error> {
        self.decrypt_events(self.inner.read(after, stop))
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
            .map_err(EncryptionError::Store)?;
        Ok(SessionLoad {
            snapshot: loaded.snapshot,
            content: self.decrypt_content(loaded.content),
            events: self.decrypt_events(loaded.events),
        })
    }
    async fn get_snapshot(&self, start: LoadStart) -> Result<Option<SessionSnapshot>, Self::Error> {
        self.inner
            .get_snapshot(start)
            .await
            .map_err(EncryptionError::Store)
    }
    async fn put_blob(&self, payload: Bytes) -> Result<BlobTreeId, Self::Error> {
        self.inner
            .put_blob(encrypt_payload(
                &self.keys,
                &self.nonces,
                &payload,
                PayloadContext::Blob,
            )?)
            .await
            .map_err(EncryptionError::Store)
    }
    fn get_blob_trees(
        &self,
        roots: Vec<BlobTreeId>,
        hint: BlobTreeHint,
    ) -> BlobTreeStream<Self::Error> {
        self.decrypt_content(self.inner.get_blob_trees(roots, hint))
    }
    async fn put_node(&self, node: BlobTreeNode) -> Result<BlobTreeId, Self::Error> {
        self.inner
            .put_node(node)
            .await
            .map_err(EncryptionError::Store)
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
            .map_err(EncryptionError::Store)
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Session: SeaAuthorSession, Keys: KeyProvider + Clone + 'static, Nonces: NonceSource>
    SeaAuthorSession for EncryptionSession<Session, Keys, Nonces>
{
    async fn announce_membership(&self, metadata: Bytes) -> Result<EventPosition, Self::Error> {
        let mut terminal = self.begin_append().await?;
        let result = self
            .inner
            .announce_membership(metadata)
            .await
            .map_err(EncryptionError::Store);
        if result.is_ok() {
            *terminal = false;
        }
        result
    }
    async fn submit(&self, submission: EventSubmission) -> Result<EventPosition, Self::Error> {
        let mut terminal = self.begin_append().await?;
        let result = async {
            let payload = encrypt_payload(
                &self.keys,
                &self.nonces,
                &submission.event.payload,
                PayloadContext::Record,
            )?;
            let mut encoded = submission;
            encoded.event.payload = payload;
            self.inner
                .submit(encoded)
                .await
                .map_err(EncryptionError::Store)
        }
        .await;
        if result.is_err() {
            let _ = self.inner.close().await;
        } else {
            *terminal = false;
        }
        result
    }
    async fn close(&self) -> Result<(), Self::Error> {
        *self.author_terminal.lock().await = true;
        self.inner.close().await.map_err(EncryptionError::Store)
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl<Session: SeaSnapshotCoordinator, Keys: KeyProvider + Clone + 'static, Nonces: NonceSource>
    SeaSnapshotCoordinator for EncryptionSession<Session, Keys, Nonces>
{
    async fn coordinate_snapshots(
        &self,
        participation: SnapshotParticipation,
    ) -> Result<SessionStream<SnapshotCoordination, Self::Error>, Self::Error> {
        let source = self
            .inner
            .coordinate_snapshots(participation)
            .await
            .map_err(EncryptionError::Store)?;
        Ok(Box::pin(
            source.map(|item| item.map_err(EncryptionError::Store)),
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
            .map_err(EncryptionError::Store)
    }
    async fn revoke_snapshot_publisher(&self) -> Result<(), Self::Error> {
        self.inner
            .revoke_snapshot_publisher()
            .await
            .map_err(EncryptionError::Store)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{NONCE_LENGTH, NonceUnavailable, tests::TestKeys};
    use futures_util::FutureExt;
    use sea_core::BlobTreeIdKind;
    use sea_core::{BlobId, SeaArchiveExt};
    use sea_core::{
        ClassifiedError, ErrorKind, Event, MonitoredStreamItem, archive::SessionEventKind,
        storage::SeaStorage,
    };
    use sea_memory::MemoryStorage;
    use sea_sequencer::session::LocalSequencer;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    /// Deterministic nonce source that records how many payloads request a nonce.
    #[derive(Clone, Debug)]
    struct CountingNonce {
        /// Shared request count used to detect skipped or repeated encryption.
        calls: Arc<AtomicUsize>,
    }

    impl NonceSource for CountingNonce {
        fn generate_nonce(&self) -> Result<[u8; NONCE_LENGTH], NonceUnavailable> {
            let call = self.calls.fetch_add(1, Ordering::Relaxed);
            Ok([u8::try_from(call + 1).unwrap(); NONCE_LENGTH])
        }
    }

    /// Recovers a fresh in-memory document for each test or conformance mode.
    async fn new_runtime() -> Arc<LocalSequencer<MemoryStorage>> {
        let storage = MemoryStorage::new();
        let (_, view) = storage
            .create_view()
            .await
            .expect("create an isolated in-memory document");
        LocalSequencer::recover(view)
            .await
            .expect("recover the empty in-memory document")
    }

    /// Immediately admits the fixed, small workload in the composed ordering regression.
    struct OrderingPolicy;

    #[async_trait]
    impl sea_core::policy::DocumentPolicy for OrderingPolicy {
        type Error = sea_memory::MemoryStorageError;
        type Permit = ();
        type ReaderPermit = ();

        fn admit_session(&self, _: Option<EventPosition>) -> Result<(), Self::Error> {
            Ok(())
        }

        fn admit_live_reader(&self) -> Result<(), Self::Error> {
            Ok(())
        }

        fn acquire_write(&self, _: sea_core::policy::WriteRequest<'_>) -> Result<(), Self::Error> {
            Ok(())
        }

        async fn wait_write(&self, (): &()) -> Result<(), Self::Error> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn policy_handoff_preserves_encryption_waiter_order() {
        let runtime = new_runtime().await;
        let encrypted =
            EncryptionSession::new(runtime.open_session(None).await.unwrap(), TestKeys::new());
        let wrapped =
            sea_core::policy::PolicySession::new(encrypted.clone(), Arc::new(OrderingPolicy));
        // Model the prior append's still-held encryption gate at its completion boundary.
        let preceding = encrypted.author_terminal.lock().await;
        let submission = |payload| EventSubmission {
            reference: None,
            event: Event {
                payload: Bytes::from_static(payload),
                blob_tree: None,
            },
        };
        let mut first = wrapped.submit(submission(b"first"));
        assert!(first.as_mut().now_or_never().is_none());
        drop(preceding);
        let mut later = wrapped.submit(submission(b"later"));
        assert!(
            later.as_mut().now_or_never().is_none(),
            "a new caller must not steal the released turn"
        );
        let first_position = first.await.unwrap();
        let later_position = later.await.unwrap();
        assert!(first_position < later_position);
        let mut events = encrypted.read(None, Some(later_position));
        assert_eq!(
            next_event(&mut events).await.committed.event.payload,
            b"first"[..]
        );
        assert_eq!(
            next_event(&mut events).await.committed.event.payload,
            b"later"[..]
        );
    }

    #[tokio::test]
    async fn cancelled_gate_waiter_preserves_authority_and_does_not_encrypt() {
        let runtime = new_runtime().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let encrypted = EncryptionSession::with_nonce_source(
            runtime.open_session(None).await.unwrap(),
            TestKeys::new(),
            CountingNonce {
                calls: calls.clone(),
            },
        );
        let clone = encrypted.clone();
        let preceding = encrypted.author_terminal.lock().await;
        let submission = EventSubmission {
            reference: None,
            event: Event {
                payload: Bytes::from_static(b"accepted"),
                blob_tree: None,
            },
        };
        let mut cancelled = encrypted.submit(submission.clone());
        assert!(cancelled.as_mut().now_or_never().is_none());
        let mut successor = clone.submit(submission.clone());
        assert!(successor.as_mut().now_or_never().is_none());
        drop(cancelled);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert!(!*preceding);
        drop(preceding);

        let first = successor
            .now_or_never()
            .expect("cancelled waiter releases its turn")
            .unwrap();
        let second = encrypted.submit(submission).await.unwrap();
        assert!(first < second);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(!*encrypted.author_terminal.lock().await);
    }

    /// Reads one data item while leaving progress assertions to each boundary test.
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

    /// Compares raw and decorated views of the same archive to distinguish encrypted payloads
    /// from public control data and ciphertext-based tree identities.
    #[tokio::test]
    async fn encrypted_payloads_preserve_control_metadata_and_stored_tree_identities() {
        let runtime = new_runtime().await;
        let raw = runtime.open_session(None).await.unwrap();
        let keys = TestKeys::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let wrapped = EncryptionSession::with_nonce_source(
            raw.clone(),
            keys.clone(),
            CountingNonce {
                calls: calls.clone(),
            },
        );
        let payload = Bytes::from_static(b"application payload");
        let blob = wrapped.put_blob(payload.clone()).await.unwrap();
        let BlobTreeIdKind::Blob(id) = blob.kind() else {
            panic!("expected blob")
        };
        let stored = raw.get_blob(id).await.unwrap();
        assert_ne!(stored, payload);
        assert_eq!(BlobId::for_bytes(&stored), id);
        assert_eq!(wrapped.get_blob(id).await.unwrap(), payload);
        assert!(
            decrypt_payload::<sea_memory::MemoryStorageError, _>(
                &keys,
                &stored,
                PayloadContext::Record,
            )
            .is_err()
        );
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
        assert!(matches!(
            content.next().await.unwrap().unwrap(),
            BlobTreeItem::Node { id, node: value }
                if id == node_id && value == node
        ));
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
        assert_eq!(calls.load(Ordering::Relaxed), 2);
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
        assert_eq!(
            decrypt_payload::<sea_memory::MemoryStorageError, _>(
                &keys,
                &application.committed.event.payload,
                PayloadContext::Record,
            )
            .unwrap(),
            payload
        );
        application.committed.event.payload = payload;
        assert_eq!(next_event(&mut decoded).await, application);
        assert_eq!(decoded.progress().previous, Some(position));
    }

    /// Exercises both publisher-selection modes through the wrapper while checking authority
    /// against the raw session, including revocation by stream drop.
    #[tokio::test]
    async fn load_and_coordination_forward_identities_fences_and_registration_lifetime() {
        let runtime = new_runtime().await;
        let raw = runtime.open_session(None).await.unwrap();
        let wrapped = EncryptionSession::new(raw.clone(), TestKeys::new());
        let root = wrapped.put_blob_body(Bytes::new().into()).await.unwrap();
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
            Err(EncryptionError::Store(_))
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
        assert!(matches!(content, BlobTreeItem::Blob { bytes, .. } if bytes.is_empty()));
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
        assert!(body.collect().await.unwrap().is_empty());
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
    async fn body_reads_return_decoded_plaintext_not_inner_ciphertext() {
        let runtime = new_runtime().await;
        let raw = runtime.open_session(None).await.unwrap();
        let wrapped = EncryptionSession::new(raw, TestKeys::new());
        let payload = Bytes::from_static(b"body payload");
        let blob = wrapped.put_blob(payload.clone()).await.unwrap();
        let item = wrapped
            .open_blob_trees(vec![blob], BlobTreeHint::default())
            .next()
            .await
            .unwrap()
            .unwrap();
        let sea_core::BlobTreeBodyItem::Blob { body, .. } = item else {
            panic!("expected blob")
        };
        assert!(matches!(body, sea_core::BlobBody::Bytes(_)));
        assert_eq!(body.collect().await.unwrap(), payload);
    }

    /// Distinguishes decryption failures after delivery from errors reported by the source stream.
    #[tokio::test]
    async fn malformed_stored_envelopes_preserve_error_kind_and_delivery_progress() {
        let runtime = new_runtime().await;
        let raw = runtime.open_session(None).await.unwrap();
        let malformed_blob = raw
            .put_blob(Bytes::from_static(b"not an envelope"))
            .await
            .unwrap();
        let position = raw
            .submit(EventSubmission {
                reference: None,
                event: Event {
                    payload: Bytes::from_static(b"not an envelope"),
                    blob_tree: None,
                },
            })
            .await
            .unwrap();
        let wrapped = EncryptionSession::new(raw, TestKeys::new());
        let BlobTreeIdKind::Blob(id) = malformed_blob.kind() else {
            panic!("expected blob")
        };
        assert_eq!(
            wrapped
                .open_blob_trees(vec![malformed_blob], BlobTreeHint::default())
                .next()
                .await
                .unwrap()
                .err()
                .unwrap()
                .kind(),
            ErrorKind::Corrupt
        );
        assert_eq!(
            wrapped.get_blob(id).await.unwrap_err().kind(),
            ErrorKind::Corrupt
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
        let mut invalid = wrapped.read(None, Some(EventPosition::new(u64::MAX)));
        assert_eq!(
            invalid.next().await.unwrap().unwrap_err().kind(),
            ErrorKind::InvalidPosition
        );
    }

    /// Verifies that a failure before the inner submit still produces an observable departure
    /// and prevents both raw-session and wrapper-clone submissions.
    #[tokio::test]
    async fn failed_key_preparation_closes_inner_author_and_wrapper_clones() {
        let runtime = new_runtime().await;
        let raw = runtime.open_session(None).await.unwrap();
        let observer = runtime.open_session(None).await.unwrap();
        let wrapped = EncryptionSession::new(raw.clone(), TestKeys::empty());
        wrapped.announce_membership(Bytes::new()).await.unwrap();
        let clone = wrapped.clone();
        let submission = EventSubmission {
            reference: None,
            event: Event {
                payload: Bytes::new(),
                blob_tree: None,
            },
        };
        assert!(matches!(
            wrapped.submit(submission.clone()).await,
            Err(EncryptionError::KeyUnavailable { .. })
        ));
        assert!(matches!(
            clone.submit(submission.clone()).await,
            Err(EncryptionError::Closed)
        ));
        assert!(raw.submit(submission).await.is_err());
        let mut history = observer.read(None, Some(EventPosition::new(2)));
        assert_eq!(
            next_event(&mut history).await.kind,
            SessionEventKind::Joined
        );
        assert_eq!(next_event(&mut history).await.kind, SessionEventKind::Left);
    }

    #[tokio::test]
    async fn batch_uses_stored_leaf_identities_even_after_reuploading_the_plaintext() {
        use sea_core::factory::SessionFactory;
        use sea_core::node_batch::UploadOutcome;

        let runtime = new_runtime().await;
        let remote = new_runtime().await;
        let open = |session| {
            sea_compression::CompressionSession::new(EncryptionSession::new(
                session,
                TestKeys::new(),
            ))
        };
        let factory =
            sea_sequencer::factory::LocalSessionFactory::new(runtime).with_node_frame_limit(1024);
        let first = open(factory.open_session(None).await.unwrap().session);
        assert_eq!(first.node_frame_limit(), 1024);
        let second = open(remote.open_session(None).await.unwrap());
        let payload = Bytes::from_static(b"same plaintext");
        let original = first.put_blob(payload.clone()).await.unwrap();
        let replacement = second.put_blob(payload).await.unwrap();
        assert_ne!(original, replacement);
        let node = BlobTreeNode::new(vec![original]);
        assert_eq!(
            first.put_nodes(vec![node.clone()]).await.unwrap(),
            UploadOutcome::Complete
        );
        assert_eq!(
            second.put_nodes(vec![node]).await.unwrap(),
            UploadOutcome::Missing(original, Vec::new())
        );
    }

    /// Applies the shared session contract to encryption alone and to compression before encryption.
    #[tokio::test]
    async fn compression_encryption_conformance() {
        for compress in [false, true] {
            let runtime = new_runtime().await;
            let first =
                EncryptionSession::new(runtime.open_session(None).await.unwrap(), TestKeys::new());
            let second =
                EncryptionSession::new(runtime.open_session(None).await.unwrap(), TestKeys::new());
            if compress {
                sea_conformance::run_session_conformance(
                    &sea_compression::CompressionSession::new(first),
                    &sea_compression::CompressionSession::new(second),
                )
                .await;
            } else {
                sea_conformance::run_session_conformance(&first, &second).await;
            }
        }
    }

    /// Checks that neither key rotation nor equal inputs across sessions revive closed authority
    /// or reuse an earlier committed submission.
    #[tokio::test]
    async fn equal_submissions_encrypt_independently_and_recheck_authority() {
        let runtime = new_runtime().await;
        let keys = TestKeys::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let nonces = CountingNonce {
            calls: calls.clone(),
        };
        let first = EncryptionSession::with_nonce_source(
            runtime.open_session(None).await.unwrap(),
            keys.clone(),
            nonces.clone(),
        );
        let submission = EventSubmission {
            reference: None,
            event: Event {
                payload: Bytes::from_static(b"plaintext"),
                blob_tree: None,
            },
        };
        let position = first.submit(submission.clone()).await.unwrap();
        first.close().await.unwrap();
        keys.rotate();
        let reconnected = EncryptionSession::with_nonce_source(
            runtime.open_session(None).await.unwrap(),
            keys.clone(),
            nonces.clone(),
        );
        assert!(reconnected.submit(submission.clone()).await.unwrap() > position);
        assert_eq!(calls.load(Ordering::Relaxed), 2);
        let other = EncryptionSession::with_nonce_source(
            runtime.open_session(None).await.unwrap(),
            keys,
            nonces,
        );
        assert!(other.submit(submission.clone()).await.unwrap() > position);
        let mut changed_submission = submission;
        changed_submission.event.payload = Bytes::from_static(b"changed");
        assert!(reconnected.submit(changed_submission).await.unwrap() > position);
        assert!(
            first
                .submit(EventSubmission {
                    reference: None,
                    event: Event {
                        payload: Bytes::new(),
                        blob_tree: None
                    }
                })
                .await
                .is_err()
        );
    }

    /// Cancels after wrapper admission but before any inner append, then checks that clone
    /// rejection drives the announced membership's terminal departure.
    #[tokio::test]
    async fn cancelled_preparation_terminates_clones_before_inner_append() {
        let runtime = new_runtime().await;
        let session =
            EncryptionSession::new(runtime.open_session(None).await.unwrap(), TestKeys::new());
        session.announce_membership(Bytes::new()).await.unwrap();
        let clone = session.clone();
        let preparation = async {
            let _terminal = session.begin_append().await.unwrap();
            std::future::pending::<()>().await;
        };
        assert!(preparation.now_or_never().is_none());
        let submission = EventSubmission {
            reference: None,
            event: Event {
                payload: Bytes::new(),
                blob_tree: None,
            },
        };
        assert!(matches!(
            clone.submit(submission).await,
            Err(EncryptionError::Closed)
        ));
        let observer = runtime.open_session(None).await.unwrap();
        let mut events = observer.read(None, Some(EventPosition::new(2)));
        let mut kinds = Vec::new();
        while let Some(item) = events.next().await {
            if let MonitoredStreamItem::Item(event) = item.unwrap() {
                kinds.push(event.kind);
            }
        }
        assert_eq!(
            kinds,
            vec![
                sea_core::archive::SessionEventKind::Joined,
                sea_core::archive::SessionEventKind::Left
            ]
        );
        assert!(matches!(
            session.announce_membership(Bytes::new()).await,
            Err(EncryptionError::Closed)
        ));
        session.close().await.unwrap();
    }
}
