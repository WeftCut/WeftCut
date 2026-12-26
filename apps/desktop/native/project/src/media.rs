//! Probe facts and preview source selection for visible media.

use super::{invalid, refused, wire::*, Result};
use serde_json::Value;
use std::path::PathBuf;
use weftcut_video::{description::*, DecodePath};

fn decode_path(value: &Value) -> Result<DecodePath> {
    let r = record(value)?;
    let device = r.optional("device", text)?;
    Ok(match r.id("lane")? {
        "sw" => DecodePath::Software,
        "nvdec" => DecodePath::Nvdec,
        "d3d11va" => DecodePath::D3d11va,
        "videotoolbox" => DecodePath::VideoToolbox,
        "vaapi" => DecodePath::Vaapi {
            device: device
                .filter(|d| !d.is_empty())
                .ok_or_else(|| invalid("missing VAAPI device"))?
                .into(),
        },
        _ => return Err(refused("unknown decode path")),
    })
}

fn pixel_format(name: &str) -> Result<YuvFormat> {
    use BitDepth::*;
    use Chroma::*;
    let (chroma, depth) = match name {
        "yuv420p" | "yuvj420p" | "nv12" | "nv21" => (Yuv420, Eight),
        "yuv422p" | "yuvj422p" | "nv16" => (Yuv422, Eight),
        "yuv440p" | "yuvj440p" => (Yuv440, Eight),
        "yuv444p" | "yuvj444p" | "nv24" | "nv42" => (Yuv444, Eight),
        "yuv420p9le" => (Yuv420, Nine),
        "yuv422p9le" => (Yuv422, Nine),
        "yuv444p9le" => (Yuv444, Nine),
        "yuv420p10le" | "p010le" => (Yuv420, Ten),
        "yuv422p10le" | "p210le" | "nv20le" => (Yuv422, Ten),
        "yuv440p10le" => (Yuv440, Ten),
        "yuv444p10le" | "yuv444p10msble" | "p410le" => (Yuv444, Ten),
        "yuv420p12le" | "p012le" => (Yuv420, Twelve),
        "yuv422p12le" | "p212le" => (Yuv422, Twelve),
        "yuv440p12le" => (Yuv440, Twelve),
        "yuv444p12le" | "yuv444p12msble" | "p412le" => (Yuv444, Twelve),
        "yuv420p14le" => (Yuv420, Fourteen),
        "yuv422p14le" => (Yuv422, Fourteen),
        "yuv444p14le" => (Yuv444, Fourteen),
        "yuv420p16le" | "p016le" => (Yuv420, Sixteen),
        "yuv422p16le" | "p216le" => (Yuv422, Sixteen),
        "yuv444p16le" | "p416le" => (Yuv444, Sixteen),
        _ => {
            let starts = |prefixes: &[&str]| prefixes.iter().any(|p| name.starts_with(p));
            let reason = if starts(&[
                "yuva", "ayuv", "vuya", "uyva", "ya", "gbrap", "rgba", "bgra", "argb", "abgr",
            ]) {
                "video with alpha"
            } else if starts(&["rgb", "bgr", "gbr", "0rgb", "0bgr", "x2rgb", "x2bgr"]) {
                "RGB video"
            } else if name == "pal8" {
                "palette video"
            } else if starts(&["gray", "mono"]) {
                "gray video"
            } else if name.ends_with("be") {
                "big-endian video"
            } else {
                "unknown pixel format"
            };
            return Err(refused(format!("{reason}: {name}")));
        }
    };
    Ok(YuvFormat { chroma, depth })
}

fn color(meta: Record<'_>, original: (u32, u32)) -> Result<SourceColor> {
    let pixel = meta.nullable("pix_fmt", text)?;
    let transfer = meta.nullable("color_transfer", text)?;
    let matrix = meta.nullable("color_matrix", text)?;
    let primaries = meta.nullable("color_primaries", text)?;
    let range = meta.nullable("color_range", text)?;
    let transfer = match transfer {
        // ADR 0198 uses the same display transfer for all SDR video, including sRGB.
        None | Some("bt709" | "smpte170m" | "iec61966-2-1" | "bt2020-10" | "bt2020-12") => {
            Transfer::Bt1886
        }
        Some("smpte2084") => Transfer::Pq,
        Some("arib-std-b67") => Transfer::Hlg,
        Some(name) => return Err(refused(format!("unsupported video transfer: {name}"))),
    };
    let pixel = pixel.ok_or_else(|| refused("missing pixel format"))?;
    let format = pixel_format(pixel)?;
    let matrix = match matrix {
        Some("bt2020nc") => Matrix::Bt2020Ncl,
        Some("bt709") => Matrix::Bt709,
        Some("smpte170m") => Matrix::Smpte170m,
        Some("bt470bg") => Matrix::Bt470bg,
        None if original.0 >= 1280 || original.1 > 576 => Matrix::Bt709,
        None => Matrix::Smpte170m,
        _ => return Err(refused("unsupported color matrix")),
    };
    let primaries = match primaries {
        Some("bt470bg") => Primaries::Bt470bg,
        Some("bt2020") => Primaries::Bt2020,
        _ => Primaries::Bt709,
    };
    let full_range = range.map_or(pixel.starts_with("yuvj"), |v| v == "pc");
    Ok(SourceColor {
        format,
        matrix,
        primaries,
        transfer,
        full_range,
    })
}

pub(super) fn source(item: Record<'_>, video: bool, explicit_paths: bool) -> Result<MediaSource> {
    let kind = item.text("kind")?;
    if (video && kind != "Video") || (!video && kind != "Image") {
        return Err(refused("incompatible media kind"));
    }
    let decode_path = match item.optional("decode_path", decode_path)? {
        Some(path) => path,
        None if video && explicit_paths => return Err(invalid("missing video decode_path")),
        None => DecodePath::Software,
    };
    let version = item.nullable("version", text)?.map(str::to_owned);
    let extent = item.optional("preview_extent", |v| record(v)?.size())?;
    let animated = item.optional("animated", boolean)?;
    let meta = item
        .object("metadata")?
        .nullable("video", record)?
        .ok_or_else(|| refused("media has no video metadata"))?;
    let frames = meta.nullable("nb_frames", integer)?.unwrap_or(1);
    if frames < 0 {
        return Err(invalid("negative frame count"));
    }
    if !meta.has("width") || !meta.has("height") {
        return Err(refused("missing probed dimensions"));
    }
    let size = meta.size()?;
    let path = PathBuf::new();
    if video {
        let extent = extent.unwrap_or(size);
        Ok(MediaSource::Video(VideoSource {
            path,
            version,
            decode_path,
            size,
            extent,
            color: color(meta, extent)?,
        }))
    } else {
        if animated.ok_or_else(|| invalid("expected animated flag"))? || frames > 1 {
            return Err(refused("animated still"));
        }
        Ok(MediaSource::Still(StillSource { path, extent: size }))
    }
}

pub(super) fn set_path(source: &mut MediaSource, path: PathBuf) -> Result<()> {
    match source {
        MediaSource::Video(v) => v.path = path,
        MediaSource::Still(v) => {
            let extension = path.extension().and_then(|e| e.to_str()).unwrap_or("");
            if !matches!(
                extension.to_ascii_lowercase().as_str(),
                "png" | "jpg" | "jpeg"
            ) {
                return Err(refused("still is not PNG or JPEG"));
            }
            v.path = path;
        }
    }
    Ok(())
}
