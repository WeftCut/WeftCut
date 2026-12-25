//! Translate authored geometry and exact key coordinates to evaluator inputs.

use super::{invalid, refused, wire::*, Result};
use serde_json::Value;
use std::collections::HashSet;
use weftcut_video::description::*;

fn point(r: Record<'_>) -> Result<(f64, f64)> {
    Ok((r.number("x")?, r.number("y")?))
}

pub(super) fn color(value: &Value) -> Result<Rgba8> {
    let c = record(value)?;
    let channel =
        |k| u8::try_from(integer(c.field(k)?)?).map_err(|_| invalid("invalid colour channel"));
    Ok(Rgba8 {
        r: channel("r")?,
        g: channel("g")?,
        b: channel("b")?,
        a: channel("a")?,
    })
}

fn segment(s: Record<'_>) -> Result<Segment> {
    let direction = || match s.text("dir")? {
        "In" => Ok(EaseDir::In),
        "Out" => Ok(EaseDir::Out),
        "InOut" => Ok(EaseDir::InOut),
        _ => Err(invalid("invalid easing direction")),
    };
    Ok(match s.text("kind")? {
        "Hold" => Segment::Hold,
        "Spline" => Segment::Spline,
        "Linear" => Segment::Linear,
        "Bounce" => Segment::Bounce { dir: direction()? },
        "Elastic" => Segment::Elastic {
            dir: direction()?,
            amplitude: s.number("amplitude")?,
            period: s.number("period")?,
        },
        _ => return Err(invalid("unknown segment")),
    })
}

fn extrapolation(e: Record<'_>) -> Result<Extrapolation> {
    let one = |key| match e.text(key)? {
        "Hold" => Ok(Extrapolate::Hold),
        "Loop" => Ok(Extrapolate::Loop),
        "PingPong" => Ok(Extrapolate::PingPong),
        "Offset" => Ok(Extrapolate::Offset),
        "Continue" => Ok(Extrapolate::Continue),
        _ => Err(invalid("invalid extrapolation")),
    };
    Ok(Extrapolation {
        before: one("before")?,
        after: one("after")?,
    })
}

fn tangent(r: Record<'_>) -> Result<(f64, f64)> {
    let p = point(r)?;
    if !(0.0..=1.0).contains(&p.0) || !matches!(r.text("mode")?, "Free" | "Auto") {
        return Err(invalid("invalid key tangent"));
    }
    Ok(p)
}

pub(super) fn animated<T>(r: Record<'_>, read: fn(&Value) -> Result<T>) -> Result<Animated<T>> {
    match r.text("mode")? {
        "Static" => Ok(Animated::Constant(read(r.field("value")?)?)),
        "Keyframed" => {
            let keys = r.list("value")?;
            let mut ids = HashSet::new();
            let mut previous: Option<Exact> = None;
            let mut result = Vec::with_capacity(keys.len());
            for key in keys {
                let k = record(key)?;
                if !ids.insert(k.id("id")?) {
                    return Err(invalid("duplicate key id"));
                }
                if k.has("interp") || !matches!(k.text("continuity")?, "Broken" | "Smooth") {
                    return Err(invalid("invalid key continuity or interpolation"));
                }
                let f = k
                    .optional("time_fraction", fraction)?
                    .unwrap_or(Exact::ZERO);
                let whole = whole(k.field("t_us")?)?;
                let t = combine(whole, f)?;
                if previous.is_some_and(|p| p.compare(t).is_ge()) {
                    return Err(invalid("unordered exact keys"));
                }
                previous = Some(t);
                let t_us = approximate(whole) + approximate(f);
                if result.last().is_some_and(|p: &Kf<T>| p.t_us >= t_us) {
                    return Err(refused("key times coincide at evaluator precision"));
                }
                result.push(Kf {
                    t_us,
                    value: read(k.field("value")?)?,
                    in_: tangent(k.object("in")?)?,
                    out: tangent(k.object("out")?)?,
                    segment: segment(k.object("segment")?)?,
                });
            }
            Ok(Animated::Keyframed(
                result,
                extrapolation(r.object("extrapolate")?)?,
            ))
        }
        _ => Err(invalid("invalid animation mode")),
    }
}

fn scalar(r: Record<'_>, key: &str) -> Result<Animated<f64>> {
    animated(r.object(key)?, number)
}

fn position(r: Record<'_>) -> Result<Position> {
    match r.text("mode")? {
        "XY" if !r.has("path") && !r.has("progress") => Ok(Position::Axes {
            x: scalar(r, "x")?,
            y: scalar(r, "y")?,
        }),
        "Path" if !r.has("x") && !r.has("y") => {
            let mut ids = HashSet::new();
            let mut nodes = Vec::new();
            for value in r.object("path")?.list("nodes")? {
                let n = record(value)?;
                if !ids.insert(n.id("id")?)
                    || !matches!(n.text("tangent_mode")?, "Corner" | "Smooth" | "Auto")
                {
                    return Err(invalid("invalid path node identity or tangent mode"));
                }
                let coordinate = |key| {
                    let p = point(n.object(key)?)?;
                    if p.0.abs().max(p.1.abs()) > 1e7 {
                        return Err(invalid("path coordinate outside project range"));
                    }
                    Ok(p)
                };
                nodes.push(PathNode {
                    point: coordinate("point")?,
                    incoming: coordinate("in_handle")?,
                    outgoing: coordinate("out_handle")?,
                    cubic: match n.text("segment")? {
                        "Line" => false,
                        "Cubic" => true,
                        _ => return Err(invalid("invalid path segment")),
                    },
                });
            }
            let progress = scalar(r, "progress")?;
            if let Animated::Keyframed(_, e) = &progress {
                if [e.before, e.after]
                    .iter()
                    .any(|v| matches!(v, Extrapolate::Offset | Extrapolate::Continue))
                {
                    return Err(invalid("invalid path extrapolation"));
                }
            }
            Ok(Position::Path { nodes, progress })
        }
        _ => Err(invalid("invalid position mode")),
    }
}

fn crop(value: &Value) -> Result<[f32; 4]> {
    let r = record(value)?;
    let (x, y) = point(r)?;
    let w = r.number("w")?;
    let h = r.number("h")?;
    // Validate the project's normalized rectangle before narrowing to GPU edges.
    if r.entries().count() != 4
        || x < 0.
        || y < 0.
        || w.min(h) < 1e-6
        || x + w > 1. + 1e-10
        || y + h > 1. + 1e-10
    {
        return Err(invalid("invalid crop"));
    }
    Ok([x as f32, y as f32, (x + w) as f32, (y + h) as f32])
}

pub(super) fn sprite_transform(p: Record<'_>) -> Result<Transform> {
    let t = p.object("transform")?;
    t.optional("scale_linked", boolean)?;
    Ok(Transform {
        position: position(t.object("position")?)?,
        anchor: [scalar(t, "anchor_x")?, scalar(t, "anchor_y")?],
        scale: [scalar(t, "scale_x")?, scalar(t, "scale_y")?],
        rotation_degrees: scalar(t, "rotation_deg")?,
        opacity: scalar(p, "opacity")?,
        flipped: [false; 2],
        fade_us: [0.; 2],
        crop: [0., 0., 1., 1.],
    })
}

pub(super) fn transform(p: Record<'_>) -> Result<Transform> {
    let [a, b] = p.phases("fade_phase")?;
    let fade = |key, phase| {
        combine(p.optional(key, whole)?.unwrap_or(Exact::ZERO), phase).map(approximate)
    };
    Ok(Transform {
        flipped: [
            p.optional("flip_h", boolean)?.unwrap_or(false),
            p.optional("flip_v", boolean)?.unwrap_or(false),
        ],
        fade_us: [fade("fade_in_us", a)?, fade("fade_out_us", b)?],
        crop: p.nullable("crop", crop)?.unwrap_or([0., 0., 1., 1.]),
        ..sprite_transform(p)?
    })
}
