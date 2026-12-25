//! A compiled scene produces ordered passes independent of decode and presentation.
use super::{
    animation::{Track, Transform},
    description::{Effect, EffectKind},
    timing::Clock,
};
use std::{ops::Range, path::PathBuf, sync::Arc};
use weftcut_color::{ColorChain, ColorDesc};
use weftcut_eval::Rgba8;

pub(crate) type Size = (u32, u32);
/// One immutable image or per-scene render target.
pub enum Resource {
    /// Transparent offscreen canvas.
    Target(Size),
    /// Still image at the declared natural size.
    Image(Size, PathBuf),
    /// White texel used to paint solid colours.
    White,
}
impl Resource {
    /// Width and height in pixels.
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
// Pixi truncates once, after adding the padding of all enabled filters.
pub(crate) fn padding<T>(steps: &[Effect<T>], strength: impl Fn(&T) -> f64) -> Option<f64> {
    steps
        .iter()
        .filter(|e| e.kind.passes() != 0)
        .map(|e| {
            if e.kind == EffectKind::Blur {
                2. * strength(&e.params[0]).abs()
            } else {
                0.
            }
        })
        .reduce(|a, b| a + b)
        .map(f64::floor)
}

pub(crate) type Chain = Arc<[Effect<Track<f64>>]>;
pub(crate) struct Layer {
    pub effects: Option<Chain>,
    pub interval: Range<i64>,
    pub clock: Clock,
    pub span: i64,
    pub transform: Option<Arc<Transform>>,
    pub input: Input,
}
pub(crate) enum Input {
    Video(usize),
    Image(usize),
    Picture(crate::pictures::Placement),
    Color(usize, Size, Arc<Track<Rgba8>>),
    Group(usize, Box<Scene>),
}
pub(crate) struct Transition {
    pub pair: [usize; 2],
    pub surfaces: [usize; 2],
    pub window: Range<i64>,
    pub span: i64,
    pub kind: [f32; 3],
}

#[derive(Clone, Copy, Debug)]
#[cfg_attr(test, derive(PartialEq))]
/// Input selected for one draw.
pub enum TextureSource {
    /// Index in [crate::Snapshot::clips].
    Video(usize),
    /// Key in [crate::Snapshot::pictures].
    Picture(crate::PictureId),
    /// Index in [crate::Snapshot::resources].
    Resource(usize),
}
/// A textured layer or transition.
pub struct Draw {
    /// Primary texture.
    pub source: TextureSource,
    /// Second captured resource for a transition.
    pub second: Option<usize>,
    /// Evaluated geometry, tint and transition values.
    pub params: DrawParams,
    pub(crate) effects: Option<(Chain, f64)>,
}

impl Draw {
    /// Adjustments on the transformed, faded sample, in order before crop.
    pub fn effects(
        &self,
    ) -> impl ExactSizeIterator<Item = (EffectKind, impl ExactSizeIterator<Item = f32> + '_)> + '_
    {
        let (chain, local) = self
            .effects
            .as_ref()
            .map_or((&[][..], 0.), |(c, t)| (c.as_ref(), *t));
        chain
            .iter()
            .map(move |e| (e.kind, e.params.iter().map(move |p| p.at(local) as f32)))
    }
}

/// Draws into a cleared target, ordered after their input passes.
pub struct Pass {
    /// Resource index or None for the root.
    pub target: Option<usize>,
    /// Back-to-front drawing order.
    pub draws: Vec<Draw>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
/// Per-picture parameters in canvas coordinates.
pub struct DrawParams {
    /// Logical composition dimensions before projection.
    pub canvas: Size,
    /// Normalized pivot.
    pub anchor: [f32; 2],
    /// Anchor position in canvas pixels.
    pub position: [f32; 2],
    /// Signed scaled width and height.
    pub extent: [f32; 2],
    /// Cosine and sine of the rotation.
    pub rotation: [f32; 2],
    /// Opacity including fades.
    pub alpha: f32,
    /// Normalized left, top, right and bottom edges.
    pub crop: [f32; 4],
    /// Premultiplied working colour multiplier.
    pub tint: [f32; 4],
    /// Mode, horizontal direction, vertical direction and progress.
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
            crop: [0., 0., 1., 1.],
            tint: [1.; 4],
            transition: [0.; 4],
        }
    }
}

// Each Group and each transition capture has its own target. Reuse its
// storage even as other passes enter and leave the picture.
struct Slot {
    pass: Pass,
    active: Vec<Option<(usize, f64)>>,
    second: Option<usize>,
}
pub(crate) struct FramePlan {
    slots: Vec<Slot>,
    order: Vec<usize>,
    root: usize,
}
impl FramePlan {
    pub fn new(snapshot: &super::Snapshot) -> Self {
        let root = snapshot.resources().len();
        let slots: Vec<_> = (0..=root)
            .map(|i| Slot {
                pass: Pass {
                    target: (i != root).then_some(i),
                    draws: Vec::new(),
                },
                active: Vec::new(),
                second: None,
            })
            .collect();
        let mut plan = Self {
            order: Vec::with_capacity(slots.len()),
            slots,
            root,
        };
        snapshot.scene.reserve(&mut plan, root);
        plan
    }

    pub fn render(&mut self, snapshot: &super::Snapshot, t: i64) {
        self.order.clear();
        if let Some(t) = super::timing::sample(snapshot.grid(), t) {
            snapshot.scene.render(t, self.root, self);
        }
    }

    pub fn into_passes(mut self) -> Vec<Pass> {
        self.order
            .into_iter()
            .map(|i| {
                let p = &mut self.slots[i].pass;
                Pass {
                    target: p.target,
                    draws: std::mem::take(&mut p.draws),
                }
            })
            .collect()
    }

    #[cfg(feature = "wgpu")]
    pub fn passes(&self) -> impl Iterator<Item = &Pass> {
        self.order.iter().map(|&i| &self.slots[i].pass)
    }
    #[cfg(feature = "wgpu")]
    pub fn second(&self, index: usize) -> Option<usize> {
        self.slots.get(index)?.second
    }
}

impl Scene {
    fn reserve(&self, plan: &mut FramePlan, target: usize) {
        let slot = &mut plan.slots[target];
        slot.active.resize(self.layers.len(), None);
        slot.pass.draws.reserve_exact(self.layers.len());
        for layer in &self.layers {
            if let Input::Group(i, child) = &layer.input {
                child.reserve(plan, *i);
            }
        }
        for tr in &self.transitions {
            let [a, b] = tr.surfaces;
            plan.slots[a].second = Some(b);
            for i in [a, b] {
                plan.slots[i].pass.draws.reserve_exact(1);
            }
        }
    }
    fn layer(&self, i: usize, t: i64, passes: &mut FramePlan) -> Draw {
        let layer = &self.layers[i];
        let local = layer.clock.at(t);
        let mut params = DrawParams::rect(self.size, self.size);
        if let Some(transform) = &layer.transform {
            params = transform.sample(self.size, local, layer.span as f64);
        }
        let source = match &layer.input {
            Input::Video(i) => TextureSource::Video(*i),
            Input::Picture(source) => TextureSource::Picture(source.at(t)),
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
                scene.render(t, *i, passes);
                TextureSource::Resource(*i)
            }
        };
        Draw {
            source,
            second: None,
            effects: layer.effects.clone().map(|chain| (chain, local)),
            params,
        }
    }

    fn render(&self, t: i64, target: usize, plan: &mut FramePlan) {
        let slot = &mut plan.slots[target];
        slot.pass.draws.clear();
        let active = &mut slot.active;
        active.fill(None);
        for (index, tr) in self.transitions.iter().enumerate() {
            if !tr
                .pair
                .iter()
                .all(|&i| self.layers[i].interval.contains(&t) && active[i].is_none())
            {
                continue;
            }
            if tr.window.contains(&t) {
                let local = self.layers[tr.pair[1]].clock.at(t);
                for i in tr.pair {
                    active[i] = Some((index, local / tr.span as f64));
                }
            }
        }
        for (i, layer) in self.layers.iter().enumerate() {
            if !layer.interval.contains(&t) {
                continue;
            }
            let draw = if let Some((index, p)) = plan.slots[target].active[i] {
                let tr = &self.transitions[index];
                if i != tr.pair[0].min(tr.pair[1]) {
                    continue;
                }
                for (index, surface) in tr.pair.into_iter().zip(tr.surfaces) {
                    let draw = self.layer(index, t, plan);
                    let draws = &mut plan.slots[surface].pass.draws;
                    draws.clear();
                    draws.push(draw);
                    plan.order.push(surface);
                }
                let mut params = DrawParams::rect(self.size, self.size);
                let [mode, x, y] = tr.kind;
                params.transition = [mode, x, y, p as f32];
                Draw {
                    source: TextureSource::Resource(tr.surfaces[0]),
                    second: Some(tr.surfaces[1]),
                    effects: None,
                    params,
                }
            } else {
                self.layer(i, t, plan)
            };
            plan.slots[target].pass.draws.push(draw);
        }
        plan.order.push(target);
    }
}

fn solid_color_chain() -> &'static ColorChain {
    static CHAIN: std::sync::OnceLock<ColorChain> = std::sync::OnceLock::new();
    CHAIN.get_or_init(|| {
        ColorChain::new(ColorDesc::SRGB_STRAIGHT, ColorDesc::WORKING)
            .expect("the declared still-to-working conversion exists")
    })
}

#[cfg(test)]
mod tests {
    use super::FramePlan;
    use crate::{description::*, Snapshot};

    #[test]
    fn reused_passes_match_fresh_passes_without_growing_storage() {
        let solid = |id: &str, interval| Layer {
            effects: vec![],
            id: id.into(),
            interval,
            input: LayerInput::SolidColor {
                size: (8, 8),
                color: Animated::Constant(Rgba8 {
                    r: 80,
                    g: 0,
                    b: 0,
                    a: 255,
                }),
            },
        };
        let composition = |layers| Composition {
            size: (8, 8),
            frame_rate: (25, 1),
            duration_us: 1_000_000,
            tracks: vec![Track { layers }],
            transitions: vec![],
        };
        let child = composition(vec![solid("inside", 0..1_000_000)]);
        let zero = Animated::Constant(0.);
        let group = Layer {
            effects: vec![],
            id: "group".into(),
            interval: 0..1_000_000,
            input: LayerInput::NestedComposition {
                composition: "child".into(),
                time: ContentTime {
                    source_in: Exact::ZERO,
                    source_out: Exact::new(1_000_000, 1).unwrap(),
                    rate: Exact::ONE,
                },
                transform: crate::description::Transform {
                    position: Position::Axes {
                        x: zero.clone(),
                        y: zero.clone(),
                    },
                    anchor: [zero.clone(), zero.clone()],
                    scale: [Animated::Constant(1.), Animated::Constant(1.)],
                    rotation_degrees: zero,
                    opacity: Animated::Constant(1.),
                    flipped: [false; 2],
                    fade_us: [0.; 2],
                    crop: [0., 0., 1., 1.],
                },
            },
        };
        let mut root = composition(vec![group, solid("overlay", 200_000..900_000)]);
        root.transitions.push(Transition {
            from_layer: "group".into(),
            to_layer: "overlay".into(),
            duration_us: 400_000,
            kind: TransitionKind::Crossfade,
        });
        let snapshot = Snapshot::new(&SceneDescription {
            root: "root".into(),
            compositions: [("root".into(), root), ("child".into(), child)].into(),
            media: Default::default(),
        })
        .unwrap();
        let mut plan = FramePlan::new(&snapshot);
        let capacities = |p: &FramePlan| {
            (
                p.order.capacity(),
                p.slots
                    .iter()
                    .map(|s| (s.pass.draws.capacity(), s.active.capacity()))
                    .collect::<Vec<_>>(),
            )
        };
        let storage = capacities(&plan);
        for t in [0, 200_000, 400_000, 800_000, 250_000, 0] {
            plan.render(&snapshot, t);
            let fresh = snapshot.passes(t);
            assert_eq!(plan.order.len(), fresh.len(), "pass count at {t}");
            for (&i, expected) in plan.order.iter().zip(fresh) {
                let actual = &plan.slots[i].pass;
                assert_eq!(actual.target, expected.target);
                assert_eq!(
                    actual.draws.len(),
                    expected.draws.len(),
                    "target {i} at {t}"
                );
                for (a, b) in actual.draws.iter().zip(expected.draws) {
                    assert_eq!(a.source, b.source);
                    assert_eq!(a.second, b.second);
                    assert_eq!(a.params, b.params);
                }
            }
            assert_eq!(capacities(&plan), storage, "storage grew at {t}");
        }
    }
}
