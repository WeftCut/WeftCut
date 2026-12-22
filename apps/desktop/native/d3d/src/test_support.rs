//! Test-only helpers for the tests, here and in the decode addon, that need a
//! real D3D11 device. Built for this crate's own tests and, through the
//! `test-support` feature, for the decode crate's; never in an addon.

/// Set to `1` and a hardware test that finds no hardware fails instead of
/// skipping. For the pre-release run on a GPU machine (docs/agents/testing.md
/// § Hardware run before a release); CI never sets it, its Windows runner has
/// no GPU.
pub const REQUIRE_HW_ENV: &str = "WEFTCUT_REQUIRE_HW";

/// A hardware test found no `missing` on this host: says so and lets the test
/// return, or panics naming it when `WEFTCUT_REQUIRE_HW=1`.
pub fn skip_without_hardware(missing: &str) {
    if std::env::var(REQUIRE_HW_ENV).is_ok_and(|v| v == "1") {
        panic!("{REQUIRE_HW_ENV}=1, but this host has no {missing}");
    }
    eprintln!("skipping: no {missing} on this host");
}

use crate::{handle_from_bytes, handle_to_bytes, KeyedMutexGuard, SharedTexture};
use windows::{
    core::{Error, Interface, Result},
    Win32::{
        Foundation::{CompareObjectHandles, E_INVALIDARG, HMODULE},
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_UNKNOWN,
            Direct3D11::*,
            Dxgi::{Common::DXGI_FORMAT_R8G8B8A8_UNORM, CreateDXGIFactory1, IDXGIFactory1},
        },
    },
};

fn device(luid: &str) -> Result<ID3D11Device1> {
    // SAFETY: DXGI returns owned references. The adapter outlives the device
    // creation call, which writes only the supplied device output.
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
        for i in 0..=u32::MAX {
            let adapter = factory.EnumAdapters1(i)?;
            if crate::luid_string(adapter.GetDesc1()?.AdapterLuid) != luid {
                continue;
            }
            let mut created = None;
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut created),
                None,
                None,
            )?;
            return created
                .ok_or_else(|| Error::from_hresult(E_INVALIDARG))?
                .cast();
        }
    }
    Err(Error::from_hresult(E_INVALIDARG))
}

/// An application's keyed output textures on one D3D11 device.
pub struct Pool {
    device: ID3D11Device1,
    textures: Vec<SharedTexture>,
}
impl Pool {
    /// Create a pool on the quoted compositor adapter.
    pub fn new(luid: &str, size: (u32, u32), count: u16) -> Self {
        let device = device(luid).unwrap();
        let textures = (0..count)
            .map(|_| {
                // SAFETY: this test thread owns the device and its textures.
                unsafe {
                    SharedTexture::create(&device, size.0, size.1, DXGI_FORMAT_R8G8B8A8_UNORM)
                }
                .unwrap()
            })
            .collect();
        Self { device, textures }
    }
    fn texture(&self, index: u16) -> &SharedTexture {
        self.textures
            .get(usize::from(index))
            .expect("output index outside pool")
    }
    /// Numeric NT handle in this process, valid while the pool lives.
    pub fn value(&self, index: u16) -> u64 {
        u64::from_le_bytes(handle_to_bytes(self.texture(index).handle()))
    }
    /// Does this possibly reused local handle still name this exact texture?
    pub fn names(&self, index: u16, value: u64) -> bool {
        let Some(candidate) = handle_from_bytes(&value.to_le_bytes()) else {
            return false;
        };
        // SAFETY: the pool keeps the witness live. Windows compares object
        // identities without taking ownership of either handle.
        unsafe { CompareObjectHandles(self.texture(index).handle(), candidate).as_bool() }
    }
    /// Hold key zero for one consumer operation, including on early exit.
    pub fn with_key<T>(&self, index: u16, f: impl FnOnce() -> T) -> T {
        // SAFETY: the pool owns the texture on the calling device thread.
        let key =
            unsafe { KeyedMutexGuard::acquire(self.texture(index).mutex(), 0, 30_000) }.unwrap();
        let result = f();
        key.release().unwrap();
        result
    }
    /// Read tightly packed RGBA8 under the consumer key, respecting row pitch.
    pub fn read(&self, index: u16) -> Vec<u8> {
        self.with_key(index, || {
            let texture = self.texture(index);
            let desc = D3D11_TEXTURE2D_DESC {
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0.unsigned_abs(),
                MiscFlags: 0,
                ..texture.desc()
            };
            let row = usize::try_from(desc.Width).unwrap().checked_mul(4).unwrap();
            let rows = usize::try_from(desc.Height).unwrap();
            let mut bytes = Vec::with_capacity(row.checked_mul(rows).unwrap());
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            // SAFETY: both resources have matching descriptors on this thread's
            // device. The key excludes writes. A successful read map exposes
            // Height rows at RowPitch spacing until Unmap. Copy only live
            // pixel bytes, leaving potentially uninitialized padding untouched.
            unsafe {
                let mut staging = None;
                self.device
                    .CreateTexture2D(&desc, None, Some(&mut staging))
                    .unwrap();
                let staging = staging.unwrap();
                let ctx = self.device.GetImmediateContext().unwrap();
                ctx.CopyResource(&staging, texture.texture());
                ctx.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .unwrap();
                let pitch = usize::try_from(mapped.RowPitch).unwrap();
                assert!(pitch >= row);
                for y in 0..rows {
                    let offset = y.checked_mul(pitch).unwrap();
                    bytes.extend_from_slice(std::slice::from_raw_parts(
                        mapped.pData.cast::<u8>().add(offset),
                        row,
                    ));
                }
                ctx.Unmap(&staging, 0);
            }
            bytes
        })
    }
}

/// Local handle value for comparing object identity after a worker operation.
pub fn value(handle: &std::os::windows::io::OwnedHandle) -> u64 {
    use std::os::windows::io::AsRawHandle;
    u64::from_le_bytes(handle_to_bytes(windows::Win32::Foundation::HANDLE(
        handle.as_raw_handle(),
    )))
}
