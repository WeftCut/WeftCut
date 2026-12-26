use super::*;

type Pixel = [f64; 4];

// Pixi's BlurFilterPass defaults, in texel-centre coordinates.
pub(super) fn convolve(image: &mut Vec<Pixel>, width: usize, strength: [f64; 2]) {
    let mut output = image.clone();
    let axes = [(width, 1), (image.len() / width, width)];
    for ((length, stride), strength) in axes.into_iter().zip(strength) {
        let mut spacing = strength / (1. + 0.25 + 0.0625 + 0.015625_f64).sqrt();
        for _ in 0..4 {
            for (i, out) in output.iter_mut().enumerate() {
                let at = i / stride % length;
                let get = |j: usize| image[i - at * stride + j * stride];
                *out = [0.; 4];
                for (tap, weight) in
                    (-2..=2).zip([0.153388, 0.221461, 0.250301, 0.221461, 0.153388])
                {
                    let pos = (at as f64 + f64::from(tap) * spacing).clamp(0., (length - 1) as f64);
                    let sample = mix(
                        get(pos.floor() as usize),
                        get(pos.ceil() as usize),
                        pos.fract(),
                    );
                    for (c, v) in out.iter_mut().zip(sample) {
                        *c += v * weight;
                    }
                }
            }
            std::mem::swap(image, &mut output);
            spacing *= 0.5;
        }
    }
}

fn filtered(
    canvas: (u32, u32),
    bounds: [i32; 4],
    chain: &[(EffectKind, f64)],
    sample: impl Fn(i32, i32) -> Pixel,
) -> Vec<Pixel> {
    let pad = chain
        .iter()
        .filter(|e| e.0 == Blur)
        .map(|e| e.1.abs() * 2.)
        .sum::<f64>() as i32;
    let [x, y, r, b] = bounds;
    let (w, h) = (canvas.0 as i32, canvas.1 as i32);
    let xs = x.max(0) - pad..r.min(w) + pad;
    let ys = y.max(0) - pad..b.min(h) + pad;
    let mut image = Vec::new();
    for j in ys.clone() {
        for i in xs.clone() {
            image.push(if (x..r).contains(&i) && (y..b).contains(&j) {
                sample(i - x, j - y).map(|v| v.clamp(0., 1.))
            } else {
                [0.; 4]
            });
        }
    }
    for &(kind, value) in chain {
        if kind == Blur {
            convolve(&mut image, xs.len(), [value; 2]);
        } else {
            for pixel in &mut image {
                *pixel = reference(*pixel, kind, value);
            }
        }
    }
    let mut result = vec![[0.; 4]; (w * h) as usize];
    for j in ys.clone().filter(|j| (0..h).contains(j)) {
        for i in xs.clone().filter(|i| (0..w).contains(i)) {
            result[(j * w + i) as usize] =
                image[(j - ys.start) as usize * xs.len() + (i - xs.start) as usize];
        }
    }
    result
}

pub(super) fn matches_image(frame: &Captured, want: &[Pixel]) {
    assert_eq!(frame.bytes.len(), 4 * want.len());
    for (i, (got, pixel)) in frame.bytes.as_chunks::<4>().0.iter().zip(want).enumerate() {
        for (&byte, &value) in got.iter().zip(pixel) {
            assert!(
                // Half-float intermediates and linear sampling can put a value
                // on the other side of an eight-bit rounding boundary.
                (f64::from(byte) - 255. * value.clamp(0., 1.)).abs() <= 1.,
                "pixel {i}: {got:?} vs {pixel:?}"
            );
        }
    }
}

fn apply(layer: &mut Layer, chain: &[(EffectKind, f64)]) {
    layer.effects = chain.iter().map(|&(k, v)| effect(k, v)).collect();
}

#[test]
fn blur_preserves_constant_opaque_and_translucent_regions_exactly() {
    let files = Stills::new();
    let run = Run::new();
    let mut scene = solid(80);
    let colours = [[232, 176, 149, 255], [245, 132, 72, 150]];
    files.add(
        &mut scene,
        "plate",
        RgbaImage::from_fn(512, 256, |x, _| Rgba(colours[(x / 256) as usize])),
    );
    let root = scene.compositions.get_mut("root").unwrap();
    root.size = (512, 256);
    root.tracks = vec![track(still("plate", 0., 1.))];
    let render = |scene: &SceneDescription| {
        let _h = run.start(Stage {
            snapshot: Snapshot::new(scene).unwrap(),
            ..layers(&[80])
        });
        run.picture().bytes
    };
    let plain = render(&scene);
    for strength in [0., 0.375, 2., 8., -24.] {
        let layer = &mut scene.compositions.get_mut("root").unwrap().tracks[0].layers[0];
        layer.effects = vec![effect(Blur, strength)];
        let blurred = render(&scene);
        // Sum the largest bilinear reach of each pass on one axis.
        let inset = [8., 4., 2., 1.]
            .into_iter()
            .map(|k| (2. * strength.abs() * k / 85_f64.sqrt()).ceil() as usize)
            .sum::<usize>();
        for (i, colour) in colours.into_iter().enumerate() {
            for y in inset..256 - inset {
                for x in inset..256 - inset {
                    let at = (512 * y + 256 * i + x) * 4;
                    assert_eq!(plain[at + 3], colour[3]);
                    assert_eq!(
                        &blurred[at..at + 4],
                        &plain[at..at + 4],
                        "strength {strength} at ({x}, {y})"
                    );
                }
            }
        }
    }
    run.stop();
}

#[test]
fn blur_rounds_the_capture_and_return_to_the_nearest_working_value() {
    let run = Run::new();
    let mut scene = solid(255);
    // The half-float step above 0.5 is 2^-11. Straddle its midpoint.
    for (fraction, bits) in [(0.25, 0x3800), (0.75, 0x3801)] {
        let amount = 100. * (0.5 + fraction / 2048. - 1.);
        for chain in [
            [(Brightness, amount), (Blur, 0.)],
            [(Blur, 0.), (Brightness, amount)],
        ] {
            apply(
                &mut scene.compositions.get_mut("root").unwrap().tracks[0].layers[0],
                &chain,
            );
            let _h = run.start(Stage {
                snapshot: Snapshot::new(&scene).unwrap(),
                output: OutputFormat::Working,
                ..layers(&[80])
            });
            for pixel in run.picture().halves.as_chunks::<4>().0 {
                assert_eq!(pixel[0], bits, "{chain:?}");
            }
        }
    }
    run.stop();
}

#[test]
fn blur_preserves_the_smallest_half_step() {
    let run = Run::new();
    lock(&run.rasters).insert(1.into(), Arc::new(vec![255; 16]));
    let mut tile = supplied::raster(1, 0.);
    let LayerInput::Picture { transform, .. } = &mut tile.input else {
        unreachable!()
    };
    transform.opacity = Animated::Constant(0.625 * 2_f64.powi(-24));
    tile.effects.push(effect(Blur, 0.));
    let _h = run.start(Stage {
        output: OutputFormat::Working,
        ..supplied::supplied(vec![tile], 1)
    });
    assert_eq!(&run.picture().halves[..4], &[1; 4]);
    run.stop();
}

#[test]
fn blur_skips_empty_areas_and_preserves_the_parent() {
    let mut scene = description(nv12(), &[(90, 0, 2 * PERIOD), (95, 0, 2 * PERIOD)]);
    let root = scene.compositions.get_mut("root").unwrap();
    // With two pixels of padding per side the fitted width is zero on
    // the first clip, and the second has a negative fitted height.
    for (track, (x, y)) in root.tracks.iter_mut().zip([(-8., 0.), (0., 9.)]) {
        let clip = &mut track.layers[0];
        let LayerInput::VideoClip { transform, .. } = &mut clip.input else {
            unreachable!()
        };
        transform.position = Position::Axes {
            x: Animated::Constant(x),
            y: Animated::Constant(y),
        };
        clip.effects.push(effect(Blur, 1.));
    }
    let mut plate = solid_track(80);
    plate.layers[0].id = "plate".into();
    root.tracks.insert(0, plate);
    let mut tile = solid_track(160);
    tile.layers[0].id = "tile".into();
    tile.layers[0].effects.push(effect(Brightness, -100.));
    let LayerInput::SolidColor { size, .. } = &mut tile.layers[0].input else {
        unreachable!()
    };
    *size = (1, 1);
    root.tracks.push(tile);

    let stage = candidate(scene, OutputFormat::Rgba8);
    let mut surface = surface_for(&stage);
    let commands = surface.gpu.commands();
    surface
        .gpu
        .draw(commands, &stage.snapshot, 0, |_| {
            panic!("empty area requested a source")
        })
        .unwrap();
    surface.graphics.check().unwrap();

    let run = Run::new();
    let mut h = run.start(stage);
    let mut expected = [80, 112, 173, 255].repeat(16);
    expected[..4].copy_from_slice(&[0, 0, 0, 255]);
    assert_eq!(run.picture().bytes, expected);
    assert_eq!(run.seek(&mut h, 2, PERIOD).bytes, [0; 64]);
    run.stop();
}

#[test]
fn blur_matches_pixi_at_zero_fractional_negative_and_large_strengths() {
    let files = Stills::new();
    let run = Run::new();
    let mut scene = solid(80);
    let canvas = (160, 96);
    let colour = |x, y| match (x, y) {
        (0..=23, _) => [255, 15, 75, 255],
        (_, 0..=19) => [15, 190, 37, 150],
        (24..=46, _) => [100, 240, 200, 0],
        _ => [35, 90, 220, 255],
    };
    files.add(
        &mut scene,
        "bands",
        RgbaImage::from_fn(canvas.0, canvas.1, |x, y| Rgba(colour(x, y))),
    );
    let root = scene.compositions.get_mut("root").unwrap();
    root.size = canvas;
    root.tracks = vec![track(still("bands", 0., 1.))];
    for strength in [0., 0.37, 0.75, 1., -2.875, 8., 24., 50., 100., 123.5] {
        let chain = [(Blur, strength)];
        apply(
            &mut scene.compositions.get_mut("root").unwrap().tracks[0].layers[0],
            &chain,
        );
        let _h = run.start(Stage {
            snapshot: Snapshot::new(&scene).unwrap(),
            ..layers(&[80])
        });
        let want = filtered(
            canvas,
            [0, 0, canvas.0 as i32, canvas.1 as i32],
            &chain,
            |x, y| working(colour(x as u32, y as u32)),
        );
        matches_image(&run.picture(), &want);
    }
    run.stop();
}

#[test]
fn blur_chain_on_supplied_pixels_keeps_clamps_and_order() {
    let run = Run::new();
    let pixels = [
        [250, 20, 10, 255],
        [14, 105, 90, 155],
        [30, 50, 240, 255],
        [240, 155, 40, 0],
    ];
    lock(&run.rasters).insert(1.into(), Arc::new(pixels.concat()));
    let mut pictures = vec![];
    for chain in [
        [(Brightness, 120.), (Blur, 0.875), (Contrast, -70.)],
        [(Contrast, -70.), (Blur, 0.875), (Brightness, 120.)],
        [(Blur, 0.375), (Brightness, 170.), (Blur, 0.375)],
        [(Blur, 0.25), (Blur, 0.625), (Brightness, 90.)],
    ] {
        let mut layer = supplied::raster(1, 1.);
        apply(&mut layer, &chain);
        let _h = run.start(supplied::supplied(vec![layer], 1));
        let frame = run.picture();
        let want = filtered(SIZE, [1, 0, 3, 2], &chain, |x, y| {
            resident(pixels[(2 * y + x) as usize])
        });
        matches_image(&frame, &want);
        pictures.push(frame.bytes);
    }
    assert_ne!(pictures[0], pictures[1]);
    run.stop();
}

#[test]
fn blur_uses_offscreen_samples_clamps_to_padded_bounds_and_stops_at_the_margin() {
    let files = Stills::new();
    let mut scene = solid(90);
    let canvas = (20, 12);
    let ground = working([90, 112, 173, 255]);
    let colour = |x| {
        if x < 6 {
            [255, 10, 0, 255]
        } else {
            [10, 0, 255, 255]
        }
    };
    files.add(
        &mut scene,
        "band",
        RgbaImage::from_fn(12, 8, |x, _| Rgba(colour(x))),
    );
    let root = scene.compositions.get_mut("root").unwrap();
    root.size = canvas;
    let LayerInput::SolidColor { size, .. } = &mut root.tracks[0].layers[0].input else {
        unreachable!()
    };
    *size = canvas;
    root.tracks[0].layers[0].effects = vec![effect(Contrast, -20.)];
    let ground = reference(ground, Contrast, -20.);
    let mut band = still("band", -6., 1.);
    let chain = [(Blur, 2.25)];
    apply(&mut band, &chain);
    root.tracks.push(track(band));
    let run = Run::new();
    let _h = run.start(candidate(scene, OutputFormat::Rgba8));
    let mut want = filtered(canvas, [-6, 0, 6, 8], &chain, |x, _| {
        working(colour(x as u32))
    });
    assert!(want[0][0] > want[5][0]);
    assert!(want[9][3] > 0. && want[9][3] < 1.);
    assert_eq!(want[10], [0.; 4]);
    for p in &mut want {
        *p = std::array::from_fn(|i| p[i] + ground[i] * (1. - p[3]));
    }
    matches_image(&run.picture(), &want);
    run.stop();
}

#[test]
fn blur_sees_faded_video_before_crop_and_transition() {
    let mut scene = description(nv12(), &[(120, 0, 2 * PERIOD)]);
    let root = scene.compositions.get_mut("root").unwrap();
    let clip = &mut root.tracks[0].layers[0];
    let LayerInput::VideoClip { transform: t, .. } = &mut clip.input else {
        unreachable!()
    };
    t.opacity = Animated::Constant(0.75);
    t.fade_us = [(2 * PERIOD) as f64, 0.];
    t.crop = [0.375, 0., 0.75, 1.];
    let chain = [(Brightness, 300.), (Blur, 0.9), (Contrast, -40.)];
    apply(clip, &chain);
    let mut next = solid_track(30);
    next.layers[0].id = "next".into();
    next.layers[0].interval.end = 2 * PERIOD;
    next.layers[0].effects.push(effect(Blur, 0.4));
    root.tracks.push(next);
    root.transitions.push(Transition {
        from_layer: "layer-0".into(),
        to_layer: "next".into(),
        duration_us: 2 * PERIOD,
        kind: TransitionKind::Crossfade,
    });
    let run = Run::new();
    let mut h = run.start(candidate(scene, OutputFormat::Rgba8));
    matches_image(&run.picture(), &[[0.; 4]; 16]);
    let faded = expected(120, PERIOD + 17, nv12()).map(|v| v * 0.75 * 0.5);
    let mut want = filtered(SIZE, [0, 0, 4, 4], &chain, |_, _| faded);
    for (i, p) in want.iter_mut().enumerate() {
        let kept = [0., 0.5, 1., 0.][i % 4];
        *p = mix(p.map(|v| v * kept), working([30, 112, 173, 255]), 0.5);
    }
    matches_image(&run.seek(&mut h, 2, PERIOD), &want);
    run.stop();
}

#[test]
fn blur_of_group_uses_its_composite_and_the_childs_retimed_strength() {
    let mut scene = description(nv12(), &[]);
    let mut child = solid(180).compositions.remove("root").unwrap();
    let plate = &mut child.tracks[0].layers[0];
    plate.interval = 0..10 * PERIOD;
    let mut tile = supplied::raster(1, 1.);
    tile.interval.start = PERIOD;
    let key = |t_us, value| Kf {
        t_us,
        value,
        segment: Segment::Linear,
        in_: (1., 1.),
        out: (0., 0.),
    };
    tile.effects = vec![Effect {
        kind: Blur,
        params: Box::new([Animated::Keyframed(
            vec![key(0., 0.), key((4 * PERIOD) as f64, 1.5)],
            Default::default(),
        )]),
    }];
    child.tracks.push(track(tile));
    scene.compositions.insert("child".into(), child);
    scene
        .compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .push(track(Layer {
            id: "group".into(),
            interval: 0..2 * PERIOD,
            effects: vec![effect(Blur, 0.75)],
            input: LayerInput::NestedComposition {
                composition: "child".into(),
                transform: transform(),
                time: ContentTime {
                    source_in: Exact::new(2 * PERIOD, 1).unwrap(),
                    source_out: Exact::new(6 * PERIOD, 1).unwrap(),
                    rate: Exact::new(2, 1).unwrap(),
                },
            },
        }));
    let top = [5, 190, 35, 220];
    let run = Run::new();
    lock(&run.rasters).insert(1.into(), Arc::new(top.repeat(4)));
    let mut h = run.start(candidate(scene, OutputFormat::Rgba8));
    for (frame, strength) in [(run.picture(), 0.375), (run.seek(&mut h, 2, PERIOD), 1.125)] {
        let ink = filtered(SIZE, [1, 0, 3, 2], &[(Blur, strength)], |_, _| {
            resident(top)
        });
        let want = filtered(SIZE, [0, 0, 4, 4], &[(Blur, 0.75)], |x, y| {
            let a = ink[(4 * y + x) as usize];
            let b = working([180, 112, 173, 255]);
            std::array::from_fn(|c| a[c] + b[c] * (1. - a[3]))
        });
        matches_image(&frame, &want);
    }
    run.stop();
}

#[test]
fn blur_strength_is_in_composition_pixels_at_every_divisor() {
    let mut scene = solid(180);
    let root = scene.compositions.get_mut("root").unwrap();
    root.size = (32, 24);
    let tile = &mut root.tracks[0].layers[0];
    let LayerInput::SolidColor { size, .. } = &mut tile.input else {
        unreachable!()
    };
    *size = (20, 12);
    tile.effects = vec![effect(Blur, 4.)];
    let run = Run::new();
    for divisor in [1u16, 2, 4] {
        let _h = run.start(Stage {
            snapshot: Snapshot::scaled(&scene, divisor.try_into().unwrap()).unwrap(),
            ..layers(&[80])
        });
        let d = i32::from(divisor);
        let want = filtered(
            ((32 / d) as u32, (24 / d) as u32),
            [0, 0, 20 / d, 12 / d],
            &[(Blur, 4. / f64::from(d))],
            |_, _| working([180, 112, 173, 255]),
        );
        matches_image(&run.picture(), &want);
    }
    run.stop();
}

#[test]
fn blur_pair_is_charged_before_admission_and_reused_across_draws() {
    use weftcut_video::{EFFECT_BYTES, WORKING_BYTES};
    let mut scene = solid(120);
    let root = scene.compositions.get_mut("root").unwrap();
    root.tracks[0].layers[0].effects = vec![effect(Blur, 1.5)];
    let mut second = solid_track(35);
    second.layers[0].interval = PERIOD..3 * PERIOD;
    second.layers[0].id = "late".into();
    second.layers[0].effects = vec![effect(Blur, 0.), effect(Blur, 1.)];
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
    let pair = stage.snapshot.filter_targets().unwrap();
    let scratch = pair
        .into_iter()
        .map(|i| {
            let (w, h) = stage.snapshot.resources()[i].size();
            u64::from(w) * u64::from(h) * WORKING_BYTES
        })
        .sum::<u64>();
    assert_eq!(
        quote.scene_bytes,
        WORKING_BYTES + scratch + 4 * EFFECT_BYTES
    );
    let required = quote.candidate_peak_bytes + quote.readback_bytes + quote.output_bytes;
    let mut admission = MemoryGovernor::new(required - scratch, 0).unwrap();
    let mut slot = Cell::default();
    let bell = Arc::new(Bell::new().unwrap());
    admission
        .plan(&quote, slot.issue(AdmissionId::new(1).unwrap(), bell))
        .unwrap();
    assert!(matches!(
        slot.take(),
        Poll::Ready(Err(EndReason::AdmissionDenied(Denial::Bytes)))
    ));

    let plain = surface_for(&candidate(solid(120), OutputFormat::Rgba8));
    assert_eq!(plain.gpu.filter_bytes(), 0);
    let mut surface = surface_for(&stage);
    let gpu = &mut surface.gpu;
    // Each working target owns one view and one source binding.
    assert_eq!(
        gpu.objects_created(),
        plain.gpu.objects_created() + 1 + 2 * pair.len() as u64
    );
    for time in [0, PERIOD, 3 * PERIOD, PERIOD, 0] {
        let commands = gpu.commands();
        let before = gpu.objects_created();
        gpu.draw(commands, &stage.snapshot, time, |_| None).unwrap();
        assert_eq!(before, gpu.objects_created());
        assert_eq!(gpu.effect_bytes(), 2 * EFFECT_BYTES);
        assert_eq!(gpu.filter_bytes(), scratch);
        surface.graphics.check().unwrap();
    }
}
