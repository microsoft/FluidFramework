//! Stage a durable upload outside the mutation queue. Only publication is ordered.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use sea_core::{BlobReader, BlobTreeId, BlobUploadError, blob::BlobHasher};
use tokio::io::AsyncReadExt as _;

use super::{FileBlobs, FileHandle, FileStorageError, Key, Opening};

/// Bounds the upload buffer and its share of the preparation charge.
const CHUNK: usize = 64 * 1024;

/// Isolates abandoned stages so recovery need not scan published content.
const STAGING: &str = ".uploads";
/// Shared publication name reserved for the ordered mutation worker.
const PENDING: &str = ".upload.pending";

/// Removes abandoned uploads under the journal lock without scanning published content.
pub(super) fn recover(content: &Path) -> std::io::Result<()> {
    if let Err(error) = fs::remove_file(content.join(PENDING))
        && error.kind() != std::io::ErrorKind::NotFound
    {
        return Err(error);
    }
    let directory = content.join(STAGING);
    match directory.symlink_metadata() {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Err(std::io::Error::other("invalid upload staging directory")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    }
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.bytes().all(|byte| byte.is_ascii_digit()))
        {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

/// Retains the document lock and preparation charge until the last worker, including cleanup, finishes.
struct Stage {
    /// Receives chunks before synchronization and publication.
    file: fs::File,
    /// Cleared on removal or rename so deferred cleanup touches only the private stage.
    path: Option<PathBuf>,
    /// Keeps recovery from racing an active stage.
    owner: Arc<Opening>,
    /// Accounts for work that can outlive the upload future.
    charge: Arc<crate::pressure::Reservation>,
    /// Cleanup may be requested outside the staging runtime.
    runtime: tokio::runtime::Handle,
}

impl Drop for Stage {
    fn drop(&mut self) {
        // Cancellation may drop us on an executor thread. Recovery also removes
        // leftovers if shutdown prevents dispatch or cleanup fails.
        if let Some(path) = self.path.take() {
            let owner = self.owner.clone();
            let charge = self.charge.clone();
            self.runtime.spawn(async move {
                let lease = (owner.clone(), charge.clone());
                if crate::common::blocking(owner.workers.clone(), move || {
                    let _lease = lease;
                    fs::remove_file(path)?;
                    Ok(())
                })
                .await
                .is_err()
                {
                    owner.poison();
                }
                drop(owner);
                drop(charge);
            });
        }
    }
}

impl Stage {
    /// Creates a private file without taking document mutation order.
    fn create(
        owner: Arc<Opening>,
        charge: Arc<crate::pressure::Reservation>,
    ) -> Result<Self, FileStorageError> {
        /// Numeric stage names are recognized by recovery.
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let directory = owner.path.with_extension("content").join(STAGING);
        fs::create_dir_all(&directory)?;
        let path = directory.join(NEXT.fetch_add(1, Ordering::Relaxed).to_string());
        let file = fs::File::create_new(&path)?;
        Ok(Self {
            file,
            path: Some(path),
            owner,
            charge,
            runtime: tokio::runtime::Handle::current(),
        })
    }

    /// Deduplicates in mutation order and keeps new content hidden until directory sync.
    fn publish(mut self, id: BlobTreeId) -> Result<FileHandle<BlobTreeId>, FileStorageError> {
        let state = self.owner.published()?;
        let path = self.path.as_ref().expect("unpublished stage");
        if state.contains(id)? {
            fs::remove_file(path)?;
            self.path = None;
        } else {
            #[cfg(test)]
            let fault = self.owner.value_fault.lock().unwrap().take();
            #[cfg(test)]
            if matches!(fault, Some(crate::journal::JournalFault::BeforeWrite)) {
                return Err(FileStorageError::Rejected("injected before upload sync"));
            }
            self.file.sync_all()?;
            let target = state.content_path(id);
            // Only the ordered mutation worker uses this sibling name. Settle it
            // before the same-directory rename that makes the record recoverable.
            let directory = target.parent().expect("content directory");
            let pending = directory.join(PENDING);
            let directory = fs::File::open(directory)?;
            fs::rename(path, &pending)?;
            self.path = None;
            let settle = || {
                #[cfg(test)]
                if matches!(fault, Some(crate::journal::JournalFault::BeforeSync)) {
                    return Err(std::io::Error::other(
                        "injected pending directory sync failure",
                    ));
                }
                directory.sync_all()
            };
            if let Err(error) = settle() {
                // Only the ordered worker may remove this shared name, never a deferred cleanup.
                if fs::remove_file(&pending).is_err() {
                    self.owner.poison();
                    return Err(FileStorageError::Ambiguous);
                }
                return Err(error.into());
            }
            let key = Key::Content(id);
            state.unpublished.lock().unwrap().insert(key);
            if fs::rename(pending, &target).is_err() {
                self.owner.poison();
                return Err(FileStorageError::Ambiguous);
            }
            #[cfg(test)]
            if matches!(fault, Some(crate::journal::JournalFault::AfterSync)) {
                self.owner.poison();
                return Err(FileStorageError::Ambiguous);
            }
            if directory.sync_all().is_err() {
                self.owner.poison();
                return Err(FileStorageError::Ambiguous);
            }
            state.unpublished.lock().unwrap().remove(&key);
        }
        Ok(self.owner.handle(id))
    }
}

impl FileBlobs {
    /// Stages exactly the declared length without holding a worker while waiting for input.
    pub(super) async fn stage_blob(
        &self,
        mut remaining: u64,
        mut reader: BlobReader,
    ) -> Result<FileHandle<BlobTreeId>, BlobUploadError<FileStorageError>> {
        use BlobUploadError::Source;
        self.0.check_admission().map_err(Source)?;
        let charge = self
            .0
            .pressure
            .reserve_preparation(CHUNK + 8192)
            .map_err(Source)?;
        let owner = self.0.clone();
        let mut stage = self
            .0
            .query(move || Stage::create(owner, charge))
            .await
            .map_err(Source)?;
        let mut identity = BlobHasher::default();
        let mut bytes = vec![0; CHUNK];
        while remaining != 0 {
            let count = usize::try_from(remaining.min(CHUNK as u64)).expect("bounded chunk");
            reader.read_exact(&mut bytes[..count]).await?;
            identity.update(&bytes[..count]);
            (stage, bytes) = self
                .0
                .query(move || {
                    stage.file.write_all(&bytes[..count])?;
                    Ok((stage, bytes))
                })
                .await
                .map_err(Source)?;
            remaining -= count as u64;
        }
        let id = BlobTreeId::from(identity.finish());
        self.0
            .execute(128, move || stage.publish(id))
            .await
            .map_err(Source)
    }
}
