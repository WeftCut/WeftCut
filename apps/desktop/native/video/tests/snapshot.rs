use serde_json::{json, Value};
use weftcut_color::{Matrix, Primaries};
use weftcut_video::{Snapshot, RGBA8_BYTES, WORKING_BYTES};

fn project() -> Value {
    serde_json::from_str(include_str!("snapshot.json")).unwrap()
}

fn plan(project: &Value) -> Result<Snapshot, String> {
    let description = weftcut_project::describe(project, &Default::default(), |key| Ok(key.into()))
        .map_err(|error| error.to_string())?;
    Snapshot::new(&description).map_err(|e| e.to_string())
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
    let s = plan(&p).unwrap();
    assert!(!s.grid().contains(-1));
    assert!(!s.grid().contains(2_002_000));
    assert!(!s.grid().contains(33_366));
    assert!(s.grid().contains(33_367));
    assert!(s.active(0).next().is_none());
    let first = s.grid().nearest(33_366);
    assert_eq!(first.position_us, 33_367);
    assert_eq!(s.active(first.position_us).next().unwrap().2, 80_000);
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
            json!("yuva420p10le"),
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
    assert!(
        weftcut_project::describe(&project(), &Default::default(), |_| Err("offline".into()))
            .is_err()
    );
}

/// As ffprobe reports them.
#[test]
fn sdr_depths_are_admitted_in_every_matrix_and_range() {
    for (matrix, primaries, transfer, expected) in [
        ("bt709", "bt709", "bt709", (Matrix::Bt709, Primaries::Bt709)),
        (
            "smpte170m",
            "smpte170m",
            "smpte170m",
            (Matrix::Smpte170m, Primaries::Bt709),
        ),
        (
            "bt470bg",
            "bt470bg",
            "smpte170m",
            (Matrix::Bt470bg, Primaries::Bt470bg),
        ),
        (
            "bt2020nc",
            "bt2020",
            "bt2020-10",
            (Matrix::Bt2020Ncl, Primaries::Bt2020),
        ),
    ] {
        for (pix_fmt, range, bits) in [
            ("yuv420p", "tv", 8),
            ("yuvj420p", "pc", 8),
            ("yuv420p10le", "tv", 10),
            ("yuv420p10le", "pc", 10),
        ] {
            let mut p = project();
            let video = &mut p["media_pool"]["bars"]["metadata"]["video"];
            video["color_matrix"] = json!(matrix);
            video["color_primaries"] = json!(primaries);
            video["color_transfer"] = json!(transfer);
            video["pix_fmt"] = json!(pix_fmt);
            video["color_range"] = json!(range);
            let s = plan(&p).unwrap();
            let source = &s.clips()[0].source;
            assert_eq!((source.matrix, source.primaries), expected);
            assert_eq!(source.full_range, range == "pc");
            assert_eq!(source.planes().color.bits, Some(bits));
        }
    }
}

/// Only an 8-bit source is packed to 8 bits, whatever its chroma layout.
#[test]
fn every_source_deeper_than_eight_bits_plays_from_ten_bit_planes() {
    use weftcut_video::PlaneLayout::{I420p10, Nv12};
    for (pix_fmt, layout) in [
        ("yuv422p", Nv12),
        ("yuv420p9le", I420p10),
        ("yuv422p10le", I420p10),
        ("yuv444p12le", I420p10),
        ("yuv420p14le", I420p10),
        ("p016le", I420p10),
    ] {
        let mut p = project();
        p["media_pool"]["bars"]["metadata"]["video"]["pix_fmt"] = json!(pix_fmt);
        let s = plan(&p).unwrap();
        assert_eq!(s.clips()[0].source.planes().layout, layout, "{pix_fmt}");
    }
}

#[test]
fn a_blend_mode_other_than_normal_is_refused_unless_its_layer_is_disabled() {
    let mut p = project();
    let layers = &mut p["compositions"]["timeline"]["tracks"][0]["layers"];
    let mut multiply = layers[0].clone();
    multiply["id"] = json!("multiply");
    multiply["params"]["blend_mode"] = json!("Multiply");
    layers.as_array_mut().unwrap().push(multiply);
    assert_eq!(
        plan(&p).err().as_deref(),
        Some("unsupported blend_mode: expected Normal")
    );
    p["compositions"]["timeline"]["tracks"][0]["layers"][1]["enabled"] = json!(false);
    assert_eq!(plan(&p).err(), None);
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
    assert_eq!(
        original.passes(0)[0].draws[0].params,
        preview.passes(0)[0].draws[0].params
    );
    assert_eq!(preview.demand().decoder_sizes, [(160, 120)]);
    assert_eq!(
        preview.demand().texture_bytes,
        320 * 240 * (WORKING_BYTES + RGBA8_BYTES)
    );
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

fn animated(start: f64, end: f64) -> Value {
    let key = |time: i64, v: f64| json!({"id":time.to_string(),"continuity":"Broken","t_us":time,"value":v,"in":{"mode":"Free","x":1,"y":1},"out":{"mode":"Free","x":0,"y":0},"segment":{"kind":"Linear"}});
    json!({"mode":"Keyframed","value":[key(0,start),key(200_000,end)],"extrapolate":{"before":"Hold","after":"PingPong"}})
}

#[test]
fn transforms_use_layer_time_while_decoder_requests_use_fractional_source_time() {
    let mut p = project();
    p["compositions"]["timeline"]["fps"] = json!({"num":1_000_000,"den":1});
    let layer = &mut p["compositions"]["timeline"]["tracks"][0]["layers"][0];
    layer["t_start_us"] = json!(100_000);
    let v = &mut layer["params"];
    v["time_map"] = json!({"kind":"Affine","rate":{"num":1,"den":2}});
    v["source_phase"] = json!({"in":{"num":1,"den":2},"out":{"num":0,"den":1}});
    v["opacity"] = animated(0., 1.);
    v["transform"]["position"]["x"] = animated(10., 30.);
    v["transform"]["scale_x"] = animated(1., 2.);
    v["transform"]["rotation_deg"] = animated(0., 180.);
    v["fade_in_us"] = json!(200_000);
    v["crop"] = json!({"x":0.25,"y":0.0,"w":0.5,"h":1.0});
    let s = plan(&p).unwrap();
    assert_eq!(s.active(200_001).next().unwrap().2, 50_001);
    let u = s.passes(200_000)[0].draws[0].params;
    assert_eq!(u.position[0], 20.);
    assert_eq!(u.extent[0], 480.);
    assert_eq!(u.rotation[1], 1.);
    assert_eq!(u.alpha, 0.25);
    assert_eq!(&u.crop, &[0.25, 0., 0.75, 1.]);
    assert_eq!(s.passes(400_000)[0].draws[0].params.position[0], 20.);
}

#[test]
fn paths_are_sampled_by_distance_and_unsupported_interpolation_is_rejected() {
    let mut p = project();
    let node = |x: i64| json!({"id":x.to_string(),"tangent_mode":"Corner","point":{"x":x,"y":8},"in_handle":{"x":0,"y":0},"out_handle":{"x":0,"y":0},"segment":"Line"});
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"]["transform"]["position"] = json!({"mode":"Path","path":{"nodes":[node(0),node(10),node(100)]},"progress":animated(0.,1.)});
    let s = plan(&p).unwrap();
    assert_eq!(&s.passes(100_000)[0].draws[0].params.position, &[50., 8.]);
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"]["frame_interpolation"] =
        json!({"kind":"OpticalFlow"});
    assert!(plan(&p).is_err());
}

#[test]
fn nested_clocks_preserve_fractional_phase_and_duplicate_instances_have_independent_slots() {
    let mut p = project();
    p["compositions"]["timeline"]["fps"] = json!({"num":1_000_000,"den":1});
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["id"] = json!("group");
    let mut child = p["compositions"]["timeline"].clone();
    child["tracks"][0]["layers"][0]["id"] = json!("inside");
    child["tracks"][0]["layers"][0]["params"]["time_map"] =
        json!({"kind":"Affine","rate":{"num":2,"den":1}});
    child["tracks"][0]["layers"][0]["params"]["src_out_us"] = json!(1_000_000);
    p["compositions"]["child"] = child;
    let root = &mut p["compositions"]["timeline"];
    let mut group = root["tracks"][0]["layers"][0].clone();
    group["params"]["kind"] = json!("CompositionRef");
    group["params"]["composition"] = json!("child");
    group["params"]["time_map"] = json!({"kind":"Affine","rate":{"num":1,"den":2}});
    group["params"]["source_phase"] = json!({"in":{"num":1,"den":2},"out":{"num":0,"den":1}});
    let mut second = group.clone();
    second["id"] = json!("second");
    second["params"]["src_in_us"] = json!(100_000);
    root["tracks"] = json!([{"enabled":true,"layers":[group]},{"enabled":true,"layers":[second]}]);
    let s = plan(&p).unwrap();
    let selected: Vec<_> = s.active(1).map(|(_, c, t)| (c.slot, t)).collect();
    assert_ne!(selected[0].0, selected[1].0);
    assert_eq!(selected[0].1, 2);
    assert_eq!(selected[1].1, 200_002);
    assert_eq!(s.demand().scene_bytes, 2 * 320 * 240 * WORKING_BYTES);
    p["compositions"]["timeline"]["tracks"]
        .as_array_mut()
        .unwrap()
        .reverse();
    let mut reordered = plan(&p).unwrap();
    reordered.align_slots(&s);
    assert_eq!(
        reordered
            .active(1)
            .map(|(_, c, t)| (c.slot, t))
            .collect::<Vec<_>>(),
        selected.into_iter().rev().collect::<Vec<_>>()
    );
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"]["composition"] =
        json!("timeline");
    assert!(plan(&p).is_err());
}

#[test]
fn disjoint_transitions_share_capture_surfaces_and_the_first_pair_owns_its_layers() {
    let mut p = project();
    p["compositions"]["timeline"]["fps"] = json!({"num":1_000_000,"den":1});
    let root = &mut p["compositions"]["timeline"];
    let color = |id: &str, start: i64| {
        json!({
            "enabled": true, "id": id, "t_start_us":start, "t_end_us":start+500_000,
            "params": {"kind":"Color","width":320,"height":240,
            "color":{"mode":"Static","value":{"r":0,"g":0,"b":0,"a":255}}}
        })
    };
    let cut = |a: &str, b: &str| json!({"from_layer":a,"to_layer":b,"duration_us":500_000,"kind":{"kind":"Crossfade"}});
    root["tracks"][0]["layers"] = json!([
        color("a", 0),
        color("b", 0),
        color("c", 500_000),
        color("d", 500_000)
    ]);
    root["transitions"] = json!([cut("a", "b"), cut("c", "d")]);
    let s = plan(&p).unwrap();
    assert_eq!(
        s.demand().scene_bytes,
        2 * 320 * 240 * WORKING_BYTES + WORKING_BYTES
    );
    for t in [0, 499_999, 500_000, 999_999] {
        let passes = s.passes(t);
        assert_eq!(passes.len(), 3);
        assert_ne!(passes[0].target, passes[1].target);
        assert!(passes[2].draws[0].second.is_some());
    }
    let root = &mut p["compositions"]["timeline"];
    root["tracks"][0]["layers"][2] = color("c", 0);
    root["transitions"] = json!([cut("a", "b"), cut("b", "c")]);
    let passes = plan(&p).unwrap().passes(0);
    assert_eq!(passes.len(), 3);
    assert!(passes[2].draws[0].second.is_some());
    assert!(passes[2].draws[1].second.is_none());
}
