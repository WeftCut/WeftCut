use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
};
use weftcut_engine::video::{Backend, Budget, DecodeAccel, OutputFormat, Renderer};
use weftcut_playback::{Session, Step};
use weftcut_video::Snapshot;

fn snapshot() -> Arc<Snapshot> {
    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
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
        Snapshot::from_project(&project, |id| {
            Ok(dir.join(if id == "bars" { "tiny.mp4" } else { "tiny.mkv" }))
        })
        .unwrap(),
    )
}

fn grant(s: &Snapshot) -> Budget {
    let backend = Backend::Copy(DecodeAccel::Software);
    Budget::quote(s, &backend, s.demand().decoder_sizes.len()).unwrap()
}

fn open<'a>(
    s: &Arc<Snapshot>,
    budget: &'a mut Budget,
) -> Result<Renderer<'a>, Box<dyn std::error::Error>> {
    let backend = Backend::Copy(DecodeAccel::Software);
    Renderer::open(s.clone(), budget, None, backend, OutputFormat::Rgba8)
}

/// A half-covered eight-bit value lies on the edge between two code values.
fn pixel_close(actual: &[u8; 4], expected: [u8; 4]) -> bool {
    actual.iter().zip(expected).all(|(a, b)| a.abs_diff(b) <= 1)
}

#[test]
fn reducing_any_grant_below_demand_refuses_the_arrangement() {
    let s = snapshot();
    for reduce in [
        |g: &mut Budget| g.decoders -= 1,
        |g: &mut Budget| g.pixels -= 1,
        |g: &mut Budget| g.texture_bytes -= 1,
    ] {
        let mut budget = grant(&s);
        reduce(&mut budget);
        assert_eq!(
            open(&s, &mut budget).err().unwrap().to_string(),
            "insufficient video budget"
        );
    }
}

#[cfg(windows)]
#[test]
fn shared_playback_paints_in_track_order_and_reuses_only_matching_pictures() {
    exercise(Backend::Shared);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn copy_playback_paints_in_track_order_and_reuses_only_matching_pictures() {
    exercise(Backend::Copy(DecodeAccel::Software));
    if std::env::var_os("WEFTCUT_VIDEO_DECODER").is_some() {
        exercise(Backend::configured().unwrap());
    }
}

fn exercise(backend: Backend) {
    let s = snapshot();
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
        Err(e) if matches!(backend, Backend::Shared) => {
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
fn worker_quotes_the_snapshot_before_any_file_access_and_waits_for_admission() {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };
    let project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_weftcut-video-host"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let packet = json!({"project":project, "paths":{"bars":"absent.mp4"}});
    writeln!(child.stdin.take().unwrap(), "{packet}").unwrap();
    // EOF instead of a grant must exit cleanly even on a host with no GPU.
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    let plan: Value = serde_json::from_slice(&result.stdout).unwrap();
    let snapshot = Snapshot::from_project(&project, |id| Ok(id.into())).unwrap();
    let (width, height) = snapshot.size();
    assert_eq!(
        plan,
        json!({"type":"plan","width":width,"height":height,
        "inputs":snapshot.demand().decoder_sizes,"sceneBytes":snapshot.demand().scene_bytes})
    );
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn groups_transitions_and_stills_compose_without_video_credits() {
    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    let color = |id: &str, r: u8, b: u8| json!({"id":id,"enabled":true,"t_start_us":0,"t_end_us":500_000,"params":{"kind":"Color","width":320,"height":240,"color":{"mode":"Static","value":{"r":r,"g":0,"b":b,"a":255}}}});
    let mut group = project["compositions"]["timeline"]["tracks"][0]["layers"][0].clone();
    group["params"]["kind"] = json!("CompositionRef");
    group["params"]["composition"] = json!("inner");
    group["params"]["opacity"]["value"] = json!(0.5);
    let mut inner = project["compositions"]["timeline"].clone();
    inner["tracks"][0]["layers"] = json!([color("red", 255, 0), color("blue", 0, 255)]);
    inner["transitions"] = json!([{"from_layer":"red","to_layer":"blue","duration_us":400_000,"kind":{"kind":"Crossfade"}}]);
    project["compositions"]["inner"] = inner;
    project["compositions"]["timeline"]["tracks"][0]["layers"] = json!([group]);
    let make = |p: &Value| {
        Arc::new(
            Snapshot::from_project(p, |_| {
                Ok(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/media/tiny.jpg"))
            })
            .unwrap(),
        )
    };
    let s = make(&project);
    assert!(s.demand().decoder_sizes.is_empty());
    let mut budget = grant(&s);
    let mut gpu = open(&s, &mut budget).unwrap();
    let mut session = Session::new(s.clone(), s.grid());
    let sample = |gpu: &mut Renderer<'_>, session: &Session<Snapshot>, us| {
        gpu.render(&session.inspect(us), || false)
            .unwrap()
            .unwrap()
            .read_rgba()
            .unwrap()
    };
    let first = sample(&mut gpu, &session, 0);
    assert!(first
        .as_chunks::<4>()
        .0
        .iter()
        .all(|p| pixel_close(p, [128, 0, 0, 128])));
    let mixed = sample(&mut gpu, &session, 200_000);
    assert!(mixed
        .as_chunks::<4>()
        .0
        .iter()
        .all(|p| pixel_close(p, [64, 0, 64, 128])));
    for kind in ["Wipe", "Slide"] {
        project["compositions"]["inner"]["transitions"][0]["kind"] =
            json!({"kind":kind,"direction":"right"});
        let next = make(&project);
        gpu.replace(next.clone(), grant(&next)).unwrap();
        session.replace_snapshot(next.clone(), next.grid());
        let split = sample(&mut gpu, &session, 200_000);
        for (i, p) in split.as_chunks::<4>().0.iter().enumerate() {
            assert!(pixel_close(
                p,
                if i % 320 < 160 {
                    [0, 0, 128, 128]
                } else {
                    [128, 0, 0, 128]
                }
            ));
        }
        assert!(sample(&mut gpu, &session, 500_000).iter().all(|b| *b == 0));
    }
    let layer = &mut project["compositions"]["timeline"]["tracks"][0]["layers"][0];
    layer["params"]["kind"] = json!("ImageOverlay");
    layer["params"]["fade_out_us"] = json!(200_000);
    let still = make(&project);
    gpu.replace(still.clone(), grant(&still)).unwrap();
    session.replace_snapshot(still.clone(), still.grid());
    let pixels = sample(&mut gpu, &session, 400_000);
    assert!(pixels
        .as_chunks::<4>()
        .0
        .iter()
        .all(|p| p[3].abs_diff(64) <= 1));
    assert!(pixels.as_chunks::<4>().0.iter().any(|p| p[0] != p[1]));

    project["compositions"]["inner"]["transitions"] = json!([]);
    project["compositions"]["inner"]["tracks"][0]["layers"] = json!([color("foreground", 128, 0)]);
    group["params"]["opacity"]["value"] = json!(1.);
    project["compositions"]["timeline"]["tracks"][0]["layers"] =
        json!([color("below", 64, 0), group]);
    let next = make(&project);
    gpu.replace(next.clone(), grant(&next)).unwrap();
    session.replace_snapshot(next.clone(), next.grid());
    let pixels = sample(&mut gpu, &session, 0);
    assert!(pixels
        .as_chunks::<4>()
        .0
        .iter()
        .all(|p| *p == [128, 0, 0, 255]));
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
        Snapshot::from_project(&p, |_| {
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

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_revision_decodes_a_still_again_only_when_its_file_changed() {
    let file = std::env::temp_dir().join(format!("weftcut-still-{}.png", std::process::id()));
    let modified = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
    // Decoders ignore bytes after the image, so every version has one length.
    let write = |red: u8, modified| {
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(320, 240, image::Rgb([red, 0, 0]))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let mut png = png.into_inner();
        png.resize(1 << 16, 0);
        std::fs::write(&file, png).unwrap();
        let opened = std::fs::File::options().write(true).open(&file).unwrap();
        opened.set_modified(modified).unwrap();
    };

    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    project["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"]["kind"] =
        json!("ImageOverlay");
    let make = |p: &Value| Arc::new(Snapshot::from_project(p, |_| Ok(file.clone())).unwrap());
    let red = |gpu: &mut Renderer<'_>, s: &Arc<Snapshot>| {
        let session = Session::new(s.clone(), s.grid());
        let picture = gpu.render(&session.inspect(0), || false).unwrap().unwrap();
        picture.read_rgba().unwrap()[0]
    };

    write(50, modified);
    let s = make(&project);
    let mut budget = grant(&s);
    let mut gpu = open(&s, &mut budget).unwrap();
    assert_eq!(red(&mut gpu, &s), 50);

    // Same length and time, other pixels: only a second decode would see them.
    write(150, modified);
    let layers = project["compositions"]["timeline"]["tracks"][0]["layers"]
        .as_array_mut()
        .unwrap();
    layers.insert(0, json!({"id":"below","enabled":true,"t_start_us":0,"t_end_us":500_000,"params":{"kind":"Color","width":320,"height":240,"color":{"mode":"Static","value":{"r":0,"g":0,"b":9,"a":255}}}}));
    let edited = make(&project);
    gpu.replace(edited.clone(), grant(&edited)).unwrap();
    assert_eq!(red(&mut gpu, &edited), 50);

    write(150, modified + std::time::Duration::from_secs(1));
    gpu.replace(edited.clone(), grant(&edited)).unwrap();
    assert_eq!(red(&mut gpu, &edited), 150);
    std::fs::remove_file(&file).unwrap();
}

/// Alpha of an opaque still drawn on an 8×8 canvas, 1 where it fully covers.
fn still_coverage(size: (u32, u32), position: [f64; 2], scale: f64, rotation: f64) -> Vec<f32> {
    static SERIAL: AtomicUsize = AtomicUsize::new(0);
    let serial = SERIAL.fetch_add(1, Ordering::Relaxed);
    let name = format!("weftcut-still-cover-{}-{serial}.png", std::process::id());
    let file = std::env::temp_dir().join(name);
    image::RgbaImage::from_pixel(size.0, size.1, image::Rgba([255; 4]))
        .save(&file)
        .unwrap();
    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    let timeline = &mut project["compositions"]["timeline"];
    timeline["width"] = json!(8);
    timeline["height"] = json!(8);
    let params = &mut timeline["tracks"][0]["layers"][0]["params"];
    params["kind"] = json!("ImageOverlay");
    let transform = &mut params["transform"];
    transform["position"]["x"]["value"] = json!(position[0]);
    transform["position"]["y"]["value"] = json!(position[1]);
    transform["scale_x"]["value"] = json!(scale);
    transform["scale_y"]["value"] = json!(scale);
    transform["rotation_deg"]["value"] = json!(rotation);
    let video = &mut project["media_pool"]["bars"]["metadata"]["video"];
    video["width"] = json!(size.0);
    video["height"] = json!(size.1);
    let s = Arc::new(Snapshot::from_project(&project, |_| Ok(file.clone())).unwrap());

    let mut budget = grant(&s);
    let mut gpu = open(&s, &mut budget).unwrap();
    std::fs::remove_file(&file).unwrap();
    let session = Session::new(s.clone(), s.grid());
    let picture = gpu.render(&session.inspect(0), || false).unwrap().unwrap();
    let pixels = picture.read_rgba().unwrap();
    let (pixels, _) = pixels.as_chunks::<4>();
    pixels.iter().map(|p| f32::from(p[3]) / 255.).collect()
}

/// An edge pixel takes the picture's share of it, whole pixels stay whole.
#[test]
#[ignore = "requires a wgpu adapter"]
fn a_layer_covers_an_edge_pixel_by_its_share() {
    let row = |cover: &[f32]| cover[3 * 8..4 * 8].to_vec();
    let close = |actual: Vec<f32>, expected: [f32; 8]| {
        let matches = actual
            .iter()
            .zip(expected)
            .all(|(a, b)| (a - b).abs() < 0.01);
        assert!(matches, "{actual:?} is not {expected:?}");
    };
    let aligned = still_coverage((4, 4), [2., 2.], 1., 0.);
    close(row(&aligned), [0., 0., 1., 1., 1., 1., 0., 0.]);
    let shifted = still_coverage((4, 4), [2.5, 2.], 1., 0.);
    close(row(&shifted), [0., 0., 0.5, 1., 1., 1., 0.5, 0.]);
    // A quarter of a pixel wide, centred on the fourth column.
    let thin = still_coverage((1, 32), [3.375, 0.], 0.25, 0.);
    close(row(&thin), [0., 0., 0., 0.25, 0., 0., 0., 0.]);

    // A 4×4 square standing on its corner keeps its sixteen pixels of area.
    let half_diagonal = 8f64.sqrt();
    let turned = still_coverage((4, 4), [4., 4. - half_diagonal], 1., 45.);
    assert!(turned.iter().any(|a| (0.2..0.8).contains(a)));
    assert!((turned.iter().sum::<f32>() - 16.).abs() < 0.5);
}

/// A still's hidden colour must be gone before its edge is filtered.
#[test]
#[ignore = "requires a wgpu adapter"]
fn a_transparent_still_pixel_does_not_tint_its_neighbour() {
    let file = std::env::temp_dir().join(format!("weftcut-still-edge-{}.png", std::process::id()));
    image::RgbaImage::from_raw(2, 1, vec![255, 0, 0, 0, 0, 0, 255, 255])
        .unwrap()
        .save(&file)
        .unwrap();
    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    project["compositions"]["timeline"]["width"] = json!(4);
    let layer = &mut project["compositions"]["timeline"]["tracks"][0]["layers"][0];
    layer["params"]["kind"] = json!("ImageOverlay");
    layer["params"]["transform"]["scale_x"]["value"] = json!(2.0);
    let video = &mut project["media_pool"]["bars"]["metadata"]["video"];
    video["width"] = json!(2);
    video["height"] = json!(1);
    let s = Arc::new(Snapshot::from_project(&project, |_| Ok(file.clone())).unwrap());

    let mut budget = grant(&s);
    let backend = Backend::Copy(DecodeAccel::Software);
    let mut gpu =
        Renderer::open(s.clone(), &mut budget, None, backend, OutputFormat::Working).unwrap();
    std::fs::remove_file(&file).unwrap();
    let session = Session::new(s.clone(), s.grid());
    let picture = gpu.render(&session.inspect(0), || false).unwrap().unwrap();
    let half_floats = picture.read_working().unwrap();
    let (pixels, _) = half_floats.as_chunks::<4>();
    const ONE: u16 = 0x3c00;
    assert!(pixels.iter().any(|p| (1..ONE).contains(&p[3])));
    assert!(pixels.iter().all(|p| p[0] == 0 && p[2] == p[3]));
}
