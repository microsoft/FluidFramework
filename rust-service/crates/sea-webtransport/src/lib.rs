#![doc = include_str!("../README.md")]

pub mod protocol;
pub mod signals;

#[cfg(feature = "websocket-stream")]
pub mod websocket;

#[doc(hidden)]
pub mod client;
#[doc(hidden)]
pub mod transport;

mod factory;
mod native;
pub use factory::WebTransportSessionFactory;
#[cfg(not(target_arch = "wasm32"))]
pub use native::{NativeSeaClient, NativeSessionOpen};
pub use native::{SeaClientError, SeaClientErrorReason};
pub use native::{SessionClient, SessionOpen};

#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;
#[cfg(not(target_arch = "wasm32"))]
use thiserror::Error;

/// Bounded frame and lifecycle configuration.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Debug)]
pub struct TransportConfig {
    /// Maximum bytes accepted in one ordinary Sea frame.
    pub max_frame_bytes: usize,
    /// Optional larger complete frame ceiling for demand blobs only.
    pub max_blob_frame_bytes: Option<usize>,
    /// Maximum sessions owned concurrently.
    pub max_connections: usize,
    /// Maximum bidirectional streams per connection.
    pub max_streams_per_connection: usize,
    /// Native budget for connection establishment, each logical-stream opening, and each request.
    ///
    /// A finite request includes sending and receiving its matching completion; interleaved
    /// notifications do not restart the budget. Monitored reads use it through their first response.
    /// Idle subscriptions remain pending indefinitely, but an observed incomplete frame must
    /// finish within this duration, even across cancellation of a receive future.
    /// Expiry prevents reuse even if stream cancellation fails.
    /// Event append, membership append, and snapshot publication timeouts are ambiguous and never
    /// retried automatically. Browser transports retain their own timeout policy.
    pub operation_timeout: Duration,
}

#[cfg(not(target_arch = "wasm32"))]
impl Default for TransportConfig {
    fn default() -> Self {
        Self {
            max_frame_bytes: sea_core::node_batch::DEFAULT_FRAME_BYTES,
            max_blob_frame_bytes: None,
            max_connections: 16,
            max_streams_per_connection: 16,
            operation_timeout: Duration::from_secs(5),
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl TransportConfig {
    fn limits(&self) -> protocol::Limits {
        protocol::Limits {
            max_frame_bytes: self.max_frame_bytes,
            max_blob_frame_bytes: self.max_blob_frame_bytes.unwrap_or(self.max_frame_bytes),
        }
    }

    pub(crate) fn validate(&self) -> Result<(), WebTransportError> {
        if self.limits().validate().is_err()
            || self.max_connections == 0
            || self.max_streams_per_connection == 0
        {
            return Err(WebTransportError::InvalidConfig);
        }
        Ok(())
    }
}

/// Failures from native Sea WebTransport setup, framing, or lifecycle.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Error)]
pub enum WebTransportError {
    /// One configured bound is zero or too small.
    #[error("transport configuration is invalid")]
    InvalidConfig,
    /// A complete frame exceeds its configured bound.
    #[error("transport frame exceeds its configured bound")]
    FrameTooLarge,
    /// Native connection, logical-stream opening, request, or partial frame exceeded its timeout.
    #[error("transport operation timed out")]
    Timeout,
    /// The peer closed or local client cancelled the connection.
    #[error("transport disconnected")]
    Disconnected,
    /// The HTTP/3 or QUIC implementation failed.
    #[error("transport failed: {0}")]
    Transport(String),
    /// A Sea frame failed bounded encoding or decoding.
    #[error("Sea protocol frame failed validation: {0}")]
    SeaProtocol(#[from] protocol::ProtocolError),
    /// The server cannot accept another shutdown request.
    #[error("server is no longer available for shutdown")]
    ShutdownUnavailable,
}
