use super::*;
use std::{collections::BTreeMap, num::NonZeroU16};
use weftcut_video::RGBA8_BYTES;

pub(in crate::tests::render) fn raster(key: u64, x: f64) -> Layer {
    let mut t = transform();
    t.position = Position::Axes {
        x: Animated::Constant(x),
        y: Animated::Constant(0.),
    };
    Layer {
        effects: vec![],
        id: format!("tile-{x}"),
        interval: 0..10 * PERIOD,
        input: LayerInput::Picture {
            picture: PictureSource {
                sequence: None,
                key,
                extent: (2, 2),
                frame: None,
            },
            transform: t,
            motion: Default::default(),
            snap_at_rest: false,
        },
    }
}

pub(in crate::tests::render) fn supplied(layers: Vec<Layer>, divisor: u16) -> Stage {
    let mut scene = description(nv12(), &[]);
    scene.compositions.get_mut("root").unwrap().tracks = vec![Track { layers }];
    Stage {
        snapshot: Snapshot::scaled(&scene, NonZeroU16::new(divisor).unwrap()).unwrap(),
        ..super::layers(&[80])
    }
}

pub(super) fn premultiplied([r, g, b, a]: [u8; 4]) -> [u8; 4] {
    let [r, g, b] = [r, g, b].map(|v| ((u16::from(v) * u16::from(a) + 127) / 255) as u8);
    [r, g, b, a]
}

// Feed already premultiplied bytes through the external texture input so the
// reference uses the same sampler precision but bypasses picture conversion.
fn filtered_reference(transform: &Transform, pixels: &[u8]) -> Vec<u8> {
    let mut scene = description(
        FrameDesc {
            size: (2, 2),
            ..nv12()
        },
        &[(1, 0, PERIOD)],
    );
    let MediaSource::Video(source) = scene.media.get_mut("1").unwrap() else {
        unreachable!()
    };
    source.extent = (2, 2);
    let LayerInput::VideoClip { transform: t, .. } =
        &mut scene.compositions.get_mut("root").unwrap().tracks[0].layers[0].input
    else {
        unreachable!()
    };
    *t = transform.clone();
    let stage = candidate(scene, OutputFormat::Rgba8);
    let mut surface = surface_for(&stage);
    let gpu = &mut surface.gpu;
    let input = gpu.input(2, 2).unwrap();
    gpu.queue().write_texture(
        input.texture().as_image_copy(),
        pixels,
        wgpu::TexelCopyBufferLayout {
            bytes_per_row: Some(8),
            ..Default::default()
        },
        input.texture().size(),
    );
    gpu.draw(gpu.commands(), &stage.snapshot, 0, |_| Some(&input))
        .unwrap();
    Picture::new(
        Target::new(Some(&surface)),
        stage.snapshot.grid().frame(0).unwrap(),
        &[],
    )
    .read_rgba()
    .unwrap()
}

#[test]
fn supplied_matches_premultiplied_bytes_under_filtering_and_at_texel_centres() {
    let run = Run::new();
    for (key, alpha) in [(1, 255), (2, 128)] {
        let raw = vec![
            255,
            0,
            30,
            alpha,
            0,
            255,
            10,
            alpha,
            100,
            50,
            255,
            alpha,
            5,
            90,
            7,
            if alpha == 255 { 255 } else { 0 },
        ];
        let packed: Vec<_> = raw
            .as_chunks::<4>()
            .0
            .iter()
            .copied()
            .flat_map(premultiplied)
            .collect();
        let mut p = raster(key, 1.);
        let LayerInput::Picture { transform: t, .. } = &mut p.input else {
            panic!()
        };
        t.position = Position::Axes {
            x: Animated::Constant(1.25),
            y: Animated::Constant(0.5),
        };
        t.rotation_degrees = Animated::Constant(19.);
        t.scale = [Animated::Constant(1.25), Animated::Constant(0.75)];
        t.opacity = Animated::Constant(0.7);
        let reference = filtered_reference(t, &packed);
        assert!(reference.iter().any(|&v| v != 0));
        lock(&run.rasters).insert(key.into(), Arc::new(raw.clone()));
        let _fractional = run.start(supplied(vec![p], 1));
        assert_eq!(run.picture().bytes, reference);
        let exact = supplied(vec![raster(key, 1.)], 1);
        let _exact = run.start(exact);
        let mut expected = vec![0; 64];
        for (i, rgba) in packed.as_chunks::<4>().0.iter().enumerate() {
            let at = ((i / 2) * 4 + i % 2 + 1) * 4;
            expected[at..at + 4].copy_from_slice(rgba);
        }
        assert_eq!(run.picture().bytes, expected);
    }
    run.stop();
}

#[test]
fn supplied_key_owns_one_charge_and_one_texture_until_dropped() {
    let red = [255, 0, 0, 255];
    let blue = [0, 0, 255, 255];
    let mut pixels: BTreeMap<_, _> = [
        (1.into(), Arc::new(red.repeat(4))),
        (2.into(), Arc::new(blue.repeat(4))),
    ]
    .into();
    let quote = |mut stage: Stage| {
        plan::quote(
            &mut stage,
            None,
            &Factory(false),
            PlanId::new(1).unwrap(),
            0,
        )
        .unwrap()
        .scene_bytes
    };
    let one = 4 * 2 * RGBA8_BYTES;
    let pair = || vec![raster(1, 0.), raster(1, 2.)];
    assert_eq!(quote(supplied(pair(), 2)), one);
    assert_eq!(
        quote(supplied(vec![raster(1, 0.), raster(2, 2.)], 1)),
        3 * 4 * RGBA8_BYTES
    );
    let first = supplied(pair(), 1);
    assert_eq!(first.snapshot.pictures().len(), 1);
    let run = Run::new();
    *lock(&run.rasters) = pixels.clone();
    let _h = run.start(first);
    Arc::make_mut(pixels.get_mut(&1.into()).unwrap()).fill(0);
    let first = run.picture();
    assert_eq!(&first.bytes[..16], red.repeat(4));
    // A second request would find no rows in the host.
    let _h = run.start(supplied(pair(), 1));
    assert_eq!(run.end().counters.decoder.stills_reused, 0);
    assert_eq!(run.picture().bytes, first.bytes);
    let other = supplied(vec![raster(2, 2.)], 1);
    assert_eq!(other.snapshot.demand().scene_bytes, one);
    let _h = run.start(other);
    assert_eq!(run.end().counters.decoder.stills_reused, 1);
    assert_eq!(&run.picture().bytes[8..16], blue.repeat(2));
    lock(&run.rasters).insert(1.into(), pixels[&1.into()].clone());
    let _h = run.start(supplied(pair(), 1));
    assert_eq!(run.end().counters.decoder.stills_reused, 0);
    assert_eq!(run.picture().bytes, [0; 64]);
    // The same key at another extent is another texture, never the old one resampled.
    let mut small = raster(1, 0.);
    let LayerInput::Picture { picture, .. } = &mut small.input else {
        panic!()
    };
    picture.extent = (1, 1);
    lock(&run.rasters).insert(1.into(), Arc::new(vec![0, 255, 0, 255]));
    let _h = run.start(supplied(vec![small], 1));
    assert_eq!(&run.picture().bytes[..8], [0, 255, 0, 255, 0, 0, 0, 0]);
    run.stop();
}

#[test]
fn linear_filtering_never_picks_up_rgb_from_transparent_texels() {
    let run = Run::new();
    let row = [0, 255, 0, 255, 255, 0, 255, 0];
    lock(&run.rasters).insert(1.into(), Arc::new(row.repeat(2)));
    let _stage = run.start(supplied(vec![raster(1, 0.5)], 1));
    let frame = run.picture();
    let [r, g, b, a] = frame.bytes[4..8] else {
        panic!()
    };
    assert!((1..255).contains(&a));
    assert_eq!([r, g, b], [0, a, 0]);
    run.stop();
}

#[test]
fn picture_snap_preserves_texels_at_a_fractional_pivot() {
    let pixels = [(
        1.into(),
        Arc::new(vec![
            255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
        ]),
    )]
    .into();
    let run = Run::new();
    *lock(&run.rasters) = pixels;
    let _integer = run.start(supplied(vec![raster(1, 1.)], 1));
    let expected = run.picture().bytes;
    for snap in [false, true] {
        let mut tile = raster(1, 1.875);
        let LayerInput::Picture {
            transform,
            snap_at_rest,
            ..
        } = &mut tile.input
        else {
            panic!()
        };
        transform.anchor[0] = Animated::Constant(0.3125);
        *snap_at_rest = snap;
        let _stage = run.start(supplied(vec![tile], 1));
        assert_eq!(run.picture().bytes == expected, snap);
    }
    run.stop();
}

#[test]
fn picture_eviction_and_handover_wait_for_the_last_use() {
    let stage = supplied(vec![raster(1, 0.)], 1);
    let mut surface = surface_for(&stage);
    let gpu = &mut surface.gpu;
    let plan = &stage.snapshot.pictures()[&1];
    let finished = |gpu: &weftcut_video::compositor::Compositor| {
        let (tx, rx) = mpsc::channel();
        gpu.queue().on_submitted_work_done(move || {
            let _ = tx.send(());
        });
        rx
    };
    gpu.upload_picture(1.into(), plan, &[255; 16], LIMIT)
        .unwrap();
    assert_eq!(gpu.picture_uploads(), &[4 * RGBA8_BYTES]);
    let uploaded = finished(gpu);
    gpu.retain_pictures(|_| true, LIMIT).unwrap();
    assert_eq!(gpu.picture_uploads(), &[4 * RGBA8_BYTES]);
    gpu.retain_pictures(|_| false, LIMIT).unwrap();
    uploaded.try_recv().unwrap();
    assert!(gpu.picture_uploads().is_empty());
    assert!(gpu.stills().pictures().is_empty());

    gpu.upload_picture(1.into(), plan, &[255; 16], LIMIT)
        .unwrap();
    let uploaded = finished(gpu);
    let previous = gpu.take_stills(LIMIT).unwrap();
    uploaded.try_recv().unwrap();
    assert!(gpu.picture_uploads().is_empty());
    let mut next = surface
        .graphics
        .configure_scene(&stage, Clock::manual().0, previous, || false, |_| {})
        .unwrap()
        .unwrap();
    let gpu = &mut next.gpu;
    gpu.draw(gpu.commands(), &stage.snapshot, 0, |_| None)
        .unwrap();
    let drawn = finished(gpu);
    gpu.retain_pictures(|_| false, LIMIT).unwrap();
    drawn.try_recv().unwrap();

    let blank = candidate(solid(80), OutputFormat::Rgba8);
    let mut empty = surface_for(&blank);
    let gpu = &mut empty.gpu;
    gpu.draw(gpu.commands(), &blank.snapshot, 0, |_| None)
        .unwrap();
    let canvas = finished(gpu);
    gpu.take_stills(LIMIT).unwrap();
    assert!(matches!(canvas.try_recv(), Err(mpsc::TryRecvError::Empty)));
}

#[test]
fn supplied_handover_rebinds_resident_textures_and_rejects_a_changed_extent() {
    let first = supplied(vec![raster(1, 0.), raster(2, 2.)], 1);
    let mut surface = surface_for(&first);
    let gpu = &mut surface.gpu;
    assert!(gpu
        .draw(gpu.commands(), &first.snapshot, 0, |_| None)
        .is_err());
    for key in [1, 2] {
        gpu.upload_picture(
            key.into(),
            &first.snapshot.pictures()[&key],
            &[255; 16],
            LIMIT,
        )
        .unwrap();
    }
    let texture = gpu.stills().pictures()[&1.into()].texture().clone();
    assert_eq!(texture.format(), wgpu::TextureFormat::Rgba8Unorm);
    let mut small = raster(2, 2.);
    let LayerInput::Picture { picture, .. } = &mut small.input else {
        unreachable!()
    };
    picture.extent = (1, 1);
    let mut adjusted = raster(1, 0.);
    adjusted.effects.push(Effect {
        kind: EffectKind::Brightness,
        params: Box::new([Animated::Constant(-50.)]),
    });
    let mut stage = supplied(vec![adjusted, small], 1);
    stage.output = OutputFormat::Working;
    let mut next = surface
        .graphics
        .configure_scene(
            &stage,
            Clock::manual().0,
            gpu.take_stills(LIMIT).unwrap(),
            || false,
            |_| {},
        )
        .unwrap()
        .unwrap();
    assert_eq!(next.gpu.stills().pictures().len(), 1);
    assert_eq!(*next.gpu.stills().pictures()[&1.into()].texture(), texture);
    next.gpu
        .upload_picture(2.into(), &stage.snapshot.pictures()[&2], &[0; 4], LIMIT)
        .unwrap();
    next.gpu
        .draw(next.gpu.commands(), &stage.snapshot, 0, |_| None)
        .unwrap();
    next.graphics.check().unwrap();
    let frame = Picture::new(
        Target::new(Some(&next)),
        stage.snapshot.grid().frame(0).unwrap(),
        &[],
    );
    assert_eq!(
        &frame.read_working().unwrap()[..4],
        &[0x3800, 0x3800, 0x3800, 0x3c00]
    );
}

#[test]
fn sequence_and_single_rasters_match_through_transform_effect_and_transition_capture() {
    let stage = |seq: bool, styled: bool| {
        let mut s = description(nv12(), &[]);
        let root = s.compositions.get_mut("root").unwrap();
        let mut layer = raster(if seq { 50 } else { 20 }, 1.);
        let LayerInput::Picture {
            picture, transform, ..
        } = &mut layer.input
        else {
            panic!()
        };
        if seq {
            picture.sequence = Some(PictureSequence {
                frames: 3,
                grid: (10, 1),
                start_us: Exact::ZERO,
                rate: Exact::ONE,
                divisor: 1.try_into().unwrap(),
            });
        }
        if styled {
            transform.opacity = Animated::Constant(0.75);
            transform.rotation_degrees = Animated::Constant(17.);
            transform.scale = [Animated::Constant(1.25), Animated::Constant(1.75)];
            transform.anchor[0] = Animated::Constant(0.25);
            layer.effects.push(Effect {
                kind: EffectKind::Contrast,
                params: Box::new([Animated::Constant(20.)]),
            });
            let back = raster(7, 0.);
            root.transitions.push(Transition {
                from_layer: back.id.clone(),
                to_layer: layer.id.clone(),
                duration_us: 3 * PERIOD,
                kind: TransitionKind::Crossfade,
            });
            root.tracks.push(track(back));
        }
        root.tracks.push(track(layer));
        candidate(s, OutputFormat::Rgba8)
    };
    for styled in [false, true] {
        let raw = Arc::new(vec![
            200, 30, 0, 255, 80, 10, 40, 150, 35, 95, 255, 0, 12, 54, 162, 221,
        ]);
        let render = |sequence: bool| {
            let run = Run::new();
            let mut rows = lock(&run.rasters);
            rows.insert(7.into(), Arc::new([0, 128, 0, 255].repeat(4)));
            if sequence {
                for (frame, pixels) in [
                    Arc::new([255, 0, 0, 255].repeat(4)),
                    raw.clone(),
                    Arc::new([0, 0, 255, 255].repeat(4)),
                ]
                .into_iter()
                .enumerate()
                {
                    rows.insert(
                        weftcut_video::PictureId {
                            key: 50,
                            frame: frame as u32,
                            divisor: 1,
                        },
                        pixels,
                    );
                }
            } else {
                rows.insert(20.into(), raw.clone());
            }
            drop(rows);
            let mut h = run.start(stage(sequence, styled));
            let first = run.picture();
            assert_eq!(first.summary.session, h.id);
            let middle = run.seek(&mut h, 2, PERIOD).bytes;
            if sequence {
                assert_ne!(first.bytes, middle);
                assert_ne!(run.seek(&mut h, 3, 2 * PERIOD).bytes, middle);
            }
            run.stop();
            middle
        };
        let reference = render(false);
        assert!(reference.iter().any(|&v| v != 0));
        assert_eq!(render(true), reference);
    }
}

#[test]
fn sequence_handover_keeps_matching_nonzero_frames_and_drops_other_keys_and_scales() {
    use weftcut_video::PictureId;
    let mut layer = raster(9, 0.);
    let LayerInput::Picture { picture, .. } = &mut layer.input else {
        panic!()
    };
    picture.extent = (1, 1);
    picture.sequence = Some(PictureSequence {
        frames: 2,
        grid: (10, 1),
        start_us: Exact::ZERO,
        rate: Exact::ONE,
        divisor: 2.try_into().unwrap(),
    });
    let stage = supplied(vec![layer], 1);
    let mut surface = surface_for(&stage);
    let wanted = PictureId {
        key: 9,
        frame: 1,
        divisor: 2,
    };
    for id in [
        wanted,
        PictureId { key: 10, ..wanted },
        PictureId {
            divisor: 4,
            ..wanted
        },
        9.into(),
    ] {
        surface
            .gpu
            .upload_picture(id, &stage.snapshot.pictures()[&9], &[255; 4], LIMIT)
            .unwrap();
    }
    let next = surface
        .graphics
        .configure_scene(
            &stage,
            Clock::manual().0,
            surface.gpu.take_stills(LIMIT).unwrap(),
            || false,
            |_| {},
        )
        .unwrap()
        .unwrap();
    assert_eq!(
        next.gpu
            .stills()
            .pictures()
            .keys()
            .copied()
            .collect::<Vec<_>>(),
        [wanted]
    );
}
