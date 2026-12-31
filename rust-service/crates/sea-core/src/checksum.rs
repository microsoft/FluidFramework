//! Corruption detection for persisted records that are not addressed by their content.

/// Returns the checksum that storage backends keep beside a record.
///
/// This is not a content identity.
/// Use [`BlobId`](crate::BlobId) or [`BlobTreeNodeId`](crate::BlobTreeNodeId) to address content.
#[must_use]
pub fn checksum(bytes: &[u8]) -> [u8; 32] {
    *blake3::hash(bytes).as_bytes()
}
