//! Deterministic failure and cancellation tests at the provider boundary.

use crate::{Error, Factory, Journal, Result, Storage, record::Record};
use async_trait::async_trait;
use bytes::Bytes;
use futures_util::{FutureExt, StreamExt};
use sea_core::{
    BlobId, BlobTreeId, BlobTreeNode, ClassifiedError, ErrorKind, Event, EventPosition,
    MonitoredStreamItem,
    storage::{
        Archive, BlobStore, ReferenceableStore, SeaStorage, Snapshot, SnapshotArchive,
        StorageHandle,
    },
};
use std::sync::{Arc, Mutex};

/// Persistent fake service with one document and controllable acknowledgment failures.
#[derive(Default)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "Independent fault-injection switches in a test-only provider."
)]
struct Service {
    /// Committed records remain available across exclusive openings.
    records: Vec<Bytes>,
    /// Current exclusive owner, released only by explicit close.
    owned: bool,
    /// Commit once, then never resolve the request future.
    pause: bool,
    /// Commit once, then return an uncertain result.
    ambiguous: bool,
    /// Actual provider commit group sizes, not caller batch lengths.
    groups: Vec<usize>,
    /// Actual requested page sizes and retained bytes.
    pages: Vec<(usize, usize)>,
    /// Holds an authoritative observation in flight to exercise progress under lock contention.
    pause_check: bool,
    /// Injects ownership loss independently of data reads and writes.
    check_error: Option<Error>,
    /// Counts provider opens, including attempts that would hit a provider conflict.
    opens: usize,
    /// Substitutes malformed acknowledgement locations after the group commits.
    locations: Option<Vec<u64>>,
    /// Controls when the next provider release settles and what it reports.
    release: Option<tokio::sync::oneshot::Receiver<Result<()>>>,
}

/// Shares a service across newly opened provider connections.
struct Provider(Arc<Mutex<Service>>);
/// One exclusive provider opening.
struct Connection(Arc<Mutex<Service>>);

impl Connection {
    /// Models an atomic provider group whose acknowledgment can be interrupted or lost.
    async fn publish(&mut self, records: Vec<Bytes>) -> Result<Vec<u64>> {
        let (locations, pause, ambiguous) = {
            let mut service = self.0.lock().unwrap();
            let start = service.records.len() as u64;
            let locations = service
                .locations
                .take()
                .unwrap_or_else(|| (start..start + records.len() as u64).collect());
            service.groups.push(records.len());
            service.records.extend(records);
            (locations, service.pause, service.ambiguous)
        };
        if pause {
            std::future::pending::<()>().await;
        }
        if ambiguous {
            return Err(Error::new(ErrorKind::Ambiguous, "lost acknowledgment"));
        }
        Ok(locations)
    }
}

#[async_trait]
impl Factory for Provider {
    type Journal = Connection;
    async fn create(&self) -> Result<(sea_core::storage::DocumentId, Connection)> {
        let id = sea_core::storage::DocumentId::from_bytes(Bytes::from_static(b"document"));
        Ok((id.clone(), self.open(&id).await?.expect("known document")))
    }
    async fn open(&self, _: &sea_core::storage::DocumentId) -> Result<Option<Connection>> {
        let mut service = self.0.lock().unwrap();
        service.opens += 1;
        if service.owned {
            return Err(Error::new(ErrorKind::Conflict, "fake owner busy"));
        }
        service.owned = true;
        Ok(Some(Connection(self.0.clone())))
    }
}

#[async_trait]
impl Journal for Connection {
    async fn check(&mut self) -> Result<()> {
        if let Some(error) = self.0.lock().unwrap().check_error.clone() {
            return Err(error);
        }
        let paused = self.0.lock().unwrap().pause_check;
        if paused {
            std::future::pending::<()>().await;
        }
        Ok(())
    }
    async fn append(&mut self, bytes: Bytes) -> Result<u64> {
        Ok(self.publish(vec![bytes]).await?[0])
    }
    async fn append_batch(&mut self, records: Vec<Bytes>) -> Result<Vec<u64>> {
        crate::batch_size(&records)?;
        self.publish(records).await
    }
    async fn read(&mut self, location: u64) -> Result<Bytes> {
        self.0
            .lock()
            .unwrap()
            .records
            .get(usize::try_from(location).unwrap())
            .cloned()
            .ok_or_else(|| Error::corrupt("missing fake record"))
    }
    async fn scan(&mut self, after: Option<u64>) -> Result<Vec<(u64, Bytes)>> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .records
            .iter()
            .enumerate()
            .filter(|(index, _)| after.is_none_or(|cursor| *index as u64 > cursor))
            .map(|(index, bytes)| (index as u64, bytes.clone()))
            .collect())
    }
    async fn read_batch(&mut self, records: &[(u64, usize)]) -> Result<Vec<Bytes>> {
        crate::validate_read_batch(records)?;
        self.0.lock().unwrap().pages.push((
            records.len(),
            records.iter().map(|(_, length)| length + 4).sum(),
        ));
        let mut output = Vec::new();
        for &(location, length) in records {
            let bytes = self.read(location).await?;
            assert_eq!(bytes.len(), length);
            output.push(bytes);
        }
        Ok(output)
    }
    async fn close(&mut self) -> Result<()> {
        let release = self.0.lock().unwrap().release.take();
        let result = match release {
            Some(receiver) => receiver.await.expect("release result"),
            None => Ok(()),
        };
        self.0.lock().unwrap().owned = false;
        result
    }
}

#[tokio::test]
async fn missing_children_are_not_journal_mutations_or_terminal_failures() {
    use sea_core::storage::NodePublication;
    let service = Arc::new(Mutex::new(Service::default()));
    let storage = Storage::new(Provider(service.clone()));
    let (_, view) = storage.create_view().await.unwrap();
    let blobs = view.blobs();
    let leaf = BlobTreeId::from(BlobId::for_bytes(b"leaf"));
    let child = BlobTreeNode::new(vec![leaf, leaf]);
    let id = BlobTreeId::from(child.id());
    let parent = BlobTreeNode::new(vec![id, id]);
    let parent_id = parent.id();
    for (node, expected) in [(&parent, id), (&child, leaf)] {
        assert!(matches!(blobs.publish_node(node.clone()).await.unwrap(),
            NodePublication::Missing(missing, _) if missing == expected));
        assert!(
            blobs
                .resolve(BlobTreeId::from(node.id()))
                .await
                .unwrap()
                .is_none()
        );
    }
    assert!(service.lock().unwrap().records.is_empty());
    blobs.put_blob(Bytes::from_static(b"leaf")).await.unwrap();
    for node in [child, parent.clone(), parent] {
        assert!(matches!(
            blobs.publish_node(node).await.unwrap(),
            NodePublication::Stored(_)
        ));
    }
    assert_eq!(service.lock().unwrap().records.len(), 3);
    service.lock().unwrap().records[0] =
        Record::Blob(Bytes::from_static(b"other")).encode().unwrap();
    assert_eq!(
        blobs
            .resolve(BlobTreeId::from(parent_id))
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Corrupt,
        "a valid but substituted grandchild must not yield availability evidence"
    );
    storage.shutdown().await.unwrap();
}

#[tokio::test]
async fn event_groups_obey_count_and_exact_byte_limits() {
    for (values, expected) in [
        (vec![(Bytes::new(), None); 129], vec![128, 1]),
        (
            vec![(Bytes::from(vec![0; crate::MAX_BATCH_BYTES / 2 - 46]), None); 3],
            vec![2, 1],
        ),
    ] {
        let service = Arc::new(Mutex::new(Service::default()));
        let storage = Storage::new(Provider(service.clone()));
        let (_, view) = storage.create_view().await.unwrap();
        let count = values.len();
        let results = view.append_batch(values).await;
        assert_eq!(results.len(), count);
        assert!(results.iter().all(Result::is_ok));
        assert_eq!(service.lock().unwrap().groups, expected);
        assert_eq!(view.head().await.unwrap().unwrap().get(), count as u64);
        let mut stream = view.read(None, view.head().await.unwrap());
        let mut delivered = 0;
        while let Some(item) = stream.next().await {
            if matches!(item.unwrap(), sea_core::MonitoredStreamItem::Item(_)) {
                delivered += 1;
            }
        }
        assert_eq!(delivered, count);
        assert!(
            service
                .lock()
                .unwrap()
                .pages
                .iter()
                .all(|(count, bytes)| *count <= 128 && *bytes <= crate::MAX_BATCH_BYTES)
        );
        storage.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn batch_input_error_commits_only_the_valid_prefix() {
    let service = Arc::new(Mutex::new(Service::default()));
    let storage = Storage::new(Provider(service.clone()));
    let (_, view) = storage.create_view().await.unwrap();
    let results = view
        .append_batch(vec![
            (Bytes::from_static(b"valid"), None),
            (Bytes::from(vec![0; crate::MAX_RECORD_BYTES]), None),
            (Bytes::from_static(b"unattempted"), None),
        ])
        .await;
    assert_eq!(results.len(), 2);
    assert_eq!(results[0].as_ref().unwrap().id().get(), 1);
    assert_eq!(results[1].as_ref().unwrap_err().kind(), ErrorKind::Rejected);
    assert_eq!(service.lock().unwrap().groups, vec![1]);
    assert_eq!(view.head().await.unwrap().unwrap().get(), 1);
    storage.shutdown().await.unwrap();
}

#[tokio::test]
async fn interrupted_group_poisons_head_and_prefetched_reads_until_recovery() {
    for cancelled in [false, true] {
        let service = Arc::new(Mutex::new(Service::default()));
        let storage = Storage::new(Provider(service.clone()));
        let (id, view) = storage.create_view().await.unwrap();
        assert!(
            view.append_batch(vec![(Bytes::new(), None); 3])
                .await
                .iter()
                .all(Result::is_ok)
        );
        let mut stream = view.read(None, None);
        assert!(matches!(
            stream.next().await.unwrap().unwrap(),
            sea_core::MonitoredStreamItem::Item(_)
        ));
        assert_eq!(stream.progress().previous.unwrap().get(), 1);
        {
            let mut backend = service.lock().unwrap();
            backend.pause = cancelled;
            backend.ambiguous = !cancelled;
        }
        {
            let append = view.append_batch(vec![(Bytes::new(), None); 129]);
            tokio::pin!(append);
            if cancelled {
                assert!(append.as_mut().now_or_never().is_none());
            } else {
                let results = append.await;
                assert_eq!(results.len(), 128);
                assert!(
                    results
                        .iter()
                        .all(|result| result.as_ref().unwrap_err().kind() == ErrorKind::Ambiguous)
                );
            }
        }
        assert_eq!(view.head().await.unwrap_err().kind(), ErrorKind::Ambiguous);
        assert_eq!(
            stream.next().await.unwrap().unwrap_err().kind(),
            ErrorKind::Ambiguous
        );
        assert_eq!(
            stream.progress().previous.unwrap().get(),
            1,
            "prefetch must not advance delivery"
        );
        assert_eq!(service.lock().unwrap().groups, vec![3, 128]);
        drop(stream);
        drop(view);
        let reopened = storage.open_view(&id).await.unwrap().unwrap();
        assert_eq!(reopened.head().await.unwrap().unwrap().get(), 131);
        storage.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn bounded_replay_pages_over_interleaved_journal_records() {
    let service = Arc::new(Mutex::new(Service::default()));
    let storage = Storage::new(Provider(service.clone()));
    let (_, view) = storage.create_view().await.unwrap();
    for _ in 0..3 {
        assert!(
            view.append_batch(vec![(Bytes::new(), None); 70])
                .await
                .iter()
                .all(Result::is_ok)
        );
        view.publish_checkpoint(Bytes::from_static(b"internal"))
            .await
            .unwrap();
        view.blobs()
            .put_blob(Bytes::from_static(b"content"))
            .await
            .unwrap();
    }
    let mut stream = view.read(
        Some(sea_core::EventPosition::new(7)),
        Some(sea_core::EventPosition::new(190)),
    );
    let mut positions = Vec::new();
    if let sea_core::MonitoredStreamItem::Item(event) = stream.next().await.unwrap().unwrap() {
        positions.push(event.position.get());
    } else {
        panic!("expected the first page's first event");
    }
    let observed = stream.progress();
    assert_eq!(observed.previous.unwrap().get(), 8);
    assert_eq!(observed.latest_known.unwrap().get(), 190);
    service.lock().unwrap().pause_check = true;
    {
        let head = view.head();
        tokio::pin!(head);
        assert!(head.as_mut().now_or_never().is_none());
        assert_eq!(stream.progress().latest_known, observed.latest_known);
    }
    service.lock().unwrap().pause_check = false;
    while let Some(item) = stream.next().await {
        if let sea_core::MonitoredStreamItem::Item(event) = item.unwrap() {
            positions.push(event.position.get());
        }
    }
    assert_eq!(positions, (8..=190).collect::<Vec<_>>());
    assert_eq!(
        service
            .lock()
            .unwrap()
            .pages
            .iter()
            .map(|(count, _)| *count)
            .collect::<Vec<_>>(),
        vec![128, 55]
    );
    storage.shutdown().await.unwrap();
}

#[tokio::test]
async fn uncertain_and_cancelled_appends_poison_heads_until_fenced_recovery() {
    for cancelled in [false, true] {
        let service = Arc::new(Mutex::new(Service::default()));
        let storage = Storage::new(Provider(service.clone()));
        let (id, view) = storage.create_view().await.unwrap();
        {
            let mut backend = service.lock().unwrap();
            backend.pause = cancelled;
            backend.ambiguous = !cancelled;
        }
        {
            let append = view.append(Bytes::from_static(b"may commit"), None);
            tokio::pin!(append);
            if cancelled {
                assert!(append.as_mut().now_or_never().is_none());
            } else {
                assert_eq!(append.await.unwrap_err().kind(), ErrorKind::Ambiguous);
            }
        }
        assert_eq!(view.head().await.unwrap_err().kind(), ErrorKind::Ambiguous);
        assert!(
            view.append(Bytes::from_static(b"must not commit"), None)
                .await
                .is_err()
        );
        assert_eq!(service.lock().unwrap().records.len(), 1);
        drop(view);
        let reopened = storage.open_view(&id).await.unwrap().unwrap();
        assert_eq!(reopened.head().await.unwrap().unwrap().get(), 1);
        assert_eq!(
            reopened
                .resolve_position(sea_core::EventPosition::new(1))
                .await
                .unwrap()
                .unwrap()
                .id()
                .get(),
            1
        );
        storage.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn recovery_rejects_corruption_and_missing_dependency_without_exposing_a_prefix() {
    let root = BlobTreeId::from(BlobId::for_bytes(b"root"));
    let missing = BlobTreeId::from(BlobId::for_bytes(b"absent"));
    let first = EventPosition::new(1);
    let event = Record::Event(Event {
        payload: Bytes::new(),
        blob_tree: Some(root),
    })
    .encode()
    .unwrap();
    let snapshot = Record::Snapshot(root, first).encode().unwrap();
    for suffix in [
        vec![Bytes::from_static(b"invalid encoded record")],
        vec![
            Record::Event(Event {
                payload: Bytes::new(),
                blob_tree: Some(missing),
            })
            .encode()
            .unwrap(),
        ],
        vec![
            Record::Node(BlobTreeNode::new(vec![root, missing]))
                .encode()
                .unwrap(),
        ],
        vec![Record::Snapshot(missing, first).encode().unwrap()],
        vec![
            Record::Snapshot(root, EventPosition::new(2))
                .encode()
                .unwrap(),
        ],
        vec![snapshot.clone(), snapshot],
    ] {
        let mut records = vec![
            Record::Blob(Bytes::from_static(b"root")).encode().unwrap(),
            event.clone(),
        ];
        records.extend(suffix);
        let service = Arc::new(Mutex::new(Service {
            records,
            ..Service::default()
        }));
        let storage = Storage::new(Provider(service.clone()));
        let error = storage
            .create_view()
            .await
            .err()
            .expect("corrupt recovery must fail");
        assert_eq!(error.kind(), ErrorKind::Corrupt);
        assert!(
            !service.lock().unwrap().owned,
            "failed recovery must release ownership"
        );
    }
}

#[tokio::test]
async fn recovery_and_page_fetch_require_live_ownership() {
    let service = Arc::new(Mutex::new(Service::default()));
    let storage = Storage::new(Provider(service.clone()));
    let loss = Error::new(ErrorKind::Conflict, "ownership lost");
    service.lock().unwrap().check_error = Some(loss.clone());
    let error = storage.create_document().await.err().expect("lost lease");
    assert_eq!(error.kind(), ErrorKind::Conflict);
    assert!(!service.lock().unwrap().owned);
    service.lock().unwrap().check_error = None;
    let (_, view) = storage.create_view().await.unwrap();
    view.append(Bytes::new(), None).await.unwrap();
    let mut stream = view.read(None, None);
    service.lock().unwrap().check_error = Some(loss);
    assert_eq!(
        stream.next().await.unwrap().unwrap_err().kind(),
        ErrorKind::Conflict
    );
    assert!(service.lock().unwrap().pages.is_empty());
    service.lock().unwrap().check_error = None;
    assert_eq!(view.head().await.unwrap_err().kind(), ErrorKind::Conflict);
    assert_eq!(
        storage.flush().await.unwrap_err().kind(),
        ErrorKind::Conflict
    );
    assert_eq!(
        storage.shutdown().await.unwrap_err().kind(),
        ErrorKind::Conflict
    );
    assert!(!service.lock().unwrap().owned);
}

#[tokio::test]
async fn flush_and_shutdown_wait_for_admitted_mutations() {
    let service = Arc::new(Mutex::new(Service::default()));
    let storage = Storage::new(Provider(service.clone()));
    let (_, view) = storage.create_view().await.unwrap();
    service.lock().unwrap().pause = true;
    let mut shutdown = Box::pin(storage.shutdown());
    {
        let mut append = Box::pin(view.append(Bytes::new(), None));
        assert!(append.as_mut().now_or_never().is_none());
        assert_eq!(service.lock().unwrap().records.len(), 1);
        assert!(storage.flush().now_or_never().is_none());
        assert!(shutdown.as_mut().now_or_never().is_none());
        assert!(service.lock().unwrap().owned);
    }
    assert_eq!(shutdown.await.unwrap_err().kind(), ErrorKind::Ambiguous);
    assert!(!service.lock().unwrap().owned);
}

#[tokio::test]
async fn cancelled_reopen_preserves_the_release_barrier() {
    for shutdown in [false, true] {
        let (settle, release) = tokio::sync::oneshot::channel();
        let service = Arc::new(Mutex::new(Service {
            release: Some(release),
            ..Service::default()
        }));
        let storage = Storage::new(Provider(service.clone()));
        let (id, view) = storage.create_view().await.unwrap();
        drop(view);
        // Poll once and drop the waiter while the provider cannot yet finish close.
        assert!(storage.open_view(&id).now_or_never().is_none());
        assert!(
            storage.flush().now_or_never().is_none(),
            "flush skipped the pending release after reopen cancellation"
        );
        if shutdown {
            let mut drain = Box::pin(storage.shutdown());
            assert!(drain.as_mut().now_or_never().is_none());
            settle
                .send(Err(Error::new(ErrorKind::Unavailable, "release failed")))
                .unwrap();
            assert_eq!(drain.await.unwrap_err().kind(), ErrorKind::Unavailable);
        } else {
            let mut retry = Box::pin(storage.open_view(&id));
            assert!(retry.as_mut().now_or_never().is_none());
            assert_eq!(service.lock().unwrap().opens, 1, "premature provider open");
            settle.send(Ok(())).unwrap();
            let _view = retry.await.unwrap().unwrap();
            assert_eq!(service.lock().unwrap().opens, 2);
            storage.shutdown().await.unwrap();
        }
        assert!(!service.lock().unwrap().owned);
    }
}

#[tokio::test]
async fn cancelled_reopen_reports_release_failure_to_flush_or_reopen() {
    for flush in [false, true] {
        let (settle, release) = tokio::sync::oneshot::channel();
        let service = Arc::new(Mutex::new(Service {
            release: Some(release),
            ..Service::default()
        }));
        let storage = Storage::new(Provider(service.clone()));
        let (id, view) = storage.create_view().await.unwrap();
        drop(view);
        assert!(storage.open_view(&id).now_or_never().is_none());

        let mut waiter = Box::pin(async {
            if flush {
                storage.flush().await
            } else {
                storage.open_view(&id).await.map(|_| ())
            }
        });
        assert!(waiter.as_mut().now_or_never().is_none());
        settle
            .send(Err(Error::new(ErrorKind::Unavailable, "release failed")))
            .unwrap();
        let error = waiter.await.expect_err("release failure was swallowed");
        assert_eq!(error.kind(), ErrorKind::Unavailable);
        assert_eq!(error.to_string(), "release failed");
        assert_eq!(service.lock().unwrap().opens, 1, "unexpected provider open");

        if !flush {
            let _view = storage.open_view(&id).await.unwrap().unwrap();
            assert_eq!(service.lock().unwrap().opens, 2);
            storage.shutdown().await.unwrap();
        }
    }
}

#[tokio::test]
async fn stream_and_handle_each_retain_the_opening_until_release() {
    let service = Arc::new(Mutex::new(Service::default()));
    let storage = Storage::new(Provider(service.clone()));
    let (id, view) = storage.create_view().await.unwrap();
    let handle = view.append(Bytes::new(), None).await.unwrap();
    let stream = view.read(None, None);
    drop(view);
    drop(handle);
    let error = storage.open_view(&id).await.err().expect("retained stream");
    assert_eq!(error.kind(), ErrorKind::Conflict);
    assert_eq!(service.lock().unwrap().opens, 1);
    drop(stream);
    let view = storage.open_view(&id).await.unwrap().unwrap();
    let handle = view.append(Bytes::new(), None).await.unwrap();
    drop(view);
    let error = storage.open_view(&id).await.err().expect("retained handle");
    assert_eq!(error.kind(), ErrorKind::Conflict);
    assert_eq!(service.lock().unwrap().opens, 2);
    drop(handle);
    storage.flush().await.unwrap();
    assert!(!service.lock().unwrap().owned);
}

#[tokio::test]
async fn recovered_snapshots_keep_sparse_bounds() {
    let service = Arc::new(Mutex::new(Service::default()));
    let storage = Storage::new(Provider(service.clone()));
    let created = storage.create_document().await.unwrap();
    let parts = created.components;
    let root = parts
        .blobs
        .put_blob(Bytes::from_static(b"tree"))
        .await
        .unwrap();
    let mut snapshots = Vec::new();
    for _ in 0..3 {
        let at_event = parts
            .events
            .append(Event {
                payload: Bytes::new(),
                blob_tree: Some(root.id()),
            })
            .await
            .unwrap();
        snapshots.push(Snapshot {
            root: root.clone(),
            at_event,
        });
    }
    let [first, middle, last] = snapshots.as_slice() else {
        unreachable!()
    };
    parts.snapshots.append(first.clone()).await.unwrap();
    parts.snapshots.append(last.clone()).await.unwrap();
    assert_eq!(
        parts
            .snapshots
            .append(middle.clone())
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Rejected
    );
    storage.shutdown().await.unwrap();
    let storage = Storage::new(Provider(service.clone()));
    let fresh = storage.open_document(&created.id).await.unwrap().unwrap();
    let bound = middle.at_event.id();
    assert!(
        fresh
            .snapshots
            .get_snapshot_at(bound)
            .await
            .unwrap()
            .is_none()
    );
    let selected = fresh
        .snapshots
        .latest_at_or_before(Some(bound))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(selected.at_event.id(), first.at_event.id());
    assert_eq!(selected.root.id(), root.id());
    fresh.blobs.ensure_available(&selected.root).await.unwrap();
    fresh
        .events
        .ensure_available(&selected.at_event)
        .await
        .unwrap();
    let head = fresh.snapshots.head().await.unwrap();
    assert_eq!(head, Some(last.at_event.id()));
    let mut stream = fresh.snapshots.read(Some(bound), head);
    assert!(matches!(stream.next().await.unwrap().unwrap(),
        MonitoredStreamItem::Item(snapshot) if snapshot.at_event.id() == last.at_event.id()));
    assert!(stream.next().await.is_none());
    storage.shutdown().await.unwrap();
}

#[tokio::test]
async fn matching_identities_cannot_substitute_for_fresh_handles() {
    let service = Arc::new(Mutex::new(Service::default()));
    let storage = Storage::new(Provider(service.clone()));
    let (id, view) = storage.create_view().await.unwrap();
    let root = view
        .blobs()
        .put_blob(Bytes::from_static(b"tree"))
        .await
        .unwrap();
    let old = view.append(Bytes::new(), None).await.unwrap();
    storage.shutdown().await.unwrap();
    let storage = Storage::new(Provider(service.clone()));
    let fresh = storage.open_document(&id).await.unwrap().unwrap();
    let current = fresh.events.resolve(old.id()).await.unwrap().unwrap();
    let tree = fresh.blobs.resolve(root.id()).await.unwrap().unwrap();
    assert_eq!(
        fresh
            .blobs
            .ensure_available(&root)
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Rejected
    );
    assert_eq!(
        fresh
            .events
            .ensure_available(&old)
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Rejected
    );
    let before = service.lock().unwrap().records.len();
    assert_eq!(
        fresh
            .snapshots
            .append(Snapshot {
                root,
                at_event: current
            })
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Rejected
    );
    assert_eq!(
        fresh
            .snapshots
            .append(Snapshot {
                root: tree,
                at_event: old
            })
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Rejected
    );
    assert_eq!(service.lock().unwrap().records.len(), before);
    storage.shutdown().await.unwrap();
}

#[tokio::test]
async fn sequential_journal_classifies_only_partial_writes_as_uncertain() {
    /// Minimal single-record journal to exercise the trait's batch defaults.
    #[derive(Default)]
    struct Sequential(Vec<Bytes>);

    #[async_trait]
    impl Journal for Sequential {
        async fn check(&mut self) -> Result<()> {
            Ok(())
        }
        async fn append(&mut self, bytes: Bytes) -> Result<u64> {
            if bytes.as_ref() == b"reject" {
                return Err(Error::rejected("not committed"));
            }
            self.0.push(bytes);
            Ok(self.0.len() as u64)
        }
        async fn read(&mut self, location: u64) -> Result<Bytes> {
            Ok(self.0[usize::try_from(location).unwrap() - 1].clone())
        }
        async fn scan(&mut self, _: Option<u64>) -> Result<Vec<(u64, Bytes)>> {
            unreachable!()
        }
        async fn close(&mut self) -> Result<()> {
            Ok(())
        }
    }

    let mut journal = Sequential::default();
    let valid = Bytes::from_static(b"ok");
    let reject = Bytes::from_static(b"reject");
    assert_eq!(
        journal
            .append_batch(vec![reject.clone(), valid.clone()])
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Rejected
    );
    assert!(journal.0.is_empty());
    assert_eq!(
        journal
            .append_batch(vec![valid.clone(), reject, valid.clone()])
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Ambiguous
    );
    assert_eq!(journal.0, [valid]);
    assert_eq!(
        journal.read_batch(&[(1, 1)]).await.unwrap_err().kind(),
        ErrorKind::Corrupt
    );
}

#[test]
fn provider_bounds_include_framing_and_strict_location_order() {
    let maximum = Bytes::from(vec![0; crate::MAX_RECORD_BYTES]);
    assert_eq!(
        crate::batch_size(std::slice::from_ref(&maximum)).unwrap(),
        crate::MAX_BATCH_BYTES
    );
    assert_eq!(
        crate::batch_size(&[maximum, Bytes::from_static(b"x")])
            .unwrap_err()
            .kind(),
        ErrorKind::Rejected
    );
    assert!(crate::batch_size(&vec![Bytes::from_static(b"x"); 129]).is_err());
    crate::validate_read_batch(&[(0, crate::MAX_RECORD_BYTES)]).unwrap();
    for page in [
        vec![(0, crate::MAX_RECORD_BYTES), (1, 1)],
        vec![(1, 1), (1, 1)],
        vec![(2, 1), (1, 1)],
        vec![(1, 0)],
        (1..=129).map(|n| (n, 1)).collect(),
    ] {
        assert_eq!(
            crate::validate_read_batch(&page).unwrap_err().kind(),
            ErrorKind::Rejected
        );
    }
}

#[tokio::test]
async fn malformed_commit_locations_poison_the_whole_attempt() {
    for locations in [vec![0], vec![0, 0]] {
        let service = Arc::new(Mutex::new(Service {
            locations: Some(locations),
            ..Service::default()
        }));
        let storage = Storage::new(Provider(service.clone()));
        let (_, view) = storage.create_view().await.unwrap();
        let results = view.append_batch(vec![(Bytes::new(), None); 2]).await;
        assert_eq!(results.len(), 2);
        for result in results {
            assert_eq!(result.unwrap_err().kind(), ErrorKind::Ambiguous);
        }
        assert_eq!(view.head().await.unwrap_err().kind(), ErrorKind::Ambiguous);
        assert_eq!(service.lock().unwrap().groups, vec![2]);
    }
}

#[tokio::test]
async fn checked_non_event_cannot_satisfy_an_indexed_read() {
    let service = Arc::new(Mutex::new(Service::default()));
    let storage = Storage::new(Provider(service.clone()));
    let (_, view) = storage.create_view().await.unwrap();
    let handle = view.append(Bytes::new(), None).await.unwrap();
    service.lock().unwrap().records[0] = Record::Checkpoint(Bytes::from_static(b"x"))
        .encode()
        .unwrap();
    assert_eq!(
        view.resolve_position(handle.id()).await.unwrap_err().kind(),
        ErrorKind::Corrupt
    );
    let mut stream = view.read(None, Some(handle.id()));
    assert_eq!(
        stream.next().await.unwrap().unwrap_err().kind(),
        ErrorKind::Corrupt
    );
    assert_eq!(stream.progress().previous, None);
    storage.shutdown().await.unwrap();
}

#[tokio::test]
async fn idle_live_read_releases_the_writer_and_observes_new_entries() {
    let storage = Storage::new(Provider(Arc::default()));
    let (_, view) = storage.create_view().await.unwrap();
    let mut stream = view.read(None, None);
    let mut next = stream.next();
    assert!((&mut next).now_or_never().is_none());
    let committed = view
        .append(Bytes::new(), None)
        .now_or_never()
        .expect("reader must not retain the lock")
        .unwrap();
    assert!(
        matches!(next.await.unwrap().unwrap(), MonitoredStreamItem::Progress(progress)
        if progress.previous.is_none() && progress.latest_known == Some(committed.id()))
    );
    assert!(
        matches!(stream.next().await.unwrap().unwrap(), MonitoredStreamItem::Item(event)
        if event.position == committed.id())
    );
    storage.shutdown().await.unwrap();
}

#[tokio::test]
async fn invalid_ranges_and_shutdown_stop_delivery_without_advancing() {
    let storage = Storage::new(Provider(Arc::default()));
    let (_, view) = storage.create_view().await.unwrap();
    let bound = Some(EventPosition::new(2));
    for mut invalid in [view.read(None, bound), view.read(bound, None)] {
        assert_eq!(
            invalid.next().await.unwrap().unwrap_err().kind(),
            ErrorKind::InvalidPosition
        );
        assert!(invalid.next().await.is_none());
    }
    assert!(view.read(bound, bound).next().await.is_none());
    let mut stream = view.read(None, bound);
    view.append(Bytes::new(), None).await.unwrap();
    view.append(Bytes::new(), None).await.unwrap();
    assert!(matches!(
        stream.next().await.unwrap().unwrap(),
        MonitoredStreamItem::Item(_)
    ));
    storage.shutdown().await.unwrap();
    assert_eq!(
        stream.next().await.unwrap().unwrap_err().kind(),
        ErrorKind::Rejected
    );
    assert_eq!(stream.progress().previous, Some(EventPosition::new(1)));
    assert!(storage.create_document().await.is_err());
}

#[tokio::test]
async fn checkpoint_replacement_is_independent_and_uncertainty_requires_recovery() {
    let service = Arc::new(Mutex::new(Service::default()));
    let storage = Storage::new(Provider(service.clone()));
    let (id, view) = storage.create_view().await.unwrap();
    assert_eq!(
        view.publish_checkpoint(Bytes::new())
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Rejected
    );
    let first = Bytes::from_static(b"first");
    view.publish_checkpoint(first.clone()).await.unwrap();
    assert_eq!(view.checkpoint().await.unwrap(), Some(first));
    service.lock().unwrap().ambiguous = true;
    let second = Bytes::from_static(b"second");
    assert_eq!(
        view.publish_checkpoint(second.clone())
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Ambiguous
    );
    assert_eq!(
        view.checkpoint().await.unwrap_err().kind(),
        ErrorKind::Ambiguous
    );
    assert_eq!(
        storage.flush().await.unwrap_err().kind(),
        ErrorKind::Ambiguous
    );
    assert_eq!(service.lock().unwrap().records.len(), 2);
    drop(view);
    let parts = storage.open_document(&id).await.unwrap().unwrap();
    assert_eq!(parts.checkpoints.checkpoint().await.unwrap(), Some(second));
    assert_eq!(parts.events.head().await.unwrap(), None);
    assert_eq!(parts.snapshots.head().await.unwrap(), None);
    storage.shutdown().await.unwrap();
}

#[test]
fn records_check_integrity_and_enforce_exact_size_boundary() {
    let payload_length = crate::MAX_RECORD_BYTES - 8 - 1 - 32;
    let accepted = Record::Blob(Bytes::from(vec![1; payload_length]))
        .encode()
        .unwrap();
    assert_eq!(accepted.len(), crate::MAX_RECORD_BYTES);
    assert!(Record::decode(&accepted).is_ok());
    assert_eq!(
        Record::Blob(Bytes::from(vec![1; payload_length + 1]))
            .encode()
            .unwrap_err()
            .kind(),
        ErrorKind::Rejected
    );
    let mut corrupt = accepted.to_vec();
    corrupt[10] ^= 1;
    assert_eq!(
        Record::decode(&Bytes::from(corrupt)).err().unwrap().kind(),
        ErrorKind::Corrupt
    );
    assert_eq!(
        Record::decode(&accepted.slice(..accepted.len() - 1))
            .err()
            .unwrap()
            .kind(),
        ErrorKind::Corrupt
    );
}
