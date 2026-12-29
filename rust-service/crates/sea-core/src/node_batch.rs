//! Shared local and wire bounds for dependency-ordered immutable publication.

use crate::{
    BlobTreeId, BlobTreeNode,
    blob::{CHILD_BYTES, encoded_size},
};
use std::collections::HashMap;

/// Includes duplicate inputs, even if only the first is published.
pub const MAX_NODES: usize = 256;
/// Implementations may stop after the first absent external dependency.
pub const MAX_MISSING: usize = 8;
/// Default complete frame ceiling for local clients and transports.
pub const DEFAULT_FRAME_BYTES: usize = 4 * 1024 * 1024;
/// Network length and kind.
const HEADER: usize = 5;

/// One complete publication or a nonempty set of absent external dependencies.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UploadOutcome {
    /// Every input and all descendants are now available in this document.
    Complete,
    /// Partial writes are possible. Repair the listed children and retry.
    Missing(BlobTreeId, Vec<BlobTreeId>),
}

/// Returns the longest prefix and its complete request length.
/// Each node must also fit a demand response with typed ID and postcard length.
///
/// # Errors
/// Rejects a nonempty input whose first node cannot fit.
pub fn fitting_prefix(
    counts: impl IntoIterator<Item = usize>,
    limit: usize,
) -> Result<(usize, usize), &'static str> {
    let mut bytes = HEADER + 2;
    let mut nodes = 0;
    for count in counts.into_iter().take(MAX_NODES) {
        let size = u32::try_from(count).ok().and_then(|n| encoded_size(n).ok());
        let Some(next) = size.and_then(|n| {
            let length = (usize::BITS - n.leading_zeros()).div_ceil(7) as usize;
            (n.checked_add(HEADER + CHILD_BYTES + length)? <= limit).then_some(())?;
            bytes.checked_add(n).filter(|total| *total <= limit)
        }) else {
            if nodes == 0 {
                return Err("first node exceeds frame limit");
            }
            break;
        };
        nodes += 1;
        bytes = next;
    }
    Ok((nodes, bytes))
}

/// Checks the complete input before publication, returning a mask of first occurrences.
/// The temporary index does not survive a suspension.
///
/// # Errors
/// Rejects oversized batches and references to a supplied node not yet available in batch order.
pub fn validate(nodes: &[BlobTreeNode], limit: usize) -> Result<Vec<bool>, &'static str> {
    if fitting_prefix(nodes.iter().map(|node| node.children().len()), limit)?.0 != nodes.len() {
        return Err("node batch exceeds limit");
    }
    let mut index = HashMap::with_capacity(nodes.len());
    let mut first = Vec::with_capacity(nodes.len());
    for (i, node) in nodes.iter().enumerate() {
        let id = node.id().map_err(|_| "invalid node")?;
        first.push(*index.entry(id).or_insert(i) == i);
    }
    for (i, node) in nodes.iter().enumerate() {
        if first[i] && node.children().iter().any(|child| {
            matches!(child, BlobTreeId::Node(id) if index.get(id).is_some_and(|pos| *pos >= i))
        }) {
            return Err("forward reference in node batch");
        }
    }
    Ok(first)
}

/// Splits one canonical node from a concatenation without allocating from unchecked counts.
///
/// # Errors
/// Returns a codec error for a truncated or malformed node.
pub fn decode_next(input: &mut &[u8]) -> Result<BlobTreeNode, crate::BlobTreeError> {
    use crate::BlobTreeError::TruncatedNode;
    let count = u32::from_be_bytes(*input.first_chunk().ok_or(TruncatedNode)?);
    let bytes = input
        .split_off(..encoded_size(count)?)
        .ok_or(TruncatedNode)?;
    BlobTreeNode::decode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_frame_count_and_first_occurrence_order() {
        let empty = BlobTreeNode::default();
        let parent = BlobTreeNode::new(vec![BlobTreeId::Node(empty.id().unwrap())]);
        assert!(validate(&[parent.clone(), empty.clone()], 100).is_err());
        assert_eq!(
            validate(&[empty.clone(), parent, empty.clone()], 100).unwrap(),
            [true, true, false]
        );
        assert_eq!(fitting_prefix([1, 1], 81).unwrap(), (2, 81));
        assert_eq!(fitting_prefix([1, 1], 80).unwrap(), (1, 44));
        assert!(fitting_prefix([1], 75).is_err());
        assert!(validate(&vec![empty.clone(); 256], 1031).is_ok());
        assert!(validate(&vec![empty; 257], 2000).is_err());
    }
}
