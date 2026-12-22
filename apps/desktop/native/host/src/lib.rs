//! Desktop sources for the playback engine.
#![forbid(unsafe_code)]
#![deny(missing_docs)]

mod decoder;
pub use decoder::DecoderFactory;

pub mod wire;

pub mod transport;

pub mod worker;
