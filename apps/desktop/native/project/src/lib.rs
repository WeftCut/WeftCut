use serde_json::Value;
use std::{
    collections::{BTreeMap, HashSet},
    fmt,
    ops::Range,
    path::PathBuf,
};
use weftcut_video::description::{
    Animated, Composition, ContentTime, Direction, Extrapolate, Extrapolation, Kf, Layer,
    LayerInput, Matrix, MediaSource, PathNode, Position, Primaries, SceneDescription, SourceColor,
    StillSource, Track, Transform, Transition, TransitionKind, VideoSource, MAX_RESIDENT_KEYFRAMES,
};

#[derive(Debug)]
pub enum Error {
    Refused(String),
    Invalid(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused(reason) | Self::Invalid(reason) => f.write_str(reason),
        }
    }
}

impl std::error::Error for Error {}

type Result<T> = std::result::Result<T, Error>;

fn text(value: &Value) -> Result<&str> {
    value.as_str().ok_or_else(|| invalid("expected string"))
}

fn optional_text(value: &Value) -> Result<Option<&str>> {
    if value.is_null() {
        Ok(None)
    } else {
        text(value).map(Some)
    }
}

fn integer(value: &Value) -> Result<i64> {
    if let Some(value) = value.as_i64() {
        return Ok(value);
    }
    if let Some(value) = value.as_u64() {
        return i64::try_from(value).map_err(|_| refused("integer is out of range"));
    }
    Err(invalid("expected integer"))
}

fn invalid(message: impl Into<String>) -> Error {
    Error::Invalid(message.into())
}

fn refused(message: impl Into<String>) -> Error {
    Error::Refused(message.into())
}

fn number(value: &Value) -> Result<f64> {
    value
        .as_f64()
        .ok_or_else(|| invalid("expected number"))
        .and_then(|number| {
            if number.is_finite() {
                Ok(number)
            } else {
                Err(refused("non-finite number"))
            }
        })
}

fn dimension(value: &Value) -> Result<u32> {
    if let Some(value) = value.as_i64() {
        return u32::try_from(value).map_err(|_| refused("dimension or rate is out of range"));
    }
    value
        .as_u64()
        .ok_or_else(|| invalid("expected integer dimension or rate"))
        .and_then(|v| u32::try_from(v).map_err(|_| refused("dimension or rate is too large")))
}

fn fraction(value: &Value) -> Result<f64> {
    if value.is_null() {
        return Ok(0.);
    }
    let n = number(&value["num"])?;
    let d = number(&value["den"])?;
    if d <= 0. || n < 0. || n >= d {
        return Err(refused("invalid fractional time"));
    }
    Ok(n / d)
}

fn exact(value: &Value) -> Result<weftcut_video::description::Exact> {
    let numerator = integer(&value["num"])?;
    let denominator = integer(&value["den"])?;
    weftcut_video::description::Exact::from_wire(numerator, denominator)
        .map_err(|error| refused(format!("invalid mapping: {error:?}")))
}

fn point(value: &Value) -> Result<(f64, f64)> {
    Ok((number(&value["x"])?, number(&value["y"])?))
}

fn optional_bool(value: &Value) -> Result<bool> {
    if value.is_null() {
        Ok(false)
    } else {
        value.as_bool().ok_or_else(|| invalid("expected boolean"))
    }
}

fn direction(value: &Value) -> Result<Direction> {
    match text(value)? {
        "left" => Ok(Direction::Left),
        "right" => Ok(Direction::Right),
        "up" => Ok(Direction::Up),
        "down" => Ok(Direction::Down),
        _ => Err(refused("unknown direction")),
    }
}

fn color(value: &Value) -> Result<weftcut_video::description::Rgba8> {
    let channel = |key: &str| {
        let value = integer(&value[key])?;
        u8::try_from(value).map_err(|_| refused("color channel is out of range"))
    };
    Ok(weftcut_video::description::Rgba8 {
        r: channel("r")?,
        g: channel("g")?,
        b: channel("b")?,
        a: channel("a")?,
    })
}

fn ease_dir(value: &Value) -> Result<weftcut_video::description::EaseDir> {
    use weftcut_video::description::EaseDir;
    match text(value)? {
        "In" => Ok(EaseDir::In),
        "Out" => Ok(EaseDir::Out),
        "InOut" => Ok(EaseDir::InOut),
        _ => Err(refused("unsupported easing direction")),
    }
}

fn segment(value: &Value) -> Result<weftcut_video::description::Segment> {
    use weftcut_video::description::Segment;
    match text(&value["kind"])? {
        "Spline" => Ok(Segment::Spline),
        "Hold" => Ok(Segment::Hold),
        "Linear" => Ok(Segment::Linear),
        "Elastic" => Ok(Segment::Elastic {
            dir: ease_dir(&value["dir"])?,
            amplitude: number(&value["amplitude"])?,
            period: number(&value["period"])?,
        }),
        "Bounce" => Ok(Segment::Bounce {
            dir: ease_dir(&value["dir"])?,
        }),
        _ => Err(refused("unsupported keyframe easing")),
    }
}

fn extrapolation(value: &Value) -> Result<Extrapolation> {
    fn one(value: &Value) -> Result<Extrapolate> {
        match text(value)? {
            "Hold" => Ok(Extrapolate::Hold),
            "Loop" => Ok(Extrapolate::Loop),
            "PingPong" => Ok(Extrapolate::PingPong),
            "Offset" => Ok(Extrapolate::Offset),
            "Continue" => Ok(Extrapolate::Continue),
            _ => Err(refused("unsupported extrapolation")),
        }
    }
    Ok(Extrapolation {
        before: one(&value["before"])?,
        after: one(&value["after"])?,
    })
}

fn animated<T>(value: &Value, read: fn(&Value) -> Result<T>) -> Result<Animated<T>> {
    match text(&value["mode"])? {
        "Static" => Ok(Animated::Constant(read(&value["value"])?)),
        "Keyframed" => {
            let keys = value["value"]
                .as_array()
                .ok_or_else(|| invalid("expected keyframe list"))?;
            if keys.is_empty() || keys.len() > MAX_RESIDENT_KEYFRAMES {
                return Err(refused("invalid key count"));
            }
            let mut result = Vec::with_capacity(keys.len());
            let mut last = f64::NEG_INFINITY;
            for key in keys {
                let t_us = number(&key["t_us"])? + fraction(&key["time_fraction"])?;
                if !t_us.is_finite() || t_us <= last {
                    return Err(refused("unordered or non-finite keys"));
                }
                last = t_us;
                let (ix, iy) = point(&key["in"])?;
                let (ox, oy) = point(&key["out"])?;
                result.push(Kf {
                    t_us,
                    value: read(&key["value"])?,
                    in_: (ix, iy),
                    out: (ox, oy),
                    segment: segment(&key["segment"])?,
                });
            }
            Ok(Animated::Keyframed(
                result,
                extrapolation(&value["extrapolate"])?,
            ))
        }
        _ => Err(refused("unsupported animated value")),
    }
}

fn position(value: &Value) -> Result<Position> {
    match text(&value["mode"])? {
        "XY" => Ok(Position::Axes {
            x: animated(&value["x"], number)?,
            y: animated(&value["y"], number)?,
        }),
        "Path" => {
            let nodes = value["path"]["nodes"]
                .as_array()
                .ok_or_else(|| invalid("expected path nodes"))?;
            if !(2..=MAX_RESIDENT_KEYFRAMES).contains(&nodes.len()) {
                return Err(refused("invalid path node count"));
            }
            let nodes = nodes
                .iter()
                .map(|node| {
                    let anchor = point(&node["point"])?;
                    let incoming = point(&node["in_handle"])?;
                    let outgoing = point(&node["out_handle"])?;
                    let cubic = match text(&node["segment"])? {
                        "Line" => false,
                        "Cubic" => true,
                        _ => return Err(refused("unsupported path segment")),
                    };
                    Ok(PathNode {
                        point: anchor,
                        incoming,
                        outgoing,
                        cubic,
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            Ok(Position::Path {
                progress: animated(&value["progress"], number)?,
                nodes,
            })
        }
        _ => Err(refused("unsupported position path")),
    }
}

fn transform(params: &Value) -> Result<Transform> {
    let value = &params["transform"];
    let fade = |key: &str, phase: &str| -> Result<f64> {
        let us = if params[key].is_null() {
            0.
        } else {
            number(&params[key])?
        };
        if us < 0. {
            return Err(refused("negative fade"));
        }
        Ok(us + fraction(&params["fade_phase"][phase])?)
    };
    let crop = if params["crop"].is_null() {
        [0., 0., 1., 1.]
    } else {
        let c = &params["crop"];
        let (x, y, w, h) = (
            number(&c["x"])?,
            number(&c["y"])?,
            number(&c["w"])?,
            number(&c["h"])?,
        );
        if x < 0. || y < 0. || w <= 0. || h <= 0. || x + w > 1.000001 || y + h > 1.000001 {
            return Err(refused("invalid crop"));
        }
        [x as f32, y as f32, (x + w) as f32, (y + h) as f32]
    };
    Ok(Transform {
        position: position(&value["position"])?,
        anchor: [
            animated(&value["anchor_x"], number)?,
            animated(&value["anchor_y"], number)?,
        ],
        scale: [
            animated(&value["scale_x"], number)?,
            animated(&value["scale_y"], number)?,
        ],
        rotation_degrees: animated(&value["rotation_deg"], number)?,
        opacity: animated(&params["opacity"], number)?,
        flipped: [
            optional_bool(&params["flip_h"])?,
            optional_bool(&params["flip_v"])?,
        ],
        fade_us: [fade("fade_in_us", "in")?, fade("fade_out_us", "out")?],
        crop,
    })
}

fn content_time(params: &Value) -> Result<ContentTime> {
    if !params["frame_interpolation"].is_null()
        && text(&params["frame_interpolation"]["kind"])? != "FrameSampling"
    {
        return Err(refused("unsupported frame interpolation"));
    }
    let phase = |key: &str, side: &str| -> Result<weftcut_video::description::Exact> {
        let whole = integer(&params[key])?;
        if whole < 0 {
            return Err(refused("negative source bound"));
        }
        let base = weftcut_video::description::Exact::new(whole, 1)
            .map_err(|e| refused(format!("invalid mapping: {e:?}")))?;
        if params["source_phase"].is_null() {
            return Ok(base);
        }
        let value = exact(&params["source_phase"][side])?;
        if value.num() < 0 || value.num() >= value.den() {
            return Err(refused("invalid source phase"));
        }
        base.plus(value)
            .map_err(|e| refused(format!("invalid mapping: {e:?}")))
    };
    let rate = if params["time_map"].is_null() {
        weftcut_video::description::Exact::ONE
    } else {
        if text(&params["time_map"]["kind"])? != "Affine" {
            return Err(refused("unsupported time map"));
        }
        exact(&params["time_map"]["rate"])?
    };
    let source_in = phase("src_in_us", "in")?;
    let source_out = phase("src_out_us", "out")?;
    if source_out.compare(source_in).is_le() || rate.num() <= 0 {
        return Err(refused("invalid content time"));
    }
    Ok(ContentTime {
        source_in,
        source_out,
        rate,
    })
}

fn decode_path(item: &Value) -> Result<weftcut_video::DecodePath> {
    match item.get("decode_path") {
        None => Ok(weftcut_video::DecodePath::Software),
        Some(value) => {
            let lane = value
                .get("lane")
                .and_then(Value::as_str)
                .ok_or_else(|| refused("unknown decode path"))?;
            match lane {
                "sw" => Ok(weftcut_video::DecodePath::Software),
                "d3d11va" => Ok(weftcut_video::DecodePath::D3d11va),
                "nvdec" => Ok(weftcut_video::DecodePath::Nvdec),
                "videotoolbox" => Ok(weftcut_video::DecodePath::VideoToolbox),
                "vaapi" => {
                    let device = value
                        .get("device")
                        .and_then(Value::as_str)
                        .filter(|device| !device.is_empty())
                        .ok_or_else(|| refused("unknown decode path"))?;
                    Ok(weftcut_video::DecodePath::Vaapi {
                        device: device.into(),
                    })
                }
                _ => Err(refused("unknown decode path")),
            }
        }
    }
}

fn source(
    path: PathBuf,
    meta: &Value,
    version: Option<&str>,
    decode_path: weftcut_video::DecodePath,
) -> Result<VideoSource> {
    let size = (dimension(&meta["width"])?, dimension(&meta["height"])?);
    let pixel_format = text(&meta["pix_fmt"])?;
    let transfer = optional_text(&meta["color_transfer"])?;
    // `yuvj420p` is how ffprobe names full-range 8-bit 4:2:0, and BT.2020's SDR
    // transfers are BT.709's.
    if !matches!(pixel_format, "yuv420p" | "yuvj420p")
        || !matches!(
            transfer,
            Some("bt709" | "smpte170m" | "iec61966-2-1" | "bt2020-10" | "bt2020-12") | None
        )
    {
        return Err(refused("expected 8-bit SDR video"));
    }
    // Match the SDR policy in ffprobeColorSpace.ts before decoder admission.
    let matrix = match optional_text(&meta["color_matrix"])? {
        Some("bt2020nc") => Matrix::Bt2020Ncl,
        Some("bt709") => Matrix::Bt709,
        Some("smpte170m") => Matrix::Smpte170m,
        Some("bt470bg") => Matrix::Bt470bg,
        None if size.0 >= 1280 || size.1 > 576 => Matrix::Bt709,
        None => Matrix::Smpte170m,
        _ => return Err(refused("unsupported color matrix")),
    };
    let primaries = match optional_text(&meta["color_primaries"])? {
        Some("bt470bg") => Primaries::Bt470bg,
        Some("bt2020") => Primaries::Bt2020,
        _ => Primaries::Bt709,
    };
    let color_range = optional_text(&meta["color_range"])?;
    Ok(VideoSource {
        path,
        version: version.map(String::from),
        decode_path,
        size,
        extent: size,
        color: SourceColor {
            matrix,
            primaries,
            full_range: color_range == Some("pc"),
        },
    })
}

fn media_source(
    project: &Value,
    id: &str,
    is_video: bool,
    resolve: &mut impl FnMut(&str) -> std::result::Result<PathBuf, String>,
) -> Result<MediaSource> {
    let pool = project
        .get("media_pool")
        .filter(|pool| pool.is_object())
        .ok_or_else(|| invalid("expected media pool object"))?;
    let item = pool.get(id).ok_or_else(|| refused("missing media item"))?;
    let kind = text(&item["kind"])?;
    if is_video && kind != "Video" {
        return Err(refused("clip media is not video"));
    }
    if !matches!(kind, "Video" | "Image") {
        return Err(refused("unsupported media kind"));
    }
    let metadata = item
        .get("metadata")
        .filter(|metadata| metadata.is_object())
        .ok_or_else(|| invalid("expected media metadata object"))?;
    let meta = match metadata.get("video") {
        None | Some(Value::Null) => return Err(refused("media has no video metadata")),
        Some(meta) if meta.is_object() => meta,
        Some(_) => return Err(invalid("expected video metadata object")),
    };
    let path = resolve(id).map_err(refused)?;
    let version = optional_text(&item["version"])?;
    if kind == "Video" {
        let mut source = source(path, meta, version, decode_path(item)?)?;
        let extent = item.get("preview_extent").unwrap_or(meta);
        source.extent = (dimension(&extent["width"])?, dimension(&extent["height"])?);
        Ok(MediaSource::Video(source))
    } else {
        let animated = item["animated"]
            .as_bool()
            .ok_or_else(|| invalid("expected animated flag"))?;
        let frames = if meta["nb_frames"].is_null() {
            1
        } else {
            let frames = integer(&meta["nb_frames"])?;
            u64::try_from(frames).map_err(|_| refused("negative frame count"))?
        };
        if animated || frames > 1 {
            return Err(refused("animated still"));
        }
        let extension = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if !matches!(
            extension.to_ascii_lowercase().as_str(),
            "png" | "jpg" | "jpeg"
        ) {
            return Err(refused("still is not PNG or JPEG"));
        }
        let size = (dimension(&meta["width"])?, dimension(&meta["height"])?);
        Ok(MediaSource::Still(StillSource { path, extent: size }))
    }
}

fn transition(value: &Value) -> Result<Transition> {
    let kind = match text(&value["kind"]["kind"])? {
        "Crossfade" => TransitionKind::Crossfade,
        "Wipe" => TransitionKind::Wipe {
            direction: direction(&value["kind"]["direction"])?,
        },
        "Slide" => TransitionKind::Slide {
            direction: direction(&value["kind"]["direction"])?,
        },
        _ => return Err(refused("unknown transition")),
    };
    let duration_us = integer(&value["duration_us"])?;
    if duration_us <= 0 {
        return Err(refused("invalid transition duration"));
    }
    Ok(Transition {
        from_layer: text(&value["from_layer"])?.into(),
        to_layer: text(&value["to_layer"])?.into(),
        duration_us,
        kind,
    })
}

struct Builder<'a, F> {
    project: &'a Value,
    resolve: &'a mut F,
    compositions: BTreeMap<String, Composition>,
    media: BTreeMap<String, MediaSource>,
    visited: HashSet<String>,
    ancestors: Vec<String>,
}

impl<F: FnMut(&str) -> std::result::Result<PathBuf, String>> Builder<'_, F> {
    fn compile(&mut self, id: &str) -> Result<()> {
        if self.ancestors.len() >= 64 || self.ancestors.iter().any(|ancestor| ancestor == id) {
            return Err(refused("invalid composition nesting"));
        }
        if self.visited.contains(id) {
            return Ok(());
        }
        self.visited.insert(id.to_owned());
        self.ancestors.push(id.to_owned());
        let comp = self.project["compositions"]
            .get(id)
            .ok_or_else(|| refused("missing composition"))?;
        if text(&comp["color_space"])? != "Bt709" {
            return Err(refused("expected BT.709"));
        }
        let width = dimension(&comp["width"])?;
        let height = dimension(&comp["height"])?;
        let frame_rate = (
            dimension(&comp["fps"]["num"])?,
            dimension(&comp["fps"]["den"])?,
        );
        let duration_us = integer(&comp["duration_us"])?;
        if duration_us <= 0 {
            return Err(refused("duration must be positive"));
        }
        if width == 0 || height == 0 || frame_rate.0 == 0 || frame_rate.1 == 0 {
            return Err(refused("composition dimensions and rate must be positive"));
        }
        let tracks = comp["tracks"].as_array().ok_or_else(|| invalid("tracks"))?;
        let mut result_tracks = Vec::new();
        let mut ids = HashSet::new();
        for track in tracks {
            if !track["enabled"]
                .as_bool()
                .ok_or_else(|| invalid("track visibility"))?
            {
                continue;
            }
            let layers = track["layers"]
                .as_array()
                .ok_or_else(|| invalid("layers"))?;
            let mut result_layers = Vec::new();
            for layer in layers {
                if !layer["enabled"]
                    .as_bool()
                    .ok_or_else(|| invalid("layer visibility"))?
                {
                    continue;
                }
                let params = &layer["params"];
                let layer_kind = text(&params["kind"])?;
                if layer_kind == "Audio" {
                    continue;
                }
                let layer_id = text(&layer["id"])?;
                if layer
                    .get("effects")
                    .is_some_and(|effects| !effects.is_array())
                {
                    return Err(invalid("expected effects list"));
                }
                if layer["effects"]
                    .as_array()
                    .is_some_and(|effects| !effects.is_empty())
                {
                    return Err(refused(format!("unsupported effects on {layer_id}")));
                }
                if let Some(mode) = params.get("blend_mode") {
                    if text(mode)? != "Normal" {
                        return Err(refused("unsupported blend_mode: expected Normal"));
                    }
                }
                let start = integer(&layer["t_start_us"])?;
                let end = integer(&layer["t_end_us"])?;
                if start < 0 || end <= start || end > duration_us {
                    return Err(refused("invalid layer interval"));
                }
                let interval: Range<i64> = start..end;
                let input = match layer_kind {
                    "VideoClip" => {
                        let media_id = text(&params["media"])?;
                        let source = media_source(self.project, media_id, true, self.resolve)?;
                        self.media.entry(media_id.into()).or_insert(source);
                        LayerInput::VideoClip {
                            media: media_id.into(),
                            time: content_time(params)?,
                            transform: transform(params)?,
                        }
                    }
                    "ImageOverlay" => {
                        let media_id = text(&params["media"])?;
                        let source = media_source(self.project, media_id, false, self.resolve)?;
                        self.media.entry(media_id.into()).or_insert(source);
                        LayerInput::StillImage {
                            media: media_id.into(),
                            transform: transform(params)?,
                        }
                    }
                    "Color" => LayerInput::SolidColor {
                        size: (dimension(&params["width"])?, dimension(&params["height"])?),
                        color: animated(&params["color"], color)?,
                    },
                    "CompositionRef" => {
                        let child = text(&params["composition"])?;
                        self.compile(child)?;
                        LayerInput::NestedComposition {
                            composition: child.into(),
                            time: content_time(params)?,
                            transform: transform(params)?,
                        }
                    }
                    _ => return Err(refused(format!("unsupported layer {layer_id}"))),
                };
                ids.insert(layer_id.to_owned());
                result_layers.push(Layer {
                    id: layer_id.into(),
                    interval,
                    input,
                });
            }
            if !result_layers.is_empty() {
                result_tracks.push(Track {
                    layers: result_layers,
                });
            }
        }
        let mut transitions = Vec::new();
        for value in comp["transitions"]
            .as_array()
            .ok_or_else(|| invalid("transitions"))?
        {
            let from = text(&value["from_layer"])?;
            let to = text(&value["to_layer"])?;
            if ids.contains(from) && ids.contains(to) {
                transitions.push(transition(value)?);
            }
        }
        self.compositions.insert(
            id.into(),
            Composition {
                size: (width, height),
                frame_rate,
                duration_us,
                tracks: result_tracks,
                transitions,
            },
        );
        self.ancestors.pop();
        Ok(())
    }
}

/// Resolve trusted paths during planning. Only an admitted renderer opens media.
pub fn describe(
    project: &Value,
    mut resolve: impl FnMut(&str) -> std::result::Result<PathBuf, String>,
) -> Result<SceneDescription> {
    let schema_version = integer(&project["schema_version"])?;
    if schema_version != 8 {
        return Err(refused("unsupported schema"));
    }
    let root = text(&project["root_id"])?.to_owned();
    if !project["compositions"].is_object() {
        return Err(invalid("expected compositions object"));
    }
    if project["compositions"].get(&root).is_none() {
        return Err(refused("missing composition"));
    }
    let mut builder = Builder {
        project,
        resolve: &mut resolve,
        compositions: BTreeMap::new(),
        media: BTreeMap::new(),
        visited: HashSet::new(),
        ancestors: Vec::new(),
    };
    builder.compile(&root)?;
    if builder
        .compositions
        .get(&root)
        .is_some_and(|composition| composition.tracks.is_empty())
    {
        return Err(refused("no visible layers"));
    }
    Ok(SceneDescription {
        root,
        compositions: builder.compositions,
        media: builder.media,
    })
}

#[cfg(test)]
mod tests;
