//! Content-addressed blobs and immutable node trees.
//!
//! Events may reference a [`BlobTreeId`], and snapshots use one as the root of their materialized
//! state. Leaves are identified from their bytes. Nodes identify ordered child references.

use std::{error::Error, fmt};

use blake3::Hasher;
use bytes::{Buf as _, Bytes};

const CONTENT_ID_BYTES: usize = 32;
const BLOB_DOMAIN: &[u8] = b"sea:blob:v2\0";
const NODE_DOMAIN: &[u8] = b"sea:node:v1\0";
/// One kind tag followed by the stored identity.
pub(crate) const CHILD_BYTES: usize = 1 + CONTENT_ID_BYTES;

/// A malformed content identity or blob-node value.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BlobTreeError {
    /// A content identity did not contain exactly 32 bytes.
    InvalidIdLength {
        /// Number of bytes supplied by the caller.
        actual: usize,
    },
    /// The count or encoded size exceeds the representable range.
    TooManyChildren,
    /// A canonical node encoding ended before all declared fields were available.
    TruncatedNode,
    /// A node child used an unknown type tag.
    InvalidChildTag(u8),
    /// Bytes remained after the declared node entries.
    TrailingNodeBytes,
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
            Self::TooManyChildren => formatter.write_str("node has too many children"),
            Self::TruncatedNode => formatter.write_str("blob-node encoding is truncated"),
            Self::InvalidChildTag(tag) => write!(formatter, "invalid blob-tree child tag {tag}"),
            Self::TrailingNodeBytes => formatter.write_str("blob-node encoding has trailing bytes"),
        }
    }
}

impl Error for BlobTreeError {}

/// The domain-separated BLAKE3 identity of an immutable binary leaf.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct BlobId([u8; CONTENT_ID_BYTES]);

/// Incremental equivalent of [`BlobId::for_bytes`] for exact-length uploads.
pub struct BlobHasher(Hasher);

impl Default for BlobHasher {
    fn default() -> Self {
        let mut hash = Hasher::new();
        hash.update(BLOB_DOMAIN);
        Self(hash)
    }
}

impl BlobHasher {
    /// Adds the next contiguous bytes in storage order.
    pub fn update(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }

    /// Returns the identity of all supplied bytes.
    #[must_use]
    pub fn finish(self) -> BlobId {
        BlobId(*self.0.finalize().as_bytes())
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
    /// Returns an error when `bytes` is not exactly 32 bytes.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, BlobTreeError> {
        Ok(Self(content_id_bytes(bytes)?))
    }

    /// Returns the canonical identity bytes.
    #[must_use]
    pub const fn as_bytes(&self) -> &[u8; CONTENT_ID_BYTES] {
        &self.0
    }
}

/// The domain-separated BLAKE3 identity of an immutable node.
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
    /// Returns an error when `bytes` is not exactly 32 bytes.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, BlobTreeError> {
        Ok(Self(content_id_bytes(bytes)?))
    }

    /// Returns the canonical identity bytes.
    #[must_use]
    pub const fn as_bytes(&self) -> &[u8; CONTENT_ID_BYTES] {
        &self.0
    }
}

/// The typed identity of a blob-tree leaf or node.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum BlobTreeId {
    /// An immutable binary leaf.
    Blob(BlobId),
    /// An immutable sequence of child identities.
    Node(BlobTreeNodeId),
}

/// Ordered typed references. Empty nodes and repeated references are valid.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct BlobTreeNode {
    /// Child positions are implicit, starting at zero.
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

    /// Returns the canonical size before allocating a buffer.
    ///
    /// # Errors
    /// Rejects counts outside `u32` or sizes not representable by a byte slice.
    pub fn encoded_len(&self) -> Result<usize, BlobTreeError> {
        let count =
            u32::try_from(self.children.len()).map_err(|_| BlobTreeError::TooManyChildren)?;
        encoded_size(count)
    }

    /// Encodes the big-endian child count followed by each kind and digest.
    ///
    /// # Errors
    /// Returns an error if the count or encoded size is not representable.
    pub fn encode(&self) -> Result<Bytes, BlobTreeError> {
        let mut encoded = Vec::new();
        self.encode_into(&mut encoded)?;
        Ok(encoded.into())
    }

    /// Appends one canonical node, returning just the appended bytes for identity computation.
    ///
    /// # Errors
    /// Rejects unrepresentable child counts or combined lengths before writing.
    pub fn encode_into<'a>(&self, encoded: &'a mut Vec<u8>) -> Result<&'a [u8], BlobTreeError> {
        let start = encoded.len();
        let count =
            u32::try_from(self.children.len()).map_err(|_| BlobTreeError::TooManyChildren)?;
        let size = encoded_size(count)?;
        if size > (isize::MAX as usize) - start {
            return Err(BlobTreeError::TooManyChildren);
        }
        encoded.reserve_exact(size);
        encoded.extend_from_slice(&count.to_be_bytes());
        for child in &self.children {
            let (tag, bytes) = match child {
                BlobTreeId::Blob(id) => (0, id.as_bytes()),
                BlobTreeId::Node(id) => (1, id.as_bytes()),
            };
            encoded.push(tag);
            encoded.extend_from_slice(bytes);
        }
        Ok(&encoded[start..])
    }

    /// Encodes once for both persistence and identity.
    ///
    /// # Errors
    /// Returns the same errors as [`Self::encode`].
    pub fn encode_with_id(&self) -> Result<(Bytes, BlobTreeNodeId), BlobTreeError> {
        let encoded = self.encode()?;
        let id = BlobTreeNodeId::for_encoded_bytes(&encoded);
        Ok((encoded, id))
    }

    /// Computes the identity of the complete ordered sequence.
    ///
    /// # Errors
    /// Returns the same errors as [`Self::encode`].
    pub fn id(&self) -> Result<BlobTreeNodeId, BlobTreeError> {
        Ok(BlobTreeNodeId::for_encoded_bytes(
            self.encode_into(&mut Vec::new())?,
        ))
    }

    /// Validates the full extent before allocating from the declared count.
    ///
    /// # Errors
    /// Rejects invalid counts, unknown tags, truncated records and trailing bytes.
    pub fn decode(mut encoded: &[u8]) -> Result<Self, BlobTreeError> {
        let length = encoded.len();
        if length < 4 {
            return Err(BlobTreeError::TruncatedNode);
        }
        let count = encoded.get_u32();
        match length.cmp(&encoded_size(count)?) {
            std::cmp::Ordering::Less => return Err(BlobTreeError::TruncatedNode),
            std::cmp::Ordering::Greater => return Err(BlobTreeError::TrailingNodeBytes),
            std::cmp::Ordering::Equal => {}
        }
        let mut children = Vec::with_capacity(count as usize);
        for record in encoded.as_chunks::<CHILD_BYTES>().0 {
            children.push(match record[0] {
                0 => BlobTreeId::Blob(BlobId::from_bytes(&record[1..])?),
                1 => BlobTreeId::Node(BlobTreeNodeId::from_bytes(&record[1..])?),
                tag => return Err(BlobTreeError::InvalidChildTag(tag)),
            });
        }
        Ok(Self::new(children))
    }
}

/// Checks fixed-width arithmetic on both native and WebAssembly targets.
pub(crate) fn encoded_size(count: u32) -> Result<usize, BlobTreeError> {
    (count as usize)
        .checked_mul(CHILD_BYTES)
        .and_then(|n| n.checked_add(4))
        .filter(|&n| isize::try_from(n).is_ok())
        .ok_or(BlobTreeError::TooManyChildren)
}

/// Requires the fixed width shared by leaf and node identities.
fn content_id_bytes(bytes: &[u8]) -> Result<[u8; CONTENT_ID_BYTES], BlobTreeError> {
    bytes
        .try_into()
        .map_err(|_| BlobTreeError::InvalidIdLength {
            actual: bytes.len(),
        })
}

/// Prefixes stored bytes with their domain so leaf and node identities remain distinct.
fn domain_hash(domain: &[u8], bytes: &[u8]) -> [u8; CONTENT_ID_BYTES] {
    let mut hash = Hasher::new();
    hash.update(domain);
    hash.update(bytes);
    *hash.finalize().as_bytes()
}

#[cfg(test)]
mod tests {
    use super::{BlobId, BlobTreeError, BlobTreeId, BlobTreeNode, BlobTreeNodeId};

    #[test]
    fn content_identities_use_versioned_blake3_domains() {
        assert_eq!(
            BlobId::for_bytes(&[]).as_bytes(),
            &[
                0x6f, 0x84, 0x57, 0x6a, 0x0a, 0xd4, 0x37, 0x09, 0x09, 0x71, 0x86, 0xd3, 0x29, 0xd5,
                0xea, 0x68, 0x52, 0x53, 0x5a, 0xc8, 0x66, 0x8a, 0x08, 0xa6, 0x71, 0x4a, 0x35, 0x88,
                0xd0, 0x2b, 0x3b, 0x4d,
            ]
        );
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
        let encoded = [0, 0, 0, 0, 1];
        assert_eq!(
            BlobTreeNode::decode(&encoded),
            Err(BlobTreeError::TrailingNodeBytes)
        );
        assert_eq!(
            BlobTreeNodeId::for_encoded_bytes(&encoded),
            BlobTreeNodeId(super::domain_hash(super::NODE_DOMAIN, &encoded))
        );
    }

    #[test]
    fn node_bytes_and_identities_preserve_order_and_multiplicity() {
        let blob = BlobTreeId::Blob(BlobId::from_bytes(&[1; 32]).unwrap());
        let node = BlobTreeId::Node(BlobTreeNodeId::from_bytes(&[2; 32]).unwrap());
        for (children, tags, digest) in [
            (
                vec![],
                vec![],
                "62230645812c6ef34b873c476a5181a496606fdcce7e45b29d4e2881339e3c1c",
            ),
            (
                vec![blob, node],
                vec![0, 1],
                "49aad70b650060a909f562f9c2ce1e00b511f3228692ea97ac2fa3734308fcff",
            ),
            (
                vec![node, blob],
                vec![1, 0],
                "4ecf063f02fef6836b41d29322b29ac1591166cc408ab4a400d791d1d183ead4",
            ),
            (
                vec![blob, blob],
                vec![0, 0],
                "2d61c1a60855054c40b89d6a29796a56c8cdc203a8145427a27ddb7ed8229864",
            ),
        ] {
            let mut expected = vec![0, 0, 0, u8::try_from(tags.len()).unwrap()];
            for tag in tags {
                expected.push(tag);
                expected.extend([1 + tag; 32]);
            }
            let value = BlobTreeNode::new(children);
            let (encoded, id) = value.encode_with_id().unwrap();
            assert_eq!(encoded.as_ref(), expected);
            assert_eq!(
                id.as_bytes(),
                blake3::Hash::from_hex(digest).unwrap().as_bytes()
            );
            assert_eq!(BlobTreeNode::decode(&expected).unwrap(), value);
            for length in 0..expected.len() {
                assert_eq!(
                    BlobTreeNode::decode(&expected[..length]),
                    Err(BlobTreeError::TruncatedNode)
                );
            }
        }
    }

    #[test]
    fn invalid_count_or_kind_cannot_create_a_node() {
        assert!(BlobTreeNode::decode(&u32::MAX.to_be_bytes()).is_err());
        let mut bytes = [0; 37];
        bytes[3] = 1;
        bytes[4] = 2;
        assert_eq!(
            BlobTreeNode::decode(&bytes),
            Err(BlobTreeError::InvalidChildTag(2))
        );
    }
}
