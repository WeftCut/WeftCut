//! Video producer for headless playback and inspection. The caller owns
//! transport, snapshot replacement, resource admission and output leases.

mod copy;
#[cfg(windows)]
mod cursor;
#[cfg(windows)]
mod interop;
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
    compositor::{wgpu, Compositor, Layer, Pipeline},
    Snapshot,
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

pub use crate::preview_sw::decoder::DecodeAccel;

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

    pub fn platform() -> Self {
        #[cfg(windows)]
        {
            Self::Shared
        }
        #[cfg(not(windows))]
        Self::Copy(DecodeAccel::Software)
    }
}

enum Transport {
    Copy,
    #[cfg(windows)]
    Shared {
        bridge: Bridge,
        luid: String,
        output: Option<SlotCopy>,
    },
}

impl Transport {
    fn matches(&self, surface: &Surface) -> bool {
        match (self, surface) {
            (Self::Copy, Surface::Copy) => true,
            #[cfg(windows)]
            (Self::Shared { luid, .. }, Surface::Shared { luid: incoming, .. }) => luid == incoming,
            #[cfg(windows)]
            _ => false,
        }
    }

    fn open(surface: &Surface, size: (u32, u32)) -> Result<(Self, Compositor)> {
        match surface {
            Surface::Copy => {
                let instance =
                    wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
                let mut adapters =
                    pollster::block_on(instance.enumerate_adapters(wgpu::Backends::PRIMARY));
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
                        return Ok((Self::Copy, Compositor::new(device, queue, size)?));
                    }
                }
                Err("no compatible wgpu device".into())
            }
            #[cfg(windows)]
            Surface::Shared { luid, .. } => {
                let (device, queue) = interop::matching_device(luid)?;
                let bridge = Bridge::new(&device, &queue)?;
                Ok((
                    Self::Shared {
                        bridge,
                        luid: luid.clone(),
                        output: None,
                    },
                    Compositor::new(device, queue, size)?,
                ))
            }
        }
    }

    fn detach(&mut self) {
        #[cfg(windows)]
        if let Self::Shared { output, .. } = self {
            *output = None;
        }
    }
}

enum Upload {
    Copy(wgpu::Texture),
    #[cfg(windows)]
    Shared(SlotCopy),
}

impl Upload {
    fn write(&self, gpu: &Compositor, decoded: pool::Decoded) -> Result<()> {
        match self {
            Self::Copy(input) => {
                let bytes = decoded.rgba.ok_or("no decoded pixels")?;
                gpu.queue().write_texture(
                    input.as_image_copy(),
                    &bytes,
                    wgpu::TexelCopyBufferLayout {
                        bytes_per_row: Some(input.width() * 4),
                        ..Default::default()
                    },
                    input.size(),
                );
                Ok(())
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
    layer: Layer,
}

pub struct WarmDevice {
    pipeline: Pipeline,
    transport: Transport,
}

pub struct Renderer<'a> {
    snapshot: Arc<Snapshot>,
    bindings: Vec<Option<Binding>>,
    transport: Transport,
    gpu: Compositor,
    pool: Pool,
    grant: &'a mut Budget,
}

/// The output is borrowed until the caller finishes its copy. The host
/// rechecks the playback generation before publishing that copy.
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

    /// Inspection only. Allocate packed RGBA on the CPU and a temporary
    /// padded transfer buffer, outside the resident playback textures.
    pub fn read_rgba(&self) -> Result<Vec<u8>> {
        self.gpu.read_rgba()
    }
}

impl Budget {
    fn validate(&self, snapshot: &Snapshot) -> Result<usize> {
        let demand = snapshot.demand();
        let count = demand.decoder_sizes.len();
        let pixels: u64 = demand
            .decoder_sizes
            .iter()
            .map(|&(w, h)| u64::from(w) * u64::from(h))
            .sum();
        if self.workers == 0
            || count > self.decoders
            || pixels > self.pixels
            || demand.texture_bytes > self.texture_bytes
        {
            return Err("insufficient video budget".into());
        }
        Ok(count)
    }
}

impl<'a> Renderer<'a> {
    pub fn open(snapshot: Arc<Snapshot>, grant: &'a mut Budget) -> Result<Self> {
        Self::resume(snapshot, grant, None)
    }

    pub fn resume(
        snapshot: Arc<Snapshot>,
        grant: &'a mut Budget,
        cached: Option<WarmDevice>,
    ) -> Result<Self> {
        Self::resume_with(snapshot, grant, cached, Backend::platform())
    }

    pub fn resume_with(
        snapshot: Arc<Snapshot>,
        grant: &'a mut Budget,
        cached: Option<WarmDevice>,
        backend: Backend,
    ) -> Result<Self> {
        let count = grant.validate(&snapshot)?;
        let pool = Pool::new(grant.workers.min(count), backend)?;
        let first = snapshot.first_clip();
        let initial = pool.open(&snapshot.clips()[first])?;
        let (transport, gpu) = match cached.filter(|cache| cache.transport.matches(&initial)) {
            Some(cache) => (
                cache.transport,
                Compositor::reuse(cache.pipeline, snapshot.size())?,
            ),
            None => Transport::open(&initial, snapshot.size())?,
        };
        let mut renderer = Self {
            snapshot,
            bindings: (0..count).map(|_| None).collect(),
            transport,
            gpu,
            pool,
            grant,
        };
        renderer.bind(first, initial)?;
        Ok(renderer)
    }

    pub fn park(mut self) -> WarmDevice {
        self.transport.detach();
        WarmDevice {
            pipeline: self.gpu.pipeline(),
            transport: self.transport,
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
        if width == 0 {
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
        let count = grant.validate(&next)?;
        self.retain_for(&next, grant.workers)?;
        self.pool.resize(grant.workers.min(count))?;
        self.bindings.resize_with(count, || None);
        for (slot, binding) in self.bindings.iter_mut().enumerate() {
            let Some(b) = binding else { continue };
            let previous = &self.snapshot.clips()[b.index];
            let (index, clip) = next
                .clips()
                .iter()
                .enumerate()
                .filter(|(_, c)| c.slot == slot && c.source == previous.source)
                .min_by_key(|(_, c)| c.id != previous.id)
                .ok_or("retained source lost")?;
            if previous.uniform() != clip.uniform() {
                self.gpu.update(&b.layer, clip);
            }
            b.index = index;
        }
        if self.snapshot.size() != next.size() {
            self.transport.detach();
            self.gpu = Compositor::reuse(self.gpu.pipeline(), next.size())?;
        }
        self.snapshot = next;
        *self.grant = grant;
        Ok(())
    }

    /// Bind the single externally budgeted Viewer slot. The host owns its
    /// read lease and must prove completion before the next publication.
    #[cfg(windows)]
    pub fn attach_output(
        &mut self,
        handle: std::os::windows::io::BorrowedHandle<'_>,
    ) -> Result<()> {
        let Transport::Shared { output, bridge, .. } = &mut self.transport else {
            return Err("not a shared transport".into());
        };
        *output = Some(bridge.bind(
            self.gpu.texture(),
            HANDLE(handle.as_raw_handle()),
            Direction::Publish,
        )?);
        Ok(())
    }

    pub fn publish(&self) -> Result<Option<Vec<u8>>> {
        match &self.transport {
            Transport::Copy => Ok(Some(self.gpu.read_rgba()?)),
            #[cfg(windows)]
            Transport::Shared { output, .. } => {
                let device = self.gpu.device();
                let queue = self.gpu.queue();
                output
                    .as_ref()
                    .ok_or("no viewer slot")?
                    .copy(device, queue)?;
                // Fence the On12 flush on the same queue before notifying Chromium.
                let index = queue.submit([]).ok_or("publication fence failed")?;
                device.poll(wgpu::PollType::Wait {
                    submission_index: Some(index),
                    timeout: Some(std::time::Duration::from_secs(10)),
                })?;
                Ok(None)
            }
        }
    }

    fn bind(&mut self, index: usize, surface: Surface) -> Result<()> {
        if !self.transport.matches(&surface) {
            return Err("decoder adapter mismatch".into());
        }
        let clip = &self.snapshot.clips()[index];
        let input = self.gpu.input(clip.source.width, clip.source.height)?;
        let upload = match (&self.transport, surface) {
            (Transport::Copy, Surface::Copy) => Upload::Copy(input.clone()),
            #[cfg(windows)]
            (Transport::Shared { bridge, .. }, Surface::Shared { handle, .. }) => Upload::Shared(
                bridge.bind(&input, HANDLE(handle.as_raw_handle()), Direction::Import)?,
            ),
            #[cfg(windows)]
            _ => return Err("incompatible video transport".into()),
        };
        self.bindings[clip.slot] = Some(Binding {
            index,
            imported_pts: None,
            upload,
            layer: self.gpu.bind(&input, clip),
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
                self.gpu.update(&b.layer, clip);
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
        self.gpu.draw(
            self.snapshot
                .active(t)
                .map(|(_, clip, _)| &self.bindings[clip.slot].as_ref().unwrap().layer),
        )?;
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
