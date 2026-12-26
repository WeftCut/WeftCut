//! Composition in the working space. Colour is converted on the way in and once
//! on the way out, by chains from `weftcut-color`.

use super::{
    description::Effect, DrawParams, FrameDesc, PlaneLayout, Resource, Snapshot, TextureSource,
};
mod effects;
mod filters;
mod still;
use super::{pictures::PictureFormat, scene::FramePlan};
use std::time::Duration;
pub use still::{StillError, StillEvent, StillFailure, Stills};
use weftcut_color::{ColorChain, ColorDesc};
pub use wgpu;
use wgpu::*;

/// Half-float composition targets and deep resident pictures.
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
    filtered: Option<RenderPipeline>,
    capture: Option<RenderPipeline>,
    neighbourhood: Option<RenderPipeline>,
    sampler: Sampler,
    picture: ImagePipeline,
    image: ImagePipeline,
    image16: ImagePipeline,
    output: Option<RenderPipeline>,
    planes: Vec<(PlaneLayout, ColorDesc, RenderPipeline)>,
}

/// Bytes of immediate data required by the layer shader.
pub const LAYER_BYTES: u32 = 112;

/// One native submission. wgpu consumes the encoder when it finishes.
pub struct Commands {
    queue: Queue,
    encoder: CommandEncoder,
}

impl Commands {
    /// Submit recorded conversions when no draw follows, for example before
    /// committing a new decoder binding. A draw submits its own batch.
    pub fn submit(self) -> Result<()> {
        self.submit_index().map(drop)
    }

    fn submit_index(self) -> Result<SubmissionIndex> {
        self.queue
            .submit([self.encoder.finish()])
            .ok_or_else(|| "submission failed".into())
    }
}

/// A sampleable working-space input bound to its composition pipeline.
pub struct Sample {
    pipeline: RenderPipeline,
    view: TextureView,
    group: BindGroup,
}
impl Sample {
    /// The initialized texture for an external producer to write.
    pub fn texture(&self) -> &Texture {
        self.view.texture()
    }
}

/// A decoder's planes and the working picture they are converted into.
pub struct PlaneInput {
    planes: Vec<Texture>,
    conversion: Conversion,
    picture: Sample,
    len: usize,
}
impl PlaneInput {
    /// The premultiplied working picture to sample after an upload.
    pub fn sample(&self) -> &Sample {
        &self.picture
    }
}

#[derive(Clone)]
struct ImagePipeline {
    source: TextureFormat,
    resident: TextureFormat,
    pipeline: RenderPipeline,
}

impl ImagePipeline {
    fn new(device: &Device, color: ColorDesc, resident: TextureFormat) -> Result<Self> {
        let (load, source) = PictureFormat::from_source(color).select(
            (PICTURE, TextureFormat::Rgba8Unorm),
            (PICTURE16, TextureFormat::Rgba16Uint),
        );
        let pipeline = conversion(device, load, color, ColorDesc::WORKING, resident)?;
        Ok(Self {
            source,
            resident,
            pipeline,
        })
    }
}

struct Conversion {
    pipeline: RenderPipeline,
    group: BindGroup,
    to: TextureView,
}
impl Conversion {
    fn encode(&self, encoder: &mut CommandEncoder) {
        let mut pass = begin(encoder, &self.to, LoadOp::Clear(Color::TRANSPARENT));
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &self.group, &[]);
        pass.draw(0..4, 0..1);
    }
}

impl Pipeline {
    /// The delivery format this pipeline was compiled for.
    pub fn output(&self) -> OutputFormat {
        match self.output {
            Some(_) => OutputFormat::Rgba8,
            None => OutputFormat::Working,
        }
    }
}

/// One snapshot's working surfaces, input bindings and reusable draw storage.
pub struct Compositor {
    plan: FramePlan,
    effects: Option<effects::Effects>,
    made: std::cell::Cell<u64>,
    scene: std::sync::Weak<super::scene::Scene>,
    gpu: Pipeline,
    working: TextureView,
    /// None when the working picture is handed over as it is.
    out: Option<Conversion>,
    resources: Vec<Sample>,
    stills: Stills,
    picture_uploads: Vec<u64>,
    picture_submission: Option<SubmissionIndex>,
}

impl Compositor {
    /// Prepare one scene. Reuse only a pipeline for this device and output.
    /// Cancellation between sources returns `Ok(None)` and releases partial work.
    pub fn new(
        (device, queue): (&Device, &Queue),
        output: OutputFormat,
        cached: Option<Pipeline>,
        snapshot: &Snapshot,
        mut previous: Stills,
        cancelled: impl Fn() -> bool,
        mut progress: impl FnMut(StillEvent),
    ) -> Result<Option<Self>> {
        if !device.features().contains(Features::IMMEDIATES)
            || device.limits().max_immediate_size < LAYER_BYTES
        {
            return Err("device lacks layer immediates".into());
        }
        let actual = device
            .as_core()
            .and_then(|d| d.get_queue())
            .map(Queue::from_core);
        if actual.as_ref() != Some(queue) {
            return Err("incompatible device and queue".into());
        }
        let (width, height) = snapshot.size();
        check_size(device, width, height)?;
        previous.retain_pictures(|key, extent| {
            snapshot
                .pictures()
                .get(&key.key)
                .is_some_and(|p| p.matches(key, extent))
        });
        let Some(mut prepared) = previous.prepare(device, snapshot, &cancelled, &mut progress)?
        else {
            return Ok(None);
        };
        if cancelled() {
            return Ok(None);
        }
        let mut gpu = match cached {
            Some(p) if p.device == *device && p.output() == output => p,
            Some(_) => return Err("incompatible pipeline".into()),
            None => Self::compile(device.clone(), queue.clone(), output)?,
        };
        let effects = effects::Effects::new(&mut gpu, snapshot)?;
        let mut compositor = Self::targets(gpu, width, height, prepared.images, snapshot, effects);
        // Output changes can change the pipeline while the resident texture stays valid.
        for (key, sample) in std::mem::take(&mut compositor.stills.pictures) {
            let sample = compositor.sample(&sample.view, &sample.view);
            compositor.stills.pictures.insert(key, sample);
            progress(StillEvent::Reused);
        }
        let mut views = Vec::with_capacity(snapshot.resources().len());
        for (resource, id) in snapshot.resources().iter().zip(prepared.sources) {
            if cancelled() {
                return Ok(None);
            }
            let texture = match id {
                Some(id) => {
                    if let Some(texture) = compositor.stills.get(&id) {
                        texture.clone()
                    } else {
                        let pixels = prepared.decoded.remove(&id).ok_or("missing still pixels")?;
                        let format = if pixels.as_rgba16().is_some() {
                            PictureFormat::Wide
                        } else {
                            PictureFormat::Rgba8
                        };
                        let (texture, _, _) = compositor.convert_image(
                            pixels.as_bytes(),
                            format,
                            &compositor.gpu.image,
                            resource.size(),
                        )?;
                        compositor.stills.insert(id, texture.clone());
                        texture
                    }
                }
                None => compositor.resource(resource)?,
            };
            views.push(compositor.view(&texture));
        }
        for (i, view) in views.iter().enumerate() {
            let other = match compositor.plan.second(i) {
                Some(index) => views.get(index).ok_or("missing transition capture")?,
                None => view,
            };
            compositor.resources.push(compositor.sample(view, other));
        }
        Ok(Some(compositor))
    }

    /// Converted file and host images retained by this compositor.
    pub fn stills(&self) -> &Stills {
        &self.stills
    }

    /// Byte charges since the last wait. wgpu can release the actual textures
    /// as soon as their submissions complete, even while playback is paused.
    pub fn picture_uploads(&self) -> &[u64] {
        &self.picture_uploads
    }

    /// Draws can still reference a departing texture even after its upload completes.
    fn finish_pictures(&mut self, timeout: Duration) -> Result<()> {
        if let Some(index) = &self.picture_submission {
            self.device().poll(PollType::Wait {
                submission_index: Some(index.clone()),
                timeout: Some(timeout),
            })?;
            self.picture_submission = None;
            self.picture_uploads.clear();
        }
        Ok(())
    }

    /// Release departing textures before allocating their replacements.
    pub fn retain_pictures(
        &mut self,
        keep: impl Fn(crate::PictureId) -> bool,
        timeout: Duration,
    ) -> Result<()> {
        if self.stills.pictures.keys().any(|&id| !keep(id)) {
            self.finish_pictures(timeout)?;
            self.stills.retain_pictures(|key, _| keep(key));
        }
        Ok(())
    }

    /// Submit validated rows. Dropping the source handle alone cannot free its slot.
    pub fn upload_picture(
        &mut self,
        key: crate::PictureId,
        plan: &crate::PicturePlan,
        pixels: &[u8],
        timeout: Duration,
    ) -> Result<()> {
        if self.picture_uploads.len() == crate::MAX_PICTURE_UPLOADS {
            self.finish_pictures(timeout)?;
        }
        let (texture, bytes, index) =
            self.convert_image(pixels, plan.format, &self.gpu.picture, plan.extent)?;
        self.picture_uploads.push(bytes);
        self.picture_submission = Some(index);
        let view = self.view(&texture);
        self.stills.pictures.insert(key, self.sample(&view, &view));
        Ok(())
    }

    /// Move the reusable images into the next scene's handover at retirement.
    pub fn take_stills(&mut self, timeout: Duration) -> Result<Stills> {
        self.finish_pictures(timeout)?;
        Ok(std::mem::take(&mut self.stills))
    }

    fn compile(device: Device, queue: Queue, output: OutputFormat) -> Result<Pipeline> {
        let pipeline = effects::plain(&device);
        let picture =
            ImagePipeline::new(&device, ColorDesc::SRGB_STRAIGHT, TextureFormat::Rgba8Unorm)?;
        let image = ImagePipeline::new(&device, ColorDesc::SRGB_STRAIGHT, WORKING_FORMAT)?;
        let image16 = ImagePipeline::new(
            &device,
            ColorDesc {
                bits: Some(16),
                ..ColorDesc::SRGB_STRAIGHT
            },
            WORKING_FORMAT,
        )?;
        let output = match output {
            OutputFormat::Working => None,
            OutputFormat::Rgba8 => Some(conversion(
                &device,
                PICTURE,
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
            filtered: None,
            capture: None,
            neighbourhood: None,
            picture,
            image,
            image16,
            output,
            planes: Vec::new(),
        };
        Ok(gpu)
    }

    /// Save the compiled conversions independently of scene storage.
    pub fn pipeline(&self) -> Pipeline {
        self.gpu.clone()
    }

    fn targets(
        gpu: Pipeline,
        width: u32,
        height: u32,
        stills: Stills,
        snapshot: &Snapshot,
        effects: Option<effects::Effects>,
    ) -> Self {
        let usage = TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_SRC;
        let working = target(&gpu.device, width, height, WORKING_FORMAT, usage);
        let mut compositor = Self {
            stills,
            picture_uploads: Vec::new(),
            picture_submission: None,
            scene: std::sync::Arc::downgrade(&snapshot.scene),
            plan: FramePlan::new(snapshot),
            made: std::cell::Cell::new(1 + u64::from(effects.is_some())),
            effects,
            working: working.create_view(&Default::default()),
            out: None,
            resources: Vec::with_capacity(snapshot.resources().len()),
            gpu,
        };
        if let Some(pipeline) = &compositor.gpu.output {
            let out = target(
                compositor.device(),
                width,
                height,
                TextureFormat::Rgba8Unorm,
                TextureUsages::COPY_SRC,
            );
            compositor.out = Some(compositor.conversion(
                pipeline,
                &[compositor.working.clone()],
                compositor.view(&out),
            ));
        }
        compositor
    }

    /// Resident parameter storage across all passes of this scene.
    pub fn effect_bytes(&self) -> u64 {
        self.effects.as_ref().map_or(0, |e| e.buffer.size())
    }

    /// Resident working storage for neighbourhood effects, excluding parameters.
    pub fn filter_bytes(&self) -> u64 {
        self.effects
            .as_ref()
            .and_then(|e| e.filters.as_ref())
            .map_or(0, |filters| {
                filters
                    .targets
                    .iter()
                    .map(|&i| {
                        let t = self.resources[i].texture();
                        u64::from(t.width()) * u64::from(t.height()) * crate::WORKING_BYTES
                    })
                    .sum()
            })
    }

    /// Cumulative texture views, bind groups and command encoders created by
    /// this compositor. Compare before and after recording to detect churn.
    pub fn objects_created(&self) -> u64 {
        self.made.get()
    }
    fn made<T>(&self, value: T) -> T {
        self.made.set(self.made.get().saturating_add(1));
        value
    }
    fn view(&self, texture: &Texture) -> TextureView {
        self.made(texture.create_view(&Default::default()))
    }
    /// Device on which the scene was configured.
    pub fn device(&self) -> &Device {
        &self.gpu.device
    }
    /// Ordered submission queue shared with copies and publication.
    pub fn queue(&self) -> &Queue {
        &self.gpu.queue
    }

    /// Begin a single-use submission on this device.
    pub fn commands(&self) -> Commands {
        Commands {
            queue: self.queue().clone(),
            encoder: self.made(self.device().create_command_encoder(&Default::default())),
        }
    }

    /// A picture something else writes as opaque R'G'B' that is already in the
    /// working space.
    pub fn input(&self, width: u32, height: u32) -> Result<Sample> {
        check_size(self.device(), width, height)?;
        let dst = target(
            self.device(),
            width,
            height,
            TextureFormat::Rgba8Unorm,
            TextureUsages::COPY_DST | TextureUsages::TEXTURE_BINDING,
        );
        let mut commands = self.commands();
        // wgpu must record initialization before the external write or it will
        // clear the image on the first sample.
        let view = self.view(&dst);
        drop(begin(
            &mut commands.encoder,
            &view,
            LoadOp::Clear(Color::TRANSPARENT),
        ));
        commands.submit()?;
        Ok(self.sample(&view, &view))
    }

    /// Validate layout and colour before creating decoder storage.
    pub fn plane_input(&mut self, frame: FrameDesc) -> Result<PlaneInput> {
        frame.validate()?;
        let (width, height) = frame.size;
        check_size(self.device(), width, height)?;
        let (load, planes) = layout(frame.layout);
        let gpu = &mut self.gpu;
        let pipeline = plane_pipeline(&mut gpu.planes, frame, || {
            conversion(
                &gpu.device,
                load,
                frame.color,
                ColorDesc::WORKING,
                WORKING_FORMAT,
            )
        })?;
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
        let planes: Vec<_> = planes.collect();
        let len = planes
            .iter()
            .try_fold(0usize, |total, plane| -> Result<usize> {
                let (_, len) = plane_layout(plane)?;
                total
                    .checked_add(len)
                    .ok_or("plane byte count overflow".into())
            })?;
        let picture = target(
            self.device(),
            width,
            height,
            WORKING_FORMAT,
            TextureUsages::TEXTURE_BINDING,
        );
        let view = self.view(&picture);
        let views: Vec<_> = planes.iter().map(|plane| self.view(plane)).collect();
        Ok(PlaneInput {
            planes,
            len,
            conversion: self.conversion(&pipeline, &views, view.clone()),
            picture: self.sample(&view, &view),
        })
    }

    /// Queue packed planes and record their conversion before filtering.
    /// Submit the batch before overwriting any of its plane inputs.
    pub fn upload(&self, commands: &mut Commands, input: &PlaneInput, data: &[u8]) -> Result<()> {
        if commands.queue != *self.queue()
            || input.picture.pipeline != self.gpu.pipeline
            || data.len() != input.len
        {
            return Err("incompatible plane input or byte count".into());
        }
        let mut rest = data;
        for plane in &input.planes {
            let (stride, len) = plane_layout(plane)?;
            let (bytes, after) = rest
                .split_at_checked(len)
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
        input.conversion.encode(&mut commands.encoder);
        Ok(())
    }

    fn resource(&self, resource: &Resource) -> Result<Texture> {
        let texture = self.working_image(resource.size());
        if matches!(resource, Resource::White) {
            let mut commands = self.commands();
            drop(begin(
                &mut commands.encoder,
                &self.view(&texture),
                LoadOp::Clear(Color::WHITE),
            ));
            commands.submit()?;
        }
        Ok(texture)
    }

    fn working_image(&self, (w, h): (u32, u32)) -> Texture {
        target(
            self.device(),
            w,
            h,
            WORKING_FORMAT,
            TextureUsages::TEXTURE_BINDING,
        )
    }

    fn convert_image(
        &self,
        pixels: &[u8],
        depth: PictureFormat,
        rgba8: &ImagePipeline,
        (width, height): (u32, u32),
    ) -> Result<(Texture, u64, SubmissionIndex)> {
        let image = depth.select(rgba8, &self.gpu.image16);
        let format = image.source;
        let row = width
            .checked_mul(
                format
                    .block_copy_size(None)
                    .ok_or("invalid upload format")?,
            )
            .ok_or("still stride overflow")?;
        let source = texture(
            self.device(),
            width,
            height,
            format,
            TextureUsages::COPY_DST | TextureUsages::TEXTURE_BINDING,
        );
        self.queue().write_texture(
            source.as_image_copy(),
            pixels,
            TexelCopyBufferLayout {
                bytes_per_row: Some(row),
                ..Default::default()
            },
            source.size(),
        );

        let to = target(
            self.device(),
            width,
            height,
            image.resident,
            TextureUsages::TEXTURE_BINDING,
        );
        let mut commands = self.commands();
        self.conversion(&image.pipeline, &[self.view(&source)], self.view(&to))
            .encode(&mut commands.encoder);
        Ok((
            to,
            u64::from(row) * u64::from(height),
            commands.submit_index()?,
        ))
    }

    fn conversion(
        &self,
        pipeline: &RenderPipeline,
        views: &[TextureView],
        to: TextureView,
    ) -> Conversion {
        let entries: Vec<_> = (0..)
            .zip(views)
            .map(|(binding, view)| BindGroupEntry {
                binding,
                resource: BindingResource::TextureView(view),
            })
            .collect();
        let group = self.made(self.device().create_bind_group(&BindGroupDescriptor {
            label: None,
            layout: &pipeline.get_bind_group_layout(0),
            entries: &entries,
        }));
        Conversion {
            pipeline: pipeline.clone(),
            group,
            to,
        }
    }

    fn sample(&self, view: &TextureView, other: &TextureView) -> Sample {
        let pipeline = &self.gpu.pipeline;
        let group = self.made(self.device().create_bind_group(&BindGroupDescriptor {
            label: None,
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::TextureView(view),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: BindingResource::Sampler(&self.gpu.sampler),
                },
                BindGroupEntry {
                    binding: 2,
                    resource: BindingResource::TextureView(other),
                },
            ],
        }));
        Sample {
            view: view.clone(),
            group,
            pipeline: pipeline.clone(),
        }
    }

    fn parameters(
        p: DrawParams,
        canvas: [f32; 2],
        pixel: [f32; 2],
        effects: std::ops::Range<u32>,
    ) -> Result<[u8; LAYER_BYTES as usize]> {
        let fields = [
            [canvas[0], canvas[1], p.anchor[0], p.anchor[1]],
            [p.position[0], p.position[1], p.extent[0], p.extent[1]],
            [p.rotation[0], p.rotation[1], p.alpha, 0.],
            p.crop,
            p.tint,
            p.transition,
            [pixel[0], pixel[1], 0., 0.],
        ];
        let mut bytes = [0; LAYER_BYTES as usize];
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
        bytes[104..108].copy_from_slice(&effects.start.to_le_bytes());
        bytes[108..].copy_from_slice(&effects.end.to_le_bytes());
        Ok(bytes)
    }

    /// Record and submit this snapshot at an in-range composition time.
    /// Supply the active input for each requested clip index. Subsequent copies
    /// on the same queue observe the draw without a CPU completion wait.
    pub fn draw<'a>(
        &mut self,
        mut commands: Commands,
        snapshot: &Snapshot,
        t: i64,
        video: impl Fn(usize) -> Option<&'a Sample>,
    ) -> Result<()> {
        if commands.queue != *self.queue()
            || self.scene.as_ptr() != std::sync::Arc::as_ptr(&snapshot.scene)
            || !(0..snapshot.grid().duration_us()).contains(&t)
        {
            return Err("wrong device, scene or timestamp".into());
        }
        self.plan.render(snapshot, t);
        let mut next_word = 0u32;
        for pass in self.plan.passes() {
            let target = match pass.target {
                Some(i) => &self.resources.get(i).ok_or("missing target")?.view,
                None => &self.working,
            };
            let mut load = LoadOp::Clear(Color::TRANSPARENT);
            let mut open = None;
            let output = [target.texture().width(), target.texture().height()];
            for draw in &pass.draws {
                // The upload includes every draw, even one with an empty area.
                let start = next_word;
                let count = draw
                    .effects
                    .as_ref()
                    .map_or(0, |(chain, _)| chain.iter().map(Effect::words).sum::<u32>());
                next_word += count;
                let filter = if let Some(chain) = filters::Chain::new(draw, start) {
                    let Some(area) = chain.area(output) else {
                        continue;
                    };
                    Some((chain, area))
                } else {
                    None
                };
                let source = match draw.source {
                    TextureSource::Video(i) => {
                        let input = video(i).ok_or("missing active decoder")?;
                        let source = &snapshot.clips().get(i).ok_or("missing clip")?.source;
                        if input.pipeline != self.gpu.pipeline
                            || input.texture().width() != source.width
                            || input.texture().height() != source.height
                        {
                            return Err("incompatible video input".into());
                        }
                        input
                    }
                    TextureSource::Picture(key) => self
                        .stills
                        .pictures()
                        .get(&key)
                        .ok_or("missing supplied picture")?,
                    TextureSource::Resource(i) => {
                        self.resources.get(i).ok_or("missing resource")?
                    }
                };
                let p = draw.params;
                let canvas = [p.canvas.0 as f32, p.canvas.1 as f32];
                let pixel = [canvas[0] / output[0] as f32, canvas[1] / output[1] as f32];
                let (source, pipeline, params) = if let Some((chain, area)) = filter {
                    drop(open.take());
                    chain.record(self, &mut commands.encoder, source, area, pixel)?
                } else {
                    let (pipeline, range) = if count == 0 {
                        (&self.gpu.pipeline, 0..0)
                    } else {
                        (&self.effects.as_ref().unwrap().pipeline, start..next_word)
                    };
                    let params = Self::parameters(p, canvas, pixel, range)?;
                    (source, pipeline, params)
                };
                let render = open.get_or_insert_with(|| {
                    begin(&mut commands.encoder, target, load).forget_lifetime()
                });
                load = LoadOp::Load;
                render.set_pipeline(pipeline);
                if count != 0 {
                    render.set_bind_group(1, &self.effects.as_ref().unwrap().group, &[]);
                }
                render.set_bind_group(0, &source.group, &[]);
                render.set_immediates(0, &params);
                render.draw(0..4, 0..1);
            }
            if open.is_none() {
                drop(begin(&mut commands.encoder, target, load));
            }
        }
        if let Some(size) = BufferSize::new(u64::from(next_word) * crate::WORD_BYTES) {
            let effects = self.effects.as_ref().unwrap();
            effects.upload(self.queue(), &self.plan, size)?;
        }
        if let Some(out) = &self.out {
            out.encode(&mut commands.encoder);
        }
        let index = commands.submit_index()?;
        if !self.stills.pictures.is_empty() {
            self.picture_submission = Some(index);
        }
        Ok(())
    }

    /// Canvas dimensions in pixels.
    pub fn size(&self) -> (u32, u32) {
        (
            self.working.texture().width(),
            self.working.texture().height(),
        )
    }
    /// Representation returned by [Self::texture].
    pub fn output(&self) -> OutputFormat {
        self.gpu.output()
    }
    /// Borrow the latest picture until another draw replaces it.
    pub fn texture(&self) -> &Texture {
        self.out
            .as_ref()
            .map_or(&self.working, |out| &out.to)
            .texture()
    }
}

fn plane_pipeline<P: Clone>(
    cache: &mut Vec<(PlaneLayout, ColorDesc, P)>,
    frame: FrameDesc,
    compile: impl FnOnce() -> Result<P>,
) -> Result<P> {
    if let Some((_, _, pipeline)) = cache
        .iter()
        .find(|(l, c, _)| (*l, *c) == (frame.layout, frame.color))
    {
        return Ok(pipeline.clone());
    }
    let pipeline = compile()?;
    cache.push((frame.layout, frame.color, pipeline.clone()));
    Ok(pipeline)
}

fn plane_layout(plane: &Texture) -> Result<(u32, usize)> {
    let sample = plane
        .format()
        .block_copy_size(None)
        .ok_or("unsupported plane format")?;
    let stride = plane
        .width()
        .checked_mul(sample)
        .ok_or("plane row overflow")?;
    let len = usize::try_from(u64::from(stride) * u64::from(plane.height()))?;
    Ok((stride, len))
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

const PICTURE16: &str = "
@group(0) @binding(0) var picture: texture_2d<u32>;
fn load(p: vec2u) -> vec4f { return vec4f(textureLoad(picture,p,0)) / 65535.; }
";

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
    Ok(render_pipeline(
        device,
        &module,
        format,
        ("vs", "fs"),
        None,
        false,
    ))
}

fn render_pipeline(
    device: &Device,
    shader: &ShaderModule,
    format: TextureFormat,
    (vertex, fragment): (&str, &str),
    layout: Option<&PipelineLayout>,
    blend: bool,
) -> RenderPipeline {
    device.create_render_pipeline(&RenderPipelineDescriptor {
        label: None,
        layout,
        vertex: VertexState {
            module: shader,
            entry_point: Some(vertex),
            compilation_options: Default::default(),
            buffers: &[],
        },
        fragment: Some(FragmentState {
            module: shader,
            entry_point: Some(fragment),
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
    texture: &TextureView,
    load: LoadOp<Color>,
) -> RenderPass<'a> {
    encoder.begin_render_pass(&RenderPassDescriptor {
        color_attachments: &[Some(RenderPassColorAttachment {
            view: texture,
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
    fn plane_pipeline_reuses_the_same_description_across_extents() {
        use weftcut_color::{Alpha, Encoding, Matrix, Primaries, Transfer};
        let mut cache = Vec::new();
        for (id, transfer) in [Transfer::Bt1886, Transfer::Pq, Transfer::Hlg, Transfer::Pq]
            .into_iter()
            .enumerate()
        {
            let frame = FrameDesc {
                size: (192 << id, 144 << id),
                layout: PlaneLayout::I420p10,
                color: ColorDesc {
                    primaries: Primaries::Bt2020,
                    encoding: Encoding::YCbCr(Matrix::Bt2020Ncl),
                    alpha: Alpha::Opaque,
                    bits: Some(10),
                    full_range: false,
                    transfer,
                },
            };
            let compiled = plane_pipeline(&mut cache, frame, || Ok(id)).unwrap();
            assert_eq!(compiled, [0, 1, 2, 1][id]);
        }
    }

    #[test]
    fn quoted_pixel_sizes_are_those_of_the_formats() {
        let bytes = |format: TextureFormat| format.block_copy_size(None).map(u64::from);
        assert_eq!(bytes(TextureFormat::Rgba16Uint), Some(crate::RGBA16_BYTES));
        assert_eq!(bytes(WORKING_FORMAT), Some(crate::WORKING_BYTES));
        assert_eq!(bytes(TextureFormat::Rgba8Unorm), Some(crate::RGBA8_BYTES));
    }
}
