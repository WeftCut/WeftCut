//! Decoder contracts and source-local failures.
use super::*;

/// Expected immutable layout. The engine calculates its texture charge.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InputRequirements {
    /// Packed, unpadded 4:2:0 samples.
    Planes(FrameDesc),
    /// Declare the exact source extent and opaque, full-range eight-bit RGB
    /// with BT.709 primaries and BT.1886 transfer. Use
    /// `ColorDesc { alpha: Alpha::Opaque, ..ColorDesc::RGBA8_PREMULTIPLIED }`.
    /// The engine checks both fields at admission and against [Input::Shared]
    /// at open and on every selection. Alpha must be 255 in every texel.
    #[cfg(windows)]
    Shared {
        /// Exact decoded extent.
        size: (u32, u32),
        /// Boundary representation.
        color: ColorDesc,
    },
}

/// Descriptor held stable by a decoder until it closes.
pub enum Input {
    /// CPU picture layout.
    Planes(FrameDesc),
    /// Keep one D3D11 texture and its owned NT handle valid until source
    /// close, including across seeks and scene revisions. Create it on the
    /// adapter named at open with SHARED_NTHANDLE and SHARED_KEYEDMUTEX.
    /// Supply a duplicable handle from IDXGIResource1::CreateSharedHandle.
    /// The engine checks the adapter LUID and opens its own duplicate with
    /// ID3D11Device1::OpenSharedResource1 on its D3D11On12 device.
    ///
    /// Binding requires DXGI_FORMAT_R8G8B8A8_UNORM at the declared extent,
    /// one mip, one array slice, sample count one, quality zero and an
    /// IDXGIKeyedMutex. See [InputRequirements::Shared] for colour and
    /// [Pixels::Shared] for access order.
    #[cfg(windows)]
    Shared {
        /// Decoded extent.
        size: (u32, u32),
        /// Shared surface representation.
        color: ColorDesc,
        /// Physical adapter identity.
        adapter_luid: String,
        /// Retained until the source closes.
        handle: std::os::windows::io::OwnedHandle,
    },
}

/// Storage for one selection.
pub enum Pixels {
    /// Immutable packed samples matching the input layout.
    Planes(Arc<Vec<u8>>),
    /// The entire [Input::Shared] texture holds this content until the next
    /// materialisation or close. Hold key zero throughout each write, flush
    /// the immediate context and release to zero before returning. Repeated
    /// selections of that materialisation return the same content ID.
    ///
    /// The engine issues any required import copy before asking this source
    /// for another picture. It holds key zero through the copy and flush,
    /// then releases to zero. It can discard obsolete results or reuse an
    /// existing import without taking the key. Never wait for a reader turn.
    #[cfg(windows)]
    Shared,
}

/// Actual decoded selection, including possible negative preroll.
pub struct Decoded {
    /// Start time in media microseconds.
    pub pts_us: i64,
    /// Known display duration, if available.
    pub duration_us: Option<i64>,
    /// Stable across repeated selection of the same materialized picture.
    pub content: ContentId,
    /// Storage ready for upload or import.
    pub pixels: Pixels,
}

/// Result of an owner operation that did not fail.
pub enum Decode {
    /// Last picture in presentation order at or before the target.
    Frame(Decoded),
    /// First picture at its true PTS, strictly after the target. Use only
    /// when the stream has no picture at or before the requested time.
    Opening(Decoded),
    /// Cooperative interruption with no selection.
    Cancelled,
}

/// Work performed during one selection, including failed or interrupted calls.
/// Leave unavailable measurements at zero.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DecodeWork {
    /// Seeks attempted by the cursor.
    pub seek_attempts: u64,
    /// Seeks avoided by the cursor.
    pub seek_vetoes: u64,
    /// Frames decoded, including skipped frames.
    pub frames_decoded: u64,
}

/// Owner-thread cursor. Open, use and destroy on one thread.
pub trait FrameSource {
    /// Immutable until close.
    fn input(&self) -> &Input;
    /// Select the last picture at the greatest PTS at or before a nonnegative
    /// target. If the target precedes the first picture, return [Decode::Opening].
    /// Record this call’s work in the initially zeroed counters.
    /// Preserve a valid cursor on cancellation or require a fresh seek.
    fn frame_at_or_before(
        &mut self,
        target_us: i64,
        cancel: &Cancel,
        work: &mut DecodeWork,
    ) -> Result<Decode, SourceError>;
}

/// Settings of the plan requesting this open. An owner can outlive that plan.
#[derive(Debug)]
pub struct OpenContext {
    /// The grant's per-decoder count. Hardware sources ignore it.
    pub software_threads: u32,
    /// Compositor adapter in `weftcut_d3d::luid_string` form (eight lowercase
    /// hex digits per half, high:low). None when unavailable. Shared D3D11
    /// sources must fail open if absent and use this exact adapter otherwise.
    pub adapter_luid: Option<String>,
}

/// Host's exact named decoder implementation. Never substitute another path.
pub trait FrameSourceFactory: Send + Sync + 'static {
    /// Producer-side preflight. No file access or resource acquisition.
    fn supports(&self, source: &Source) -> Result<InputRequirements, Refusal>;
    /// Runs on the owning decoder thread after admission. Honour cancellation during I/O.
    fn open(
        &self,
        source: &Source,
        context: &OpenContext,
        cancel: &Cancel,
    ) -> Result<Box<dyn FrameSource>, OpenError>;
}

/// Owner-side open outcome on failure.
#[derive(Debug)]
pub enum OpenError {
    /// Cooperative interruption.
    Cancelled,
    /// Actual failure, including one concurrent with interruption.
    Failed(SourceError),
}

/// Operation that failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourcePhase {
    /// Construction or probing.
    Open,
    /// Cursor repositioning.
    Seek,
    /// Reading or decoding.
    Receive,
    /// Device transfer.
    Transfer,
    /// Colour or layout conversion.
    Convert,
    /// Speculative successor.
    Ahead,
    /// Incoming clip.
    Prepare,
}

/// Decoder diagnosis.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceFailureKind {
    /// File or transport access.
    Io,
    /// Invalid media or decode failure.
    Decode,
    /// Named accelerator or format unavailable.
    Negotiation,
    /// Decoder surface failure.
    Surface,
    /// The declared and actual inputs disagree.
    Descriptor,
}

/// Unqualified error supplied by a decoder.
#[derive(Clone, Debug)]
pub struct SourceError {
    /// Failed operation.
    pub phase: SourcePhase,
    /// Diagnosis.
    pub kind: SourceFailureKind,
    /// Provider detail.
    pub message: String,
}

/// Failure qualified by the immutable binding of the job.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceFailure {
    /// Selected input file.
    pub path: std::path::PathBuf,
    /// Version used for opening.
    pub version: Option<String>,
    /// Exact requested decoder.
    pub decode_path: DecodePath,
    /// Failed operation.
    pub phase: SourcePhase,
    /// Diagnosis.
    pub kind: SourceFailureKind,
    /// Provider detail.
    pub message: String,
}
impl SourceFailure {
    /// Attach the binding's identity without consulting the failing provider again.
    pub(crate) fn from_source(s: &Source, e: SourceError) -> Self {
        Self {
            path: s.path.clone(),
            version: s.version.clone(),
            decode_path: s.decode_path.clone(),
            phase: e.phase,
            kind: e.kind,
            message: e.message,
        }
    }
}
