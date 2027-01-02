//! Native-IPC video sink for the export pipeline. The renderer composites in
//! a Worker, packs each frame to the sink's configured rawvideo pix_fmt
//! (yuv420p / yuv420p10le for 8/10-bit delivery codecs, yuv422p / yuv422p10le
//! for the DNxHR / ProRes intermediates), and posts it over the export
//! `chunk` channel; the main process forwards each frame to `video_sink_write`,
//! which pipes it into an ffmpeg encode. `finish` drops stdin (EOF) and reaps
//! ffmpeg directly. See docs/export-ipc-transport.md.

use std::io::{BufRead, BufReader, Write};
use std::path::Path;

use crate::ffmpeg::{is_stalled, Bound, FfmpegCommand, FfmpegStdin, SyncFfmpegChild};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tracing::{info, warn};

use super::encoder_registry::{
    Acceleration, BitDepth, BitrateMode, DnxhrProfile, EncodeUnavailable, EncoderIntent,
    EncoderPlan, EncoderRegistry, OutputContainer, ProresProfile, RateControl,
    SelectedAcceleration, Selection, Speed, VideoCodec,
};
use super::fault::{Encode, Encoder, ExportFault, Stage, Stream};
use crate::logs::{LogBusSlot, LogCategory, LogEntryInput, LogLevel, LogSource};

#[derive(Default)]
pub struct VideoSinkState(pub Mutex<Option<ActiveSink>>);

/// Shared between the IPC write command, finish, and cancel.
pub struct SinkShared {
    /// ffmpeg child (None when output_path is empty / after wait).
    pub child: Mutex<Option<SyncFfmpegChild>>,
    /// ffmpeg stdin. The IPC write command writes here; dropping it = EOF.
    pub stdin: Mutex<Option<FfmpegStdin>>,
    /// Time origin for SinkStats.
    pub t0: Instant,
    /// IPC-path counters reported as SinkStats.
    pub ipc_bytes: AtomicU64,
    pub ipc_frames: AtomicU64,
    /// Deferred-optimization instrumentation (see docs/export-ipc-transport.md):
    /// nanos spent copying the napi Buffer (`to_vec`) and writing to ffmpeg stdin,
    /// summed across frames; logged at finish to judge whether the per-frame copy
    /// is worth eliminating. Measurement only — does not affect output.
    pub copy_ns: AtomicU64,
    pub write_ns: AtomicU64,
    /// Rolling tail of ffmpeg stderr (bounded to 8192 chars), appended to errors.
    pub stderr_tail: Mutex<String>,
    pub cancelled: std::sync::atomic::AtomicBool,
    pub stderr_thread: Mutex<Option<std::thread::JoinHandle<()>>>,
    /// The registry's choice this encode runs with (None without an encode).
    pub selection: Option<Selection>,
    /// What a failure of this encode names (None without an encode).
    pub encode: Option<Encode>,
}

impl SinkShared {
    /// The encode failed for a reason of its own (not a cancel): give the
    /// encoder choice back, so the next export probes again.
    fn encode_failed(&self) {
        if !self.cancelled.load(Ordering::SeqCst) {
            if let Some(selection) = &self.selection {
                selection.withdraw();
            }
        }
    }

    /// The message of this encode's failure at `stage`: its fault, or
    /// `detail` alone for a sink that runs no encoder or was cancelled (a
    /// cancel breaks the pipe; that is no encoder's failure).
    fn failure(&self, stage: Stage, detail: String) -> String {
        if self.cancelled.load(Ordering::SeqCst) {
            return detail;
        }
        match &self.encode {
            Some(encode) => encode
                .failed(stage, Some(self.ipc_frames.load(Ordering::Relaxed)), detail)
                .to_string(),
            None => detail,
        }
    }
}

pub struct ActiveSink {
    pub shared: Arc<SinkShared>,
    pub resources: Option<crate::resources::Permit>,
}

#[derive(Serialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SinkStats {
    pub bytes: u64,
    pub frames: u64,
    pub elapsed_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoSinkStartArgs {
    pub width: u32,
    pub height: u32,
    pub fps_num: u32,
    pub fps_den: u32,
    /// "h264" | "hevc" | "av1" | "prores" | "dnxhr".
    pub codec: String,
    /// Target (average) bitrate in bits per second — ffmpeg's `-b:v`.
    pub bitrate: u64,
    pub cbr: bool,
    /// Peak ceiling in bits per second (`-maxrate`), VBR only. Omitted ⇒
    /// uncapped ABR. Ignored under `cbr`, where the ceiling is the target by
    /// definition.
    #[serde(default)]
    pub max_bitrate: Option<u64>,
    /// VBV buffer in BITS (`-bufsize`). Omitted ⇒ derived from the ceiling by
    /// the encoder registry.
    #[serde(default)]
    pub buffer_size: Option<u64>,
    pub gop: u64,
    pub software: bool,
    /// Empty ⇒ no ffmpeg (byte-count only; used by tests). Non-empty ⇒ encode.
    pub output_path: String,
    /// The export's admitted resource plan, resolved by main from the
    /// renderer's token. The sink borrows from it and claims nothing fresh.
    /// Absent when the request only asks which encoder would run
    /// (`export_video_encoder`); no plan has that id.
    #[serde(default)]
    pub finalization_id: u32,
    /// rawvideo input format the renderer packs: "yuv420p" | "yuv420p10le" |
    /// "yuv422p" | "yuv422p10le". Defaults to yuv420p10le when the caller
    /// omits it.
    #[serde(default = "default_sink_pix_fmt")]
    pub pix_fmt: String,
    /// Constant-quality value (rateMode "quality"). Some ⇒ CRF/quality args
    /// replace -b:v. Only sent with software=true by the renderer.
    #[serde(default)]
    pub crf: Option<u32>,
    /// Software-encoder speed preset: "fast" | "medium" | "slow".
    #[serde(default)]
    pub preset: Option<String>,
    /// Intermediate-codec profile: prores proxy|lt|422|hq, dnxhr lb|sq|hq.
    #[serde(default)]
    pub profile: Option<String>,
    /// E2E builds only: replace the encoder with a stand-in that never reads
    /// its input and stops advancing after one frame, watched at this stall
    /// limit (ms), so the stalled-encoder failure can be driven end to end.
    /// Main sets it from `WEFTCUT_E2E_STALLED_ENCODER_MS` and strips it from
    /// every renderer request (`src/main/index.ts`).
    #[serde(default)]
    pub e2e_stalled_encoder_ms: Option<u64>,
    /// E2E builds only: under automatic acceleration, replace the encoder with
    /// a stand-in that the sink reports as hardware and that exits without
    /// taking a frame, so the software retry (ADR 0192 §4) can be driven end
    /// to end on a host with no GPU. A software request encodes as usual.
    /// Main sets it from `WEFTCUT_E2E_FAILING_HARDWARE_ENCODER` and strips it
    /// from every renderer request (`src/main/index.ts`).
    #[serde(default)]
    pub e2e_failing_hardware_encoder: bool,
    /// The plan was admitted for the low-memory encode
    /// (`EncoderIntent::low_memory`).
    #[serde(default)]
    pub low_memory: bool,
}

fn default_sink_pix_fmt() -> String {
    "yuv420p10le".to_string()
}

/// See `VideoSinkStartArgs::e2e_stalled_encoder_ms`. `-re` at one frame an
/// hour reads the first frame and then waits; `-nostdin` keeps it off the
/// pipe the sink writes to, so a frame write blocks on it.
fn stalled_encoder_stand_in(limit: Duration) -> FfmpegCommand {
    let mut command = FfmpegCommand::ffmpeg(Bound::Stall(limit));
    command.args([
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-re",
        "-f",
        "lavfi",
        "-i",
        "color=size=16x16:rate=1/3600",
        "-f",
        "null",
        "-",
    ]);
    command
}

/// The name `failing_hardware_encoder_stand_in` reports and asks ffmpeg for.
/// No ffmpeg has an encoder by that name, so it exits before reading a frame.
const FAILING_HARDWARE_STAND_IN: &str = "e2e_hardware_stand_in";

/// See `VideoSinkStartArgs::e2e_failing_hardware_encoder`.
fn failing_hardware_encoder_stand_in() -> FfmpegCommand {
    let mut command = FfmpegCommand::ffmpeg(Bound::watchdog());
    command.args([
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=size=16x16",
        "-frames:v",
        "1",
        "-c:v",
        FAILING_HARDWARE_STAND_IN,
        "-f",
        "null",
        "-",
    ]);
    command
}

/// Build the ffmpeg-stderr suffix appended to error messages (last ≤8 lines).
fn tail_suffix(shared: &SinkShared) -> String {
    let t = shared.stderr_tail.lock().unwrap();
    if t.is_empty() {
        String::new()
    } else {
        let tail: Vec<&str> = t.lines().rev().take(8).collect();
        format!(
            " ffmpeg stderr tail:\n{}",
            tail.into_iter().rev().collect::<Vec<_>>().join("\n")
        )
    }
}

fn join_stderr(shared: &SinkShared) {
    if let Some(thread) = shared.stderr_thread.lock().unwrap().take() {
        let _ = thread.join();
    }
}

/// Stop and reap `shared.child` through its owner, ignoring all errors. stdin
/// is closed first unless a writer is mid-frame; that writer is released when
/// the child ends, which breaks its pipe.
async fn end_child(shared: &SinkShared) {
    let child = shared.child.lock().unwrap().take();
    if let Ok(mut stdin) = shared.stdin.try_lock() {
        drop(stdin.take());
    }
    if let Some(mut child) = child {
        let _ = tokio::task::spawn_blocking(move || child.stop()).await;
    }
}

/// Tear down a sink left in `state`, if any. The app runs at most one export at
/// a time, so a sink still present when a NEW export starts is always an orphan
/// (its renderer-side finish/cancel never ran — typically a renderer reload/crash
/// mid-export). Stop its ffmpeg and drop the handle so the next export proceeds.
async fn reclaim_stale_sink(state: &Mutex<Option<ActiveSink>>) {
    let stale = state.lock().unwrap().take();
    if let Some(sink) = stale {
        warn!("video sink already active at start — reclaiming orphaned sink (prior export's teardown never ran, e.g. a renderer reload mid-export)");
        end_child(&sink.shared).await;
        drop(sink.shared.stdin.lock().unwrap().take());
        join_stderr(&sink.shared);
    }
}

/// Translate the IPC wire shape into the typed, library-agnostic intent at the
/// encoder-registry seam. The registry validates cross-field invariants.
fn encoder_intent(args: &VideoSinkStartArgs) -> Result<EncoderIntent, EncodeUnavailable> {
    let codec = VideoCodec::parse(&args.codec)?;
    let bit_depth = BitDepth::from_raw_pixel_format(&args.pix_fmt)?;
    let rate_control = match codec {
        VideoCodec::Prores => {
            RateControl::ProresProfile(ProresProfile::parse(args.profile.as_deref())?)
        }
        VideoCodec::Dnxhr => {
            RateControl::DnxhrProfile(DnxhrProfile::parse(args.profile.as_deref())?)
        }
        VideoCodec::H264 | VideoCodec::Hevc | VideoCodec::Av1 => match args.crf {
            Some(quality) => RateControl::ConstantQuality { quality },
            None => RateControl::Bitrate {
                target_bps: args.bitrate,
                mode: if args.cbr {
                    BitrateMode::Constant
                } else {
                    BitrateMode::Variable
                },
                max_bps: args.max_bitrate,
                buffer_bits: args.buffer_size,
            },
        },
    };
    Ok(EncoderIntent {
        codec,
        bit_depth,
        acceleration: if args.software {
            Acceleration::Software
        } else {
            Acceleration::Automatic
        },
        rate_control,
        speed: Speed::parse(args.preset.as_deref())?,
        gop_frames: args.gop,
        container: OutputContainer::from_path(Path::new(&args.output_path))?,
        low_memory: args.low_memory,
    })
}

/// The message of the registry's refusal: `EncoderUnavailable` naming the
/// request's codec and bit depth.
fn unavailable(error: &EncodeUnavailable, args: &VideoSinkStartArgs) -> String {
    let bit_depth = BitDepth::from_raw_pixel_format(&args.pix_fmt)
        .ok()
        .map(BitDepth::bits);
    ExportFault::unavailable(error, &args.codec, bit_depth)
        .map_or_else(|| error.to_string(), |fault| fault.to_string())
}

/// The full ffmpeg argv (minus program name) for one sink run. The sink owns
/// raw-frame input and process lifecycle; every output-side encoder argument
/// comes from the already probed `EncoderPlan`.
pub(crate) fn sink_cmd_args(
    args: &VideoSinkStartArgs,
    plan: &EncoderPlan,
    threads: u32,
) -> Vec<std::ffi::OsString> {
    use std::ffi::OsString;
    let mut a: Vec<OsString> = plan.device_args().iter().map(OsString::from).collect();
    a.extend([
        "-y".into(),
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        OsString::from(&args.pix_fmt),
        "-video_size".into(),
        format!("{}x{}", args.width, args.height).into(),
        "-framerate".into(),
        format!("{}/{}", args.fps_num, args.fps_den).into(),
        "-i".into(),
        "-".into(),
        // Tag the FRAMES (rawvideo carries no colour metadata) so every encoder
        // family emits the full bt709/limited 4-tuple (export_10bit gate).
        "-vf".into(),
        plan.video_filter().into(),
    ]);
    a.extend(plan.ffmpeg_args.iter().cloned());
    a.extend([
        "-threads".into(),
        threads.to_string().into(),
        "-filter_threads".into(),
        threads.to_string().into(),
    ]);
    a.push(OsString::from(&args.output_path));
    a
}

/// What `export_video_encoder` answers.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoEncoderAnswer {
    pub encoder: &'static str,
    pub hardware: bool,
    /// The encoder process's working memory, which the sink will claim.
    #[serde(rename = "memoryMiB")]
    pub memory_mib: u64,
    /// What the low-memory encode of the same request would take; absent when
    /// the codec has none, or when it would save nothing.
    #[serde(rename = "lowMemoryMiB")]
    pub low_memory_mib: Option<u64>,
}

/// The encoder a sink started with `args` would run, asked before the
/// export's memory is admitted: the plan is sized for this encoder, and the
/// sink then runs it (`EncoderRegistry::resolve_ahead`).
pub async fn export_video_encoder(
    registry: &EncoderRegistry,
    args: VideoSinkStartArgs,
    cancellation: &super::cancellation::ExportCancellation,
) -> Result<VideoEncoderAnswer, String> {
    cancellation.check().map_err(|e| e.to_string())?;
    let intent = encoder_intent(&args).map_err(|error| unavailable(&error, &args))?;
    let plan = registry
        .resolve_ahead(intent)
        .await
        .map_err(|error| unavailable(&error, &args))?;
    // A cancel does not wait out a second probe.
    cancellation.check().map_err(|e| e.to_string())?;
    let memory_mib = plan.memory_mib(args.width, args.height);
    // A hardware encoder's frames are on the device; there is nothing for
    // the low-memory encode to give back.
    let low_memory_mib = if plan.acceleration == SelectedAcceleration::Hardware {
        None
    } else {
        let low = EncoderIntent {
            low_memory: true,
            ..intent
        };
        registry
            .resolve(low)
            .await
            .ok()
            .map(|low| low.memory_mib(args.width, args.height))
            .filter(|low| *low < memory_mib)
    };
    Ok(VideoEncoderAnswer {
        encoder: plan.encoder_name,
        hardware: plan.acceleration == SelectedAcceleration::Hardware,
        memory_mib,
        low_memory_mib,
    })
}

#[cfg(test)]
pub async fn export_video_sink_start(
    state: &VideoSinkState,
    registry: &EncoderRegistry,
    log_slot: &LogBusSlot,
    args: VideoSinkStartArgs,
) -> Result<Option<Encoder>, String> {
    export_video_sink_start_cancellable(
        state,
        registry,
        log_slot,
        args,
        &super::cancellation::ExportCancellation::default(),
    )
    .await
}
/// Start the sink's encode. Answers the encoder it runs, so the job names it
/// (`None` without an encode).
pub async fn export_video_sink_start_cancellable(
    state: &VideoSinkState,
    registry: &EncoderRegistry,
    log_slot: &LogBusSlot,
    args: VideoSinkStartArgs,
    cancellation: &super::cancellation::ExportCancellation,
) -> Result<Option<Encoder>, String> {
    cancellation.check().map_err(|e| e.to_string())?;
    // An active sink here is always stale (single-export invariant); reclaim it.
    reclaim_stale_sink(&state.0).await;
    let mut resources = None;
    let mut child_opt: Option<SyncFfmpegChild> = None;
    let mut stdin_opt: Option<FfmpegStdin> = None;
    let mut stderr_temp: Option<std::process::ChildStderr> = None;
    let mut selection: Option<Selection> = None;
    let mut encode: Option<Encode> = None;

    if !args.output_path.is_empty() {
        let intent = encoder_intent(&args).map_err(|error| unavailable(&error, &args))?;
        let plan = registry
            .resolve(intent)
            .await
            .map_err(|error| unavailable(&error, &args))?;
        cancellation.check().map_err(|e| e.to_string())?;
        // Claimed once the encoder is known: what it holds depends on which
        // one runs. The export's plan was sized by the same figure
        // (`export_video_encoder`).
        resources = Some(tokio::select! {
            _ = cancellation.cancelled() => return Err("export cancelled".into()),
            permit = crate::resources::held_by(
                crate::resources::Holder::new("export"),
                crate::resources::interactive_export(
                    plan.memory_mib(args.width, args.height),
                    args.finalization_id,
                ),
            ) => permit?,
        });
        selection = plan.selection.clone();
        info!(
            encoder = plan.encoder_name,
            codec = ?plan.codec,
            bit_depth = ?plan.bit_depth,
            acceleration = ?plan.acceleration,
            "video sink resolved encoder plan"
        );
        // Status-log producer: the tracing line above reaches stderr only
        // (the LogBus tracing bridge forwards errors, not info), so the
        // encoder actually selected at runtime was invisible in packaged
        // builds. Surface it in the status log + session JSONL.
        //
        // `ffmpeg` (and, when one exists, `ffmpegShadowRefused`) ride along
        // because WHICH binary answered the probes is the other half of the
        // answer: both times an export silently downgraded to a software
        // encoder, the encoder name alone looked like a hardware failure when
        // the real cause was an exe-adjacent shadow build (issue #7 boundary
        // #7). The shadow can no longer win — see crate::ffmpeg — but naming
        // it here is what makes the misconfiguration self-evident.
        let ffmpeg_bin = crate::ffmpeg::ffmpeg_path();
        let refused_shadow = crate::ffmpeg::refused_shadow();
        log_slot.emit(LogEntryInput {
            level: if refused_shadow.is_some() {
                LogLevel::Warn
            } else {
                LogLevel::Info
            },
            category: LogCategory::Export,
            source: LogSource::System,
            message: format!(
                "Export encoder: {} ({})",
                plan.encoder_name,
                match plan.acceleration {
                    SelectedAcceleration::Hardware => "hardware",
                    SelectedAcceleration::Software => "software",
                }
            ),
            details: Some(serde_json::json!({
                "encoder": plan.encoder_name,
                "codec": format!("{:?}", plan.codec),
                "bitDepth": match plan.bit_depth {
                    BitDepth::Eight => 8,
                    BitDepth::Ten => 10,
                },
                "acceleration": format!("{:?}", plan.acceleration),
                "pixFmt": args.pix_fmt.clone(),
                "size": format!("{}x{}", args.width, args.height),
                "ffmpeg": ffmpeg_bin.display().to_string(),
                "ffmpegShadowRefused": refused_shadow.as_ref().map(|p| p.display().to_string()),
            })),
            ..Default::default()
        });
        let failing_hardware = args.e2e_failing_hardware_encoder && !args.software;
        let sink_encode = Encode {
            stream: Stream::Video,
            encoder: if failing_hardware {
                Encoder::native(FAILING_HARDWARE_STAND_IN, true)
            } else {
                Encoder::native(
                    plan.encoder_name,
                    plan.acceleration == SelectedAcceleration::Hardware,
                )
            },
            codec: plan.codec.to_string(),
            bit_depth: Some(plan.bit_depth.bits()),
            width: Some(args.width),
            height: Some(args.height),
            output: std::path::PathBuf::from(&args.output_path),
        };
        let mut command = match args.e2e_stalled_encoder_ms {
            Some(limit_ms) => stalled_encoder_stand_in(Duration::from_millis(limit_ms)),
            None if failing_hardware => failing_hardware_encoder_stand_in(),
            None => {
                let mut command = FfmpegCommand::ffmpeg(Bound::watchdog());
                command.args(sink_cmd_args(
                    &args,
                    &plan,
                    resources.as_ref().map_or(1, |p| p.threads()),
                ));
                command
            }
        };
        let mut child = command
            .media_on_stdin()
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn_sync()
            .map_err(|e| {
                sink_encode
                    .failed(Stage::Start, Some(0), format!("spawn ffmpeg: {e}"))
                    .to_string()
            })?;
        stdin_opt = child.take_stdin();
        stderr_temp = child.take_stderr();
        child_opt = Some(child);
        encode = Some(sink_encode);
    }
    let encoder = encode.as_ref().map(|e| e.encoder.clone());

    let shared = Arc::new(SinkShared {
        child: Mutex::new(child_opt),
        stdin: Mutex::new(stdin_opt),
        t0: Instant::now(),
        ipc_bytes: AtomicU64::new(0),
        ipc_frames: AtomicU64::new(0),
        copy_ns: AtomicU64::new(0),
        write_ns: AtomicU64::new(0),
        stderr_tail: Mutex::new(String::new()),
        cancelled: std::sync::atomic::AtomicBool::new(false),
        stderr_thread: Mutex::new(None),
        selection,
        encode,
    });

    if let Some(stderr) = stderr_temp {
        let shared_for_thread = shared.clone();
        let stderr_thread = std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let mut buf = shared_for_thread.stderr_tail.lock().unwrap();
                buf.push_str(&line);
                buf.push('\n');
                if buf.len() > 8192 {
                    let excess = buf.len() - 8192;
                    let drain_to = buf[..excess + 128]
                        .find('\n')
                        .map(|p| p + 1)
                        .unwrap_or(excess);
                    buf.drain(..drain_to);
                }
            }
        });
        *shared.stderr_thread.lock().unwrap() = Some(stderr_thread);
    }

    let lost_race = {
        let mut guard = state.0.lock().unwrap();
        if guard.is_some() {
            Some((shared, resources))
        } else {
            *guard = Some(ActiveSink { shared, resources });
            None
        }
    };
    if let Some((shared, _resources)) = lost_race {
        // Race: another concurrent start won. Tear down ours.
        end_child(&shared).await;
        drop(shared.stdin.lock().unwrap().take());
        return Err("video sink already active".into());
    }
    info!(
        "video sink started (ipc, output={})",
        !args.output_path.is_empty()
    );
    Ok(encoder)
}

/// Write one raw frame, in the sink's configured rawvideo pix_fmt, to the
/// active sink's ffmpeg stdin (None => byte-count only) and bump the counters
/// reported by finish. The blocking pipe write runs on a blocking thread;
/// awaiting it is the renderer's backpressure.
pub async fn video_sink_write(
    state: &VideoSinkState,
    data: Vec<u8>,
    copy_ns: u64,
) -> Result<(), String> {
    let shared = {
        let guard = state.0.lock().unwrap();
        let sink = guard.as_ref().ok_or("no active video sink")?;
        sink.shared.clone()
    };
    shared.copy_ns.fetch_add(copy_ns, Ordering::Relaxed);
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let w0 = Instant::now();
        {
            let mut stdin = shared.stdin.lock().unwrap();
            if let Some(s) = stdin.as_mut() {
                s.write_all(&data).map_err(|e| {
                    shared.encode_failed();
                    // No frame taken yet: the encoder never started encoding.
                    let stage = if is_stalled(&e) {
                        Stage::Stalled
                    } else if shared.ipc_frames.load(Ordering::Relaxed) == 0 {
                        Stage::Start
                    } else {
                        Stage::Encode
                    };
                    shared.failure(stage, format!("ffmpeg stdin: {e}{}", tail_suffix(&shared)))
                })?;
            }
        }
        shared
            .write_ns
            .fetch_add(w0.elapsed().as_nanos() as u64, Ordering::Relaxed);
        shared
            .ipc_bytes
            .fetch_add(data.len() as u64, Ordering::Relaxed);
        shared.ipc_frames.fetch_add(1, Ordering::Relaxed);
        Ok(())
    })
    .await
    .map_err(|e| format!("write join: {e}"))?
}

/// Finalize: drop stdin (EOF → ffmpeg finalizes), reap the child directly, and
/// return the IPC counters.
pub async fn export_video_sink_finish(state: &VideoSinkState) -> Result<SinkStats, String> {
    // Retain the shared child in state during finalization so cancel can kill
    // it. Poll without holding its mutex across wait: cancellation must never
    // wait behind a blocked encoder finalization.
    let (shared, _resources) = {
        let mut guard = state.0.lock().unwrap();
        let sink = guard.as_mut().ok_or("no active video sink")?;
        (sink.shared.clone(), sink.resources.take())
    };
    drop(shared.stdin.lock().unwrap().take());
    let result = loop {
        if shared.cancelled.load(Ordering::SeqCst) {
            break Err("export cancelled".into());
        }
        let status = {
            let mut child = shared.child.lock().unwrap();
            match child.as_mut() {
                Some(child) => child.try_wait(),
                None => Ok(None),
            }
        };
        match status {
            Err(e) => {
                let stage = if is_stalled(&e) {
                    Stage::Stalled
                } else {
                    Stage::Finish
                };
                break Err(
                    shared.failure(stage, format!("ffmpeg wait: {e}{}", tail_suffix(&shared)))
                );
            }
            Ok(Some(status)) => {
                shared.child.lock().unwrap().take();
                if status.success() {
                    break Ok(());
                }
                break Err(shared.failure(
                    Stage::Finish,
                    format!("ffmpeg exited {status}{}", tail_suffix(&shared)),
                ));
            }
            Ok(None) if shared.child.lock().unwrap().is_none() => break Ok(()),
            Ok(None) => tokio::time::sleep(std::time::Duration::from_millis(10)).await,
        }
    };
    {
        let mut guard = state.0.lock().unwrap();
        if guard
            .as_ref()
            .is_some_and(|sink| Arc::ptr_eq(&sink.shared, &shared))
        {
            guard.take();
        }
    }
    if result.is_err() {
        end_child(&shared).await;
    }
    join_stderr(&shared);
    if shared.cancelled.load(Ordering::SeqCst) {
        return Err("export cancelled".into());
    }
    if result.is_err() {
        shared.encode_failed();
    }
    result?;
    let bytes = shared.ipc_bytes.load(Ordering::Relaxed);
    let frames = shared.ipc_frames.load(Ordering::Relaxed);
    // See the `copy_ns` / `write_ns` fields on `SinkShared`.
    let copy_ms = shared.copy_ns.load(Ordering::Relaxed) / 1_000_000;
    let write_ms = shared.write_ns.load(Ordering::Relaxed) / 1_000_000;
    let mb = bytes / 1_048_576;
    let write_mbps = (mb * 1000).checked_div(write_ms).unwrap_or(0);
    info!(
        "video sink finished: {frames} frames, {mb} MB; copy {copy_ms} ms, write {write_ms} ms ({write_mbps} MB/s stdin)"
    );
    Ok(SinkStats {
        bytes,
        frames,
        elapsed_ms: shared.t0.elapsed().as_millis() as u64,
    })
}

pub async fn export_video_sink_cancel(state: &VideoSinkState) -> Result<(), String> {
    let sink = state.0.lock().unwrap().take();
    if let Some(sink) = sink {
        sink.shared.cancelled.store(true, Ordering::SeqCst);
        // End the child first (breaks the pipe so any blocked write unblocks),
        // then drop stdin.
        end_child(&sink.shared).await;
        drop(sink.shared.stdin.lock().unwrap().take());
        join_stderr(&sink.shared);
        warn!("video sink cancelled");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::fault;
    use super::*;

    fn dummy_shared() -> Arc<SinkShared> {
        shared_encoding(None)
    }

    fn shared_encoding(encode: Option<Encode>) -> Arc<SinkShared> {
        Arc::new(SinkShared {
            child: Mutex::new(None),
            stdin: Mutex::new(None),
            t0: Instant::now(),
            ipc_bytes: AtomicU64::new(0),
            ipc_frames: AtomicU64::new(0),
            copy_ns: AtomicU64::new(0),
            write_ns: AtomicU64::new(0),
            stderr_tail: Mutex::new(String::new()),
            cancelled: std::sync::atomic::AtomicBool::new(false),
            stderr_thread: Mutex::new(None),
            selection: None,
            encode,
        })
    }

    /// Run only as a child process for deterministic cancellation tests.
    #[test]
    #[ignore]
    fn cancellation_child_fixture() {
        std::thread::sleep(std::time::Duration::from_secs(30));
    }

    /// The fixture above under the ffmpeg owner, with stdin piped like the
    /// sink's encoder. The short grace keeps a platform without SIGTERM from
    /// spending the full one.
    fn fixture_child() -> SyncFfmpegChild {
        FfmpegCommand::program(
            std::env::current_exe().unwrap(),
            Bound::Timeout(Duration::from_secs(60)),
        )
        .args([
            "--exact",
            "export::videosink::tests::cancellation_child_fixture",
            "--ignored",
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .grace(std::time::Duration::from_millis(200))
        .spawn_sync()
        .unwrap()
    }

    /// Ends a wait for a call that must return; a hang is the only thing it
    /// reports. Shorter than the fixture child's own life, so a call that
    /// returns only because the child exited still fails.
    const HANG: Duration = Duration::from_secs(20);

    #[tokio::test]
    async fn cancellation_reaps_child_during_finish() {
        let shared = dummy_shared();
        let mut child = fixture_child();
        *shared.stdin.lock().unwrap() = child.take_stdin();
        *shared.child.lock().unwrap() = Some(child);
        let state = Arc::new(VideoSinkState(Mutex::new(Some(ActiveSink {
            shared: shared.clone(),
            resources: None,
        }))));
        let finish_state = state.clone();
        let finish = tokio::spawn(async move { export_video_sink_finish(&finish_state).await });
        // Finish drops stdin just before its poll loop; cancelling any sooner
        // tests a finish that has not begun.
        tokio::time::timeout(HANG, async {
            while shared.stdin.lock().unwrap().is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("finish reaches its poll loop");
        tokio::time::timeout(HANG, export_video_sink_cancel(&state))
            .await
            .unwrap()
            .unwrap();
        assert!(tokio::time::timeout(HANG, finish)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err()
            .contains("cancelled"));
        assert!(shared.child.lock().unwrap().is_none());
        assert!(state.0.lock().unwrap().is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancellation_unblocks_and_reaps_a_pipe_writer() {
        let workspace = tempfile::tempdir().expect("tempdir");
        let shared = shared_encoding(Some(Encode {
            stream: Stream::Video,
            encoder: Encoder::native("h264_nvenc", true),
            codec: "h264".into(),
            bit_depth: Some(8),
            width: Some(64),
            height: Some(64),
            output: workspace.path().join("v.mp4"),
        }));
        let mut child = fixture_child();
        *shared.stdin.lock().unwrap() = child.take_stdin();
        *shared.child.lock().unwrap() = Some(child);
        let state = Arc::new(VideoSinkState(Mutex::new(Some(ActiveSink {
            shared: shared.clone(),
            resources: None,
        }))));
        let write_state = state.clone();
        let writer = tokio::spawn(async move {
            video_sink_write(&write_state, vec![0; 8 * 1024 * 1024], 0).await
        });
        // A write holds this lock while the pipe, which the fixture never reads,
        // blocks it. Cancelling any sooner tests a write that has not begun.
        tokio::time::timeout(HANG, async {
            while shared.stdin.try_lock().is_ok() {
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
        })
        .await
        .expect("the write reaches the pipe");
        export_video_sink_cancel(&state).await.unwrap();
        let error = tokio::time::timeout(HANG, writer)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        // The pipe the cancel broke is not the encoder failing.
        assert!(fault::decoded(&error).is_none(), "{error}");
        assert!(shared.child.lock().unwrap().is_none());
        assert!(shared.stdin.lock().unwrap().is_none());
    }

    // A leaked/orphaned sink (renderer reloaded mid-export) must be reclaimed
    // by the next start instead of wedging future exports.
    #[tokio::test]
    async fn reclaim_clears_orphaned_sink() {
        let shared = dummy_shared();
        *shared.child.lock().unwrap() = Some(fixture_child());
        let state = Mutex::new(Some(ActiveSink {
            shared: shared.clone(),
            resources: None,
        }));
        tokio::time::timeout(HANG, reclaim_stale_sink(&state))
            .await
            .unwrap();
        assert!(
            state.lock().unwrap().is_none(),
            "orphaned sink must be reclaimed"
        );
        assert!(
            shared.child.lock().unwrap().is_none(),
            "the orphan's ffmpeg is stopped"
        );
    }

    /// An export plan of the size the sink claims for `args`, sized the way
    /// the export sizes its own (`export_video_encoder`).
    async fn plan_for(registry: &EncoderRegistry, args: &VideoSinkStartArgs) -> u32 {
        let plan = registry
            .resolve_ahead(encoder_intent(args).expect("intent"))
            .await
            .expect("an encoder");
        crate::resources::test_export_plan(plan.memory_mib(args.width, args.height))
    }

    // The answer the export's plan is sized by: the encoder the sink would
    // run, what its process holds, and the low-memory form where the encoder
    // has one that holds less.
    #[tokio::test]
    async fn the_encoder_question_answers_the_encoder_its_memory_and_the_low_memory_form() {
        let live = super::super::cancellation::ExportCancellation::default();
        let software = EncoderRegistry::passing(&["libx264"]);
        let mut args = args_8bit("h264");
        args.software = false;
        let answer = export_video_encoder(&software, args, &live)
            .await
            .expect("answer");
        assert_eq!((answer.encoder, answer.hardware), ("libx264", false));
        let low = answer
            .low_memory_mib
            .expect("libx264 has a low-memory form");
        assert!(low < answer.memory_mib, "{answer:?}");
        // The names the renderer reads (`VideoEncoderAnswer`, renderer/ipc).
        assert_eq!(
            serde_json::to_value(&answer).unwrap(),
            serde_json::json!({ "encoder": "libx264", "hardware": false,
                "memoryMiB": answer.memory_mib, "lowMemoryMiB": low })
        );
        // The sink claims the figure the answer gave.
        let plan = software
            .resolve(encoder_intent(&args_8bit("h264")).unwrap())
            .await
            .unwrap();
        assert_eq!(plan.memory_mib(1920, 1080), answer.memory_mib);

        let hardware = EncoderRegistry::passing(&["h264_nvenc", "libx264"]);
        let mut args = args_8bit("h264");
        args.software = false;
        let answer = export_video_encoder(&hardware, args, &live)
            .await
            .expect("answer");
        assert_eq!((answer.encoder, answer.hardware), ("h264_nvenc", true));
        assert_eq!(answer.low_memory_mib, None, "a hardware encoder has none");

        let intra = EncoderRegistry::passing(&["dnxhd"]);
        let mut args = args_8bit("dnxhr");
        args.pix_fmt = "yuv422p".into();
        args.profile = Some("hq".into());
        args.output_path = "C:/tmp/out.mov".into();
        let answer = export_video_encoder(&intra, args, &live)
            .await
            .expect("answer");
        assert_eq!(answer.low_memory_mib, None, "an intra codec has none");
    }

    #[tokio::test]
    async fn a_cancelled_export_is_not_asked_its_encoder() {
        let cancelled = super::super::cancellation::ExportCancellation::default();
        cancelled.cancel();
        let registry = EncoderRegistry::passing(&["libx264"]);
        let error = export_video_encoder(&registry, args_8bit("h264"), &cancelled)
            .await
            .unwrap_err();
        assert_eq!(error, "export cancelled");
        assert_eq!(
            registry.cached(encoder_intent(&args_8bit("h264")).unwrap()),
            None,
            "no probe ran"
        );
    }

    fn args_10bit() -> VideoSinkStartArgs {
        VideoSinkStartArgs {
            width: 1920,
            height: 1080,
            fps_num: 30,
            fps_den: 1,
            codec: "hevc".into(),
            bitrate: 8_000_000,
            cbr: false,
            max_bitrate: None,
            buffer_size: None,
            gop: 30,
            software: true,
            output_path: "C:/tmp/out.mp4".into(),
            pix_fmt: "yuv420p10le".into(),
            crf: None,
            preset: None,
            profile: None,
            finalization_id: 0,
            e2e_stalled_encoder_ms: None,
            e2e_failing_hardware_encoder: false,
            low_memory: false,
        }
    }

    fn args_8bit(codec: &str) -> VideoSinkStartArgs {
        VideoSinkStartArgs {
            width: 1920,
            height: 1080,
            fps_num: 30,
            fps_den: 1,
            codec: codec.into(),
            bitrate: 8_000_000,
            cbr: false,
            max_bitrate: None,
            buffer_size: None,
            gop: 30,
            software: true,
            output_path: "C:/tmp/out.mp4".into(),
            pix_fmt: "yuv420p".into(),
            crf: None,
            preset: None,
            profile: None,
            finalization_id: 0,
            e2e_stalled_encoder_ms: None,
            e2e_failing_hardware_encoder: false,
            low_memory: false,
        }
    }

    #[test]
    fn wire_args_become_library_agnostic_intent() {
        let mut args = args_10bit();
        args.crf = Some(22);
        args.preset = Some("slow".into());
        let intent = encoder_intent(&args).unwrap();
        assert_eq!(intent.codec, VideoCodec::Hevc);
        assert_eq!(intent.bit_depth, BitDepth::Ten);
        assert_eq!(intent.acceleration, Acceleration::Software);
        assert_eq!(
            intent.rate_control,
            RateControl::ConstantQuality { quality: 22 }
        );
        assert_eq!(intent.speed, Speed::Slow);
        assert_eq!(intent.container, OutputContainer::Mp4);
    }

    // The peak/buffer wire fields land on the Bitrate variant rather than
    // anywhere else on the intent, so CRF mode structurally cannot carry them.
    #[test]
    fn wire_peak_and_buffer_reach_the_bitrate_rate_control() {
        let mut args = args_8bit("h264");
        args.max_bitrate = Some(12_000_000);
        args.buffer_size = Some(6_000_000);
        assert_eq!(
            encoder_intent(&args).unwrap().rate_control,
            RateControl::Bitrate {
                target_bps: 8_000_000,
                mode: BitrateMode::Variable,
                max_bps: Some(12_000_000),
                buffer_bits: Some(6_000_000),
            }
        );

        // CRF wins outright: the whole Bitrate variant (peak and buffer with
        // it) is replaced, so a stale peak can't ride along into a CRF encode.
        args.crf = Some(20);
        assert_eq!(
            encoder_intent(&args).unwrap().rate_control,
            RateControl::ConstantQuality { quality: 20 }
        );
    }

    #[test]
    fn omitted_pix_fmt_and_rate_constraints_take_their_defaults() {
        // serde default keeps old TS callers valid.
        let v: VideoSinkStartArgs = serde_json::from_str(
            r#"{"width":64,"height":64,"fpsNum":30,"fpsDen":1,
              "codec":"hevc","bitrate":0,"cbr":false,"gop":30,"software":true,
              "outputPath":"","finalizationId":0}"#,
        )
        .unwrap();
        assert_eq!(v.pix_fmt, "yuv420p10le");
        // Same contract for the rate constraints: a caller that omits them gets
        // the pre-existing uncapped/derived behavior, not a deserialize error.
        assert_eq!(v.max_bitrate, None);
        assert_eq!(v.buffer_size, None);
    }

    #[test]
    fn an_unknown_pix_fmt_is_rejected_at_the_intent() {
        let mut args = args_8bit("h264");
        args.pix_fmt = "rgba".into();
        assert!(matches!(
            encoder_intent(&args),
            Err(EncodeUnavailable::InvalidIntent { ref field, .. }) if field == "pixFmt"
        ));
    }

    // The resolved encoder must be user-reachable, not tracing-stderr-only:
    // start emits one category=Export info entry whose details carry the
    // runtime-selected encoder name (the per-platform capability record's
    // "confirm the encoder actually selected" line reads this). Spawns a
    // real ffmpeg via the sidecar path (like the audio mix roundtrip test);
    // cancel reaps it before asserting.
    #[tokio::test]
    async fn start_logs_the_resolved_encoder_to_the_status_log() {
        let state = VideoSinkState::default();
        let registry = EncoderRegistry::default();
        let slot = LogBusSlot::new();
        let workspace = tempfile::tempdir().expect("tempdir");
        slot.install(crate::logs::LogBus::spawn(
            workspace.path(),
            std::sync::Arc::new(crate::events::VecEventSink::new()),
        ));
        let mut args = args_8bit("h264");
        args.width = 64;
        args.height = 64;
        args.output_path = workspace
            .path()
            .join("encoder-log.mp4")
            .to_string_lossy()
            .into_owned();
        let plan = plan_for(&registry, &args).await;
        args.finalization_id = plan;
        let started = export_video_sink_start(&state, &registry, &slot, args)
            .await
            .expect("start")
            .expect("an encode answers its encoder");
        export_video_sink_cancel(&state).await.expect("cancel");
        crate::resources::release_test_export_plan(plan);

        let entries = slot.current().expect("bus installed").list();
        let entry = entries
            .iter()
            .find(|e| e.category == LogCategory::Export)
            .expect("an Export status-log entry");
        assert!(
            entry.message.starts_with("Export encoder: "),
            "unexpected message: {}",
            entry.message
        );
        let encoder = entry
            .details
            .as_ref()
            .and_then(|d| d.get("encoder"))
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        assert!(
            !encoder.is_empty(),
            "details.encoder must carry the resolved name"
        );
        // The job names the encoder that runs: the one start answers is the
        // one it logged.
        assert_eq!(started.name, encoder);
        assert_eq!(started.hardware, entry.message.ends_with("(hardware)"));
        // The binary that answered the probes travels with the encoder name:
        // an encoder that "failed" because an exe-adjacent shadow build lacks
        // it (issue #7 boundary #7) is otherwise indistinguishable from one the
        // hardware genuinely cannot do.
        let binary = entry
            .details
            .as_ref()
            .and_then(|d| d.get("ffmpeg"))
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        assert_eq!(
            binary,
            crate::ffmpeg::ffmpeg_path().display().to_string(),
            "details.ffmpeg must name the binary the sink actually spawned"
        );
        assert!(
            entry.details.as_ref().is_some_and(|d| d.get("ffmpegShadowRefused").is_some()),
            "details must always carry the shadow slot (null when clean) so its absence is not read as 'not checked'"
        );
    }

    // The stalled-encoder failure end to end, through the stand-in the e2e
    // hook selects: a frame the encoder never takes fails the write with the
    // stalled error, finish reports it as well, and no child is left.
    #[tokio::test]
    async fn a_stalled_encoder_fails_the_sink_and_leaves_no_child() {
        let state = VideoSinkState::default();
        let workspace = tempfile::tempdir().expect("tempdir");
        let mut args = args_8bit("h264");
        args.output_path = workspace
            .path()
            .join("stalled.mp4")
            .to_string_lossy()
            .into_owned();
        args.e2e_stalled_encoder_ms = Some(500);
        let registry = EncoderRegistry::default();
        let plan = plan_for(&registry, &args).await;
        args.finalization_id = plan;
        export_video_sink_start(&state, &registry, &LogBusSlot::new(), args)
            .await
            .expect("start");
        let shared = state.0.lock().unwrap().as_ref().unwrap().shared.clone();
        // One 1080p frame, far larger than a pipe buffer.
        let error = video_sink_write(&state, vec![0; 1920 * 1080 * 3 / 2], 0)
            .await
            .unwrap_err();
        let fault = fault::decoded(&error).expect("a classified failure");
        assert_eq!(fault["error"], "EncoderFailed", "{error}");
        assert_eq!(fault["stage"], "stalled", "{error}");
        assert!(fault["detail"]
            .as_str()
            .unwrap()
            .contains("ffmpeg-stalled: "));
        let error = export_video_sink_finish(&state).await.unwrap_err();
        let fault = fault::decoded(&error).expect("a classified failure");
        assert_eq!(fault["stage"], "stalled", "{error}");
        assert!(state.0.lock().unwrap().is_none(), "finish clears the sink");
        assert!(
            shared.child.lock().unwrap().is_none(),
            "the encoder is reaped"
        );
        crate::resources::release_test_export_plan(plan);
    }

    // The failing-hardware stand-in the software-retry e2e selects: under
    // automatic acceleration the sink reports a hardware encoder whose first
    // frame write fails as that encoder's `EncoderFailed`; a software request
    // with the same flag encodes on the software encoder.
    #[tokio::test]
    async fn the_failing_hardware_stand_in_fails_as_hardware_and_spares_software() {
        let registry = EncoderRegistry::default();
        let workspace = tempfile::tempdir().expect("tempdir");
        let start = |name: &str, software: bool| {
            let mut args = args_8bit("h264");
            args.output_path = workspace.path().join(name).to_string_lossy().into_owned();
            args.software = software;
            args.e2e_failing_hardware_encoder = true;
            args
        };

        let state = VideoSinkState::default();
        let mut args = start("hardware.mp4", false);
        let plan = plan_for(&registry, &args).await;
        args.finalization_id = plan;
        let encoder = export_video_sink_start(&state, &registry, &LogBusSlot::new(), args)
            .await
            .expect("start")
            .expect("an encode");
        assert!(encoder.hardware, "{encoder:?}");
        // One 1080p frame, far larger than a pipe buffer: the write ends when
        // the stand-in does.
        let error = video_sink_write(&state, vec![0; 1920 * 1080 * 3 / 2], 0)
            .await
            .unwrap_err();
        let fault = fault::decoded(&error).expect("a classified failure");
        assert_eq!(fault["error"], "EncoderFailed", "{error}");
        assert_eq!(fault["encoder"]["hardware"], true, "{error}");
        let _ = export_video_sink_finish(&state).await;
        crate::resources::release_test_export_plan(plan);

        let state = VideoSinkState::default();
        let mut args = start("software.mp4", true);
        let plan = plan_for(&registry, &args).await;
        args.finalization_id = plan;
        let encoder = export_video_sink_start(&state, &registry, &LogBusSlot::new(), args)
            .await
            .expect("start")
            .expect("an encode");
        assert!(!encoder.hardware, "{encoder:?}");
        assert_ne!(encoder.name, FAILING_HARDWARE_STAND_IN);
        export_video_sink_cancel(&state).await.expect("cancel");
        crate::resources::release_test_export_plan(plan);
    }

    // An encode that fails gives its encoder choice back to the registry, so
    // the next export probes again instead of reusing a choice that just
    // failed; a cancelled encode keeps it. Real ffmpeg: an output in a folder
    // that does not exist fails the encode.
    #[tokio::test]
    async fn a_failed_encode_withdraws_its_encoder_choice_and_a_cancel_does_not() {
        let registry = EncoderRegistry::default();
        let workspace = tempfile::tempdir().expect("tempdir");
        let run = |output: std::path::PathBuf| {
            let mut args = args_8bit("h264");
            args.width = 64;
            args.height = 64;
            args.output_path = output.to_string_lossy().into_owned();
            args
        };

        let state = VideoSinkState::default();
        let mut cancelled = run(workspace.path().join("cancelled.mp4"));
        let plan = plan_for(&registry, &cancelled).await;
        cancelled.finalization_id = plan;
        let intent = encoder_intent(&cancelled).unwrap();
        export_video_sink_start(&state, &registry, &LogBusSlot::new(), cancelled)
            .await
            .expect("start");
        let chosen = registry.cached(intent);
        assert!(chosen.is_some(), "the start cached its choice");
        export_video_sink_cancel(&state).await.expect("cancel");
        assert_eq!(registry.cached(intent), chosen, "a cancel keeps the choice");

        let mut failing = run(workspace.path().join("missing").join("failed.mp4"));
        failing.finalization_id = plan;
        export_video_sink_start(&state, &registry, &LogBusSlot::new(), failing)
            .await
            .expect("start");
        let _ = video_sink_write(&state, vec![0; 64 * 64 * 3 / 2], 0).await;
        export_video_sink_finish(&state)
            .await
            .expect_err("the encode cannot open its output");
        crate::resources::release_test_export_plan(plan);
        assert_eq!(
            registry.cached(intent),
            None,
            "the failed encode withdrew its choice"
        );
    }

    /// The first failure of an encode into `output`: the frame write's when
    /// the encoder had already exited, else finish's.
    async fn first_failure(
        registry: &EncoderRegistry,
        output: std::path::PathBuf,
    ) -> (&'static str, String) {
        let state = VideoSinkState::default();
        let mut args = args_8bit("h264");
        args.software = false;
        args.width = 64;
        args.height = 64;
        args.output_path = output.to_string_lossy().into_owned();
        let plan = plan_for(registry, &args).await;
        args.finalization_id = plan;
        export_video_sink_start(&state, registry, &LogBusSlot::new(), args)
            .await
            .expect("start");
        let failure = match video_sink_write(&state, vec![0; 64 * 64 * 3 / 2], 0).await {
            Err(error) => {
                export_video_sink_cancel(&state).await.expect("cancel");
                ("start", error)
            }
            Ok(()) => (
                "finish",
                export_video_sink_finish(&state)
                    .await
                    .expect_err("the encode cannot open its output"),
            ),
        };
        crate::resources::release_test_export_plan(plan);
        failure
    }

    // A hardware encoder that exits fails as itself, naming the adapter the
    // plan chose and that it is hardware: what the software retry offers
    // itself on. The registry's probe stands in for the GPU; the encode runs
    // the real arguments and fails for real (its output folder is missing).
    #[tokio::test]
    async fn a_failed_hardware_encode_names_its_adapter_and_the_call_that_saw_it() {
        let workspace = tempfile::tempdir().expect("tempdir");
        // Exactly the floor free: room enough, whatever this machine has.
        let _roomy = fault::stand_in::free_space(workspace.path(), fault::DISK_FULL_FLOOR_BYTES);
        let registry = EncoderRegistry::passing(&["h264_nvenc"]);
        let (stage, error) =
            first_failure(&registry, workspace.path().join("missing").join("v.mp4")).await;
        let fault = fault::decoded(&error).expect("a classified failure");
        assert_eq!(fault["error"], "EncoderFailed", "{error}");
        assert_eq!(
            fault["encoder"],
            serde_json::json!({ "engine": "native", "name": "h264_nvenc", "hardware": true })
        );
        assert_eq!(fault["stream"], "video");
        assert_eq!(fault["codec"], "h264");
        assert_eq!(fault["bit_depth"], 8);
        assert_eq!(
            (fault["width"].clone(), fault["height"].clone()),
            (64.into(), 64.into())
        );
        assert_eq!(fault["stage"], stage, "{error}");
        assert_eq!(fault["frames_sent"], if stage == "start" { 0 } else { 1 });
        assert!(fault["detail"]
            .as_str()
            .is_some_and(|d| d.starts_with("ffmpeg ")));
    }

    // A full disk is classified before the encoder, so a full disk never reads
    // as a hardware failure (and never offers the software retry).
    #[tokio::test]
    async fn a_failed_encode_on_a_nearly_full_volume_is_a_full_disk() {
        let workspace = tempfile::tempdir().expect("tempdir");
        let _nearly_full =
            fault::stand_in::free_space(workspace.path(), fault::DISK_FULL_FLOOR_BYTES - 1);
        let registry = EncoderRegistry::passing(&["h264_nvenc"]);
        let folder = workspace.path().join("missing");
        let (_, error) = first_failure(&registry, folder.join("v.mp4")).await;
        let fault = fault::decoded(&error).expect("a classified failure");
        assert_eq!(fault["error"], "DiskFull", "{error}");
        assert_eq!(fault["path"], folder.to_string_lossy().as_ref());
        assert_eq!(fault["free_bytes"], fault::DISK_FULL_FLOOR_BYTES - 1);
    }

    // Unknown codecs are rejected while translating the wire request, before
    // any adapter name can be guessed or any probe can run.
    #[tokio::test]
    async fn start_rejects_vp9_at_8bit() {
        let state = VideoSinkState::default();
        let registry = EncoderRegistry::default();
        let plan = crate::resources::test_export_plan(256);
        let mut args = args_8bit("vp9");
        args.finalization_id = plan;
        let err = export_video_sink_start(&state, &registry, &LogBusSlot::new(), args)
            .await
            .unwrap_err();
        crate::resources::release_test_export_plan(plan);
        let fault = fault::decoded(&err).expect("a classified refusal");
        assert_eq!(fault["error"], "EncoderUnavailable", "{err}");
        assert_eq!(fault["codec"], "vp9", "{err}");
        assert!(
            fault["detail"]
                .as_str()
                .unwrap()
                .contains("invalid encoder intent codec"),
            "unexpected error: {err}"
        );
        assert!(state.0.lock().unwrap().is_none(), "no sink left active");
    }

    // A VAAPI plan needs its device before the rawvideo input and the upload at
    // the end of the chain; without them FFmpeg refuses the software frames.
    #[test]
    fn sink_cmd_args_uploads_frames_for_a_vaapi_plan() {
        let plan = EncoderPlan::for_test(
            "h264_vaapi",
            BitDepth::Eight,
            vec!["-c:v".into(), "h264_vaapi".into()],
        );
        let argv = sink_cmd_args(&args_10bit(), &plan, 2);
        let s: Vec<String> = argv
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        let device = s.iter().position(|a| a == "-vaapi_device").unwrap();
        assert!(device < s.iter().position(|a| a == "-i").unwrap());
        let chain = &s[s.iter().position(|a| a == "-vf").unwrap() + 1];
        assert!(chain.starts_with("setparams=colorspace=bt709"), "{chain}");
        assert!(chain.ends_with(",format=nv12,hwupload"), "{chain}");
    }

    // The sink contributes only the rawvideo input half and output path. The
    // registry plan is appended verbatim, with no sink-side reinterpretation.
    #[test]
    fn sink_cmd_args_joins_raw_input_to_the_resolved_plan() {
        let plan = EncoderPlan::for_test(
            "libx265",
            BitDepth::Ten,
            vec![
                "-c:v".into(),
                "libx265".into(),
                "-profile:v".into(),
                "main10".into(),
                "-color_range".into(),
                "tv".into(),
                "-tag:v".into(),
                "hvc1".into(),
            ],
        );
        let argv = sink_cmd_args(&args_10bit(), &plan, 2);
        let s: Vec<String> = argv
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        // rawvideo input header
        assert!(s.windows(2).any(|w| w[0] == "-f" && w[1] == "rawvideo"));
        assert!(s
            .windows(2)
            .any(|w| w[0] == "-pix_fmt" && w[1] == "yuv420p10le"));
        assert!(s
            .windows(2)
            .any(|w| w[0] == "-video_size" && w[1] == "1920x1080"));
        assert!(s.windows(2).any(|w| w[0] == "-framerate" && w[1] == "30/1"));
        // frame tagging vf + encoder + 10-bit profile + color tags + hvc1 + output
        assert!(s
            .iter()
            .any(|a| a.starts_with("setparams=colorspace=bt709")));
        assert!(s.windows(2).any(|w| w[0] == "-c:v" && w[1] == "libx265"));
        assert!(s
            .windows(2)
            .any(|w| w[0] == "-profile:v" && w[1] == "main10"));
        assert!(s.windows(2).any(|w| w[0] == "-color_range" && w[1] == "tv"));
        assert!(s.windows(2).any(|w| w[0] == "-tag:v" && w[1] == "hvc1"));
        assert_eq!(s.last().unwrap(), "C:/tmp/out.mp4");
        // input marker present exactly once, before the encoder args
        let i_pos = s.iter().position(|a| a == "-i").unwrap();
        let cv_pos = s.iter().position(|a| a == "-c:v").unwrap();
        assert!(i_pos < cv_pos);
    }

    // IPC + empty output_path (no ffmpeg): push frames through video_sink_write,
    // finish, and confirm the counters AND that finish reaps promptly + clears
    // the sink (the direct-reap path with child=None).
    #[tokio::test]
    async fn ipc_write_counts_and_finish_reaps() {
        let state = VideoSinkState::default();
        let registry = EncoderRegistry::default();
        export_video_sink_start(
            &state,
            &registry,
            &LogBusSlot::new(),
            VideoSinkStartArgs {
                width: 64,
                height: 64,
                fps_num: 30,
                fps_den: 1,
                codec: "hevc".into(),
                bitrate: 0,
                cbr: false,
                max_bitrate: None,
                buffer_size: None,
                gop: 30,
                software: false,
                output_path: String::new(),
                pix_fmt: "yuv420p10le".into(),
                crf: None,
                preset: None,
                profile: None,
                finalization_id: 0,
                e2e_stalled_encoder_ms: None,
                e2e_failing_hardware_encoder: false,
                low_memory: false,
            },
        )
        .await
        .expect("start");

        let frame = vec![7u8; 64 * 64 * 3];
        for _ in 0..5 {
            video_sink_write(&state, frame.clone(), 0)
                .await
                .expect("write");
        }

        let stats = export_video_sink_finish(&state).await.expect("finish");
        assert_eq!(stats.frames, 5);
        assert_eq!(stats.bytes, 5 * (64 * 64 * 3) as u64);
        assert!(state.0.lock().unwrap().is_none(), "finish clears the sink");
    }
}
