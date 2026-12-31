#![doc = "Native Sea WebTransport server endpoint and dispatch."]

use std::{
    collections::BTreeMap,
    future::poll_fn,
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    task::Poll,
    time::Duration,
};

#[cfg(test)]
use async_trait::async_trait;
use futures_util::{
    StreamExt as _, stream,
    stream::{FuturesOrdered, FuturesUnordered},
};
use thiserror::Error;
use tokio::{
    sync::watch,
    task::JoinSet,
    time::{Instant, timeout, timeout_at},
};
use wtransport::{
    Connection, Endpoint, Identity, ServerConfig, VarInt,
    endpoint::endpoint_side::Server as ServerSide,
};

#[cfg(test)]
use crate::protocol::SeaResponseStream;
use crate::protocol::{SeaConnectionService, SeaServiceHost};
use crate::stream::{ReceiveStream, SendStream};
use sea_webtransport::protocol;

const CLOSE_CODE: VarInt = VarInt::from_u32(1);
/// Point-in-time transport activity and high-water measurements.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct TransportMeasurement {
    /// Total encoded Sea bytes read or written, excluding QUIC overhead.
    pub wire_bytes: u64,
    /// Connections currently owned by the server.
    pub active_connections: usize,
    /// Highest number of concurrently owned connections observed.
    pub peak_active_connections: usize,
    /// Highest number of concurrently active bidirectional streams observed.
    pub peak_active_streams: usize,
    /// Connections whose session membership cleanup completed.
    pub connection_cleanups: u64,
    /// Highest number of dispatched author requests awaiting an ordered response on one stream.
    pub peak_pending_author_requests: usize,
    /// Highest encoded input-byte charge awaiting ordered responses on one author stream.
    pub peak_pending_author_bytes: usize,
}

/// Policy requested when stopping a WebTransport server.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ShutdownMode {
    /// Stop accepting and cancel all owned connections immediately.
    Immediate,
    /// Stop accepting and allow owned connections to finish until the deadline.
    Drain {
        /// Maximum time to wait for owned connections to finish.
        timeout: Duration,
    },
}

/// How the server completed an explicit shutdown request.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ShutdownDisposition {
    /// Every owned connection completed before the deadline.
    /// The listener also completed its storage flush successfully.
    Drained,
    /// The listener cancelled remaining connections or its storage flush timed out.
    Cancelled,
}

/// Evidence describing completion of server shutdown.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ShutdownOutcome {
    /// Whether connections drained or were cancelled.
    pub disposition: ShutdownDisposition,
    /// Connections owned when the server stopped accepting sessions.
    pub owned_connections: usize,
    /// Connections cancelled after deadline expiry.
    pub cancelled_connections: usize,
    /// Time spent draining after the server stopped accepting sessions.
    pub elapsed: Duration,
}

/// Cloneable control channel for requesting and observing server shutdown.
#[derive(Clone, Debug)]
pub struct ShutdownHandle {
    pub(crate) request: watch::Sender<Option<ShutdownMode>>,
    pub(crate) accepting: watch::Receiver<bool>,
}

impl ShutdownHandle {
    /// Requests immediate cancellation or a bounded drain.
    ///
    /// # Errors
    ///
    /// Returns an error if the server has already stopped.
    pub fn shutdown(&self, mode: ShutdownMode) -> Result<(), WebTransportError> {
        self.request
            .send(Some(mode))
            .map_err(|_| WebTransportError::ShutdownUnavailable)
    }

    /// Waits until the server has stopped accepting sessions.
    ///
    /// # Errors
    ///
    /// Returns an error if the server stops without acknowledgement.
    pub async fn wait_stopped_accepting(&mut self) -> Result<(), WebTransportError> {
        while *self.accepting.borrow_and_update() {
            self.accepting
                .changed()
                .await
                .map_err(|_| WebTransportError::ShutdownUnavailable)?;
        }
        Ok(())
    }
}

#[derive(Debug, Default)]
pub(crate) struct Metrics {
    wire_bytes: AtomicU64,
    active_connections: AtomicUsize,
    peak_active_connections: AtomicUsize,
    active_streams: AtomicUsize,
    peak_active_streams: AtomicUsize,
    connection_cleanups: AtomicU64,
    peak_pending_author_requests: AtomicUsize,
    peak_pending_author_bytes: AtomicUsize,
}

/// Cloneable view of transport measurements.
#[derive(Clone, Debug)]
pub struct MeasurementHandle(pub(crate) Arc<Metrics>);

impl MeasurementHandle {
    /// Returns a point-in-time measurement snapshot.
    #[must_use]
    pub fn snapshot(&self) -> TransportMeasurement {
        self.0.snapshot()
    }
}

impl Metrics {
    pub(crate) fn enter_connection(&self) -> ActiveConnection<'_> {
        let active = self.active_connections.fetch_add(1, Ordering::Relaxed) + 1;
        self.peak_active_connections
            .fetch_max(active, Ordering::Relaxed);
        ActiveConnection(self)
    }

    pub(crate) fn enter_stream(&self) -> ActiveStream<'_> {
        let active = self.active_streams.fetch_add(1, Ordering::Relaxed) + 1;
        self.peak_active_streams
            .fetch_max(active, Ordering::Relaxed);
        ActiveStream(self)
    }

    fn add_wire_bytes(&self, count: usize) {
        self.wire_bytes.fetch_add(count as u64, Ordering::Relaxed);
    }

    pub(crate) fn record_connection_cleanup(&self) {
        self.connection_cleanups.fetch_add(1, Ordering::Relaxed);
    }

    fn snapshot(&self) -> TransportMeasurement {
        TransportMeasurement {
            wire_bytes: self.wire_bytes.load(Ordering::Relaxed),
            active_connections: self.active_connections.load(Ordering::Relaxed),
            peak_active_connections: self.peak_active_connections.load(Ordering::Relaxed),
            peak_active_streams: self.peak_active_streams.load(Ordering::Relaxed),
            connection_cleanups: self.connection_cleanups.load(Ordering::Relaxed),
            peak_pending_author_requests: self.peak_pending_author_requests.load(Ordering::Relaxed),
            peak_pending_author_bytes: self.peak_pending_author_bytes.load(Ordering::Relaxed),
        }
    }
}

pub(crate) struct ActiveConnection<'a>(&'a Metrics);

impl Drop for ActiveConnection<'_> {
    fn drop(&mut self) {
        self.0.active_connections.fetch_sub(1, Ordering::Relaxed);
    }
}

pub(crate) struct ActiveStream<'a>(&'a Metrics);

impl Drop for ActiveStream<'_> {
    fn drop(&mut self) {
        self.0.active_streams.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Server-owned thresholds for connection and session liveness.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LivenessPolicy {
    /// Interval between QUIC PING frames while a connection is otherwise idle.
    pub heartbeat_interval: Duration,
    /// Maximum time without peer responsiveness before QUIC closes the connection.
    pub inactivity_timeout: Duration,
    /// Time an inactive author may remain before its membership is released.
    pub reconnect_grace: Duration,
    /// Legacy nonzero lag setting; the built-in host does not use it to evict readers.
    pub max_event_lag: usize,
}

impl Default for LivenessPolicy {
    fn default() -> Self {
        Self {
            heartbeat_interval: Duration::from_secs(3),
            inactivity_timeout: Duration::from_secs(15),
            reconnect_grace: Duration::ZERO,
            max_event_lag: 256,
        }
    }
}

/// Bounded frame and lifecycle configuration.
#[derive(Clone, Debug)]
pub struct TransportConfig {
    /// Maximum bytes accepted in one ordinary Sea frame.
    pub max_frame_bytes: usize,
    /// Optional larger complete frame ceiling for demand blobs only.
    pub max_blob_frame_bytes: Option<usize>,
    /// Maximum concurrent connections per listener, including pending QUIC handshakes.
    pub max_connections: usize,
    /// Maximum bidirectional streams per connection.
    pub max_streams_per_connection: usize,
    /// Maximum author requests awaiting ordered responses per stream; one restores serial dispatch.
    /// Their total encoded input bytes are bounded by `max_frame_bytes`.
    /// Framing may additionally retain one lookahead frame and its decoder buffer.
    pub max_pending_author_requests: usize,
    /// One deadline for connection establishment, and a per-operation framed I/O timeout.
    pub operation_timeout: Duration,
    /// Connection heartbeat, inactivity, reconnect, and lag policy.
    pub liveness: LivenessPolicy,
}

impl Default for TransportConfig {
    fn default() -> Self {
        Self {
            max_frame_bytes: sea_core::node_batch::DEFAULT_FRAME_BYTES,
            max_blob_frame_bytes: None,
            max_connections: 16,
            max_streams_per_connection: 16,
            max_pending_author_requests: 256,
            operation_timeout: Duration::from_secs(5),
            liveness: LivenessPolicy::default(),
        }
    }
}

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
            || self.max_pending_author_requests == 0
            || self.operation_timeout.is_zero()
            || self.liveness.heartbeat_interval.is_zero()
            || self.liveness.inactivity_timeout <= self.liveness.heartbeat_interval
            || self.liveness.max_event_lag == 0
        {
            return Err(WebTransportError::InvalidConfig);
        }
        Ok(())
    }
}

/// Failures from native Sea WebTransport setup, framing, or lifecycle.
#[derive(Debug, Error)]
pub enum WebTransportError {
    /// One configured bound is zero or too small.
    #[error("transport configuration is invalid")]
    InvalidConfig,
    /// A complete frame exceeds its configured bound.
    #[error("transport frame exceeds its configured bound")]
    FrameTooLarge,
    /// Connection or framed I/O exceeded its timeout.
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
    /// Accepted storage work could not complete during orderly shutdown.
    #[error("storage shutdown failed: {0}")]
    StorageShutdown(String),
}

/// Native WebTransport endpoint serving final Sea sessions at `/sea`.
pub struct WebTransportServer {
    endpoint: Endpoint<ServerSide>,
    service: Arc<dyn SeaServiceHost>,
    config: TransportConfig,
    metrics: Arc<Metrics>,
    shutdown_request: watch::Sender<Option<ShutdownMode>>,
    shutdown_receiver: watch::Receiver<Option<ShutdownMode>>,
    accepting: watch::Sender<bool>,
}

impl WebTransportServer {
    /// Creates a native HTTP/3 endpoint bound to `address`.
    ///
    /// # Errors
    ///
    /// Returns an error for invalid limits, UDP socket configuration, or endpoint binding failure.
    pub fn bind(
        address: SocketAddr,
        identity: Identity,
        service: Arc<dyn SeaServiceHost>,
        config: TransportConfig,
    ) -> Result<Self, WebTransportError> {
        config.validate()?;
        let socket = std::net::UdpSocket::bind(address).map_err(transport_error)?;
        let options = socket2::SockRef::from(&socket);
        let existing = options.recv_buffer_size().map_err(transport_error)?;
        let requested = 2 * 1024 * 1024;
        if existing < requested {
            options
                .set_recv_buffer_size(requested)
                .map_err(transport_error)?;
            let effective = options.recv_buffer_size().map_err(transport_error)?;
            if effective < requested {
                eprintln!(
                    "Sea UDP receive buffer limited by OS: requested {requested} bytes, effective {effective} bytes"
                );
            }
        }
        let server_config = ServerConfig::builder()
            .with_bind_socket(socket)
            .with_identity(identity)
            .keep_alive_interval(Some(config.liveness.heartbeat_interval))
            .max_idle_timeout(Some(config.liveness.inactivity_timeout))
            .map_err(transport_error)?
            .build();
        let endpoint = Endpoint::server(server_config).map_err(transport_error)?;
        let (shutdown_request, shutdown_receiver) = watch::channel(None);
        let (accepting, _) = watch::channel(true);
        Ok(Self {
            endpoint,
            service,
            config,
            metrics: Arc::new(Metrics::default()),
            shutdown_request,
            shutdown_receiver,
            accepting,
        })
    }

    /// Returns the bound UDP address.
    ///
    /// # Errors
    ///
    /// Returns an error when the endpoint cannot report its address.
    pub fn local_addr(&self) -> Result<SocketAddr, WebTransportError> {
        self.endpoint.local_addr().map_err(transport_error)
    }

    /// Returns current transport measurements.
    #[must_use]
    pub fn measurement(&self) -> TransportMeasurement {
        self.metrics.snapshot()
    }

    /// Returns a cloneable measurement handle.
    #[must_use]
    pub fn measurement_handle(&self) -> MeasurementHandle {
        MeasurementHandle(Arc::clone(&self.metrics))
    }

    /// Returns the configured connection and session liveness thresholds.
    #[must_use]
    pub const fn liveness_policy(&self) -> LivenessPolicy {
        self.config.liveness
    }

    /// Returns a cloneable shutdown handle.
    #[must_use]
    pub fn shutdown_handle(&self) -> ShutdownHandle {
        ShutdownHandle {
            request: self.shutdown_request.clone(),
            accepting: self.accepting.subscribe(),
        }
    }

    /// Serves until explicit shutdown, discarding the shutdown outcome.
    ///
    /// # Errors
    ///
    /// Propagates errors from [`Self::serve_until_shutdown`].
    pub async fn serve(self) -> Result<(), WebTransportError> {
        self.serve_until_shutdown().await.map(|_| ())
    }

    /// Serves until shutdown and reports drain versus cancellation.
    ///
    /// # Errors
    ///
    /// Returns a terminal established-connection or task error; failed admissions are local.
    #[expect(
        clippy::too_many_lines,
        reason = "Keep connection drain and persistence deadline handling together"
    )]
    pub async fn serve_until_shutdown(mut self) -> Result<ShutdownOutcome, WebTransportError> {
        let mut connections = JoinSet::new();
        let mut active_services = BTreeMap::new();
        let mut next_connection_id = 1_u64;
        let mode = loop {
            tokio::select! {
                incoming = self.endpoint.accept(), if connections.len() < self.config.max_connections => {
                    let service = self.service.connect(self.config.liveness);
                    let connection_id = next_connection_id;
                    next_connection_id = next_connection_id.wrapping_add(1).max(1);
                    active_services.insert(connection_id, Arc::clone(&service));
                    let config = self.config.clone();
                    let metrics = Arc::clone(&self.metrics);
                    let establishment_deadline = Instant::now() + config.operation_timeout;
                    connections.spawn(async move {
                        let result = async {
                            let establishment = timeout_at(establishment_deadline, async {
                                let request = incoming.await.map_err(transport_error)?;
                                if request.path() != "/sea" {
                                    request.forbidden().await;
                                    return Ok(None);
                                }
                                request.accept().await.map(Some).map_err(transport_error)
                            })
                            .await;
                            let Ok(Ok(Some(connection))) = establishment else {
                                service.connection_closed(false).await;
                                metrics.record_connection_cleanup();
                                return Ok(());
                            };
                            serve_connection(connection, service, config, metrics).await
                        }
                        .await;
                        (connection_id, result)
                    });
                }
                result = connections.join_next(), if !connections.is_empty() => {
                    match result {
                        Some(Ok((connection_id, Ok(())))) => {
                            active_services.remove(&connection_id);
                        }
                        Some(Ok((connection_id, Err(error)))) => {
                            active_services.remove(&connection_id);
                            cancel_connections(&mut connections, active_services, &self.metrics).await?;
                            return Err(error);
                        }
                        Some(Err(error)) => {
                            cancel_connections(&mut connections, active_services, &self.metrics).await?;
                            return Err(transport_error(error));
                        }
                        None => {}
                    }
                }
                changed = self.shutdown_receiver.changed() => {
                    changed.map_err(|_| WebTransportError::ShutdownUnavailable)?;
                    if let Some(mode) = *self.shutdown_receiver.borrow_and_update() {
                        break mode;
                    }
                }
            }
        };
        let started = Instant::now();
        self.accepting.send_replace(false);
        let owned_connections = connections.len();
        let deadline = match mode {
            ShutdownMode::Immediate => started,
            ShutdownMode::Drain { timeout } => started + timeout,
        };
        while !connections.is_empty() {
            match timeout_at(deadline, connections.join_next()).await {
                Ok(Some(Ok((connection_id, Ok(()))))) => {
                    active_services.remove(&connection_id);
                }
                Ok(Some(Ok((connection_id, Err(error))))) => {
                    active_services.remove(&connection_id);
                    cancel_connections(&mut connections, active_services, &self.metrics).await?;
                    return Err(error);
                }
                Ok(Some(Err(error))) => {
                    cancel_connections(&mut connections, active_services, &self.metrics).await?;
                    return Err(transport_error(error));
                }
                Ok(None) => break,
                Err(_) => {
                    let cancelled_connections = connections.len();
                    self.endpoint
                        .close(CLOSE_CODE, b"server shutdown deadline elapsed");
                    cancel_connections(&mut connections, active_services, &self.metrics).await?;
                    self.endpoint.wait_idle().await;
                    return Ok(ShutdownOutcome {
                        disposition: ShutdownDisposition::Cancelled,
                        owned_connections,
                        cancelled_connections,
                        elapsed: started.elapsed(),
                    });
                }
            }
        }
        self.endpoint.close(CLOSE_CODE, b"server shutdown complete");
        self.endpoint.wait_idle().await;
        let disposition = match timeout_at(deadline, self.service.flush()).await {
            Ok(result) => {
                result?;
                ShutdownDisposition::Drained
            }
            Err(_) => ShutdownDisposition::Cancelled,
        };
        Ok(ShutdownOutcome {
            disposition,
            owned_connections,
            cancelled_connections: 0,
            elapsed: started.elapsed(),
        })
    }
}

async fn cancel_connections(
    connections: &mut JoinSet<(u64, Result<(), WebTransportError>)>,
    mut services: BTreeMap<u64, Arc<dyn SeaConnectionService>>,
    metrics: &Metrics,
) -> Result<(), WebTransportError> {
    connections.abort_all();
    let mut failure = None;
    while let Some(result) = connections.join_next().await {
        match result {
            Ok((id, result)) => {
                // Completed tasks already cleaned up, even if shutdown won the select race.
                services.remove(&id);
                if let Err(error) = result {
                    failure.get_or_insert(error);
                }
            }
            Err(error) if error.is_cancelled() => {}
            Err(error) => {
                failure.get_or_insert_with(|| transport_error(error));
            }
        }
    }
    cleanup_services(services, metrics).await;
    failure.map_or(Ok(()), Err)
}

async fn cleanup_services(
    services: BTreeMap<u64, Arc<dyn SeaConnectionService>>,
    metrics: &Metrics,
) {
    let mut cleanups = FuturesUnordered::new();
    for service in services.into_values() {
        cleanups.push(async move { service.connection_closed(false).await });
    }
    while cleanups.next().await.is_some() {
        metrics.record_connection_cleanup();
    }
}

async fn serve_connection(
    connection: Connection,
    service: Arc<dyn SeaConnectionService>,
    config: TransportConfig,
    metrics: Arc<Metrics>,
) -> Result<(), WebTransportError> {
    let _active = metrics.enter_connection();
    let result = serve_connection_streams(
        connection,
        Arc::clone(&service),
        config,
        Arc::clone(&metrics),
    )
    .await;
    service.connection_closed(result.is_ok()).await;
    metrics.record_connection_cleanup();
    match result {
        Err(WebTransportError::SeaProtocol(_)) => Ok(()),
        result => result,
    }
}

async fn serve_connection_streams(
    connection: Connection,
    service: Arc<dyn SeaConnectionService>,
    config: TransportConfig,
    metrics: Arc<Metrics>,
) -> Result<(), WebTransportError> {
    let mut streams = FuturesUnordered::new();
    loop {
        tokio::select! {
            biased;
            result = streams.next(), if !streams.is_empty() => {
                if let Some(Err(error @ WebTransportError::SeaProtocol(_))) = result {
                    connection.close(CLOSE_CODE, b"invalid Sea stream");
                    return Err(error);
                }
            }
            datagram = connection.receive_datagram() => {
                let Ok(datagram) = datagram else { return Ok(()); };
                let mut decoder = protocol::NetworkFrameDecoder::new(config.limits().ordinary());
                decoder.push(&datagram.payload());
                if let Ok(Some(frame)) = decoder.next_frame()
                    && decoder.finish().is_ok()
                    && let Ok(protocol::Request::SendSignal(submission)) = protocol::decode_request_frame(protocol::StreamRole::Signal, &frame)
                    && submission.best_effort {
                    service.signal_datagram(submission).await;
                }
            }
            accepted = connection.accept_bi(), if streams.len() < config.max_streams_per_connection => {
                let Ok((send, receive)) = accepted else {
                    return Ok(());
                };
                let service = Arc::clone(&service);
                let config = config.clone();
                let metrics = Arc::clone(&metrics);
                let datagrams = Some(connection.clone());
                streams.push(async move {
                    let _active = metrics.enter_stream();
                    serve_sea_stream_with_datagrams(send, receive, service, &config, &metrics, datagrams).await
                });
            }
        }
    }
}

#[cfg(feature = "websocket-stream")]
pub(crate) async fn serve_sea_stream(
    send: impl SendStream,
    receive: impl ReceiveStream,
    service: Arc<dyn SeaConnectionService>,
    config: &TransportConfig,
    metrics: &Metrics,
) -> Result<(), WebTransportError> {
    serve_sea_stream_with_datagrams(send, receive, service, config, metrics, None).await
}

/// Dispatches a logical stream with an optional independently negotiated datagram path.
async fn serve_sea_stream_with_datagrams(
    send: impl SendStream,
    mut receive: impl ReceiveStream,
    service: Arc<dyn SeaConnectionService>,
    config: &TransportConfig,
    metrics: &Metrics,
    datagrams: Option<Connection>,
) -> Result<(), WebTransportError> {
    let mut prefix = [0_u8; 4];
    timeout(config.operation_timeout, receive.read_exact(&mut prefix))
        .await
        .map_err(|_| WebTransportError::Timeout)?
        .map_err(transport_error)?;
    serve_network_stream(send, receive, prefix, service, config, metrics, datagrams).await
}

#[allow(clippy::too_many_lines)]
async fn serve_network_stream(
    mut send: impl SendStream,
    mut receive: impl ReceiveStream,
    prefix: [u8; 4],
    service: Arc<dyn SeaConnectionService>,
    config: &TransportConfig,
    metrics: &Metrics,
    datagrams: Option<Connection>,
) -> Result<(), WebTransportError> {
    let limits = protocol::Limits::uniform(config.max_frame_bytes);
    let frame = timeout(
        config.operation_timeout,
        read_one_network_frame(&mut receive, prefix, limits),
    )
    .await
    .map_err(|_| WebTransportError::Timeout)??;
    let role =
        frame
            .kind
            .request_role()
            .ok_or(protocol::ProtocolError::UnexpectedMessageDirection(
                frame.kind,
            ))?;

    let request = protocol::decode_request_frame(role, &frame)?;
    metrics.add_wire_bytes(frame.encoded_len()?);
    if let protocol::Request::OpenSignalStream(opening) = request {
        return serve_signal_stream(send, receive, service, config, metrics, opening, datagrams)
            .await;
    }
    let service = match &request {
        protocol::Request::OpenAuthorStream { authority }
        | protocol::Request::OpenSnapshotStream { authority, .. }
        | protocol::Request::OpenContentStream { authority, .. } => {
            match service.bind_session(authority).await {
                Ok(session) => session,
                Err(response) => {
                    return write_network_response(
                        &mut send,
                        role,
                        &response,
                        limits,
                        config.operation_timeout,
                        metrics,
                        true,
                    )
                    .await;
                }
            }
        }
        _ => service,
    };
    if matches!(request, protocol::Request::OpenAuthorStream { .. }) {
        return serve_author_stream(send, receive, service, config, metrics, role, request).await;
    }
    if matches!(request, protocol::Request::OpenSnapshotStream { .. }) {
        return serve_snapshot_stream(send, receive, service, config, metrics, role, request).await;
    }
    if matches!(request, protocol::Request::OpenContentStream { .. }) {
        return serve_content_stream(send, receive, service, config, metrics, role, request).await;
    }
    if matches!(request, protocol::Request::OpenEventStream { .. }) {
        let responses = match service.open_event_stream(request).await {
            Ok(responses) => responses,
            Err(response) => {
                return write_network_response(
                    &mut send,
                    role,
                    &response,
                    limits,
                    config.operation_timeout,
                    metrics,
                    true,
                )
                .await;
            }
        };
        return serve_load_streams(send, receive, responses, config, metrics).await;
    }
    let response = protocol::Response::Error {
        kind: protocol::ErrorKind::Rejected,
        message: "request requires an open logical stream".to_owned(),
    };
    write_network_response(
        &mut send,
        role,
        &response,
        limits,
        config.operation_timeout,
        metrics,
        true,
    )
    .await
}

/// Fair data-channel selection, subordinate to ready controls at a frame boundary.
enum LoadDelivery {
    /// The retained event fits its window.
    SendEvent,
    /// The retained content fits its window.
    SendContent,
    /// Event production advanced or ended.
    Event(Option<protocol::Response>),
    /// Content production advanced or ended.
    Content(Option<crate::SeaContentResponse>),
}

/// Services independent bounded delivery windows without polling a stalled traversal.
#[allow(clippy::too_many_lines)]
async fn serve_load_streams(
    mut send: impl SendStream,
    receive: impl ReceiveStream,
    mut responses: crate::SeaLoadStreams,
    config: &TransportConfig,
    metrics: &Metrics,
) -> Result<(), WebTransportError> {
    let limits = config.limits().ordinary();
    let role = protocol::StreamRole::Event;
    let mut event_credits = protocol::LOAD_EVENT_WINDOW_BYTES;
    let mut content_credits = protocol::LOAD_CONTENT_WINDOW_BYTES;
    // The opening authority precedes both channels and is outside their delivery windows.
    let first = tokio::select! {
        () = send.stopped() => return Ok(()),
        response = responses.events.next() => response,
    };
    if let Some(response) = first {
        if !matches!(response, protocol::Response::EventStreamOpened { .. }) {
            event_credits = event_credits
                .checked_sub(protocol::load_response_bytes(&response))
                .ok_or_else(|| transport_error("opening event exceeds its byte window"))?;
        }
        write_network_response(
            &mut send,
            role,
            &response,
            config.limits(),
            config.operation_timeout,
            metrics,
            false,
        )
        .await?;
    } else {
        return send.finish().await;
    }
    let mut incoming = incoming_frames(receive, limits, config.operation_timeout);
    let mut content = Some(responses.content);
    let mut delivered_content_root = false;
    let mut events_done = false;
    let mut controls_done = false;
    let mut pending_event = None;
    let mut pending_content: Option<crate::SeaContentResponse> = None;
    loop {
        if events_done && content.is_none() && pending_event.is_none() && pending_content.is_none()
        {
            return send.finish().await;
        }
        let event_ready = pending_event
            .as_ref()
            .is_some_and(|response| protocol::load_response_bytes(response) <= event_credits);
        let content_ready = pending_content
            .as_ref()
            .is_some_and(|response| response.load_bytes() <= content_credits);
        let poll_events = !events_done && pending_event.is_none();
        let poll_content = content.is_some() && pending_content.is_none();
        let response = tokio::select! {
            biased;
            () = send.stopped() => return Ok(()),
            frame = incoming.next(), if !controls_done => {
                let Some(frame) = frame else {
                    controls_done = true;
                    continue;
                };
                let frame = frame?;
                metrics.add_wire_bytes(frame.encoded_len()?);
                match protocol::decode_request_frame(role, &frame)? {
                    protocol::Request::LoadCredit { content: is_content, bytes } => {
                        let (credits, window) = if is_content {
                            (&mut content_credits, protocol::LOAD_CONTENT_WINDOW_BYTES)
                        } else {
                            (&mut event_credits, protocol::LOAD_EVENT_WINDOW_BYTES)
                        };
                        if bytes > window - *credits {
                            let response = protocol::Response::Error {
                                kind: protocol::ErrorKind::Invalid,
                                message: "load credit exceeds its delivery window".to_owned(),
                            };
                            return write_network_response(&mut send, role, &response, limits, config.operation_timeout, metrics, true).await;
                        }
                        *credits += bytes;
                        continue;
                    }
                    protocol::Request::CancelLoadContent => {
                        if content.take().is_none() && pending_content.is_none() {
                            continue;
                        }
                        pending_content = None;
                        protocol::Response::LoadContentComplete.into()
                    }
                    protocol::Request::CancelLoadEvents => {
                        responses.events = Box::pin(stream::empty());
                        pending_event = None;
                        events_done = true;
                        continue;
                    }
                    _ => {
                        let response = protocol::Response::Error {
                            kind: protocol::ErrorKind::Invalid,
                            message: "event stream requires load credit or channel cancellation".to_owned(),
                        };
                        return write_network_response(&mut send, role, &response, limits, config.operation_timeout, metrics, true).await;
                    }
                }
            }
            delivery = async {
                tokio::select! {
                    () = std::future::ready(()), if event_ready => LoadDelivery::SendEvent,
                    () = std::future::ready(()), if content_ready => LoadDelivery::SendContent,
                    response = responses.events.next(), if poll_events => LoadDelivery::Event(response),
                    response = async { content.as_mut().expect("active content").next().await }, if poll_content => LoadDelivery::Content(response),
                    else => std::future::pending().await,
                }
            } => match delivery {
            LoadDelivery::SendEvent => {
                let response = pending_event.take().expect("ready event");
                event_credits -= protocol::load_response_bytes(&response);
                response.into()
            }
            LoadDelivery::SendContent => {
                let response = pending_content.take().expect("ready content");
                content_credits -= response.load_bytes();
                response
            }
            LoadDelivery::Event(response) => {
                let Some(response) = response else {
                    events_done = true;
                    continue;
                };
                if protocol::load_response_bytes(&response) > protocol::LOAD_EVENT_WINDOW_BYTES {
                    return Err(transport_error("load event exceeds its byte window"));
                }
                pending_event = Some(response);
                continue;
            }
            LoadDelivery::Content(response) => {
                pending_content = Some(match response {
                    Some(response @ (crate::SeaContentResponse::Blob { .. } | crate::SeaContentResponse::Message(protocol::Response::BlobTree { .. }))) => {
                        let bounded = protocol::Limits::uniform(limits.max_frame_bytes.min(protocol::LOAD_CONTENT_MAX_ITEM_BYTES));
                        if response.validate_frame(role, bounded).is_err() {
                            content = None;
                            if delivered_content_root {
                                protocol::Response::LoadContentComplete.into()
                            } else {
                                protocol::Response::LoadContentError {
                                    kind: protocol::ErrorKind::Invalid,
                                    message: "load content item exceeds the bounded frame ceiling".to_owned(),
                                }.into()
                            }
                        } else {
                            delivered_content_root = true;
                            response
                        }
                    }
                    Some(crate::SeaContentResponse::Message(protocol::Response::Error { kind, message } | protocol::Response::LoadContentError { kind, message })) => {
                        content = None;
                        protocol::Response::LoadContentError { kind, message }.into()
                    }
                    None | Some(crate::SeaContentResponse::Message(protocol::Response::LoadContentComplete)) => {
                        content = None;
                        protocol::Response::LoadContentComplete.into()
                    }
                    Some(_) => {
                        content = None;
                        protocol::Response::LoadContentError {
                            kind: protocol::ErrorKind::Invalid,
                            message: "unexpected load content response".to_owned(),
                        }.into()
                    }
                });
                continue;
            }
            }
        };
        write_content_response(
            &mut send,
            role,
            response,
            limits,
            config.operation_timeout,
            None,
            metrics,
        )
        .await?;
    }
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
async fn serve_author_stream(
    mut send: impl SendStream,
    receive: impl ReceiveStream,
    service: Arc<dyn SeaConnectionService>,
    config: &TransportConfig,
    metrics: &Metrics,
    role: protocol::StreamRole,

    opening: protocol::Request,
) -> Result<(), WebTransportError> {
    let result = async {
        let limits = protocol::Limits::uniform(config.max_frame_bytes);
        let response = service.author_request(opening).await;
        write_network_response(
            &mut send,
            role,
            &response,
            limits,
            config.operation_timeout,
            metrics,
            false,
        )
        .await?;
        if matches!(response, protocol::Response::Error { .. }) {
            return send.finish().await.map_err(transport_error);
        }
        let mut incoming = incoming_frames(receive, limits, config.operation_timeout);
        let mut pending = FuturesOrdered::new();
        let mut pending_bytes = 0;
        let mut lookahead = None;
        let mut eof = false;
        let mut barrier = false;
        loop {
            if eof && pending.is_empty() {
                let _ = service.author_request(protocol::Request::Close).await;
                return send.finish().await.map_err(transport_error);
            }
            if let Some((request, bytes)) = lookahead.as_ref()
                && pending.len() < config.max_pending_author_requests
                && *bytes <= config.max_frame_bytes - pending_bytes
                && (pending.is_empty() || matches!(request, protocol::Request::Submit { .. }))
            {
                let (request, bytes) = lookahead.take().expect("admissible lookahead");
                barrier = !matches!(request, protocol::Request::Submit { .. });
                let close = matches!(request, protocol::Request::Close);
                let mut response = service.author_request(request);
                // Establish call order independently of the completion queue's polling order.
                let first = poll_fn(|context| Poll::Ready(response.as_mut().poll(context))).await;
                pending.push_back(async move {
                    let response = match first {
                        Poll::Ready(response) => response,
                        Poll::Pending => response.await,
                    };
                    (bytes, close, response)
                });
                pending_bytes += bytes;
                metrics.peak_pending_author_requests.fetch_max(pending.len(), Ordering::Relaxed);
                metrics.peak_pending_author_bytes.fetch_max(pending_bytes, Ordering::Relaxed);
            }
            tokio::select! {
                biased;
                response = pending.next(), if !pending.is_empty() => {
                    let (bytes, close, response) = response.expect("pending author response");
                    write_network_response(
                        &mut send, role, &response, limits, config.operation_timeout, metrics, false,
                    ).await?;
                    pending_bytes -= bytes;
                    barrier = false;
                    if close || matches!(response, protocol::Response::Error { .. }) {
                        return send.finish().await.map_err(transport_error);
                    }
                }
                frame = incoming.next(), if !eof && !barrier && lookahead.is_none()
                    && pending.len() < config.max_pending_author_requests
                    && pending_bytes < config.max_frame_bytes => {
                    let Some(frame) = frame else {
                        eof = true;
                        continue;
                    };
                    let frame = frame?;
                    let bytes = frame.encoded_len()?;
                    let request = protocol::decode_request_frame(role, &frame)?;
                    if matches!(request, protocol::Request::OpenAuthorStream { .. }) {
                        return Err(protocol::ProtocolError::WrongStream { kind: request.kind(), role }.into());
                    }
                    metrics.add_wire_bytes(bytes);
                    lookahead = Some((request, bytes));
                }
            }
        }
    }
    .await;
    let _ = service.author_request(protocol::Request::Close).await;
    result
}

/// Pumps live signals independently of archive traffic and releases membership on every exit.
#[allow(clippy::too_many_arguments)]
async fn serve_signal_stream(
    mut send: impl SendStream,
    mut receive: impl ReceiveStream,
    service: Arc<dyn SeaConnectionService>,
    config: &TransportConfig,
    metrics: &Metrics,

    opening: protocol::signals::OpenSignals,
    datagrams: Option<Connection>,
) -> Result<(), WebTransportError> {
    use sea_core::signals::SeaSignals as _;
    let role = protocol::StreamRole::Signal;
    let limits = protocol::Limits::uniform(config.max_frame_bytes);
    let datagrams = datagrams.filter(|_| opening.datagrams);
    let connection = match service.open_signals(opening).await {
        Ok(connection) => connection,
        Err(response) => {
            return write_network_response(
                &mut send,
                role,
                &response,
                limits,
                config.operation_timeout,
                metrics,
                true,
            )
            .await;
        }
    };
    let result = async {
        write_network_response(&mut send, role, &protocol::Response::Acknowledged, limits, config.operation_timeout, metrics, false).await?;
        let mut decoder = protocol::NetworkFrameDecoder::new(limits);
        loop {
            tokio::select! {
                frame = read_next_network_frame(&mut receive, &mut decoder, config.operation_timeout) => {
                    let Some(frame) = frame? else { break; };
                    metrics.add_wire_bytes(frame.encoded_len()?);
                    let request = protocol::decode_request_frame(role, &frame)?;
                    let close = matches!(request, protocol::Request::Close);
                    let response = match request {
                        protocol::Request::SendSignal(submission) => match connection.send_signal(submission.into()).await {
                            Ok(()) => protocol::Response::Acknowledged,
                            Err(error) => crate::protocol::error_response(error),
                        },
                        protocol::Request::Close => protocol::Response::Acknowledged,
                        _ => protocol::Response::Error { kind: protocol::ErrorKind::Rejected, message: "invalid signal request".to_owned() },
                    };
                    let failed = matches!(response, protocol::Response::Error { .. });
                    write_network_response(&mut send, role, &response, limits, config.operation_timeout, metrics, false).await?;
                    if close || failed { break; }
                }
                event = connection.next_signal() => {
                    let response = match event {
                        Ok(Some(event)) => protocol::Response::SignalEvent(event.into()),
                        Ok(None) => break,
                        Err(error) => crate::protocol::error_response(error),
                    };
                    let failed = matches!(response, protocol::Response::Error { .. });
                    if let (Some(connection), protocol::Response::SignalEvent(protocol::signals::Event::Message { submission, .. })) = (&datagrams, &response)
                        && submission.best_effort {
                            let bytes = protocol::encode_response_frame(role, &response, limits)?;
                            if connection.max_datagram_size().is_some_and(|limit| bytes.len() <= limit) {
                                connection.send_datagram(&bytes).map_err(transport_error)?;
                                metrics.add_wire_bytes(bytes.len());
                                continue;
                            }
                    }
                    write_network_response(&mut send, role, &response, limits, config.operation_timeout, metrics, false).await?;
                    if failed { break; }
                }
            }
        }
        send.finish().await
    }.await;
    let _ = connection.close_signals().await;
    result
}

#[allow(clippy::too_many_arguments)]
async fn serve_snapshot_stream(
    mut send: impl SendStream,
    mut receive: impl ReceiveStream,
    service: Arc<dyn SeaConnectionService>,
    config: &TransportConfig,
    metrics: &Metrics,
    role: protocol::StreamRole,

    opening: protocol::Request,
) -> Result<(), WebTransportError> {
    let limits = protocol::Limits::uniform(config.max_frame_bytes);
    let mut notifications = match service.snapshot_stream(opening).await {
        Ok(notifications) => notifications,
        Err(response) => {
            return write_network_response(
                &mut send,
                role,
                &response,
                limits,
                config.operation_timeout,
                metrics,
                true,
            )
            .await;
        }
    };
    let result = async {
        write_network_response(
            &mut send,
            role,

            &protocol::Response::Acknowledged,
            limits,
            config.operation_timeout,
            metrics,
            false,
        )
        .await?;
        let mut decoder = protocol::NetworkFrameDecoder::new(limits);
        loop {
            tokio::select! {
                frame = read_next_network_frame(&mut receive, &mut decoder, config.operation_timeout) => {
                    let Some(frame) = frame? else { break };
                    let request = protocol::decode_request_frame(role, &frame)?;
                    metrics.add_wire_bytes(frame.encoded_len()?);
                    let close = matches!(request, protocol::Request::Close);
                    let response = service.snapshot_request(request).await;
                    write_network_response(
                        &mut send,
                        role,

                        &response,
                        limits,
                        config.operation_timeout,
                        metrics,
                        false,
                    ).await?;
                    if close { break; }
                }
                notification = notifications.next() => {
                    let Some(notification) = notification else { break };
                    write_network_response(
                        &mut send,
                        role,
                        &notification,
                        limits,
                        config.operation_timeout,
                        metrics,
                        false,
                    ).await?;
                }
            }
        }
        send.finish().await.map_err(transport_error)
    }
    .await;
    drop(notifications);
    result
}

/// Enforces demand sizing and drops any unprocessed batch suffix when the peer stops.
async fn dispatch_content(
    send: &mut impl SendStream,
    service: &dyn SeaConnectionService,
    request: protocol::Request,
    limits: protocol::Limits,
) -> Result<Option<crate::SeaContentStream>, WebTransportError> {
    let result = if let protocol::Request::PutNodes(nodes) = &request {
        let (count, _) = sea_core::node_batch::fitting_prefix(
            nodes.iter().map(|node| node.children().len()),
            limits.max_frame_bytes,
        )
        .map_err(protocol::ProtocolError::InvalidBatch)?;
        if count != nodes.len() {
            return Err(protocol::ProtocolError::FrameTooLarge.into());
        }
        tokio::select! {
            () = send.stopped() => return Ok(None),
            result = service.content_request(request) => result,
        }
    } else {
        service.content_request(request).await
    };
    Ok(Some(result.unwrap_or_else(|response| {
        Box::pin(stream::once(async move { response.into() }))
    })))
}

/// Keep a borrowed transport on this task while storage consumes an owned reader.
/// If admission rejects the upload, drain exactly this frame before allowing reuse.
async fn receive_upload(
    receive: &mut impl ReceiveStream,
    service: &dyn SeaConnectionService,
    upload: protocol::BlobUpload,
    operation_timeout: Duration,
) -> Result<crate::SeaContentStream, WebTransportError> {
    use tokio::io::AsyncWriteExt as _;
    const CHUNK: usize = 64 * 1024;
    let (reader, mut pipe) = tokio::io::duplex(CHUNK);
    let body = sea_core::BlobBody::Reader {
        length: upload.length as u64,
        reader: Box::pin(reader),
    };
    let pump = async move {
        let mut draining = pipe.write_all(&upload.prefix).await.is_err();
        let mut remaining = upload.length - upload.prefix.len();
        let mut buffer = vec![0; CHUNK];
        while remaining > 0 {
            let capacity = remaining.min(CHUNK);
            let count = timeout(operation_timeout, receive.read(&mut buffer[..capacity]))
                .await
                .map_err(|_| WebTransportError::Timeout)??
                .filter(|count| *count != 0)
                .ok_or(WebTransportError::Disconnected)?;
            if !draining {
                draining = pipe.write_all(&buffer[..count]).await.is_err();
            }
            remaining -= count;
        }
        Ok::<_, WebTransportError>(draining)
    };
    let store = async { Ok::<_, WebTransportError>(service.upload_blob(body).await) };
    let (drained, result) = tokio::try_join!(pump, store)?;
    match result {
        Ok(_) if drained => Err(transport_error(
            "upload acknowledged without consuming the body",
        )),
        Ok(responses) => Ok(responses),
        Err(response) => Ok(Box::pin(stream::once(async move { response.into() }))),
    }
}

async fn next_content_request(
    send: &mut impl SendStream,
    receive: &mut impl ReceiveStream,
    decoder: &mut protocol::NetworkFrameDecoder,
    service: &dyn SeaConnectionService,
    config: &TransportConfig,
    limits: protocol::Limits,
    metrics: &Metrics,
) -> Result<Option<crate::SeaContentStream>, WebTransportError> {
    loop {
        if let Some(frame) = decoder.next_frame()? {
            let request = protocol::decode_request_frame(protocol::StreamRole::Content, &frame)?;
            metrics.add_wire_bytes(frame.encoded_len()?);
            drop(frame);
            return dispatch_content(send, service, request, limits).await;
        }
        if let Some(upload) = decoder.take_blob_upload(256 * 1024)? {
            let bytes = upload.frame_bytes;
            let responses = tokio::select! {
                () = send.stopped() => return Ok(None),
                result = receive_upload(receive, service, upload, config.operation_timeout) => result?,
            };
            metrics.add_wire_bytes(bytes);
            return Ok(Some(responses));
        }
        if !read_frame_chunk(receive, decoder, config.operation_timeout).await? {
            return Ok(None);
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn serve_content_stream(
    mut send: impl SendStream,
    mut receive: impl ReceiveStream,
    service: Arc<dyn SeaConnectionService>,
    config: &TransportConfig,
    metrics: &Metrics,
    role: protocol::StreamRole,

    opening: protocol::Request,
) -> Result<(), WebTransportError> {
    let protocol::Request::OpenContentStream {
        limits: offered, ..
    } = &opening
    else {
        return Err(transport_error("expected content stream opening"));
    };
    let limits = config.limits().intersect(*offered);
    let response = service.open_content_stream(opening).await;
    write_network_response(
        &mut send,
        role,
        &response,
        limits,
        config.operation_timeout,
        metrics,
        false,
    )
    .await?;
    if matches!(response, protocol::Response::Error { .. }) {
        return send.finish().await.map_err(transport_error);
    }
    let mut decoder = protocol::NetworkFrameDecoder::new(limits);
    while let Some(responses) = next_content_request(
        &mut send,
        &mut receive,
        &mut decoder,
        service.as_ref(),
        config,
        limits,
        metrics,
    )
    .await?
    {
        let mut responses =
            prepare_demand_responses(responses, limits, config.operation_timeout).peekable();
        let mut sent_root = false;
        loop {
            let response = tokio::select! {
                biased;
                () = send.stopped() => return Ok(()),
                response = responses.next() => response,
            };
            let Some(response) = response else {
                break;
            };
            let (mut response, deadline) = response.inspect_err(|_| send.abort())?;
            let content = response.is_tree_item();
            if response.validate_frame(role, limits).is_err() {
                // Only the first root is mandatory. Later roots can be requested again
                // as the first root, and oversized prefetch must not fail the read.
                if sent_root && content {
                    break;
                }
                response = protocol::Response::Error {
                    kind: protocol::ErrorKind::Rejected,
                    message: "content item exceeds the configured frame limit".to_owned(),
                }
                .into();
            }
            sent_root = content;
            let terminal = matches!(
                response,
                crate::SeaContentResponse::Message(protocol::Response::Error { .. })
            );
            let writing = write_content_response(
                &mut send,
                role,
                response,
                limits,
                config.operation_timeout,
                deadline,
                metrics,
            );
            tokio::pin!(writing);
            if terminal {
                writing.await?;
            } else {
                // Preparation is bounded independently of a stalled network write.
                let next = std::pin::Pin::new(&mut responses);
                tokio::select! {
                    biased;
                    result = &mut writing => result?,
                    () = async { let _ = next.peek().await; } => writing.await?,
                }
            }
            if terminal {
                break;
            }
        }
        write_network_response(
            &mut send,
            role,
            &protocol::Response::ResponseComplete,
            limits,
            config.operation_timeout,
            metrics,
            false,
        )
        .await?;
    }
    send.finish().await.map_err(transport_error)
}

/// Prepares two demand items in order, collecting only reader bodies of at most 4 KiB.
///
/// Preparation shares the frame's deadline and existing filesystem-worker admission.
/// Dropping the stream cancels queued preparation; large bodies remain unread.
/// Opening delivery does not use this queue, so payload reads still wait for opening credit.
fn prepare_demand_responses(
    responses: crate::SeaContentStream,
    limits: protocol::Limits,
    operation_timeout: Duration,
) -> impl futures_util::Stream<
    Item = Result<(crate::SeaContentResponse, Option<Instant>), WebTransportError>,
> + Unpin {
    responses
        .map(move |response| async move {
            if matches!(&response, crate::SeaContentResponse::Blob { .. })
                && response
                    .validate_frame(protocol::StreamRole::Content, limits)
                    .is_ok()
                && let crate::SeaContentResponse::Blob {
                    id,
                    body:
                        sea_core::BlobBody::Reader {
                            length: length @ 0..=4096,
                            mut reader,
                        },
                } = response
            {
                let deadline = Instant::now() + operation_timeout;
                let mut bytes = vec![0; usize::try_from(length).expect("small body fits usize")];
                timeout_at(
                    deadline,
                    tokio::io::AsyncReadExt::read_exact(&mut reader, &mut bytes),
                )
                .await
                .map_err(|_| WebTransportError::Timeout)?
                .map_err(transport_error)?;
                return Ok((
                    crate::SeaContentResponse::Blob {
                        id,
                        body: sea_core::BlobBody::Bytes(bytes.into()),
                    },
                    Some(deadline),
                ));
            }
            Ok((response, None))
        })
        .buffered(2)
}

/// Keep the pending read and its deadline alive when another select branch wins.
fn incoming_frames(
    receive: impl ReceiveStream,
    limits: protocol::Limits,
    operation_timeout: Duration,
) -> impl futures_util::Stream<Item = Result<protocol::NetworkFrame, WebTransportError>> + Unpin {
    Box::pin(stream::try_unfold(
        (receive, protocol::NetworkFrameDecoder::new(limits)),
        move |(mut receive, mut decoder)| async move {
            let frame =
                read_next_network_frame(&mut receive, &mut decoder, operation_timeout).await?;
            Ok(frame.map(|frame| (frame, (receive, decoder))))
        },
    ))
}

async fn read_next_network_frame(
    receive: &mut impl ReceiveStream,
    decoder: &mut protocol::NetworkFrameDecoder,
    operation_timeout: Duration,
) -> Result<Option<protocol::NetworkFrame>, WebTransportError> {
    loop {
        if let Some(frame) = decoder.next_frame()? {
            return Ok(Some(frame));
        }
        if !read_frame_chunk(receive, decoder, operation_timeout).await? {
            return Ok(None);
        }
    }
}

async fn read_frame_chunk(
    receive: &mut impl ReceiveStream,
    decoder: &mut protocol::NetworkFrameDecoder,
    operation_timeout: Duration,
) -> Result<bool, WebTransportError> {
    let mut buffer = [0_u8; 8192];
    let read = receive.read(&mut buffer);
    let result = if decoder.has_partial_frame() {
        timeout(operation_timeout, read)
            .await
            .map_err(|_| WebTransportError::Timeout)?
    } else {
        read.await
    };
    let Some(count) = result.map_err(transport_error)? else {
        decoder.finish()?;
        return Ok(false);
    };
    decoder.push(&buffer[..count]);
    Ok(true)
}

async fn read_one_network_frame(
    receive: &mut impl ReceiveStream,
    prefix: [u8; 4],
    limits: protocol::Limits,
) -> Result<protocol::NetworkFrame, WebTransportError> {
    let mut decoder = protocol::NetworkFrameDecoder::new(limits);
    decoder.push(&prefix);
    loop {
        if let Some(frame) = decoder.next_frame()? {
            return Ok(frame);
        }
        let mut bytes = vec![0; decoder.next_read_size()?];
        receive
            .read_exact(&mut bytes)
            .await
            .map_err(transport_error)?;
        decoder.push(&bytes);
    }
}

#[allow(clippy::too_many_arguments)]
async fn write_network_response(
    send: &mut impl SendStream,
    role: protocol::StreamRole,

    response: &protocol::Response,
    limits: protocol::Limits,
    operation_timeout: Duration,
    metrics: &Metrics,
    finish: bool,
) -> Result<(), WebTransportError> {
    // QUIC writes and cached streams can both stay ready without spending Tokio's task budget.
    tokio::task::consume_budget().await;
    let encoded = protocol::encode_response_frame(role, response, limits)?;
    let result = timeout(operation_timeout, async {
        send.write_all(&encoded).await.map_err(transport_error)?;
        if finish {
            send.finish().await.map_err(transport_error)?;
        }
        Ok::<(), WebTransportError>(())
    })
    .await
    .map_err(|_| WebTransportError::Timeout)
    .and_then(std::convert::identity);
    if result.is_err() {
        send.abort();
    }
    result?;
    metrics.add_wire_bytes(encoded.len());
    Ok(())
}

/// Writes an exact body under one deadline; any partial-frame failure aborts this direction.
async fn write_content_response(
    send: &mut impl SendStream,
    role: protocol::StreamRole,
    response: crate::SeaContentResponse,
    limits: protocol::Limits,
    operation_timeout: Duration,
    prepared_deadline: Option<Instant>,
    metrics: &Metrics,
) -> Result<(), WebTransportError> {
    let (id, body) = match response {
        crate::SeaContentResponse::Blob { id, body } => (sea_core::BlobTreeId::from(id), body),
        crate::SeaContentResponse::Message(protocol::Response::BlobTree { id, payload }) => {
            (id, sea_core::BlobBody::Bytes(payload.into()))
        }
        crate::SeaContentResponse::Message(response) => {
            return write_network_response(
                send,
                role,
                &response,
                limits,
                operation_timeout,
                metrics,
                false,
            )
            .await;
        }
    };
    let prefix = protocol::encode_blob_tree_prefix(role, id, body.len(), limits)?;
    tokio::task::consume_budget().await;
    if prepared_deadline.is_some_and(|deadline| deadline <= Instant::now()) {
        send.abort();
        return Err(WebTransportError::Timeout);
    }
    let stopped = send.stopped();
    let deadline = prepared_deadline.unwrap_or_else(|| Instant::now() + operation_timeout);
    let result = timeout_at(deadline, async {
        tokio::select! {
            biased;
            () = stopped => Err(WebTransportError::Disconnected),
            result = async {
                tokio::io::AsyncWriteExt::write_all(send, prefix.as_bytes())
                    .await
                    .map_err(transport_error)?;
                body.copy_to(send).await.map_err(transport_error)?;
                tokio::io::AsyncWriteExt::flush(send).await.map_err(transport_error)?;
                Ok::<(), WebTransportError>(())
            } => result,
        }
    })
    .await
    .map_err(|_| WebTransportError::Timeout)
    .and_then(std::convert::identity);
    if result.is_err() {
        send.abort();
    }
    result?;
    metrics.add_wire_bytes(prefix.encoded_len());
    Ok(())
}

pub(crate) fn transport_error(error: impl std::fmt::Display) -> WebTransportError {
    WebTransportError::Transport(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Mutex, atomic::AtomicBool};
    use wtransport::ClientConfig;

    /// Records lifecycle callbacks and can reject an upload before reading its body.
    #[derive(Default)]
    struct AdmissionService {
        /// Reconnect-grace arguments in callback order.
        closures: Arc<Mutex<Vec<bool>>>,
        tasks: Arc<Mutex<Vec<Option<tokio::task::Id>>>>,
    }

    impl SeaServiceHost for AdmissionService {
        fn connect(&self, _liveness: LivenessPolicy) -> Arc<dyn SeaConnectionService> {
            Arc::new(Self {
                closures: self.closures.clone(),
                tasks: self.tasks.clone(),
            })
        }
    }

    #[async_trait]
    impl SeaConnectionService for AdmissionService {
        async fn bind_session(
            self: Arc<Self>,
            _authority: &[u8],
        ) -> Result<Arc<dyn SeaConnectionService>, protocol::Response> {
            unreachable!("admission tests do not open Sea streams")
        }

        async fn connection_closed(&self, allow_reconnect_grace: bool) {
            self.closures.lock().unwrap().push(allow_reconnect_grace);
            self.tasks.lock().unwrap().push(tokio::task::try_id());
        }

        async fn open_event_stream(
            &self,
            _request: protocol::Request,
        ) -> Result<crate::SeaLoadStreams, protocol::Response> {
            unreachable!("admission tests do not open Sea streams")
        }

        async fn event_stream(
            &self,
            _resume_after: Option<u64>,
            _hint: protocol::LoadingHint,
        ) -> Result<crate::SeaLoadStreams, protocol::Response> {
            unreachable!("admission tests do not open Sea streams")
        }

        async fn author_request(&self, _request: protocol::Request) -> protocol::Response {
            unreachable!("admission tests do not open Sea streams")
        }

        async fn snapshot_stream(
            &self,
            _request: protocol::Request,
        ) -> Result<SeaResponseStream, protocol::Response> {
            unreachable!("admission tests do not open Sea streams")
        }

        async fn snapshot_request(&self, _request: protocol::Request) -> protocol::Response {
            unreachable!("admission tests do not open Sea streams")
        }

        async fn revoke_snapshot_publisher(&self) {}

        async fn open_content_stream(&self, _request: protocol::Request) -> protocol::Response {
            unreachable!("admission tests do not open Sea streams")
        }

        async fn upload_blob(
            &self,
            _body: sea_core::BlobBody,
        ) -> Result<crate::SeaContentStream, protocol::Response> {
            Err(protocol::Response::Error {
                kind: protocol::ErrorKind::Rejected,
                message: "upload refused".into(),
            })
        }

        async fn content_request(
            &self,
            _request: protocol::Request,
        ) -> Result<crate::SeaContentStream, protocol::Response> {
            unreachable!("admission tests do not open Sea streams")
        }
    }

    /// Supplies test-controlled chunks without network or filesystem timers.
    struct TestReceive(tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>);

    #[async_trait]
    impl ReceiveStream for TestReceive {
        async fn read(&mut self, buffer: &mut [u8]) -> Result<Option<usize>, WebTransportError> {
            Ok(self.0.recv().await.map(|bytes| {
                buffer[..bytes.len()].copy_from_slice(&bytes);
                bytes.len()
            }))
        }
    }

    /// Observes writes and exposes peer cancellation independently of response production.
    struct TestSend {
        writes: Arc<AtomicUsize>,
        /// Retains wire responses when ordering or acknowledgement timing is under test.
        responses: Option<tokio::sync::mpsc::UnboundedSender<Vec<u8>>>,
        stopped: watch::Receiver<bool>,
        /// Injects a response-write failure.
        fail: Arc<AtomicBool>,
        /// Records whether cleanup happened before or after send-side completion.
        finished: Arc<AtomicBool>,
    }

    impl tokio::io::AsyncWrite for TestSend {
        fn poll_write(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
            bytes: &[u8],
        ) -> std::task::Poll<std::io::Result<usize>> {
            if self.fail.load(Ordering::Relaxed) {
                return std::task::Poll::Ready(Err(std::io::ErrorKind::BrokenPipe.into()));
            }
            self.writes.fetch_add(1, Ordering::Relaxed);
            if let Some(responses) = &self.responses {
                responses.send(bytes.to_vec()).unwrap();
            }
            std::task::Poll::Ready(Ok(bytes.len()))
        }

        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Ready(Ok(()))
        }

        fn poll_shutdown(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            self.finished.store(true, Ordering::Relaxed);
            std::task::Poll::Ready(Ok(()))
        }
    }

    #[async_trait]
    impl SendStream for TestSend {
        async fn finish(&mut self) -> Result<(), WebTransportError> {
            self.finished.store(true, Ordering::Relaxed);
            Ok(())
        }

        fn stopped(&self) -> impl Future<Output = ()> + Send + 'static {
            let mut stopped = self.stopped.clone();
            async move {
                let _ = stopped.wait_for(|stopped| *stopped).await;
            }
        }

        fn abort(&mut self) {
            self.fail.store(true, Ordering::SeqCst);
        }
    }

    struct LoadHarness {
        requests: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
        responses: tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
        stop: watch::Sender<bool>,
        serving: tokio::task::JoinHandle<Result<(), WebTransportError>>,
        /// Observes an explicit physical abort rather than graceful completion.
        aborted: Arc<AtomicBool>,
    }

    impl LoadHarness {
        async fn start(events: SeaResponseStream, content: SeaResponseStream) -> Self {
            Self::start_bodies(events, Box::pin(content.map(Into::into))).await
        }

        /// Starts opening delivery without materializing the fixture's reader bodies.
        async fn start_bodies(events: SeaResponseStream, content: crate::SeaContentStream) -> Self {
            Self::start_bodies_with_timeout(
                events,
                content,
                TransportConfig::default().operation_timeout,
            )
            .await
        }

        /// Selects one deadline for fault tests without changing production limits.
        async fn start_bodies_with_timeout(
            events: SeaResponseStream,
            content: crate::SeaContentStream,
            operation_timeout: Duration,
        ) -> Self {
            let (requests, receive) = tokio::sync::mpsc::unbounded_channel();
            let (output, responses) = tokio::sync::mpsc::unbounded_channel();
            let (stop, stopped) = watch::channel(false);
            let aborted = Arc::new(AtomicBool::new(false));
            let send = TestSend {
                writes: Arc::new(AtomicUsize::new(0)),
                responses: Some(output),
                stopped,
                fail: aborted.clone(),
                finished: Arc::new(AtomicBool::new(false)),
            };
            let opening = protocol::Response::EventStreamOpened {
                limits: protocol::Limits::default(),
                session: 1,
                document: Vec::new(),
                authority: Vec::new(),
            };
            let serving = tokio::spawn(async move {
                serve_load_streams(
                    send,
                    TestReceive(receive),
                    crate::SeaLoadStreams {
                        events: Box::pin(stream::iter([opening]).chain(events)),
                        content,
                    },
                    &TransportConfig {
                        operation_timeout,
                        max_blob_frame_bytes: Some(8 * 1024 * 1024),
                        ..TransportConfig::default()
                    },
                    &Metrics::default(),
                )
                .await
            });
            let mut harness = Self {
                requests,
                responses,
                stop,
                serving,
                aborted,
            };
            assert!(matches!(
                harness.response().await,
                protocol::Response::EventStreamOpened { .. }
            ));
            harness
        }

        fn request(&self, request: &protocol::Request) {
            self.requests
                .send(
                    protocol::encode_request_frame(
                        protocol::StreamRole::Event,
                        request,
                        protocol::Limits::default(),
                    )
                    .unwrap(),
                )
                .unwrap();
        }

        async fn response(&mut self) -> protocol::Response {
            let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
            timeout(Duration::from_secs(1), async {
                loop {
                    if let Some(frame) = decoder.next_frame().unwrap() {
                        return protocol::decode_response_network_frame(
                            protocol::StreamRole::Event,
                            &frame,
                        )
                        .unwrap();
                    }
                    decoder.push(&self.responses.recv().await.unwrap());
                }
            })
            .await
            .unwrap()
        }

        async fn finish(self) {
            self.stop.send(true).unwrap();
            self.serving.await.unwrap().unwrap();
        }
    }

    fn load_progress() -> protocol::Response {
        protocol::Response::StreamProgress {
            previous: None,
            latest_known: None,
            status: protocol::StreamStatus::AwaitingNewItems,
        }
    }

    fn load_blob(bytes: usize) -> protocol::Response {
        protocol::Response::BlobTree {
            id: sea_core::BlobTreeId::from([0; 32]),
            payload: vec![0; bytes],
        }
    }

    /// Returns an indefinitely pending reader with observable poll and drop boundaries.
    fn pending_body(
        length: u64,
    ) -> (
        crate::SeaContentResponse,
        Arc<tokio::sync::Notify>,
        Arc<AtomicBool>,
    ) {
        /// Models filesystem admission without emitting any body bytes.
        struct PendingBody {
            /// Signals that collection is waiting on this source.
            polled: Arc<tokio::sync::Notify>,
            /// Observes cancellation of the owned source.
            dropped: Arc<AtomicBool>,
        }
        impl tokio::io::AsyncRead for PendingBody {
            fn poll_read(
                self: std::pin::Pin<&mut Self>,
                _: &mut std::task::Context<'_>,
                _: &mut tokio::io::ReadBuf<'_>,
            ) -> std::task::Poll<std::io::Result<()>> {
                self.polled.notify_one();
                std::task::Poll::Pending
            }
        }
        impl Drop for PendingBody {
            fn drop(&mut self) {
                self.dropped.store(true, Ordering::SeqCst);
            }
        }
        let polled = Arc::new(tokio::sync::Notify::new());
        let dropped = Arc::new(AtomicBool::new(false));
        let response = crate::SeaContentResponse::Blob {
            id: [0; 32],
            body: sea_core::BlobBody::Reader {
                length,
                reader: Box::pin(PendingBody {
                    polled: polled.clone(),
                    dropped: dropped.clone(),
                }),
            },
        };
        (response, polled, dropped)
    }

    #[tokio::test]
    async fn logical_cancellation_finishes_started_body_before_events_and_terminal_marker() {
        let (mut source, reader) = tokio::io::duplex(16);
        let body = crate::SeaContentResponse::Blob {
            id: [0; 32],
            body: sea_core::BlobBody::Reader {
                length: 3,
                reader: Box::pin(reader),
            },
        };
        let (queued, _, dropped) = pending_body(1);
        let (event, ready) = tokio::sync::oneshot::channel();
        let mut harness = LoadHarness::start_bodies(
            Box::pin(stream::once(async move { ready.await.unwrap() }).chain(stream::pending())),
            Box::pin(stream::iter([body, queued])),
        )
        .await;
        let prefix = harness.responses.recv().await.unwrap();
        event.send(load_progress()).unwrap();
        harness.request(&protocol::Request::CancelLoadContent);
        assert!(
            timeout(Duration::from_millis(20), harness.responses.recv())
                .await
                .is_err()
        );
        tokio::io::AsyncWriteExt::write_all(&mut source, b"abc")
            .await
            .unwrap();
        let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        decoder.push(&prefix);
        decoder.push(&harness.responses.recv().await.unwrap());
        assert_eq!(
            protocol::decode_response_network_frame(
                protocol::StreamRole::Event,
                &decoder.next_frame().unwrap().unwrap(),
            )
            .unwrap(),
            protocol::Response::BlobTree {
                id: sea_core::BlobTreeId::from([0; 32]),
                payload: b"abc".to_vec()
            }
        );
        let remaining = [harness.response().await, harness.response().await];
        assert!(remaining.contains(&load_progress()));
        assert!(remaining.contains(&protocol::Response::LoadContentComplete));
        assert!(dropped.load(Ordering::SeqCst));
        harness.finish().await;
    }

    #[tokio::test]
    async fn opening_peer_stop_aborts_a_started_pending_body() {
        let (body, polled, dropped) = pending_body(1);
        let harness =
            LoadHarness::start_bodies(Box::pin(stream::pending()), Box::pin(stream::iter([body])))
                .await;
        timeout(Duration::from_secs(1), polled.notified())
            .await
            .unwrap();
        harness.stop.send(true).unwrap();
        assert!(
            timeout(Duration::from_secs(1), harness.serving)
                .await
                .unwrap()
                .unwrap()
                .is_err()
        );
        assert!(dropped.load(Ordering::SeqCst));
        assert!(harness.aborted.load(Ordering::SeqCst));
    }

    #[tokio::test(start_paused = true)]
    async fn cancellation_does_not_restart_the_started_frame_deadline() {
        let (body, polled, dropped) = pending_body(1);
        let mut harness = LoadHarness::start_bodies_with_timeout(
            Box::pin(stream::pending()),
            Box::pin(stream::iter([body])),
            Duration::from_secs(10),
        )
        .await;
        polled.notified().await;
        let started = tokio::time::Instant::now();
        tokio::time::advance(Duration::from_secs(9)).await;
        harness.request(&protocol::Request::CancelLoadContent);
        assert!(matches!(
            harness.serving.await.unwrap(),
            Err(WebTransportError::Timeout)
        ));
        assert_eq!(started.elapsed(), Duration::from_secs(10));
        assert!(dropped.load(Ordering::SeqCst));
        assert!(harness.aborted.load(Ordering::SeqCst));
        let prefix = harness.responses.recv().await.unwrap();
        let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        decoder.push(&prefix);
        assert!(decoder.next_frame().unwrap().is_none());
        assert!(decoder.finish().is_err());
        assert!(harness.responses.recv().await.is_none());
    }

    #[tokio::test]
    async fn rejected_body_is_not_polled_or_partially_sent() {
        let (response, polled, dropped) = pending_body(u64::MAX);
        let (output, mut responses) = tokio::sync::mpsc::unbounded_channel();
        let (_stop, stopped) = watch::channel(false);
        let mut send = TestSend {
            writes: Arc::default(),
            responses: Some(output),
            stopped,
            fail: Arc::default(),
            finished: Arc::default(),
        };
        assert!(
            write_content_response(
                &mut send,
                protocol::StreamRole::Content,
                response,
                protocol::Limits::default(),
                Duration::from_secs(1),
                None,
                &Metrics::default()
            )
            .await
            .is_err()
        );
        assert_eq!(send.writes.load(Ordering::SeqCst), 0);
        assert!(dropped.load(Ordering::SeqCst));
        assert!(
            timeout(Duration::from_millis(10), polled.notified())
                .await
                .is_err()
        );
        assert!(!send.fail.load(Ordering::SeqCst));
        write_network_response(
            &mut send,
            protocol::StreamRole::Content,
            &protocol::Response::ResponseComplete,
            protocol::Limits::default(),
            Duration::from_secs(1),
            &Metrics::default(),
            false,
        )
        .await
        .unwrap();
        assert!(responses.recv().await.is_some());
    }

    #[tokio::test]
    async fn demand_body_failure_or_peer_stop_aborts_without_later_frames() {
        for cancel in [false, true] {
            let (pending, polled, dropped) = pending_body(8192);
            let first = if cancel {
                pending
            } else {
                crate::SeaContentResponse::Blob {
                    id: [0; 32],
                    body: sea_core::BlobBody::Reader {
                        length: 8192,
                        reader: Box::pin(std::io::Cursor::new(b"")),
                    },
                }
            };
            let (queued, queued_polled, queued_dropped) = pending_body(8192);
            let admitted = Arc::new(AtomicU64::new(0));
            let count = admitted.clone();
            let content = Box::pin(stream::iter([first, queued, load_blob(1).into()]).inspect(
                move |_| {
                    count.fetch_add(1, Ordering::SeqCst);
                },
            ));
            let service = Arc::new(StreamBindingProbe {
                admitted: Some(1),
                current: Arc::new(AtomicU64::new(1)),
                calls: Arc::default(),
                finished: Arc::default(),
                submissions: None,
                content: Arc::new(Mutex::new(Some(content))),
            });
            let (requests, receive) = tokio::sync::mpsc::unbounded_channel();
            let (output, responses) = tokio::sync::mpsc::unbounded_channel();
            let (stop, stopped) = watch::channel(false);
            let aborted = Arc::new(AtomicBool::new(false));
            let finished = Arc::new(AtomicBool::new(false));
            let send = TestSend {
                writes: Arc::default(),
                responses: Some(output),
                stopped,
                fail: aborted.clone(),
                finished: finished.clone(),
            };
            let role = protocol::StreamRole::Content;
            requests
                .send(
                    protocol::encode_request_frame(
                        role,
                        &protocol::Request::GetBlobTrees {
                            roots: vec![sea_core::BlobTreeId::from([0; 32])],
                            hint: protocol::LoadingHint::default(),
                        },
                        protocol::Limits::default(),
                    )
                    .unwrap(),
                )
                .unwrap();
            drop(requests);
            let serving = tokio::spawn(async move {
                serve_content_stream(
                    send,
                    TestReceive(receive),
                    service,
                    &TransportConfig::default(),
                    &Metrics::default(),
                    role,
                    protocol::Request::OpenContentStream {
                        limits: protocol::Limits::default(),
                        authority: Vec::new(),
                    },
                )
                .await
            });
            if cancel {
                timeout(Duration::from_secs(1), polled.notified())
                    .await
                    .unwrap();
                timeout(Duration::from_secs(1), async {
                    while admitted.load(Ordering::SeqCst) < 3 {
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .unwrap();
                assert_eq!(admitted.load(Ordering::SeqCst), 3);
                assert!(futures_util::poll!(Box::pin(queued_polled.notified())).is_pending());
                stop.send(true).unwrap();
            }
            assert!(
                timeout(Duration::from_secs(1), serving)
                    .await
                    .unwrap()
                    .unwrap()
                    .is_err()
            );
            assert!(queued_dropped.load(Ordering::SeqCst));
            assert_eq!(admitted.load(Ordering::SeqCst), if cancel { 3 } else { 2 });
            assert_partial_demand_frame(responses).await;
            assert!(aborted.load(Ordering::SeqCst));
            assert!(!finished.load(Ordering::SeqCst));
            assert!(!cancel || dropped.load(Ordering::SeqCst));
        }
    }

    #[tokio::test]
    async fn demand_preparation_overlaps_two_reads_and_cancels_both() {
        let (first, first_polled, first_dropped) = pending_body(4096);
        let (second, second_polled, second_dropped) = pending_body(4096);
        let (third, third_polled, third_dropped) = pending_body(4096);
        let mut prepared = prepare_demand_responses(
            Box::pin(stream::iter([first, second, third])),
            protocol::Limits::default(),
            Duration::from_secs(1),
        );
        assert!(futures_util::poll!(prepared.next()).is_pending());
        assert!(futures_util::poll!(Box::pin(first_polled.notified())).is_ready());
        assert!(futures_util::poll!(Box::pin(second_polled.notified())).is_ready());
        assert!(futures_util::poll!(Box::pin(third_polled.notified())).is_pending());
        drop(prepared);
        assert!(first_dropped.load(Ordering::SeqCst));
        assert!(second_dropped.load(Ordering::SeqCst));
        assert!(third_dropped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn demand_preparation_preserves_order_and_reports_short_reads() {
        let (mut source, reader) = tokio::io::duplex(16);
        let first = crate::SeaContentResponse::Blob {
            id: [0; 32],
            body: sea_core::BlobBody::Reader {
                length: 3,
                reader: Box::pin(reader),
            },
        };
        let second = crate::SeaContentResponse::Blob {
            id: [1; 32],
            body: sea_core::BlobBody::Reader {
                length: 4,
                reader: Box::pin(std::io::Cursor::new(b"bad")),
            },
        };
        let mut prepared = prepare_demand_responses(
            Box::pin(stream::iter([first, second])),
            protocol::Limits::default(),
            Duration::from_secs(1),
        );
        assert!(futures_util::poll!(prepared.next()).is_pending());
        tokio::io::AsyncWriteExt::write_all(&mut source, b"abc")
            .await
            .unwrap();
        let (first, deadline) = prepared.next().await.unwrap().unwrap();
        assert!(deadline.is_some());
        let crate::SeaContentResponse::Blob { id, body } = first else {
            panic!("expected a prepared blob");
        };
        assert_eq!(id, [0; 32]);
        assert!(matches!(body, sea_core::BlobBody::Bytes(_)));
        assert_eq!(body.collect().await.unwrap(), b"abc"[..]);
        assert!(prepared.next().await.unwrap().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn demand_preparation_timeout_releases_pending_reader() {
        let (response, _, dropped) = pending_body(1);
        let mut prepared = prepare_demand_responses(
            Box::pin(stream::iter([response])),
            protocol::Limits::default(),
            Duration::from_secs(1),
        );
        assert!(futures_util::poll!(prepared.next()).is_pending());
        tokio::time::advance(Duration::from_secs(2)).await;
        assert!(matches!(
            prepared.next().await.unwrap(),
            Err(WebTransportError::Timeout)
        ));
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[tokio::test(start_paused = true)]
    async fn prepared_deadline_survives_cooperative_yield() {
        for delay in [3, 6] {
            tokio::spawn(async move {
                let (response, _, dropped) = pending_body(1);
                let (output, mut responses) = tokio::sync::mpsc::unbounded_channel();
                let (_stop, stopped) = watch::channel(false);
                let writes = Arc::new(AtomicUsize::new(0));
                let mut send = TestSend {
                    writes: writes.clone(),
                    responses: Some(output),
                    stopped,
                    fail: Arc::default(),
                    finished: Arc::default(),
                };
                let started = Instant::now();
                let deadline = started + Duration::from_secs(5);
                let metrics = Metrics::default();
                let mut exhausted = false;
                for _ in 0..256 {
                    if futures_util::poll!(std::pin::pin!(tokio::task::consume_budget()))
                        .is_pending()
                    {
                        exhausted = true;
                        break;
                    }
                }
                assert!(exhausted);
                let mut writing = Box::pin(write_content_response(
                    &mut send,
                    protocol::StreamRole::Content,
                    response,
                    protocol::Limits::default(),
                    Duration::from_secs(5),
                    Some(deadline),
                    &metrics,
                ));
                assert!(futures_util::poll!(&mut writing).is_pending());
                assert_eq!(writes.load(Ordering::SeqCst), 0);
                tokio::time::advance(Duration::from_secs(delay)).await;
                assert!(matches!(writing.await, Err(WebTransportError::Timeout)));
                assert_eq!(started.elapsed(), Duration::from_secs(delay.max(5)));
                assert!(send.fail.load(Ordering::SeqCst));
                assert!(!send.finished.load(Ordering::SeqCst));
                assert!(dropped.load(Ordering::SeqCst));
                drop(send);
                if delay < 5 {
                    let mut decoder =
                        protocol::NetworkFrameDecoder::new(protocol::Limits::default());
                    decoder.push(&responses.recv().await.unwrap());
                    assert!(decoder.next_frame().unwrap().is_none());
                    assert!(decoder.finish().is_err());
                }
                assert!(responses.recv().await.is_none());
            })
            .await
            .unwrap();
        }
    }

    #[tokio::test]
    async fn demand_preparation_leaves_larger_bodies_unread() {
        let (response, polled, dropped) = pending_body(4097);
        let mut prepared = prepare_demand_responses(
            Box::pin(stream::iter([response])),
            protocol::Limits::default(),
            Duration::from_secs(1),
        );
        let (response, deadline) = prepared.next().await.unwrap().unwrap();
        assert!(deadline.is_none());
        assert!(futures_util::poll!(Box::pin(polled.notified())).is_pending());
        assert!(!dropped.load(Ordering::SeqCst));
        drop(response);
        assert!(dropped.load(Ordering::SeqCst));
    }

    /// Requires a successful bind followed only by an incomplete demand frame.
    async fn assert_partial_demand_frame(
        mut responses: tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
    ) {
        let mut messages = Vec::new();
        let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        while let Some(bytes) = responses.recv().await {
            decoder.push(&bytes);
            while let Some(frame) = decoder.next_frame().unwrap() {
                messages.push(
                    protocol::decode_response_network_frame(protocol::StreamRole::Content, &frame)
                        .unwrap(),
                );
            }
        }
        assert_eq!(messages, [protocol::Response::Acknowledged]);
        assert!(decoder.finish().is_err());
    }

    #[tokio::test]
    async fn load_byte_windows_are_independent_with_one_item_lookahead() {
        let polls = Arc::new(AtomicUsize::new(0));
        let content_polls = polls.clone();
        let mut harness = LoadHarness::start(
            Box::pin(stream::repeat(load_progress())),
            Box::pin(stream::repeat(load_blob(1)).inspect(move |_| {
                content_polls.fetch_add(1, Ordering::Relaxed);
            })),
        )
        .await;
        let mut events = 0;
        let mut content = 0;
        let event_charge = protocol::load_response_bytes(&load_progress());
        let content_charge = protocol::load_response_bytes(&load_blob(1));
        let event_count = protocol::LOAD_EVENT_WINDOW_BYTES / event_charge;
        let content_count = protocol::LOAD_CONTENT_WINDOW_BYTES / content_charge;
        for _ in 0..event_count + content_count {
            match harness.response().await {
                protocol::Response::BlobTree { .. } => content += 1,
                protocol::Response::StreamProgress { .. } => events += 1,
                response => panic!("unexpected response: {response:?}"),
            }
        }
        assert_eq!((events, content), (event_count, content_count));
        tokio::task::yield_now().await;
        assert_eq!(polls.load(Ordering::Relaxed), content_count as usize + 1);
        assert!(harness.responses.try_recv().is_err());
        harness.request(&protocol::Request::LoadCredit {
            content: false,
            bytes: event_charge,
        });
        assert!(matches!(
            harness.response().await,
            protocol::Response::StreamProgress { .. }
        ));
        assert_eq!(polls.load(Ordering::Relaxed), content_count as usize + 1);
        harness.request(&protocol::Request::LoadCredit {
            content: true,
            bytes: content_charge,
        });
        assert!(matches!(
            harness.response().await,
            protocol::Response::BlobTree { .. }
        ));
        harness.request(&protocol::Request::CancelLoadContent);
        assert_eq!(
            harness.response().await,
            protocol::Response::LoadContentComplete
        );
        harness.request(&protocol::Request::LoadCredit {
            content: false,
            bytes: event_charge,
        });
        assert!(matches!(
            harness.response().await,
            protocol::Response::StreamProgress { .. }
        ));
        harness.finish().await;
    }

    #[tokio::test]
    async fn cancelling_load_events_preserves_content() {
        let mut harness = LoadHarness::start(
            Box::pin(stream::pending()),
            Box::pin(stream::repeat(load_blob(1))),
        )
        .await;
        let charge = protocol::load_response_bytes(&load_blob(1));
        for _ in 0..protocol::LOAD_CONTENT_WINDOW_BYTES / charge {
            assert!(matches!(
                harness.response().await,
                protocol::Response::BlobTree { .. }
            ));
        }
        harness.request(&protocol::Request::CancelLoadEvents);
        harness.request(&protocol::Request::LoadCredit {
            content: true,
            bytes: charge,
        });
        assert!(matches!(
            harness.response().await,
            protocol::Response::BlobTree { .. }
        ));
        harness.request(&protocol::Request::CancelLoadContent);
        assert_eq!(
            harness.response().await,
            protocol::Response::LoadContentComplete
        );
        harness.serving.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn load_controls_reject_large_blob_headers_without_waiting_for_bodies() {
        let harness =
            LoadHarness::start(Box::pin(stream::pending()), Box::pin(stream::pending())).await;
        let mut header = (5_u32 * 1024 * 1024).to_be_bytes().to_vec();
        header.push(protocol::MessageKind::PutBlob.into());
        harness.requests.send(header).unwrap();
        assert!(matches!(
            timeout(Duration::from_secs(1), harness.serving)
                .await
                .unwrap()
                .unwrap(),
            Err(WebTransportError::SeaProtocol(
                protocol::ProtocolError::FrameTooLarge
            ))
        ));
    }

    #[tokio::test]
    async fn load_rejects_credit_not_previously_consumed() {
        for content in [false, true] {
            let mut harness =
                LoadHarness::start(Box::pin(stream::pending()), Box::pin(stream::pending())).await;
            harness.request(&protocol::Request::LoadCredit { content, bytes: 1 });
            assert!(matches!(
                harness.response().await,
                protocol::Response::Error {
                    kind: protocol::ErrorKind::Invalid,
                    ..
                }
            ));
            harness.serving.await.unwrap().unwrap();
        }
    }

    #[tokio::test]
    async fn small_nodes_complete_without_any_credit_roundtrip() {
        let mut harness = LoadHarness::start(
            Box::pin(stream::pending()),
            Box::pin(stream::iter((0..326).map(|_| {
                protocol::Response::BlobTree {
                    id: sea_core::BlobTreeId::from([0x80; 32]),
                    payload: vec![0; 64],
                }
            }))),
        )
        .await;
        for _ in 0..326 {
            assert!(matches!(
                harness.response().await,
                protocol::Response::BlobTree { .. }
            ));
        }
        assert_eq!(
            harness.response().await,
            protocol::Response::LoadContentComplete
        );
        harness.finish().await;
    }

    #[tokio::test]
    async fn large_content_waits_for_enough_bytes_not_just_any_credit() {
        let size = protocol::LOAD_CONTENT_MAX_ITEM_BYTES - 1024;
        let charge = protocol::load_response_bytes(&load_blob(size));
        let count = protocol::LOAD_CONTENT_WINDOW_BYTES / charge;
        let mut harness = LoadHarness::start(
            Box::pin(stream::pending()),
            Box::pin(stream::repeat(load_blob(size))),
        )
        .await;
        for _ in 0..count {
            assert!(matches!(
                harness.response().await,
                protocol::Response::BlobTree { .. }
            ));
        }
        let remaining = protocol::LOAD_CONTENT_WINDOW_BYTES - count * charge;
        let needed = charge - remaining;
        harness.request(&protocol::Request::LoadCredit {
            content: true,
            bytes: needed - 1,
        });
        assert!(
            timeout(Duration::from_millis(20), harness.responses.recv())
                .await
                .is_err()
        );
        harness.request(&protocol::Request::LoadCredit {
            content: true,
            bytes: 1,
        });
        assert!(matches!(
            harness.response().await,
            protocol::Response::BlobTree { .. }
        ));
        assert!(
            timeout(Duration::from_millis(20), harness.responses.recv())
                .await
                .is_err()
        );
        harness.finish().await;
    }

    #[tokio::test]
    async fn oversized_load_content_fails_once_without_ending_events() {
        let mut harness = LoadHarness::start(
            Box::pin(stream::repeat(load_progress())),
            Box::pin(stream::iter([load_blob(
                protocol::LOAD_CONTENT_MAX_ITEM_BYTES,
            )])),
        )
        .await;
        let mut errors = 0;
        let charge = protocol::load_response_bytes(&load_progress());
        for _ in 0..=protocol::LOAD_EVENT_WINDOW_BYTES / charge {
            match harness.response().await {
                protocol::Response::LoadContentError { .. } => errors += 1,
                protocol::Response::StreamProgress { .. } => {}
                response => panic!("unexpected response: {response:?}"),
            }
        }
        assert_eq!(errors, 1);
        harness.request(&protocol::Request::CancelLoadContent);
        harness.request(&protocol::Request::LoadCredit {
            content: false,
            bytes: charge,
        });
        assert!(matches!(
            harness.response().await,
            protocol::Response::StreamProgress { .. }
        ));
        harness.finish().await;
    }

    #[tokio::test]
    async fn oversized_load_descendant_truncates_without_ending_events() {
        let mut harness = LoadHarness::start(
            Box::pin(stream::repeat(load_progress())),
            Box::pin(stream::iter([
                load_blob(1),
                load_blob(protocol::LOAD_CONTENT_MAX_ITEM_BYTES),
                load_blob(2),
            ])),
        )
        .await;
        let mut root = false;
        let mut complete = false;
        let charge = protocol::load_response_bytes(&load_progress());
        for _ in 0..protocol::LOAD_EVENT_WINDOW_BYTES / charge + 2 {
            match harness.response().await {
                protocol::Response::BlobTree { payload, .. } => {
                    assert!(!root);
                    assert_eq!(payload.len(), 1);
                    root = true;
                }
                protocol::Response::LoadContentComplete => {
                    assert!(root);
                    assert!(!complete);
                    complete = true;
                }
                protocol::Response::StreamProgress { .. } => {}
                response => panic!("unexpected response: {response:?}"),
            }
        }
        assert!(root && complete);
        harness.request(&protocol::Request::LoadCredit {
            content: false,
            bytes: charge,
        });
        assert!(matches!(
            harness.response().await,
            protocol::Response::StreamProgress { .. }
        ));
        harness.finish().await;
    }

    #[tokio::test]
    async fn ready_responses_yield_to_other_work() {
        let (_stop, stopped) = watch::channel(false);
        let writes = Arc::new(AtomicUsize::new(0));
        let mut send = TestSend {
            writes: writes.clone(),
            responses: None,
            stopped,
            fail: Arc::new(AtomicBool::new(false)),
            finished: Arc::new(AtomicBool::new(false)),
        };
        let metrics = Metrics::default();
        tokio::join!(
            biased;
            async {
                for _ in 0..1024 {
                    write_network_response(
                        &mut send,
                        protocol::StreamRole::Author,
                        &protocol::Response::Acknowledged,
                        protocol::Limits::default(),
                        Duration::from_secs(5),
                        &metrics,
                        false,
                    ).await.unwrap();
                }
            },
            async {
                assert!(writes.load(Ordering::Relaxed) < 1024);
            },
        );
        assert_eq!(writes.load(Ordering::Relaxed), 1024);
    }

    /// Makes mutable connection routing distinguishable from a captured session dispatcher.
    struct StreamBindingProbe {
        /// Session captured by binding, or none for the mutable connection.
        admitted: Option<u64>,
        /// Replacement session selected by the connection.
        current: Arc<AtomicU64>,
        /// Session, request, and send-completion state observed at each dispatch.
        calls: Arc<Mutex<Vec<(u64, protocol::Request, bool)>>>,
        /// Independent transport observation used to check cleanup ordering.
        finished: Arc<AtomicBool>,
        /// Lets tests settle individual submissions independently of their first poll.
        submissions: Option<
            tokio::sync::mpsc::UnboundedSender<tokio::sync::oneshot::Sender<protocol::Response>>,
        >,
        /// Optional reader-backed demand response fixture.
        content: Arc<Mutex<Option<crate::SeaContentStream>>>,
    }

    impl StreamBindingProbe {
        /// Records the receiver's identity, not an identity supplied by the request.
        fn record(&self, request: protocol::Request) {
            let session = self
                .admitted
                .unwrap_or_else(|| self.current.load(Ordering::Relaxed));
            self.calls.lock().unwrap().push((
                session,
                request,
                self.finished.load(Ordering::Relaxed),
            ));
        }
    }

    #[async_trait]
    impl SeaConnectionService for StreamBindingProbe {
        async fn bind_session(
            self: Arc<Self>,
            authority: &[u8],
        ) -> Result<Arc<dyn SeaConnectionService>, protocol::Response> {
            if authority != b"probe" {
                return Err(protocol::Response::Error {
                    kind: protocol::ErrorKind::Rejected,
                    message: "invalid probe authority".to_owned(),
                });
            }
            Ok(Arc::new(Self {
                admitted: Some(self.current.load(Ordering::Relaxed)),
                current: self.current.clone(),
                calls: self.calls.clone(),
                finished: self.finished.clone(),
                submissions: self.submissions.clone(),
                content: self.content.clone(),
            }))
        }

        async fn connection_closed(&self, _allow_reconnect_grace: bool) {
            unreachable!("logical-stream tests do not close a physical connection")
        }

        async fn open_event_stream(
            &self,
            _request: protocol::Request,
        ) -> Result<crate::SeaLoadStreams, protocol::Response> {
            unreachable!("the probe supplies session identity without an event stream")
        }

        async fn event_stream(
            &self,
            _resume_after: Option<u64>,
            _hint: protocol::LoadingHint,
        ) -> Result<crate::SeaLoadStreams, protocol::Response> {
            unreachable!("the probe supplies session identity without an event stream")
        }

        async fn author_request(&self, request: protocol::Request) -> protocol::Response {
            let submit = matches!(request, protocol::Request::Submit { .. });
            self.record(request);
            if submit && let Some(submissions) = &self.submissions {
                let (complete, receipt) = tokio::sync::oneshot::channel();
                submissions.send(complete).unwrap();
                return receipt.await.unwrap();
            }
            protocol::Response::Acknowledged
        }

        async fn snapshot_stream(
            &self,
            request: protocol::Request,
        ) -> Result<SeaResponseStream, protocol::Response> {
            self.record(request);
            Ok(Box::pin(stream::pending()))
        }

        async fn snapshot_request(&self, request: protocol::Request) -> protocol::Response {
            self.record(request);
            protocol::Response::Acknowledged
        }

        async fn revoke_snapshot_publisher(&self) {
            unreachable!("logical-stream cleanup drops its lease, not connection participation")
        }

        async fn open_content_stream(&self, request: protocol::Request) -> protocol::Response {
            self.record(request);
            protocol::Response::Acknowledged
        }

        async fn content_request(
            &self,
            request: protocol::Request,
        ) -> Result<crate::SeaContentStream, protocol::Response> {
            self.record(request);
            if let Some(content) = self.content.lock().unwrap().take() {
                return Ok(content);
            }
            Ok(Box::pin(stream::once(async {
                protocol::Response::Acknowledged.into()
            })))
        }
    }

    /// Runs the real author loop with independently controlled admission, receipts, and output.
    struct AuthorHarness {
        /// Dropping the input models a clean receive EOF.
        requests: Option<tokio::sync::mpsc::UnboundedSender<Vec<u8>>>,
        /// Wire responses emitted by the transport.
        responses: tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
        /// A receipt controller for each first-polled submission.
        submissions:
            tokio::sync::mpsc::UnboundedReceiver<tokio::sync::oneshot::Sender<protocol::Response>>,
        /// Dispatch identity, request, and send-finish observations.
        calls: Arc<Mutex<Vec<(u64, protocol::Request, bool)>>>,
        /// High-water evidence from the production loop.
        metrics: Arc<Metrics>,
        /// Response-write failure injection.
        fail: Arc<AtomicBool>,
        /// Stream-owned task, including its authority cleanup.
        serving: tokio::task::JoinHandle<Result<(), WebTransportError>>,
    }

    impl AuthorHarness {
        /// Starts a bound author stream and consumes its opening acknowledgement.
        async fn start(config: TransportConfig) -> Self {
            let (requests, receive) = tokio::sync::mpsc::unbounded_channel();
            let (responses, output) = tokio::sync::mpsc::unbounded_channel();
            let (submissions, admitted) = tokio::sync::mpsc::unbounded_channel();
            let calls = Arc::new(Mutex::new(Vec::new()));
            let finished = Arc::new(AtomicBool::new(false));
            let metrics = Arc::new(Metrics::default());
            let fail = Arc::new(AtomicBool::new(false));
            let service = Arc::new(StreamBindingProbe {
                admitted: Some(1),
                current: Arc::new(AtomicU64::new(1)),
                calls: calls.clone(),
                finished: finished.clone(),
                submissions: Some(submissions),
                content: Arc::default(),
            });
            let send = TestSend {
                writes: Arc::new(AtomicUsize::new(0)),
                responses: Some(responses),
                stopped: watch::channel(false).1,
                fail: fail.clone(),
                finished,
            };
            let observations = metrics.clone();
            let serving = tokio::spawn(async move {
                serve_author_stream(
                    send,
                    TestReceive(receive),
                    service,
                    &config,
                    &observations,
                    protocol::StreamRole::Author,
                    protocol::Request::OpenAuthorStream {
                        authority: b"probe".to_vec(),
                    },
                )
                .await
            });
            let mut harness = Self {
                requests: Some(requests),
                responses: output,
                submissions: admitted,
                calls,
                metrics,
                fail,
                serving,
            };
            assert_eq!(harness.response().await, protocol::Response::Acknowledged);
            harness
        }

        /// Queues a complete request without awaiting a service receipt.
        fn request(&self, request: &protocol::Request) {
            self.requests
                .as_ref()
                .unwrap()
                .send(
                    protocol::encode_request_frame(
                        protocol::StreamRole::Author,
                        request,
                        protocol::Limits::default(),
                    )
                    .unwrap(),
                )
                .unwrap();
        }

        /// Awaits a first-polled submission, with a deadline that detects serial dispatch.
        async fn submission(&mut self) -> tokio::sync::oneshot::Sender<protocol::Response> {
            timeout(Duration::from_secs(1), self.submissions.recv())
                .await
                .unwrap()
                .unwrap()
        }

        /// Decodes the actual response bytes instead of trusting the fixture's intended value.
        async fn response(&mut self) -> protocol::Response {
            let bytes = timeout(Duration::from_secs(1), self.responses.recv())
                .await
                .unwrap()
                .unwrap();
            let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
            decoder.push(&bytes);
            let frame = decoder.next_frame().unwrap().unwrap();
            decoder.finish().unwrap();
            protocol::decode_response_network_frame(protocol::StreamRole::Author, &frame).unwrap()
        }
    }

    /// Supplies distinguishable, equally sized application submissions.
    fn author_submission(value: u8) -> protocol::Request {
        protocol::Request::Submit {
            reference: None,
            event: protocol::Event {
                payload: vec![value; 8],
                blob_tree: None,
            },
        }
    }

    #[tokio::test(start_paused = true)]
    async fn author_pipeline_bounds_admission_and_preserves_both_orders() {
        let bytes = protocol::encode_request_frame(
            protocol::StreamRole::Author,
            &author_submission(0),
            protocol::Limits::default(),
        )
        .unwrap()
        .len();
        for byte_bound in [false, true] {
            let config = TransportConfig {
                max_pending_author_requests: if byte_bound { 4 } else { 2 },
                max_frame_bytes: if byte_bound { 2 * bytes } else { 4096 },
                ..TransportConfig::default()
            };
            let mut harness = AuthorHarness::start(config).await;
            for value in 0..3 {
                harness.request(&author_submission(value));
            }
            let first = harness.submission().await;
            let second = harness.submission().await;
            second
                .send(protocol::Response::EventCommitted { position: 11 })
                .unwrap();
            tokio::task::yield_now().await;
            assert!(
                harness.responses.try_recv().is_err(),
                "no early or reordered acknowledgement"
            );
            assert!(
                harness.submissions.try_recv().is_err(),
                "completed suffix still consumes capacity"
            );
            first
                .send(protocol::Response::EventCommitted { position: 10 })
                .unwrap();
            assert_eq!(
                harness.response().await,
                protocol::Response::EventCommitted { position: 10 }
            );
            assert_eq!(
                harness.response().await,
                protocol::Response::EventCommitted { position: 11 }
            );
            let third = harness.submission().await;
            third
                .send(protocol::Response::EventCommitted { position: 12 })
                .unwrap();
            assert_eq!(
                harness.response().await,
                protocol::Response::EventCommitted { position: 12 }
            );
            drop(harness.requests.take());
            harness.serving.await.unwrap().unwrap();
            let calls = harness.calls.lock().unwrap();
            let submissions: Vec<_> = calls
                .iter()
                .filter_map(|(_, request, _)| match request {
                    protocol::Request::Submit { event, .. } => Some(event.payload[0]),
                    _ => None,
                })
                .collect();
            assert_eq!(submissions, [0, 1, 2]);
            assert_eq!(harness.metrics.snapshot().peak_pending_author_requests, 2);
            assert_eq!(
                harness.metrics.snapshot().peak_pending_author_bytes,
                2 * bytes
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn author_pipeline_drains_before_controls_and_clean_eof() {
        for ending in ["eof", "close", "membership"] {
            let mut harness = AuthorHarness::start(TransportConfig::default()).await;
            harness.request(&author_submission(0));
            harness.request(&author_submission(1));
            if ending == "membership" {
                harness.request(&protocol::Request::AnnounceMembership { metadata: vec![42] });
                harness.request(&author_submission(2));
            }
            if ending != "eof" {
                harness.request(&protocol::Request::Close);
                harness.request(&author_submission(3));
            }
            drop(harness.requests.take());
            let first = harness.submission().await;
            let second = harness.submission().await;
            first
                .send(protocol::Response::EventCommitted { position: 10 })
                .unwrap();
            assert_eq!(
                harness.response().await,
                protocol::Response::EventCommitted { position: 10 }
            );
            tokio::task::yield_now().await;
            assert_eq!(
                harness.calls.lock().unwrap().len(),
                3,
                "control or EOF overtook pending writes"
            );
            second
                .send(protocol::Response::EventCommitted { position: 11 })
                .unwrap();
            assert_eq!(
                harness.response().await,
                protocol::Response::EventCommitted { position: 11 }
            );
            if ending == "membership" {
                assert_eq!(harness.response().await, protocol::Response::Acknowledged);
                let third = harness.submission().await;
                {
                    let calls = harness.calls.lock().unwrap();
                    assert!(matches!(
                        calls[3].1,
                        protocol::Request::AnnounceMembership { .. }
                    ));
                    assert_eq!(calls[4].1, author_submission(2));
                }
                third
                    .send(protocol::Response::EventCommitted { position: 12 })
                    .unwrap();
                assert_eq!(
                    harness.response().await,
                    protocol::Response::EventCommitted { position: 12 }
                );
            }
            harness.serving.await.unwrap().unwrap();
            assert!(
                harness.submissions.try_recv().is_err(),
                "nothing may follow close"
            );
            assert!(
                harness
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|(_, request, finished)| {
                        matches!(request, protocol::Request::Close) && !finished
                    })
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn author_pipeline_errors_drop_pending_receipts_and_close_authority() {
        for failure in ["service", "write", "decode", "truncated", "cancel"] {
            let mut harness = AuthorHarness::start(TransportConfig::default()).await;
            harness.request(&author_submission(0));
            harness.request(&author_submission(1));
            let first = harness.submission().await;
            let second = harness.submission().await;
            match failure {
                "service" => first
                    .send(protocol::Response::Error {
                        kind: protocol::ErrorKind::Rejected,
                        message: "injected failure".to_owned(),
                    })
                    .unwrap(),
                "write" => {
                    harness.fail.store(true, Ordering::Relaxed);
                    first.send(protocol::Response::Acknowledged).unwrap();
                }
                "decode" => {
                    harness
                        .requests
                        .as_ref()
                        .unwrap()
                        .send(
                            protocol::encode_request_frame(
                                protocol::StreamRole::Snapshot,
                                &protocol::Request::LatestSnapshot,
                                protocol::Limits::default(),
                            )
                            .unwrap(),
                        )
                        .unwrap();
                }
                "truncated" => {
                    harness.requests.as_ref().unwrap().send(vec![0]).unwrap();
                    drop(harness.requests.take());
                }
                "cancel" => harness.serving.abort(),
                _ => unreachable!(),
            }
            let result = harness.serving.await;
            if failure == "cancel" {
                assert!(result.unwrap_err().is_cancelled());
            } else {
                assert_eq!(result.unwrap().is_ok(), failure == "service");
                assert!(matches!(
                    harness.calls.lock().unwrap().last().unwrap().1,
                    protocol::Request::Close
                ));
            }
            assert!(
                second.is_closed(),
                "{failure}: pending future must not outlive its stream"
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn author_receipts_do_not_restart_partial_frame_deadlines() {
        let mut harness = AuthorHarness::start(TransportConfig::default()).await;
        harness.request(&author_submission(0));
        let first = harness.submission().await;
        harness.requests.as_ref().unwrap().send(vec![0]).unwrap();
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(3)).await;
        first
            .send(protocol::Response::EventCommitted { position: 10 })
            .unwrap();
        harness.response().await;
        tokio::time::advance(Duration::from_secs(2)).await;
        assert!(matches!(
            harness.serving.await.unwrap(),
            Err(WebTransportError::Timeout)
        ));
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn logical_stream_dispatch_and_cleanup_keep_the_admitted_session() {
        for role in [
            protocol::StreamRole::Author,
            protocol::StreamRole::Content,
            protocol::StreamRole::Snapshot,
        ] {
            for ending in [
                "eof",
                "close",
                "truncated-frame",
                "decode-error",
                "write-error",
                "opening-write-error",
                "invalid-authority",
            ] {
                if role != protocol::StreamRole::Author
                    && ending != "eof"
                    && ending != "invalid-authority"
                {
                    continue;
                }
                let authority = if ending == "invalid-authority" {
                    b"invalid".to_vec()
                } else {
                    b"probe".to_vec()
                };
                let (opening, request) = match role {
                    protocol::StreamRole::Author => (
                        protocol::Request::OpenAuthorStream { authority },
                        protocol::Request::Submit {
                            reference: None,
                            event: protocol::Event {
                                payload: b"payload".to_vec(),
                                blob_tree: None,
                            },
                        },
                    ),
                    protocol::StreamRole::Content => (
                        protocol::Request::OpenContentStream {
                            authority,
                            limits: protocol::Limits::default(),
                        },
                        protocol::Request::PutBlob {
                            payload: b"payload".to_vec(),
                        },
                    ),
                    protocol::StreamRole::Snapshot => (
                        protocol::Request::OpenSnapshotStream {
                            authority,
                            participation: protocol::SnapshotParticipation::ClientSelected,
                        },
                        protocol::Request::LatestSnapshot,
                    ),
                    _ => unreachable!(),
                };
                let current = Arc::new(AtomicU64::new(1));
                let calls = Arc::new(Mutex::new(Vec::new()));
                let finished = Arc::new(AtomicBool::new(false));
                let service = Arc::new(StreamBindingProbe {
                    admitted: None,
                    current: current.clone(),
                    calls: calls.clone(),
                    finished: finished.clone(),
                    submissions: None,
                    content: Arc::default(),
                });
                let limits = protocol::Limits::default();
                let opening = protocol::encode_request_frame(role, &opening, limits).unwrap();
                let prefix = opening[..4].try_into().unwrap();
                let (requests, receive) = tokio::sync::mpsc::unbounded_channel();
                for byte in &opening[4..] {
                    requests.send(vec![*byte]).unwrap();
                }
                let (_stop, stopped) = watch::channel(false);
                let fail = Arc::new(AtomicBool::new(ending == "opening-write-error"));
                let writes = Arc::new(AtomicUsize::new(0));
                let config = TransportConfig::default();
                let metrics = Metrics::default();
                let serving = serve_network_stream(
                    TestSend {
                        writes: writes.clone(),
                        responses: None,
                        stopped,
                        fail: fail.clone(),
                        finished: finished.clone(),
                    },
                    TestReceive(receive),
                    prefix,
                    service,
                    &config,
                    &metrics,
                    None,
                );
                tokio::pin!(serving);
                if ending == "invalid-authority" {
                    serving.await.unwrap();
                    assert!(
                        calls.lock().unwrap().is_empty(),
                        "rejected opening entered session dispatch or cleanup"
                    );
                    continue;
                }
                if ending == "opening-write-error" {
                    assert!(serving.await.is_err());
                    let calls = calls.lock().unwrap();
                    assert_eq!(calls.len(), 2, "failed opening must dispatch cleanup");
                    assert_eq!(calls.last(), Some(&(1, protocol::Request::Close, false)));
                    assert!(!finished.load(Ordering::Relaxed));
                    continue;
                }
                // Fragmented openings can exhaust the cooperative budget across cases.
                tokio::task::yield_now().await;
                assert!(futures_util::poll!(&mut serving).is_pending());
                assert!(
                    writes.load(Ordering::Relaxed) > 0,
                    "opening must finish before replacement"
                );
                current.store(2, Ordering::Relaxed);
                let request = if ending == "close" {
                    protocol::Request::Close
                } else {
                    request
                };
                let mut encoded = protocol::encode_request_frame(role, &request, limits).unwrap();
                if ending == "truncated-frame" {
                    encoded.pop();
                } else if ending == "decode-error" {
                    encoded.truncate(5);
                    encoded[..4].copy_from_slice(&1_u32.to_be_bytes());
                }
                for byte in encoded {
                    requests.send(vec![byte]).unwrap();
                }
                drop(requests);
                fail.store(ending == "write-error", Ordering::Relaxed);
                let result = serving.await;
                assert_eq!(
                    result.is_err(),
                    matches!(ending, "truncated-frame" | "decode-error" | "write-error")
                );
                let calls = calls.lock().unwrap();
                assert!(
                    calls.len() >= 2,
                    "{role:?}/{ending}: operation or cleanup missing"
                );
                assert!(
                    calls.iter().all(|(session, _, _)| *session == 1),
                    "{role:?}/{ending}: {calls:?}"
                );
                if role == protocol::StreamRole::Author {
                    assert!(
                        calls.iter().any(|(_, request, after_finish)| {
                            matches!(request, protocol::Request::Close) && !*after_finish
                        }),
                        "{ending}: author cleanup must precede send completion"
                    );
                    assert_eq!(finished.load(Ordering::Relaxed), result.is_ok());
                    if ending == "truncated-frame" {
                        assert_eq!(
                            calls
                                .iter()
                                .filter(|(_, request, _)| {
                                    matches!(request, protocol::Request::Close)
                                })
                                .count(),
                            1,
                            "read failure must not dispatch duplicate cleanup"
                        );
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn rejected_streamed_upload_drains_only_its_remaining_body() {
        let role = protocol::StreamRole::Content;
        let limits = protocol::Limits::default();
        let frame = protocol::encode_request_frame(
            role,
            &protocol::Request::PutBlob {
                payload: vec![42; 300_000],
            },
            limits,
        )
        .unwrap();
        let next = protocol::encode_request_frame(role, &protocol::Request::LatestSnapshot, limits)
            .unwrap();
        let (requests, receive) = tokio::sync::mpsc::unbounded_channel();
        let mut receive = TestReceive(receive);
        let mut decoder = protocol::NetworkFrameDecoder::new(limits);
        decoder.push(&frame[..1024]);
        let upload = decoder.take_blob_upload(256 * 1024).unwrap().unwrap();
        for chunk in frame[1024..].chunks(8192) {
            requests.send(chunk.to_vec()).unwrap();
        }
        requests.send(next).unwrap();
        drop(requests);
        let budget = Duration::from_secs(1);
        let mut responses =
            receive_upload(&mut receive, &AdmissionService::default(), upload, budget)
                .await
                .unwrap();
        assert!(matches!(
            responses.next().await,
            Some(crate::SeaContentResponse::Message(
                protocol::Response::Error {
                    kind: protocol::ErrorKind::Rejected,
                    ..
                }
            ))
        ));
        let frame = read_next_network_frame(&mut receive, &mut decoder, budget)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            protocol::decode_request_frame(role, &frame).unwrap(),
            protocol::Request::LatestSnapshot
        );
    }

    #[tokio::test(start_paused = true)]
    async fn refused_upload_still_requires_a_complete_body_before_reuse() {
        for truncated in [true, false] {
            let (requests, receive) = tokio::sync::mpsc::unbounded_channel();
            if truncated {
                drop(requests);
            }
            let result = receive_upload(
                &mut TestReceive(receive),
                &AdmissionService::default(),
                protocol::BlobUpload {
                    length: 300_000,
                    prefix: vec![1],
                    frame_bytes: 300_008,
                },
                Duration::from_secs(1),
            )
            .await;
            if truncated {
                assert!(matches!(result, Err(WebTransportError::Disconnected)));
            } else {
                assert!(matches!(result, Err(WebTransportError::Timeout)));
            }
        }
    }

    #[tokio::test]
    async fn batch_rejects_an_unretrievable_suffix_before_dispatch() {
        let request = protocol::Request::PutNodes(vec![
            sea_core::BlobTreeNode::default(),
            sea_core::BlobTreeNode::new(vec![sea_core::BlobTreeId::from([0; 32]); 3]),
        ]);
        let wire = protocol::encode_request_frame(
            protocol::StreamRole::Content,
            &request,
            protocol::Limits::default(),
        )
        .unwrap();
        let (_stop, stopped) = watch::channel(false);
        let mut send = TestSend {
            writes: Arc::default(),
            responses: None,
            stopped,
            fail: Arc::default(),
            finished: Arc::default(),
        };
        // The complete request fits, but the second node's typed demand frame does not.
        // The admission probe panics if any prefix reaches content_request.
        let result = dispatch_content(
            &mut send,
            &AdmissionService::default(),
            request,
            protocol::Limits::uniform(wire.len()),
        )
        .await;
        assert!(matches!(
            result,
            Err(WebTransportError::SeaProtocol(
                protocol::ProtocolError::FrameTooLarge
            ))
        ));
    }

    #[tokio::test]
    async fn server_rejects_nodes_that_fit_only_the_publication_frame() {
        use sea_core::{
            BlobTreeNode, SeaArchive as _, SeaArchiveExt as _, storage::SeaStorage as _,
        };
        use sea_memory::MemoryStorage;
        use sea_sequencer::session::LocalSequencer;

        let (_, view) = MemoryStorage::new().create_view().await.unwrap();
        let sequencer = LocalSequencer::<MemoryStorage>::recover(view)
            .await
            .unwrap();
        let session = Arc::new(sequencer.open_session(None).await.unwrap());
        let leaf = session.put_blob(bytes::Bytes::new()).await.unwrap();
        let service = Arc::new(crate::SessionDispatcher::new(session.clone()));
        let role = protocol::StreamRole::Content;
        let accepted = BlobTreeNode::new(vec![leaf; 2]);
        let rejected = BlobTreeNode::new(vec![leaf; 3]);
        let config = TransportConfig {
            max_frame_bytes: protocol::encode_blob_tree_prefix(
                role,
                sea_core::BlobTreeId::from([0x80; 32]),
                accepted.encoded_len() as u64,
                protocol::Limits::default(),
            )
            .unwrap()
            .encoded_len(),
            ..TransportConfig::default()
        };
        let (requests, receive) = tokio::sync::mpsc::unbounded_channel();
        for node in [&accepted, &rejected] {
            // A peer with a higher limit can send both requests to this server.
            let frame = protocol::encode_request_frame(
                role,
                &protocol::Request::PutNode { node: node.clone() },
                protocol::Limits::default(),
            )
            .unwrap();
            assert!(frame.len() <= config.max_frame_bytes);
            requests.send(frame).unwrap();
        }
        drop(requests);
        let (_stop, stopped) = watch::channel(false);
        let result = serve_content_stream(
            TestSend {
                writes: Arc::new(AtomicUsize::new(0)),
                responses: None,
                stopped,
                fail: Arc::new(AtomicBool::new(false)),
                finished: Arc::new(AtomicBool::new(false)),
            },
            TestReceive(receive),
            service,
            &config,
            &Metrics::default(),
            role,
            protocol::Request::OpenContentStream {
                limits: protocol::Limits::default(),
                authority: Vec::new(),
            },
        )
        .await;
        assert!(matches!(
            result,
            Err(WebTransportError::SeaProtocol(
                protocol::ProtocolError::FrameTooLarge
            ))
        ));
        for (node, expected) in [(accepted, true), (rejected, false)] {
            assert_eq!(session.get_node(node.id()).await.is_ok(), expected);
        }
    }

    #[tokio::test]
    async fn idle_content_read_releases_its_stream_when_peer_cancels() {
        use sea_core::storage::SeaStorage as _;
        use sea_memory::MemoryStorage;
        use sea_sequencer::session::LocalSequencer;

        let (_, view) = MemoryStorage::new().create_view().await.unwrap();
        let sequencer = LocalSequencer::<MemoryStorage>::recover(view)
            .await
            .unwrap();
        let session = sequencer.open_session(None).await.unwrap();
        let service = Arc::new(crate::SessionDispatcher::new(Arc::new(session)));
        let (requests, receive) = tokio::sync::mpsc::unbounded_channel();
        requests
            .send(
                protocol::encode_request_frame(
                    protocol::StreamRole::Content,
                    &protocol::Request::Read {
                        after: None,
                        stop_after: None,
                    },
                    protocol::Limits::default(),
                )
                .unwrap(),
            )
            .unwrap();
        let (stop, stopped) = watch::channel(false);
        let writes = Arc::new(AtomicUsize::new(0));
        let config = TransportConfig::default();
        let metrics = Metrics::default();
        let serving = serve_content_stream(
            TestSend {
                writes: writes.clone(),
                responses: None,
                stopped,
                fail: Arc::new(AtomicBool::new(false)),
                finished: Arc::new(AtomicBool::new(false)),
            },
            TestReceive(receive),
            service,
            &config,
            &metrics,
            protocol::StreamRole::Content,
            protocol::Request::OpenContentStream {
                limits: protocol::Limits::default(),
                authority: Vec::new(),
            },
        );
        tokio::pin!(serving);
        assert!(futures_util::poll!(&mut serving).is_pending());
        assert!(writes.load(Ordering::Relaxed) > 1, "read must have started");
        stop.send_replace(true);
        assert!(matches!(
            futures_util::poll!(&mut serving),
            std::task::Poll::Ready(Ok(()))
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn idle_stream_outlives_operation_deadline() {
        let (sender, receiver) = tokio::sync::mpsc::unbounded_channel();
        let mut receive = TestReceive(receiver);
        let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        let reading = read_next_network_frame(&mut receive, &mut decoder, Duration::from_secs(5));
        tokio::pin!(reading);
        assert!(futures_util::poll!(&mut reading).is_pending());
        tokio::time::advance(Duration::from_secs(3600)).await;
        assert!(futures_util::poll!(&mut reading).is_pending());
        sender
            .send(
                protocol::encode_request_frame(
                    protocol::StreamRole::Author,
                    &protocol::Request::Close,
                    protocol::Limits::default(),
                )
                .unwrap(),
            )
            .unwrap();
        assert_eq!(
            reading.await.unwrap().unwrap().kind,
            protocol::MessageKind::Close
        );
    }

    #[tokio::test(start_paused = true)]
    async fn invalid_first_length_fails_without_waiting_for_more_bytes() {
        let (_sender, receiver) = tokio::sync::mpsc::unbounded_channel();
        let mut receive = TestReceive(receiver);
        let reading = read_one_network_frame(&mut receive, [0; 4], protocol::Limits::default());
        tokio::pin!(reading);
        assert!(matches!(
            futures_util::poll!(&mut reading),
            std::task::Poll::Ready(Err(_))
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn partial_frame_expires_after_operation_deadline() {
        let (sender, receiver) = tokio::sync::mpsc::unbounded_channel();
        let mut receive = TestReceive(receiver);
        let mut decoder = protocol::NetworkFrameDecoder::new(protocol::Limits::default());
        sender
            .send(vec![u8::from(protocol::MessageKind::Close)])
            .unwrap();
        let reading = read_next_network_frame(&mut receive, &mut decoder, Duration::from_secs(5));
        tokio::pin!(reading);
        assert!(futures_util::poll!(&mut reading).is_pending());
        tokio::time::advance(Duration::from_secs(6)).await;
        assert!(matches!(reading.await, Err(WebTransportError::Timeout)));
    }

    /// Creates a one-slot listener and a certificate-pinned client configuration.
    fn admission_fixture() -> (WebTransportServer, ClientConfig, Arc<AdmissionService>) {
        let identity = Identity::self_signed(["localhost", "127.0.0.1"]).unwrap();
        let certificate_hash = identity.certificate_chain().as_slice()[0].hash();
        let service = Arc::new(AdmissionService::default());
        let server = WebTransportServer::bind(
            "127.0.0.1:0".parse().unwrap(),
            identity,
            service.clone(),
            TransportConfig {
                max_connections: 1,
                operation_timeout: Duration::from_millis(500),
                ..TransportConfig::default()
            },
        )
        .unwrap();
        let client = ClientConfig::builder()
            .with_bind_default()
            .with_server_certificate_hashes([certificate_hash])
            .build();
        (server, client, service)
    }

    /// Completes QUIC without sending the HTTP/3 settings required for admission.
    async fn stalled_admission(
        address: SocketAddr,
        config: &ClientConfig,
    ) -> (wtransport::quinn::Endpoint, wtransport::quinn::Connection) {
        let mut endpoint =
            wtransport::quinn::Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
        endpoint.set_default_client_config(config.quic_config().clone());
        let connection = endpoint
            .connect(address, "localhost")
            .unwrap()
            .await
            .unwrap();
        (endpoint, connection)
    }

    #[tokio::test]
    async fn failed_admissions_release_capacity_and_preserve_listener() {
        let (server, config, service) = admission_fixture();
        let address = server.local_addr().unwrap();
        let shutdown = server.shutdown_handle();
        let measurements = server.measurement_handle();
        let serving = tokio::spawn(server.serve_until_shutdown());
        let exercise = async {
            let (_raw_endpoint, stalled) = stalled_admission(address, &config).await;
            timeout(Duration::from_secs(2), stalled.closed())
                .await
                .expect("deadline must close the stalled transport");

            let (_aborted_endpoint, aborted) = stalled_admission(address, &config).await;
            aborted.close(wtransport::quinn::VarInt::from_u32(0), b"abandon handshake");

            let client = Endpoint::client(config).unwrap();
            assert!(
                client
                    .connect(format!("https://{address}/forbidden"))
                    .await
                    .is_err()
            );
            let connected = client
                .connect(format!("https://{address}/sea"))
                .await
                .unwrap();
            assert_eq!(measurements.snapshot().connection_cleanups, 3);
            assert_eq!(*service.closures.lock().unwrap(), [false, false, false]);
            assert_eq!(measurements.snapshot().active_connections, 1);
            connected.close(VarInt::from_u32(0), b"finished");
            shutdown
                .shutdown(ShutdownMode::Drain {
                    timeout: Duration::from_secs(2),
                })
                .unwrap();
        };
        timeout(Duration::from_secs(5), exercise).await.unwrap();
        assert_eq!(
            serving.await.unwrap().unwrap().disposition,
            ShutdownDisposition::Drained
        );
        assert_eq!(measurements.snapshot().connection_cleanups, 4);
    }

    #[tokio::test]
    async fn shutdown_cancels_pending_admission_without_reconnect_grace() {
        for mode in [
            ShutdownMode::Immediate,
            ShutdownMode::Drain {
                timeout: Duration::ZERO,
            },
        ] {
            let (server, config, service) = admission_fixture();
            let address = server.local_addr().unwrap();
            let shutdown = server.shutdown_handle();
            let measurements = server.measurement_handle();
            let serving = tokio::spawn(server.serve_until_shutdown());
            let (_endpoint, _connection) = stalled_admission(address, &config).await;
            shutdown.shutdown(mode).unwrap();
            let outcome = timeout(Duration::from_secs(2), serving)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(outcome.disposition, ShutdownDisposition::Cancelled);
            assert_eq!(outcome.owned_connections, 1);
            assert_eq!(outcome.cancelled_connections, 1);
            assert_eq!(measurements.snapshot().connection_cleanups, 1);
            assert_eq!(*service.closures.lock().unwrap(), [false]);
        }
    }

    #[tokio::test]
    async fn connections_run_in_independent_owned_tasks() {
        let (mut server, config, service) = admission_fixture();
        server.config.max_connections = 2;
        let address = server.local_addr().unwrap();
        let shutdown = server.shutdown_handle();
        let serving = tokio::spawn(server.serve_until_shutdown());
        let listener_task = serving.id();
        let client = Endpoint::client(config).unwrap();
        let exercise = async {
            let first = client
                .connect(format!("https://{address}/sea"))
                .await
                .unwrap();
            let second = client
                .connect(format!("https://{address}/sea"))
                .await
                .unwrap();
            first.close(VarInt::from_u32(0), b"finished");
            second.close(VarInt::from_u32(0), b"finished");
            shutdown
                .shutdown(ShutdownMode::Drain {
                    timeout: Duration::from_secs(2),
                })
                .unwrap();
            assert_eq!(
                serving.await.unwrap().unwrap().disposition,
                ShutdownDisposition::Drained
            );
        };
        timeout(Duration::from_secs(5), exercise).await.unwrap();
        let tasks = service.tasks.lock().unwrap();
        assert_eq!(tasks.len(), 2);
        assert!(tasks.iter().all(Option::is_some));
        assert_ne!(tasks[0], Some(listener_task));
        assert_ne!(tasks[1], Some(listener_task));
        assert_ne!(tasks[0], tasks[1]);
    }

    #[tokio::test]
    async fn cancellation_joins_tasks_and_does_not_repeat_completed_cleanup() {
        let service = Arc::new(AdmissionService::default());
        let metrics = Arc::new(Metrics::default());
        let mut connections = JoinSet::new();
        let mut services = BTreeMap::new();
        for id in 1..=2 {
            services.insert(id, service.clone() as Arc<dyn SeaConnectionService>);
        }
        let (completed, completion) = tokio::sync::oneshot::channel();
        let task_service = service.clone();
        let task_metrics = metrics.clone();
        connections.spawn(async move {
            task_service.connection_closed(false).await;
            task_metrics.record_connection_cleanup();
            completed.send(()).unwrap();
            (1, Ok(()))
        });
        completion.await.unwrap();
        connections.spawn(std::future::pending());
        cancel_connections(&mut connections, services, &metrics)
            .await
            .unwrap();
        assert!(connections.is_empty());
        assert_eq!(*service.closures.lock().unwrap(), [false, false]);
        assert_eq!(metrics.snapshot().connection_cleanups, 2);
    }

    #[tokio::test]
    async fn cancellation_reports_panics_and_releases_their_services() {
        let service = Arc::new(AdmissionService::default());
        let metrics = Metrics::default();
        let mut connections = JoinSet::new();
        let (started, start) = tokio::sync::oneshot::channel();
        connections.spawn(async move {
            started.send(()).unwrap();
            panic!("injected connection task failure");
        });
        start.await.unwrap();
        let services = BTreeMap::from([(1, service.clone() as Arc<dyn SeaConnectionService>)]);
        let result = cancel_connections(&mut connections, services, &metrics).await;
        assert!(matches!(result, Err(WebTransportError::Transport(_))));
        assert!(connections.is_empty());
        assert_eq!(*service.closures.lock().unwrap(), [false]);
        assert_eq!(metrics.snapshot().connection_cleanups, 1);
    }

    /// Supplies storage settlement outcomes without involving a real network connection.
    struct FlushService {
        /// Fails immediately when set; otherwise leaves accepted storage work pending.
        fail: bool,
    }

    #[async_trait]
    impl SeaServiceHost for FlushService {
        fn connect(&self, _liveness: LivenessPolicy) -> Arc<dyn SeaConnectionService> {
            unreachable!("flush tests do not open connections")
        }

        async fn flush(&self) -> Result<(), WebTransportError> {
            if self.fail {
                Err(WebTransportError::StorageShutdown(
                    "injected failure".into(),
                ))
            } else {
                std::future::pending().await
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn storage_flush_timeout_and_failure_never_report_drained() {
        for fail in [false, true] {
            let (mut server, _, _) = admission_fixture();
            server.service = Arc::new(FlushService { fail });
            let mode = ShutdownMode::Drain {
                timeout: Duration::from_secs(1),
            };
            server.shutdown_handle().shutdown(mode).unwrap();
            check_flush_result(server.serve_until_shutdown().await, fail);
            #[cfg(feature = "websocket-stream")]
            {
                let socket = crate::WebSocketServer::bind(
                    "127.0.0.1:0".parse().unwrap(),
                    Arc::new(FlushService { fail }),
                    TransportConfig::default(),
                    vec!["http://localhost".into()],
                )
                .await
                .unwrap();
                socket.shutdown_handle().shutdown(mode).unwrap();
                check_flush_result(socket.serve_until_shutdown().await, fail);
            }
        }
    }

    /// Neither listener can report persistence solely because no connection remains.
    fn check_flush_result(result: Result<ShutdownOutcome, WebTransportError>, fail: bool) {
        if fail {
            assert!(matches!(result, Err(WebTransportError::StorageShutdown(_))));
        } else {
            assert_eq!(result.unwrap().disposition, ShutdownDisposition::Cancelled);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "run by the browser harness after building the test-only WASM fixture"]
    async fn browser_disconnect_and_drop_release_capacity() {
        std::env::var("SEA_BROWSER_LIFECYCLE_WASM")
            .expect("browser harness must provide the generated lifecycle fixture directory");
        let identity = Identity::self_signed(["localhost", "127.0.0.1"]).unwrap();
        let hash = identity.certificate_chain().as_slice()[0]
            .hash()
            .fmt(wtransport::tls::Sha256DigestFmt::DottedHex)
            .replace(':', "");
        let closures = Arc::new(Mutex::new(Vec::new()));
        let server = WebTransportServer::bind(
            "127.0.0.1:0".parse().unwrap(),
            identity,
            Arc::new(AdmissionService {
                closures,
                tasks: Arc::default(),
            }),
            TransportConfig {
                max_connections: 1,
                liveness: LivenessPolicy {
                    inactivity_timeout: Duration::from_secs(120),
                    ..LivenessPolicy::default()
                },
                ..TransportConfig::default()
            },
        )
        .unwrap();
        let url = format!("https://{}/sea", server.local_addr().unwrap());
        let shutdown = server.shutdown_handle();
        let measurements = server.measurement_handle();
        let serving = tokio::spawn(server.serve_until_shutdown());
        let output = tokio::task::spawn_blocking(move || {
            std::process::Command::new("node")
                .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
                .args([
                    "tests/webtransport-browser/run-headless.mjs",
                    "tests/webtransport-browser",
                    &url,
                    &hash,
                ])
                .env_remove("SEA_WEBSOCKET_STREAM")
                .env_remove("SEA_ORDINARY_WEBSOCKET")
                .env_remove("SEA_BROWSER_HTTP_PORT")
                .output()
                .unwrap()
        })
        .await
        .unwrap();
        let cleanup = timeout(Duration::from_secs(2), async {
            while measurements.snapshot().active_connections != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await;
        let observed = measurements.snapshot();
        shutdown.shutdown(ShutdownMode::Immediate).unwrap();
        serving.await.unwrap().unwrap();
        println!("{}", String::from_utf8_lossy(&output.stdout));
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        cleanup.unwrap();
        assert_eq!(observed.connection_cleanups, 4);
        assert_eq!(observed.peak_active_connections, 1);
        assert_eq!(observed.active_connections, 0);
    }
}
