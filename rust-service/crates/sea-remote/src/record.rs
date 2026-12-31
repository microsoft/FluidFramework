//! Versioned, checked records shared by remote journal providers.

use bytes::{BufMut, Bytes, BytesMut};
use sea_core::{BlobTreeId, BlobTreeNode, CONTENT_ID_BYTES, Event, EventPosition, checksum};

use crate::{Error, Result};

/// Maximum encoded record size, including the adapter's header and checksum but excluding the provider's four-byte framing allowance.
pub const MAX_RECORD_BYTES: usize = 4 * 1024 * 1024 - 4;
/// Version marker prevents interpreting unrelated persisted formats as this journal.
const MAGIC: &[u8] = b"SEAREM03";

/// One atomic publication in document order.
pub(crate) enum Record {
    /// Immutable leaf content.
    Blob(Bytes),
    /// Canonical immutable node content.
    Node(BlobTreeNode),
    /// Ordered application event.
    Event(Event),
    /// Snapshot root and its committed event.
    Snapshot(BlobTreeId, EventPosition),
    /// Independent opaque recovery state.
    Checkpoint(Bytes),
}

impl Record {
    /// Encodes a versioned record and hashes its complete body before remote admission.
    pub(crate) fn encode(&self) -> Result<Bytes> {
        let mut body = BytesMut::new();
        body.extend_from_slice(MAGIC);
        match self {
            Self::Blob(bytes) => {
                body.put_u8(0);
                body.extend_from_slice(bytes);
            }
            Self::Node(node) => {
                if node.encoded_len() > MAX_RECORD_BYTES - MAGIC.len() - 1 - 32 {
                    return Err(Error::rejected("encoded record exceeds 4 MiB"));
                }
                body.put_u8(1);
                body.extend_from_slice(node.as_bytes());
            }
            Self::Event(event) => {
                body.put_u8(2);
                match event.blob_tree {
                    None => body.put_u8(0),
                    Some(id) => {
                        body.put_u8(1);
                        body.extend_from_slice(id.as_bytes());
                    }
                }
                body.extend_from_slice(&event.payload);
            }
            Self::Snapshot(root, position) => {
                body.put_u8(3);
                body.extend_from_slice(root.as_bytes());
                body.put_u64(position.get());
            }
            Self::Checkpoint(bytes) => {
                body.put_u8(4);
                body.extend_from_slice(bytes);
            }
        }
        if body.len() + 32 > MAX_RECORD_BYTES {
            return Err(Error::rejected("encoded record exceeds 4 MiB"));
        }
        let checksum = checksum(&body);
        body.extend_from_slice(&checksum);
        Ok(body.freeze())
    }

    /// Verifies the whole frame before decoding its typed payload.
    pub(crate) fn decode(bytes: &Bytes) -> Result<Self> {
        if bytes.len() < MAGIC.len() + 33 || bytes.len() > MAX_RECORD_BYTES {
            return Err(Error::corrupt("record length"));
        }
        if !bytes.starts_with(MAGIC) {
            return Err(Error::corrupt("incompatible remote record format"));
        }
        let body = bytes.slice(..bytes.len() - 32);
        if checksum(&body) != bytes[body.len()..] {
            return Err(Error::corrupt("record version or checksum"));
        }
        let mut payload = body.slice(MAGIC.len() + 1..);
        match body[MAGIC.len()] {
            0 => Ok(Self::Blob(payload)),
            1 => Ok(Self::Node(
                BlobTreeNode::decode(&payload).map_err(|e| Error::corrupt(e.to_string()))?,
            )),
            2 => {
                let tag = take(&mut payload, 1)?[0];
                let blob_tree = match tag {
                    0 => None,
                    1 => Some(take_tree_id(&mut payload)?),
                    _ => return Err(Error::corrupt("event tree tag")),
                };
                Ok(Self::Event(Event { payload, blob_tree }))
            }
            3 => {
                let root = take_tree_id(&mut payload)?;
                let number =
                    u64::from_be_bytes(take(&mut payload, 8)?[..].try_into().expect("eight bytes"));
                if number == 0 || !payload.is_empty() {
                    return Err(Error::corrupt("snapshot position or trailing bytes"));
                }
                Ok(Self::Snapshot(root, EventPosition::new(number)))
            }
            4 if !payload.is_empty() => Ok(Self::Checkpoint(payload)),
            _ => Err(Error::corrupt("record kind or empty checkpoint")),
        }
    }
}

/// Takes a checked prefix without panicking on malformed remote data.
fn take(bytes: &mut Bytes, count: usize) -> Result<Bytes> {
    if bytes.len() < count {
        return Err(Error::corrupt("truncated record"));
    }
    Ok(bytes.split_to(count))
}

/// Parses one content identity.
fn take_tree_id(bytes: &mut Bytes) -> Result<BlobTreeId> {
    BlobTreeId::from_bytes(&take(bytes, CONTENT_ID_BYTES)?)
        .map_err(|e| Error::corrupt(e.to_string()))
}

#[test]
fn old_empty_node_record_is_rejected_even_with_a_valid_checksum() {
    let mut old = b"SEAREM02\x01\0\0\0\0".to_vec();
    old.extend_from_slice(&checksum(&old));
    assert!(Record::decode(&Bytes::from(old)).is_err());
}

#[test]
fn records_check_integrity_and_enforce_exact_size_boundary() {
    use sea_core::{ClassifiedError, ErrorKind};

    let payload_length = MAX_RECORD_BYTES - 8 - 1 - 32;
    let accepted = Record::Blob(Bytes::from(vec![1; payload_length]))
        .encode()
        .unwrap();
    assert_eq!(accepted.len(), MAX_RECORD_BYTES);
    assert!(Record::decode(&accepted).is_ok());
    assert_eq!(
        Record::Blob(Bytes::from(vec![1; payload_length + 1]))
            .encode()
            .unwrap_err()
            .kind(),
        ErrorKind::Rejected
    );
    let mut corrupt = accepted.to_vec();
    corrupt[10] ^= 1;
    assert_eq!(
        Record::decode(&Bytes::from(corrupt)).err().unwrap().kind(),
        ErrorKind::Corrupt
    );
    assert_eq!(
        Record::decode(&accepted.slice(..accepted.len() - 1))
            .err()
            .unwrap()
            .kind(),
        ErrorKind::Corrupt
    );
}
