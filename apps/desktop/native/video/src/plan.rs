use super::{
    animation::Transform,
    pictures::PictureFormat,
    scene::{Input, Layer, Resource, Scene, Size, Transition},
    schedule,
    timing::Clock,
    Clip, Demand, Snapshot, Source, RGBA8_BYTES, WORKING_BYTES,
};
use crate::description::{
    Animated, ContentTime, Direction, LayerInput, MediaSource, Position, SceneDescription,
    Transform as DescribedTransform, TransitionKind,
};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    ops::Range,
    sync::Arc,
};
use weftcut_eval::{Interpolate, MAX_RESIDENT_KEYFRAMES};
use weftcut_playback::Grid;

/// Maximum side of a supplied texture.
pub const MAX_PICTURE_SIDE: u32 = 8192;
/// Packed storage ceiling for a single unindexed raster.
pub const MAX_PICTURE_BYTES: u64 = 64 * 1024 * 1024;

/// Rejection before any GPU allocation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PictureError {
    /// Width or height is zero.
    Empty,
    /// A side exceeds the texture limit.
    Extent,
    /// Packed size exceeds the per-picture limit.
    Bytes,
    /// Payload differs from the declared packed size.
    Length,
    /// One key was given different dimensions.
    Conflict,
    /// Invalid anchor rectangle.
    Frame,
}

/// Check straight RGBA8 input when its rows arrive.
pub fn validate_picture(extent: Size, length: usize) -> std::result::Result<(), PictureError> {
    if length as u64 != packed_size(extent, PictureFormat::Rgba8)? {
        return Err(PictureError::Length);
    }
    Ok(())
}

fn packed_size(extent: Size, format: PictureFormat) -> std::result::Result<u64, PictureError> {
    let expected = raster_bytes(extent, format)?;
    if expected > MAX_PICTURE_BYTES {
        return Err(PictureError::Bytes);
    }
    Ok(expected)
}

fn raster_bytes((w, h): Size, format: PictureFormat) -> std::result::Result<u64, PictureError> {
    if w.min(h) == 0 {
        return Err(PictureError::Empty);
    }
    if w.max(h) > MAX_PICTURE_SIDE {
        return Err(PictureError::Extent);
    }
    Ok(u64::from(w) * u64::from(h) * format.packed())
}

/// A typed scene cannot be compiled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanError {
    /// A supplied picture cannot be staged.
    Picture(u64, PictureError),
    /// The root timeline has no picture layers to present.
    EmptyRoot,
    /// A still layer references a video source.
    ExpectedStill,
    /// Layer and transition placements exceed the scheduler's index space.
    Expansion,
    /// A Group chain exceeds the clock evaluator's nesting capacity.
    Depth,
    /// Valid data exceeds the representation used by the evaluator or GPU.
    Representation(String),
    /// Another scene validation failure with its diagnostic.
    Invalid(String),
}
impl std::fmt::Display for PlanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Picture(key, reason) => write!(f, "picture {key}: {reason:?}"),
            Self::EmptyRoot => f.write_str("no visible layers"),
            Self::Expansion => write!(
                f,
                "scene expansion exceeds {} scheduled windows",
                schedule::MAX_SCHEDULED_WINDOWS
            ),
            Self::Depth => write!(
                f,
                "composition nesting exceeds {} clock levels",
                crate::timing::MAX_CLOCK_DEPTH
            ),
            Self::ExpectedStill => f.write_str("still layer references a video source"),
            Self::Invalid(message) | Self::Representation(message) => f.write_str(message),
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
        if keys.len() > MAX_RESIDENT_KEYFRAMES {
            return Err(PlanError::Representation(
                "too many keyframes for the evaluator".into(),
            ));
        }
        if keys.is_empty() {
            return Err("invalid key count".into());
        }
        let mut previous = f64::NEG_INFINITY;
        for key in keys {
            if !key.t_us.is_finite() || key.t_us <= previous {
                return Err("unordered or non-finite key times".into());
            }
            previous = key.t_us;
            if let crate::description::Segment::Elastic {
                amplitude, period, ..
            } = key.segment
            {
                if !amplitude.is_finite() || amplitude < 1. || !period.is_finite() || period <= 0. {
                    return Err("invalid elastic segment".into());
                }
            }
            if !(0.0..=1.).contains(&key.in_.0)
                || !(0.0..=1.).contains(&key.out.0)
                || !valid(key.value)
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

fn drawable(limit: f64) -> Result<()> {
    if limit <= f64::from(f32::MAX) {
        Ok(())
    } else {
        Err(PlanError::Representation(
            "animation exceeds drawing precision".into(),
        ))
    }
}

// Bound each segment by its interpolation envelope. A continuing tail
// is linear, and Offset adds the endpoint difference once per period.
fn magnitude(value: &Animated<f64>, span: f64) -> f64 {
    use weftcut_eval::{eval_precise, Extrapolate, Segment};
    let (keys, ex) = match value {
        Animated::Constant(v) => return v.abs(),
        Animated::Keyframed(keys, ex) => (keys, *ex),
    };
    let (Some(first), Some(last)) = (keys.first(), keys.last()) else {
        return 0.;
    };
    if keys.len() == 1 {
        return first.value.abs();
    }
    let mut limit = first.value.abs();
    for pair in keys.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        let excess = match a.segment {
            Segment::Elastic {
                amplitude, period, ..
            } => {
                if !(std::f64::consts::TAU / period).is_finite() {
                    return f64::INFINITY;
                }
                amplitude
            }
            Segment::Spline => a.out.1.abs().max(b.in_.1.abs()),
            _ => 0.,
        };
        let peak = a.value.abs().max(b.value.abs()) + excess * (b.value - a.value).abs();
        if !peak.is_finite() {
            return f64::INFINITY;
        }
        limit = limit.max(peak);
    }
    let mut offset = 0_f64;
    for (t, mode) in [(0., ex.before), (span, ex.after)] {
        let end = eval_precise(keys, ex, t, first.value);
        if !end.is_finite() {
            return f64::INFINITY;
        }
        limit = limit.max(end.abs());
        if mode == Extrapolate::Offset {
            let periods = ((t - first.t_us) / (last.t_us - first.t_us)).floor();
            offset = offset.max((periods * (last.value - first.value)).abs());
        }
    }
    limit + offset
}

fn validate_transform(value: &DescribedTransform, size: Size, span: f64) -> Result<()> {
    let finite = |value: &Animated<f64>| validate_animated(value, f64::is_finite);
    match &value.position {
        Position::Axes { x, y } => {
            finite(x)?;
            finite(y)?;
            drawable(magnitude(x, span).max(magnitude(y, span)))?;
        }
        Position::Path { progress, nodes } => {
            finite(progress)?;
            if !(1..=crate::description::MAX_NODES).contains(&nodes.len())
                || nodes.iter().any(|node| {
                    !finite_pair(node.point)
                        || !finite_pair(node.incoming)
                        || !finite_pair(node.outgoing)
                })
            {
                return Err("invalid path nodes".into());
            }
            let mut reach = 0.;
            let mut length = 0.;
            for node in nodes {
                let norm = |(x, y): (f64, f64)| x.abs() + y.abs();
                let r = norm(node.point) + norm(node.incoming) + norm(node.outgoing);
                reach = r.max(reach);
                length += 2. * r;
            }
            drawable(reach + length * magnitude(progress, span))?;
        }
    }
    for (scale, px) in value.scale.iter().zip([size.0, size.1]) {
        finite(scale)?;
        drawable(magnitude(scale, span) * f64::from(px))?;
    }
    for anchor in &value.anchor {
        finite(anchor)?;
        drawable(magnitude(anchor, span))?;
    }
    finite(&value.rotation_degrees)?;
    finite(&value.opacity)?;
    drawable(magnitude(&value.opacity, span))?;
    drawable(magnitude(&value.rotation_degrees, span))?;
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

#[derive(Clone, Copy)]
struct Shape {
    windows: usize,
    depth: usize,
}
impl Shape {
    fn add(&mut self, n: usize) -> Result<()> {
        self.windows = self
            .windows
            .checked_add(n)
            .filter(|&count| count <= schedule::MAX_SCHEDULED_WINDOWS)
            .ok_or(PlanError::Expansion)?;
        Ok(())
    }
}

impl SceneDescription {
    /// Check the reachable authored graph and bound its expansion without
    /// compiling animation. Return the root grid. [Snapshot::new] checks each placed source window.
    pub fn validate(&self) -> Result<Grid> {
        self.shape(&self.root, &mut HashMap::new(), &mut HashSet::new())?;
        let root = self
            .compositions
            .get(&self.root)
            .ok_or("missing root composition")?;
        if root.tracks.iter().all(|track| track.layers.is_empty()) {
            return Err(PlanError::EmptyRoot);
        }
        Grid::new(root.frame_rate.0, root.frame_rate.1, root.duration_us)
            .map_err(|e| PlanError::Representation(format!("invalid root frame grid {e:?}")))
    }

    fn shape<'a>(
        &'a self,
        id: &'a str,
        done: &mut HashMap<&'a str, Shape>,
        visiting: &mut HashSet<&'a str>,
    ) -> Result<Shape> {
        // A cached subtree skips recursion, so count all its levels on this path.
        let cached = done.get(id);
        let levels = cached.map_or(1, |shape| shape.depth);
        if visiting
            .len()
            .checked_add(levels)
            .is_none_or(|depth| depth > crate::timing::MAX_CLOCK_DEPTH)
        {
            return Err(PlanError::Depth);
        }
        if let Some(shape) = cached {
            return Ok(*shape);
        }
        if !visiting.insert(id) {
            return Err(format!("composition cycle at {id}").into());
        }
        let c = self
            .compositions
            .get(id)
            .ok_or_else(|| format!("missing composition {id}"))?;
        if c.size.0.min(c.size.1) == 0
            || c.frame_rate.0.min(c.frame_rate.1) == 0
            || c.duration_us < 0
        {
            return Err(
                format!("invalid dimensions, rate or duration for composition {id}").into(),
            );
        }
        let mut shape = Shape {
            windows: 0,
            depth: 1,
        };
        shape.add(c.transitions.len())?;
        let mut ids = HashSet::new();
        for track in &c.tracks {
            shape.add(track.layers.len())?;
            for l in &track.layers {
                let name = &l.id;
                if !ids.insert(name) {
                    return Err(format!("duplicate layer {name} in {id}").into());
                }
                if l.interval.start < 0 || l.interval.is_empty() || l.interval.end > c.duration_us {
                    return Err(format!("invalid interval for {name} in {id}").into());
                }
                let check = |result: Result<()>| {
                    result.map_err(|err| {
                        let message = format!("layer {name} in {id}: {err}");
                        if matches!(err, PlanError::Representation(_)) {
                            PlanError::Representation(message)
                        } else {
                            PlanError::Invalid(message)
                        }
                    })
                };
                let span = l.interval.end.abs_diff(l.interval.start) as f64;
                for effect in &l.effects {
                    if effect.params.len() != effect.kind.parameters().len() {
                        return Err(format!("wrong parameter count on {name} in {id}").into());
                    }
                    for param in &effect.params {
                        check(validate_animated(param, f64::is_finite))?;
                        check(drawable(magnitude(param, span)))?;
                    }
                }
                let medium = |key: &str| {
                    self.media
                        .get(key)
                        .ok_or_else(|| format!("missing media {key} for {name}"))
                };
                match &l.input {
                    LayerInput::VideoClip {
                        media,
                        time,
                        transform,
                    } => {
                        check(validate_content_time(time))?;
                        let MediaSource::Video(v) = medium(media)? else {
                            return Err(format!("video layer {name} references a still").into());
                        };
                        check(validate_transform(transform, v.extent, span))?;
                        if v.size.0.min(v.size.1) == 0 || v.extent.0.min(v.extent.1) == 0 {
                            return Err(format!("empty video dimensions for {media}").into());
                        }
                    }
                    LayerInput::StillImage { media, transform } => {
                        let MediaSource::Still(v) = medium(media)? else {
                            return Err(PlanError::ExpectedStill);
                        };
                        check(validate_transform(transform, v.extent, span))?;
                        if v.extent.0.min(v.extent.1) == 0 {
                            return Err(format!("empty still dimensions for {media}").into());
                        }
                    }
                    LayerInput::Picture {
                        picture,
                        transform,
                        motion,
                        ..
                    } => {
                        check(validate_transform(transform, picture.extent, span))?;
                        if let Some(seq) = picture.sequence {
                            if seq.frames == 0
                                || seq.rate.num() <= 0
                                || Grid::index_before(seq.grid.0, seq.grid.1, 1).is_err()
                            {
                                return Err(format!("invalid picture sequence on {name}").into());
                            }
                        }
                        if let Some(f) = picture.frame {
                            for i in 0..2 {
                                if !(f.size[i] > 0.
                                    && f.origin[i].abs()
                                        + f.size[i] * magnitude(&transform.anchor[i], span)
                                        <= f64::from(f32::MAX))
                                {
                                    return Err(PlanError::Picture(
                                        picture.key,
                                        PictureError::Frame,
                                    ));
                                }
                            }
                        }
                        for edge in [motion.entrance, motion.exit].into_iter().flatten() {
                            if !edge.span_us.is_finite() {
                                return Err(PlanError::Representation(format!(
                                    "non-finite fade span on {name}"
                                )));
                            }
                            check(drawable(edge.offset.abs()))?;
                        }
                    }
                    LayerInput::SolidColor { size, color } => {
                        check(validate_animated(color, |_| true))?;
                        if size.0.min(size.1) == 0 {
                            return Err(format!("empty dimensions for {name}").into());
                        }
                    }
                    LayerInput::NestedComposition {
                        composition,
                        time,
                        transform,
                    } => {
                        check(validate_content_time(time))?;
                        let child = self.shape(composition, done, visiting)?;
                        let size = self
                            .compositions
                            .get(composition)
                            .ok_or("missing child")?
                            .size;
                        check(validate_transform(transform, size, span))?;
                        shape.add(child.windows)?;
                        shape.depth = shape
                            .depth
                            .max(child.depth.checked_add(1).ok_or(PlanError::Depth)?);
                    }
                }
            }
        }
        for tr in &c.transitions {
            if tr.duration_us <= 0
                || tr.from_layer == tr.to_layer
                || !ids.contains(&tr.from_layer)
                || !ids.contains(&tr.to_layer)
            {
                return Err(format!(
                    "invalid transition {} to {} in {id}",
                    tr.from_layer, tr.to_layer
                )
                .into());
            }
        }
        visiting.remove(id);
        done.insert(id, shape);
        Ok(shape)
    }
}

#[derive(Default)]
struct Assets<'a> {
    names: HashMap<&'a str, Arc<str>>,
    effects: HashMap<(&'a str, &'a str), super::scene::Chain>,
    transforms: HashMap<(&'a str, &'a str), Arc<Transform>>,
    colors: HashMap<(&'a str, &'a str), Arc<super::animation::Track<weftcut_eval::Rgba8>>>,
    sources: HashMap<&'a str, Arc<Source>>,
}

struct Builder<'a> {
    description: &'a SceneDescription,
    clips: Vec<Clip>,
    resources: Vec<Resource>,
    pictures: BTreeMap<u64, crate::PicturePlan>,
    picture_runs: usize,
    images: HashMap<(&'a std::path::Path, Size), usize>,
    white: Option<usize>,
    placements: Vec<Arc<str>>,
    effect_events: Vec<(u64, i64)>,
    scratch: Size,
    divisor: u32,
    assets: Assets<'a>,
    grid: Grid,
}

impl<'a> Builder<'a> {
    fn allocate(&mut self, resource: Resource) -> usize {
        let index = self.resources.len();
        self.resources.push(resource);
        index
    }

    fn compile(
        &mut self,
        composition_id: &'a str,
        clock: Clock,
        visible: Range<i64>,
    ) -> Result<Scene> {
        let comp = self
            .description
            .compositions
            .get(composition_id)
            .ok_or("missing composition")?;
        let canvas = comp.size;
        let duration = comp.duration_us;
        let mut indices = HashMap::new();
        let visible = clock.project(0..duration, &visible);
        let mut scene = Scene {
            size: canvas,
            layers: vec![],
            transitions: vec![],
        };
        for track in &comp.tracks {
            for layer in &track.layers {
                let id = layer.id.as_str();
                let key = (composition_id, id);
                let start = layer.interval.start;
                let end = layer.interval.end;
                let span = end.checked_sub(start).ok_or("layer duration overflow")?;
                let interval = clock.project(start..end, &visible);
                if interval.is_empty() {
                    continue;
                }
                let local = clock.local(start, interval.start)?;
                let name = self
                    .assets
                    .names
                    .entry(id)
                    .or_insert_with(|| Arc::from(id))
                    .clone();
                let (input, geometry) = match &layer.input {
                    LayerInput::VideoClip {
                        media,
                        time,
                        transform,
                    } => {
                        let media_id = media.as_str();
                        let Some(MediaSource::Video(media)) = self.description.media.get(media_id)
                        else {
                            return Err("expected video".into());
                        };
                        let index = self.clips.len();
                        self.clips.push(Clip {
                            id: name,
                            placements: self.placements.clone(),
                            source: self
                                .assets
                                .sources
                                .entry(media_id)
                                .or_insert_with(|| {
                                    Arc::new(Source {
                                        path: media.path.clone(),
                                        version: media.version.clone(),
                                        decode_path: media.decode_path.clone(),
                                        width: media.size.0,
                                        height: media.size.1,
                                        format: media.color.format,
                                        matrix: media.color.matrix,
                                        primaries: media.color.primaries,
                                        transfer: media.color.transfer,
                                        full_range: media.color.full_range,
                                    })
                                })
                                .clone(),
                            interval: interval.clone(),
                            slot: 0,
                            grid: self.grid,
                            clock: local
                                .content(time, &interval, self.grid)
                                .map_err(|e| format!("layer {id}: {e}"))?,
                        });
                        let extent = media.extent;
                        (Input::Video(index), Some((transform, extent)))
                    }
                    LayerInput::StillImage { media, transform } => {
                        let media = self
                            .description
                            .media
                            .get(media)
                            .ok_or("missing media source")?;
                        let (path, extent) = match media {
                            MediaSource::Video(_) => return Err(PlanError::ExpectedStill),
                            MediaSource::Still(media) => (&media.path, media.extent),
                        };
                        let key = (path.as_path(), extent);
                        let index = match self.images.get(&key) {
                            Some(&index) => index,
                            None => {
                                let index = self.allocate(Resource::Image(extent, path.clone()));
                                self.images.insert(key, index);
                                index
                            }
                        };
                        (Input::Image(index), Some((transform, extent)))
                    }
                    LayerInput::Picture {
                        picture, transform, ..
                    } => {
                        let key = picture.key;
                        let extent = picture.extent;
                        let validate = if picture.sequence.is_some() {
                            raster_bytes
                        } else {
                            packed_size
                        };
                        validate(extent, picture.format())
                            .map_err(|why| PlanError::Picture(key, why))?;
                        let plan = self
                            .pictures
                            .entry(key)
                            .or_insert_with(|| crate::PicturePlan::new(*picture));
                        let placement = crate::pictures::Placement::new(*picture, &local);
                        plan.place(&placement, self.grid, &interval, &mut self.picture_runs, id)?;
                        (Input::Picture(placement), Some((transform, extent)))
                    }
                    LayerInput::SolidColor { size, color } => {
                        let white = match self.white {
                            Some(i) => i,
                            None => {
                                let i = self.allocate(Resource::White);
                                self.white = Some(i);
                                i
                            }
                        };
                        let track = self
                            .assets
                            .colors
                            .entry(key)
                            .or_insert_with(|| Arc::new(color.clone().into()))
                            .clone();
                        (Input::Color(white, *size, track), None)
                    }
                    LayerInput::NestedComposition {
                        composition,
                        time,
                        transform,
                    } => {
                        self.placements.push(name);
                        let child_clock = local
                            .content(time, &interval, self.grid)
                            .map_err(|e| format!("layer {id}: {e}"))?;
                        let child = self.compile(composition, child_clock, interval.clone())?;
                        self.placements.pop();
                        let extent = child.size;
                        let input =
                            Input::Group(self.allocate(Resource::Target(extent)), Box::new(child));
                        (input, Some((transform, extent)))
                    }
                };
                let transform = geometry.map(|(t, extent)| {
                    self.assets
                        .transforms
                        .entry(key)
                        .or_insert_with(|| {
                            let (frame, motion, snap) = match &layer.input {
                                LayerInput::Picture {
                                    picture,
                                    motion,
                                    snap_at_rest,
                                    ..
                                } => (picture.frame, *motion, *snap_at_rest),
                                _ => (None, Default::default(), false),
                            };
                            Arc::new(Transform::compile(t.clone(), extent, frame, motion, snap))
                        })
                        .clone()
                });
                let effects = if layer.effects.is_empty() {
                    None
                } else {
                    self.quote_effects(layer, &interval, canvas, span)?;
                    Some(
                        self.assets
                            .effects
                            .entry(key)
                            .or_insert_with(|| {
                                layer
                                    .effects
                                    .iter()
                                    .map(|e| crate::description::Effect {
                                        kind: e.kind,
                                        params: e.params.iter().cloned().map(Into::into).collect(),
                                    })
                                    .collect()
                            })
                            .clone(),
                    )
                };
                indices.insert(id, scene.layers.len());
                scene.layers.push(Layer {
                    interval,
                    clock: local,
                    effects,
                    span,
                    transform,
                    input,
                });
            }
        }
        self.transitions(&mut scene, &comp.transitions, &indices)?;
        Ok(scene)
    }

    fn quote_effects(
        &mut self,
        layer: &crate::description::Layer,
        interval: &Range<i64>,
        canvas: Size,
        span: i64,
    ) -> Result<()> {
        let first = self.grid.lower_bound(interval.start);
        let end = self.grid.lower_bound(interval.end);
        if first == end {
            return Ok(());
        }
        let count = layer
            .effects
            .iter()
            .map(|e| i64::from(e.words()))
            .sum::<i64>();
        self.effect_events.push((first, count));
        self.effect_events.push((end, -count));

        if let Some(pad) = super::scene::padding(&layer.effects, |s| magnitude(s, span as f64)) {
            // Draws finish serially, even across Group and transition passes.
            // A single pair can cover every sampled placement.
            let side = |n: u32| {
                let pixels = n.div_ceil(self.divisor);
                let margin = (pad * f64::from(pixels) / f64::from(n)).ceil();
                if margin > f64::from((u32::MAX - pixels) / 2) {
                    return Err(PlanError::Representation("filter extent overflow".into()));
                }
                Ok(pixels + 2 * margin as u32)
            };
            self.scratch.0 = self.scratch.0.max(side(canvas.0)?);
            self.scratch.1 = self.scratch.1.max(side(canvas.1)?);
        }
        Ok(())
    }

    fn transitions(
        &mut self,
        scene: &mut Scene,
        list: &[crate::description::Transition],
        indices: &HashMap<&str, usize>,
    ) -> Result<()> {
        let canvas = scene.size;
        let mut windows = vec![];
        let mut transitions = vec![];
        for tr in list {
            let index = |id: &str| indices.get(id).copied();
            let (Some(a), Some(b)) = (index(&tr.from_layer), index(&tr.to_layer)) else {
                continue;
            };
            let span = tr.duration_us;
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
            let window = incoming.clock.project(0..span, &incoming.interval);
            let overlap = window.start.max(outgoing.start)..window.end.min(outgoing.end);
            if !overlap.is_empty() {
                windows.push((overlap.clone(), (), 1));
                transitions.push(([a, b], span, overlap, [mode, x, y]));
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
            for ((pair, span, overlap, kind), slot) in transitions.into_iter().zip(layout.slots) {
                scene.transitions.push(Transition {
                    pair,
                    surfaces: targets[slot],
                    span,
                    kind,
                    window: overlap,
                });
            }
        }
        Ok(())
    }
}

fn decoder_layout<K: Eq>(
    clips: &mut [Clip],
    group: impl Fn(usize) -> K,
) -> Result<(Option<usize>, Vec<Size>)> {
    let inputs: Vec<_> = clips
        .iter()
        .map(|c| {
            (
                c.interval.clone(),
                &c.source,
                u64::from(c.source.width) * u64::from(c.source.height),
            )
        })
        .collect();
    let mut decoder_sizes = vec![];
    let first = if clips.is_empty() {
        None
    } else {
        let layout = schedule::grouped(&inputs, group).ok_or("invalid video intervals")?;
        for (clip, slot) in clips.iter_mut().zip(layout.slots) {
            clip.slot = slot
        }
        for i in layout.largest {
            let s = &clips[i].source;
            decoder_sizes.push((s.width, s.height));
        }
        Some(layout.first)
    };
    Ok((first, decoder_sizes))
}

impl Snapshot {
    /// Reschedule cuts so only clips with equal input classes can share a
    /// decoder reservation. The key receives the placement index in clips().
    pub fn group_slots<K: Eq>(&mut self, group: impl Fn(usize) -> K) -> Result<()> {
        (self.first, self.demand.decoder_sizes) = decoder_layout(&mut self.clips, group)?;
        Ok(())
    }

    /// Compile and validate a scene before requesting any device resources.
    pub fn new(description: &SceneDescription) -> Result<Self> {
        Self::scaled(description, std::num::NonZeroU16::MIN)
    }

    /// Render at the reciprocal of the divisor. Round outwards to retain
    /// the last partial pixel and keep even a one-pixel axis nonempty.
    pub fn scaled(description: &SceneDescription, divisor: std::num::NonZeroU16) -> Result<Self> {
        let d = u32::from(divisor.get());
        let picture = |(w, h): Size| (w.div_ceil(d), h.div_ceil(d));
        let grid = description.validate()?;
        let mut builder = Builder {
            description,
            clips: vec![],
            resources: vec![],
            pictures: Default::default(),
            picture_runs: 0,
            images: Default::default(),
            white: None,
            assets: Default::default(),
            effect_events: vec![],
            scratch: (0, 0),
            divisor: d,
            placements: vec![],
            grid,
        };
        let scene = builder.compile(&description.root, Clock::root(), 0..grid.duration_us())?;
        let Builder {
            mut clips,
            mut resources,
            effect_events,
            scratch,
            pictures,
            ..
        } = builder;
        let size = picture(scene.size);
        for resource in &mut resources {
            if let Resource::Target(extent) = resource {
                *extent = picture(*extent);
            }
        }
        let scratch = (scratch != (0, 0)).then(|| {
            let first = resources.len();
            resources.extend([Resource::Target(scratch), Resource::Target(scratch)]);
            [first, first + 1]
        });
        let area = |(w, h): Size| u64::from(w).checked_mul(u64::from(h));
        let (first, decoder_sizes) = decoder_layout(&mut clips, |_| ())?;
        let effect_bytes = schedule::peak(effect_events) * super::WORD_BYTES;
        let scene_bytes = resources
            .iter()
            .try_fold(2 * effect_bytes, |total, resource| {
                let resource_bytes = match resource {
                    // The upload lives beside the still while it is converted.
                    Resource::Image(..) => WORKING_BYTES + crate::RGBA16_BYTES,
                    Resource::Target(..) | Resource::White => WORKING_BYTES,
                };
                total.checked_add(area(resource.size())?.checked_mul(resource_bytes)?)
            })
            .ok_or("scene size overflow")?;
        let texture_bytes = area(size)
            .ok_or("canvas area overflow")?
            .checked_mul(WORKING_BYTES + RGBA8_BYTES)
            .and_then(|canvas| canvas.checked_add(scene_bytes))
            .ok_or("texture budget overflow")?;
        let mut snapshot = Self {
            pictures,
            grid,
            size,
            clips,
            first,
            scene: scene.into(),
            scratch,
            resources,
            demand: Demand {
                decoder_sizes,
                texture_bytes,
                scene_bytes,
                picture_bytes: 0,
                effect_bytes,
            },
        };
        for plan in snapshot.pictures.values_mut() {
            plan.merge();
        }
        snapshot.set_picture_window(Default::default())?;
        Ok(snapshot)
    }
}
