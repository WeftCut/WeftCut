//! Audio-only export + final mux. The Pixi/WebCodecs worker streams
//! the video temp file; Rust fills in an optional audio temp file and ffmpeg
//! writes the user's output.
//!
//! This module owns only the audio-only export and the final mux
//! tail (always a stream-copy — see `mux_to_file`). Video composition +
//! encode is the renderer's Pixi/WebCodecs worker or the native-encode video
//! sink (`videosink`); ffmpeg here never composites or re-encodes frames.

pub mod cancellation;
mod encoder_registry;
pub(crate) mod fault;
pub mod publication;
pub(crate) use encoder_registry::EncoderRegistry;
pub mod videosink;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use crate::ffmpeg::{ffmpeg_is_installed, Bound};
use anyhow::{Context, Result};

use tokio::io::{AsyncBufReadExt, BufReader};
use uuid::Uuid;

use tracing::{info, warn};

use crate::state::Project;

/// Audio encode parameters passed from the renderer. `sample_rate`/`channels`
/// are `None` to follow the composition. A serde struct so the backend command
/// can take it directly.
#[derive(serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AudioEncodeSpec {
    pub codec: String, // "aac" | "opus"
    pub bitrate: u64,  // bits per second
    pub sample_rate: Option<u32>,
    pub channels: Option<u8>,
}

/// The FFmpeg encoder of an audio codec. AAC is the default; "opus" maps to
/// libopus (MKV-only, enforced renderer-side).
fn audio_encoder(codec: &str) -> &'static str {
    if codec == "opus" {
        "libopus"
    } else {
        "aac"
    }
}

/// Build the `-c:a ... -b:a ...` audio-encode args.
fn audio_encode_args(codec: &str, bitrate_bps: u64) -> Vec<std::ffi::OsString> {
    use std::ffi::OsString;
    let enc = audio_encoder(codec);
    vec![
        "-c:a".into(),
        OsString::from(enc),
        "-b:a".into(),
        bitrate_bps.to_string().into(),
    ]
}

/// Resolve the output channel count. `None` means *follow the composition* —
/// the contract the export dialog's "Follow composition" option and
/// `docs/export.md` both state — so the fallback reads the project, never a
/// literal: a mono composition that fell back to stereo was silent, since
/// ffmpeg upmixes without complaint. A fn so that contract is testable without
/// an ffmpeg roundtrip.
///
/// The clamp is the encode-side invariant, not a preference: the mixer emits
/// stereo and ffmpeg downmixes from it, so nothing outside mono/stereo has a
/// meaning here.
fn target_channels(spec: &AudioEncodeSpec, composition_channels: u8) -> u8 {
    spec.channels.unwrap_or(composition_channels).clamp(1, 2)
}

/// The rates libopus encodes; it refuses any other at encoder open. Twin of
/// `OPUS_SAMPLE_RATES` in src/shared/exportSettings.ts.
const OPUS_SAMPLE_RATES: [u32; 5] = [48_000, 24_000, 16_000, 12_000, 8_000];

/// The rates FFmpeg's native AAC encoder takes (`ffmpeg -h encoder=aac`); it
/// refuses any other at encoder open.
const AAC_SAMPLE_RATES: [u32; 13] = [
    96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000,
    7_350,
];

/// Resolve the output sample rate: the export's, else the composition's, as
/// `target_channels` does. A rate the codec's encoder lacks (Opus at 44.1 kHz,
/// AAC at 50 or 192 kHz, picked or followed from the composition) is written at
/// the mixer's 48 kHz. The conversion has to be chosen here, so it runs in
/// `limiter_args` ahead of the limiter, never in a resampler ffmpeg would add
/// past it.
fn target_sample_rate(spec: &AudioEncodeSpec, composition_rate: u32) -> u32 {
    let requested = spec.sample_rate.unwrap_or(composition_rate);
    let encodable: &[u32] = if spec.codec == "opus" {
        &OPUS_SAMPLE_RATES
    } else {
        &AAC_SAMPLE_RATES
    };
    if encodable.contains(&requested) {
        requested
    } else {
        48_000
    }
}

/// The export limiter's sample-peak ceiling, linear: 20·log10(0.891) = −1.00
/// dBFS. The 1 dB under full scale is headroom for the lossy encoder's
/// overshoot; docs/audio.md § Export mixer states what holds.
const LIMITER_CEILING: f32 = 0.891;

/// The output options between the mixer's 48 kHz stereo f32 stream and the
/// encoder: fold and resample to the file's layout and rate, then limit, so
/// the ceiling holds on the samples the encoder receives. This order is
/// load-bearing: an output `-ac`/`-ar` converts past `-af`, and a fold to mono
/// after the limiter sums two limited channels 3 dB over the ceiling.
///
/// `aformat` makes ffmpeg insert the same resampler (and downmix law) an
/// output `-ac`/`-ar` would. The trailing `-ar` restates the chain's rate and
/// converts nothing; without it ffmpeg would resample past the limiter to a
/// rate the encoder accepts (AAC has no 50 kHz) instead of failing.
/// `level=0` disables alimiter's auto-normalize, which defaults on.
fn limiter_args(sample_rate: u32, channels: u8) -> Vec<std::ffi::OsString> {
    let layout = if channels == 1 { "mono" } else { "stereo" };
    vec![
        "-af".into(),
        format!(
            "aformat=sample_rates={sample_rate}:channel_layouts={layout},\
             alimiter=limit={LIMITER_CEILING}:level=0"
        )
        .into(),
        "-ar".into(),
        sample_rate.to_string().into(),
    ]
}

/// Audio-only export. Produces an audio-only file at `output` (AAC `.m4a` or
/// Opus `.mka`) containing the project's mixed audio. The mix itself happens
/// in Rust (`audio::mix`, sample-accurate over conform PCM); ffmpeg's role is
/// reduced to the encode tail — layout and rate conversion, `alimiter` ceiling
/// (`limiter_args`), AAC/Opus encode. The
/// PixiJS export Worker streams the temp video file; `mux_to_file` combines
/// them. ADR 0019. `resource_plan` is the export's admitted resource plan,
/// which the mix borrows from.
pub async fn export_audio_only_cancellable(
    project: &Project,
    output: &Path,
    audio: &AudioEncodeSpec,
    window_us: Option<(i64, i64)>,
    layer_audio_sources: Option<&HashMap<Uuid, PathBuf>>,
    resource_plan: u32,
    cancellation: &cancellation::ExportCancellation,
) -> Result<bool> {
    mix_and_encode(
        project,
        output,
        audio,
        window_us,
        layer_audio_sources,
        resource_plan,
        cancellation,
    )
    .await
}

/// The EventSink-free core of `export_audio_only`, separated for direct
/// integration testing.
async fn mix_and_encode(
    project: &Project,
    output: &Path,
    audio: &AudioEncodeSpec,
    window_us: Option<(i64, i64)>,
    layer_audio_sources: Option<&HashMap<Uuid, PathBuf>>,
    resource_plan: u32,
    cancellation: &cancellation::ExportCancellation,
) -> Result<bool> {
    use crate::audio::mix::{mix_block, plan_for_project, MIX_BLOCK_FRAMES};

    if !ffmpeg_is_installed() {
        anyhow::bail!(
            "ffmpeg is not installed. Install via `winget install -e --id Gyan.FFmpeg` (Windows), \
             `brew install ffmpeg` (macOS), or your distro's package."
        );
    }

    cancellation.check()?;
    let plan = if crate::audio::retime::needed(project) {
        let empty = HashMap::new();
        let retime_cancel = cancellation.clone();
        let stems = crate::audio::retime::prepare_cancellable(
            project,
            project.root_id,
            layer_audio_sources.unwrap_or(&empty),
            Some(std::sync::Arc::new(move || retime_cancel.is_cancelled())),
        )
        .await?;
        crate::audio::retime::stem_plan(project, stems, window_us)
    } else {
        plan_for_project(project, window_us, layer_audio_sources)
            .map_err(|e| anyhow::anyhow!("{e}"))?
    };
    cancellation.check()?;
    let total_frames = (plan.window_end_frame - plan.window_start_frame).max(0);
    if plan.layers.is_empty() || total_frames == 0 {
        // No audio layers (or an empty window) — produce nothing. The Pixi
        // mux step tolerates a missing audio file by stream-copy muxing
        // video-only.
        warn!("audio-only export: no audio layers in range; skipping ffmpeg");
        return Ok(false);
    }

    let target_sr = target_sample_rate(audio, project.root().sample_rate);
    let target_ch = target_channels(audio, project.root().channels);

    // Create the output's parent dir if missing. Audio-only export sends this
    // straight to the dialog's location (defaults to `<workspace>/output`,
    // which may not exist on first export) rather than a temp file. Without
    // this, ffmpeg can't open the output and exits at once — surfacing only as
    // a broken-pipe on the PCM stdin write. Mirrors `mux_export`.
    if let Some(parent) = output.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("create output dir {}", parent.display()))?;
        }
    }

    // Borrowed from the export's admitted plan, never a fresh claim: a fresh
    // one queued behind a running derivative and failed busy after 15 s,
    // while the export itself already held its admission.
    let _resources = crate::resources::export_audio(resource_plan).map_err(anyhow::Error::msg)?;
    let mut cmd = crate::ffmpeg::command(Bound::watchdog());
    cmd.args(["-y", "-hide_banner", "-nostats"])
        .args(["-f", "f32le", "-ar", "48000", "-ac", "2", "-i", "-"])
        .args(limiter_args(target_sr, target_ch));
    for arg in audio_encode_args(&audio.codec, audio.bitrate) {
        cmd.arg(arg);
    }
    cmd.args(["-threads", &crate::resources::task_threads().to_string()])
        .arg(output);
    cmd.media_on_stdin()
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    info!("audio mix+encode starting → {}", output.display());
    let mut child = cmd.spawn().context("spawn ffmpeg")?;
    let mut stdin = child.take_stdin().context("take ffmpeg stdin")?;
    let stderr = child.take_stderr().context("take ffmpeg stderr")?;
    let stderr_task = tokio::spawn(async move {
        let mut reader = BufReader::new(stderr).lines();
        let mut tail: Vec<String> = Vec::new();
        while let Ok(Some(line)) = reader.next_line().await {
            tail.push(line);
            if tail.len() > 50 {
                tail.remove(0);
            }
        }
        tail.join("\n")
    });

    // The mixer is synchronous file I/O — run it on a blocking thread and
    // feed blocks through a channel to the async stdin writer.
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<f32>>(4);
    let mix_cancel = cancellation.clone();
    let mix_task = tokio::task::spawn_blocking(move || -> Result<()> {
        let mut readers = plan
            .layers
            .iter()
            .map(|l| crate::audio::conform_reader::ConformReader::open(&l.conform_path))
            .collect::<Result<Vec<_>>>()?;
        let mut done: i64 = 0;
        while done < total_frames {
            mix_cancel.check()?;
            let frames = MIX_BLOCK_FRAMES.min((total_frames - done) as usize);
            let mut out = vec![0f32; frames * 2];
            mix_block(
                &plan,
                &mut readers,
                plan.window_start_frame + done,
                frames,
                &mut out,
            )?;
            if tx.blocking_send(out).is_err() {
                break; // ffmpeg died; the stderr tail reports below
            }
            done += frames as i64;
        }
        Ok(())
    });

    use tokio::io::AsyncWriteExt;
    loop {
        let block = tokio::select! {
            _ = cancellation.cancelled() => break,
            block = rx.recv() => match block { Some(block) => block, None => break },
        };
        let mut bytes = Vec::with_capacity(block.len() * 4);
        for sample in &block {
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        let result = tokio::select! {
            _ = cancellation.cancelled() => break,
            result = stdin.write_all(&bytes) => result,
        };
        if let Err(e) = result {
            warn!("ffmpeg stdin write failed: {e}");
            break;
        }
    }
    // Closing the receiver releases a mixer blocked in blocking_send. Always
    // join it and reap ffmpeg before returning either failure or cancellation.
    drop(rx);
    drop(stdin);
    let mixer_result = mix_task.await.context("join mixer");
    let waited = tokio::select! {
        _ = cancellation.cancelled() => child.stop().await,
        status = child.wait() => status,
    };
    let encode = fault::Encode {
        stream: fault::Stream::Audio,
        encoder: fault::Encoder::native(audio_encoder(&audio.codec), false),
        codec: audio.codec.clone(),
        bit_depth: None,
        width: None,
        height: None,
        output: output.to_path_buf(),
    };
    let status = match waited {
        Ok(status) => status,
        Err(error) => {
            cancellation.check()?;
            let stage = if crate::ffmpeg::is_stalled(&error) {
                fault::Stage::Stalled
            } else {
                fault::Stage::Encode
            };
            return Err(encode
                .failed(stage, None, format!("await ffmpeg: {error}"))
                .into());
        }
    };
    let stderr_tail = stderr_task.await.unwrap_or_default();
    cancellation.check()?;
    mixer_result??;
    if !status.success() {
        warn!(
            "ffmpeg exited with {}\nstderr tail:\n{}",
            status, stderr_tail
        );
        let tail = stderr_tail
            .lines()
            .rev()
            .take(8)
            .collect::<Vec<_>>()
            .join("\n");
        let detail = format!("ffmpeg exited {status}. Tail:\n{tail}");
        return Err(encode.failed(fault::Stage::Encode, None, detail).into());
    }
    info!("audio mix+encode complete → {}", output.display());
    Ok(true)
}

/// Build the ffmpeg argv for `mux_to_file`. Extracted out of the async
/// fn so the omit-`-i audio`-when-missing decision is unit-testable
/// without shelling out to ffmpeg.
fn mux_args(video_path: &Path, audio_path: &Path, output: &Path) -> Vec<std::ffi::OsString> {
    use std::ffi::OsString;
    let mut args: Vec<OsString> = vec![
        "-y".into(),
        "-hide_banner".into(),
        "-nostats".into(),
        "-i".into(),
        video_path.into(),
    ];
    if audio_path.exists() {
        args.push("-i".into());
        args.push(audio_path.into());
    }
    args.push("-c".into());
    args.push("copy".into());
    args.push(output.into());
    args
}

/// Stream-copy mux of one video file (+ optional audio) into the chosen
/// output container. Runs `ffmpeg -y -i video [-i audio] -c copy out`. When
/// `audio_path` doesn't exist the audio input is omitted — taken on
/// projects with no audio layers, where `export_audio_only` returns
/// without producing anything.
#[allow(clippy::too_many_arguments)]
pub async fn mux_to_file(
    video_path: &Path,
    audio_path: &Path,
    output: &Path,
    finalization_id: u32,
    audio_required: bool,
    staging_output: bool,
    cancellation: &cancellation::ExportCancellation,
    events: &dyn crate::events::EventSink,
) -> Result<()> {
    cancellation.check()?;
    if !ffmpeg_is_installed() {
        anyhow::bail!("ffmpeg is not installed");
    }
    let has_audio = audio_path.exists();
    if audio_required && !has_audio {
        anyhow::bail!("The encoded audio file is missing; cannot finish this export");
    }
    let waited = std::sync::atomic::AtomicBool::new(false);
    let _continuation = tokio::select! {
        _ = cancellation.cancelled() => anyhow::bail!("export cancelled"),
        permit = crate::resources::continue_finalization(finalization_id, |holders| {
            waited.store(true, std::sync::atomic::Ordering::Relaxed);
            events.emit(
                crate::events::EVENT_EXPORT_MUX_WAIT,
                serde_json::json!({ "waiting": true, "holders": holders }),
            );
        }) => permit.map_err(anyhow::Error::msg)?,
    };
    if waited.load(std::sync::atomic::Ordering::Relaxed) {
        events.emit(
            crate::events::EVENT_EXPORT_MUX_WAIT,
            serde_json::json!({ "waiting": false }),
        );
    }
    let mut cmd = crate::ffmpeg::command(Bound::watchdog());
    // Write beside the destination so committing is atomic on the same volume.
    // A failed mux must not truncate an existing user file or leave a partial
    // file that looks like a completed export. TempPath drops the open handle
    // before ffmpeg uses it, including on Windows.
    let parent = output
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let suffix = format!(
        ".{}",
        output.extension().and_then(|s| s.to_str()).unwrap_or("mp4")
    );
    let staged = if staging_output {
        None
    } else {
        Some(
            tempfile::Builder::new()
                .prefix(".weftcut-export-")
                .suffix(&suffix)
                .tempfile_in(parent)
                .context("create staged export")?
                .into_temp_path(),
        )
    };
    let target = staged.as_deref().unwrap_or(output);
    cmd.args(mux_args(video_path, audio_path, target));
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if has_audio {
        info!(
            "ffmpeg mux: {} + {} → {}",
            video_path.display(),
            audio_path.display(),
            output.display()
        );
    } else {
        info!(
            "ffmpeg mux (video-only, no audio track): {} → {}",
            video_path.display(),
            output.display()
        );
    }
    let mut child = cmd.spawn().context("spawn ffmpeg mux")?;
    let stderr = child.take_stderr().context("take ffmpeg stderr")?;
    let stderr_task = tokio::spawn(async move {
        let mut reader = BufReader::new(stderr).lines();
        let mut tail: Vec<String> = Vec::new();
        while let Ok(Some(line)) = reader.next_line().await {
            tail.push(line);
            if tail.len() > 50 {
                tail.remove(0);
            }
        }
        tail.join("\n")
    });
    let status = tokio::select! {
        _ = cancellation.cancelled() => child.stop().await,
        status = child.wait() => status,
    }
    .context("await ffmpeg mux")?;
    let stderr_tail = stderr_task.await.unwrap_or_default();
    cancellation.check()?;
    if !status.success() {
        let tail = stderr_tail
            .lines()
            .rev()
            .take(8)
            .collect::<Vec<_>>()
            .join("\n");
        let detail = format!("ffmpeg mux exited {status}. Tail:\n{tail}");
        // A stream copy has no encoder to blame: only a full disk has a kind.
        return Err(match fault::disk_full(target, &detail) {
            Some(full) => full.into(),
            None => anyhow::Error::msg(detail),
        });
    }
    if let Some(staged) = staged {
        staged
            .persist(output)
            .map_err(|e| e.error)
            .context("save completed export")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::mux_args;

    #[test]
    fn audio_encode_args_aac_and_opus() {
        let aac = super::audio_encode_args("aac", 192_000);
        let a: Vec<String> = aac
            .iter()
            .map(|x| x.to_string_lossy().into_owned())
            .collect();
        assert_eq!(a, vec!["-c:a", "aac", "-b:a", "192000"]);

        let opus = super::audio_encode_args("opus", 128_000);
        let o: Vec<String> = opus
            .iter()
            .map(|x| x.to_string_lossy().into_owned())
            .collect();
        assert_eq!(o, vec!["-c:a", "libopus", "-b:a", "128000"]);
    }

    #[test]
    fn target_channels_follows_the_composition_when_unset() {
        let spec = |channels| super::AudioEncodeSpec {
            codec: "aac".into(),
            bitrate: 192_000,
            sample_rate: None,
            channels,
        };

        // `None` follows the composition — mono included. This is the case a
        // hardcoded stereo fallback overrode silently, and it is the whole
        // reason this fn exists.
        assert_eq!(super::target_channels(&spec(None), 1), 1);
        assert_eq!(super::target_channels(&spec(None), 2), 2);

        // An explicit choice outranks the composition, in both directions.
        assert_eq!(super::target_channels(&spec(Some(1)), 2), 1);
        assert_eq!(super::target_channels(&spec(Some(2)), 1), 2);

        // Neither source can widen the encode past what the mixer feeds it.
        assert_eq!(super::target_channels(&spec(Some(6)), 2), 2);
        assert_eq!(super::target_channels(&spec(None), 0), 1);
    }

    #[test]
    fn target_sample_rate_holds_each_codec_to_rates_its_encoder_takes() {
        let spec = |codec: &str, sample_rate| super::AudioEncodeSpec {
            codec: codec.into(),
            bitrate: 128_000,
            sample_rate,
            channels: None,
        };
        let rate = super::target_sample_rate;

        // A rate libopus encodes is kept, picked or followed.
        for r in super::OPUS_SAMPLE_RATES {
            assert_eq!(rate(&spec("opus", Some(r)), 44_100), r);
            assert_eq!(rate(&spec("opus", None), r), r);
        }
        // Any other is written at the mixer's 48 kHz, picked or followed.
        for r in [44_100, 32_000, 22_050, 11_025, 96_000] {
            assert_eq!(rate(&spec("opus", Some(r)), 24_000), 48_000, "picked {r}");
            assert_eq!(rate(&spec("opus", None), r), 48_000, "followed {r}");
        }
        // A rate AAC encodes is kept, picked or followed.
        for r in super::AAC_SAMPLE_RATES {
            assert_eq!(rate(&spec("aac", Some(r)), 24_000), r);
            assert_eq!(rate(&spec("aac", None), r), r);
        }
        // Any other is written at the mixer's 48 kHz, picked or followed.
        for r in [50_000, 192_000, 176_400, 20_000] {
            assert_eq!(rate(&spec("aac", Some(r)), 24_000), 48_000, "picked {r}");
            assert_eq!(rate(&spec("aac", None), r), 48_000, "followed {r}");
        }
    }

    /// `limiter_args` as strings, split into the `-af` chain's filters (in
    /// order, each as its name and `key=value` options) and every other option.
    /// ffmpeg applies an output `-ar`/`-ac` at the encoder's input wherever it
    /// sits on the command line, so "every other option" is all of them.
    #[allow(clippy::type_complexity)]
    fn limiter_stages(sample_rate: u32, channels: u8) -> (Vec<(String, Vec<String>)>, Vec<String>) {
        let mut args: Vec<String> = super::limiter_args(sample_rate, channels)
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        let af = args
            .iter()
            .position(|a| a == "-af")
            .expect("a filter chain");
        let chain = args.remove(af + 1);
        args.remove(af);
        let filters = chain
            .split(',')
            .map(|f| {
                let (name, opts) = f.split_once('=').unwrap_or((f, ""));
                (
                    name.to_owned(),
                    opts.split(':').map(str::to_owned).collect(),
                )
            })
            .collect();
        (filters, args)
    }

    #[test]
    fn the_limiter_is_the_last_stage_before_the_encoder() {
        // An Opus export at a rate libopus lacks converts in the same chain.
        for (codec, requested, channels, layout) in [
            ("aac", 48_000u32, 1u8, "mono"),
            ("aac", 44_100, 1, "mono"),
            ("aac", 44_100, 2, "stereo"),
            ("aac", 48_000, 2, "stereo"),
            ("opus", 44_100, 2, "stereo"),
            ("opus", 22_050, 1, "mono"),
        ] {
            let spec = super::AudioEncodeSpec {
                codec: codec.into(),
                bitrate: 128_000,
                sample_rate: Some(requested),
                channels: Some(channels),
            };
            let rate = super::target_sample_rate(&spec, requested);
            let (filters, options) = limiter_stages(rate, channels);
            let case = format!("{codec} {rate} Hz, {layout}: {filters:?} {options:?}");
            let (last, ahead) = filters.split_last().expect("a filter");
            assert_eq!(last.0, "alimiter", "the limiter ends the chain; {case}");
            let converts_ahead = |opt: String| ahead.iter().any(|(_, opts)| opts.contains(&opt));
            assert!(
                converts_ahead(format!("sample_rates={rate}")),
                "the rate conversion runs ahead of the limiter; {case}"
            );
            assert!(
                converts_ahead(format!("channel_layouts={layout}")),
                "the channel fold runs ahead of the limiter; {case}"
            );
            assert!(
                !options.iter().any(|o| o == "-ac"),
                "no channel conversion past the limiter; {case}"
            );
            for pair in options.windows(2).filter(|p| p[0] == "-ar") {
                assert_eq!(
                    pair[1],
                    rate.to_string(),
                    "an output rate past the limiter only restates the chain's; {case}"
                );
            }
        }
    }

    /// The product's chain run by ffmpeg on an in-phase stereo tone 6 dB over
    /// full scale, written as raw PCM: the samples read back are the limiter's
    /// own, in the layout and rate the encoder receives. A fold to mono after
    /// the limiter would raise that peak 3 dB over the ceiling.
    #[test]
    fn the_limiter_holds_its_ceiling_in_the_encoded_layout_and_rate() {
        let tmp = TempDir::new().unwrap();
        let input = tmp.path().join("hot.f32");
        let in_rate = 48_000usize; // the mixer's rate, one second of it
        let amplitude = 2.0f32;
        let mut bytes = Vec::with_capacity(in_rate * 2 * 4);
        for i in 0..in_rate {
            let phase = std::f32::consts::TAU * 997.0 * i as f32 / in_rate as f32;
            let s = (amplitude * phase.sin()).to_le_bytes();
            bytes.extend_from_slice(&s);
            bytes.extend_from_slice(&s);
        }
        std::fs::write(&input, &bytes).unwrap();

        for (rate, channels) in [(48_000u32, 1u8), (44_100, 1), (44_100, 2)] {
            let out = std::process::Command::new(crate::ffmpeg::ffmpeg_path())
                .args(["-hide_banner", "-loglevel", "error"])
                .args(["-f", "f32le", "-ar", "48000", "-ac", "2", "-i"])
                .arg(&input)
                .args(super::limiter_args(rate, channels))
                .args(["-c:a", "pcm_f32le", "-f", "f32le", "-"])
                .output()
                .expect("run the limiter chain");
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            let samples: Vec<f32> = out
                .stdout
                .as_chunks::<4>()
                .0
                .iter()
                .map(|b| f32::from_le_bytes(*b))
                .collect();
            let case = format!("{rate} Hz, {channels} ch");
            // One second in, so one second of frames out at the target rate.
            // The nearest wrong outputs are off by 2x (the other layout) or by
            // 48/44.1 (the other rate); 1% sits well inside both.
            let seconds = samples.len() as f64 / f64::from(channels) / f64::from(rate);
            assert!(
                (seconds - 1.0).abs() < 0.01,
                "{case}: the chain emits the target layout and rate, read {seconds} s"
            );
            let peak = samples.iter().fold(0f32, |m, s| m.max(s.abs()));
            assert!(
                peak <= super::LIMITER_CEILING,
                "{case}: sample peak {peak} passes the ceiling {}",
                super::LIMITER_CEILING
            );
            assert!(
                peak > super::LIMITER_CEILING / 2.0,
                "{case}: the limiter held the tone near its ceiling rather than silencing it, peak {peak}"
            );
        }
    }

    use tempfile::TempDir;

    /// A one-second project of two overlapping flat mono conform layers (0.3
    /// and 0.2), their conforms written under `dir`.
    fn two_layer_project(dir: &std::path::Path) -> crate::state::Project {
        use crate::audio::conform_reader::write_vconf;
        use crate::state::{
            animated::Animated,
            audio_role::AudioRole,
            decode_route::DecodeRoute,
            layer::{AudioParams, Layer, LayerParams},
            media::{MediaItem, MediaKind, MediaMetadata},
            project::Project,
            track::Track,
        };
        use chrono::Utc;
        use uuid::Uuid;

        let n = 48_000usize; // 1 s
        let c1 = dir.join("a.conform");
        let c2 = dir.join("b.conform");
        write_vconf(&c1, 1, &vec![0.3f32; n]);
        write_vconf(&c2, 1, &vec![0.2f32; n]);

        let mk_media = |id: Uuid, conform: &std::path::Path| MediaItem {
            id,
            label: Some("tone".into()),
            path_abs: "/m/tone.wav".into(),
            path_rel: None,
            kind: MediaKind::Audio,
            metadata: MediaMetadata {
                duration_us: Some(1_000_000),
                video: None,
                audio: None,
                ..Default::default()
            },
            decode_route: DecodeRoute::Bypass,
            waveform_path: None,
            conform_path: Some(conform.to_path_buf()),
            thumbnails_dir: None,
            file_hash_blake3: "0".into(),
            file_size: 0,
            file_mtime: 0,
            imported_at: Utc::now(),
        };
        let mk_layer = |id: Uuid, media: Uuid| Layer {
            id,
            label: None,
            t_start_us: 0,
            t_end_us: 1_000_000,
            enabled: true,
            locked: false,
            metadata: imbl::HashMap::new(),
            params: LayerParams::Audio(AudioParams {
                timing: Default::default(),
                media,
                src_in_us: 0,
                src_out_us: 1_000_000,
                gain_db: Animated::Static(0.0),
                pan: Animated::Static(0.0),
                fade_in_us: 0,
                fade_out_us: 0,
                mute: false,
                role: AudioRole::Dialogue,
            }),
            effects: vec![],
        };

        let m1 = Uuid::parse_str("01900000-0000-7000-8000-0000000000d1").unwrap();
        let m2 = Uuid::parse_str("01900000-0000-7000-8000-0000000000d2").unwrap();
        let mut p = Project::new_blank("mix-roundtrip");
        p.root_mut().duration_us = 1_000_000;
        p.media_pool.insert(m1, mk_media(m1, &c1));
        p.media_pool.insert(m2, mk_media(m2, &c2));
        p.root_mut().tracks.push_back(Track {
            id: Uuid::parse_str("01900000-0000-7000-8000-0000000000d3").unwrap(),
            label: None,
            enabled: true,
            locked: false,
            muted: false,
            solo: false,
            removable: true,
            role: None,
            transient: false,
            height_px: 48,
            layers: imbl::vector![
                mk_layer(
                    Uuid::parse_str("01900000-0000-7000-8000-0000000000d4").unwrap(),
                    m1
                ),
                mk_layer(
                    Uuid::parse_str("01900000-0000-7000-8000-0000000000d5").unwrap(),
                    m2
                )
            ],
        });
        p
    }

    /// End-to-end over the Rust mixer + ffmpeg encode tail: two overlapping
    /// flat mono conform layers (0.3 + 0.2) mix to (0.5·cos(π/4)) per
    /// channel, encode to AAC, decode back, and the mid-file peak must land
    /// nearer the analytic value than any wrong mix it could be mistaken for.
    /// Needs the ffmpeg the crate resolves.
    #[tokio::test]
    async fn mix_and_encode_two_layer_roundtrip() {
        let tmp = TempDir::new().unwrap();
        let p = two_layer_project(tmp.path());

        // Output into a not-yet-created nested dir: `mix_and_encode` must create
        // the output dir.
        let out = tmp.path().join("nested").join("output").join("mix.m4a");
        let spec = super::AudioEncodeSpec {
            codec: "aac".into(),
            bitrate: 192_000,
            sample_rate: Some(48_000),
            channels: Some(2),
        };
        let plan = crate::resources::test_export_plan(crate::resources::EXPORT_AUDIO_MIX_MIB);
        let produced = super::mix_and_encode(
            &p,
            &out,
            &spec,
            None,
            None,
            plan,
            &super::cancellation::ExportCancellation::default(),
        )
        .await
        .expect("mix_and_encode");
        crate::resources::release_test_export_plan(plan);
        assert!(
            produced,
            "two audio layers in range -> should produce a file"
        );
        assert!(
            out.parent().unwrap().is_dir(),
            "the missing output dir is created"
        );
        assert!(out.is_file() && std::fs::metadata(&out).unwrap().len() > 0);

        let probed = std::process::Command::new(crate::ffmpeg::ffprobe_path())
            .args(["-v", "error", "-select_streams", "a:0"])
            .args(["-show_entries", "stream=channels,sample_rate"])
            .args(["-of", "json"])
            .arg(&out)
            .output()
            .expect("probe the encode");
        assert!(probed.status.success());
        let stream: serde_json::Value = serde_json::from_slice(&probed.stdout).unwrap();
        assert_eq!(stream["streams"][0]["channels"], 2, "{stream}");
        assert_eq!(stream["streams"][0]["sample_rate"], "48000", "{stream}");

        // Decode back to f32 and inspect the middle 50% (skips AAC priming
        // and end padding).
        let decoded = std::process::Command::new(crate::ffmpeg::ffmpeg_path())
            .args(["-hide_banner", "-loglevel", "error", "-i"])
            .arg(&out)
            .args(["-f", "f32le", "-ac", "2", "-ar", "48000", "-"])
            .output()
            .expect("decode back");
        assert!(decoded.status.success());
        let bytes = decoded.stdout;
        let total = bytes.len() / 4;
        let q = total / 4;
        let mut peak = 0f32;
        for i in q..(3 * q) {
            let s = f32::from_le_bytes(bytes[i * 4..i * 4 + 4].try_into().unwrap());
            peak = peak.max(s.abs());
        }
        let pan = std::f32::consts::FRAC_PI_4.cos();
        let expect = 0.5 * pan;
        // The nearest wrong outcome is alimiter auto-levelling (its default),
        // which scales the output by 1/limit; the others (one layer only:
        // 0.3·pan, unpanned: 0.5) sit further away. Half that gap tells the
        // right mix from all of them.
        let tolerance = (expect / super::LIMITER_CEILING - expect) / 2.0;
        assert!(
            (peak - expect).abs() < tolerance,
            "decoded mid-file peak {peak}, expected {expect} ± {tolerance}"
        );
    }

    /// The mix of `two_layer_project` encoded as AAC into `out`.
    async fn mix_into(out: &std::path::Path) -> anyhow::Result<bool> {
        let tmp = TempDir::new().unwrap();
        let p = two_layer_project(tmp.path());
        let spec = super::AudioEncodeSpec {
            codec: "aac".into(),
            bitrate: 192_000,
            sample_rate: Some(48_000),
            channels: Some(2),
        };
        let plan = crate::resources::test_export_plan(crate::resources::EXPORT_AUDIO_MIX_MIB);
        let result = super::mix_and_encode(
            &p,
            out,
            &spec,
            None,
            None,
            plan,
            &super::cancellation::ExportCancellation::default(),
        )
        .await;
        crate::resources::release_test_export_plan(plan);
        result
    }

    // The audio encode tail failing is the audio encoder failing, named; on a
    // nearly full volume it is the disk. Real ffmpeg: an output whose
    // extension names no container fails it.
    #[tokio::test]
    async fn a_failed_audio_encode_names_the_audio_encoder_unless_the_disk_is_full() {
        let tmp = TempDir::new().unwrap();
        let out = tmp.path().join("mix.not-a-container");
        let roomy =
            super::fault::stand_in::free_space(tmp.path(), super::fault::DISK_FULL_FLOOR_BYTES);
        let error = format!("{:#}", mix_into(&out).await.unwrap_err());
        drop(roomy);
        let fault = super::fault::decoded(&error).expect("a classified failure");
        assert_eq!(fault["error"], "EncoderFailed", "{error}");
        assert_eq!(fault["stream"], "audio");
        assert_eq!(
            fault["encoder"],
            serde_json::json!({ "engine": "native", "name": "aac", "hardware": false })
        );
        assert_eq!(fault["codec"], "aac");

        let _nearly_full =
            super::fault::stand_in::free_space(tmp.path(), super::fault::DISK_FULL_FLOOR_BYTES - 1);
        let error = format!("{:#}", mix_into(&out).await.unwrap_err());
        let fault = super::fault::decoded(&error).expect("a classified failure");
        assert_eq!(fault["error"], "DiskFull", "{error}");
        assert_eq!(fault["path"], tmp.path().to_string_lossy().as_ref());
    }

    // A mux is a stream copy: its failure has no encoder to name, so only a
    // full disk gives it a kind. Real ffmpeg: the video input is not a video.
    #[tokio::test]
    async fn a_failed_mux_is_a_full_disk_only_on_a_nearly_full_volume() {
        let tmp = TempDir::new().unwrap();
        let video = tmp.path().join("v.mp4");
        std::fs::write(&video, b"not a video").unwrap();
        let output = tmp.path().join(".weftcut-export-staged.mp4");
        let mux = || async {
            let plan = crate::resources::test_export_plan(256);
            let result = super::mux_to_file(
                &video,
                &tmp.path().join("none.m4a"),
                &output,
                plan,
                false,
                true,
                &super::cancellation::ExportCancellation::default(),
                &crate::events::VecEventSink::new(),
            )
            .await;
            crate::resources::release_test_export_plan(plan);
            format!("{:#}", result.unwrap_err())
        };
        let roomy =
            super::fault::stand_in::free_space(tmp.path(), super::fault::DISK_FULL_FLOOR_BYTES);
        let error = mux().await;
        drop(roomy);
        assert!(super::fault::decoded(&error).is_none(), "{error}");
        assert!(error.starts_with("ffmpeg mux exited"), "{error}");

        let _nearly_full =
            super::fault::stand_in::free_space(tmp.path(), super::fault::DISK_FULL_FLOOR_BYTES - 1);
        let error = mux().await;
        let fault = super::fault::decoded(&error).expect("a classified failure");
        assert_eq!(fault["error"], "DiskFull", "{error}");
        assert_eq!(fault["path"], tmp.path().to_string_lossy().as_ref());
    }

    /// The input rate libopus recorded in the file's OpusHead (RFC 7845 §5.1:
    /// u32 LE at byte 12): the rate the encoder was fed. ffprobe reports 48000
    /// for every Opus stream whatever rate was encoded, so it cannot tell a
    /// 24 kHz encode from a 48 kHz one.
    fn opus_head_input_rate(file: &std::path::Path) -> u32 {
        let bytes = std::fs::read(file).unwrap();
        let at = bytes
            .windows(8)
            .position(|w| w == b"OpusHead")
            .expect("an OpusHead in the file");
        u32::from_le_bytes(bytes[at + 12..at + 16].try_into().unwrap())
    }

    /// libopus encodes only 48, 24, 16, 12 and 8 kHz and refuses any other
    /// rate at encoder open. An Opus export asked for another rate, picked in
    /// the dialog (44.1 kHz) or followed from the composition, is written at
    /// the mixer's 48 kHz instead of failing; a rate libopus takes is kept.
    /// Runs the product's whole encode tail through the ffmpeg the crate
    /// resolves.
    #[tokio::test]
    async fn an_opus_export_is_written_at_a_rate_libopus_encodes() {
        let tmp = TempDir::new().unwrap();
        let mut p = two_layer_project(tmp.path());
        // (picked in the dialog, the composition's rate, the rate encoded)
        for (picked, composition, encoded) in [
            (Some(44_100u32), 48_000u32, 48_000u32),
            (None, 44_100, 48_000),
            (None, 22_050, 48_000),
            (None, 32_000, 48_000),
            (Some(48_000), 44_100, 48_000),
            (None, 24_000, 24_000),
            (None, 16_000, 16_000),
            (None, 12_000, 12_000),
            (None, 8_000, 8_000),
        ] {
            p.root_mut().sample_rate = composition;
            let case = format!("picked {picked:?}, composition {composition} Hz");
            let out = tmp.path().join(format!("{picked:?}-{composition}.mka"));
            let spec = super::AudioEncodeSpec {
                codec: "opus".into(),
                bitrate: 128_000,
                sample_rate: picked,
                channels: Some(2),
            };
            let plan = crate::resources::test_export_plan(crate::resources::EXPORT_AUDIO_MIX_MIB);
            let produced = super::mix_and_encode(
                &p,
                &out,
                &spec,
                None,
                None,
                plan,
                &super::cancellation::ExportCancellation::default(),
            )
            .await;
            crate::resources::release_test_export_plan(plan);
            match produced {
                Ok(true) => {}
                other => panic!("{case}: the export fails: {other:?}"),
            }
            assert_eq!(opus_head_input_rate(&out), encoded, "{case}");
        }
    }

    /// FFmpeg's AAC encoder refuses a rate outside `AAC_SAMPLE_RATES` at
    /// encoder open, and a composition's rate is any integer an agent set. An
    /// AAC export that follows a composition at such a rate is written at the
    /// mixer's 48 kHz instead of failing; a rate AAC takes is kept. Runs the
    /// product's whole encode tail through the ffmpeg the crate resolves.
    #[tokio::test]
    async fn an_aac_export_is_written_at_a_rate_aac_encodes() {
        let tmp = TempDir::new().unwrap();
        let mut p = two_layer_project(tmp.path());
        // (the composition's rate, the rate encoded)
        for (composition, encoded) in [
            (192_000u32, 48_000u32),
            (50_000, 48_000),
            (44_100, 44_100),
            (22_050, 22_050),
        ] {
            p.root_mut().sample_rate = composition;
            let case = format!("composition {composition} Hz");
            let out = tmp.path().join(format!("{composition}.m4a"));
            let spec = super::AudioEncodeSpec {
                codec: "aac".into(),
                bitrate: 128_000,
                sample_rate: None,
                channels: Some(2),
            };
            let plan = crate::resources::test_export_plan(crate::resources::EXPORT_AUDIO_MIX_MIB);
            let produced = super::mix_and_encode(
                &p,
                &out,
                &spec,
                None,
                None,
                plan,
                &super::cancellation::ExportCancellation::default(),
            )
            .await;
            crate::resources::release_test_export_plan(plan);
            match produced {
                Ok(true) => {}
                other => panic!("{case}: the export fails: {other:?}"),
            }
            let probed = std::process::Command::new(crate::ffmpeg::ffprobe_path())
                .args(["-v", "error", "-select_streams", "a:0"])
                .args(["-show_entries", "stream=sample_rate", "-of", "json"])
                .arg(&out)
                .output()
                .expect("probe the encode");
            let stream: serde_json::Value = serde_json::from_slice(&probed.stdout).unwrap();
            assert_eq!(
                stream["streams"][0]["sample_rate"],
                encoded.to_string(),
                "{case}: {stream}"
            );
        }
    }

    /// Regression for the no-audio export path: `mux_to_file` must NOT
    /// pass `-i audio_path` to ffmpeg when the audio file doesn't exist.
    /// Projects with no audio layers (where `export_audio_only` early-returns
    /// without writing an audio temp file) would otherwise fail at the mux
    /// step with "No such file or directory".
    #[test]
    fn mux_args_omits_audio_input_when_audio_missing() {
        let tmp = TempDir::new().unwrap();
        let video = tmp.path().join("v.mp4");
        std::fs::write(&video, b"").unwrap();
        let audio_missing = tmp.path().join("does-not-exist.m4a");
        let output = tmp.path().join("o.mp4");

        let argv: Vec<String> = mux_args(&video, &audio_missing, &output)
            .iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();

        assert_eq!(
            argv.iter().filter(|a| *a == "-i").count(),
            1,
            "expected exactly one `-i` input (video-only), got argv: {argv:?}"
        );
        let audio_missing_str = audio_missing.to_string_lossy().into_owned();
        assert!(
            !argv.contains(&audio_missing_str),
            "missing audio path must not appear in argv: {argv:?}"
        );
        let video_str = video.to_string_lossy().into_owned();
        let output_str = output.to_string_lossy().into_owned();
        assert!(argv.contains(&video_str), "video path missing: {argv:?}");
        assert!(argv.contains(&output_str), "output path missing: {argv:?}");
    }

    #[test]
    fn mux_args_includes_audio_input_when_audio_present() {
        let tmp = TempDir::new().unwrap();
        let video = tmp.path().join("v.mp4");
        let audio = tmp.path().join("a.m4a");
        std::fs::write(&video, b"").unwrap();
        std::fs::write(&audio, b"").unwrap();
        let output = tmp.path().join("o.mp4");

        let argv: Vec<String> = mux_args(&video, &audio, &output)
            .iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();

        assert_eq!(
            argv.iter().filter(|a| *a == "-i").count(),
            2,
            "expected two `-i` inputs (video + audio), got argv: {argv:?}"
        );
        assert!(
            argv.contains(&video.to_string_lossy().into_owned()),
            "video path missing: {argv:?}"
        );
        assert!(
            argv.contains(&audio.to_string_lossy().into_owned()),
            "audio path missing: {argv:?}"
        );
    }
}
