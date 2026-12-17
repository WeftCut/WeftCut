//! Windows producer for headless playback and inspection. The caller owns
//! transport, snapshot replacement, resource admission and output leases.

mod cursor;
mod interop;
mod pool;
mod prepare;
pub use prepare::Preparation;

use interop::{Bridge, Direction, SlotCopy};
use pool::{Pool, Surface};
use std::{os::windows::io::AsRawHandle, sync::Arc};
use weftcut_playback::Request;
use weftcut_video::{
    compositor::{wgpu, Compositor, Layer, Pipeline},
    Snapshot,
};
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

struct Binding {
    index: usize,
    imported_pts: Option<i64>,
    copy: SlotCopy,
    layer: Layer,
}

pub struct WarmDevice {
    pipeline: Pipeline,
    bridge: Bridge,
    luid: String,
}

pub struct Renderer<'a> {
    snapshot: Arc<Snapshot>,
    bindings: Vec<Option<Binding>>,
    output: Option<SlotCopy>,
    bridge: Bridge,
    gpu: Compositor,
    luid: String,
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
        let count = grant.validate(&snapshot)?;
        let pool = Pool::new(grant.workers.min(count))?;
        let first = snapshot.first_clip();
        let initial = pool.open(&snapshot.clips()[first])?;
        let (bridge, gpu) = match cached.filter(|cache| cache.luid == initial.luid) {
            Some(cache) => (
                cache.bridge,
                Compositor::reuse(cache.pipeline, snapshot.size())?,
            ),
            None => {
                let (device, queue) = interop::matching_device(&initial.luid)?;
                (
                    Bridge::new(&device, &queue)?,
                    Compositor::new(device, queue, snapshot.size())?,
                )
            }
        };
        let mut renderer = Self {
            snapshot,
            bindings: (0..count).map(|_| None).collect(),
            output: None,
            bridge,
            gpu,
            luid: initial.luid.clone(),
            pool,
            grant,
        };
        renderer.bind(first, initial)?;
        Ok(renderer)
    }

    pub fn park(self) -> WarmDevice {
        WarmDevice {
            pipeline: self.gpu.pipeline(),
            bridge: self.bridge,
            luid: self.luid,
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
            self.output = None;
            self.gpu = Compositor::reuse(self.gpu.pipeline(), next.size())?;
        }
        self.snapshot = next;
        *self.grant = grant;
        Ok(())
    }

    /// Bind the single externally budgeted Viewer slot. The host owns its
    /// read lease and must prove completion before the next publication.
    pub fn attach_output(
        &mut self,
        handle: std::os::windows::io::BorrowedHandle<'_>,
    ) -> Result<()> {
        self.output = Some(self.bridge.bind(
            self.gpu.texture(),
            HANDLE(handle.as_raw_handle()),
            Direction::Publish,
        )?);
        Ok(())
    }

    pub fn publish(&self) -> Result<()> {
        let device = self.gpu.device();
        let queue = self.gpu.queue();
        self.output
            .as_ref()
            .ok_or("no viewer slot")?
            .copy(device, queue)?;
        // Fence the On12 flush on the same queue before notifying Chromium.
        let index = queue.submit([]).ok_or("publication fence failed")?;
        device.poll(wgpu::PollType::Wait {
            submission_index: Some(index),
            timeout: Some(std::time::Duration::from_secs(10)),
        })?;
        Ok(())
    }

    fn bind(&mut self, index: usize, surface: Surface) -> Result<()> {
        if surface.luid != self.luid {
            return Err("decoder adapter mismatch".into());
        }
        let clip = &self.snapshot.clips()[index];
        let input = self.gpu.input(clip.source.width, clip.source.height)?;
        let copy = self.bridge.bind(
            &input,
            HANDLE(surface.handle.as_raw_handle()),
            Direction::Import,
        )?;
        self.bindings[clip.slot] = Some(Binding {
            index,
            imported_pts: None,
            copy,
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
            let pts_us = match result {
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
            let binding = self.bindings[clip.slot].as_mut().unwrap();
            // Compare against the imported PTS, since cancelled work may
            // have advanced the shared surface without importing it.
            if binding.imported_pts != Some(pts_us) {
                if let Err(err) = binding.copy.copy(self.gpu.device(), self.gpu.queue()) {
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
