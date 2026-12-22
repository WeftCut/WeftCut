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

fn color(meta: Record<'_>, original: (u32, u32)) -> Result<SourceColor> {
    let pixel = meta.nullable("pix_fmt", text)?;
    let transfer = meta.nullable("color_transfer", text)?;
    let matrix = meta.nullable("color_matrix", text)?;
    let primaries = meta.nullable("color_primaries", text)?;
    let range = meta.nullable("color_range", text)?;
    // ADR 0198's display-referred SDR profile uses one transfer for all
    // admitted video, including declared sRGB (iec61966-2-1). SourceColor
    // carries the conversion choices. Engine plane preflight requires Bt1886.
    if !matches!(pixel, Some("yuv420p" | "yuvj420p"))
        || !matches!(
            transfer,
            None | Some("bt709" | "smpte170m" | "iec61966-2-1" | "bt2020-10" | "bt2020-12")
        )
    {
        return Err(refused("expected 8-bit SDR video"));
    }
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
    let full_range = range.map_or(pixel == Some("yuvj420p"), |v| v == "pc");
    Ok(SourceColor {
        matrix,
        primaries,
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
