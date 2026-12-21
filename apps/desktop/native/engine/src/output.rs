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
/// Binding-time borrow of a renderer.
pub struct Target<'a> {
    _renderer: &'a dyn renderer::Renderer,
}
impl<'a> Target<'a> {
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn new(r: &'a dyn renderer::Renderer) -> Self {
        Self { _renderer: r }
    }
}

/// Callback-only access to a completed picture. Pixel operations require a graphics backend.
pub struct Picture<'a> {
    _renderer: &'a dyn renderer::Renderer,
    frame: Frame,
    selections: &'a [Selection],
}
impl<'a> Picture<'a> {
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn new(
        r: &'a dyn renderer::Renderer,
        frame: Frame,
        selections: &'a [Selection],
    ) -> Self {
        Self {
            _renderer: r,
            frame,
            selections,
        }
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
/// Borrowed metadata for a secured copy.
pub struct PublicationInfo<'a> {
    /// Lifetime and timing identity.
    pub summary: PublicationSummary,
    /// One entry per active video placement.
    pub selections: &'a [Selection],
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
