use super::*;
use EffectKind::*;

fn effect(kind: EffectKind, amount: f64) -> Effect {
    Effect {
        kind,
        params: Box::new([Animated::Constant(amount)]),
    }
}

fn solid_track(red: u8) -> Track {
    solid(red)
        .compositions
        .remove("root")
        .unwrap()
        .tracks
        .remove(0)
}

fn resident(c: [u8; 4]) -> [f64; 4] {
    supplied::premultiplied(c).map(|v| f64::from(v) / 255.)
}

fn reference(src: [f64; 4], kind: EffectKind, amount: f64) -> [f64; 4] {
    let [r, g, b, a] = src;
    if a == 0. {
        return src;
    }
    let mut rgb = [r / a, g / a, b / a];
    let luma = |[r, g, b]: [f64; 3]| 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let amount = amount / 100.;
    let gain = 1. + amount;
    match kind {
        Blur | Sharpen | ChromaKey => unreachable!("neighbourhood effect needs a picture"),
        Brightness => rgb = rgb.map(|x| gain * x),
        Contrast => rgb = rgb.map(|x| (x - 0.5) * gain + 0.5),
        Saturation => rgb = rgb.map(|x| luma(rgb) + gain * (x - luma(rgb))),
        Highlights => {
            let amount = amount.clamp(-1., 1.);
            if amount == 0. || a < 0.0001 {
                return src;
            }
            rgb = rgb.map(|x| x.clamp(0., 1.));
            let peak = rgb.into_iter().fold(0., f64::max);
            let tone = (luma(rgb) + peak) / 2.;
            if tone <= 0.45 {
                return src;
            }
            let t = (tone - 0.45) / 0.55;
            let mapped = 0.45
                + 0.55
                    * if amount < 0. {
                        t + 1.6 * amount * t * t * (1. - t)
                    } else {
                        t + amount * t.powf(1.25) * (1. - t)
                    };
            rgb = rgb.map(|x| x * (mapped / tone).min(1. / peak));
        }
    }
    let [r, g, b] = rgb.map(|x| (x * a).clamp(0., 1.));
    [r, g, b, a]
}

#[test]
fn effects_match_straight_colour_reference_at_and_beyond_the_slider() {
    let run = Run::new();
    let samples = [
        [179, 153, 72, 255],
        [231, 197, 110, 128],
        [40, 60, 83, 200],
        [255, 40, 10, 0],
        [60, 205, 100, 255],
        [80, 128, 240, 180],
        [0, 0, 0, 255],
        [255, 255, 255, 128],
        // Grey and green straddle the highlights knee at tones just below .45 and near .49.
        [114, 114, 114, 255],
        [125, 125, 125, 255],
        [0, 132, 0, 255],
        [0, 146, 0, 255],
    ];
    lock(&run.rasters).insert(1.into(), Arc::new(samples.concat()));
    for kind in [Brightness, Contrast, Saturation, Highlights] {
        for amount in [-160., -100., -40., 0., 25., 100., 180.] {
            let mut tile = supplied::raster(1, 0.);
            let LayerInput::Picture { picture, .. } = &mut tile.input else {
                unreachable!()
            };
            picture.extent = (3, 4);
            tile.effects.push(effect(kind, amount));
            let _h = run.start(supplied::supplied(vec![tile], 1));
            let p = run.picture();
            for (i, src) in samples.into_iter().enumerate() {
                pixel(&p, i % 3, i / 3, reference(resident(src), kind, amount));
            }
            pixel(&p, 3, 0, [0.; 4]);
        }
    }
    run.stop();
}

#[test]
fn effects_clamp_between_steps_in_authored_order_at_every_divisor() {
    let run = Run::new();
    let mut scene = solid(213);
    let root = scene.compositions.get_mut("root").unwrap();
    root.size = (8, 4);
    let mut left = solid_track(213);
    left.layers[0].id = "left".into();
    let right = &mut root.tracks[0].layers[0];
    let LayerInput::SolidColor { size, .. } = &mut right.input else {
        unreachable!()
    };
    *size = root.size;
    let steps = [(Brightness, 100.), (Contrast, -60.)];
    left.layers[0].effects = steps.map(|(kind, amount)| effect(kind, amount)).into();
    right.effects = left.layers[0].effects.iter().rev().cloned().collect();
    root.tracks.push(left);
    let input = working([213, 112, 173, 255]);
    let apply = |src, (kind, amount)| reference(src, kind, amount);
    let want = [
        steps.into_iter().fold(input, apply),
        steps.into_iter().rev().fold(input, apply),
    ];
    let mut full = None;
    for divisor in [1u16, 2, 4] {
        let _h = run.start(Stage {
            snapshot: Snapshot::scaled(&scene, divisor.try_into().unwrap()).unwrap(),
            ..layers(&[80])
        });
        let p = run.picture();
        let side = 4 / usize::from(divisor);
        let pair = [
            p.bytes[..4].to_vec(),
            p.bytes[4 * side..4 * side + 4].to_vec(),
        ];
        assert_ne!(pair[0], pair[1]);
        assert_eq!(&pair, full.get_or_insert_with(|| pair.clone()));
        pixel(&p, 0, 0, want[0]);
        pixel(&p, side, 0, want[1]);
        assert_eq!(
            p.bytes,
            [pair[0].repeat(side), pair[1].repeat(side)]
                .concat()
                .repeat(side)
        );
    }
    run.stop();
}

#[test]
fn effects_see_the_faded_transformed_still_before_fractional_crop_and_crossfade() {
    let files = Stills::new();
    let mut scene = description(nv12(), &[]);
    let colors = [[244, 30, 200, 255], [100, 190, 60, 255]];
    files.add(
        &mut scene,
        "out",
        RgbaImage::from_fn(2, 4, |x, _| Rgba(colors[x as usize])),
    );
    let mut out = still("out", 0., 2.);
    let LayerInput::StillImage { transform: t, .. } = &mut out.input else {
        unreachable!()
    };
    t.fade_us = [(2 * PERIOD) as f64, 0.];
    t.opacity = Animated::Constant(0.75);
    t.crop = [0.375, 0., 0.75, 1.];
    out.effects.push(effect(Brightness, 300.));
    let mut next = solid_track(10);
    next.layers[0].interval.end = 2 * PERIOD;
    let mut ground = solid_track(65);
    ground.layers[0].id = "ground".into();
    ground.layers[0].interval.end = 2 * PERIOD;
    ground.layers[0].effects.push(effect(Saturation, -60.));
    let root = scene.compositions.get_mut("root").unwrap();
    root.tracks = vec![ground, track(out), next];
    root.transitions.push(Transition {
        from_layer: "out".into(),
        to_layer: "layer-0".into(),
        duration_us: 2 * PERIOD,
        kind: TransitionKind::Crossfade,
    });
    let run = Run::new();
    let mut h = run.start(candidate(scene, OutputFormat::Rgba8));
    let background = reference(working([65, 112, 173, 255]), Saturation, -60.);
    pixel(&run.picture(), 1, 1, background);
    let p = run.seek(&mut h, 2, PERIOD);
    for (x, crop) in [0., 0.5, 1., 0.].into_iter().enumerate() {
        let sample = mix(
            working(colors[0]),
            working(colors[1]),
            [0., 0.25, 0.75, 1.][x],
        );
        let faded = sample.map(|c| c * 0.75 * 0.5);
        let graded = reference(faded, Brightness, 300.);
        let transition = mix(graded.map(|c| c * crop), working([10, 112, 173, 255]), 0.5);
        let want = std::array::from_fn(|i| transition[i] + background[i] * (1. - transition[3]));
        pixel(&p, x, 1, want);
    }
    run.stop();
}

#[test]
fn effects_grade_the_composed_group_and_sample_video_on_its_own_clock() {
    let mut scene = description(nv12(), &[(90, PERIOD, 6 * PERIOD)]);
    let mut child = scene.compositions.remove("root").unwrap();
    let clip = &mut child.tracks[0].layers[0];
    let key = |t_us, value| Kf {
        t_us,
        value,
        in_: (1., 1.),
        out: (0., 0.),
        segment: Segment::Linear,
    };
    clip.effects.push(Effect {
        kind: Brightness,
        params: Box::new([Animated::Keyframed(
            vec![key(0., -50.), key((4 * PERIOD) as f64, 50.)],
            Default::default(),
        )]),
    });
    let top = [230, 170, 15, 128];
    child.tracks.push(track(Layer {
        id: "ink".into(),
        interval: 0..10 * PERIOD,
        effects: vec![],
        input: LayerInput::SolidColor {
            size: SIZE,
            color: Animated::Constant(Rgba8 {
                r: top[0],
                g: top[1],
                b: top[2],
                a: top[3],
            }),
        },
    }));
    let mut root = description(nv12(), &[])
        .compositions
        .remove("root")
        .unwrap();
    root.tracks.push(track(Layer {
        id: "group".into(),
        interval: 0..2 * PERIOD,
        effects: vec![effect(Highlights, -100.)],
        input: LayerInput::NestedComposition {
            composition: "nested".into(),
            transform: transform(),
            time: ContentTime {
                source_in: Exact::new(2 * PERIOD, 1).unwrap(),
                source_out: Exact::new(6 * PERIOD, 1).unwrap(),
                rate: Exact::new(2, 1).unwrap(),
            },
        },
    }));
    scene.compositions.insert("nested".into(), child);
    scene.compositions.insert("root".into(), root);
    let run = Run::new();
    let mut h = run.start(candidate(scene, OutputFormat::Rgba8));
    for (p, local, amount) in [
        (run.picture(), PERIOD, -25.),
        (run.seek(&mut h, 2, PERIOD), 3 * PERIOD, 25.),
    ] {
        let base = reference(expected(90, local + 17, nv12()), Brightness, amount);
        let over = working(top);
        let combined = std::array::from_fn(|i| over[i] + base[i] * (1. - over[3]));
        pixel(&p, 0, 1, reference(combined, Highlights, -100.));
    }
    run.stop();
}

#[test]
fn effects_hold_only_the_quoted_peak_and_no_extra_surfaces() {
    use weftcut_video::{EFFECT_BYTES, WORKING_BYTES};
    let mut scene = solid(120);
    let plain = candidate(solid(120), OutputFormat::Rgba8);
    let plain_gpu = surface_for(&plain);
    assert_eq!(plain_gpu.gpu.effect_bytes(), 0);
    let root = scene.compositions.get_mut("root").unwrap();
    let first = &mut root.tracks[0].layers[0];
    first.effects = vec![effect(Saturation, -10.); 3];
    let mut second = solid_track(40);
    second.layers[0].interval = PERIOD..2 * PERIOD;
    second.layers[0].id = "after".into();
    second.layers[0].effects = vec![effect(Contrast, 35.)];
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
    let mut s = surface_for(&stage);
    let gpu = &mut s.gpu;
    assert_eq!(
        stage.snapshot.resources().len(),
        plain.snapshot.resources().len()
    );
    assert_eq!(
        gpu.objects_created(),
        plain_gpu.gpu.objects_created() + 1,
        "one binding for all chains"
    );
    let peak = 3 * EFFECT_BYTES;
    assert_eq!(quote.scene_bytes, WORKING_BYTES + 2 * peak);
    for t in [0, PERIOD, 2 * PERIOD, 0] {
        let commands = gpu.commands();
        let before = gpu.objects_created();
        gpu.draw(commands, &stage.snapshot, t, |_| None).unwrap();
        assert_eq!(gpu.effect_bytes(), peak);
        assert_eq!(gpu.filter_bytes(), 0);
        assert_eq!(before, gpu.objects_created());
        s.graphics.check().unwrap();
    }
}

#[test]
fn effects_highlights_preserve_overbright_rgb_only_at_zero_or_below_the_alpha_cutoff() {
    let files = Stills::new();
    let mut scene = description(nv12(), &[]);
    files.add(
        &mut scene,
        "tile",
        RgbaImage::from_pixel(4, 4, Rgba([240, 170, 60, 255])),
    );
    let run = Run::new();
    for (opacity, amount) in [(0.4, 0.), (0.4, -60.), (0.00009, -60.), (0.0001, -60.)] {
        let mut layer = still("tile", 0., 1.);
        let LayerInput::StillImage { transform: t, .. } = &mut layer.input else {
            unreachable!()
        };
        t.opacity = Animated::Constant(opacity);
        layer.effects = vec![effect(Brightness, 100.), effect(Highlights, amount)];
        scene.compositions.get_mut("root").unwrap().tracks = vec![track(layer)];
        let _h = run.start(Stage {
            snapshot: Snapshot::new(&scene).unwrap(),
            output: OutputFormat::Working,
            ..layers(&[80])
        });
        let picture = run.picture();
        let [red, green, _, alpha] = picture.halves[..4] else {
            unreachable!()
        };
        assert!(alpha > 0);
        if amount == 0. || opacity < 0.0001 {
            assert!(red > green && green > alpha, "{opacity}, {amount}");
        } else {
            assert_eq!(
                red, green,
                "both channels should hit the straight RGB ceiling"
            );
            assert!(red < alpha, "negative highlights should darken the peak");
        }
    }
    run.stop();
}

#[test]
fn effects_use_quad_coverage_once_even_at_a_partially_covered_pixel() {
    let files = Stills::new();
    let mut scene = solid(20);
    let ground = working([20, 112, 173, 255]);
    let color = [224, 110, 23, 255];
    files.add(&mut scene, "tile", RgbaImage::from_pixel(2, 4, Rgba(color)));
    let mut layer = still("tile", 0.75, 1.);
    layer.effects.push(effect(Brightness, 100.));
    scene
        .compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .push(track(layer));
    let run = Run::new();
    let _h = run.start(candidate(scene, OutputFormat::Rgba8));
    let frame = run.picture();
    for (x, coverage) in [0.25, 1., 0.75, 0.].into_iter().enumerate() {
        let graded = reference(working(color).map(|c| c * coverage), Brightness, 100.);
        pixel(
            &frame,
            x,
            0,
            std::array::from_fn(|i| (graded[i] + ground[i] * (1. - coverage)).min(1.)),
        );
    }
    run.stop();
}

#[test]
fn ignored_effects_deliver_the_same_bytes_as_an_absent_list() {
    use serde_json::json;
    let mut project = project_fixture();
    let input = &mut project["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"];
    *input = json!({"kind":"Color","width":4,"height":4,
        "color":{"mode":"Static","value":{"r":178,"g":92,"b":35,"a":132}}});
    let run = Run::new();
    let render = |p: &serde_json::Value| {
        let scene = weftcut_project::describe(p, &Default::default(), |_| unreachable!()).unwrap();
        let _h = run.start(candidate(scene, OutputFormat::Rgba8));
        run.picture().bytes
    };
    let plain = render(&project);
    assert!(plain[0] > 0 && plain[0] < plain[3]);
    project["compositions"]["timeline"]["tracks"][0]["layers"][0]["effects"] = json!([
        {"kind":"brightness","enabled":false,"params":{"amount":{"mode":"Static","value":-100}}},
        {"kind":"sharpen","enabled":false},
        {"kind":"chromakey","enabled":false},
        {"kind":"unknown","enabled":true}
    ]);
    assert_eq!(render(&project), plain);
    run.stop();
}

#[test]
fn effects_clamp_the_group_input_after_compositing_overbright_channels() {
    let mut scene = solid(240);
    let mut child = scene.compositions.remove("root").unwrap();
    let mut top = supplied::raster(1, 0.);
    top.effects.push(effect(Brightness, 200.));
    child.tracks.push(track(top));
    let mut root = description(nv12(), &[])
        .compositions
        .remove("root")
        .unwrap();
    root.tracks.push(track(Layer {
        id: "group".into(),
        interval: 0..PERIOD,
        effects: vec![effect(Brightness, -50.)],
        input: LayerInput::NestedComposition {
            composition: "child".into(),
            transform: transform(),
            time: ContentTime {
                source_in: Exact::ZERO,
                source_out: Exact::new(PERIOD, 1).unwrap(),
                rate: Exact::ONE,
            },
        },
    }));
    scene.compositions.insert("root".into(), root);
    scene.compositions.insert("child".into(), child);
    let run = Run::new();
    lock(&run.rasters).insert(1.into(), Arc::new([255, 0, 0, 128].repeat(4)));
    let _h = run.start(candidate(scene, OutputFormat::Rgba8));
    let p = run.picture();
    let [_, g, b, _] = working([240, 112, 173, 255]);
    let behind = 1. - 128. / 255.;
    pixel(&p, 0, 0, [0.5, g * behind * 0.5, b * behind * 0.5, 1.]);
    run.stop();
}

mod blur;
mod neighbourhood;
