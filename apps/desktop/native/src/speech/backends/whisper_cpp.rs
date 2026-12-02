//! whisper.cpp backend — local, offline, one-shot CLI sidecar (STT only).
//!
//! Drives the upstream `whisper-cli` binary (the renamed `main`) over the same
//! 16 kHz mono WAV the cloud path produces, via the shared [`SidecarRun`]
//! helper. Two output styles, chosen from the request's `want_word_timing`:
//!
//! - `true`  → `-ojf` (output-json-full) → a `<prefix>.json` file with per-token
//!   millisecond `offsets` → [`RawTranscript::WhisperJson`] → exact word times.
//! - `false` → `-osrt` → a `<prefix>.srt` file → [`RawTranscript::Srt`] →
//!   interpolated word times.
//!
//! The `whisper-cli` arg contract is owned and unit-tested at [`build_args`] —
//! an end-to-end run against a real binary is a manual check, never CI.
//!
//! Model provisioning (bundle vs download vs user-path) is out of scope — v1 is
//! a user-provided binary + model path from the Settings UI config.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use async_trait::async_trait;

use crate::compute_jobs::{ignore_model_phase, ModelObserver, ModelPhase};
use crate::inference_files::InferenceFiles;

use crate::speech::backends::sidecar::{scaled_timeout, DevicePin, OutputSink, SidecarRun};
use crate::speech::error::SpeechError;
use crate::speech::parse::{RawTranscript, TranscriptFormat};
use crate::speech::transcriber::{TranscribeRequest, Transcriber};

/// `whisper-cli`'s own report that the `--device N` pin could not be honored:
/// `whisper_backend_init_gpu: no GPU found`. Printed only when no GPU backend
/// was found at all (a successful init names the backend instead).
const WHISPER_DEVICE_ABANDONED: &[&str] = &["no GPU found"];

/// whisper.cpp transcription client. All fields come from the backend's
/// [`BackendConfig::Local`](crate::speech::config::BackendConfig::Local) entry
/// at construction time.
pub struct WhisperCpp {
    binary: PathBuf,
    model: PathBuf,
    threads: Option<u32>,
    /// CPU disables GPU offload; a numeric ID pins a GPU device.
    device: Option<String>,
}

impl WhisperCpp {
    pub fn new(
        binary: PathBuf,
        model: PathBuf,
        threads: Option<u32>,
        device: Option<String>,
    ) -> Self {
        Self {
            binary,
            model,
            threads,
            device,
        }
    }
}

#[async_trait]
impl Transcriber for WhisperCpp {
    async fn transcribe(&self, req: TranscribeRequest) -> Result<RawTranscript, SpeechError> {
        self.transcribe_observed(req, &ignore_model_phase).await
    }

    async fn transcribe_observed(
        &self,
        req: TranscribeRequest,
        observer: ModelObserver<'_>,
    ) -> Result<RawTranscript, SpeechError> {
        // Staging the model alias and admission belong to the load, as the
        // person waiting sees it; inference starts when whisper says so.
        observer(ModelPhase::LoadingModel);
        let files = InferenceFiles::new()?;
        // The CLI sees relative ASCII names; Rust reads through the real path.
        // Keep files alive until the sidecar has finished and read its result.
        let of_prefix = Path::new("out");

        let (format, ext) = if req.want_word_timing {
            (TranscriptFormat::WhisperJson, "json")
        } else {
            (TranscriptFormat::Srt, "srt")
        };
        // whisper-cli appends the extension to the `-of` prefix; mirror that to
        // know which file to read.
        let out_file = files.cwd().join(of_prefix).with_extension(ext);
        let mut device_args = Vec::<OsString>::new();
        let mut device_pin = None;
        match self.device.as_deref() {
            Some("cpu") => device_args.push("--no-gpu".into()),
            Some(id) => {
                if id.parse::<u32>().is_err() {
                    return Err(SpeechError::Provider {
                        provider: crate::speech::SpeechBackend::WhisperCpp,
                        message: "Whisper device must be cpu or a numeric GPU device ID".into(),
                    });
                }
                device_args.extend(["--device".into(), id.into()]);
                // `--device N` is accepted by a CPU-only build, which then
                // prints `no GPU found` and transcribes on the CPU at exit 0.
                device_pin = Some(DevicePin {
                    backend: crate::speech::SpeechBackend::WhisperCpp,
                    device: id.to_owned(),
                    markers: WHISPER_DEVICE_ABANDONED,
                });
            }
            None => {}
        }

        let model = files.speech_model(&self.model, "model.bin").await?;
        let audio = files.input(&req.audio_path, "audio.wav").await?;
        let mut args = build_args(
            &model,
            &audio,
            of_prefix,
            req.want_word_timing,
            req.language.as_deref(),
            Some(
                self.threads
                    .unwrap_or(crate::resources::task_threads())
                    .min(crate::resources::task_threads()),
            ),
        );
        args.extend(device_args);

        let timeout = scaled_timeout(&req.audio_path).await;

        SidecarRun {
            program: self.binary.clone(),
            cwd: files.cwd().to_owned(),
            args,
            timeout,
            output: OutputSink::File(out_file),
            format,
            device_pin,
            stderr_phase: whisper_stderr_phase,
        }
        .run(observer)
        .await
    }
}

/// whisper-cli's stderr, read for the job phase. `main: processing '<wav>' (…)`
/// is printed after the model has loaded, right before inference, and `-pp`
/// adds `whisper_print_progress_callback: progress =  45%` every few percent.
/// A short clip may finish before the first progress line; it then stays at
/// inferring without a count, which is the truth.
fn whisper_stderr_phase(line: &str) -> Option<ModelPhase> {
    if let Some((_, rest)) = line.split_once("progress =") {
        let percent: u32 = rest.trim().strip_suffix('%')?.trim().parse().ok()?;
        return Some(ModelPhase::Inferring {
            done: Some(percent.min(100)),
            total: Some(100),
        });
    }
    line.contains(": processing '")
        .then_some(ModelPhase::INFERRING)
}

/// Build the `whisper-cli` argument vector:
/// `-m <model> -f <wav> {-ojf|-osrt} -of <prefix> -l <lang|auto> -pp [-t <threads>]`.
/// `-pp` (print progress, whisper.cpp ≥ 1.2) only adds stderr lines; it is
/// how a job reports inference progress (see [`whisper_stderr_phase`]).
///
/// Kept as a free function (paths borrowed) so the flag logic is unit-testable
/// without a running binary — the only automated pin on this CLI contract.
fn build_args(
    model: &Path,
    wav: &Path,
    of_prefix: &Path,
    want_word_timing: bool,
    language: Option<&str>,
    threads: Option<u32>,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = Vec::with_capacity(12);
    args.push(OsString::from("-m"));
    args.push(model.as_os_str().to_owned());
    args.push(OsString::from("-f"));
    args.push(wav.as_os_str().to_owned());
    // Word timing selects the output style: -ojf (json-full, exact offsets) vs
    // -osrt (SubRip, interpolated downstream).
    args.push(OsString::from(if want_word_timing {
        "-ojf"
    } else {
        "-osrt"
    }));
    args.push(OsString::from("-of"));
    args.push(of_prefix.as_os_str().to_owned());
    // Explicit `auto` matches whisper's own default when omitted; passing it
    // keeps the arg vector uniform and self-documenting.
    args.push(OsString::from("-l"));
    args.push(OsString::from(language.unwrap_or("auto")));
    args.push(OsString::from("-pp"));
    if let Some(t) = threads {
        args.push(OsString::from("-t"));
        args.push(OsString::from(t.to_string()));
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    fn as_strings(args: &[OsString]) -> Vec<String> {
        args.iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect()
    }

    fn pos(args: &[String], flag: &str) -> Option<usize> {
        args.iter().position(|a| a == flag)
    }

    #[test]
    fn word_timing_true_uses_ojf_not_osrt() {
        let args = build_args(
            Path::new("/m/model.bin"),
            Path::new("/a/clip.wav"),
            Path::new("/t/out"),
            true,
            Some("en"),
            None,
        );
        let s = as_strings(&args);
        assert!(
            s.contains(&"-ojf".to_string()),
            "want_word_timing → -ojf: {s:?}"
        );
        assert!(
            !s.contains(&"-osrt".to_string()),
            "must not also pass -osrt: {s:?}"
        );
    }

    #[test]
    fn word_timing_false_uses_osrt_not_ojf() {
        let args = build_args(
            Path::new("/m/model.bin"),
            Path::new("/a/clip.wav"),
            Path::new("/t/out"),
            false,
            Some("en"),
            None,
        );
        let s = as_strings(&args);
        assert!(
            s.contains(&"-osrt".to_string()),
            "no word timing → -osrt: {s:?}"
        );
        assert!(
            !s.contains(&"-ojf".to_string()),
            "must not pass -ojf: {s:?}"
        );
    }

    #[test]
    fn model_wav_and_of_prefix_are_paired_with_their_flags() {
        let args = build_args(
            Path::new("/m/model.bin"),
            Path::new("/a/clip.wav"),
            Path::new("/t/out"),
            true,
            None,
            None,
        );
        let s = as_strings(&args);
        assert_eq!(s[pos(&s, "-m").unwrap() + 1], "/m/model.bin");
        assert_eq!(s[pos(&s, "-f").unwrap() + 1], "/a/clip.wav");
        assert_eq!(s[pos(&s, "-of").unwrap() + 1], "/t/out");
    }

    #[test]
    fn language_none_becomes_auto() {
        let args = build_args(
            Path::new("m"),
            Path::new("w"),
            Path::new("o"),
            true,
            None,
            None,
        );
        let s = as_strings(&args);
        assert_eq!(s[pos(&s, "-l").unwrap() + 1], "auto");
    }

    #[test]
    fn language_some_is_passed_through() {
        let args = build_args(
            Path::new("m"),
            Path::new("w"),
            Path::new("o"),
            true,
            Some("zh"),
            None,
        );
        let s = as_strings(&args);
        assert_eq!(s[pos(&s, "-l").unwrap() + 1], "zh");
    }

    #[test]
    fn threads_some_adds_t_flag() {
        let args = build_args(
            Path::new("m"),
            Path::new("w"),
            Path::new("o"),
            true,
            None,
            Some(8),
        );
        let s = as_strings(&args);
        assert_eq!(s[pos(&s, "-t").unwrap() + 1], "8");
    }

    #[test]
    fn progress_is_printed_for_the_job_phase() {
        let s = as_strings(&build_args(
            Path::new("m"),
            Path::new("w"),
            Path::new("o"),
            true,
            None,
            None,
        ));
        assert!(pos(&s, "-pp").is_some(), "{s:?}");
    }

    #[test]
    fn stderr_reports_inference_start_and_percent() {
        assert_eq!(
            whisper_stderr_phase("whisper_model_load: loading model"),
            None
        );
        assert_eq!(
            whisper_stderr_phase(
                "main: processing 'audio.wav' (160000 samples, 10.0 sec), 4 threads, 1 processors"
            ),
            Some(ModelPhase::INFERRING)
        );
        assert_eq!(
            whisper_stderr_phase("whisper_print_progress_callback: progress =   5%"),
            Some(ModelPhase::Inferring {
                done: Some(5),
                total: Some(100)
            })
        );
        assert_eq!(
            whisper_stderr_phase("whisper_print_progress_callback: progress = 100%"),
            Some(ModelPhase::Inferring {
                done: Some(100),
                total: Some(100)
            })
        );
        // A line that only looks like progress is not trusted.
        assert_eq!(whisper_stderr_phase("progress = soon"), None);
    }

    /// whisper-cli appends `.json` for `-ojf` and `.srt` for `-osrt` to the
    /// `-of` prefix. The stand-in writes only the file its flag names, so a
    /// transcript read from the wrong file or tagged with the wrong format fails.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_output_file_and_its_tag_follow_the_format_flag() {
        use std::os::unix::fs::PermissionsExt;
        const STAND_IN: &str = r#"#!/bin/sh
of=; ext=
while [ $# -gt 0 ]; do
  case "$1" in
    -of) of="$2"; shift ;;
    -ojf) ext=json ;;
    -osrt) ext=srt ;;
  esac
  shift
done
printf '%s body' "$ext" > "$of.$ext"
"#;
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("whisper-cli");
        std::fs::write(&binary, STAND_IN).unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        let model = dir.path().join("model.bin");
        std::fs::write(&model, b"model").unwrap();
        let audio = dir.path().join("clip.wav");
        std::fs::write(&audio, b"RIFF").unwrap();
        let engine = WhisperCpp::new(binary, model, None, None);
        for (want_word_timing, expected) in [
            (true, RawTranscript::WhisperJson("json body".into())),
            (false, RawTranscript::Srt("srt body".into())),
        ] {
            let got = engine
                .transcribe(TranscribeRequest {
                    audio_path: audio.clone(),
                    language: None,
                    want_word_timing,
                })
                .await;
            assert!(
                matches!(&got, Ok(raw) if *raw == expected),
                "want_word_timing={want_word_timing}: {got:?}"
            );
        }
    }
}
