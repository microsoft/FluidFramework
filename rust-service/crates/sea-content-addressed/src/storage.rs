//! Blob capabilities over the immutable content-addressed object engine.
//!
//! [`ContentStore`] stores immutable objects independently of document factories.
//! Trait publication returns [`crate::storage::ContentHandle`] evidence scoped to the store's canonical
//! namespace; equal content identities from another namespace do not establish local availability.
//!
//! Node publication verifies every child tree; handle resolution verifies the complete reachable tree.
//! Each tree verification visits shared subtrees once.
//! A missing root resolves as absent, while a stored root with a missing descendant
//! is corruption. Handles retain provenance but no writer lock, so a compatible reopened store can
//! revalidate them.

use crate::{ContentStore, StoreError};
use async_trait::async_trait;
use bytes::Bytes;
use sea_core::{
    BlobBody, BlobId, BlobTreeId, BlobTreeIdKind, BlobTreeNode, BlobTreeNodeId, ClassifiedError,
    ErrorKind,
    storage::{BlobStore, NodePublication, ReferenceableStore, StorageHandle, StorageSurface},
};
use std::{collections::BTreeSet, path::PathBuf, sync::Arc};

/// Evidence scoped to one canonical content namespace; retains no writer lock.
#[derive(Clone, Debug)]
pub struct ContentHandle {
    /// Stable stored identity.
    id: BlobTreeId,
    /// Namespace provenance revalidated whenever the handle is used.
    root: Arc<PathBuf>,
}

impl StorageHandle for ContentHandle {
    type Id = BlobTreeId;
    fn id(&self) -> BlobTreeId {
        self.id
    }
}

impl ClassifiedError for StoreError {
    fn kind(&self) -> ErrorKind {
        match self {
            Self::Io(_) => ErrorKind::Unavailable,
            Self::Corrupt(_) => ErrorKind::Corrupt,
            Self::Missing
            | Self::IncompatibleHandle
            | Self::BlobTooLarge { .. }
            | Self::NodeTooLarge { .. } => ErrorKind::Rejected,
        }
    }
}

impl StorageSurface for ContentStore {
    type Error = StoreError;
}

impl ContentStore {
    /// A concurrent publisher can complete both the child and parent after the miss.
    async fn after_child_miss(
        &self,
        parent: &BlobTreeNode,
        child: BlobTreeId,
        synchronize: impl FnOnce(&std::path::Path) -> Result<(), StoreError>,
    ) -> Result<NodePublication<ContentHandle, StoreError>, StoreError> {
        let id = parent.id();
        Ok(match self.resolve(BlobTreeId::from(id)).await? {
            Some(handle) => {
                // A concurrent publisher's link may be visible before its directory sync.
                crate::publish_with_sync(
                    &self.nodes,
                    &crate::hex(id.as_bytes()),
                    parent.as_bytes(),
                    synchronize,
                )?;
                NodePublication::Stored(handle)
            }
            None => NodePublication::Missing(child, StoreError::Missing),
        })
    }

    /// Verifies all reachable objects, visiting shared subtrees only once.
    fn verify_tree(
        &self,
        root: BlobTreeId,
        visited: &mut BTreeSet<BlobTreeId>,
    ) -> Result<(), StoreError> {
        let mut pending = vec![root];
        while let Some(id) = pending.pop() {
            if !visited.insert(id) {
                continue;
            }
            let classify = |error| match error {
                StoreError::Missing if id != root => {
                    StoreError::Corrupt("missing transitive dependency")
                }
                other => other,
            };
            match id.kind() {
                BlobTreeIdKind::Blob(id) => {
                    if BlobId::for_bytes(&self.get_blob(id).map_err(classify)?) != id {
                        return Err(StoreError::Corrupt("blob identity mismatch"));
                    }
                }
                BlobTreeIdKind::Node(id) => {
                    pending.extend(
                        self.get_node(id)
                            .map_err(classify)?
                            .children()
                            .iter()
                            .copied(),
                    );
                }
            }
        }
        Ok(())
    }

    /// Mints a handle after successful transitive validation.
    fn handle(&self, id: BlobTreeId) -> ContentHandle {
        ContentHandle {
            id,
            root: Arc::new(self.root.clone()),
        }
    }
}

#[async_trait]
impl ReferenceableStore for ContentStore {
    type Id = BlobTreeId;
    type Handle = ContentHandle;
    async fn resolve(&self, id: BlobTreeId) -> Result<Option<ContentHandle>, StoreError> {
        let present = match id.kind() {
            BlobTreeIdKind::Blob(id) => crate::open_bounded(
                &self.blobs.join(crate::hex(id.as_bytes())),
                self.config.max_blob_bytes,
            )
            .map(|_| ()),
            BlobTreeIdKind::Node(id) => self.get_node(id).map(|_| ()),
        };
        match present {
            Err(StoreError::Missing) => return Ok(None),
            other => other?,
        }
        self.verify_tree(id, &mut BTreeSet::new())
            .map_err(|error| match error {
                StoreError::Missing => StoreError::Corrupt("missing transitive dependency"),
                other => other,
            })?;
        Ok(Some(self.handle(id)))
    }
    async fn ensure_available(&self, handle: &ContentHandle) -> Result<(), StoreError> {
        if *handle.root != self.root {
            return Err(StoreError::IncompatibleHandle);
        }
        self.resolve(handle.id)
            .await?
            .map(|_| ())
            .ok_or(StoreError::Missing)
    }
}

#[async_trait]
impl BlobStore for ContentStore {
    async fn put_blob(&self, payload: Bytes) -> Result<ContentHandle, StoreError> {
        self.put_blob(&payload)
            .map(|id| self.handle(BlobTreeId::from(id)))
    }
    async fn get_blob(&self, id: BlobId) -> Result<Bytes, StoreError> {
        Ok(self.open_blob(id).await?.collect().await?)
    }
    async fn open_blob(&self, id: BlobId) -> Result<BlobBody, StoreError> {
        let path = self.blobs.join(crate::hex(id.as_bytes()));
        let maximum = self.config.max_blob_bytes;
        let (file, length) =
            tokio::task::spawn_blocking(move || crate::open_bounded(&path, maximum))
                .await
                .map_err(std::io::Error::other)??;
        let mut reader = tokio::fs::File::from_std(file);
        reader.set_max_buf_size(64 * 1024);
        Ok(BlobBody::Reader {
            length,
            reader: Box::pin(reader),
        })
    }
    async fn publish_node(
        &self,
        node: BlobTreeNode,
    ) -> Result<NodePublication<ContentHandle, StoreError>, StoreError> {
        self.check_node_size(&node)?;
        let mut visited = BTreeSet::new();
        for child in node.children() {
            match self.verify_tree(*child, &mut visited) {
                Err(StoreError::Missing) => {
                    return self
                        .after_child_miss(&node, *child, crate::sync_directory)
                        .await;
                }
                other => other?,
            }
        }
        self.put_node(&node)
            .map(|id| NodePublication::Stored(self.handle(BlobTreeId::from(id))))
    }
    async fn get_node(&self, id: BlobTreeNodeId) -> Result<BlobTreeNode, StoreError> {
        self.get_node(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::StoreConfig;
    use std::fs;

    #[test]
    fn errors_preserve_caller_recovery_classification() {
        for (error, expected) in [
            (
                StoreError::Io(std::io::ErrorKind::PermissionDenied.into()),
                ErrorKind::Unavailable,
            ),
            (StoreError::Corrupt("invalid"), ErrorKind::Corrupt),
            (StoreError::Missing, ErrorKind::Rejected),
            (StoreError::IncompatibleHandle, ErrorKind::Rejected),
            (
                StoreError::BlobTooLarge {
                    actual: 2,
                    maximum: 1,
                },
                ErrorKind::Rejected,
            ),
            (
                StoreError::NodeTooLarge {
                    actual: 2,
                    maximum: 1,
                },
                ErrorKind::Rejected,
            ),
        ] {
            assert_eq!(error.kind(), expected);
        }
    }

    #[tokio::test]
    async fn closure_provenance_reopen_and_missing_dependency() {
        let root = PathBuf::from("target").join(format!("sea-next-content-{}", std::process::id()));
        let store = ContentStore::open(root.join("first"), StoreConfig::default()).unwrap();
        let other = ContentStore::open(root.join("other"), StoreConfig::default()).unwrap();
        let blob = BlobStore::put_blob(&store, Bytes::from_static(b"content"))
            .await
            .unwrap();
        let foreign = BlobStore::put_blob(&other, Bytes::from_static(b"content"))
            .await
            .unwrap();
        assert!(matches!(
            store.ensure_available(&foreign).await,
            Err(StoreError::IncompatibleHandle)
        ));
        let node = BlobTreeNode::new(vec![blob.id()]);
        let tree = BlobStore::put_node(&store, node.clone()).await.unwrap();
        let missing = BlobTreeNode::new(vec![BlobTreeId::from(BlobId::for_bytes(b"absent"))]);
        let publisher = ContentStore::open(root.join("first"), StoreConfig::default()).unwrap();
        let concurrent =
            BlobTreeNode::new(vec![BlobTreeId::from(BlobId::for_bytes(b"concurrent"))]);
        let child = concurrent.children()[0];
        assert!(store.resolve(child).await.unwrap().is_none());
        publisher
            .put_blob(&Bytes::from_static(b"concurrent"))
            .unwrap();
        let expected = BlobStore::put_node(&publisher, concurrent.clone())
            .await
            .unwrap();
        assert!(matches!(
            store
                .after_child_miss(&concurrent, child, |directory| {
                    assert_eq!(directory, store.nodes);
                    Err(StoreError::Io(std::io::Error::other(
                        "directory sync failed",
                    )))
                })
                .await,
            Err(StoreError::Io(_))
        ));
        assert!(matches!(
            store.after_child_miss(&concurrent, child, crate::sync_directory).await.unwrap(),
            NodePublication::Stored(handle) if handle.id() == expected.id()
        ));
        let small = ContentStore::open(
            root.join("small"),
            StoreConfig {
                max_node_bytes: 4,
                ..StoreConfig::default()
            },
        )
        .unwrap();
        assert!(matches!(
            small.publish_node(missing.clone()).await,
            Err(StoreError::NodeTooLarge { .. })
        ));
        assert!(BlobStore::put_node(&store, missing.clone()).await.is_err());
        let absent = BlobTreeId::from(missing.id());
        let parent = BlobTreeNode::new(vec![absent, absent]);
        for (node, expected) in [(&missing, missing.children()[0]), (&parent, absent)] {
            assert!(matches!(store.publish_node(node.clone()).await.unwrap(),
                NodePublication::Missing(id, _) if id == expected));
        }
        assert!(
            store
                .resolve(BlobTreeId::from(missing.id()))
                .await
                .unwrap()
                .is_none()
        );
        store.put_blob(&Bytes::from_static(b"absent")).unwrap();
        for node in [missing, parent.clone(), parent] {
            assert!(matches!(
                store.publish_node(node).await.unwrap(),
                NodePublication::Stored(_)
            ));
        }
        drop(store);
        let reopened = ContentStore::open(root.join("first"), StoreConfig::default()).unwrap();
        reopened.ensure_available(&tree).await.unwrap();
        for entry in fs::read_dir(root.join("first/blobs")).unwrap() {
            fs::remove_file(entry.unwrap().path()).unwrap();
        }
        assert!(matches!(
            reopened.resolve(tree.id()).await,
            Err(StoreError::Corrupt(_))
        ));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn trait_publication_and_resolution_validate_transitive_content() {
        let root =
            PathBuf::from("target").join(format!("sea-content-closure-{}", std::process::id()));
        let store = ContentStore::open(&root, StoreConfig::default()).unwrap();
        let leaf = BlobStore::put_blob(&store, Bytes::from_static(b"leaf"))
            .await
            .unwrap();
        let child = BlobTreeNode::new(vec![leaf.id()]);
        let child_handle = BlobStore::put_node(&store, child.clone()).await.unwrap();
        let parent = BlobTreeNode::new(vec![child_handle.id(), child_handle.id()]);
        let parent_id = BlobTreeId::from(parent.id());
        let alias = ContentStore::open(root.join("."), StoreConfig::default()).unwrap();
        alias.ensure_available(&child_handle).await.unwrap();
        assert_eq!(
            alias
                .resolve(child_handle.id())
                .await
                .unwrap()
                .unwrap()
                .id(),
            child_handle.id()
        );
        let BlobTreeIdKind::Blob(leaf_id) = leaf.id().kind() else {
            panic!("expected leaf");
        };
        let leaf_path = store.blobs.join(crate::hex(leaf_id.as_bytes()));
        fs::remove_file(&leaf_path).unwrap();
        assert!(matches!(
            BlobStore::put_node(&store, parent.clone()).await,
            Err(StoreError::Corrupt(_))
        ));
        assert!(matches!(
            store.publish_node(child).await,
            Err(StoreError::Corrupt(_))
        ));
        assert!(store.resolve(parent_id).await.unwrap().is_none());
        assert!(matches!(
            store.resolve(child_handle.id()).await,
            Err(StoreError::Corrupt("missing transitive dependency"))
        ));
        assert!(matches!(
            store.ensure_available(&child_handle).await,
            Err(StoreError::Corrupt("missing transitive dependency"))
        ));
        BlobStore::put_blob(&store, Bytes::from_static(b"leaf"))
            .await
            .unwrap();
        let parent_handle = BlobStore::put_node(&store, parent).await.unwrap();
        alias.ensure_available(&parent_handle).await.unwrap();
        fs::write(&leaf_path, b"fake").unwrap();
        let unpublished = BlobTreeNode::new(vec![parent_handle.id()]);
        assert!(matches!(
            store.publish_node(unpublished.clone()).await,
            Err(StoreError::Corrupt("blob identity mismatch"))
        ));
        assert!(
            store
                .resolve(unpublished.id().into())
                .await
                .unwrap()
                .is_none()
        );
        assert!(matches!(
            alias.ensure_available(&parent_handle).await,
            Err(StoreError::Corrupt("blob identity mismatch"))
        ));
        assert!(matches!(
            alias.resolve(parent_id).await,
            Err(StoreError::Corrupt("blob identity mismatch"))
        ));
        fs::remove_file(&leaf_path).unwrap();
        fs::create_dir(&leaf_path).unwrap();
        let reopened = ContentStore::open(&root, StoreConfig::default()).unwrap();
        assert!(reopened.resolve(leaf.id()).await.is_err());
        assert!(reopened.ensure_available(&parent_handle).await.is_err());
        let another = BlobTreeNode::new(vec![leaf.id(); 2]);
        assert!(BlobStore::put_node(&reopened, another).await.is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn opened_blob_extents_survive_growth_and_reject_short_reads() {
        let root =
            PathBuf::from("target").join(format!("sea-content-bodies-{}", std::process::id()));
        let store = ContentStore::open(&root, StoreConfig::default()).unwrap();
        let id = store.put_blob(&Bytes::from_static(b"content")).unwrap();
        let path = store.blobs.join(crate::hex(id.as_bytes()));
        let first = store.open_blob(id).await.unwrap();
        let second = store.open_blob(id).await.unwrap();
        assert!(matches!(first, BlobBody::Reader { .. }));
        {
            use std::io::Write as _;
            fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap()
                .write_all(b"extra")
                .unwrap();
        }
        let (first, second) = tokio::try_join!(first.collect(), second.collect()).unwrap();
        assert_eq!(first, b"content"[..]);
        assert_eq!(second, first);
        let shortened = store.open_blob(id).await.unwrap();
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
        let empty = store.put_blob(&Bytes::new()).unwrap();
        assert!(
            store
                .open_blob(empty)
                .await
                .unwrap()
                .collect()
                .await
                .unwrap()
                .is_empty()
        );
        fs::remove_file(path).unwrap();
        assert!(matches!(
            store.open_blob(id).await,
            Err(StoreError::Missing)
        ));
        fs::remove_dir_all(root).unwrap();
    }
}
