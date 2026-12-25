//! Compile and sample layer-local tracks.
use crate::description::{
    AnchorFrame, Animated, EdgeMotion, PathNode, Position as DescribedPosition,
    Transform as DescribedTransform,
};
use weftcut_eval::{
    eval_precise,
    path::{self, Node, Point},
    Extrapolation, Interpolate, Kf,
};

pub(crate) enum Track<T> {
    Constant(T),
    Keys(Vec<Kf<T>>, Extrapolation),
}

impl<T> From<Animated<T>> for Track<T> {
    fn from(value: Animated<T>) -> Self {
        match value {
            Animated::Constant(value) => Self::Constant(value),
            Animated::Keyframed(keys, extrapolation) => Self::Keys(keys, extrapolation),
        }
    }
}

impl<T: Interpolate> Track<T> {
    pub fn at(&self, t: f64) -> T {
        match self {
            Self::Constant(value) => *value,
            Self::Keys(keys, ex) => eval_precise(keys, *ex, t, keys[0].value),
        }
    }
}

enum Position {
    Axes(Track<f64>, Track<f64>),
    Path {
        progress: Track<f64>,
        samples: Vec<[f64; 4]>,
        start: Point,
        end: Point,
    },
}

fn path_node(node: PathNode) -> Node {
    Node {
        point: Point {
            x: node.point.0,
            y: node.point.1,
        },
        incoming: Point {
            x: node.incoming.0,
            y: node.incoming.1,
        },
        outgoing: Point {
            x: node.outgoing.0,
            y: node.outgoing.1,
        },
        cubic: node.cubic,
    }
}

impl From<DescribedPosition> for Position {
    fn from(value: DescribedPosition) -> Self {
        match value {
            DescribedPosition::Axes { x, y } => Self::Axes(x.into(), y.into()),
            DescribedPosition::Path { progress, nodes } => {
                let nodes: Vec<_> = nodes.into_iter().map(path_node).collect();
                let mut samples = vec![];
                let (start, end) = path::compile(&nodes, |s| samples.push(s));
                Self::Path {
                    progress: progress.into(),
                    samples,
                    start,
                    end,
                }
            }
        }
    }
}

impl Position {
    fn at(&self, t: f64) -> Point {
        match self {
            Self::Axes(x, y) => Point {
                x: x.at(t),
                y: y.at(t),
            },
            Self::Path {
                progress,
                samples,
                start,
                end,
            } => path::evaluate(samples, progress.at(t), *start, *end),
        }
    }
}

pub(crate) struct Transform {
    position: Position,
    anchor: [Track<f64>; 2],
    scale: [Track<f64>; 2],
    rotation: Track<f64>,
    opacity: Track<f64>,
    extent: [f64; 2],
    frame: Option<AnchorFrame>,
    motion: EdgeMotion,
    fade: [f64; 2],
    crop: [f32; 4],
}

impl Transform {
    pub fn compile(
        value: DescribedTransform,
        size: (u32, u32),
        frame: Option<AnchorFrame>,
        motion: EdgeMotion,
    ) -> Self {
        let extent = |px: u32, flipped: bool| {
            if flipped {
                -(px as f64)
            } else {
                px as f64
            }
        };
        Self {
            frame,
            motion,
            position: value.position.into(),
            anchor: value.anchor.map(Into::into),
            scale: value.scale.map(Into::into),
            rotation: value.rotation_degrees.into(),
            opacity: value.opacity.into(),
            extent: [
                extent(size.0, value.flipped[0]),
                extent(size.1, value.flipped[1]),
            ],
            fade: value.fade_us,
            crop: value.crop,
        }
    }

    pub fn sample(&self, canvas: (u32, u32), t: f64, span: f64) -> super::DrawParams {
        let pos = self.position.at(t);
        let (sin, cos) = self.rotation.at(t).to_radians().sin_cos();
        let fade = |us: f64, d: f64| if d > 0. { (us / d).clamp(0., 1.) } else { 1. };
        let (opacity, dy) = self.motion.sample(t, span);
        let alpha =
            self.opacity.at(t) * opacity * fade(t, self.fade[0]) * fade(span - t, self.fade[1]);
        super::DrawParams {
            anchor: std::array::from_fn(|i| {
                let fraction = self.anchor[i].at(t);
                self.frame.map_or(fraction, |f| {
                    (f.origin[i] + fraction * f.size[i]) / self.extent[i].abs()
                }) as f32
            }),
            position: [pos.x as f32, (pos.y + dy) as f32],
            extent: std::array::from_fn(|i| (self.scale[i].at(t) * self.extent[i]) as f32),
            rotation: [cos as f32, sin as f32],
            alpha: alpha.clamp(0., 1.) as f32,
            crop: self.crop,
            ..super::DrawParams::rect(canvas, canvas)
        }
    }
}
