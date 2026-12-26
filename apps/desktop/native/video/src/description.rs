pub use crate::{schedule::MAX_SCHEDULED_WINDOWS, timing::MAX_CLOCK_DEPTH};
use std::{collections::BTreeMap, ops::Range, path::PathBuf};
pub use weftcut_color::{Matrix, Primaries, Transfer};
pub use weftcut_eval::{
    path::MAX_NODES, time_mapping::Exact, EaseDir, Extrapolate, Extrapolation, Kf, Rgba8, Segment,
    MAX_RESIDENT_KEYFRAMES,
};

/// Key in the composition table.
pub type CompositionId = String;
/// Key in the resolved source table.
pub type MediaId = String;

/// A constant or a layer-local track with explicit extrapolation.
#[derive(Clone)]
pub enum Animated<T> {
    /// The same value at all layer times.
    Constant(T),
    /// One through MAX_RESIDENT_KEYFRAMES keys in strictly increasing time order.
    Keyframed(Vec<Kf<T>>, Extrapolation),
}

/// Authored graph for [crate::Snapshot::new]. A composition may have several placements.
pub struct SceneDescription {
    /// Composition whose canvas, frame grid and duration define playback.
    pub root: CompositionId,
    /// Compositions indexed by host identity. References must form a DAG.
    pub compositions: BTreeMap<CompositionId, Composition>,
    /// Resolved source declarations keyed by media identity.
    pub media: BTreeMap<MediaId, MediaSource>,
}

/// Canvas and ordered picture content for one timeline.
pub struct Composition {
    /// Positive width and height in pixels.
    pub size: (u32, u32),
    /// Frames per second as a positive numerator and denominator.
    pub frame_rate: (u32, u32),
    /// Exclusive end in microseconds. Only a nested composition may be empty.
    pub duration_us: i64,
    /// Paint order from back to front.
    pub tracks: Vec<Track>,
    /// Transition priority order. The first active pair claims its layers.
    pub transitions: Vec<Transition>,
}

/// An ordered sequence of layers, which can overlap.
pub struct Track {
    /// Layers in paint order within this track.
    pub layers: Vec<Layer>,
}

/// One placement in a composition.
pub struct Layer {
    /// Stable identity unique within this composition.
    pub id: String,
    /// Half-open interval in composition microseconds.
    pub interval: Range<i64>,
    /// Enabled effects in application order, before crop and transition capture.
    pub effects: Vec<Effect>,
    /// Picture and placement parameters.
    pub input: LayerInput,
}

/// A layer filter in display-gamma BT.709.
#[derive(Clone)]
pub struct Effect<T = Animated<f64>> {
    pub kind: EffectKind,
    /// One layer-local track per entry of [EffectKind::parameters], in that order.
    pub params: Box<[T]>,
}

impl<T> Effect<T> {
    pub(crate) fn words(&self) -> u32 {
        1 + self.params.len() as u32
    }
}

/// Discriminants are the opcodes in effects.wgsl and filters.wgsl.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum EffectKind {
    Brightness,
    Contrast,
    Saturation,
    Highlights,
    Blur,
    Sharpen,
    ChromaKey,
}

impl EffectKind {
    /// Names and defaults in shader order, matching shared/effects/params.ts.
    pub fn parameters(self) -> &'static [(&'static str, f64)] {
        match self {
            Self::Blur => &[("strength", 8.)],
            Self::ChromaKey => &[
                ("keyR", 0.),
                ("keyG", 1.),
                ("keyB", 0.),
                ("balance", 0.5),
                ("clipBlack", 0.),
                ("clipWhite", 1.),
                ("despill", 1.),
                ("feather", 0.),
                ("shrink", 0.),
                ("viewMatte", 0.),
            ],
            _ => &[("amount", 0.)],
        }
    }

    pub(crate) fn passes(self) -> usize {
        match self {
            Self::Blur => 8,
            Self::Sharpen | Self::ChromaKey => 1,
            _ => 0,
        }
    }
}

/// Picture sources supported by the planner.
pub enum LayerInput {
    /// Sample a video with an independent cursor.
    VideoClip {
        /// Source key of the matching media kind.
        media: MediaId,
        /// Mapping from layer time to source time.
        time: ContentTime,
        /// Layer geometry and opacity.
        transform: Transform,
    },
    /// Place a single static image.
    StillImage {
        /// Source key of the matching media kind.
        media: MediaId,
        /// Layer geometry and opacity.
        transform: Transform,
    },
    /// A host sequence with per-placement geometry and motion.
    Picture {
        /// The same key promises the same extent and pixels across stages.
        picture: PictureSource,
        /// Layer geometry and opacity.
        transform: Transform,
        /// Additional fade and vertical travel at the layer edges.
        motion: EdgeMotion,
        /// Round the unrotated quad origin to canvas pixels while position is stationary.
        snap_at_rest: bool,
    },
    /// Fill a rectangle at the canvas origin with an animated byte colour.
    SolidColor {
        /// Rectangle width and height in pixels.
        size: (u32, u32),
        /// Straight sRGB colour evaluated as byte channels.
        color: Animated<Rgba8>,
    },
    /// Place the transparent result of a child timeline.
    NestedComposition {
        /// Child composition key.
        composition: CompositionId,
        /// Mapping from layer time to source time.
        time: ContentTime,
        /// Layer geometry and opacity.
        transform: Transform,
    },
}

/// Exact mapping from local microseconds to source_in + local × rate.
pub struct ContentTime {
    /// Inclusive nonnegative source origin.
    pub source_in: Exact,
    /// Exclusive source bound at every reachable root frame.
    pub source_out: Exact,
    /// Positive source microseconds per local microsecond.
    pub rate: Exact,
}

/// Geometry in composition pixels, evaluated relative to the layer start.
#[derive(Clone)]
pub struct Transform {
    /// World position of the anchor.
    pub position: Position,
    /// Pivot as fractions of the uncropped source dimensions.
    pub anchor: [Animated<f64>; 2],
    /// Horizontal and vertical scale factors.
    pub scale: [Animated<f64>; 2],
    /// Clockwise rotation about the anchor.
    pub rotation_degrees: Animated<f64>,
    /// Opacity multiplied by both edge fades.
    pub opacity: Animated<f64>,
    /// Reverse the horizontal or vertical extent.
    pub flipped: [bool; 2],
    /// Nonnegative fade-in and fade-out durations in microseconds.
    pub fade_us: [f64; 2],
    /// Normalized left, top, right and bottom edges.
    pub crop: [f32; 4],
}

/// Independent coordinates or motion by distance along a path.
#[derive(Clone)]
pub enum Position {
    /// Independent horizontal and vertical animation.
    Axes {
        /// Horizontal anchor position in pixels.
        x: Animated<f64>,
        /// Vertical anchor position in pixels.
        y: Animated<f64>,
    },
    /// A stationary point or a piecewise linear and cubic path.
    Path {
        /// Distance fraction along the path.
        progress: Animated<f64>,
        /// One through MAX_NODES resolved path nodes.
        nodes: Vec<PathNode>,
    },
}

/// One geometric knot with handles relative to its point.
#[derive(Clone)]
pub struct PathNode {
    /// Composition pixel coordinates.
    pub point: (f64, f64),
    /// Control offset for the preceding cubic.
    pub incoming: (f64, f64),
    /// Control offset for the following cubic.
    pub outgoing: (f64, f64),
    /// Use a cubic for the following segment, otherwise a line.
    pub cubic: bool,
}

/// Pair two layers while their picture intervals overlap.
pub struct Transition {
    /// Outgoing layer ID.
    pub from_layer: String,
    /// Incoming layer ID.
    pub to_layer: String,
    /// Positive duration from the incoming layer start, in microseconds.
    pub duration_us: i64,
    /// Combination applied to the two captured layers.
    pub kind: TransitionKind,
}

/// How the incoming picture replaces the outgoing one.
#[derive(Clone, Copy)]
pub enum TransitionKind {
    /// Interpolate premultiplied pictures.
    Crossfade,
    /// Reveal the incoming picture along the given axis.
    Wipe { direction: Direction },
    /// Move pictures along the given axis.
    Slide { direction: Direction },
}

/// Direction of travel in canvas coordinates.
#[derive(Clone, Copy)]
pub enum Direction {
    /// Toward decreasing x.
    Left,
    /// Toward increasing x.
    Right,
    /// Toward decreasing y.
    Up,
    /// Toward increasing y.
    Down,
}

/// Source identity and natural dimensions before placement.
pub enum MediaSource {
    /// A temporal input.
    Video(VideoSource),
    /// A static input.
    Still(StillSource),
}

/// Coded video and the original geometry it represents.
pub struct VideoSource {
    /// Host-resolved file path.
    pub path: PathBuf,
    /// Optional revision of the file content.
    pub version: Option<String>,
    /// Decoder required by the host.
    pub decode_path: super::DecodePath,
    /// Positive width and height in pixels.
    pub size: (u32, u32),
    /// Colour choices for the admitted input.
    pub color: SourceColor,
    /// Natural width and height in pixels used by transforms.
    pub extent: (u32, u32),
}

/// Static image file with a declared extent.
pub struct StillSource {
    /// Host-resolved file path.
    pub path: PathBuf,
    /// Natural width and height in pixels used by transforms.
    pub extent: (u32, u32),
}

/// Sampling of the coded picture before packing for playback.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct YuvFormat {
    pub depth: BitDepth,
    pub chroma: Chroma,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Chroma {
    Yuv420,
    Yuv422,
    Yuv440,
    Yuv444,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BitDepth {
    Eight,
    Nine,
    Ten,
    Twelve,
    Fourteen,
    Sixteen,
}

impl YuvFormat {
    /// All playback planes have 4:2:0 chroma.
    pub fn layout(self) -> crate::PlaneLayout {
        match self.depth {
            BitDepth::Eight => crate::PlaneLayout::Nv12,
            _ => crate::PlaneLayout::I420p10,
        }
    }
}

/// Video conversion choices for the display-referred profile.
pub struct SourceColor {
    pub format: YuvFormat,
    /// YCbCr matrix of the input planes.
    pub matrix: Matrix,
    /// Primaries used by the working-space conversion.
    pub primaries: Primaries,
    pub transfer: Transfer,
    /// True for full-range code values.
    pub full_range: bool,
}

/// Placement of an embedder's straight sRGB RGBA8 raster.
#[derive(Clone, Copy)]
pub struct PictureSource {
    /// One key promises identical logical extent and pixels per frame across stages.
    pub key: u64,
    /// None is one full-size frame.
    pub sequence: Option<PictureSequence>,
    /// Natural pixel dimensions.
    pub extent: (u32, u32),
    /// Anchor reference rectangle. None uses the whole raster.
    pub frame: Option<AnchorFrame>,
}

/// Host-resolved mapping and storage for an indexed picture.
#[derive(Clone, Copy, Debug)]
pub struct PictureSequence {
    /// Positive count. The final frame holds.
    pub frames: u32,
    /// Content frames per second, independent of the root grid.
    pub grid: (u32, u32),
    /// Fractional content microseconds at the layer start.
    pub start_us: Exact,
    /// Positive layer-local playback rate.
    pub rate: Exact,
    /// Negotiated read divisor. Hosts supplying full size use one.
    pub divisor: std::num::NonZeroU16,
}

/// A rectangle in raster pixels. It need not intersect the raster.
#[derive(Clone, Copy)]
pub struct AnchorFrame {
    /// Left and top relative to the first pixel's top left.
    pub origin: [f64; 2],
    /// Positive width and height.
    pub size: [f64; 2],
}

/// A cubic ease-out fade measured from the transparent endpoint.
/// The signed vertical offset decays to zero as opacity reaches one.
#[derive(Clone, Copy)]
pub struct Fade {
    /// Layer-local microseconds. A nonpositive span disables this endpoint.
    pub span_us: f64,
    /// Displacement in composition pixels at the transparent endpoint.
    pub offset: f64,
}

/// Independently timed entrance and exit fades.
#[derive(Clone, Copy, Default)]
pub struct EdgeMotion {
    /// Plays from the layer start.
    pub entrance: Option<Fade>,
    /// Plays into the layer end.
    pub exit: Option<Fade>,
}

impl EdgeMotion {
    /// Opacity multiplier and composition-space y offset at local microseconds.
    pub fn sample(self, local: f64, duration: f64) -> (f64, f64) {
        if duration <= 0. {
            return (1., 0.);
        }
        let mut opacity = 1.;
        let mut dy = 0.;
        for (fade, time) in [(self.entrance, local), (self.exit, duration - local)] {
            if let Some(edge) = fade.filter(|f| f.span_us > 0.) {
                let remaining = (1. - (time / edge.span_us).clamp(0., 1.)).powi(3);
                opacity *= 1. - remaining;
                dy += remaining * edge.offset;
            }
        }
        (opacity, dy)
    }
}
