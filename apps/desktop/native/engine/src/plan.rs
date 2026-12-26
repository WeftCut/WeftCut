//! Preflight and resource quotes.
use super::*;
#[cfg(windows)]
use weftcut_color::Alpha;
use weftcut_color::{Encoding, Transfer};
use weftcut_video::{RGBA8_BYTES, WORKING_BYTES};

/// Rejected configuration value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConfigError {
    /// Reserved serial.
    ZeroIdentity,
    /// Cut horizon cannot be represented, or preparation lacks a positive horizon.
    Lookahead,
    /// A GPU wait needs a finite, positive millisecond timeout.
    GpuTimeout,
    /// No storage budget.
    Budget,
    /// Platform notification resources unavailable.
    Wait,
}

/// Host scheduling and speculation choices.
#[derive(Clone, Copy, Debug)]
pub struct Policy {
    pub(crate) timing: Timing,
    pub(crate) pictures: PictureWindow,
    pub(crate) gpu_timeout_ms: u32,
    pub(crate) cut_lookahead_us: i64,
    pub(crate) decode_ahead: bool,
    pub(crate) prepare_next: bool,
}
impl Policy {
    /// Zero horizon disables proximity retention. Preparation requires a positive horizon.
    /// GPU waits use the supplied millisecond timeout per operation. Zero and
    /// the Windows infinite-wait sentinel (`u32::MAX`) are invalid.
    pub fn new(
        timing: Timing,
        cut_lookahead_us: u64,
        decode_ahead: bool,
        prepare_next: bool,
        gpu_timeout_ms: u32,
    ) -> Result<Self, ConfigError> {
        let cut_lookahead_us =
            i64::try_from(cut_lookahead_us).map_err(|_| ConfigError::Lookahead)?;
        if prepare_next && cut_lookahead_us == 0 {
            return Err(ConfigError::Lookahead);
        }
        if matches!(gpu_timeout_ms, 0 | u32::MAX) {
            return Err(ConfigError::GpuTimeout);
        }
        Ok(Self {
            pictures: PictureWindow::default(),
            gpu_timeout_ms,
            timing,
            cut_lookahead_us,
            decode_ahead,
            prepare_next,
        })
    }
    /// Choose the root frame distances for requesting and retaining host pictures.
    pub fn with_picture_window(mut self, window: PictureWindow) -> Self {
        self.pictures = window;
        self
    }
    /// Look-ahead interval in composition microseconds.
    pub fn cut_lookahead_us(self) -> i64 {
        self.cut_lookahead_us
    }
    /// Decode the next grid position of the same clip after importing its current picture.
    pub fn decode_ahead(self) -> bool {
        self.decode_ahead
    }
}

/// Allowed device class.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdapterPolicy {
    /// CPU adapters are permitted.
    AllowSoftware,
    /// Require hardware even when a software device is cached.
    RequireHardware,
}
/// Input storage shared by all placements in a decoder slot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceKind {
    /// Packed CPU data.
    Planes,
    /// Keyed D3D11 textures.
    #[cfg(windows)]
    D3d11,
}
/// One immutable graph intent. Submission takes ownership to align whole slots.
pub struct Stage {
    /// Planned scene including its render scale. See [Snapshot::scaled].
    pub snapshot: Snapshot,
    /// Timing and optional work.
    pub policy: Policy,
    /// Device requirement.
    pub adapter: AdapterPolicy,
    /// Publication representation.
    pub output: OutputFormat,
}

/// Unsupported scene or route.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// Named transport unavailable.
    Transport,
    /// Unsupported colour, layout or source dimensions.
    Descriptor,
    /// A supplied picture was unavailable or its rows were invalid.
    Picture {
        /// Key requested from the host.
        key: u64,
        /// Host or validation diagnostic.
        reason: String,
    },
    /// The provider reported the requested picture absent.
    Absent(PictureId),
    /// A still file could not be read, decoded or accepted.
    Still(weftcut_video::compositor::StillFailure),
    /// No suitable adapter.
    Adapter,
    /// Host-specific support decision.
    Other(String),
}

/// Malformed resource request or reply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StageError {
    /// Size, count or aggregate not representable.
    Overflow,
    /// Invalid dimensions or slot.
    Extent,
    /// Failed to reserve bookkeeping storage.
    Allocation,
    /// Grant violates plan, resource or representation limits.
    Grant,
}

/// Independent maxima for a whole scheduled slot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SlotDemand {
    /// Snapshot slot index.
    pub slot: u32,
    /// Storage required by the decoder.
    pub source_kind: SourceKind,
    /// Width of a largest coded frame.
    pub width: u32,
    /// Height of that same coded frame.
    pub height: u32,
    /// Maximum coded area.
    pub coded_pixels: u64,
    /// Largest input allocation, including a waiting packed successor if enabled.
    pub input_bytes: u64,
}
/// Existing reservation proposed for reuse.
#[derive(Clone, Copy, Debug)]
pub struct RetainedCredit {
    /// Destination slot.
    pub slot: u32,
    /// Cursor incarnation at quote time. Pass it through untouched and decide
    /// by [Self::credit]. A later rebind invalidates the proposal.
    pub owner: OwnerId,
    /// Host reservation.
    pub credit: CreditId,
}
/// One scheduled video placement of the quoted scene.
#[derive(Clone, Debug)]
pub struct ClipQuote {
    /// Authored layer identity in its composition.
    pub layer: Arc<str>,
    /// Input shared by placements of the same video.
    pub source: Arc<weftcut_video::Source>,
    /// Half-open root microsecond interval.
    pub interval: std::ops::Range<i64>,
    /// Decoder slot after alignment with the serving scene, as [Selection::slot] reports it.
    pub slot: u32,
}
/// Checked texture and decode-ahead storage quote. Add host storage and any optional spare separately.
#[derive(Debug)]
pub struct Plan {
    pub(crate) inputs: Arc<Vec<InputRequirements>>,
    /// Address of this immutable quote.
    pub id: PlanId,
    /// Canvas dimensions.
    pub size: (u32, u32),
    /// Root frame grid: rate and duration.
    pub grid: playback::Grid,
    /// Every video placement, indexed by [Selection::clip_index].
    pub clips: Vec<ClipQuote>,
    /// Compositor adapter in `weftcut_d3d::luid_string` form, or None where
    /// unavailable. Create shared outputs on this adapter before granting.
    pub adapter_luid: Option<String>,
    /// Delivery format.
    pub output: OutputFormat,
    /// All scheduled decoder slots.
    pub slots: Vec<SlotDemand>,
    /// Live foreground cursors in transfer priority order. Clips visible at
    /// the nearest grid position come first, then other clips. Each group
    /// is ordered by ascending destination slot. Planning uses the candidate's
    /// latest accepted observation, then the current scene's, then zero.
    /// Each credit names one destination in `slots`. The current scene keeps
    /// serving while you decide, so a cursor can retire before transfer.
    pub retained: Vec<RetainedCredit>,
    /// Scene textures including retained stills and worst-case still uploads.
    pub scene_bytes: u64,
    /// Peak picture component of the scene quote.
    pub picture_bytes: u64,
    /// Root distances used to compute the peak and dispatch demands.
    pub picture_window: PictureWindow,
    /// Working and optional display canvas.
    pub target_bytes: u64,
    /// Peak with overlapping old resources, before new publication storage or spare.
    pub candidate_peak_bytes: u64,
    /// Direct cost of one independent packed output.
    pub output_bytes: u64,
    /// Aligned staging storage for readback.
    pub readback_bytes: u64,
    /// Maximum spare allocation.
    pub spare_bytes: u64,
    /// Total scheduled area.
    pub coded_pixels: u64,
    /// A spare is possible. If allowed, budget up to `decoder_threads + 1`
    /// owner threads from scene configuration through retirement, even while
    /// the spare has no decoder credit.
    pub preparation_possible: bool,
}

/// Permission for a particular plan. Individual decoder credits are still required.
#[derive(Debug)]
pub struct Grant<B> {
    /// Exact plan being answered.
    pub plan: PlanId,
    /// Distinct credits from [Plan::retained] permitted to cover their entire
    /// destination slot demand. Empty declines all. Unknown or repeated IDs
    /// invalidate the grant. The engine takes still-live proposals in plan
    /// order within both foreground limits. The order of IDs in the governor's
    /// reply does not change priority. Keep each reservation until
    /// [Governor::retired], including across subsequent replacements.
    pub retained: Vec<CreditId>,
    /// Foreground thread ceiling, one through slot count, zero without video.
    /// Retained cursors sharing a worker stay together. The engine starts
    /// fewer threads if the remaining slots cannot use the full grant.
    pub decoder_threads: u32,
    /// Simultaneously open foreground cursors including retained ones, same range.
    pub max_active_decoders: u32,
    /// Allow one separately admitted decoder. If a slot can use the spare,
    /// budget up to `decoder_threads + 1` owner threads for the scene's
    /// lifetime, including while a loan is pending or denied.
    pub allow_spare: bool,
    /// Generation-specific host storage.
    pub outputs: B,
}

pub(crate) fn sum(values: impl IntoIterator<Item = u64>) -> Result<u64, StageError> {
    values
        .into_iter()
        .try_fold(0u64, |n, v| n.checked_add(v).ok_or(StageError::Overflow))
}
fn bytes(n: u64, b: u64) -> Result<u64, StageError> {
    n.checked_mul(b).ok_or(StageError::Overflow)
}
fn area((w, h): (u32, u32)) -> Result<u64, StageError> {
    if w == 0 || h == 0 {
        return Err(StageError::Extent);
    }
    bytes(w.into(), h.into())
}

pub(crate) fn input(s: &Source, req: InputRequirements, ahead: bool) -> Result<u64, EndReason> {
    let size = (s.width, s.height);
    let pixels = area(size)?;
    let bad = EndReason::Refused(Refusal::Descriptor);
    match req {
        InputRequirements::Planes(d) => {
            let packed = match d.layout {
                PlaneLayout::Nv12 => bytes(pixels, 3)? / 2,
                PlaneLayout::I420p10 => bytes(pixels, 3)?,
            };
            if size != d.size
                || d.validate().is_err()
                || d.color.primaries != s.primaries
                || d.color.transfer != Transfer::Bt1886
                || d.color.encoding != Encoding::YCbCr(s.matrix)
                || d.color.full_range != s.full_range
            {
                return Err(bad);
            }
            usize::try_from(packed).map_err(|_| StageError::Overflow)?;
            // The upload planes and converted texture remain live while the
            // next packed selection waits in the addressed reply or slot.
            let successor = if ahead { packed } else { 0 };
            Ok(sum([packed, bytes(pixels, WORKING_BYTES)?, successor])?)
        }
        #[cfg(windows)]
        InputRequirements::Shared {
            size: actual,
            color,
        } => {
            let expected = ColorDesc {
                alpha: Alpha::Opaque,
                ..ColorDesc::RGBA8_PREMULTIPLIED
            };
            if size != actual || color != expected {
                return Err(bad);
            }
            // Decoder surface plus local import.
            Ok(bytes(pixels, RGBA8_BYTES * 2)?)
        }
    }
}

pub(crate) fn readback((w, h): (u32, u32), bpp: u32) -> Result<u64, StageError> {
    use weftcut_video::compositor::wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
    // The packed length and aligned pitch must both fit the readback layout.
    let stride = w.checked_mul(bpp).ok_or(StageError::Overflow)?;
    stride.checked_mul(h).ok_or(StageError::Overflow)?;
    let pitch = stride
        .checked_next_multiple_of(COPY_BYTES_PER_ROW_ALIGNMENT)
        .ok_or(StageError::Overflow)?;
    bytes(pitch.into(), h.into())
}

impl InputRequirements {
    fn kind(self) -> SourceKind {
        match self {
            Self::Planes(_) => SourceKind::Planes,
            #[cfg(windows)]
            Self::Shared { .. } => SourceKind::D3d11,
        }
    }
}

pub(crate) fn quote(
    stage: &mut Stage,
    previous: Option<&Snapshot>,
    factory: &dyn FrameSourceFactory,
    id: PlanId,
    overlap: u64,
) -> Result<Plan, EndReason> {
    stage
        .snapshot
        .set_picture_window(stage.policy.pictures)
        .map_err(|_| StageError::Overflow)?;
    let snapshot = &stage.snapshot;
    // Reject an unrepresentable schedule before calling the host. Separating
    // input kinds can change the slot maxima, so check the final sum too.
    sum(snapshot
        .demand()
        .decoder_sizes
        .iter()
        .map(|&(w, h)| u64::from(w) * u64::from(h)))?;
    let mut inputs = Vec::new();
    inputs
        .try_reserve_exact(snapshot.clips().len())
        .map_err(|_| StageError::Allocation)?;
    for clip in snapshot.clips() {
        inputs.push(factory.supports(&clip.source).map_err(EndReason::Refused)?);
    }
    if inputs.windows(2).any(|w| w[0].kind() != w[1].kind()) {
        stage
            .snapshot
            .group_slots(|i| inputs[i].kind())
            .map_err(|_| StageError::Extent)?;
    }
    if let Some(old) = previous {
        stage.snapshot.align_slots(old);
    }
    demands(stage, inputs, id, overlap)
}

fn demands(
    stage: &Stage,
    inputs: Vec<InputRequirements>,
    id: PlanId,
    overlap: u64,
) -> Result<Plan, EndReason> {
    let snapshot = &stage.snapshot;
    let demand = snapshot.demand();
    let size = snapshot.size();
    let pixels = area(size)?;
    let output = stage.output;
    let working = bytes(pixels, WORKING_BYTES)?;
    let (target_bytes, output_bytes) = match output {
        OutputFormat::Working => (working, working),
        OutputFormat::Rgba8 => {
            let rgba = bytes(pixels, RGBA8_BYTES)?;
            (sum([working, rgba])?, rgba)
        }
    };
    let bpp = match output {
        OutputFormat::Working => WORKING_BYTES,
        OutputFormat::Rgba8 => RGBA8_BYTES,
    };
    let readback_bytes = readback(size, u32::try_from(bpp).map_err(|_| StageError::Overflow)?)?;
    usize::try_from(output_bytes).map_err(|_| StageError::Overflow)?;
    let mut slots = Vec::new();
    slots
        .try_reserve_exact(demand.decoder_sizes.len())
        .map_err(|_| StageError::Allocation)?;
    for (i, &(width, height)) in demand.decoder_sizes.iter().enumerate() {
        slots.push(SlotDemand {
            slot: u32::try_from(i).map_err(|_| StageError::Overflow)?,
            width,
            height,
            coded_pixels: area((width, height))?,
            source_kind: SourceKind::Planes,
            input_bytes: 0,
        });
    }
    let coded_pixels = sum(slots.iter().map(|s| s.coded_pixels))?;
    let mut clips = Vec::new();
    clips
        .try_reserve_exact(snapshot.clips().len())
        .map_err(|_| StageError::Allocation)?;
    for (clip, &req) in snapshot.clips().iter().zip(&inputs) {
        clips.push(ClipQuote {
            layer: clip.id.clone(),
            source: clip.source.clone(),
            interval: clip.interval.clone(),
            slot: u32::try_from(clip.slot).map_err(|_| StageError::Overflow)?,
        });
        let slot = slots.get_mut(clip.slot).ok_or(StageError::Extent)?;
        slot.source_kind = req.kind();
        slot.input_bytes =
            slot.input_bytes
                .max(input(&clip.source, req, stage.policy.decode_ahead())?);
    }
    let scene_bytes = demand.scene_bytes;
    let candidate_peak_bytes = sum([
        overlap,
        scene_bytes,
        target_bytes,
        sum(slots.iter().map(|s| s.input_bytes))?,
    ])?;
    let preparation_possible = stage.policy.prepare_next && snapshot.clips().len() > slots.len();
    let spare_bytes = if preparation_possible {
        slots
            .iter()
            .map(|s| s.input_bytes)
            .max()
            .unwrap_or_default()
    } else {
        0
    };
    Ok(Plan {
        inputs: Arc::new(inputs),
        id,
        size,
        grid: snapshot.grid(),
        adapter_luid: None,
        clips,
        output,
        slots,
        retained: Vec::new(),
        picture_bytes: demand.picture_bytes,
        picture_window: stage.policy.pictures,
        scene_bytes,
        target_bytes,
        candidate_peak_bytes,
        coded_pixels,
        output_bytes,
        readback_bytes,
        preparation_possible,
        spare_bytes,
    })
}

impl<B: OutputBinding> Grant<B> {
    pub(crate) fn validate(&self, p: &Plan) -> Result<(u16, u64), StageError> {
        let k = u32::try_from(p.slots.len()).map_err(|_| StageError::Overflow)?;
        let count = u16::try_from(self.outputs.count()).map_err(|_| StageError::Grant)?;
        let storage = bytes(p.output_bytes, count.into())?;
        if count == 0
            || storage > self.outputs.bytes()
            || self.plan != p.id
            || self.retained.iter().any(|id| {
                !p.retained.iter().any(|r| r.credit == *id)
                    || self.retained.iter().filter(|v| *v == id).count() != 1
            })
            || (self.allow_spare && !p.preparation_possible)
            || [self.decoder_threads, self.max_active_decoders]
                .into_iter()
                .any(|n| n > k || (n == 0) != (k == 0))
        {
            return Err(StageError::Grant);
        }
        let spare = if self.allow_spare { p.spare_bytes } else { 0 };
        sum([p.candidate_peak_bytes, storage, spare])?;
        Ok((
            count,
            sum([
                p.scene_bytes,
                p.target_bytes,
                storage,
                spare,
                sum(p.slots.iter().map(|s| s.input_bytes))?,
            ])?,
        ))
    }
}
