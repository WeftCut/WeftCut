//! WeftCut native decode component (`@weftcut/native-decode`): the optional
//! preview-decode runtime (SW libavcodec lane everywhere, D3D11 GPU lane on
//! Windows) plus the cross-platform export-decode lane (`export_sw`). Lazily
//! required by Electron main; absence must never affect `@weftcut/core`. See
//! docs/adr/0030, docs/adr/0033, and docs/preview.md §Decode engine.

mod backend;
mod carrier;
mod export_sw;
#[cfg(windows)]
mod preview_gpu;
mod preview_sw;
mod recover;
#[cfg(test)]
mod test_wait;

#[napi_derive::napi]
pub fn configure_decode_threads(threads: u32) {
    weftcut_media::software::configure_decode_threads(threads);
}

#[napi_derive::napi]
pub fn decode_memory_mib(path: String) -> napi::Result<u32> {
    weftcut_media::software::decode_memory_mib(&path).map_err(napi::Error::from_reason)
}
