//! A compiled scene produces ordered passes independent of decode and presentation.
use super::{
    animation::{Track, Transform},
    timing::Clock,
};
use std::{ops::Range, path::PathBuf};
use weftcut_color::{ColorChain, ColorDesc};
use weftcut_eval::Rgba8;

pub(crate) type Size = (u32, u32);
pub enum Resource {
    Target(Size),
    Image(Size, PathBuf),
    White,
}
impl Resource {
    pub fn size(&self) -> Size {
        match self {
            Self::Target(s) | Self::Image(s, _) => *s,
            Self::White => (1, 1),
        }
    }
}

pub(crate) struct Scene {
    pub size: Size,
    pub layers: Vec<Layer>,
    pub transitions: Vec<Transition>,
}
pub(crate) struct Layer {
    pub id: String,
    pub interval: Range<i64>,
    pub clock: Clock,
    pub span: i64,
    pub transform: Option<Transform>,
    pub input: Input,
}
pub(crate) enum Input {
    Video(usize),
    Image(usize),
    Color(usize, Size, Track<Rgba8>),
    Group(usize, Box<Scene>),
}
pub(crate) struct Transition {
    pub pair: [usize; 2],
    pub surfaces: [usize; 2],
    pub clock: Clock,
    pub span: i64,
    pub kind: [f32; 3],
}

#[derive(Clone, Copy, Debug)]
pub enum TextureSource {
    Video(usize),
    Resource(usize),
}
pub struct Draw {
    pub source: TextureSource,
    pub second: Option<usize>,
    pub params: DrawParams,
}

pub struct Pass {
    pub target: Option<usize>,
    pub draws: Vec<Draw>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DrawParams {
    pub canvas: Size,
    pub anchor: [f32; 2],
    pub position: [f32; 2],
    pub extent: [f32; 2],
    pub rotation: [f32; 2],
    pub alpha: f32,
    pub crop: [f32; 4],
    pub tint: [f32; 4],
    pub transition: [f32; 4],
}

impl DrawParams {
    pub(crate) fn rect(canvas: Size, extent: Size) -> Self {
        Self {
            canvas,
            anchor: [0.; 2],
            position: [0.; 2],
            extent: [extent.0 as f32, extent.1 as f32],
            rotation: [1., 0.],
            alpha: 1.,
            crop: [-1., -1., 2., 2.],
            tint: [1.; 4],
            transition: [0.; 4],
        }
    }
}

impl Scene {
    fn layer(&self, i: usize, t: i64, passes: &mut Vec<Pass>) -> Draw {
        let layer = &self.layers[i];
        let local = layer.clock.at(t);
        let mut params = DrawParams::rect(self.size, self.size);
        if let Some(transform) = &layer.transform {
            params = transform.sample(self.size, local, layer.span as f64);
        }
        let source = match &layer.input {
            Input::Video(i) => TextureSource::Video(*i),
            Input::Image(i) => TextureSource::Resource(*i),
            Input::Color(i, size, color) => {
                params = DrawParams::rect(self.size, *size);
                let c = color.at(local);
                let converted = solid_color_chain().evaluate([
                    f64::from(c.r) / 255.,
                    f64::from(c.g) / 255.,
                    f64::from(c.b) / 255.,
                    f64::from(c.a) / 255.,
                ]);
                params.tint = converted.map(|v| v as f32);
                TextureSource::Resource(*i)
            }
            Input::Group(i, scene) => {
                scene.render(t, Some(*i), passes);
                TextureSource::Resource(*i)
            }
        };
        Draw {
            source,
            second: None,
            params,
        }
    }

    pub fn render(&self, t: i64, target: Option<usize>, passes: &mut Vec<Pass>) {
        let mut draws = vec![];
        let mut active = std::collections::HashMap::new();
        for tr in &self.transitions {
            if !tr
                .pair
                .iter()
                .all(|i| self.layers[*i].interval.contains(&t) && !active.contains_key(i))
            {
                continue;
            }
            let local = tr.clock.at(t);
            if local >= 0. && local < tr.span as f64 {
                for i in tr.pair {
                    active.insert(i, (tr, local / tr.span as f64));
                }
            }
        }
        for (i, layer) in self.layers.iter().enumerate() {
            if !layer.interval.contains(&t) {
                continue;
            }
            if let Some(&(tr, p)) = active.get(&i) {
                if i != tr.pair[0].min(tr.pair[1]) {
                    continue;
                }
                for (index, surface) in tr.pair.into_iter().zip(tr.surfaces) {
                    let draw = self.layer(index, t, passes);
                    passes.push(Pass {
                        target: Some(surface),
                        draws: vec![draw],
                    });
                }
                let mut params = DrawParams::rect(self.size, self.size);
                let [mode, x, y] = tr.kind;
                params.transition = [mode, x, y, p as f32];
                draws.push(Draw {
                    source: TextureSource::Resource(tr.surfaces[0]),
                    second: Some(tr.surfaces[1]),
                    params,
                });
            } else {
                draws.push(self.layer(i, t, passes));
            }
        }
        passes.push(Pass { target, draws });
    }
}

fn solid_color_chain() -> &'static ColorChain {
    static CHAIN: std::sync::OnceLock<ColorChain> = std::sync::OnceLock::new();
    CHAIN.get_or_init(|| {
        ColorChain::new(ColorDesc::SRGB_STRAIGHT, ColorDesc::WORKING)
            .expect("the declared still-to-working conversion exists")
    })
}
