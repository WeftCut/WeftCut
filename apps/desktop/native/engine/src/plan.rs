//! Preflight and resource quotes.
use super::*;
use weftcut_color::{Alpha, ColorChain, Encoding, Transfer};
use weftcut_video::{RGBA8_BYTES, WORKING_BYTES};

/// Rejected configuration value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConfigError {
    /// Reserved serial.
    ZeroIdentity,
    /// Cut horizon cannot be represented, or preparation lacks a positive horizon.
    Lookahead,
    /// No storage budget.
    Budget,
    /// Platform notification resources unavailable.
    Wait,
}

/// Host scheduling and speculation choices.
#[derive(Clone, Copy, Debug)]
pub struct Policy {
    pub(crate) timing: Timing,
    pub(crate) cut_lookahead_us: i64,
    pub(crate) decode_ahead: bool,
    pub(crate) prepare_next: bool,
}
impl Policy {
    /// Zero horizon disables proximity retention. Preparation requires a positive horizon.
    pub fn new(
        timing: Timing,
        cut_lookahead_us: u64,
        decode_ahead: bool,
        prepare_next: bool,
    ) -> Result<Self, ConfigError> {
        let cut_lookahead_us =
            i64::try_from(cut_lookahead_us).map_err(|_| ConfigError::Lookahead)?;
        if prepare_next && cut_lookahead_us == 0 {
            return Err(ConfigError::Lookahead);
        }
        Ok(Self {
            timing,
            cut_lookahead_us,
            decode_ahead,
            prepare_next,
        })
    }
    /// Look-ahead interval in composition microseconds.
    pub fn cut_lookahead_us(self) -> i64 {
        self.cut_lookahead_us
    }
    /// Whether to request a successor after import.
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
/// Common input path for a scene.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Transport {
    /// Packed CPU data.
    Planes,
    /// Keyed D3D11 textures.
    #[cfg(windows)]
    SharedD3d11,
}
/// One immutable graph intent. Submission takes ownership to align whole slots.
pub struct Stage {
    /// Planned scene.
    pub snapshot: Snapshot,
    /// Timing and optional work.
    pub policy: Policy,
    /// Device requirement.
    pub adapter: AdapterPolicy,
    /// Decoder transport.
    pub transport: Transport,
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
    /// No suitable adapter.
    Adapter,
    /// Renderer unavailable in this build.
    RendererUnavailable,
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
    /// Width of a largest coded frame.
    pub width: u32,
    /// Height of that same coded frame.
    pub height: u32,
    /// Maximum coded area.
    pub coded_pixels: u64,
    /// Largest input allocation across all layouts.
    pub input_bytes: u64,
}
/// Existing reservation proposed for reuse.
#[derive(Clone, Copy, Debug)]
pub struct RetainedCredit {
    /// Destination slot.
    pub slot: u32,
    /// Host reservation.
    pub credit: CreditId,
}
/// Checked texture quote. Add host storage and any optional spare separately.
#[derive(Debug)]
pub struct Plan {
    /// Address of this immutable quote.
    pub id: PlanId,
    /// Canvas dimensions.
    pub size: (u32, u32),
    /// Delivery format.
    pub output: OutputFormat,
    /// All scheduled decoder slots.
    pub slots: Vec<SlotDemand>,
    /// Compatible credits proposed for transfer. Empty in this build until the renderer supports retention.
    pub retained: Vec<RetainedCredit>,
    /// Immutable scene textures.
    pub scene_bytes: u64,
    /// Working and optional display canvas.
    pub target_bytes: u64,
    /// Peak with overlapping old resources, before new publication storage or spare.
    pub candidate_peak_bytes: u64,
    /// Direct cost of one independent packed output.
    pub output_bytes: u64,
    /// Padded staging and any additional packed conversion scratch for readback.
    pub readback_bytes: u64,
    /// Maximum spare allocation.
    pub spare_bytes: u64,
    /// Total scheduled area.
    pub coded_pixels: u64,
    /// Host may grant one spare.
    pub preparation_possible: bool,
}

/// Permission for a particular plan. Individual decoder credits are still required.
#[derive(Debug)]
pub struct Grant<B> {
    /// Exact plan being answered.
    pub plan: PlanId,
    /// Foreground owners, one through slot count, zero without video.
    pub decoder_threads: u32,
    /// Simultaneously open foreground cursors, same range.
    pub max_active_decoders: u32,
    /// Allow an additional separately admitted decoder.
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

pub(crate) fn input(
    s: &Source,
    transport: Transport,
    req: InputRequirements,
) -> Result<u64, EndReason> {
    let size = (s.width, s.height);
    let pixels = area(size)?;
    let bad = EndReason::Refused(Refusal::Descriptor);
    match req {
        InputRequirements::Planes(d) => {
            let (bits, packed) = match d.layout {
                PlaneLayout::Nv12 => (8, bytes(pixels, 3)? / 2),
                PlaneLayout::I420p10 => (10, bytes(pixels, 3)?),
            };
            let expected = ColorDesc {
                primaries: s.primaries,
                transfer: Transfer::Bt1886,
                encoding: Encoding::YCbCr(s.matrix),
                full_range: s.full_range,
                bits: Some(bits),
                alpha: Alpha::Opaque,
            };
            if transport != Transport::Planes
                || size != d.size
                || !s.width.is_multiple_of(2)
                || !s.height.is_multiple_of(2)
                || d.color != expected
                || ColorChain::new(d.color, ColorDesc::WORKING).is_err()
            {
                return Err(bad);
            }
            usize::try_from(packed).map_err(|_| StageError::Overflow)?;
            Ok(sum([packed, bytes(pixels, WORKING_BYTES)?])?)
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
            if transport != Transport::SharedD3d11 || size != actual || color != expected {
                return Err(bad);
            }
            // Decoder surface plus local import.
            Ok(bytes(pixels, RGBA8_BYTES * 2)?)
        }
    }
}

pub(crate) fn readback((w, h): (u32, u32), bpp: u32) -> Result<u64, StageError> {
    use weftcut_video::compositor::wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
    // Compositor::read_texture computes both packed length and aligned pitch in u32.
    let stride = w.checked_mul(bpp).ok_or(StageError::Overflow)?;
    stride.checked_mul(h).ok_or(StageError::Overflow)?;
    let pitch = stride
        .checked_next_multiple_of(COPY_BYTES_PER_ROW_ALIGNMENT)
        .ok_or(StageError::Overflow)?;
    bytes(pitch.into(), h.into())
}

pub(crate) fn quote(
    stage: &Stage,
    f: &dyn FrameSourceFactory,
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
    // Working readback holds packed bytes while collecting half-float samples.
    let readback_bytes = match output {
        OutputFormat::Working => sum([
            readback(
                size,
                u32::try_from(WORKING_BYTES).map_err(|_| StageError::Overflow)?,
            )?,
            working,
        ])?,
        OutputFormat::Rgba8 => readback(
            size,
            u32::try_from(RGBA8_BYTES).map_err(|_| StageError::Overflow)?,
        )?,
    };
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
            input_bytes: 0,
        });
    }
    let coded_pixels = sum(slots.iter().map(|s| s.coded_pixels))?;
    for clip in snapshot.clips() {
        let source = &clip.source;
        let req = f
            .supports(source, stage.transport)
            .map_err(EndReason::Refused)?;
        let slot = slots.get_mut(clip.slot).ok_or(StageError::Extent)?;
        slot.input_bytes = slot.input_bytes.max(input(source, stage.transport, req)?);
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
        id,
        size,
        output,
        slots,
        retained: Vec::new(),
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
