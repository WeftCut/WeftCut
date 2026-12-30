//! MCP tool functions, transport-free. Each tool is a
//! `pub(super) async fn <name>(b: &Backend, args: <Args>) -> Result<ToolResult, McpToolError>`.
//! Errors map 1:1 onto the MCP error model in `wire.rs`.
//!
//! Only the native/compute/hybrid-compute tool handlers live here; mutation
//! tools are served by the TS actor.
//! Cloud tools (transcribe/synthesize) are gated on `feature = "speech"`.

use chrono::Utc;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[cfg(feature = "speech")]
use crate::compute_jobs::{ComputePhase, JobReporter};
#[cfg(feature = "speech")]
use crate::speech;

#[cfg(feature = "jobs")]
use crate::cache::cached_ok;
#[cfg(feature = "jobs")]
use crate::jobs;
use uuid::Uuid;

use crate::napi_backend::Backend;
use crate::state::{LayerId, LayerParams};

use super::wire::{McpToolError, ToolResult};

// ============================================================
// Shared helpers
// ============================================================

pub(super) fn parse_uuid(s: &str, field: &str) -> Result<Uuid, McpToolError> {
    Uuid::parse_str(s)
        .map_err(|e| McpToolError::invalid_params(format!("{field} not a UUID: {e}"), None))
}

/// How a layer places its source on the timeline — carried by every result
/// that answers in source time for a layer, so the caller converts without a
/// second read: `src = src_in_us + source_phase.in + (t − t_start_us) × rate`,
/// hence `t = t_start_us + (src − src_in_us − source_phase.in) / rate`.
/// `rate` is source µs per timeline µs; `source_phase` (a sub-µs exact
/// remainder) is absent when zero.
#[cfg(feature = "jobs")]
#[derive(Debug, Clone, Serialize)]
pub(super) struct LayerMapping {
    pub layer_id: LayerId,
    pub t_start_us: i64,
    pub src_in_us: i64,
    pub rate: crate::state::timing::Fraction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_phase: Option<crate::state::timing::Phase>,
}

#[cfg(feature = "jobs")]
impl LayerMapping {
    pub fn of(
        layer: &crate::state::Layer,
        src_in_us: i64,
        timing: &crate::state::timing::TimingFields,
    ) -> Self {
        Self {
            layer_id: layer.id,
            t_start_us: layer.t_start_us,
            src_in_us,
            rate: exact_rate(timing),
            source_phase: timing.source_phase.clone(),
        }
    }
}

/// A layer's playback rate as the exact rational it is stored as; identity
/// when it has no time map.
#[cfg(feature = "jobs")]
pub(super) fn exact_rate(
    timing: &crate::state::timing::TimingFields,
) -> crate::state::timing::Fraction {
    use crate::state::timing::{Fraction, TimeMap};
    match timing.time_map {
        Some(TimeMap::Affine { rate }) => rate,
        None => Fraction { num: 1, den: 1 },
    }
}

/// One shot as the MCP surface answers it: source-absolute, named so.
#[cfg(feature = "jobs")]
#[derive(Debug, Serialize)]
pub(super) struct SourceShot<'a> {
    pub index: usize,
    pub src_start_us: i64,
    pub src_end_us: i64,
    pub src_keyframe_us: i64,
    pub duration_us: i64,
    pub brightness: Option<f64>,
    pub motion: Option<f64>,
    pub sharpness: Option<f64>,
    pub flags: &'a [jobs::shot::ShotFlag],
}

/// How the answer's shot lengths spread. Percentiles are nearest-rank over the
/// shots as answered (a layer's are clipped to its window).
#[cfg(feature = "jobs")]
#[derive(Debug, Serialize, PartialEq)]
pub(super) struct ShotDurations {
    pub count: usize,
    pub total_us: i64,
    pub min_us: i64,
    pub median_us: i64,
    pub mean_us: i64,
    pub p90_us: i64,
    pub max_us: i64,
}

#[cfg(feature = "jobs")]
impl ShotDurations {
    pub fn of(durations: impl IntoIterator<Item = i64>) -> Option<Self> {
        let mut d: Vec<i64> = durations.into_iter().collect();
        if d.is_empty() {
            return None;
        }
        d.sort_unstable();
        let n = d.len();
        let total_us: i64 = d.iter().sum();
        let rank = |p: usize| d[(n * p).div_ceil(100).max(1) - 1];
        Some(Self {
            count: n,
            total_us,
            min_us: d[0],
            median_us: (d[(n - 1) / 2] + d[n / 2]) / 2,
            mean_us: total_us / n as i64,
            p90_us: rank(90),
            max_us: d[n - 1],
        })
    }
}

/// Which shots an `analyze_clips` sheet shows, and where the next page starts.
#[cfg(feature = "jobs")]
#[derive(Debug, Serialize)]
pub(super) struct SheetPage {
    /// `[clip, shot]` per shot shown, in cell order: the position in `clips`
    /// and the shot's `index` there.
    pub shown: Vec<[usize; 2]>,
    /// The position, counting every answered shot in call order, the next
    /// sheet starts at.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_from: Option<usize>,
    pub width: u32,
    pub height: u32,
    pub columns: u32,
}

/// One raw cut candidate, source-absolute.
#[cfg(feature = "jobs")]
#[derive(Debug, Serialize)]
pub(super) struct SourceCut {
    pub src_us: i64,
    pub score: f32,
}

/// One in-shot defect span, source-absolute: the wire view of
/// `jobs::shot::spans::DefectSpan`.
#[cfg(feature = "jobs")]
#[derive(Debug, Serialize)]
pub(super) struct SourceSpan {
    pub kind: jobs::shot::spans::SpanKind,
    pub src_start_us: i64,
    pub src_end_us: i64,
    pub value: f64,
}

/// `analyze_clips` and `media://{id}/analysis`: one shot report in source time,
/// with the media it describes and, for a layer, that layer's mapping. The
/// cached `ShotReport` keeps its own field names; this is its wire view.
/// `spans` is present only when the spans pass ran.
#[cfg(feature = "jobs")]
#[derive(Debug, Serialize)]
pub(super) struct SourceShotReport<'a> {
    pub media_id: crate::state::MediaId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mapping: Option<LayerMapping>,
    pub shots: Vec<SourceShot<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub durations: Option<ShotDurations>,
    pub cut_scores: Vec<SourceCut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spans: Option<Vec<SourceSpan>>,
}

#[cfg(feature = "jobs")]
impl<'a> SourceShotReport<'a> {
    pub fn new(
        media_id: crate::state::MediaId,
        mapping: Option<LayerMapping>,
        report: &'a jobs::shot::ShotReport,
    ) -> Self {
        Self {
            media_id,
            mapping,
            shots: report
                .shots
                .iter()
                .map(|s| SourceShot {
                    index: s.index,
                    src_start_us: s.t_start_us,
                    src_end_us: s.t_end_us,
                    src_keyframe_us: s.keyframe_t_us,
                    duration_us: s.t_end_us - s.t_start_us,
                    brightness: s.brightness,
                    motion: s.motion,
                    sharpness: s.sharpness,
                    flags: &s.flags,
                })
                .collect(),
            durations: ShotDurations::of(report.shots.iter().map(|s| s.t_end_us - s.t_start_us)),
            cut_scores: report
                .cut_scores
                .iter()
                .map(|c| SourceCut {
                    src_us: c.t_us,
                    score: c.score,
                })
                .collect(),
            spans: None,
        }
    }

    /// Attach the spans pass's answer, already clipped to the answer's window.
    pub fn with_spans(mut self, spans: &[jobs::shot::spans::DefectSpan]) -> Self {
        self.spans = Some(
            spans
                .iter()
                .map(|s| SourceSpan {
                    kind: s.kind,
                    src_start_us: s.t_start_us,
                    src_end_us: s.t_end_us,
                    value: s.value,
                })
                .collect(),
        );
        self
    }
}

// Track and layer mutation tools (add_track, delete_track, move_track,
// add_layers, rename_layer, set_layer_flags, update_layer_params,
// move_layers, shift_layers, trim_layer, delete_layers, split_layer,
// paste_layers) are absent — they are served by the TS actor.

#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct DetectPausesArgs {
    /// Target Audio layer id. A VideoClip id is accepted by the host, which
    /// resolves it to the Audio layer of its link before the call.
    pub layer_id: String,
    /// Peak threshold, dBFS (≤ 0). Anything strictly below it counts as
    /// quiet. Default -34.
    pub threshold_db: Option<f32>,
    /// Shortest pause to surface, in microseconds. Default 500000 (0.5s).
    pub min_pause_us: Option<i64>,
    /// Injected by the TS MCP host (sole state owner) — the SUBJECT Audio layer
    /// resolved by `layer_id`, its `MediaItem`, and the peaks file the mixer
    /// would read. `#[schemars(skip)]` keeps them OUT of the advertised tool
    /// schema; serde still deserializes them. `None` on a direct Rust call →
    /// the handler produces the same not-found error.
    #[serde(default)]
    #[schemars(skip)]
    pub layer: Option<crate::state::Layer>,
    #[serde(default)]
    #[schemars(skip)]
    pub media: Option<crate::state::MediaItem>,
    /// The baked effect sibling's peaks file when it is ready; `None` falls
    /// back to the media's own. Detection must read what PLAYS, so the bands
    /// never disagree with the waveform drawn under them.
    #[serde(default)]
    #[schemars(skip)]
    pub peaks_path: Option<String>,
    /// Injected by the host: no waveform job has run for this media since its
    /// peaks file went missing (never made, or swept), so a refusal here would
    /// wait on a job nobody started. The host decides because only it keeps the
    /// job events (`main/state/derivative-jobs.ts`); a job that is running or
    /// has failed is not started again, or a failing source would respawn one
    /// per retry.
    #[serde(default)]
    #[schemars(skip)]
    pub start_waveform_job: bool,
}

/// One pause, timeline-absolute and clipped to the layer's span.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct PauseRegion {
    pub t_start_us: i64,
    pub t_end_us: i64,
}

/// Which peaks file a detection actually read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub(super) enum PeaksSource {
    Raw,
    Fx,
}

#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct DetectPausesResult {
    pub pauses: Vec<PauseRegion>,
    /// 10th percentile of the folded peaks inside the layer's source window,
    /// dBFS; `None` when the window holds no peak or only digital silence. The
    /// referent the UI's threshold readout and its Auto button are computed
    /// against.
    pub noise_floor_db: Option<f32>,
    pub peaks_source: PeaksSource,
}

/// The pause threshold an omitted `threshold_db` resolves to, dBFS — on the
/// agent's path and the Pauses section's alike.
pub(super) const DEFAULT_PAUSE_THRESHOLD_DB: f32 = -34.0;

/// A loud run shorter than this inside a quiet run (a click, a cough) does not
/// end the pause. A constant, not a parameter: a tuned bridge on the review
/// read would make `remove_pauses` cut a different set from the one reviewed.
pub(super) const PAUSE_BRIDGE_US: i64 = 80_000;

/// dBFS → linear peak amplitude, the unit the peaks file holds.
#[cfg(feature = "jobs")]
fn amp_from_db(db: f32) -> f32 {
    10f32.powf(db / 20.0)
}

/// Linear peak amplitude → dBFS, `None` for silence (no finite level).
#[cfg(feature = "jobs")]
fn db_from_amp(amp: f32) -> Option<f32> {
    (amp > 0.0).then(|| (20.0 * amp.log10() * 10.0).round() / 10.0)
}

#[cfg(feature = "jobs")]
pub(super) async fn detect_pauses(
    b: &Backend,
    args: DetectPausesArgs,
) -> Result<ToolResult, McpToolError> {
    let layer_id = parse_uuid(&args.layer_id, "layer_id")?;
    let layer = args
        .layer
        .as_ref()
        .ok_or_else(|| McpToolError::invalid_params(format!("layer {layer_id} not found"), None))?;

    // A pause is a fact about the audio that PLAYS: only `LayerParams::Audio`
    // reaches the mixer, so a VideoClip's embedded track is not what a listener
    // hears, and reading it would cut picture by sound nobody hears. The host
    // resolves a VideoClip to the Audio member of its link before calling, so
    // one arriving here is a host bug and the refusal says so.
    let (media_id, src_in_us, src_out_us, timing) = match &layer.params {
        LayerParams::Audio(p) => (p.media, p.src_in_us, p.src_out_us, &p.timing),
        LayerParams::VideoClip(_) => {
            return Err(McpToolError::invalid_params(
                format!(
                    "layer {layer_id} is a VideoClip; pass its Audio layer (the host resolves a linked partner)",
                ),
                None,
            ));
        }
        _ => {
            return Err(McpToolError::invalid_params(
                format!("layer {layer_id} kind has no audio — pass an Audio layer"),
                None,
            ));
        }
    };
    let media = args.media.as_ref().ok_or_else(|| {
        McpToolError::invalid_params(
            format!("layer {layer_id} references missing media {media_id}"),
            None,
        )
    })?;

    let threshold_db = args.threshold_db.unwrap_or(DEFAULT_PAUSE_THRESHOLD_DB);
    let min_pause_us = args.min_pause_us.unwrap_or(500_000);
    if !threshold_db.is_finite() || threshold_db > 0.0 {
        return Err(McpToolError::invalid_params(
            format!("threshold_db {threshold_db} must be a finite dBFS value at or below 0"),
            None,
        ));
    }
    let threshold_amp = amp_from_db(threshold_db);
    if min_pause_us <= PAUSE_BRIDGE_US {
        return Err(McpToolError::invalid_params(
            format!(
                "min_pause_us {min_pause_us} must be above {PAUSE_BRIDGE_US} (a louder run shorter than that does not end a pause)"
            ),
            None,
        ));
    }

    // An fx peaks file that is not cached falls back to the raw one rather than
    // refusing, mirroring the timeline's tile fetch; export keeps its own
    // strict gate. The wait-for-the-waveform refusal is therefore raw-only.
    let (peaks_path, peaks_source) = match args.peaks_path.as_deref() {
        Some(fx) if cached_ok(std::path::Path::new(fx)) => {
            let fx = std::path::PathBuf::from(fx);
            crate::cache::touch_if_stale(&fx);
            (fx, PeaksSource::Fx)
        }
        _ => {
            let raw = b.cache.waveform(&media.file_hash_blake3);
            crate::cache::touch_if_stale(&raw);
            if !cached_ok(&raw) {
                // The same producer the timeline's waveform readers queue on a
                // miss (`commands::media::recover_derivative_read`), shared
                // with any run already in flight.
                if args.start_waveform_job && !media.file_hash_blake3.starts_with("pending-") {
                    jobs::enqueue_waveform(
                        b.events.clone(),
                        b.log_slot.clone(),
                        b.cache.snapshot(),
                        media.clone(),
                    );
                }
                let (message, data) =
                    super::wire::derivative_not_ready(&media_id.to_string(), "waveform", "");
                return Err(McpToolError::invalid_request(message, Some(data)));
            }
            (raw, PeaksSource::Raw)
        }
    };

    let peaks_file = jobs::read_peaks_file(&peaks_path)
        .map_err(|e| McpToolError::internal_error(format!("read peaks: {e:#}"), None))?;

    // Map source-relative pauses to timeline-absolute coords:
    //   timeline_t = layer.t_start_us + (source_t - layer.src_in_us)
    //   clipped to [layer.t_start_us, layer.t_end_us]
    let mut pauses = detect_pauses_in_peaks(
        &peaks_file.peaks,
        threshold_amp,
        ((min_pause_us as f64) * timing.rate()).round().max(1.0) as i64,
        ((PAUSE_BRIDGE_US as f64) * timing.rate()).round().max(0.0) as i64,
        src_in_us,
        src_out_us,
        layer.t_start_us,
        peaks_file.sample_rate,
        peaks_file.frames_per_peak,
    );
    for pause in &mut pauses {
        let origin = timing.content_time(src_in_us, 0.0);
        let map = |t: i64| {
            layer.t_start_us
                + (((t - layer.t_start_us + src_in_us) as f64 - origin) / timing.rate()).round()
                    as i64
        };
        pause.t_start_us = map(pause.t_start_us).max(layer.t_start_us);
        pause.t_end_us = map(pause.t_end_us).min(layer.t_end_us);
    }
    pauses.retain(|p| p.t_start_us < p.t_end_us);
    let noise_floor_db = db_from_amp(noise_floor_p10(
        &peaks_file.peaks,
        src_in_us,
        src_out_us,
        peaks_file.sample_rate,
        peaks_file.frames_per_peak,
    ));

    ToolResult::json(&DetectPausesResult {
        pauses,
        noise_floor_db,
        peaks_source,
    })
}

/// A video a source-analysis tool reads: a pooled item, or the source a
/// VideoClip plays (which clips the answer and adds the layer's mapping).
#[cfg(feature = "jobs")]
pub(super) struct VideoTarget<'a> {
    pub media: &'a crate::state::MediaItem,
    /// The layer, its `src_in_us` and timing — `None` for a media-addressed call.
    pub layer: Option<(
        &'a crate::state::Layer,
        i64,
        i64,
        &'a crate::state::timing::TimingFields,
    )>,
}

#[cfg(feature = "jobs")]
impl VideoTarget<'_> {
    /// The source span the answer covers: the layer's played source, or the
    /// whole item (`None` end when its duration is unknown).
    pub fn span(&self) -> (i64, Option<i64>) {
        match self.layer {
            Some((_, src_in, src_out, timing)) => (
                timing.content_time(src_in, 0.0).floor() as i64,
                Some(timing.source_end(src_out).ceil() as i64),
            ),
            None => (0, self.media.metadata.duration_us),
        }
    }
    pub fn mapping(&self) -> Option<LayerMapping> {
        self.layer
            .map(|(layer, src_in, _, timing)| LayerMapping::of(layer, src_in, timing))
    }
}

/// Resolve `media_id` / `layer_id` against the host-injected slice: one of
/// them names the video (both: the layer must play that media). `what` is the
/// tool's name for the refusals; `side` prefixes them (compare_frames).
#[cfg(feature = "jobs")]
pub(super) fn resolve_video_target<'a>(
    media_id: Option<&str>,
    layer_id: Option<&str>,
    layer: Option<&'a crate::state::Layer>,
    media: Option<&'a crate::state::MediaItem>,
    what: &str,
    side: &str,
) -> Result<VideoTarget<'a>, McpToolError> {
    let at = |f: &str| format!("{side}{f}");
    let wanted = media_id
        .map(|m| parse_uuid(m, &at("media_id")))
        .transpose()?;
    let layer = match layer_id {
        None => None,
        Some(id) => {
            let id = parse_uuid(id, &at("layer_id"))?;
            let l = layer.ok_or_else(|| {
                McpToolError::invalid_params(format!("{side}layer {id} not found"), None)
            })?;
            match &l.params {
                LayerParams::VideoClip(p) => Some((l, p.media, p.src_in_us, p.src_out_us, &p.timing)),
                _ => {
                    return Err(McpToolError::invalid_params(
                        format!("{side}layer {id} is not a VideoClip — {what} reads video; pass a VideoClip, or the media_id of a pooled video"),
                        None,
                    ))
                }
            }
        }
    };
    let media_id = match (&layer, wanted) {
        (None, None) => {
            return Err(McpToolError::invalid_params(
                format!(
                    "{what}: name {side}media_id (a pooled video) or {side}layer_id (a VideoClip)"
                ),
                None,
            ))
        }
        (Some((l, m, ..)), Some(w)) if *m != w => {
            return Err(McpToolError::invalid_params(
                format!(
                    "{side}layer {} plays media {m}, not {side}media_id {w}",
                    l.id
                ),
                None,
            ))
        }
        (Some((_, m, ..)), _) => *m,
        (None, Some(w)) => w,
    };
    let media = media.filter(|m| m.id == media_id).ok_or_else(|| {
        McpToolError::invalid_params(
            format!("{side}media {media_id} is not in the pool — project://media lists it"),
            None,
        )
    })?;
    if !matches!(media.kind, crate::state::MediaKind::Video) {
        return Err(McpToolError::invalid_params(
            format!("{side}media {media_id} is not a video — {what} needs a video source"),
            None,
        ));
    }
    Ok(VideoTarget {
        media,
        layer: layer.map(|(l, _, src_in, src_out, timing)| (l, src_in, src_out, timing)),
    })
}

/// Which `analyze_clips` passes run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub(super) enum ShotPass {
    Shots,
    Stats,
    Events,
    Spans,
}

/// Most clips one `analyze_clips` call takes. A cold scan decodes each whole
/// source in turn, so a longer list could outlast a client's tool timeout.
pub(super) const ANALYZE_CLIPS_MAX: usize = 12;

// One video of an `analyze_clips` call. `#[schemars(skip)]` on the injected
// fields keeps the advertised item exactly `{ media_id?, layer_id? }`, and the
// tool description says what each names.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct ClipRef {
    /// A pooled video.
    pub media_id: Option<String>,
    /// Or a VideoClip.
    pub layer_id: Option<String>,
    /// Injected by the TS MCP host (sole state owner) — see DetectPausesArgs.
    #[serde(default)]
    #[schemars(skip)]
    pub layer: Option<crate::state::Layer>,
    #[serde(default)]
    #[schemars(skip)]
    pub media: Option<crate::state::MediaItem>,
    /// Injected by the host when the source file is missing or was changed
    /// outside WeftCut: the refusal this clip answers with.
    #[serde(default)]
    #[schemars(skip)]
    pub unheld: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct AnalyzeClipsArgs {
    /// The videos, answered in this order.
    #[schemars(length(min = 1, max = ANALYZE_CLIPS_MAX))]
    pub clips: Vec<ClipRef>,
    /// Cut sensitivity in [0.0, 1.0]: a frame whose shot-change score exceeds
    /// this starts a new shot. Lower = more (finer) cuts. Default 0.4.
    pub sensitivity: Option<f32>,
    /// Minimum shot duration (microseconds); cuts closer than this are merged.
    /// Default 500000 (0.5 seconds).
    pub min_shot_us: Option<i64>,
    /// Which passes to run. Default shots, stats, events; `["shots"]` is
    /// timing only (no frame sampling). `"spans"` is opt-in: one sampled
    /// decode of each source for dark / soft / frozen spans.
    pub passes: Option<Vec<ShotPass>>,
    /// The spans pass's sampling step (microseconds), 100000..=10000000.
    /// Default 500000. Needs `"spans"` in `passes`.
    pub step_us: Option<i64>,
    /// Add one labelled image of the clips' shots, up to 24 frames. Default false.
    pub sheet: Option<bool>,
    /// The last answer's `sheet.next_from`, for the next page.
    pub sheet_from: Option<usize>,
}

/// A clip that could not be analyzed, in its place in `clips`, so the
/// answer's positions stay the call's.
#[cfg(feature = "jobs")]
#[derive(Debug, Serialize)]
pub(super) struct ClipFailure<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layer_id: Option<&'a str>,
    pub error: String,
}

#[cfg(feature = "jobs")]
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub(super) enum ClipAnswer<'a> {
    Report(SourceShotReport<'a>),
    Failed(ClipFailure<'a>),
}

#[cfg(feature = "jobs")]
#[derive(Debug, Serialize)]
pub(super) struct AnalyzeClipsAnswer<'a> {
    pub clips: Vec<ClipAnswer<'a>>,
    /// Every answered shot's length, all clips together.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub durations: Option<ShotDurations>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheet: Option<SheetPage>,
}

/// One clip's analysis, before it is borrowed into the answer.
#[cfg(feature = "jobs")]
struct ClipScan<'a> {
    target: VideoTarget<'a>,
    report: jobs::shot::ShotReport,
    spans: Option<Vec<jobs::shot::spans::DefectSpan>>,
}

/// Scan one clip's whole source (cached by source hash and params) and clip
/// it to a layer's window. A second call on any layer of the same source with
/// the same params hits the sidecar and skips the ffmpeg scan; the cache
/// shares no namespace with the video-understanding `description` sidecar.
#[cfg(feature = "jobs")]
async fn scan_clip<'a>(
    b: &Backend,
    clip: &'a ClipRef,
    opts: &jobs::shot::ShotOpts,
    spans_step_us: Option<i64>,
) -> Result<ClipScan<'a>, McpToolError> {
    if let Some(refusal) = &clip.unheld {
        return Err(McpToolError::invalid_request(refusal.clone(), None));
    }
    let target = resolve_video_target(
        clip.media_id.as_deref(),
        clip.layer_id.as_deref(),
        clip.layer.as_ref(),
        clip.media.as_ref(),
        "analyze_clips",
        "",
    )?;
    let source_report = jobs::shot::cached_source_report(&b.cache, target.media, opts)
        .await
        .map_err(|e| McpToolError::internal_error(format!("shot analysis: {e:#}"), None))?;
    let source_spans = match spans_step_us {
        Some(step_us) => Some(
            jobs::shot::spans::cached_source_spans(&b.cache, target.media, step_us)
                .await
                .map_err(|e| McpToolError::internal_error(format!("span scan: {e:#}"), None))?
                .spans,
        ),
        None => None,
    };
    let window = match target.span() {
        (from, Some(to)) if target.layer.is_some() => Some((from, to)),
        _ => None,
    };
    let report = match window {
        Some((from, to)) => jobs::shot::clip_report(&source_report, from, to),
        None => source_report,
    };
    let spans = match (source_spans, window) {
        (Some(spans), Some((from, to))) => Some(jobs::shot::spans::clip_spans(&spans, from, to)),
        (spans, _) => spans,
    };
    Ok(ClipScan {
        target,
        report,
        spans,
    })
}

#[cfg(feature = "jobs")]
pub(super) async fn analyze_clips(
    b: &Backend,
    args: AnalyzeClipsArgs,
) -> Result<ToolResult, McpToolError> {
    if args.clips.is_empty() || args.clips.len() > ANALYZE_CLIPS_MAX {
        return Err(McpToolError::invalid_params(
            format!(
                "clips holds {} videos; one call takes 1 to {ANALYZE_CLIPS_MAX} — split a longer list across calls",
                args.clips.len()
            ),
            None,
        ));
    }
    let sensitivity = args.sensitivity.unwrap_or(0.4);
    if !(0.0..=1.0).contains(&sensitivity) {
        return Err(McpToolError::invalid_params(
            format!("sensitivity {sensitivity} must be in [0.0, 1.0]"),
            None,
        ));
    }
    let min_shot_us = args.min_shot_us.unwrap_or(500_000);
    if min_shot_us <= 0 {
        return Err(McpToolError::invalid_params(
            format!("min_shot_us {min_shot_us} must be positive"),
            None,
        ));
    }

    // Passes: default shots + stats + events. "shots" is always the base;
    // "stats"/"events" gate the per-shot frame sampling; "spans" is opt-in and
    // runs its own sampled decode, so `["spans"]` alone extracts no per-shot
    // frames and answers timing-only shots beside the spans.
    let (want_stats, want_events, want_spans) = match &args.passes {
        None => (true, true, false),
        Some(passes) => (
            passes.contains(&ShotPass::Stats),
            passes.contains(&ShotPass::Events),
            passes.contains(&ShotPass::Spans),
        ),
    };
    let step_us = match args.step_us {
        Some(step) if !want_spans => {
            return Err(McpToolError::invalid_params(
                format!("step_us {step} paces the spans pass, which this call does not run — add \"spans\" to passes, or drop step_us"),
                None,
            ))
        }
        Some(step) => step,
        None => jobs::shot::DEFAULT_SPAN_STEP_US,
    };
    if !jobs::shot::SPAN_STEP_RANGE_US.contains(&step_us) {
        return Err(McpToolError::invalid_params(
            format!(
                "step_us {step_us} must be in [{}, {}] (0.1 s to 10 s)",
                jobs::shot::SPAN_STEP_RANGE_US.start(),
                jobs::shot::SPAN_STEP_RANGE_US.end()
            ),
            None,
        ));
    }

    let want_sheet = args.sheet.unwrap_or(false);
    if let (Some(from), false) = (args.sheet_from, want_sheet) {
        return Err(McpToolError::invalid_params(
            format!("sheet_from {from} pages the contact sheet, which this call does not draw — add sheet: true, or drop sheet_from"),
            None,
        ));
    }

    let opts = jobs::shot::ShotOpts {
        sensitivity,
        min_shot_us,
        stats: want_stats,
        events: want_events,
    };
    // In turn, not at once: each scan already runs ffmpeg's own threads, and
    // the answer keeps the call's order either way.
    let mut scans = Vec::with_capacity(args.clips.len());
    for clip in &args.clips {
        scans.push(scan_clip(b, clip, &opts, want_spans.then_some(step_us)).await);
    }
    // One video that fails answers as the error it is; in a longer list it
    // takes its place, so one bad id does not throw away the others.
    if scans.iter().all(Result::is_err) {
        let mut errors = scans.into_iter().filter_map(Result::err);
        let first = errors.next().expect("clips is not empty");
        if args.clips.len() == 1 {
            return Err(first);
        }
        let mut message = format!("clips[0]: {}", first.message);
        for (i, e) in errors.enumerate() {
            message.push_str(&format!("; clips[{}]: {}", i + 1, e.message));
        }
        return Err(McpToolError { message, ..first });
    }

    let clips: Vec<ClipAnswer> = args
        .clips
        .iter()
        .zip(&scans)
        .map(|(clip, scan)| match scan {
            Ok(scan) => {
                let answer = SourceShotReport::new(
                    scan.target.media.id,
                    scan.target.mapping(),
                    &scan.report,
                );
                ClipAnswer::Report(match &scan.spans {
                    Some(spans) => answer.with_spans(spans),
                    None => answer,
                })
            }
            Err(e) => ClipAnswer::Failed(ClipFailure {
                media_id: clip.media_id.as_deref(),
                layer_id: clip.layer_id.as_deref(),
                error: e.message.clone(),
            }),
        })
        .collect();
    // Every answered shot in call order: the sheet's cells and its cursor.
    let shots: Vec<(usize, &VideoTarget, &jobs::shot::Shot)> = scans
        .iter()
        .enumerate()
        .filter_map(|(i, s)| s.as_ref().ok().map(|s| (i, s)))
        .flat_map(|(i, s)| s.report.shots.iter().map(move |shot| (i, &s.target, shot)))
        .collect();
    let mut answer = AnalyzeClipsAnswer {
        clips,
        durations: ShotDurations::of(shots.iter().map(|(_, _, s)| s.t_end_us - s.t_start_us)),
        sheet: None,
    };
    if !want_sheet {
        return ToolResult::json(&answer);
    }
    let from = args.sheet_from.unwrap_or(0);
    if from >= shots.len() {
        return Err(McpToolError::invalid_params(
            format!(
                "sheet_from {from} is past the last shot: this answer has {} shots, counted from 0 across its clips",
                shots.len()
            ),
            None,
        ));
    }
    let times: Vec<Vec<i64>> = shots[from..]
        .iter()
        .map(|(_, _, s)| {
            jobs::frame_sheet::shot_cell_times(s.t_start_us, s.t_end_us, s.keyframe_t_us)
        })
        .collect();
    let page = &shots[from..from + jobs::frame_sheet::page_len(times.iter().map(Vec::len))];
    let cells: Vec<jobs::frame_sheet::Cell> = page
        .iter()
        .zip(&times)
        .flat_map(|(&(clip, target, s), ts)| {
            ts.iter()
                .enumerate()
                .map(move |(i, &src_us)| jobs::frame_sheet::Cell {
                    media: target.media,
                    src_us,
                    label: if i == 0 {
                        jobs::frame_sheet::shot_label(
                            clip,
                            s.index,
                            s.t_start_us,
                            s.t_end_us - s.t_start_us,
                        )
                    } else {
                        jobs::frame_sheet::inner_label(clip, s.index, src_us)
                    },
                })
        })
        .collect();
    let sheet = jobs::frame_sheet::compose(&b.cache, &cells)
        .await
        .map_err(|e| McpToolError::internal_error(format!("shot sheet: {e:#}"), None))?;
    let next = from + page.len();
    answer.sheet = Some(SheetPage {
        shown: page.iter().map(|&(clip, _, s)| [clip, s.index]).collect(),
        next_from: (next < shots.len()).then_some(next),
        width: sheet.width,
        height: sheet.height,
        columns: sheet.columns,
    });
    use base64::Engine;
    let text = serde_json::to_string(&answer)
        .map_err(|e| McpToolError::internal_error(format!("serialize result: {e}"), None))?;
    Ok(ToolResult {
        content: vec![
            super::wire::ContentBlock::Image {
                data: base64::engine::general_purpose::STANDARD.encode(&sheet.jpeg),
                mime_type: "image/jpeg".into(),
            },
            super::wire::ContentBlock::Text { text },
        ],
        is_error: false,
    })
}

/// One side of a `compare_frames` pair. `#[schemars(skip)]` on the injected
/// `layer` / `media` keeps each side's ADVERTISED schema exactly
/// `{ media_id?, layer_id?, src_us }`; serde still deserializes the slice.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct FrameRef {
    /// A pooled video (placed or not).
    pub media_id: Option<String>,
    /// Or a VideoClip, read for its source.
    pub layer_id: Option<String>,
    /// Source-absolute microseconds of the frame to sample (the space
    /// `analyze_clips`' `src_keyframe_us` uses).
    pub src_us: i64,
    /// Injected by the TS MCP host (sole state owner) — see DetectPausesArgs.
    #[serde(default)]
    #[schemars(skip)]
    pub layer: Option<crate::state::Layer>,
    #[serde(default)]
    #[schemars(skip)]
    pub media: Option<crate::state::MediaItem>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct CompareFramesArgs {
    /// First frame to compare.
    pub a: FrameRef,
    /// Second frame to compare.
    pub b: FrameRef,
}

/// Resolve one `FrameRef` to `(source_path, src_us)` through the same target
/// rule as `analyze_clips`. `side` ("a" / "b") is folded into every error so
/// the agent knows which frame is at fault.
#[cfg(feature = "jobs")]
fn resolve_frame_ref(r: &FrameRef, side: &str) -> Result<(std::path::PathBuf, i64), McpToolError> {
    let target = resolve_video_target(
        r.media_id.as_deref(),
        r.layer_id.as_deref(),
        r.layer.as_ref(),
        r.media.as_ref(),
        "compare_frames",
        &format!("{side}."),
    )?;
    if r.src_us < 0 {
        return Err(McpToolError::invalid_params(
            format!("{side}.src_us {} must be >= 0", r.src_us),
            None,
        ));
    }
    Ok((target.media.path_abs.clone(), r.src_us))
}

/// `compare_frames` — pairwise perceptual similarity of two video frames.
/// Read-only and cacheless — a pure function: sample one frame per side at its
/// source-absolute `src_us` through the same PNG extract as the shot stats, then a
/// DCT perceptual hash + MSSIM fused into a `similar` verdict.
/// Works across two different clips as well as within one.
#[cfg(feature = "jobs")]
pub(super) async fn compare_frames(
    _b: &Backend,
    args: CompareFramesArgs,
) -> Result<ToolResult, McpToolError> {
    let (path_a, t_a) = resolve_frame_ref(&args.a, "a")?;
    let (path_b, t_b) = resolve_frame_ref(&args.b, "b")?;

    let tmp = tempfile::Builder::new()
        .prefix("weftcut-cmp")
        .tempdir()
        .map_err(|e| McpToolError::internal_error(format!("temp dir: {e}"), None))?;
    let img_a = jobs::shot::extract_rgb(&path_a, t_a, &tmp.path().join("a.png"))
        .await
        .map_err(|e| McpToolError::internal_error(format!("frame a extract: {e:#}"), None))?;
    let img_b = jobs::shot::extract_rgb(&path_b, t_b, &tmp.path().join("b.png"))
        .await
        .map_err(|e| McpToolError::internal_error(format!("frame b extract: {e:#}"), None))?;

    ToolResult::json(&jobs::shot::sim::compare_frames(&img_a, &img_b))
}

// ============================================================
// Media tools
// ============================================================

#[expect(
    dead_code,
    reason = "hybrid-orchestrator stub: TS intercepts import_media before dispatch, so no Rust code reads the field; the struct exists to emit the wire schema"
)]
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct ImportMediaArgs {
    /// 1–50 video / audio / image / subtitle files the host can read: absolute, or relative to the open project's folder.
    #[schemars(length(min = 1, max = 50))]
    pub paths: Vec<String>,
}

/// `import_media` Rust handler is a stub — the tool routes through the hybrid
/// orchestrator (probe_media napi compute → TS-actor write).
#[cfg(feature = "jobs")]
pub(super) async fn import_media(
    _b: &Backend,
    _args: ImportMediaArgs,
) -> Result<ToolResult, McpToolError> {
    Err(McpToolError::internal_error(
        "import_media is handled by the host process (TS actor hybrid)".to_string(),
        None,
    ))
}

// ============================================================
// detect_pauses peak-scan helpers
// ============================================================

/// The source time a peak window opens at, on the peaks file's own rational
/// timebase. Every duration in the scan is a difference of two of these, so
/// nothing is ever resampled to a nominal rate.
#[cfg(feature = "jobs")]
#[inline]
fn peak_time_us(idx: usize, sample_rate: u32, frames_per_peak: u32) -> i64 {
    ((idx as i128 * frames_per_peak as i128 * 1_000_000) / sample_rate as i128) as i64
}

/// Scan a peaks array and return timeline-absolute pauses: runs where every
/// value is strictly below `threshold_amp`, bridged over short loud
/// interruptions, whose clipped duration is ≥ `min_pause_us`.
#[cfg(feature = "jobs")]
#[allow(clippy::too_many_arguments)]
fn detect_pauses_in_peaks(
    peaks: &[f32],
    threshold_amp: f32,
    min_pause_us: i64,
    bridge_us: i64,
    src_in_us: i64,
    src_out_us: i64,
    layer_t_start_us: i64,
    sample_rate: u32,
    frames_per_peak: u32,
) -> Vec<PauseRegion> {
    // Quiet runs first, as half-open window ranges in scan order.
    let mut quiet: Vec<(usize, usize)> = Vec::new();
    let mut run_start: Option<usize> = None;
    for (i, &p) in peaks.iter().enumerate() {
        match (p < threshold_amp, run_start) {
            (true, None) => run_start = Some(i),
            (false, Some(start)) => {
                quiet.push((start, i));
                run_start = None;
            }
            _ => {}
        }
    }
    if let Some(start) = run_start {
        quiet.push((start, peaks.len()));
    }

    // Bridge: a loud run shorter than `bridge_us` BETWEEN two quiet runs is
    // absorbed, so a cough or a click no longer splits one pause into two
    // sub-minimum halves that both vanish. A loud run at either end of the
    // scan has no quiet run on one side, so it is never a bridge — which is
    // exactly what "between two quiet runs" already says.
    let mut bridged: Vec<(usize, usize)> = Vec::with_capacity(quiet.len());
    for (start, end) in quiet {
        let absorb = bridged.last().is_some_and(|&(_, prev_end)| {
            peak_time_us(start, sample_rate, frames_per_peak)
                - peak_time_us(prev_end, sample_rate, frames_per_peak)
                < bridge_us
        });
        match bridged.last_mut() {
            Some(prev) if absorb => prev.1 = end,
            _ => bridged.push((start, end)),
        }
    }

    let mut regions = Vec::new();
    for (start, end) in bridged {
        push_if_long_enough(
            &mut regions,
            start,
            end,
            sample_rate,
            frames_per_peak,
            min_pause_us,
            src_in_us,
            src_out_us,
            layer_t_start_us,
        );
    }
    regions
}

#[cfg(feature = "jobs")]
#[allow(clippy::too_many_arguments)]
fn push_if_long_enough(
    out: &mut Vec<PauseRegion>,
    start_idx: usize,
    end_idx: usize, // exclusive
    sample_rate: u32,
    frames_per_peak: u32,
    min_pause_us: i64,
    src_in_us: i64,
    src_out_us: i64,
    layer_t_start_us: i64,
) {
    let src_pause_start = peak_time_us(start_idx, sample_rate, frames_per_peak);
    let src_pause_end = peak_time_us(end_idx, sample_rate, frames_per_peak);
    // Intersect with the layer's source window — peaks beyond src_out_us
    // belong to media the layer doesn't reference.
    let src_start = src_pause_start.max(src_in_us);
    let src_end = src_pause_end.min(src_out_us);
    if src_end - src_start < min_pause_us {
        return;
    }
    let t_start = layer_t_start_us + (src_start - src_in_us);
    let t_end = layer_t_start_us + (src_end - src_in_us);
    out.push(PauseRegion {
        t_start_us: t_start,
        t_end_us: t_end,
    });
}

/// 10th percentile (nearest-rank) of the peaks whose window lies wholly inside
/// the layer's source window; 0.0 when the window holds none. Nearest-rank on a
/// sorted copy rather than an interpolated quantile: the value returned is one
/// the audio actually reached, which is what "noise floor" has to mean for the
/// UI to offer it as a threshold.
#[cfg(feature = "jobs")]
fn noise_floor_p10(
    peaks: &[f32],
    src_in_us: i64,
    src_out_us: i64,
    sample_rate: u32,
    frames_per_peak: u32,
) -> f32 {
    let mut inside: Vec<f32> = peaks
        .iter()
        .enumerate()
        .filter(|(i, _)| {
            peak_time_us(*i, sample_rate, frames_per_peak) >= src_in_us
                && peak_time_us(*i + 1, sample_rate, frames_per_peak) <= src_out_us
        })
        .map(|(_, &p)| p)
        .collect();
    if inside.is_empty() {
        return 0.0;
    }
    inside.sort_by(|a, b| a.total_cmp(b));
    // Integer nearest-rank so no float rounding can push the rank a slot over.
    let rank = (inside.len() * 10).div_ceil(100).max(1);
    inside[rank - 1]
}

// ============================================================
// Tests for the free-fn tool surface.
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;

    // ============================================================
    // detect_pauses_in_peaks — the pause scan
    // ============================================================

    /// 100 peaks/sec means each peak covers 10_000us. Easier to think in
    /// "peak indices" when constructing fixtures.
    #[cfg(feature = "jobs")]
    const US_PER_PEAK: i64 = 10_000;

    /// The shipped bridge, so the fixtures below exercise the number the tool
    /// actually runs with.
    #[cfg(feature = "jobs")]
    const BRIDGE: i64 = PAUSE_BRIDGE_US;

    #[cfg(feature = "jobs")]
    fn flat_peaks(n: usize, amp: f32) -> Vec<f32> {
        (0..n).map(|_| amp).collect()
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn detect_pauses_returns_empty_for_loud_track() {
        let peaks = flat_peaks(500, 0.5);
        let regions =
            detect_pauses_in_peaks(&peaks, 0.02, 500_000, BRIDGE, 0, 5_000_000, 0, 100, 1);
        assert!(regions.is_empty());
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn detect_pauses_finds_single_quiet_window() {
        // 200 peaks (= 2s) total. Quiet from peak 50 (= 500ms) to peak 150
        // (= 1500ms), so the pause lasts 1000ms.
        let mut peaks = flat_peaks(200, 0.5);
        peaks[50..150].fill(0.001);
        let regions =
            detect_pauses_in_peaks(&peaks, 0.02, 500_000, BRIDGE, 0, 2_000_000, 0, 100, 1);
        assert_eq!(regions.len(), 1);
        assert_eq!(regions[0].t_start_us, 50 * US_PER_PEAK);
        assert_eq!(regions[0].t_end_us, 150 * US_PER_PEAK);
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn detect_pauses_filters_out_runs_shorter_than_min_duration() {
        // 200 peaks (= 2s). Three quiet runs of 30 peaks each (= 300ms).
        // With min_pause_us=500_000 (500ms) none should be returned.
        let mut peaks = flat_peaks(200, 0.5);
        peaks[0..30].fill(0.0);
        peaks[80..110].fill(0.0);
        peaks[160..190].fill(0.0);
        let regions =
            detect_pauses_in_peaks(&peaks, 0.02, 500_000, BRIDGE, 0, 2_000_000, 0, 100, 1);
        assert!(regions.is_empty(), "expected no regions, got {regions:?}");

        // With min_pause_us=200_000 (200ms) all three should be returned.
        let regions =
            detect_pauses_in_peaks(&peaks, 0.02, 200_000, BRIDGE, 0, 2_000_000, 0, 100, 1);
        assert_eq!(regions.len(), 3);
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn detect_pauses_handles_a_pause_at_the_tail() {
        // Quiet from peak 100 to the end (peak 200). Runs to EOF — make
        // sure the closing branch flushes the pending region.
        let mut peaks = flat_peaks(200, 0.5);
        peaks[100..200].fill(0.0);
        let regions =
            detect_pauses_in_peaks(&peaks, 0.02, 500_000, BRIDGE, 0, 2_000_000, 0, 100, 1);
        assert_eq!(regions.len(), 1);
        assert_eq!(regions[0].t_start_us, 100 * US_PER_PEAK);
        assert_eq!(regions[0].t_end_us, 200 * US_PER_PEAK);
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn detect_pauses_shifts_by_layer_t_start_us() {
        // Layer placed at timeline t=5s. Source [0, 2s]. Pause at source
        // [0.5s, 1.5s] → timeline [5.5s, 6.5s].
        let mut peaks = flat_peaks(200, 0.5);
        peaks[50..150].fill(0.0);
        let regions = detect_pauses_in_peaks(
            &peaks, 0.02, 500_000, BRIDGE, 0, 2_000_000, 5_000_000, 100, 1,
        );
        assert_eq!(regions.len(), 1);
        assert_eq!(regions[0].t_start_us, 5_500_000);
        assert_eq!(regions[0].t_end_us, 6_500_000);
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn detect_pauses_clips_to_layer_source_window() {
        // Peaks cover 2s of source. Layer references only source [0.3s, 1.7s].
        // A pause spanning the WHOLE peaks file [0, 2s] should clip to
        // [0.3s, 1.7s] in source coords → timeline [0, 1.4s] for a layer
        // anchored at t=0.
        let peaks = flat_peaks(200, 0.0);
        let regions = detect_pauses_in_peaks(
            &peaks, 0.02, 100_000, BRIDGE, 300_000,   // src_in_us
            1_700_000, // src_out_us
            0,         // layer_t_start_us
            100, 1,
        );
        assert_eq!(regions.len(), 1);
        assert_eq!(regions[0].t_start_us, 0);
        assert_eq!(regions[0].t_end_us, 1_400_000);
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn detect_pauses_threshold_is_strict_below() {
        // Peaks exactly at threshold are NOT quiet.
        let peaks = flat_peaks(200, 0.02);
        let regions =
            detect_pauses_in_peaks(&peaks, 0.02, 100_000, BRIDGE, 0, 2_000_000, 0, 100, 1);
        assert!(regions.is_empty());

        // Just below threshold → a pause.
        let peaks = flat_peaks(200, 0.019);
        let regions =
            detect_pauses_in_peaks(&peaks, 0.02, 100_000, BRIDGE, 0, 2_000_000, 0, 100, 1);
        assert_eq!(regions.len(), 1);
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn detect_pauses_uses_rational_peak_timebase_without_long_drift() {
        let mut peaks = flat_peaks(800, 0.5);
        for peak in &mut peaks[783..790] {
            *peak = 0.0;
        }
        let regions = detect_pauses_in_peaks(&peaks, 0.02, 1, 0, 0, 200_000_000, 0, 22_050, 2_816);
        assert_eq!(regions.len(), 1);
        assert_eq!(
            regions[0].t_start_us,
            (783_i128 * 2_816 * 1_000_000 / 22_050) as i64
        );
        assert_eq!(
            regions[0].t_end_us,
            (790_i128 * 2_816 * 1_000_000 / 22_050) as i64
        );
    }

    /// A click, a cough or lip noise is 30–100 ms; without the bridge it splits
    /// one pause into halves that are each under the minimum and both vanish.
    #[cfg(feature = "jobs")]
    #[test]
    fn bridge_absorbs_a_burst_shorter_than_bridge_us() {
        // 1s of quiet (peaks 50..150) with a 60 ms burst at 940 ms.
        let mut peaks = flat_peaks(200, 0.5);
        peaks[50..150].fill(0.0);
        peaks[94..100].fill(0.6);
        let regions =
            detect_pauses_in_peaks(&peaks, 0.02, 300_000, BRIDGE, 0, 2_000_000, 0, 100, 1);
        assert_eq!(regions.len(), 1, "60 ms burst must not end the pause");
        assert_eq!(regions[0].t_start_us, 50 * US_PER_PEAK);
        assert_eq!(regions[0].t_end_us, 150 * US_PER_PEAK);
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn bridge_does_not_absorb_a_burst_at_or_over_bridge_us() {
        // Same layout, 120 ms of speech in the middle: two pauses, not one.
        let mut peaks = flat_peaks(200, 0.5);
        peaks[50..150].fill(0.0);
        peaks[94..106].fill(0.6);
        let regions =
            detect_pauses_in_peaks(&peaks, 0.02, 300_000, BRIDGE, 0, 2_000_000, 0, 100, 1);
        assert_eq!(regions.len(), 2, "120 ms of sound ends the pause");
        assert_eq!(regions[0].t_end_us, 94 * US_PER_PEAK);
        assert_eq!(regions[1].t_start_us, 106 * US_PER_PEAK);

        // Exactly `bridge_us` ends it too — the comparison is strict.
        let mut peaks = flat_peaks(200, 0.5);
        peaks[50..150].fill(0.0);
        peaks[94..102].fill(0.6);
        let regions =
            detect_pauses_in_peaks(&peaks, 0.02, 300_000, BRIDGE, 0, 2_000_000, 0, 100, 1);
        assert_eq!(
            regions.len(),
            2,
            "a run of exactly bridge_us ends the pause"
        );
    }

    /// A loud run at either end of the scan has no quiet run on one side, so it
    /// can never be bridged away — the pause starts where the sound stops.
    #[cfg(feature = "jobs")]
    #[test]
    fn bridge_never_absorbs_a_loud_run_at_the_scan_edge() {
        let mut peaks = flat_peaks(200, 0.0);
        peaks[0..6].fill(0.6);
        peaks[194..200].fill(0.6);
        let regions =
            detect_pauses_in_peaks(&peaks, 0.02, 300_000, BRIDGE, 0, 2_000_000, 0, 100, 1);
        assert_eq!(regions.len(), 1);
        assert_eq!(regions[0].t_start_us, 6 * US_PER_PEAK);
        assert_eq!(regions[0].t_end_us, 194 * US_PER_PEAK);
    }

    // ============================================================
    // noise_floor_p10
    // ============================================================

    #[cfg(feature = "jobs")]
    #[test]
    fn noise_floor_is_the_tenth_percentile_of_the_window() {
        // A ramp 0.00 .. 0.99 over 100 windows: nearest-rank P10 is the 10th
        // smallest, 0.09.
        let peaks: Vec<f32> = (0..100).map(|i| i as f32 / 100.0).collect();
        let floor = noise_floor_p10(&peaks, 0, 1_000_000, 100, 1);
        assert_eq!(floor, 9.0 / 100.0, "a rank one off lands on a neighbour");
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn noise_floor_reads_only_the_layers_source_window() {
        // Quiet first half, loud second. A layer that starts at 1s sees only
        // the loud half, so its floor is loud too.
        let mut peaks = flat_peaks(200, 0.5);
        peaks[0..100].fill(0.001);
        assert!(noise_floor_p10(&peaks, 0, 2_000_000, 100, 1) < 0.01);
        assert_eq!(noise_floor_p10(&peaks, 1_000_000, 2_000_000, 100, 1), 0.5);
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn noise_floor_is_zero_when_the_window_holds_no_peak() {
        let peaks = flat_peaks(200, 0.5);
        assert_eq!(noise_floor_p10(&peaks, 500_000, 500_000, 100, 1), 0.0);
        assert_eq!(noise_floor_p10(&[], 0, 2_000_000, 100, 1), 0.0);
    }

    // ============================================================
    // detect_pauses — the tool handler
    // ============================================================

    #[cfg(feature = "jobs")]
    fn audio_layer(src_in_us: i64, src_out_us: i64) -> crate::state::Layer {
        use crate::state::{new_id, AudioParams, Layer, LayerParams};
        Layer {
            id: new_id(),
            label: None,
            t_start_us: 0,
            t_end_us: src_out_us - src_in_us,
            enabled: true,
            locked: false,
            metadata: Default::default(),
            params: LayerParams::Audio(AudioParams {
                timing: Default::default(),
                media: new_id(),
                src_in_us,
                src_out_us,
                gain_db: Default::default(),
                pan: Default::default(),
                fade_in_us: 0,
                fade_out_us: 0,
                mute: false,
                role: Default::default(),
            }),
            effects: Vec::new(),
        }
    }

    #[cfg(feature = "jobs")]
    fn audio_media(hash: &str) -> crate::state::MediaItem {
        use crate::state::{new_id, DecodeRoute, MediaItem, MediaKind, MediaMetadata};
        MediaItem {
            id: new_id(),
            label: None,
            path_abs: std::path::PathBuf::from("/nonexistent/source.wav"),
            path_rel: None,
            kind: MediaKind::Audio,
            metadata: MediaMetadata::default(),
            decode_route: DecodeRoute::Bypass,
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            file_hash_blake3: hash.into(),
            file_size: 0,
            file_mtime: 0,
            imported_at: Utc::now(),
        }
    }

    /// Write a one-level mono peaks file whose windows are `amps`. 441 frames
    /// per peak is the coarsest window that divides evenly into microseconds
    /// at the fixed 22 050 Hz peaks rate, so a window is exactly 20 ms and the
    /// expected region bounds are round numbers.
    #[cfg(feature = "jobs")]
    const TEST_FRAMES_PER_PEAK: u32 = 441;
    #[cfg(feature = "jobs")]
    const TEST_US_PER_PEAK: i64 = 20_000;

    #[cfg(feature = "jobs")]
    async fn write_test_peaks(path: &std::path::Path, amps: &[f32]) {
        use crate::jobs::waveform::{quantize, quantize_rms, write_peaks, LevelData};
        let level = LevelData {
            channels: 1,
            peak_count: amps.len() as u32,
            mins: vec![amps.iter().map(|a| quantize(-a)).collect()],
            maxs: vec![amps.iter().map(|a| quantize(*a)).collect()],
            rmss: vec![amps.iter().map(|a| quantize_rms(*a)).collect()],
        };
        write_peaks(path, 1, &[(TEST_FRAMES_PER_PEAK, level)])
            .await
            .expect("write test peaks");
    }

    /// The subject rule: only `LayerParams::Audio` reaches the mixer, so a
    /// VideoClip arriving here means the host skipped link resolution. The
    /// refusal has to say which layer and what to pass instead.
    #[cfg(feature = "jobs")]
    #[tokio::test]
    async fn detect_pauses_refuses_a_videoclip_subject() {
        use crate::state::{new_id, Layer, LayerParams, Transform, VideoClipParams};
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let layer = Layer {
            id: new_id(),
            label: None,
            t_start_us: 0,
            t_end_us: 1_000_000,
            enabled: true,
            locked: false,
            metadata: Default::default(),
            params: LayerParams::VideoClip(VideoClipParams {
                timing: Default::default(),
                media: new_id(),
                src_in_us: 0,
                src_out_us: 1_000_000,
                transform: Transform::default(),
                opacity: Default::default(),
                crop: None,
                flip_h: false,
                flip_v: false,
                blend_mode: Default::default(),

                fade_in_us: 0,
                fade_out_us: 0,
            }),
            effects: Vec::new(),
        };
        let layer_id = layer.id;
        let err = detect_pauses(
            &b,
            DetectPausesArgs {
                layer_id: layer_id.to_string(),
                threshold_db: None,
                min_pause_us: None,
                layer: Some(layer),
                media: None,
                peaks_path: None,
                start_waveform_job: false,
            },
        )
        .await
        .expect_err("a VideoClip is never a subject");
        assert_eq!(
            err.message,
            format!(
                "layer {layer_id} is a VideoClip; pass its Audio layer (the host resolves a linked partner)"
            )
        );
    }

    #[cfg(feature = "jobs")]
    #[tokio::test]
    async fn detect_pauses_refuses_a_min_pause_inside_the_bridge_and_a_positive_threshold() {
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let call = |threshold_db: Option<f32>, min_pause_us: Option<i64>| {
            let layer = audio_layer(0, 2_000_000);
            DetectPausesArgs {
                layer_id: layer.id.to_string(),
                threshold_db,
                min_pause_us,
                layer: Some(layer),
                media: Some(audio_media("no-such-waveform")),
                peaks_path: None,
                start_waveform_job: false,
            }
        };
        let err = detect_pauses(&b, call(None, Some(PAUSE_BRIDGE_US)))
            .await
            .expect_err("a minimum the bridge would swallow is refused");
        assert!(
            err.message.starts_with(&format!(
                "min_pause_us {PAUSE_BRIDGE_US} must be above {PAUSE_BRIDGE_US}"
            )),
            "{}",
            err.message
        );
        let err = detect_pauses(&b, call(Some(3.0), None))
            .await
            .expect_err("a threshold above full scale is refused");
        assert!(err.message.starts_with("threshold_db 3"), "{}", err.message);
    }

    #[cfg(feature = "jobs")]
    #[test]
    fn pause_levels_convert_between_dbfs_and_amplitude() {
        assert!((amp_from_db(-20.0) - 0.1).abs() < 1e-6);
        for db in [-48.0, DEFAULT_PAUSE_THRESHOLD_DB, -20.0, -6.0, 0.0] {
            assert_eq!(db_from_amp(amp_from_db(db)), Some(db), "{db} dBFS");
        }
        assert_eq!(db_from_amp(0.0), None);
        assert_eq!(db_from_amp(1.0), Some(0.0));
        assert_eq!(db_from_amp(0.004), Some(-48.0));
    }

    /// Decision 11: detection reads what PLAYS. When the host injects a ready
    /// fx peaks file the tool reads THAT and says so — here the media's own
    /// waveform does not exist at all, so a fallback would refuse instead.
    #[cfg(feature = "jobs")]
    #[tokio::test]
    async fn detect_pauses_reads_the_injected_peaks_path_and_reports_fx() {
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let dir = std::env::temp_dir().join(format!("weftcut-pauses-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let fx_peaks = dir.join("fx.v4.peaks");
        // 4 s of speech over room tone, with 1 s of tone alone from 0.5 s; the
        // layer sees the first 2 s of it.
        let mut amps = vec![0.5f32; 200];
        amps[25..75].fill(0.004);
        write_test_peaks(&fx_peaks, &amps).await;

        let layer = audio_layer(0, 2_000_000);
        let result = detect_pauses(
            &b,
            DetectPausesArgs {
                layer_id: layer.id.to_string(),
                threshold_db: None,
                min_pause_us: None,
                layer: Some(layer),
                media: Some(audio_media("raw-waveform-never-built")),
                peaks_path: Some(fx_peaks.to_string_lossy().into_owned()),
                start_waveform_job: false,
            },
        )
        .await
        .expect("the injected peaks file is read instead of the missing raw one");
        let v = serde_json::to_value(&result).unwrap();
        let body: serde_json::Value =
            serde_json::from_str(v["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(body["peaks_source"], "fx");
        assert_eq!(body["pauses"].as_array().unwrap().len(), 1);
        assert_eq!(body["pauses"][0]["t_start_us"], 25 * TEST_US_PER_PEAK);
        assert_eq!(body["pauses"][0]["t_end_us"], 75 * TEST_US_PER_PEAK);
        let floor = body["noise_floor_db"]
            .as_f64()
            .expect("a floor is reported");
        assert_eq!(
            floor, -48.0,
            "the floor is the room tone, not the speech over it"
        );

        // An override that is not on disk falls back to the raw path, which
        // here is the wait-for-the-waveform refusal.
        let layer = audio_layer(0, 2_000_000);
        let err = detect_pauses(
            &b,
            DetectPausesArgs {
                layer_id: layer.id.to_string(),
                threshold_db: None,
                min_pause_us: None,
                layer: Some(layer),
                media: Some(audio_media("raw-waveform-never-built")),
                peaks_path: Some(dir.join("missing.v4.peaks").to_string_lossy().into_owned()),
                start_waveform_job: false,
            },
        )
        .await
        .expect_err("no fx file, no raw file");
        assert!(
            err.message.starts_with("waveform not generated yet"),
            "the renderer matches on the leading phrase; got: {}",
            err.message
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A refusal the host marks as waiting on no job starts the waveform job,
    /// so the wait it reports has something to end it: the waveform job for
    /// that media starts, and its completion or failure follows.
    #[cfg(feature = "jobs")]
    #[tokio::test]
    async fn detect_pauses_starts_the_waveform_job_it_would_wait_for() {
        let sink = std::sync::Arc::new(crate::events::VecEventSink::new());
        let b = Backend::new_for_test_with_sink(sink.clone());
        b.init().await.unwrap();
        let layer = audio_layer(0, 2_000_000);
        let media = audio_media("waveform-swept-from-cache");
        let media_id = media.id.to_string();
        let err = detect_pauses(
            &b,
            DetectPausesArgs {
                layer_id: layer.id.to_string(),
                threshold_db: None,
                min_pause_us: None,
                layer: Some(layer),
                media: Some(media),
                peaks_path: None,
                start_waveform_job: true,
            },
        )
        .await
        .expect_err("no peaks file yet");
        assert!(
            err.message.starts_with("waveform not generated yet"),
            "{}",
            err.message
        );

        // Starting is the claim, not how fast: the limit only ends a wait for
        // an event that is not coming.
        let waveform_job_for_media = || {
            sink.events.lock().unwrap().iter().any(|(name, payload)| {
                (name == jobs::EVENT_STARTED || name == jobs::EVENT_ERROR)
                    && payload["kind"] == "waveform"
                    && payload["media_id"] == media_id.as_str()
            })
        };
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            while !waveform_job_for_media() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("a refusal that waits on no job must start the waveform job");
    }

    /// Probe M1: a clip at timeline 30 s playing source from 10 s. The shot
    /// report answers in source time under `src_*` names, and its mapping
    /// carries what lands the shot back at 30 s on the timeline.
    #[cfg(feature = "jobs")]
    #[test]
    fn shot_report_answers_in_source_time_with_the_layer_mapping() {
        use crate::jobs::shot::{clip_report, Cut, Shot, ShotReport};
        use crate::state::timing::{Fraction, TimeMap, TimingFields};
        let mut layer = audio_layer(10_000_000, 25_000_000);
        layer.t_start_us = 30_000_000;
        layer.t_end_us = 45_000_000;
        let shot = |index, a, b| Shot {
            index,
            t_start_us: a,
            t_end_us: b,
            keyframe_t_us: a + (b - a) / 2,
            brightness: None,
            motion: None,
            sharpness: None,
            flags: Vec::new(),
        };
        let source = ShotReport {
            shots: vec![shot(0, 0, 12_000_000), shot(1, 12_000_000, 40_000_000)],
            cut_scores: vec![Cut {
                t_us: 12_000_000,
                score: 0.9,
            }],
        };
        let report = clip_report(&source, 10_000_000, 25_000_000);
        let timing = TimingFields::default();
        let media_id = crate::state::new_id();
        let body = serde_json::to_value(SourceShotReport::new(
            media_id,
            Some(LayerMapping::of(&layer, 10_000_000, &timing)),
            &report,
        ))
        .unwrap();
        assert_eq!(body["media_id"], serde_json::json!(media_id.to_string()));
        let first = &body["shots"][0];
        assert_eq!(first["src_start_us"], 10_000_000);
        assert_eq!(first["src_end_us"], 12_000_000);
        assert!(first.get("t_start_us").is_none() && first.get("keyframe_t_us").is_none());
        assert_eq!(body["cut_scores"][0]["src_us"], 12_000_000);
        let m = &body["mapping"];
        assert_eq!(m["layer_id"], serde_json::json!(layer.id.to_string()));
        assert_eq!(m["rate"], serde_json::json!({ "num": 1, "den": 1 }));
        assert!(m.get("source_phase").is_none());
        let to_timeline = |src: i64| {
            let (num, den) = (
                m["rate"]["num"].as_i64().unwrap(),
                m["rate"]["den"].as_i64().unwrap(),
            );
            m["t_start_us"].as_i64().unwrap() + (src - m["src_in_us"].as_i64().unwrap()) * den / num
        };
        assert_eq!(
            to_timeline(first["src_start_us"].as_i64().unwrap()),
            30_000_000
        );

        // A retimed layer carries its exact rational rate.
        let retimed = TimingFields {
            time_map: Some(TimeMap::Affine {
                rate: Fraction { num: 2, den: 1 },
            }),
            ..Default::default()
        };
        let m = serde_json::to_value(LayerMapping::of(&layer, 10_000_000, &retimed)).unwrap();
        assert_eq!(m["rate"], serde_json::json!({ "num": 2, "den": 1 }));
    }

    /// The spans pass through the handler, served from seeded sidecars (the
    /// source does not exist, so any decode would fail): `["spans"]` alone
    /// answers timing-only shots plus the spans clipped to the layer's source
    /// window under `src_*` names, beside its mapping; without the pass there
    /// is no `spans` key; `step_us` without the pass or out of range refuses.
    #[cfg(feature = "jobs")]
    #[tokio::test]
    async fn analyze_clips_spans_pass_answers_window_clipped_spans() {
        use crate::jobs::shot::spans::{self, DefectSpan, SpanKind, SpanReport};
        use crate::jobs::shot::{self, Shot, ShotOpts, ShotReport};
        use crate::state::{new_id, Layer, LayerParams, MediaKind, Transform, VideoClipParams};
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let mut media = audio_media("spans-handler");
        media.kind = MediaKind::Video;
        media.metadata.duration_us = Some(20_000_000);
        let hash = media.file_hash_blake3.clone();

        // A clip at timeline 30 s playing source [4 s, 12 s].
        let layer = Layer {
            id: new_id(),
            label: None,
            t_start_us: 30_000_000,
            t_end_us: 38_000_000,
            enabled: true,
            locked: false,
            metadata: Default::default(),
            params: LayerParams::VideoClip(VideoClipParams {
                timing: Default::default(),
                media: media.id,
                src_in_us: 4_000_000,
                src_out_us: 12_000_000,
                transform: Transform::default(),
                opacity: Default::default(),
                crop: None,
                flip_h: false,
                flip_v: false,
                blend_mode: Default::default(),
                fade_in_us: 0,
                fade_out_us: 0,
            }),
            effects: Vec::new(),
        };

        // No proxy exists, so both sidecars sit on the "orig" tier.
        let shot_of = |stats| ShotOpts {
            sensitivity: shot::DEFAULT_SENSITIVITY,
            min_shot_us: shot::DEFAULT_MIN_SHOT_US,
            stats,
            events: stats,
        };
        // Only the sampled sidecar carries a brightness, so a null one in the
        // answer says which sidecar the call read.
        let whole = |brightness| ShotReport {
            shots: vec![Shot {
                index: 0,
                t_start_us: 0,
                t_end_us: 20_000_000,
                keyframe_t_us: 10_000_000,
                brightness,
                motion: None,
                sharpness: None,
                flags: Vec::new(),
            }],
            cut_scores: Vec::new(),
        };
        for (stats, brightness) in [(false, None), (true, Some(0.5))] {
            let path = b
                .cache
                .shot(&shot::cache_key(&hash, "orig", &shot_of(stats)));
            shot::write_json_atomic(&path, &whole(brightness), "shot report")
                .await
                .unwrap();
        }
        let d = |kind, t_start_us, t_end_us, value| DefectSpan {
            kind,
            t_start_us,
            t_end_us,
            value,
        };
        let seeded = SpanReport {
            step_us: shot::DEFAULT_SPAN_STEP_US,
            spans: vec![
                d(SpanKind::Dark, 0, 5_000_000, 0.02),
                d(SpanKind::Frozen, 6_000_000, 7_000_000, 0.99),
                d(SpanKind::Soft, 10_000_000, 15_000_000, 0.2),
                d(SpanKind::Dark, 16_000_000, 17_000_000, 0.01),
            ],
        };
        let path = b
            .cache
            .shot(&spans::cache_key(&hash, "orig", shot::DEFAULT_SPAN_STEP_US));
        shot::write_json_atomic(&path, &seeded, "span report")
            .await
            .unwrap();

        let clip = || ClipRef {
            media_id: None,
            layer_id: Some(layer.id.to_string()),
            layer: Some(layer.clone()),
            media: Some(media.clone()),
            unheld: None,
        };
        let args = |passes: Option<Vec<ShotPass>>, step_us| AnalyzeClipsArgs {
            clips: vec![clip()],
            sensitivity: None,
            min_shot_us: None,
            passes,
            step_us,
            sheet: None,
            sheet_from: None,
        };
        let body = |r: ToolResult| -> serde_json::Value {
            match &r.content[0] {
                crate::mcp::wire::ContentBlock::Text { text } => {
                    serde_json::from_str(text).unwrap()
                }
                #[allow(unreachable_patterns)]
                _ => panic!("expected a text block"),
            }
        };

        let got = body(
            analyze_clips(&b, args(Some(vec![ShotPass::Spans]), None))
                .await
                .unwrap(),
        );
        let first = &got["clips"][0];
        assert_eq!(
            first["spans"],
            serde_json::json!([
                { "kind": "dark", "src_start_us": 4_000_000, "src_end_us": 5_000_000, "value": 0.02 },
                { "kind": "frozen", "src_start_us": 6_000_000, "src_end_us": 7_000_000, "value": 0.99 },
                { "kind": "soft", "src_start_us": 10_000_000, "src_end_us": 12_000_000, "value": 0.2 },
            ])
        );
        assert_eq!(first["mapping"]["src_in_us"], 4_000_000);
        assert_eq!(first["mapping"]["t_start_us"], 30_000_000);
        assert_eq!(first["shots"][0]["src_start_us"], 4_000_000);
        assert!(
            first["shots"][0]["brightness"].is_null(),
            "no per-shot stats"
        );

        // The default passes sample the shots and leave spans out of the answer.
        let got = body(analyze_clips(&b, args(None, None)).await.unwrap());
        assert!(got["clips"][0].get("spans").is_none(), "{got}");
        assert_eq!(got["clips"][0]["shots"][0]["brightness"], 0.5);

        // A clip that cannot be read keeps its place, so the others' positions
        // stay the call's; the totals count the answered shots only.
        let mut batch = args(None, None);
        let mut gone = clip();
        gone.unheld = Some("the source file is missing".into());
        batch.clips = vec![gone, clip()];
        let got = body(analyze_clips(&b, batch).await.unwrap());
        assert_eq!(
            got["clips"][0],
            serde_json::json!({ "layer_id": layer.id.to_string(), "error": "the source file is missing" })
        );
        assert_eq!(got["clips"][1]["shots"][0]["src_start_us"], 4_000_000);
        assert_eq!(got["durations"]["count"], 1);

        // Every clip failing is an error naming each; one clip's is its own.
        let mut none_read = args(None, None);
        let mut stray = clip();
        stray.layer = None;
        none_read.clips = vec![stray, clip()];
        none_read.clips[1].unheld = Some("changed outside WeftCut".into());
        let err = analyze_clips(&b, none_read)
            .await
            .expect_err("no clip read");
        assert!(
            err.message.starts_with("clips[0]: ")
                && err.message.contains("; clips[1]: changed outside WeftCut"),
            "{}",
            err.message
        );
        let mut alone = args(None, None);
        alone.clips[0].unheld = Some("changed outside WeftCut".into());
        let err = analyze_clips(&b, alone)
            .await
            .expect_err("the one clip unread");
        assert_eq!(err.message, "changed outside WeftCut");

        for n in [0, ANALYZE_CLIPS_MAX + 1] {
            let mut sized = args(None, None);
            sized.clips = (0..n).map(|_| clip()).collect();
            let err = analyze_clips(&b, sized).await.expect_err("list size");
            assert!(
                err.message.contains("split a longer list"),
                "{}",
                err.message
            );
        }

        let err = analyze_clips(&b, args(None, Some(250_000)))
            .await
            .expect_err("step_us without the spans pass");
        assert!(
            err.message.contains("step_us") && err.message.contains("\"spans\""),
            "{}",
            err.message
        );
        let mut paged = args(None, None);
        paged.sheet_from = Some(1);
        let err = analyze_clips(&b, paged)
            .await
            .expect_err("sheet_from without a sheet");
        assert!(err.message.contains("sheet: true"), "{}", err.message);
        let mut past = args(None, None);
        (past.sheet, past.sheet_from) = (Some(true), Some(1));
        let err = analyze_clips(&b, past)
            .await
            .expect_err("a page past the last shot");
        assert!(err.message.contains("1 shots"), "{}", err.message);
        let range = &shot::SPAN_STEP_RANGE_US;
        for step in [range.start() - 1, range.end() + 1] {
            let err = analyze_clips(&b, args(Some(vec![ShotPass::Spans]), Some(step)))
                .await
                .expect_err("step_us out of range");
            assert!(err.message.contains("must be in"), "{}", err.message);
        }
    }

    /// One sheet runs on from one clip's shots into the next: cells and
    /// labels name `clip#shot`, and the cursor counts every shot in call order.
    #[cfg(feature = "jobs")]
    #[tokio::test]
    async fn analyze_clips_sheet_runs_across_clips_in_call_order() {
        use crate::jobs::shot::{self, Shot, ShotOpts, ShotReport};
        use crate::state::MediaKind;
        if !crate::ffmpeg::ffmpeg_is_installed() {
            eprintln!("ffmpeg not installed — skipping cross-clip sheet");
            return;
        }
        let tmp = tempfile::TempDir::new().unwrap();
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let opts = ShotOpts {
            sensitivity: shot::DEFAULT_SENSITIVITY,
            min_shot_us: shot::DEFAULT_MIN_SHOT_US,
            stats: true,
            events: true,
        };
        // Two 2 s sources; the first is seeded with two shots, the second
        // with one, so the scan never runs and only the frames are decoded.
        let mut pool = Vec::new();
        for (name, cuts) in [
            ("a", vec![0, 1_000_000, 2_000_000]),
            ("b", vec![0, 2_000_000]),
        ] {
            let path = tmp.path().join(format!("{name}.mp4"));
            let status = std::process::Command::new("ffmpeg")
                .args([
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "testsrc=duration=2:size=320x180:rate=30",
                    "-pix_fmt",
                    "yuv420p",
                ])
                .arg(&path)
                .status()
                .unwrap();
            assert!(status.success());
            let mut media = audio_media(&format!("sheet-{name}"));
            media.kind = MediaKind::Video;
            media.path_abs = path;
            media.metadata.duration_us = Some(2_000_000);
            let report = ShotReport {
                shots: cuts
                    .windows(2)
                    .enumerate()
                    .map(|(index, w)| Shot {
                        index,
                        t_start_us: w[0],
                        t_end_us: w[1],
                        keyframe_t_us: (w[0] + w[1]) / 2,
                        brightness: Some(0.5),
                        motion: Some(0.0),
                        sharpness: Some(1.0),
                        flags: Vec::new(),
                    })
                    .collect(),
                cut_scores: Vec::new(),
            };
            let key = shot::cache_key(&media.file_hash_blake3, "orig", &opts);
            shot::write_json_atomic(&b.cache.shot(&key), &report, "shot report")
                .await
                .unwrap();
            pool.push(media);
        }
        let args = |sheet_from| AnalyzeClipsArgs {
            clips: pool
                .iter()
                .map(|m| ClipRef {
                    media_id: Some(m.id.to_string()),
                    layer_id: None,
                    layer: None,
                    media: Some(m.clone()),
                    unheld: None,
                })
                .collect(),
            sensitivity: None,
            min_shot_us: None,
            passes: None,
            step_us: None,
            sheet: Some(true),
            sheet_from,
        };
        let got = analyze_clips(&b, args(None)).await.unwrap();
        assert!(matches!(
            got.content[0],
            crate::mcp::wire::ContentBlock::Image { .. }
        ));
        let crate::mcp::wire::ContentBlock::Text { text } = &got.content[1] else {
            panic!("the answer follows the image")
        };
        let body: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(
            body["sheet"]["shown"],
            serde_json::json!([[0, 0], [0, 1], [1, 0]])
        );
        assert!(body["sheet"].get("next_from").is_none());
        assert_eq!(body["durations"]["count"], 3);

        // A later page starts at its place in that order: the second clip's shot.
        let got = analyze_clips(&b, args(Some(2))).await.unwrap();
        let crate::mcp::wire::ContentBlock::Text { text } = &got.content[1] else {
            panic!("the answer follows the image")
        };
        let body: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(body["sheet"]["shown"], serde_json::json!([[1, 0]]));
    }

    #[test]
    fn shot_durations_spread_by_nearest_rank() {
        let s = |v: &[i64]| ShotDurations::of(v.iter().copied());
        assert_eq!(s(&[]), None);
        assert_eq!(
            s(&[4, 1, 3, 2]),
            Some(ShotDurations {
                count: 4,
                total_us: 10,
                min_us: 1,
                median_us: 2,
                mean_us: 2,
                p90_us: 4,
                max_us: 4
            })
        );
        let ten: Vec<i64> = (1..=10).collect();
        let got = s(&ten).unwrap();
        assert_eq!((got.median_us, got.p90_us), (5, 9), "{got:?}");
        assert_eq!(s(&[7]).unwrap().p90_us, 7);
    }

    #[cfg(feature = "speech")]
    #[test]
    fn describe_fractional_retimed_window_accepts_the_layer_endpoint() {
        use crate::state::{timing, Transform, VideoClipParams};
        let mut layer = audio_layer(0, 2_000_000);
        let media = audio_media("fractional-video");
        let mut media = media;
        media.kind = crate::state::MediaKind::Video;
        layer.t_end_us = 1_000_000;
        layer.params = LayerParams::VideoClip(VideoClipParams {
            timing: timing::TimingFields {
                time_map: Some(timing::TimeMap::Affine {
                    rate: timing::Fraction {
                        num: 3_000_001,
                        den: 1_500_000,
                    },
                }),
                source_phase: Some(timing::Phase {
                    in_: timing::Fraction { num: 0, den: 1 },
                    out: timing::Fraction { num: 2, den: 3 },
                }),
                ..Default::default()
            },
            media: media.id,
            src_in_us: 0,
            src_out_us: 2_000_000,
            transform: Transform::default(),
            opacity: Default::default(),
            crop: None,
            flip_h: false,
            flip_v: false,
            blend_mode: Default::default(),
            fade_in_us: 0,
            fade_out_us: 0,
        });
        let target = layer_target(&layer, &media);
        let resolved = resolve_clip_video_source(&target, None, None)
            .expect("a valid fractional endpoint must not be refused as beyond the source window");
        assert_eq!(resolved.source_in_us, 0);
        assert_eq!(resolved.source_out_us, 2_000_001);
        assert!(resolve_clip_video_source(&target, None, Some(2_000_002)).is_err());
    }

    #[cfg(feature = "speech")]
    #[test]
    fn describe_default_window_on_a_frame_snapped_layer_stops_at_src_out() {
        // NEW-5: a full-length clip whose envelope end is on the frame grid and
        // whose src_out is not maps a few ms past src_out by rounding; the
        // default window must stop at the source end rather than refuse.
        use crate::state::{Transform, VideoClipParams};
        let mut layer = audio_layer(0, 215_200_000);
        let mut media = audio_media("snapped-video");
        media.kind = crate::state::MediaKind::Video;
        layer.params = LayerParams::VideoClip(VideoClipParams {
            timing: Default::default(),
            media: media.id,
            src_in_us: 0,
            src_out_us: 215_197_848,
            transform: Transform::default(),
            opacity: Default::default(),
            crop: None,
            flip_h: false,
            flip_v: false,
            blend_mode: Default::default(),
            fade_in_us: 0,
            fade_out_us: 0,
        });
        let target = layer_target(&layer, &media);
        let resolved = resolve_clip_video_source(&target, None, None)
            .expect("the default window is the layer's own and must resolve");
        assert_eq!(resolved.source_in_us, 0);
        assert_eq!(resolved.source_out_us, 215_197_848);
        let inner = resolve_clip_video_source(&target, Some(1_000_000), Some(2_000_000))
            .expect("an inner window maps as is");
        assert_eq!(
            (inner.source_in_us, inner.source_out_us),
            (1_000_000, 2_000_000)
        );
    }

    #[cfg(feature = "speech")]
    fn layer_target<'a>(
        layer: &'a crate::state::Layer,
        media: &'a crate::state::MediaItem,
    ) -> VideoTarget<'a> {
        let id = layer.id.to_string();
        resolve_video_target(
            None,
            Some(&id),
            Some(layer),
            Some(media),
            "describe_clip",
            "",
        )
        .expect("a VideoClip of a video resolves")
    }

    /// M7: pooled media is described and scanned without a layer — the whole
    /// item by default, no mapping; a media id the host did not inject is
    /// refused.
    #[cfg(feature = "speech")]
    #[test]
    fn media_addressed_targets_cover_the_whole_item_without_a_mapping() {
        let mut media = audio_media("pooled-video");
        media.kind = crate::state::MediaKind::Video;
        media.metadata.duration_us = Some(9_000_000);
        let id = media.id.to_string();
        let target = resolve_video_target(Some(&id), None, None, Some(&media), "describe_clip", "")
            .expect("a pooled video resolves by id");
        assert!(target.mapping().is_none());
        assert_eq!(target.span(), (0, Some(9_000_000)));
        let resolved = resolve_clip_video_source(&target, None, None).unwrap();
        assert_eq!(
            (resolved.source_in_us, resolved.source_out_us),
            (0, 9_000_000)
        );
        assert!(resolve_clip_video_source(&target, None, Some(9_000_001)).is_err());
        let err = resolve_video_target(None, None, None, Some(&media), "describe_clip", "")
            .err()
            .expect("naming nothing refuses");
        assert!(err.message.contains("media_id"), "{}", err.message);
        let other = crate::state::new_id().to_string();
        let err = resolve_video_target(
            Some(&other),
            None,
            None,
            Some(&media),
            "analyze_clips",
            "a.",
        )
        .err()
        .expect("a media id the host did not inject is not in the pool");
        assert!(err.message.starts_with("a.media"), "{}", err.message);
    }

    /// A layer and a media id that disagree are refused, not resolved to
    /// either one.
    #[cfg(feature = "speech")]
    #[test]
    fn a_layer_of_another_media_is_refused() {
        use crate::state::{Transform, VideoClipParams};
        let mut media = audio_media("layer-video");
        media.kind = crate::state::MediaKind::Video;
        let mut layer = audio_layer(0, 2_000_000);
        layer.params = LayerParams::VideoClip(VideoClipParams {
            timing: Default::default(),
            media: media.id,
            src_in_us: 0,
            src_out_us: 2_000_000,
            transform: Transform::default(),
            opacity: Default::default(),
            crop: None,
            flip_h: false,
            flip_v: false,
            blend_mode: Default::default(),
            fade_in_us: 0,
            fade_out_us: 0,
        });
        let layer_id = layer.id.to_string();
        let other = crate::state::new_id().to_string();
        let err = resolve_video_target(
            Some(&other),
            Some(&layer_id),
            Some(&layer),
            Some(&media),
            "analyze_clips",
            "a.",
        )
        .err()
        .expect("a layer of another media is refused");
        assert_eq!(
            err.message,
            format!(
                "a.layer {layer_id} plays media {}, not a.media_id {other}",
                media.id
            )
        );
    }

    // Subtitle cue-shift + parse coverage lives in the subtitles module tests +
    // the TS-side hybrid e2e.
}

// ============================================================
// Cloud tools: transcribe_clip + synthesize_speech. Gated on feature = "speech".
// ============================================================

/// The engines `transcribe_clip { backend }` names (the stable wire tags).
#[cfg(feature = "speech")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum SpeechEngineArg {
    Openai,
    Elevenlabs,
    WhisperCpp,
    Funasr,
    ByoEndpoint,
}

#[cfg(feature = "speech")]
impl SpeechEngineArg {
    fn backend(self) -> speech::SpeechBackend {
        match self {
            Self::Openai => speech::SpeechBackend::OpenAi,
            Self::Elevenlabs => speech::SpeechBackend::ElevenLabs,
            Self::WhisperCpp => speech::SpeechBackend::WhisperCpp,
            Self::Funasr => speech::SpeechBackend::FunAsr,
            Self::ByoEndpoint => speech::SpeechBackend::ByoEndpoint,
        }
    }
}

#[cfg(feature = "speech")]
#[derive(Debug, Deserialize, Serialize, JsonSchema)]
// Required on the wire an agent reads; defaulted for the host's own per-layer
// call, which names one `layer_id` instead.
#[schemars(extend("required" = ["layer_ids"]))]
pub(super) struct TranscribeClipArgs {
    /// VideoClip or Audio layers to transcribe (1–20); one envelope each, in
    /// this order. A VideoClip is read through its linked Audio member.
    #[serde(default)]
    #[schemars(length(min = 1, max = 20), extend("default" = null))]
    pub layer_ids: Vec<String>,
    /// Injected by the TS MCP host, once per item of `layer_ids`: the layer
    /// this run reads (the subject Audio member for a VideoClip). Never
    /// advertised.
    #[serde(default)]
    #[schemars(skip)]
    pub layer_id: Option<String>,
    /// Optional window start, timeline µs; one layer only. Defaults to the
    /// layer's `t_start_us`. Must lie within the layer.
    #[serde(default)]
    pub t_start_us: Option<i64>,
    /// Optional window end (exclusive), timeline µs; one layer only. Defaults
    /// to the layer's `t_end_us`. Must lie within the layer.
    #[serde(default)]
    pub t_end_us: Option<i64>,
    /// Spoken language, BCP-47 (`"en"`, `"zh-CN"`). Auto-detect when omitted.
    #[serde(default)]
    pub language: Option<String>,
    /// Strict engine override; that engine serves or the call errors.
    /// `openai`, `elevenlabs` and `byo_endpoint` upload the audio.
    #[serde(default)]
    pub backend: Option<SpeechEngineArg>,
    /// Injected by the TS MCP host from the user's Settings preferred-engine —
    /// a SOFT hint (falls back by availability), unlike the agent-visible
    /// strict `backend` above. Unknown tags are ignored. Never advertised.
    #[serde(default)]
    #[schemars(skip)]
    pub preferred_backend: Option<String>,
    /// Injected by the TS MCP host: the languages the selected model covers,
    /// keyed by backend tag (an engine absent here covers any). Never
    /// advertised.
    #[serde(default, skip_serializing)]
    #[schemars(skip)]
    pub model_languages: speech::ModelLanguages,
    /// Injected by the TS MCP host: the merged speech backend config snapshot
    /// (cloud key + local paths + the active endpoint), keyed by backend tag —
    /// stateless like describe_clip's `vlm_config` (ADR 0036). Never advertised,
    /// and never serialized: it carries keys, and these args feed log details.
    /// Empty → "no backend available".
    #[serde(default, skip_serializing)]
    #[schemars(skip)]
    pub speech_config: std::collections::HashMap<String, speech::config::BackendConfig>,
    /// Ask for exact per-word times where the engine can emit them. Default
    /// true; `false` forces SRT-style interpolated words, except on
    /// `elevenlabs`, which always times words. The result's `word_timing`
    /// reports what you got.
    #[serde(default)]
    pub word_timestamps: Option<bool>,
    /// Explicit opt-in: normalize only the transcription copy toward -3 dBFS
    /// peak, at most +24 dB. Original media/timeline stay unchanged. Default false.
    #[serde(default)]
    pub normalize_audio: bool,
    /// Injected by the TS MCP host (sole state owner) — see DetectPausesArgs.
    /// `skip_serializing` keeps the slice out of the tool's log details.
    #[serde(default, skip_serializing)]
    #[schemars(skip)]
    pub layer: Option<crate::state::Layer>,
    #[serde(default, skip_serializing)]
    #[schemars(skip)]
    pub media: Option<crate::state::MediaItem>,
    /// Injected by the TS MCP host: the id it minted for this job. With it the
    /// call reports `compute:job_phase` events and `cancel_compute_job` can
    /// stop it; without it (a bare-core caller) neither happens. Never
    /// advertised.
    #[serde(default)]
    #[schemars(skip)]
    pub job_id: Option<String>,
}

#[cfg(feature = "speech")]
#[derive(Debug, Deserialize, JsonSchema)]
pub(crate) struct SynthesizeSpeechArgs {
    /// Text to speak, up to the active provider's `max_chars` (`list_voices`).
    pub text: String,
    /// A voice `id` from `list_voices`, exactly as listed (ids are
    /// case-sensitive). With OpenAI: alloy, echo, fable, onyx, nova or shimmer.
    pub voice: String,
    /// A Group's composition to place in; omit for the root.
    #[cfg_attr(
        not(feature = "test-noop"),
        expect(
            dead_code,
            reason = "placement is applied TS-side; kept for the wire schema"
        )
    )]
    #[serde(default)]
    pub composition_id: Option<String>,
    /// Track to place on. Omitted: the topmost unlocked track whose audio lane
    /// is free across the clip, else a new 'Voiceover' track.
    #[cfg_attr(
        not(feature = "test-noop"),
        expect(
            dead_code,
            reason = "placement is applied TS-side; kept for the wire schema"
        )
    )]
    #[serde(default)]
    pub target_track_id: Option<String>,
    /// Timeline start, µs. Defaults to the composition's `duration_us`, so
    /// the voiceover appends at the end.
    #[cfg_attr(
        not(feature = "test-noop"),
        expect(
            dead_code,
            reason = "placement is applied TS-side; kept for the wire schema"
        )
    )]
    #[serde(default)]
    pub t_start_us: Option<i64>,
    /// Injected by the TS host — see `TranscribeClipArgs::speech_config`. The
    /// selected provider's key is read from here. Never advertised.
    #[serde(default)]
    #[schemars(skip)]
    pub speech_config: std::collections::HashMap<String, speech::config::BackendConfig>,
    /// Injected by the TS host: the provider selected in Settings → Voiceover,
    /// by backend tag (`"openai"`, `"elevenlabs"`), or none. Never advertised.
    #[serde(default)]
    #[schemars(skip)]
    pub voiceover_backend: Option<String>,
    /// Injected by the TS host: the model the selected voiceover profile names
    /// (`eleven_v4`, …), or none for a provider with one model. Never
    /// advertised.
    #[serde(default)]
    #[schemars(skip)]
    pub voiceover_model: Option<String>,
}

/// `list_voices` takes nothing from the agent: the host injects the selected
/// provider, its model and its key, as for `synthesize_speech`.
#[cfg(feature = "speech")]
#[derive(Debug, Default, Deserialize, JsonSchema)]
pub(crate) struct ListVoicesArgs {
    /// Injected — see `SynthesizeSpeechArgs::speech_config`.
    #[serde(default)]
    #[schemars(skip)]
    pub speech_config: std::collections::HashMap<String, speech::config::BackendConfig>,
    /// Injected — see `SynthesizeSpeechArgs::voiceover_backend`.
    #[serde(default)]
    #[schemars(skip)]
    pub voiceover_backend: Option<String>,
    /// Injected — see `SynthesizeSpeechArgs::voiceover_model`.
    #[serde(default)]
    #[schemars(skip)]
    pub voiceover_model: Option<String>,
}

/// The selected voiceover provider's synthesizer, or the refusal naming
/// Settings → Voiceover. An unknown tag (a selection from another build) is
/// refused, not ignored: ignoring it would read as "none selected".
#[cfg(feature = "speech")]
fn voiceover_synthesizer(
    voiceover_backend: Option<&str>,
    voiceover_model: Option<&str>,
    cfg: &std::collections::HashMap<String, speech::config::BackendConfig>,
) -> Result<Box<dyn speech::Synthesizer>, McpToolError> {
    use crate::inference::EngineTag;
    let selected = match voiceover_backend {
        None => None,
        Some(tag) => Some(speech::SpeechBackend::from_tag(tag).ok_or_else(|| {
            McpToolError::invalid_request(
                format!(
                    "The voiceover provider {tag:?} selected in Settings → Voiceover is unknown. Choose another there."
                ),
                None,
            )
        })?),
    };
    speech::resolve_synthesizer(selected, voiceover_model, cfg)
        .map_err(|m| McpToolError::invalid_request(m, None))
}

/// `list_voices`' result: the active voiceover provider's facts and voices.
#[cfg(feature = "speech")]
#[derive(Serialize)]
pub(crate) struct VoiceList {
    provider: &'static str,
    model: &'static str,
    max_chars: usize,
    format: speech::synthesizer::AudioFormat,
    voices: Vec<speech::synthesizer::Voice>,
}

/// Compute half of `list_voices`, shared with the host's Voiceover dialog
/// (`list_voices_compute`).
#[cfg(feature = "speech")]
pub(crate) async fn list_voices_of(args: &ListVoicesArgs) -> Result<VoiceList, McpToolError> {
    let synthesizer = voiceover_synthesizer(
        args.voiceover_backend.as_deref(),
        args.voiceover_model.as_deref(),
        &args.speech_config,
    )?;
    let facts = synthesizer.facts();
    let voices = synthesizer.voices().await.map_err(map_speech_error)?;
    Ok(VoiceList {
        provider: facts.provider.as_str(),
        model: facts.model,
        max_chars: facts.max_chars,
        format: facts.format,
        voices,
    })
}

#[cfg(feature = "speech")]
pub(super) async fn list_voices(
    _b: &Backend,
    args: ListVoicesArgs,
) -> Result<ToolResult, McpToolError> {
    ToolResult::json(&list_voices_of(&args).await?)
}

/// Shared source-audio coordinates for transcription and model-free extraction.
#[cfg(feature = "speech")]
#[derive(Debug)]
pub(super) struct ResolvedClipAudio {
    /// The media the window was read from — resolved here so a caller never
    /// re-derives it from the injected slice it already handed us.
    pub media_id: crate::state::MediaId,
    pub source_path: std::path::PathBuf,
    pub source_hash: String,
    /// Source-relative microseconds: where to start the ffmpeg slice.
    pub source_in_us: i64,
    /// Source-relative microseconds: where to end the ffmpeg slice.
    pub source_out_us: i64,
    /// Timeline-absolute microseconds of the slice's start — what we shift
    /// the SRT cue timestamps by so they land on the timeline.
    pub timeline_start_us: i64,
    /// Timeline-absolute microseconds of the slice's exclusive end: the
    /// defaulted `t_end_us`, so the caller reports the window it actually got
    /// rather than the one it asked for.
    pub timeline_end_us: i64,
    pub playback_rate: f64,
    /// `playback_rate` as the exact rational the layer stores.
    pub rate: crate::state::timing::Fraction,
}

/// Find a layer with audio attached (VideoClip or Audio), validate the
/// requested timeline window lies inside it, and map that window onto the
/// source media's coordinate space.
#[cfg(feature = "speech")]
pub(super) fn resolve_clip_audio_source(
    layer: Option<&crate::state::Layer>,
    media: Option<&crate::state::MediaItem>,
    layer_id: LayerId,
    t_start_arg: Option<i64>,
    t_end_arg: Option<i64>,
) -> Result<ResolvedClipAudio, McpToolError> {
    use crate::state::{AudioParams, VideoClipParams};

    let layer = layer
        .ok_or_else(|| McpToolError::invalid_params(format!("layer {layer_id} not found"), None))?;

    let (media_id, src_in_us, src_out_us, timing) = match &layer.params {
        LayerParams::VideoClip(VideoClipParams {
            timing,
            media,
            src_in_us,
            src_out_us,
            ..
        }) => (*media, *src_in_us, *src_out_us, timing),
        LayerParams::Audio(AudioParams {
            timing,
            media,
            src_in_us,
            src_out_us,
            ..
        }) => (*media, *src_in_us, *src_out_us, timing),
        _ => {
            return Err(McpToolError::invalid_params(
                format!("layer {layer_id} has no source audio — pass a VideoClip or Audio layer",),
                None,
            ));
        }
    };

    let media = media.ok_or_else(|| {
        McpToolError::invalid_params(
            format!(
                "layer {layer_id} references missing media {media_id} (project state is inconsistent)",
            ),
            None,
        )
    })?;
    if media.metadata.audio.is_none() {
        return Err(McpToolError::invalid_params(
            format!("media {media_id} has no audio stream"),
            None,
        ));
    }

    let t_start = t_start_arg.unwrap_or(layer.t_start_us);
    let t_end = t_end_arg.unwrap_or(layer.t_end_us);
    if t_end <= t_start {
        return Err(McpToolError::invalid_params(
            format!(
                "audio window must have positive duration (t_start_us={t_start}, t_end_us={t_end})",
            ),
            None,
        ));
    }
    if t_start < layer.t_start_us || t_end > layer.t_end_us {
        return Err(McpToolError::invalid_params(
            format!(
                "audio window [{t_start}, {t_end}] is outside layer range [{}, {}]",
                layer.t_start_us, layer.t_end_us,
            ),
            None,
        ));
    }

    let to_source = |t: i64| {
        t.checked_sub(layer.t_start_us)
            .map(|offset| timing.content_time(src_in_us, offset as f64).round() as i64)
            .ok_or_else(|| {
                McpToolError::invalid_params(
                    "audio window maps outside supported source timestamps",
                    None,
                )
            })
    };
    let requested_in = to_source(t_start)?;
    // An Audio window may reach before its media (ADR 0038); that part is
    // silence with nothing to read, so the read starts at the media's first
    // sample and the timeline start moves with it, keeping every offset the
    // caller maps back (`t_start_us + w / rate`) on the sound it names.
    let source_in = requested_in.max(0);
    let t_start = t_start + ((source_in - requested_in) as f64 / timing.rate()).round() as i64;
    // Timeline endpoints are snapped to the frame grid while the source range
    // keeps the original endpoint, and an Audio window may reach past its
    // media's end. Read only the media inside the window, preserving source
    // phase and rate instead of rejecting the entire clip.
    let media_end = media.metadata.duration_us.unwrap_or(i64::MAX);
    let source_out = to_source(t_end)?
        .min(timing.source_end(src_out_us).ceil() as i64)
        .min(media_end);
    if source_out <= source_in {
        return Err(McpToolError::invalid_params(
            "audio window contains no source audio within the layer's source range",
            None,
        ));
    }

    Ok(ResolvedClipAudio {
        media_id,
        source_path: media.path_abs.clone(),
        source_hash: media.file_hash_blake3.clone(),
        source_in_us: source_in,
        source_out_us: source_out,
        timeline_start_us: t_start,
        timeline_end_us: t_end,
        playback_rate: timing.rate(),
        rate: exact_rate(timing),
    })
}

/// Write synthesized audio bytes atomically to the cache. Mirrors the
/// `<dest>.tmp → promote_temp` pattern from the jobs module so an interrupted
/// write never leaves a zero-byte file that `cached_ok` would happily skip.
#[cfg(feature = "speech")]
async fn write_voiceover_atomic(dest: &std::path::Path, bytes: &[u8]) -> Result<(), anyhow::Error> {
    use crate::cache::{cached_ok, discard_temp, promote_temp, temp_path};
    use anyhow::Context;
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .with_context(|| format!("ensure {}", parent.display()))?;
    }
    let tmp = temp_path(dest);
    let _ = tokio::fs::remove_file(&tmp).await;
    tokio::fs::write(&tmp, bytes)
        .await
        .with_context(|| format!("write {}", tmp.display()))?;
    if !cached_ok(&tmp) {
        discard_temp(dest);
        anyhow::bail!("synthesized audio is empty after write");
    }
    promote_temp(dest)?;
    Ok(())
}

/// The engine a clip-compute call asked for, as `(explicit, preferred)`:
/// the caller's `backend` arg is a STRICT override, so an unknown tag is a clean
/// `invalid_params` naming the legal ones (from the catalog, never a hand-kept
/// list); the host-injected Settings preference is only a SOFT hint, so an
/// unknown or absent one (`"auto"`, a config from another build) is `None`.
/// Matched against the stable wire tag, not the serde form.
#[cfg(feature = "speech")]
fn engine_choice<B: crate::inference::EngineTag>(
    explicit: Option<&str>,
    preferred: Option<&str>,
) -> Result<(Option<B>, Option<B>), McpToolError> {
    let explicit = match explicit {
        None => None,
        Some(tag) => Some(B::from_tag(tag).ok_or_else(|| {
            McpToolError::invalid_params(
                format!(
                    "unknown backend {tag:?}; expected one of {}",
                    expected_tags(B::catalog().iter().map(|b| b.wire_tag()))
                ),
                None,
            )
        })?),
    };
    Ok((explicit, preferred.and_then(B::from_tag)))
}

/// `"a", "b", or "c"` — an unknown-tag refusal's list of the legal tags,
/// derived from the catalog so a new backend can never be missing from it.
#[cfg(feature = "speech")]
fn expected_tags<'a>(tags: impl Iterator<Item = &'a str>) -> String {
    let quoted: Vec<String> = tags.map(|t| format!("{t:?}")).collect();
    match quoted.split_last() {
        None => String::new(),
        Some((last, [])) => last.clone(),
        Some((last, rest)) => format!("{}, or {last}", rest.join(", ")),
    }
}

/// Map a `speech::SpeechError` to an `McpToolError` so the agent sees a structured
/// failure (missing key, invalid key, rate-limited, too-large payload) with
/// actionable recovery steps in the message.
#[cfg(feature = "speech")]
fn map_speech_error(e: speech::SpeechError) -> McpToolError {
    use speech::SpeechError as E;
    let message = e.to_string();
    match e {
        E::MissingKey { .. }
        | E::InvalidKey { .. }
        | E::PermissionDenied { .. }
        | E::QuotaExceeded { .. } => McpToolError::invalid_request(message, None),
        E::PayloadTooLarge { .. } | E::UploadRefused { .. } | E::InvalidInput { .. } => {
            McpToolError::invalid_params(message, None)
        }
        E::RateLimited { .. } | E::Provider { .. } | E::Network(_) | E::EndpointTimeout { .. } => {
            McpToolError::internal_error(message, None)
        }
        E::Io(_) | E::AudioExtract(_) | E::Parse(_) => McpToolError::internal_error(message, None),
        // No argument fixes a budget; the host names the variant from the text.
        E::Admission(_) => McpToolError::invalid_request(message, None),
        // Local CLI-sidecar failures (whisper.cpp / FunASR): the message already
        // carries the exit code + engine stderr / the spawn cause / the timeout.
        E::EngineExit { .. } | E::Spawn { .. } | E::Timeout { .. } => {
            McpToolError::internal_error(message, None)
        }
    }
}

/// JSON envelope `transcribe_clip` returns: the normalized transcript
/// (`segments` with per-word spans, detected `language`, `word_timing`
/// provenance), the `backend` tag that actually served the request (so a
/// fallback pick is visible, not silent). The agent hands `segments` +
/// `word_timing` to `apply_transcripts`. Borrows the transcript so we serialize
/// without cloning the segment vec.
#[cfg(feature = "speech")]
#[derive(Serialize)]
struct TranscribeClipResult<'a> {
    backend: &'a str,
    segments: &'a [speech::Segment],
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<&'a str>,
    word_timing: speech::WordTiming,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_normalization: Option<&'a speech::audio_normalize::NormalizationReport>,
}

/// Run a clip-compute tool body as the host's job `job_id`: cancellable by
/// `Backend::cancel_compute_job`, which resolves the call as `cancelled`.
/// Without an id the body simply runs.
#[cfg(feature = "speech")]
async fn run_compute_job(
    b: &Backend,
    job_id: Option<&str>,
    work: impl std::future::Future<Output = Result<ToolResult, McpToolError>>,
) -> Result<ToolResult, McpToolError> {
    use crate::compute_jobs::JobStop;
    match b.compute_jobs.run(job_id, work).await {
        Ok(result) => result,
        Err(JobStop::Cancelled) => Err(McpToolError::cancelled()),
        Err(JobStop::Duplicate) => Err(McpToolError::invalid_request(
            format!(
                "compute job {} is already running",
                job_id.unwrap_or_default()
            ),
            None,
        )),
    }
}

#[cfg(feature = "speech")]
pub(super) async fn transcribe_clip(
    b: &Backend,
    args: TranscribeClipArgs,
) -> Result<ToolResult, McpToolError> {
    let job_id = args.job_id.clone();
    let job = JobReporter::new(b.events.clone(), job_id.clone());
    run_compute_job(b, job_id.as_deref(), transcribe_clip_job(b, args, &job)).await
}

#[cfg(feature = "speech")]
async fn transcribe_clip_job(
    b: &Backend,
    args: TranscribeClipArgs,
    job: &JobReporter,
) -> Result<ToolResult, McpToolError> {
    let layer_id = parse_uuid(
        args.layer_id.as_deref().ok_or_else(|| {
            McpToolError::invalid_params(
                "transcribe_clip runs one layer of `layer_ids` at a time; the host names it",
                None,
            )
        })?,
        "layer_id",
    )?;
    let resolved = resolve_clip_audio_source(
        args.layer.as_ref(),
        args.media.as_ref(),
        layer_id,
        args.t_start_us,
        args.t_end_us,
    )?;
    let language = match args.language.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(tag) => Some(speech::primary_language(tag).ok_or_else(|| {
            McpToolError::invalid_params(
                format!("language {tag:?} is not a BCP-47 tag (\"en\", \"zh-CN\")"),
                None,
            )
        })?),
    };

    let (_, preferred) =
        engine_choice::<speech::SpeechBackend>(None, args.preferred_backend.as_deref())?;
    let cfg = &args.speech_config;
    let (used_backend, transcriber) = match args.backend.map(SpeechEngineArg::backend) {
        // Strict-resolution failures are the caller's/config's to fix (wrong
        // choice or missing key/binary/model) → invalid_request.
        Some(b) => (
            b,
            speech::resolve_transcriber_exact(b, cfg)
                .map_err(|e| McpToolError::invalid_request(e.to_string(), None))?,
        ),
        // No `backend`: the model selected in Settings, strictly (ADR 0064);
        // the refusal names it as the selection and lists the ways out.
        None => speech::resolve_selected_transcriber(preferred, cfg).map_err(|m| {
            McpToolError::invalid_request(
                format!(
                    "{m}; or call `extract_clip_audio` and transcribe its WAV with a speech model you already have"
                ),
                None,
            )
        })?,
    };
    if let Some(lang) = &language {
        if !speech::covers_language(&args.model_languages, used_backend, lang) {
            return Err(language_not_covered(used_backend, lang, "requested", &args));
        }
    }

    // One slice, so extraction counts 0/1 once admitted and 1/1 when the WAV
    // is ready; a cache hit skips straight to 1/1.
    let audio_path = speech::audio_extract::extract_audio_window_with_observer(
        &b.cache,
        &resolved.source_path,
        &resolved.source_hash,
        resolved.source_in_us,
        resolved.source_out_us,
        job.admission(ComputePhase::Extracting { done: 0, total: 1 }),
    )
    .await
    .map_err(|e| McpToolError::internal_error(format!("audio extract: {e:#}"), None))?;
    job.phase(ComputePhase::Extracting { done: 1, total: 1 });

    // Keep the private copy alive until inference has consumed it. Original
    // mode returns the exact cached WAV without processing or cache mutation,
    // and reports no normalizing phase.
    let prepared = speech::audio_normalize::prepare(
        audio_path,
        args.normalize_audio,
        job.admission(ComputePhase::Normalizing),
    )
    .await
    .map_err(|e| McpToolError::internal_error(format!("transcription audio: {e:#}"), None))?;
    let request = speech::TranscribeRequest {
        audio_path: prepared.path.clone(),
        language: language.clone(),
        want_word_timing: args.word_timestamps.unwrap_or(true),
    };
    // Normalize the backend's raw style → one Transcript (in the WAV's own
    // time base), then place the audio-slice-relative times on the timeline. A
    // network engine gets long audio in pieces cut at pauses (`speech::split`);
    // a local engine reads the whole file itself.
    let mut transcript = if let Some(piece_secs) = speech::split::piece_secs(used_backend) {
        speech::split::transcribe_network(&*transcriber, request, piece_secs, &|phase| {
            job.model(phase)
        })
        .await
    } else {
        match transcriber
            .transcribe_observed(request, &|phase| job.model(phase))
            .await
        {
            Ok(raw) => speech::parse_raw(raw),
            Err(e) => Err(e),
        }
    }
    .map_err(map_speech_error)?;
    for segment in &mut transcript.segments {
        segment.t_start_us = (segment.t_start_us as f64 / resolved.playback_rate).round() as i64;
        segment.t_end_us = (segment.t_end_us as f64 / resolved.playback_rate).round() as i64;
        for word in &mut segment.words {
            word.t_start_us = (word.t_start_us as f64 / resolved.playback_rate).round() as i64;
            word.t_end_us = (word.t_end_us as f64 / resolved.playback_rate).round() as i64;
        }
    }
    transcript.shift(resolved.timeline_start_us);
    if let Some(detected) = transcript
        .language
        .as_deref()
        .and_then(speech::primary_language)
    {
        if language.is_none()
            && !speech::covers_language(&args.model_languages, used_backend, &detected)
        {
            return Err(language_not_covered(
                used_backend,
                &detected,
                "detected",
                &args,
            ));
        }
    }

    let result = TranscribeClipResult {
        backend: used_backend.as_str(),
        segments: &transcript.segments,
        language: transcript.language.as_deref(),
        word_timing: transcript.word_timing,
        input_normalization: prepared.normalization.as_ref(),
    };
    ToolResult::json(&result)
}

/// NEW-9: a model that does not cover the clip's language answers garbage, so
/// the call refuses with the ways out instead — another ready engine that
/// covers it (flagged when it uploads), a model to select, or the language the
/// model does cover.
#[cfg(feature = "speech")]
fn language_not_covered(
    used: speech::SpeechBackend,
    language: &str,
    how: &str,
    args: &TranscribeClipArgs,
) -> McpToolError {
    let covers = args
        .model_languages
        .get(used.as_str())
        .map(|l| l.join(", "))
        .unwrap_or_default();
    let mut options: Vec<String> = speech::SpeechBackend::ALL
        .iter()
        .copied()
        .filter(|b| {
            *b != used
                && b.capabilities().transcription
                && speech::unavailable_reason(*b, &args.speech_config).is_none()
                && speech::covers_language(&args.model_languages, *b, language)
        })
        .map(|b| {
            let uploads = if b.locality().is_network() {
                " (uploads the audio — only with the user's consent)"
            } else {
                ""
            };
            format!("`backend: \"{}\"`{uploads}", b.as_str())
        })
        .collect();
    options.push(format!(
        "select a model that covers {language} in Settings → Transcription"
    ));
    if how == "requested" {
        options.push(format!("omit `language` if the speech is in {covers}"));
    }
    McpToolError::invalid_request(
        format!(
            "the {} model covers {covers}, and the speech is {how} as {language}; its transcript would be wrong. Options: {}",
            used.as_str(),
            options.join("; ")
        ),
        Some(serde_json::json!({
            "error": "LanguageNotCovered",
            "backend": used.as_str(),
            "languages": args.model_languages.get(used.as_str()),
            "language": language,
        })),
    )
}

// ============================================================
// Video-understanding tool: describe_clip. Gated on feature = "speech" (reuses
// jobs ffmpeg for frame sampling + the speech HTTP client for cloud/BYO). The
// architectural twin of transcribe_clip; see native/src/vlm/.
// ============================================================

/// The engines `describe_clip { backend }` names (the stable wire tags).
#[cfg(feature = "speech")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum VlmEngineArg {
    Qwen3Vl,
    MinicpmV,
    ByoEndpoint,
}

#[cfg(feature = "speech")]
impl VlmEngineArg {
    fn tag(self) -> &'static str {
        match self {
            Self::Qwen3Vl => "qwen3_vl",
            Self::MinicpmV => "minicpm_v",
            Self::ByoEndpoint => "byo_endpoint",
        }
    }
}

/// `describe_clip { focus }`.
#[cfg(feature = "speech")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(super) enum FocusArg {
    General,
    ShotType,
}

#[cfg(feature = "speech")]
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct DescribeClipArgs {
    /// Cache purpose: clip content (default) or individual shot identification
    /// — the app's shot rows' namespace. Not advertised (M19).
    #[serde(default)]
    #[schemars(skip)]
    pub purpose: crate::vlm::DescriptionPurpose,
    /// A pooled video, described whole by default (placed or not).
    #[serde(default)]
    pub media_id: Option<String>,
    /// Or a VideoClip: the default window is the source it plays, and the
    /// answer carries its `mapping`.
    #[serde(default)]
    pub layer_id: Option<String>,
    /// Optional window start, source-absolute microseconds (the space the
    /// answer's segments and `analyze_clips`'s shots use). Defaults to the start
    /// of the source the layer plays. Must lie within it.
    #[serde(default)]
    pub src_start_us: Option<i64>,
    /// Optional exclusive window end, source-absolute microseconds. Defaults to
    /// the end of the source the layer plays. Must lie within it.
    #[serde(default)]
    pub src_end_us: Option<i64>,
    /// Frames sampled per second (higher = finer, more requests). Default:
    /// the app's setting, else 1.0. Cache key.
    #[serde(default)]
    pub fps: Option<f64>,
    /// Describe again even when cached, replacing the earlier run (default
    /// false).
    #[serde(default)]
    pub refresh: bool,
    /// `shot-type` biases `tags` toward shot type / camera. Default: the app's
    /// setting, else `general`. Cache key.
    #[serde(default)]
    pub focus: Option<FocusArg>,
    /// BCP-47 tag the `text` and `tags` come back in (`"en-US"`, `"zh-CN"`,
    /// `"ja"`). Default: the app's UI language. Cache key.
    #[serde(default)]
    pub language: Option<String>,
    /// Strict engine override; that engine serves or the call errors.
    /// `byo_endpoint` uploads frames.
    #[serde(default)]
    pub backend: Option<VlmEngineArg>,
    /// Injected by the TS MCP host from the user's Settings preferred VLM engine
    /// — a SOFT hint (falls back by availability). Never advertised.
    #[serde(default)]
    #[schemars(skip)]
    pub preferred_backend: Option<String>,
    /// Injected by the TS MCP host: the merged video-understanding backend
    /// config snapshot (cloud key + local paths + endpoint), keyed by backend
    /// tag. The subsystem is stateless (ADR 0024) — like transcribe_clip's
    /// `speech_config`, it is not held on `Backend`; it rides in with the call. `#[schemars(skip)]`
    /// keeps it out of the advertised schema; empty → "no backend available".
    #[serde(default)]
    #[schemars(skip)]
    pub vlm_config: std::collections::HashMap<String, crate::vlm::BackendConfig>,
    /// Injected by the TS MCP host (sole state owner) — see DetectPausesArgs.
    #[serde(default)]
    #[schemars(skip)]
    pub layer: Option<crate::state::Layer>,
    #[serde(default)]
    #[schemars(skip)]
    pub media: Option<crate::state::MediaItem>,
    /// Injected by the TS MCP host — see `TranscribeClipArgs::job_id`.
    #[serde(default)]
    #[schemars(skip)]
    pub job_id: Option<String>,
}

/// Resolved source-video coordinates for a `describe_clip` call.
#[cfg(feature = "speech")]
#[derive(Debug)]
struct ResolvedClipVideo {
    media_id: crate::state::MediaId,
    source_path: std::path::PathBuf,
    source_hash: String,
    /// Source-absolute microseconds: the window to describe.
    source_in_us: i64,
    source_out_us: i64,
    mapping: Option<LayerMapping>,
}

/// Resolve the source window to describe: the requested one, which must lie
/// inside the source the layer plays (or the whole item, media-addressed), or
/// that whole span by default.
#[cfg(feature = "speech")]
fn resolve_clip_video_source(
    target: &VideoTarget<'_>,
    src_start_arg: Option<i64>,
    src_end_arg: Option<i64>,
) -> Result<ResolvedClipVideo, McpToolError> {
    let (span_in, source_end, default_in, default_out) = match target.layer {
        Some((layer, src_in_us, src_out_us, timing)) => {
            // The default window is the source the layer plays, its endpoints
            // mapped from the layer's own: the envelope sits on the frame grid
            // and the source window does not, so the last frame can map up to a
            // frame past `src_out_us` by rounding alone, and the end stops at
            // the source's.
            let source_end = timing.source_end(src_out_us).ceil() as i64;
            let default_out = (timing
                .content_time(src_in_us, (layer.t_end_us - layer.t_start_us) as f64)
                .round() as i64)
                .min(source_end);
            (
                timing.content_time(src_in_us, 0.0).floor() as i64,
                source_end,
                timing.content_time(src_in_us, 0.0).round() as i64,
                default_out,
            )
        }
        None => {
            let end = target.media.metadata.duration_us.ok_or_else(|| {
                McpToolError::invalid_params(
                    format!(
                        "media {} has no known duration — pass src_start_us and src_end_us",
                        target.media.id
                    ),
                    None,
                )
            });
            match (end, src_end_arg) {
                (Ok(end), _) => (0, end, 0, end),
                (Err(_), Some(end)) => (0, end, 0, end),
                (Err(e), None) => return Err(e),
            }
        }
    };
    // An explicit window is checked against the same span `analyze_clips`
    // clips its shots to, so any shot it returned is a valid window.
    let source_in = src_start_arg.unwrap_or(default_in);
    let source_out = src_end_arg.unwrap_or(default_out);
    if source_out <= source_in {
        return Err(McpToolError::invalid_params(
            format!(
                "description window must have positive duration (src_start_us={source_in}, src_end_us={source_out})",
            ),
            None,
        ));
    }
    if source_in < span_in || source_out > source_end {
        let whose = if target.layer.is_some() {
            "the source the layer plays"
        } else {
            "the media"
        };
        return Err(McpToolError::invalid_params(
            format!(
                "description window [{source_in}, {source_out}] is outside {whose} [{span_in}, {source_end}]",
            ),
            None,
        ));
    }

    Ok(ResolvedClipVideo {
        media_id: target.media.id,
        source_path: target.media.path_abs.clone(),
        source_hash: target.media.file_hash_blake3.clone(),
        source_in_us: source_in,
        source_out_us: source_out,
        mapping: target.mapping(),
    })
}

/// `describe_clip`'s answer: the description, plus the media it describes and
/// the layer's mapping onto the timeline.
#[cfg(feature = "speech")]
#[derive(Debug, Serialize)]
struct DescribeClipResult {
    media_id: crate::state::MediaId,
    #[serde(skip_serializing_if = "Option::is_none")]
    mapping: Option<LayerMapping>,
    #[serde(flatten)]
    description: crate::vlm::SceneDescription,
}

/// Map a `vlm::VlmError` to a structured `McpToolError` — mirror of
/// `map_speech_error`.
#[cfg(feature = "speech")]
fn map_vlm_error(e: crate::vlm::VlmError) -> McpToolError {
    use crate::vlm::VlmError as E;
    let message = e.to_string();
    match e {
        E::InvalidKey { .. } | E::MissingEndpoint { .. } => {
            McpToolError::invalid_request(message, None)
        }
        E::RateLimited { .. } | E::Provider { .. } | E::Network(_) => {
            McpToolError::internal_error(message, None)
        }
        E::Io(_) | E::FrameExtract(_) | E::Parse(_) => McpToolError::internal_error(message, None),
        // No argument fixes a budget; the host names the variant from the text.
        E::Admission(_) => McpToolError::invalid_request(message, None),
        E::EngineExit { .. } | E::Spawn { .. } | E::Timeout { .. } | E::EndpointTimeout { .. } => {
            McpToolError::internal_error(message, None)
        }
    }
}

#[cfg(feature = "speech")]
pub(super) async fn describe_clip(
    b: &Backend,
    args: DescribeClipArgs,
) -> Result<ToolResult, McpToolError> {
    let job_id = args.job_id.clone();
    let job = JobReporter::new(b.events.clone(), job_id.clone());
    run_compute_job(b, job_id.as_deref(), describe_clip_job(b, args, &job)).await
}

#[cfg(feature = "speech")]
async fn describe_clip_job(
    b: &Backend,
    args: DescribeClipArgs,
    job: &JobReporter,
) -> Result<ToolResult, McpToolError> {
    use crate::vlm;

    let target = resolve_video_target(
        args.media_id.as_deref(),
        args.layer_id.as_deref(),
        args.layer.as_ref(),
        args.media.as_ref(),
        "describe_clip",
        "",
    )?;
    let resolved = resolve_clip_video_source(&target, args.src_start_us, args.src_end_us)?;

    let (explicit, preferred) = engine_choice::<vlm::VlmBackend>(
        args.backend.map(VlmEngineArg::tag),
        args.preferred_backend.as_deref(),
    )?;

    let cfg = &args.vlm_config;
    let (used_backend, describer) = match explicit.or(preferred) {
        Some(be) => (
            be,
            vlm::resolve_scene_describer_exact(be, cfg)
                .map_err(|e| McpToolError::invalid_request(e.to_string(), None))?,
        ),
        // The shared message names the Settings remedy a person acts on; an agent
        // can look at the frames itself, so the tool names that path too: the
        // shot sheet first: named alone, the single-frame read sends agents
        // through a source one frame per call.
        None => vlm::resolve_scene_describer(preferred, cfg).ok_or_else(|| {
            McpToolError::invalid_request(
                format!(
                    "{}; or look at the frames yourself: `analyze_clips {{ clips: [{{ media_id }}], sheet: true }}` shows every shot of up to 12 sources on one image, `media://{{id}}/frame/{{src_us}}` (`read_project {{ view: \"media_frame\" }}`) one moment",
                    vlm::NO_DESCRIBER_CONFIGURED
                ),
                None,
            )
        })?,
    };
    let runner = vlm::runner::DescriptionRunner::new(
        &b.cache,
        used_backend,
        cfg.get(used_backend.as_str()),
        describer,
    );
    let result = runner
        .describe(
            vlm::runner::DescriptionRequest {
                source: resolved.source_path,
                source_hash: resolved.source_hash,
                window: [resolved.source_in_us, resolved.source_out_us],
                fps: args.fps.unwrap_or(vlm::DEFAULT_FPS),
                focus: vlm::Focus::parse(args.focus.map(|f| match f {
                    FocusArg::General => "general",
                    FocusArg::ShotType => "shot-type",
                })),
                language: vlm::Language::parse(args.language.as_deref()),
                purpose: args.purpose,
                refresh: args.refresh,
            },
            job,
        )
        .await
        .map_err(|e| match e {
            vlm::runner::DescriptionError::InvalidArgument(message) => {
                McpToolError::invalid_params(message, None)
            }
            vlm::runner::DescriptionError::Engine(e) => map_vlm_error(e),
            vlm::runner::DescriptionError::Operation(message) => {
                McpToolError::internal_error(message, None)
            }
        })?;
    ToolResult::json(&DescribeClipResult {
        media_id: resolved.media_id,
        mapping: resolved.mapping,
        description: result,
    })
}

/// TTS compute half of the `synthesize_speech` hybrid. Does NOT write to the
/// project actor — that is the TS host's job. Returns `(MediaItem, cached)`:
/// the item is the voiceover's copy in the project's `Media/Voiceover/`
/// (`place_voiceover`); `cached` says the request cache answered.
#[cfg(feature = "speech")]
pub(crate) async fn synthesize_speech_audio(
    b: &Backend,
    args: &SynthesizeSpeechArgs,
) -> Result<(crate::state::MediaItem, bool), McpToolError> {
    use crate::cache::cached_ok;
    use crate::io::probe;
    use crate::state::{new_id, DecodeRoute, MediaItem, MediaKind};

    if args.text.trim().is_empty() {
        return Err(McpToolError::invalid_params("text is empty", None));
    }
    let workspace = b.workspace.current().ok_or_else(|| {
        McpToolError::invalid_request(
            "no project is open: the voiceover is saved in the project's Media/Voiceover folder",
            None,
        )
    })?;

    let synthesizer = voiceover_synthesizer(
        args.voiceover_backend.as_deref(),
        args.voiceover_model.as_deref(),
        &args.speech_config,
    )?;
    let facts = synthesizer.facts();
    let request = speech::SynthesizeRequest {
        text: args.text.clone(),
        voice: args.voice.clone(),
    };
    // The path is chosen before the audio exists, so its extension is the
    // format the provider declares; an answer in another one is refused rather
    // than cached under the wrong name.
    let ext = facts.format.extension();
    let dest = b
        .cache
        .voiceover(&speech::synthesizer::cache_key(&facts, &request), ext);
    let cached = cached_ok(&dest);
    if !cached {
        let resp = synthesizer
            .synthesize(request)
            .await
            .map_err(map_speech_error)?;
        if resp.format != facts.format {
            return Err(McpToolError::internal_error(
                format!(
                    "{} answered {} audio, not the {ext} it declares",
                    facts.provider.as_str(),
                    resp.format.extension()
                ),
                None,
            ));
        }
        write_voiceover_atomic(&dest, &resp.audio)
            .await
            .map_err(|e| McpToolError::internal_error(format!("write voiceover: {e:#}"), None))?;
    }

    // Place the copy and probe it on a blocking thread. ffprobe is required
    // here — without duration we can't size the Audio layer correctly.
    let media_item = tokio::task::spawn_blocking(move || -> Result<MediaItem, String> {
        let placed = place_voiceover(&dest, &workspace, ext)?;
        let probe_path = placed.rel.to_native(&workspace);
        let metadata = probe::probe_metadata(&probe_path);
        if metadata.duration_us.is_none() {
            return Err(
                "ffprobe could not determine duration of synthesized audio — \
                 install ffprobe (ships with ffmpeg) and retry"
                    .to_string(),
            );
        }
        let stat = std::fs::metadata(&probe_path).map_err(|e| format!("stat voiceover: {e}"))?;
        Ok(MediaItem {
            id: new_id(),
            label: Some(format!("voiceover-{}", &placed.hash[..8])),
            path_abs: probe_path,
            path_rel: Some(placed.rel),
            kind: MediaKind::Audio,
            metadata,
            decode_route: DecodeRoute::Bypass,
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            file_hash_blake3: placed.hash,
            file_size: stat.len(),
            file_mtime: stat
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0),
            imported_at: Utc::now(),
        })
    })
    .await
    .map_err(|e| McpToolError::internal_error(format!("probe join: {e}"), None))?
    .map_err(|e| McpToolError::internal_error(e, None))?;

    Ok((media_item, cached))
}

/// A voiceover's copy inside the project folder.
#[cfg(feature = "speech")]
struct PlacedVoiceover {
    rel: crate::state::project_path::ProjectRelPath,
    /// blake3 of the bytes, the item's content hash.
    hash: String,
}

/// Copy the cached voiceover `cached` into
/// `<workspace>/Media/Voiceover/voiceover-<first 8 hex of its blake3>.<ext>`,
/// so the project folder holds every file it plays. A file already at that
/// name with the same bytes is reused; one with other bytes passes the name on
/// to the next `portable_file_name` suffix.
#[cfg(feature = "speech")]
fn place_voiceover(
    cached: &std::path::Path,
    workspace: &std::path::Path,
    ext: &str,
) -> Result<PlacedVoiceover, String> {
    use crate::state::project_path::{fold_case, portable_file_name, ProjectRelPath};

    let bytes = std::fs::read(cached).map_err(|e| format!("read voiceover: {e}"))?;
    let hash = blake3::hash(&bytes).to_hex().to_string();
    let folder = ProjectRelPath::of(["Media", "Voiceover"]).expect("portable segments");
    let dir = folder.to_native(workspace);
    std::fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    // Folded name → the name on disk, to read the file a folded name stands for.
    let listing: std::collections::HashMap<String, std::ffi::OsString> = std::fs::read_dir(&dir)
        .map_err(|e| format!("list {}: {e}", dir.display()))?
        .filter_map(|e| e.ok())
        .map(|e| (fold_case(&e.file_name().to_string_lossy()), e.file_name()))
        .collect();
    let same_bytes = |name: &std::ffi::OsString| {
        std::fs::read(dir.join(name)).is_ok_and(|on_disk| on_disk == bytes)
    };
    let name = portable_file_name(&format!("voiceover-{}.{ext}", &hash[..8]), &|folded| {
        listing.get(folded).is_some_and(|name| !same_bytes(name))
    });
    let rel = folder.join(&name).map_err(|e| e.to_string())?;
    let dest = rel.to_native(workspace);
    if !listing.contains_key(&fold_case(&name)) {
        // `std::fs::copy` never reflinks; a voiceover is small enough not to care.
        let tmp = crate::cache::temp_path(&dest);
        std::fs::copy(cached, &tmp).map_err(|e| format!("copy voiceover: {e}"))?;
        crate::cache::promote_temp(&dest).map_err(|e| format!("{e:#}"))?;
    }
    Ok(PlacedVoiceover { rel, hash })
}

/// `synthesize_speech` Rust handler is a stub — the tool routes through the
/// hybrid orchestrator (synthesize_speech_compute napi compute → TS-actor
/// add_media_item + add Audio layer write); the schema stays so `listTools`
/// advertises it, but the TS host intercepts the call before dispatch reaches
/// this handler. The compute half (`synthesize_speech_audio`) stays — the napi
/// `synthesize_speech_compute` calls it.
#[cfg(feature = "speech")]
pub(super) async fn synthesize_speech(
    _b: &Backend,
    _args: SynthesizeSpeechArgs,
) -> Result<ToolResult, McpToolError> {
    Err(McpToolError::internal_error(
        "synthesize_speech is handled by the host process (TS actor hybrid)".to_string(),
        None,
    ))
}

// ============================================================
// Clip-compute jobs: phases and cancellation through the real tool path, with
// shell scripts standing in for the engines.
// ============================================================

#[cfg(all(test, target_os = "linux", feature = "speech", feature = "mcp"))]
mod compute_job_tests {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    use serde_json::{json, Value};

    use crate::events::{VecEventSink, EVENT_COMPUTE_JOB_PHASE};
    use crate::napi_backend::Backend;
    use crate::state::{new_id, Layer, LayerParams, MediaItem, MediaKind};

    /// A job's phases, without `queued`: admission goes through the
    /// process-wide governor, so a test can queue behind whatever a parallel
    /// test holds. Queuing itself is pinned in `compute_jobs` and `resources`.
    fn phases(sink: &VecEventSink, job_id: &str) -> Vec<Value> {
        sink.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, p)| name == EVENT_COMPUTE_JOB_PHASE && p["job_id"] == job_id)
            .map(|(_, p)| p["phase"].clone())
            .filter(|phase| phase["kind"] != "queued")
            .collect()
    }

    /// An executable stand-in for an engine binary.
    fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    async fn ffmpeg(args: &[&str], out: &Path) {
        let status = crate::ffmpeg::command(crate::ffmpeg::Bound::Timeout(
            std::time::Duration::from_secs(60),
        ))
        .args(["-y", "-hide_banner", "-loglevel", "error"])
        .args(args)
        .arg(out)
        .output()
        .await
        .unwrap()
        .status;
        assert!(status.success(), "fixture ffmpeg failed: {status}");
    }

    fn media(path: PathBuf, kind: MediaKind) -> MediaItem {
        use crate::state::{AudioStreamMeta, DecodeRoute, MediaMetadata};
        MediaItem {
            id: new_id(),
            label: None,
            path_abs: path,
            path_rel: None,
            kind,
            metadata: MediaMetadata {
                duration_us: Some(2_000_000),
                audio: Some(AudioStreamMeta {
                    sample_rate: 44_100,
                    channels: 1,
                    codec: "pcm_s16le".into(),
                    start_pts_us: None,
                }),
                ..Default::default()
            },
            decode_route: DecodeRoute::Bypass,
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            // Unique per fixture, so no two tests share a cached slice.
            file_hash_blake3: new_id().to_string(),
            file_size: 0,
            file_mtime: 0,
            imported_at: chrono::Utc::now(),
        }
    }

    fn layer(params: LayerParams, t_end_us: i64) -> Layer {
        Layer {
            id: new_id(),
            label: None,
            t_start_us: 0,
            t_end_us,
            enabled: true,
            locked: false,
            metadata: Default::default(),
            params,
            effects: Vec::new(),
        }
    }

    /// A 1 s audio clip whose transcription engine is `whisper`, a script.
    struct Transcription {
        backend: Arc<Backend>,
        sink: Arc<VecEventSink>,
        dir: tempfile::TempDir,
        args: Value,
    }

    async fn transcription(whisper: &str) -> Option<Transcription> {
        if !crate::ffmpeg::ffmpeg_is_installed() {
            eprintln!("ffmpeg not installed — skipping");
            return None;
        }
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("src.wav");
        ffmpeg(
            &["-f", "lavfi", "-i", "sine=frequency=440:duration=1"],
            &source,
        )
        .await;
        let binary = script(dir.path(), "whisper-cli", whisper);
        let model = dir.path().join("model.bin");
        std::fs::write(&model, b"model").unwrap();
        let sink = Arc::new(VecEventSink::new());
        let backend = Backend::new_for_test_with_sink(sink.clone());
        let media = media(source, MediaKind::Audio);
        let layer = layer(
            LayerParams::Audio(crate::state::AudioParams {
                timing: Default::default(),
                media: media.id,
                src_in_us: 0,
                src_out_us: 1_000_000,
                gain_db: Default::default(),
                pan: Default::default(),
                fade_in_us: 0,
                fade_out_us: 0,
                mute: false,
                role: Default::default(),
            }),
            1_000_000,
        );
        // The engine rides in with the call, as the host injects it.
        let args = json!({
            "layer_id": layer.id.to_string(), "backend": "whisper_cpp",
            "word_timestamps": false, "layer": layer, "media": media,
            "speech_config": { "whisper_cpp": {
                "kind": "local", "binary": binary, "model": model,
            } },
        });
        Some(Transcription {
            backend: Arc::new(backend),
            sink,
            dir,
            args,
        })
    }

    async fn call(b: &Backend, tool: &str, args: &Value) -> Value {
        serde_json::from_str(
            &b.mcp_call_tool(tool.into(), args.to_string())
                .await
                .unwrap(),
        )
        .unwrap()
    }

    fn with_job(args: &Value, job_id: &str) -> Value {
        let mut args = args.clone();
        args["job_id"] = json!(job_id);
        args
    }

    const WHISPER: &str = r#"echo "whisper_model_load: loading model" >&2
echo "main: processing 'audio.wav' (16000 samples, 1.0 sec), 1 threads" >&2
echo "whisper_print_progress_callback: progress =  50%" >&2
printf '1\n00:00:00,000 --> 00:00:00,500\nhello\n\n' > out.srt"#;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn transcribe_reports_each_phase_in_order_and_a_cache_hit_skips_extraction() {
        let Some(t) = transcription(WHISPER).await else {
            return;
        };
        let b = &t.backend;
        let reply = call(b, "transcribe_clip", &with_job(&t.args, "first")).await;
        assert_eq!(reply["ok"], true, "{reply}");
        let model = [
            json!({ "kind": "loading_model" }),
            json!({ "kind": "inferring" }),
            json!({ "kind": "inferring", "done": 50, "total": 100 }),
        ];
        let mut first = vec![
            json!({ "kind": "extracting", "done": 0, "total": 1 }),
            json!({ "kind": "extracting", "done": 1, "total": 1 }),
        ];
        first.extend(model.clone());
        assert_eq!(phases(&t.sink, "first"), first);

        // The slice is cached now: extraction is done before it starts.
        let reply = call(b, "transcribe_clip", &with_job(&t.args, "second")).await;
        assert_eq!(reply["ok"], true, "{reply}");
        let mut second = vec![json!({ "kind": "extracting", "done": 1, "total": 1 })];
        second.extend(model);
        assert_eq!(phases(&t.sink, "second"), second);

        // Without a job id: same answer, no events, nothing registered.
        let before = t.sink.names().len();
        let reply = call(b, "transcribe_clip", &t.args).await;
        assert_eq!(reply["ok"], true, "{reply}");
        let text = reply["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("hello"), "{text}");
        let after = t.sink.events.lock().unwrap()[before..]
            .iter()
            .filter(|(name, _)| name == EVENT_COMPUTE_JOB_PHASE)
            .count();
        assert_eq!(after, 0);
        assert_eq!(b.compute_jobs.live_count(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn transcribe_normalizing_is_reported_only_when_it_runs() {
        let Some(t) = transcription(WHISPER).await else {
            return;
        };
        let mut args = with_job(&t.args, "loud");
        args["normalize_audio"] = json!(true);
        let reply = call(&t.backend, "transcribe_clip", &args).await;
        assert_eq!(reply["ok"], true, "{reply}");
        let kinds: Vec<_> = phases(&t.sink, "loud")
            .into_iter()
            .map(|p| p["kind"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(
            kinds,
            [
                "extracting",
                "extracting",
                "normalizing",
                "loading_model",
                "inferring",
                "inferring"
            ]
        );
    }

    fn alive(pid: i32) -> bool {
        // A reaped child has no /proc entry; a killed, unreaped one is a zombie.
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .map(|stat| {
                let state = stat.rsplit(')').next().unwrap_or("").trim_start();
                !state.starts_with('Z')
            })
            .unwrap_or(false)
    }

    async fn eventually(mut ready: impl FnMut() -> bool) -> bool {
        for _ in 0..500 {
            if ready() {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        false
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancelling_a_running_transcription_kills_the_engine_and_answers_cancelled() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let whisper = format!(
            "echo $$ > '{}'\necho \"main: processing 'audio.wav'\" >&2\nexec sleep 30",
            pid_file.display()
        );
        let Some(t) = transcription(&whisper).await else {
            return;
        };
        assert!(!t.backend.cancel_compute_job("never-started".into()));
        let call = tokio::spawn({
            let (b, args) = (t.backend.clone(), with_job(&t.args, "slow"));
            async move { call(&b, "transcribe_clip", &args).await }
        });
        assert!(
            eventually(|| phases(&t.sink, "slow").contains(&json!({ "kind": "inferring" }))).await,
            "the engine never started: {:?}",
            phases(&t.sink, "slow")
        );
        let pid: i32 = std::fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(alive(pid));
        assert!(t.backend.cancel_compute_job("slow".into()));
        let reply = call.await.unwrap();
        assert_eq!(
            reply,
            json!({ "ok": false, "error": { "code": "cancelled", "message": "Cancelled" } })
        );
        assert_eq!(t.backend.compute_jobs.live_count(), 0);
        assert!(!t.backend.cancel_compute_job("slow".into()));
        assert!(
            eventually(|| !alive(pid)).await,
            "engine {pid} outlived its job"
        );
        drop(t.dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn describe_counts_sampled_frames_then_reports_the_model() {
        if !crate::ffmpeg::ffmpeg_is_installed() {
            eprintln!("ffmpeg not installed — skipping");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("src.mp4");
        ffmpeg(
            &[
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=64x64:rate=10:duration=2",
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                "mpeg4",
            ],
            &source,
        )
        .await;
        let binary = script(
            dir.path(),
            "llama-mtmd-cli",
            r#"echo "load_tensors: loading model" >&2
echo "encoding image slice..." >&2
echo '[{"t_start": 0.5, "t_end": 1.5, "text": "a test pattern", "tags": ["pattern"]}]'"#,
        );
        let (model, mmproj) = (dir.path().join("m.gguf"), dir.path().join("mm.gguf"));
        std::fs::write(&model, b"m").unwrap();
        std::fs::write(&mmproj, b"mm").unwrap();
        // A description run claims its workspace whatever the model's size,
        // and that alone is the whole allowance a bare test process starts
        // with. The other limits stay at their defaults for parallel tests.
        crate::resources::resources_configure(
            json!({
                "cpu_threads": 2, "task_threads": 1, "background_jobs": 1,
                "work_mib": 4096, "disk_cache_mib": 4096, "background_playback": false,
            })
            .to_string(),
        )
        .unwrap();
        let media = media(source, MediaKind::Video);
        let layer = layer(
            LayerParams::VideoClip(crate::state::VideoClipParams {
                timing: Default::default(),
                media: media.id,
                src_in_us: 0,
                src_out_us: 2_000_000,
                transform: Default::default(),
                opacity: Default::default(),
                crop: None,
                flip_h: false,
                flip_v: false,
                blend_mode: Default::default(),
                fade_in_us: 0,
                fade_out_us: 0,
            }),
            2_000_000,
        );
        let sink = Arc::new(VecEventSink::new());
        let b = Backend::new_for_test_with_sink(sink.clone());
        let args = json!({
            "layer_id": layer.id.to_string(), "backend": "qwen3_vl", "fps": 1.0,
            "layer": layer, "media": media, "job_id": "look",
            "vlm_config": { "qwen3_vl": {
                "kind": "local", "binary": binary, "model": model, "mmproj": mmproj,
            } },
        });
        let reply = call(&b, "describe_clip", &args).await;
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(
            phases(&sink, "look"),
            [
                json!({ "kind": "extracting", "done": 0, "total": 2 }),
                json!({ "kind": "extracting", "done": 1, "total": 2 }),
                json!({ "kind": "extracting", "done": 2, "total": 2 }),
                json!({ "kind": "loading_model" }),
                // One chunk: the engine's own report, counted.
                json!({ "kind": "inferring", "done": 0, "total": 1 }),
            ]
        );
        assert_eq!(b.compute_jobs.live_count(), 0);
    }

    /// A 64 s VideoClip over a 64 s source, described through a scripted
    /// OpenAI-compatible endpoint that answers `replies` in order.
    struct Endpoint {
        backend: Backend,
        sink: Arc<VecEventSink>,
        server: crate::inference::http::test_server::TestServer,
        args: Value,
        _dir: tempfile::TempDir,
    }

    /// A chat-completions answer whose one segment spans the chunk's 0.5–15.5 s.
    fn answer(text: &str) -> crate::inference::http::test_server::Reply {
        let content = json!([{ "t_start": 0.5, "t_end": 15.5, "text": text, "tags": [] }]);
        let body = json!({ "choices": [{ "message": { "content": content.to_string() } }] });
        Some((200, "Content-Type: application/json\r\n", body.to_string()))
    }

    async fn endpoint(
        replies: Vec<crate::inference::http::test_server::Reply>,
        source_us: i64,
        concurrency: u32,
    ) -> Option<Endpoint> {
        if !crate::ffmpeg::ffmpeg_is_installed() {
            eprintln!("ffmpeg not installed — skipping");
            return None;
        }
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("src.mp4");
        ffmpeg(
            &[
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=64x64:rate=2:duration=64",
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                "mpeg4",
            ],
            &source,
        )
        .await;
        let server = crate::inference::http::test_server::serve(replies).await;
        let mut media = media(source, MediaKind::Video);
        media.metadata.duration_us = Some(source_us);
        let layer = layer(
            LayerParams::VideoClip(crate::state::VideoClipParams {
                timing: Default::default(),
                media: media.id,
                src_in_us: 0,
                src_out_us: source_us,
                transform: Default::default(),
                opacity: Default::default(),
                crop: None,
                flip_h: false,
                flip_v: false,
                blend_mode: Default::default(),
                fade_in_us: 0,
                fade_out_us: 0,
            }),
            source_us,
        );
        let sink = Arc::new(VecEventSink::new());
        let backend = Backend::new_for_test_with_sink(sink.clone());
        let args = json!({
            "layer_id": layer.id.to_string(), "backend": "byo_endpoint", "fps": 1.0,
            "layer": layer, "media": media,
            "vlm_config": { "byo_endpoint": {
                "kind": "endpoint", "url": server.url, "model": "m",
                "frames_per_request": 16, "concurrency": concurrency,
            } },
        });
        Some(Endpoint {
            backend,
            sink,
            server,
            args,
            _dir: dir,
        })
    }

    fn segments(reply: &Value) -> Vec<(i64, i64, String)> {
        let text = reply["result"]["content"][0]["text"].as_str().unwrap();
        let body: Value = serde_json::from_str(text).unwrap();
        body["segments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| {
                (
                    s["src_start_us"].as_i64().unwrap(),
                    s["src_end_us"].as_i64().unwrap(),
                    s["text"].as_str().unwrap().to_string(),
                )
            })
            .collect()
    }

    fn images_per_request(server: &crate::inference::http::test_server::TestServer) -> Vec<usize> {
        server
            .requests()
            .iter()
            .map(|r| r.matches("\"image_url\"").count() / 2)
            .collect()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn describe_tool_adapts_a_runner_result_and_reports_progress() {
        let Some(t) = endpoint(vec![answer("scene")], 16_000_000, 1).await else {
            return;
        };
        let reply = call(&t.backend, "describe_clip", &with_job(&t.args, "describe")).await;
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(t.server.hits(), 1);
        assert_eq!(images_per_request(&t.server), [16]);
        assert_eq!(segments(&reply), [(0, 16_000_000, "scene".into())]);
        let body: Value =
            serde_json::from_str(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(body["media_id"], t.args["media"]["id"]);
        assert_eq!(body["mapping"]["layer_id"], t.args["layer_id"]);
        assert_eq!(body["mapping"]["rate"], json!({ "num": 1, "den": 1 }));
        assert!(!phases(&t.sink, "describe").is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn describe_refuses_a_window_over_the_frame_cap_before_any_work() {
        use crate::vlm::frame_extract::MAX_FRAMES_PER_CALL;
        // At 1 fps a second is a frame: 400 s past the cap is 400 frames over it.
        let frames = MAX_FRAMES_PER_CALL + 400;
        let Some(t) = endpoint(vec![answer("never")], frames as i64 * 1_000_000, 1).await else {
            return;
        };
        let reply = call(&t.backend, "describe_clip", &t.args).await;
        assert_eq!(reply["ok"], false, "{reply}");
        let message = reply.to_string();
        assert!(message.contains(&format!("{frames} frames")), "{message}");
        assert!(
            message.contains(&format!("at most {MAX_FRAMES_PER_CALL} s")),
            "{message}"
        );
        assert_eq!(t.server.hits(), 0);
    }
}

#[cfg(all(test, feature = "speech"))]
mod voiceover_placement_tests {
    use super::*;
    use crate::mcp::wire::McpErrorCode;
    use crate::state::project_path::ProjectRelPath;
    use tempfile::TempDir;

    fn cached(dir: &std::path::Path, name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn a_voiceover_lands_in_media_voiceover_named_by_its_bytes() {
        let ws = TempDir::new().unwrap();
        let cache = TempDir::new().unwrap();
        let source = cached(cache.path(), "request-key.mp3", b"spoken words");

        let placed = place_voiceover(&source, ws.path(), "mp3").unwrap();

        let written = std::fs::read(placed.rel.to_native(ws.path())).unwrap();
        assert_eq!(written, b"spoken words");
        assert_eq!(placed.hash, blake3::hash(&written).to_hex().to_string());
        let folder: ProjectRelPath = "Media/Voiceover".parse().unwrap();
        assert_eq!(
            placed.rel,
            folder
                .join(&format!("voiceover-{}.mp3", &placed.hash[..8]))
                .unwrap()
        );
    }

    #[test]
    fn the_same_bytes_reuse_their_file_and_other_bytes_take_the_next_name() {
        let ws = TempDir::new().unwrap();
        let cache = TempDir::new().unwrap();
        let source = cached(cache.path(), "a.mp3", b"spoken words");
        let first = place_voiceover(&source, ws.path(), "mp3").unwrap();
        assert_eq!(
            place_voiceover(&source, ws.path(), "mp3").unwrap().rel,
            first.rel
        );

        // Another file already holds the name this voiceover would take.
        let other = cached(cache.path(), "b.mp3", b"other words");
        let other_hash = blake3::hash(b"other words").to_hex().to_string();
        let squatter = ProjectRelPath::of([
            "Media",
            "Voiceover",
            &format!("voiceover-{}.mp3", &other_hash[..8]),
        ])
        .unwrap();
        std::fs::write(squatter.to_native(ws.path()), b"not these bytes").unwrap();

        let placed = place_voiceover(&other, ws.path(), "mp3").unwrap();
        assert_eq!(
            placed.rel.file_name(),
            format!("voiceover-{}-2.mp3", &other_hash[..8])
        );
        assert_eq!(
            std::fs::read(placed.rel.to_native(ws.path())).unwrap(),
            b"other words"
        );
        assert_eq!(
            std::fs::read(squatter.to_native(ws.path())).unwrap(),
            b"not these bytes"
        );
    }

    /// Nothing selected: both voiceover tools refuse naming the setting, even
    /// with a key saved (it could be the transcription one).
    #[tokio::test]
    async fn voiceover_tools_refuse_without_a_selected_provider() {
        let args: ListVoicesArgs = serde_json::from_value(serde_json::json!({
            "speech_config": { "openai": { "kind": "api_key", "key": "sk-x" } }
        }))
        .unwrap();
        let err = list_voices_of(&args).await.err().expect("refused");
        assert!(matches!(err.code, McpErrorCode::InvalidRequest), "{err:?}");
        assert_eq!(err.message, speech::NO_VOICEOVER_SELECTED);
        let unknown: ListVoicesArgs =
            serde_json::from_value(serde_json::json!({ "voiceover_backend": "nope" })).unwrap();
        let err = list_voices_of(&unknown).await.err().expect("refused");
        assert!(
            err.message.contains("Settings → Voiceover"),
            "{}",
            err.message
        );

        // Synthesis with a project open, so the selection is what it lacks.
        let ws = TempDir::new().unwrap();
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.workspace.set(ws.path().to_path_buf());
        let args: SynthesizeSpeechArgs = serde_json::from_value(serde_json::json!({
            "text": "hello", "voice": "alloy",
            "speech_config": { "openai": { "kind": "api_key", "key": "sk-x" } }
        }))
        .unwrap();
        let err = synthesize_speech_audio(&b, &args).await.unwrap_err();
        assert!(matches!(err.code, McpErrorCode::InvalidRequest), "{err:?}");
        assert_eq!(err.message, speech::NO_VOICEOVER_SELECTED);
    }

    /// ElevenLabs runs the model the host injects, so one it does not list
    /// (or none) is refused before any request, naming the setting.
    #[tokio::test]
    async fn an_elevenlabs_selection_needs_a_model_it_lists() {
        for model in [serde_json::Value::Null, serde_json::json!("eleven_unknown")] {
            let args: ListVoicesArgs = serde_json::from_value(serde_json::json!({
                "speech_config": { "elevenlabs": { "kind": "api_key", "key": "xi-x" } },
                "voiceover_backend": "elevenlabs",
                "voiceover_model": model,
            }))
            .unwrap();
            let err = list_voices_of(&args).await.err().expect("refused");
            assert!(matches!(err.code, McpErrorCode::InvalidRequest), "{err:?}");
            assert!(
                err.message.contains("Settings → Voiceover"),
                "{}",
                err.message
            );
        }
    }

    /// The facts and voices the dialog and agents read, in their JSON shape.
    #[tokio::test]
    async fn list_voices_reports_the_selected_providers_facts_and_voices() {
        let args: ListVoicesArgs = serde_json::from_value(serde_json::json!({
            "speech_config": { "openai": { "kind": "api_key", "key": "sk-x" } },
            "voiceover_backend": "openai",
        }))
        .unwrap();
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        let result = list_voices(&b, args).await.unwrap();
        let crate::mcp::ContentBlock::Text { text } = &result.content[0] else {
            panic!("expected text content");
        };
        let body: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(body["provider"], "openai");
        assert_eq!(body["model"], "tts-1");
        assert_eq!(body["max_chars"], 4096);
        assert_eq!(body["format"], "mp3");
        let mut keys: Vec<&str> = body
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["format", "max_chars", "model", "provider", "voices"]);
        assert_eq!(body["voices"][0]["id"], "alloy");
        assert_eq!(body["voices"][0]["name"], "Alloy");
        assert_eq!(body["voices"].as_array().map(Vec::len), Some(6));
        assert!(!text.contains("sk-x"), "the key never comes back");
    }

    #[tokio::test]
    async fn synthesis_without_an_open_project_is_refused() {
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        let args: SynthesizeSpeechArgs =
            serde_json::from_value(serde_json::json!({ "text": "hello", "voice": "alloy" }))
                .unwrap();
        let err = synthesize_speech_audio(&b, &args).await.unwrap_err();
        assert!(matches!(err.code, McpErrorCode::InvalidRequest), "{err:?}");
        assert!(
            err.message.starts_with("no project is open"),
            "{}",
            err.message
        );
    }
}
