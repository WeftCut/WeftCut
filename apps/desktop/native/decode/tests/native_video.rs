#![cfg(feature = "native-video")]

use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use weftcut_native_decode::video::{Backend, Budget, DecodeAccel, Renderer};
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
    let demand = s.demand();
    Budget {
        workers: demand.decoder_sizes.len(),
        decoders: demand.decoder_sizes.len(),
        pixels: demand
            .decoder_sizes
            .iter()
            .map(|&(w, h)| u64::from(w) * u64::from(h))
            .sum(),
        texture_bytes: demand.texture_bytes,
    }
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
            Renderer::open(s.clone(), &mut budget)
                .err()
                .unwrap()
                .to_string(),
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
    let mut producer = match Renderer::resume_with(s.clone(), &mut budget, None, backend.clone()) {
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
        .all(|p| p[3] == 127));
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
        "inputs":snapshot.demand().decoder_sizes})
    );
}
