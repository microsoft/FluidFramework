//! Bounded native single-session submission measurements, with verified ordered replay.

use std::{env, fs, path::Path, time::Instant};

use bytes::Bytes;
use futures_util::{StreamExt, stream};
use sea_core::{
    Event, EventSubmission, MonitoredStreamItem, SeaAuthorSession, archive::SessionEventKind,
    session::SeaArchive, storage::SeaStorage,
};
use sea_file::buffered::FileStorage;
use sea_memory::MemoryStorage;
use sea_sequencer::session::LocalSequencer;
use serde_json::{Value, json};

/// Runs one explicitly selected cell on one async worker; file I/O may use blocking workers.
#[tokio::main(flavor = "current_thread")]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("storage-pipeline failed: {error}");
        std::process::exit(1);
    }
}

/// Validates fixed workload choices and keeps warmup on a separate fresh document.
async fn run() -> Result<(), String> {
    let arguments: Vec<_> = env::args().skip(1).collect();
    let [backend, payload_bytes, window, directory] = arguments.as_slice() else {
        return Err(
            "usage: storage-pipeline memory|buffered-file|durable-file 64|8192 1|128 NEW_DIRECTORY"
                .into(),
        );
    };
    let payload_bytes = payload_bytes.parse::<usize>().map_err(display_error)?;
    let window = window.parse::<usize>().map_err(display_error)?;
    if !matches!(payload_bytes, 64 | 8192) || !matches!(window, 1 | 128) {
        return Err("payload must be 64 or 8192; window must be 1 or 128".into());
    }
    if !matches!(
        backend.as_str(),
        "memory" | "buffered-file" | "durable-file"
    ) {
        return Err("unknown backend".into());
    }
    let directory = Path::new(directory);
    fs::create_dir(directory).map_err(display_error)?;
    let outcome = async {
        for (phase, operations) in [("warmup", 128), ("measured", 4096)] {
            let path = directory.join(phase);
            let mut result = match backend.as_str() {
                "memory" => {
                    exercise(MemoryStorage::new(), payload_bytes, window, operations).await?
                }
                "buffered-file" => {
                    exercise(
                        FileStorage::open(&path).map_err(display_error)?,
                        payload_bytes,
                        window,
                        operations,
                    )
                    .await?
                }
                "durable-file" => {
                    exercise(
                        sea_file::durable::DurableStorage::open(&path).map_err(display_error)?,
                        payload_bytes,
                        window,
                        operations,
                    )
                    .await?
                }
                _ => unreachable!(),
            };
            result["backend"] = json!(backend);
            result["phase"] = json!(phase);
            result["directory"] = json!(path);
            result["persisted_bytes"] = json!(persisted_bytes(&path)?);
            println!("{result}");
            if path.exists() {
                fs::remove_dir_all(path).map_err(display_error)?;
            }
        }
        Ok(())
    }
    .await;
    let cleanup = fs::remove_dir_all(directory).map_err(display_error);
    outcome.and(cleanup)
}

/// Measures bounded submissions and final factory flush, then checks every receipt against finite ordered replay.
/// Ordinary buffered futures exercise first-poll admission order under cooperative scheduling.
async fn exercise<Storage: SeaStorage + 'static>(
    storage: Storage,
    payload_bytes: usize,
    window: usize,
    operations: u32,
) -> Result<Value, String> {
    let (_, view) = storage.create_view().await.map_err(display_error)?;
    let sequencer = LocalSequencer::<Storage>::recover(view)
        .await
        .map_err(display_error)?;
    let session = sequencer.open_session(None).await.map_err(display_error)?;
    let started = Instant::now();
    let identity = session.session_id().clone();
    let mut pending = stream::iter(0..operations)
        .map(|index| {
            let session = &session;
            async move {
                let started = Instant::now();
                let position = session
                    .submit(EventSubmission {
                        reference: None,
                        event: Event {
                            payload: payload(index, payload_bytes),
                            blob_tree: None,
                        },
                    })
                    .await
                    .map_err(display_error)?;
                Ok::<_, String>((position, started.elapsed().as_secs_f64() * 1_000_000.0))
            }
        })
        .buffered(window);
    let mut receipts = Vec::new();
    let mut latencies = Vec::new();
    while let Some(result) = pending.next().await {
        let (position, latency) = result?;
        if receipts
            .last()
            .is_some_and(|previous| *previous >= position)
        {
            return Err(format!(
                "receipts are not strictly ordered: window={window}, bytes={payload_bytes}, index={}, previous={:?}, position={position:?}",
                receipts.len(),
                receipts.last()
            ));
        }
        receipts.push(position);
        latencies.push(latency);
    }
    let admission_seconds = started.elapsed().as_secs_f64();
    let drain_started = Instant::now();
    storage.flush().await.map_err(display_error)?;
    let final_drain_seconds = drain_started.elapsed().as_secs_f64();
    let seconds = started.elapsed().as_secs_f64();
    let last = *receipts.last().ok_or("no receipts")?;
    let replay_started = Instant::now();
    let mut events = session.read(None, Some(last));
    let mut delivered = 0_u32;
    while let Some(event) = events.next().await {
        if let MonitoredStreamItem::Item(event) = event.map_err(display_error)? {
            if event.kind != SessionEventKind::Application
                || event.session_id != identity
                || event.committed.event.payload != payload(delivered, payload_bytes)
                || receipts.get(delivered as usize) != Some(&event.committed.position)
            {
                return Err(format!("replay mismatch at {delivered}"));
            }
            delivered += 1;
        }
    }
    if delivered != operations || receipts.len() != operations as usize {
        return Err("receipt or delivery count mismatch".into());
    }
    let replay_seconds = replay_started.elapsed().as_secs_f64();
    drop(events);
    drop(pending);
    session.close().await.map_err(display_error)?;
    sequencer.shutdown().await.map_err(display_error)?;
    let shutdown_started = Instant::now();
    storage.shutdown().await.map_err(display_error)?;
    let shutdown_seconds = shutdown_started.elapsed().as_secs_f64();
    latencies.sort_by(f64::total_cmp);
    Ok(json!({
        "boundary": "local-sequencer-submit",
        "payload_bytes": payload_bytes,
        "operations": operations,
        "max_inflight": window,
        "async_workers": 1,
        "seconds": seconds,
        "admission_seconds": admission_seconds,
        "final_drain_seconds": final_drain_seconds,
        "throughput_includes_final_drain": true,
        "operations_per_second": f64::from(operations) / seconds,
        "submit_latency_p50_us": latencies[latencies.len() / 2],
        "submit_latency_p95_us": latencies[(latencies.len() - 1) * 95 / 100],
        "submit_latency_p99_us": latencies[(latencies.len() - 1) * 99 / 100],
        "replay_seconds": replay_seconds,
        "shutdown_seconds": shutdown_seconds,
        "process_peak_resident_bytes": peak_resident_bytes(),
        "verified_deliveries": delivered,
        "verified_order": true,
        "physical_durability_verified": false,
    }))
}

/// Observes whole-process peak memory on Linux, including warmup and replay rather than only queue state.
fn peak_resident_bytes() -> Option<u64> {
    fs::read_to_string("/proc/self/status")
        .ok()?
        .lines()
        .find_map(|line| line.strip_prefix("VmHWM:"))?
        .split_whitespace()
        .next()?
        .parse::<u64>()
        .ok()?
        .checked_mul(1024)
}

/// Encodes the sequence in a fixed-size payload so replay detects reorder and corruption.
fn payload(index: u32, size: usize) -> Bytes {
    let mut payload = vec![0x5a; size];
    payload[..4].copy_from_slice(&index.to_be_bytes());
    Bytes::from(payload)
}

/// Sums file lengths across the document namespace after shutdown, excluding directory metadata.
/// Memory cells have no files.
fn persisted_bytes(path: &Path) -> Result<u64, String> {
    if !path.exists() {
        return Ok(0);
    }
    fs::read_dir(path)
        .map_err(display_error)?
        .try_fold(0, |total, entry| {
            let entry = entry.map_err(display_error)?;
            let metadata = entry.metadata().map_err(display_error)?;
            Ok(total
                + if metadata.is_dir() {
                    persisted_bytes(&entry.path())?
                } else {
                    metadata.len()
                })
        })
}

/// Normalizes backend errors without adding a dependency to the baseline-compatible binary.
fn display_error(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use sea_core::storage::{CreatedDocument, DocumentId, StorageComponents};
    use sea_memory::MemoryStorageError;
    use tokio::sync::{mpsc, oneshot};

    /// Gates only the measured flush, so shutdown cannot stand in for a skipped drain.
    struct ControlledStorage {
        /// Supplies real document components for submission and replay.
        memory: MemoryStorage,
        /// Hands the test control of the pending flush result.
        flushes: mpsc::UnboundedSender<oneshot::Sender<Result<(), MemoryStorageError>>>,
    }

    #[async_trait::async_trait]
    impl SeaStorage for ControlledStorage {
        type Error = MemoryStorageError;
        type Blobs = <MemoryStorage as SeaStorage>::Blobs;
        type Events = <MemoryStorage as SeaStorage>::Events;
        type Snapshots = <MemoryStorage as SeaStorage>::Snapshots;

        fn durability(&self) -> sea_core::Durability {
            self.memory.durability()
        }

        async fn create_document(
            &self,
        ) -> Result<CreatedDocument<Self::Blobs, Self::Events, Self::Snapshots>, Self::Error>
        {
            self.memory.create_document().await
        }

        async fn open_document(
            &self,
            id: &DocumentId,
        ) -> Result<
            Option<StorageComponents<Self::Blobs, Self::Events, Self::Snapshots>>,
            Self::Error,
        > {
            self.memory.open_document(id).await
        }

        async fn flush(&self) -> Result<(), Self::Error> {
            let (settle, result) = oneshot::channel();
            self.flushes.send(settle).unwrap();
            result.await.unwrap()
        }

        async fn shutdown(&self) -> Result<(), Self::Error> {
            self.memory.shutdown().await
        }
    }

    #[tokio::test]
    async fn measurement_waits_for_final_flush_and_propagates_failure() {
        for outcome in [Ok(()), Err(MemoryStorageError::InconsistentHistory)] {
            let (flushes, mut pending) = mpsc::unbounded_channel();
            let storage = ControlledStorage {
                memory: MemoryStorage::new(),
                flushes,
            };
            let measurement = exercise(storage, 64, 1, 1);
            tokio::pin!(measurement);
            let settle = tokio::select! {
                result = &mut measurement => panic!("measurement skipped flush: {result:?}"),
                flush = pending.recv() => flush.expect("expected a final flush"),
            };
            let held = Instant::now();
            assert!(futures_util::poll!(&mut measurement).is_pending());
            let expected = outcome.as_ref().err().map(ToString::to_string);
            let held_seconds = held.elapsed().as_secs_f64();
            settle.send(outcome).unwrap();
            let result = measurement.await;
            if let Some(error) = expected {
                assert_eq!(result, Err(error));
            } else {
                let row = result.unwrap();
                assert!(row["final_drain_seconds"].as_f64().unwrap() >= held_seconds);
                assert!(row["seconds"].as_f64().unwrap() >= held_seconds);
            }
        }
    }

    #[test]
    fn persisted_size_counts_nested_files_not_directory_metadata() {
        let directory = std::path::PathBuf::from("target")
            .join(format!("pipeline-size-{}", std::process::id()));
        fs::create_dir_all("target").unwrap();
        fs::create_dir(&directory).unwrap();
        let result = {
            assert_eq!(persisted_bytes(&directory.join("absent")).unwrap(), 0);
            fs::create_dir_all(directory.join("document/content")).unwrap();
            fs::write(directory.join("namespace"), [0; 3]).unwrap();
            fs::write(directory.join("document/events"), [0; 17]).unwrap();
            fs::write(directory.join("document/content/blob"), [0; 29]).unwrap();
            persisted_bytes(&directory).unwrap()
        };
        fs::remove_dir_all(directory).unwrap();
        assert_eq!(result, 49);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn bounded_single_session_replays_in_order() {
        for window in [1, 128] {
            for size in [64, 8192] {
                let result = exercise(MemoryStorage::new(), size, window, 257)
                    .await
                    .unwrap();
                assert_eq!(result["verified_deliveries"], 257);
                assert_eq!(result["verified_order"], true);
                let elapsed = result["seconds"].as_f64().unwrap();
                let admission = result["admission_seconds"].as_f64().unwrap();
                let drain = result["final_drain_seconds"].as_f64().unwrap();
                assert!(elapsed + f64::EPSILON >= admission + drain);
                assert_eq!(result["operations_per_second"], json!(257.0 / elapsed));
            }
        }
    }
}
