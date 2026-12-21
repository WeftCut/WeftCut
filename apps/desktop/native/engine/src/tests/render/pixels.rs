use super::*;
use image::{Rgba, RgbaImage};

struct Stills(std::path::PathBuf);
impl Stills {
    fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("engine-stills-{}-{id}", std::process::id()));
        // A killed run leaves its directory behind, and its process id is reused.
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir(&path).unwrap();
        Self(path)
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
