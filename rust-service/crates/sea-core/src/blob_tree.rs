//! Bounded session content requests and single-root convenience reads.

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::StreamExt;

use crate::{
    BlobId, BlobTreeId, BlobTreeNode, BlobTreeNodeId, ClassifiedError, ErrorKind, SeaArchive,
    SessionStream,
};

/// Maximum explicit roots accepted by one content request.
pub const MAX_BLOB_TREE_ROOTS: usize = 4096;
/// Maximum unique items returned by one content request.
pub const MAX_BLOB_TREE_ITEMS: usize = 4096;
/// Soft response-byte limit; the first root is returned even when it exceeds this limit.
pub const MAX_BLOB_TREE_BYTES: usize = 16 * 1024 * 1024;
/// Maximum node entries inspected by one content request.
pub const MAX_BLOB_TREE_WORK: usize = 65_536;

/// Advisory descendant selection; explicit roots are always eligible.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct BlobTreeHint {
    /// At each node, include leaves in the first `blob_child_prefix` positions.
    /// Node children always qualify and count toward the index. Zero selects nodes only.
    pub blob_child_prefix: u32,
    /// Maximum additional unique items, excluding all explicit roots.
    pub max_extra_items: u32,
}

/// One requested content item, retaining its stored identity through payload decoration.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BlobTreeItem {
    /// A leaf, with bytes decoded by any session decorators.
    Blob { id: BlobId, bytes: Bytes },
    /// An immutable node.
    Node {
        /// Identity of the encoded sequence.
        id: BlobTreeNodeId,
        /// Ordered references, including children absent from this response.
        node: BlobTreeNode,
    },
}

impl BlobTreeItem {
    /// Returns the typed stored identity.
    #[must_use]
    pub fn id(&self) -> BlobTreeId {
        match self {
            Self::Blob { id, .. } => BlobTreeId::from(*id),
            Self::Node { id, .. } => BlobTreeId::from(*id),
        }
    }
}

/// A finite content response. Normal completion does not prove complete descendant coverage.
pub type BlobTreeStream<E> = SessionStream<BlobTreeItem, E>;

/// One requested content item whose leaf owns its exact transfer extent.
pub enum BlobTreeBodyItem {
    /// A known-length leaf, decoded by any session decorators.
    Blob {
        /// Identity of the stored representation, not necessarily decoded application bytes.
        id: BlobId,
        /// Owns the payload source independently of traversal.
        body: crate::BlobBody,
    },
    /// A materialized immutable node.
    Node {
        /// Identity of the canonical node bytes.
        id: BlobTreeNodeId,
        /// Validated node entries.
        node: BlobTreeNode,
    },
}

impl BlobTreeBodyItem {
    /// Returns the typed stored identity.
    #[must_use]
    pub fn id(&self) -> BlobTreeId {
        match self {
            Self::Blob { id, .. } => BlobTreeId::from(*id),
            Self::Node { id, .. } => BlobTreeId::from(*id),
        }
    }
}

/// A finite body response with the same ordering and truncation rules as [`BlobTreeStream`].
pub type BlobTreeBodyStream<E> = SessionStream<BlobTreeBodyItem, E>;

impl BlobTreeItem {
    /// Wraps resident payloads without copying them or changing their stored identities.
    #[must_use]
    pub fn into_body(self) -> BlobTreeBodyItem {
        match self {
            Self::Blob { id, bytes } => BlobTreeBodyItem::Blob {
                id,
                body: bytes.into(),
            },
            Self::Node { id, node } => BlobTreeBodyItem::Node { id, node },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn materialized_node_construction_needs_no_payload_type_annotation() {
        let node = BlobTreeNode::default();
        let id = node.id();
        assert_eq!(BlobTreeItem::Node { id, node }.id(), BlobTreeId::from(id));
    }
}

/// Failure to read the first explicitly requested content item.
#[derive(Debug)]
pub enum BlobTreeReadError<E> {
    /// Unchanged source failure.
    Source(E),
    /// A nonempty successful response did not contain its first root.
    MissingRoot,
    /// The first response item did not match the first root.
    UnexpectedItem,
}

impl<E: std::fmt::Display> std::fmt::Display for BlobTreeReadError<E> {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Source(error) => error.fmt(formatter),
            Self::MissingRoot => formatter.write_str("content response omitted its first root"),
            Self::UnexpectedItem => {
                formatter.write_str("content response returned an unexpected root")
            }
        }
    }
}

impl<E: std::error::Error + 'static> std::error::Error for BlobTreeReadError<E> {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Source(error) => Some(error),
            Self::MissingRoot | Self::UnexpectedItem => None,
        }
    }
}

impl<E: ClassifiedError> ClassifiedError for BlobTreeReadError<E> {
    fn kind(&self) -> ErrorKind {
        match self {
            Self::Source(error) => error.kind(),
            Self::MissingRoot | Self::UnexpectedItem => ErrorKind::Corrupt,
        }
    }
}

/// Single-item reads built on the session's content-stream primitive.
///
/// A missing first item or a different typed identity is a corrupt response.
/// Source errors keep their classification. The stored identity need not hash the decoded payload.
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
pub trait SeaArchiveExt: SeaArchive {
    /// Reads one leaf without requesting descendants.
    ///
    /// # Errors
    /// Returns source failures or a malformed first-root response.
    async fn get_blob(&self, id: BlobId) -> Result<Bytes, BlobTreeReadError<Self::Error>> {
        match self
            .get_blob_trees(vec![BlobTreeId::from(id)], BlobTreeHint::default())
            .next()
            .await
            .ok_or(BlobTreeReadError::MissingRoot)?
            .map_err(BlobTreeReadError::Source)?
        {
            BlobTreeItem::Blob { id: actual, bytes } if actual == id => Ok(bytes),
            _ => Err(BlobTreeReadError::UnexpectedItem),
        }
    }

    /// Reads one node without requesting descendants.
    ///
    /// # Errors
    /// Returns source failures or a malformed first-root response.
    async fn get_node(
        &self,
        id: BlobTreeNodeId,
    ) -> Result<BlobTreeNode, BlobTreeReadError<Self::Error>> {
        match self
            .get_blob_trees(vec![BlobTreeId::from(id)], BlobTreeHint::default())
            .next()
            .await
            .ok_or(BlobTreeReadError::MissingRoot)?
            .map_err(BlobTreeReadError::Source)?
        {
            BlobTreeItem::Node { id: actual, node } if actual == id => Ok(node),
            _ => Err(BlobTreeReadError::UnexpectedItem),
        }
    }
}

impl<S: SeaArchive + ?Sized> SeaArchiveExt for S {}
