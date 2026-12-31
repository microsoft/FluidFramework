//! Independent content-addressed blob-tree storage.
//!
//! Identities describe content and can be computed or decoded without proving that content is
//! stored. The store's [`super::StorageHandle`] is the corresponding availability capability: it
//! identifies a tree and carries backend-defined provenance needed to establish that the complete
//! tree is available to a compatible store.

use async_trait::async_trait;
use bytes::Bytes;

use crate::{BlobId, BlobTreeId, BlobTreeNode, BlobTreeNodeId};

use super::ReferenceableStore;

/// Publication evidence or a repairable direct dependency and its ordinary rejection.
#[derive(Debug)]
pub enum NodePublication<H, E> {
    /// The complete tree is available.
    Stored(H),
    /// The parent was not published. Damage to already published trees is an error instead.
    Missing(BlobTreeId, E),
}

/// An independently useful store of immutable blobs and node trees.
///
/// Blob and node publication is idempotent by content identity. Successfully publishing a
/// node guarantees that every transitive child is available. A backend may retain
/// unreachable content; collection is outside this contract.
#[async_trait]
pub trait BlobStore: ReferenceableStore<Id = BlobTreeId> {
    /// Publishes or deduplicates one immutable blob and returns evidence of its availability.
    async fn put_blob(&self, payload: Bytes) -> Result<Self::Handle, Self::Error>;

    /// Publishes exactly the declared extent. Backends can stage it incrementally.
    /// Storage futures require `Send`; browser-local readers use the session fallback.
    #[cfg(not(target_arch = "wasm32"))]
    async fn put_blob_body(
        &self,
        body: crate::BlobBody,
    ) -> Result<Self::Handle, crate::BlobUploadError<Self::Error>> {
        self.put_blob(body.collect().await?)
            .await
            .map_err(crate::BlobUploadError::Source)
    }

    /// Fetches one immutable blob, trusting published payload bytes.
    ///
    /// Ordinary reads need not recompute the content hash. Callers requiring integrity validation
    /// must verify the stored representation against `id` before transforming it.
    async fn get_blob(&self, id: BlobId) -> Result<Bytes, Self::Error>;

    /// Opens an owned known-length body under the same visibility rules as [`Self::get_blob`].
    ///
    /// The compatibility implementation materializes through `get_blob`.
    /// Implementations overriding both operations must avoid mutually recursive defaults.
    /// Read errors after opening are reported by the body. An opened file's extent bounds its
    /// transfer but cannot detect every truncation or alteration that occurred before opening.
    async fn open_blob(&self, id: BlobId) -> Result<crate::BlobBody, Self::Error> {
        self.get_blob(id).await.map(crate::BlobBody::from)
    }

    /// Publishes or deduplicates a node after verifying all transitive children.
    async fn put_node(&self, node: BlobTreeNode) -> Result<Self::Handle, Self::Error> {
        match self.publish_node(node).await? {
            NodePublication::Stored(handle) => Ok(handle),
            NodePublication::Missing(_, rejection) => Err(rejection),
        }
    }

    /// Preserves an absent direct child from validation without an extra lookup.
    async fn publish_node(
        &self,
        node: BlobTreeNode,
    ) -> Result<NodePublication<Self::Handle, Self::Error>, Self::Error>;

    /// Fetches one immutable node, which must match `id`.
    ///
    /// Callers rely on this and do not verify the identity again.
    async fn get_node(&self, id: BlobTreeNodeId) -> Result<BlobTreeNode, Self::Error>;
}
