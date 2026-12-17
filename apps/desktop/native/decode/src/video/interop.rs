//! D3D11VA conversion and synchronized copies on the wgpu DX12 queue.

use super::{DecoderDevice, Picture, Renderer, Result};
use crate::{
    color::Conversion,
    preview_gpu::{
        convert::ConvertPass,
        decoder::{StreamFrame, VideoStream},
    },
};
use std::os::windows::io::{AsRawHandle, BorrowedHandle};
use weftcut_d3d::{luid_string, KeyedMutexGuard, SharedTexture};
use weftcut_video::{
    compositor::wgpu::{self, hal::api::Dx12, *},
    Source,
};
use windows::{
    core::Interface,
    Win32::Graphics::{
        Direct3D11::*,
        Direct3D11on12::*,
        Direct3D12::{D3D12_RESOURCE_STATE_COPY_DEST, D3D12_RESOURCE_STATE_COPY_SOURCE},
        Dxgi::{
            Common::{DXGI_FORMAT_NV12, DXGI_FORMAT_R8G8B8A8_UNORM},
            IDXGIDevice, IDXGIKeyedMutex,
        },
    },
};

pub(super) struct Input {
    pub slot: SharedTexture,
    pub luid: String,
    convert: ConvertPass,
}

impl Input {
    pub fn new(stream: &VideoStream, source: &Source) -> Result<Self> {
        if (source.width, source.height) != (stream.width, stream.height) {
            return Err("decoder size differs from admission".into());
        }
        let conversion = Conversion::parse(&source.matrix, source.full_range, &source.primaries)?;
        let (w, h) = (stream.width, stream.height);
        // SAFETY: The decoder owns all borrowed COM pointers until the next
        // decode. Its context lock covers all immediate-context operations.
        unsafe {
            let device =
                ID3D11Device::from_raw_borrowed(&stream.device).ok_or("no decoder device")?;
            let luid = luid_string(
                device
                    .cast::<IDXGIDevice>()?
                    .GetAdapter()?
                    .GetDesc()?
                    .AdapterLuid,
            );
            let slot = SharedTexture::create(device, w, h, DXGI_FORMAT_R8G8B8A8_UNORM)?;
            let convert = ConvertPass::new(
                device,
                w,
                h,
                &conversion,
                std::slice::from_ref(slot.texture()),
            )?;

            Ok(Self {
                slot,
                luid,
                convert,
            })
        }
    }

    pub fn upload(&mut self, stream: &VideoStream, frame: StreamFrame) -> Result<()> {
        // SAFETY: The stream still owns this surface. Its lock serializes
        // commands issued on the decoder's immediate context.
        unsafe {
            let context = ID3D11DeviceContext::from_raw_borrowed(&stream.device_context)
                .ok_or("no decoder context")?;
            let texture = ID3D11Texture2D::from_raw_borrowed(&frame.src_texture)
                .ok_or("no decoder texture")?;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            texture.GetDesc(&mut desc);
            if desc.Format != DXGI_FORMAT_NV12
                || desc.Width < stream.width
                || desc.Height < stream.height
            {
                return Err("expected an NV12 decoder surface at source size".into());
            }
            let held = KeyedMutexGuard::acquire(self.slot.mutex(), 0, 2000)?;
            if let Some(lock) = stream.lock {
                lock(stream.lock_ctx);
            }
            let result = self
                .convert
                .convert_into_slot(context, texture, frame.src_index, 0);
            context.Flush();
            if let Some(unlock) = stream.unlock {
                unlock(stream.lock_ctx);
            }
            result?;
            held.release()?;

            Ok(())
        }
    }
}

pub(super) fn matching_device(luid: Option<&str>) -> Result<(Device, Queue, String)> {
    let instance = Instance::new(InstanceDescriptor::new_without_display_handle());
    for adapter in pollster::block_on(instance.enumerate_adapters(Backends::DX12)) {
        let Ok((device, queue)) = pollster::block_on(adapter.request_device(&Default::default()))
        else {
            continue;
        };
        // SAFETY: The device is borrowed only to query its adapter identity.
        let id = unsafe {
            device
                .as_hal::<Dx12>()
                .ok_or("expected DX12")?
                .raw_device()
                .GetAdapterLuid()
        };
        if luid.is_some_and(|s| luid_string(id) != s) {
            continue;
        }
        return Ok((device, queue, luid_string(id)));
    }
    Err("no matching DX12 adapter".into())
}

#[derive(Clone, Copy)]
pub(super) enum Direction {
    Import,
    Publish,
}

// Both ends stay bound to the same textures for the lifetime of the stream.
pub(super) struct SlotCopy {
    frame: wgpu::Texture,
    direction: Direction,
    local: ID3D11Resource,
    imported: ID3D11Texture2D,
    mutex: IDXGIKeyedMutex,
    on12: ID3D11On12Device,
    context: ID3D11DeviceContext,
}

impl SlotCopy {
    pub fn copy(&self, device: &wgpu::Device, queue: &wgpu::Queue) -> Result<()> {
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
            let guard = KeyedMutexGuard::acquire(&self.mutex, 0, 2000)?;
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
pub(super) struct Bridge {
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

    pub fn bind(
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
            {
                return Err("shared texture does not match the picture".into());
            }
            let mutex: IDXGIKeyedMutex = imported.cast()?;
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
    pub fn bind(renderer: &Renderer<'_>, handle: BorrowedHandle<'_>) -> Result<Self> {
        let DecoderDevice::Shared { bridge, .. } = &renderer.decoder_device else {
            return Err("shared output requires a D3D11On12 bridge".into());
        };
        Ok(Self(bridge.bind(
            renderer.gpu.texture(),
            windows::Win32::Foundation::HANDLE(handle.as_raw_handle()),
            Direction::Publish,
        )?))
    }

    pub fn write(&self, picture: &Picture<'_>) -> Result<()> {
        if &self.0.frame != picture.texture() {
            return Err("shared slot bound to a different render target".into());
        }
        let device = picture.gpu.device();
        let queue = picture.gpu.queue();
        self.0.copy(device, queue)?;
        // Fence the On12 flush on the same queue before notifying the reader.
        let index = queue.submit([]).ok_or("publication fence failed")?;
        device.poll(wgpu::PollType::Wait {
            submission_index: Some(index),
            timeout: Some(std::time::Duration::from_secs(10)),
        })?;
        Ok(())
    }
}
