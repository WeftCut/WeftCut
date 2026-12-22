//! Owner-thread conversion from a D3D11VA array slice to a keyed RGBA8 texture.

use super::{check, d3d11va, Cancel, Error, Frame, Kind, Operation, Pixel, Stream};
use std::os::windows::io::{BorrowedHandle, OwnedHandle};
use weftcut_color::{Conversion, HLSL};
use weftcut_d3d::{AcquireError, KeyedMutexGuard, SharedTexture};
use windows::{
    core::{s, PCSTR},
    Win32::Graphics::{
        Direct3D::{
            Fxc::{D3DCompile, D3DCOMPILE_OPTIMIZATION_LEVEL3},
            ID3DBlob, D3D11_SRV_DIMENSION_TEXTURE2D, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST,
        },
        Direct3D11::*,
        Dxgi::Common::*,
    },
};

impl Stream {
    /// Call once immediately after open_d3d11. Allocate one shared texture
    /// at the Info extent and return an independently owned NT handle.
    /// Requires even, positive dimensions and NV12 decoder surfaces. Other
    /// layouts fail with Open / Negotiation. Supply the resolved source
    /// conversion. The texture has no picture until materialise_shared succeeds.
    pub fn enable_shared(
        &mut self,
        conversion: Conversion,
        cancel: &Cancel,
    ) -> Result<OwnedHandle, Error> {
        if self.info.pixel_format != Some(Pixel::D3D11)
            || self.info.surface_format != Some(Pixel::NV12)
        {
            return Err(Error::failed(
                Operation::Open,
                Kind::Negotiation,
                format!(
                    "expected D3D11 NV12, received {:?} {:?}",
                    self.info.pixel_format, self.info.surface_format
                ),
            ));
        }
        let (w, h) = (self.info.width, self.info.height);
        let first = self
            .pending
            .as_ref()
            .ok_or_else(|| descriptor("expected the primed frame"))?;
        if self.shared.is_some()
            || w == 0
            || h == 0
            || w % 2 != 0
            || h % 2 != 0
            || (first.video.width(), first.video.height()) != (w, h)
        {
            return Err(descriptor(
                "shared input already configured or invalid extent",
            ));
        }
        check(cancel)?;
        let surface = d3d11va::surface(first)?;
        let shared = Shared::new(surface.device, w, h, conversion)?;
        // SAFETY: SharedTexture owns a valid NT handle through duplication.
        let handle = unsafe { BorrowedHandle::borrow_raw(shared.target.handle().0) }
            .try_clone_to_owned()
            .map_err(open_error)?;
        check(cancel)?;
        self.shared = Some(Box::new(shared));
        Ok(handle)
    }

    /// Replace the enabled texture with this stream's selected picture.
    /// The result is opaque full-range BT.709 RGB with BT.1886 transfer in
    /// DXGI_FORMAT_R8G8B8A8_UNORM. Read under key zero and release to zero
    /// before the next materialisation. A cancelled wait preserves position
    /// and contents. A completed write returns success even if cancelled.
    pub fn materialise_shared(&mut self, frame: &Frame, cancel: &Cancel) -> Result<(), Error> {
        self.validate_selection(frame, cancel)?;
        let shared = self.shared.as_ref().ok_or_else(|| {
            Error::failed(
                Operation::Convert,
                Kind::Descriptor,
                "shared input is not enabled",
            )
        })?;
        shared.write(d3d11va::surface(frame)?, cancel)
    }
}

fn descriptor(detail: &str) -> Error {
    Error::failed(Operation::Open, Kind::Descriptor, detail)
}

fn open_error(e: impl ToString) -> Error {
    Error::failed(Operation::Open, Kind::Surface, e.to_string())
}

fn transfer(e: impl ToString) -> Error {
    Error::failed(Operation::Transfer, Kind::Surface, e.to_string())
}

fn compile(source: &str, entry: PCSTR, profile: PCSTR) -> Result<ID3DBlob, Error> {
    let mut code = None;
    // SAFETY: source supplies exactly its byte length. Both names are static
    // NUL-terminated literals and the output slot takes the blob reference.
    unsafe {
        D3DCompile(
            source.as_ptr().cast(),
            source.len(),
            None,
            None,
            None,
            entry,
            profile,
            D3DCOMPILE_OPTIMIZATION_LEVEL3,
            0,
            &mut code,
            None,
        )
        .map_err(open_error)?;
    }
    code.ok_or_else(|| open_error("missing shader bytecode"))
}

fn bytecode(blob: &ID3DBlob) -> &[u8] {
    // SAFETY: D3DCompile's successful blob owns these contiguous bytes
    // for the entire borrow. Nothing mutates the blob while creating shaders.
    unsafe { std::slice::from_raw_parts(blob.GetBufferPointer().cast(), blob.GetBufferSize()) }
}

pub(super) struct Shared {
    pub(super) target: SharedTexture,
    region: D3D11_BOX,
    staging: ID3D11Texture2D,
    planes: [Option<ID3D11ShaderResourceView>; 2],
    rtv: ID3D11RenderTargetView,
    vs: ID3D11VertexShader,
    ps: ID3D11PixelShader,
    sampler: ID3D11SamplerState,
}

impl Shared {
    fn new(device: &ID3D11Device, w: u32, h: u32, conversion: Conversion) -> Result<Self, Error> {
        let source = format!("{}\n{HLSL}", conversion.hlsl_defines());
        let vertex = compile(&source, s!("vs_main"), s!("vs_5_0"))?;
        let pixel = compile(&source, s!("ps_main"), s!("ps_5_0"))?;
        // SAFETY: the primed frame retains this owner-thread device.
        // All resource descriptions and shader blobs live through creation,
        // and each output slot takes its own device-dependent reference.
        unsafe {
            let target = SharedTexture::create(device, w, h, DXGI_FORMAT_R8G8B8A8_UNORM)
                .map_err(open_error)?;
            let mut rtv = None;
            device
                .CreateRenderTargetView(target.texture(), None, Some(&mut rtv))
                .map_err(open_error)?;
            // Decoder-only array slices cannot provide shader views.
            // Stage just the visible rectangle in a private GPU texture.
            let mut staging = None;
            device
                .CreateTexture2D(
                    &D3D11_TEXTURE2D_DESC {
                        Width: w,
                        Height: h,
                        MipLevels: 1,
                        ArraySize: 1,
                        Format: DXGI_FORMAT_NV12,
                        SampleDesc: DXGI_SAMPLE_DESC {
                            Count: 1,
                            Quality: 0,
                        },
                        BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
                        Usage: D3D11_USAGE_DEFAULT,
                        ..Default::default()
                    },
                    None,
                    Some(&mut staging),
                )
                .map_err(open_error)?;
            let staging = staging.ok_or_else(|| open_error("missing NV12 texture"))?;
            let view = |format| {
                let mut srv = None;
                device
                    .CreateShaderResourceView(
                        &staging,
                        Some(&D3D11_SHADER_RESOURCE_VIEW_DESC {
                            Format: format,
                            ViewDimension: D3D11_SRV_DIMENSION_TEXTURE2D,
                            Anonymous: D3D11_SHADER_RESOURCE_VIEW_DESC_0 {
                                Texture2D: D3D11_TEX2D_SRV {
                                    MostDetailedMip: 0,
                                    MipLevels: 1,
                                },
                            },
                        }),
                        Some(&mut srv),
                    )
                    .map_err(open_error)?;
                srv.ok_or_else(|| open_error("missing NV12 plane view"))
            };
            let mut vs = None;
            let mut ps = None;
            let mut sampler = None;
            device
                .CreateVertexShader(bytecode(&vertex), None, Some(&mut vs))
                .map_err(open_error)?;
            device
                .CreatePixelShader(bytecode(&pixel), None, Some(&mut ps))
                .map_err(open_error)?;
            device
                .CreateSamplerState(
                    &D3D11_SAMPLER_DESC {
                        Filter: D3D11_FILTER_MIN_MAG_MIP_POINT,
                        AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
                        AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
                        AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
                        MaxAnisotropy: 1,
                        ComparisonFunc: D3D11_COMPARISON_NEVER,
                        ..Default::default()
                    },
                    Some(&mut sampler),
                )
                .map_err(open_error)?;
            Ok(Self {
                target,
                region: D3D11_BOX {
                    right: w,
                    bottom: h,
                    back: 1,
                    ..Default::default()
                },
                planes: [
                    Some(view(DXGI_FORMAT_R8_UNORM)?),
                    Some(view(DXGI_FORMAT_R8G8_UNORM)?),
                ],
                staging,
                rtv: rtv.ok_or_else(|| open_error("missing shared target view"))?,
                vs: vs.ok_or_else(|| open_error("missing vertex shader"))?,
                ps: ps.ok_or_else(|| open_error("missing pixel shader"))?,
                sampler: sampler.ok_or_else(|| open_error("missing point sampler"))?,
            })
        }
    }

    fn write(&self, src: d3d11va::Surface<'_>, cancel: &Cancel) -> Result<(), Error> {
        let locked = src.hw.lock()?;
        let context = locked.context;
        // SAFETY: the validated selection pins this stream's device and
        // NV12 slice. The owner holds FFmpeg's lock across all context calls
        // and key zero through submission of the shared write.
        unsafe {
            let guard = loop {
                // AcquireSync's smallest positive wait gives cancellation
                // a checkpoint without spinning or imposing a deadline.
                match KeyedMutexGuard::acquire(self.target.mutex(), 0, 1) {
                    Ok(guard) => break guard,
                    Err(AcquireError::Timeout) => {
                        src.device.GetDeviceRemovedReason().map_err(transfer)?;
                        check(cancel)?;
                    }
                    Err(e) => return Err(transfer(e)),
                }
            };
            context.CopySubresourceRegion(
                &self.staging,
                0,
                0,
                0,
                0,
                src.texture,
                src.slice,
                Some(&self.region),
            );
            context.VSSetShader(&self.vs, None);
            context.PSSetShader(&self.ps, None);
            context.PSSetShaderResources(0, Some(&self.planes));
            context.PSSetSamplers(0, Some(&[Some(self.sampler.clone())]));
            context.OMSetRenderTargets(Some(&[Some(self.rtv.clone())]), None);
            context.RSSetViewports(Some(&[D3D11_VIEWPORT {
                Width: self.region.right as f32,
                Height: self.region.bottom as f32,
                MaxDepth: 1.,
                ..Default::default()
            }]));
            context.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            #[cfg(test)]
            super::tests::intercept(super::tests::Call::Draw, None);
            context.Draw(3, 0);
            context.OMSetRenderTargets(Some(&[None]), None);
            context.PSSetShaderResources(0, Some(&[None, None]));
            context.Flush();
            guard.release().map_err(transfer)?;
            src.device.GetDeviceRemovedReason().map_err(transfer)
        }
    }
}
