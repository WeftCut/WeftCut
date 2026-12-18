//! Composition in the working space. Colour is converted on the way in and once
//! on the way out, by chains from `weftcut-color`.

use super::{Draw, FrameDesc, PlaneLayout, Resource, Snapshot, TextureSource, RGBA8_BYTES};
use std::{
    path::{Path, PathBuf},
    time::SystemTime,
};
use weftcut_color::{ColorChain, ColorDesc};
pub use wgpu;
use wgpu::{util::DeviceExt, *};

/// Every picture composition writes to. `WORKING_BYTES` is its size in a quote.
pub const WORKING_FORMAT: TextureFormat = TextureFormat::Rgba16Float;

/// What the finished picture is handed over as. Both are premultiplied.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutputFormat {
    /// Eight bits a channel.
    Rgba8,
    /// The working picture itself, with no further draw.
    Working,
}

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

/// The device and compiled pipeline can outlive every project texture.
#[derive(Clone)]
pub struct Pipeline {
    device: Device,
    queue: Queue,
    pipeline: RenderPipeline,
    sampler: Sampler,
    image: RenderPipeline,
    output: Option<RenderPipeline>,
    planes: Vec<(PlaneLayout, ColorDesc, RenderPipeline)>,
}

/// A decoder's planes and the working picture they are converted into.
pub struct PlaneInput {
    planes: Vec<Texture>,
    pipeline: RenderPipeline,
    picture: Texture,
}

impl PlaneInput {
    pub fn texture(&self) -> &Texture {
        &self.picture
    }
}

impl Pipeline {
    pub fn output(&self) -> OutputFormat {
        match self.output {
            Some(_) => OutputFormat::Rgba8,
            None => OutputFormat::Working,
        }
    }
}

pub struct Compositor {
    gpu: Pipeline,
    working: Texture,
    /// None when the working picture is handed over as it is.
    out: Option<Texture>,
    resources: Vec<ResourceTexture>,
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
    pub fn new(
        device: Device,
        queue: Queue,
        size: (u32, u32),
        output: OutputFormat,
    ) -> Result<Self> {
        let shader = device.create_shader_module(include_wgsl!("project.wgsl"));
        let pipeline = render_pipeline(&device, &shader, WORKING_FORMAT, true);
        let convert = |from, to, format| conversion(&device, PICTURE, from, to, format);
        let image = convert(ColorDesc::SRGB_STRAIGHT, ColorDesc::WORKING, WORKING_FORMAT)?;
        let output = match output {
            OutputFormat::Working => None,
            OutputFormat::Rgba8 => Some(convert(
                ColorDesc::WORKING,
                ColorDesc::RGBA8_PREMULTIPLIED,
                TextureFormat::Rgba8Unorm,
            )?),
        };
        let sampler = device.create_sampler(&SamplerDescriptor {
            mag_filter: FilterMode::Linear,
            min_filter: FilterMode::Linear,
            ..Default::default()
        });
        let gpu = Pipeline {
            device,
            queue,
            pipeline,
            sampler,
            image,
            output,
            planes: Vec::new(),
        };
        Self::reuse(gpu, size)
    }

    pub fn pipeline(&self) -> Pipeline {
        self.gpu.clone()
    }

    pub fn reuse(gpu: Pipeline, (width, height): (u32, u32)) -> Result<Self> {
        check_size(&gpu.device, width, height)?;
        let usage = TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_SRC;
        let working = target(&gpu.device, width, height, WORKING_FORMAT, usage);
        let out = gpu.output.is_some().then(|| {
            target(
                &gpu.device,
                width,
                height,
                TextureFormat::Rgba8Unorm,
                TextureUsages::COPY_SRC,
            )
        });
        Ok(Self {
            gpu,
            working,
            out,
            resources: Vec::new(),
        })
    }

    pub fn device(&self) -> &Device {
        &self.gpu.device
    }
    pub fn queue(&self) -> &Queue {
        &self.gpu.queue
    }

    /// A picture something else writes as opaque R'G'B' that is already in the
    /// working space.
    pub fn input(&self, width: u32, height: u32) -> Result<Texture> {
        check_size(self.device(), width, height)?;
        let dst = target(
            self.device(),
            width,
            height,
            TextureFormat::Rgba8Unorm,
            TextureUsages::COPY_DST | TextureUsages::TEXTURE_BINDING,
        );
        let mut encoder = self.device().create_command_encoder(&Default::default());
        // wgpu must record initialization before the external write or it will
        // clear the image on the first sample.
        drop(begin(&mut encoder, &dst, LoadOp::Clear(Color::TRANSPARENT)));
        self.queue()
            .submit([encoder.finish()])
            .ok_or("input initialization failed")?;
        Ok(dst)
    }

    pub fn plane_input(&mut self, frame: FrameDesc) -> Result<PlaneInput> {
        let (width, height) = frame.size;
        check_size(self.device(), width, height)?;
        if width % 2 != 0 || height % 2 != 0 {
            return Err("4:2:0 planes require even dimensions".into());
        }
        let (load, planes) = layout(frame.layout);
        let known = self.gpu.planes.iter();
        let known = known.filter(|(l, c, _)| (*l, *c) == (frame.layout, frame.color));
        let pipeline = match known.map(|(_, _, pipeline)| pipeline.clone()).next() {
            Some(pipeline) => pipeline,
            None => {
                let to = ColorDesc::WORKING;
                let made = conversion(self.device(), load, frame.color, to, WORKING_FORMAT)?;
                let entry = (frame.layout, frame.color, made.clone());
                self.gpu.planes.push(entry);
                made
            }
        };
        let usage = TextureUsages::COPY_DST | TextureUsages::TEXTURE_BINDING;
        let planes = planes.iter().map(|&(format, divisor)| {
            texture(
                self.device(),
                width / divisor,
                height / divisor,
                format,
                usage,
            )
        });
        Ok(PlaneInput {
            planes: planes.collect(),
            pipeline,
            picture: target(
                self.device(),
                width,
                height,
                WORKING_FORMAT,
                TextureUsages::TEXTURE_BINDING,
            ),
        })
    }

    /// Converts here, once per decoded picture, so that a layer filters R'G'B'
    /// and never blends luma with a neighbour's chroma.
    pub fn upload(&self, input: &PlaneInput, data: &[u8]) -> Result<()> {
        let mut rest = data;
        for plane in &input.planes {
            let sample = plane.format().block_copy_size(None);
            let stride = plane.width() * sample.ok_or("unsupported plane format")?;
            let (bytes, after) = rest
                .split_at_checked(stride as usize * plane.height() as usize)
                .ok_or("incomplete video planes")?;
            rest = after;
            self.queue().write_texture(
                plane.as_image_copy(),
                bytes,
                TexelCopyBufferLayout {
                    bytes_per_row: Some(stride),
                    ..Default::default()
                },
                plane.size(),
            );
        }
        if !rest.is_empty() {
            return Err("unexpected video plane bytes".into());
        }
        let planes: Vec<_> = input.planes.iter().collect();
        let mut encoder = self.device().create_command_encoder(&Default::default());
        self.convert(&mut encoder, &input.pipeline, &planes, &input.picture);
        self.queue()
            .submit([encoder.finish()])
            .ok_or("video conversion failed")?;
        Ok(())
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
            check_size(self.device(), w, h)?;
            let texture = target(
                self.device(),
                w,
                h,
                WORKING_FORMAT,
                TextureUsages::TEXTURE_BINDING,
            );
            match resource {
                Resource::Target(_) => {}
                Resource::White => {
                    let mut encoder = self.device().create_command_encoder(&Default::default());
                    drop(begin(&mut encoder, &texture, LoadOp::Clear(Color::WHITE)));
                    self.queue()
                        .submit([encoder.finish()])
                        .ok_or("white texture initialization failed")?;
                }
                Resource::Image(_, path) => {
                    let mut reader = image::ImageReader::open(path)?.with_guessed_format()?;
                    let mut limits = image::Limits::default();
                    limits.max_image_width = Some(w);
                    limits.max_image_height = Some(h);
                    reader.limits(limits);
                    let pixels = reader.decode()?.into_rgba8();
                    if pixels.dimensions() != (w, h) {
                        return Err("image dimensions changed".into());
                    }
                    self.convert_image(&pixels, &texture)?;
                }
            }
            self.resources.push(ResourceTexture { texture, image });
        }
        Ok(())
    }

    /// The eight-bit upload is freed once the GPU has read it. Until then a
    /// still holds both pictures, which is what its quote covers.
    fn convert_image(&self, pixels: &image::RgbaImage, to: &Texture) -> Result<()> {
        let source = texture(
            self.device(),
            to.width(),
            to.height(),
            TextureFormat::Rgba8Unorm,
            TextureUsages::COPY_DST | TextureUsages::TEXTURE_BINDING,
        );
        self.queue().write_texture(
            source.as_image_copy(),
            pixels,
            TexelCopyBufferLayout {
                bytes_per_row: Some(pixels.width() * RGBA8_BYTES as u32),
                ..Default::default()
            },
            source.size(),
        );
        let mut encoder = self.device().create_command_encoder(&Default::default());
        self.convert(&mut encoder, &self.gpu.image, &[&source], to);
        self.queue()
            .submit([encoder.finish()])
            .ok_or("still conversion failed")?;
        Ok(())
    }

    fn convert(
        &self,
        encoder: &mut CommandEncoder,
        pipeline: &RenderPipeline,
        from: &[&Texture],
        to: &Texture,
    ) {
        let views: Vec<_> = from
            .iter()
            .map(|texture| texture.create_view(&Default::default()))
            .collect();
        let entries: Vec<_> = (0..)
            .zip(&views)
            .map(|(binding, view)| BindGroupEntry {
                binding,
                resource: BindingResource::TextureView(view),
            })
            .collect();
        let group = self.device().create_bind_group(&BindGroupDescriptor {
            label: None,
            layout: &pipeline.get_bind_group_layout(0),
            entries: &entries,
        });
        let mut pass = begin(encoder, to, LoadOp::Clear(Color::TRANSPARENT));
        pass.set_pipeline(pipeline);
        pass.set_bind_group(0, &group, &[]);
        pass.draw(0..4, 0..1);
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
        let buffer = self
            .device()
            .create_buffer_init(&util::BufferInitDescriptor {
                label: None,
                contents: &bytes,
                usage: BufferUsages::UNIFORM,
            });
        let view = |index: Option<usize>| {
            index
                .map_or(texture, |i| &self.resources[i].texture)
                .create_view(&Default::default())
        };
        Ok(self.device().create_bind_group(&BindGroupDescriptor {
            label: None,
            layout: &self.gpu.pipeline.get_bind_group_layout(0),
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::TextureView(&view(None)),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: BindingResource::Sampler(&self.gpu.sampler),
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
        let mut encoder = self.device().create_command_encoder(&Default::default());
        for pass in snapshot.passes(t) {
            let target = pass
                .target
                .map_or(&self.working, |i| &self.resources[i].texture);
            let mut render = begin(&mut encoder, target, LoadOp::Clear(Color::TRANSPARENT));
            render.set_pipeline(&self.gpu.pipeline);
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
        if let (Some(pipeline), Some(out)) = (&self.gpu.output, &self.out) {
            self.convert(&mut encoder, pipeline, &[&self.working], out);
        }
        let index = self
            .queue()
            .submit([encoder.finish()])
            .ok_or("draw failed")?;
        self.device().poll(PollType::Wait {
            submission_index: Some(index),
            timeout: Some(std::time::Duration::from_secs(10)),
        })?;
        Ok(())
    }

    pub fn size(&self) -> (u32, u32) {
        (self.working.width(), self.working.height())
    }

    pub fn output(&self) -> OutputFormat {
        self.gpu.output()
    }

    pub fn texture(&self) -> &Texture {
        self.out.as_ref().unwrap_or(&self.working)
    }

    pub fn read_rgba(&self) -> Result<Vec<u8>> {
        let out = self
            .out
            .as_ref()
            .ok_or("RGBA8 readback requested from a working output")?;
        self.read_texture(out)
    }

    /// The working picture as four half floats a pixel.
    pub fn read_working(&self) -> Result<Vec<u16>> {
        let bytes = self.read_texture(&self.working)?;
        let (samples, _) = bytes.as_chunks::<2>();
        Ok(samples.iter().map(|b| u16::from_le_bytes(*b)).collect())
    }

    fn read_texture(&self, out: &Texture) -> Result<Vec<u8>> {
        let (device, queue) = (self.device(), self.queue());
        let mut encoder = device.create_command_encoder(&Default::default());
        let bytes_per_pixel = out
            .format()
            .block_copy_size(None)
            .ok_or("unsupported readback texture format")?;
        let stride = out.width() * bytes_per_pixel;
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

fn target(
    device: &Device,
    width: u32,
    height: u32,
    format: TextureFormat,
    usage: TextureUsages,
) -> Texture {
    let usage = usage | TextureUsages::RENDER_ATTACHMENT;
    texture(device, width, height, format, usage)
}

fn texture(
    device: &Device,
    width: u32,
    height: u32,
    format: TextureFormat,
    usage: TextureUsages,
) -> Texture {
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
        format,
        usage,
        view_formats: &[],
        texture_binding_view_dimension: None,
    })
}

const PICTURE: &str = "
@group(0) @binding(0) var picture: texture_2d<f32>;
fn load(p: vec2u) -> vec4f { return textureLoad(picture, p, 0); }
";

/// A layout's WGSL `load`, and each plane's format and divisor of the picture's
/// size. Integer formats hand the chain code values, and 16-bit ones need no
/// optional device feature. Chroma is the nearest sample.
fn layout(layout: PlaneLayout) -> (&'static str, &'static [(TextureFormat, u32)]) {
    match layout {
        PlaneLayout::Nv12 => (
            "
@group(0) @binding(0) var luma: texture_2d<u32>;
@group(0) @binding(1) var chroma: texture_2d<u32>;
fn load(p: vec2u) -> vec4f {
    let c = textureLoad(chroma, p / 2, 0);
    return vec4f(vec3f(vec3u(textureLoad(luma, p, 0).r, c.rg)), 1.);
}
",
            &[(TextureFormat::R8Uint, 1), (TextureFormat::Rg8Uint, 2)],
        ),
        PlaneLayout::I420p10 => (
            "
@group(0) @binding(0) var luma: texture_2d<u32>;
@group(0) @binding(1) var cb: texture_2d<u32>;
@group(0) @binding(2) var cr: texture_2d<u32>;
fn load(p: vec2u) -> vec4f {
    let c = vec2u(textureLoad(cb, p / 2, 0).r, textureLoad(cr, p / 2, 0).r);
    return vec4f(vec3f(vec3u(textureLoad(luma, p, 0).r, c)), 1.);
}
",
            &[
                (TextureFormat::R16Uint, 1),
                (TextureFormat::R16Uint, 2),
                (TextureFormat::R16Uint, 2),
            ],
        ),
    }
}

fn conversion(
    device: &Device,
    load: &str,
    from: ColorDesc,
    to: ColorDesc,
    format: TextureFormat,
) -> Result<RenderPipeline> {
    let chain = ColorChain::new(from, to)?.wgsl("convert");
    let module = device.create_shader_module(ShaderModuleDescriptor {
        label: None,
        source: ShaderSource::Wgsl((chain + load + include_str!("convert.wgsl")).into()),
    });
    Ok(render_pipeline(device, &module, format, false))
}

fn render_pipeline(
    device: &Device,
    shader: &ShaderModule,
    format: TextureFormat,
    blend: bool,
) -> RenderPipeline {
    device.create_render_pipeline(&RenderPipelineDescriptor {
        label: None,
        layout: None,
        vertex: VertexState {
            module: shader,
            entry_point: Some("vs"),
            compilation_options: Default::default(),
            buffers: &[],
        },
        fragment: Some(FragmentState {
            module: shader,
            entry_point: Some("fs"),
            compilation_options: Default::default(),
            targets: &[Some(ColorTargetState {
                format,
                blend: blend.then_some(BlendState::PREMULTIPLIED_ALPHA_BLENDING),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoted_pixel_sizes_are_those_of_the_formats() {
        let bytes = |format: TextureFormat| format.block_copy_size(None).map(u64::from);
        assert_eq!(bytes(WORKING_FORMAT), Some(crate::WORKING_BYTES));
        assert_eq!(bytes(TextureFormat::Rgba8Unorm), Some(RGBA8_BYTES));
    }
}
