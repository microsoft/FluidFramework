//! Content-addressed blobs and immutable node trees.
//!
//! Events may reference a [`BlobTreeId`], and snapshots use one as the root of their materialized
//! state. Leaves are identified from their bytes. Nodes identify ordered child references.

use std::{error::Error, fmt};

use blake3::Hasher;
use bytes::Bytes;
use zerocopy::{Immutable, IntoBytes};

/// Encoded size of one identity, including its kind.
pub(crate) const CONTENT_ID_BYTES: usize = 32;
const BLOB_DOMAIN: bool = false;
const NODE_DOMAIN: bool = true;
/// Bit of the first identity byte that holds the domain.
const DOMAIN_BIT: u8 = 0x80;

/// A malformed content identity or blob-node value.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BlobTreeError {
    /// A content identity did not contain exactly 32 bytes.
    InvalidIdLength {
        /// Number of bytes supplied by the caller.
        actual: usize,
    },
    /// The domain bit of an identity names the other kind of content.
    WrongKind,
    /// A node encoding was not a whole number of identities.
    InvalidNodeLength {
        /// Number of bytes supplied by the caller.
        actual: usize,
    },
}

impl fmt::Display for BlobTreeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidIdLength { actual } => {
                write!(
                    formatter,
                    "content identity has {actual} bytes; expected 32"
                )
            }
            Self::WrongKind => formatter.write_str("content identity has the wrong kind"),
            Self::InvalidNodeLength { actual } => {
                write!(
                    formatter,
                    "node has {actual} bytes; expected a multiple of 32"
                )
            }
        }
    }
}

impl Error for BlobTreeError {}

/// The BLAKE3 identity of an immutable binary leaf, with a clear domain bit.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct BlobId([u8; CONTENT_ID_BYTES]);

/// Incremental equivalent of [`BlobId::for_bytes`] for exact-length uploads.
#[derive(Default)]
pub struct BlobHasher(Hasher);

impl BlobHasher {
    /// Adds the next contiguous bytes in storage order.
    pub fn update(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }

    /// Returns the identity of all supplied bytes.
    #[must_use]
    pub fn finish(self) -> BlobId {
        BlobId(with_domain(BLOB_DOMAIN, self.0.finalize()))
    }
}

impl BlobId {
    /// Computes the identity of the supplied stored bytes.
    #[must_use]
    pub fn for_bytes(bytes: &[u8]) -> Self {
        Self(domain_hash(BLOB_DOMAIN, bytes))
    }

    /// Parses one raw identity.
    ///
    /// # Errors
    ///
    /// Returns an error when `bytes` is not exactly 32 bytes or identifies the other kind.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, BlobTreeError> {
        match BlobTreeId::from_bytes(bytes)?.kind() {
            BlobTreeIdKind::Blob(id) => Ok(id),
            BlobTreeIdKind::Node(_) => Err(BlobTreeError::WrongKind),
        }
    }

    /// Returns the canonical identity bytes.
    #[must_use]
    pub const fn as_bytes(&self) -> &[u8; CONTENT_ID_BYTES] {
        &self.0
    }
}

/// The BLAKE3 identity of an immutable node, with a set domain bit.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct BlobTreeNodeId([u8; CONTENT_ID_BYTES]);

impl BlobTreeNodeId {
    /// Computes the node identity of the supplied encoded bytes.
    ///
    /// Hashes bytes as provided, without validating that they encode a canonical node.
    #[must_use]
    pub fn for_encoded_bytes(bytes: &[u8]) -> Self {
        Self(domain_hash(NODE_DOMAIN, bytes))
    }

    /// Parses one raw identity.
    ///
    /// # Errors
    ///
    /// Returns an error when `bytes` is not exactly 32 bytes or identifies the other kind.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, BlobTreeError> {
        match BlobTreeId::from_bytes(bytes)?.kind() {
            BlobTreeIdKind::Node(id) => Ok(id),
            BlobTreeIdKind::Blob(_) => Err(BlobTreeError::WrongKind),
        }
    }

    /// Returns the canonical identity bytes.
    #[must_use]
    pub const fn as_bytes(&self) -> &[u8; CONTENT_ID_BYTES] {
        &self.0
    }
}

/// The identity of a blob-tree leaf or node.
///
/// Every 32-byte value is a valid identity, whose [`kind`](Self::kind) is its domain bit.
#[repr(transparent)]
#[derive(Clone, Copy, Eq, Hash, Ord, PartialEq, PartialOrd, Immutable, IntoBytes)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize, serde::Serialize))]
pub struct BlobTreeId([u8; CONTENT_ID_BYTES]);

/// A [`BlobTreeId`] resolved to the kind of content it identifies.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BlobTreeIdKind {
    /// An immutable binary leaf.
    Blob(BlobId),
    /// An immutable sequence of child identities.
    Node(BlobTreeNodeId),
}

impl BlobTreeId {
    /// Parses one raw identity.
    ///
    /// # Errors
    ///
    /// Returns an error when `bytes` is not exactly 32 bytes.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, BlobTreeError> {
        bytes
            .try_into()
            .map(Self)
            .map_err(|_| BlobTreeError::InvalidIdLength {
                actual: bytes.len(),
            })
    }

    /// Returns the canonical identity bytes, which include the kind.
    #[must_use]
    pub const fn as_bytes(&self) -> &[u8; CONTENT_ID_BYTES] {
        &self.0
    }

    /// Returns whether an identity with this first byte is a node.
    ///
    /// This finds the kind before the rest of an encoded identity is available.
    /// Prefer [`Self::kind`] for a complete identity.
    #[must_use]
    pub const fn is_node_prefix(first_byte: u8) -> bool {
        first_byte & DOMAIN_BIT != 0
    }

    /// Returns the typed identity without reading the content.
    #[must_use]
    pub const fn kind(self) -> BlobTreeIdKind {
        if Self::is_node_prefix(self.0[0]) {
            BlobTreeIdKind::Node(BlobTreeNodeId(self.0))
        } else {
            BlobTreeIdKind::Blob(BlobId(self.0))
        }
    }
}

impl fmt::Debug for BlobTreeId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.kind().fmt(formatter)
    }
}

impl From<[u8; CONTENT_ID_BYTES]> for BlobTreeId {
    fn from(bytes: [u8; CONTENT_ID_BYTES]) -> Self {
        Self(bytes)
    }
}

impl From<BlobId> for BlobTreeId {
    fn from(id: BlobId) -> Self {
        Self(id.0)
    }
}

impl From<BlobTreeNodeId> for BlobTreeId {
    fn from(id: BlobTreeNodeId) -> Self {
        Self(id.0)
    }
}

/// Ordered typed references. Empty nodes and repeated references are valid.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct BlobTreeNode {
    /// The transparent child identities are already in canonical byte order.
    children: Box<[BlobTreeId]>,
}

impl BlobTreeNode {
    /// Preserves every child in the supplied order.
    #[must_use]
    pub fn new(children: Vec<BlobTreeId>) -> Self {
        Self {
            children: children.into_boxed_slice(),
        }
    }

    /// Borrows the complete sequence, including repeated positions.
    #[must_use]
    pub fn children(&self) -> &[BlobTreeId] {
        &self.children
    }

    /// Borrows the canonical encoding without copying the children.
    #[must_use]
    pub fn as_bytes(&self) -> &[u8] {
        self.children().as_bytes()
    }

    /// Returns the canonical size without encoding.
    #[must_use]
    pub fn encoded_len(&self) -> usize {
        self.as_bytes().len()
    }

    /// Copies the canonical bytes into an owned buffer.
    #[must_use]
    pub fn encode(&self) -> Bytes {
        Bytes::copy_from_slice(self.as_bytes())
    }

    /// Appends one canonical node, returning just the appended bytes for identity computation.
    pub fn encode_into<'a>(&self, encoded: &'a mut Vec<u8>) -> &'a [u8] {
        let start = encoded.len();
        encoded.extend_from_slice(self.as_bytes());
        &encoded[start..]
    }

    /// Returns the canonical bytes and their identity.
    #[must_use]
    pub fn encode_with_id(&self) -> (Bytes, BlobTreeNodeId) {
        (self.encode(), self.id())
    }

    /// Computes the identity of the complete ordered sequence.
    #[must_use]
    pub fn id(&self) -> BlobTreeNodeId {
        BlobTreeNodeId::for_encoded_bytes(self.as_bytes())
    }

    /// Decodes concatenated child identities.
    ///
    /// # Errors
    /// Rejects a length that is not a multiple of the identity size.
    pub fn decode(encoded: &[u8]) -> Result<Self, BlobTreeError> {
        let (children, []) = encoded.as_chunks() else {
            return Err(BlobTreeError::InvalidNodeLength {
                actual: encoded.len(),
            });
        };
        Ok(Self::new(
            children.iter().copied().map(BlobTreeId).collect(),
        ))
    }
}

/// Hashes stored bytes, keeping leaf and node identities distinct by their domain bit.
///
/// The domain replaces the most significant bit of the first hash byte.
/// See [`BlobTreeId::is_node_prefix`] for the inverse.
///
/// This gives identities 255 bits of the BLAKE3 output,
/// in exchange for finding the kind of an identity without storing it separately.
fn domain_hash(domain: bool, bytes: &[u8]) -> [u8; CONTENT_ID_BYTES] {
    with_domain(domain, blake3::hash(bytes))
}

/// Replaces the domain bit of a completed hash.
fn with_domain(domain: bool, hash: blake3::Hash) -> [u8; CONTENT_ID_BYTES] {
    let mut bytes = *hash.as_bytes();
    bytes[0] = (bytes[0] & !DOMAIN_BIT) | if domain { DOMAIN_BIT } else { 0 };
    bytes
}

#[cfg(test)]
mod tests {
    use super::{
        BlobHasher, BlobId, BlobTreeError, BlobTreeId, BlobTreeIdKind, BlobTreeNode, BlobTreeNodeId,
    };

    #[test]
    fn identities_are_blake3_with_the_kind_in_the_top_bit() {
        // These inputs have natural hashes with the top bit set and clear respectively.
        for (input, top_bit) in [(&b""[..], 0x80), (b"0", 0)] {
            let hash = *blake3::hash(input).as_bytes();
            assert_eq!(hash[0] & 0x80, top_bit);
            let blob = BlobId::for_bytes(input);
            let node = BlobTreeNodeId::for_encoded_bytes(input);
            let mut hasher = BlobHasher::default();
            hasher.update(input);
            assert_eq!(hasher.finish(), blob);
            assert_eq!(blob.as_bytes()[0], hash[0] & 0x7f);
            assert_eq!(node.as_bytes()[0], hash[0] | 0x80);
            assert_eq!(blob.as_bytes()[1..], hash[1..]);
            assert_eq!(node.as_bytes()[1..], hash[1..]);
            for (id, kind) in [
                (BlobTreeId::from(blob), BlobTreeIdKind::Blob(blob)),
                (BlobTreeId::from(node), BlobTreeIdKind::Node(node)),
            ] {
                assert_eq!(BlobTreeId::from_bytes(id.as_bytes()), Ok(id));
                assert_eq!(id.kind(), kind);
            }
            assert_eq!(
                BlobId::from_bytes(node.as_bytes()),
                Err(BlobTreeError::WrongKind)
            );
            assert_eq!(
                BlobTreeNodeId::from_bytes(blob.as_bytes()),
                Err(BlobTreeError::WrongKind)
            );
        }
    }

    #[test]
    fn content_identities_require_exactly_32_bytes() {
        assert_eq!(
            BlobId::from_bytes(&[0; 31]),
            Err(BlobTreeError::InvalidIdLength { actual: 31 })
        );
        assert_eq!(
            BlobTreeNodeId::from_bytes(&[0; 33]),
            Err(BlobTreeError::InvalidIdLength { actual: 33 })
        );
    }

    #[test]
    fn node_identity_hashes_encoded_bytes_without_validation() {
        let encoded = [0; 33];
        assert_eq!(
            BlobTreeNode::decode(&encoded),
            Err(BlobTreeError::InvalidNodeLength { actual: 33 })
        );
        assert_eq!(
            BlobTreeNodeId::for_encoded_bytes(&encoded),
            BlobTreeNodeId(super::domain_hash(super::NODE_DOMAIN, &encoded))
        );
    }

    #[test]
    fn node_bytes_and_identities_preserve_order_and_multiplicity() {
        let blob = BlobTreeId::from([1; 32]);
        let node = BlobTreeId::from([0x82; 32]);
        for (children, ids, digest) in [
            (
                vec![],
                vec![],
                "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262",
            ),
            (
                vec![blob, node],
                vec![1, 0x82],
                "bbc016470015b05b7f6b6ef20c3133098bdb2bd368395370caa47a9648bcbfbf",
            ),
            (
                vec![node, blob],
                vec![0x82, 1],
                "d3638434534f6d032ed4d60b03691b19a58159712086b4907596936155b9654f",
            ),
            (
                vec![blob, blob],
                vec![1, 1],
                "a9c04cc4ce7b05d941850b358b7dfd7e6285cc54e63e2e239804c1781c3d2497",
            ),
        ] {
            let mut expected = Vec::new();
            for id in ids {
                expected.extend([id; 32]);
            }
            let value = BlobTreeNode::new(children);
            let (encoded, id) = value.encode_with_id();
            assert_eq!(encoded.as_ref(), expected);
            assert_eq!(
                id.as_bytes(),
                blake3::Hash::from_hex(digest).unwrap().as_bytes()
            );
            assert_eq!(BlobTreeNode::decode(&expected).unwrap(), value);
            for length in (0..expected.len()).filter(|length| length % 32 != 0) {
                assert_eq!(
                    BlobTreeNode::decode(&expected[..length]),
                    Err(BlobTreeError::InvalidNodeLength { actual: length })
                );
            }
        }
    }
}
