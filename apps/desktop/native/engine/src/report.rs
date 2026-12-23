//! Terminal causes, progress snapshots and callback delivery.
use super::*;

macro_rules! messages {
    ($($name:ident: $doc:literal),* $(,)?) => {
        $(
            #[doc = $doc]
            #[derive(Clone, Debug, PartialEq, Eq)]
            pub struct $name(pub String);
        )*
    };
}

messages! {
    HostError: "Governor callback failure.",
    HostFault: "Irrecoverable host or transport fault.",
    ProtocolFailure: "Invalid reply or protocol state.",
    DeviceFailure: "Confirmed device or adapter loss.",
    RenderFailure: "Unlocalized graphics failure.",
}

/// An engine invariant or execution failure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InternalFailure {
    /// Caught Rust unwind.
    Panic,
    /// Invalid renderer or publication transition.
    State,
    /// Operating system wait failed.
    Wait,
}

/// First cause for a stage attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EndReason {
    /// Scoped retirement.
    Parked,
    /// Destructive replacement began.
    Replaced,
    /// Orderly loop shutdown.
    Shutdown,
    /// Last control owner or required reply disappeared.
    HostGone,
    /// Unsupported scene.
    Refused(Refusal),
    /// Invalid stage or grant.
    InvalidStage(StageError),
    /// Failure on an identified binding.
    Source(SourceFailure),
    /// Required capacity unavailable.
    AdmissionDenied(Denial),
    /// Confirmed device loss.
    DeviceLost(DeviceFailure),
    /// Graphics operation failed.
    Render(RenderFailure),
    /// Binding, copy or publication failed.
    Output(SinkError),
    /// Explicit host failure.
    Host(HostFault),
    /// Broken protocol.
    Protocol(ProtocolFailure),
    /// Unexpected owner termination.
    DecoderOwnerLost(OwnerId),
    /// Allocator refused to wrap.
    IdentityExhausted,
    /// Internal failure.
    Internal(InternalFailure),
}
impl From<StageError> for EndReason {
    fn from(e: StageError) -> Self {
        Self::InvalidStage(e)
    }
}
impl From<HostError> for EndReason {
    fn from(e: HostError) -> Self {
        Self::Host(HostFault(e.0))
    }
}
pub(crate) fn add(value: &mut u64, amount: u64, overflow: &mut bool) {
    *overflow |= value.checked_add(amount).is_none();
    *value = value.saturating_add(amount);
}

macro_rules! counters {
    ($name:ident, $doc:literal, $($field:ident: $about:literal),* $(,)?) => {
        #[doc = $doc]
        #[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
        pub struct $name {
            $(
                #[doc = $about]
                pub $field: u64,
            )*
            /// An update saturated.
            pub overflow: bool,
        }
    };
}

counters! {
    DecoderCounters,
    "Decoder, preparation and graphics totals.",
    stills_decoded: "New still images decoded for this scene.",
    stills_reused: "Converted still images inherited from the preceding scene.",
    opens: "Successful source opens.",
    closes: "Destroyed sources.",
    active_owners: "Current owner threads.",
    peak_owners: "Maximum simultaneous owners.",
    seek_attempts: "Seeks attempted.",
    seek_vetoes: "Seeks avoided.",
    frames_decoded: "Decoded frames.",
    ahead_issued: "Successor jobs started.",
    ahead_matched: "Successor jobs consumed.",
    ahead_cancelled: "Successor jobs interrupted.",
    ahead_failed: "Successor failures.",
    prepare_requested: "Spare requests.",
    prepare_denied: "Denied loans.",
    prepare_opened: "Prepared sources.",
    prepare_promoted: "Transferred bindings.",
    prepare_cancelled: "Interrupted preparations.",
    prepare_failed: "Preparation failures.",
    decode_wait_total_us: "Elapsed time with foreground decoder work outstanding, across all slots.",
    mutex_wait_total_us: "Keyed mutex microseconds.",
    draw_record_submit_total_us: "CPU time recording and submitting draws in microseconds. Completion belongs to the copy.",
    readback_wait_total_us: "Readback including mapping and packing, in microseconds.",
}

/// Cumulative totals and current gauges. Scheduling publications count validated commits.
/// The outer published count measures successful sink handoffs.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counters {
    /// Clock, dispatch, recovery and commit totals and timestamps.
    pub scheduling: playback::Counters,
    /// Renderer-owned measurements.
    pub decoder: DecoderCounters,
    /// Decoder batches requested.
    pub capacity_requests: u64,
    /// Batches denied.
    pub capacity_denials: u64,
    /// Live cursors and reservations inherited from the preceding scene.
    pub credits_retained: u64,
    /// Live cursors and reservations passed to the replacing scene.
    pub credits_transferred: u64,
    /// Newly granted reservations, excluding transfers.
    pub credits_granted: u64,
    /// Reservations returned.
    pub credits_retired: u64,
    /// Copies attempted.
    pub output_copies: u64,
    /// Successful handoffs.
    pub published: u64,
    /// Matched releases.
    pub released: u64,
    /// Outstanding consumer references.
    pub outstanding_leases: u64,
    /// Largest number of outstanding references.
    pub peak_outstanding_leases: u64,
    /// Lost release capabilities.
    pub abandoned_leases: u64,
    /// Time holding a completed frame for storage.
    pub output_starved_us: u64,
    /// Time spent securing copies.
    pub publication_wait_total_us: u64,
    /// Any counter saturated.
    pub overflow: bool,
}

/// Most recent dispatch or completion.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RequestInfo {
    /// Transport generation.
    pub epoch: u64,
    /// Canonical target.
    pub frame: Frame,
}

/// Remaining host ownership at retirement.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LeaseSummary {
    /// Unreleased publications including abandoned ones.
    pub leased: u64,
    /// Capabilities dropped without release.
    pub abandoned: u64,
}

/// Frozen after the renderer and its binding have retired.
#[derive(Clone, Debug)]
pub struct FinalReport {
    /// Stage attempt.
    pub session: SessionId,
    /// Immutable first cause.
    pub reason: EndReason,
    /// Additional diagnostics in producer observation order.
    pub secondary: Vec<EndReason>,
    /// Time the first cause was recorded.
    pub terminal_us: MonoUs,
    /// Final totals.
    pub counters: Counters,
    /// Last sample accepted before close.
    pub last_observation: Option<playback::Observation>,
    /// Last target issued.
    pub last_request: Option<RequestInfo>,
    /// Last completed render.
    pub last_completion: Option<RequestInfo>,
    /// Last successful handoff.
    pub last_publication: Option<PublicationSummary>,
    /// Consumer ownership that may outlive this session.
    pub outstanding: LeaseSummary,
    /// Completion of cleanup.
    pub ended_us: MonoUs,
}

/// Installed stage.
#[derive(Clone, Copy, Debug)]
pub struct ReadyInfo {
    /// Stage attempt.
    pub session: SessionId,
    /// Bound generation.
    pub set: OutputSetId,
}
/// Replaceable progress snapshot.
#[derive(Clone, Copy, Debug)]
pub struct SessionReport {
    /// Stage attempt.
    pub session: SessionId,
    /// Totals as of this snapshot.
    pub counters: Counters,
}
/// An uninstalled stage that failed preflight or admission.
#[derive(Clone, Debug)]
pub struct StageRefusal {
    /// Candidate identity.
    pub session: SessionId,
    /// Rejection detail.
    pub reason: EndReason,
}

/// Nonblocking producer callbacks. Override only the notifications you consume.
pub trait Reports {
    /// A binding is live.
    fn ready(&mut self, _ready: ReadyInfo) {}
    /// Latest cumulative totals after every successful serving iteration.
    /// Throttle forwarding in the host, including while a picture is pending.
    fn progress(&mut self, _report: &SessionReport) {}
    /// Return true to suspend rendering until replacement or park. This keeps
    /// healthy cursors available for transfer. The host must initiate one of
    /// those operations. Otherwise the source failure ends the scene.
    fn source_failed(&mut self, _session: SessionId, _failure: &SourceFailure) -> bool {
        false
    }
    /// Candidate rejected before installation.
    fn refused(&mut self, _refusal: &StageRefusal) {}
    /// Exactly once per accepted stage while running.
    fn ended(&mut self, _report: &FinalReport) {}
    /// Follows final reporting and resource retirement.
    fn parked(&mut self, _park: ParkId) {}
}
impl Reports for () {}

/// Result retained even if a terminal callback unwinds.
#[derive(Default, Debug)]
pub struct LoopExit {
    /// Most recent completed attempt.
    pub last: Option<FinalReport>,
    /// Cause preventing further operation, absent on orderly shutdown.
    pub fatal: Option<EndReason>,
    /// A report callback unwound.
    pub reporting_failed: bool,
}
