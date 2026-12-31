//! Provider-level fencing and format checks.

use super::*;
use sea_core::ClassifiedError;

/// Creates the same explicit service fixture used by integration tests.
async fn factory() -> AzureFactory {
    let factory = AzureFactory::new(
        &std::env::var("SEA_AZURE_ENDPOINT").expect("set SEA_AZURE_ENDPOINT"),
        std::env::var("SEA_AZURE_ACCOUNT").expect("set SEA_AZURE_ACCOUNT"),
        &std::env::var("SEA_AZURE_KEY").expect("set SEA_AZURE_KEY"),
        std::env::var("SEA_AZURE_CONTAINER").expect("set SEA_AZURE_CONTAINER"),
    )
    .unwrap()
    .with_segment_blocks(2)
    .unwrap();
    factory.initialize().await.unwrap();
    factory
}

#[tokio::test]
async fn endpoint_and_document_checks_do_not_require_a_service() {
    for endpoint in [
        "http://example.invalid",
        "https://user@example.invalid",
        "https://example.invalid?query",
        "https://example.invalid#fragment",
    ] {
        let error = AzureFactory::new(endpoint, "test", "YQ==", "sea")
            .err()
            .expect("invalid endpoint");
        assert_eq!(error.kind(), ErrorKind::Rejected);
    }
    let factory = AzureFactory::new("http://localhost", "test", "YQ==", "sea").unwrap();
    let id = DocumentId::from_bytes(Bytes::from_static(b"short"));
    assert_eq!(
        factory.open(&id).await.err().expect("invalid UUID").kind(),
        ErrorKind::Rejected
    );
}

#[tokio::test]
async fn uncertain_append_is_not_retried_or_acknowledged() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let http = AzureFactory::new(&endpoint, "test", "YQ==", "sea")
        .unwrap()
        .http;
    let mut journal = AzureJournal {
        http: http.clone(),
        document: "doc".into(),
        segments: vec![Segment {
            id: Uuid::nil(),
            sealed: 0,
        }],
        length: 9,
        blocks: 1,
        segment_blocks: 2,
        ownership: Arc::new(Mutex::new(Ownership {
            http,
            root: "doc/manifest".into(),
            root_lease: "root".into(),
            active: Some(("doc/segment".into(), "active".into())),
            failure: None,
            closed: false,
        })),
        heartbeat: None,
    };
    let received = std::cell::Cell::new(false);
    let peer = async {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\0\0\0\x01x") {
            assert!(request.len() < 8192);
            assert_ne!(socket.read_buf(&mut request).await.unwrap(), 0);
        }
        let headers = String::from_utf8(request).unwrap().to_ascii_lowercase();
        assert!(headers.starts_with("put /sea/doc/segment?comp=appendblock "));
        assert!(headers.contains("\r\nx-ms-lease-id: active\r\n"));
        assert!(headers.contains("\r\nx-ms-blob-condition-appendpos: 9\r\n"));
        received.set(true);
        socket
            .write_all(
                b"HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .await
            .unwrap();
        drop(socket);
        listener.accept().await.unwrap();
        panic!("a second request could duplicate the append");
    };
    tokio::select! {
        () = peer => unreachable!(),
        result = journal.append(Bytes::from_static(b"x")) => {
            assert_eq!(result.unwrap_err().kind(), ErrorKind::Ambiguous);
        }
    }
    assert!(received.get(), "the peer must observe the submitted append");
    assert_eq!((journal.length, journal.blocks), (9, 1));
}

#[tokio::test]
#[ignore = "requires an Azure/Azurite test container"]
async fn unknown_manifest_and_leased_old_manifest_are_distinct() {
    let factory = factory().await;
    let uuid = Uuid::new_v4();
    let id = DocumentId::from_bytes(Bytes::copy_from_slice(uuid.as_bytes()));
    assert!(factory.open(&id).await.unwrap().is_none());
    let root = format!("{uuid}/manifest");
    let mut old = b"SEAAZR02".to_vec();
    old.extend_from_slice(&sea_core::checksum(&old));
    let response = factory
        .http
        .request(
            Method::PUT,
            &root,
            &[],
            Headers::from([
                ("x-ms-blob-type".into(), "BlockBlob".into()),
                ("if-none-match".into(), "*".into()),
            ]),
            Bytes::from(old),
        )
        .await
        .unwrap();
    Http::expect(response, StatusCode::CREATED).unwrap();
    let lease = Uuid::new_v4().to_string();
    factory.http.lease(&root, "acquire", &lease).await.unwrap();
    let result = factory.open(&id).await.err();
    factory.http.lease(&root, "release", &lease).await.unwrap();
    assert_eq!(
        result
            .expect("incompatible version before competing lease")
            .kind(),
        ErrorKind::Corrupt
    );
}

#[tokio::test]
#[ignore = "requires an Azure/Azurite test container"]
async fn stale_offset_is_fenced_even_with_a_valid_segment_lease() {
    let factory = factory().await;
    let (id, mut journal) = factory.create().await.unwrap();
    let first = Bytes::from_static(b"first");
    journal.append(first.clone()).await.unwrap();
    journal.length = 0;
    assert_eq!(
        journal
            .append(Bytes::from_static(b"stale"))
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Conflict
    );
    journal.close().await.unwrap();
    let mut reopened = factory.open(&id).await.unwrap().unwrap();
    assert_eq!(reopened.scan(None).await.unwrap(), vec![(0, first)]);
    reopened.close().await.unwrap();
}

#[tokio::test]
#[ignore = "requires an Azure/Azurite test container"]
async fn failed_segment_renewal_is_terminal_but_does_not_prevent_root_release() {
    let factory = factory().await;
    let (id, mut journal) = factory.create().await.unwrap();
    let mut ownership = journal.ownership.lock().await;
    let (active, _) = ownership.active.clone().unwrap();
    journal.http.lease(&active, "break", "").await.unwrap();
    // A broken lease alone can still accept release. A replacement lease fences the old ID.
    let replacement = Uuid::new_v4().to_string();
    journal
        .http
        .lease(&active, "acquire", &replacement)
        .await
        .unwrap();
    // The root is still valid. A root-only renewal would mask the lost segment.
    ownership.renew_root().await.unwrap();
    let error = ownership.renew().await.unwrap_err();
    assert_eq!(ownership.check_local().unwrap_err().kind(), error.kind());
    drop(ownership);
    assert_eq!(journal.check().await.unwrap_err().kind(), error.kind());
    assert_eq!(
        journal.close().await.unwrap_err().kind(),
        ErrorKind::Conflict
    );
    journal
        .http
        .lease(&active, "release", &replacement)
        .await
        .unwrap();
    let mut reopened = factory.open(&id).await.unwrap().unwrap();
    reopened.close().await.unwrap();
}

#[tokio::test]
#[ignore = "requires an Azure/Azurite test container"]
async fn takeover_fences_old_segment_requests_before_recovery() {
    let factory = factory().await;
    let (id, mut old) = factory.create().await.unwrap();
    old.append(Bytes::from_static(b"first")).await.unwrap();
    let root = old.ownership.lock().await.root.clone();
    old.http.lease(&root, "break", "").await.unwrap();
    let mut new = factory.open(&id).await.unwrap().unwrap();
    // Simulates a stale write already dispatched after the old root lease was lost.
    assert_eq!(
        old.append_batch(vec![Bytes::from_static(b"stale"); 3])
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Conflict
    );
    assert!(
        old.check().await.is_err(),
        "authoritative observations must detect revoked root ownership"
    );
    new.append(Bytes::from_static(b"second")).await.unwrap();
    assert_eq!(
        new.scan(None)
            .await
            .unwrap()
            .into_iter()
            .map(|(_, b)| b)
            .collect::<Vec<_>>(),
        vec![Bytes::from_static(b"first"), Bytes::from_static(b"second")]
    );
    assert!(
        old.close().await.is_err(),
        "stale leases must not release the new owner's leases"
    );
    new.check().await.unwrap();
    new.close().await.unwrap();
}

#[tokio::test]
#[ignore = "requires an Azure/Azurite test container"]
async fn grouped_blocks_and_range_pages_survive_rollover_and_reopen() {
    let factory = factory().await;
    let (id, mut journal) = factory.create().await.unwrap();
    // A valid inner frame isolates overlap detection from length validation.
    let nested = Bytes::from_static(b"\0\0\0\x01x");
    let first = journal.append(nested.clone()).await.unwrap();
    let group = journal
        .append_batch(vec![Bytes::from_static(b"group"); 3])
        .await
        .unwrap();
    assert_eq!(
        journal.blocks, 2,
        "three records must consume one append block"
    );
    assert_eq!(journal.segments.len(), 1);
    journal.append(Bytes::from_static(b"gap")).await.unwrap();
    let tail = journal
        .append_batch(vec![Bytes::from_static(b"tail"); 3])
        .await
        .unwrap();
    assert_eq!(journal.blocks, 2);
    assert_eq!(journal.segments.len(), 2);
    journal.close().await.unwrap();
    let mut reopened = factory.open(&id).await.unwrap().unwrap();
    let records: Vec<_> = [(first, 5)]
        .into_iter()
        .chain(group.into_iter().map(|location| (location, 5)))
        .chain(tail.into_iter().map(|location| (location, 4)))
        .collect();
    let expected: Vec<_> = [nested]
        .into_iter()
        .chain(vec![Bytes::from_static(b"group"); 3])
        .chain(vec![Bytes::from_static(b"tail"); 3])
        .collect();
    assert_eq!(reopened.read_batch(&records).await.unwrap(), expected);
    assert_eq!(
        reopened.read(records[2].0).await.unwrap(),
        Bytes::from_static(b"group")
    );
    assert_eq!(
        reopened.read_batch(&[(first, 4)]).await.unwrap_err().kind(),
        ErrorKind::Corrupt,
        "a shorter requested length must disagree with the frame, not overlap its neighbor"
    );
    assert_eq!(
        reopened
            .read_batch(&[(first, 5), (first + 4, 1)])
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Corrupt
    );
    reopened.segments[0].sealed -= 1;
    assert_eq!(
        reopened.scan(None).await.unwrap_err().kind(),
        ErrorKind::Corrupt
    );
    reopened.close().await.unwrap();
}

#[test]
fn manifest_rejects_corrupt_or_duplicate_segments() {
    let id = Uuid::new_v4();
    let valid = encode_manifest(&[Segment { id, sealed: 0 }]).unwrap();
    assert_eq!(decode_manifest(&valid).unwrap().len(), 1);
    let mut old = valid[..valid.len() - 32].to_vec();
    old[..8].copy_from_slice(b"SEAAZR02");
    old.extend_from_slice(&sea_core::checksum(&old));
    assert!(decode_manifest(&old).is_err());
    let mut damaged = valid.to_vec();
    damaged[12] ^= 1;
    assert_eq!(
        decode_manifest(&damaged).err().unwrap().kind(),
        ErrorKind::Corrupt
    );
    let duplicate =
        encode_manifest(&[Segment { id, sealed: 40 }, Segment { id, sealed: 0 }]).unwrap();
    assert!(decode_manifest(&duplicate).is_err());
    for (sealed, active) in [(0, 0), (10, 1), (SEGMENT_BYTES + 1, 0)] {
        let malformed = encode_manifest(&[
            Segment { id, sealed },
            Segment {
                id: Uuid::new_v4(),
                sealed: active,
            },
        ])
        .unwrap();
        assert_eq!(
            decode_manifest(&malformed)
                .err()
                .expect("invalid segment boundary")
                .kind(),
            ErrorKind::Corrupt
        );
    }
}
