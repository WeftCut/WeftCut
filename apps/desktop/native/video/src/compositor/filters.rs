//! A draw's capture, neighbourhood passes and return to the parent target.
use super::*;
use crate::{animation::Track, scene::padding, Draw};
use std::ops::Range;

type Steps = [Effect<Track<f64>>];

pub(super) struct Chain<'a> {
    params: DrawParams,
    steps: &'a Steps,
    leading: Range<u32>,
    pad: f64,
}

pub(super) struct Area {
    origin: [f32; 2],
    size: [f32; 2],
    output: [u32; 2],
}

struct Pass {
    step: [f32; 2],
    effects: Range<u32>,
    last: bool,
}

impl<'a> Chain<'a> {
    pub fn new(draw: &'a Draw, base: u32) -> Option<Self> {
        let (steps, local) = draw.effects.as_ref()?;
        let pad = padding(steps, |p| p.at(*local))?;
        let first = steps.iter().position(|e| e.kind.passes() != 0).unwrap();
        let (leading, steps) = steps.split_at(first);
        Some(Self {
            params: draw.params,
            leading: base..base + leading.iter().map(Effect::words).sum::<u32>(),
            steps,
            pad,
        })
    }

    fn passes(&self, pixel: [f32; 2]) -> impl Iterator<Item = Pass> + '_ {
        let mut offset = self.leading.end;
        let mut remaining = self.steps.len();
        self.steps
            .chunk_by(|_, next| next.kind.passes() == 0)
            .flat_map(move |run| {
                let start = offset;
                offset += run.iter().map(Effect::words).sum::<u32>();
                remaining -= run.len();
                let count = run[0].kind.passes();
                (0..count).map(move |pass| {
                    let step = if count == 1 {
                        pixel.map(f32::recip)
                    } else {
                        let axis = pass / 4;
                        let mut step = [0.; 2];
                        step[axis] = [8., 4., 2., 1.][pass % 4] / 85_f32.sqrt() / pixel[axis];
                        step
                    };
                    let complete = pass + 1 == count;
                    let end = if complete {
                        offset
                    } else {
                        start + run[0].words()
                    };
                    Pass {
                        step,
                        effects: start..end,
                        last: complete && remaining == 0,
                    }
                })
            })
    }

    pub fn area(&self, output: [u32; 2]) -> Option<Area> {
        let p = self.params;
        let [c, s] = p.rotation.map(f64::from);
        let mut origin = [0.; 2];
        let mut size = [0.; 2];
        for (i, row) in [[c, -s], [s, c]].into_iter().enumerate() {
            let mut lo = f64::from(p.position[i]);
            let mut hi = lo;
            for (j, factor) in row.into_iter().enumerate() {
                let delta = factor * f64::from(p.extent[j]);
                let offset = -f64::from(p.anchor[j]) * delta;
                lo += offset + delta.min(0.);
                hi += offset + delta.max(0.);
            }
            // FilterSystem fits the unpadded bounds. Offscreen content within
            // the padding must still reach the taps on the canvas edge.
            let n = f64::from([p.canvas.0, p.canvas.1][i]);
            let project = |x: f64| x * f64::from(output[i]) / n;
            let left = project(lo.max(0.) - self.pad).floor();
            let right = project(hi.min(n) + self.pad).ceil();
            if right <= left {
                return None;
            }
            origin[i] = left as f32;
            size[i] = (right - left) as f32;
        }
        Some(Area {
            origin,
            size,
            output,
        })
    }

    pub fn record<'g>(
        &self,
        gpu: &'g Compositor,
        encoder: &mut CommandEncoder,
        source: &Sample,
        area: Area,
        pixel: [f32; 2],
    ) -> Result<(&'g Sample, &'g RenderPipeline, [u8; LAYER_BYTES as usize])> {
        let effects = gpu.effects.as_ref().unwrap();
        let filters = effects.filters.as_ref().unwrap();
        let pipeline = &filters.neighbourhood;
        let mut pair = filters.targets.map(|i| &gpu.resources[i]);
        let scratch = pair[0].texture();
        let extent = [scratch.width() as f32, scratch.height() as f32];
        let Area {
            origin,
            size,
            output,
        } = area;
        let mut capture = self.params;
        capture.crop = [0., 0., 1., 1.];
        capture.position = std::array::from_fn(|i| capture.position[i] - origin[i] * pixel[i]);
        let canvas = std::array::from_fn(|i| extent[i] * pixel[i]);
        let params = Compositor::parameters(capture, canvas, pixel, self.leading.clone())?;
        let record = |encoder: &mut CommandEncoder,
                      from: &Sample,
                      to: &Sample,
                      pipeline: &RenderPipeline,
                      params: &[u8]| {
            let mut render = begin(encoder, &to.view, LoadOp::Clear(Color::TRANSPARENT));
            render.set_pipeline(pipeline);
            render.set_bind_group(0, &from.group, &[]);
            render.set_bind_group(1, &effects.group, &[]);
            render.set_immediates(0, params);
            render.draw(0..4, 0..1);
        };
        record(encoder, source, pair[0], &filters.capture, &params);
        for pass in self.passes(pixel) {
            let (mut p, offset, canvas) = if pass.last {
                (self.params, origin, output.map(|v| v as f32))
            } else {
                (capture, [0.; 2], extent)
            };
            p.tint = [offset[0], offset[1], size[0], size[1]];
            p.transition = [pass.step[0], pass.step[1], 0., 0.];
            let params = Compositor::parameters(p, canvas, pixel, pass.effects)?;
            if pass.last {
                return Ok((pair[0], pipeline, params));
            }
            record(encoder, pair[0], pair[1], pipeline, &params);
            pair.swap(0, 1);
        }
        unreachable!("a neighbourhood chain has a final pass")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{description::EffectKind::*, TextureSource};

    fn step(kind: crate::description::EffectKind, value: f64) -> Effect<Track<f64>> {
        Effect {
            kind,
            params: kind
                .parameters()
                .iter()
                .map(|_| Track::Constant(value))
                .collect(),
        }
    }

    #[test]
    fn blur_runs_take_the_adjustments_on_each_side_and_only_the_last_returns() {
        let draw = Draw {
            params: DrawParams::rect((32, 24), (4, 4)),
            source: TextureSource::Video(0),
            second: None,
            effects: Some((
                [
                    (Brightness, 20.),
                    (Blur, 0.),
                    (Contrast, 1.),
                    (Highlights, 2.),
                    (Blur, -3.),
                    (Saturation, 30.),
                ]
                .map(|(k, a)| step(k, a))
                .into(),
                0.,
            )),
        };
        let chain = Chain::new(&draw, 5).unwrap();
        assert_eq!(chain.leading, 5..7);
        let passes: Vec<_> = chain.passes([2., 4.]).collect();
        assert_eq!(passes.len(), 16);
        for (i, pass) in passes.iter().enumerate() {
            let mut step = [0.; 2];
            let axis = i % 8 / 4;
            let normalized = 1. / (1. + 0.25 + 0.0625 + 0.015625_f32).sqrt();
            step[axis] = normalized * 0.5_f32.powi((i % 4) as i32) / [2., 4.][axis];
            assert_eq!(pass.step, step);
            assert_eq!(
                pass.effects,
                match i {
                    0..=6 => 7..9,
                    7 => 7..13,
                    8..=14 => 13..15,
                    _ => 13..17,
                }
            );
            assert_eq!(pass.last, i == 15);
        }
    }

    #[test]
    fn mixed_passes_consume_whole_records_and_return_once() {
        let mut draw = Draw {
            params: DrawParams::rect((32, 24), (6, 5)),
            source: TextureSource::Video(0),
            second: None,
            effects: Some((
                [
                    Brightness, Sharpen, Contrast, ChromaKey, Highlights, Saturation, ChromaKey,
                    Sharpen,
                ]
                .map(|k| step(k, 80.))
                .into(),
                0.,
            )),
        };
        let chain = Chain::new(&draw, 3).unwrap();
        let area = chain.area([32, 24]).unwrap();
        assert_eq!(area.origin, [0.; 2]);
        assert_eq!(area.size, [6., 5.]);
        assert_eq!(chain.leading, 3..5);
        let passes: Vec<_> = chain
            .passes([2., 4.])
            .map(|p| (p.effects, p.step, p.last))
            .collect();
        assert_eq!(
            passes,
            [
                (5..9, [0.5, 0.25], false),
                (9..24, [0.5, 0.25], false),
                (24..35, [0.5, 0.25], false),
                (35..37, [0.5, 0.25], true),
            ]
        );
        draw.params.position[0] = -6.;
        assert!(Chain::new(&draw, 3).unwrap().area([32, 24]).is_none());
    }

    #[test]
    fn blur_rounds_the_clipped_and_padded_rotated_bounds_on_the_target_grid() {
        let mut params = DrawParams::rect((21, 13), (12, 8));
        params.position = [18.25, 5.75];
        params.anchor = [0.25, 0.75];
        params.rotation = [0., 1.];
        params.extent[0] = -12.;
        let mut draw = Draw {
            params,
            source: TextureSource::Video(0),
            second: None,
            effects: Some(([step(Blur, -0.875), step(Blur, 0.375)].into(), 0.)),
        };
        let chain = Chain::new(&draw, 0).unwrap();
        // The turned quad occupies x=16.25..24.25, y=-3.25..8.75.
        let area = chain.area([21, 13]).unwrap();
        assert_eq!(area.origin, [14., -2.]);
        assert_eq!(area.size, [9., 13.]);
        // Rounding before projection would add a column and a row.
        draw.params.position = [14.75, 4.5];
        let area = Chain::new(&draw, 0).unwrap().area([6, 4]).unwrap();
        assert_eq!(area.origin, [3., -1.]);
        assert_eq!(area.size, [4., 4.]);
        draw.params.position = [-25., 30.];
        assert!(Chain::new(&draw, 0).unwrap().area([21, 13]).is_none());
    }
}
