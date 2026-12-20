use std::{collections::BTreeMap, ops::Range, path::PathBuf};
pub use weftcut_color::{Matrix, Primaries};
pub use weftcut_eval::{
    time_mapping::Exact, EaseDir, Extrapolate, Extrapolation, Kf, Rgba8, Segment,
    MAX_RESIDENT_KEYFRAMES,
};

pub type CompositionId = String;
pub type MediaId = String;

#[derive(Clone)]
pub enum Animated<T> {
    Constant(T),
    Keyframed(Vec<Kf<T>>, Extrapolation),
}

pub struct SceneDescription {
    pub root: CompositionId,
    pub compositions: BTreeMap<CompositionId, Composition>,
    pub media: BTreeMap<MediaId, MediaSource>,
}

pub struct Composition {
    pub size: (u32, u32),
    pub frame_rate: (u32, u32),
    pub duration_us: i64,
    pub tracks: Vec<Track>,
    pub transitions: Vec<Transition>,
}

pub struct Track {
    pub layers: Vec<Layer>,
}

pub struct Layer {
    pub id: String,
    pub interval: Range<i64>,
    pub input: LayerInput,
}

pub enum LayerInput {
    VideoClip {
        media: MediaId,
        time: ContentTime,
        transform: Transform,
    },
    StillImage {
        media: MediaId,
        transform: Transform,
    },
    SolidColor {
        size: (u32, u32),
        color: Animated<Rgba8>,
    },
    NestedComposition {
        composition: CompositionId,
        time: ContentTime,
        transform: Transform,
    },
}

pub struct ContentTime {
    pub source_in: Exact,
    pub source_out: Exact,
    pub rate: Exact,
}

#[derive(Clone)]
pub struct Transform {
    pub position: Position,
    pub anchor: [Animated<f64>; 2],
    pub scale: [Animated<f64>; 2],
    pub rotation_degrees: Animated<f64>,
    pub opacity: Animated<f64>,
    pub flipped: [bool; 2],
    pub fade_us: [f64; 2],
    pub crop: [f32; 4],
}

#[derive(Clone)]
pub enum Position {
    Axes {
        x: Animated<f64>,
        y: Animated<f64>,
    },
    Path {
        progress: Animated<f64>,
        nodes: Vec<PathNode>,
    },
}

#[derive(Clone)]
pub struct PathNode {
    pub point: (f64, f64),
    pub incoming: (f64, f64),
    pub outgoing: (f64, f64),
    pub cubic: bool,
}

pub struct Transition {
    pub from_layer: String,
    pub to_layer: String,
    pub duration_us: i64,
    pub kind: TransitionKind,
}

#[derive(Clone, Copy)]
pub enum TransitionKind {
    Crossfade,
    Wipe { direction: Direction },
    Slide { direction: Direction },
}

#[derive(Clone, Copy)]
pub enum Direction {
    Left,
    Right,
    Up,
    Down,
}

pub enum MediaSource {
    Video(VideoSource),
    Still(StillSource),
}

pub struct VideoSource {
    pub path: PathBuf,
    pub version: Option<String>,
    pub decode_path: super::DecodePath,
    pub size: (u32, u32),
    pub color: SourceColor,
    pub extent: (u32, u32),
}

pub struct StillSource {
    pub path: PathBuf,
    pub extent: (u32, u32),
}

pub struct SourceColor {
    pub matrix: Matrix,
    pub primaries: Primaries,
    pub full_range: bool,
}
