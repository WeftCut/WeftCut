use super::*;
use image::{Rgba, RgbaImage};

pub(super) struct Stills(pub(super) std::path::PathBuf);
impl Stills {
    pub(super) fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("engine-stills-{}-{id}", std::process::id()));
        // A killed run leaves its directory behind, and its process id is reused.
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
    pub(super) fn with_clip(&self) -> Stage {
        let mut scene = description(nv12(), &[(60, 0, 10 * PERIOD)]);
        if !self.0.join("overlay.png").exists() {
            RgbaImage::new(4, 4)
                .save(self.0.join("overlay.png"))
                .unwrap();
        }
        scene.media.insert(
            "overlay".into(),
            MediaSource::Still(StillSource {
                path: self.0.join("overlay.png"),
                extent: SIZE,
            }),
        );
        scene
            .compositions
            .get_mut("root")
            .unwrap()
            .tracks
            .push(track(still("overlay", 0., 1.)));
        candidate(scene, OutputFormat::Rgba8)
    }
    fn add(&self, s: &mut SceneDescription, name: &str, img: RgbaImage) {
        let path = self.0.join(format!("{name}.png"));
        img.save(&path).unwrap();
        s.media.insert(
            name.into(),
            MediaSource::Still(StillSource {
                path,
                extent: img.dimensions(),
            }),
        );
    }
}
impl Drop for Stills {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}
fn still(name: &str, x: f64, scale: f64) -> Layer {
    let mut t = transform();
    t.position = Position::Axes {
        x: Animated::Constant(x),
        y: Animated::Constant(0.),
    };
    t.scale[0] = Animated::Constant(scale);
    Layer {
        effects: vec![],
        id: name.into(),
        interval: 0..10 * PERIOD,
        input: LayerInput::StillImage {
            media: name.into(),
            transform: t,
        },
    }
}
fn track(l: Layer) -> Track {
    Track { layers: vec![l] }
}
fn pixel(p: &Captured, x: usize, y: usize, want: [f64; 4]) {
    let start = (4 * y + x) * 4;
    let got = &p.bytes[start..start + 4];
    // The working texture rounds to half precision before unorm quantization.
    for (&v, w) in got.iter().zip(want) {
        assert!(
            (f64::from(v) - w * 255.).abs() <= 1.,
            "({x},{y}) {got:?} vs {want:?}"
        );
    }
}
fn working(c: [u8; 4]) -> [f64; 4] {
    ColorChain::new(ColorDesc::SRGB_STRAIGHT, ColorDesc::WORKING)
        .unwrap()
        .evaluate(c.map(|v| f64::from(v) / 255.))
}
fn mix(a: [f64; 4], b: [f64; 4], t: f64) -> [f64; 4] {
    std::array::from_fn(|i| a[i] * (1. - t) + b[i] * t)
}
#[test]
fn stills_nested_group_and_crossfade_compose_without_decoder_admission() {
    let files = Stills::new();
    let mut s = description(nv12(), &[]);
    let before = [220, 40, 25, 255];
    let after = [20, 70, 230, 255];
    let inset = [80, 225, 115, 128];
    for (name, color, width) in [
        ("before", before, 4),
        ("after", after, 4),
        ("inset", inset, 2),
    ] {
        files.add(&mut s, name, RgbaImage::from_pixel(width, 4, Rgba(color)));
    }
    let mut group = description(nv12(), &[])
        .compositions
        .remove("root")
        .unwrap();
    group.tracks.push(track(still("inset", 0., 1.)));
    s.compositions.insert("group".into(), group);
    let root = s.compositions.get_mut("root").unwrap();
    let mut a = still("before", 0., 1.);
    a.interval.end = 3 * PERIOD;
    let mut b = still("after", 0., 1.);
    b.interval.start = PERIOD;
    let mut t = transform();
    t.position = Position::Axes {
        x: Animated::Constant(1.),
        y: Animated::Constant(0.),
    };
    let group = Layer {
        effects: vec![],
        id: "group".into(),
        interval: 0..10 * PERIOD,
        input: LayerInput::NestedComposition {
            composition: "group".into(),
            time: ContentTime {
                source_in: Exact::ZERO,
                source_out: Exact::new(10 * PERIOD, 1).unwrap(),
                rate: Exact::ONE,
            },
            transform: t,
        },
    };
    root.tracks = vec![track(a), track(b), track(group)];
    root.transitions.push(Transition {
        from_layer: "before".into(),
        to_layer: "after".into(),
        duration_us: 2 * PERIOD,
        kind: TransitionKind::Crossfade,
    });
    let run = Run::new();
    let mut h = run.start(candidate(s, OutputFormat::Rgba8));
    for (p, t) in [
        (run.picture(), 0.),
        (run.seek(&mut h, 2, 2 * PERIOD), 0.5),
        (run.seek(&mut h, 3, 3 * PERIOD), 1.),
    ] {
        let bg = mix(working(before), working(after), t);
        let fg = working(inset);
        pixel(&p, 0, 2, bg);
        pixel(&p, 3, 2, bg);
        pixel(
            &p,
            1,
            2,
            std::array::from_fn(|i| fg[i] + bg[i] * (1. - fg[3])),
        );
        assert!(p.selections.is_empty());
    }
    h.control.park().unwrap();
    let report = run.end();
    assert_eq!(report.counters.capacity_requests, 0);
    assert_eq!(report.counters.decoder.peak_owners, 0);
    assert!(run.calls.try_recv().is_err());
    run.stop();
}
#[test]
fn subpixel_layer_edges_cover_their_geometric_share() {
    let files = Stills::new();
    let mut s = description(nv12(), &[]);
    let color = [200, 60, 120, 255];
    files.add(&mut s, "tile", RgbaImage::from_pixel(2, 4, Rgba(color)));
    s.compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .push(track(still("tile", 0.25, 1.)));
    let run = Run::new();
    let _h = run.start(candidate(s, OutputFormat::Rgba8));
    let p = run.picture();
    for (x, coverage) in [0.75, 1., 0.25, 0.].into_iter().enumerate() {
        pixel(&p, x, 1, working(color).map(|v| v * coverage));
    }
    run.stop();
}
#[test]
fn transparent_still_texel_cannot_tint_scaled_opaque_neighbour() {
    let files = Stills::new();
    let mut s = description(nv12(), &[]);
    let opaque = [0, 240, 60, 255];
    let hidden = [255, 0, 0, 0];
    files.add(
        &mut s,
        "tile",
        RgbaImage::from_fn(2, 4, |x, _| Rgba(if x == 0 { opaque } else { hidden })),
    );
    s.compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .push(track(still("tile", 0., 2.)));
    let run = Run::new();
    let _h = run.start(candidate(s, OutputFormat::Rgba8));
    let p = run.picture();
    for (x, weight) in [0., 0.25, 0.75, 1.].into_iter().enumerate() {
        pixel(&p, x, 1, mix(working(opaque), working(hidden), weight));
    }
    run.stop();
}
#[test]
fn scaled_video_interpolates_converted_colours() {
    let mut s = description(nv12(), &[(80, 0, PERIOD)]);
    let LayerInput::VideoClip { transform: t, .. } =
        &mut s.compositions.get_mut("root").unwrap().tracks[0].layers[0].input
    else {
        panic!()
    };
    t.scale[0] = Animated::Constant(2.);
    let run = Run::with(
        nv12(),
        vec![Action {
            call: Call::Decode(17),
            gate: None,
            fault: Some(Fault::Stripe),
        }],
    );
    let _h = run.start(candidate(s, OutputFormat::Rgba8));
    let p = run.picture();
    let chain = ColorChain::new(nv12().color, ColorDesc::WORKING).unwrap();
    let a = [16., 90., 240., 1.];
    let b = [235., 90., 240., 1.];
    // Saturated chroma clips different channels at the two luma extremes.
    // At 2x scale the inner pixel centres interpolate at 1/4 and 3/4.
    // Each result must be more than two one-code tolerances from filtering codes first.
    for (x, t) in [(1, 0.25), (2, 0.75)] {
        let want = mix(chain.evaluate(a), chain.evaluate(b), t);
        let wrong = chain.evaluate(mix(a, b, t));
        assert!(want
            .iter()
            .zip(wrong)
            .any(|(v, w)| (v - w).abs() * 255. > 2.));
        pixel(&p, x, 2, want);
    }
    run.stop();
}

fn tile(files: &Stills) -> SceneDescription {
    let mut s = description(nv12(), &[]);
    files.add(&mut s, "tile", RgbaImage::from_pixel(8, 8, Rgba([255; 4])));
    s.compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .push(track(still("tile", 0., 1.)));
    s
}

#[test]
fn unchanged_stills_follow_same_resized_and_working_revisions() {
    let files = Stills::new();
    let s = tile(&files);
    let run = Run::new();
    let stage = |size, output| {
        let mut scene = description(nv12(), &[]);
        scene.media.insert(
            "tile".into(),
            MediaSource::Still(StillSource {
                path: files.0.join("tile.png"),
                extent: (8, 8),
            }),
        );
        let root = scene.compositions.get_mut("root").unwrap();
        root.size = size;
        root.tracks.push(track(still("tile", 0., 1.)));
        candidate(scene, output)
    };
    let _h = run.start(candidate(s, OutputFormat::Rgba8));
    assert_eq!(run.picture().bytes, [255; 64]);
    let mut expected = (1, 0);
    for (size, output) in [
        (SIZE, OutputFormat::Rgba8),
        ((6, 4), OutputFormat::Rgba8),
        ((6, 4), OutputFormat::Working),
    ] {
        let _next = run.start(stage(size, output));
        let old = run.end().counters.decoder;
        let p = run.picture();
        assert_eq!((old.stills_decoded, old.stills_reused), expected);
        expected = (0, 1);
        let samples = usize::try_from(size.0 * size.1 * 4).unwrap();
        match output {
            OutputFormat::Working => assert_eq!(p.halves, vec![0x3c00; samples]),
            OutputFormat::Rgba8 => assert_eq!(p.bytes, vec![255; samples]),
        }
    }
    run.c.shutdown();
    let d = run.end().counters.decoder;
    assert_eq!((d.stills_decoded, d.stills_reused), expected);
    run.stop();
}

#[test]
fn replacement_pixels_and_eviction_follow_file_and_scene_identity() {
    let files = Stills::new();
    let mut s = tile(&files);
    let run = Run::new();
    let stage = |s: &SceneDescription| Stage {
        snapshot: Snapshot::new(s).unwrap(),
        ..layers(&[80])
    };
    let _h = run.start(stage(&s));
    assert_eq!(run.picture().bytes, [255; 64]);
    let replacement = [0, 0, 255, 255];
    files.add(
        &mut s,
        "tile",
        RgbaImage::from_pixel(8, 8, Rgba(replacement)),
    );
    let path = files.0.join("tile.png");
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1))
        .unwrap();
    let _next = run.start(stage(&s));
    assert_eq!(run.picture().bytes, replacement.repeat(16));
    let _blank = run.start(candidate(solid(12), OutputFormat::Rgba8));
    let replaced = run.end().counters.decoder;
    assert_eq!((replaced.stills_decoded, replaced.stills_reused), (1, 0));
    run.picture();
    let _back = run.start(stage(&s));
    assert_eq!(run.picture().bytes, replacement.repeat(16));
    run.c.shutdown();
    let d = run.end().counters.decoder;
    assert_eq!((d.stills_decoded, d.stills_reused), (1, 0));
    run.stop();
}

#[test]
fn park_between_stills_prevents_the_next_decode() {
    let files = Stills::new();
    let mut s = tile(&files);
    files.add(&mut s, "other", RgbaImage::new(4, 4));
    s.compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .push(track(still("other", 0., 1.)));
    let run = Run::new();
    let (tx, rx) = mpsc::channel();
    run.bell.still_decoded.set(tx).unwrap();
    let h = run.c.stage(candidate(s, OutputFormat::Rgba8)).ok().unwrap();
    let go = recv(&rx);
    h.control.park().unwrap();
    drop(rx);
    go.send(()).unwrap();
    let report = run.end();
    assert_eq!(report.reason, EndReason::Parked);
    assert!(report.secondary.is_empty());
    assert_eq!(report.counters.decoder.stills_decoded, 1);
    run.stop();
}

fn surface_for(stage: &Stage) -> video::Surface {
    let bell = Arc::new(Bell::new().unwrap());
    Rc::new(video::Graphics::new(stage.adapter, &bell).unwrap())
        .configure(stage, Clock::manual().0)
        .unwrap()
}

#[test]
fn plane_layout_requires_matching_depth_and_opaque_ycbcr() {
    let stage = layers(&[96]);
    let mut s = surface_for(&stage);
    let mut wrong = nv12();
    wrong.color.bits = Some(10);
    let refused = |error: Option<Box<dyn std::error::Error>>| {
        assert!(error.is_some_and(|e| e.is::<weftcut_video::InvalidPlanes>()))
    };
    refused(s.gpu.plane_input(wrong).err());
    wrong.color = ColorDesc {
        bits: Some(8),
        alpha: Alpha::Opaque,
        ..ColorDesc::SRGB_STRAIGHT
    };
    refused(s.gpu.plane_input(wrong).err());
    wrong.color = ColorDesc {
        alpha: Alpha::Premultiplied,
        ..nv12().color
    };
    refused(s.gpu.plane_input(wrong).err());
    let ten = desc(10, Matrix::Bt709, Primaries::Bt709, false);
    refused(
        s.gpu
            .plane_input(FrameDesc {
                color: nv12().color,
                ..ten
            })
            .err(),
    );
}

#[test]
fn drawing_rejects_foreign_scenes_and_out_of_range_times() {
    let stage = candidate(solid(2), OutputFormat::Rgba8);
    let mut s = surface_for(&stage);
    let other = candidate(solid(1), OutputFormat::Rgba8);
    assert!(s
        .gpu
        .draw(s.gpu.commands(), &other.snapshot, 0, |_| None)
        .is_err());
    for t in [i64::MIN, i64::MAX, stage.snapshot.grid().duration_us()] {
        assert!(s
            .gpu
            .draw(s.gpu.commands(), &stage.snapshot, t, |_| None)
            .is_err());
    }
}

#[test]
fn steady_draws_create_no_gpu_objects() {
    let mut scene = description(nv12(), &[(80, 0, PERIOD), (90, 0, PERIOD)]);
    scene
        .compositions
        .get_mut("root")
        .unwrap()
        .transitions
        .push(Transition {
            from_layer: "layer-0".into(),
            to_layer: "layer-1".into(),
            duration_us: PERIOD,
            kind: TransitionKind::Crossfade,
        });
    for stage in [
        candidate(solid(90), OutputFormat::Rgba8),
        candidate(scene, OutputFormat::Rgba8),
    ] {
        let mut s = surface_for(&stage);
        let inputs: Vec<_> = stage
            .snapshot
            .clips()
            .iter()
            .map(|_| s.gpu.plane_input(nv12()).unwrap())
            .collect();
        let data = planes([96, 128, 128], nv12());
        for t in 0..3 {
            let initial = s.gpu.objects_created();
            let mut commands = s.gpu.commands();
            let before = s.gpu.objects_created();
            assert!(
                before > initial,
                "the counter must see the submission encoder"
            );
            for input in &inputs {
                s.gpu.upload(&mut commands, input, &data).unwrap();
            }
            s.gpu
                .draw(commands, &stage.snapshot, t, |i| Some(inputs[i].sample()))
                .unwrap();
            s.graphics.check().unwrap();
            if t > 0 {
                assert_eq!(s.gpu.objects_created(), before);
            }
        }
    }
}

#[test]
fn still_layers_require_still_media() {
    let mut s = description(nv12(), &[(80, 0, PERIOD)]);
    s.compositions.get_mut("root").unwrap().tracks[0] = track(still("80", 0., 1.));
    assert_eq!(
        Snapshot::new(&s).err(),
        Some(weftcut_video::PlanError::ExpectedStill)
    );
}

/// A file's depth is unknown when the scene is quoted, so every still is
/// quoted and held in the working format, an 8-bit one included.
#[test]
fn an_eight_bit_still_file_is_resident_in_the_working_format() {
    let files = Stills::new();
    let s = tile(&files);
    image::ImageBuffer::from_fn(8, 8, |x, _| Rgba([(x as u8) * 16, 0, 0, 255u8]))
        .save(files.0.join("tile.png"))
        .unwrap();
    let mut stage = candidate(s, OutputFormat::Working);
    let plan = plan::quote(
        &mut stage,
        None,
        &Factory(false),
        PlanId::new(1).unwrap(),
        0,
    )
    .unwrap();
    assert_eq!(
        plan.scene_bytes,
        8 * 8 * (weftcut_video::RGBA16_BYTES + weftcut_video::WORKING_BYTES)
    );
    let surface = surface_for(&stage);
    assert_eq!(
        surface
            .gpu
            .stills()
            .images()
            .map(wgpu::Texture::format)
            .collect::<Vec<_>>(),
        [wgpu::TextureFormat::Rgba16Float]
    );
}

#[test]
fn sixteen_bit_stills_preserve_sub_byte_differences_in_working_space() {
    let files = Stills::new();
    let s = tile(&files);
    image::ImageBuffer::from_fn(8, 8, |x, _| Rgba([16384u16 + (x as u16) * 32, 0, 0, 65535]))
        .save(files.0.join("tile.png"))
        .unwrap();
    let run = Run::new();
    let mut stage = candidate(s, OutputFormat::Working);
    let plan = plan::quote(
        &mut stage,
        None,
        &Factory(false),
        PlanId::new(1).unwrap(),
        0,
    )
    .unwrap();
    assert_eq!(
        plan.scene_bytes,
        8 * 8 * (weftcut_video::RGBA16_BYTES + weftcut_video::WORKING_BYTES)
    );
    let surface = surface_for(&stage);
    assert_eq!(
        surface
            .gpu
            .stills()
            .images()
            .map(wgpu::Texture::format)
            .collect::<Vec<_>>(),
        [wgpu::TextureFormat::Rgba16Float]
    );
    let _h = run.start(stage);
    let pixels = run.picture().halves;
    assert!(
        pixels[0] < pixels[4] && pixels[4] < pixels[8],
        "red samples {:?}",
        &pixels[..12]
    );
    run.stop();
}

#[test]
fn a_declared_still_profile_cannot_be_ignored() {
    use image::ImageEncoder;
    let files = Stills::new();
    let s = tile(&files);
    let mut png = image::codecs::png::PngEncoder::new(
        std::fs::File::create(files.0.join("tile.png")).unwrap(),
    );
    png.set_icc_profile(b"unsupported profile".to_vec())
        .unwrap();
    png.write_image(&[255; 256], 8, 8, image::ExtendedColorType::Rgba8)
        .unwrap();
    let stage = candidate(s, OutputFormat::Rgba8);
    let bell = Arc::new(Bell::new().unwrap());
    let g = Rc::new(video::Graphics::new(stage.adapter, &bell).unwrap());
    let configure = || g.configure(&stage, Clock::manual().0);
    let refusal = Some(EndReason::Refused(Refusal::Still(
        weftcut_video::compositor::StillFailure {
            path: files.0.join("tile.png"),
            reason: weftcut_video::compositor::StillError::Colour,
        },
    )));
    assert_eq!(configure().err(), refusal);
    for tagged in [false, true] {
        let mut jpeg = image::codecs::jpeg::JpegEncoder::new(
            std::fs::File::create(files.0.join("tile.png")).unwrap(),
        );
        if tagged {
            jpeg.set_icc_profile(b"unsupported profile".to_vec())
                .unwrap();
        }
        jpeg.write_image(&[255; 192], 8, 8, image::ExtendedColorType::Rgb8)
            .unwrap();
        assert_eq!(
            configure().err(),
            if tagged { refusal.clone() } else { None }
        );
    }
}

#[test]
fn animated_solids_enter_composition_as_authored_bytes() {
    let mut s = solid(255);
    let key = |t_us, a| Kf {
        t_us,
        value: Rgba8 {
            r: 255,
            g: 0,
            b: 0,
            a,
        },
        in_: (0., 0.),
        out: (1., 1.),
        segment: Segment::Linear,
    };
    let layer = &mut s.compositions.get_mut("root").unwrap().tracks[0].layers[0];
    layer.interval.end = 3 * PERIOD;
    layer.input = LayerInput::SolidColor {
        size: SIZE,
        color: Animated::Keyframed(
            vec![key(0., 100), key((2 * PERIOD) as f64, 101)],
            Extrapolation::default(),
        ),
    };
    let run = Run::new();
    let mut h = run.start(candidate(s, OutputFormat::Working));
    run.picture();
    let p = run.seek(&mut h, 2, PERIOD);
    let a = p.halves[3];
    let alpha = f64::from(1024 + (a & 1023)) * 2f64.powi(i32::from(a >> 10) - 25);
    assert!((alpha - 101. / 255.).abs() <= 2f64.powi(-12), "{alpha}");
    run.stop();
}

fn coverage(position: (f64, f64), scale: f64, degrees: f64) -> Captured {
    let files = Stills::new();
    let mut s = tile(&files);
    let root = s.compositions.get_mut("root").unwrap();
    root.size = (8, 8);
    let LayerInput::StillImage { transform: t, .. } = &mut root.tracks[0].layers[0].input else {
        panic!()
    };
    t.position = Position::Axes {
        x: Animated::Constant(position.0),
        y: Animated::Constant(position.1),
    };
    t.rotation_degrees = Animated::Constant(degrees);
    t.scale[0] = Animated::Constant(scale);
    let run = Run::new();
    let _h = run.start(candidate(s, OutputFormat::Rgba8));
    let p = run.picture();
    run.stop();
    p
}

#[test]
fn plain_crop_covers_only_the_intersection_even_when_flipped() {
    let run = Run::new();
    lock(&run.rasters).insert(1.into(), Arc::new(vec![255; 4 * 4 * 4]));
    for flipped in [false, true] {
        let mut tile = supplied::raster(1, if flipped { 4. } else { 0. });
        let LayerInput::Picture {
            picture, transform, ..
        } = &mut tile.input
        else {
            unreachable!()
        };
        picture.extent = SIZE;
        transform.flipped[0] = flipped;
        // The crop covers [1, 3.25] horizontally and [0.5, 3] vertically in source pixels.
        transform.crop = [0.25, 0.125, 0.8125, 0.75];
        let _h = run.start(supplied::supplied(vec![tile], 1));
        let p = run.picture();
        for (y, height) in [0.5, 1., 1., 0.].into_iter().enumerate() {
            for (x, width) in [0., 1., 1., 0.25].into_iter().enumerate() {
                pixel(&p, if flipped { 3 - x } else { x }, y, [width * height; 4]);
            }
        }
    }
    run.stop();
}

#[test]
fn slanted_edges_and_corners_cover_their_intersection_area() {
    let p = coverage((4., 0.5), 1., 45.);
    let check = |x: usize, y: usize, area: f64| {
        let a = f64::from(p.bytes[(8 * y + x) * 4 + 3]) / 255.;
        assert!((a - area).abs() <= 1. / 255., "({x},{y}) {a} vs {area}");
    };
    // The diagonal cuts a right triangle with half-pixel legs off (6,3).
    let triangle = 0.5 * 0.5 / 2.;
    check(6, 3, 1. - triangle);
    check(6, 2, triangle);
    // The far side is y = x + 1/2. The same triangle now lies above
    // the crop's upper local y bound instead of below its lower bound.
    let upper = coverage((4., 4.5 - 8. * 2f64.sqrt()), 1., 45.);
    let a = f64::from(upper.bytes[3]) / 255.;
    assert!((a - (1. - triangle)).abs() <= 1. / 255., "upper edge {a}");
    // A slope of one half cuts a trapezoid with heights 1 and 1/2.
    let shallow = coverage((0., 0.), 1., 0.5f64.atan().to_degrees());
    let alpha = f64::from(shallow.bytes[(8 + 2) * 4 + 3]) / 255.;
    assert!((alpha - 0.75).abs() <= 1. / 255.);
    // The two sides meet halfway across and a quarter pixel down.
    let corner = coverage((4.5, 0.25), 1., 45.);
    let expected = 2. * triangle + 0.25;
    assert!((f64::from(corner.bytes[(8 * 4 + 4) * 4 + 3]) / 255. - 1.).abs() <= 1. / 255.);
    assert!((f64::from(corner.bytes[4 * 4 + 3]) / 255. - expected).abs() <= 1. / 255.);
}

#[test]
fn thin_aligned_and_collapsed_layers_keep_their_width() {
    for width in [1., 0.25, 0.] {
        let p = coverage((0., 0.), width / 8., 0.);
        assert_eq!(p.bytes[3], (255. * width).round() as u8);
        assert_eq!(p.bytes[7], 0);
    }
}

#[test]
fn placements_share_one_still_charge_and_decode_but_keep_their_transforms() {
    let files = Stills::new();
    let mut s = description(nv12(), &[]);
    let rgba = [203, 70, 30, 255];
    files.add(&mut s, "tile", RgbaImage::from_pixel(2, 4, Rgba(rgba)));
    let quote = |scene: &SceneDescription| {
        let mut stage = Stage {
            snapshot: Snapshot::new(scene).unwrap(),
            ..layers(&[80])
        };
        plan::quote(
            &mut stage,
            None,
            &Factory(false),
            PlanId::new(1).unwrap(),
            0,
        )
        .unwrap()
    };
    s.compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .push(track(still("tile", 0., 1.)));
    let once = quote(&s);
    s.media.insert(
        "alias".into(),
        MediaSource::Still(StillSource {
            path: files.0.join("tile.png"),
            extent: (2, 4),
        }),
    );
    for i in 1..10 {
        let mut l = still(if i == 1 { "alias" } else { "tile" }, 3., 0.5);
        l.id = format!("copy-{i}");
        l.interval = i * PERIOD - PERIOD..i * PERIOD;
        s.compositions
            .get_mut("root")
            .unwrap()
            .tracks
            .push(track(l));
    }
    let many = quote(&s);
    assert_eq!(many.scene_bytes, once.scene_bytes);
    assert_eq!(many.candidate_peak_bytes, once.candidate_peak_bytes);
    let stage = candidate(s, OutputFormat::Rgba8);
    assert_eq!(stage.snapshot.resources().len(), 1);
    let run = Run::new();
    let h = run.start(stage);
    let p = run.picture();
    for x in 0..4 {
        pixel(&p, x, 1, if x == 2 { [0.; 4] } else { working(rgba) });
    }
    h.control.park().unwrap();
    let d = run.end().counters.decoder;
    assert_eq!((d.stills_decoded, d.stills_reused), (1, 0));
    run.stop();
}
mod boundary;
mod files;

#[test]
fn deleting_and_restoring_the_last_group_layer_reveals_the_parent() {
    let run = Run::new();
    for empty in [false, true, false] {
        let mut s = description(nv12(), &[(80, 0, PERIOD)]);
        let mut child = solid(202).compositions.remove("root").unwrap();
        if empty {
            child.duration_us = 0;
            child.tracks.clear();
        }
        s.compositions.insert("group".into(), child);
        s.compositions
            .get_mut("root")
            .unwrap()
            .tracks
            .push(track(Layer {
                effects: vec![],
                id: "group".into(),
                interval: 0..PERIOD,
                input: LayerInput::NestedComposition {
                    composition: "group".into(),
                    time: ContentTime {
                        source_in: Exact::ZERO,
                        source_out: Exact::new(PERIOD, 1).unwrap(),
                        rate: Exact::ONE,
                    },
                    transform: transform(),
                },
            }));
        assert!(s.validate().is_ok(), "a child can be empty after autofit");
        let _h = run.start(candidate(s, OutputFormat::Rgba8));
        let p = run.picture();
        if empty {
            assert_picture(&p, 80, 0, nv12());
        } else {
            assert_eq!(p.bytes, [202, 112, 173, 255].repeat(16));
        }
    }
    run.stop();
}

#[test]
fn switching_xy_to_one_node_and_back_keeps_the_picture() {
    let run = Run::new();
    for path in [false, true, false] {
        let mut s = description(nv12(), &[(80, 0, PERIOD)]);
        let LayerInput::VideoClip { transform: t, .. } =
            &mut s.compositions.get_mut("root").unwrap().tracks[0].layers[0].input
        else {
            panic!()
        };
        t.position = if path {
            Position::Path {
                progress: Animated::Constant(0.),
                nodes: vec![PathNode {
                    point: (1., 0.),
                    incoming: (0., 0.),
                    outgoing: (0., 0.),
                    cubic: false,
                }],
            }
        } else {
            Position::Axes {
                x: Animated::Constant(1.),
                y: Animated::Constant(0.),
            }
        };
        let _h = run.start(candidate(s, OutputFormat::Rgba8));
        let p = run.picture();
        pixel(&p, 0, 0, [0.; 4]);
        pixel(&p, 1, 0, expected(80, 0, nv12()));
    }
    run.stop();
}

#[test]
fn render_divisor_projects_software_layers_and_integrates_the_output_pixel() {
    let run = Run::new();
    let mut scene = description(nv12(), &[(64, 0, PERIOD), (180, 0, PERIOD)]);
    let root = scene.compositions.get_mut("root").unwrap();
    root.size = (64, 48);
    for (index, x, y, width, height, angle) in
        [(0, 5., 7., 4., 5., 0.), (1, 44.5, 5.25, 5., 4., 37.)]
    {
        let LayerInput::VideoClip { transform: t, .. } = &mut root.tracks[index].layers[0].input
        else {
            panic!()
        };
        t.position = Position::Axes {
            x: Animated::Constant(x),
            y: Animated::Constant(y),
        };
        t.scale = [Animated::Constant(width), Animated::Constant(height)];
        t.rotation_degrees = Animated::Constant(angle);
    }
    let render = |d: u16| {
        let _h = run.start(Stage {
            snapshot: Snapshot::scaled(&scene, d.try_into().unwrap()).unwrap(),
            ..layers(&[64])
        });
        let p = run.picture();
        assert_eq!(p.selections.len(), 2);
        p.bytes
    };
    let full = render(1);
    assert_eq!(full[(12 * 64 + 8) * 4 + 3], 255);
    assert_eq!(full[(16 * 64 + 44) * 4 + 3], 255);
    for d in [2usize, 4] {
        let scaled = render(d as u16);
        assert_eq!(scaled.len(), full.len() / (d * d));
        for (i, pixel) in scaled.as_chunks::<4>().0.iter().enumerate() {
            let x = i % (64 / d) * d;
            let y = i / (64 / d) * d;
            for (c, &value) in pixel.iter().enumerate() {
                let mut sum = 0;
                for row in y..y + d {
                    for column in x..x + d {
                        sum += usize::from(full[(row * 64 + column) * 4 + c]);
                    }
                }
                let expected = (sum as f64 / (d * d) as f64).round() as u8;
                assert!(
                    value.abs_diff(expected) <= 1,
                    "1/{d} at {x},{y} channel {c}: {value} vs {expected}"
                );
            }
        }
    }
    run.stop();
}

#[test]
fn render_divisor_uses_each_rounded_axis_for_coverage_on_an_odd_canvas() {
    let mut scene = description(nv12(), &[(80, 0, PERIOD)]);
    let root = scene.compositions.get_mut("root").unwrap();
    root.size = (17, 11);
    let LayerInput::VideoClip { transform: t, .. } = &mut root.tracks[0].layers[0].input else {
        panic!()
    };
    t.position = Position::Axes {
        x: Animated::Constant(1.2),
        y: Animated::Constant(0.25),
    };
    t.scale = [Animated::Constant(3.1), Animated::Constant(2.475)];
    let run = Run::new();
    let _h = run.start(Stage {
        snapshot: Snapshot::scaled(&scene, 4.try_into().unwrap()).unwrap(),
        ..layers(&[80])
    });
    let p = run.picture();
    let dx = 17. / 5.;
    let dy = 11. / 3.;
    for (y, h) in [dy - 0.25, dy, 10.15 - 2. * dy].into_iter().enumerate() {
        for (x, w) in [dx - 1.2, dx, dx, dx, 0.].into_iter().enumerate() {
            let alpha = p.bytes[(y * 5 + x) * 4 + 3];
            let expected: f64 = 255. * w * h / (dx * dy);
            assert!(
                (f64::from(alpha) - expected).abs() <= 1.,
                "{x},{y}: {alpha} vs {expected}"
            );
        }
    }
    run.stop();
}

#[test]
fn render_divisor_keeps_partial_coverage_on_a_one_pixel_axis() {
    let run = Run::new();
    for (size, x, y, angle) in [((4, 1), 3.5, 0., 0.), ((1, 4), 1., 3.5, 90.)] {
        let mut scene = description(nv12(), &[(80, 0, PERIOD)]);
        let root = scene.compositions.get_mut("root").unwrap();
        root.size = size;
        let LayerInput::VideoClip { transform: t, .. } = &mut root.tracks[0].layers[0].input else {
            panic!()
        };
        t.position = Position::Axes {
            x: Animated::Constant(x),
            y: Animated::Constant(y),
        };
        t.rotation_degrees = Animated::Constant(angle);
        let _h = run.start(Stage {
            snapshot: Snapshot::scaled(&scene, 4.try_into().unwrap()).unwrap(),
            ..layers(&[80])
        });
        let alpha = run.picture().bytes[3];
        assert!(alpha.abs_diff(32) <= 1, "{size:?}: {alpha}");
    }
    run.stop();
}
mod effects;
pub(super) mod supplied;

#[test]
fn mixed_transfers_render_side_by_side_in_one_scene() {
    let transfers = [Transfer::Bt1886, Transfer::Pq, Transfer::Hlg, Transfer::Pq];
    let d = desc(10, Matrix::Bt2020Ncl, Primaries::Bt2020, false);
    let mut scene = description(
        d,
        &[
            (1, 0, PERIOD),
            (2, 0, PERIOD),
            (3, 0, PERIOD),
            (4, 0, PERIOD),
        ],
    );
    for (x, track) in scene
        .compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .iter_mut()
        .enumerate()
    {
        let LayerInput::VideoClip {
            media, transform, ..
        } = &mut track.layers[0].input
        else {
            panic!()
        };
        let MediaSource::Video(video) = scene.media.get_mut(media).unwrap() else {
            panic!()
        };
        video.color.transfer = transfers[x];
        transform.scale[0] = Animated::Constant(0.25);
        transform.position = Position::Axes {
            x: Animated::Constant(x as f64),
            y: Animated::Constant(0.),
        };
    }
    let stage = candidate(scene, OutputFormat::Rgba8);
    let mut surface = surface_for(&stage);
    let gpu = &mut surface.gpu;
    let mut commands = gpu.commands();
    let codes = [630, 521, 502];
    let inputs: Vec<_> = stage
        .snapshot
        .clips()
        .iter()
        .map(|clip| {
            let input = gpu.plane_input(clip.source.planes()).unwrap();
            gpu.upload(&mut commands, &input, &planes(codes, d))
                .unwrap();
            input
        })
        .collect();
    gpu.draw(commands, &stage.snapshot, 0, |i| Some(inputs[i].sample()))
        .unwrap();
    let bytes = Picture::new(
        Target::new(Some(&surface)),
        stage.snapshot.grid().frame(0).unwrap(),
        &[],
    )
    .read_rgba()
    .unwrap();
    let [y, u, v] = codes.map(f64::from);
    for (x, transfer) in transfers.into_iter().enumerate() {
        let color = ColorDesc {
            transfer,
            ..d.color
        };
        let expected = ColorChain::new(color, ColorDesc::WORKING)
            .unwrap()
            .evaluate([y, u, v, 1.]);
        for (&got, want) in bytes[x * 4..][..4].iter().zip(expected) {
            assert!(
                (f64::from(got) - want * 255.).abs() <= 1.,
                "{transfer:?}: {got} vs {want}"
            );
        }
    }
}
