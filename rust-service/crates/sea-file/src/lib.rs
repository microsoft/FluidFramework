#![doc = include_str!("../README.md")]

mod atomic_file;
mod blob_reader;
mod common;
mod journal;

pub mod buffered;

pub mod durable;

pub mod pressure;

pub use buffered::FileStorage;
pub use durable::DurableStorage;
pub use storage::{FileBlobs, FileEvents, FileHandle, FileSnapshots, FileStorageError};

pub mod storage;
