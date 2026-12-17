//! WeftCut native decode component (`@weftcut/native-decode`): the optional
//! preview-decode runtime (SW libavcodec lane everywhere, D3D11 GPU lane on
//! Windows) plus the cross-platform export-decode lane (`export_sw`). Lazily
//! required by Electron main; absence must never affect `@weftcut/core`. See
//! docs/adr/0030, docs/adr/0033, and docs/preview.md §Decode engine.

mod backend;
mod carrier;
mod color;
mod export_sw;
mod media_time;
#[cfg(windows)]
mod preview_gpu;
mod preview_sw;
mod recover;
mod seek_retry;
#[cfg(test)]
mod test_wait;

#[cfg(all(windows, feature = "native-video"))]
pub mod video;

#[cfg(all(test, feature = "native-video"))]
mod video_copy_test;
