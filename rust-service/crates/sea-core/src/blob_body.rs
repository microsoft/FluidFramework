//! Owned immutable blob bodies with an exact transfer extent.

use std::{io, pin::Pin};

use bytes::Bytes;
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};

/// Distinguishes failure to read an incoming body from a publication failure.
#[derive(Debug)]
pub enum BlobUploadError<E> {
    /// The input ended early or failed before publication.
    Read(io::Error),
    /// The underlying operation failed, possibly after committing.
    Source(E),
}

impl<E> From<io::Error> for BlobUploadError<E> {
    fn from(error: io::Error) -> Self {
        Self::Read(error)
    }
}

impl<E: std::fmt::Display> std::fmt::Display for BlobUploadError<E> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Read(error) => write!(f, "blob input: {error}"),
            Self::Source(error) => error.fmt(f),
        }
    }
}

impl<E: std::error::Error + 'static> std::error::Error for BlobUploadError<E> {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Read(error) => Some(error),
            Self::Source(error) => Some(error),
        }
    }
}

impl<E: crate::ClassifiedError> crate::ClassifiedError for BlobUploadError<E> {
    fn kind(&self) -> crate::ErrorKind {
        match self {
            Self::Read(_) => crate::ErrorKind::Unavailable,
            Self::Source(error) => error.kind(),
        }
    }
}

impl<E> BlobUploadError<E> {
    /// Preserves input errors across backend and session adapters.
    pub fn map_source<F>(self, map: impl FnOnce(E) -> F) -> BlobUploadError<F> {
        match self {
            Self::Read(error) => BlobUploadError::Read(error),
            Self::Source(error) => BlobUploadError::Source(map(error)),
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
/// An owned native reader; filesystem implementations retain their own admission and leases.
pub type BlobReader = Pin<Box<dyn AsyncRead + Send + 'static>>;
#[cfg(target_arch = "wasm32")]
/// An owned browser-local reader, without a native thread-safety requirement.
pub type BlobReader = Pin<Box<dyn AsyncRead + 'static>>;

/// Immutable bytes or an owned reader whose declared extent bounds every transfer.
///
/// Opening errors retain the source API's error type. Errors while consuming a reader are I/O
/// errors; a short body is [`io::ErrorKind::UnexpectedEof`].
/// Dropping a body stops further reads, but already-dispatched filesystem work may still own
/// resources until it completes. Transport callers must finish or abort an already-started frame.
pub enum BlobBody {
    /// Already resident immutable content; cloning the bytes does not copy their payload.
    Bytes(Bytes),
    /// An independent reader positioned at the first payload byte.
    Reader {
        /// Exact payload extent, excluding any storage or transport header.
        length: u64,
        /// Owns its source and any lease needed while reading.
        reader: BlobReader,
    },
}

impl BlobBody {
    /// Returns the declared payload length without reading the source.
    #[must_use]
    pub fn len(&self) -> u64 {
        match self {
            Self::Bytes(bytes) => bytes.len() as u64,
            Self::Reader { length, .. } => *length,
        }
    }

    /// Reports whether the declared payload extent is empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Writes exactly the declared extent without probing trailing source bytes.
    ///
    /// # Errors
    /// Returns source/writer errors or unexpected EOF. Cancellation may leave partial output;
    /// callers must not reuse a partially written framed stream.
    pub async fn copy_to<W: AsyncWrite + Unpin + ?Sized>(self, writer: &mut W) -> io::Result<u64> {
        match self {
            Self::Bytes(bytes) => {
                writer.write_all(&bytes).await?;
                Ok(bytes.len() as u64)
            }
            Self::Reader { length, reader } => {
                let copied = tokio::io::copy(&mut reader.take(length), writer).await?;
                if copied != length {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "blob body ended before its declared length",
                    ));
                }
                Ok(copied)
            }
        }
    }

    /// Materializes the declared extent for callers that require owned bytes.
    ///
    /// # Errors
    /// Returns an error for an unrepresentable length, source failure, or short body.
    pub async fn collect(self) -> io::Result<Bytes> {
        if let Self::Bytes(bytes) = self {
            return Ok(bytes);
        }
        usize::try_from(self.len()).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "blob length exceeds address space",
            )
        })?;
        let mut bytes = Vec::new();
        self.copy_to(&mut bytes).await?;
        Ok(bytes.into())
    }
}

impl From<Bytes> for BlobBody {
    fn from(bytes: Bytes) -> Self {
        Self::Bytes(bytes)
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bounds_reader_extent_and_rejects_short_bodies() {
        let body = BlobBody::Reader {
            length: 3,
            reader: Box::pin(std::io::Cursor::new(b"abc-extra")),
        };
        assert_eq!(body.collect().await.unwrap(), b"abc"[..]);
        let body = BlobBody::Reader {
            length: 4,
            reader: Box::pin(std::io::Cursor::new(b"abc")),
        };
        assert_eq!(
            body.collect().await.unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
    }

    #[tokio::test]
    async fn empty_extent_never_polls_the_reader() {
        /// Fails if an empty transfer tries to probe the source.
        struct Unreadable;
        impl AsyncRead for Unreadable {
            fn poll_read(
                self: Pin<&mut Self>,
                _: &mut std::task::Context<'_>,
                _: &mut tokio::io::ReadBuf<'_>,
            ) -> std::task::Poll<io::Result<()>> {
                panic!("an empty body must not read its source");
            }
        }
        let body = BlobBody::Reader {
            length: 0,
            reader: Box::pin(Unreadable),
        };
        assert!(body.collect().await.unwrap().is_empty());
    }
}
