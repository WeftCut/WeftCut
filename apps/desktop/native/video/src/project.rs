use super::{schedule, Clip, Demand, Snapshot, Source};
use serde_json::Value;
use std::path::PathBuf;
use weftcut_playback::Grid;

type Result<T> = std::result::Result<T, String>;

fn dimension(value: &Value) -> Result<u32> {
    value
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .filter(|v| *v > 0)
        .ok_or_else(|| "expected a positive dimension or rate".into())
}

fn scalar(track: &Value) -> Result<f64> {
    if track["mode"] != "Static" {
        return Err("animated transform or opacity".into());
    }
    track["value"]
        .as_f64()
        .ok_or_else(|| "missing static value".into())
}

fn source(path: PathBuf, meta: &Value, version: Option<&str>) -> Result<Source> {
    let width = dimension(&meta["width"])?;
    let height = dimension(&meta["height"])?;
    if meta["pix_fmt"] != "yuv420p"
        || !matches!(
            meta["color_transfer"].as_str(),
            Some("bt709" | "smpte170m" | "iec61966-2-1") | None
        )
    {
        return Err("expected 8-bit SDR video".into());
    }
    // Match the SDR policy in ffprobeColorSpace.ts before decoder admission.
    let matrix = match meta["color_matrix"].as_str() {
        Some("bt2020nc") => "bt2020-ncl",
        Some(m @ ("bt709" | "smpte170m" | "bt470bg")) => m,
        None if width >= 1280 || height > 576 => "bt709",
        None => "smpte170m",
        _ => return Err("unsupported color matrix".into()),
    };
    let primaries = meta["color_primaries"]
        .as_str()
        .filter(|p| matches!(*p, "bt470bg" | "bt2020"))
        .unwrap_or("bt709");
    Ok(Source {
        path,
        version: version.map(String::from),
        width,
        height,
        matrix: matrix.into(),
        primaries: primaries.into(),
        full_range: meta["color_range"] == "pc",
    })
}

fn params(p: &Value, extent: &Value, (width, height): (u32, u32)) -> Result<[f32; 12]> {
    let tr = &p["transform"];
    let pos = &tr["position"];
    let scale = |axis: &str, flip: &str| -> Result<f64> {
        Ok(scalar(&tr[axis])? * if p[flip] == true { -1. } else { 1. })
    };
    let (sin, cos) = scalar(&tr["rotation_deg"])?.to_radians().sin_cos();
    let opacity = scalar(&p["opacity"])?;
    if !(0.0..=1.0).contains(&opacity) || pos["mode"] != "XY" {
        return Err("unsupported opacity or position".into());
    }
    // Pixi packs the premultiplied alpha into a byte before sampling.
    let alpha = (opacity * 255.).floor() / 255.;
    let values = [
        width as f64,
        height as f64,
        scalar(&tr["anchor_x"])?,
        scalar(&tr["anchor_y"])?,
        scalar(&pos["x"])?,
        scalar(&pos["y"])?,
        scale("scale_x", "flip_h")? * dimension(&extent["width"])? as f64,
        scale("scale_y", "flip_v")? * dimension(&extent["height"])? as f64,
        cos,
        sin,
        alpha,
        0.,
    ]
    .map(|v| v as f32);
    if !values.iter().all(|v| v.is_finite()) {
        return Err("invalid layer transform".into());
    }
    Ok(values)
}

impl Snapshot {
    /// Project an already validated desktop snapshot. Only the host may
    /// resolve media IDs to trusted paths. No project path is opened here.
    pub fn from_project(
        project: &Value,
        mut resolve: impl FnMut(&str) -> Result<PathBuf>,
    ) -> Result<Self> {
        let comp = &project["compositions"][project["root_id"].as_str().ok_or("no root")?];
        if project["schema_version"] != 8
            || comp["color_space"] != "Bt709"
            || comp["transitions"].as_array().is_none_or(|a| !a.is_empty())
        {
            return Err("expected a v8 Bt709 composition without transitions".into());
        }
        let duration = comp["duration_us"].as_i64().ok_or("duration")?;
        let grid = Grid::new(
            dimension(&comp["fps"]["num"])?,
            dimension(&comp["fps"]["den"])?,
            duration,
        )
        .ok_or("invalid frame grid")?;
        let size = (dimension(&comp["width"])?, dimension(&comp["height"])?);
        let mut clips = Vec::new();
        for track in comp["tracks"].as_array().ok_or("tracks")? {
            if !track["enabled"].as_bool().ok_or("track visibility")? {
                continue;
            }
            for layer in track["layers"].as_array().ok_or("layers")? {
                let p = &layer["params"];
                if !layer["enabled"].as_bool().ok_or("layer visibility")? || p["kind"] == "Audio" {
                    continue;
                }
                let id = layer["id"].as_str().ok_or("layer id")?;
                if p["kind"] != "VideoClip"
                    || p["blend_mode"] != "Normal"
                    || ["fade_in_us", "fade_out_us"]
                        .iter()
                        .any(|k| !p[k].is_null() && p[k] != 0)
                    || [
                        "crop",
                        "time_map",
                        "source_phase",
                        "content_window",
                        "fade_phase",
                        "frame_interpolation",
                    ]
                    .iter()
                    .any(|k| !p[k].is_null())
                    || layer["effects"].as_array().is_some_and(|a| !a.is_empty())
                {
                    return Err(format!("unsupported layer {id}"));
                }
                let start = layer["t_start_us"].as_i64().ok_or("start")?;
                let end = layer["t_end_us"].as_i64().ok_or("end")?;
                let source_in = p["src_in_us"].as_i64().ok_or("source in")?;
                let source_out = p["src_out_us"].as_i64().ok_or("source out")?;
                if start < 0
                    || end <= start
                    || end > duration
                    || source_in < 0
                    || source_out <= source_in
                    || end - start > source_out - source_in
                {
                    return Err(format!("invalid interval for {id}"));
                }
                let key = p["media"].as_str().ok_or("media")?;
                let media = &project["media_pool"][key];
                let meta = &media["metadata"]["video"];
                // A proxy changes sampling resolution, never canvas geometry.
                let extent = media.get("preview_extent").unwrap_or(meta);
                clips.push(Clip {
                    id: id.into(),
                    source: source(resolve(key)?, meta, media["version"].as_str())?,
                    interval: start..end,
                    offset: source_in - start,
                    slot: 0,
                    params: params(p, extent, size)?,
                });
            }
        }
        let area = |w: u32, h: u32| u64::from(w) * u64::from(h);
        let inputs: Vec<_> = clips
            .iter()
            .map(|c| {
                (
                    c.interval.clone(),
                    &c.source,
                    area(c.source.width, c.source.height),
                )
            })
            .collect();
        let layout = schedule::layout(&inputs).ok_or("no video clips")?;
        for (clip, slot) in clips.iter_mut().zip(layout.slots) {
            clip.slot = slot;
        }
        let decoder_sizes: Vec<_> = layout
            .largest
            .iter()
            .map(|&i| {
                let s = &clips[i].source;
                (s.width, s.height)
            })
            .collect();
        // Each decoder writes one shared surface and imports into one wgpu
        // texture. The compositor owns one output, borrowed until the next draw.
        let texture_bytes = decoder_sizes
            .iter()
            .try_fold(area(size.0, size.1), |total, &(w, h)| {
                total.checked_add(area(w, h).checked_mul(2)?)
            })
            .and_then(|pixels| pixels.checked_mul(4))
            .ok_or("texture budget overflow")?;
        Ok(Self {
            grid,
            size,
            clips,
            first: layout.first,
            demand: Demand {
                decoder_sizes,
                texture_bytes,
            },
        })
    }
}
