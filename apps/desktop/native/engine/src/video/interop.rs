//! D3D11VA conversion and synchronized copies on the wgpu DX12 queue.

use super::{Result, Surface};
use crate::{
    BindError, CopyError, EndReason, Input, OutputFormat, Picture, Source, SourceError,
    SourceFailure, SourceFailureKind, SourcePhase, Target,
};
use std::os::windows::io::{AsRawHandle, BorrowedHandle};
use weftcut_d3d::{luid_string, KeyedMutexGuard};
use weftcut_video::compositor::wgpu::{self, hal::api::Dx12, *};
use windows::{
    core::Interface,
    Win32::Graphics::{
        Direct3D11::*,
        Direct3D11on12::*,
        Direct3D12::{D3D12_RESOURCE_STATE_COPY_DEST, D3D12_RESOURCE_STATE_COPY_SOURCE},
        Dxgi::{Common::DXGI_FORMAT_R8G8B8A8_UNORM, IDXGIKeyedMutex},
    },
};

pub(crate) fn luid(device: &Device) -> Result<String> {
    // SAFETY: The device is borrowed only to query its adapter identity.
    let id = unsafe {
        device
            .as_hal::<Dx12>()
            .ok_or("expected DX12")?
            .raw_device()
            .GetAdapterLuid()
    };
    Ok(luid_string(id))
}

#[derive(Debug)]
struct Descriptor;
impl std::fmt::Display for Descriptor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("expected matching keyed single-sample RGBA8 texture")
    }
}
impl std::error::Error for Descriptor {}

pub(crate) fn import(
    s: &Surface,
    input: &Input,
    source: &Source,
) -> std::result::Result<(Texture, SlotCopy), EndReason> {
    let Input::Shared {
        size,
        adapter_luid,
        handle,
        ..
    } = input
    else {
        return Err(EndReason::Internal(crate::InternalFailure::State));
    };
    let invalid = |message: String| {
        EndReason::Source(SourceFailure::from_source(
            source,
            SourceError {
                phase: SourcePhase::Open,
                kind: SourceFailureKind::Descriptor,
                message,
            },
        ))
    };
    if adapter_luid != &s.graphics.luid {
        return Err(invalid("shared adapter mismatch".into()));
    }
    let texture = s.graphics.render(s.gpu.input(size.0, size.1))?;
    let bridge = s
        .graphics
        .bridge
        .get()
        .ok_or(EndReason::Refused(crate::Refusal::Transport))?;
    let copy = bridge.bind(
        &texture,
        windows::Win32::Foundation::HANDLE(handle.as_raw_handle()),
        Direction::Import,
    );
    s.graphics.check()?;
    if let Err(e) = &copy {
        if e.is::<Descriptor>() {
            return Err(invalid(e.to_string()));
        }
    }
    Ok((texture, s.graphics.render(copy)?))
}

#[derive(Clone, Copy)]
pub(super) enum Direction {
    Import,
    Publish,
}

// Both ends stay bound to the same textures for the lifetime of the stream.
pub(crate) struct SlotCopy {
    frame: wgpu::Texture,
    direction: Direction,
    local: ID3D11Resource,
    imported: ID3D11Texture2D,
    mutex: IDXGIKeyedMutex,
    on12: ID3D11On12Device,
    context: ID3D11DeviceContext,
}

impl SlotCopy {
    pub fn copy(&self, surface: &Surface) -> Result<()> {
        let device = surface.gpu.device();
        let queue = surface.gpu.queue();
        let mut encoder = device.create_command_encoder(&Default::default());
        encoder.transition_resources(
            std::iter::empty(),
            std::iter::once(wgpu::TextureTransition {
                texture: &self.frame,
                selector: None,
                state: match self.direction {
                    Direction::Publish => wgpu::TextureUses::COPY_SRC,
                    Direction::Import => wgpu::TextureUses::COPY_DST,
                },
            }),
        );
        queue
            .submit([encoder.finish()])
            .ok_or("texture transition failed")?;

        // SAFETY: The wrapped resource enters and leaves in the state declared
        // above. The shared slot is exclusively held until the copy is flushed.
        unsafe {
            let guard =
                surface.wait_for_mutex(|| KeyedMutexGuard::acquire(&self.mutex, 0, 2000))?;
            let resources = [Some(self.local.clone())];
            self.on12.AcquireWrappedResources(&resources);
            match self.direction {
                Direction::Publish => self.context.CopyResource(&self.imported, &self.local),
                Direction::Import => self.context.CopyResource(&self.local, &self.imported),
            }
            self.on12.ReleaseWrappedResources(&resources);
            self.context.Flush();
            guard.release()?;
            Ok(())
        }
    }
}

// The wgpu owner serializes all imports on one command queue.
// Retain its D3D11On12 device across changes of source and texture size.
pub(crate) struct Bridge {
    device: ID3D11Device1,
    context: ID3D11DeviceContext,
    on12: ID3D11On12Device,
}

impl Bridge {
    pub fn new(device: &wgpu::Device, queue: &wgpu::Queue) -> Result<Self> {
        // SAFETY: Both handles belong to this session and remain borrowed
        // until D3D11On12 takes its own references.
        unsafe {
            let raw = device.as_hal::<Dx12>().ok_or("expected DX12 device")?;
            let commands = queue.as_hal::<Dx12>().ok_or("expected DX12 queue")?;
            let (mut bridge, mut context) = (None, None);
            D3D11On12CreateDevice(
                raw.raw_device(),
                0,
                None,
                Some(&[Some(commands.as_raw().cast()?)]),
                0,
                Some(&mut bridge),
                Some(&mut context),
                None,
            )?;
            let bridge = bridge.ok_or("no D3D11On12 device")?;
            let context = context.ok_or("no D3D11On12 context")?;
            Ok(Self {
                device: bridge.cast()?,
                context,
                on12: bridge.cast()?,
            })
        }
    }

    fn bind(
        &self,
        frame: &wgpu::Texture,
        handle: windows::Win32::Foundation::HANDLE,
        direction: Direction,
    ) -> Result<SlotCopy> {
        let state = match direction {
            Direction::Publish => D3D12_RESOURCE_STATE_COPY_SOURCE,
            Direction::Import => D3D12_RESOURCE_STATE_COPY_DEST,
        };

        // SAFETY: The wrapper preserves the explicit wgpu state on the same
        // queue. The keyed mutex orders access by the other D3D11 device.
        unsafe {
            let texture = frame.as_hal::<Dx12>().ok_or("expected DX12 texture")?;
            let imported: ID3D11Texture2D = self.device.OpenSharedResource1(handle)?;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            imported.GetDesc(&mut desc);
            if (desc.Width, desc.Height, desc.Format)
                != (frame.width(), frame.height(), DXGI_FORMAT_R8G8B8A8_UNORM)
                || desc.ArraySize != 1
                || desc.MipLevels != 1
                || desc.SampleDesc.Count != 1
                || desc.SampleDesc.Quality != 0
            {
                return Err(Descriptor.into());
            }
            let mutex: IDXGIKeyedMutex = imported.cast().map_err(|_| Descriptor)?;
            let on12 = self.on12.clone();
            let context = self.context.clone();
            let mut wrapped: Option<ID3D11Resource> = None;
            on12.CreateWrappedResource(
                texture.raw_resource(),
                &D3D11_RESOURCE_FLAGS::default(),
                state,
                state,
                &mut wrapped,
            )?;
            let local = wrapped.ok_or("no wrapped texture")?;

            Ok(SlotCopy {
                frame: frame.clone(),
                direction,
                local,
                imported,
                mutex,
                on12,
                context,
            })
        }
    }
}

/// A consumer-owned D3D11 slot bound to a single DX12 render target.
pub struct SharedOutput(SlotCopy);

impl SharedOutput {
    /// Import a consumer-owned keyed RGBA8 NT handle for this bound target.
    /// Drop all bindings during sink unbind.
    pub fn bind(
        target: &Target<'_>,
        handle: BorrowedHandle<'_>,
    ) -> std::result::Result<Self, BindError> {
        let surface = target.surface()?;
        if target.format() != OutputFormat::Rgba8 {
            return Err(BindError::Format);
        }
        let bridge = surface.access(surface.graphics.shared_bridge())?;
        surface
            .access(bridge.bind(
                surface.gpu.texture(),
                windows::Win32::Foundation::HANDLE(handle.as_raw_handle()),
                Direction::Publish,
            ))
            .map(Self)
    }

    /// Copy and fence before advertising this slot to its reader.
    pub fn write(&self, picture: &Picture<'_>) -> std::result::Result<(), CopyError> {
        let surface = picture.target.surface()?;
        if &self.0.frame != surface.gpu.texture() {
            return Err(CopyError::Incompatible);
        }
        surface.access(self.publish(surface))
    }

    fn publish(&self, surface: &Surface) -> Result<()> {
        let device = surface.gpu.device();
        let queue = surface.gpu.queue();
        self.0.copy(surface)?;
        // Fence the On12 flush on the same queue before notifying the reader.
        let index = queue.submit([]).ok_or("publication fence failed")?;
        device.poll(wgpu::PollType::Wait {
            submission_index: Some(index),
            timeout: Some(std::time::Duration::from_secs(10)),
        })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
