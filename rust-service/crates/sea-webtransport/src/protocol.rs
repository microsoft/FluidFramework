//! Bounded versioned wire values for Sea sessions.

use sea_core::{
    BlobTreeId, BlobTreeIdKind, BlobTreeNode, CONTENT_ID_BYTES,
    node_batch::{self, UploadOutcome},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use thiserror::Error;

use self::payload as wire;

/// Current Sea logical-stream opening version.
pub const PROTOCOL_VERSION: u16 = 19;

/// Charged bytes allowed in unconsumed event delivery.
pub const LOAD_EVENT_WINDOW_BYTES: u32 = 8 * 1024 * 1024;
/// Charged bytes allowed in unconsumed content delivery.
pub const LOAD_CONTENT_WINDOW_BYTES: u32 = 2 * 1024 * 1024;
/// Conservative allowance for framing, fixed fields, allocations, and queue bookkeeping.
pub const LOAD_MESSAGE_OVERHEAD: u32 = 512;
/// Maximum complete frame size for one unsolicited content item.
pub const LOAD_CONTENT_MAX_ITEM_BYTES: usize = 256 * 1024;

pub mod signals;

// Keep each wire byte next to its variant, including gaps left by retired messages.
macro_rules! message_kinds {
    ($( $(#[$doc:meta])* $kind:ident = $byte:literal, )*) => {
        /// Explicit wire identity of every Sea network message.
        ///
        /// Retired kinds 7, 9, 132, 133, and 134 remain reserved.
        #[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
        #[repr(u8)]
        pub enum MessageKind {
            $( $(#[$doc])* $kind = $byte, )*
        }

        impl MessageKind {
            /// Every assigned message kind in numeric order.
            pub const ALL: [Self; 39] = [$(Self::$kind),*];
        }

        impl TryFrom<u8> for MessageKind {
            type Error = ProtocolError;

            fn try_from(value: u8) -> Result<Self, ProtocolError> {
                match value {
                    $($byte => Ok(Self::$kind),)*
                    _ => Err(ProtocolError::UnknownMessageKind(value)),
                }
            }
        }
    };
}

message_kinds! {
    /// Event submission request.
    Submit = 3,
    /// Reads history with an optional end position.
    Read = 5,
    /// Blob-publication request.
    PutBlob = 6,
    /// Node-publication request.
    PutNode = 8,
    /// Snapshot-lookup request.
    GetSnapshot = 10,
    /// Latest-snapshot request.
    LatestSnapshot = 11,
    /// Logical-session close request.
    Close = 16,
    /// Event-stream opening request.
    OpenEventStream = 17,
    /// Author-stream opening request.
    OpenAuthorStream = 18,
    /// Snapshot-stream opening request.
    OpenSnapshotStream = 19,
    /// Snapshot-publication request.
    PublishSnapshot = 20,
    /// Content-stream opening request.
    OpenContentStream = 21,
    /// Ordered membership announcement request.
    AnnounceMembership = 22,
    /// Opens independent ephemeral document messaging.
    OpenSignalStream = 23,
    /// Sends one opaque signal.
    SendSignal = 24,
    /// Event submission without a blob-tree reference.
    SubmitWithoutBlob = 25,
    /// Fetches authorized content roots with optional descendants.
    GetBlobTrees = 26,
    /// Replenishes a consumed load delivery window.
    LoadCredit = 27,
    /// Cancels optional load content without cancelling event delivery.
    CancelLoadContent = 28,
    /// Cancels load event production without cancelling content delivery.
    CancelLoadEvents = 29,
    /// Ordered batch publication.
    PutNodes = 30,
    /// Cooperative reference progress without an event submission.
    ReportProgress = 31,
    /// Successful completion without a return value.
    Acknowledged = 128,
    /// Event-commit response.
    EventCommitted = 129,
    /// Blob or node publication response.
    ContentStored = 131,
    /// Snapshot lookup or publication response.
    Snapshot = 135,
    /// Recovery snapshot item.
    LoadSnapshot = 136,
    /// Recovery or live event item.
    LoadEvent = 137,
    /// Out-of-band monitored-stream progress.
    StreamProgress = 138,
    /// Event-stream authority response.
    EventStreamOpened = 139,
    /// Snapshot coordination notification.
    SnapshotCoordination = 140,
    /// Bounded-response completion marker.
    ResponseComplete = 141,
    /// Live membership or application signal.
    SignalEvent = 142,
    /// Delivered event without a blob-tree reference.
    LoadEventWithoutBlob = 143,
    /// Identified blob or canonical node bytes.
    BlobTree = 144,
    /// Optional load content has completed.
    LoadContentComplete = 145,
    /// Optional load content failed independently of event delivery.
    LoadContentError = 146,
    /// Batch completion or missing dependencies.
    NodesUploaded = 147,
    /// Classified service-error response.
    Error = 255,
}

impl From<MessageKind> for u8 {
    fn from(value: MessageKind) -> Self {
        value as Self
    }
}

/// Logical stream on which a message is valid.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum StreamRole {
    /// Ephemeral messaging independent of archive operations.
    Signal,
    /// Recovery and live event stream.
    Event,
    /// Ordered submission stream.
    Author,
    /// Latest-value snapshot coordination stream.
    Snapshot,
    /// Ordered content-operation stream.
    Content,
}

impl MessageKind {
    /// Returns whether this message kind is valid on `role`.
    #[must_use]
    pub const fn is_valid_on(self, role: StreamRole) -> bool {
        use MessageKind as Kind;
        match role {
            StreamRole::Signal => matches!(
                self,
                Kind::OpenSignalStream
                    | Kind::SendSignal
                    | Kind::SignalEvent
                    | Kind::Close
                    | Kind::Acknowledged
                    | Kind::Error
            ),
            StreamRole::Event => matches!(
                self,
                Kind::OpenEventStream
                    | Kind::LoadCredit
                    | Kind::CancelLoadContent
                    | Kind::CancelLoadEvents
                    | Kind::BlobTree
                    | Kind::LoadContentComplete
                    | Kind::LoadContentError
                    | Kind::LoadSnapshot
                    | Kind::LoadEvent
                    | Kind::LoadEventWithoutBlob
                    | Kind::StreamProgress
                    | Kind::EventStreamOpened
                    | Kind::Acknowledged
                    | Kind::Error
            ),
            StreamRole::Author => matches!(
                self,
                Kind::OpenAuthorStream
                    | Kind::AnnounceMembership
                    | Kind::ReportProgress
                    | Kind::Submit
                    | Kind::SubmitWithoutBlob
                    | Kind::EventCommitted
                    | Kind::Close
                    | Kind::Acknowledged
                    | Kind::Error
            ),
            StreamRole::Snapshot => matches!(
                self,
                Kind::OpenSnapshotStream
                    | Kind::PublishSnapshot
                    | Kind::LatestSnapshot
                    | Kind::Snapshot
                    | Kind::SnapshotCoordination
                    | Kind::Close
                    | Kind::Acknowledged
                    | Kind::Error
            ),
            StreamRole::Content => matches!(
                self,
                Kind::Read
                    | Kind::OpenContentStream
                    | Kind::PutBlob
                    | Kind::PutNode
                    | Kind::PutNodes
                    | Kind::NodesUploaded
                    | Kind::GetBlobTrees
                    | Kind::BlobTree
                    | Kind::GetSnapshot
                    | Kind::LatestSnapshot
                    | Kind::ContentStored
                    | Kind::Snapshot
                    | Kind::LoadEvent
                    | Kind::LoadEventWithoutBlob
                    | Kind::StreamProgress
                    | Kind::ResponseComplete
                    | Kind::Acknowledged
                    | Kind::Error
            ),
        }
    }

    /// Returns the owning role when this is a request kind.
    #[must_use]
    pub const fn request_role(self) -> Option<StreamRole> {
        match self {
            Self::OpenSignalStream | Self::SendSignal => Some(StreamRole::Signal),
            Self::OpenEventStream
            | Self::LoadCredit
            | Self::CancelLoadContent
            | Self::CancelLoadEvents => Some(StreamRole::Event),
            Self::OpenAuthorStream
            | Self::AnnounceMembership
            | Self::ReportProgress
            | Self::Submit
            | Self::SubmitWithoutBlob
            | Self::Close => Some(StreamRole::Author),
            Self::Read
            | Self::OpenContentStream
            | Self::PutBlob
            | Self::PutNode
            | Self::PutNodes
            | Self::GetBlobTrees
            | Self::GetSnapshot => Some(StreamRole::Content),
            Self::LatestSnapshot | Self::OpenSnapshotStream | Self::PublishSnapshot => {
                Some(StreamRole::Snapshot)
            }
            _ => None,
        }
    }

    /// Rejects this message when it is invalid on `role`.
    ///
    /// # Errors
    ///
    /// Returns [`ProtocolError::WrongStream`] when the kind is not valid on `role`.
    pub fn validate_on(self, role: StreamRole) -> Result<(), ProtocolError> {
        self.is_valid_on(role)
            .then_some(())
            .ok_or(ProtocolError::WrongStream { kind: self, role })
    }
}

const NETWORK_LENGTH_BYTES: usize = 4;
const NETWORK_HEADER_BYTES: usize = 1;
/// Smallest complete length-delimited network frame.
pub const MIN_FRAME_BYTES: usize = NETWORK_LENGTH_BYTES + NETWORK_HEADER_BYTES;

/// Maximum accepted encoded frame size.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Limits {
    /// Maximum header and payload bytes in one ordinary frame.
    pub max_frame_bytes: usize,
    /// Complete frame ceiling for blob uploads and explicit blob downloads only.
    pub max_blob_frame_bytes: usize,
}

impl Limits {
    /// Uses the ordinary ceiling for all content.
    #[must_use]
    pub const fn uniform(max_frame_bytes: usize) -> Self {
        Self {
            max_frame_bytes,
            max_blob_frame_bytes: max_frame_bytes,
        }
    }

    /// Computes the ceilings supported by both peers.
    #[must_use]
    pub fn intersect(self, other: Self) -> Self {
        Self {
            max_frame_bytes: self.max_frame_bytes.min(other.max_frame_bytes),
            max_blob_frame_bytes: self.max_blob_frame_bytes.min(other.max_blob_frame_bytes),
        }
    }

    /// Disables the blob exception on streams other than demand content.
    #[must_use]
    pub const fn ordinary(self) -> Self {
        Self::uniform(self.max_frame_bytes)
    }

    /// Checks the ceilings advertised by a peer or configured locally.
    ///
    /// # Errors
    /// Rejects inconsistent ceilings and values not representable on 32-bit clients.
    pub fn validate(self) -> Result<(), ProtocolError> {
        if self.max_frame_bytes < MIN_FRAME_BYTES
            || self.max_frame_bytes > self.max_blob_frame_bytes
            || u32::try_from(self.max_blob_frame_bytes).is_err()
        {
            return Err(ProtocolError::InvalidLimits);
        }
        Ok(())
    }
}

/// One explicitly identified network frame on an ordered stream.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NetworkFrame {
    /// Explicit message kind encoded as one assigned byte.
    pub kind: MessageKind,
    /// One postcard value except for canonical `PutNode`, counted `PutNodes`,
    /// and `NodesUploaded` (empty or a canonical node of missing children).
    pub payload: Vec<u8>,
}

impl NetworkFrame {
    /// Returns the complete wire size, including the kind and length fields.
    ///
    /// # Errors
    /// Returns [`ProtocolError::FrameTooLarge`] when the wire length cannot represent the payload.
    pub fn encoded_len(&self) -> Result<usize, ProtocolError> {
        network_frame_length(self.payload.len())
    }
}

/// Checks the common envelope length without allocating its payload.
fn network_frame_length(payload_length: usize) -> Result<usize, ProtocolError> {
    let declared = payload_length
        .checked_add(NETWORK_HEADER_BYTES)
        .ok_or(ProtocolError::FrameTooLarge)?;
    u32::try_from(declared).map_err(|_| ProtocolError::FrameTooLarge)?;
    NETWORK_LENGTH_BYTES
        .checked_add(declared)
        .ok_or(ProtocolError::FrameTooLarge)
}

/// Checked framing for a `BlobTree` payload, without ownership of its body.
pub struct BlobTreePrefix {
    /// Outer length, kind, typed identity, and postcard sequence length.
    bytes: [u8; 48],
    /// Initialized prefix extent.
    length: usize,
    /// Complete frame extent, including the body.
    encoded_length: usize,
}

impl BlobTreePrefix {
    /// Returns only the framing bytes; the exact body must follow.
    #[must_use]
    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes[..self.length]
    }

    /// Returns the checked size of prefix and body together.
    #[must_use]
    pub fn encoded_len(&self) -> usize {
        self.encoded_length
    }
}

/// Encodes `BlobTree` framing without reading or allocating the declared body.
///
/// # Errors
/// Rejects wrong-stream kinds, unrepresentable lengths, and complete-frame limits before output.
pub fn encode_blob_tree_prefix(
    role: StreamRole,
    id: BlobTreeId,
    payload_length: u64,
    limits: Limits,
) -> Result<BlobTreePrefix, ProtocolError> {
    MessageKind::BlobTree.validate_on(role)?;
    let payload_length =
        usize::try_from(payload_length).map_err(|_| ProtocolError::FrameTooLarge)?;
    let mut bytes = [0; 48];
    // Postcard writes struct/tuple fields consecutively; Vec starts with its usize length.
    let typed_length = postcard::to_slice(&(id, payload_length), &mut bytes[MIN_FRAME_BYTES..])
        .map_err(ProtocolError::InvalidPayload)?
        .len();
    let encoded_length = network_frame_length(
        typed_length
            .checked_add(payload_length)
            .ok_or(ProtocolError::FrameTooLarge)?,
    )?;
    let ceiling = if role == StreamRole::Content && matches!(id.kind(), BlobTreeIdKind::Blob(_)) {
        limits.max_blob_frame_bytes
    } else {
        limits.max_frame_bytes
    };
    if encoded_length > ceiling {
        return Err(ProtocolError::FrameTooLarge);
    }
    let declared = u32::try_from(encoded_length - NETWORK_LENGTH_BYTES)
        .map_err(|_| ProtocolError::FrameTooLarge)?;
    bytes[..NETWORK_LENGTH_BYTES].copy_from_slice(&declared.to_be_bytes());
    bytes[NETWORK_LENGTH_BYTES] = MessageKind::BlobTree.into();
    Ok(BlobTreePrefix {
        bytes,
        length: MIN_FRAME_BYTES + typed_length,
        encoded_length,
    })
}

/// Rejects a single upload if its demand response would exceed the frame limit.
fn check_retrieval(
    kind: MessageKind,
    frame_bytes: usize,
    limits: Limits,
) -> Result<(), ProtocolError> {
    // A demand response adds a typed identity. Only `PutBlob`, a single postcard byte vector,
    // already carries the sequence length.
    match kind {
        MessageKind::PutBlob => {
            let payload = frame_bytes - MIN_FRAME_BYTES;
            let response = payload
                .checked_add(CONTENT_ID_BYTES)
                .ok_or(ProtocolError::FrameTooLarge)?;
            if network_frame_length(response)? > limits.max_blob_frame_bytes {
                return Err(ProtocolError::FrameTooLarge);
            }
        }
        MessageKind::PutNode => {
            encode_blob_tree_prefix(
                StreamRole::Content,
                BlobTreeId::from([0xff; 32]),
                (frame_bytes - MIN_FRAME_BYTES) as u64,
                limits,
            )?;
        }
        _ => {}
    }
    Ok(())
}

/// Encodes one complete bounded network envelope.
///
/// # Errors
///
/// Returns an error for length overflow or a configured limit.
pub fn encode_network_frame(
    frame: &NetworkFrame,
    limits: Limits,
) -> Result<Vec<u8>, ProtocolError> {
    let complete_length = frame.encoded_len()?;
    if complete_length > limits.max_frame_bytes
        && (complete_length > limits.max_blob_frame_bytes
            || !is_blob_frame(frame.kind, &frame.payload))
    {
        return Err(ProtocolError::FrameTooLarge);
    }
    let mut encoded = Vec::with_capacity(complete_length);
    encoded.resize(MIN_FRAME_BYTES, 0);
    encoded.extend_from_slice(&frame.payload);
    finish_frame(&mut encoded, frame.kind)?;
    Ok(encoded)
}

fn finish_frame(encoded: &mut [u8], kind: MessageKind) -> Result<(), ProtocolError> {
    let declared_length = u32::try_from(encoded.len() - NETWORK_LENGTH_BYTES)
        .map_err(|_| ProtocolError::FrameTooLarge)?;
    encoded[..NETWORK_LENGTH_BYTES].copy_from_slice(&declared_length.to_be_bytes());
    encoded[NETWORK_LENGTH_BYTES] = kind.into();
    Ok(())
}

/// Tests eligibility for the blob ceiling. `BlobTree` starts with the identity's kind prefix.
fn is_blob_frame(kind: MessageKind, payload: &[u8]) -> bool {
    kind == MessageKind::PutBlob
        || (kind == MessageKind::BlobTree
            && payload
                .first()
                .is_some_and(|&byte| !BlobTreeId::is_node_prefix(byte)))
}

/// An incomplete, validated blob upload. Read the remaining bytes directly from the stream.
pub struct BlobUpload {
    /// Exact length of the complete wire frame for accounting.
    pub frame_bytes: usize,
    /// Declared blob extent, including the bytes already received.
    pub length: usize,
    /// Payload bytes read along with the frame and vector headers.
    pub prefix: Vec<u8>,
}

/// Incrementally decodes bounded network envelopes while retaining coalesced trailing bytes.
#[derive(Debug)]
pub struct NetworkFrameDecoder {
    buffered: Vec<u8>,
    limits: Limits,
}

impl NetworkFrameDecoder {
    /// Creates an empty decoder with a complete-frame byte limit.
    #[must_use]
    pub const fn new(limits: Limits) -> Self {
        Self {
            buffered: Vec::new(),
            limits,
        }
    }

    /// Adds one arbitrarily fragmented or coalesced input chunk.
    pub fn push(&mut self, bytes: &[u8]) {
        self.buffered.extend_from_slice(bytes);
    }

    /// Reports any buffered bytes, including complete frames not yet consumed.
    #[must_use]
    pub fn has_partial_frame(&self) -> bool {
        !self.buffered.is_empty()
    }

    /// Detaches an incomplete `PutBlob` above the buffering threshold on a content stream.
    /// Complete frames (including coalesced input) stay on the ordinary decoding path.
    /// The caller must consume exactly the outstanding body or abandon the stream.
    ///
    /// # Errors
    /// Rejects malformed headers, inconsistent lengths and non-retrievable uploads.
    pub fn take_blob_upload(
        &mut self,
        threshold: usize,
    ) -> Result<Option<BlobUpload>, ProtocolError> {
        let Some((MessageKind::PutBlob, frame_bytes)) = self.header()? else {
            return Ok(None);
        };
        // A postcard vector length inside a u32-bounded frame needs at most five bytes.
        if frame_bytes <= threshold
            || self.buffered.len() >= frame_bytes
            || self.buffered.len() < MIN_FRAME_BYTES + 5
        {
            return Ok(None);
        }
        let (length, prefix) = postcard::take_from_bytes::<u32>(&self.buffered[MIN_FRAME_BYTES..])
            .map_err(ProtocolError::InvalidPayload)?;
        let length = length as usize;
        if length != frame_bytes - (self.buffered.len() - prefix.len()) {
            return Err(ProtocolError::IncompleteFrame);
        }
        let prefix = prefix.to_vec();
        self.buffered.clear();
        Ok(Some(BlobUpload {
            frame_bytes,
            length,
            prefix,
        }))
    }

    /// Validates the available envelope header before exposing its complete frame length.
    fn header(&self) -> Result<Option<(MessageKind, usize)>, ProtocolError> {
        let Some(length_bytes) = self.buffered.get(..NETWORK_LENGTH_BYTES) else {
            return Ok(None);
        };
        let declared_length = usize::try_from(u32::from_be_bytes(
            length_bytes
                .try_into()
                .map_err(|_| ProtocolError::IncompleteFrame)?,
        ))
        .map_err(|_| ProtocolError::FrameTooLarge)?;
        if declared_length < NETWORK_HEADER_BYTES {
            return Err(ProtocolError::IncompleteFrame);
        }
        let complete_length = NETWORK_LENGTH_BYTES
            .checked_add(declared_length)
            .ok_or(ProtocolError::FrameTooLarge)?;
        if complete_length > self.limits.max_blob_frame_bytes {
            return Err(ProtocolError::FrameTooLarge);
        }
        let Some(&kind) = self.buffered.get(NETWORK_LENGTH_BYTES) else {
            return Ok(None);
        };
        let kind = MessageKind::try_from(kind)?;
        if complete_length > self.limits.max_frame_bytes {
            let payload = &self.buffered[MIN_FRAME_BYTES..];
            if kind == MessageKind::BlobTree && payload.is_empty() {
                return Ok(None);
            }
            if !is_blob_frame(kind, payload) {
                return Err(ProtocolError::FrameTooLarge);
            }
        }
        check_retrieval(kind, complete_length, self.limits)?;
        Ok(Some((kind, complete_length)))
    }

    /// Returns the bytes needed to finish the header, check the identity prefix if needed,
    /// then finish the validated frame without overreading.
    /// Returns zero when the first frame is complete, even if later frames are buffered.
    ///
    /// # Errors
    /// Rejects unknown kinds and invalid or excessive declared lengths as soon as available.
    pub fn next_read_size(&self) -> Result<usize, ProtocolError> {
        Ok(self.header()?.map_or_else(
            || MIN_FRAME_BYTES.saturating_sub(self.buffered.len()).max(1),
            |(_, length)| length.saturating_sub(self.buffered.len()),
        ))
    }

    /// Returns the next complete frame, retaining bytes for subsequent frames.
    ///
    /// # Errors
    /// Returns an error for malformed lengths, excessive frames, or unknown kinds.
    pub fn next_frame(&mut self) -> Result<Option<NetworkFrame>, ProtocolError> {
        let Some((kind, complete_length)) = self.header()? else {
            return Ok(None);
        };
        if self.buffered.len() < complete_length {
            return Ok(None);
        }
        let payload_start = NETWORK_LENGTH_BYTES + NETWORK_HEADER_BYTES;
        let payload = self.buffered[payload_start..complete_length].to_vec();
        self.buffered.drain(..complete_length);
        Ok(Some(NetworkFrame { kind, payload }))
    }

    /// Accepts clean frame-boundary EOF and rejects a truncated envelope.
    ///
    /// # Errors
    ///
    /// Returns [`ProtocolError::IncompleteFrame`] when buffered bytes remain.
    pub fn finish(&self) -> Result<(), ProtocolError> {
        if self.buffered.is_empty() {
            Ok(())
        } else {
            Err(ProtocolError::IncompleteFrame)
        }
    }
}

impl Default for Limits {
    fn default() -> Self {
        Self::uniform(node_batch::DEFAULT_FRAME_BYTES)
    }
}

/// Extensible optional content loading preferences.
///
/// Unknown versions preserve their opaque payload and request no speculative content.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct LoadingHint {
    /// Version of the opaque payload encoding.
    pub version: u16,
    /// Version-specific loading preferences.
    pub payload: Vec<u8>,
}

#[derive(Deserialize, Serialize)]
struct LoadingHintV2 {
    blob_child_prefix: u32,
    max_extra_items: u32,
}

impl LoadingHint {
    /// Skips both opening channels. Older servers fall back to their default load.
    #[must_use]
    pub fn skip_opening_load() -> Self {
        Self {
            version: 3,
            payload: Vec::new(),
        }
    }

    /// Encodes the current version of core loading preferences.
    ///
    /// # Errors
    /// Returns an error when the preferences cannot be encoded.
    pub fn encode(hint: sea_core::session::BlobTreeHint) -> Result<Self, ProtocolError> {
        let payload = postcard::to_allocvec(&LoadingHintV2 {
            blob_child_prefix: hint.blob_child_prefix,
            max_extra_items: hint.max_extra_items,
        })
        .map_err(ProtocolError::InvalidPayload)?;
        Ok(Self {
            version: 2,
            payload,
        })
    }

    /// Decodes known preferences, or returns disabled preferences for an unknown version.
    ///
    /// # Errors
    /// Rejects malformed known-version payloads, including trailing bytes.
    pub fn decode(&self) -> Result<sea_core::session::BlobTreeHint, ProtocolError> {
        if self.version != 2 {
            return Ok(sea_core::session::BlobTreeHint {
                blob_child_prefix: 0,
                max_extra_items: 0,
            });
        }
        let (hint, trailing): (LoadingHintV2, _) =
            postcard::take_from_bytes(&self.payload).map_err(ProtocolError::InvalidPayload)?;
        if !trailing.is_empty() {
            return Err(ProtocolError::InvalidPayload(
                postcard::Error::DeserializeBadEncoding,
            ));
        }
        Ok(sea_core::session::BlobTreeHint {
            blob_child_prefix: hint.blob_child_prefix,
            max_extra_items: hint.max_extra_items,
        })
    }
}

/// Snapshot metadata returned by the service.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Snapshot {
    /// Included committed event and document-scoped snapshot version.
    pub at_event: u64,
    /// Immutable content-tree root.
    pub root: BlobTreeId,
}

/// One event submission or committed event value.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Event {
    /// Opaque application payload.
    pub payload: Vec<u8>,
    /// Optional immutable content-tree root.
    pub blob_tree: Option<BlobTreeId>,
}

impl From<Event> for sea_core::Event {
    fn from(event: Event) -> Self {
        Self {
            payload: event.payload.into(),
            blob_tree: event.blob_tree,
        }
    }
}

impl From<&sea_core::Event> for Event {
    fn from(event: &sea_core::Event) -> Self {
        Self {
            payload: event.payload.to_vec(),
            blob_tree: event.blob_tree,
        }
    }
}

/// Service-observed event origin, separate from opaque application metadata.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub enum SessionEventKind {
    /// Explicit application submission.
    #[default]
    Application,
    /// Explicit membership announcement.
    Joined,
    /// Service-authoritative membership departure.
    Left,
}

/// One authored event delivered during catch-up or live continuation.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct StreamEvent {
    /// Membership control record or application submission.
    #[serde(default)]
    pub kind: SessionEventKind,
    /// Stable event position.
    pub position: u64,

    /// Sequencer-allocated session identity associated with the event.
    pub session: u64,
    /// Author reference position.
    pub reference: Option<u64>,
    /// Committed monotonic reference floor at this event.
    pub minimum_reference: Option<u64>,
    /// Opaque event value.
    pub event: Event,
}

/// Whether opening an event session creates a new archive or requires an existing archive.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum ArchiveIntent {
    /// Create an archive that must not already exist.
    Create,
    /// Open an archive that must already exist.
    Open,
}

/// Explicit snapshot publication policy on the Sea wire.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[repr(u8)]
#[serde(try_from = "u8", into = "u8")]
pub enum SnapshotParticipation {
    /// Receives snapshot state but cannot publish.
    ReadOnly = 1,
    /// Publishes only while selected and fenced by Sea.
    SeaSelected = 2,
    /// Publishes under client-managed selection without a Sea fence.
    ClientSelected = 3,
}

/// Explicit monitored-stream delivery state on the Sea wire.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[repr(u8)]
#[serde(try_from = "u8", into = "u8")]
pub enum StreamStatus {
    /// Initial discovery is incomplete, or unread items are known to exist.
    StreamingBacklog = 1,
    /// Initial discovery is complete and the stream is waiting for a new item.
    AwaitingNewItems = 2,
    /// Items are known to be buffering because throughput is limiting delivery.
    FallenBehind = 3,
}

impl TryFrom<u8> for StreamStatus {
    type Error = ProtocolError;

    fn try_from(value: u8) -> Result<Self, ProtocolError> {
        match value {
            1 => Ok(Self::StreamingBacklog),
            2 => Ok(Self::AwaitingNewItems),
            3 => Ok(Self::FallenBehind),
            _ => Err(ProtocolError::UnknownStreamStatus(value)),
        }
    }
}

impl From<StreamStatus> for u8 {
    fn from(value: StreamStatus) -> Self {
        value as Self
    }
}

impl TryFrom<u8> for SnapshotParticipation {
    type Error = ProtocolError;

    fn try_from(value: u8) -> Result<Self, ProtocolError> {
        match value {
            1 => Ok(Self::ReadOnly),
            2 => Ok(Self::SeaSelected),
            3 => Ok(Self::ClientSelected),
            _ => Err(ProtocolError::UnknownSnapshotParticipation(value)),
        }
    }
}

impl From<SnapshotParticipation> for u8 {
    fn from(value: SnapshotParticipation) -> Self {
        value as Self
    }
}

/// Message-kind-specific payload structures encoded inside [`NetworkFrame`].
pub mod payload {
    use serde::{Deserialize, Serialize};

    use super::{
        ArchiveIntent, BlobTreeId, ErrorKind, Event, LoadingHint, Snapshot, SnapshotParticipation,
        StreamStatus,
    };

    /// Payload for a message with no fields.
    #[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct Empty;

    /// Immutable public metadata for an ordered membership announcement.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct AnnounceMembership {
        /// Application-specific public member description.
        pub metadata: Vec<u8>,
    }

    /// Archive-bound event-stream opening payload.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct OpenEventStream {
        /// Proposed protocol version.
        pub version: u16,
        /// Selected archive identity.
        pub archive: Vec<u8>,
        /// Requested archive lifecycle operation.
        pub intent: ArchiveIntent,

        /// Latest event already incorporated by the client.
        pub resume_after: Option<u64>,
        /// Optional recovery content preferences.
        pub hint: LoadingHint,
    }

    /// Batched authorized content lookup payload.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct GetBlobTrees {
        /// Explicitly requested content roots.
        pub roots: Vec<BlobTreeId>,
        /// Optional descendant loading preferences.
        pub hint: LoadingHint,
    }

    /// Replenishment of a consumed unsolicited delivery window.
    #[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct LoadCredit {
        /// Selects the content window rather than the event window.
        pub content: bool,
        /// Charged bytes consumed, bounded by the selected window.
        pub bytes: u32,
    }

    /// One immutable content item with its typed identity.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct BlobTree {
        /// Typed immutable content identity.
        pub id: BlobTreeId,
        /// Blob bytes (possibly decoded by storage decorators) or canonical `BlobTreeNode::encode` bytes.
        pub payload: Vec<u8>,
    }

    /// Opaque authority returned when an event stream opens.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct EventStreamOpened {
        /// Server ceilings for complete frames.
        pub limits: super::Limits,
        /// Document-scoped identity allocated for this logical session.
        pub session: u64,
        /// Backend-assigned document identity retained for subsequent opens.
        pub document: Vec<u8>,
        /// Capability used to bind the session's other logical streams.
        pub authority: Vec<u8>,
    }

    /// Opaque event-stream authority used to bind another logical stream.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct SessionAuthority {
        /// Capability returned by the event-stream opening handshake.
        pub authority: Vec<u8>,
    }

    /// Snapshot coordination stream opening payload.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct OpenSnapshotStream {
        /// Capability returned by the event-stream opening handshake.
        pub authority: Vec<u8>,
        /// Immutable publication policy for this stream.
        pub participation: SnapshotParticipation,
    }

    /// Snapshot publication payload with an optional Sea selection fence.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct PublishSnapshotRequest {
        /// Current Sea nomination fence, or none for client selection.
        pub fence: Option<u64>,
        /// Snapshot content and publication preconditions.
        pub publication: PublishSnapshot,
    }

    /// Latest accepted snapshot and nomination notification.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct SnapshotCoordination {
        /// Event position of the latest accepted snapshot, if one exists.
        pub latest: Option<u64>,
        /// Current nomination fence when this client is selected.
        pub fence: Option<u64>,
    }

    /// Ordered event submission payload.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct Submit {
        /// Latest event incorporated by the author.
        pub reference: Option<u64>,
        /// Event to sequence.
        pub event: Event,
    }

    /// Common submission with no blob-tree reference.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct SubmitWithoutBlob {
        /// Latest incorporated event.
        pub reference: Option<u64>,
        /// Opaque application bytes.
        pub payload: Vec<u8>,
    }

    /// Common delivered event with no blob-tree reference.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct LoadEventWithoutBlob {
        /// Application or membership record.
        pub kind: super::SessionEventKind,
        /// Committed archive position.
        pub position: u64,
        /// Submitting session identity.
        pub session: u64,
        /// Sequenced context used to construct the event.
        pub reference: Option<u64>,
        /// Committed admission floor at this boundary.
        pub minimum_reference: Option<u64>,
        /// Opaque application bytes.
        pub payload: Vec<u8>,
    }

    /// Bounded historical read payload.
    #[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct Read {
        /// Exclusive starting position.
        pub after: Option<u64>,
        /// Inclusive ending position.
        pub stop_after: Option<u64>,
    }

    /// Immutable blob publication payload.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct PutBlob {
        /// Exact bytes to store.
        pub payload: Vec<u8>,
    }

    /// Immutable blob or node identity payload.
    #[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct ContentId {
        /// Identity of the stored representation.
        pub id: BlobTreeId,
    }

    /// Snapshot publication identity payload.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct SnapshotId {
        /// Document-scoped committed event position.
        pub id: u64,
    }

    /// Conditional snapshot publication payload.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct PublishSnapshot {
        /// Expected latest snapshot event position.
        pub expected_parent: Option<u64>,
        /// Included event boundary.
        pub at_event: u64,
        /// Immutable content root.
        pub root: BlobTreeId,
    }

    /// Committed event receipt payload.
    #[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct EventCommitted {
        /// Assigned event position.
        pub position: u64,
    }

    /// Optional snapshot response or notification payload.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct OptionalSnapshot {
        /// Selected snapshot, if one exists.
        pub snapshot: Option<Snapshot>,
    }

    /// Selected recovery snapshot payload.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct LoadSnapshot {
        /// Snapshot selected for recovery.
        pub snapshot: Snapshot,
    }

    /// Authored event stream payload.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct LoadEvent {
        /// Authored event and sequencing metadata.
        pub event: super::StreamEvent,
    }

    /// One out-of-band monitored-stream progress snapshot.
    #[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct StreamProgress {
        /// Cursor immediately before the next unread event.
        pub previous: Option<u64>,
        /// Latest event position currently known to the service.
        pub latest_known: Option<u64>,
        /// Current monitored delivery state.
        pub status: StreamStatus,
    }

    /// Classified service failure payload.
    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    pub struct Error {
        /// Stable machine-readable error category.
        pub kind: ErrorKind,
        /// Human-readable diagnostic.
        pub message: String,
    }
}

/// One request on a Sea session control or operation stream.
/// Use [`encode_request_frame`] and [`decode_request_frame`] for its kind-specific framing.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Request {
    /// Opens a document-scoped signal connection without append authority.
    OpenSignalStream(signals::OpenSignals),
    /// Submits an opaque message to current recipients.
    SendSignal(signals::Submission),
    /// Announces the current membership in archive order.
    AnnounceMembership {
        /// Immutable public metadata, not encrypted by payload decorators.
        metadata: Vec<u8>,
    },
    /// Reports cooperative progress without sequencing an event.
    ReportProgress {
        /// Minimum reference the author can use for future submissions.
        reference: u64,
    },
    /// Submits one event in session order.
    Submit {
        /// Latest event incorporated by the author.
        reference: Option<u64>,
        /// Event to sequence.
        event: Event,
    },
    /// Reads committed session events, including membership, within the optional bounds.
    Read {
        /// Exclusive starting position.
        after: Option<u64>,
        /// Inclusive ending position.
        stop_after: Option<u64>,
    },
    /// Publishes or deduplicates one blob.
    PutBlob {
        /// Exact stored bytes.
        payload: Vec<u8>,
    },
    /// Publishes or deduplicates one node.
    PutNode {
        /// Complete ordered sequence, using the storage codec on the wire.
        node: sea_core::BlobTreeNode,
    },
    /// A big-endian `u16` node count followed by nodes in child-first order.
    /// Each canonical node is prefixed with its big-endian `u32` child count.
    PutNodes(Vec<BlobTreeNode>),
    /// Fetches authorized roots and optionally their descendants.
    GetBlobTrees {
        /// Explicitly requested content roots.
        roots: Vec<BlobTreeId>,
        /// Optional descendant loading preferences.
        hint: LoadingHint,
    },
    /// Replenishes delivery credits after consuming unsolicited items.
    LoadCredit {
        /// Selects the content window rather than the event window.
        content: bool,
        /// Charged bytes consumed, bounded by the selected window.
        bytes: u32,
    },
    /// Cancels optional recovery content while preserving event delivery.
    CancelLoadContent,
    /// Cancels recovery and live event production while preserving content delivery.
    CancelLoadEvents,
    /// Fetches one retained snapshot.
    GetSnapshot {
        /// Inclusive upper bound for the selected snapshot's event position.
        id: u64,
    },
    /// Fetches the latest retained snapshot.
    LatestSnapshot,
    /// Explicitly closes the logical session.
    Close,
    /// Opens the archive-bound recovery and live event stream.
    OpenEventStream {
        /// Protocol version proposed before archive state is created.
        version: u16,
        /// Archive selected for this logical connection.
        archive: Vec<u8>,
        /// Explicit archive lifecycle intent.
        intent: ArchiveIntent,

        /// Latest event already incorporated by this client.
        resume_after: Option<u64>,
        /// Optional recovery content preferences.
        hint: LoadingHint,
    },
    /// Opens the ordered author stream for an established logical session.
    OpenAuthorStream {
        /// Authority returned by the event stream.
        authority: Vec<u8>,
    },
    /// Opens reusable content operations for an established logical session.
    OpenContentStream {
        /// Authority returned by the event stream.
        authority: Vec<u8>,
        /// Client receive ceilings, narrowed by the server before dispatch.
        limits: Limits,
    },
    /// Opens latest-value snapshot coordination for an established session.
    OpenSnapshotStream {
        /// Authority returned by the event stream.
        authority: Vec<u8>,
        /// This stream's immutable publication participation policy.
        participation: SnapshotParticipation,
    },
    /// Publishes under Sea-selected or client-selected authority.
    PublishSnapshot {
        /// Current Sea fence, or none for client-selected publication.
        fence: Option<u64>,
        /// Expected latest snapshot event position.
        expected_parent: Option<u64>,
        /// Included event boundary.
        at_event: u64,
        /// Immutable content root.
        root: BlobTreeId,
    },
}

/// One response or streamed result from a Sea session.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Response {
    /// Unsolicited signal or membership observation.
    SignalEvent(signals::Event),
    /// The request completed without another value.
    Acknowledged,
    /// An event committed at this position.
    EventCommitted {
        /// Stable event position.
        position: u64,
    },
    /// Published blob or node identity.
    ContentStored {
        /// Identity of the stored representation.
        id: BlobTreeId,
    },
    /// Empty payload means complete. Otherwise a canonical nonempty sequence names misses.
    NodesUploaded(UploadOutcome),
    /// One fetched or prefetched immutable content item.
    BlobTree {
        /// Typed immutable content identity.
        id: BlobTreeId,
        /// Blob bytes (possibly decoded by storage decorators) or canonical `BlobTreeNode::encode` bytes.
        payload: Vec<u8>,
    },
    /// Optional recovery content delivery has completed.
    LoadContentComplete,
    /// Optional recovery content failed without terminating event delivery.
    LoadContentError {
        /// Machine-readable error category.
        kind: ErrorKind,
        /// Human-readable diagnostic.
        message: String,
    },
    /// Snapshot lookup or publication result.
    Snapshot(Option<Snapshot>),
    /// One snapshot selected for a load.
    LoadSnapshot(Snapshot),
    /// One event delivered during catch-up or live continuation.
    LoadEvent(Box<StreamEvent>),
    /// One out-of-band monitored-stream progress snapshot.
    StreamProgress {
        /// Cursor immediately before the next unread event.
        previous: Option<u64>,
        /// Latest event position currently known to the service.
        latest_known: Option<u64>,
        /// Current monitored delivery state.
        status: StreamStatus,
    },
    /// Stable classified failure without implementation details.
    Error {
        /// Machine-readable error category.
        kind: ErrorKind,
        /// Human-readable diagnostic.
        message: String,
    },
    /// The event stream opened with this opaque logical-session authority.
    EventStreamOpened {
        /// Complete frame ceilings, capped by the serving transport.
        limits: Limits,
        /// Document-scoped identity allocated for this logical session.
        session: u64,
        /// Backend-assigned document identity retained for subsequent opens.
        document: Vec<u8>,
        /// Capability required to bind later logical streams.
        authority: Vec<u8>,
    },
    /// Latest accepted snapshot and this client's nomination state.
    SnapshotCoordination {
        /// Event position of the latest accepted snapshot, if any.
        latest: Option<u64>,
        /// Current fence when this client is nominated.
        fence: Option<u64>,
    },
    /// Marks the end of one bounded response.
    ResponseComplete,
}

impl Request {
    /// Drop prefetch before truncating the roots so descendants never displace explicit roots.
    pub(crate) fn demand_request(
        mut roots: Vec<BlobTreeId>,
        hint: sea_core::BlobTreeHint,
        limits: Limits,
    ) -> Result<Self, ProtocolError> {
        let mut hint = LoadingHint::encode(hint)?;
        let fits = |count: usize, hint: &LoadingHint| -> Result<bool, ProtocolError> {
            // Size the vector count and hint with the wire codec, including varint boundaries.
            let mut scratch = [0; 32];
            let overhead = MIN_FRAME_BYTES
                + postcard::to_slice(&(count, hint), &mut scratch)
                    .map_err(ProtocolError::InvalidPayload)?
                    .len();
            Ok(count <= limits.max_frame_bytes.saturating_sub(overhead) / CONTENT_ID_BYTES)
        };
        if !fits(roots.len(), &hint)? {
            hint = LoadingHint::default();
            // Ignoring the header overestimates by at most one identity.
            let mut count = roots.len().min(limits.max_frame_bytes / CONTENT_ID_BYTES);
            while count > 0 && !fits(count, &hint)? {
                count -= 1;
            }
            if count == 0 {
                return Err(ProtocolError::FrameTooLarge);
            }
            roots.truncate(count);
        }
        Ok(Self::GetBlobTrees { roots, hint })
    }

    /// Returns the explicit network kind for this request.
    #[must_use]
    pub const fn kind(&self) -> MessageKind {
        match self {
            Self::OpenSignalStream(_) => MessageKind::OpenSignalStream,
            Self::SendSignal(_) => MessageKind::SendSignal,
            Self::AnnounceMembership { .. } => MessageKind::AnnounceMembership,
            Self::ReportProgress { .. } => MessageKind::ReportProgress,
            Self::OpenEventStream { .. } => MessageKind::OpenEventStream,
            Self::OpenAuthorStream { .. } => MessageKind::OpenAuthorStream,
            Self::OpenContentStream { .. } => MessageKind::OpenContentStream,
            Self::OpenSnapshotStream { .. } => MessageKind::OpenSnapshotStream,
            Self::PublishSnapshot { .. } => MessageKind::PublishSnapshot,
            Self::Submit { event, .. } if event.blob_tree.is_none() => {
                MessageKind::SubmitWithoutBlob
            }
            Self::Submit { .. } => MessageKind::Submit,
            Self::Read { .. } => MessageKind::Read,
            Self::PutBlob { .. } => MessageKind::PutBlob,
            Self::PutNode { .. } => MessageKind::PutNode,
            Self::PutNodes(_) => MessageKind::PutNodes,
            Self::GetBlobTrees { .. } => MessageKind::GetBlobTrees,
            Self::LoadCredit { .. } => MessageKind::LoadCredit,
            Self::CancelLoadContent => MessageKind::CancelLoadContent,
            Self::CancelLoadEvents => MessageKind::CancelLoadEvents,
            Self::GetSnapshot { .. } => MessageKind::GetSnapshot,
            Self::LatestSnapshot => MessageKind::LatestSnapshot,
            Self::Close => MessageKind::Close,
        }
    }

    /// Returns the owning stream, even when the request is also valid on another stream.
    #[must_use]
    pub const fn stream_role(&self) -> StreamRole {
        match self {
            Self::OpenSignalStream(_) | Self::SendSignal(_) => StreamRole::Signal,
            Self::OpenEventStream { .. }
            | Self::LoadCredit { .. }
            | Self::CancelLoadContent
            | Self::CancelLoadEvents => StreamRole::Event,
            Self::OpenAuthorStream { .. }
            | Self::AnnounceMembership { .. }
            | Self::ReportProgress { .. }
            | Self::Submit { .. }
            | Self::Close => StreamRole::Author,
            Self::Read { .. }
            | Self::OpenContentStream { .. }
            | Self::PutBlob { .. }
            | Self::PutNode { .. }
            | Self::PutNodes(_)
            | Self::GetBlobTrees { .. }
            | Self::GetSnapshot { .. } => StreamRole::Content,
            Self::LatestSnapshot
            | Self::OpenSnapshotStream { .. }
            | Self::PublishSnapshot { .. } => StreamRole::Snapshot,
        }
    }
}

impl Response {
    /// Returns the explicit network kind for this response.
    #[must_use]
    pub const fn kind(&self) -> MessageKind {
        match self {
            Self::SignalEvent(_) => MessageKind::SignalEvent,
            Self::Acknowledged => MessageKind::Acknowledged,
            Self::EventStreamOpened { .. } => MessageKind::EventStreamOpened,
            Self::SnapshotCoordination { .. } => MessageKind::SnapshotCoordination,
            Self::ResponseComplete => MessageKind::ResponseComplete,
            Self::EventCommitted { .. } => MessageKind::EventCommitted,
            Self::ContentStored { .. } => MessageKind::ContentStored,
            Self::NodesUploaded(_) => MessageKind::NodesUploaded,
            Self::BlobTree { .. } => MessageKind::BlobTree,
            Self::LoadContentComplete => MessageKind::LoadContentComplete,
            Self::LoadContentError { .. } => MessageKind::LoadContentError,
            Self::Snapshot(_) => MessageKind::Snapshot,
            Self::LoadSnapshot(_) => MessageKind::LoadSnapshot,
            Self::LoadEvent(event) if event.event.blob_tree.is_none() => {
                MessageKind::LoadEventWithoutBlob
            }
            Self::LoadEvent(_) => MessageKind::LoadEvent,
            Self::StreamProgress { .. } => MessageKind::StreamProgress,
            Self::Error { .. } => MessageKind::Error,
        }
    }
}

fn encode_typed_payload<T: Serialize>(
    role: StreamRole,
    kind: MessageKind,

    payload: &T,
    limits: Limits,
) -> Result<Vec<u8>, ProtocolError> {
    kind.validate_on(role)?;
    let payload = postcard::to_allocvec(payload).map_err(ProtocolError::InvalidPayload)?;
    encode_network_frame(&NetworkFrame { kind, payload }, limits)
}

fn decode_typed_payload<T: DeserializeOwned>(frame: &NetworkFrame) -> Result<T, ProtocolError> {
    let (value, trailing) =
        postcard::take_from_bytes(&frame.payload).map_err(ProtocolError::InvalidPayload)?;
    if !trailing.is_empty() {
        return Err(ProtocolError::InvalidPayload(
            postcard::Error::DeserializeBadEncoding,
        ));
    }
    Ok(value)
}

/// Estimates retained opening-channel memory without decoding node or application payloads.
/// Terminal markers and the opening authority are outside the windows.
/// Values too large to represent saturate and therefore cannot fit either window.
#[must_use]
pub fn load_response_bytes(response: &Response) -> u32 {
    let payload = match response {
        Response::BlobTree { payload, .. } => payload.len(),
        Response::LoadEvent(event) => event.event.payload.len(),
        Response::LoadSnapshot(_) | Response::StreamProgress { .. } => 0,
        _ => return 0,
    };
    load_payload_bytes(payload as u64)
}

/// Charges the full declared payload plus the common opening-message allowance.
/// Unrepresentable charges saturate and cannot fit an opening window.
#[must_use]
pub fn load_payload_bytes(payload: u64) -> u32 {
    u32::try_from(payload)
        .unwrap_or(u32::MAX)
        .saturating_add(LOAD_MESSAGE_OVERHEAD)
}

fn validate_load_credit(content: bool, bytes: u32) -> Result<(), ProtocolError> {
    let maximum = if content {
        LOAD_CONTENT_WINDOW_BYTES
    } else {
        LOAD_EVENT_WINDOW_BYTES
    };
    if bytes > maximum {
        return Err(ProtocolError::InvalidPayload(
            postcard::Error::DeserializeBadEncoding,
        ));
    }
    Ok(())
}

/// Encodes a request without serializing the outer [`Request`] enum.
///
/// # Errors
///
/// Returns an error for a wrong-stream kind, malformed payload, or size
/// limit violation.
#[allow(clippy::too_many_lines)]
pub fn encode_request_frame(
    role: StreamRole,
    request: &Request,
    limits: Limits,
) -> Result<Vec<u8>, ProtocolError> {
    match request {
        Request::OpenEventStream { hint, .. } | Request::GetBlobTrees { hint, .. } => {
            hint.decode()?;
        }
        Request::LoadCredit { content, bytes } => validate_load_credit(*content, *bytes)?,
        _ => {}
    }
    match request {
        Request::OpenSignalStream(value) => {
            encode_typed_payload(role, request.kind(), value, limits)
        }
        Request::SendSignal(value) => encode_typed_payload(role, request.kind(), value, limits),
        Request::OpenEventStream {
            version,
            archive,
            intent,

            resume_after,
            hint,
        } => encode_typed_payload(
            role,
            request.kind(),
            &wire::OpenEventStream {
                version: *version,
                archive: archive.clone(),
                intent: *intent,

                resume_after: *resume_after,
                hint: hint.clone(),
            },
            limits,
        ),
        Request::OpenContentStream {
            authority,
            limits: offered,
        } => {
            offered.validate()?;
            encode_typed_payload(role, request.kind(), &(authority, offered), limits)
        }
        Request::OpenAuthorStream { authority } => encode_typed_payload(
            role,
            request.kind(),
            &wire::SessionAuthority {
                authority: authority.clone(),
            },
            limits,
        ),
        Request::OpenSnapshotStream {
            authority,
            participation,
        } => encode_typed_payload(
            role,
            request.kind(),
            &wire::OpenSnapshotStream {
                authority: authority.clone(),
                participation: *participation,
            },
            limits,
        ),
        Request::PublishSnapshot {
            fence,
            expected_parent,
            at_event,
            root,
        } => encode_typed_payload(
            role,
            request.kind(),
            &wire::PublishSnapshotRequest {
                fence: *fence,
                publication: wire::PublishSnapshot {
                    expected_parent: *expected_parent,
                    at_event: *at_event,
                    root: *root,
                },
            },
            limits,
        ),
        Request::AnnounceMembership { metadata } => encode_typed_payload(
            role,
            request.kind(),
            &wire::AnnounceMembership {
                metadata: metadata.clone(),
            },
            limits,
        ),
        Request::ReportProgress { reference } => {
            encode_typed_payload(role, request.kind(), reference, limits)
        }
        Request::Submit { reference, event } if event.blob_tree.is_none() => encode_typed_payload(
            role,
            request.kind(),
            &wire::SubmitWithoutBlob {
                reference: *reference,
                payload: event.payload.clone(),
            },
            limits,
        ),
        Request::Submit { reference, event } => encode_typed_payload(
            role,
            request.kind(),
            &wire::Submit {
                reference: *reference,
                event: event.clone(),
            },
            limits,
        ),
        Request::Read { after, stop_after } => encode_typed_payload(
            role,
            request.kind(),
            &wire::Read {
                after: *after,
                stop_after: *stop_after,
            },
            limits,
        ),
        Request::PutBlob { payload } => {
            let frame = encode_typed_payload(role, request.kind(), payload, limits)?;
            check_retrieval(request.kind(), frame.len(), limits)?;
            Ok(frame)
        }
        Request::GetBlobTrees { roots, hint } => encode_typed_payload(
            role,
            request.kind(),
            &wire::GetBlobTrees {
                roots: roots.clone(),
                hint: hint.clone(),
            },
            limits,
        ),
        Request::LoadCredit { content, bytes } => encode_typed_payload(
            role,
            request.kind(),
            &wire::LoadCredit {
                content: *content,
                bytes: *bytes,
            },
            limits,
        ),
        Request::PutNode { node } => {
            let kind = request.kind();
            kind.validate_on(role)?;
            let size = network_frame_length(node.encoded_len())?;
            check_retrieval(kind, size, limits)?;
            let mut encoded = Vec::with_capacity(size);
            encoded.resize(MIN_FRAME_BYTES, 0);
            encoded.extend_from_slice(node.as_bytes());
            finish_frame(&mut encoded, kind)?;
            Ok(encoded)
        }
        Request::PutNodes(nodes) => {
            let kind = request.kind();
            kind.validate_on(role)?;
            let mut encoded = vec![0; MIN_FRAME_BYTES];
            node_batch::encode_into(nodes, limits.max_frame_bytes, &mut encoded).map_err(
                |error| {
                    if nodes.is_empty() {
                        ProtocolError::FrameTooLarge
                    } else {
                        ProtocolError::InvalidBatch(error)
                    }
                },
            )?;
            finish_frame(&mut encoded, kind)?;
            Ok(encoded)
        }
        Request::GetSnapshot { id } => {
            encode_typed_payload(role, request.kind(), &wire::SnapshotId { id: *id }, limits)
        }
        Request::LatestSnapshot
        | Request::Close
        | Request::CancelLoadContent
        | Request::CancelLoadEvents => {
            encode_typed_payload(role, request.kind(), &wire::Empty, limits)
        }
    }
}

/// Decodes a request from an explicitly identified payload.
///
/// # Errors
///
/// Returns an error for a wrong-stream or response kind, or malformed payload.
#[allow(clippy::too_many_lines)]
pub fn decode_request_frame(
    role: StreamRole,
    frame: &NetworkFrame,
) -> Result<Request, ProtocolError> {
    frame.kind.validate_on(role)?;

    Ok(match frame.kind {
        MessageKind::OpenSignalStream => Request::OpenSignalStream(decode_typed_payload(frame)?),
        MessageKind::SendSignal => Request::SendSignal(decode_typed_payload(frame)?),
        MessageKind::OpenEventStream => {
            let value: wire::OpenEventStream = decode_typed_payload(frame)?;
            value.hint.decode()?;
            Request::OpenEventStream {
                version: value.version,
                archive: value.archive,
                intent: value.intent,

                resume_after: value.resume_after,
                hint: value.hint,
            }
        }
        MessageKind::OpenAuthorStream => {
            let value: wire::SessionAuthority = decode_typed_payload(frame)?;
            Request::OpenAuthorStream {
                authority: value.authority,
            }
        }
        MessageKind::OpenContentStream => {
            let (authority, limits): (_, Limits) = decode_typed_payload(frame)?;
            limits.validate()?;
            Request::OpenContentStream { authority, limits }
        }
        MessageKind::OpenSnapshotStream => {
            let value: wire::OpenSnapshotStream = decode_typed_payload(frame)?;
            Request::OpenSnapshotStream {
                authority: value.authority,
                participation: value.participation,
            }
        }
        MessageKind::PublishSnapshot => {
            let value: wire::PublishSnapshotRequest = decode_typed_payload(frame)?;
            Request::PublishSnapshot {
                fence: value.fence,
                expected_parent: value.publication.expected_parent,
                at_event: value.publication.at_event,
                root: value.publication.root,
            }
        }
        MessageKind::AnnounceMembership => {
            let value: wire::AnnounceMembership = decode_typed_payload(frame)?;
            Request::AnnounceMembership {
                metadata: value.metadata,
            }
        }
        MessageKind::ReportProgress => Request::ReportProgress {
            reference: decode_typed_payload(frame)?,
        },
        MessageKind::SubmitWithoutBlob => {
            let value: wire::SubmitWithoutBlob = decode_typed_payload(frame)?;
            Request::Submit {
                reference: value.reference,
                event: Event {
                    payload: value.payload,
                    blob_tree: None,
                },
            }
        }
        MessageKind::Submit => {
            let value: wire::Submit = decode_typed_payload(frame)?;
            Request::Submit {
                reference: value.reference,
                event: value.event,
            }
        }
        MessageKind::Read => {
            let value: wire::Read = decode_typed_payload(frame)?;
            Request::Read {
                after: value.after,
                stop_after: value.stop_after,
            }
        }
        MessageKind::PutBlob => {
            let value: wire::PutBlob = decode_typed_payload(frame)?;
            Request::PutBlob {
                payload: value.payload,
            }
        }
        MessageKind::GetBlobTrees => {
            let value: wire::GetBlobTrees = decode_typed_payload(frame)?;
            value.hint.decode()?;
            Request::GetBlobTrees {
                roots: value.roots,
                hint: value.hint,
            }
        }
        MessageKind::LoadCredit => {
            let value: wire::LoadCredit = decode_typed_payload(frame)?;
            validate_load_credit(value.content, value.bytes)?;
            Request::LoadCredit {
                content: value.content,
                bytes: value.bytes,
            }
        }
        MessageKind::CancelLoadContent => {
            let _: wire::Empty = decode_typed_payload(frame)?;
            Request::CancelLoadContent
        }
        MessageKind::CancelLoadEvents => {
            let _: wire::Empty = decode_typed_payload(frame)?;
            Request::CancelLoadEvents
        }
        MessageKind::PutNode => Request::PutNode {
            node: sea_core::BlobTreeNode::decode(&frame.payload)?,
        },
        MessageKind::PutNodes => {
            let (count, mut input) = frame
                .payload
                .split_first_chunk()
                .ok_or(ProtocolError::IncompleteFrame)?;
            let count = usize::from(u16::from_be_bytes(*count));
            if count > node_batch::MAX_NODES || count > input.len() / 4 {
                return Err(ProtocolError::InvalidBatch("invalid node count"));
            }
            let mut nodes = Vec::with_capacity(count);
            for _ in 0..count {
                nodes.push(
                    node_batch::decode_next(&mut input).map_err(ProtocolError::InvalidBatch)?,
                );
            }
            if !input.is_empty() {
                return Err(ProtocolError::InvalidBatch("trailing node bytes"));
            }
            Request::PutNodes(nodes)
        }
        MessageKind::GetSnapshot => {
            let value: wire::SnapshotId = decode_typed_payload(frame)?;
            Request::GetSnapshot { id: value.id }
        }
        MessageKind::LatestSnapshot => {
            let _: wire::Empty = decode_typed_payload(frame)?;
            Request::LatestSnapshot
        }
        MessageKind::Close => {
            let _: wire::Empty = decode_typed_payload(frame)?;
            Request::Close
        }
        _ => return Err(ProtocolError::UnexpectedMessageDirection(frame.kind)),
    })
}

/// Encodes a response without serializing the outer [`Response`] enum.
///
/// # Errors
///
/// Returns an error for a wrong-stream kind, malformed payload, or size limit.
#[allow(clippy::too_many_lines)]
pub fn encode_response_frame(
    role: StreamRole,
    response: &Response,
    limits: Limits,
) -> Result<Vec<u8>, ProtocolError> {
    match response {
        Response::SignalEvent(value) => encode_typed_payload(role, response.kind(), value, limits),
        Response::Acknowledged | Response::ResponseComplete | Response::LoadContentComplete => {
            encode_typed_payload(role, response.kind(), &wire::Empty, limits)
        }
        Response::EventStreamOpened {
            limits: offered,
            session,
            document,
            authority,
        } => encode_typed_payload(
            role,
            response.kind(),
            &wire::EventStreamOpened {
                limits: offered.intersect(limits),
                session: *session,
                document: document.clone(),
                authority: authority.clone(),
            },
            limits,
        ),
        Response::SnapshotCoordination { latest, fence } => encode_typed_payload(
            role,
            response.kind(),
            &wire::SnapshotCoordination {
                latest: *latest,
                fence: *fence,
            },
            limits,
        ),
        Response::EventCommitted { position } => encode_typed_payload(
            role,
            response.kind(),
            &wire::EventCommitted {
                position: *position,
            },
            limits,
        ),
        Response::ContentStored { id } => {
            encode_typed_payload(role, response.kind(), &wire::ContentId { id: *id }, limits)
        }
        Response::BlobTree { id, payload } => encode_typed_payload(
            role,
            response.kind(),
            &wire::BlobTree {
                id: *id,
                payload: payload.clone(),
            },
            if role == StreamRole::Content {
                limits
            } else {
                limits.ordinary()
            },
        ),
        Response::NodesUploaded(result) => {
            let kind = response.kind();
            kind.validate_on(role)?;
            let payload = match result {
                UploadOutcome::Complete => Vec::new(),
                UploadOutcome::Missing(first, rest) => {
                    let mut ids = vec![*first];
                    for &id in rest.iter().take(node_batch::MAX_MISSING - 1) {
                        if ids.contains(&id) {
                            return Err(ProtocolError::InvalidBatch("duplicate miss"));
                        }
                        ids.push(id);
                    }
                    while ids.len() > 1
                        && MIN_FRAME_BYTES + CONTENT_ID_BYTES * ids.len() > limits.max_frame_bytes
                    {
                        ids.pop();
                    }
                    BlobTreeNode::new(ids).as_bytes().to_vec()
                }
            };
            encode_network_frame(&NetworkFrame { kind, payload }, limits)
        }
        Response::Snapshot(snapshot) => encode_typed_payload(
            role,
            response.kind(),
            &wire::OptionalSnapshot {
                snapshot: snapshot.clone(),
            },
            limits,
        ),
        Response::LoadSnapshot(snapshot) => encode_typed_payload(
            role,
            response.kind(),
            &wire::LoadSnapshot {
                snapshot: snapshot.clone(),
            },
            limits,
        ),
        Response::LoadEvent(event) if event.event.blob_tree.is_none() => encode_typed_payload(
            role,
            response.kind(),
            &wire::LoadEventWithoutBlob {
                kind: event.kind,
                position: event.position,
                session: event.session,
                reference: event.reference,
                minimum_reference: event.minimum_reference,
                payload: event.event.payload.clone(),
            },
            limits,
        ),
        Response::LoadEvent(event) => encode_typed_payload(
            role,
            response.kind(),
            &wire::LoadEvent {
                event: (**event).clone(),
            },
            limits,
        ),
        Response::StreamProgress {
            previous,
            latest_known,
            status,
        } => encode_typed_payload(
            role,
            response.kind(),
            &wire::StreamProgress {
                previous: *previous,
                latest_known: *latest_known,
                status: *status,
            },
            limits,
        ),
        Response::Error { kind, message } | Response::LoadContentError { kind, message } => {
            encode_typed_payload(
                role,
                response.kind(),
                &wire::Error {
                    kind: *kind,
                    message: message.clone(),
                },
                limits,
            )
        }
    }
}

/// Decodes a response from an explicitly identified payload.
///
/// # Errors
///
/// Returns an error for a wrong-stream or request kind, or malformed payload.
#[allow(clippy::too_many_lines)]
pub fn decode_response_network_frame(
    role: StreamRole,
    frame: &NetworkFrame,
) -> Result<Response, ProtocolError> {
    frame.kind.validate_on(role)?;

    Ok(match frame.kind {
        MessageKind::SignalEvent => Response::SignalEvent(decode_typed_payload(frame)?),
        MessageKind::Acknowledged => {
            let _: wire::Empty = decode_typed_payload(frame)?;
            Response::Acknowledged
        }
        MessageKind::ResponseComplete => {
            let _: wire::Empty = decode_typed_payload(frame)?;
            Response::ResponseComplete
        }
        MessageKind::LoadContentComplete => {
            let _: wire::Empty = decode_typed_payload(frame)?;
            Response::LoadContentComplete
        }
        MessageKind::LoadContentError => {
            let value: wire::Error = decode_typed_payload(frame)?;
            Response::LoadContentError {
                kind: value.kind,
                message: value.message,
            }
        }
        MessageKind::EventStreamOpened => {
            let value: wire::EventStreamOpened = decode_typed_payload(frame)?;
            value.limits.validate()?;
            Response::EventStreamOpened {
                limits: value.limits,
                session: value.session,
                document: value.document,
                authority: value.authority,
            }
        }
        MessageKind::SnapshotCoordination => {
            let value: wire::SnapshotCoordination = decode_typed_payload(frame)?;
            Response::SnapshotCoordination {
                latest: value.latest,
                fence: value.fence,
            }
        }
        MessageKind::EventCommitted => {
            let value: wire::EventCommitted = decode_typed_payload(frame)?;
            Response::EventCommitted {
                position: value.position,
            }
        }
        MessageKind::ContentStored => {
            let value: wire::ContentId = decode_typed_payload(frame)?;
            Response::ContentStored { id: value.id }
        }
        MessageKind::BlobTree => {
            let value: wire::BlobTree = decode_typed_payload(frame)?;
            Response::BlobTree {
                id: value.id,
                payload: value.payload,
            }
        }
        MessageKind::NodesUploaded => {
            if frame.payload.len() > CONTENT_ID_BYTES * node_batch::MAX_MISSING {
                return Err(ProtocolError::InvalidBatch("too many misses"));
            }
            let node = BlobTreeNode::decode(&frame.payload)?;
            let ids = node.children();
            if ids.iter().enumerate().any(|(i, id)| ids[..i].contains(id)) {
                return Err(ProtocolError::InvalidBatch("duplicate miss"));
            }
            Response::NodesUploaded(match ids {
                [] => UploadOutcome::Complete,
                [first, rest @ ..] => UploadOutcome::Missing(*first, rest.to_vec()),
            })
        }
        MessageKind::Snapshot => {
            let value: wire::OptionalSnapshot = decode_typed_payload(frame)?;
            Response::Snapshot(value.snapshot)
        }
        MessageKind::LoadSnapshot => {
            let value: wire::LoadSnapshot = decode_typed_payload(frame)?;
            Response::LoadSnapshot(value.snapshot)
        }
        MessageKind::LoadEventWithoutBlob => {
            let value: wire::LoadEventWithoutBlob = decode_typed_payload(frame)?;
            Response::LoadEvent(Box::new(StreamEvent {
                kind: value.kind,
                position: value.position,
                session: value.session,
                reference: value.reference,
                minimum_reference: value.minimum_reference,
                event: Event {
                    payload: value.payload,
                    blob_tree: None,
                },
            }))
        }
        MessageKind::LoadEvent => {
            let value: wire::LoadEvent = decode_typed_payload(frame)?;
            Response::LoadEvent(Box::new(value.event))
        }
        MessageKind::StreamProgress => {
            let value: wire::StreamProgress = decode_typed_payload(frame)?;
            Response::StreamProgress {
                previous: value.previous,
                latest_known: value.latest_known,
                status: value.status,
            }
        }
        MessageKind::Error => {
            let value: wire::Error = decode_typed_payload(frame)?;
            Response::Error {
                kind: value.kind,
                message: value.message,
            }
        }
        _ => return Err(ProtocolError::UnexpectedMessageDirection(frame.kind)),
    })
}

/// Stable wire error categories.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum ErrorKind {
    /// A position or identity is malformed or unavailable.
    Invalid,
    /// Required retained state is no longer available.
    Stale,
    /// Preconditions or stable identities conflict.
    Conflict,
    /// The operation was definitively rejected.
    Rejected,
    /// The operation may have committed.
    Ambiguous,
    /// The service cannot currently complete the operation.
    Unavailable,
    /// Persisted or received data is corrupt.
    Corrupt,
}

/// Failure to encode or decode one bounded Sea protocol frame.
#[derive(Debug, Error)]
pub enum ProtocolError {
    /// Invalid ordinary or demand blob frame ceiling.
    #[error("invalid Sea frame limits")]
    InvalidLimits,
    /// A network message kind byte has no assigned meaning.
    #[error("unknown Sea message kind {0}")]
    UnknownMessageKind(u8),
    /// A snapshot participation byte has no assigned meaning.
    #[error("unknown snapshot participation policy {0}")]
    UnknownSnapshotParticipation(u8),
    /// A monitored-stream status byte has no assigned meaning.
    #[error("unknown monitored stream status {0}")]
    UnknownStreamStatus(u8),
    /// A known kind appeared on the wrong request/response side.
    #[error("Sea message {0:?} has the wrong request/response direction")]
    UnexpectedMessageDirection(MessageKind),
    /// A known message kind is invalid on the selected logical stream.
    #[error("Sea message {kind:?} is invalid on {role:?} stream")]
    WrongStream {
        /// Message kind received or requested.
        kind: MessageKind,
        /// Logical stream on which the message appeared.
        role: StreamRole,
    },
    /// A length-delimited envelope ended before its declared boundary.
    #[error("Sea network frame is incomplete")]
    IncompleteFrame,
    /// An encoded or received frame exceeds the configured limit.
    #[error("Sea protocol frame exceeds its configured limit")]
    FrameTooLarge,
    /// The typed payload is malformed or has trailing bytes.
    #[error("invalid Sea protocol payload: {0}")]
    InvalidPayload(postcard::Error),
    /// The canonical ordered node payload is invalid.
    #[error("invalid Sea node: {0}")]
    InvalidNode(#[from] sea_core::BlobTreeError),
    /// Batch order, extent or reported dependencies violated the publication contract.
    #[error("invalid node batch: {0}")]
    InvalidBatch(&'static str),
}

#[cfg(test)]
mod tests {
    use super::signals;
    use super::{
        ArchiveIntent, BlobTreeId, ErrorKind, Event, Limits, LoadingHint, MessageKind,
        NETWORK_LENGTH_BYTES, NetworkFrame, NetworkFrameDecoder, PROTOCOL_VERSION, ProtocolError,
        Request, Response, Snapshot, SnapshotParticipation, StreamEvent, StreamRole, StreamStatus,
        decode_request_frame, decode_response_network_frame, encode_network_frame,
        encode_request_frame, encode_response_frame,
    };

    #[test]
    fn both_opening_directions_reject_inconsistent_peer_limits() {
        for limits in [
            Limits::uniform(super::MIN_FRAME_BYTES - 1),
            Limits {
                max_frame_bytes: 512,
                max_blob_frame_bytes: 511,
            },
            #[cfg(target_pointer_width = "64")]
            Limits {
                max_frame_bytes: 512,
                max_blob_frame_bytes: u32::MAX as usize + 1,
            },
        ] {
            // Bypass the local encoder: neither peer can assume the sender validated its offer.
            let opening = NetworkFrame {
                kind: MessageKind::OpenContentStream,
                payload: postcard::to_allocvec(&(vec![1_u8; 32], limits)).unwrap(),
            };
            assert!(matches!(
                decode_request_frame(StreamRole::Content, &opening),
                Err(ProtocolError::InvalidLimits)
            ));
            let opened = NetworkFrame {
                kind: MessageKind::EventStreamOpened,
                payload: postcard::to_allocvec(&super::payload::EventStreamOpened {
                    limits,
                    session: 1,
                    document: vec![2],
                    authority: vec![1; 32],
                })
                .unwrap(),
            };
            assert!(matches!(
                decode_response_network_frame(StreamRole::Event, &opened),
                Err(ProtocolError::InvalidLimits)
            ));
        }
    }

    #[test]
    fn streamed_upload_validates_both_lengths_and_leaves_complete_frames_alone() {
        let mut wire = encode_request_frame(
            StreamRole::Content,
            &Request::PutBlob {
                payload: vec![42; 65536],
            },
            Limits::default(),
        )
        .unwrap();
        let mut decoder = NetworkFrameDecoder::new(Limits::default());
        for byte in &wire[..9] {
            decoder.push(&[*byte]);
            assert!(decoder.take_blob_upload(1024).unwrap().is_none());
        }
        decoder.push(&wire[9..100]);
        let upload = decoder.take_blob_upload(1024).unwrap().unwrap();
        assert_eq!(upload.frame_bytes, wire.len());
        assert_eq!(upload.length, 65536);
        assert_eq!(upload.prefix, vec![42; 92]);
        decoder.finish().unwrap();

        decoder.push(&wire);
        decoder.push(&wire[..10]);
        assert!(decoder.take_blob_upload(1024).unwrap().is_none());
        assert!(decoder.next_frame().unwrap().is_some());
        assert!(decoder.take_blob_upload(1024).unwrap().is_some());
        wire[super::MIN_FRAME_BYTES] ^= 1;
        decoder.push(&wire[..10]);
        assert!(matches!(
            decoder.take_blob_upload(1024),
            Err(ProtocolError::IncompleteFrame)
        ));
    }

    #[test]
    fn only_demand_blob_frames_can_exceed_the_ordinary_ceiling() {
        let limits = Limits {
            max_frame_bytes: 64,
            max_blob_frame_bytes: 256,
        };
        let role = StreamRole::Content;
        let response = |id| Response::BlobTree {
            id,
            payload: vec![1; 128],
        };
        let blob = response(BlobTreeId::from([0; 32]));
        let node = response(BlobTreeId::from([0x80; 32]));
        assert!(encode_response_frame(StreamRole::Event, &blob, limits).is_err());
        assert!(encode_response_frame(role, &node, limits).is_err());
        let frame = encode_response_frame(role, &blob, limits).unwrap();
        let mut decoder = NetworkFrameDecoder::new(limits);
        decoder.push(&frame[..super::MIN_FRAME_BYTES]);
        assert_eq!(decoder.next_read_size().unwrap(), 1);
        decoder.push(&frame[super::MIN_FRAME_BYTES..]);
        let item = decoder.next_frame().unwrap().unwrap();
        assert_eq!(decode_response_network_frame(role, &item).unwrap(), blob);
        let oversized_node = encode_response_frame(role, &node, Limits::default()).unwrap();
        decoder.push(&oversized_node[..=super::MIN_FRAME_BYTES]);
        assert!(matches!(
            decoder.next_frame(),
            Err(ProtocolError::FrameTooLarge)
        ));
        let upload = Request::PutBlob {
            payload: vec![2; 128],
        };
        assert!(encode_request_frame(role, &upload, limits).is_ok());
        assert!(encode_request_frame(role, &upload, limits.ordinary()).is_err());
        assert!(
            encode_request_frame(
                role,
                &Request::PutBlob {
                    payload: vec![0; 230]
                },
                limits
            )
            .is_err()
        );
    }

    #[test]
    fn demand_prefix_fits_exactly_across_count_boundaries() {
        let role = StreamRole::Content;
        let roots: Vec<_> = (0..130).map(|i| BlobTreeId::from([i; 32])).collect();
        let hint = sea_core::BlobTreeHint {
            blob_child_prefix: 1,
            max_extra_items: u32::MAX,
        };
        for count in [1, 127, 128, 129, 130] {
            let expected = Request::GetBlobTrees {
                roots: roots[..count].to_vec(),
                hint: LoadingHint::default(),
            };
            let exact = encode_request_frame(role, &expected, Limits::default())
                .unwrap()
                .len();
            let fit = |max_frame_bytes| {
                Request::demand_request(roots.clone(), hint, Limits::uniform(max_frame_bytes))
            };
            assert_eq!(fit(exact).unwrap(), expected);
            if count == 1 {
                assert!(matches!(fit(exact - 1), Err(ProtocolError::FrameTooLarge)));
            } else {
                assert!(
                    matches!(fit(exact - 1).unwrap(), Request::GetBlobTrees { roots, .. } if roots.len() == count - 1)
                );
            }
        }
        assert_eq!(
            Request::demand_request(roots.clone(), hint, Limits::default()).unwrap(),
            Request::GetBlobTrees {
                roots,
                hint: LoadingHint::encode(hint).unwrap()
            }
        );
    }

    #[test]
    fn blob_upload_must_fit_a_demand_response_on_both_peers() {
        let role = StreamRole::Content;
        for len in [0, 127, 128, 16383, 16384] {
            let payload = vec![3; len];
            let response = Response::BlobTree {
                id: BlobTreeId::from([0; 32]),
                payload: payload.clone(),
            };
            let max_frame_bytes = encode_response_frame(role, &response, Limits::default())
                .unwrap()
                .len();
            let request = Request::PutBlob { payload };
            let frame =
                encode_request_frame(role, &request, Limits::uniform(max_frame_bytes)).unwrap();
            let smaller = Limits::uniform(max_frame_bytes - 1);
            assert!(frame.len() <= smaller.max_frame_bytes);
            assert!(matches!(
                encode_request_frame(role, &request, smaller),
                Err(ProtocolError::FrameTooLarge)
            ));
            let mut decoder = NetworkFrameDecoder::new(smaller);
            decoder.push(&frame[..super::MIN_FRAME_BYTES]);
            assert!(matches!(
                decoder.next_frame(),
                Err(ProtocolError::FrameTooLarge)
            ));
        }
    }

    #[test]
    fn streamed_prefix_matches_buffered_frames_and_complete_limits() {
        let limits = Limits::default();
        let maximum = limits.max_frame_bytes - 41;
        for role in [StreamRole::Event, StreamRole::Content] {
            for id in [BlobTreeId::from([0x25; 32]), BlobTreeId::from([0xf1; 32])] {
                for length in [0, 1, 127, 128, 16_383, 16_384, 1024 * 1024, maximum] {
                    let payload = vec![0x93; length];
                    let prefix =
                        super::encode_blob_tree_prefix(role, id, length as u64, limits).unwrap();
                    let expected = encode_response_frame(
                        role,
                        &Response::BlobTree {
                            id,
                            payload: payload.clone(),
                        },
                        limits,
                    )
                    .unwrap();
                    let mut actual = prefix.as_bytes().to_vec();
                    actual.extend_from_slice(&payload);
                    assert_eq!(prefix.encoded_len(), expected.len());
                    assert_eq!(actual, expected);
                    assert_eq!(
                        super::load_payload_bytes(length as u64),
                        super::load_response_bytes(&Response::BlobTree { id, payload })
                    );
                    let exact = Limits::uniform(actual.len());
                    assert!(super::encode_blob_tree_prefix(role, id, length as u64, exact).is_ok());
                    assert!(matches!(
                        super::encode_blob_tree_prefix(
                            role,
                            id,
                            length as u64,
                            Limits::uniform(exact.max_frame_bytes - 1)
                        ),
                        Err(ProtocolError::FrameTooLarge)
                    ));
                }
            }
            for length in [maximum as u64 + 1, u64::from(u32::MAX), u64::MAX] {
                assert!(matches!(
                    super::encode_blob_tree_prefix(role, BlobTreeId::from([0; 32]), length, limits),
                    Err(ProtocolError::FrameTooLarge)
                ));
            }
        }
        assert!(matches!(
            super::encode_blob_tree_prefix(
                StreamRole::Author,
                BlobTreeId::from([0; 32]),
                0,
                limits
            ),
            Err(ProtocolError::WrongStream { .. })
        ));
    }

    #[test]
    fn batch_frames_reject_bad_extents_and_bound_typed_misses() {
        use sea_core::{BlobId, BlobTreeId, BlobTreeNode, node_batch::UploadOutcome};
        let role = StreamRole::Content;
        assert!(matches!(
            encode_request_frame(role, &Request::PutNodes(Vec::new()), Limits::uniform(6)),
            Err(ProtocolError::FrameTooLarge)
        ));
        let id = BlobTreeId::from(BlobId::for_bytes(b"absent"));
        let node = BlobTreeNode::new(vec![id]);
        let request = Request::PutNodes(vec![node.clone(), node]);
        let exact = Limits::uniform(79);
        let encoded = encode_request_frame(role, &request, exact).unwrap();
        assert_eq!(encoded.len(), 79);
        assert!(encode_request_frame(role, &request, Limits::uniform(78)).is_err());
        let frame = decode_one_network_frame(&encoded);
        assert_eq!(decode_request_frame(role, &frame).unwrap(), request);
        for end in 0..frame.payload.len() {
            let partial = NetworkFrame {
                kind: frame.kind,
                payload: frame.payload[..end].to_vec(),
            };
            assert!(decode_request_frame(role, &partial).is_err());
        }
        for payload in [vec![1, 1], vec![0, 0, 0], vec![0, 1, 255, 255, 255, 255]] {
            assert!(
                decode_request_frame(
                    role,
                    &NetworkFrame {
                        kind: frame.kind,
                        payload
                    }
                )
                .is_err()
            );
        }
        let more = (0..7)
            .map(|n| BlobTreeId::from(BlobId::for_bytes(&[n])))
            .collect();
        let result = Response::NodesUploaded(UploadOutcome::Missing(id, more));
        let frame = encode_response_frame(role, &result, Limits::uniform(37)).unwrap();
        assert_eq!(
            decode_response_network_frame(role, &decode_one_network_frame(&frame)).unwrap(),
            Response::NodesUploaded(UploadOutcome::Missing(id, vec![]))
        );
        assert!(encode_response_frame(role, &result, Limits::uniform(36)).is_err());
        let frame = encode_response_frame(role, &result, Limits::default()).unwrap();
        assert_eq!(
            decode_response_network_frame(role, &decode_one_network_frame(&frame)).unwrap(),
            result
        );
        for count in [2, 9] {
            let payload = BlobTreeNode::new(vec![id; count]).as_bytes().to_vec();
            assert!(
                decode_response_network_frame(
                    role,
                    &NetworkFrame {
                        kind: MessageKind::NodesUploaded,
                        payload
                    }
                )
                .is_err()
            );
        }
    }

    #[test]
    fn every_message_kind_has_one_explicit_byte() {
        use MessageKind as Kind;
        // Pin the v19 assignments independently of the generated decoder.
        let assignments = [
            (3, Kind::Submit),
            (5, Kind::Read),
            (6, Kind::PutBlob),
            (8, Kind::PutNode),
            (10, Kind::GetSnapshot),
            (11, Kind::LatestSnapshot),
            (16, Kind::Close),
            (17, Kind::OpenEventStream),
            (18, Kind::OpenAuthorStream),
            (19, Kind::OpenSnapshotStream),
            (20, Kind::PublishSnapshot),
            (21, Kind::OpenContentStream),
            (22, Kind::AnnounceMembership),
            (23, Kind::OpenSignalStream),
            (24, Kind::SendSignal),
            (25, Kind::SubmitWithoutBlob),
            (26, Kind::GetBlobTrees),
            (27, Kind::LoadCredit),
            (28, Kind::CancelLoadContent),
            (29, Kind::CancelLoadEvents),
            (30, Kind::PutNodes),
            (31, Kind::ReportProgress),
            (128, Kind::Acknowledged),
            (129, Kind::EventCommitted),
            (131, Kind::ContentStored),
            (135, Kind::Snapshot),
            (136, Kind::LoadSnapshot),
            (137, Kind::LoadEvent),
            (138, Kind::StreamProgress),
            (139, Kind::EventStreamOpened),
            (140, Kind::SnapshotCoordination),
            (141, Kind::ResponseComplete),
            (142, Kind::SignalEvent),
            (143, Kind::LoadEventWithoutBlob),
            (144, Kind::BlobTree),
            (145, Kind::LoadContentComplete),
            (146, Kind::LoadContentError),
            (147, Kind::NodesUploaded),
            (255, Kind::Error),
        ];
        assert_eq!(Kind::ALL, assignments.map(|(_, kind)| kind));
        for byte in 0_u8..=u8::MAX {
            let decoded = MessageKind::try_from(byte);
            if let Some(&(_, kind)) = assignments.iter().find(|(value, _)| *value == byte) {
                assert_eq!(u8::from(kind), byte);
                assert_eq!(decoded.expect("assigned message kind"), kind);
            } else {
                assert!(matches!(
                    decoded,
                    Err(ProtocolError::UnknownMessageKind(value)) if value == byte
                ));
            }
        }
    }

    #[test]
    fn retired_single_item_lookup_kinds_remain_unassigned() {
        for byte in [7, 9, 132, 134] {
            assert!(matches!(
                MessageKind::try_from(byte),
                Err(ProtocolError::UnknownMessageKind(value)) if value == byte
            ));
        }
    }

    #[test]
    fn snapshot_participation_rejects_unknown_values() {
        assert!(matches!(
            SnapshotParticipation::try_from(0),
            Err(ProtocolError::UnknownSnapshotParticipation(0))
        ));
        assert!(matches!(
            SnapshotParticipation::try_from(4),
            Err(ProtocolError::UnknownSnapshotParticipation(4))
        ));
    }

    #[test]
    fn decoder_read_sizes_stop_at_one_frame_and_validate_before_allocation() {
        use super::MIN_FRAME_BYTES;
        let limits = Limits::uniform(64);
        for payload in [Vec::new(), b"payload".to_vec()] {
            let frame = NetworkFrame {
                kind: MessageKind::BlobTree,
                payload,
            };
            let encoded = encode_network_frame(&frame, limits).unwrap();
            assert_eq!(frame.encoded_len().unwrap(), encoded.len());
            for split in 0..=encoded.len() {
                let mut decoder = NetworkFrameDecoder::new(limits);
                decoder.push(&encoded[..split]);
                let expected = if split < MIN_FRAME_BYTES {
                    MIN_FRAME_BYTES - split
                } else {
                    encoded.len() - split
                };
                assert_eq!(decoder.next_read_size().unwrap(), expected);
                decoder.push(&encoded[split..]);
                decoder.push(&encoded);
                assert_eq!(decoder.next_read_size().unwrap(), 0);
                assert_eq!(decoder.next_frame().unwrap(), Some(frame.clone()));
                assert_eq!(decoder.next_read_size().unwrap(), 0);
                assert_eq!(decoder.next_frame().unwrap(), Some(frame.clone()));
                assert_eq!(decoder.next_read_size().unwrap(), MIN_FRAME_BYTES);
            }
        }
        for length in [0, u32::MAX] {
            let mut decoder = NetworkFrameDecoder::new(limits);
            decoder.push(&length.to_be_bytes());
            assert!(decoder.next_read_size().is_err());
        }
        let mut decoder = NetworkFrameDecoder::new(limits);
        decoder.push(&1_u32.to_be_bytes());
        decoder.push(&[12]);
        assert!(matches!(
            decoder.next_read_size(),
            Err(ProtocolError::UnknownMessageKind(12))
        ));
    }

    #[test]
    fn network_frames_handle_fragmentation_and_coalescing() {
        let limits = Limits::uniform(64);
        let first = NetworkFrame {
            kind: MessageKind::Submit,

            payload: b"first".to_vec(),
        };
        let second = NetworkFrame {
            kind: MessageKind::Acknowledged,

            payload: Vec::new(),
        };
        let mut bytes = encode_network_frame(&first, limits).expect("first frame");
        bytes.extend(encode_network_frame(&second, limits).expect("second frame"));
        let mut decoder = NetworkFrameDecoder::new(limits);
        decoder.push(&bytes[..2]);
        assert_eq!(decoder.next_frame().expect("partial length"), None);
        decoder.push(&bytes[2..7]);
        assert_eq!(decoder.next_frame().expect("partial frame"), None);
        decoder.push(&bytes[7..]);
        assert_eq!(decoder.next_frame().expect("first decoded"), Some(first));
        assert_eq!(decoder.next_frame().expect("second decoded"), Some(second));
        decoder.finish().expect("clean boundary");
    }

    #[test]
    fn network_frames_reject_limits_and_wrong_streams() {
        let oversized = NetworkFrame {
            kind: MessageKind::BlobTree,

            payload: vec![0; 16],
        };
        assert!(matches!(
            encode_network_frame(&oversized, Limits::uniform(16)),
            Err(ProtocolError::FrameTooLarge)
        ));
        assert!(matches!(
            MessageKind::Submit.validate_on(StreamRole::Content),
            Err(ProtocolError::WrongStream { .. })
        ));
        assert!(MessageKind::Submit.validate_on(StreamRole::Author).is_ok());
    }

    #[test]
    fn network_decoder_rejects_declared_limit_before_payload_arrives() {
        let mut decoder = NetworkFrameDecoder::new(Limits::uniform(32));
        decoder.push(&u32::MAX.to_be_bytes());
        assert!(matches!(
            decoder.next_frame(),
            Err(ProtocolError::FrameTooLarge)
        ));

        let mut truncated = NetworkFrameDecoder::new(Limits::default());
        truncated.push(&9_u32.to_be_bytes());
        truncated.push(&[u8::from(MessageKind::Submit)]);
        assert!(matches!(
            truncated.finish(),
            Err(ProtocolError::IncompleteFrame)
        ));
    }

    #[test]
    fn network_decoder_rejects_unknown_kinds() {
        let mut unknown_kind = NetworkFrameDecoder::new(Limits::default());
        unknown_kind.push(&1_u32.to_be_bytes());
        unknown_kind.push(&[12]);
        assert!(matches!(
            unknown_kind.next_frame(),
            Err(ProtocolError::UnknownMessageKind(12))
        ));
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn every_request_payload_round_trips_without_outer_enum_encoding() {
        let event = Event {
            payload: b"payload".to_vec(),
            blob_tree: Some(BlobTreeId::from([3; 32])),
        };
        let node = sea_core::BlobTreeNode::new(vec![sea_core::BlobTreeId::from(
            sea_core::BlobId::for_bytes(b"leaf"),
        )]);
        let mut cases = vec![
            (
                StreamRole::Signal,
                Request::OpenSignalStream(signals::OpenSignals {
                    version: PROTOCOL_VERSION,
                    document: vec![1],
                    member: signals::Member {
                        id: vec![2],
                        metadata: vec![3],
                    },
                    datagrams: true,
                }),
            ),
            (
                StreamRole::Signal,
                Request::SendSignal(signals::Submission {
                    target: Some(vec![2]),
                    payload: vec![4],
                    best_effort: true,
                }),
            ),
            (StreamRole::Signal, Request::Close),
            (
                StreamRole::Event,
                Request::OpenEventStream {
                    version: PROTOCOL_VERSION,
                    archive: b"archive".to_vec(),
                    intent: ArchiveIntent::Open,
                    resume_after: Some(1),
                    hint: LoadingHint::default(),
                },
            ),
            (
                StreamRole::Event,
                Request::LoadCredit {
                    content: false,
                    bytes: super::LOAD_EVENT_WINDOW_BYTES,
                },
            ),
            (
                StreamRole::Event,
                Request::LoadCredit {
                    content: true,
                    bytes: super::LOAD_CONTENT_WINDOW_BYTES,
                },
            ),
            (StreamRole::Event, Request::CancelLoadContent),
            (StreamRole::Event, Request::CancelLoadEvents),
            (
                StreamRole::Author,
                Request::OpenAuthorStream {
                    authority: vec![7; 32],
                },
            ),
            (
                StreamRole::Content,
                Request::OpenContentStream {
                    authority: vec![7; 32],
                    limits: Limits::default(),
                },
            ),
            (
                StreamRole::Snapshot,
                Request::PublishSnapshot {
                    fence: Some(3),
                    expected_parent: None,
                    at_event: 2,
                    root: BlobTreeId::from([0x89; 32]),
                },
            ),
            (
                StreamRole::Author,
                Request::AnnounceMembership {
                    metadata: b"public member".to_vec(),
                },
            ),
            (
                StreamRole::Author,
                Request::ReportProgress {
                    reference: u64::MAX,
                },
            ),
            (
                StreamRole::Author,
                Request::Submit {
                    reference: Some(1),
                    event,
                },
            ),
            (
                StreamRole::Content,
                Request::Read {
                    after: Some(1),
                    stop_after: Some(2),
                },
            ),
            (
                StreamRole::Content,
                Request::PutBlob {
                    payload: b"blob".to_vec(),
                },
            ),
            (StreamRole::Content, Request::PutNode { node }),
            (
                StreamRole::Content,
                Request::GetBlobTrees {
                    roots: vec![BlobTreeId::from([5; 32]), BlobTreeId::from([0x86; 32])],
                    hint: LoadingHint::encode(sea_core::session::BlobTreeHint {
                        blob_child_prefix: u32::MAX,
                        max_extra_items: 17,
                    })
                    .unwrap(),
                },
            ),
            (StreamRole::Content, Request::GetSnapshot { id: 7 }),
            (StreamRole::Snapshot, Request::LatestSnapshot),
            (StreamRole::Author, Request::Close),
        ];
        for participation in [
            SnapshotParticipation::ReadOnly,
            SnapshotParticipation::SeaSelected,
            SnapshotParticipation::ClientSelected,
        ] {
            cases.push((
                StreamRole::Snapshot,
                Request::OpenSnapshotStream {
                    authority: vec![7; 32],
                    participation,
                },
            ));
        }
        for (role, request) in cases {
            // Close and LatestSnapshot are valid outside their owning stream.
            assert_eq!(request.kind().request_role(), Some(request.stream_role()));
            assert!(request.kind().is_valid_on(request.stream_role()));
            let encoded = encode_request_frame(role, &request, Limits::default())
                .unwrap_or_else(|error| panic!("encoding {request:?}: {error}"));
            assert_eq!(encoded[NETWORK_LENGTH_BYTES], u8::from(request.kind()));
            let frame = decode_one_network_frame(&encoded);

            assert_eq!(
                decode_request_frame(role, &frame)
                    .unwrap_or_else(|error| panic!("decoding {request:?}: {error}")),
                request
            );
        }
    }

    #[test]
    fn event_sizes_cover_varint_boundaries_and_blob_presence() {
        let limits = Limits::default();
        for (payload_length, length_bytes) in [(0, 1), (127, 1), (128, 2), (16383, 2), (16384, 3)] {
            for (position, position_bytes) in [(127, 1), (128, 2), (16383, 2), (16384, 3)] {
                for blob_tree in [None, Some(BlobTreeId::from([0x81; 32]))] {
                    let blob_bytes = if blob_tree.is_some() { 33 } else { 0 };
                    let event = Event {
                        payload: vec![42; payload_length],
                        blob_tree,
                    };
                    let request = Request::Submit {
                        reference: Some(position),
                        event: event.clone(),
                    };
                    let encoded =
                        encode_request_frame(StreamRole::Author, &request, limits).unwrap();
                    assert_eq!(
                        encoded.len(),
                        5 + 1 + position_bytes + length_bytes + payload_length + blob_bytes
                    );
                    assert_eq!(
                        decode_request_frame(
                            StreamRole::Author,
                            &decode_one_network_frame(&encoded)
                        )
                        .unwrap(),
                        request
                    );
                    for (session, session_bytes) in [
                        (1, 1),
                        (127, 1),
                        (128, 2),
                        (16383, 2),
                        (16384, 3),
                        (u64::MAX, 10),
                    ] {
                        let response = Response::LoadEvent(Box::new(StreamEvent {
                            kind: super::SessionEventKind::Application,
                            position,
                            session,
                            reference: Some(position),
                            minimum_reference: Some(position),
                            event: event.clone(),
                        }));
                        let encoded =
                            encode_response_frame(StreamRole::Event, &response, limits).unwrap();
                        assert_eq!(
                            encoded.len(),
                            5 + 1
                                + position_bytes
                                + session_bytes
                                + 2 * (1 + position_bytes)
                                + length_bytes
                                + payload_length
                                + blob_bytes
                        );
                        assert_eq!(
                            decode_response_network_frame(
                                StreamRole::Event,
                                &decode_one_network_frame(&encoded)
                            )
                            .unwrap(),
                            response
                        );
                    }
                }
            }
        }
        assert_eq!(
            encode_response_frame(
                StreamRole::Author,
                &Response::EventCommitted { position: 1 },
                limits
            )
            .unwrap()
            .len(),
            6
        );
        assert_eq!(
            encode_response_frame(StreamRole::Author, &Response::Acknowledged, limits)
                .unwrap()
                .len(),
            5
        );
        assert_eq!(
            encode_request_frame(StreamRole::Author, &Request::Close, limits)
                .unwrap()
                .len(),
            5
        );
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn every_response_payload_round_trips_without_outer_enum_encoding() {
        let snapshot = Snapshot {
            at_event: 2,
            root: BlobTreeId::from([0x82; 32]),
        };
        let stream_event = StreamEvent {
            kind: super::SessionEventKind::Application,
            position: 2,

            session: 1,

            reference: Some(1),
            minimum_reference: Some(1),
            event: Event {
                payload: b"event".to_vec(),
                blob_tree: None,
            },
        };
        let cases = vec![
            (
                StreamRole::Signal,
                Response::SignalEvent(signals::Event::Members(vec![signals::Member {
                    id: vec![1],
                    metadata: vec![2],
                }])),
            ),
            (
                StreamRole::Signal,
                Response::SignalEvent(signals::Event::Joined(signals::Member {
                    id: vec![1],
                    metadata: vec![2],
                })),
            ),
            (
                StreamRole::Signal,
                Response::SignalEvent(signals::Event::Left(vec![1])),
            ),
            (
                StreamRole::Signal,
                Response::SignalEvent(signals::Event::Message {
                    sender: vec![1],
                    submission: signals::Submission {
                        target: None,
                        payload: vec![3],
                        best_effort: false,
                    },
                }),
            ),
            (StreamRole::Author, Response::Acknowledged),
            (StreamRole::Content, Response::ResponseComplete),
            (
                StreamRole::Event,
                Response::EventStreamOpened {
                    limits: Limits::default(),
                    session: 1,
                    document: vec![8; 8],
                    authority: vec![7; 32],
                },
            ),
            (
                StreamRole::Snapshot,
                Response::SnapshotCoordination {
                    latest: Some(snapshot.at_event),
                    fence: Some(3),
                },
            ),
            (StreamRole::Author, Response::EventCommitted { position: 2 }),
            (
                StreamRole::Content,
                Response::ContentStored {
                    id: BlobTreeId::from([3; 32]),
                },
            ),
            (
                StreamRole::Content,
                Response::BlobTree {
                    id: BlobTreeId::from([3; 32]),
                    payload: b"blob".to_vec(),
                },
            ),
            (
                StreamRole::Event,
                Response::BlobTree {
                    id: BlobTreeId::from([0x84; 32]),
                    payload: vec![0],
                },
            ),
            (StreamRole::Event, Response::LoadContentComplete),
            (
                StreamRole::Event,
                Response::LoadContentError {
                    kind: ErrorKind::Unavailable,
                    message: "content unavailable".to_owned(),
                },
            ),
            (
                StreamRole::Content,
                Response::ContentStored {
                    id: BlobTreeId::from([0x84; 32]),
                },
            ),
            (
                StreamRole::Snapshot,
                Response::Snapshot(Some(snapshot.clone())),
            ),
            (StreamRole::Event, Response::LoadSnapshot(snapshot)),
            (
                StreamRole::Event,
                Response::LoadEvent(Box::new(stream_event)),
            ),
            (
                StreamRole::Event,
                Response::StreamProgress {
                    previous: Some(1),
                    latest_known: Some(2),
                    status: StreamStatus::StreamingBacklog,
                },
            ),
            (
                StreamRole::Author,
                Response::Error {
                    kind: ErrorKind::Rejected,
                    message: "rejected".to_owned(),
                },
            ),
        ];
        for (role, response) in cases {
            let encoded = encode_response_frame(role, &response, Limits::default())
                .expect("response encoding");
            assert_eq!(encoded[NETWORK_LENGTH_BYTES], u8::from(response.kind()));
            let frame = decode_one_network_frame(&encoded);
            assert_eq!(
                decode_response_network_frame(role, &frame).expect("response decoding"),
                response
            );
        }
    }

    #[test]
    fn typed_payloads_reject_wrong_direction_and_malformed_bytes() {
        let response = Response::Acknowledged;
        let encoded = encode_response_frame(StreamRole::Author, &response, Limits::default())
            .expect("response encoding");
        let frame = decode_one_network_frame(&encoded);
        assert!(matches!(
            decode_request_frame(StreamRole::Author, &frame),
            Err(ProtocolError::UnexpectedMessageDirection(
                MessageKind::Acknowledged
            ))
        ));

        let wrong_stream = NetworkFrame {
            kind: MessageKind::Submit,

            payload: Vec::new(),
        };
        assert!(matches!(
            decode_request_frame(StreamRole::Content, &wrong_stream),
            Err(ProtocolError::WrongStream { .. })
        ));

        let malformed = NetworkFrame {
            kind: MessageKind::Submit,

            payload: vec![0xff],
        };
        assert!(matches!(
            decode_request_frame(StreamRole::Author, &malformed),
            Err(ProtocolError::InvalidPayload(_))
        ));
    }

    #[test]
    fn typed_payloads_reject_trailing_bytes_in_both_directions() {
        for request in [
            Request::Close,
            Request::ReportProgress { reference: 0 },
            Request::Submit {
                reference: None,
                event: Event {
                    payload: vec![1, 2],
                    blob_tree: None,
                },
            },
        ] {
            let encoded =
                encode_request_frame(StreamRole::Author, &request, Limits::default()).unwrap();
            let mut frame = decode_one_network_frame(&encoded);
            frame.payload.push(0);
            assert!(matches!(
                decode_request_frame(StreamRole::Author, &frame),
                Err(ProtocolError::InvalidPayload(_))
            ));
        }
        for response in [
            Response::Acknowledged,
            Response::EventCommitted { position: 1 },
        ] {
            let encoded =
                encode_response_frame(StreamRole::Author, &response, Limits::default()).unwrap();
            let mut frame = decode_one_network_frame(&encoded);
            frame.payload.push(0);
            assert!(matches!(
                decode_response_network_frame(StreamRole::Author, &frame),
                Err(ProtocolError::InvalidPayload(_))
            ));
        }
    }

    #[test]
    fn node_publication_requires_room_for_the_complete_demand_frame() {
        let leaf = sea_core::BlobTreeId::from(sea_core::BlobId::for_bytes(b"leaf"));
        let limits = Limits::default();
        for count in [131_070, 131_071] {
            let node = sea_core::BlobTreeNode::new(vec![leaf; count]);
            let payload = node.as_bytes().to_vec();
            let id = BlobTreeId::from(*node.id().as_bytes());
            let demand = encode_response_frame(
                StreamRole::Content,
                &Response::BlobTree { id, payload },
                limits,
            );
            let publish =
                encode_request_frame(StreamRole::Content, &Request::PutNode { node }, limits);
            if count == 131_070 {
                demand.unwrap();
                publish.unwrap();
            } else {
                assert!(matches!(demand, Err(ProtocolError::FrameTooLarge)));
                assert!(matches!(publish, Err(ProtocolError::FrameTooLarge)));
            }
        }
    }

    #[test]
    fn node_publication_uses_the_bounded_canonical_codec() {
        let leaf = sea_core::BlobTreeId::from(sea_core::BlobId::for_bytes(b"leaf"));
        let node = sea_core::BlobTreeNode::new(vec![leaf, leaf]);
        let bytes = node.encode();
        let request = Request::PutNode { node };
        let role = StreamRole::Content;
        let encoded = encode_request_frame(role, &request, Limits::default()).unwrap();
        let mut frame = decode_one_network_frame(&encoded);
        assert_eq!(frame.payload, bytes);
        assert!(matches!(
            encode_request_frame(role, &request, Limits::uniform(encoded.len() - 1)),
            Err(ProtocolError::FrameTooLarge)
        ));
        for malformed in [vec![0xff; 4], vec![0; 5]] {
            frame.payload = malformed;
            assert!(matches!(
                decode_request_frame(role, &frame),
                Err(ProtocolError::InvalidNode(_))
            ));
        }
    }

    /// Exercises the same hint in both demand and opening requests.
    fn requests_with_hint(hint: LoadingHint) -> [Request; 2] {
        [
            Request::GetBlobTrees {
                roots: Vec::new(),
                hint: hint.clone(),
            },
            Request::OpenEventStream {
                version: PROTOCOL_VERSION,
                archive: vec![1],
                intent: ArchiveIntent::Open,
                resume_after: None,
                hint,
            },
        ]
    }

    #[test]
    fn loading_hint_versions_round_trip_and_unknown_payloads_are_preserved() {
        for blob_child_prefix in [0, 1, 2, u32::MAX] {
            for max_extra_items in [0, 1, 128, u32::MAX] {
                let hint = LoadingHint::encode(sea_core::session::BlobTreeHint {
                    blob_child_prefix,
                    max_extra_items,
                })
                .unwrap();
                assert_eq!(hint.version, 2);
                let decoded = hint.decode().unwrap();
                assert_eq!(decoded.blob_child_prefix, blob_child_prefix);
                assert_eq!(decoded.max_extra_items, max_extra_items);
            }
        }
        for hint in [
            LoadingHint::default(),
            LoadingHint {
                version: 1,
                payload: vec![1, 0x80, 0x20],
            },
            LoadingHint {
                version: u16::MAX,
                payload: vec![0xff, 0x80, 0],
            },
        ] {
            let decoded = hint.decode().unwrap();
            assert_eq!(decoded.blob_child_prefix, 0);
            assert_eq!(decoded.max_extra_items, 0);
            for request in requests_with_hint(hint) {
                let role = request.stream_role();
                let encoded = encode_request_frame(role, &request, Limits::default()).unwrap();
                assert_eq!(
                    decode_request_frame(role, &decode_one_network_frame(&encoded)).unwrap(),
                    request
                );
            }
        }
    }

    #[test]
    fn known_loading_hint_payloads_reject_malformed_and_trailing_bytes() {
        for payload in [vec![], vec![0xff; 6], vec![1, 0x80], vec![0, 0, 0]] {
            let hint = LoadingHint {
                version: 2,
                payload,
            };
            assert!(matches!(
                hint.decode(),
                Err(ProtocolError::InvalidPayload(_))
            ));
            for request in requests_with_hint(hint.clone()) {
                let role = request.stream_role();
                assert!(matches!(
                    encode_request_frame(role, &request, Limits::default()),
                    Err(ProtocolError::InvalidPayload(_))
                ));
            }
            let frames = [
                (
                    StreamRole::Content,
                    NetworkFrame {
                        kind: MessageKind::GetBlobTrees,
                        payload: postcard::to_allocvec(&super::payload::GetBlobTrees {
                            roots: Vec::new(),
                            hint: hint.clone(),
                        })
                        .unwrap(),
                    },
                ),
                (
                    StreamRole::Event,
                    NetworkFrame {
                        kind: MessageKind::OpenEventStream,
                        payload: postcard::to_allocvec(&super::payload::OpenEventStream {
                            version: PROTOCOL_VERSION,
                            archive: vec![1],
                            intent: ArchiveIntent::Open,
                            resume_after: None,
                            hint,
                        })
                        .unwrap(),
                    },
                ),
            ];
            for (role, frame) in frames {
                assert!(matches!(
                    decode_request_frame(role, &frame),
                    Err(ProtocolError::InvalidPayload(_))
                ));
            }
        }
    }

    #[test]
    fn prefetch_kinds_have_explicit_payloads_and_stream_roles() {
        for (kind, allowed) in [
            (MessageKind::GetBlobTrees, vec![StreamRole::Content]),
            (MessageKind::LoadCredit, vec![StreamRole::Event]),
            (MessageKind::CancelLoadContent, vec![StreamRole::Event]),
            (MessageKind::CancelLoadEvents, vec![StreamRole::Event]),
            (
                MessageKind::BlobTree,
                vec![StreamRole::Event, StreamRole::Content],
            ),
            (MessageKind::LoadContentComplete, vec![StreamRole::Event]),
            (MessageKind::LoadContentError, vec![StreamRole::Event]),
        ] {
            for role in [
                StreamRole::Signal,
                StreamRole::Event,
                StreamRole::Author,
                StreamRole::Snapshot,
                StreamRole::Content,
            ] {
                assert_eq!(kind.is_valid_on(role), allowed.contains(&role));
            }
        }
        let request = Request::LoadCredit {
            content: true,
            bytes: 1,
        };
        assert_eq!(request.kind().request_role(), Some(request.stream_role()));
        let encoded = encode_request_frame(StreamRole::Event, &request, Limits::default()).unwrap();
        assert_eq!(decode_one_network_frame(&encoded).payload, vec![1, 1]);
        let encoded = encode_response_frame(
            StreamRole::Event,
            &Response::LoadContentComplete,
            Limits::default(),
        )
        .unwrap();
        assert!(decode_one_network_frame(&encoded).payload.is_empty());
        for request in [Request::CancelLoadContent, Request::CancelLoadEvents] {
            let encoded =
                encode_request_frame(StreamRole::Event, &request, Limits::default()).unwrap();
            assert!(decode_one_network_frame(&encoded).payload.is_empty());
            assert_eq!(request.kind().request_role(), Some(StreamRole::Event));
            assert_eq!(request.stream_role(), StreamRole::Event);
        }
        let hint = LoadingHint::default();
        let roots = vec![BlobTreeId::from([3; 32])];
        let encoded = encode_request_frame(
            StreamRole::Content,
            &Request::GetBlobTrees {
                roots: roots.clone(),
                hint: hint.clone(),
            },
            Limits::default(),
        )
        .unwrap();
        assert_eq!(
            decode_one_network_frame(&encoded).payload,
            postcard::to_allocvec(&super::payload::GetBlobTrees { roots, hint }).unwrap()
        );
        let id = BlobTreeId::from([3; 32]);
        let payload = vec![1, 2];
        let encoded = encode_response_frame(
            StreamRole::Content,
            &Response::BlobTree {
                id,
                payload: payload.clone(),
            },
            Limits::default(),
        )
        .unwrap();
        assert_eq!(
            decode_one_network_frame(&encoded).payload,
            postcard::to_allocvec(&super::payload::BlobTree { id, payload }).unwrap()
        );
        let kind = ErrorKind::Unavailable;
        let message = "content unavailable".to_owned();
        let encoded = encode_response_frame(
            StreamRole::Event,
            &Response::LoadContentError {
                kind,
                message: message.clone(),
            },
            Limits::default(),
        )
        .unwrap();
        assert_eq!(
            decode_one_network_frame(&encoded).payload,
            postcard::to_allocvec(&super::payload::Error { kind, message }).unwrap()
        );
    }

    #[test]
    fn event_open_requires_the_loading_hint_field() {
        assert_eq!(PROTOCOL_VERSION, 19);
        let frame = NetworkFrame {
            kind: MessageKind::OpenEventStream,
            payload: postcard::to_allocvec(&(12_u16, vec![1_u8], ArchiveIntent::Open, None::<u64>))
                .unwrap(),
        };
        assert!(matches!(
            decode_request_frame(StreamRole::Event, &frame),
            Err(ProtocolError::InvalidPayload(_))
        ));
    }

    #[test]
    fn load_credit_bytes_are_bounded_by_the_selected_window() {
        for (content, maximum) in [
            (false, super::LOAD_EVENT_WINDOW_BYTES),
            (true, super::LOAD_CONTENT_WINDOW_BYTES),
        ] {
            for bytes in [0, maximum, maximum + 1, u32::MAX] {
                let request = Request::LoadCredit { content, bytes };
                let encoded = encode_request_frame(StreamRole::Event, &request, Limits::default());
                assert_eq!(encoded.is_ok(), bytes <= maximum);
                let frame = NetworkFrame {
                    kind: MessageKind::LoadCredit,
                    payload: postcard::to_allocvec(&super::payload::LoadCredit { content, bytes })
                        .unwrap(),
                };
                assert_eq!(
                    decode_request_frame(StreamRole::Event, &frame).is_ok(),
                    bytes <= maximum
                );
            }
        }
    }

    #[test]
    fn load_charge_covers_wire_and_retained_message_storage() {
        let mut responses = vec![
            Response::LoadSnapshot(super::Snapshot {
                at_event: u64::MAX,
                root: super::BlobTreeId::from([255; 32]),
            }),
            Response::StreamProgress {
                previous: Some(u64::MAX),
                latest_known: Some(u64::MAX),
                status: super::StreamStatus::AwaitingNewItems,
            },
        ];
        for size in [0, 1, 4096, super::LOAD_CONTENT_MAX_ITEM_BYTES - 512] {
            for id in [
                super::BlobTreeId::from([0x7f; 32]),
                super::BlobTreeId::from([255; 32]),
            ] {
                responses.push(Response::BlobTree {
                    id,
                    payload: vec![7; size],
                });
            }
            responses.push(Response::LoadEvent(Box::new(super::StreamEvent {
                kind: super::SessionEventKind::Application,
                position: u64::MAX,
                session: u64::MAX,
                reference: Some(u64::MAX),
                minimum_reference: Some(u64::MAX),
                event: super::Event {
                    payload: vec![7; size],
                    blob_tree: Some(super::BlobTreeId::from([255; 32])),
                },
            })));
        }
        for response in responses {
            let encoded =
                encode_response_frame(StreamRole::Event, &response, Limits::default()).unwrap();
            let decoded = decode_response_network_frame(
                StreamRole::Event,
                &decode_one_network_frame(&encoded),
            )
            .unwrap();
            let charge = super::load_response_bytes(&response) as usize;
            assert_eq!(super::load_response_bytes(&decoded) as usize, charge);
            let allocation = match &decoded {
                Response::BlobTree { payload, .. } => payload.capacity(),
                Response::LoadEvent(event) => {
                    std::mem::size_of::<super::StreamEvent>() + event.event.payload.capacity()
                }
                _ => 0,
            };
            // Leave room beyond the value and payload for queue slots and allocator metadata.
            let retained = std::mem::size_of::<Response>() + allocation + 64;
            assert!(charge >= retained, "{charge} < {retained}");
            assert!(charge >= encoded.len());
            assert!(charge <= retained + 512);
        }
        assert!(
            super::LOAD_CONTENT_WINDOW_BYTES
                > u32::try_from(super::LOAD_CONTENT_MAX_ITEM_BYTES).unwrap()
                    + super::LOAD_MESSAGE_OVERHEAD
        );
        assert!(
            super::LOAD_EVENT_WINDOW_BYTES
                > u32::try_from(Limits::default().max_frame_bytes).unwrap()
                    + super::LOAD_MESSAGE_OVERHEAD
        );
        assert_eq!(
            super::load_response_bytes(&Response::LoadContentComplete),
            0
        );
    }

    fn decode_one_network_frame(encoded: &[u8]) -> NetworkFrame {
        let mut decoder = NetworkFrameDecoder::new(Limits::default());
        decoder.push(encoded);
        decoder
            .next_frame()
            .expect("network decoding")
            .expect("complete network frame")
    }
}
