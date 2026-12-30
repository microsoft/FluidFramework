//! Shared local and wire bounds for dependency-ordered immutable publication.

use crate::{BlobTreeId, BlobTreeNode, BlobTreeNodeId, blob::CONTENT_ID_BYTES};
use std::collections::HashMap;

/// Includes duplicate inputs, even if only the first is published.
pub const MAX_NODES: usize = 256;
/// Implementations may stop after the first absent external dependency.
pub const MAX_MISSING: usize = 8;
/// Default complete frame ceiling for local clients and transports.
pub const DEFAULT_FRAME_BYTES: usize = 4 * 1024 * 1024;
/// Network length and kind.
const HEADER: usize = 5;
/// Child count before each node in a batch.
const NODE_HEADER: usize = size_of::<u32>();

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
/// Rejects a first node that exceeds the frame limit or the `u32` child count.
pub fn fitting_prefix(
    counts: impl IntoIterator<Item = usize>,
    limit: usize,
) -> Result<(usize, usize), &'static str> {
    let mut bytes = HEADER + 2;
    let mut nodes = 0;
    for count in counts.into_iter().take(MAX_NODES) {
        let Some(next) = count.checked_mul(CONTENT_ID_BYTES).and_then(|n| {
            u32::try_from(count).ok()?;
            let length = (usize::BITS - (n | 1).leading_zeros()).div_ceil(7) as usize;
            (n.checked_add(HEADER + CONTENT_ID_BYTES + length)? <= limit).then_some(())?;
            bytes
                .checked_add(NODE_HEADER + n)
                .filter(|total| *total <= limit)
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
    batch_size(nodes, limit)?;
    // Allocate once even when nodes grow successively wider.
    let largest = nodes
        .iter()
        .max_by_key(|node| node.children().len())
        .map(BlobTreeNode::encoded_len);
    let mut scratch = Vec::with_capacity(largest.unwrap_or(0));
    validate_order(nodes, |node| {
        scratch.clear();
        BlobTreeNodeId::for_encoded_bytes(node.encode_into(&mut scratch))
    })
}

fn batch_size(nodes: &[BlobTreeNode], limit: usize) -> Result<usize, &'static str> {
    let (count, size) = fitting_prefix(nodes.iter().map(|node| node.children().len()), limit)?;
    if count != nodes.len() {
        return Err("node batch exceeds limit");
    }
    Ok(size)
}

/// Appends a batch payload, including its count, hashing each node in place.
/// `limit` includes the standard network header, which is not appended here.
///
/// # Errors
/// Rejects invalid batches, frames that cannot fit even the count, or insufficient
/// output capacity. Errors leave the prefix intact.
pub fn encode_into(
    nodes: &[BlobTreeNode],
    limit: usize,
    output: &mut Vec<u8>,
) -> Result<(), &'static str> {
    let size = batch_size(nodes, limit)?;
    // An empty session operation is a no-op, but a wire batch always has a count.
    if size > limit {
        return Err("node batch exceeds limit");
    }
    let prefix = output.len();
    output
        .try_reserve_exact(size - HEADER)
        .map_err(|_| "node batch exceeds capacity")?;
    output.extend_from_slice(
        &u16::try_from(nodes.len())
            .map_err(|_| "too many nodes")?
            .to_be_bytes(),
    );
    let result = validate_order(nodes, |node| {
        output.extend_from_slice(&node_header(node));
        BlobTreeNodeId::for_encoded_bytes(node.encode_into(output))
    });
    if result.is_err() {
        output.truncate(prefix);
    }
    result.map(|_| ())
}

/// Encodes the child count of a node whose batch passed [`batch_size`].
fn node_header(node: &BlobTreeNode) -> [u8; NODE_HEADER] {
    u32::try_from(node.children().len())
        .expect("batch sizing checked the child count")
        .to_be_bytes()
}

fn validate_order(
    nodes: &[BlobTreeNode],
    mut identity: impl FnMut(&BlobTreeNode) -> BlobTreeNodeId,
) -> Result<Vec<bool>, &'static str> {
    let mut index = HashMap::<BlobTreeId, usize>::with_capacity(nodes.len());
    let mut first = Vec::with_capacity(nodes.len());
    for (i, node) in nodes.iter().enumerate() {
        first.push(*index.entry(identity(node).into()).or_insert(i) == i);
    }
    for (i, node) in nodes.iter().enumerate() {
        if first[i]
            && node
                .children()
                .iter()
                .any(|child| index.get(child).is_some_and(|pos| *pos >= i))
        {
            return Err("forward reference in node batch");
        }
    }
    Ok(first)
}

/// Splits one counted node from a batch without allocating from unchecked counts.
///
/// # Errors
/// Rejects a count that exceeds the remaining input.
pub fn decode_next(input: &mut &[u8]) -> Result<BlobTreeNode, &'static str> {
    let (count, rest) = input.split_first_chunk().ok_or("truncated node count")?;
    *input = rest;
    let bytes = (u32::from_be_bytes(*count) as usize)
        .checked_mul(CONTENT_ID_BYTES)
        .and_then(|size| input.split_off(..size))
        .ok_or("truncated node")?;
    BlobTreeNode::decode(bytes).map_err(|_| "invalid node")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_batch_still_requires_room_for_the_count() {
        let mut output = vec![0x44; HEADER];
        for limit in [5, 6] {
            assert!(encode_into(&[], limit, &mut output).is_err());
            assert_eq!(output, [0x44; HEADER]);
        }
        encode_into(&[], 7, &mut output).unwrap();
        assert_eq!(&output[HEADER..], &[0, 0]);
    }

    #[test]
    fn batch_payload_appends_canonical_nodes_or_leaves_the_prefix_unchanged() {
        let empty = BlobTreeNode::default();
        let parent = BlobTreeNode::new(vec![empty.id().into()]);
        let prefix = [0x44; HEADER];
        let mut frame = prefix.to_vec();
        assert!(encode_into(&[parent.clone(), empty.clone()], 100, &mut frame).is_err());
        assert_eq!(frame, prefix);
        let nodes = [empty.clone(), parent, empty];
        encode_into(&nodes, 100, &mut frame).unwrap();
        let mut expected = prefix.to_vec();
        expected.extend_from_slice(&3_u16.to_be_bytes());
        for node in nodes {
            expected.extend_from_slice(&node_header(&node));
            expected.extend_from_slice(&node.encode());
        }
        assert_eq!(frame, expected);
    }

    #[cfg(target_pointer_width = "64")]
    #[test]
    fn batch_child_count_must_fit_its_header() {
        let too_many = u32::MAX as usize + 1;
        assert!(fitting_prefix([too_many], usize::MAX).is_err());
        assert_eq!(fitting_prefix([0, too_many], usize::MAX).unwrap(), (1, 11));
    }

    #[test]
    fn exact_frame_count_and_first_occurrence_order() {
        let empty = BlobTreeNode::default();
        let parent = BlobTreeNode::new(vec![empty.id().into()]);
        assert!(validate(&[parent.clone(), empty.clone()], 100).is_err());
        assert_eq!(
            validate(&[empty.clone(), parent, empty.clone()], 100).unwrap(),
            [true, true, false]
        );
        assert_eq!(fitting_prefix([1, 1], 79).unwrap(), (2, 79));
        assert_eq!(fitting_prefix([1, 1], 78).unwrap(), (1, 43));
        assert!(fitting_prefix([1], 69).is_err());
        assert_eq!(fitting_prefix([0], 38).unwrap(), (1, 11));
        assert!(fitting_prefix([0], 37).is_err());
        assert!(validate(&vec![empty.clone(); 256], 1031).is_ok());
        assert!(validate(&vec![empty; 257], 2000).is_err());
    }
}
