use super::*;
use blur::matches_image;

type Pixel = [f64; 4];
type Point = [f64; 2];

const GREEN: [f64; 10] = [0., 1., 0., 0.5, 0., 1., 1., 0., 0., 0.];

fn key(values: [f64; 10]) -> Effect {
    Effect {
        kind: ChromaKey,
        params: Box::new(values.map(Animated::Constant)),
    }
}

struct Image<'a> {
    pixels: &'a [Pixel],
    width: usize,
    pixel_size: Point,
}

impl Image<'_> {
    fn sample(&self, [x, y]: Point) -> Pixel {
        let x = x.clamp(0., (self.width - 1) as f64);
        let y = y.clamp(0., (self.pixels.len() / self.width - 1) as f64);
        let row = |j: f64| {
            let start = j as usize * self.width;
            mix(
                self.pixels[start + x.floor() as usize],
                self.pixels[start + x.ceil() as usize],
                x.fract(),
            )
        };
        mix(row(y.floor()), row(y.ceil()), y.fract())
    }

    fn cross(&self, [x, y]: Point, distance: f64) -> [Point; 4] {
        let [dx, dy] = self.pixel_size.map(|size| distance / size);
        [[x - dx, y], [x + dx, y], [x, y - dy], [x, y + dy]]
    }

    fn sharpen(&self, at: Point, amount: f64) -> Pixel {
        let src = self.sample(at);
        if amount <= 0. || src[3] < 0.0001 {
            return src;
        }
        let neighbours = self.cross(at, 1.).map(|p| self.sample(p));
        let mut out = src;
        for c in 0..3 {
            let centre = src[c] / src[3];
            let correction = neighbours
                .iter()
                .filter(|p| p[3] >= 0.0001)
                .map(|p| centre - p[c] / p[3])
                .sum::<f64>();
            out[c] = (centre + amount / 100. * correction).clamp(0., 1.) * src[3];
        }
        out
    }

    fn chroma(
        &self,
        at: Point,
        [r, g, b, balance, black, white, despill, feather, shrink, view]: [f64; 10],
    ) -> Pixel {
        let screen = [r, g, b, 1.];
        let d = [2, 0, 1]
            .into_iter()
            .max_by(|&a, &b| screen[a].total_cmp(&screen[b]))
            .unwrap();
        let others = |p: Pixel| (p[(d + 1) % 3], p[(d + 2) % 3]);
        let difference = |p: Pixel| {
            let (x, y) = others(p);
            p[d] - (1. - balance) * x.max(y) - balance * x.min(y)
        };
        let alpha = |p| {
            let raw = 1. - difference(self.sample(p)) / difference(screen).max(0.0001);
            ((raw - black) / (white - black).max(0.0001)).clamp(0., 1.)
        };
        let choke = |p| {
            if shrink.abs() < 0.01 {
                return alpha(p);
            }
            let combine = if shrink < 0. { f64::min } else { f64::max };
            self.cross(p, shrink.abs())
                .into_iter()
                .map(alpha)
                .fold(alpha(p), combine)
        };
        let a = if feather < 0.01 {
            choke(at)
        } else {
            (choke(at) + self.cross(at, feather).into_iter().map(choke).sum::<f64>()) / 5.
        };
        if view > 0.5 {
            return [a, a, a, 1.];
        }
        let src = self.sample(at);
        let mut fg = src;
        for i in 0..3 {
            fg[i] = (src[i] - src[3] * (1. - a) * screen[i]).max(0.);
        }
        let (x, y) = others(fg);
        let spill = despill * (fg[d] - (x + y) / 2.).max(0.);
        fg[d] -= spill;
        for channel in &mut fg[..3] {
            *channel += spill * [0.2126, 0.7152, 0.0722][d] / 2.;
        }
        fg[3] = src[3] * a;
        fg.map(|v| v.clamp(0., 1.))
    }
}

fn evaluate(
    mut pixels: Vec<Pixel>,
    width: usize,
    pixel_size: Point,
    steps: &[Effect],
) -> Vec<Pixel> {
    for step in steps {
        let value = |i| match step.params[i] {
            Animated::Constant(v) => v,
            _ => unreachable!(),
        };
        if step.kind == Blur {
            blur::convolve(&mut pixels, width, pixel_size.map(|size| value(0) / size));
            continue;
        }
        let image = Image {
            pixels: &pixels,
            width,
            pixel_size,
        };
        pixels = pixels
            .iter()
            .enumerate()
            .map(|(i, &pixel)| {
                let p = [(i % width) as f64, (i / width) as f64];
                match step.kind {
                    Sharpen => image.sharpen(p, value(0)),
                    ChromaKey => image.chroma(p, std::array::from_fn(value)),
                    kind => reference(pixel, kind, value(0)),
                }
            })
            .collect();
    }
    pixels
}

const CHART: [[u8; 4]; 16] = [
    [104, 123, 142, 255],
    [116, 96, 126, 255],
    [162, 180, 110, 190],
    [17, 200, 55, 255],
    [40, 200, 110, 255],
    [75, 113, 186, 154],
    [96, 235, 136, 255],
    [120, 182, 144, 0],
    [140, 100, 104, 255],
    [155, 178, 96, 255],
    [130, 146, 128, 245],
    [245, 76, 58, 255],
    [0, 255, 0, 255],
    [128, 224, 32, 200],
    [80, 80, 80, 255],
    [52, 122, 236, 255],
];

// At a neutral key the shader divides colour differences by 0.0001.
// Even the capture's half-float rounding can switch a matte completely.
fn captured(c: [u8; 4]) -> Pixel {
    resident(c).map(|v| {
        let step = 2f64.powi(v.max(2f64.powi(-14)).log2().floor() as i32 - 10);
        (v / step).round_ties_even() * step
    })
}

fn tile() -> Layer {
    let mut l = supplied::raster(1, 0.);
    let LayerInput::Picture { picture, .. } = &mut l.input else {
        unreachable!()
    };
    picture.extent = SIZE;
    l
}

fn render(run: &Run, effects: Vec<Effect>) -> Captured {
    let mut l = tile();
    l.effects = effects;
    let _h = run.start(supplied::supplied(vec![l], 1));
    run.picture()
}

#[test]
fn sharpen_matches_straight_taps_through_transparency_and_clamps_before_premultiplication() {
    let run = Run::new();
    lock(&run.rasters).insert(1.into(), Arc::new(CHART.concat()));
    let plain = render(&run, vec![]);
    for amount in [-50., 0., 25., 65., 100., 155.] {
        let steps = vec![effect(Sharpen, amount)];
        let want = evaluate(CHART.map(captured).into(), 4, [1.; 2], &steps);
        let frame = render(&run, steps);
        matches_image(&frame, &want);
        if amount <= 0. {
            assert_eq!(frame.bytes, plain.bytes);
        }
        assert_eq!(&frame.bytes[28..32], &plain.bytes[28..32]);
    }
    run.stop();
}

#[test]
fn sharpen_reads_the_premultiplied_byte_even_for_a_faint_neighbour() {
    let run = Run::new();
    let mut chart = [[127, 0, 0, 1]; 16];
    chart[5] = [51, 0, 0, 255];
    lock(&run.rasters).insert(1.into(), Arc::new(chart.concat()));
    let result = render(&run, vec![effect(Sharpen, 100.)]);
    assert_eq!(&result.bytes[20..24], &[255, 0, 0, 255]);
    run.stop();
}

#[test]
fn constant_ramp_soft_alpha_and_unspilled_colours_are_byte_exact() {
    let run = Run::new();
    let mut pixels = [[0; 4]; 16];
    for (i, pixel) in pixels.iter_mut().enumerate() {
        *pixel = [124 + 8 * (i % 4) as u8, 80, 192, 255];
    }
    lock(&run.rasters).insert(1.into(), Arc::new(pixels.concat()));
    let plain = render(&run, vec![]);
    let sharp = render(&run, vec![effect(Sharpen, 100.)]);
    for y in 0..4 {
        let at = y * 16 + 4;
        assert_eq!(sharp.bytes[at..at + 8], plain.bytes[at..at + 8]);
    }
    assert_eq!(render(&run, vec![key(GREEN)]).bytes, plain.bytes);
    run.stop();

    let run = Run::new();
    lock(&run.rasters).insert(1.into(), Arc::new([157, 85, 132, 173].repeat(16)));
    let plain = render(&run, vec![]);
    for step in [effect(Sharpen, 155.), key(GREEN)] {
        assert_eq!(render(&run, vec![step; 4]).bytes, plain.bytes);
    }
    run.stop();

    let run = Run::new();
    let edge = [0, 64, 128, 255].map(|a| [255, 0, 255, a]);
    lock(&run.rasters).insert(1.into(), Arc::new(edge.concat().repeat(4)));
    let plain = render(&run, vec![]);
    assert_eq!(render(&run, vec![effect(Sharpen, 100.)]).bytes, plain.bytes);
    run.stop();
}

#[test]
fn chroma_key_matches_each_control_and_the_dominant_channel_ties() {
    let run = Run::new();
    lock(&run.rasters).insert(1.into(), Arc::new(CHART.concat()));
    let mut cases = vec![GREEN];
    for (i, v) in [
        (0, 0.28),
        (1, 0.84),
        (2, 0.34),
        (3, 0.12),
        (4, 0.24),
        (5, 0.76),
        (6, 0.),
        (7, 1.5),
        (8, -0.5),
        (8, 1.25),
        (9, 1.),
    ] {
        let mut k = GREEN;
        k[i] = v;
        cases.push(k);
    }
    cases.extend([
        [1., 0.1, 0.2, 0.7, 0., 1., 0.75, 0., 0., 0.],
        [0.1, 0.2, 1., 0.6, 0., 1., 1., 0., 0., 0.],
        [1., 1., 0., 0.8, 0., 1., 1., 0., 0., 0.],
        [0., 1., 1., 0.8, 0., 1., 1., 0., 0., 0.],
        [1., 0., 1., 0.8, 0., 1., 1., 0., 0., 0.],
        [0., 0., 0., 0.5, 0., 1., 1., 0., 0., 1.],
        [0., 1., 0., 0.5, 0.63, 0.63, 1., 0., 0., 0.],
        [0., 1., 0., 0.2, 0.11, 0.9, 0.4, 1.25, -0.75, 0.5],
        [0., 1., 0., 0.5, 0., 1., 0., 0.5, 1.5, 0.51],
    ]);
    let mut baseline = None;
    for k in cases {
        let steps = vec![key(k)];
        let want = evaluate(CHART.map(captured).into(), 4, [1.; 2], &steps);
        let frame = render(&run, steps);
        matches_image(&frame, &want);
        if let Some(ref bytes) = baseline {
            assert_ne!(&frame.bytes, bytes, "{k:?}");
        } else {
            baseline = Some(frame.bytes);
        }
    }
    run.stop();
}

#[test]
fn expanding_the_matte_preserves_an_isolated_foreground_texel() {
    let run = Run::new();
    let mut pixels = [[0, 255, 0, 255]; 16];
    pixels[5] = [192, 64, 96, 255];
    lock(&run.rasters).insert(1.into(), Arc::new(pixels.concat()));
    let steps = vec![key([0., 1., 0., 0.5, 0., 1., 1., 0., 1.5, 1.])];
    let want = evaluate(pixels.map(captured).into(), 4, [1.; 2], &steps);
    matches_image(&render(&run, steps), &want);
    run.stop();
}

#[test]
fn mixed_chains_keep_clamps_order_and_the_padded_filter_edge() {
    let run = Run::new();
    lock(&run.rasters).insert(1.into(), Arc::new(CHART.concat()));
    let blur = effect(Blur, 0.625);
    let grade = effect(Brightness, 80.);
    let sharp = effect(Sharpen, 55.);
    let screen = key([0., 1., 0., 0.5, 0., 1., 0.4, 0.5, -0.75, 0.]);
    for steps in [
        vec![grade.clone(), sharp.clone()],
        vec![sharp.clone(), grade.clone()],
        vec![grade.clone(), screen.clone()],
        vec![screen.clone(), grade.clone()],
        vec![sharp.clone(), blur.clone()],
        vec![blur.clone(), sharp.clone()],
        vec![screen.clone(), blur.clone()],
        vec![blur.clone(), screen.clone()],
        vec![
            screen.clone(),
            grade,
            sharp,
            effect(Contrast, -30.),
            blur,
            effect(Saturation, -25.),
            screen,
            effect(Highlights, -70.),
        ],
    ] {
        let pad = usize::from(steps.iter().any(|e| e.kind == Blur));
        let width = 4 + 2 * pad;
        let mut pixels = vec![[0.; 4]; width * width];
        for (i, p) in CHART.map(captured).into_iter().enumerate() {
            pixels[(i / 4 + pad) * width + i % 4 + pad] = p;
        }
        let result = evaluate(pixels, width, [1.; 2], &steps);
        let want: Vec<_> = result
            .chunks_exact(width)
            .skip(pad)
            .take(4)
            .flat_map(|row| row[pad..pad + 4].iter().copied())
            .collect();
        matches_image(&render(&run, steps), &want);
    }
    run.stop();
}

#[test]
fn reduced_grids_sample_one_composition_pixel_and_fractional_matte_distances() {
    let run = Run::new();
    let chart: Vec<_> = (0..256).map(|i| CHART[i / 64 * 4 + i % 16 / 4]).collect();
    lock(&run.rasters).insert(1.into(), Arc::new(chart.concat()));
    let mut scene = description(nv12(), &[]);
    let mut l = tile();
    let LayerInput::Picture { picture, .. } = &mut l.input else {
        unreachable!()
    };
    picture.extent = (16, 16);
    let root = scene.compositions.get_mut("root").unwrap();
    root.tracks = vec![track(l)];
    // Fitting the chart to 16×15 keeps the same 8×8 samples at divisor two
    // while making one composition pixel span a different distance on each axis.
    for (divisor, height) in [(1u16, 16), (2, 16), (4, 16), (2, 15)] {
        let root = scene.compositions.get_mut("root").unwrap();
        root.size = (16, height);
        let LayerInput::Picture { transform, .. } = &mut root.tracks[0].layers[0].input else {
            unreachable!()
        };
        transform.scale[1] = Animated::Constant(f64::from(height) / 16.);
        let d = usize::from(divisor);
        let w = 16 / d;
        let pixel_size = [f64::from(divisor), f64::from(height) / w as f64];
        for filter in [
            effect(Sharpen, 75.),
            key([0., 1., 0., 0.4, 0., 1., 0.8, 2.5, -1.5, 0.]),
        ] {
            scene.compositions.get_mut("root").unwrap().tracks[0].layers[0].effects =
                vec![filter.clone()];
            let _h = run.start(Stage {
                snapshot: Snapshot::scaled(&scene, divisor.try_into().unwrap()).unwrap(),
                ..layers(&[80])
            });
            let grid = (0..w * w)
                .map(|i| captured(chart[(i / w * 16 + i % w) * d]))
                .collect();
            let want = evaluate(grid, w, pixel_size, std::slice::from_ref(&filter));
            matches_image(&run.picture(), &want);
        }
    }
    run.stop();
}

#[test]
fn supplied_pixels_are_faded_before_keying_and_group_sharpen_precedes_crop_and_transition() {
    let mut scene = description(nv12(), &[]);
    let mut child = description(nv12(), &[])
        .compositions
        .remove("root")
        .unwrap();
    let mut image = tile();
    let LayerInput::Picture { transform: t, .. } = &mut image.input else {
        unreachable!()
    };
    t.opacity = Animated::Constant(0.75);
    t.fade_us = [(2 * PERIOD) as f64, 0.];
    image.effects = vec![key(GREEN)];
    child.tracks.push(track(image));
    let mut t = transform();
    t.crop = [0.375, 0., 0.75, 1.];
    let mut ground = solid_track(50);
    ground.layers[0].interval.end = 2 * PERIOD;
    let root = scene.compositions.get_mut("root").unwrap();
    root.tracks = vec![
        track(Layer {
            id: "group".into(),
            interval: 0..2 * PERIOD,
            effects: vec![effect(Sharpen, 65.)],
            input: LayerInput::NestedComposition {
                composition: "child".into(),
                transform: t,
                time: ContentTime {
                    source_in: Exact::ZERO,
                    source_out: Exact::new(2 * PERIOD, 1).unwrap(),
                    rate: Exact::ONE,
                },
            },
        }),
        ground,
    ];
    root.transitions.push(Transition {
        from_layer: "group".into(),
        to_layer: "layer-0".into(),
        duration_us: 2 * PERIOD,
        kind: TransitionKind::Crossfade,
    });
    scene.compositions.insert("child".into(), child);
    let run = Run::new();
    lock(&run.rasters).insert(1.into(), Arc::new(CHART.concat()));
    let mut h = run.start(candidate(scene, OutputFormat::Rgba8));
    matches_image(&run.picture(), &[[0.; 4]; 16]);
    let input = CHART.map(|p| resident(p).map(|v| v * 0.375));
    let mut want = evaluate(
        input.into(),
        4,
        [1.; 2],
        &[key(GREEN), effect(Sharpen, 65.)],
    );
    for (i, p) in want.iter_mut().enumerate() {
        let kept = [0., 0.5, 1., 0.][i % 4];
        *p = mix(p.map(|v| v * kept), working([50, 112, 173, 255]), 0.5);
    }
    matches_image(&run.seek(&mut h, 2, PERIOD), &want);
    run.stop();
}

#[test]
fn key_and_sharpen_share_the_unpadded_pair_and_hold_only_the_peak() {
    use weftcut_video::WORKING_BYTES;
    let mut scene = solid(80);
    let root = scene.compositions.get_mut("root").unwrap();
    root.tracks[0].layers[0].effects = vec![key(GREEN), effect(Sharpen, 80.)];
    let mut second = solid_track(95);
    second.layers[0].id = "second".into();
    second.layers[0].interval = PERIOD..2 * PERIOD;
    second.layers[0].effects = vec![effect(Sharpen, 45.); 4];
    root.tracks.push(second);
    let mut stage = candidate(scene, OutputFormat::Rgba8);
    let quote = plan::quote(
        &mut stage,
        None,
        &Factory(false),
        PlanId::new(1).unwrap(),
        0,
    )
    .unwrap();
    let scratch = 2 * u64::from(SIZE.0) * u64::from(SIZE.1) * WORKING_BYTES;
    let peak = (11 + 2) * size_of::<u32>() as u64;
    assert_eq!(quote.scene_bytes, WORKING_BYTES + scratch + 2 * peak);
    let mut surface = surface_for(&stage);
    let gpu = &mut surface.gpu;
    for t in [0, PERIOD, 2 * PERIOD, 0] {
        let commands = gpu.commands();
        let before = gpu.objects_created();
        gpu.draw(commands, &stage.snapshot, t, |_| None).unwrap();
        assert_eq!(gpu.effect_bytes(), peak);
        assert_eq!(gpu.filter_bytes(), scratch);
        assert_eq!(gpu.objects_created(), before);
        surface.graphics.check().unwrap();
    }
}

#[test]
fn sharpen_keeps_overbright_zero_amount_and_ignores_near_zero_alpha_in_both_roles() {
    let run = Run::new();
    let edge = [
        [80, 80, 80, 255],
        [224, 64, 40, 1],
        [80, 80, 80, 255],
        [80, 80, 80, 255],
    ];
    lock(&run.rasters).insert(1.into(), Arc::new(edge.concat().repeat(4)));
    let draw = |amount, opacity| {
        let mut l = tile();
        let LayerInput::Picture { transform, .. } = &mut l.input else {
            unreachable!()
        };
        transform.opacity = Animated::Constant(opacity);
        l.effects = vec![effect(Brightness, 100.), effect(Sharpen, amount)];
        let _h = run.start(Stage {
            output: OutputFormat::Working,
            ..supplied::supplied(vec![l], 1)
        });
        run.picture().halves
    };
    for opacity in [0.02, 0.03] {
        let off = draw(0., opacity);
        assert!(off[4] > off[7]);
        assert_eq!(off, draw(-30., opacity));
        let on = draw(100., opacity);
        if opacity / 255. < 0.0001 {
            assert_eq!(on, off);
        } else {
            assert_eq!(on[4], on[7]);
            assert!(on[0] < off[0]);
        }
    }
    run.stop();
}

#[test]
fn key_uses_the_editor_radius_cutoffs_and_minimum_clip_and_screen_intervals() {
    let run = Run::new();
    let stripe = [
        [0, 255, 0, 255],
        [0, 0, 0, 255],
        [0, 255, 0, 255],
        [0, 0, 0, 255],
    ];
    lock(&run.rasters).insert(1.into(), Arc::new(stripe.concat().repeat(4)));
    // Clip to a binary result so the sampler's fractional precision cannot
    // change the expected matte at the first active radius.
    for (shrink, feather) in [(0.009, 0.), (0.01, 0.), (0., 0.009), (0., 0.01), (0., -1.)] {
        let k = [0., 1., 0., 0.5, 0., 0.005, 1., feather, shrink, 1.];
        let steps = vec![key(k)];
        let want = evaluate(stripe.map(resident).repeat(4), 4, [1.; 2], &steps);
        matches_image(&render(&run, steps), &want);
    }
    let clipped = render(
        &run,
        vec![key([0., 1., 0., 0.5, 0.99995, 0.99995, 1., 0., 0., 1.])],
    );
    pixel(&clipped, 1, 0, [0.5, 0.5, 0.5, 1.]);
    let grey = render(
        &run,
        vec![
            effect(Brightness, -99.995),
            key([0., 0., 0., 0.5, 0., 1., 1., 0., 0., 1.]),
        ],
    );
    pixel(&grey, 0, 0, [0.5, 0.5, 0.5, 1.]);
    run.stop();
}

#[test]
fn taps_stop_at_the_layer_edge_inside_a_larger_pair() {
    let run = Run::new();
    let patch = [
        [40, 200, 75, 255],
        [20, 128, 46, 255],
        [100, 55, 60, 255],
        [0, 255, 0, 255],
    ];
    lock(&run.rasters).insert(1.into(), Arc::new(patch.concat()));
    for step in [
        effect(Sharpen, 45.),
        key([0., 1., 0., 0.5, 0., 1., 1., 1.5, 0.5, 1.]),
    ] {
        let mut layer = supplied::raster(1, 1.);
        layer.effects = vec![step];
        let pixels = evaluate(patch.map(resident).into(), 2, [1.; 2], &layer.effects);
        let mut want = [[0.; 4]; 16];
        want[1..3].copy_from_slice(&pixels[..2]);
        want[5..7].copy_from_slice(&pixels[2..]);
        let _h = run.start(supplied::supplied(vec![layer], 1));
        matches_image(&run.picture(), &want);
    }
    run.stop();
}
