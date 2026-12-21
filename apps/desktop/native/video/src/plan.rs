use super::{
    animation::Transform,
    scene::{Input, Layer, Resource, Scene, Size, Transition},
    schedule,
    timing::Clock,
    Clip, Demand, Snapshot, Source, RGBA8_BYTES, WORKING_BYTES,
};
use crate::description::{
    Animated, ContentTime, Direction, LayerInput, MediaSource, Position, SceneDescription,
    Transform as DescribedTransform, TransitionKind,
};
use std::{ops::Range, path::PathBuf};
use weftcut_eval::{Interpolate, MAX_RESIDENT_KEYFRAMES};
use weftcut_playback::Grid;

/// A typed scene cannot be compiled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanError {
    /// A still layer references a video source.
    ExpectedStill,
    /// Another scene validation failure with its diagnostic.
    Invalid(String),
}
impl std::fmt::Display for PlanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ExpectedStill => f.write_str("still layer references a video source"),
            Self::Invalid(message) => f.write_str(message),
        }
    }
}
impl std::error::Error for PlanError {}
impl From<String> for PlanError {
    fn from(message: String) -> Self {
        Self::Invalid(message)
    }
}
impl From<&str> for PlanError {
    fn from(message: &str) -> Self {
        Self::Invalid(message.into())
    }
}
type Result<T> = std::result::Result<T, PlanError>;

fn validate_animated<T: Interpolate + Copy>(
    value: &Animated<T>,
    valid: impl Fn(T) -> bool,
) -> Result<()> {
    if let Animated::Keyframed(keys, _) = value {
        if keys.is_empty() || keys.len() > MAX_RESIDENT_KEYFRAMES {
            return Err("invalid key count".into());
        }
        let mut previous = f64::NEG_INFINITY;
        for key in keys {
            if !key.t_us.is_finite() || key.t_us <= previous {
                return Err("unordered or non-finite key times".into());
            }
            previous = key.t_us;
            if !valid(key.value)
                || ![key.in_.0, key.in_.1, key.out.0, key.out.1]
                    .into_iter()
                    .all(f64::is_finite)
            {
                return Err("invalid keyframe values or tangents".into());
            }
        }
    } else if let Animated::Constant(value) = value {
        if !valid(*value) {
            return Err("invalid animated value".into());
        }
    }
    Ok(())
}

fn finite_pair(value: (f64, f64)) -> bool {
    value.0.is_finite() && value.1.is_finite()
}

fn validate_transform(value: &DescribedTransform) -> Result<()> {
    let finite = |value: &Animated<f64>| validate_animated(value, f64::is_finite);
    match &value.position {
        Position::Axes { x, y } => {
            finite(x)?;
            finite(y)?;
        }
        Position::Path { progress, nodes } => {
            finite(progress)?;
            if !(2..=MAX_RESIDENT_KEYFRAMES).contains(&nodes.len())
                || nodes.iter().any(|node| {
                    !finite_pair(node.point)
                        || !finite_pair(node.incoming)
                        || !finite_pair(node.outgoing)
                })
            {
                return Err("invalid path nodes".into());
            }
        }
    }
    for value in value.anchor.iter().chain(value.scale.iter()) {
        finite(value)?;
    }
    finite(&value.rotation_degrees)?;
    finite(&value.opacity)?;
    if value
        .fade_us
        .iter()
        .any(|fade| !fade.is_finite() || *fade < 0.0)
    {
        return Err("invalid fade".into());
    }
    let [left, top, right, bottom] = value.crop;
    if ![left, top, right, bottom].into_iter().all(f32::is_finite)
        || left < 0.0
        || top < 0.0
        || right <= left
        || bottom <= top
        || right > 1.000001
        || bottom > 1.000001
    {
        return Err("invalid crop".into());
    }
    Ok(())
}

fn validate_content_time(value: &ContentTime) -> Result<()> {
    if value.source_in.num() < 0
        || value.source_out.compare(value.source_in).is_le()
        || value.rate.num() <= 0
    {
        return Err("invalid content time".into());
    }
    Ok(())
}

struct Builder<'a> {
    description: &'a SceneDescription,
    clips: Vec<Clip>,
    resources: Vec<Resource>,
    images: std::collections::HashMap<(&'a std::path::Path, Size), usize>,
    ancestors: Vec<String>,
    placements: Vec<String>,
    count: usize,
}

impl Builder<'_> {
    fn allocate(&mut self, resource: Resource) -> usize {
        self.resources.push(resource);
        self.resources.len() - 1
    }

    fn compile(&mut self, id: &str, clock: Clock, visible: Range<i64>) -> Result<Scene> {
        if self.ancestors.len() >= 64 || self.ancestors.iter().any(|s| s == id) {
            return Err("invalid composition nesting".into());
        }
        self.ancestors.push(id.into());
        let comp = self
            .description
            .compositions
            .get(id)
            .ok_or("missing composition")?;
        let canvas = comp.size;
        let duration = comp.duration_us;
        if canvas.0 == 0 || canvas.1 == 0 {
            return Err("composition size must be positive".into());
        }
        if comp.frame_rate.0 == 0 || comp.frame_rate.1 == 0 {
            return Err("frame rate must be positive".into());
        }
        if duration <= 0 {
            return Err("duration".into());
        }
        let visible = clock.project(0..duration, &visible)?;
        let mut scene = Scene {
            size: canvas,
            layers: vec![],
            transitions: vec![],
        };
        for track in &comp.tracks {
            for layer in &track.layers {
                self.count += 1;
                if self.count > 65536 {
                    return Err("expanded scene too large".into());
                }
                let id = layer.id.as_str();
                let start = layer.interval.start;
                let end = layer.interval.end;
                if start < 0 || end <= start || end > duration {
                    return Err(format!("invalid interval for {id}").into());
                }
                let span = end - start;
                let interval = clock.project(start..end, &visible)?;
                if interval.is_empty() {
                    continue;
                }
                let local = clock.local(start)?.validate(&interval)?;
                let (input, transform) = match &layer.input {
                    LayerInput::VideoClip {
                        media,
                        time,
                        transform,
                    } => {
                        validate_content_time(time)?;
                        validate_transform(transform)?;
                        let MediaSource::Video(media) = self
                            .description
                            .media
                            .get(media)
                            .ok_or("missing media source")?
                        else {
                            return Err("video clip references a still source".into());
                        };
                        if media.size.0 == 0 || media.size.1 == 0 {
                            return Err("video size must be positive".into());
                        }
                        if media.extent.0 == 0 || media.extent.1 == 0 {
                            return Err("media extent must be positive".into());
                        }
                        let index = self.clips.len();
                        self.clips.push(Clip {
                            id: id.into(),
                            placements: self.placements.clone(),
                            source: Source {
                                path: PathBuf::from(&media.path),
                                version: media.version.clone(),
                                decode_path: media.decode_path.clone(),
                                width: media.size.0,
                                height: media.size.1,
                                matrix: media.color.matrix,
                                primaries: media.color.primaries,
                                full_range: media.color.full_range,
                            },
                            interval: interval.clone(),
                            slot: 0,
                            clock: local.content(time, span)?.validate(&interval)?,
                        });
                        let extent = media.extent;
                        (
                            Input::Video(index),
                            Some(Transform::compile(transform.clone(), extent)),
                        )
                    }
                    LayerInput::StillImage { media, transform } => {
                        validate_transform(transform)?;
                        let media = self
                            .description
                            .media
                            .get(media)
                            .ok_or("missing media source")?;
                        let (path, extent) = match media {
                            MediaSource::Video(_) => return Err(PlanError::ExpectedStill),
                            MediaSource::Still(media) => (&media.path, media.extent),
                        };
                        if extent.0 == 0 || extent.1 == 0 {
                            return Err("media extent must be positive".into());
                        }
                        let key = (path.as_path(), extent);
                        let index = match self.images.get(&key) {
                            Some(&index) => index,
                            None => {
                                let index = self.allocate(Resource::Image(extent, path.clone()));
                                self.images.insert(key, index);
                                index
                            }
                        };
                        (
                            Input::Image(index),
                            Some(Transform::compile(transform.clone(), extent)),
                        )
                    }
                    LayerInput::SolidColor { size, color } => {
                        validate_animated(color, |_| true)?;
                        if size.0 == 0 || size.1 == 0 {
                            return Err("layer size must be positive".into());
                        }
                        let white = self
                            .resources
                            .iter()
                            .position(|r| matches!(r, Resource::White))
                            .unwrap_or_else(|| self.allocate(Resource::White));
                        (Input::Color(white, *size, color.clone().into()), None)
                    }
                    LayerInput::NestedComposition {
                        composition,
                        time,
                        transform,
                    } => {
                        validate_content_time(time)?;
                        validate_transform(transform)?;
                        self.placements.push(id.into());
                        let child_clock = local.content(time, span)?.validate(&interval)?;
                        let child = self.compile(composition, child_clock, interval.clone())?;
                        self.placements.pop();
                        let extent = child.size;
                        let input =
                            Input::Group(self.allocate(Resource::Target(extent)), Box::new(child));
                        (input, Some(Transform::compile(transform.clone(), extent)))
                    }
                };
                scene.layers.push(Layer {
                    id: id.into(),
                    interval,
                    clock: local,
                    span,
                    transform,
                    input,
                });
            }
        }
        self.transitions(&mut scene, &comp.transitions)?;
        self.ancestors.pop();
        Ok(scene)
    }

    fn transitions(
        &mut self,
        scene: &mut Scene,
        list: &[crate::description::Transition],
    ) -> Result<()> {
        let canvas = scene.size;
        let mut windows = vec![];
        let mut transitions = vec![];
        for tr in list {
            let index = |id: &str| scene.layers.iter().position(|l| l.id == id);
            let (Some(a), Some(b)) = (index(&tr.from_layer), index(&tr.to_layer)) else {
                continue;
            };
            let span = tr.duration_us;
            if span <= 0 {
                return Err("invalid transition duration".into());
            }
            if a == b {
                return Err("self transition".into());
            }
            let (mode, direction) = match tr.kind {
                TransitionKind::Crossfade => (1., None),
                TransitionKind::Wipe { direction } => (2., Some(direction)),
                TransitionKind::Slide { direction } => (3., Some(direction)),
            };
            let (x, y) = match direction {
                None => (0., 0.),
                Some(Direction::Left) => (-1., 0.),
                Some(Direction::Right) => (1., 0.),
                Some(Direction::Up) => (0., -1.),
                Some(Direction::Down) => (0., 1.),
            };
            let outgoing = &scene.layers[a].interval;
            let incoming = &scene.layers[b];
            let window = incoming.clock.project(0..span, &incoming.interval)?;
            let overlap = window.start.max(outgoing.start)..window.end.min(outgoing.end);
            if !overlap.is_empty() {
                windows.push((overlap, (), 1));
                transitions.push(([a, b], span, [mode, x, y]));
            }
        }
        if let Some(layout) = schedule::layout(&windows) {
            let targets: Vec<_> = layout
                .largest
                .iter()
                .map(|_| {
                    [
                        self.allocate(Resource::Target(canvas)),
                        self.allocate(Resource::Target(canvas)),
                    ]
                })
                .collect();
            for ((pair, span, kind), slot) in transitions.into_iter().zip(layout.slots) {
                scene.transitions.push(Transition {
                    pair,
                    surfaces: targets[slot],
                    span,
                    kind,
                    clock: scene.layers[pair[1]].clock,
                });
            }
        }
        Ok(())
    }
}

impl Snapshot {
    /// Compile and validate a scene before requesting any device resources.
    pub fn new(description: &SceneDescription) -> Result<Self> {
        let comp = description
            .compositions
            .get(&description.root)
            .ok_or("missing root composition")?;
        let duration = comp.duration_us;
        let grid = Grid::new(comp.frame_rate.0, comp.frame_rate.1, duration)
            .map_err(|_| "invalid frame grid")?;
        let mut builder = Builder {
            description,
            clips: vec![],
            resources: vec![],
            images: Default::default(),
            ancestors: vec![],
            placements: vec![],
            count: 0,
        };
        let scene = builder.compile(&description.root, Clock::root(), 0..duration)?;
        if scene.layers.is_empty() {
            return Err("no visible layers".into());
        }
        let Builder {
            mut clips,
            resources,
            ..
        } = builder;
        let size = scene.size;
        let area = |(w, h): Size| u64::from(w) * u64::from(h);
        let inputs: Vec<_> = clips
            .iter()
            .map(|c| {
                (
                    c.interval.clone(),
                    &c.source,
                    area((c.source.width, c.source.height)),
                )
            })
            .collect();
        let mut decoder_sizes = vec![];
        let first = if clips.is_empty() {
            None
        } else {
            let layout = schedule::layout(&inputs).ok_or("invalid video intervals")?;
            for (clip, slot) in clips.iter_mut().zip(layout.slots) {
                clip.slot = slot
            }
            for i in layout.largest {
                let s = &clips[i].source;
                decoder_sizes.push((s.width, s.height));
            }
            Some(layout.first)
        };
        let scene_bytes = resources
            .iter()
            .try_fold(0u64, |total, resource| {
                let resource_bytes = match resource {
                    // The upload lives beside the still while it is converted.
                    Resource::Image(..) => WORKING_BYTES + crate::STILL_BYTES,
                    Resource::Target(..) | Resource::White => WORKING_BYTES,
                };
                total.checked_add(area(resource.size()).checked_mul(resource_bytes)?)
            })
            .ok_or("scene size overflow")?;
        let texture_bytes = area(size)
            .checked_mul(WORKING_BYTES + RGBA8_BYTES)
            .and_then(|canvas| canvas.checked_add(scene_bytes))
            .ok_or("texture budget overflow")?;
        Ok(Self {
            grid,
            size,
            clips,
            first,
            scene: scene.into(),
            resources,
            demand: Demand {
                decoder_sizes,
                texture_bytes,
                scene_bytes,
            },
        })
    }
}
