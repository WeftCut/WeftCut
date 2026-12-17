//! Compile and sample layer-local tracks.
use serde_json::Value;
use weftcut_eval::{
    eval_precise,
    path::{self, Node, Point},
    Extrapolation, Interpolate, Kf, Rgba8, MAX_RESIDENT_KEYFRAMES,
};

type Result<T> = std::result::Result<T, String>;

fn number(v: &Value) -> Result<f64> {
    v.as_f64()
        .filter(|n| n.is_finite())
        .ok_or_else(|| "expected finite number".into())
}

fn fraction(v: &Value) -> Result<f64> {
    if v.is_null() {
        return Ok(0.);
    }
    let n = number(&v["num"])?;
    let d = number(&v["den"])?;
    if d <= 0. || n < 0. || n >= d {
        return Err("invalid fractional time".into());
    }
    Ok(n / d)
}

fn point(v: &Value) -> Result<Point> {
    Ok(Point {
        x: number(&v["x"])?,
        y: number(&v["y"])?,
    })
}

pub(crate) enum Track<T> {
    Constant(T),
    Keys(Vec<Kf<T>>, Extrapolation),
}

impl<T: Interpolate> Track<T> {
    pub fn parse(v: &Value, read: fn(&Value) -> Result<T>) -> Result<Self> {
        match v["mode"].as_str() {
            Some("Static") => Ok(Self::Constant(read(&v["value"])?)),
            Some("Keyframed") => {
                let keys = v["value"]
                    .as_array()
                    .filter(|k| !k.is_empty() && k.len() <= MAX_RESIDENT_KEYFRAMES)
                    .ok_or("invalid key count")?;
                let mut track = Vec::with_capacity(keys.len());
                let mut last = f64::NEG_INFINITY;
                for key in keys {
                    let t_us = number(&key["t_us"])? + fraction(&key["time_fraction"])?;
                    if t_us <= last {
                        return Err("unordered keys".into());
                    }
                    last = t_us;
                    let incoming = point(&key["in"])?;
                    let outgoing = point(&key["out"])?;
                    track.push(Kf {
                        t_us,
                        value: read(&key["value"])?,
                        in_: (incoming.x, incoming.y),
                        out: (outgoing.x, outgoing.y),
                        segment: serde_json::from_value(key["segment"].clone())
                            .map_err(|e| e.to_string())?,
                    });
                }
                let ex =
                    serde_json::from_value(v["extrapolate"].clone()).map_err(|e| e.to_string())?;
                Ok(Self::Keys(track, ex))
            }
            _ => Err("unknown track mode".into()),
        }
    }
    pub fn at(&self, t: f64) -> T {
        match self {
            Self::Constant(value) => *value,
            Self::Keys(keys, ex) => eval_precise(keys, *ex, t, keys[0].value),
        }
    }
}

pub(crate) fn color(v: &Value) -> Result<Rgba8> {
    let channel = |k: &str| {
        v[k].as_u64()
            .and_then(|n| u8::try_from(n).ok())
            .ok_or("invalid color")
    };
    Ok(Rgba8 {
        r: channel("r")?,
        g: channel("g")?,
        b: channel("b")?,
        a: channel("a")?,
    })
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

impl Position {
    fn parse(v: &Value) -> Result<Self> {
        match v["mode"].as_str() {
            Some("XY") => Ok(Self::Axes(
                Track::parse(&v["x"], number)?,
                Track::parse(&v["y"], number)?,
            )),
            Some("Path") => {
                let nodes = v["path"]["nodes"]
                    .as_array()
                    .filter(|a| (2..=MAX_RESIDENT_KEYFRAMES).contains(&a.len()))
                    .ok_or("invalid path")?;
                let nodes = nodes
                    .iter()
                    .map(|n| {
                        Ok(Node {
                            point: point(&n["point"])?,
                            incoming: point(&n["in_handle"])?,
                            outgoing: point(&n["out_handle"])?,
                            cubic: match n["segment"].as_str() {
                                Some("Line") => false,
                                Some("Cubic") => true,
                                _ => return Err("invalid path segment".into()),
                            },
                        })
                    })
                    .collect::<Result<Vec<_>>>()?;
                let mut samples = vec![];
                let (start, end) = path::compile(&nodes, |s| samples.push(s));
                Ok(Self::Path {
                    progress: Track::parse(&v["progress"], number)?,
                    samples,
                    start,
                    end,
                })
            }
            _ => Err("unknown position mode".into()),
        }
    }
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
    fade: [f64; 2],
    crop: [f32; 4],
}

impl Transform {
    pub fn parse(p: &Value, size: (u32, u32)) -> Result<Self> {
        let tr = &p["transform"];
        let axis = |key: &str| Track::parse(&tr[key], number);
        let extent = |px: u32, key: &str| {
            if p[key] == true {
                -(px as f64)
            } else {
                px as f64
            }
        };
        let fade = |key: &str, side: &str| -> Result<f64> {
            let us = if p[key].is_null() {
                0.
            } else {
                number(&p[key])?
            };
            if us < 0. {
                return Err("negative fade".into());
            }
            Ok(us + fraction(&p["fade_phase"][side])?)
        };
        let c = &p["crop"];
        let crop = if c.is_null() {
            [-1., -1., 2., 2.]
        } else {
            let (x, y, w, h) = (
                number(&c["x"])?,
                number(&c["y"])?,
                number(&c["w"])?,
                number(&c["h"])?,
            );
            if x < 0. || y < 0. || w <= 0. || h <= 0. || x + w > 1.000001 || y + h > 1.000001 {
                return Err("invalid crop".into());
            }
            [x as f32, y as f32, (x + w) as f32, (y + h) as f32]
        };
        Ok(Self {
            position: Position::parse(&tr["position"])?,
            anchor: [axis("anchor_x")?, axis("anchor_y")?],
            scale: [axis("scale_x")?, axis("scale_y")?],
            rotation: axis("rotation_deg")?,
            opacity: Track::parse(&p["opacity"], number)?,
            extent: [extent(size.0, "flip_h"), extent(size.1, "flip_v")],
            fade: [fade("fade_in_us", "in")?, fade("fade_out_us", "out")?],
            crop,
        })
    }

    pub fn sample(&self, canvas: (u32, u32), t: f64, span: f64) -> super::DrawParams {
        let pos = self.position.at(t);
        let (sin, cos) = self.rotation.at(t).to_radians().sin_cos();
        let fade = |us: f64, d: f64| if d > 0. { (us / d).clamp(0., 1.) } else { 1. };
        let alpha = self.opacity.at(t) * fade(t, self.fade[0]) * fade(span - t, self.fade[1]);
        // Pixi truncates the alpha byte when packing a sprite tint.
        let alpha = (alpha.clamp(0., 1.) * 255.).floor() / 255.;
        super::DrawParams {
            anchor: self.anchor.each_ref().map(|v| v.at(t) as f32),
            position: [pos.x as f32, pos.y as f32],
            extent: std::array::from_fn(|i| (self.scale[i].at(t) * self.extent[i]) as f32),
            rotation: [cos as f32, sin as f32],
            alpha: alpha as f32,
            crop: self.crop,
            ..super::DrawParams::rect(canvas, canvas)
        }
    }
}
