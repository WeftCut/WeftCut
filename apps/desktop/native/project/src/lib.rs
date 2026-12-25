//! Translate the enabled picture graph of a schema-8 project to a typed scene.

mod animation;
mod media;
mod picture;
mod wire;

use animation::{animated, color, transform};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashSet},
    fmt,
    path::PathBuf,
};
use weftcut_video::{description::*, PlanError};
use wire::*;

#[derive(Clone, Default)]
pub struct Pictures {
    /// Host decisions by layer ID. A present None skips the layer.
    pub layers: BTreeMap<String, Option<PictureSource>>,
    /// Resolved Motif sequences by layer ID. A present None skips the layer.
    pub sequences: BTreeMap<String, Option<PictureSource>>,
    /// Round stationary, unrotated text to composition pixels.
    pub snap_at_rest: bool,
}

/// A document error or a reason to use the fallback renderer.
#[derive(Debug)]
pub enum Error {
    /// Visible layers still needing a host decision, sorted by ID.
    MissingPictures(Vec<String>),
    /// A well-formed feature, unavailable source or unsupported representation.
    Refused(String),
    /// A malformed field, broken reference or violated document invariant.
    Invalid(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingPictures(ids) => write!(f, "missing pictures for {}", ids.join(", ")),
            Self::Refused(s) | Self::Invalid(s) => f.write_str(s),
        }
    }
}
impl std::error::Error for Error {}
type Result<T> = std::result::Result<T, Error>;
fn invalid(s: impl Into<String>) -> Error {
    Error::Invalid(s.into())
}
fn refused(s: impl Into<String>) -> Error {
    Error::Refused(s.into())
}

fn timing(p: Record<'_>, still: bool) -> Result<ContentTime> {
    p.optional("preserve_pitch", boolean)?;
    let [a, b] = p.phases("source_phase")?;
    let window = p.optional("content_window", record)?;
    let rate = if let Some(map) = p.optional("time_map", record)? {
        if map.text("kind")? != "Affine" {
            return Err(refused("unsupported time map"));
        }
        exact(map.field("rate")?)?
    } else {
        Exact::ONE
    };
    let (start, end) = if let Some(w) = window {
        (whole(w.field("in_us")?)?, whole(w.field("out_us")?)?)
    } else if still {
        // A static image without an unwrapped content window has no cursor.
        (Exact::ZERO, Exact::ONE)
    } else {
        (
            whole(p.field("src_in_us")?)?,
            whole(p.field("src_out_us")?)?,
        )
    };
    let source_in = combine(start, a)?;
    let source_out = combine(end, b)?;
    if still && (source_in.num() < 0 || source_out.compare(source_in).is_le() || rate.num() <= 0) {
        return Err(invalid("invalid image timing"));
    }
    if let Some(interpolation) = p.optional("frame_interpolation", record)? {
        match interpolation.text("kind")? {
            "FrameSampling" => {}
            "FrameBlending" | "OpticalFlow" => {
                return Err(refused("unsupported frame interpolation"))
            }
            _ => return Err(invalid("invalid frame interpolation")),
        }
    }
    Ok(ContentTime {
        source_in,
        source_out,
        rate,
    })
}

fn effects(layer: Record<'_>, id: &str) -> Result<Vec<Effect>> {
    let mut chain = Vec::new();
    for value in layer.optional("effects", array)?.unwrap_or_default() {
        let e = record(value)?;
        let enabled = e
            .enabled()
            .map_err(|_| refused(format!("invalid effects on {id}")))?;
        if !enabled {
            continue;
        }
        let kind = match e.text("kind")? {
            "brightness" => EffectKind::Brightness,
            "contrast" => EffectKind::Contrast,
            "saturation" => EffectKind::Saturation,
            "highlights" => EffectKind::Highlights,
            "blur" => EffectKind::Blur,
            "sharpen" => EffectKind::Sharpen,
            "chromakey" => EffectKind::ChromaKey,
            _ => continue,
        };
        let source = e.optional("params", record)?;
        let params = kind
            .parameters()
            .iter()
            .map(|&(key, default)| {
                let track = match source {
                    Some(params) => params.nullable(key, |v| animated(record(v)?, number))?,
                    None => None,
                };
                Ok(track
                    .filter(
                        |track| !matches!(track, Animated::Keyframed(keys, _) if keys.is_empty()),
                    )
                    .unwrap_or(Animated::Constant(default)))
            })
            .collect::<Result<_>>()?;
        chain.push(Effect { kind, params });
    }
    Ok(chain)
}

fn transition(r: Record<'_>) -> Result<Transition> {
    let spec = r.object("kind")?;
    let direction = || match spec.text("direction")? {
        "left" => Ok(Direction::Left),
        "right" => Ok(Direction::Right),
        "up" => Ok(Direction::Up),
        "down" => Ok(Direction::Down),
        _ => Err(invalid("invalid transition direction")),
    };
    let kind = match spec.text("kind")? {
        "Crossfade" => TransitionKind::Crossfade,
        "Wipe" => TransitionKind::Wipe {
            direction: direction()?,
        },
        "Slide" => TransitionKind::Slide {
            direction: direction()?,
        },
        _ => return Err(refused("unknown transition")),
    };
    let duration_us = r.time("duration_us")?;
    if r.optional("extended_us", whole)?
        .is_some_and(|v| !(0..=duration_us).contains(&v.num()))
    {
        return Err(invalid("invalid transition extension"));
    }
    Ok(Transition {
        from_layer: r.id("from_layer")?.into(),
        to_layer: r.id("to_layer")?.into(),
        duration_us,
        kind,
    })
}

fn identities(compositions: Record<'_>) -> Result<()> {
    let mut ids = HashSet::new();
    for (id, value) in compositions.entries() {
        let c = record(value)?;
        if c.optional("id", text)?.is_some_and(|v| v != id) {
            return Err(invalid("composition id mismatch"));
        }
        for track in c.list("tracks")? {
            let track = record(track)?;
            if !track.enabled()? {
                continue;
            }
            for layer in track.list("layers")? {
                let layer = record(layer)?;
                if layer.enabled()? && !ids.insert(layer.id("id")?) {
                    return Err(invalid(format!("duplicate layer {}", layer.id("id")?)));
                }
            }
        }
    }
    Ok(())
}

struct Builder<'a> {
    pictures: &'a Pictures,
    missing: Vec<String>,
    explicit_paths: bool,
    project: Record<'a>,
    media: BTreeMap<String, MediaSource>,
    pending: Vec<&'a str>,
}

impl<'a> Builder<'a> {
    fn input(&mut self, p: Record<'a>, id: &str) -> Result<LayerInput> {
        let input = match p.text("kind")? {
            "VideoClip" | "ImageOverlay" => {
                let video = p.text("kind")? == "VideoClip";
                let key = p.id("media")?;
                let item = self.project.object("media_pool")?.object(key)?;
                let time = timing(p, !video)?;
                let transform = transform(p)?;
                if video
                    && item
                        .object("metadata")?
                        .nullable("duration_us", whole)?
                        .is_some_and(|duration| time.source_out.compare(duration).is_gt())
                {
                    return Err(invalid("source window exceeds media duration"));
                }
                if let Some(source) = self.media.get(key) {
                    if matches!(source, MediaSource::Video(_)) != video {
                        return Err(refused("incompatible media kind"));
                    }
                } else {
                    self.media
                        .insert(key.into(), media::source(item, video, self.explicit_paths)?);
                }
                if video {
                    LayerInput::VideoClip {
                        media: key.into(),
                        time,
                        transform,
                    }
                } else {
                    LayerInput::StillImage {
                        media: key.into(),
                        transform,
                    }
                }
            }
            "CompositionRef" => {
                let composition = p.id("composition")?;
                self.pending.push(composition);
                LayerInput::NestedComposition {
                    composition: composition.into(),
                    time: timing(p, false)?,
                    transform: transform(p)?,
                }
            }
            "Color" => LayerInput::SolidColor {
                size: p.size()?,
                color: animated(p.object("color")?, color)?,
            },
            _ => return Err(refused(format!("unsupported layer {id}"))),
        };
        Ok(input)
    }

    fn composition(&mut self, c: Record<'a>) -> Result<Composition> {
        let fps = c.object("fps")?;
        let frame_rate = (fps.dimension("num")?, fps.dimension("den")?);
        let duration_us = c.time("duration_us")?;
        let size = c.size()?;
        let mut tracks = Vec::new();
        let mut all = HashSet::new();
        let mut visible = HashSet::new();
        for track in c.list("tracks")? {
            let r = record(track)?;
            let enabled = r.enabled()?;
            let mut layers = Vec::new();
            for layer in r.list("layers")? {
                let l = record(layer)?;
                let id = l.id("id")?;
                all.insert(id);
                if !enabled || !l.enabled()? {
                    continue;
                }
                let params = l.object("params")?;
                let kind = params.text("kind")?;
                if kind == "Audio" {
                    continue;
                }
                let interval = l.time("t_start_us")?..l.time("t_end_us")?;
                let input = match kind {
                    "Text" => None,
                    "Motif" => {
                        let Some(binding) = self.pictures.sequences.get(id) else {
                            return Err(refused(format!("unsupported layer {id}")));
                        };
                        let Some(picture) = binding else { continue };
                        if picture.sequence.is_none() {
                            return Err(refused(format!("unsupported layer {id}")));
                        }
                        Some(LayerInput::Picture {
                            picture: PictureSource {
                                frame: None,
                                ..*picture
                            },
                            transform: animation::sprite_transform(params).map_err(
                                |e| match e {
                                    Error::Refused(reason) => refused(format!("{reason} on {id}")),
                                    _ => invalid(format!("{e} on {id}")),
                                },
                            )?,
                            motion: EdgeMotion::default(),
                            snap_at_rest: false,
                        })
                    }
                    _ => Some(self.input(params, id)?),
                };
                if params
                    .optional("blend_mode", text)?
                    .is_some_and(|mode| mode != "Normal")
                {
                    let feature = "unsupported blend_mode: expected Normal";
                    return Err(if input.is_some() && kind != "Motif" {
                        refused(feature)
                    } else {
                        refused(format!("{feature} on {id}"))
                    });
                }
                let effects = effects(l, id)?;
                let input = if let Some(input) = input {
                    input
                } else {
                    let motion = picture::motion(
                        params,
                        id,
                        interval.end.saturating_sub(interval.start) as f64,
                    )?;
                    match self.pictures.layers.get(id) {
                        None => {
                            self.missing.push(id.to_owned());
                            continue;
                        }
                        Some(None) => continue,
                        Some(Some(picture)) => LayerInput::Picture {
                            picture: *picture,
                            transform: transform(params)?,
                            motion,
                            snap_at_rest: self.pictures.snap_at_rest,
                        },
                    }
                };
                visible.insert(id);
                layers.push(Layer {
                    id: id.into(),
                    interval,
                    effects,
                    input,
                });
            }
            if !layers.is_empty() {
                tracks.push(Track { layers });
            }
        }
        let mut transitions = Vec::new();
        for value in c.list("transitions")? {
            let tr = transition(record(value)?)?;
            let pair = [tr.from_layer.as_str(), tr.to_layer.as_str()];
            if !pair.iter().all(|id| all.contains(id)) {
                return Err(invalid("missing transition participant"));
            }
            if pair.iter().all(|id| visible.contains(id)) {
                transitions.push(tr);
            }
        }
        if c.text("color_space")? != "Bt709" {
            return Err(refused("expected BT.709"));
        }
        Ok(Composition {
            size,
            frame_rate,
            duration_us,
            tracks,
            transitions,
        })
    }
}

/// Read the picture fields of a schema-8 document with probed media facts.
/// Resolve each used media ID once after graph validation. A resolver failure
/// means the source is unavailable. Only an admitted renderer opens media.
pub fn describe(
    project: &Value,
    pictures: &Pictures,
    resolve: impl FnMut(&str) -> std::result::Result<PathBuf, String>,
) -> Result<SceneDescription> {
    build_scene(project, pictures, resolve, false)
}

/// Like [describe], requiring an explicit decode_path on each used video.
/// A missing selection is [Error::Invalid] before any path is resolved.
pub fn describe_with_explicit_paths(
    project: &Value,
    pictures: &Pictures,
    resolve: impl FnMut(&str) -> std::result::Result<PathBuf, String>,
) -> Result<SceneDescription> {
    build_scene(project, pictures, resolve, true)
}

fn build_scene(
    project: &Value,
    pictures: &Pictures,
    mut resolve: impl FnMut(&str) -> std::result::Result<PathBuf, String>,
    explicit_paths: bool,
) -> Result<SceneDescription> {
    let project = record(project)?;
    if integer(project.field("schema_version")?)? != 8 {
        return Err(refused("unsupported schema"));
    }
    let root = project.id("root_id")?;
    let entries = project.object("compositions")?;
    identities(entries)?;
    let mut builder = Builder {
        pictures,
        missing: vec![],
        explicit_paths,
        project,
        media: BTreeMap::new(),
        pending: vec![root],
    };
    let mut compositions = BTreeMap::new();
    while let Some(id) = builder.pending.pop() {
        if compositions.contains_key(id) {
            continue;
        }
        let c = builder.composition(entries.object(id)?)?;
        compositions.insert(id.to_owned(), c);
    }
    if !builder.missing.is_empty() {
        builder.missing.sort_unstable();
        return Err(Error::MissingPictures(builder.missing));
    }
    let mut scene = SceneDescription {
        root: root.into(),
        compositions,
        media: builder.media,
    };
    scene.validate().map_err(|e| match e {
        PlanError::Picture(..)
        | PlanError::EmptyRoot
        | PlanError::Representation(_)
        | PlanError::Depth
        | PlanError::Expansion
        | PlanError::ExpectedStill => refused(e.to_string()),
        PlanError::Invalid(s) => invalid(s),
    })?;
    for (id, source) in &mut scene.media {
        media::set_path(source, resolve(id).map_err(refused)?)?;
    }
    Ok(scene)
}

#[cfg(test)]
mod tests;
