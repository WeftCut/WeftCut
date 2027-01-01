//! Proxy generation. Transcodes a source to an H.264/AAC mp4 — the EXPORT
//! master for codecs WebCodecs can't decode directly. Preview reads the
//! lighter quick proxy, not this. Output at `<cache>/proxies/<file_hash>.full-p<version>.mp4`.
//! See ADR 0011.
//!
//! Encode is always software (libx264): proxies must be portable across
//! machines, so HW-encoder selection is reserved for the user's exports.

use std::path::PathBuf;
use std::process::Stdio;

use crate::ffmpeg::ffmpeg_is_installed;
use anyhow::{Context, Result};
// Only the test suite spawns ffmpeg/ffprobe directly; the non-test proxy path
// spawns through `hwaccel::output_with_hw_decode_fallback`.
#[cfg(test)]
use tokio::process::Command;

use crate::cache::{cached_ok, claim_temp, discard_temp, promote_temp_retry, CacheLayout};
use crate::jobs::hwaccel;
use crate::state::{MediaItem, VideoStreamMeta};

/// Maximum export-master height. Sources taller than this scale down (bounds
/// the worst-case 8K encode); sources shorter stay native (no upscaling).
const PROXY_HEIGHT_CAP: u32 = 2160;

/// Keyframe spacing (frames) for the full proxy. Short and fixed so any scrub
/// target decodes at most `PROXY_GOP_FRAMES - 1` frames from its keyframe,
/// bounding seek latency regardless of source fps — the enabler for
/// frame-accurate live scrubbing. `-bf 0` is kept so PTS=DTS holds: re-enabling
/// B-frames would push the proxy's last PTS past the source duration and the
/// auto-pause last-frame snap would land two frames early. A denser-keyframe
/// proxy is ~50% larger, but proxies are local-only and export re-encodes. See
/// docs/preview.md §Proxies.
/// Shared with the quick (scrub) proxy.
pub const PROXY_GOP_FRAMES: u32 = 6;

/// The proxies' video filter: one `scale` that caps height at `cap` without
/// upscaling, and converts an RGB-coded source into `RGB_PROXY_COLOR`. `-2`
/// evens only the width and yuv420p needs both even, so the height rounds down
/// itself. Left odd it fails libx264; padded it adds a black row to every frame.
///
/// A YCbCr source is never converted: its proxy keeps its matrix and range.
pub(crate) fn video_filter(media: &MediaItem, cap: u32) -> String {
    let scale = format!("scale=-2:'max(2,trunc(min(ih,{cap})/2)*2)'");
    if rgb_coded(media) {
        let (matrix, range) = RGB_PROXY_COLOR;
        format!("{scale}:out_color_matrix={matrix}:out_range={range}")
    } else {
        scale
    }
}

/// The YCbCr matrix and range an RGB-coded source's proxies are converted
/// into, and declare.
///
/// LANDMINE: left to itself ffmpeg converts RGB to YCbCr with BT.601 and
/// declares nothing, which the renderer then reads by the size rule; and an
/// RGB source's own `gbr` tag on a YCbCr encode makes libx264 abort
/// (`Unable to parse "colorspace" option value "gbr"`), so no proxy is made.
const RGB_PROXY_COLOR: (&str, &str) = ("bt709", "tv");

fn rgb_coded(media: &MediaItem) -> bool {
    media
        .metadata
        .video
        .as_ref()
        .is_some_and(VideoStreamMeta::is_rgb)
}

/// Output-side ffmpeg args asserting the colour of a proxy's pixels: the
/// SOURCE's ffprobe tags for a YCbCr source (`video_filter` keeps its matrix
/// and range), and `RGB_PROXY_COLOR` in place of an RGB-coded source's matrix
/// and range. x264 records them only in the SPS VUI — and pure-container
/// demuxers (mediabunny) read only the mp4 `colr` atom, never the VUI.
/// Asserting the tags explicitly (plus `+write_colr` on the muxer) emits that
/// colr atom, so proxy decodes get the real matrix/range instead of falling
/// back to the source's resolved colour. Only tags ffprobe actually reported
/// are asserted for a YCbCr source; missing fields are left for ffmpeg to
/// infer.
pub fn color_args(media: &MediaItem) -> Vec<String> {
    let Some(v) = media.metadata.video.as_ref() else {
        return Vec::new();
    };
    let (matrix, range) = if v.is_rgb() {
        let (matrix, range) = RGB_PROXY_COLOR;
        (Some(matrix.to_string()), Some(range.to_string()))
    } else {
        (v.color_matrix.clone(), v.color_range.clone())
    };
    let mut args = Vec::new();
    let mut push = |flag: &str, val: Option<String>| {
        if let Some(val) = val {
            args.push(flag.to_string());
            args.push(val);
        }
    };
    push("-colorspace", matrix);
    push("-color_primaries", v.color_primaries.clone());
    push("-color_trc", v.color_transfer.clone());
    push("-color_range", range);
    args
}

pub(super) fn cached_path(cache: &CacheLayout, media: &MediaItem) -> Option<PathBuf> {
    let path = cache.proxy(&media.file_hash_blake3, media.proxy_recipe());
    crate::cache::valid_mp4(&path).then_some(path)
}

pub async fn run(cache: &CacheLayout, media: &MediaItem) -> Result<PathBuf> {
    // Cache hit before the ffmpeg check: adopting an already-landed master
    // needs no encoder.
    let dest = cache.proxy(&media.file_hash_blake3, media.proxy_recipe());
    if let Some(path) = cached_path(cache, media) {
        return Ok(path);
    }
    if !ffmpeg_is_installed() {
        anyhow::bail!("ffmpeg not installed; cannot generate proxy");
    }
    // Fails while another writer holds the temp (orphaned ffmpeg / concurrent
    // build in another process) — bail in ms instead of burning a full 4K
    // transcode that dies at promote.
    let tmp = claim_temp(&dest)?;

    // High profile + yuv420p give WebCodecs a universally-decodable
    // `avc1.640028` stream; `+faststart` puts the moov atom up front so the
    // renderer can parse before the write completes. Height-cap / GOP / `-bf 0`
    // rationale: see the constants above.
    let video_filter = video_filter(media, PROXY_HEIGHT_CAP);
    let gop = PROXY_GOP_FRAMES.to_string();
    let input = media.path_abs.clone();
    let color_args = color_args(media);
    let tmp = tmp.clone();

    let output = hwaccel::output_with_hw_decode_fallback_scoped(cache, "full proxy", |hw, cmd| {
        cmd.args(["-y", "-hide_banner", "-nostats", "-loglevel", "error"]);
        if hw {
            hwaccel::push_hwaccel_args(cmd);
        }
        cmd.arg("-i").arg(&input).args([
            "-vf",
            &video_filter,
            "-c:v",
            "libx264",
            "-preset",
            "fast",
            "-crf",
            "18",
            "-profile:v",
            "high",
            "-g",
            &gop,
            "-keyint_min",
            &gop,
            "-bf",
            "0",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart+write_colr",
            "-f",
            "mp4",
        ]);
        // Colour tags → VUI AND (with +write_colr) the mp4 colr atom; see
        // `color_args`.
        cmd.args(&color_args);
        cmd.args(["-threads", &crate::resources::task_threads().to_string()])
            .arg(&tmp)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
    })
    .await
    .context("full proxy transcode")?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        discard_temp(&dest);
        anyhow::bail!(
            "ffmpeg exited with {} for proxy generation: {}",
            output.status,
            stderr.trim()
        );
    }

    if !cached_ok(&tmp) {
        discard_temp(&dest);
        anyhow::bail!(
            "ffmpeg returned success but proxy output is missing or zero bytes at {}",
            tmp.display()
        );
    }

    cache.check_active()?;
    promote_temp_retry(&dest).await?;
    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use std::process::Command as StdCommand;
    use tempfile::TempDir;

    use crate::state::{new_id, DecodeRoute, MediaKind, MediaMetadata, VideoStreamMeta};

    fn video_with_color(
        matrix: Option<&str>,
        range: Option<&str>,
        primaries: Option<&str>,
        transfer: Option<&str>,
    ) -> MediaItem {
        MediaItem {
            id: new_id(),
            label: None,
            path_abs: "clip.mp4".into(),
            path_rel: None,
            kind: MediaKind::Video,
            metadata: MediaMetadata {
                duration_us: Some(10_000_000),
                video: Some(VideoStreamMeta {
                    width: 1920,
                    height: 1080,
                    fps_num: 30,
                    fps_den: 1,
                    codec: "h264".into(),
                    pix_fmt: "yuvj420p".into(),
                    start_pts_us: None,
                    nb_frames: None,
                    color_matrix: matrix.map(Into::into),
                    color_range: range.map(Into::into),
                    color_primaries: primaries.map(Into::into),
                    color_transfer: transfer.map(Into::into),
                    level: None,
                }),
                audio: None,
                ..Default::default()
            },
            decode_route: DecodeRoute::Proxied {
                quick_proxy: None,
                full_proxy: None,
            },
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            file_hash_blake3: "abc".into(),
            file_size: 1,
            file_mtime: 0,
            imported_at: Utc::now(),
        }
    }

    #[test]
    fn color_args_full_range_source_asserts_all_tags() {
        let m = video_with_color(Some("bt709"), Some("pc"), Some("bt709"), Some("bt709"));
        assert_eq!(
            color_args(&m),
            vec![
                "-colorspace",
                "bt709",
                "-color_primaries",
                "bt709",
                "-color_trc",
                "bt709",
                "-color_range",
                "pc",
            ]
        );
    }

    #[test]
    fn color_args_partial_tags_emit_only_known_flags() {
        // The ltd fixtures carry only a matrix; range/primaries/transfer are
        // unset and must be OMITTED (ffmpeg keeps its own inference) rather
        // than asserted wrong.
        let m = video_with_color(Some("smpte170m"), None, None, None);
        assert_eq!(color_args(&m), vec!["-colorspace", "smpte170m"]);
    }

    #[test]
    fn color_args_untagged_source_emits_nothing() {
        let m = video_with_color(None, None, None, None);
        assert!(color_args(&m).is_empty());
    }

    /// `video_with_color`, RGB-coded.
    fn rgb_video(pix_fmt: &str, matrix: Option<&str>, range: Option<&str>) -> MediaItem {
        let mut m = video_with_color(matrix, range, None, None);
        m.metadata.video.as_mut().unwrap().pix_fmt = pix_fmt.into();
        m
    }

    #[test]
    fn an_rgb_coded_source_is_converted_into_the_colour_its_proxy_declares() {
        // Tagged `gbr` (libx264rgb) or untagged (QuickTime Animation), the
        // proxy's pixels and tags name one YCbCr matrix and range, and never
        // the source's `gbr`/`pc`.
        let (matrix, range) = RGB_PROXY_COLOR;
        for m in [
            rgb_video("gbrp", Some("gbr"), Some("pc")),
            rgb_video("rgb24", None, None),
        ] {
            let args = color_args(&m);
            assert_eq!(args, vec!["-colorspace", matrix, "-color_range", range]);
            assert!(video_filter(&m, PROXY_HEIGHT_CAP)
                .ends_with(&format!(":out_color_matrix={matrix}:out_range={range}")));
        }
        let yuv = video_with_color(Some("bt709"), Some("pc"), None, None);
        assert!(!video_filter(&yuv, PROXY_HEIGHT_CAP).contains("out_color_matrix"));
    }

    fn ffmpeg_available() -> bool {
        StdCommand::new("ffmpeg")
            .arg("-version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    async fn make_test_video(dest: &std::path::Path) -> Result<()> {
        // Video-only fixture (no audio) — keeps the test focused on video
        // proxy generation; the proxy job's audio handling is a feature
        // not the contract under test here.
        //
        // 6 seconds at 30 fps (180 frames) so the keyframe-density
        // assertion below can confirm the short scrub GOP is applied
        // (~180/PROXY_GOP_FRAMES keyframes) vs libx264's default -g 250
        // (1 keyframe for the whole clip).
        let status = Command::new("ffmpeg")
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=6:size=640x360:rate=30",
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-t",
                "6",
            ])
            .arg(dest)
            .status()
            .await?;
        if !status.success() {
            anyhow::bail!("test fixture ffmpeg failed: {status}");
        }
        Ok(())
    }

    #[tokio::test]
    async fn proxy_roundtrip_against_real_ffmpeg() {
        if !ffmpeg_available() {
            eprintln!("ffmpeg not on PATH — skipping proxy smoke");
            return;
        }
        let tmp = TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();

        let video = tmp.path().join("source.mp4");
        make_test_video(&video).await.expect("test fixture");

        let media = MediaItem {
            id: new_id(),
            label: Some("source.mp4".into()),
            path_abs: video,
            path_rel: None,
            kind: MediaKind::Video,
            metadata: MediaMetadata {
                duration_us: Some(6_000_000),
                video: None,
                audio: None,
                ..Default::default()
            },
            decode_route: DecodeRoute::Proxied {
                quick_proxy: None,
                full_proxy: None,
            },
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            file_hash_blake3: "deadbeef".into(),
            file_size: 0,
            file_mtime: 0,
            imported_at: Utc::now(),
        };

        let proxy_path = run(&cache, &media).await.expect("proxy run");
        assert!(cached_ok(&proxy_path), "proxy file missing or empty");
        // Sanity check it's actually a real mp4 — re-probe with ffprobe.
        let out = Command::new("ffprobe")
            .args(["-v", "quiet", "-print_format", "json", "-show_format"])
            .arg(&proxy_path)
            .output()
            .await
            .expect("ffprobe");
        assert!(out.status.success(), "ffprobe rejected the proxy output");

        // Assert the keyframe spacing `PROXY_GOP_FRAMES` promises (ADR 0008):
        // a seek decodes at most `PROXY_GOP_FRAMES - 1` frames from its
        // keyframe, so no run of non-I frames is that long.
        let kf = Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "frame=pict_type",
                "-of",
                "csv=p=0",
            ])
            .arg(&proxy_path)
            .output()
            .await
            .expect("ffprobe keyframe count");
        assert!(kf.status.success(), "ffprobe keyframe scan failed");
        let stdout = String::from_utf8_lossy(&kf.stdout);
        let types: Vec<&str> = stdout
            .lines()
            .map(|l| l.trim().trim_end_matches(','))
            .filter(|l| !l.is_empty())
            .collect();
        assert!(
            types.len() > PROXY_GOP_FRAMES as usize && types[0] == "I",
            "the proxy opens on a keyframe and spans more than one GOP:\n{stdout}"
        );
        let longest_run = types
            .split(|t| *t == "I")
            .map(<[&str]>::len)
            .max()
            .unwrap_or(0);
        assert!(
            longest_run < PROXY_GOP_FRAMES as usize,
            "{longest_run} frames in a row without a keyframe; -g {PROXY_GOP_FRAMES} \
             allows at most {}; the short scrub GOP isn't being applied.\n{stdout}",
            PROXY_GOP_FRAMES - 1
        );
        // `-bf 0` must produce a B-frame-free stream — the landmine is
        // spelled out on `PROXY_GOP_FRAMES`.
        let b_frames = types.iter().filter(|t| **t == "B").count();
        assert_eq!(
            b_frames, 0,
            "proxy should have 0 B-frames with -bf 0 (got {b_frames}). \
             Preserving B-frames carries the CTS reorder offset into the proxy."
        );
    }

    /// Every decoder reads a source's pixels as stored and ignores the rotation
    /// its container declares, so a proxy must too, or preview and export draw
    /// the proxied clip turned against its original (issue #422).
    #[tokio::test]
    async fn a_rotated_source_keeps_its_stored_orientation_in_both_proxies() {
        if !ffmpeg_available() {
            eprintln!("ffmpeg not on PATH — skipping rotated proxy smoke");
            return;
        }
        let tmp = TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();

        // Landscape, black with a white top-left corner, then declared as
        // turned 90° the way a phone records portrait.
        let plain = tmp.path().join("plain.mp4");
        let status = Command::new("ffmpeg")
            .args(["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i"])
            .arg("color=black:size=320x180:rate=30:duration=1,drawbox=x=0:y=0:w=80:h=45:color=white:t=fill")
            .args(["-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast"])
            .arg(&plain)
            .status()
            .await
            .unwrap();
        assert!(status.success(), "plain fixture");
        let rotated = tmp.path().join("rotated.mp4");
        let status = Command::new("ffmpeg")
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-display_rotation",
                "90",
                "-i",
            ])
            .arg(&plain)
            .args(["-c", "copy"])
            .arg(&rotated)
            .status()
            .await
            .unwrap();
        assert!(status.success(), "rotated fixture");
        let declared = Command::new("ffprobe")
            .args(["-v", "error", "-select_streams", "v:0", "-show_entries"])
            .args(["stream_side_data=rotation", "-of", "csv=p=0"])
            .arg(&rotated)
            .output()
            .await
            .unwrap();
        assert!(
            String::from_utf8_lossy(&declared.stdout).contains("90"),
            "the fixture declares a rotation: {}",
            String::from_utf8_lossy(&declared.stdout)
        );

        let mut media = video_with_color(None, None, None, None);
        media.path_abs = rotated;
        media.file_hash_blake3 = "rotated".into();
        let video = media.metadata.video.as_mut().unwrap();
        (video.width, video.height, video.pix_fmt) = (320, 180, "yuv420p".into());

        let full = run(&cache, &media).await.expect("full proxy");
        // No GOP figure: the quick proxy transcodes rather than remuxes.
        let quick = crate::jobs::quick_proxy::run(&cache, &media, None)
            .await
            .expect("quick proxy");
        for proxy in [full, quick] {
            let size = Command::new("ffprobe")
                .args(["-v", "error", "-select_streams", "v:0", "-show_entries"])
                .args(["stream=width,height", "-of", "csv=p=0"])
                .arg(&proxy)
                .output()
                .await
                .unwrap();
            let size = String::from_utf8_lossy(&size.stdout).trim().to_owned();
            let (w, h) = size.split_once(',').expect("width,height");
            let (w, h): (u32, u32) = (w.parse().unwrap(), h.parse().unwrap());
            assert!(
                w > h,
                "{} is stored {size}, not landscape like its source",
                proxy.display()
            );

            // The proxy's stored pixels, read the way the decoders read them.
            let corner = Command::new("ffmpeg")
                .args(["-hide_banner", "-loglevel", "error", "-noautorotate", "-i"])
                .arg(&proxy)
                .args(["-frames:v", "1", "-vf", "crop=8:8:0:0,format=gray"])
                .args(["-f", "rawvideo", "-"])
                .output()
                .await
                .unwrap();
            assert_eq!(corner.stdout.len(), 64, "one 8×8 grey crop");
            let mean = corner.stdout.iter().map(|&b| u32::from(b)).sum::<u32>() / 64;
            assert!(
                mean > 200,
                "{} lost the white top-left corner (mean {mean})",
                proxy.display()
            );
        }
    }

    /// The proxy must stay color-readable to mediabunny: source ffprobe tags
    /// asserted on the encode + a colr atom in the mp4 (mediabunny never
    /// parses the SPS VUI). This is the integration guard for the machinery
    /// behind the color-conformance gate's proxy-decode path — the e2e color
    /// fixtures DirectExport since yuvj420p joined the bypass whitelist, so
    /// without this test a dropped color arg would go unnoticed until a
    /// proxy-routed source (HEVC/VP9/10-bit) mis-renders.
    #[tokio::test]
    async fn proxy_carries_source_color_tags_and_colr_atom() {
        if !ffmpeg_available() {
            eprintln!("ffmpeg not on PATH — skipping proxy color smoke");
            return;
        }
        let tmp = TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();

        // A full-range 601 source — the combination the resolution default
        // gets maximally wrong (bt709/limited).
        let video = tmp.path().join("source_601full.mp4");
        let status = Command::new("ffmpeg")
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=1:size=640x360:rate=30",
                "-vf",
                "format=rgb24,scale=out_color_matrix=smpte170m:out_range=pc,format=yuv420p",
                "-colorspace",
                "smpte170m",
                "-color_primaries",
                "smpte170m",
                "-color_trc",
                "smpte170m",
                "-color_range",
                "pc",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
            ])
            .arg(&video)
            .status()
            .await
            .expect("spawn ffmpeg for 601full fixture");
        assert!(status.success(), "601full fixture ffmpeg failed: {status}");

        let mut media = MediaItem {
            id: new_id(),
            label: Some("source_601full.mp4".into()),
            path_abs: video,
            path_rel: None,
            kind: MediaKind::Video,
            metadata: MediaMetadata {
                duration_us: Some(1_000_000),
                video: None,
                audio: None,
                ..Default::default()
            },
            decode_route: DecodeRoute::Proxied {
                quick_proxy: None,
                full_proxy: None,
            },
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            file_hash_blake3: "colrsmoke".into(),
            file_size: 0,
            file_mtime: 0,
            imported_at: Utc::now(),
        };
        // Color tags as `probe.rs` would fill them from the fixture above.
        media.metadata.video = Some(
            video_with_color(
                Some("smpte170m"),
                Some("pc"),
                Some("smpte170m"),
                Some("smpte170m"),
            )
            .metadata
            .video
            .unwrap(),
        );

        let proxy_path = run(&cache, &media).await.expect("proxy run");

        // 1. ffprobe sees the asserted tags on the proxy stream.
        let out = Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=color_space,color_range",
                "-of",
                "csv=p=0",
            ])
            .arg(&proxy_path)
            .output()
            .await
            .expect("ffprobe color tags");
        assert!(out.status.success(), "ffprobe rejected the proxy output");
        let tags = String::from_utf8_lossy(&out.stdout);
        assert!(
            tags.contains("smpte170m") && tags.contains("pc"),
            "proxy lost the source color tags (got: {})",
            tags.trim()
        );

        // 2. The mp4 carries a colr atom (what mediabunny actually reads).
        let bytes = tokio::fs::read(&proxy_path).await.unwrap();
        assert!(
            bytes.windows(4).any(|w| w == b"colr"),
            "proxy mp4 has no colr atom — mediabunny would fall back to the \
             bt709/limited resolution default"
        );
    }

    #[tokio::test]
    async fn skip_when_proxy_cached() {
        let tmp = TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();

        let hash = "preexist";
        let dest = cache.proxy(hash, crate::state::ProxyRecipe::Ycbcr);
        tokio::fs::create_dir_all(dest.parent().unwrap())
            .await
            .unwrap();
        tokio::fs::write(&dest, include_bytes!("../../../fixtures/media/tiny.mp4"))
            .await
            .unwrap();

        let media = MediaItem {
            id: new_id(),
            label: None,
            path_abs: tmp.path().join("nope.mp4"),
            path_rel: None,
            kind: MediaKind::Video,
            metadata: MediaMetadata {
                duration_us: Some(1_000_000),
                video: None,
                audio: None,
                ..Default::default()
            },
            decode_route: DecodeRoute::Proxied {
                quick_proxy: None,
                full_proxy: None,
            },
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            file_hash_blake3: hash.into(),
            file_size: 0,
            file_mtime: 0,
            imported_at: Utc::now(),
        };

        let returned = run(&cache, &media).await.expect("cache hit");
        assert_eq!(returned, dest);
        // File untouched.
        assert_eq!(
            tokio::fs::read(&dest).await.unwrap(),
            include_bytes!("../../../fixtures/media/tiny.mp4")
        );
    }

    /// Only the versioned name is a master: the project-format migration
    /// renames an unversioned `<hash>.mp4`, so a route still naming one is
    /// never taken at its word.
    #[test]
    fn an_unversioned_master_is_not_adopted() {
        let tmp = TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();
        let mut media = video_with_color(None, None, None, None);
        let unversioned = cache
            .proxies_dir()
            .join(format!("{}.mp4", media.file_hash_blake3));
        std::fs::write(
            &unversioned,
            include_bytes!("../../../fixtures/media/tiny.mp4"),
        )
        .unwrap();
        media.decode_route = DecodeRoute::Proxied {
            quick_proxy: None,
            full_proxy: Some(unversioned),
        };
        assert_eq!(cached_path(&cache, &media), None);

        std::fs::write(
            cache.proxy(&media.file_hash_blake3, media.proxy_recipe()),
            include_bytes!("../../../fixtures/media/tiny.mp4"),
        )
        .unwrap();
        assert_eq!(
            cached_path(&cache, &media),
            Some(cache.proxy(&media.file_hash_blake3, media.proxy_recipe()))
        );
    }

    async fn make_sized_video(dest: &std::path::Path, size: &str) -> Result<()> {
        let status = Command::new("ffmpeg")
            .args(["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi"])
            .arg("-i")
            .arg(format!("testsrc=duration=1:size={size}:rate=30"))
            .args([
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-t",
                "1",
            ])
            .arg(dest)
            .status()
            .await?;
        if !status.success() {
            anyhow::bail!("sized fixture ffmpeg failed: {status}");
        }
        Ok(())
    }

    #[tokio::test]
    async fn proxy_preserves_source_resolution_above_1080() {
        if !ffmpeg_available() {
            eprintln!("ffmpeg not on PATH — skipping resolution smoke");
            return;
        }
        let tmp = TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();
        let src = tmp.path().join("src1440.mp4");
        make_sized_video(&src, "2560x1440").await.expect("fixture");

        let media = MediaItem {
            id: new_id(),
            label: Some("src1440.mp4".into()),
            path_abs: src,
            path_rel: None,
            kind: MediaKind::Video,
            metadata: MediaMetadata {
                duration_us: Some(1_000_000),
                video: None,
                audio: None,
                ..Default::default()
            },
            decode_route: DecodeRoute::Proxied {
                quick_proxy: None,
                full_proxy: None,
            },
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            file_hash_blake3: "res1440".into(),
            file_size: 0,
            file_mtime: 0,
            imported_at: Utc::now(),
        };

        let proxy_path = run(&cache, &media).await.expect("proxy run");
        let out = Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=height",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
            ])
            .arg(&proxy_path)
            .output()
            .await
            .expect("ffprobe height");
        let height: u32 = String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse()
            .unwrap_or(0);
        assert_eq!(
            height, 1440,
            "master must preserve 1440p source res, not cap to 1080"
        );
    }

    /// Dimensions and the bottom row's darkest luma of a proxy's first frame.
    async fn probe_size_and_bottom_row(proxy: &std::path::Path) -> (u32, u32, u8) {
        let out = Command::new("ffprobe")
            .args(["-v", "error", "-select_streams", "v:0"])
            .args(["-show_entries", "stream=width,height", "-of", "csv=p=0"])
            .arg(proxy)
            .output()
            .await
            .expect("ffprobe size");
        let size = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let (width, height) = size.split_once(',').expect("width,height");
        let row = Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-i"])
            .arg(proxy)
            // Gray first: on 4:2:0, `crop` rounds a height of 1 down to 0.
            .args(["-vf", "format=gray,crop=iw:1:0:ih-1", "-frames:v", "1"])
            .args(["-f", "rawvideo", "-"])
            .output()
            .await
            .expect("ffmpeg bottom row");
        assert!(row.status.success(), "could not read the bottom row");
        (
            width.parse().unwrap(),
            height.parse().unwrap(),
            row.stdout.iter().copied().min().expect("a row of pixels"),
        )
    }

    /// x264 takes an odd height only outside 4:2:0, so the source is 4:4:4. It
    /// is white so a padded black row would read as a dark bottom edge.
    #[tokio::test]
    async fn odd_height_source_yields_even_proxies_with_no_added_row() {
        if !ffmpeg_available() {
            eprintln!("ffmpeg not on PATH — skipping odd-height proxy test");
            return;
        }
        let tmp = TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();
        let src = tmp.path().join("odd.mp4");
        let status = Command::new("ffmpeg")
            .args(["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi"])
            .args(["-i", "color=white:size=640x361:rate=30:duration=1"])
            .args(["-pix_fmt", "yuv444p", "-c:v", "libx264", "-preset"])
            .arg("ultrafast")
            .arg(&src)
            .status()
            .await
            .expect("spawn ffmpeg");
        assert!(status.success(), "fixture");

        let media = MediaItem {
            id: new_id(),
            label: Some("odd.mp4".into()),
            path_abs: src,
            path_rel: None,
            kind: MediaKind::Video,
            metadata: MediaMetadata {
                duration_us: Some(1_000_000),
                video: None,
                audio: None,
                ..Default::default()
            },
            decode_route: DecodeRoute::Proxied {
                quick_proxy: None,
                full_proxy: None,
            },
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            file_hash_blake3: "oddheight".into(),
            file_size: 0,
            file_mtime: 0,
            imported_at: Utc::now(),
        };

        let full = run(&cache, &media).await.expect("full proxy");
        let quick = crate::jobs::quick_proxy::run(&cache, &media, None)
            .await
            .expect("quick proxy");
        for proxy in [&full, &quick] {
            let (width, height, darkest) = probe_size_and_bottom_row(proxy).await;
            assert_eq!(height, 360, "{proxy:?}: rounds down, never up");
            assert_eq!(width % 2, 0, "{proxy:?}: width {width} must be even");
            assert!(
                darkest > 200,
                "{proxy:?}: bottom row reached luma {darkest}"
            );
        }
    }

    /// The first frame's top-left pixel of `file` as RGB, through `scale`
    /// (which may force how YCbCr is read).
    async fn first_pixel(file: &std::path::Path, scale: &str) -> Vec<u8> {
        let rgb = Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-i"])
            .arg(file)
            .args(["-frames:v", "1", "-vf"])
            .arg(format!("{scale},format=rgb24,crop=2:2"))
            .args(["-f", "rawvideo", "-"])
            .output()
            .await
            .expect("ffmpeg first pixel");
        assert!(rgb.status.success(), "could not read {file:?}");
        rgb.stdout[..3].to_vec()
    }

    /// The matrix and range a proxy declares (ffprobe's `color_space`,
    /// `color_range`).
    async fn declared_color(proxy: &std::path::Path) -> (String, String) {
        let out = Command::new("ffprobe")
            .args(["-v", "error", "-select_streams", "v:0"])
            .args(["-show_entries", "stream=color_space,color_range"])
            .args(["-of", "default=noprint_wrappers=1"])
            .arg(proxy)
            .output()
            .await
            .expect("ffprobe tags");
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        let tag = |key: &str| {
            text.lines()
                .find_map(|l| l.strip_prefix(key))
                .unwrap_or_default()
                .to_string()
        };
        (tag("color_space="), tag("color_range="))
    }

    /// An RGB-coded source, tagged `gbr` (libx264rgb) or untagged (QuickTime
    /// Animation), gets both proxies, and each declares the colour its pixels
    /// are in: read by its own tags, it shows the source's RGB.
    #[tokio::test]
    async fn an_rgb_coded_source_gets_proxies_whose_tags_match_their_pixels() {
        if !ffmpeg_available() {
            eprintln!("ffmpeg not on PATH — skipping RGB proxy test");
            return;
        }
        let tmp = TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();
        for (name, encoder, pix_fmt, matrix, range) in [
            ("gbr.mp4", "libx264rgb", "gbrp", Some("gbr"), Some("pc")),
            ("rle.mov", "qtrle", "rgb24", None, None),
        ] {
            let src = tmp.path().join(name);
            let status = Command::new("ffmpeg")
                .args(["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi"])
                .args(["-i", "color=c=red:size=320x240:rate=30:duration=1"])
                .args(["-vf", "format=rgb24", "-c:v", encoder])
                .arg(&src)
                .status()
                .await
                .expect("spawn ffmpeg");
            assert!(status.success(), "{name} fixture");
            let want = first_pixel(&src, "null").await;
            let mut media = rgb_video(pix_fmt, matrix, range);
            media.path_abs = src;
            media.file_hash_blake3 = name.into();

            let full = run(&cache, &media).await.expect("full proxy");
            let quick = crate::jobs::quick_proxy::run(&cache, &media, None)
                .await
                .expect("quick proxy");
            for proxy in [&full, &quick] {
                let (space, range) = declared_color(proxy).await;
                assert_eq!(
                    (space.as_str(), range.as_str()),
                    RGB_PROXY_COLOR,
                    "{name} {proxy:?} declares its colour"
                );
                let matrix = if space == "smpte170m" {
                    "bt601"
                } else {
                    &space
                };
                let got = first_pixel(
                    proxy,
                    &format!("scale=in_color_matrix={matrix}:in_range={range}"),
                )
                .await;
                // A matrix mix-up is about 20 steps off on red.
                let worst = got
                    .iter()
                    .zip(&want)
                    .map(|(g, w)| g.abs_diff(*w))
                    .max()
                    .unwrap();
                assert!(
                    worst <= 3,
                    "{name} {proxy:?}: read by its own tags as {got:?}, source {want:?}"
                );
                let bytes = tokio::fs::read(proxy).await.unwrap();
                assert!(
                    bytes.windows(4).any(|w| w == b"colr"),
                    "{name} {proxy:?} has no colr atom"
                );
            }
        }
    }
}
