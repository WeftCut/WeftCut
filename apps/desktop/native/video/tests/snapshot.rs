use serde_json::{json, Value};
use std::sync::Arc;
use weftcut_playback::{Observation, Session, Step};
use weftcut_video::Snapshot;

fn project() -> Value {
    serde_json::from_str(include_str!("snapshot.json")).unwrap()
}

fn plan(project: &Value) -> Result<Snapshot, String> {
    Snapshot::from_project(project, |key| Ok(key.into()))
}

#[test]
fn source_ranges_are_half_open_and_timestamps_follow_the_playback_grid() {
    let mut p = project();
    let comp = &mut p["compositions"]["timeline"];
    comp["fps"] = json!({"num":30000,"den":1001});
    comp["duration_us"] = json!(2_002_000);
    let layer = &mut comp["tracks"][0]["layers"][0];
    layer["t_start_us"] = json!(33_367);
    layer["t_end_us"] = json!(100_100);
    layer["params"]["src_in_us"] = json!(80_000);
    layer["params"]["src_out_us"] = json!(146_733);
    let s = Arc::new(plan(&p).unwrap());
    let session = Session::new(s.clone(), s.grid());
    assert!(!s.grid().contains(-1));
    assert!(!s.grid().contains(2_002_000));
    assert!(!s.grid().contains(33_366));
    assert!(s.grid().contains(33_367));
    assert!(s.active(0).next().is_none());
    assert_eq!(
        s.active(session.inspect(33_366).position_us)
            .next()
            .unwrap()
            .2,
        80_000
    );
    assert_eq!(s.active(66_733).next().unwrap().2, 113_366);
    assert!(s.active(100_100).next().is_none());
}

#[test]
fn unsupported_pictures_fail_as_a_whole_before_opening_a_decoder() {
    for (path, value) in [
        ("/compositions/timeline/color_space", json!("Hdr")),
        ("/compositions/timeline/transitions", json!([{}])),
        (
            "/compositions/timeline/tracks/0/layers/0/params/kind",
            json!("Text"),
        ),
        (
            "/compositions/timeline/tracks/0/layers/0/params/opacity/mode",
            json!("Keyframes"),
        ),
        (
            "/compositions/timeline/tracks/0/layers/0/params/src_out_us",
            json!(1),
        ),
        (
            "/media_pool/bars/metadata/video/pix_fmt",
            json!("yuv420p10le"),
        ),
        (
            "/media_pool/bars/metadata/video/color_transfer",
            json!("smpte2084"),
        ),
    ] {
        let mut p = project();
        p["media_pool"]["bars"]["metadata"]["video"]["color_transfer"] = json!("bt709");
        *p.pointer_mut(path).unwrap() = value;
        assert!(plan(&p).is_err(), "{path}");
    }
    assert!(Snapshot::from_project(&project(), |_| Err("offline".into())).is_err());
}

#[test]
fn preview_resolution_affects_reservations_but_preserves_layer_geometry() {
    let mut p = project();
    let original = plan(&p).unwrap();
    let media = &mut p["media_pool"]["bars"];
    media["preview_extent"] = json!({"width":320,"height":240});
    media["metadata"]["video"]["width"] = json!(160);
    media["metadata"]["video"]["height"] = json!(120);
    let preview = plan(&p).unwrap();
    assert_eq!(original.clips()[0].uniform(), preview.clips()[0].uniform());
    assert_eq!(preview.demand().decoder_sizes, [(160, 120)]);
    assert_eq!(
        preview.demand().texture_bytes,
        (320 * 240 + 2 * 160 * 120) * 4
    );
}

#[test]
fn stale_completions_cannot_publish_even_at_the_same_position() {
    let s = Arc::new(plan(&project()).unwrap());
    let mut session = Session::new(s.clone(), s.grid());
    session.attach(0);
    let Step::Render { frame: old, .. } = session.poll(0) else {
        panic!()
    };
    session.observe(
        Observation {
            epoch: 1,
            observed_us: 1,
            audible_us: 0,
            playing: false,
        },
        1,
    );
    let Step::Render { frame: sought, .. } = session.poll(1) else {
        panic!()
    };
    let edited = Arc::new(plan(&project()).unwrap());
    session.replace_snapshot(edited.clone(), edited.grid());
    let Step::Render { frame, request } = session.poll(1) else {
        panic!()
    };
    assert!(Arc::ptr_eq(&request.snapshot, &edited));
    assert!(!session.finish(sought, 1));
    assert!(!session.finish(old, 1));
    assert_eq!(session.take(1), None);
    assert!(session.finish(frame, 1));
    assert_eq!(session.take(1), Some(frame));
}

#[test]
fn reordering_tracks_preserves_independent_cursors_in_the_new_paint_order() {
    let mut p = project();
    let tracks = p["compositions"]["timeline"]["tracks"]
        .as_array_mut()
        .unwrap();
    let mut duplicate = tracks[0].clone();
    duplicate["layers"][0]["id"] = json!("overlay");
    tracks.push(duplicate);
    let old = plan(&p).unwrap();
    p["compositions"]["timeline"]["tracks"]
        .as_array_mut()
        .unwrap()
        .reverse();
    let mut next = plan(&p).unwrap();
    next.align_slots(&old);

    let painted = |snapshot: &Snapshot| {
        snapshot
            .active(0)
            .map(|(_, c, _)| (c.id.clone(), c.slot))
            .collect::<Vec<_>>()
    };
    let mut expected = painted(&old);
    assert_ne!(expected[0].1, expected[1].1);
    expected.reverse();
    assert_eq!(painted(&next), expected);
}
