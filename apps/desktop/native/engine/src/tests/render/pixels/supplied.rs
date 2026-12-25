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
        lock(&run.rasters).insert(key, Arc::new(raw.clone()));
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
    let mut pixels: BTreeMap<_, _> =
        [(1, Arc::new(red.repeat(4))), (2, Arc::new(blue.repeat(4)))].into();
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
    Arc::make_mut(pixels.get_mut(&1).unwrap()).fill(0);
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
    lock(&run.rasters).insert(1, pixels[&1].clone());
    let _h = run.start(supplied(pair(), 1));
    assert_eq!(run.end().counters.decoder.stills_reused, 0);
    assert_eq!(run.picture().bytes, [0; 64]);
    // The same key at another extent is another texture, never the old one resampled.
    let mut small = raster(1, 0.);
    let LayerInput::Picture { picture, .. } = &mut small.input else {
        panic!()
    };
    picture.extent = (1, 1);
    lock(&run.rasters).insert(1, Arc::new(vec![0, 255, 0, 255]));
    let _h = run.start(supplied(vec![small], 1));
    assert_eq!(&run.picture().bytes[..8], [0, 255, 0, 255, 0, 0, 0, 0]);
    run.stop();
}

#[test]
fn picture_snap_preserves_texels_at_a_fractional_pivot() {
    let pixels = [(
        1,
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
        gpu.upload_picture(key, (2, 2), &[255; 16]).unwrap();
    }
    let texture = gpu.stills().pictures()[&1].texture().clone();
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
    assert_eq!(*next.gpu.stills().pictures()[&1].texture(), texture);
    next.gpu.upload_picture(2, (1, 1), &[0; 4]).unwrap();
    next.gpu
        .draw(next.gpu.commands(), &stage.snapshot, 0, |_| None)
        .unwrap();
    next.graphics.check().unwrap();
}
