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
    snap_at_rest: bool,
    fade: [f64; 2],
    crop: [f32; 4],
}

impl Transform {
    pub fn compile(
        value: DescribedTransform,
        size: (u32, u32),
        frame: Option<AnchorFrame>,
        motion: EdgeMotion,
        snap_at_rest: bool,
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
            snap_at_rest,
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
        let degrees = self.rotation.at(t);
        let (sin, cos) = degrees.to_radians().sin_cos();
        let fade = |us: f64, d: f64| if d > 0. { (us / d).clamp(0., 1.) } else { 1. };
        let (opacity, dy) = self.motion.sample(t, span);
        let alpha =
            self.opacity.at(t) * opacity * fade(t, self.fade[0]) * fade(span - t, self.fade[1]);
        let anchor: [f64; 2] = std::array::from_fn(|i| {
            let fraction = self.anchor[i].at(t);
            self.frame.map_or(fraction, |f| {
                (f.origin[i] + fraction * f.size[i]) / self.extent[i].abs()
            })
        });
        let position = [pos.x, pos.y + dy];
        let extent: [f64; 2] = std::array::from_fn(|i| self.scale[i].at(t) * self.extent[i]);
        let stationary = |time| {
            let p = self.position.at(time);
            [p.x, p.y + self.motion.sample(time, span).1] == position
        };
        let mut draw = super::DrawParams {
            anchor: anchor.map(|v| v as f32),
            position: position.map(|v| v as f32),
            extent: extent.map(|v| v as f32),
            rotation: [cos as f32, sin as f32],
            alpha: alpha.clamp(0., 1.) as f32,
            crop: self.crop,
            ..super::DrawParams::rect(canvas, canvas)
        };
        // Sample both sides in layer time so a seek and continuous playback agree.
        if self.snap_at_rest
            && degrees % 360. == 0.
            && stationary((t - 1.).max(0.))
            && stationary((t + 1.).min(span))
        {
            // Rebase at the rounded corner before narrowing. Reconstructing a fractional
            // pivot in the shader would put samples off their texel centres.
            draw.anchor = [0.; 2];
            draw.rotation = [1., 0.];
            // Pixi rounds in Y-flipped clip space, so ties go right and up.
            // Match that rule without reproducing its single-precision noise.
            let origin = |i: usize| position[i] - anchor[i] * extent[i];
            draw.position = [
                (origin(0) + 0.5).floor() as f32,
                (origin(1) - 0.5).ceil() as f32,
            ];
        }
        draw
    }
}
