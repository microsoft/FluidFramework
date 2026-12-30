//! Atomic whole-value publication for small document metadata and immutable content.
//!
//! Metadata carries a checksum. Content does not, because its file name is its hash.
//!
//! Callers must serialize writes to each destination because they share a fixed `.pending` path.

use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

use sea_core::BlobId;

use crate::journal::FileStorageError;

/// Appends a suffix without replacing the destination's existing extension.
fn pending(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".pending");
    PathBuf::from(name)
}

/// Reads only the published [`Value::Metadata`];
/// incomplete unpublished replacements are ignored.
pub(crate) fn read_checked(path: &Path) -> Result<Option<Vec<u8>>, FileStorageError> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if bytes.len() < 32 || checksum(&bytes[32..]) != bytes[..32] {
        return Err(FileStorageError::Corrupt("atomic value checksum"));
    }
    Ok(Some(bytes[32..].to_vec()))
}

/// Hashes a metadata value for detection of incomplete or damaged files.
fn checksum(value: &[u8]) -> [u8; 32] {
    *BlobId::for_bytes(value).as_bytes()
}

/// The file format determines whether staging adds a checksum.
#[derive(Clone, Copy)]
pub(crate) enum Value<'a> {
    /// Raw bytes identified by the file name.
    Content(&'a [u8]),
    /// A checkpoint or journal cursor prefixed with its checksum.
    Metadata(&'a [u8]),
}

/// Atomically replaces the published value and reports all write failures as uncertain.
/// Durable mode synchronizes the staged file before rename and its parent directory afterward.
pub(crate) fn write(path: &Path, value: Value<'_>, durable: bool) -> Result<(), FileStorageError> {
    let result = (|| -> std::io::Result<()> {
        let temporary = pending(path);
        let file = stage(path, value)?;
        if durable {
            file.sync_all()?;
        }
        fs::rename(temporary, path)?;
        if durable {
            File::open(path.parent().ok_or(std::io::ErrorKind::InvalidInput)?)?.sync_all()?;
        }
        Ok(())
    })();
    result.map_err(|_| FileStorageError::Ambiguous)
}

/// Writes staging bytes without synchronizing or publishing them.
pub(crate) fn stage(path: &Path, value: Value<'_>) -> std::io::Result<File> {
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(pending(path))?;
    let bytes = match value {
        Value::Content(bytes) => bytes,
        Value::Metadata(bytes) => {
            file.write_all(&checksum(bytes))?;
            bytes
        }
    };
    file.write_all(bytes)?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn torn_unpublished_values_never_replace_the_published_state() {
        let root = std::env::temp_dir().join(format!("sea-atomic-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("checkpoint");
        write(&path, Value::Metadata(b"previous"), true).unwrap();
        let mut replacement = checksum(b"replacement").to_vec();
        replacement.extend_from_slice(b"replacement");
        for length in 0..=replacement.len() {
            fs::write(pending(&path), &replacement[..length]).unwrap();
            assert_eq!(read_checked(&path).unwrap().unwrap(), b"previous");
        }
        fs::rename(pending(&path), &path).unwrap();
        assert_eq!(read_checked(&path).unwrap().unwrap(), b"replacement");
        fs::remove_dir_all(root).unwrap();
    }
}
