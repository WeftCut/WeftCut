//! The native export failures that have a kind (ADR 0192): classified here,
//! where the typed fact still exists, and sent across napi as the message
//! `[export-fault] {json}`, which `decodeExportFault` in
//! `src/shared/exportFault.ts` reads. A failure without a kind keeps its plain
//! text and reads `ExportFailed` there.
//!
//! LANDMINE: `anyhow::Error::to_string()` prints only the outermost context
//! and drops a tag below it. A fault leaves Rust through `{e:#}` (the export
//! commands in `napi_backend.rs` and `commands/export.rs` do), and it has no
//! source, so context only ever comes before the tag.

use std::fmt;
use std::io;
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::encoder_registry::{Acceleration, EncodeUnavailable};

/// Leads every classified failure's message; the JSON object after it is the
/// fault. LANDMINE: the same literal as `EXPORT_FAULT_TAG` in
/// `src/shared/exportFault.ts`; `fixtures/export-fault-golden.json` pins it on
/// both sides.
pub(crate) const EXPORT_FAULT_TAG: &str = "[export-fault]";

/// A failed ffmpeg child whose output volume has fewer free bytes than this is
/// `DiskFull`, whatever its stderr says. ffmpeg reports a full disk only as
/// text, which can be missing; a child that fails this close to the end of its
/// disk is taken to have failed for it. The folder check
/// (`publication::prepare`) refuses a destination below it before the export
/// starts.
pub(crate) const DISK_FULL_FLOOR_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Stream {
    Video,
    Audio,
}

/// When the encoder failed: before it took a frame, while taking frames, while
/// finishing the file, or stopped by the ffmpeg watchdog. It is the call that
/// saw the failure: an encoder that fails to open with only a few frames sent
/// can be seen at finish.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Stage {
    Start,
    Encode,
    Finish,
    Stalled,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Refusal {
    Permission,
    NoAtomicPublish,
    NameTooLong,
    NotAFolder,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Volume {
    Temp,
    Destination,
}

/// The encoder an export runs: the adapter the registry chose for video, the
/// audio codec's for audio. Also the job record's `encoder`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct Encoder {
    engine: &'static str,
    pub name: String,
    pub hardware: bool,
}

impl Encoder {
    pub(crate) fn native(name: impl Into<String>, hardware: bool) -> Self {
        Self {
            engine: "native",
            name: name.into(),
            hardware,
        }
    }
}

/// One adapter the registry tried; `detail` is why it could not encode, in
/// ffmpeg's or the OS's own words.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct Attempt {
    pub adapter: String,
    pub detail: String,
}

/// What an encode knows about itself, for the fault it may end in.
#[derive(Clone, Debug)]
pub(crate) struct Encode {
    pub stream: Stream,
    pub encoder: Encoder,
    pub codec: String,
    pub bit_depth: Option<u8>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// The file the encoder writes; its folder's volume is the one measured.
    pub output: PathBuf,
}

impl Encode {
    /// The fault of this encode's failure at `stage`: `DiskFull` when its
    /// output volume is nearly full, else `EncoderFailed`. Measured now,
    /// before anything removes the partial output.
    pub(crate) fn failed(
        &self,
        stage: Stage,
        frames_sent: Option<u64>,
        detail: String,
    ) -> ExportFault {
        disk_full(&self.output, &detail).unwrap_or_else(|| ExportFault::EncoderFailed {
            stream: self.stream,
            encoder: self.encoder.clone(),
            codec: self.codec.clone(),
            bit_depth: self.bit_depth,
            width: self.width,
            height: self.height,
            stage,
            frames_sent,
            detail,
        })
    }
}

/// The native kinds of `ExportFault` in `src/shared/exportFault.ts`, field for
/// field. A field the TS type does not mark optional is always written, as
/// `null` when unknown.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "error")]
pub(crate) enum ExportFault {
    EncoderFailed {
        stream: Stream,
        encoder: Encoder,
        codec: String,
        bit_depth: Option<u8>,
        width: Option<u32>,
        height: Option<u32>,
        stage: Stage,
        frames_sent: Option<u64>,
        detail: String,
    },
    EncoderUnavailable {
        engine: &'static str,
        codec: String,
        bit_depth: u8,
        /// `auto` or `software`, the export's `hw_accel`; absent when the
        /// request was refused before it had one.
        #[serde(skip_serializing_if = "Option::is_none")]
        acceleration: Option<&'static str>,
        /// Every adapter tried and why it could not encode; empty when the
        /// request itself named nothing to try.
        attempts: Vec<Attempt>,
        detail: String,
    },
    DestinationRefused {
        /// The caller's own path, never a probe or staging file.
        path: String,
        reason: Refusal,
        detail: String,
    },
    DiskFull {
        /// The folder the export writes into on the full volume.
        path: String,
        volume: Volume,
        free_bytes: Option<u64>,
        detail: String,
    },
}

impl fmt::Display for ExportFault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let json = serde_json::to_string(self).map_err(|_| fmt::Error)?;
        write!(f, "{EXPORT_FAULT_TAG} {json}")
    }
}

impl std::error::Error for ExportFault {}

impl ExportFault {
    /// The registry's refusal: no adapter could encode `codec` at
    /// `bit_depth`, or the request named something the native encoder cannot
    /// take. `None` when the request's own bit depth was what it refused.
    pub(crate) fn unavailable(
        error: &EncodeUnavailable,
        codec: &str,
        bit_depth: Option<u8>,
    ) -> Option<Self> {
        let detail = error.to_string();
        let acceleration = |a: Acceleration| match a {
            Acceleration::Automatic => "auto",
            Acceleration::Software => "software",
        };
        Some(match error {
            EncodeUnavailable::NoCapableEncoder {
                codec,
                bit_depth,
                acceleration: a,
                attempts,
            } => Self::EncoderUnavailable {
                engine: "native",
                codec: codec.to_string(),
                bit_depth: bit_depth.bits(),
                acceleration: Some(acceleration(*a)),
                attempts: attempts
                    .iter()
                    .map(|t| Attempt {
                        adapter: t.adapter.clone(),
                        detail: t.reason.clone(),
                    })
                    .collect(),
                detail,
            },
            EncodeUnavailable::InvalidIntent { .. } => Self::EncoderUnavailable {
                engine: "native",
                codec: codec.to_string(),
                bit_depth: bit_depth?,
                acceleration: None,
                attempts: Vec::new(),
                detail,
            },
        })
    }

    pub(crate) fn refused(path: &Path, reason: Refusal, detail: String) -> Self {
        Self::DestinationRefused {
            path: path.to_string_lossy().into_owned(),
            reason,
            detail,
        }
    }

    /// A file operation on the destination failed: the kind its error names,
    /// or `None` for one without a kind here. `path` is the caller's file;
    /// both the probe's and the publication's errors pass through.
    pub(crate) fn destination(error: &io::Error, path: &Path, detail: String) -> Option<Self> {
        let folder = folder_of(path);
        let refused = |reason| Some(Self::refused(path, reason, detail.clone()));
        match error.kind() {
            io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => {
                refused(Refusal::Permission)
            }
            io::ErrorKind::InvalidFilename => refused(Refusal::NameTooLong),
            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory if !folder.is_dir() => {
                refused(Refusal::NotAFolder)
            }
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Some(Self::DiskFull {
                path: folder.to_string_lossy().into_owned(),
                volume: volume_of(&folder),
                free_bytes: free_bytes(&folder).ok(),
                detail,
            }),
            _ => None,
        }
    }
}

/// `DiskFull` when the volume `output` is written to has fewer than
/// [`DISK_FULL_FLOOR_BYTES`] free; `None` when it has more or cannot be read.
pub(crate) fn disk_full(output: &Path, detail: &str) -> Option<ExportFault> {
    let folder = folder_of(output);
    let free = free_bytes(&folder).ok()?;
    (free < DISK_FULL_FLOOR_BYTES).then(|| ExportFault::DiskFull {
        path: folder.to_string_lossy().into_owned(),
        volume: volume_of(&folder),
        free_bytes: Some(free),
        detail: detail.to_owned(),
    })
}

fn folder_of(path: &Path) -> PathBuf {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
        .to_path_buf()
}

/// Main places an export's intermediates under the OS temp folder
/// (`os.tmpdir()` in `main/exportJobs.ts`, which reads the same variables);
/// anything else is the destination's folder.
fn volume_of(folder: &Path) -> Volume {
    if folder.starts_with(std::env::temp_dir()) {
        Volume::Temp
    } else {
        Volume::Destination
    }
}

/// Bytes an unprivileged writer may still add to `folder`'s volume.
pub(crate) fn free_bytes(folder: &Path) -> io::Result<u64> {
    #[cfg(test)]
    if let Some(free) = stand_in::free_bytes(folder) {
        return Ok(free);
    }
    free_bytes_os(folder)
}

#[cfg(unix)]
fn free_bytes_os(folder: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(folder.as_os_str().as_bytes())?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    if unsafe { libc::statvfs(path.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let stat = unsafe { stat.assume_init() };
    // The field widths differ between platforms.
    #[allow(clippy::unnecessary_cast)]
    Ok(stat.f_bavail as u64 * stat.f_frsize as u64)
}

#[cfg(windows)]
fn free_bytes_os(folder: &Path) -> io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows::{core::PCWSTR, Win32::Storage::FileSystem::GetDiskFreeSpaceExW};
    let wide: Vec<u16> = folder.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut available = 0u64;
    unsafe { GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut available), None, None) }
        .map_err(|_| io::Error::last_os_error())?;
    Ok(available)
}

/// The fault a failure's message carries, as its JSON; `None` without the tag.
#[cfg(test)]
pub(crate) fn decoded(message: &str) -> Option<serde_json::Value> {
    let at = message.find(EXPORT_FAULT_TAG)? + EXPORT_FAULT_TAG.len();
    serde_json::from_str(message[at..].trim_start()).ok()
}

/// A free-space reading a test gives one folder, so a nearly full volume can
/// be tested without filling a disk. Keyed by folder: tests running at the
/// same time each see only their own.
#[cfg(test)]
pub(crate) mod stand_in {
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    static READINGS: Mutex<Vec<(PathBuf, u64)>> = Mutex::new(Vec::new());

    pub(crate) struct FreeSpace(PathBuf);

    /// Reads `bytes` free under `folder` until the guard drops.
    pub(crate) fn free_space(folder: &Path, bytes: u64) -> FreeSpace {
        READINGS.lock().unwrap().push((folder.to_path_buf(), bytes));
        FreeSpace(folder.to_path_buf())
    }

    impl Drop for FreeSpace {
        fn drop(&mut self) {
            READINGS.lock().unwrap().retain(|(f, _)| f != &self.0);
        }
    }

    pub(super) fn free_bytes(folder: &Path) -> Option<u64> {
        READINGS
            .lock()
            .unwrap()
            .iter()
            .find(|(f, _)| folder.starts_with(f))
            .map(|(_, bytes)| *bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The messages `decodeExportFault` is tested against
    /// (`src/shared/exportFault.test.ts`): what Rust writes, literally.
    #[derive(serde::Deserialize)]
    struct Golden {
        message: String,
    }

    fn golden() -> Vec<Golden> {
        serde_json::from_str(include_str!("../../../fixtures/export-fault-golden.json")).unwrap()
    }

    /// One fault of each native kind, in the golden file's order.
    fn samples() -> Vec<ExportFault> {
        vec![
            ExportFault::EncoderFailed {
                stream: Stream::Video,
                encoder: Encoder::native("h264_nvenc", true),
                codec: "h264".into(),
                bit_depth: Some(8),
                width: Some(5120),
                height: Some(2880),
                stage: Stage::Stalled,
                frames_sent: Some(120),
                detail: "ffmpeg stdin: ffmpeg-stalled: ffmpeg made no progress for 60 s and was stopped".into(),
            },
            ExportFault::EncoderFailed {
                stream: Stream::Audio,
                encoder: Encoder::native("aac", false),
                codec: "aac".into(),
                bit_depth: None,
                width: None,
                height: None,
                stage: Stage::Encode,
                frames_sent: None,
                detail: "ffmpeg exited exit status: 1. Tail:\nError while opening encoder".into(),
            },
            ExportFault::EncoderUnavailable {
                engine: "native",
                codec: "hevc".into(),
                bit_depth: 10,
                acceleration: Some("auto"),
                attempts: vec![Attempt {
                    adapter: "hevc_nvenc".into(),
                    detail: "exit exit status: 1: Cannot load libcuda.so.1".into(),
                }],
                detail: "no usable FFmpeg encoder for hevc 10-bit (automatic); tried hevc_nvenc (exit exit status: 1: Cannot load libcuda.so.1)".into(),
            },
            ExportFault::DestinationRefused {
                path: "/home/u/Videos/final \"cut\".mp4".into(),
                reason: Refusal::Permission,
                detail: "cannot write an export into /home/u/Videos: Permission denied (os error 13); choose another folder".into(),
            },
            ExportFault::DiskFull {
                path: "/tmp".into(),
                volume: Volume::Temp,
                free_bytes: Some(4096),
                detail: "ffmpeg exited exit status: 1 ffmpeg stderr tail:\nNo space left on device".into(),
            },
        ]
    }

    // The tag and its JSON are what TypeScript decodes: each sample's message
    // is the golden file's, byte for byte.
    #[test]
    fn a_fault_crosses_napi_as_the_tag_and_its_json() {
        let golden = golden();
        let samples = samples();
        assert_eq!(golden.len(), samples.len());
        for (fault, golden) in samples.iter().zip(golden) {
            assert_eq!(fault.to_string(), golden.message);
        }
    }

    // Context added on the way out stays in front of the tag, so the JSON runs
    // to the end of the message whatever wraps it.
    #[test]
    fn context_never_splits_the_tag() {
        let fault = samples().remove(3);
        let error = anyhow::Error::new(fault.clone()).context("publish completed export");
        let text = format!("{error:#}");
        assert!(text.ends_with(&fault.to_string()), "{text}");
    }

    #[test]
    fn a_child_failing_on_a_nearly_full_volume_is_a_full_disk_not_its_encoder() {
        let dir = tempfile::tempdir().unwrap();
        let encode = Encode {
            stream: Stream::Video,
            encoder: Encoder::native("h264_nvenc", true),
            codec: "h264".into(),
            bit_depth: Some(8),
            width: Some(64),
            height: Some(64),
            output: dir.path().join("video.mp4"),
        };
        // Exactly the floor free is room enough, whatever this machine has.
        let floor = stand_in::free_space(dir.path(), DISK_FULL_FLOOR_BYTES);
        let roomy = encode.failed(Stage::Encode, Some(3), "exit 1".into());
        drop(floor);
        assert!(
            matches!(roomy, ExportFault::EncoderFailed { .. }),
            "{roomy}"
        );

        let _full = stand_in::free_space(dir.path(), DISK_FULL_FLOOR_BYTES - 1);
        for stage in [Stage::Encode, Stage::Stalled] {
            assert_eq!(
                encode.failed(stage, Some(3), "exit 1".into()),
                ExportFault::DiskFull {
                    path: dir.path().to_string_lossy().into_owned(),
                    volume: volume_of(dir.path()),
                    free_bytes: Some(DISK_FULL_FLOOR_BYTES - 1),
                    detail: "exit 1".into(),
                }
            );
        }
    }

    #[test]
    fn free_space_is_read_from_the_volume() {
        let dir = tempfile::tempdir().unwrap();
        assert!(free_bytes_os(dir.path()).is_ok());
        assert!(free_bytes_os(&dir.path().join("missing")).is_err());
    }

    #[test]
    fn a_destination_error_names_the_callers_file_by_its_kind() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("cut.mp4");
        let kind = |error: io::Error, file: &Path| {
            ExportFault::destination(&error, file, "x".into()).map(|f| match f {
                ExportFault::DestinationRefused { reason, path, .. } => {
                    assert_eq!(path, file.to_string_lossy());
                    format!("{reason:?}")
                }
                other => format!("{other}"),
            })
        };
        assert_eq!(
            kind(io::ErrorKind::PermissionDenied.into(), &file).as_deref(),
            Some("Permission")
        );
        assert_eq!(
            kind(io::ErrorKind::InvalidFilename.into(), &file).as_deref(),
            Some("NameTooLong")
        );
        assert_eq!(
            kind(
                io::ErrorKind::NotFound.into(),
                &dir.path().join("gone").join("cut.mp4")
            )
            .as_deref(),
            Some("NotAFolder")
        );
        // A file missing from a folder that exists is not the folder's fault.
        assert_eq!(kind(io::ErrorKind::NotFound.into(), &file), None);
        assert!(matches!(
            ExportFault::destination(&io::ErrorKind::StorageFull.into(), &file, "x".into()),
            Some(ExportFault::DiskFull {
                volume: Volume::Temp,
                ..
            })
        ));
        assert_eq!(kind(io::ErrorKind::Interrupted.into(), &file), None);
    }
}
