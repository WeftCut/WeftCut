//! D3D11 devices for exercising a source through its public handle.

use std::os::windows::io::{AsRawHandle, OwnedHandle};
use weftcut_d3d::{luid_string, KeyedMutexGuard};
use windows::{
    core::Interface,
    Win32::{
        Foundation::HANDLE,
        Graphics::{
            Direct3D11::{ID3D11Device1, ID3D11Texture2D},
            Dxgi::{
                CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_NOT_FOUND,
            },
        },
    },
};

/// Return DXGI adapter LUIDs paired with the software flag.
pub fn adapters() -> Vec<(String, bool)> {
    let mut result = Vec::new();
    // SAFETY: DXGI owns the returned interfaces until their Rust wrappers
    // drop. Each query uses a live factory or adapter on this thread.
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().unwrap();
        for i in 0.. {
            match factory.EnumAdapters1(i) {
                Ok(a) => {
                    let d = a.GetDesc1().unwrap();
                    let software = d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0;
                    result.push((luid_string(d.AdapterLuid), software));
                }
                Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(e) => panic!("{e}"),
            }
        }
    }
    result
}

/// Open the supplied NT texture on a second device and hold key zero
/// during the callback. Panics on device, import or key failure.
pub fn with_shared_key(luid: &str, handle: &OwnedHandle, run: impl FnOnce()) {
    let device: ID3D11Device1 = super::d3d11va::create_device(luid).unwrap().cast().unwrap();
    // SAFETY: the caller lends a live NT handle. This test thread owns
    // the new device, opened resource and mutex until after release.
    unsafe {
        let opened: ID3D11Texture2D = device
            .OpenSharedResource1(HANDLE(handle.as_raw_handle()))
            .unwrap();
        let mutex = opened.cast().unwrap();
        let guard = KeyedMutexGuard::acquire(&mutex, 0, 30_000).unwrap();
        run();
        guard.release().unwrap();
    }
}
