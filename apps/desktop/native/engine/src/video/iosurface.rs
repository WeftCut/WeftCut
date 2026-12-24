//! Metal copy destinations on the compositor device.
use crate::{wgpu, BindError, CopyError, OutputFormat, Picture, Target};
use objc2_core_foundation::CFRetained;
use objc2_io_surface::IOSurfaceRef;
use objc2_metal::{
    MTLDevice, MTLPixelFormat, MTLStorageMode, MTLTextureDescriptor, MTLTextureType,
    MTLTextureUsage,
};
use wgpu::hal::{self, api::Metal};

/// A consumer-owned IOSurface bound to one RGBA8 canvas.
pub struct SharedOutput {
    canvas: wgpu::Texture,
    destination: wgpu::Texture,
    _storage: CFRetained<IOSurfaceRef>,
}

impl SharedOutput {
    /// Import an independent packed RGBA IOSurface. Keep it exclusive to
    /// this slot until unbind and the last reader's release.
    pub fn bind(target: &Target<'_>, storage: CFRetained<IOSurfaceRef>) -> Result<Self, BindError> {
        if target.format() != OutputFormat::Rgba8 {
            return Err(BindError::Format);
        }
        let (width, height) = target.size();
        // LANDMINE: Metal ignores the fourcc and aborts on incompatible layouts.
        if storage.pixel_format() != u32::from_be_bytes(*b"RGBA")
            || storage.plane_count() != 0
            || storage.element_width() != 1
            || storage.element_height() != 1
            || storage.bytes_per_element() != 4
            || storage.width() != width as usize
            || storage.height() != height as usize
        {
            return Err(BindError::Incompatible);
        }

        let device = target.device()?;
        let stage = target.surface()?;
        let canvas = stage.gpu.texture();
        let desc = wgpu::TextureDescriptor {
            label: None,
            size: canvas.size(),
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
            texture_binding_view_dimension: None,
        };
        // SAFETY: The Metal and wgpu descriptions match the checked storage
        // on this device. The slot retains it through the last fenced copy.
        let destination = unsafe {
            let raw = {
                let gpu = device.as_hal::<Metal>().ok_or(BindError::Incompatible)?;
                let texture =
                    MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
                        MTLPixelFormat::RGBA8Unorm,
                        width as usize,
                        height as usize,
                        false,
                    );
                texture.setUsage(MTLTextureUsage::RenderTarget | MTLTextureUsage::ShaderRead);
                texture.setStorageMode(MTLStorageMode::Shared);
                gpu.raw_device()
                    .newTextureWithDescriptor_iosurface_plane(&texture, &storage, 0)
                    .ok_or(BindError::Incompatible)?
            };
            let texture = hal::metal::Device::texture_from_raw(
                raw,
                desc.format,
                MTLTextureType::Type2D,
                1,
                1,
                hal::CopyExtent {
                    width,
                    height,
                    depth: 1,
                },
                None,
            );
            device.create_texture_from_hal::<Metal>(
                texture,
                &desc,
                wgpu::TextureUses::UNINITIALIZED,
                true,
            )
        };
        stage.access(Ok(Self {
            canvas: canvas.clone(),
            destination,
            _storage: storage,
        }))
    }

    /// Copy premultiplied RGBA8 and wait for the GPU before returning.
    pub fn write(&self, picture: &Picture<'_>) -> Result<(), CopyError> {
        if &self.canvas != picture.target.surface()?.gpu.texture() {
            return Err(CopyError::Incompatible);
        }
        picture.copy_to(&self.destination)
    }
}
