//! Canonical audio conform — decodes any audio-bearing source once, at
//! import, into 48 kHz f32le interleaved PCM (`VCONF` header + raw frames).
//! Both the preview mixer (weftcut-media:// Range windows) and the export mixer
//! (direct frame-offset reads) consume this file and never decode audio
//! themselves. Spec: docs/audio.md §The conform cache.
//!
//! File layout (little-endian):
//! ```text
//! magic:        [u8; 8]  = b"VCONF\0\0\0"
//! version:      u32      = 1 (CONFORM_FORMAT_VERSION)
//! sample_rate:  u32      = 48000
//! channels:     u32      (1 | 2 — mono stays mono, >2ch downmix to stereo)
//! frame_count:  u64
//! data:         interleaved f32le samples (frame_count * channels * 4 bytes)
//! ```

use std::path::{Path, PathBuf};
use std::process::Stdio;

use crate::ffmpeg::{ffmpeg_is_installed, Bound};
use anyhow::{Context, Result};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::cache::{cached_ok, discard_temp, promote_temp, temp_path, CacheLayout};
use crate::state::{MediaItem, MediaKind};

pub const MAGIC: &[u8; 8] = b"VCONF\0\0\0";
pub const CONFORM_FORMAT_VERSION: u32 = 1;
pub const CONFORM_SAMPLE_RATE: u32 = 48_000;
pub const HEADER_LEN: u64 = 28;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ConformHeader {
    pub version: u32,
    pub sample_rate: u32,
    pub channels: u32,
    pub frame_count: u64,
}

impl ConformHeader {
    pub fn byte_offset_of_frame(&self, frame: u64) -> u64 {
        HEADER_LEN + frame * self.channels as u64 * 4
    }
}

pub fn read_header(path: &Path) -> Result<ConformHeader> {
    use std::io::Read;
    let mut f = std::fs::File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut head = [0u8; HEADER_LEN as usize];
    f.read_exact(&mut head)
        .with_context(|| format!("read header of {}", path.display()))?;
    if &head[..8] != MAGIC {
        anyhow::bail!("bad magic in conform file {}", path.display());
    }
    let version = u32::from_le_bytes(head[8..12].try_into().unwrap());
    if version != CONFORM_FORMAT_VERSION {
        anyhow::bail!("unsupported conform version {version}");
    }
    let sample_rate = u32::from_le_bytes(head[12..16].try_into().unwrap());
    if sample_rate != CONFORM_SAMPLE_RATE {
        anyhow::bail!("unsupported conform sample rate {sample_rate}");
    }
    let channels = u32::from_le_bytes(head[16..20].try_into().unwrap());
    if channels == 0 || channels > 2 {
        anyhow::bail!("conform channels {channels} out of range");
    }
    let frame_count = u64::from_le_bytes(head[20..28].try_into().unwrap());
    let expected_len = frame_count
        .checked_mul(channels as u64 * 4)
        .and_then(|n| n.checked_add(HEADER_LEN))
        .context("conform frame count overflows its file span")?;
    if frame_count == 0 || f.metadata()?.len() != expected_len {
        anyhow::bail!("conform data length does not match its frame count");
    }
    Ok(ConformHeader {
        version,
        sample_rate,
        channels,
        frame_count,
    })
}

pub(crate) fn cached_path(cache: &CacheLayout, media: &MediaItem) -> Option<PathBuf> {
    let dest = cache.audio_conform(&media.file_hash_blake3);
    (cached_ok(&dest) && read_header(&dest).is_ok()).then_some(dest)
}

pub async fn run(cache: &CacheLayout, media: &MediaItem) -> Result<PathBuf> {
    cache.check_active()?;
    let Some(audio_meta) = media.metadata.audio.as_ref() else {
        anyhow::bail!("media has no audio stream");
    };
    if !matches!(media.kind, MediaKind::Video | MediaKind::Audio) {
        anyhow::bail!("conform only valid for Video / Audio media");
    }

    let dest = cache.audio_conform(&media.file_hash_blake3);
    if cached_ok(&dest) {
        // Format-version check: stale versions regenerate.
        if let Some(path) = cached_path(cache, media) {
            return Ok(path);
        }
        let _ = tokio::fs::remove_file(&dest).await;
    }

    cache.check_active()?;
    if !ffmpeg_is_installed() {
        anyhow::bail!("ffmpeg not installed; cannot conform audio");
    }

    let out_channels: u32 = if audio_meta.channels <= 1 { 1 } else { 2 };

    let tmp = temp_path(&dest);
    let _ = tokio::fs::remove_file(&tmp).await;

    let mut child = crate::ffmpeg::command_with_threads(1, Bound::watchdog())
        .args(["-hide_banner", "-nostats", "-loglevel", "error", "-i"])
        .arg(&media.path_abs)
        .args([
            "-vn",
            "-threads",
            "1",
            "-ac",
            &out_channels.to_string(),
            "-ar",
            &CONFORM_SAMPLE_RATE.to_string(),
            "-f",
            "f32le",
            "-",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("spawn ffmpeg for conform")?;

    let mut stdout = child.take_stdout().expect("stdout was piped");
    let mut stderr_task =
        tokio::spawn(drain_stderr(child.take_stderr().expect("stderr was piped")));
    let operation = async {
        // Stream to the temp file with a placeholder frame_count, then patch
        // the header once the byte total is known.
        let mut f = tokio::fs::File::create(&tmp)
            .await
            .with_context(|| format!("create {}", tmp.display()))?;
        let mut head = Vec::with_capacity(HEADER_LEN as usize);
        head.extend_from_slice(MAGIC);
        head.extend_from_slice(&CONFORM_FORMAT_VERSION.to_le_bytes());
        head.extend_from_slice(&CONFORM_SAMPLE_RATE.to_le_bytes());
        head.extend_from_slice(&out_channels.to_le_bytes());
        head.extend_from_slice(&0u64.to_le_bytes()); // frame_count patched below
        f.write_all(&head).await.context("write conform header")?;

        let mut total_bytes: u64 = 0;
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = tokio::select! {
                result = stdout.read(&mut buf) => result.context("read ffmpeg stdout")?,
                _ = cache.cancelled() => anyhow::bail!("workspace cancelled"),
            };
            if n == 0 {
                break;
            }
            f.write_all(&buf[..n]).await.context("write conform data")?;
            f.flush().await.context("complete conform write")?;
            total_bytes += n as u64;
        }

        let status = tokio::select! {
            result = child.wait() => result.context("await ffmpeg for conform")?,
            _ = cache.cancelled() => anyhow::bail!("workspace cancelled"),
        };
        let stderr_bytes = (&mut stderr_task)
            .await
            .context("read conform stderr task")??;
        if !status.success() {
            let stderr = String::from_utf8_lossy(&stderr_bytes);
            drop(f);
            discard_temp(&dest);
            anyhow::bail!(
                "ffmpeg exited with {} for conform: {}",
                status,
                stderr.trim()
            );
        }

        let bytes_per_frame = out_channels as u64 * 4;
        if !total_bytes.is_multiple_of(bytes_per_frame) {
            // Truncate a torn trailing frame rather than fail — ffmpeg's f32le
            // stream is frame-aligned in practice; this is belt-and-braces.
            total_bytes -= total_bytes % bytes_per_frame;
            f.set_len(HEADER_LEN + total_bytes).await?;
        }
        let frame_count = total_bytes / bytes_per_frame;
        if frame_count == 0 {
            drop(f);
            discard_temp(&dest);
            anyhow::bail!(
                "conform produced zero frames for {}",
                media.path_abs.display()
            );
        }

        use tokio::io::AsyncSeekExt;
        f.seek(std::io::SeekFrom::Start(20))
            .await
            .context("seek to frame_count")?;
        f.write_all(&frame_count.to_le_bytes())
            .await
            .context("patch frame_count")?;
        f.flush().await.context("flush conform")?;
        drop(f);

        read_header(&tmp)?;
        anyhow::ensure!(!cache.is_cancelled(), "workspace cancelled");
        promote_temp(&dest)?;
        Ok(dest.clone())
    };
    // Never drop an in-flight tokio file write: on Windows its blocking task
    // may retain the file handle and prevent temp cleanup. Cancellation is
    // observed at child reads/wait and after completed disk writes instead.
    let result = operation.await;
    if result.is_err() {
        // A reservation may be released only after the process has exited.
        let _ = child.stop().await;
        stderr_task.abort();
        discard_temp(&dest);
    }
    result
}

/// Drain diagnostics concurrently so a full stderr pipe cannot deadlock PCM
/// output. Keep a bounded diagnostic prefix and discard the remaining bytes.
pub(super) async fn drain_stderr(mut stderr: tokio::process::ChildStderr) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    (&mut stderr)
        .take(64 * 1024)
        .read_to_end(&mut bytes)
        .await?;
    tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use std::process::Command as StdCommand;
    use tempfile::TempDir;
    use tokio::process::Command;

    use crate::state::{new_id, AudioStreamMeta, DecodeRoute, MediaKind, MediaMetadata};

    fn media_for(path: PathBuf, channels: u8, hash: &str) -> MediaItem {
        MediaItem {
            id: new_id(),
            label: Some("source.wav".into()),
            path_abs: path,
            path_rel: None,
            kind: MediaKind::Audio,
            metadata: MediaMetadata {
                duration_us: Some(1_000_000),
                video: None,
                audio: Some(AudioStreamMeta {
                    sample_rate: 44100,
                    channels,
                    codec: "pcm_s16le".into(),
                    start_pts_us: None,
                }),
                ..Default::default()
            },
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

    #[test]
    fn cached_conform_rejects_missing_truncated_and_old_format_headers() {
        let tmp = TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();
        let media = media_for("/nonexistent/source.wav".into(), 1, "synthetic");
        assert!(cached_path(&cache, &media).is_none());
        let dest = cache.audio_conform(&media.file_hash_blake3);
        std::fs::write(&dest, MAGIC).unwrap();
        assert!(cached_path(&cache, &media).is_none());
        let mut header = MAGIC.to_vec();
        header.extend_from_slice(&0u32.to_le_bytes());
        header.extend_from_slice(&CONFORM_SAMPLE_RATE.to_le_bytes());
        header.extend_from_slice(&1u32.to_le_bytes());
        header.extend_from_slice(&1u64.to_le_bytes());
        // The one sample body is whole, so only the old version differs from
        // the file accepted below.
        header.extend_from_slice(&0f32.to_le_bytes());
        std::fs::write(&dest, &header).unwrap();
        assert!(
            cached_path(&cache, &media).is_none(),
            "an old-format conform is not restored"
        );
        header[8..12].copy_from_slice(&CONFORM_FORMAT_VERSION.to_le_bytes());
        std::fs::write(&dest, &header).unwrap();
        assert_eq!(cached_path(&cache, &media), Some(dest));
    }

    #[test]
    fn conform_validation_rejects_missing_body_invalid_rate_zero_frames_and_overflow() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("bad.conform");
        let mut bytes = MAGIC.to_vec();
        bytes.extend_from_slice(&CONFORM_FORMAT_VERSION.to_le_bytes());
        bytes.extend_from_slice(&CONFORM_SAMPLE_RATE.to_le_bytes());
        bytes.extend_from_slice(&2u32.to_le_bytes());
        bytes.extend_from_slice(&48_000u64.to_le_bytes());
        std::fs::write(&path, &bytes).unwrap();
        assert!(
            read_header(&path).is_err(),
            "header-only conform must not be restored"
        );
        bytes[20..28].copy_from_slice(&u64::MAX.to_le_bytes());
        std::fs::write(&path, &bytes).unwrap();
        assert!(read_header(&path).is_err(), "frame span overflow");
        bytes[20..28].copy_from_slice(&0u64.to_le_bytes());
        std::fs::write(&path, &bytes).unwrap();
        assert!(read_header(&path).is_err(), "empty conform");
        bytes[20..28].copy_from_slice(&1u64.to_le_bytes());
        bytes.extend_from_slice(&[0; 8]);
        std::fs::write(&path, &bytes).unwrap();
        assert!(read_header(&path).is_ok());
        bytes[12..16].copy_from_slice(&44_100u32.to_le_bytes());
        std::fs::write(&path, &bytes).unwrap();
        assert!(read_header(&path).is_err(), "canonical sample rate");
        bytes[12..16].copy_from_slice(&CONFORM_SAMPLE_RATE.to_le_bytes());
        bytes.push(0);
        std::fs::write(&path, &bytes).unwrap();
        assert!(read_header(&path).is_err(), "torn trailing frame");
    }

    /// The conform contract across the audio formats the import dialog
    /// offers (wav/mp3/flac/m4a/ogg) plus opus: every one must decode to a
    /// well-formed 48 kHz mono VCONF as long as its source. The decoder is
    /// ffmpeg's auto-discovery (no allowlist in `run`), so this is the test
    /// that actually pins the supported-format range.
    #[tokio::test]
    async fn conform_format_matrix_against_real_ffmpeg() {
        // swresample's default `filter_size`: the most a resample's flush may
        // add or drop, in source samples.
        const RESAMPLER_FLUSH: u32 = 32;
        let tmp = TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();

        // (file, extra encode args, source rate, slack in source samples,
        // encoder is an optional library). 1 s of 1 kHz mono sine. A lossy
        // codec's priming and padding stay under one of its frames: AAC 1024,
        // MP3 1152, Vorbis long block 2048, Opus 960 (20 ms at 48 kHz, the
        // only rate libopus takes).
        let cases: &[(&str, &[&str], u32, u32, bool)] = &[
            ("tone.wav", &[], 44_100, RESAMPLER_FLUSH, false),
            ("tone.flac", &[], 44_100, RESAMPLER_FLUSH, false),
            ("tone.mp3", &[], 44_100, 1152, true),
            ("tone.m4a", &["-c:a", "aac"], 44_100, 1024, false),
            ("tone.ogg", &["-c:a", "libvorbis"], 44_100, 2048, true),
            ("tone.opus", &["-c:a", "libopus"], 48_000, 960, true),
        ];
        let mut skipped = Vec::new();
        for (name, extra, rate, slack, optional) in cases {
            let src = tmp.path().join(name);
            let status = Command::new(crate::ffmpeg::ffmpeg_path())
                .args(["-y", "-hide_banner", "-loglevel", "error"])
                .args(["-f", "lavfi", "-i", "sine=frequency=1000:duration=1"])
                .args(["-ac", "1", "-ar", &rate.to_string()])
                .args(*extra)
                .arg(&src)
                .status()
                .await
                .expect("spawn ffmpeg");
            if !status.success() {
                // Only an external encoder library may be missing from a build.
                assert!(*optional, "ffmpeg could not encode {name}");
                eprintln!("ffmpeg could not encode {name} — skipping case");
                skipped.push(*name);
                continue;
            }
            let probed = StdCommand::new(crate::ffmpeg::ffprobe_path())
                .args(["-v", "error", "-show_entries", "format=duration"])
                .args(["-of", "csv=p=0"])
                .arg(&src)
                .output()
                .expect("spawn ffprobe");
            let source_secs: f64 = String::from_utf8_lossy(&probed.stdout)
                .trim()
                .parse()
                .unwrap_or_else(|e| panic!("{name}: ffprobe duration: {e}"));

            let path = run(&cache, &media_for(src, 1, &format!("hash-{name}")))
                .await
                .unwrap_or_else(|e| panic!("conform {name}: {e:#}"));
            assert!(cached_ok(&path), "{name}: conform promoted to the cache");
            let h = read_header(&path).expect("header");
            assert_eq!(h.sample_rate, CONFORM_SAMPLE_RATE, "{name}");
            assert_eq!(h.channels, 1, "{name}: mono stays mono");
            let expected = source_secs * f64::from(CONFORM_SAMPLE_RATE);
            let tolerance = f64::from(*slack) * f64::from(CONFORM_SAMPLE_RATE) / f64::from(*rate);
            assert!(
                (h.frame_count as f64 - expected).abs() <= tolerance,
                "{name}: {} frames, expected {expected} ± {tolerance}",
                h.frame_count
            );
            let len = std::fs::metadata(&path).unwrap().len();
            assert_eq!(
                len,
                h.byte_offset_of_frame(h.frame_count),
                "{name}: body length"
            );
            let bytes = std::fs::read(&path).unwrap();
            let mut max = 0.0_f32;
            for c in bytes[HEADER_LEN as usize..].as_chunks::<4>().0 {
                max = max.max(f32::from_le_bytes(*c).abs());
            }
            assert!(max > 0.05 && max <= 1.01, "{name}: max sample {max}");
        }
        eprintln!("optional encoders missing from this ffmpeg: {skipped:?}");
    }

    #[tokio::test]
    async fn rejects_media_without_audio() {
        let tmp = TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();
        let mut m = media_for(tmp.path().join("nope.mp4"), 1, "noaudio");
        m.kind = MediaKind::Video;
        m.metadata.audio = None;
        let err = run(&cache, &m).await.expect_err("no audio stream");
        assert!(format!("{err:#}").contains("no audio stream"));
    }
}
