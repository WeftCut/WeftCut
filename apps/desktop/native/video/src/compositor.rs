//! SDR picture composition. Inputs are decoded RGBA8 in working space.

use super::{Draw, Resource, Snapshot, TextureSource};
use std::{
    path::{Path, PathBuf},
    time::SystemTime,
};
pub use wgpu;
use wgpu::{util::DeviceExt, *};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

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
    resources: Vec<ResourceTexture>,
    pipeline: RenderPipeline,
    sampler: Sampler,
}

struct ResourceTexture {
    texture: Texture,
    image: Option<ImageIdentity>,
}

/// What makes an uploaded still reusable by the next revision. Read before the
/// pixels are: a file replaced in between is decoded once more, never kept stale.
#[derive(PartialEq)]
struct ImageIdentity {
    path: PathBuf,
    size: (u32, u32),
    length: u64,
    modified: SystemTime,
}

impl ImageIdentity {
    fn read(path: &Path, size: (u32, u32)) -> Result<Self> {
        let metadata = std::fs::metadata(path)?;
        Ok(Self {
            path: path.to_owned(),
            size,
            length: metadata.len(),
            modified: metadata.modified()?,
        })
    }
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
            resources: Vec::new(),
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
            resources: Vec::new(),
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
        drop(begin(&mut encoder, &dst, LoadOp::Clear(Color::TRANSPARENT)));
        queue
            .submit([encoder.finish()])
            .ok_or("input initialization failed")?;
        Ok(dst)
    }

    pub fn configure(&mut self, snapshot: &Snapshot) -> Result<()> {
        let mut previous = std::mem::take(&mut self.resources);
        let images: Vec<_> = snapshot
            .resources()
            .iter()
            .map(|resource| match resource {
                Resource::Image(size, path) => ImageIdentity::read(path, *size).map(Some),
                _ => Ok(None),
            })
            .collect::<Result<_>>()?;
        let retained: Vec<_> = images
            .iter()
            .map(|image| {
                let found = previous
                    .iter()
                    .position(|old| image.is_some() && old.image == *image)?;
                Some(previous.swap_remove(found))
            })
            .collect();
        // Before anything is allocated, so both revisions never coexist.
        drop(previous);

        for ((resource, image), retained) in snapshot.resources().iter().zip(images).zip(retained) {
            if let Some(retained) = retained {
                self.resources.push(retained);
                continue;
            }
            let (w, h) = resource.size();
            check_size(&self.device, w, h)?;
            let texture = target(
                &self.device,
                w,
                h,
                TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_SRC | TextureUsages::COPY_DST,
            );
            let bytes = match resource {
                Resource::Target(_) => None,
                Resource::White => Some(vec![255; 4]),
                Resource::Image(_, path) => {
                    let mut reader = image::ImageReader::open(path)?.with_guessed_format()?;
                    let mut limits = image::Limits::default();
                    limits.max_image_width = Some(w);
                    limits.max_image_height = Some(h);
                    reader.limits(limits);
                    let mut pixels = reader.decode()?.into_rgba8();
                    if pixels.dimensions() != (w, h) {
                        return Err("image dimensions changed".into());
                    }
                    for pixel in pixels.pixels_mut() {
                        let a = u16::from(pixel[3]);
                        for v in &mut pixel.0[..3] {
                            *v = ((u16::from(*v) * a + 127) / 255) as u8;
                        }
                    }
                    Some(pixels.into_raw())
                }
            };
            if let Some(pixels) = bytes {
                self.queue.write_texture(
                    texture.as_image_copy(),
                    &pixels,
                    TexelCopyBufferLayout {
                        bytes_per_row: Some(w * 4),
                        ..Default::default()
                    },
                    texture.size(),
                );
            }
            self.resources.push(ResourceTexture { texture, image });
        }
        Ok(())
    }

    fn bind(&self, texture: &Texture, draw: &Draw) -> Result<BindGroup> {
        let p = draw.params;
        let fields = [
            [
                p.canvas.0 as f32,
                p.canvas.1 as f32,
                p.anchor[0],
                p.anchor[1],
            ],
            [p.position[0], p.position[1], p.extent[0], p.extent[1]],
            [p.rotation[0], p.rotation[1], p.alpha, 0.],
            p.crop,
            p.tint,
            p.transition,
        ];
        let mut bytes = [0; 96];
        for (dst, value) in bytes
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(fields.into_iter().flatten())
        {
            if !value.is_finite() {
                return Err("invalid frame transform".into());
            }
            dst.copy_from_slice(&value.to_le_bytes())
        }
        let buffer = self.device.create_buffer_init(&util::BufferInitDescriptor {
            label: None,
            contents: &bytes,
            usage: BufferUsages::UNIFORM,
        });
        let view = |index: Option<usize>| {
            index
                .map_or(texture, |i| &self.resources[i].texture)
                .create_view(&Default::default())
        };
        Ok(self.device.create_bind_group(&BindGroupDescriptor {
            label: None,
            layout: &self.pipeline.get_bind_group_layout(0),
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::TextureView(&view(None)),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: BindingResource::Sampler(&self.sampler),
                },
                BindGroupEntry {
                    binding: 2,
                    resource: buffer.as_entire_binding(),
                },
                BindGroupEntry {
                    binding: 3,
                    resource: BindingResource::TextureView(&view(draw.second)),
                },
            ],
        }))
    }

    pub fn draw<'a>(
        &mut self,
        snapshot: &Snapshot,
        t: i64,
        video: impl Fn(usize) -> Option<&'a Texture>,
    ) -> Result<()> {
        let mut encoder = self.device.create_command_encoder(&Default::default());
        for pass in snapshot.passes(t) {
            let target = pass
                .target
                .map_or(&self.out, |i| &self.resources[i].texture);
            let mut render = begin(&mut encoder, target, LoadOp::Clear(Color::TRANSPARENT));
            render.set_pipeline(&self.pipeline);
            for draw in pass.draws {
                let texture = match draw.source {
                    TextureSource::Video(i) => video(i).ok_or("missing active decoder")?,
                    TextureSource::Resource(i) => &self.resources[i].texture,
                };
                let group = self.bind(texture, &draw)?;
                render.set_bind_group(0, &group, &[]);
                render.draw(0..4, 0..1);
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

fn begin<'a>(
    encoder: &'a mut CommandEncoder,
    texture: &Texture,
    load: LoadOp<Color>,
) -> RenderPass<'a> {
    encoder.begin_render_pass(&RenderPassDescriptor {
        color_attachments: &[Some(RenderPassColorAttachment {
            view: &texture.create_view(&Default::default()),
            depth_slice: None,
            resolve_target: None,
            ops: Operations {
                load,
                store: StoreOp::Store,
            },
        })],
        ..Default::default()
    })
}
