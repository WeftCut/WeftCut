use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use weftcut_engine::video::{Backend, Budget, OutputFormat, Renderer};
use weftcut_host::frame_source::FfmpegFrameSourceFactory;
#[cfg(windows)]
use weftcut_host::frame_source::SharedFrameSourceFactory;
use weftcut_playback::{Session, Step};
use weftcut_video::{DecodePath, Snapshot};

#[allow(clippy::disallowed_methods)]
fn test_backend() -> Backend {
    Backend::new(
        Arc::new(FfmpegFrameSourceFactory),
        std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|value| value == "1"),
    )
}

#[allow(clippy::disallowed_methods)]
fn test_decode_path() -> Option<DecodePath> {
    match std::env::var("WEFTCUT_TEST_DECODE_PATH").ok()?.as_str() {
        "sw" => Some(DecodePath::Software),
        "nvdec" => Some(DecodePath::Nvdec),
        path if path.starts_with("vaapi:") => Some(DecodePath::Vaapi {
            device: path[6..].into(),
        }),
        "videotoolbox" => Some(DecodePath::VideoToolbox),
        _ => None,
    }
}

fn snapshot() -> Arc<Snapshot> {
    snapshot_with_path(DecodePath::Software)
}

fn snapshot_with_path(decode_path: DecodePath) -> Arc<Snapshot> {
    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    project["media_pool"]["bars"]["decode_path"] = match decode_path {
        DecodePath::Software => json!({"lane":"sw"}),
        DecodePath::D3d11va => json!({"lane":"d3d11va"}),
        DecodePath::Nvdec => json!({"lane":"nvdec"}),
        DecodePath::Vaapi { device } => json!({"lane":"vaapi","device":device}),
        DecodePath::VideoToolbox => json!({"lane":"videotoolbox"}),
    };
    let tracks = project["compositions"]["timeline"]["tracks"]
        .as_array_mut()
        .unwrap();
    let layers = tracks[0]["layers"].as_array_mut().unwrap();
    let mut overlay = layers[0].clone();
    overlay["id"] = json!("overlay");
    overlay["t_start_us"] = json!(200_000);
    overlay["t_end_us"] = json!(300_000);
    overlay["params"]["src_out_us"] = json!(100_000);
    let mut cut = layers[0].clone();
    cut["id"] = json!("cut");
    cut["t_start_us"] = json!(500_000);
    cut["t_end_us"] = json!(1_000_000);
    cut["params"]["opacity"]["value"] = json!(0.5);
    layers.push(cut);
    let mut replacement = layers[0].clone();
    replacement["id"] = json!("replacement");
    replacement["t_start_us"] = json!(1_000_000);
    replacement["t_end_us"] = json!(1_500_000);
    replacement["params"]["media"] = json!("other");
    layers.push(replacement);
    tracks.push(json!({"enabled":true,"layers":[overlay]}));
    project["media_pool"]["other"] = project["media_pool"]["bars"].clone();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/media");
    Arc::new(
        weftcut_host::plan_project(&project, |id| {
            Ok(dir.join(if id == "bars" { "tiny.mp4" } else { "tiny.mkv" }))
        })
        .unwrap(),
    )
}

fn grant(s: &Snapshot) -> Budget {
    let backend = test_backend();
    Budget::quote(s, &backend, s.demand().decoder_sizes.len()).unwrap()
}

fn open<'a>(
    s: &Arc<Snapshot>,
    budget: &'a mut Budget,
) -> Result<Renderer<'a>, Box<dyn std::error::Error>> {
    let backend = test_backend();
    Renderer::open(s.clone(), budget, None, backend, OutputFormat::Rgba8)
}

/// A half-covered eight-bit value lies on the edge between two code values.
#[cfg(windows)]
#[test]
fn shared_playback_paints_in_track_order_and_reuses_only_matching_pictures() {
    exercise(
        Backend::new(Arc::new(SharedFrameSourceFactory), false),
        true,
        DecodePath::D3d11va,
    );
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn copy_playback_paints_in_track_order_and_reuses_only_matching_pictures() {
    exercise(test_backend(), false, DecodePath::Software);
    if let Some(path) = test_decode_path() {
        exercise(test_backend(), false, path);
    }
}

fn exercise(backend: Backend, shared: bool, decode_path: DecodePath) {
    #[cfg(not(windows))]
    let _ = shared;
    let s = snapshot_with_path(decode_path);
    let mut budget = grant(&s);
    let mut session = Session::new(s.clone(), s.grid());
    let mut producer = match Renderer::open(
        s.clone(),
        &mut budget,
        None,
        backend.clone(),
        OutputFormat::Rgba8,
    ) {
        Ok(p) => p,
        #[cfg(windows)]
        Err(e) if shared => {
            weftcut_d3d::test_support::skip_without_hardware(&format!("D3D11VA and DX12 ({e})"));
            return;
        }
        Err(e) => panic!("{e}"),
    };
    session.attach(0);
    let Step::Render { frame, request } = session.poll(0) else {
        panic!()
    };
    let picture = producer.render(&request, || false).unwrap().unwrap();
    assert!(session.finish(frame, 0));
    assert_eq!(session.take(0), Some(frame));
    assert_eq!(picture.position_us, frame.position_us());
    let texture = picture.texture();
    assert_eq!((texture.width(), texture.height()), s.size());
    let first = picture.read_rgba().unwrap();
    assert!(first.as_chunks::<4>().0.iter().all(|p| p[3] == 255));
    assert!(first.as_chunks::<4>().0.iter().any(|p| p[0] != p[1]));
    assert!(session.release(frame));

    // The composition rounds its grid while normalized stream PTS truncate.
    let fractional = producer
        .render(&session.inspect(66_667), || false)
        .unwrap()
        .unwrap();
    assert_eq!(fractional.position_us, 66_667);
    assert_eq!(fractional.selections[0].pts_us, 2 * 1_000_000 / 30);

    // Cancel on the owner after the decoder has started, before import.
    let owner = std::thread::current().id();
    let started = AtomicBool::new(false);
    let next = session.inspect(100_000);
    assert!(producer
        .render(&next, move || {
            if std::thread::current().id() != owner {
                started.store(true, Ordering::Release);
                return false;
            }
            started.load(Ordering::Acquire)
        })
        .unwrap()
        .is_none());
    let second = producer.render(&next, || false).unwrap().unwrap();
    assert_eq!(second.selections[0].pts_us, 100_000);
    let pixels = second.read_rgba().unwrap();
    assert!(pixels != first);

    let overlay = producer
        .render(&session.inspect(200_000), || false)
        .unwrap()
        .unwrap();
    assert_eq!(
        overlay
            .selections
            .iter()
            .map(|s| (s.id, s.pts_us))
            .collect::<Vec<_>>(),
        [("base", 200_000), ("overlay", 0)]
    );
    assert!(overlay.read_rgba().unwrap() == first);
    let cut = producer
        .render(&session.inspect(500_000), || false)
        .unwrap()
        .unwrap();
    assert!(cut
        .read_rgba()
        .unwrap()
        .as_chunks::<4>()
        .0
        .iter()
        .all(|p| p[3].abs_diff(128) <= 1));
    let target = session.inspect(1_000_000);
    let mut spare = grant(&s);
    spare.decoders = 0;
    assert!(producer.prepare(&target, spare).unwrap().is_none());
    let spare = || Budget {
        workers: 1,
        decoders: 1,
        ..grant(&s)
    };
    assert!(producer
        .prepare(&session.inspect(500_000), spare())
        .unwrap()
        .is_none());
    {
        let mut discarded = producer.prepare(&target, spare()).unwrap().unwrap();
        discarded.cancel();
        assert!(!producer.promote(&target, &mut discarded).unwrap());
    }
    let mut ready = producer.prepare(&target, spare()).unwrap().unwrap();
    assert!(!producer
        .promote(&session.inspect(500_000), &mut ready)
        .unwrap());
    assert!(producer.promote(&target, &mut ready).unwrap());
    assert!(!producer.promote(&target, &mut ready).unwrap());
    let replacement = producer
        .render(&session.inspect(1_000_000), || false)
        .unwrap()
        .unwrap();
    assert_eq!(replacement.selections[0].id, "replacement");
    assert!(replacement.read_rgba().unwrap() == first);
    drop(ready);
    let gap = producer
        .render(&session.inspect(1_500_000), || false)
        .unwrap()
        .unwrap();
    assert!(gap.read_rgba().unwrap().iter().all(|&byte| byte == 0));
    assert!(
        producer
            .render(&next, || false)
            .unwrap()
            .unwrap()
            .read_rgba()
            .unwrap()
            == pixels
    );
    session.replace_snapshot(snapshot(), s.grid());
    assert!(producer.render(&session.inspect(0), || false).is_err());
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn cropped_retimed_video_selects_the_same_pts_and_pixels_in_both_directions() {
    let mut p: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    let params = &mut p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"];
    params["crop"] = json!({"x":0.25,"y":0,"w":0.5,"h":1});
    params["time_map"] = json!({"kind":"Affine","rate":{"num":1,"den":2}});
    let s = Arc::new(
        weftcut_host::plan_project(&p, |_| {
            Ok(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/media/tiny.mp4"))
        })
        .unwrap(),
    );
    let mut budget = grant(&s);
    let mut gpu = open(&s, &mut budget).unwrap();
    let session = Session::new(s.clone(), s.grid());
    let mut prior = std::collections::HashMap::new();
    for t in [0, 66_667, 200_000, 66_667, 0] {
        let frame = gpu.render(&session.inspect(t), || false).unwrap().unwrap();
        assert_eq!(frame.selections[0].source_us, t / 2);
        let pixels = frame.read_rgba().unwrap();
        for (i, pixel) in pixels.as_chunks::<4>().0.iter().enumerate() {
            assert_eq!(
                pixel[3],
                if (80..240).contains(&(i % 320)) {
                    255
                } else {
                    0
                }
            );
        }
        let selected = (frame.selections[0].pts_us, pixels);
        if let Some(old) = prior.get(&t) {
            assert_eq!(old, &selected);
        }
        prior.insert(t, selected);
    }
}
