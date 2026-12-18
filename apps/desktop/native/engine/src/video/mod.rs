//! Video producer for headless playback and inspection. The caller owns
//! transport, snapshot replacement, resource admission and output leases.

mod copy;
#[cfg(windows)]
mod cursor;
#[cfg(windows)]
mod interop;
#[cfg(windows)]
pub use interop::SharedOutput;
mod pool;
mod prepare;
#[cfg(windows)]
mod shared;
pub use prepare::Preparation;

#[cfg(windows)]
use interop::{Bridge, Direction, SlotCopy};
use pool::{Pool, Surface};
#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
use std::sync::Arc;
use weftcut_playback::Request;
use weftcut_video::{
    compositor::{wgpu, Compositor, Pipeline, PlaneInput},
    Snapshot, RGBA8_BYTES,
};
#[cfg(windows)]
use windows::Win32::Foundation::HANDLE;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type Cancel = Arc<dyn Fn() -> bool + Send + Sync>;

/// An exclusive grant held until all decoder owners have joined. Surface
/// area is the sum of peak coded pixel counts across admitted cursors.
pub struct Budget {
    pub workers: usize,
    pub decoders: usize,
    pub pixels: u64,
    pub texture_bytes: u64,
}

pub use weftcut_media::software::DecodeAccel;
pub use weftcut_video::compositor::OutputFormat;

#[derive(Clone)]
pub enum Backend {
    Copy(DecodeAccel),
    #[cfg(windows)]
    Shared,
}

impl Backend {
    pub fn configured() -> Result<Self> {
        if cfg!(windows) && std::env::var("WEFTCUT_NATIVE_VIDEO").as_deref() != Ok("copy") {
            return Ok(Self::platform());
        }
        let accel = match std::env::var("WEFTCUT_VIDEO_DECODER").as_deref() {
            Err(_) | Ok("software") => DecodeAccel::Software,
            #[cfg(target_os = "linux")]
            Ok("nvdec") => DecodeAccel::Nvdec,
            #[cfg(target_os = "linux")]
            Ok(device) if device.starts_with("/dev/dri/renderD") => DecodeAccel::Vaapi {
                device: device.into(),
            },
            #[cfg(target_os = "macos")]
            Ok("videotoolbox") => DecodeAccel::VideoToolbox,
            _ => return Err("unsupported video decoder".into()),
        };
        Ok(Self::Copy(accel))
    }

    /// Bytes a decoder slot's textures take per pixel: an imported picture and
    /// the copy that is sampled, or the planes (up to 3) beside the converted
    /// working picture. Both are whole RGBA8 pictures, the unit the host leases.
    fn slot_bytes(&self) -> u64 {
        match self {
            Self::Copy(_) => 3 * RGBA8_BYTES,
            #[cfg(windows)]
            Self::Shared => 2 * RGBA8_BYTES,
        }
    }

    pub fn platform() -> Self {
        #[cfg(windows)]
        {
            Self::Shared
        }
        #[cfg(not(windows))]
        Self::Copy(DecodeAccel::Software)
    }
}

/// The process's only graphics instance. With two, one enumerating adapters
/// unloads drivers while the Vulkan loader walks every instance's driver list
/// for a command on the other, and the process crashes (loader 1.4.341).
pub(crate) fn instance() -> &'static wgpu::Instance {
    static INSTANCE: std::sync::OnceLock<wgpu::Instance> = std::sync::OnceLock::new();
    INSTANCE
        .get_or_init(|| wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle()))
}

enum DecoderDevice {
    Copy,
    #[cfg(windows)]
    Shared {
        bridge: Bridge,
        luid: String,
    },
}

impl DecoderDevice {
    fn matches(&self, surface: &Surface) -> bool {
        match (self, surface) {
            (Self::Copy, Surface::Copy) => true,
            #[cfg(windows)]
            (Self::Shared { luid, .. }, Surface::Shared { luid: incoming, .. }) => luid == incoming,
            #[cfg(windows)]
            _ => false,
        }
    }

    fn open(
        surface: Option<&Surface>,
        backend: &Backend,
        size: (u32, u32),
        output: OutputFormat,
    ) -> Result<(Self, Compositor)> {
        match backend {
            Backend::Copy(_) => {
                let _ = surface;
                let mut adapters =
                    pollster::block_on(instance().enumerate_adapters(wgpu::Backends::PRIMARY));
                adapters.sort_by_key(|a| a.get_info().device_type == wgpu::DeviceType::Cpu);
                let require_hw = std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|v| v == "1");
                for adapter in adapters {
                    if require_hw
                        && !matches!(
                            adapter.get_info().device_type,
                            wgpu::DeviceType::IntegratedGpu | wgpu::DeviceType::DiscreteGpu
                        )
                    {
                        continue;
                    }
                    if let Ok((device, queue)) =
                        pollster::block_on(adapter.request_device(&Default::default()))
                    {
                        return Ok((Self::Copy, Compositor::new(device, queue, size, output)?));
                    }
                }
                Err("no compatible wgpu device".into())
            }
            #[cfg(windows)]
            Backend::Shared => {
                let id = match surface {
                    Some(Surface::Shared { luid, .. }) => Some(luid.as_str()),
                    _ => None,
                };
                let (device, queue, luid) = interop::matching_device(id)?;
                let bridge = Bridge::new(&device, &queue)?;
                Ok((
                    Self::Shared { bridge, luid },
                    Compositor::new(device, queue, size, output)?,
                ))
            }
        }
    }
}

enum Upload {
    Copy(PlaneInput),
    #[cfg(windows)]
    Shared(SlotCopy),
}

impl Upload {
    fn write(&self, gpu: &Compositor, decoded: pool::Decoded) -> Result<()> {
        match self {
            Self::Copy(input) => {
                gpu.upload(input, &decoded.planes.ok_or("no decoded planes")?.data)
            }
            #[cfg(windows)]
            Self::Shared(slot) => slot.copy(gpu.device(), gpu.queue()),
        }
    }
}

struct Binding {
    index: usize,
    imported_pts: Option<i64>,
    upload: Upload,
    texture: wgpu::Texture,
}

pub struct WarmDevice {
    pipeline: Pipeline,
    decoder_device: DecoderDevice,
}

pub struct Renderer<'a> {
    snapshot: Arc<Snapshot>,
    bindings: Vec<Option<Binding>>,
    decoder_device: DecoderDevice,
    gpu: Compositor,
    pool: Pool,
    grant: &'a mut Budget,
}

/// A completed premultiplied frame in the renderer's output format. Borrowing the render target
/// prevents another draw or snapshot replacement until the consumer is done.
pub struct Picture<'a> {
    pub position_us: i64,
    pub selections: Vec<Selection<'a>>,
    gpu: &'a Compositor,
}

pub struct Selection<'a> {
    pub id: &'a str,
    pub source_us: i64,
    pub pts_us: i64,
}

impl Picture<'_> {
    pub fn texture(&self) -> &wgpu::Texture {
        self.gpu.texture()
    }

    /// Explicit readback allocates packed pixels and a padded staging buffer.
    pub fn read_rgba(&self) -> Result<Vec<u8>> {
        self.gpu.read_rgba()
    }

    /// The working picture before output conversion, as half floats.
    pub fn read_working(&self) -> Result<Vec<u16>> {
        self.gpu.read_working()
    }
}

impl Budget {
    /// What the snapshot takes at its peak on this backend.
    pub fn quote(snapshot: &Snapshot, backend: &Backend, workers: usize) -> Result<Self> {
        let demand = snapshot.demand();
        let pixels = demand
            .decoder_sizes
            .iter()
            .map(|&(w, h)| u64::from(w) * u64::from(h))
            .sum();
        let texture_bytes = backend
            .slot_bytes()
            .checked_mul(pixels)
            .and_then(|slots| slots.checked_add(demand.texture_bytes))
            .ok_or("video budget overflow")?;
        Ok(Self {
            workers,
            decoders: demand.decoder_sizes.len(),
            pixels,
            texture_bytes,
        })
    }

    fn validate(&self, snapshot: &Snapshot, backend: &Backend) -> Result<usize> {
        let need = Self::quote(snapshot, backend, self.workers)?;
        if (self.workers == 0 && need.decoders > 0)
            || need.decoders > self.decoders
            || need.pixels > self.pixels
            || need.texture_bytes > self.texture_bytes
        {
            return Err("insufficient video budget".into());
        }
        Ok(need.decoders)
    }
}

impl<'a> Renderer<'a> {
    /// `cached` is taken only when its adapter holds the first picture and its
    /// output is the one asked for.
    pub fn open(
        snapshot: Arc<Snapshot>,
        grant: &'a mut Budget,
        cached: Option<WarmDevice>,
        backend: Backend,
        output: OutputFormat,
    ) -> Result<Self> {
        let count = grant.validate(&snapshot, &backend)?;
        let pool = Pool::new(grant.workers.min(count), backend)?;
        let first = snapshot.first_clip();
        let initial = first
            .map(|index| pool.open(&snapshot.clips()[index]))
            .transpose()?;
        let (decoder_device, mut gpu) = match cached.filter(|cache| {
            cache.pipeline.output() == output
                && initial
                    .as_ref()
                    .is_some_and(|surface| cache.decoder_device.matches(surface))
        }) {
            Some(cache) => (
                cache.decoder_device,
                Compositor::reuse(cache.pipeline, snapshot.size())?,
            ),
            None => DecoderDevice::open(initial.as_ref(), &pool.backend, snapshot.size(), output)?,
        };
        gpu.configure(&snapshot)?;
        let mut renderer = Self {
            snapshot,
            bindings: (0..count).map(|_| None).collect(),
            decoder_device,
            gpu,
            pool,
            grant,
        };
        if let (Some(i), Some(surface)) = (first, initial) {
            renderer.bind(i, surface)?;
        }
        Ok(renderer)
    }

    pub fn park(self) -> WarmDevice {
        WarmDevice {
            pipeline: self.gpu.pipeline(),
            decoder_device: self.decoder_device,
        }
    }

    pub fn retire(&mut self, slot: usize) -> Result<()> {
        if self.bindings[slot].take().is_some() {
            self.pool.retire(slot)?;
        }
        Ok(())
    }

    pub fn plan_revision(&mut self, next: &mut Snapshot, workers: usize) -> Result<Vec<usize>> {
        next.align_slots(&self.snapshot);
        self.retain_for(next, workers)
    }

    /// Retire imports and join their owners before returning the slots
    /// whose decoder credits must follow the next revision.
    fn retain_for(&mut self, next: &Snapshot, workers: usize) -> Result<Vec<usize>> {
        let sizes = &next.demand().decoder_sizes;
        let width = workers.min(sizes.len());
        if width == 0 && !sizes.is_empty() {
            return Err("no workers".into());
        }
        let mut kept = Vec::new();
        for slot in 0..self.bindings.len() {
            let old = self.snapshot.demand().decoder_sizes[slot];
            if sizes.get(slot) == Some(&old) && slot % width == slot % self.pool.width() {
                if let Some(binding) = &self.bindings[slot] {
                    let source = &self.snapshot.clips()[binding.index].source;
                    if next
                        .clips()
                        .iter()
                        .any(|clip| clip.slot == slot && &clip.source == source)
                    {
                        kept.push(slot);
                        continue;
                    }
                }
            }
            self.retire(slot)?;
        }
        Ok(kept)
    }

    /// Quiescent revision boundary. A surviving cursor can keep its imported
    /// PTS even when the clip moves or its transform changes.
    pub fn replace(&mut self, next: Arc<Snapshot>, grant: Budget) -> Result<()> {
        let count = grant.validate(&next, &self.pool.backend)?;
        self.retain_for(&next, grant.workers)?;
        self.pool.resize(grant.workers.min(count))?;
        self.bindings.resize_with(count, || None);
        for (slot, binding) in self.bindings.iter_mut().enumerate() {
            let Some(b) = binding else { continue };
            let previous = &self.snapshot.clips()[b.index];
            let (index, _) = next
                .clips()
                .iter()
                .enumerate()
                .filter(|(_, c)| c.slot == slot && c.source == previous.source)
                .min_by_key(|(_, c)| c.id != previous.id)
                .ok_or("retained source lost")?;
            b.index = index;
        }
        if self.snapshot.size() != next.size() {
            self.gpu = Compositor::reuse(self.gpu.pipeline(), next.size())?;
        }
        self.gpu.configure(&next)?;
        self.snapshot = next;
        *self.grant = grant;
        Ok(())
    }

    fn bind(&mut self, index: usize, surface: Surface) -> Result<()> {
        if !self.decoder_device.matches(&surface) {
            return Err("decoder adapter mismatch".into());
        }
        let clip = &self.snapshot.clips()[index];
        let (upload, texture) = match (&self.decoder_device, surface) {
            (DecoderDevice::Copy, Surface::Copy) => {
                let input = self.gpu.plane_input(copy::frame_desc(&clip.source)?)?;
                let texture = input.texture().clone();
                (Upload::Copy(input), texture)
            }
            #[cfg(windows)]
            (DecoderDevice::Shared { bridge, .. }, Surface::Shared { handle, .. }) => {
                let input = self.gpu.input(clip.source.width, clip.source.height)?;
                let handle = HANDLE(handle.as_raw_handle());
                let slot = bridge.bind(&input, handle, Direction::Import)?;
                (Upload::Shared(slot), input)
            }
            #[cfg(windows)]
            _ => return Err("incompatible video transport".into()),
        };
        self.bindings[clip.slot] = Some(Binding {
            index,
            imported_pts: None,
            upload,
            texture,
        });
        Ok(())
    }

    fn activate(&mut self, index: usize) -> Result<()> {
        let clips = self.snapshot.clips();
        let clip = &clips[index];
        let binding = &mut self.bindings[clip.slot];
        if let Some(b) = binding {
            if b.index == index {
                return Ok(());
            }
            if clips[b.index].source == clip.source {
                b.index = index;
                return Ok(());
            }
        }
        // Retire the old import before replacing its decoder under the same grant.
        *binding = None;
        self.bind(index, self.pool.open(clip)?)
    }

    fn validate(&self, request: &Request<Snapshot>) -> Result<()> {
        if !Arc::ptr_eq(&request.snapshot, &self.snapshot) {
            return Err("snapshot replaced".into());
        }
        if !self.snapshot.grid().contains(request.position_us) {
            return Err("outside frame grid".into());
        }
        Ok(())
    }

    /// The cancellation predicate must stay true once tripped. An obsolete
    /// request drains its work and leaves no presentable picture.
    pub fn render(
        &mut self,
        request: &Request<Snapshot>,
        cancelled: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Result<Option<Picture<'_>>> {
        self.validate(request)?;
        let t = request.position_us;
        let cancel: Cancel = Arc::new(cancelled);
        for (index, _, _) in request.snapshot.active(t) {
            if cancel() {
                return Ok(None);
            }
            self.activate(index)?;
        }
        let mut pending = Vec::new();
        let mut failure = None;
        for (_, clip, us) in self.snapshot.active(t) {
            if cancel() {
                break;
            }
            match self.pool.request(clip.slot, us, cancel.clone()) {
                Ok(job) => pending.push((clip, us, job)),
                Err(err) => {
                    failure = Some(err);
                    break;
                }
            }
        }
        let mut selections = Vec::with_capacity(pending.len());
        let mut interrupted = false;
        for (clip, source_us, job) in pending {
            let result = job.finish();
            if failure.is_some() {
                continue;
            }
            let decoded = match result {
                Ok(Some(pts)) => pts,
                Ok(None) => {
                    interrupted = true;
                    continue;
                }
                Err(err) => {
                    failure = Some(err);
                    continue;
                }
            };
            if cancel() {
                continue;
            }
            let pts_us = decoded.pts;
            let binding = self.bindings[clip.slot].as_mut().unwrap();
            // Compare against the imported PTS, since cancelled work may
            // have advanced the shared surface without importing it.
            if binding.imported_pts != Some(pts_us) {
                if let Err(err) = binding.upload.write(&self.gpu, decoded) {
                    failure = Some(err);
                    continue;
                }
                binding.imported_pts = Some(pts_us);
            }
            selections.push(Selection {
                id: &clip.id,
                source_us,
                pts_us,
            });
        }
        if let Some(err) = failure {
            return Err(err);
        }
        if interrupted || cancel() {
            return Ok(None);
        }
        self.gpu.draw(&self.snapshot, t, |i| {
            self.bindings[self.snapshot.clips()[i].slot]
                .as_ref()
                .filter(|b| b.index == i)
                .map(|b| &b.texture)
        })?;
        if cancel() {
            return Ok(None);
        }
        Ok(Some(Picture {
            position_us: t,
            selections,
            gpu: &self.gpu,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use weftcut_playback::Session;

    #[test]
    #[ignore = "requires a wgpu adapter"]
    fn a_repeated_picture_is_neither_uploaded_nor_converted_again() {
        let project =
            serde_json::from_str(include_str!("../../../video/tests/snapshot.json")).unwrap();
        let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mp4");
        let snapshot = Arc::new(Snapshot::from_project(&project, |_| Ok(file.into())).unwrap());
        let backend = Backend::Copy(DecodeAccel::Software);
        let mut budget = Budget::quote(&snapshot, &backend, 1).unwrap();
        let output = OutputFormat::Rgba8;
        let mut renderer =
            Renderer::open(snapshot.clone(), &mut budget, None, backend, output).unwrap();
        let session = Session::new(snapshot.clone(), snapshot.grid());
        let pixels = |renderer: &mut Renderer<'_>, us| {
            let picture = renderer.render(&session.inspect(us), || false);
            picture.unwrap().unwrap().read_rgba().unwrap()
        };
        let first = pixels(&mut renderer, 0);

        // Anything that converts the picture again would paint over this.
        let planes = vec![0; first.len() / 4 * 3 / 2];
        match &renderer.bindings[0].as_ref().unwrap().upload {
            Upload::Copy(input) => renderer.gpu.upload(input, &planes).unwrap(),
            #[cfg(windows)]
            Upload::Shared(_) => unreachable!(),
        }
        let marked = pixels(&mut renderer, 0);
        assert!(marked != first);
        assert!(pixels(&mut renderer, 33_333) != marked);
        assert!(pixels(&mut renderer, 0) == first);
    }
}
