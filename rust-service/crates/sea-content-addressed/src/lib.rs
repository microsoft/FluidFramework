#![doc = include_str!("../README.md")]

pub mod storage;

use std::{
    fs::{self, File, OpenOptions},
    io::{Read as _, Write as _},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use bytes::Bytes;
use sea_core::{BlobId, BlobTreeNode, BlobTreeNodeId};
use thiserror::Error;

static NEXT_TEMP: AtomicU64 = AtomicU64::new(1);

/// Limits applied to immutable objects.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct StoreConfig {
    /// Maximum stored bytes in one leaf.
    pub max_blob_bytes: u64,
    /// Maximum canonical bytes in one node.
    pub max_node_bytes: u64,
}

impl Default for StoreConfig {
    fn default() -> Self {
        Self {
            max_blob_bytes: 512 * 1024,
            max_node_bytes: 4 * 1024 * 1024,
        }
    }
}

/// Failures from immutable content persistence.
#[derive(Debug, Error)]
pub enum StoreError {
    /// Filesystem access failed.
    #[error("content store I/O failed: {0}")]
    Io(#[from] std::io::Error),
    /// A blob exceeds its configured bound.
    #[error("blob has {actual} bytes; maximum is {maximum}")]
    BlobTooLarge {
        /// Actual source bytes.
        actual: u64,
        /// Configured maximum.
        maximum: u64,
    },
    /// A node encoding exceeds its configured bound.
    #[error("node has {actual} bytes; maximum is {maximum}")]
    NodeTooLarge {
        /// Actual canonical bytes.
        actual: u64,
        /// Configured maximum.
        maximum: u64,
    },
    /// A stored object is missing.
    #[error("content object is missing")]
    Missing,
    /// Stored bytes do not match their requested identity or canonical encoding.
    #[error("stored content is corrupt: {0}")]
    Corrupt(&'static str),
    /// Availability evidence belongs to another namespace.
    #[error("incompatible content handle")]
    IncompatibleHandle,
}

/// Durable immutable blob-tree object store.
#[derive(Debug)]
pub struct ContentStore {
    /// Canonical path used to compare handle provenance across reopenings.
    root: PathBuf,
    /// Namespace for immutable leaf bytes.
    blobs: PathBuf,
    /// Ordered nodes use the legacy `directories` path.
    nodes: PathBuf,
    /// Object size limits for both reads and publication.
    config: StoreConfig,
}

impl ContentStore {
    /// Opens or creates an object store below `root`.
    ///
    /// Synchronizes namespace bindings bottom-up through the root's filesystem before returning.
    /// On Unix, traversal stops before a parent on another device; mount configuration is external.
    ///
    /// # Errors
    ///
    /// Returns an error for an incompatible store format or failure to initialize or synchronize the namespace.
    pub fn open(root: impl AsRef<Path>, config: StoreConfig) -> Result<Self, StoreError> {
        Self::open_with_sync(root.as_ref(), config, |directory| {
            File::open(directory)?.sync_all()
        })
    }

    /// Opens a namespace with an injectable synchronization boundary for initialization tests.
    fn open_with_sync(
        root: &Path,
        config: StoreConfig,
        synchronize: impl FnMut(&Path) -> std::io::Result<()>,
    ) -> Result<Self, StoreError> {
        let blobs = root.join("blobs");
        let nodes = root.join("directories");
        // The old layout used the same paths, even for an empty store.
        if (blobs.try_exists()? || nodes.try_exists()?) && !root.join(".sea-format").try_exists()? {
            return Err(StoreError::Corrupt("incompatible content store format"));
        }
        fs::create_dir_all(root)?;
        publish(root, ".sea-format", b"sea:ordered-nodes:v2")?;
        fs::create_dir_all(&blobs)?;
        fs::create_dir_all(&nodes)?;
        let root = fs::canonicalize(root)?;
        sync_namespace(&root, synchronize)?;
        let blobs = root.join("blobs");
        let nodes = root.join("directories");
        Ok(Self {
            root,
            blobs,
            nodes,
            config,
        })
    }

    /// Publishes or deduplicates one immutable blob.
    ///
    /// # Errors
    ///
    /// Returns an error for oversized content or failed durable publication.
    pub fn put_blob(&self, payload: &Bytes) -> Result<BlobId, StoreError> {
        let length = u64::try_from(payload.len()).map_err(|_| StoreError::BlobTooLarge {
            actual: u64::MAX,
            maximum: self.config.max_blob_bytes,
        })?;
        if length > self.config.max_blob_bytes {
            return Err(StoreError::BlobTooLarge {
                actual: length,
                maximum: self.config.max_blob_bytes,
            });
        }
        let id = BlobId::for_bytes(payload);
        publish(&self.blobs, &hex(id.as_bytes()), payload)?;
        Ok(id)
    }

    /// Fetches one immutable blob, trusting its published payload without content hashing.
    ///
    /// # Errors
    ///
    /// Returns an error when the blob is missing, oversized, unreadable, or shortened during reading.
    pub fn get_blob(&self, id: BlobId) -> Result<Bytes, StoreError> {
        let (file, length) = open_bounded(
            &self.blobs.join(hex(id.as_bytes())),
            self.config.max_blob_bytes,
        )?;
        let mut bytes = Vec::new();
        let count = file.take(length).read_to_end(&mut bytes)?;
        if u64::try_from(count).ok() != Some(length) {
            return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into());
        }
        Ok(Bytes::from(bytes))
    }

    /// Publishes or deduplicates one immutable node without checking child availability.
    ///
    /// Use [`sea_core::storage::BlobStore::put_node`] to verify the complete tree.
    ///
    /// # Errors
    ///
    /// Returns an error for an oversized node or failed durable publication.
    pub fn put_node(&self, node: &BlobTreeNode) -> Result<BlobTreeNodeId, StoreError> {
        self.check_node_size(node)?;
        let id = node.id();
        publish(&self.nodes, &hex(id.as_bytes()), node.as_bytes())?;
        Ok(id)
    }

    /// Reject oversized input before walking any dependency or reporting a repairable miss.
    fn check_node_size(&self, node: &BlobTreeNode) -> Result<(), StoreError> {
        let length = node.encoded_len() as u64;
        if length > self.config.max_node_bytes {
            return Err(StoreError::NodeTooLarge {
                actual: length,
                maximum: self.config.max_node_bytes,
            });
        }
        Ok(())
    }

    /// Fetches and verifies one immutable node.
    ///
    /// # Errors
    ///
    /// Returns an error when the node is missing, malformed, oversized, or corrupt.
    pub fn get_node(&self, id: BlobTreeNodeId) -> Result<BlobTreeNode, StoreError> {
        let encoded = read_bounded(
            &self.nodes.join(hex(id.as_bytes())),
            self.config.max_node_bytes,
        )?;
        let node = BlobTreeNode::decode(&encoded)
            .map_err(|_| StoreError::Corrupt("node encoding is invalid"))?;
        if BlobTreeNodeId::for_encoded_bytes(&encoded) != id {
            return Err(StoreError::Corrupt("node identity mismatch"));
        }
        Ok(node)
    }

    /// Returns the store's root directory.
    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }
}

/// Persists namespace bindings bottom-up without synchronizing unrelated parent filesystems.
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

/// Durably binds a name to immutable bytes without replacing existing content.
fn publish(directory: &Path, name: &str, bytes: &[u8]) -> Result<(), StoreError> {
    publish_with_sync(directory, name, bytes, sync_directory)
}

/// Synchronizes the published name even when another attempt created it before this call.
fn publish_with_sync(
    directory: &Path,
    name: &str,
    bytes: &[u8],
    synchronize: impl FnOnce(&Path) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    let target = directory.join(name);
    if target.try_exists()? {
        verify_existing(&target, bytes)?;
        return synchronize(directory);
    }
    let next_path = || {
        directory.join(format!(
            ".{name}.{}.tmp",
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
        ))
    };
    publish_new(directory, &target, next_path, bytes, synchronize)
}

/// Publishes through a fresh staging path and removes only a file created by this attempt.
fn publish_new(
    directory: &Path,
    target: &Path,
    mut next_path: impl FnMut() -> PathBuf,
    bytes: &[u8],
    synchronize: impl FnOnce(&Path) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    // The counter restarts in each process. Never claim or remove another attempt's file.
    let (temporary, mut file) = loop {
        let path = next_path();
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => break (path, file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    };
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        match fs::hard_link(&temporary, target) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                verify_existing(target, bytes)
            }
            Err(error) => Err(error.into()),
        }
    })();
    let cleanup = fs::remove_file(temporary);
    result?;
    cleanup?;
    synchronize(directory)
}

/// Allows reuse only if the published bytes match exactly, even for the format marker.
fn verify_existing(path: &Path, expected: &[u8]) -> Result<(), StoreError> {
    let limit = u64::try_from(expected.len())
        .map_err(|_| StoreError::Corrupt("published object exceeds address space"))?;
    let actual = read_bounded(path, limit)?;
    if actual == expected {
        Ok(())
    } else {
        Err(StoreError::Corrupt(
            "published object content does not match its identity",
        ))
    }
}

/// Checks the file size before allocating space for the immutable object.
fn read_bounded(path: &Path, limit: u64) -> Result<Bytes, StoreError> {
    let (mut file, length) = open_bounded(path, limit)?;
    let capacity = usize::try_from(length)
        .map_err(|_| StoreError::Corrupt("stored object exceeds address space"))?;
    let mut bytes = Vec::with_capacity(capacity);
    file.read_to_end(&mut bytes)?;
    Ok(Bytes::from(bytes))
}

/// Opens a regular file and checks the extent from that same handle without reading data.
fn open_bounded(path: &Path, limit: u64) -> Result<(File, u64), StoreError> {
    let file = File::open(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            StoreError::Missing
        } else {
            StoreError::Io(error)
        }
    })?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(StoreError::Corrupt("stored object is not a regular file"));
    }
    let length = metadata.len();
    if length > limit {
        return Err(StoreError::Corrupt(
            "stored object exceeds configured bound",
        ));
    }
    Ok((file, length))
}

/// Persists directory entries, which syncing the object file alone does not guarantee.
fn sync_directory(path: &Path) -> Result<(), StoreError> {
    File::open(path)?.sync_all()?;
    Ok(())
}

/// Encodes identity bytes as a lowercase filename, preserving leading zeros.
fn hex(bytes: &[u8]) -> String {
    let mut value = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        write!(value, "{byte:02x}").expect("writing to String cannot fail");
    }
    value
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicU64;

    use sea_core::BlobTreeId;

    use super::*;

    static NEXT_DIRECTORY: AtomicU64 = AtomicU64::new(1);

    /// Keeps filesystem fixtures inside this checkout, independent of the host temporary directory.
    fn test_directory() -> PathBuf {
        let root = PathBuf::from("target").join(format!(
            "sea-content-addressed-{}-{}",
            std::process::id(),
            NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(root.parent().unwrap()).unwrap();
        root
    }

    #[test]
    fn namespace_creation_synchronizes_bottom_up_and_propagates_failure() {
        let root = test_directory();
        let nested = root.join("parent").join("store");
        let mut synchronized = Vec::new();
        let opened = ContentStore::open_with_sync(&nested, StoreConfig::default(), |directory| {
            synchronized.push(directory.to_path_buf());
            Ok(())
        })
        .unwrap();
        let canonical = fs::canonicalize(&nested).unwrap();
        assert_eq!(opened.root(), canonical);
        assert!(canonical.join("blobs").is_dir());
        assert!(canonical.join("directories").is_dir());
        let expected: Vec<_> = canonical
            .ancestors()
            .take_while(|ancestor| {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    fs::metadata(ancestor).unwrap().dev() == fs::metadata(&canonical).unwrap().dev()
                }
                #[cfg(not(unix))]
                {
                    let _ = ancestor;
                    true
                }
            })
            .map(Path::to_path_buf)
            .collect();
        assert_eq!(synchronized, expected);
        let parent = canonical.parent().unwrap();
        synchronized.clear();
        let failed = ContentStore::open_with_sync(&nested, StoreConfig::default(), |directory| {
            synchronized.push(directory.to_path_buf());
            if directory == parent {
                Err(std::io::ErrorKind::PermissionDenied.into())
            } else {
                Ok(())
            }
        });
        fs::remove_dir_all(root).unwrap();
        assert!(matches!(
            failed,
            Err(StoreError::Io(error)) if error.kind() == std::io::ErrorKind::PermissionDenied
        ));
        assert_eq!(synchronized, [canonical.clone(), parent.to_path_buf()]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn namespace_sync_stops_before_another_filesystem() {
        let mut synchronized = Vec::new();
        sync_namespace(Path::new("/proc"), |directory| {
            synchronized.push(directory.to_path_buf());
            Ok(())
        })
        .unwrap();
        assert_eq!(synchronized, [PathBuf::from("/proc")]);
    }

    #[test]
    fn rejects_unmarked_content_before_creating_any_files() {
        let root = test_directory();
        fs::create_dir_all(root.join("directories")).unwrap();
        assert!(matches!(
            ContentStore::open(&root, StoreConfig::default()),
            Err(StoreError::Corrupt("incompatible content store format"))
        ));
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn blobs_and_nodes_reopen_and_verify() {
        let root = test_directory();
        let store = ContentStore::open(&root, StoreConfig::default()).unwrap();
        let blob = store.put_blob(&Bytes::from_static(b"content")).unwrap();
        let node = BlobTreeNode::new(vec![BlobTreeId::from(blob)]);
        let node_id = store.put_node(&node).unwrap();
        drop(store);

        let reopened = ContentStore::open(&root, StoreConfig::default()).unwrap();
        assert_eq!(
            reopened.get_blob(blob).unwrap(),
            Bytes::from_static(b"content")
        );
        assert_eq!(reopened.get_node(node_id).unwrap(), node);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn enforces_blob_bounds_but_trusts_published_payloads() {
        let root = test_directory();
        let store = ContentStore::open(
            &root,
            StoreConfig {
                max_blob_bytes: 3,
                max_node_bytes: 1024,
            },
        )
        .unwrap();
        assert!(matches!(
            store.put_blob(&Bytes::from_static(b"four")),
            Err(StoreError::BlobTooLarge { .. })
        ));
        let boundary = store.put_blob(&Bytes::from_static(b"max")).unwrap();
        assert_eq!(
            store.get_blob(boundary).unwrap(),
            Bytes::from_static(b"max")
        );
        let blob = store.put_blob(&Bytes::from_static(b"ok")).unwrap();
        fs::write(store.blobs.join(hex(blob.as_bytes())), b"four").unwrap();
        assert!(matches!(
            store.get_blob(blob),
            Err(StoreError::Corrupt(
                "stored object exceeds configured bound"
            ))
        ));
        fs::write(store.blobs.join(hex(blob.as_bytes())), b"no").unwrap();
        assert_eq!(store.get_blob(blob).unwrap(), b"no"[..]);
        fs::write(store.blobs.join(hex(blob.as_bytes())), b"n").unwrap();
        assert_eq!(store.get_blob(blob).unwrap(), b"n"[..]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_node_bounds_and_corruption() {
        let root = test_directory();
        let node = BlobTreeNode::new(vec![BlobTreeId::from([1; 32])]);
        let bounded_store = ContentStore::open(
            &root,
            StoreConfig {
                max_blob_bytes: 1024,
                max_node_bytes: 0,
            },
        )
        .unwrap();
        assert!(matches!(
            bounded_store.put_node(&node),
            Err(StoreError::NodeTooLarge {
                actual: 32,
                maximum: 0
            })
        ));
        assert_eq!(fs::read_dir(&bounded_store.nodes).unwrap().count(), 0);
        drop(bounded_store);

        let boundary_store = ContentStore::open(
            &root,
            StoreConfig {
                max_blob_bytes: 1024,
                max_node_bytes: 32,
            },
        )
        .unwrap();
        let boundary_id = boundary_store.put_node(&node).unwrap();
        assert_eq!(boundary_store.get_node(boundary_id).unwrap(), node);
        fs::write(
            boundary_store.nodes.join(hex(boundary_id.as_bytes())),
            [1; 33],
        )
        .unwrap();
        assert!(matches!(
            boundary_store.get_node(boundary_id),
            Err(StoreError::Corrupt(
                "stored object exceeds configured bound"
            ))
        ));
        fs::remove_file(boundary_store.nodes.join(hex(boundary_id.as_bytes()))).unwrap();
        drop(boundary_store);

        let store = ContentStore::open(&root, StoreConfig::default()).unwrap();
        let node_id = store.put_node(&node).unwrap();
        fs::write(store.nodes.join(hex(node_id.as_bytes())), b"invalid").unwrap();
        assert!(matches!(
            store.get_node(node_id),
            Err(StoreError::Corrupt("node encoding is invalid"))
        ));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_node_identity_mismatch() {
        let root = test_directory();
        let store = ContentStore::open(&root, StoreConfig::default()).unwrap();
        let expected = BlobTreeNode::default();
        let expected_id = store.put_node(&expected).unwrap();
        let different = BlobTreeNode::new(vec![BlobTreeId::from(BlobId::for_bytes(b"different"))]);
        fs::write(
            store.nodes.join(hex(expected_id.as_bytes())),
            different.encode(),
        )
        .unwrap();

        assert!(matches!(
            store.get_node(expected_id),
            Err(StoreError::Corrupt("node identity mismatch"))
        ));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reports_missing_objects() {
        let root = test_directory();
        let store = ContentStore::open(&root, StoreConfig::default()).unwrap();
        assert!(matches!(
            store.get_blob(BlobId::for_bytes(b"missing")),
            Err(StoreError::Missing)
        ));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn publication_verifies_existing_content() {
        let root = test_directory();
        fs::create_dir(&root).unwrap();
        let target = root.join("object");
        fs::write(&target, b"existing").unwrap();

        publish(&root, "object", b"existing").unwrap();
        assert!(matches!(
            publish(&root, "object", b"replacement"),
            Err(StoreError::Corrupt(_))
        ));
        assert_eq!(fs::read(&target).unwrap(), b"existing");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn format_marker_skips_abandoned_staging_files_after_restart() {
        let root = test_directory();
        fs::create_dir_all(&root).unwrap();
        let abandoned = root.join("..sea-format.1.tmp");
        fs::write(&abandoned, b"other publisher").unwrap();
        let mut names = [abandoned.clone(), root.join("..sea-format.2.tmp")].into_iter();
        publish_new(
            &root,
            &root.join(".sea-format"),
            || names.next().unwrap(),
            b"sea:ordered-nodes:v2",
            sync_directory,
        )
        .unwrap();
        ContentStore::open(&root, StoreConfig::default()).unwrap();
        assert_eq!(fs::read(&abandoned).unwrap(), b"other publisher");
        assert!(!root.join("..sea-format.2.tmp").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn publication_cleanup_preserves_existing_content() {
        let root = test_directory();
        fs::create_dir_all(&root).unwrap();
        let target = root.join("object");
        let staging = root.join("staging");
        fs::write(&target, b"existing").unwrap();
        assert!(matches!(
            publish_new(&root, &target, || staging.clone(), b"new", sync_directory),
            Err(StoreError::Corrupt(_))
        ));
        assert_eq!(fs::read(&target).unwrap(), b"existing");
        assert!(!staging.exists(), "an owned failed publication is cleaned");
        publish_new(
            &root,
            &target,
            || staging.clone(),
            b"existing",
            sync_directory,
        )
        .unwrap();
        assert!(!staging.exists(), "a deduplicated race is cleaned");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn existing_and_racing_publications_propagate_directory_sync_failure() {
        let root = test_directory();
        fs::create_dir_all(&root).unwrap();
        let target = root.join("object");
        let staging = root.join("staging");
        fs::write(&target, b"existing").unwrap();
        let reject_sync = |path: &Path| {
            assert_eq!(path, root);
            Err(StoreError::Io(std::io::ErrorKind::PermissionDenied.into()))
        };
        let existing = publish_with_sync(&root, "object", b"existing", reject_sync);
        let racing = publish_new(&root, &target, || staging.clone(), b"existing", reject_sync);
        let fresh = publish_with_sync(&root, "fresh", b"new", reject_sync);
        assert!(!staging.exists());
        assert_eq!(fs::read(&target).unwrap(), b"existing");
        assert_eq!(fs::read(root.join("fresh")).unwrap(), b"new");
        fs::remove_dir_all(root).unwrap();
        for result in [existing, racing, fresh] {
            assert!(matches!(
                result,
                Err(StoreError::Io(error)) if error.kind() == std::io::ErrorKind::PermissionDenied
            ));
        }
    }
}
