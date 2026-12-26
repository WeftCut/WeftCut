//! Generation-local output storage and publication capabilities.
use super::*;
use crate::wake::Bell;
use std::sync::atomic::{AtomicU8, Ordering};

/// Independent storage for one generation. Validate the resource list before answering.
pub trait OutputBinding: Send + 'static {
    /// Exact number of resources, from one through u16::MAX.
    fn count(&self) -> u32;
    /// Approved packed storage bytes across those resources.
    fn bytes(&self) -> u64;
}

/// Index qualified by its unique binding generation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OutputId {
    /// Binding generation.
    pub set: OutputSetId,
    /// Zero-based storage index.
    pub index: u16,
}

/// Source selection for one placed video layer.
#[derive(Clone, Copy, Debug)]
pub struct Selection {
    /// Snapshot-local instance.
    pub clip_index: u32,
    /// Scheduled slot.
    pub slot: u32,
    /// Decoder incarnation.
    pub owner: OwnerId,
    /// Mapped target in media time.
    pub requested_source_us: i64,
    /// Actual selected timestamp.
    pub pts_us: i64,
    /// Known duration.
    pub duration_us: Option<i64>,
}
/// Failure accessing, allocating or copying picture storage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PictureError {
    /// Readback or transport does not match the configured output.
    Format,
    /// Storage belongs to another device or target, or has an incompatible description.
    Incompatible,
    /// Provider failure while allocating, reading or synchronizing.
    Graphics(String),
    /// Confirmed device loss.
    DeviceLost(DeviceFailure),
}
/// Readback failure.
pub type ReadError = PictureError;
/// Destination allocation or import failure.
pub type BindError = PictureError;
/// Transfer or synchronization failure.
pub type CopyError = PictureError;
impl From<PictureError> for SinkError {
    fn from(e: PictureError) -> Self {
        match e {
            PictureError::DeviceLost(d) => Self::DeviceLost(d),
            other => Self::Failed(format!("{other:?}")),
        }
    }
}

/// Binding-time access to compatible output storage.
pub struct Target<'a> {
    surface: Option<&'a video::Surface>,
}
impl<'a> Target<'a> {
    pub(crate) fn new(surface: Option<&'a video::Surface>) -> Self {
        Self { surface }
    }
    pub(crate) fn surface(&self) -> Result<&'a video::Surface, PictureError> {
        self.surface.ok_or(PictureError::Incompatible)
    }
    /// Canvas width and height in pixels.
    pub fn size(&self) -> (u32, u32) {
        self.surface.map_or((0, 0), |s| s.gpu.size())
    }
    /// Representation of independent output storage.
    pub fn format(&self) -> OutputFormat {
        self.surface
            .map_or(OutputFormat::Working, |s| s.gpu.output())
    }
    /// Colour and alpha representation of the output.
    pub fn color(&self) -> ColorDesc {
        match self.format() {
            OutputFormat::Working => ColorDesc::WORKING,
            OutputFormat::Rgba8 => ColorDesc::RGBA8_PREMULTIPLIED,
        }
    }
    /// The producing device for allocating and consuming host-owned textures.
    /// Leave device lifetime and error handling to the engine.
    pub fn device(&self) -> Result<&'a wgpu::Device, BindError> {
        Ok(self.surface()?.gpu.device())
    }
    /// Allocate one independent, sampleable copy destination. Budget this storage
    /// in the output grant. The caller owns the returned texture.
    pub fn allocate(&self) -> Result<wgpu::Texture, BindError> {
        let s = self.surface()?;
        let src = s.gpu.texture();
        let device = s.gpu.device();
        let scope = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: None,
            size: src.size(),
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: src.format(),
            usage: wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        if let Some(error) = pollster::block_on(scope.pop()) {
            return Err(PictureError::Graphics(error.to_string()));
        }
        s.access(Ok(texture))
    }
}
impl video::Surface {
    pub(crate) fn gpu_timeout(&self) -> std::time::Duration {
        std::time::Duration::from_millis(self.gpu_timeout_ms.into())
    }

    pub(crate) fn wait_for_copy(&self, index: Option<wgpu::SubmissionIndex>) -> video::Result<()> {
        self.gpu.device().poll(wgpu::PollType::Wait {
            submission_index: Some(index.ok_or("copy submission failed")?),
            timeout: Some(self.gpu_timeout()),
        })?;
        Ok(())
    }

    fn read_rows<T>(
        &self,
        dst: &mut Vec<T>,
        append: impl Fn(&mut Vec<T>, &[u8]),
    ) -> video::Result<()> {
        let texture = self.gpu.texture();
        let device = self.gpu.device();
        let bpp = texture
            .format()
            .block_copy_size(None)
            .ok_or("unknown pixel size")?;
        let stride = texture.width().checked_mul(bpp).ok_or("row too large")?;
        let pitch = stride
            .checked_next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT)
            .ok_or("row too large")?;
        let size = u64::from(pitch) * u64::from(texture.height());
        let buffer = self.readback.take().unwrap_or_else(|| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: None,
                size,
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        });
        let mut encoder = device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            texture.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    bytes_per_row: Some(pitch),
                    ..Default::default()
                },
            },
            texture.size(),
        );
        let index = self.gpu.queue().submit([encoder.finish()]);
        let (tx, rx) = std::sync::mpsc::channel();
        buffer.map_async(wgpu::MapMode::Read, .., move |result| {
            let _ = tx.send(result);
        });
        self.wait_for_copy(index)?;
        rx.try_recv()??;
        let packed = u64::from(stride) * u64::from(texture.height());
        let stride = usize::try_from(stride)?;
        let samples = usize::try_from(packed)? / std::mem::size_of::<T>();
        dst.clear();
        dst.try_reserve_exact(samples)?;
        {
            let pixels = buffer.get_mapped_range(..)?;
            for row in pixels.chunks_exact(usize::try_from(pitch)?) {
                append(dst, row.get(..stride).ok_or("short readback row")?);
            }
        }
        buffer.unmap();
        self.readback.set(Some(buffer));
        Ok(())
    }

    pub(crate) fn access<T>(&self, result: video::Result<T>) -> Result<T, PictureError> {
        self.graphics.check().map_err(|e| match e {
            EndReason::DeviceLost(d) => PictureError::DeviceLost(d),
            EndReason::Render(e) => PictureError::Graphics(e.0),
            other => PictureError::Graphics(format!("{other:?}")),
        })?;
        result.map_err(|e| PictureError::Graphics(e.to_string()))
    }
}

/// Callback-only access to a completed picture. Copies finish before returning.
pub struct Picture<'a> {
    pub(crate) target: Target<'a>,
    frame: Frame,
    selections: &'a [Selection],
}
impl<'a> Picture<'a> {
    pub(crate) fn new(target: Target<'a>, frame: Frame, selections: &'a [Selection]) -> Self {
        Self {
            target,
            frame,
            selections,
        }
    }
    /// Canvas width and height in pixels.
    pub fn size(&self) -> (u32, u32) {
        self.target.size()
    }
    /// Configured output representation.
    pub fn format(&self) -> OutputFormat {
        self.target.format()
    }
    /// Colour and alpha representation of the output.
    pub fn color(&self) -> ColorDesc {
        self.target.color()
    }
    fn read_into<T>(
        &self,
        dst: &mut Vec<T>,
        append: impl Fn(&mut Vec<T>, &[u8]),
    ) -> Result<(), ReadError> {
        let s = self.target.surface()?;
        let start = s.clock.now_us();
        let result = s.read_rows(dst, append);
        let mut waits = s.waits.get();
        add(
            &mut waits.readback_wait_total_us,
            s.clock.now_us().saturating_sub(start),
            &mut waits.overflow,
        );
        s.waits.set(waits);
        s.access(result)
    }
    /// Read independent packed premultiplied RGBA bytes from an RGBA8 stage.
    pub fn read_rgba(&self) -> Result<Vec<u8>, ReadError> {
        let mut dst = Vec::new();
        self.read_rgba_into(&mut dst)?;
        Ok(dst)
    }
    /// Replace the vector with packed premultiplied RGBA8, reusing its capacity.
    pub fn read_rgba_into(&self, dst: &mut Vec<u8>) -> Result<(), ReadError> {
        if self.format() != OutputFormat::Rgba8 {
            return Err(ReadError::Format);
        }
        self.read_into(dst, Vec::extend_from_slice)
    }
    /// Read packed working RGBA half-float bits from a working stage.
    pub fn read_working(&self) -> Result<Vec<u16>, ReadError> {
        let mut dst = Vec::new();
        self.read_working_into(&mut dst)?;
        Ok(dst)
    }
    /// Replace the vector with packed working RGBA half-float bits, reusing its capacity.
    pub fn read_working_into(&self, dst: &mut Vec<u16>) -> Result<(), ReadError> {
        if self.format() != OutputFormat::Working {
            return Err(ReadError::Format);
        }
        self.read_into(dst, |out, row| {
            out.extend(
                row.as_chunks::<2>()
                    .0
                    .iter()
                    .copied()
                    .map(u16::from_le_bytes),
            );
        })
    }
    /// Copy into a same-device, single-sample 2D COPY_DST texture matching
    /// this picture. Wait for completion before returning ownership.
    pub fn copy_to(&self, destination: &wgpu::Texture) -> Result<(), CopyError> {
        let s = self.target.surface()?;
        let source = s.gpu.texture();
        if source.size() != destination.size()
            || source.format() != destination.format()
            || destination.sample_count() != 1
            || destination.dimension() != wgpu::TextureDimension::D2
            || !destination.usage().contains(wgpu::TextureUsages::COPY_DST)
        {
            return Err(CopyError::Incompatible);
        }
        let device = s.gpu.device();
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let mut encoder = device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_texture(
            source.as_image_copy(),
            destination.as_image_copy(),
            source.size(),
        );
        let index = s.gpu.queue().submit([encoder.finish()]);
        if pollster::block_on(scope.pop()).is_some() {
            return Err(CopyError::Incompatible);
        }
        s.access(s.wait_for_copy(index))
    }
    /// Canonical composition frame.
    pub fn frame(&self) -> Frame {
        self.frame
    }
    /// Actual source times in paint order.
    pub fn selections(&self) -> &'a [Selection] {
        self.selections
    }
}
/// Stable publication metadata.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PublicationSummary {
    /// Stage attempt.
    pub session: SessionId,
    /// Transport generation.
    pub epoch: u64,
    /// Composition frame.
    pub frame: Frame,
    /// Leased storage.
    pub output: OutputId,
    /// Unique publication.
    pub ticket: Ticket,
}
/// Bound diagnostic storage even when many uploads precede a publication.
pub const ARRIVAL_LIMIT: usize = 32;

/// One stored frame installed on the compositor.
#[derive(Clone, Copy, Debug)]
pub struct PictureArrival {
    /// Distinct texture, shared across placements.
    pub id: PictureId,
    /// Root frame named in the demand.
    pub first_use: u64,
    /// First use minus the scheduler's current grid index at installation.
    pub margin: i64,
    /// Request through upload submission.
    pub total_us: u64,
    /// Wait and read including decode, absent on a packed row hit.
    pub file_us: Option<(u64, u64)>,
    /// Wait for the upload slot, write the rows and submit conversion.
    pub upload_us: u64,
}

/// Supplied textures for this draw and uploads since the previous publication.
#[derive(Default)]
pub struct PictureStats {
    /// Distinct textures required by this draw.
    pub drawn: usize,
    /// How many were resident when this draw was dispatched.
    pub hits: usize,
    /// Highest simultaneous count since the previous publication.
    pub peak: usize,
    /// Stored frames in installation order.
    pub arrivals: Vec<PictureArrival>,
    /// Further arrivals omitted from this batch.
    pub overflow: bool,
}

/// Borrowed metadata for a secured copy.
pub struct PublicationInfo<'a> {
    /// Lifetime and timing identity.
    pub summary: PublicationSummary,
    /// One entry per active video placement.
    pub selections: &'a [Selection],
    /// Supplied picture measurements.
    pub pictures: &'a PictureStats,
}

/// Output operation outcome.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SinkError {
    /// Cooperative interruption during copy only. Returning this with a live
    /// token ends the scene with a protocol failure.
    Cancelled,
    /// Binding, copy or delivery failure.
    Failed(String),
    /// Confirmed graphics device loss.
    DeviceLost(DeviceFailure),
}
impl From<SinkError> for EndReason {
    fn from(e: SinkError) -> Self {
        match e {
            SinkError::DeviceLost(d) => Self::DeviceLost(d),
            e => Self::Output(e),
        }
    }
}

/// Producer-side output callbacks. Never wait for a consumer.
pub trait Sink {
    /// Storage provided by the governor.
    type Binding: OutputBinding;
    /// Acquire this generation. Clean up partial acquisitions on failure.
    fn bind(
        &mut self,
        target: &Target<'_>,
        set: OutputSetId,
        binding: Self::Binding,
    ) -> Result<(), SinkError>;
    /// Secure independent storage including any necessary GPU synchronization.
    /// A withdrawn copy may be overwritten without publication.
    /// Return SinkError::Cancelled only when the supplied token reads cancelled.
    /// The producer checks it on return and treats a live token as a protocol failure.
    fn copy(
        &mut self,
        output: OutputId,
        picture: Picture<'_>,
        cancel: &Cancel,
    ) -> Result<(), SinkError>;
    /// Transfer the copy and the release capability together.
    fn publish(
        &mut self,
        publication: PublicationInfo<'_>,
        release: Release,
    ) -> Result<(), SinkError>;
    /// Release all renderer-side references. Consumer storage can outlive this call.
    fn unbind(&mut self, set: OutputSetId);
}

/// Single-output synchronous sink. Copy to an owned value and consume it on commit.
pub struct Consume<T, F, P> {
    pending: Option<T>,
    copy: F,
    publish: P,
}
impl<T, F, P> Consume<T, F, P>
where
    F: FnMut(Picture<'_>, &Cancel) -> Result<T, SinkError>,
    P: FnMut(PublicationInfo<'_>, T) -> Result<(), SinkError>,
{
    /// Build a synchronous consumer for MemoryGovernor.
    pub fn new(copy: F, publish: P) -> Result<Self, ConfigError> {
        Ok(Self {
            pending: None,
            copy,
            publish,
        })
    }
}
impl<T, F, P> Sink for Consume<T, F, P>
where
    F: FnMut(Picture<'_>, &Cancel) -> Result<T, SinkError>,
    P: FnMut(PublicationInfo<'_>, T) -> Result<(), SinkError>,
{
    type Binding = MemoryBinding;
    fn bind(&mut self, _: &Target<'_>, _: OutputSetId, _: MemoryBinding) -> Result<(), SinkError> {
        Ok(())
    }
    fn copy(&mut self, _: OutputId, p: Picture<'_>, c: &Cancel) -> Result<(), SinkError> {
        self.pending = None;
        self.pending = Some((self.copy)(p, c)?);
        Ok(())
    }
    fn publish(&mut self, p: PublicationInfo<'_>, r: Release) -> Result<(), SinkError> {
        let t = self
            .pending
            .take()
            .ok_or_else(|| SinkError::Failed("missing copy".into()))?;
        (self.publish)(p, t)?;
        r.release();
        Ok(())
    }
    fn unbind(&mut self, _: OutputSetId) {
        self.pending = None;
    }
}

const HELD: u8 = 0;
const RELEASED: u8 = 1;
const ABANDONED: u8 = 2;
/// Move-only lease. Dropping it permanently withholds permission to reuse the output.
#[must_use]
pub struct Release {
    cell: Option<Arc<AtomicU8>>,
    bell: Arc<Bell>,
}
impl Release {
    fn finish(&mut self, state: u8) {
        if let Some(cell) = self.cell.take() {
            cell.store(state, Ordering::Release);
            self.bell.signal();
        }
    }
    /// Return ownership from any thread, including synchronously inside publish.
    pub fn release(mut self) {
        self.finish(RELEASED)
    }
}
impl Drop for Release {
    fn drop(&mut self) {
        self.finish(ABANDONED)
    }
}

enum State {
    Free,
    Writing,
    Leased(Ticket),
    Abandoned,
}
struct Entry {
    id: OutputId,
    state: State,
    last_write: u64,
    cell: Arc<AtomicU8>,
}
pub(crate) struct Outputs {
    pub set: OutputSetId,
    entries: Vec<Entry>,
    writes: u64,
}
impl Outputs {
    pub fn new(set: OutputSetId, count: u16) -> Result<Self, StageError> {
        let mut entries = Vec::new();
        entries
            .try_reserve_exact(count.into())
            .map_err(|_| StageError::Allocation)?;
        for index in 0..count {
            entries.push(Entry {
                id: OutputId { set, index },
                state: State::Free,
                last_write: 0,
                cell: Arc::new(AtomicU8::new(HELD)),
            });
        }
        Ok(Self {
            set,
            entries,
            writes: 0,
        })
    }
    pub fn collect(&mut self, c: &mut Counters) {
        for e in &mut self.entries {
            if let State::Leased(_ticket) = e.state {
                match e.cell.load(Ordering::Acquire) {
                    RELEASED => {
                        e.state = State::Free;
                        add(&mut c.released, 1, &mut c.overflow);
                        c.outstanding_leases = c.outstanding_leases.saturating_sub(1);
                    }
                    ABANDONED => {
                        e.state = State::Abandoned;
                        add(&mut c.abandoned_leases, 1, &mut c.overflow);
                    }
                    _ => {}
                }
            }
        }
    }
    pub fn available(&self) -> bool {
        self.entries.iter().any(|e| matches!(e.state, State::Free))
    }
    pub fn reserve(&mut self) -> Result<OutputId, EndReason> {
        let e = self
            .entries
            .iter_mut()
            .filter(|e| matches!(e.state, State::Free))
            .min_by_key(|e| e.last_write)
            .ok_or(EndReason::Internal(InternalFailure::State))?;
        e.last_write = next(&mut self.writes)?;
        e.state = State::Writing;
        Ok(e.id)
    }
    fn writing(&mut self, id: OutputId) -> Result<&mut Entry, EndReason> {
        self.entries
            .get_mut(usize::from(id.index))
            .filter(|e| e.id == id && matches!(e.state, State::Writing))
            .ok_or(EndReason::Internal(InternalFailure::State))
    }
    pub fn discard(&mut self, id: OutputId) -> Result<(), EndReason> {
        self.writing(id)?.state = State::Free;
        Ok(())
    }
    pub fn lease(
        &mut self,
        id: OutputId,
        ticket: Ticket,
        bell: &Arc<Bell>,
        c: &mut Counters,
    ) -> Result<Release, EndReason> {
        let e = self.writing(id)?;
        // Only the previous move-only capability could have freed this entry.
        // It relinquishes the cell before signalling, so reuse cannot admit an ABA release.
        e.cell.store(HELD, Ordering::Release);
        e.state = State::Leased(ticket);
        add(&mut c.outstanding_leases, 1, &mut c.overflow);
        c.peak_outstanding_leases = c.outstanding_leases.max(c.peak_outstanding_leases);
        Ok(Release {
            cell: Some(e.cell.clone()),
            bell: bell.clone(),
        })
    }
}
