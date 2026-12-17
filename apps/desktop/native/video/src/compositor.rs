//! SDR picture composition. Inputs are decoded RGBA8 in working space.

use super::Clip;
pub use wgpu;
use wgpu::{util::DeviceExt, *};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub struct Layer {
    group: BindGroup,
    uniform: Buffer,
}

/// The device and compiled pipeline can outlive every project texture.
#[derive(Clone)]
pub struct Pipeline {
    device: Device,
    queue: Queue,
    pipeline: RenderPipeline,
    sampler: Sampler,
}

pub struct Compositor {
    device: Device,
    queue: Queue,
    out: Texture,
    pipeline: RenderPipeline,
    sampler: Sampler,
}

impl Compositor {
    pub fn new(device: Device, queue: Queue, (width, height): (u32, u32)) -> Result<Self> {
        check_size(&device, width, height)?;
        let out = target(&device, width, height, TextureUsages::COPY_SRC);
        let shader = device.create_shader_module(include_wgsl!("project.wgsl"));
        let pipeline = device.create_render_pipeline(&RenderPipelineDescriptor {
            label: None,
            layout: None,
            vertex: VertexState {
                module: &shader,
                entry_point: Some("vs"),
                compilation_options: Default::default(),
                buffers: &[],
            },
            fragment: Some(FragmentState {
                module: &shader,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(ColorTargetState {
                    format: out.format(),
                    blend: Some(BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    write_mask: ColorWrites::ALL,
                })],
            }),
            primitive: PrimitiveState {
                topology: PrimitiveTopology::TriangleStrip,
                ..Default::default()
            },
            depth_stencil: None,
            multisample: Default::default(),
            multiview_mask: None,
            cache: None,
        });
        let sampler = device.create_sampler(&SamplerDescriptor {
            mag_filter: FilterMode::Linear,
            min_filter: FilterMode::Linear,
            ..Default::default()
        });

        Ok(Self {
            device,
            queue,
            out,
            pipeline,
            sampler,
        })
    }

    pub fn pipeline(&self) -> Pipeline {
        Pipeline {
            device: self.device.clone(),
            queue: self.queue.clone(),
            pipeline: self.pipeline.clone(),
            sampler: self.sampler.clone(),
        }
    }

    pub fn reuse(pipeline: Pipeline, (width, height): (u32, u32)) -> Result<Self> {
        let Pipeline {
            device,
            queue,
            pipeline,
            sampler,
        } = pipeline;
        check_size(&device, width, height)?;
        let out = target(&device, width, height, TextureUsages::COPY_SRC);
        Ok(Self {
            device,
            queue,
            out,
            pipeline,
            sampler,
        })
    }

    pub fn device(&self) -> &Device {
        &self.device
    }
    pub fn queue(&self) -> &Queue {
        &self.queue
    }

    pub fn input(&self, width: u32, height: u32) -> Result<Texture> {
        let device = &self.device;
        let queue = &self.queue;
        check_size(device, width, height)?;
        let dst = target(
            device,
            width,
            height,
            TextureUsages::COPY_DST | TextureUsages::TEXTURE_BINDING,
        );
        let mut encoder = device.create_command_encoder(&Default::default());
        // wgpu must record initialization before the external write or it will
        // clear the image on the first sample.
        drop(clear(&mut encoder, &dst));
        queue
            .submit([encoder.finish()])
            .ok_or("input initialization failed")?;
        Ok(dst)
    }

    pub fn bind(&self, texture: &Texture, clip: &Clip) -> Layer {
        let buffer = self.device.create_buffer_init(&util::BufferInitDescriptor {
            label: None,
            contents: &uniform_bytes(clip),
            usage: BufferUsages::UNIFORM | BufferUsages::COPY_DST,
        });
        let group = self.device.create_bind_group(&BindGroupDescriptor {
            label: None,
            layout: &self.pipeline.get_bind_group_layout(0),
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::TextureView(
                        &texture.create_view(&Default::default()),
                    ),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: BindingResource::Sampler(&self.sampler),
                },
                BindGroupEntry {
                    binding: 2,
                    resource: buffer.as_entire_binding(),
                },
            ],
        });

        Layer {
            group,
            uniform: buffer,
        }
    }

    pub fn update(&self, layer: &Layer, clip: &Clip) {
        self.queue
            .write_buffer(&layer.uniform, 0, &uniform_bytes(clip));
    }

    pub fn draw<'a>(&mut self, layers: impl IntoIterator<Item = &'a Layer>) -> Result<()> {
        self.draw_into(&self.out, layers)
    }

    pub fn draw_into<'a>(
        &self,
        output: &Texture,
        layers: impl IntoIterator<Item = &'a Layer>,
    ) -> Result<()> {
        if output.format() != self.out.format() || output.size() != self.out.size() {
            return Err("incompatible composition target".into());
        }
        let mut encoder = self.device.create_command_encoder(&Default::default());
        {
            let mut pass = clear(&mut encoder, output);
            pass.set_pipeline(&self.pipeline);
            for layer in layers {
                pass.set_bind_group(0, &layer.group, &[]);
                pass.draw(0..4, 0..1);
            }
        }
        let index = self.queue.submit([encoder.finish()]).ok_or("draw failed")?;
        self.device.poll(PollType::Wait {
            submission_index: Some(index),
            timeout: Some(std::time::Duration::from_secs(10)),
        })?;
        Ok(())
    }

    pub fn texture(&self) -> &Texture {
        &self.out
    }

    pub fn read_rgba(&self) -> Result<Vec<u8>> {
        let (device, queue, out) = (&self.device, &self.queue, &self.out);
        let mut encoder = device.create_command_encoder(&Default::default());
        let stride = out.width() * 4;
        let pitch = stride.next_multiple_of(COPY_BYTES_PER_ROW_ALIGNMENT);
        let size = u64::from(pitch) * u64::from(out.height());
        if size > device.limits().max_buffer_size {
            return Err("readback exceeds device limit".into());
        }
        let buffer = device.create_buffer(&BufferDescriptor {
            label: None,
            size,
            usage: BufferUsages::MAP_READ | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        encoder.copy_texture_to_buffer(
            out.as_image_copy(),
            TexelCopyBufferInfo {
                buffer: &buffer,
                layout: TexelCopyBufferLayout {
                    bytes_per_row: Some(pitch),
                    ..Default::default()
                },
            },
            out.size(),
        );
        let submission_index = Some(queue.submit([encoder.finish()]).ok_or("readback failed")?);
        let (tx, rx) = std::sync::mpsc::channel();
        buffer.map_async(MapMode::Read, .., move |result| {
            let _ = tx.send(result);
        });
        device.poll(PollType::Wait {
            submission_index,
            timeout: Some(std::time::Duration::from_secs(10)),
        })?;
        rx.try_recv()??;
        let pixels = buffer.get_mapped_range(..)?;
        let mut packed = Vec::with_capacity((stride * out.height()) as usize);
        for row in pixels.chunks_exact(pitch as usize) {
            packed.extend_from_slice(&row[..stride as usize]);
        }
        Ok(packed)
    }
}

fn check_size(device: &Device, width: u32, height: u32) -> Result<()> {
    if width.min(height) == 0 || width.max(height) > device.limits().max_texture_dimension_2d {
        return Err("invalid texture extent".into());
    }
    Ok(())
}

fn uniform_bytes(clip: &Clip) -> [u8; 48] {
    let mut bytes = [0; 48];
    for (dst, value) in bytes.as_chunks_mut::<4>().0.iter_mut().zip(clip.uniform()) {
        dst.copy_from_slice(&value.to_le_bytes());
    }
    bytes
}

fn target(device: &Device, width: u32, height: u32, usage: TextureUsages) -> Texture {
    device.create_texture(&TextureDescriptor {
        label: None,
        size: Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: TextureDimension::D2,
        format: TextureFormat::Rgba8Unorm,
        usage: usage | TextureUsages::RENDER_ATTACHMENT,
        view_formats: &[],
        texture_binding_view_dimension: None,
    })
}

fn clear<'a>(encoder: &'a mut CommandEncoder, texture: &Texture) -> RenderPass<'a> {
    encoder.begin_render_pass(&RenderPassDescriptor {
        color_attachments: &[Some(RenderPassColorAttachment {
            view: &texture.create_view(&Default::default()),
            depth_slice: None,
            resolve_target: None,
            ops: Operations {
                load: LoadOp::Clear(Color::TRANSPARENT),
                store: StoreOp::Store,
            },
        })],
        ..Default::default()
    })
}
