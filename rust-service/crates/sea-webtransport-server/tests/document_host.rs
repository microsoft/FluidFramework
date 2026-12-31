//! Direct typed hosting without wire requests, a protocol adapter, or a listener.

use bytes::Bytes;
use futures_util::StreamExt as _;
use sea_core::{
    BlobTreeIdKind, ClassifiedError, ErrorKind, Event, EventPosition, EventSubmission,
    MonitoredStreamItem, SeaArchive, SeaArchiveExt as _, SeaAuthorSession,
    archive::SessionEventKind,
    policy::PolicyError,
    storage::{DocumentId, SeaStorage},
};
use sea_sequencer::session::SessionError;
use sea_webtransport_server::{
    DocumentHost, HostError, ReaderShedding, SessionSetup, StorageSetup,
};

/// Exercises the public typed path over any configured backend.
async fn exercise<S: SeaStorage + 'static>(
    storage: StorageSetup<S>,
) -> (DocumentId, EventPosition) {
    let host =
        DocumentHost::new(storage, SessionSetup::default().decorate(ReaderShedding)).unwrap();
    let id = host.create_document().await.unwrap();
    host.ensure_document(&id).await.unwrap();
    let missing = DocumentId::from_bytes(Bytes::from_static(b"not-a-document"));
    assert!(matches!(
        host.ensure_document(&missing).await,
        Err(HostError::NotFound)
    ));

    let first = host.open_session(&id, None).await.unwrap();
    assert_eq!(
        first.id.get(),
        1,
        "document creation must not allocate membership"
    );
    let invalid = host
        .open_session(&id, Some(EventPosition::new(u64::MAX)))
        .await
        .err()
        .unwrap();
    assert!(matches!(
        invalid,
        HostError::Factory(PolicyError::Source(SessionError::Rejected(_)))
    ));
    assert_eq!(invalid.kind(), ErrorKind::Rejected);
    let sibling_host = host.clone();
    let second = sibling_host.open_session(&id, None).await.unwrap();
    assert_eq!(
        second.id.get(),
        2,
        "a failed open must not consume a membership"
    );

    let root = first
        .session
        .put_blob(Bytes::from_static(b"typed blob"))
        .await
        .unwrap();
    let position = first
        .session
        .submit(EventSubmission {
            reference: None,
            event: Event {
                payload: Bytes::from_static(b"typed event"),
                blob_tree: Some(root),
            },
        })
        .await
        .unwrap();
    let BlobTreeIdKind::Blob(blob) = root.kind() else {
        panic!("expected blob")
    };
    assert_eq!(
        second.session.get_blob(blob).await.unwrap(),
        Bytes::from_static(b"typed blob")
    );
    let mut history = second.session.read(None, Some(position));
    let mut observed = Vec::new();
    while let Some(item) = history.next().await {
        if let MonitoredStreamItem::Item(event) = item.unwrap()
            && event.kind == SessionEventKind::Application
        {
            observed.push((event.committed.position, event.committed.event));
        }
    }
    assert_eq!(
        observed,
        vec![(
            position,
            Event {
                payload: Bytes::from_static(b"typed event"),
                blob_tree: Some(root),
            }
        )]
    );
    first.session.close().await.unwrap();
    second.session.close().await.unwrap();
    host.flush().await.unwrap();
    sibling_host.shutdown().await.unwrap();
    assert!(matches!(
        host.create_document().await,
        Err(HostError::Closed)
    ));
    (id, position)
}

#[tokio::test]
async fn direct_sessions_preserve_typed_capabilities_and_errors_across_backends() {
    exercise(StorageSetup::memory()).await;
    let root = std::env::temp_dir().join(format!("sea-typed-host-{}", std::process::id()));
    assert!(!root.exists());
    let (buffered_id, _) = exercise(StorageSetup::buffered(root.join("buffered"))).await;
    let (durable_id, position) = exercise(StorageSetup::durable(root.join("durable"))).await;
    // Reopening through the same recipe alone would hide an extra namespace suffix.
    let buffered = sea_file::FileStorage::open(root.join("buffered")).unwrap();
    assert!(buffered.open_view(&buffered_id).await.unwrap().is_some());
    drop(buffered);
    let durable = sea_file::DurableStorage::open(root.join("durable")).unwrap();
    assert!(durable.open_view(&durable_id).await.unwrap().is_some());
    drop(durable);
    let reopened = DocumentHost::new(
        StorageSetup::durable(root.join("durable")),
        SessionSetup::default(),
    )
    .unwrap();
    reopened.ensure_document(&durable_id).await.unwrap();
    let reader = reopened
        .open_session(&durable_id, None)
        .await
        .unwrap()
        .session;
    let mut history = reader.read(None, Some(position));
    let mut applications = Vec::new();
    while let Some(item) = history.next().await {
        if let MonitoredStreamItem::Item(event) = item.unwrap()
            && event.kind == SessionEventKind::Application
        {
            applications.push(event.committed.event.payload);
        }
    }
    assert_eq!(applications, vec![Bytes::from_static(b"typed event")]);
    reader.close().await.unwrap();
    reopened.shutdown().await.unwrap();
    drop((history, reader, reopened));
    std::fs::remove_dir_all(root).unwrap();
}
