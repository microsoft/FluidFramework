//! Document components over exclusive journals and hash-addressed immutable content.
//!
//! [`crate::FileStorage`] and [`crate::DurableStorage`] allocate numeric document identities
//! below a canonical namespace and acquire operating-system locks on stable journal sidecars.
//! All components share that opening and its mutation order.
//! Availability handles retain canonical-path provenance but no
//! writer ownership; components and streams retain the opening until dropped.
//!
//! Publication orders immutable content before referencing events and events before snapshots.
//! Recovery validates journal tails and dependencies after storage-owned settled cursors.
//! Events use literal byte offsets, while snapshot traversal remains private to storage. Raw event components keep
//! tree identities opaque, while the composed view resolves availability before publication.
//!
//! Reads initialize lazily, register wakeups under the published-state lock, and preserve
//! exclusive-lower and inclusive-upper archive bounds. Event-batch disk I/O does not hold the
//! state lock. Returned results establish publication.
//! Factory flush waits for buffered writes but does not synchronize them or provide power-loss safety.
//! Creation, recovery, mutations, and historical reads use bounded Tokio blocking workers.
//! Cancellation does not revoke accepted work or release its opening. No mutation is retried automatically.
//! Uncertain writes and failed workers terminate authoritative observations until recovery.

// Run synchronous `_blocking` helpers on the bounded workers, not on the async executor.

pub use crate::journal::FileStorageError;
mod upload;
use crate::{
    atomic_file,
    journal::{FRAME_HEADER, Journal, RECORD_START, frame_end, read_prefix, read_record},
};
use async_trait::async_trait;
use bytes::Bytes;
use futures_util::{Stream, stream, task::AtomicWaker};
#[cfg(debug_assertions)]
use sea_core::blob::BlobHasher;
use sea_core::{
    BlobBody, BlobId, BlobTreeId, BlobTreeNode, BlobTreeNodeId, CONTENT_ID_BYTES, CommittedEvent,
    Durability, Event, EventPosition, MonitoredStream, MonitoredStreamItem,
    MonitoredStreamProgress, MonitoredStreamStatus,
    storage::{
        Archive, ArchiveStream, BlobStore, CreatedDocument, DocumentId, NodePublication,
        ReferenceableStore, SeaStorage, Snapshot, SnapshotArchive, StorageComponents,
        StorageHandle, StorageSurface,
    },
};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, Weak,
        atomic::{AtomicBool, Ordering},
    },
    task::Poll,
};

/// Directory-backed factory; durable mode synchronizes each mutation group and namespace creation.
#[derive(Clone, Debug)]
pub(crate) struct Factory {
    /// Canonical namespace, also used to establish handle provenance across openings.
    root: PathBuf,
    /// Required physical publication policy.
    durable: bool,
    /// Shared filesystem worker budget for all clones of this factory.
    workers: Arc<tokio::sync::Semaphore>,
    /// Weak registrations do not retain idle document ownership.
    openings: Arc<Mutex<Vec<Weak<Opening>>>>,
    /// Shared shutdown admission fence.
    closed: Arc<AtomicBool>,
    /// Retains background failure evidence even after an opening is dropped.
    failed: Arc<AtomicBool>,
    /// Initialization ownership retained through cancellation and shutdown.
    initialization: Arc<tokio::sync::RwLock<()>>,
}

impl Factory {
    /// Opens or creates a document namespace.
    ///
    /// # Errors
    /// Returns filesystem failures, including namespace synchronization failures.
    pub(crate) fn open(root: impl AsRef<Path>, durable: bool) -> Result<Self, FileStorageError> {
        Self::open_with_worker_limit(root, durable, if durable { 32 } else { 4 })
    }

    /// Opens a namespace after validating its shared filesystem concurrency budget.
    pub(crate) fn open_with_worker_limit(
        root: impl AsRef<Path>,
        durable: bool,
        worker_limit: usize,
    ) -> Result<Self, FileStorageError> {
        if worker_limit == 0 || worker_limit > tokio::sync::Semaphore::MAX_PERMITS {
            return Err(FileStorageError::Rejected(
                "invalid filesystem worker limit",
            ));
        }
        fs::create_dir_all(root.as_ref())?;
        let root = fs::canonicalize(root)?;
        // Check both journal kinds before creation or recovery can mutate the namespace.
        for entry in fs::read_dir(&root)? {
            let path = entry?.path();
            if path.extension().is_some_and(|extension| extension == "sea") {
                Journal::check_format(&path)?;
            }
        }
        if durable {
            sync_namespace(&root, |directory| fs::File::open(directory)?.sync_all())?;
        }
        Ok(Self {
            root,
            durable,
            workers: Arc::new(tokio::sync::Semaphore::new(worker_limit)),
            openings: Arc::default(),
            closed: Arc::default(),
            failed: Arc::default(),
            initialization: Arc::default(),
        })
    }

    /// Builds components only after all recovered records satisfy dependency closure.
    fn components(
        &self,
        path: PathBuf,
        mut journal: Journal,
        records: Vec<Vec<u8>>,
    ) -> Result<StorageComponents<FileBlobs, FileEvents, FileSnapshots>, FileStorageError> {
        let workers = self.workers.clone();
        let snapshots_path = path.with_file_name(format!(
            "{}-snapshots.sea",
            path.file_stem().unwrap().to_string_lossy()
        ));
        let (mut snapshots, snapshot_records) = Journal::open(
            &snapshots_path,
            !snapshots_path.try_exists()?,
            journal.durable(),
        )?;
        let content = path.with_extension("content");
        match fs::create_dir(&content) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && content.is_dir() => {
                upload::recover(&content)?;
            }
            Err(error) => return Err(error.into()),
        }
        if journal.durable() {
            fs::File::open(&content)?.sync_all()?;
            fs::File::open(content.parent().unwrap())?.sync_all()?;
        }
        let mut boundary = journal.recovered_from;
        let mut state = State::new(path.clone(), &mut journal, &mut snapshots)?;
        for record in records {
            state.recover_event(&record, boundary)?;
            boundary = frame_end(boundary, record.len() as u64)
                .ok_or(FileStorageError::Corrupt("event recovery boundary"))?;
        }
        journal.remember_tail(state.event_head)?;
        let mut snapshot_offset = snapshots.recovered_from;
        for record in snapshot_records {
            state.recover_snapshot(&record, snapshot_offset)?;
            snapshot_offset = frame_end(snapshot_offset, record.len() as u64)
                .ok_or(FileStorageError::Corrupt("snapshot recovery boundary"))?;
        }
        snapshots.remember_tail(if state.snapshot_end == 8 {
            0
        } else {
            state.snapshot_end - RecordArchive::<SnapshotRecord>::FRAME_SIZE as u64
        })?;
        let pressure = crate::pressure::DurableWritePressure::new();
        let preparation =
            crate::common::PreparationBudget::with_budget(pressure.preparation.clone());
        let durable_executor =
            crate::durable::Executor::with_budget(workers.clone(), pressure.mutations.clone());
        let opening = Arc::new(Opening {
            invalidation: sea_core::storage::InvalidationSource::default(),
            preparation,
            pressure,
            closed: self.closed.clone(),
            factory_failed: self.failed.clone(),
            buffered: (!journal.durable()).then(|| crate::buffered::Executor::new(workers.clone())),
            durable: journal.durable(),
            #[cfg(test)]
            value_fault: Mutex::new(None),
            #[cfg(test)]
            value_syncs: std::sync::atomic::AtomicUsize::new(0),
            path: Arc::new(path),
            journal: Mutex::new(journal),
            snapshots: Mutex::new(snapshots),
            failed: AtomicBool::new(false),
            state: Mutex::new(state),
            durable_executor,
            workers,
        });
        let mut openings = self.openings.lock().unwrap();
        openings.retain(|opening| opening.strong_count() != 0);
        openings.push(Arc::downgrade(&opening));
        drop(openings);
        // Registration precedes the fence check so concurrent shutdown cannot miss this opening.
        if self.closed.load(Ordering::Acquire) {
            opening.pressure.terminate(false);
        }
        Ok(StorageComponents {
            checkpoints: Box::new(FileCheckpoint(opening.clone())),
            blobs: FileBlobs(opening.clone()),
            events: FileEvents(opening.clone()),
            snapshots: FileSnapshots(opening),
        })
    }
}

#[async_trait]
impl SeaStorage for Factory {
    type Error = FileStorageError;
    type Blobs = FileBlobs;
    type Events = FileEvents;
    type Snapshots = FileSnapshots;

    fn durability(&self) -> Durability {
        if self.durable {
            Durability::Durable
        } else {
            Durability::Buffered
        }
    }

    async fn flush(&self) -> Result<(), Self::Error> {
        self.drain(false).await
    }

    async fn shutdown(&self) -> Result<(), Self::Error> {
        self.closed.store(true, Ordering::Release);
        let openings = self
            .openings
            .lock()
            .unwrap()
            .iter()
            .filter_map(Weak::upgrade)
            .collect::<Vec<_>>();
        for opening in openings {
            opening.pressure.terminate(false);
        }
        let _initialization = self.initialization.write().await;
        self.drain(true).await
    }

    async fn create_document(
        &self,
    ) -> Result<CreatedDocument<FileBlobs, FileEvents, FileSnapshots>, Self::Error> {
        let storage = self.clone();
        let initialization = self.initialization.clone().read_owned().await;
        if self.closed.load(Ordering::Acquire) {
            return Err(FileStorageError::Rejected("storage is shut down"));
        }
        crate::common::blocking(self.workers.clone(), move || {
            let _initialization = initialization;
            storage.create_blocking()
        })
        .await
    }

    async fn open_document(
        &self,
        id: &DocumentId,
    ) -> Result<Option<StorageComponents<FileBlobs, FileEvents, FileSnapshots>>, Self::Error> {
        let storage = self.clone();
        let id = id.clone();
        let initialization = self.initialization.clone().read_owned().await;
        if self.closed.load(Ordering::Acquire) {
            return Err(FileStorageError::Rejected("storage is shut down"));
        }
        crate::common::blocking(self.workers.clone(), move || {
            let _initialization = initialization;
            storage.open_blocking(&id)
        })
        .await
    }
}

impl Factory {
    /// Captures retained openings and reports every background failure after draining them.
    async fn drain(&self, close: bool) -> Result<(), FileStorageError> {
        let openings = self
            .openings
            .lock()
            .unwrap()
            .iter()
            .filter_map(Weak::upgrade)
            .collect::<Vec<_>>();
        let mut failed = false;
        if close {
            for opening in &openings {
                opening
                    .invalidation
                    .invalidate(FileStorageError::Rejected("storage is shut down"));
                if let Some(executor) = &opening.buffered {
                    executor.close();
                } else {
                    opening.durable_executor.close();
                }
            }
        }
        for opening in openings {
            if let Some(executor) = &opening.buffered {
                failed |= executor.flush(close).await.is_err();
            } else {
                opening.durable_executor.flush(close).await;
            }
            failed |= opening.failed.load(Ordering::Acquire);
        }
        if failed || self.failed.load(Ordering::Acquire) {
            Err(FileStorageError::Ambiguous)
        } else {
            Ok(())
        }
    }
    /// Allocates and recovers a document entirely on its owning blocking worker.
    fn create_blocking(
        &self,
    ) -> Result<CreatedDocument<FileBlobs, FileEvents, FileSnapshots>, FileStorageError> {
        for ordinal in 1_u64.. {
            let path = self.root.join(format!("{ordinal:016x}.sea"));
            match Journal::open(&path, true, self.durable) {
                Ok((journal, records)) => {
                    if self.durable {
                        fs::File::open(&self.root)?.sync_all()?;
                    }
                    let components = self.components(path, journal, records)?;
                    return Ok(CreatedDocument {
                        id: DocumentId::from_bytes(Bytes::copy_from_slice(&ordinal.to_be_bytes())),
                        components,
                    });
                }
                Err(FileStorageError::Io(error))
                    if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
        Err(FileStorageError::Rejected("document identity exhausted"))
    }

    /// Recovers one exclusive opening without blocking the caller's executor.
    fn open_blocking(
        &self,
        id: &DocumentId,
    ) -> Result<Option<StorageComponents<FileBlobs, FileEvents, FileSnapshots>>, FileStorageError>
    {
        let Ok(bytes) = <[u8; 8]>::try_from(id.as_bytes().as_ref()) else {
            return Ok(None);
        };
        let path = self
            .root
            .join(format!("{:016x}.sea", u64::from_be_bytes(bytes)));
        match Journal::open(&path, false, self.durable) {
            Ok((journal, records)) => self.components(path, journal, records).map(Some),
            Err(FileStorageError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }
}

/// Synchronizes namespace bindings bottom-up without flushing unrelated parent filesystems.
/// Mount configuration is external to the namespace's durability guarantee.
fn sync_namespace(
    root: &Path,
    mut synchronize: impl FnMut(&Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;

    #[cfg(unix)]
    let device = fs::metadata(root)?.dev();
    for ancestor in root.ancestors() {
        #[cfg(unix)]
        if fs::metadata(ancestor)?.dev() != device {
            break;
        }
        synchronize(ancestor)?;
    }
    Ok(())
}

/// Availability evidence scoped to a canonical document path, without writer ownership.
#[derive(Clone, Debug)]
pub struct FileHandle<Identity> {
    /// Persistable identity.
    id: Identity,
    /// Namespace provenance, not an independent writer capability.
    document: Arc<PathBuf>,
}

impl<Identity: Copy + Send + Sync + 'static> StorageHandle for FileHandle<Identity> {
    type Id = Identity;
    fn id(&self) -> Identity {
        self.id
    }
}

/// Shared writer ownership retained by components, reads, and workers, not availability handles.
struct Opening {
    /// Observes existing inbound budgets without retaining this opening.
    pressure: crate::pressure::DurableWritePressure,
    /// Independent terminal observers; callbacks never acquire storage or runtime locks.
    invalidation: sea_core::storage::InvalidationSource<FileStorageError>,
    /// Bounds content validation and encoding before mutation admission.
    preparation: crate::common::PreparationBudget,
    /// Factory lifecycle fence checked before every new mutation.
    closed: Arc<AtomicBool>,
    /// Sticky failure accounting for factory flush and shutdown.
    factory_failed: Arc<AtomicBool>,
    /// Independent process-local admission authority for buffered mode.
    buffered: Option<Arc<crate::buffered::Executor>>,
    /// Publication policy for content and checkpoint files.
    durable: bool,
    /// Injects whole-value publication failures independently of either journal.
    #[cfg(test)]
    value_fault: Mutex<Option<crate::journal::JournalFault>>,
    /// Counts successful whole-value synchronizations without journal writes.
    #[cfg(test)]
    value_syncs: std::sync::atomic::AtomicUsize,
    /// Document provenance for minted handles.
    path: Arc<PathBuf>,
    /// Event append cursor; mutation ordering belongs to the document executor.
    journal: Mutex<Journal>,
    /// Separate fixed-record snapshot log within the same document mutation order.
    snapshots: Mutex<Journal>,
    /// Refuses observations after uncertain I/O or a failed worker.
    failed: AtomicBool,
    /// Published dependency-closed state; event disk I/O never holds this mutex.
    state: Mutex<State>,
    /// Bounded document mutation ordering outside the blocking pool.
    durable_executor: crate::durable::Executor,
    /// Shared bounded file-read and mutation worker capacity.
    workers: Arc<tokio::sync::Semaphore>,
}

impl Drop for Opening {
    fn drop(&mut self) {
        self.pressure.terminate(false);
    }
}

impl Opening {
    /// Publishes a whole value in document order and fails the opening on uncertainty.
    fn write_value(
        &self,
        path: &Path,
        value: atomic_file::Value<'_>,
    ) -> Result<(), FileStorageError> {
        drop(self.lock()?);
        #[cfg(test)]
        let fault = {
            let fault = self.value_fault.lock().unwrap().take();
            if matches!(fault, Some(crate::journal::JournalFault::BeforeWrite)) {
                return Err(FileStorageError::Rejected("injected before write"));
            }
            fault
        };
        let result = (|| {
            #[cfg(test)]
            {
                if matches!(fault, Some(crate::journal::JournalFault::PartialWrite)) {
                    return Err(FileStorageError::Ambiguous);
                }
                if matches!(fault, Some(crate::journal::JournalFault::BeforeSync)) {
                    atomic_file::stage(path, value).map_err(|_| FileStorageError::Ambiguous)?;
                    return Err(FileStorageError::Ambiguous);
                }
            }
            atomic_file::write(path, value, self.durable)?;
            #[cfg(test)]
            {
                if self.durable {
                    self.value_syncs.fetch_add(1, Ordering::Relaxed);
                }
                if matches!(fault, Some(crate::journal::JournalFault::AfterSync)) {
                    return Err(FileStorageError::Ambiguous);
                }
            }
            Ok(())
        })();
        if result.is_err() {
            self.poison();
        }
        result
    }

    /// Keeps content invisible until its complete publication succeeds.
    fn publish_content(
        &self,
        state: &State,
        id: BlobTreeId,
        content: &[u8],
    ) -> Result<(), FileStorageError> {
        let key = Key::Content(id);
        state.unpublished.lock().unwrap().insert(key);
        let result = self.write_value(
            &state.content_path(id),
            atomic_file::Value::Content(content),
        );
        if result.is_ok() || matches!(result, Err(FileStorageError::Rejected(_))) {
            state.unpublished.lock().unwrap().remove(&key);
        }
        result
    }

    /// Tests resident availability using only the short-lived published-state lock.
    fn all_pending(&self, keys: impl IntoIterator<Item = Key>) -> Result<bool, FileStorageError> {
        let state = self.lock()?;
        let pending = state.pending.lock().unwrap();
        Ok(keys.into_iter().all(|key| pending.contains_key(&key)))
    }
    /// Rejects new mutations once factory shutdown or terminal failure has begun.
    fn admission(&self) -> Result<(), FileStorageError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(FileStorageError::Rejected("storage is shut down"));
        }
        drop(self.lock()?);
        Ok(())
    }
    /// Builds a cancellation-independent buffered write with terminal failure signaling.
    fn buffered_task(self: &Arc<Self>, records: Vec<(Key, Bytes)>) -> crate::buffered::Task {
        let opening = self.clone();
        crate::buffered::Task {
            events: matches!(records[0].0, Key::Event(_)),
            records,
            run: Box::new(move |records| {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let state = opening.published()?;
                    match records[0].0 {
                        Key::Content(_) => {
                            for (key, record) in &records {
                                let Key::Content(id) = key else {
                                    unreachable!()
                                };
                                opening.write_value(
                                    &state.content_path(*id),
                                    atomic_file::Value::Content(record),
                                )?;
                            }
                        }
                        Key::Event(_) => {
                            let mut journal = opening.writer()?;
                            let invalid = records.iter().any(|(_, record)| {
                                decode_event(record).is_ok_and(|event| {
                                    event.event.blob_tree.is_some_and(|root| {
                                        !matches!(state.content_path(root).try_exists(), Ok(true))
                                    })
                                })
                            });
                            let payloads = records
                                .iter()
                                .map(|(_, record)| record.as_ref())
                                .collect::<Vec<_>>();
                            journal.append_batch(&payloads)?;
                            let invalid = {
                                let mut published = opening.lock()?;
                                published.invalid_dependency |= invalid;
                                published.invalid_dependency
                            };
                            if !invalid {
                                let Key::Event(position) = records.last().unwrap().0 else {
                                    unreachable!()
                                };
                                journal.remember_tail(position.get())?;
                            }
                        }
                        Key::Snapshot(offset) => {
                            let mut snapshots = opening
                                .snapshots
                                .lock()
                                .map_err(|_| FileStorageError::Ambiguous)?;
                            snapshots.append(&records[0].1)?;
                            snapshots.remember_tail(offset)?;
                        }
                    }
                    let mut pending = state.pending.lock().unwrap();
                    for (key, _) in &records {
                        pending.remove(key);
                    }
                    Ok::<(), FileStorageError>(())
                }));
                if matches!(result, Ok(Ok(()))) {
                    Ok(())
                } else {
                    opening.poison();
                    opening
                        .state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .pending
                        .lock()
                        .unwrap()
                        .clear();
                    Err(FileStorageError::Ambiguous)
                }
            }),
        }
    }
    /// Runs a mutation with cancellation-owned ordering and fail-closed panic handling.
    async fn execute<Output: Send + 'static>(
        self: &Arc<Self>,
        bytes: usize,
        operation: impl FnOnce() -> Result<Output, FileStorageError> + Send + 'static,
    ) -> Result<Output, FileStorageError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(FileStorageError::Rejected("storage is shut down"));
        }
        let opening = self.clone();
        self.durable_executor
            .run(bytes, move || {
                if let Ok(result) =
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(operation))
                {
                    result
                } else {
                    opening.poison();
                    Err(FileStorageError::Ambiguous)
                }
            })
            .await
    }

    /// Isolates file reads without joining the mutation queue.
    async fn query<Output: Send + 'static>(
        self: &Arc<Self>,
        operation: impl FnOnce() -> Result<Output, FileStorageError> + Send + 'static,
    ) -> Result<Output, FileStorageError> {
        crate::common::blocking(self.workers.clone(), operation).await
    }
    /// Fails closed and notifies readers even when a worker panics after cancellation.
    fn poison(&self) {
        self.pressure.terminate(true);
        self.factory_failed.store(true, Ordering::Release);
        self.failed.store(true, Ordering::Release);
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let readers = state.readers();
        drop(state);
        self.invalidation.invalidate(FileStorageError::Ambiguous);
        for reader in readers {
            reader.wake();
        }
    }

    /// Acquires a usable state or refuses uncertain journal observations.
    fn lock(&self) -> Result<MutexGuard<'_, State>, FileStorageError> {
        let state = self.state.lock().map_err(|_| FileStorageError::Ambiguous)?;
        if self.failed.load(Ordering::Acquire)
            || self.journal.is_poisoned()
            || self.snapshots.is_poisoned()
        {
            return Err(FileStorageError::Ambiguous);
        }
        Ok(state)
    }

    /// Copies published bounds without retaining the state lock across filesystem work.
    fn published(&self) -> Result<State, FileStorageError> {
        Ok(self.lock()?.clone())
    }

    /// Acquires the event append cursor within an already ordered mutation.
    fn writer(&self) -> Result<MutexGuard<'_, Journal>, FileStorageError> {
        let journal = self
            .journal
            .lock()
            .map_err(|_| FileStorageError::Ambiguous)?;
        journal.ready()?;
        if self.failed.load(Ordering::Acquire) {
            return Err(FileStorageError::Ambiguous);
        }
        Ok(journal)
    }

    /// Mints evidence only after the caller has established membership.
    fn handle<Identity>(&self, id: Identity) -> FileHandle<Identity> {
        FileHandle {
            id,
            document: self.path.clone(),
        }
    }

    /// Checks document provenance before consulting membership.
    fn compatible<Identity>(&self, handle: &FileHandle<Identity>) -> Result<(), FileStorageError> {
        if handle.document == self.path {
            Ok(())
        } else {
            Err(FileStorageError::Rejected("foreign document handle"))
        }
    }

    /// Reconstructs snapshot handles from already validated retained identities.
    fn snapshot(
        &self,
        position: EventPosition,
        root: BlobTreeId,
    ) -> Snapshot<FileHandle<BlobTreeId>, FileHandle<EventPosition>> {
        Snapshot {
            root: self.handle(root),
            at_event: self.handle(position),
        }
    }
}

/// Journal state is dependency-closed after recovery and immutable except for append.
#[derive(Clone)]
struct State {
    /// Durable values hidden until their atomic publication barriers complete.
    unpublished: Arc<Mutex<std::collections::BTreeSet<Key>>>,
    /// Encoded accepted records not yet available from their final filesystem locations.
    pending: Arc<Mutex<std::collections::BTreeMap<Key, Bytes>>>,
    /// Reserved event byte boundary, independent of the written journal cursor.
    event_end: u64,
    /// Document-local hash namespace and checkpoint destination.
    path: PathBuf,
    /// Independent journal cursor for addressed reads, never shared with the writer.
    event_reader: Arc<Mutex<fs::File>>,
    /// Independent cursor for fixed-width snapshot records.
    snapshot_reader: Arc<Mutex<fs::File>>,
    /// Byte boundary after the last published snapshot record.
    snapshot_end: u64,
    /// Last committed event byte offset, with zero representing an empty archive.
    event_head: u64,
    /// Last application snapshot position, with zero representing no snapshots.
    snapshot_head: u64,
    /// Counts snapshot frame reads for traversal regressions.
    #[cfg(test)]
    snapshot_reads: Arc<std::sync::atomic::AtomicU64>,
    /// Raw event writes with unavailable dependencies must never advance the trusted cursor.
    invalid_dependency: bool,
    /// Weak wake registrations pruned on mutation and reader initialization.
    readers: Vec<Weak<AtomicWaker>>,
}

impl State {
    /// Restores log heads from storage-owned cursors, independently of sequencer state.
    fn new(
        path: PathBuf,
        events: &mut Journal,
        snapshots: &mut Journal,
    ) -> Result<Self, FileStorageError> {
        let mut snapshot_reader = snapshots.reader()?;
        let snapshot_head = if snapshots.last_record_offset == 0 {
            0
        } else {
            let record = read_record(&mut snapshot_reader, snapshots.last_record_offset)?;
            SnapshotRecord::decode(&record)?.position.get()
        };
        let state = Self {
            unpublished: Arc::default(),
            pending: Arc::default(),
            event_end: events.boundary()?,
            path,
            event_reader: Arc::new(Mutex::new(events.reader()?)),
            snapshot_reader: Arc::new(Mutex::new(snapshot_reader)),
            snapshot_end: snapshots.recovered_from,
            event_head: events.last_record_offset,
            snapshot_head,
            #[cfg(test)]
            snapshot_reads: Arc::default(),
            invalid_dependency: false,
            readers: Vec::new(),
        };
        if let Some(head) = nonzero_position(state.event_head) {
            let event = state.event(head)?;
            if event
                .event
                .blob_tree
                .is_some_and(|root| !matches!(state.contains(root), Ok(true)))
            {
                return Err(FileStorageError::Corrupt("event dependency"));
            }
        }
        if let Some(head) = nonzero_position(state.snapshot_head) {
            let root = state
                .snapshot(head)?
                .ok_or(FileStorageError::Corrupt("snapshot head"))?;
            if !state.has_event(head)? || !state.contains(root)? {
                return Err(FileStorageError::Corrupt("snapshot dependency"));
            }
        }
        Ok(state)
    }

    /// Derives immutable content location directly from its identity.
    fn content_path(&self, id: BlobTreeId) -> PathBuf {
        let name: String = id
            .as_bytes()
            .iter()
            .flat_map(|byte| {
                let digits = b"0123456789abcdef";
                [
                    char::from(digits[usize::from(byte >> 4)]),
                    char::from(digits[usize::from(byte & 15)]),
                ]
            })
            .collect();
        self.path.with_extension("content").join(name)
    }

    /// Check the identity against the exact stored bytes, then decode only once.
    fn node(&self, id: BlobTreeNodeId) -> Result<BlobTreeNode, FileStorageError> {
        let key = Key::Content(BlobTreeId::from(id));
        let publication = self.unpublished.lock().unwrap();
        if publication.contains(&key) {
            return Err(FileStorageError::Rejected("missing node"));
        }
        let pending = self.pending.lock().unwrap().get(&key).cloned();
        // The immutable pending overlay was keyed from this encoding at admission.
        let persisted;
        let encoded = if let Some(bytes) = &pending {
            bytes.as_ref()
        } else {
            persisted = fs::read(self.content_path(BlobTreeId::from(id)))
                .map_err(|error| missing_content(error, "missing node"))?;
            persisted.as_slice()
        };
        drop(publication);
        if pending.is_none() && BlobTreeNodeId::for_encoded_bytes(encoded) != id {
            return Err(FileStorageError::Corrupt("addressed node identity"));
        }
        BlobTreeNode::decode(encoded).map_err(|_| FileStorageError::Corrupt("node encoding"))
    }

    /// Fetches an event only when an archive reader requests it.
    fn event(&self, position: EventPosition) -> Result<CommittedEvent, FileStorageError> {
        if position.get() < RECORD_START || position.get() > self.event_head {
            return Err(FileStorageError::Corrupt("missing addressed event"));
        }
        let event = RecordArchive::<CommittedEvent>::new(self).read(position.get())?;
        if event.position != position {
            return Err(FileStorageError::Corrupt("addressed record identity"));
        }
        Ok(event)
    }

    /// Fetches an application snapshot root by its event position.
    fn snapshot(&self, position: EventPosition) -> Result<Option<BlobTreeId>, FileStorageError> {
        Ok(RecordArchive::<SnapshotRecord>::new(self)
            .floor(Some(position))?
            .filter(|record| record.position == position)
            .map(|record| record.root))
    }

    /// Rejects non-record positions without treating numeric ordering as availability.
    fn has_event(&self, position: EventPosition) -> Result<bool, FileStorageError> {
        let offset = position.get();
        if offset < RECORD_START || offset > self.event_head {
            return Ok(false);
        }
        if self
            .pending
            .lock()
            .unwrap()
            .contains_key(&Key::Event(position))
        {
            return Ok(true);
        }
        let mut reader = self
            .event_reader
            .lock()
            .map_err(|_| FileStorageError::Ambiguous)?;
        let Some(prefix) = read_prefix::<EVENT_ID_END>(&mut reader, offset)? else {
            return Ok(false);
        };
        if prefix[0] != EVENT_TAG || u64::from_be_bytes(prefix[1..].try_into().unwrap()) != offset {
            return Ok(false);
        }
        decode_event(&read_record(&mut reader, offset)?)?;
        Ok(true)
    }

    /// Membership implies transitive closure for immutable published nodes.
    fn contains(&self, id: BlobTreeId) -> Result<bool, FileStorageError> {
        let publication = self.unpublished.lock().unwrap();
        if publication.contains(&Key::Content(id)) {
            return Ok(false);
        }
        if self.pending.lock().unwrap().contains_key(&Key::Content(id)) {
            return Ok(true);
        }
        Ok(self.content_path(id).try_exists()?)
    }

    /// Captures live readers to notify after releasing the state mutex.
    fn readers(&mut self) -> Vec<Arc<AtomicWaker>> {
        let mut readers = Vec::new();
        self.readers.retain(|reader| {
            if let Some(reader) = reader.upgrade() {
                readers.push(reader);
                true
            } else {
                false
            }
        });
        readers
    }

    /// Applies an event frame only when its predecessor and dependencies are available.
    fn recover_event(&mut self, record: &[u8], offset: u64) -> Result<(), FileStorageError> {
        let event = decode_event(record)?;
        if event.position.get() != offset || event_previous(record)? != self.event_head {
            return Err(FileStorageError::Corrupt("event position or dependency"));
        }
        if let Some(root) = event.event.blob_tree
            && !self.contains(root)?
        {
            return Err(FileStorageError::Corrupt("event dependency"));
        }
        self.event_head = event.position.get();
        Ok(())
    }

    /// Applies a snapshot frame only when both identities are available and ordered.
    fn recover_snapshot(&mut self, record: &[u8], offset: u64) -> Result<(), FileStorageError> {
        let SnapshotRecord { position, root } = SnapshotRecord::decode(record)?;
        if self.snapshot_head >= position.get()
            || !self.has_event(position)?
            || !self.contains(root)?
        {
            return Err(FileStorageError::Corrupt("snapshot order or dependency"));
        }
        self.snapshot_head = position.get();
        self.snapshot_end = offset + RecordArchive::<SnapshotRecord>::FRAME_SIZE as u64;
        Ok(())
    }
}

/// Pending record identities keep content hashes and the two log coordinates distinct.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Key {
    /// Immutable content addressed by typed hash.
    Content(BlobTreeId),
    /// Physical event offset, also its public archive position.
    Event(EventPosition),
    /// Physical snapshot offset, independent of the referenced event position.
    Snapshot(u64),
}

/// Converts the empty sentinel into an optional event position.
fn nonzero_position(offset: u64) -> Option<EventPosition> {
    (offset != 0).then(|| EventPosition::new(offset))
}

/// A journal record's decoding and pending-record address space.
trait Record: Sized {
    /// Decodes checked frame bytes without performing I/O.
    fn decode(bytes: &[u8]) -> Result<Self, FileStorageError>;
    /// Identifies a pending record at its physical journal offset.
    fn key(offset: u64) -> Key;
    /// Selects the independent file cursor for this record type.
    fn reader(state: &State) -> &Mutex<fs::File>;
}

/// Application snapshot identities, ordered by referenced event position on publication.
struct SnapshotRecord {
    /// Event position represented by the snapshot.
    position: EventPosition,
    /// Immutable snapshot content identity.
    root: BlobTreeId,
}

impl SnapshotRecord {
    /// Payload bytes, excluding the common journal frame header; invariant across all valid snapshots.
    const ENCODED_SIZE: usize = 1 + 8 + CONTENT_ID_BYTES;

    /// Encodes the persisted snapshot identity shared by both publication policies.
    fn encode(position: EventPosition, root: BlobTreeId) -> Vec<u8> {
        let mut record = vec![4];
        record.extend_from_slice(&position.get().to_be_bytes());
        record.extend_from_slice(root.as_bytes());
        record
    }
}

impl Record for SnapshotRecord {
    fn decode(bytes: &[u8]) -> Result<Self, FileStorageError> {
        if bytes.len() != Self::ENCODED_SIZE || bytes[0] != 4 {
            return Err(FileStorageError::Corrupt("snapshot encoding"));
        }
        Ok(Self {
            position: EventPosition::new(u64::from_be_bytes(bytes[1..9].try_into().unwrap())),
            root: BlobTreeId::from_bytes(&bytes[9..]).unwrap(),
        })
    }

    fn key(offset: u64) -> Key {
        Key::Snapshot(offset)
    }

    fn reader(state: &State) -> &Mutex<fs::File> {
        #[cfg(test)]
        state.snapshot_reads.fetch_add(1, Ordering::Relaxed);
        &state.snapshot_reader
    }
}

impl Record for CommittedEvent {
    fn decode(bytes: &[u8]) -> Result<Self, FileStorageError> {
        decode_event(bytes)
    }

    fn key(offset: u64) -> Key {
        Key::Event(EventPosition::new(offset))
    }

    fn reader(state: &State) -> &Mutex<fs::File> {
        &state.event_reader
    }
}

/// Typed access to a published journal prefix and its accepted pending suffix.
struct RecordArchive<'state, RecordType> {
    /// Coherent published bounds with shared pending buffers and file cursors.
    state: &'state State,
    /// Selects decoding and address space without retaining a decoded record.
    record: std::marker::PhantomData<RecordType>,
}

impl<'state, RecordType: Record> RecordArchive<'state, RecordType> {
    /// Borrows a coherent published-state snapshot for addressed reads.
    fn new(state: &'state State) -> Self {
        Self {
            state,
            record: std::marker::PhantomData,
        }
    }

    /// Reads a checked frame from the pending overlay or written journal.
    fn frame(&self, offset: u64) -> Result<Vec<u8>, FileStorageError> {
        let reader = RecordType::reader(self.state);
        if let Some(record) = self
            .state
            .pending
            .lock()
            .unwrap()
            .get(&RecordType::key(offset))
        {
            return Ok(record.to_vec());
        }
        read_record(
            &mut *reader.lock().map_err(|_| FileStorageError::Ambiguous)?,
            offset,
        )
    }

    /// Decodes the record at a known physical frame boundary.
    fn read(&self, offset: u64) -> Result<RecordType, FileStorageError> {
        RecordType::decode(&self.frame(offset)?)
    }
}

// Only snapshots have a fixed stride. Strictly increasing event positions let us
// binary-search their ordinals; variable-width events need lengths and predecessor links.
impl RecordArchive<'_, SnapshotRecord> {
    /// Complete fixed-width frame stride, including common framing.
    const FRAME_SIZE: usize = FRAME_HEADER + SnapshotRecord::ENCODED_SIZE;

    /// Converts a record ordinal to a physical offset without truncating overflow.
    fn offset(ordinal: u64) -> Result<u64, FileStorageError> {
        ordinal
            .checked_mul(Self::FRAME_SIZE as u64)
            .and_then(|offset| offset.checked_add(RECORD_START))
            .ok_or(FileStorageError::Corrupt("record offset overflow"))
    }

    /// Reads a fixed-width record by ordinal rather than public archive position.
    fn read_at_ordinal(&self, ordinal: u64) -> Result<SnapshotRecord, FileStorageError> {
        self.read(Self::offset(ordinal)?)
    }

    /// Validates and counts complete fixed-width records within a published boundary.
    fn record_count(end: u64) -> Result<u64, FileStorageError> {
        let bytes = end
            .checked_sub(RECORD_START)
            .ok_or(FileStorageError::Corrupt("record boundary"))?;
        if !bytes.is_multiple_of(Self::FRAME_SIZE as u64) {
            return Err(FileStorageError::Corrupt("fixed record boundary"));
        }
        Ok(bytes / Self::FRAME_SIZE as u64)
    }

    /// Selects a snapshot by ordered search, or reads the final ordinal for the latest.
    fn floor(
        &self,
        bound: Option<EventPosition>,
    ) -> Result<Option<SnapshotRecord>, FileStorageError> {
        let end = if bound.is_none_or(|bound| bound.get() >= self.state.snapshot_head) {
            Self::record_count(self.state.snapshot_end)?
        } else {
            self.upper_bound(bound)?
        };
        end.checked_sub(1)
            .map(|ordinal| self.read_at_ordinal(ordinal))
            .transpose()
    }

    /// Searches monotonically ordered snapshot positions for the first ordinal above a bound.
    fn upper_bound(&self, bound: Option<EventPosition>) -> Result<u64, FileStorageError> {
        let Some(bound) = bound else { return Ok(0) };
        let mut lower = 0;
        let mut upper = Self::record_count(self.state.snapshot_end)?;
        while lower < upper {
            let middle = lower + (upper - lower) / 2;
            if self.read_at_ordinal(middle)?.position <= bound {
                lower = middle + 1;
            } else {
                upper = middle;
            }
        }
        Ok(lower)
    }
}

impl RecordArchive<'_, CommittedEvent> {
    /// Seeks the next variable-width event using its length or predecessor links.
    fn next(
        &self,
        after: Option<EventPosition>,
    ) -> Result<Option<EventPosition>, FileStorageError> {
        if self.state.event_head == 0
            || after.is_some_and(|after| after.get() >= self.state.event_head)
        {
            return Ok(None);
        }
        let offset = match after {
            None => RECORD_START,
            Some(after) if self.state.has_event(after)? => {
                frame_end(after.get(), self.frame(after.get())?.len() as u64)
                    .ok_or(FileStorageError::Corrupt("event frame boundary"))?
            }
            Some(after) => {
                let mut candidate = self.state.event_head;
                loop {
                    let previous = event_previous(&self.frame(candidate)?)?;
                    if previous <= after.get() {
                        break candidate;
                    }
                    candidate = previous;
                }
            }
        };
        Ok(Some(EventPosition::new(offset)))
    }

    /// Walks predecessor links to select the last event within a public position bound.
    fn floor(
        &self,
        through: Option<EventPosition>,
    ) -> Result<Option<EventPosition>, FileStorageError> {
        let mut candidate = self.state.event_head;
        while candidate != 0 && through.is_some_and(|bound| candidate > bound.get()) {
            candidate = event_previous(&self.frame(candidate)?)?;
        }
        Ok(nonzero_position(candidate))
    }
}

/// Journal record discriminator for an event.
const EVENT_TAG: u8 = 3;
/// End of the event discriminator and physical identity fields.
const EVENT_ID_END: usize = 1 + size_of::<u64>();
/// Event discriminator, identity, predecessor, and optional-tree presence flag.
const EVENT_HEADER_BYTES: usize = EVENT_ID_END + size_of::<u64>() + 1;
/// Largest framed event overhead, used for conservative admission accounting.
const MAX_EVENT_OVERHEAD: usize = FRAME_HEADER + EVENT_HEADER_BYTES + CONTENT_ID_BYTES;

/// Encodes one event identically for buffered reservation and durable append.
fn encode_event(event: &Event, offset: u64, previous: u64) -> Vec<u8> {
    let mut record = vec![EVENT_TAG];
    record.extend_from_slice(&offset.to_be_bytes());
    record.extend_from_slice(&previous.to_be_bytes());
    record.push(u8::from(event.blob_tree.is_some()));
    if let Some(root) = event.blob_tree {
        record.extend_from_slice(root.as_bytes());
    }
    record.extend_from_slice(&event.payload);
    record
}

/// Decodes one event payload after its framing checksum has been verified.
fn decode_event(record: &[u8]) -> Result<CommittedEvent, FileStorageError> {
    if record.len() < EVENT_HEADER_BYTES || record[0] != EVENT_TAG {
        return Err(FileStorageError::Corrupt("event encoding"));
    }
    let position = EventPosition::new(u64::from_be_bytes(
        record[1..EVENT_ID_END].try_into().unwrap(),
    ));
    let body = &record[EVENT_HEADER_BYTES..];
    let (blob_tree, payload) = match record[EVENT_HEADER_BYTES - 1] {
        0 => (None, body),
        1 => {
            let (id, payload) = body
                .split_first_chunk()
                .ok_or(FileStorageError::Corrupt("event tree"))?;
            (Some(BlobTreeId::from(*id)), payload)
        }
        _ => return Err(FileStorageError::Corrupt("event tree")),
    };
    Ok(CommittedEvent {
        position,
        event: Event {
            payload: Bytes::copy_from_slice(payload),
            blob_tree,
        },
    })
}

/// Reads the previous event offset from a validated frame for backward bound selection.
fn event_previous(record: &[u8]) -> Result<u64, FileStorageError> {
    if record.len() < EVENT_HEADER_BYTES || record[0] != EVENT_TAG {
        return Err(FileStorageError::Corrupt("event link"));
    }
    let previous = u64::from_be_bytes(
        record[EVENT_ID_END..EVENT_HEADER_BYTES - 1]
            .try_into()
            .unwrap(),
    );
    let position = u64::from_be_bytes(record[1..EVENT_ID_END].try_into().unwrap());
    if previous >= position {
        return Err(FileStorageError::Corrupt("event link order"));
    }
    Ok(previous)
}

/// Independently usable immutable content component.
#[derive(Clone)]
pub struct FileBlobs(Arc<Opening>);
/// Independently usable ordered event component, with opaque tree identities.
///
/// Appends do not reject unavailable tree identities.
/// Use a composed view to establish dependency availability before publication;
/// dependencies still missing at recovery cause reopening to fail.
#[derive(Clone)]
pub struct FileEvents(Arc<Opening>);
/// Independently usable sparse snapshot component.
#[derive(Clone)]
pub struct FileSnapshots(Arc<Opening>);

impl FileBlobs {
    /// Observes both inbound budgets of this durable document opening.
    ///
    /// Returns `None` for buffered storage, whose queue has a different admission policy.
    /// Capture this handle through `SeaView::blobs()` before moving the view into a sequencer.
    /// The handle does not retain the opening and never reserves capacity.
    #[must_use]
    pub fn write_pressure(&self) -> Option<crate::pressure::DurableWritePressure> {
        self.0.durable.then(|| self.0.pressure.clone())
    }
}

/// Snapshot carrying document-scoped availability evidence for its dependencies.
type FileSnapshot = Snapshot<FileHandle<BlobTreeId>, FileHandle<EventPosition>>;

impl StorageSurface for FileBlobs {
    type Error = FileStorageError;
}
impl StorageSurface for FileEvents {
    type Error = FileStorageError;
}
impl StorageSurface for FileSnapshots {
    type Error = FileStorageError;
}

#[async_trait]
impl ReferenceableStore for FileBlobs {
    type Id = BlobTreeId;
    type Handle = FileHandle<BlobTreeId>;
    async fn resolve(&self, id: Self::Id) -> Result<Option<Self::Handle>, Self::Error> {
        if self.0.all_pending([Key::Content(id)])? {
            return Ok(Some(self.0.handle(id)));
        }
        let component = self.clone();
        self.0.query(move || component.resolve_blocking(id)).await
    }
    async fn ensure_available(&self, handle: &Self::Handle) -> Result<(), Self::Error> {
        self.0.compatible(handle)?;
        if self.0.all_pending([Key::Content(handle.id)])? {
            return Ok(());
        }
        let handle = handle.clone();
        let component = self.clone();
        self.0
            .query(move || component.ensure_available_blocking(&handle))
            .await
    }
}

#[async_trait]
impl BlobStore for FileBlobs {
    async fn put_blob_body(
        &self,
        body: BlobBody,
    ) -> Result<Self::Handle, sea_core::BlobUploadError<Self::Error>> {
        match body {
            BlobBody::Reader { length, reader } if self.0.durable => {
                self.stage_blob(length, reader).await
            }
            other => self
                .put_blob(other.collect().await?)
                .await
                .map_err(sea_core::BlobUploadError::Source),
        }
    }

    async fn put_blob(&self, payload: Bytes) -> Result<Self::Handle, Self::Error> {
        self.0.admission()?;
        let _preparation = self
            .0
            .preparation
            .reserve(payload.len().saturating_mul(3).saturating_add(128))?;
        if self.0.buffered.is_some() {
            let id = BlobTreeId::from(BlobId::for_bytes(&payload));
            if let Some(handle) = self.resolve(id).await? {
                return Ok(handle);
            }
            return self.admit_content(id, payload).await;
        }
        let component = self.clone();
        self.0
            .execute(
                payload.len().saturating_mul(3).saturating_add(128),
                move || component.put_blob_blocking(&payload),
            )
            .await
    }
    async fn get_blob(&self, id: BlobId) -> Result<Bytes, Self::Error> {
        Ok(self.open_blob(id).await?.collect().await?)
    }
    async fn open_blob(&self, id: BlobId) -> Result<BlobBody, Self::Error> {
        let component = self.clone();
        self.0.query(move || component.open_blob_blocking(id)).await
    }
    async fn publish_node(
        &self,
        node: BlobTreeNode,
    ) -> Result<NodePublication<Self::Handle, Self::Error>, Self::Error> {
        self.0.admission()?;
        // A conservative charge for the node, its encoding and bookkeeping.
        let charge = node.encoded_len().saturating_mul(3).saturating_add(128);
        let preparation = self.0.preparation.reserve(charge)?;
        let id = node.id();
        let children_pending = self.0.buffered.is_some()
            && self
                .0
                .all_pending(node.children().iter().copied().map(Key::Content))?;
        if self.0.all_pending([Key::Content(BlobTreeId::from(id))])? {
            return Ok(NodePublication::Stored(self.0.handle(BlobTreeId::from(id))));
        }
        if !children_pending && let Some(handle) = self.resolve(BlobTreeId::from(id)).await? {
            return Ok(NodePublication::Stored(handle));
        }
        if self.0.buffered.is_some() {
            let id = BlobTreeId::from(id);
            let encoded = node.encode();
            if !children_pending {
                let component = self.clone();
                let retained_preparation = preparation.clone();
                if let Some(missing) = self
                    .0
                    .query(move || {
                        let _preparation = retained_preparation;
                        let state = component.0.published()?;
                        for child in node.children() {
                            if !state.contains(*child)? {
                                return Ok(Some(*child));
                            }
                        }
                        Ok(None)
                    })
                    .await?
                {
                    return Ok(NodePublication::Missing(
                        missing,
                        FileStorageError::Rejected("missing node child"),
                    ));
                }
            }
            return self
                .admit_content(id, encoded)
                .await
                .map(NodePublication::Stored);
        }
        let component = self.clone();
        self.0
            .execute(charge, move || component.put_node_blocking(&node, id))
            .await
    }
    async fn get_node(&self, id: BlobTreeNodeId) -> Result<BlobTreeNode, Self::Error> {
        let component = self.clone();
        self.0
            .query(move || component.0.published()?.node(id))
            .await
    }
}

#[async_trait]
impl ReferenceableStore for FileEvents {
    type Id = EventPosition;
    type Handle = FileHandle<EventPosition>;
    async fn resolve(&self, id: Self::Id) -> Result<Option<Self::Handle>, Self::Error> {
        if self.0.all_pending([Key::Event(id)])? {
            return Ok(Some(self.0.handle(id)));
        }
        let component = self.clone();
        self.0.query(move || component.resolve_blocking(id)).await
    }
    async fn ensure_available(&self, handle: &Self::Handle) -> Result<(), Self::Error> {
        self.0.compatible(handle)?;
        if self.0.all_pending([Key::Event(handle.id)])? {
            return Ok(());
        }
        let handle = handle.clone();
        let component = self.clone();
        self.0
            .query(move || component.ensure_available_blocking(&handle))
            .await
    }
}

#[async_trait]
impl Archive for FileEvents {
    fn observe_invalidation(
        &self,
        callback: sea_core::storage::InvalidationCallback<Self::Error>,
    ) -> Option<sea_core::storage::InvalidationRegistration> {
        Some(self.0.invalidation.register(callback))
    }

    type Position = EventPosition;
    type Item = CommittedEvent;
    type Append = Event;
    type AppendResult = FileHandle<EventPosition>;
    async fn append(&self, event: Event) -> Result<Self::AppendResult, Self::Error> {
        self.append_batch(vec![event])
            .await
            .pop()
            .expect("one event produces one result")
    }
    async fn append_batch(
        &self,
        values: Vec<Event>,
    ) -> Vec<Result<Self::AppendResult, Self::Error>> {
        if values.is_empty() {
            return Vec::new();
        }
        if let Err(error) = self.0.admission() {
            return vec![Err(error)];
        }
        let count = values.len();
        let events = self.clone();
        let bytes = values.iter().try_fold(0usize, |total, event| {
            total
                .checked_add(event.payload.len())?
                .checked_add(MAX_EVENT_OVERHEAD)
        });
        let Some(bytes) = bytes else {
            return vec![Err(FileStorageError::Rejected("batch size overflow"))];
        };
        let bytes = bytes
            .saturating_mul(3)
            .saturating_add(values.len().saturating_mul(256));
        if let Some(executor) = &self.0.buffered {
            return match executor
                .admit(bytes, || {
                    let mut state = self.0.lock()?;
                    let mut offset = state.event_end;
                    let mut previous = state.event_head;
                    let mut records = Vec::with_capacity(values.len());
                    let mut handles = Vec::with_capacity(values.len());
                    for event in &values {
                        let position = EventPosition::new(offset);
                        let record = encode_event(event, offset, previous);
                        previous = offset;
                        offset = frame_end(offset, record.len() as u64)
                            .ok_or(FileStorageError::Rejected("event positions exhausted"))?;
                        records.push((Key::Event(position), Bytes::from(record)));
                        handles.push(Ok(self.0.handle(position)));
                    }
                    state.event_head = previous;
                    state.event_end = offset;
                    state
                        .pending
                        .lock()
                        .unwrap()
                        .extend(records.iter().cloned());
                    let readers = state.readers();
                    drop(state);
                    for reader in readers {
                        reader.wake();
                    }
                    Ok((handles, self.0.buffered_task(records)))
                })
                .await
            {
                Ok(results) => results,
                Err(error) => vec![Err(error)],
            };
        }
        match self
            .0
            .execute(bytes, move || Ok(events.append_batch_blocking(&values)))
            .await
        {
            Ok(results) => results,
            Err(FileStorageError::Ambiguous) => (0..count)
                .map(|_| Err(FileStorageError::Ambiguous))
                .collect(),
            Err(error) => vec![Err(error)],
        }
    }
    fn read(
        &self,
        after: Option<EventPosition>,
        stop_after: Option<EventPosition>,
    ) -> ArchiveStream<Self::Item, EventPosition, Self::Error> {
        read(self.0.clone(), after, stop_after, EventCursor)
    }
    async fn head(&self) -> Result<Option<EventPosition>, Self::Error> {
        Ok(nonzero_position(self.0.lock()?.event_head))
    }
}

impl FileEvents {
    /// Settles a whole batch while the blocking worker retains the exclusive opening.
    fn append_batch_blocking(
        &self,
        values: &[Event],
    ) -> Vec<Result<FileHandle<EventPosition>, FileStorageError>> {
        let mut journal = match self.0.writer() {
            Ok(journal) => journal,
            Err(error) => return vec![Err(error)],
        };
        let state = match self.0.published() {
            Ok(state) => state,
            Err(error) => return vec![Err(error)],
        };
        let head = state.event_head;
        let invalid_dependency = values.iter().any(|event| {
            event
                .blob_tree
                .is_some_and(|root| !matches!(state.contains(root), Ok(true)))
        });
        drop(state);
        let mut offset = match journal.boundary() {
            Ok(offset) => offset,
            Err(error) => return vec![Err(error)],
        };
        let mut previous = head;
        let mut records = Vec::with_capacity(values.len());
        for event in values {
            let record = encode_event(event, offset, previous);
            let Some(next) = frame_end(offset, record.len() as u64) else {
                return vec![Err(FileStorageError::Rejected("event positions exhausted"))];
            };
            previous = offset;
            offset = next;
            records.push(record);
        }
        let payloads: Vec<&[u8]> = records.iter().map(Vec::as_slice).collect();
        if let Err(error) = journal.append_batch(&payloads) {
            drop(journal);
            return if matches!(error, FileStorageError::Ambiguous) {
                self.0.poison();
                (0..values.len())
                    .map(|_| Err(FileStorageError::Ambiguous))
                    .collect()
            } else {
                vec![Err(error)]
            };
        }
        let invalid_dependency = self
            .0
            .published()
            .map_or(true, |state| state.invalid_dependency || invalid_dependency);
        if !invalid_dependency && journal.remember_tail(previous).is_err() {
            drop(journal);
            self.0.poison();
            return (0..values.len())
                .map(|_| Err(FileStorageError::Ambiguous))
                .collect();
        }
        let Ok(mut state) = self.0.lock() else {
            drop(journal);
            self.0.poison();
            return (0..values.len())
                .map(|_| Err(FileStorageError::Ambiguous))
                .collect();
        };
        state.invalid_dependency |= invalid_dependency;
        let results = records
            .iter()
            .map(|record| {
                let position =
                    EventPosition::new(u64::from_be_bytes(record[1..9].try_into().unwrap()));
                state.event_head = position.get();
                Ok(self.0.handle(position))
            })
            .collect::<Vec<_>>();
        let readers = state.readers();
        drop(state);
        drop(journal);
        for reader in readers {
            reader.wake();
        }
        results
    }
}

#[async_trait]
impl Archive for FileSnapshots {
    type Position = EventPosition;
    type Item = Snapshot<FileHandle<BlobTreeId>, FileHandle<EventPosition>>;
    type Append = Self::Item;
    type AppendResult = ();
    async fn append(&self, snapshot: Self::Append) -> Result<(), Self::Error> {
        self.0.admission()?;
        if let Some(executor) = &self.0.buffered {
            self.0.compatible(&snapshot.root)?;
            self.0.compatible(&snapshot.at_event)?;
            let component = self.clone();
            let root = snapshot.root.id;
            let position = snapshot.at_event.id;
            if !self
                .0
                .all_pending([Key::Content(root), Key::Event(position)])?
            {
                self.0
                    .query(move || {
                        let state = component.0.published()?;
                        if !state.contains(root)? || !state.has_event(position)? {
                            return Err(FileStorageError::Rejected("snapshot dependency"));
                        }
                        Ok(())
                    })
                    .await?;
            }
            return executor
                .admit(256, || {
                    let mut state = self.0.lock()?;
                    if state.snapshot_head >= position.get() {
                        return Err(FileStorageError::Rejected("snapshot must advance"));
                    }
                    let offset = state.snapshot_end;
                    let end = offset
                        .checked_add(RecordArchive::<SnapshotRecord>::FRAME_SIZE as u64)
                        .ok_or(FileStorageError::Rejected("snapshot positions exhausted"))?;
                    let record = Bytes::from(SnapshotRecord::encode(position, root));
                    let key = Key::Snapshot(offset);
                    state.pending.lock().unwrap().insert(key, record.clone());
                    state.snapshot_end = end;
                    state.snapshot_head = position.get();
                    let readers = state.readers();
                    drop(state);
                    for reader in readers {
                        reader.wake();
                    }
                    Ok(((), self.0.buffered_task(vec![(key, record)])))
                })
                .await;
        }
        let component = self.clone();
        self.0
            .execute(RecordArchive::<SnapshotRecord>::FRAME_SIZE, move || {
                component.append_blocking(&snapshot)
            })
            .await
    }
    fn read(
        &self,
        after: Option<EventPosition>,
        stop_after: Option<EventPosition>,
    ) -> ArchiveStream<Self::Item, EventPosition, Self::Error> {
        read(self.0.clone(), after, stop_after, SnapshotCursor::default())
    }
    async fn head(&self) -> Result<Option<EventPosition>, Self::Error> {
        Ok(nonzero_position(self.0.lock()?.snapshot_head))
    }
}

/// Independent checkpoint authority over the shared document opening.
#[derive(Clone)]
struct FileCheckpoint(Arc<Opening>);

impl std::fmt::Debug for FileCheckpoint {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_tuple("FileCheckpoint")
            .field(&self.0.path)
            .finish()
    }
}

impl StorageSurface for FileCheckpoint {
    type Error = FileStorageError;
}

#[async_trait]
impl sea_core::storage::CheckpointStore for FileCheckpoint {
    async fn checkpoint(&self) -> Result<Option<Bytes>, Self::Error> {
        if let Some(executor) = &self.0.buffered {
            executor.flush(false).await?;
        }
        let component = self.clone();
        self.0.query(move || component.checkpoint_blocking()).await
    }
    async fn publish_checkpoint(&self, checkpoint: Bytes) -> Result<(), Self::Error> {
        self.0.admission()?;
        if checkpoint.is_empty() {
            return Err(FileStorageError::Rejected("empty internal checkpoint"));
        }
        if let Some(executor) = &self.0.buffered {
            let (sender, receiver) = tokio::sync::oneshot::channel();
            let component = self.clone();
            executor
                .admit(
                    checkpoint.len().saturating_mul(2).saturating_add(128),
                    || {
                        drop(self.0.lock()?);
                        Ok((
                            (),
                            crate::buffered::Task {
                                records: Vec::new(),
                                events: false,
                                run: Box::new(move |_| {
                                    let result =
                                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(
                                            || component.publish_checkpoint_blocking(&checkpoint),
                                        ));
                                    if !matches!(result, Ok(Ok(()))) {
                                        component.0.poison();
                                        return Err(FileStorageError::Ambiguous);
                                    }
                                    let _ = sender.send(());
                                    Ok(())
                                }),
                            },
                        ))
                    },
                )
                .await?;
            return receiver.await.map_err(|_| FileStorageError::Ambiguous);
        }
        let component = self.clone();
        self.0
            .execute(
                checkpoint.len().saturating_mul(2).saturating_add(128),
                move || component.publish_checkpoint_blocking(&checkpoint),
            )
            .await
    }
}

#[async_trait]
impl SnapshotArchive for FileSnapshots {
    type BlobHandle = FileHandle<BlobTreeId>;
    type EventHandle = FileHandle<EventPosition>;
    async fn get_snapshot_at(
        &self,
        position: EventPosition,
    ) -> Result<Option<Self::Item>, Self::Error> {
        let component = self.clone();
        self.0
            .query(move || component.get_snapshot_at_blocking(position))
            .await
    }
    async fn latest_at_or_before(
        &self,
        position: Option<EventPosition>,
    ) -> Result<Option<Self::Item>, Self::Error> {
        let component = self.clone();
        self.0
            .query(move || component.latest_at_or_before_blocking(position))
            .await
    }
}

/// A body's independent cursor retains the document lease, including during blocking reads.
struct LeasedBlobFile {
    /// Positioned at the next unread payload byte.
    file: fs::File,
    /// Keeps the sidecar lock alive without retaining a worker permit.
    _opening: Arc<Opening>,
    /// Expected identity, unread length and hash of the bytes read so far.
    #[cfg(debug_assertions)]
    unverified: Option<(BlobId, u64, BlobHasher)>,
}

impl std::io::Read for LeasedBlobFile {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        let count = self.file.read(bytes)?;
        // Storage trusts the file system, so only debug builds check a completely read blob.
        #[cfg(debug_assertions)]
        if let Some((id, mut remaining, mut hasher)) = self.unverified.take() {
            hasher.update(&bytes[..count]);
            remaining -= count as u64;
            if remaining == 0 {
                assert_eq!(
                    hasher.finish(),
                    id,
                    "stored blob does not match its identity"
                );
            } else {
                self.unverified = Some((id, remaining, hasher));
            }
        }
        Ok(count)
    }
}

/// Distinguishes content that was never published from other read failures.
fn missing_content(error: std::io::Error, missing: &'static str) -> FileStorageError {
    if error.kind() == std::io::ErrorKind::NotFound {
        FileStorageError::Rejected(missing)
    } else {
        error.into()
    }
}

impl FileBlobs {
    /// Publishes one immutable pending record in the document's buffered mutation order.
    async fn admit_content(
        &self,
        id: BlobTreeId,
        record: Bytes,
    ) -> Result<FileHandle<BlobTreeId>, FileStorageError> {
        self.0
            .buffered
            .as_ref()
            .unwrap()
            .admit(record.len().saturating_mul(3).saturating_add(128), || {
                let state = self.0.lock()?;
                let key = Key::Content(id);
                state.pending.lock().unwrap().insert(key, record.clone());
                Ok((self.0.handle(id), self.0.buffered_task(vec![(key, record)])))
            })
            .await
    }
    /// Mints a content handle from published membership without reading the payload.
    fn resolve_blocking(
        &self,
        id: BlobTreeId,
    ) -> Result<Option<FileHandle<BlobTreeId>>, FileStorageError> {
        Ok(self.0.published()?.contains(id)?.then(|| self.0.handle(id)))
    }
    /// Revalidates document provenance and content membership, including after reopening.
    fn ensure_available_blocking(
        &self,
        handle: &FileHandle<BlobTreeId>,
    ) -> Result<(), FileStorageError> {
        self.0.compatible(handle)?;
        if self.0.published()?.contains(handle.id)? {
            Ok(())
        } else {
            Err(FileStorageError::Rejected("missing tree"))
        }
    }
    /// Reuses an existing blob or publishes its immutable bytes before minting a handle.
    fn put_blob_blocking(
        &self,
        payload: &[u8],
    ) -> Result<FileHandle<BlobTreeId>, FileStorageError> {
        let id = BlobId::for_bytes(payload);
        let state = self.0.published()?;
        if !state.contains(BlobTreeId::from(id))? {
            self.0
                .publish_content(&state, BlobTreeId::from(id), payload)?;
        }
        Ok(self.0.handle(BlobTreeId::from(id)))
    }
    /// Captures a visible overlay or independent file cursor without hashing published blob bytes.
    fn open_blob_blocking(&self, id: BlobId) -> Result<BlobBody, FileStorageError> {
        let state = self.0.published()?;
        let key = Key::Content(BlobTreeId::from(id));
        let publication = state.unpublished.lock().unwrap();
        if publication.contains(&key) {
            return Err(FileStorageError::Rejected("missing blob"));
        }
        if let Some(payload) = state.pending.lock().unwrap().get(&key) {
            return Ok(BlobBody::Bytes(payload.clone()));
        }
        let file = fs::File::open(state.content_path(BlobTreeId::from(id)))
            .map_err(|error| missing_content(error, "missing blob"))?;
        let length = file.metadata()?.len();
        drop(publication);
        // Empty files never reach the read-time identity check.
        debug_assert!(
            length != 0 || id == BlobId::for_bytes(b""),
            "stored blob does not match its identity"
        );
        Ok(BlobBody::Reader {
            length,
            reader: Box::pin(crate::blob_reader::BlobFileReader::new(
                LeasedBlobFile {
                    file,
                    _opening: self.0.clone(),
                    #[cfg(debug_assertions)]
                    unverified: Some((id, length, BlobHasher::default())),
                },
                self.0.workers.clone(),
                length,
            )),
        })
    }
    /// Rechecks node membership in mutation order and validates children only for new content.
    fn put_node_blocking(
        &self,
        node: &BlobTreeNode,
        id: BlobTreeNodeId,
    ) -> Result<NodePublication<FileHandle<BlobTreeId>, FileStorageError>, FileStorageError> {
        let state = self.0.published()?;
        if !state.contains(BlobTreeId::from(id))? {
            for child in node.children() {
                if !state.contains(*child)? {
                    return Ok(NodePublication::Missing(
                        *child,
                        FileStorageError::Rejected("missing node child"),
                    ));
                }
            }
            self.0
                .publish_content(&state, BlobTreeId::from(id), node.as_bytes())?;
        }
        Ok(NodePublication::Stored(self.0.handle(BlobTreeId::from(id))))
    }
}

impl FileEvents {
    /// Mints an event handle only for an available record, not an arbitrary in-range offset.
    fn resolve_blocking(
        &self,
        id: EventPosition,
    ) -> Result<Option<FileHandle<EventPosition>>, FileStorageError> {
        Ok(self
            .0
            .published()?
            .has_event(id)?
            .then(|| self.0.handle(id)))
    }
    /// Revalidates document provenance and event membership, including after reopening.
    fn ensure_available_blocking(
        &self,
        handle: &FileHandle<EventPosition>,
    ) -> Result<(), FileStorageError> {
        self.0.compatible(handle)?;
        if self.0.published()?.has_event(handle.id)? {
            Ok(())
        } else {
            Err(FileStorageError::Rejected("missing event"))
        }
    }
}

impl FileSnapshots {
    /// Validates dependencies and position advancement before persisting and publishing a snapshot.
    fn append_blocking(&self, snapshot: &FileSnapshot) -> Result<(), FileStorageError> {
        self.0.compatible(&snapshot.root)?;
        self.0.compatible(&snapshot.at_event)?;
        let mut state = self.0.published()?;
        let position = snapshot.at_event.id;
        if !state.contains(snapshot.root.id)? || !state.has_event(position)? {
            return Err(FileStorageError::Rejected("snapshot dependency"));
        }
        if state.snapshot_head >= position.get() {
            return Err(FileStorageError::Rejected("snapshot must advance"));
        }
        let record = SnapshotRecord::encode(position, snapshot.root.id);
        let result = {
            let mut snapshots = self
                .0
                .snapshots
                .lock()
                .map_err(|_| FileStorageError::Ambiguous)?;
            let offset = snapshots.boundary()?;
            snapshots.append(&record).and_then(|()| {
                state.recover_snapshot(&record, offset)?;
                snapshots.remember_tail(offset)
            })
        };
        if let Err(error) = result {
            if matches!(error, FileStorageError::Ambiguous) {
                self.0.poison();
            }
            return Err(error);
        }
        let readers = {
            let mut published = self.0.lock()?;
            published.snapshot_head = state.snapshot_head;
            published.snapshot_end = state.snapshot_end;
            published.readers()
        };
        for reader in readers {
            reader.wake();
        }
        Ok(())
    }
    /// Returns a snapshot only for an exact event-position match, with document-scoped handles.
    fn get_snapshot_at_blocking(
        &self,
        position: EventPosition,
    ) -> Result<Option<FileSnapshot>, FileStorageError> {
        Ok(self
            .0
            .published()?
            .snapshot(position)?
            .map(|root| self.0.snapshot(position, root)))
    }
    /// Selects the last snapshot within an inclusive bound, or the latest when unbounded.
    fn latest_at_or_before_blocking(
        &self,
        position: Option<EventPosition>,
    ) -> Result<Option<FileSnapshot>, FileStorageError> {
        let state = self.0.published()?;
        Ok(RecordArchive::<SnapshotRecord>::new(&state)
            .floor(position)?
            .map(|record| self.0.snapshot(record.position, record.root)))
    }
}

impl FileCheckpoint {
    /// Reads the published checkpoint with checksum validation, ignoring any staged replacement.
    fn checkpoint_blocking(&self) -> Result<Option<Bytes>, FileStorageError> {
        drop(self.0.lock()?);
        Ok(atomic_file::read_checked(&self.0.path.with_extension("checkpoint"))?.map(Bytes::from))
    }
    /// Replaces a nonempty checkpoint independently of journal and content files.
    /// The caller rejects empty payloads before dispatching this worker.
    fn publish_checkpoint_blocking(&self, checkpoint: &[u8]) -> Result<(), FileStorageError> {
        self.0.write_value(
            &self.0.path.with_extension("checkpoint"),
            atomic_file::Value::Metadata(checkpoint),
        )
    }
}

/// Selects and advances records without exposing their layout to the shared stream.
/// The stream owns bounds checks, progress, wakeups, and completion.
trait ArchiveCursor: Send + 'static {
    /// Public item delivered by this archive.
    type Item: Send + 'static;
    /// Selected identity or decoded record retained until delivery.
    type Candidate;
    /// Current public head used to validate initial stream bounds.
    fn head(state: &State) -> Option<EventPosition>;
    /// Last public position within the stream's upper bound.
    fn latest(
        &mut self,
        state: &State,
        stop: Option<EventPosition>,
    ) -> Result<Option<EventPosition>, FileStorageError>;
    /// Selects without advancing, so a progress notification cannot consume an item.
    fn next(
        &mut self,
        state: &State,
        previous: Option<EventPosition>,
    ) -> Result<Option<Self::Candidate>, FileStorageError>;
    /// Public position of a selected candidate, independent of its physical address.
    fn position(candidate: &Self::Candidate) -> EventPosition;
    /// Produces the public item and advances only after successful delivery preparation.
    fn deliver(
        &mut self,
        opening: &Opening,
        state: &State,
        candidate: Self::Candidate,
    ) -> Result<Self::Item, FileStorageError>;
}

/// Variable-width event traversal using public byte-offset positions.
struct EventCursor;

impl ArchiveCursor for EventCursor {
    type Item = CommittedEvent;
    type Candidate = EventPosition;

    fn head(state: &State) -> Option<EventPosition> {
        nonzero_position(state.event_head)
    }

    fn latest(
        &mut self,
        state: &State,
        stop: Option<EventPosition>,
    ) -> Result<Option<EventPosition>, FileStorageError> {
        RecordArchive::<CommittedEvent>::new(state).floor(stop)
    }

    fn next(
        &mut self,
        state: &State,
        previous: Option<EventPosition>,
    ) -> Result<Option<EventPosition>, FileStorageError> {
        RecordArchive::<CommittedEvent>::new(state).next(previous)
    }

    fn position(candidate: &EventPosition) -> EventPosition {
        *candidate
    }

    fn deliver(
        &mut self,
        _: &Opening,
        state: &State,
        position: EventPosition,
    ) -> Result<CommittedEvent, FileStorageError> {
        state.event(position)
    }
}

/// Fixed-width snapshot traversal retaining an ordinal, never a public event position as an offset.
#[derive(Default)]
struct SnapshotCursor {
    /// Next physical record ordinal, initialized once from the exclusive lower bound.
    ordinal: Option<u64>,
    /// Cached finite upper-bound selection; new snapshots cannot enter a validated finite range.
    latest: Option<EventPosition>,
}

impl ArchiveCursor for SnapshotCursor {
    type Item = FileSnapshot;
    type Candidate = SnapshotRecord;

    fn head(state: &State) -> Option<EventPosition> {
        nonzero_position(state.snapshot_head)
    }

    fn latest(
        &mut self,
        state: &State,
        stop: Option<EventPosition>,
    ) -> Result<Option<EventPosition>, FileStorageError> {
        if stop.is_none() {
            return Ok(Self::head(state));
        }
        if let Some(latest) = self.latest {
            return Ok(Some(latest));
        }
        let latest = RecordArchive::<SnapshotRecord>::new(state)
            .floor(stop)?
            .map(|record| record.position);
        self.latest = latest;
        Ok(latest)
    }

    fn next(
        &mut self,
        state: &State,
        previous: Option<EventPosition>,
    ) -> Result<Option<SnapshotRecord>, FileStorageError> {
        let archive = RecordArchive::<SnapshotRecord>::new(state);
        let ordinal = match self.ordinal {
            Some(ordinal) => ordinal,
            None => archive.upper_bound(previous)?,
        };
        self.ordinal = Some(ordinal);
        if ordinal == RecordArchive::<SnapshotRecord>::record_count(state.snapshot_end)? {
            return Ok(None);
        }
        archive.read_at_ordinal(ordinal).map(Some)
    }

    fn position(candidate: &SnapshotRecord) -> EventPosition {
        candidate.position
    }

    fn deliver(
        &mut self,
        opening: &Opening,
        _: &State,
        record: SnapshotRecord,
    ) -> Result<FileSnapshot, FileStorageError> {
        *self
            .ordinal
            .as_mut()
            .expect("snapshot selected before delivery") += 1;
        Ok(opening.snapshot(record.position, record.root))
    }
}

/// Creates a lazy read retaining the opening, with notifications registered under the published-state lock.
#[expect(
    clippy::too_many_lines,
    reason = "Keep the bounded lazy-read state machine together"
)]
fn read<Cursor: ArchiveCursor>(
    opening: Arc<Opening>,
    after: Option<EventPosition>,
    stop: Option<EventPosition>,
    mut cursor: Cursor,
) -> ArchiveStream<Cursor::Item, EventPosition, FileStorageError> {
    let workers = opening.workers.clone();
    let initial = MonitoredStreamProgress {
        previous: after,
        latest_known: after,
        status: MonitoredStreamStatus::StreamingBacklog,
    };
    let observation = Arc::new(Mutex::new(initial));
    let observed = observation.clone();
    let mut previous = after;
    let mut initialized = false;
    let mut finished = false;
    let mut reported = None;
    let empty = matches!((after, stop), (Some(after), Some(stop)) if after >= stop);
    let waker = Arc::new(AtomicWaker::new());
    let source = stream::poll_fn(move |context| {
        if finished {
            return Poll::Ready(None);
        }
        let mut state = match opening.lock() {
            Ok(state) => state,
            Err(error) => {
                finished = true;
                return Poll::Ready(Some(Err(error)));
            }
        };
        waker.register(context.waker());
        let head = Cursor::head(&state);
        if !initialized {
            if !empty
                && (after.is_some_and(|bound| Some(bound) > head)
                    || stop.is_some_and(|bound| Some(bound) > head))
            {
                finished = true;
                return Poll::Ready(Some(Err(FileStorageError::InvalidPosition)));
            }
            initialized = true;
            state.readers.retain(|reader| reader.strong_count() != 0);
            state.readers.push(Arc::downgrade(&waker));
        }
        let state = {
            let snapshot = state.clone();
            drop(state);
            snapshot
        };
        let latest = match cursor.latest(&state, stop) {
            Ok(latest) => latest,
            Err(error) => {
                finished = true;
                return Poll::Ready(Some(Err(error)));
            }
        };
        let next = if empty {
            None
        } else {
            match cursor.next(&state, previous) {
                Ok(next) => next.filter(|candidate| {
                    stop.is_none_or(|stop| Cursor::position(candidate) <= stop)
                }),
                Err(error) => {
                    finished = true;
                    return Poll::Ready(Some(Err(error)));
                }
            }
        };
        let progress = observe(latest, next.as_ref().map(Cursor::position), previous, empty);
        *observed.lock().expect("reader observation lock") = progress.clone();
        if reported.is_none() {
            reported = Some(progress.clone());
            return Poll::Ready(Some(Ok(MonitoredStreamItem::Progress(progress))));
        }
        if let Some(candidate) = next {
            let position = Cursor::position(&candidate);
            let item = match cursor.deliver(&opening, &state, candidate) {
                Ok(item) => item,
                Err(error) => {
                    finished = true;
                    return Poll::Ready(Some(Err(error)));
                }
            };
            previous = Some(position);
            let mut observation = observed.lock().expect("reader observation lock");
            observation.previous = previous;
            if previous == observation.latest_known {
                observation.status = MonitoredStreamStatus::AwaitingNewItems;
            }
            return Poll::Ready(Some(Ok(MonitoredStreamItem::Item(item))));
        }
        if reported.as_ref() != Some(&progress) {
            reported = Some(progress.clone());
            return Poll::Ready(Some(Ok(MonitoredStreamItem::Progress(progress))));
        }
        if stop.is_some() || empty {
            finished = true;
            Poll::Ready(None)
        } else {
            Poll::Pending
        }
    });
    crate::common::blocking_read(
        Box::pin(FileRead {
            source: Box::pin(source),
            observation,
        }),
        workers,
    )
}

/// File reads update delivered position and backlog status atomically on every poll.
struct FileRead<Source> {
    /// Owned lazy source, retaining its exclusive opening.
    source: std::pin::Pin<Box<Source>>,
    /// Latest coherent delivery observation, including newly discovered entries.
    observation: Arc<Mutex<MonitoredStreamProgress<EventPosition>>>,
}

/// Computes an in-range backlog observation from positions selected from one published-state snapshot.
fn observe(
    latest: Option<EventPosition>,
    next: Option<EventPosition>,
    previous: Option<EventPosition>,
    empty: bool,
) -> MonitoredStreamProgress<EventPosition> {
    let latest_known = if empty {
        previous
    } else {
        previous.max(latest)
    };
    let status = if previous == latest_known {
        MonitoredStreamStatus::AwaitingNewItems
    } else if next < latest_known {
        MonitoredStreamStatus::FallenBehind
    } else {
        MonitoredStreamStatus::StreamingBacklog
    };
    MonitoredStreamProgress {
        previous,
        latest_known,
        status,
    }
}

impl<Source, Item> Stream for FileRead<Source>
where
    Source: Stream<Item = Result<MonitoredStreamItem<Item, EventPosition>, FileStorageError>>,
{
    type Item = Source::Item;
    fn poll_next(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
    ) -> Poll<Option<Self::Item>> {
        self.get_mut().source.as_mut().poll_next(context)
    }
}

impl<Source, Item> MonitoredStream for FileRead<Source>
where
    Source: Stream<Item = Result<MonitoredStreamItem<Item, EventPosition>, FileStorageError>>,
{
    type Data = Item;
    type Position = EventPosition;
    type Error = FileStorageError;
    fn progress(&self) -> MonitoredStreamProgress<EventPosition> {
        self.observation
            .lock()
            .expect("reader observation lock")
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::JournalFault;
    use futures_util::{FutureExt, StreamExt};
    use sea_core::BlobTreeIdKind;
    use sea_core::ClassifiedError;
    use std::sync::atomic::{AtomicU64, Ordering};
    /// Prevents collisions between concurrent tests and namespace factories.
    static NEXT_ROOT: AtomicU64 = AtomicU64::new(0);

    #[tokio::test]
    async fn factory_identity_shutdown_and_sticky_failure_are_opening_independent() {
        for durable in [false, true] {
            let root = root();
            let storage = Factory::open(&root, durable).unwrap();
            let cloned = storage.clone();
            let created = storage.create_document().await.unwrap();
            let second = cloned.create_document().await.unwrap();
            assert_ne!(created.id, second.id);
            for id in [
                DocumentId::from_bytes(Bytes::from_static(b"malformed")),
                DocumentId::from_bytes(Bytes::copy_from_slice(&u64::MAX.to_be_bytes())),
            ] {
                assert!(storage.open_document(&id).await.unwrap().is_none());
            }
            let blob = created
                .components
                .blobs
                .put_blob(Bytes::new())
                .await
                .unwrap();
            let event = created
                .components
                .events
                .append(batch_event())
                .await
                .unwrap();
            storage.shutdown().await.unwrap();
            assert!(matches!(
                cloned.create_document().await,
                Err(FileStorageError::Rejected(_))
            ));
            assert!(matches!(
                cloned.open_document(&created.id).await,
                Err(FileStorageError::Rejected(_))
            ));
            assert!(
                created
                    .components
                    .events
                    .append(batch_event())
                    .await
                    .is_err()
            );
            assert!(
                created
                    .components
                    .blobs
                    .put_blob(Bytes::new())
                    .await
                    .is_err()
            );
            assert!(
                created
                    .components
                    .snapshots
                    .append(Snapshot {
                        root: blob,
                        at_event: event
                    })
                    .await
                    .is_err()
            );
            assert!(
                created
                    .components
                    .checkpoints
                    .publish_checkpoint(Bytes::from_static(b"late"))
                    .await
                    .is_err()
            );
            drop((created, second));
            let storage = Factory::open(&root, durable).unwrap();
            let created = storage.create_document().await.unwrap();
            created.components.events.0.poison();
            drop(created);
            assert!(matches!(
                storage.flush().await,
                Err(FileStorageError::Ambiguous)
            ));
            assert!(matches!(
                storage.shutdown().await,
                Err(FileStorageError::Ambiguous)
            ));
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn recovery_validates_semantics_after_framing_has_succeeded() {
        let (root, _storage, created) = create_test_document(true).await;
        let components = &created.components;
        let blob = components.blobs.put_blob(Bytes::new()).await.unwrap();
        let first = components.events.append(batch_event()).await.unwrap();
        let second = components.events.append(batch_event()).await.unwrap();
        components
            .snapshots
            .append(Snapshot {
                root: blob.clone(),
                at_event: first.clone(),
            })
            .await
            .unwrap();
        let opening = &components.events.0;
        let state = opening.published().unwrap();
        let offset = opening.writer().unwrap().boundary().unwrap();
        let missing = BlobTreeId::from(BlobId::for_bytes(b"missing"));
        for (position, previous, tree) in [
            (offset + 1, second.id().get(), None),
            (offset, 0, None),
            (offset, offset, None),
            (offset, second.id().get(), Some(missing)),
        ] {
            let record = encode_event(
                &Event {
                    payload: Bytes::new(),
                    blob_tree: tree,
                },
                position,
                previous,
            );
            assert!(matches!(
                state.clone().recover_event(&record, offset),
                Err(FileStorageError::Corrupt(_))
            ));
        }
        let valid = encode_event(&batch_event(), offset, second.id().get());
        let mut recovered = state.clone();
        recovered.recover_event(&valid, offset).unwrap();
        assert_eq!(recovered.event_head, offset);
        for (position, tree) in [
            (first.id(), blob.id()),
            (EventPosition::new(second.id().get() - 1), blob.id()),
            (second.id(), missing),
        ] {
            let mut record = vec![4];
            record.extend_from_slice(&position.get().to_be_bytes());
            record.extend_from_slice(tree.as_bytes());
            assert!(matches!(
                state.clone().recover_snapshot(&record, state.snapshot_end),
                Err(FileStorageError::Corrupt(_))
            ));
        }
        let mut valid = vec![4];
        valid.extend_from_slice(&second.id().get().to_be_bytes());
        valid.extend_from_slice(blob.id().as_bytes());
        recovered
            .recover_snapshot(&valid, state.snapshot_end)
            .unwrap();
        assert_eq!(recovered.snapshot_head, second.id().get());
        drop(created);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn completed_streams_retain_exclusive_opening_until_dropped() {
        for durable in [false, true] {
            let (root, storage, created) = create_test_document(durable).await;
            let bound = Some(EventPosition::new(1));
            let mut events = created.components.events.read(bound, bound);
            let mut snapshots = created.components.snapshots.read(bound, bound);
            let id = created.id;
            drop(created.components);
            assert!(matches!(
                storage.open_document(&id).await,
                Err(FileStorageError::Busy)
            ));
            while let Some(item) = events.next().await {
                item.unwrap();
            }
            while let Some(item) = snapshots.next().await {
                item.unwrap();
            }
            let workers = storage
                .workers
                .clone()
                .acquire_many_owned(if durable { 32 } else { 4 })
                .await
                .unwrap();
            assert!(matches!(events.next().now_or_never(), Some(None)));
            assert!(matches!(snapshots.next().now_or_never(), Some(None)));
            drop(workers);
            assert!(matches!(
                storage.open_document(&id).await,
                Err(FileStorageError::Busy)
            ));
            drop(events);
            assert!(matches!(
                storage.open_document(&id).await,
                Err(FileStorageError::Busy)
            ));
            drop(snapshots);
            let reopened = storage.open_document(&id).await.unwrap().unwrap();
            drop(reopened);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn read_bounds_use_the_lazy_initialization_head_for_both_archives() {
        for durable in [false, true] {
            let (root, storage, created) = create_test_document(durable).await;
            let components = &created.components;
            let first = EventPosition::new(RECORD_START);
            let mut events = components.events.read(None, Some(first));
            let mut snapshots = components.snapshots.read(None, Some(first));
            let blob = components.blobs.put_blob(Bytes::new()).await.unwrap();
            let event = components.events.append(batch_event()).await.unwrap();
            components
                .snapshots
                .append(Snapshot {
                    root: blob,
                    at_event: event,
                })
                .await
                .unwrap();
            assert!(matches!(
                events.next().await,
                Some(Ok(MonitoredStreamItem::Progress(_)))
            ));
            assert!(matches!(
                events.next().await,
                Some(Ok(MonitoredStreamItem::Item(event))) if event.position == first
            ));
            assert!(matches!(
                snapshots.next().await,
                Some(Ok(MonitoredStreamItem::Progress(_)))
            ));
            assert!(matches!(
                snapshots.next().await,
                Some(Ok(MonitoredStreamItem::Item(snapshot))) if snapshot.at_event.id() == first
            ));
            for (after, stop) in [
                (None, Some(EventPosition::new(first.get() + 1))),
                (Some(EventPosition::new(first.get() + 1)), None),
            ] {
                let mut invalid_events = components.events.read(after, stop);
                let mut invalid_snapshots = components.snapshots.read(after, stop);
                assert!(matches!(
                    invalid_events.next().await,
                    Some(Err(FileStorageError::InvalidPosition))
                ));
                assert!(matches!(
                    invalid_snapshots.next().await,
                    Some(Err(FileStorageError::InvalidPosition))
                ));
                assert!(invalid_events.next().await.is_none());
                assert!(invalid_snapshots.next().await.is_none());
            }
            storage.shutdown().await.unwrap();
            drop((events, snapshots, created));
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn snapshots_reject_foreign_dependencies_and_nonadvancing_positions() {
        for durable in [false, true] {
            let (root, storage, created) = create_test_document(durable).await;
            let other = storage.create_document().await.unwrap();
            let components = &created.components;
            let blob = components.blobs.put_blob(Bytes::new()).await.unwrap();
            let foreign_blob = other.components.blobs.put_blob(Bytes::new()).await.unwrap();
            let first = components.events.append(batch_event()).await.unwrap();
            let second = components.events.append(batch_event()).await.unwrap();
            let foreign_event = other.components.events.append(batch_event()).await.unwrap();
            for (root, at_event) in [(foreign_blob, first.clone()), (blob.clone(), foreign_event)] {
                assert!(matches!(
                    components
                        .snapshots
                        .append(Snapshot { root, at_event })
                        .await,
                    Err(FileStorageError::Rejected("foreign document handle"))
                ));
            }
            assert_eq!(components.snapshots.head().await.unwrap(), None);
            components
                .snapshots
                .append(Snapshot {
                    root: blob.clone(),
                    at_event: second.clone(),
                })
                .await
                .unwrap();
            for at_event in [first, second.clone()] {
                assert!(matches!(
                    components
                        .snapshots
                        .append(Snapshot {
                            root: blob.clone(),
                            at_event,
                        })
                        .await,
                    Err(FileStorageError::Rejected("snapshot must advance"))
                ));
            }
            assert_eq!(
                components.snapshots.head().await.unwrap(),
                Some(second.id())
            );
            storage.shutdown().await.unwrap();
            drop((created, other));
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn pressure_handles_do_not_retain_openings_or_follow_replacements() {
        let (root, storage, created) = create_test_document(true).await;
        let id = created.id.clone();
        let pressure = created.components.blobs.write_pressure().unwrap();
        assert_eq!(pressure.current().unwrap().preparation.bytes, 0);
        drop(created);
        assert!(matches!(
            pressure.current(),
            Err(FileStorageError::Rejected(_))
        ));
        let reopened = storage.open_document(&id).await.unwrap().unwrap();
        let replacement = reopened.blobs.write_pressure().unwrap();
        assert!(replacement.current().is_ok());
        assert!(pressure.wait_below(0, 0).await.is_err());
        storage.shutdown().await.unwrap();
        assert!(replacement.current().is_err());
        drop((reopened, storage));
        fs::remove_dir_all(root).unwrap();

        let (root, storage, created) = create_test_document(false).await;
        assert!(created.components.blobs.write_pressure().is_none());
        drop((created, storage));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn pressure_observes_overlapping_stages_before_worker_and_wakes_on_completion() {
        let (root, storage, created) = create_test_document(true).await;
        let blobs = &created.components.blobs;
        let pressure = blobs.write_pressure().unwrap();
        {
            let workers = storage
                .workers
                .clone()
                .acquire_many_owned(32)
                .await
                .unwrap();
            let payload = Bytes::from_static(b"preparation-pressure");
            let write = blobs.put_blob(payload.clone());
            tokio::pin!(write);
            assert!(futures_util::poll!(&mut write).is_pending());
            let sample = pressure.current().unwrap();
            assert_eq!(sample.preparation.requests, 1);
            assert_eq!(sample.preparation.bytes, payload.len() * 3 + 128);
            assert_eq!(sample.mutations.requests, 1);
            assert_eq!(sample.mutations.bytes, sample.preparation.bytes);
            let waiting = pressure.wait_below(0, 0);
            tokio::pin!(waiting);
            assert!(futures_util::poll!(&mut waiting).is_pending());
            drop(workers);
            write.await.unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(5), waiting)
                .await
                .unwrap()
                .unwrap();
        }
        storage.shutdown().await.unwrap();
        drop((created, storage));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn cancelled_shutdown_terminates_pressure_before_initialization_drains() {
        let (root, storage, created) = create_test_document(true).await;
        let pressure = created.components.blobs.write_pressure().unwrap();
        let retained = created.components.blobs.0.preparation.reserve(1).unwrap();
        let counter = Arc::new(WakeCount(AtomicU64::new(0)));
        let waker = futures_util::task::waker(counter.clone());
        let mut context = std::task::Context::from_waker(&waker);
        let waiting = pressure.wait_below(0, 0);
        tokio::pin!(waiting);
        assert!(waiting.as_mut().poll(&mut context).is_pending());
        {
            let workers = storage
                .workers
                .clone()
                .acquire_many_owned(32)
                .await
                .unwrap();
            let late = storage.create_document();
            tokio::pin!(late);
            assert!(futures_util::poll!(&mut late).is_pending());
            {
                let shutdown = storage.shutdown();
                tokio::pin!(shutdown);
                assert!(futures_util::poll!(&mut shutdown).is_pending());
            }
            assert_eq!(counter.0.load(Ordering::SeqCst), 1);
            assert!(matches!(
                pressure.current(),
                Err(FileStorageError::Rejected(_))
            ));
            assert!(matches!(waiting.await, Err(FileStorageError::Rejected(_))));
            drop(retained);
            assert!(pressure.wait_below(0, 0).await.is_err());
            drop(workers);
            let initialized = late.await.unwrap();
            let late_pressure = initialized.components.blobs.write_pressure().unwrap();
            assert!(matches!(
                late_pressure.current(),
                Err(FileStorageError::Rejected(_))
            ));
            assert!(matches!(
                initialized.components.blobs.put_blob(Bytes::new()).await,
                Err(FileStorageError::Rejected(_))
            ));
        }
        storage.shutdown().await.unwrap();
        drop((created, storage));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn pressure_waiters_receive_terminal_failure_and_shutdown_without_capacity() {
        for poison in [false, true] {
            let (root, storage, created) = create_test_document(true).await;
            let opening = &created.components.blobs.0;
            let pressure = created.components.blobs.write_pressure().unwrap();
            let retained = opening.preparation.reserve(1).unwrap();
            let waiting = pressure.wait_below(0, 0);
            tokio::pin!(waiting);
            assert!(futures_util::poll!(&mut waiting).is_pending());
            if poison {
                opening.poison();
            } else {
                storage.shutdown().await.unwrap();
            }
            let error = tokio::time::timeout(std::time::Duration::from_secs(5), waiting)
                .await
                .unwrap()
                .unwrap_err();
            assert_eq!(
                error.kind(),
                if poison {
                    sea_core::ErrorKind::Ambiguous
                } else {
                    sea_core::ErrorKind::Rejected
                }
            );
            drop(retained);
            assert_eq!(pressure.current().unwrap_err().kind(), error.kind());
            drop((created, storage));
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn independent_invalidation_covers_poison_shutdown_and_late_registration() {
        for durable in [false, true] {
            for poison in [false, true] {
                let (root, storage, created) = create_test_document(durable).await;
                let events = &created.components.events;
                let count = Arc::new(AtomicU64::new(0));
                let observed = count.clone();
                let callback: sea_core::storage::InvalidationCallback<FileStorageError> =
                    Arc::new(move |error| {
                        assert_eq!(
                            error.kind(),
                            if poison {
                                sea_core::ErrorKind::Ambiguous
                            } else {
                                sea_core::ErrorKind::Rejected
                            }
                        );
                        observed.fetch_add(1, Ordering::SeqCst);
                    });
                let registration = events.observe_invalidation(callback.clone()).unwrap();
                if poison {
                    events.0.poison();
                } else {
                    storage.shutdown().await.unwrap();
                }
                assert_eq!(count.load(Ordering::SeqCst), 1);
                let late = events.observe_invalidation(callback).unwrap();
                assert_eq!(count.load(Ordering::SeqCst), 2);
                drop((registration, late, created, storage));
                fs::remove_dir_all(root).unwrap();
            }
        }
    }

    #[tokio::test]
    async fn streamed_upload_publishes_one_compatible_record_and_recovers_abandoned_stages() {
        let (root, storage, created) = create_test_document(true).await;
        let blobs = &created.components.blobs;
        let bytes = Bytes::from(vec![17; 6 * 1024 * 1024 + 3]);
        let id = BlobId::for_bytes(&bytes);
        let body = || BlobBody::Reader {
            length: bytes.len() as u64,
            reader: Box::pin(std::io::Cursor::new(bytes.clone())),
        };
        let (first, second) =
            tokio::join!(blobs.put_blob_body(body()), blobs.put_blob_body(body()));
        for result in [first, second] {
            assert_eq!(result.unwrap().id(), BlobTreeId::from(id));
        }
        let path = blobs
            .0
            .published()
            .unwrap()
            .content_path(BlobTreeId::from(id));
        assert_eq!(fs::read(&path).unwrap(), bytes);
        let directory = path.parent().unwrap();
        let staging = directory.join(".uploads");
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);
        fs::write(staging.join("42"), b"partial").unwrap();
        let pending = directory.join(".upload.pending");
        fs::write(&pending, b"unpublished").unwrap();
        let document = created.id.clone();
        drop(created);
        let reopened = storage.open_document(&document).await.unwrap().unwrap();
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);
        assert!(!pending.try_exists().unwrap());
        assert_eq!(reopened.blobs.get_blob(id).await.unwrap(), bytes);
        drop(reopened);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn streamed_upload_failed_pending_sync_allows_retry() {
        let (root, _storage, created) = create_test_document(true).await;
        let blobs = &created.components.blobs;
        let payload = b"retry";
        let id = BlobTreeId::from(BlobId::for_bytes(payload));
        let body = || BlobBody::Reader {
            length: payload.len() as u64,
            reader: Box::pin(&payload[..]),
        };
        *blobs.0.value_fault.lock().unwrap() = Some(JournalFault::BeforeSync);
        assert!(matches!(
            blobs.put_blob_body(body()).await,
            Err(sea_core::BlobUploadError::Source(FileStorageError::Io(_)))
        ));
        check_upload_cleanup(blobs).await;
        assert!(blobs.resolve(id).await.unwrap().is_none());
        assert_eq!(blobs.put_blob_body(body()).await.unwrap().id(), id);
        drop(created);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn streamed_upload_recovery_respects_publication_boundary() {
        for after_rename in [false, true] {
            let (root, storage, created) = create_test_document(true).await;
            let blobs = &created.components.blobs;
            let payload = b"published";
            let id = BlobId::for_bytes(payload);
            *blobs.0.value_fault.lock().unwrap() = Some(if after_rename {
                JournalFault::AfterSync
            } else {
                JournalFault::BeforeWrite
            });
            let result = blobs
                .put_blob_body(BlobBody::Reader {
                    length: payload.len() as u64,
                    reader: Box::pin(&payload[..]),
                })
                .await;
            let Err(sea_core::BlobUploadError::Source(error)) = result else {
                panic!("publication must not be acknowledged");
            };
            if after_rename {
                assert!(matches!(error, FileStorageError::Ambiguous));
                assert!(matches!(
                    blobs.resolve(BlobTreeId::from(id)).await,
                    Err(FileStorageError::Ambiguous)
                ));
            } else {
                assert!(matches!(error, FileStorageError::Rejected(_)));
                check_upload_cleanup(blobs).await;
            }
            let document = created.id.clone();
            drop(created);
            let reopened = storage.open_document(&document).await.unwrap().unwrap();
            assert_eq!(
                reopened
                    .blobs
                    .resolve(BlobTreeId::from(id))
                    .await
                    .unwrap()
                    .is_some(),
                after_rename
            );
            if after_rename {
                assert_eq!(&reopened.blobs.get_blob(id).await.unwrap()[..], payload);
            }
            drop(reopened);
            fs::remove_dir_all(root).unwrap();
        }
    }

    /// Waits for deferred cleanup to release its charge before checking both staging locations.
    async fn check_upload_cleanup(blobs: &FileBlobs) {
        let pressure = blobs.write_pressure().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), pressure.wait_below(0, 0))
            .await
            .unwrap()
            .unwrap();
        let directory = blobs.0.path.with_extension("content");
        assert_eq!(fs::read_dir(directory.join(".uploads")).unwrap().count(), 0);
        assert!(!directory.join(".upload.pending").try_exists().unwrap());
    }

    #[test]
    fn streamed_upload_can_be_dropped_outside_the_entered_runtime() {
        use tokio::io::AsyncWriteExt as _;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let (root, _storage, created) = runtime.block_on(create_test_document(true));
        let blobs = &created.components.blobs;
        let pressure = blobs.write_pressure().unwrap();
        let (mut source, reader) = tokio::io::duplex(1);
        let mut upload = blobs.put_blob_body(BlobBody::Reader {
            length: 100,
            reader: Box::pin(reader),
        });
        runtime.block_on(async {
            tokio::select! {
                result = &mut upload => panic!("premature upload: {result:?}"),
                result = source.write_all(b"part") => result.unwrap(),
            }
        });
        drop(upload);
        assert_eq!(pressure.current().unwrap().preparation.requests, 1);
        runtime.block_on(check_upload_cleanup(blobs));
        drop(created);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn streamed_upload_cancellation_and_short_input_do_not_publish() {
        use tokio::io::AsyncWriteExt as _;
        let (root, _storage, created) = create_test_document(true).await;
        let blobs = &created.components.blobs;
        let pressure = blobs.write_pressure().unwrap();
        let id = BlobTreeId::from(BlobId::for_bytes(b"short"));
        for cancel in [true, false] {
            let (mut source, reader) = tokio::io::duplex(1);
            let mut upload = blobs.put_blob_body(BlobBody::Reader {
                length: 12 * 1024 * 1024,
                reader: Box::pin(reader),
            });
            tokio::select! {
                result = &mut upload => panic!("premature upload: {result:?}"),
                result = source.write_all(b"short") => result.unwrap(),
            }
            let sample = pressure.current().unwrap();
            assert_eq!(sample.mutations.requests, 0);
            assert!((1..128 * 1024).contains(&sample.preparation.bytes));
            assert_eq!(blobs.0.workers.available_permits(), 32);
            if cancel {
                drop(upload);
            } else {
                drop(source);
                assert!(
                    matches!(upload.await, Err(sea_core::BlobUploadError::Read(error))
                    if error.kind() == std::io::ErrorKind::UnexpectedEof)
                );
            }
            check_upload_cleanup(blobs).await;
            assert!(blobs.resolve(id).await.unwrap().is_none());
        }
        drop(created);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn blob_bodies_retain_independent_extents_and_document_lease() {
        use std::io::Write as _;
        for durable in [false, true] {
            let (root, storage, created) = create_test_document(durable).await;
            let payload = Bytes::from(vec![7; 128 * 1024]);
            let id = BlobId::for_bytes(&payload);
            created
                .components
                .blobs
                .put_blob(payload.clone())
                .await
                .unwrap();
            storage.flush().await.unwrap();
            let path = created
                .components
                .blobs
                .0
                .published()
                .unwrap()
                .content_path(BlobTreeId::from(id));
            let first = created.components.blobs.open_blob(id).await.unwrap();
            let second = created.components.blobs.open_blob(id).await.unwrap();
            assert!(matches!(first, BlobBody::Reader { .. }));
            assert_eq!(first.len(), payload.len() as u64);
            fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap()
                .write_all(b"appended")
                .unwrap();
            let document = created.id.clone();
            drop(created);
            assert!(matches!(
                storage.open_document(&document).await,
                Err(FileStorageError::Busy)
            ));
            let (first, second) = tokio::try_join!(first.collect(), second.collect()).unwrap();
            assert_eq!(first, payload);
            assert_eq!(second, payload);
            let reopened = storage.open_document(&document).await.unwrap().unwrap();
            let shortened = reopened.blobs.open_blob(id).await.unwrap();
            fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_len(1)
                .unwrap();
            assert_eq!(
                shortened.collect().await.unwrap_err().kind(),
                std::io::ErrorKind::UnexpectedEof
            );
            drop((reopened, storage));
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn opened_file_bodies_finish_after_shutdown_or_poison() {
        for poison in [false, true] {
            let (root, storage, created) = create_test_document(true).await;
            let blobs = &created.components.blobs;
            let payload = Bytes::from_static(b"retained");
            blobs.put_blob(payload.clone()).await.unwrap();
            let body = blobs.open_blob(BlobId::for_bytes(&payload)).await.unwrap();
            if poison {
                blobs.0.poison();
            } else {
                storage.shutdown().await.unwrap();
            }
            assert_eq!(body.collect().await.unwrap(), payload);
            drop(created);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn blob_open_requires_a_visible_published_file() {
        for durable in [false, true] {
            let (root, storage, created) = create_test_document(durable).await;
            let blobs = &created.components.blobs;
            let id = BlobId::for_bytes(b"");
            blobs.put_blob(Bytes::new()).await.unwrap();
            storage.flush().await.unwrap();
            assert!(blobs.get_blob(id).await.unwrap().is_empty());
            let state = blobs.0.published().unwrap();
            let key = Key::Content(BlobTreeId::from(id));
            let path = state.content_path(BlobTreeId::from(id));
            state.unpublished.lock().unwrap().insert(key);
            assert!(matches!(
                blobs.open_blob(id).await,
                Err(FileStorageError::Rejected("missing blob"))
            ));
            state.unpublished.lock().unwrap().remove(&key);
            fs::remove_file(&path).unwrap();
            assert!(matches!(
                blobs.open_blob(id).await,
                Err(FileStorageError::Rejected("missing blob"))
            ));
            if !durable {
                state
                    .pending
                    .lock()
                    .unwrap()
                    .insert(key, Bytes::from_static(b"overlay"));
                let body = blobs.open_blob(id).await.unwrap();
                assert!(matches!(body, BlobBody::Bytes(_)));
                assert_eq!(body.collect().await.unwrap(), b"overlay"[..]);
                state.pending.lock().unwrap().remove(&key);
            }
            drop((created, storage));
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn stalled_blob_bodies_leave_one_worker_available_for_events_and_mutations() {
        use tokio::io::AsyncReadExt as _;
        for durable in [false, true] {
            let root = root();
            let storage = Factory::open_with_worker_limit(&root, durable, 1).unwrap();
            let created = storage.create_document().await.unwrap();
            let payload = Bytes::from(vec![7; 128 * 1024]);
            let id = BlobId::for_bytes(&payload);
            created.components.blobs.put_blob(payload).await.unwrap();
            storage.flush().await.unwrap();
            let idle = created.components.blobs.open_blob(id).await.unwrap();
            let active = created.components.blobs.open_blob(id).await.unwrap();
            let (mut writer, mut receiver) = tokio::io::duplex(1);
            let copying = tokio::spawn(async move { active.copy_to(&mut writer).await });
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                receiver.read_exact(&mut [0]).await.unwrap();
                let event = created
                    .components
                    .events
                    .append(batch_event())
                    .await
                    .unwrap();
                storage.flush().await.unwrap();
                let mut history = created.components.events.read(None, Some(event.id()));
                let mut positions = Vec::new();
                while let Some(item) = history.next().await {
                    if let MonitoredStreamItem::Item(item) = item.unwrap() {
                        positions.push(item.position);
                    }
                }
                assert_eq!(positions, vec![event.id()]);
            })
            .await
            .unwrap();
            assert!(!copying.is_finished());
            copying.abort();
            assert!(copying.await.unwrap_err().is_cancelled());
            drop((idle, receiver, created));
            let permit = storage.workers.clone().acquire_owned().await.unwrap();
            drop(permit);
            drop(storage);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn checkpoint_reads_check_the_checksum() {
        for durable in [false, true] {
            let (root, storage, created) = create_test_document(durable).await;
            created
                .components
                .checkpoints
                .publish_checkpoint(Bytes::from_static(b"metadata"))
                .await
                .unwrap();
            let path = created.components.blobs.0.path.with_extension("checkpoint");
            let mut bytes = fs::read(&path).unwrap();
            bytes[0] ^= 1;
            fs::write(path, bytes).unwrap();
            assert!(matches!(
                created.components.checkpoints.checkpoint().await,
                Err(FileStorageError::Corrupt("atomic value checksum"))
            ));
            drop((created, storage));
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn worker_limits_are_shared_and_policy_specific() {
        for (durable, expected) in [(false, 4), (true, 32)] {
            let root = root();
            let factory = Factory::open(&root, durable).unwrap();
            assert_eq!(factory.workers.available_permits(), expected);
            drop(factory);
            let factory = Factory::open_with_worker_limit(&root, durable, 2).unwrap();
            let cloned = factory.clone();
            let permits = factory.workers.try_acquire_many(2).unwrap();
            assert!(cloned.workers.try_acquire().is_err());
            drop(permits);
            assert_eq!(cloned.workers.available_permits(), 2);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn worker_limits_reject_invalid_configuration_before_namespace_creation() {
        let root = root();
        for limit in [0, usize::MAX] {
            assert!(matches!(
                crate::FileStorage::open_with_worker_limit(&root, limit),
                Err(FileStorageError::Rejected(_))
            ));
            assert!(matches!(
                crate::DurableStorage::open_with_worker_limit(&root, limit),
                Err(FileStorageError::Rejected(_))
            ));
            assert!(!root.exists());
        }
    }

    /// Counts actual wake notifications independently of eager manual polling.
    struct WakeCount(AtomicU64);
    impl futures_util::task::ArcWake for WakeCount {
        fn wake_by_ref(arc_self: &Arc<Self>) {
            arc_self.0.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Blocks one journal write with a bounded watchdog so executor stalls fail instead of hang.
    fn block_write(
        events: &FileEvents,
        panic: bool,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        std::sync::mpsc::Sender<()>,
    ) {
        let (entered, entered_receiver) = tokio::sync::oneshot::channel();
        let (release, release_receiver) = std::sync::mpsc::channel();
        events.0.writer().unwrap().before_sync = Some(Box::new(move || {
            entered.send(()).unwrap();
            release_receiver
                .recv_timeout(std::time::Duration::from_secs(5))
                .expect("executor must release the blocked writer");
            assert!(!panic, "injected worker panic after writing");
        }));
        (entered_receiver, release)
    }

    /// Supplies the same payload for single-event and batch tests.
    fn batch_event() -> Event {
        Event {
            payload: Bytes::from_static(b"batch"),
            blob_tree: None,
        }
    }

    /// Provides identical payloads so batch ordering does not depend on content identity.
    fn batch() -> Vec<Event> {
        vec![batch_event(); 2]
    }

    #[test]
    fn event_codec_preserves_wire_layout_with_and_without_tree() {
        let blob = BlobId::for_bytes(b"root");
        for blob_tree in [None, Some(BlobTreeId::from(blob))] {
            let event = Event {
                payload: Bytes::from_static(b"payload"),
                blob_tree,
            };
            let record = encode_event(&event, 100, 8);
            let mut expected = vec![3];
            expected.extend_from_slice(&100_u64.to_be_bytes());
            expected.extend_from_slice(&8_u64.to_be_bytes());
            expected.push(u8::from(blob_tree.is_some()));
            if blob_tree.is_some() {
                expected.extend_from_slice(blob.as_bytes());
            }
            expected.extend_from_slice(b"payload");
            assert_eq!(record, expected);
            let decoded = decode_event(&record).unwrap();
            assert_eq!(decoded.position, EventPosition::new(100));
            assert_eq!(decoded.event, event);
            assert_eq!(event_previous(&record).unwrap(), 8);
            assert_eq!(
                record.len(),
                event.payload.len() + if blob_tree.is_some() { 50 } else { 18 }
            );
        }
        assert_eq!(MAX_EVENT_OVERHEAD, 98);
        for length in 0..EVENT_HEADER_BYTES {
            assert!(decode_event(&vec![EVENT_TAG; length]).is_err());
        }
    }

    #[tokio::test]
    async fn recovery_rejects_records_from_other_storage_surfaces() {
        let root = root();
        let storage = Factory::open(&root, true).unwrap();
        let mut event_record = vec![3];
        event_record.extend_from_slice(&8_u64.to_be_bytes());
        event_record.extend_from_slice(&0_u64.to_be_bytes());
        event_record.push(0);
        let mut snapshot_record = vec![4];
        snapshot_record.extend_from_slice(&8_u64.to_be_bytes());
        snapshot_record.extend_from_slice(BlobId::for_bytes(b"root").as_bytes());
        for snapshot_log in [false, true] {
            for record in [
                vec![1],
                if snapshot_log {
                    event_record.clone()
                } else {
                    snapshot_record.clone()
                },
            ] {
                let created = storage.create_document().await.unwrap();
                let opening = &created.components.events.0;
                if snapshot_log {
                    opening.snapshots.lock().unwrap().append(&record).unwrap();
                } else {
                    opening.writer().unwrap().append(&record).unwrap();
                }
                drop(created.components);
                assert!(matches!(
                    storage.open_document(&created.id).await,
                    Err(FileStorageError::Corrupt(_))
                ));
            }
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn checkpoint_failure_poisoning_and_recovery_are_document_owned() {
        for fault in [
            JournalFault::BeforeWrite,
            JournalFault::PartialWrite,
            JournalFault::BeforeSync,
            JournalFault::AfterSync,
        ] {
            let (root, storage, created) = create_test_document(true).await;
            let components = &created.components;
            components
                .checkpoints
                .publish_checkpoint(Bytes::from_static(b"old"))
                .await
                .unwrap();
            *components.events.0.value_fault.lock().unwrap() = Some(fault);
            let result = components
                .checkpoints
                .publish_checkpoint(Bytes::from_static(b"new"))
                .await;
            assert!(components.events.0.journal.lock().unwrap().ready().is_ok());
            if matches!(fault, JournalFault::BeforeSync) {
                let pending = components
                    .events
                    .0
                    .path
                    .with_extension("checkpoint.pending");
                assert_eq!(
                    atomic_file::read_checked(&pending).unwrap().unwrap(),
                    b"new"
                );
            }
            if matches!(fault, JournalFault::BeforeWrite) {
                assert!(matches!(result, Err(FileStorageError::Rejected(_))));
                assert_eq!(
                    components.checkpoints.checkpoint().await.unwrap().unwrap(),
                    b"old"[..]
                );
                assert_eq!(components.events.head().await.unwrap(), None);
            } else {
                assert!(matches!(result, Err(FileStorageError::Ambiguous)));
                assert!(matches!(
                    components.events.head().await,
                    Err(FileStorageError::Ambiguous)
                ));
                assert!(matches!(
                    components.checkpoints.checkpoint().await,
                    Err(FileStorageError::Ambiguous)
                ));
            }
            drop(created.components);
            let recovered = storage.open_document(&created.id).await.unwrap().unwrap();
            let expected = if matches!(fault, JournalFault::AfterSync) {
                b"new"
            } else {
                b"old"
            };
            assert_eq!(
                recovered.checkpoints.checkpoint().await.unwrap().unwrap(),
                expected[..]
            );
            assert_eq!(recovered.events.0.writer().unwrap().cursor_writes, 0);
            assert_eq!(
                recovered.events.0.snapshots.lock().unwrap().cursor_writes,
                0
            );
            drop(recovered);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn empty_checkpoints_reject_before_worker_dispatch_without_replacing_state() {
        for durable in [false, true] {
            let (root, storage, created) = create_test_document(durable).await;
            let components = &created.components;
            components
                .checkpoints
                .publish_checkpoint(Bytes::from_static(b"retained"))
                .await
                .unwrap();
            let path = components.events.0.path.with_extension("checkpoint");
            let published = fs::read(&path).unwrap();
            let workers = storage
                .workers
                .clone()
                .acquire_many_owned(if durable { 32 } else { 4 })
                .await
                .unwrap();
            assert!(matches!(
                components
                    .checkpoints
                    .publish_checkpoint(Bytes::new())
                    .now_or_never()
                    .expect("empty checkpoint must reject before waiting for a worker"),
                Err(FileStorageError::Rejected("empty internal checkpoint"))
            ));
            assert_eq!(fs::read(&path).unwrap(), published);
            assert_eq!(components.events.head().await.unwrap(), None);
            assert_eq!(components.snapshots.head().await.unwrap(), None);
            drop(workers);
            assert_eq!(
                components.checkpoints.checkpoint().await.unwrap(),
                Some(Bytes::from_static(b"retained"))
            );
            drop(created.components);
            let reopened = storage.open_document(&created.id).await.unwrap().unwrap();
            assert_eq!(
                reopened.checkpoints.checkpoint().await.unwrap(),
                Some(Bytes::from_static(b"retained"))
            );
            drop(reopened);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn snapshot_reads_are_linear_and_bounded_lookups_are_logarithmic() {
        let (root, storage, created) = create_test_document(false).await;
        let components = created.components;
        let blob = components
            .blobs
            .put_blob(Bytes::from_static(b"snapshot"))
            .await
            .unwrap();
        let mut positions = Vec::new();
        for _ in 0..128 {
            let event = components.events.append(batch_event()).await.unwrap();
            positions.push(event.id());
            components
                .snapshots
                .append(Snapshot {
                    root: blob.clone(),
                    at_event: event,
                })
                .await
                .unwrap();
        }
        storage.flush().await.unwrap();
        let reads = components.events.0.published().unwrap().snapshot_reads;
        reads.store(0, Ordering::Relaxed);
        let mut stream = components.snapshots.read(None, positions.last().copied());
        let mut delivered = Vec::new();
        while let Some(item) = stream.next().await {
            if let MonitoredStreamItem::Item(snapshot) = item.unwrap() {
                delivered.push(snapshot.at_event.id());
            }
        }
        assert_eq!(delivered, positions);
        assert!(reads.load(Ordering::Relaxed) <= 130);
        reads.store(0, Ordering::Relaxed);
        assert_eq!(
            components
                .snapshots
                .latest_at_or_before(Some(positions[5]))
                .await
                .unwrap()
                .unwrap()
                .at_event
                .id(),
            positions[5]
        );
        assert!(reads.load(Ordering::Relaxed) <= 9);
        reads.store(0, Ordering::Relaxed);
        assert_eq!(
            components
                .snapshots
                .latest_at_or_before(None)
                .await
                .unwrap()
                .unwrap()
                .at_event
                .id(),
            positions[127]
        );
        assert_eq!(reads.load(Ordering::Relaxed), 1);
        reads.store(0, Ordering::Relaxed);
        let mut bounded = components.snapshots.read(
            Some(EventPosition::new(positions[5].get() + 1)),
            Some(EventPosition::new(positions[11].get() + 1)),
        );
        let mut selected = Vec::new();
        while let Some(item) = bounded.next().await {
            if let MonitoredStreamItem::Item(snapshot) = item.unwrap() {
                selected.push(snapshot.at_event.id());
            }
        }
        assert_eq!(selected, positions[6..12]);
        assert!(reads.load(Ordering::Relaxed) <= 25);
        drop(bounded);
        drop((stream, components));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn fixed_snapshot_layout_matches_encoding_and_checks_ordinal_arithmetic() {
        for root in [
            BlobTreeId::from(BlobId::for_bytes(b"root")),
            BlobTreeId::from(BlobTreeNode::default().id()),
        ] {
            let position = EventPosition::new(137);
            let mut encoded = vec![4];
            encoded.extend_from_slice(&position.get().to_be_bytes());
            encoded.extend_from_slice(root.as_bytes());
            assert_eq!(encoded.len(), SnapshotRecord::ENCODED_SIZE);
            let decoded = SnapshotRecord::decode(&encoded).unwrap();
            assert_eq!(decoded.position, position);
            assert_eq!(decoded.root, root);
            for length in 0..encoded.len() {
                assert!(SnapshotRecord::decode(&encoded[..length]).is_err());
            }
            encoded.push(0);
            assert!(SnapshotRecord::decode(&encoded).is_err());
        }
        assert_eq!(
            RecordArchive::<SnapshotRecord>::offset(0).unwrap(),
            RECORD_START
        );
        let end = RecordArchive::<SnapshotRecord>::offset(128).unwrap();
        assert_eq!(
            RecordArchive::<SnapshotRecord>::record_count(end).unwrap(),
            128
        );
        assert_eq!(
            RecordArchive::<SnapshotRecord>::record_count(RECORD_START).unwrap(),
            0
        );
        assert!(RecordArchive::<SnapshotRecord>::record_count(RECORD_START - 1).is_err());
        assert!(RecordArchive::<SnapshotRecord>::record_count(end - 1).is_err());
        assert!(RecordArchive::<SnapshotRecord>::offset(u64::MAX).is_err());
    }

    #[tokio::test]
    async fn byte_offset_bounds_and_snapshot_lookup_survive_reopen_without_checkpoint() {
        let (root, storage, created) = create_test_document(true).await;
        let id = created.id;
        let components = created.components;
        let blob = components
            .blobs
            .put_blob(Bytes::from_static(b"state"))
            .await
            .unwrap();
        let mut positions = Vec::new();
        for size in [1, 137, 7, 310] {
            let event = components
                .events
                .append(Event {
                    payload: Bytes::from(vec![42; size]),
                    blob_tree: Some(blob.id()),
                })
                .await
                .unwrap();
            components
                .snapshots
                .append(Snapshot {
                    root: blob.clone(),
                    at_event: event.clone(),
                })
                .await
                .unwrap();
            positions.push(event.id());
        }
        drop(components);
        let components = storage.open_document(&id).await.unwrap().unwrap();
        assert_eq!(components.checkpoints.checkpoint().await.unwrap(), None);
        let between = EventPosition::new(positions[1].get() + 1);
        assert!(components.events.resolve(between).await.unwrap().is_none());
        assert!(
            components
                .snapshots
                .get_snapshot_at(between)
                .await
                .unwrap()
                .is_none()
        );
        let exact = components
            .snapshots
            .get_snapshot_at(positions[1])
            .await
            .unwrap()
            .unwrap();
        assert_eq!(exact.at_event.id(), positions[1]);
        assert_eq!(exact.root.id(), blob.id());
        let mut events = components.events.read(Some(between), Some(positions[3]));
        let mut delivered = Vec::new();
        while let Some(item) = events.next().await {
            if let MonitoredStreamItem::Item(event) = item.unwrap() {
                delivered.push(event.position);
            }
        }
        assert_eq!(delivered, positions[2..]);
        for (bound, expected) in [
            (None, Some(positions[3])),
            (Some(between), Some(positions[1])),
            (Some(EventPosition::new(7)), None),
        ] {
            assert_eq!(
                components
                    .snapshots
                    .latest_at_or_before(bound)
                    .await
                    .unwrap()
                    .map(|snapshot| snapshot.at_event.id()),
                expected
            );
        }
        drop((events, components));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn event_resolution_checks_the_entire_frame_after_a_matching_prefix() {
        let (root, storage, created) = create_test_document(true).await;
        let events = &created.components.events;
        let first = events.append(batch_event()).await.unwrap();
        let second = events.append(batch_event()).await.unwrap();
        let path = events.0.path.clone();
        drop(created.components);
        let mut bytes = fs::read(&*path).unwrap();
        bytes[usize::try_from(second.id().get()).unwrap() - 1] ^= 1;
        fs::write(&*path, bytes).unwrap();
        let reopened = storage.open_document(&created.id).await.unwrap().unwrap();
        assert_eq!(reopened.events.head().await.unwrap(), Some(second.id()));
        assert!(matches!(
            reopened.events.resolve(first.id()).await,
            Err(FileStorageError::Corrupt(_))
        ));
        drop(reopened);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn node_reads_check_the_identity_and_layout() {
        for durable in [false, true] {
            let (root, _storage, created) = create_test_document(durable).await;
            let blobs = &created.components.blobs;
            for (address, content) in [
                (BlobTreeNode::default().id(), &[1; 32][..]),
                (BlobTreeNodeId::for_encoded_bytes(&[1; 31]), &[1; 31][..]),
            ] {
                let path = blobs.0.published().unwrap().content_path(address.into());
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                atomic_file::write(&path, atomic_file::Value::Content(content), durable).unwrap();
                assert!(matches!(
                    blobs.get_node(address).await,
                    Err(FileStorageError::Corrupt(_))
                ));
            }
            drop(created);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn debug_builds_check_completely_read_blobs() {
        let (root, _storage, created) = create_test_document(true).await;
        let blobs = &created.components.blobs;
        let id = BlobId::for_bytes(b"payload");
        let path = blobs.0.published().unwrap().content_path(id.into());
        blobs
            .put_blob(Bytes::from_static(b"payload"))
            .await
            .unwrap();
        assert_eq!(blobs.get_blob(id).await.unwrap(), b"payload"[..]);
        for content in [&b"Payload"[..], b"pay", b""] {
            fs::write(&path, content).unwrap();
            assert!(blobs.get_blob(id).await.is_err());
        }
        // A mismatch fails only its own read.
        fs::write(&path, b"payload").unwrap();
        assert_eq!(blobs.get_blob(id).await.unwrap(), b"payload"[..]);
        drop(created);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn direct_reopen_keeps_history_lazy_and_checkpoint_size_independent() {
        let (root, storage, created) = create_test_document(true).await;
        let id = created.id;
        let blob = created
            .components
            .blobs
            .put_blob(Bytes::from_static(b"old payload"))
            .await
            .unwrap();
        for _ in 0..520 {
            created
                .components
                .events
                .append(batch_event())
                .await
                .unwrap();
        }
        created
            .components
            .checkpoints
            .publish_checkpoint(Bytes::from_static(b"internal"))
            .await
            .unwrap();
        assert_eq!(created.components.snapshots.head().await.unwrap(), None);
        let last = created
            .components
            .events
            .append(batch_event())
            .await
            .unwrap()
            .id();
        drop(created.components);
        let components = storage.open_document(&id).await.unwrap().unwrap();
        assert_eq!(components.events.head().await.unwrap(), Some(last));
        assert_eq!(
            components.checkpoints.checkpoint().await.unwrap().unwrap(),
            b"internal"[..]
        );
        let BlobTreeIdKind::Blob(blob_id) = blob.id().kind() else {
            panic!("leaf expected")
        };
        assert_eq!(
            components.blobs.get_blob(blob_id).await.unwrap(),
            b"old payload"[..]
        );
        let mut history = components.events.read(None, Some(last));
        let mut count = 0;
        while let Some(item) = history.next().await {
            if matches!(item.unwrap(), MonitoredStreamItem::Item(_)) {
                count += 1;
            }
        }
        assert_eq!(count, 521);
        let path = components.blobs.0.lock().unwrap().content_path(blob.id());
        let checkpoint_path = components.events.0.path.with_extension("checkpoint");
        assert_eq!(fs::metadata(&checkpoint_path).unwrap().len(), 32 + 8);
        assert!(!components.events.0.path.with_extension("index").exists());
        let cursor_before = fs::read(components.events.0.path.with_extension("cursor")).unwrap();
        let events_before = fs::read(&*components.events.0.path).unwrap();
        let content_before = fs::read(&path).unwrap();
        components
            .checkpoints
            .publish_checkpoint(Bytes::from_static(b"replaced"))
            .await
            .unwrap();
        assert_eq!(fs::metadata(checkpoint_path).unwrap().len(), 32 + 8);
        assert_eq!(
            fs::read(components.events.0.path.with_extension("cursor")).unwrap(),
            cursor_before
        );
        assert_eq!(fs::read(&*components.events.0.path).unwrap(), events_before);
        assert_eq!(fs::read(&path).unwrap(), content_before);
        drop((history, components));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn node_deduplication_does_not_wait_for_writer() {
        for reopened in [false, true] {
            for durable in [false, true] {
                check_node_deduplication(durable, reopened).await;
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn namespace_sync_stops_at_filesystem_boundary() {
        let mut synchronized = Vec::new();
        sync_namespace(Path::new("/proc"), |directory| {
            synchronized.push(directory.to_path_buf());
            Ok(())
        })
        .unwrap();
        assert_eq!(synchronized, vec![PathBuf::from("/proc")]);
    }

    #[test]
    fn namespace_sync_is_bottom_up_and_propagates_failure() {
        let root = root();
        fs::create_dir_all(root.join("nested")).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let nested = root.join("nested");
        let mut synchronized = Vec::new();
        let error = sync_namespace(&nested, |directory| {
            synchronized.push(directory.to_path_buf());
            if directory == root {
                Err(std::io::Error::other("injected namespace sync failure"))
            } else {
                Ok(())
            }
        })
        .unwrap_err();
        assert_eq!(error.to_string(), "injected namespace sync failure");
        assert_eq!(synchronized, vec![nested, root.clone()]);
        fs::remove_dir_all(root).unwrap();
    }

    /// Checks that dependency-closed nodes can be reused while another mutation owns the journal.
    async fn check_node_deduplication(durable: bool, reopened: bool) {
        let (root, storage, created) = create_test_document(durable).await;
        let blobs = &created.components.blobs;
        let leaf = blobs.put_blob(Bytes::from_static(b"leaf")).await.unwrap();
        let node = BlobTreeNode::new(vec![leaf.id()]);
        let original = blobs.put_node(node.clone()).await.unwrap();
        let components = if reopened {
            created
                .components
                .checkpoints
                .publish_checkpoint(Bytes::from_static(b"deduplication checkpoint"))
                .await
                .unwrap();
            drop(created.components);
            let components = storage.open_document(&created.id).await.unwrap().unwrap();
            assert!(
                components
                    .blobs
                    .0
                    .lock()
                    .unwrap()
                    .contains(original.id())
                    .unwrap()
            );
            components
        } else {
            created.components
        };
        let blobs = &components.blobs;
        let syncs_before = blobs.0.value_syncs.load(Ordering::Relaxed);
        let duplicate = blobs.clone();
        let (completed, completion) = std::sync::mpsc::channel();
        let (worker, result) = {
            let journal = blobs.0.writer().unwrap();
            let syncs = journal.syncs;
            let worker = tokio::task::spawn_blocking(move || {
                let result = tokio::runtime::Handle::current().block_on(duplicate.put_node(node));
                let _ = completed.send(result);
            });
            let result = completion.recv_timeout(std::time::Duration::from_secs(5));
            assert_eq!(journal.syncs, syncs);
            (worker, result)
        };
        worker.await.unwrap();
        assert_eq!(
            result
                .expect("deduplication must not wait for the writer")
                .unwrap()
                .id(),
            original.id()
        );
        assert_eq!(blobs.0.value_syncs.load(Ordering::Relaxed), syncs_before);
        drop(components);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn node_miss_identifies_the_absent_child_and_allows_ordered_retry() {
        for durable in [false, true] {
            let (root, storage, created) = create_test_document(durable).await;
            let blobs = &created.components.blobs;
            let present = blobs.put_blob(Bytes::new()).await.unwrap();
            let leaf = Bytes::from_static(b"missing");
            let child = BlobTreeNode::new(vec![BlobId::for_bytes(&leaf).into()]);
            let parent = BlobTreeNode::new(vec![present.id(), present.id(), child.id().into()]);
            for (node, missing) in [
                (&parent, parent.children()[2]),
                (&child, child.children()[0]),
            ] {
                assert!(matches!(
                    blobs.publish_node(node.clone()).await.unwrap(),
                    NodePublication::Missing(id, FileStorageError::Rejected(_)) if id == missing
                ));
                assert!(blobs.resolve(node.id().into()).await.unwrap().is_none());
            }
            blobs.put_blob(leaf).await.unwrap();
            blobs.put_node(child).await.unwrap();
            let handle = blobs.put_node(parent.clone()).await.unwrap();
            assert_eq!(handle.id(), BlobTreeId::from(parent.id()));
            storage.flush().await.unwrap();
            drop(created.components);
            let reopened = storage.open_document(&created.id).await.unwrap().unwrap();
            assert_eq!(reopened.blobs.get_node(parent.id()).await.unwrap(), parent);
            drop(reopened);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn node_publication_preserves_closure_and_failed_deduplication_is_rejected() {
        let (root, storage, created) = create_test_document(true).await;
        let blobs = &created.components.blobs;
        let leaf = blobs.put_blob(Bytes::from_static(b"leaf")).await.unwrap();
        let child = BlobTreeNode::new(vec![leaf.id()]);
        let child_handle = blobs.put_node(child.clone()).await.unwrap();
        let parent = BlobTreeNode::new(vec![child_handle.id()]);
        let parent_handle = blobs.put_node(parent.clone()).await.unwrap();
        let missing_blob = BlobTreeId::from(BlobId::for_bytes(b"missing"));
        let missing_node = BlobTreeNode::new(vec![missing_blob]);
        for missing in [missing_blob, BlobTreeId::from(missing_node.id())] {
            let incomplete = BlobTreeNode::new(vec![child_handle.id(), missing]);
            let id = BlobTreeId::from(incomplete.id());
            assert!(matches!(
                blobs.put_node(incomplete).await,
                Err(FileStorageError::Rejected("missing node child"))
            ));
            assert!(blobs.resolve(id).await.unwrap().is_none());
        }
        assert_eq!(blobs.0.value_syncs.load(Ordering::Relaxed), 3);
        *blobs.0.value_fault.lock().unwrap() = Some(JournalFault::BeforeWrite);
        assert_eq!(
            blobs.put_node(parent.clone()).await.unwrap().id(),
            parent_handle.id()
        );
        assert!(matches!(
            blobs.put_node(BlobTreeNode::default()).await,
            Err(FileStorageError::Rejected(_))
        ));
        *blobs.0.value_fault.lock().unwrap() = Some(JournalFault::PartialWrite);
        assert!(matches!(
            blobs.put_node(BlobTreeNode::default()).await,
            Err(FileStorageError::Ambiguous)
        ));
        assert!(matches!(
            blobs.put_node(parent.clone()).await,
            Err(FileStorageError::Ambiguous)
        ));
        drop(created.components);
        let reopened = storage.open_document(&created.id).await.unwrap().unwrap();
        reopened
            .blobs
            .ensure_available(&parent_handle)
            .await
            .unwrap();
        for node in [child, parent] {
            assert_eq!(reopened.blobs.get_node(node.id()).await.unwrap(), node);
        }
        assert_eq!(
            reopened
                .blobs
                .get_blob(BlobId::for_bytes(b"leaf"))
                .await
                .unwrap(),
            Bytes::from_static(b"leaf")
        );
        assert!(
            reopened
                .blobs
                .resolve(BlobTreeId::from(BlobTreeNode::default().id()))
                .await
                .unwrap()
                .is_none()
        );
        drop(reopened);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn node_sync_failure_does_not_publish_parent() {
        let (root, _storage, created) = create_test_document(true).await;
        let blobs = &created.components.blobs;
        let child = blobs.put_blob(Bytes::from_static(b"child")).await.unwrap();
        let parent = BlobTreeNode::new(vec![child.id()]);
        let parent_id = parent.id();
        *blobs.0.value_fault.lock().unwrap() = Some(JournalFault::BeforeSync);

        assert!(matches!(
            blobs.put_node(parent).await,
            Err(FileStorageError::Ambiguous)
        ));
        {
            let state = blobs.0.state.lock().unwrap();
            assert!(state.contains(child.id()).unwrap());
            assert!(
                !state.contains(BlobTreeId::from(parent_id)).unwrap(),
                "the parent must not be published before synchronization succeeds"
            );
        }
        assert!(matches!(
            blobs.resolve(BlobTreeId::from(parent_id)).await,
            Err(FileStorageError::Ambiguous)
        ));
        assert!(matches!(
            blobs.get_node(parent_id).await,
            Err(FileStorageError::Ambiguous)
        ));
        drop(created);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn buffered_admission_reads_capacity_and_shutdown_precede_reopen() {
        let (root, storage, created) = create_test_document(false).await;
        let events = &created.components.events;
        let (entered, release) = block_write(events, false);
        let first = events.append(batch_event()).await.unwrap();
        entered.await.unwrap();
        let second = events.append(batch_event()).await.unwrap();
        assert_eq!(second.id().get(), first.id().get() + 71);
        assert_eq!(events.head().await.unwrap(), Some(second.id()));
        let mut history = events.read(None, Some(second.id()));
        let mut positions = Vec::new();
        while let Some(item) = history.next().await {
            if let MonitoredStreamItem::Item(event) = item.unwrap() {
                positions.push(event.position);
            }
        }
        assert_eq!(positions, vec![first.id(), second.id()]);
        for _ in 2..128 {
            events.append(batch_event()).await.unwrap();
        }
        let head = events.head().await.unwrap();
        {
            let waiting = events.append(batch_event());
            tokio::pin!(waiting);
            assert!(futures_util::poll!(&mut waiting).is_pending());
            assert_eq!(events.head().await.unwrap(), head);
        }
        let drain = storage.flush();
        tokio::pin!(drain);
        assert!(futures_util::poll!(&mut drain).is_pending());
        release.send(()).unwrap();
        drain.await.unwrap();
        assert!(
            events
                .0
                .published()
                .unwrap()
                .pending
                .lock()
                .unwrap()
                .is_empty()
        );
        storage.shutdown().await.unwrap();
        assert!(events.append(batch_event()).await.is_err());
        drop((history, created.components));
        let reopened_factory = Factory::open(&root, false).unwrap();
        let reopened = reopened_factory
            .open_document(&created.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reopened.events.head().await.unwrap(), head);
        drop(reopened);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn buffered_resident_dependencies_and_checkpoint_keep_order_without_workers() {
        let (root, storage, created) = create_test_document(false).await;
        let components = &created.components;
        let (entered, release) = block_write(&components.events, false);
        let first = components.events.append(batch_event()).await.unwrap();
        entered.await.unwrap();
        let blob = components
            .blobs
            .put_blob(Bytes::from_static(b"resident"))
            .await
            .unwrap();
        let workers = storage.workers.clone().acquire_many_owned(3).await.unwrap();
        let node = BlobTreeNode::new(vec![blob.id()]);
        let parent = components
            .blobs
            .put_node(node.clone())
            .now_or_never()
            .unwrap()
            .unwrap();
        let duplicate = components
            .blobs
            .put_node(node)
            .now_or_never()
            .unwrap()
            .unwrap();
        assert_eq!(duplicate.id(), parent.id());
        let second = components
            .events
            .append(Event {
                payload: Bytes::from_static(b"variable payload"),
                blob_tree: Some(parent.id()),
            })
            .now_or_never()
            .unwrap()
            .unwrap();
        assert_eq!(second.id().get(), first.id().get() + 71);
        components
            .events
            .ensure_available(&second)
            .now_or_never()
            .unwrap()
            .unwrap();
        components
            .snapshots
            .append(Snapshot {
                root: parent.clone(),
                at_event: second.clone(),
            })
            .now_or_never()
            .unwrap()
            .unwrap();
        let mut checkpoint = Box::pin(
            components
                .checkpoints
                .publish_checkpoint(Bytes::from_static(b"captured checkpoint")),
        );
        assert!(futures_util::poll!(&mut checkpoint).is_pending());
        let third = components
            .events
            .append(batch_event())
            .now_or_never()
            .unwrap()
            .unwrap();
        assert_eq!(third.id().get(), second.id().get() + 98 + 16);
        drop(workers);
        release.send(()).unwrap();
        checkpoint.await.unwrap();
        storage.shutdown().await.unwrap();
        assert_eq!(
            components.checkpoints.checkpoint().await.unwrap(),
            Some(Bytes::from_static(b"captured checkpoint"))
        );
        assert!(
            components
                .events
                .0
                .published()
                .unwrap()
                .pending
                .lock()
                .unwrap()
                .is_empty()
        );
        let id = created.id.clone();
        drop(created);
        let reopened = Factory::open(&root, false)
            .unwrap()
            .open_document(&id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reopened.events.head().await.unwrap(), Some(third.id()));
        assert_eq!(reopened.snapshots.head().await.unwrap(), Some(second.id()));
        assert!(reopened.blobs.resolve(parent.id()).await.unwrap().is_some());
        drop(reopened);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn blocked_batch_allows_executor_admission_and_published_reads() {
        let (root, _storage, created) = create_test_document(true).await;
        let events = created.components.events.clone();
        let first = events.append(batch_event()).await.unwrap();
        let mut live = events.read(Some(first.id()), None);
        live.next().await.unwrap().unwrap();
        let (entered, release) = block_write(&events, false);
        let writer = events.clone();
        let append = tokio::spawn(async move { writer.append_batch(batch()).await });
        entered.await.unwrap();
        assert!(!append.is_finished());
        assert_eq!(tokio::spawn(async { 42 }).await.unwrap(), 42);
        assert_eq!(events.head().await.unwrap(), Some(first.id()));
        assert!(
            events
                .resolve(EventPosition::new(2))
                .await
                .unwrap()
                .is_none()
        );
        events.ensure_available(&first).await.unwrap();
        assert_eq!(created.components.snapshots.head().await.unwrap(), None);
        let counter = Arc::new(WakeCount(AtomicU64::new(0)));
        let waker = futures_util::task::waker(counter.clone());
        assert!(
            live.as_mut()
                .poll_next(&mut std::task::Context::from_waker(&waker))
                .is_pending()
        );
        release.send(()).unwrap();
        let results = append.await.unwrap();
        assert_eq!(results.len(), 2);
        let positions: Vec<_> = results
            .into_iter()
            .map(|result| result.unwrap().id())
            .collect();
        assert!(counter.0.load(Ordering::Relaxed) >= 1);
        assert_eq!(events.head().await.unwrap(), positions.last().copied());
        assert!(
            matches!(live.next().await, Some(Ok(MonitoredStreamItem::Item(event))) if event.position == positions[0])
        );
        drop((live, events, created));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancelled_batch_retains_opening_until_worker_settles() {
        let (root, storage, created) = create_test_document(true).await;
        let events = created.components.events.clone();
        let (entered, release) = block_write(&events, false);
        let append = tokio::spawn(async move { events.append_batch(batch()).await });
        entered.await.unwrap();
        append.abort();
        assert!(append.await.unwrap_err().is_cancelled());
        drop(created.components);
        assert!(matches!(
            storage.open_document(&created.id).await,
            Err(FileStorageError::Busy)
        ));
        release.send(()).unwrap();
        let reopened = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                match storage.open_document(&created.id).await {
                    Err(FileStorageError::Busy) => tokio::task::yield_now().await,
                    result => break result.unwrap().unwrap(),
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(
            reopened.events.head().await.unwrap(),
            Some(EventPosition::new(8 + 48 + 18 + 5))
        );
        drop(reopened);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn worker_panic_poisons_observations_and_wakes_readers_even_after_cancellation() {
        for cancelled in [false, true] {
            let (root, storage, created) = create_test_document(true).await;
            let events = created.components.events.clone();
            let mut live = events.read(None, None);
            live.next().await.unwrap().unwrap();
            let counter = Arc::new(WakeCount(AtomicU64::new(0)));
            let waker = futures_util::task::waker(counter.clone());
            assert!(
                live.as_mut()
                    .poll_next(&mut std::task::Context::from_waker(&waker))
                    .is_pending()
            );
            let (entered, release) = block_write(&events, true);
            let pressure = created.components.blobs.write_pressure().unwrap();
            let writer = events.clone();
            let append = tokio::spawn(async move { writer.append_batch(batch()).await });
            entered.await.unwrap();
            let waiting = pressure.wait_below(0, 0);
            tokio::pin!(waiting);
            assert!(futures_util::poll!(&mut waiting).is_pending());
            if cancelled {
                append.abort();
                assert!(append.await.unwrap_err().is_cancelled());
                release.send(()).unwrap();
            } else {
                release.send(()).unwrap();
                let results = append.await.unwrap();
                assert_eq!(results.len(), 2);
                assert!(
                    results
                        .iter()
                        .all(|result| matches!(result, Err(FileStorageError::Ambiguous)))
                );
            }
            assert!(matches!(
                tokio::time::timeout(std::time::Duration::from_secs(5), waiting)
                    .await
                    .unwrap(),
                Err(FileStorageError::Ambiguous)
            ));
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while counter.0.load(Ordering::Relaxed) == 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            let next = tokio::time::timeout(std::time::Duration::from_secs(5), live.next())
                .await
                .unwrap();
            assert!(matches!(next, Some(Err(FileStorageError::Ambiguous))));
            assert!(counter.0.load(Ordering::Relaxed) >= 1);
            assert!(events.0.journal.is_poisoned());
            assert!(matches!(
                events.head().await,
                Err(FileStorageError::Ambiguous)
            ));
            assert!(matches!(
                events.resolve(EventPosition::new(1)).await,
                Err(FileStorageError::Ambiguous)
            ));
            assert!(matches!(
                created
                    .components
                    .blobs
                    .resolve(BlobTreeId::from(BlobId::for_bytes(b"missing")))
                    .await,
                Err(FileStorageError::Ambiguous)
            ));
            assert!(events.append(batch_event()).await.is_err());
            drop((live, events, created.components));
            let reopened = storage.open_document(&created.id).await.unwrap().unwrap();
            assert_eq!(
                reopened.events.head().await.unwrap(),
                Some(EventPosition::new(8 + 48 + 18 + 5))
            );
            drop(reopened);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn event_batch_positions_are_frame_offsets_with_one_journal_sync() {
        let (root, storage, created) = create_test_document(true).await;
        let events = &created.components.events;
        let mut live = events.read(None, None);
        live.next().await.unwrap().unwrap();
        let results = events
            .append_batch(vec![
                Event {
                    payload: Bytes::from_static(b"same"),
                    blob_tree: None,
                };
                2
            ])
            .await;
        assert_eq!(results.len(), 2);
        for (index, result) in results.into_iter().enumerate() {
            assert_eq!(result.unwrap().id().get(), 8 + index as u64 * (48 + 18 + 4));
        }
        assert_eq!(events.0.writer().unwrap().syncs, 1);
        assert!(events.append_batch(Vec::new()).await.is_empty());
        assert_eq!(events.0.writer().unwrap().syncs, 1);
        for ordinal in [8, 8 + 48 + 18 + 4] {
            assert!(matches!(
                live.next().await,
                Some(Ok(MonitoredStreamItem::Item(event))) if event.position.get() == ordinal
            ));
        }
        drop((live, created.components));
        let view = storage.open_view(&created.id).await.unwrap().unwrap();
        assert_eq!(
            view.head().await.unwrap(),
            Some(EventPosition::new(8 + 48 + 18 + 4))
        );
        drop(view);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn uncertain_batch_reports_every_entry_without_publishing_to_readers() {
        for fault in [
            JournalFault::BeforeWrite,
            JournalFault::PartialWrite,
            JournalFault::BeforeSync,
            JournalFault::AfterSync,
        ] {
            let (root, storage, created) = create_test_document(true).await;
            let events = &created.components.events;
            let mut live = events.read(None, None);
            live.next().await.unwrap().unwrap();
            events.0.writer().unwrap().inject(fault);
            let results = events
                .append_batch(vec![
                    Event {
                        payload: Bytes::new(),
                        blob_tree: None,
                    };
                    2
                ])
                .await;
            if matches!(fault, JournalFault::BeforeWrite) {
                assert_eq!(results.len(), 1);
                assert!(matches!(results[0], Err(FileStorageError::Rejected(_))));
                assert_eq!(events.head().await.unwrap(), None);
            } else {
                assert_eq!(results.len(), 2);
                assert!(
                    results
                        .iter()
                        .all(|result| matches!(result, Err(FileStorageError::Ambiguous)))
                );
                assert_eq!(events.0.state.lock().unwrap().event_head, 0);
                assert!(matches!(
                    live.next().await,
                    Some(Err(FileStorageError::Ambiguous))
                ));
                assert!(events.head().await.is_err());
            }
            drop((live, created.components));
            let view = storage.open_view(&created.id).await.unwrap().unwrap();
            let expected = if matches!(fault, JournalFault::BeforeSync | JournalFault::AfterSync) {
                Some(EventPosition::new(8 + 48 + 18))
            } else {
                None
            };
            assert_eq!(view.head().await.unwrap(), expected);
            drop(view);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn cursor_publication_failure_poisons_a_synced_batch_until_recovery() {
        let (root, storage, created) = create_test_document(true).await;
        let events = &created.components.events;
        let first = events.append(batch_event()).await.unwrap();
        let staging = events.0.path.with_extension("cursor.pending");
        fs::create_dir(&staging).unwrap();
        let results = events.append_batch(batch()).await;
        assert_eq!(results.len(), 2);
        assert!(
            results
                .iter()
                .all(|item| matches!(item, Err(FileStorageError::Ambiguous)))
        );
        assert_eq!(events.0.state.lock().unwrap().event_head, first.id().get());
        assert!(matches!(
            events.head().await,
            Err(FileStorageError::Ambiguous)
        ));
        drop(created.components);
        fs::remove_dir(staging).unwrap();
        let reopened = storage.open_document(&created.id).await.unwrap().unwrap();
        let head = reopened.events.head().await.unwrap().unwrap();
        let mut suffix = reopened.events.read(Some(first.id()), Some(head));
        let mut positions = Vec::new();
        while let Some(item) = suffix.next().await {
            if let MonitoredStreamItem::Item(event) = item.unwrap() {
                positions.push(event.position);
            }
        }
        assert_eq!(positions.len(), 2);
        assert_eq!(positions[1], head);
        drop((suffix, reopened));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn publication_and_poison_wake_registered_readers_without_worker_wakes() {
        for durable in [false, true] {
            let (root, storage, created) = create_test_document(durable).await;
            let events = &created.components.events;
            let counter = Arc::new(WakeCount(AtomicU64::new(0)));
            let waker = futures_util::task::waker(counter.clone());
            // Count only notifications from the opening, not blocking-read task completion.
            let reader = Arc::new(AtomicWaker::new());
            events
                .0
                .lock()
                .unwrap()
                .readers
                .push(Arc::downgrade(&reader));
            reader.register(&waker);
            let at_event = events.append(batch_event()).await.unwrap();
            assert_eq!(counter.0.load(Ordering::Relaxed), 1);
            let root_handle = created
                .components
                .blobs
                .put_blob(Bytes::new())
                .await
                .unwrap();
            reader.register(&waker);
            created
                .components
                .snapshots
                .append(Snapshot {
                    root: root_handle,
                    at_event,
                })
                .await
                .unwrap();
            assert_eq!(counter.0.load(Ordering::Relaxed), 2);
            storage.flush().await.unwrap();
            reader.register(&waker);
            events.0.poison();
            assert_eq!(counter.0.load(Ordering::Relaxed), 3);
            drop(created);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn live_readers_wake_on_commit_and_uncertain_write() {
        let (root, _storage, created) = create_test_document(true).await;
        let events = &created.components.events;
        let mut live = events.read(None, None);
        live.next().await.unwrap().unwrap();
        let counter = Arc::new(WakeCount(AtomicU64::new(0)));
        let waker = futures_util::task::waker(counter.clone());
        let mut context = std::task::Context::from_waker(&waker);
        assert!(live.as_mut().poll_next(&mut context).is_pending());
        events
            .append(Event {
                payload: Bytes::new(),
                blob_tree: None,
            })
            .await
            .unwrap();
        assert!(counter.0.load(Ordering::Relaxed) >= 1);
        live.next().await.unwrap().unwrap();
        live.next().await.unwrap().unwrap();
        assert!(live.as_mut().poll_next(&mut context).is_pending());
        events
            .0
            .writer()
            .unwrap()
            .inject(JournalFault::PartialWrite);
        assert!(
            events
                .append(Event {
                    payload: Bytes::new(),
                    blob_tree: None
                })
                .await
                .is_err()
        );
        assert!(counter.0.load(Ordering::Relaxed) >= 2);
        assert!(matches!(
            live.next().await,
            Some(Err(FileStorageError::Ambiguous))
        ));
        assert!(live.next().await.is_none());
        drop((live, created));
        fs::remove_dir_all(root).unwrap();
    }
    /// Allocates an isolated namespace for a filesystem regression.
    fn root() -> PathBuf {
        std::env::temp_dir().join(format!(
            "sea-next-components-{}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
        ))
    }

    /// Creates an isolated namespace and document; the caller controls flushing, dropping, and cleanup.
    async fn create_test_document(
        durable: bool,
    ) -> (
        PathBuf,
        Factory,
        CreatedDocument<FileBlobs, FileEvents, FileSnapshots>,
    ) {
        let root = root();
        let storage = Factory::open(&root, durable).expect("test namespace must open");
        let created = storage
            .create_document()
            .await
            .expect("fresh test document must be created");
        (root, storage, created)
    }

    #[tokio::test]
    async fn journal_faults_preserve_prefix_and_block_uncertain_observations() {
        for fault in [
            JournalFault::BeforeWrite,
            JournalFault::PartialWrite,
            JournalFault::AfterSync,
        ] {
            for durable in [false, true] {
                check_fault(durable, fault).await;
            }
        }
        check_fault(true, JournalFault::BeforeSync).await;
    }

    #[test]
    fn old_journals_are_rejected_before_repair_or_lock_creation() {
        for durable in [false, true] {
            for suffix in ["", "-snapshots"] {
                let root = root();
                fs::create_dir_all(&root).unwrap();
                let path = root.join(format!("0000000000000001{suffix}.sea"));
                fs::write(&path, b"SEANEXT3").unwrap();
                assert!(matches!(
                    Factory::open(&root, durable),
                    Err(FileStorageError::Corrupt("incompatible journal format"))
                ));
                assert_eq!(fs::read(&path).unwrap(), b"SEANEXT3");
                assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
                fs::remove_dir_all(root).unwrap();
            }
        }
    }

    /// Exercises the same state transition under both durability policies.
    async fn check_fault(durable: bool, fault: JournalFault) {
        let (root, storage, created) = create_test_document(durable).await;
        let events = &created.components.events;
        let first = events
            .append(Event {
                payload: Bytes::from_static(b"first"),
                blob_tree: None,
            })
            .await
            .unwrap();
        storage.flush().await.unwrap();
        events.0.writer().unwrap().inject(fault);
        let result = events
            .append(Event {
                payload: Bytes::from_static(b"second"),
                blob_tree: None,
            })
            .await;
        if !durable {
            result.unwrap();
            assert!(matches!(
                storage.flush().await,
                Err(FileStorageError::Ambiguous)
            ));
            assert!(events.head().await.is_err());
            assert!(events.resolve(first.id()).await.is_err());
        } else if let JournalFault::BeforeWrite = fault {
            let error = result.unwrap_err();
            assert!(matches!(error, FileStorageError::Rejected(_)));
            assert_eq!(events.head().await.unwrap(), Some(first.id()));
        } else {
            let error = result.unwrap_err();
            assert!(matches!(error, FileStorageError::Ambiguous));
            assert!(events.head().await.is_err());
            assert!(events.resolve(first.id()).await.is_err());
        }
        drop(created.components);
        let reopened = storage.open_view(&created.id).await;
        if !durable && matches!(fault, JournalFault::PartialWrite) {
            assert!(matches!(reopened, Err(FileStorageError::Corrupt(_))));
        } else {
            let view = reopened.unwrap().unwrap();
            let expected = if matches!(fault, JournalFault::BeforeSync | JournalFault::AfterSync) {
                8 + 48 + 18 + 5
            } else {
                8
            };
            assert_eq!(
                view.head().await.unwrap(),
                Some(EventPosition::new(expected))
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn snapshot_post_sync_ambiguity_recovers_without_duplicate_publication() {
        let (root, storage, created) = create_test_document(true).await;
        let blob = created
            .components
            .blobs
            .put_blob(Bytes::new())
            .await
            .unwrap();
        let event = created
            .components
            .events
            .append(Event {
                payload: Bytes::new(),
                blob_tree: Some(blob.id()),
            })
            .await
            .unwrap();
        let snapshot = Snapshot {
            root: blob,
            at_event: event.clone(),
        };
        created
            .components
            .snapshots
            .0
            .snapshots
            .lock()
            .unwrap()
            .inject(JournalFault::AfterSync);
        assert!(matches!(
            created.components.snapshots.append(snapshot).await,
            Err(FileStorageError::Ambiguous)
        ));
        assert!(
            created
                .components
                .snapshots
                .get_snapshot_at(event.id())
                .await
                .is_err()
        );
        drop(created.components);
        let reopened = storage.open_view(&created.id).await.unwrap().unwrap();
        assert_eq!(
            reopened
                .get_snapshot(sea_core::storage::LoadStart::LatestSnapshot)
                .await
                .unwrap()
                .unwrap()
                .at_event
                .id(),
            event.id()
        );
        drop(reopened);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn progress_stays_coherent_when_live_reader_discovers_new_backlog() {
        let root = root();
        let storage = Factory::open(&root, false).unwrap();
        let (_, view) = storage.create_view().await.unwrap();
        let mut live = view.read(None, None);
        live.next().await.unwrap().unwrap();
        let first = view.append(Bytes::new(), None).await.unwrap();
        let second = view.append(Bytes::new(), None).await.unwrap();
        assert!(matches!(
            live.next().await,
            Some(Ok(MonitoredStreamItem::Item(_)))
        ));
        assert_eq!(live.progress().previous, Some(first.id()));
        assert_eq!(live.progress().latest_known, Some(second.id()));
        assert_eq!(live.progress().status, MonitoredStreamStatus::FallenBehind);
        live.next().await.unwrap().unwrap();
        assert_eq!(live.progress().previous, live.progress().latest_known);
        assert_eq!(
            live.progress().status,
            MonitoredStreamStatus::AwaitingNewItems
        );
        storage.flush().await.unwrap();
        drop((live, view));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn file_conformance() {
        let root = root();
        let storage = Factory::open(&root, false).unwrap();
        sea_conformance::run_view_conformance(&storage).await;
        sea_conformance::run_snapshot_archive_conformance(&storage).await;
        storage.shutdown().await.unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn raw_event_dependencies_fail_recovery_and_foreign_handles_are_rejected() {
        let (root, storage, created) = create_test_document(false).await;
        let (_, other) = storage.create_view().await.unwrap();
        let foreign = other
            .blobs()
            .put_blob(Bytes::from_static(b"same"))
            .await
            .unwrap();
        created
            .components
            .blobs
            .put_blob(Bytes::from_static(b"same"))
            .await
            .unwrap();
        assert!(
            created
                .components
                .blobs
                .ensure_available(&foreign)
                .await
                .is_err()
        );
        created
            .components
            .events
            .append(Event {
                payload: Bytes::new(),
                blob_tree: Some(BlobTreeId::from(BlobId::for_bytes(b"missing"))),
            })
            .await
            .unwrap();
        storage.flush().await.unwrap();
        drop(created.components);
        assert!(matches!(
            storage.open_document(&created.id).await,
            Err(FileStorageError::Corrupt(_))
        ));
        drop(other);
        fs::remove_dir_all(root).unwrap();
    }
}
