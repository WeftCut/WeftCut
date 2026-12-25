use super::*;
use std::{collections::BTreeMap, num::NonZeroU16};
use weftcut_video::{STILL_BYTES, WORKING_BYTES};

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

#[test]
fn supplied_matches_png_under_filtering_and_at_texel_centres() {
    let files = Stills::new();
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
        let mut s = description(nv12(), &[]);
        files.add(
            &mut s,
            "tile",
            RgbaImage::from_raw(2, 2, raw.clone()).unwrap(),
        );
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
        let mut file = still("tile", 0., 1.);
        file.input = LayerInput::StillImage {
            media: "tile".into(),
            transform: t.clone(),
        };
        s.compositions
            .get_mut("root")
            .unwrap()
            .tracks
            .push(track(file));
        let _file = run.start(candidate(s, OutputFormat::Rgba8));
        let reference = run.picture().bytes;
        assert!(reference.iter().any(|&v| v != 0));
        lock(&run.rasters).insert(key.into(), Arc::new(raw.clone()));
        let _fractional = run.start(supplied(vec![p], 1));
        assert_eq!(run.picture().bytes, reference);
        let exact = supplied(vec![raster(key, 1.)], 1);
        let _exact = run.start(exact);
        let mut expected = vec![0; 64];
        for (i, rgba) in raw.as_chunks::<4>().0.iter().enumerate() {
            let at = ((i / 2) * 4 + i % 2 + 1) * 4;
            for channel in 0..3 {
                expected[at + channel] =
                    ((u16::from(rgba[channel]) * u16::from(rgba[3]) + 127) / 255) as u8;
            }
            expected[at + 3] = rgba[3];
        }
        assert_eq!(run.picture().bytes, expected);
    }
    run.stop();
}

#[test]
fn supplied_key_owns_one_charge_and_one_working_texture_until_dropped() {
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
    let one = 4 * (STILL_BYTES + WORKING_BYTES);
    let pair = || vec![raster(1, 0.), raster(1, 2.)];
    assert_eq!(quote(supplied(pair(), 2)), one);
    assert_eq!(
        quote(supplied(vec![raster(1, 0.), raster(2, 2.)], 1)),
        2 * one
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
fn supplied_handover_rebinds_working_textures_and_rejects_a_changed_extent() {
    let first = supplied(vec![raster(1, 0.), raster(2, 2.)], 1);
    let mut surface = surface_for(&first);
    let gpu = &mut surface.gpu;
    assert!(gpu
        .draw(gpu.commands(), &first.snapshot, 0, |_| None)
        .is_err());
    for key in [1, 2] {
        gpu.upload_picture(key.into(), (2, 2), &[255; 16]).unwrap();
    }
    let texture = gpu.stills().pictures()[&1.into()].texture().clone();
    let mut small = raster(2, 2.);
    let LayerInput::Picture { picture, .. } = &mut small.input else {
        unreachable!()
    };
    picture.extent = (1, 1);
    let mut stage = supplied(vec![raster(1, 0.), small], 1);
    stage.output = OutputFormat::Working;
    let mut next = surface
        .graphics
        .configure_scene(
            &stage,
            Clock::manual().0,
            gpu.take_stills(),
            || false,
            |_| {},
        )
        .unwrap()
        .unwrap();
    assert_eq!(next.gpu.stills().pictures().len(), 1);
    assert_eq!(*next.gpu.stills().pictures()[&1.into()].texture(), texture);
    next.gpu.upload_picture(2.into(), (1, 1), &[0; 4]).unwrap();
    next.gpu
        .draw(next.gpu.commands(), &stage.snapshot, 0, |_| None)
        .unwrap();
    next.graphics.check().unwrap();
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
        surface.gpu.upload_picture(id, (1, 1), &[255; 4]).unwrap();
    }
    let next = surface
        .graphics
        .configure_scene(
            &stage,
            Clock::manual().0,
            surface.gpu.take_stills(),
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
