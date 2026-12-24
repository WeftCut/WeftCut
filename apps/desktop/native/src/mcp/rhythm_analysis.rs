//! `analyze_rhythm`: tempo, beats, bars and seamless joins of a media item's
//! original audio, read from its 48 kHz conform. Read-only; the DSP lives in
//! `audio::rhythm`, the method in ADR 0203.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::tools::parse_uuid;
use super::wire::{McpToolError, ToolResult};
use crate::audio::conform_reader::ConformReader;
use crate::audio::rhythm::{self, Extractor, Options, Rhythm, RhythmKind, FPS, HOP, SAMPLE_RATE};
use crate::napi_backend::Backend;
use crate::state::{MediaItem, MediaKind};

/// 20 minutes per call: a 3–10 minute track, or a long movement, in one
/// call, at a few seconds of compute on one core. The tool streams the
/// conform, so memory does not grow with the range.
const MAX_RANGE_US: i64 = 1_200_000_000;
/// The tempogram needs a few beats of a slow pulse.
const MIN_RANGE_US: i64 = 4_000_000;
const DEFAULT_JOINS: usize = 20;
const MAX_JOINS: usize = 100;
const BPM_RANGE: (f64, f64) = (30.0, 400.0);
const BEATS_PER_BAR_RANGE: (u32, u32) = (2, 32);
/// A downbeat confidence under this is reported as ambiguous.
const AMBIGUOUS_DOWNBEAT: f64 = 0.3;

#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct AnalyzeRhythmArgs {
    /// Imported Audio or Video media id.
    media_id: String,
    /// Source start, inclusive. Default 0.
    src_start_us: Option<i64>,
    /// Source end, exclusive. Default media end.
    src_end_us: Option<i64>,
    /// Returned beats per bar, 2..32. Default: estimated, may pick two bars
    /// (8 for 4/4); pass it if known.
    beats_per_bar: Option<u32>,
    /// 30..400 BPM: track the metrical level nearest it.
    tempo_hint_bpm: Option<f64>,
    /// Most joins returned, 0..100 (default 20).
    max_joins: Option<usize>,
    #[serde(default)]
    #[schemars(skip)]
    media: Option<MediaItem>,
}

#[derive(Debug, Serialize)]
struct LevelOut {
    per_beat: f64,
    bpm: f64,
    period_us: i64,
    salience: f64,
}

#[derive(Debug, Serialize)]
struct TempoOut {
    bpm: f64,
    period_us: i64,
    clarity: f64,
    stability: f64,
    levels: Vec<LevelOut>,
}

#[derive(Debug, Serialize)]
struct MeterCandidate {
    beats_per_bar: usize,
    score: f64,
}

#[derive(Debug, Serialize)]
struct MeterOut {
    beats_per_bar: usize,
    given: bool,
    downbeat_confidence: f64,
    candidates: Vec<MeterCandidate>,
}

#[derive(Debug, Serialize)]
struct BarOut {
    index: usize,
    src_us: i64,
    confidence: f64,
    rms_dbfs: f64,
}

#[derive(Debug, Serialize)]
struct JoinOut {
    from_bar: usize,
    to_bar: usize,
    src_out_us: i64,
    src_in_us: i64,
    jump_bars: i64,
    similarity: f64,
    level_diff_db: f64,
    score: f64,
}

#[derive(Debug, Serialize)]
struct RhythmAnalysis {
    media_id: String,
    audio_basis: &'static str,
    src_start_us: i64,
    src_end_us: i64,
    rhythm: RhythmKind,
    confidence: f64,
    notes: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tempo: Option<TempoOut>,
    beat_agreement: f64,
    src_beats_us: Vec<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    meter: Option<MeterOut>,
    bars: Vec<BarOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    src_bars_end_us: Option<i64>,
    joins: Vec<JoinOut>,
    join_count: usize,
}

fn invalid(message: impl Into<String>) -> McpToolError {
    McpToolError::invalid_params(message, None)
}

fn round3(x: f64) -> f64 {
    (x * 1000.0).round() / 1000.0
}

struct Request {
    start: i64,
    end: i64,
    options: Options,
}

fn request(args: &AnalyzeRhythmArgs, duration: i64) -> Result<Request, McpToolError> {
    let start = args.src_start_us.unwrap_or(0);
    let end = args.src_end_us.unwrap_or(duration);
    if start < 0 || end <= start || end > duration {
        return Err(invalid(format!(
            "range [{start}, {end}) must lie inside [0, {duration}) with src_start_us < src_end_us"
        )));
    }
    if end - start > MAX_RANGE_US {
        return Err(invalid(format!(
            "analyze_rhythm accepts at most {MAX_RANGE_US} us (20 min) per call; this range is {} us — pass src_start_us/src_end_us for a section",
            end - start
        )));
    }
    if end - start < MIN_RANGE_US {
        return Err(invalid(format!(
            "analyze_rhythm needs at least {MIN_RANGE_US} us (4 s) of audio to find a tempo"
        )));
    }
    if let Some(g) = args.beats_per_bar {
        if !(BEATS_PER_BAR_RANGE.0..=BEATS_PER_BAR_RANGE.1).contains(&g) {
            return Err(invalid("beats_per_bar must be in 2..32"));
        }
    }
    if let Some(bpm) = args.tempo_hint_bpm {
        if !bpm.is_finite() || !(BPM_RANGE.0..=BPM_RANGE.1).contains(&bpm) {
            return Err(invalid("tempo_hint_bpm must be in 30..400"));
        }
    }
    let max_joins = args.max_joins.unwrap_or(DEFAULT_JOINS);
    if max_joins > MAX_JOINS {
        return Err(invalid("max_joins must be in 0..100"));
    }
    Ok(Request {
        start,
        end,
        options: Options {
            beats_per_bar: args.beats_per_bar.map(|g| g as usize),
            tempo_hint_bpm: args.tempo_hint_bpm,
            max_joins,
        },
    })
}

pub(super) async fn analyze_rhythm(
    b: &Backend,
    args: AnalyzeRhythmArgs,
) -> Result<ToolResult, McpToolError> {
    let id = parse_uuid(&args.media_id, "media_id")?;
    let media = args
        .media
        .as_ref()
        .filter(|m| m.id == id)
        .ok_or_else(|| invalid(format!("media {id} not found")))?;
    if !matches!(media.kind, MediaKind::Audio | MediaKind::Video) || media.metadata.audio.is_none()
    {
        return Err(invalid(format!("media {id} has no audio stream")));
    }
    let duration = media
        .metadata
        .duration_us
        .filter(|d| *d > 0)
        .ok_or_else(|| {
            McpToolError::invalid_request(
                "media duration is not available; wait for media probing",
                None,
            )
        })?;
    let req = request(&args, duration)?;
    let path = media
        .conform_path
        .clone()
        .filter(|p| crate::cache::cached_ok(p))
        .unwrap_or_else(|| b.cache.audio_conform(&media.file_hash_blake3));
    if !crate::cache::cached_ok(&path) {
        let (message, data) = super::wire::derivative_not_ready(&id.to_string(), "conform", "");
        return Err(McpToolError::invalid_request(message, Some(data)));
    }
    crate::cache::touch_if_stale(&path);
    let media_id = args.media_id.clone();
    let report = tokio::task::spawn_blocking(move || -> anyhow::Result<RhythmAnalysis> {
        let mut reader = ConformReader::open(&path)?;
        let total = reader.header.frame_count as i64;
        let channels = reader.header.channels as usize;
        // Source µs ↔ 48 kHz frames: 1 frame = 125/6 µs, exact in integers.
        let first = req.start * 6 / 125;
        let last = ((req.end * 6 + 124) / 125).min(total);
        anyhow::ensure!(
            last > first,
            "the conform does not cover the requested range"
        );
        let mut extractor = Extractor::new();
        let mut at = first;
        while at < last {
            let n = (last - at).min(SAMPLE_RATE as i64) as usize;
            let interleaved = reader.read_frames(at, n)?;
            let mono: Vec<f32> = interleaved
                .chunks_exact(channels)
                .map(|c| c.iter().sum::<f32>() / channels as f32)
                .collect();
            extractor.push(&mono);
            at += n as i64;
        }
        let rhythm = rhythm::analyze(&extractor.finish(), &req.options);
        Ok(report(media_id, &req, first, &rhythm))
    })
    .await
    .map_err(|e| McpToolError::internal_error(format!("rhythm analysis task: {e}"), None))?
    .map_err(|e| McpToolError::internal_error(format!("rhythm analysis: {e:#}"), None))?;
    ToolResult::json(&report)
}

fn report(media_id: String, req: &Request, first_frame: i64, r: &Rhythm) -> RhythmAnalysis {
    let src = |frame: usize| ((first_frame + (frame * HOP) as i64) * 125 + 3) / 6;
    let period_us = |frames: f64| (frames * 1e6 / FPS).round() as i64;
    let bpm = |frames: f64| round3(60.0 * FPS / frames);
    let mut notes = Vec::new();
    match r.kind {
        RhythmKind::Silent => notes.push("The range is silent: nothing to track."),
        RhythmKind::Free => notes.push(
            "No reliable pulse (free time, heavy rubato, speech or noise): the beats are guesses and no bars or joins are given; ask the user, or cut on analyze_audio onsets.",
        ),
        RhythmKind::Drifting => notes.push(
            "The tempo moves (rubato, ritardando or a tempo change): the grid follows it, but listen at low-confidence bars.",
        ),
        RhythmKind::Steady => {}
    }
    match &r.meter {
        Some(m) if req.options.beats_per_bar.is_none() && m.confidence < AMBIGUOUS_DOWNBEAT => {
            notes.push("The downbeat is ambiguous: confirm bar 1 by ear, or pass beats_per_bar.")
        }
        None if matches!(r.kind, RhythmKind::Steady | RhythmKind::Drifting) => {
            notes.push("Too few beats to group into bars.")
        }
        _ => {}
    }
    RhythmAnalysis {
        media_id,
        audio_basis: "original_before_mix_and_effects",
        src_start_us: req.start,
        src_end_us: req.end,
        rhythm: r.kind,
        confidence: round3(r.confidence),
        notes,
        tempo: r.tempo.as_ref().map(|t| TempoOut {
            bpm: bpm(t.period_frames),
            period_us: period_us(t.period_frames),
            clarity: round3(t.clarity),
            stability: round3(t.stability),
            levels: t
                .levels
                .iter()
                .map(|l| LevelOut {
                    per_beat: round3(l.per_beat),
                    bpm: bpm(l.period_frames),
                    period_us: period_us(l.period_frames),
                    salience: round3(l.salience),
                })
                .collect(),
        }),
        beat_agreement: round3(r.agreement),
        src_beats_us: r.beats.iter().map(|&b| src(b).min(req.end - 1)).collect(),
        meter: r.meter.as_ref().map(|m| MeterOut {
            beats_per_bar: m.beats_per_bar,
            given: req.options.beats_per_bar.is_some(),
            downbeat_confidence: round3(m.confidence),
            candidates: m
                .candidates
                .iter()
                .map(|(g, s)| MeterCandidate {
                    beats_per_bar: *g,
                    score: round3(*s),
                })
                .collect(),
        }),
        bars: r
            .bars
            .iter()
            .enumerate()
            .map(|(i, bar)| BarOut {
                index: i + 1,
                src_us: src(bar.start).min(req.end - 1),
                confidence: round3(bar.confidence),
                rms_dbfs: round3(bar.rms_db),
            })
            .collect(),
        src_bars_end_us: r.bars.last().map(|bar| src(bar.end).min(req.end)),
        joins: r
            .joins
            .iter()
            .map(|j| JoinOut {
                from_bar: j.from + 1,
                to_bar: j.to + 1,
                src_out_us: r
                    .bars
                    .get(j.from + 1)
                    .map_or(src(r.bars[j.from].end), |b| src(b.start))
                    .min(req.end),
                src_in_us: src(r.bars[j.to].start),
                jump_bars: j.to as i64 - j.from as i64 - 1,
                similarity: round3(j.similarity),
                level_diff_db: round3(j.level_diff_db),
                score: round3(j.score),
            })
            .collect(),
        join_count: r.join_count,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::conform_reader::write_vconf;
    use crate::state::{AudioStreamMeta, DecodeRoute, MediaMetadata};

    fn args(media_id: String) -> AnalyzeRhythmArgs {
        AnalyzeRhythmArgs {
            media_id,
            src_start_us: None,
            src_end_us: None,
            beats_per_bar: None,
            tempo_hint_bpm: None,
            max_joins: None,
            media: None,
        }
    }

    #[test]
    fn validates_the_range_and_the_knobs() {
        let d = 1_800_000_000;
        let mut a = args(String::new());
        assert!(
            request(&a, d).is_err(),
            "a 30 min default range is over the limit"
        );
        assert_eq!(request(&a, 600_000_000).unwrap().end, 600_000_000);
        a.src_start_us = Some(100_000_000);
        a.src_end_us = Some(100_000_000 + MAX_RANGE_US);
        assert!(request(&a, d).is_ok());
        a.src_end_us = Some(100_000_001 + MAX_RANGE_US);
        assert!(request(&a, d).is_err());
        a.src_end_us = Some(100_000_000 + MIN_RANGE_US - 1);
        assert!(request(&a, d).is_err());
        a.src_end_us = Some(160_000_000);
        a.beats_per_bar = Some(1);
        assert!(request(&a, d).is_err());
        a.beats_per_bar = Some(BEATS_PER_BAR_RANGE.1);
        assert!(request(&a, d).is_ok());
        a.tempo_hint_bpm = Some(f64::NAN);
        assert!(request(&a, d).is_err());
        a.tempo_hint_bpm = Some(BPM_RANGE.1 + 1.0);
        assert!(request(&a, d).is_err());
        a.tempo_hint_bpm = None;
        a.max_joins = Some(MAX_JOINS + 1);
        assert!(request(&a, d).is_err());
        a.src_start_us = Some(-1);
        a.max_joins = None;
        assert!(request(&a, d).is_err());
    }

    #[tokio::test]
    async fn reads_the_conform_in_source_time_and_refuses_what_it_cannot_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("fixture.conform");
        // 12 s stereo clicks at 120 BPM from 0.5 s, downbeat accented.
        let mut mono = vec![0.0_f32; SAMPLE_RATE * 12];
        for k in 0..23 {
            let at = (0.5 + k as f64 * 0.5) * SAMPLE_RATE as f64;
            let amp = if k % 4 == 0 { 0.6 } else { 0.3 };
            let hz = if k % 4 == 0 { 1568.0 } else { 1046.5 };
            for i in 0..2400 {
                let t = i as f64 / SAMPLE_RATE as f64;
                mono[at as usize + i] +=
                    (amp * (-t / 0.02).exp() * (2.0 * std::f64::consts::PI * hz * t).sin()) as f32;
            }
        }
        let stereo: Vec<f32> = mono.iter().flat_map(|s| [*s, *s]).collect();
        write_vconf(&path, 2, &stereo);
        let id = uuid::Uuid::new_v4();
        let media = MediaItem {
            id,
            label: None,
            path_abs: dir.path().join("source.wav"),
            path_rel: None,
            kind: MediaKind::Audio,
            metadata: MediaMetadata {
                duration_us: Some(12_000_000),
                audio: Some(AudioStreamMeta {
                    sample_rate: 48_000,
                    channels: 2,
                    codec: "pcm_f32le".into(),
                    start_pts_us: None,
                }),
                ..Default::default()
            },
            decode_route: DecodeRoute::Bypass,
            waveform_path: None,
            conform_path: Some(path.clone()),
            thumbnails_dir: None,
            file_hash_blake3: "rhythm-analysis-fixture".into(),
            file_size: 0,
            file_mtime: 0,
            imported_at: chrono::Utc::now(),
        };
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        assert!(analyze_rhythm(&b, args(id.to_string()))
            .await
            .unwrap_err()
            .message
            .contains("not found"));

        let mut a = args(id.to_string());
        a.media = Some(media.clone());
        a.src_start_us = Some(250_000);
        let value = serde_json::to_value(analyze_rhythm(&b, a).await.unwrap()).unwrap();
        let report: serde_json::Value =
            serde_json::from_str(value["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(report["src_start_us"], 250_000);
        let beats: Vec<i64> = report["src_beats_us"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect();
        assert!(!beats.is_empty());
        // Source time, not range-relative: every beat sits on the 0.5 s grid.
        for t in &beats {
            let off = (t - 500_000).rem_euclid(500_000);
            assert!(off.min(500_000 - off) <= 70_000, "beat at {t}");
        }
        assert!(!serde_json::to_string(&report).unwrap().contains("null"));

        let mut no_audio = media.clone();
        no_audio.metadata.audio = None;
        let mut a = args(id.to_string());
        a.media = Some(no_audio);
        assert!(analyze_rhythm(&b, a)
            .await
            .unwrap_err()
            .message
            .contains("no audio"));

        std::fs::remove_file(&path).unwrap();
        let mut a = args(id.to_string());
        a.media = Some(media);
        let err = analyze_rhythm(&b, a).await.unwrap_err();
        assert!(
            err.message.contains("conform not generated"),
            "{}",
            err.message
        );
    }
}
