use crate::{describe, Error};
use serde_json::{json, Value};

fn project() -> Value {
    serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap()
}

#[test]
fn video_packet_decode_path_reaches_the_source_and_absence_is_software() {
    use weftcut_video::{description::MediaSource, DecodePath};

    let mut packet = project();
    packet["media_pool"]["bars"]["decode_path"] =
        json!({"lane":"vaapi","device":"/dev/dri/renderD128"});
    let described = describe(&packet, &Default::default(), |_| Ok("source.mp4".into())).unwrap();
    let MediaSource::Video(source) = &described.media["bars"] else {
        panic!("expected video source")
    };
    assert_eq!(
        source.decode_path,
        DecodePath::Vaapi {
            device: "/dev/dri/renderD128".into()
        }
    );

    packet["media_pool"]["bars"]
        .as_object_mut()
        .unwrap()
        .remove("decode_path");
    let described = describe(&packet, &Default::default(), |_| Ok("source.mp4".into())).unwrap();
    let MediaSource::Video(source) = &described.media["bars"] else {
        panic!("expected video source")
    };
    assert_eq!(source.decode_path, DecodePath::Software);
}

#[test]
fn unknown_decode_path_is_a_project_refusal() {
    let mut packet = project();
    packet["media_pool"]["bars"]["decode_path"] = json!({"lane":"unknown"});
    refused(&packet, "unknown decode path");
}

fn refused(project: &Value, path: &str) {
    let error = describe(project, &Default::default(), |_| Ok("source.png".into()))
        .err()
        .unwrap();
    assert!(matches!(error, Error::Refused(_)), "{path}: {error}");
}

#[test]
fn unknown_visual_layer_kind_is_a_refusal() {
    let mut p = project();
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"]["kind"] = json!("Unknown");
    refused(&p, "unknown visual layer kind");
}

#[test]
fn malformed_effect_records_still_refuse_the_packet() {
    let mut p = project();
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["effects"] = json!([{}]);
    refused(&p, "effects present");
}

#[test]
fn composition_colour_space_is_a_refusal() {
    let mut p = project();
    p["compositions"]["timeline"]["color_space"] = json!("Hdr");
    refused(&p, "composition colour space");
}

#[test]
fn no_visible_layer_is_a_refusal() {
    let mut p = project();
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["enabled"] = json!(false);
    refused(&p, "no visible layer");
}

#[test]
fn media_without_video_metadata_is_a_refusal() {
    let mut p = project();
    p["media_pool"]["bars"]["metadata"]["video"] = Value::Null;
    refused(&p, "media without video metadata");
}

#[test]
fn ffprobe_colour_names_are_typed_once_and_an_unknown_matrix_is_refused() {
    use weftcut_video::description::{Matrix, MediaSource, Primaries};

    fn colour(project: &Value) -> (Matrix, Primaries) {
        let description =
            describe(project, &Default::default(), |_| Ok("source.mp4".into())).unwrap();
        let MediaSource::Video(source) = &description.media["bars"] else {
            panic!("expected a video source");
        };
        (source.color.matrix, source.color.primaries)
    }
    fn tagged(matrix: Option<&str>, primaries: Option<&str>, width: Option<u32>) -> Value {
        let mut p = project();
        let video = &mut p["media_pool"]["bars"]["metadata"]["video"];
        if let Some(matrix) = matrix {
            video["color_matrix"] = json!(matrix);
        }
        if let Some(primaries) = primaries {
            video["color_primaries"] = json!(primaries);
        }
        if let Some(width) = width {
            video["width"] = json!(width);
        }
        p
    }

    for (name, matrix) in [
        ("bt709", Matrix::Bt709),
        ("smpte170m", Matrix::Smpte170m),
        ("bt470bg", Matrix::Bt470bg),
        ("bt2020nc", Matrix::Bt2020Ncl),
    ] {
        assert_eq!(colour(&tagged(Some(name), None, None)).0, matrix);
    }
    // An untagged file takes its matrix from its size.
    assert_eq!(colour(&tagged(None, None, None)).0, Matrix::Smpte170m);
    assert_eq!(colour(&tagged(None, None, Some(1280))).0, Matrix::Bt709);
    refused(
        &tagged(Some("bt2020-cl"), None, None),
        "unsupported color matrix",
    );

    for (name, primaries) in [
        (Some("bt470bg"), Primaries::Bt470bg),
        (Some("bt2020"), Primaries::Bt2020),
        (Some("unknown"), Primaries::Bt709),
        (None, Primaries::Bt709),
    ] {
        assert_eq!(colour(&tagged(None, name, None)).1, primaries);
    }
}

fn image_project() -> Value {
    let mut p = project();
    let params = &mut p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"];
    params["kind"] = json!("ImageOverlay");
    p["media_pool"]["bars"]["kind"] = json!("Image");
    p["media_pool"]["bars"]["animated"] = json!(false);
    p["media_pool"]["bars"]["metadata"]["video"]["nb_frames"] = json!(1);
    p
}

#[test]
fn animated_still_is_a_refusal() {
    let mut p = image_project();
    p["media_pool"]["bars"]["metadata"]["video"]["nb_frames"] = json!(2);
    refused(&p, "still with more than one frame");
    let mut p = image_project();
    p["media_pool"]["bars"]["animated"] = json!(true);
    refused(&p, "still the app calls animated");
}

#[test]
fn still_that_is_not_png_or_jpeg_is_a_refusal() {
    let p = image_project();
    let error = describe(&p, &Default::default(), |_| Ok("source.gif".into()))
        .err()
        .unwrap();
    assert!(matches!(error, Error::Refused(_)), "still format: {error}");
}

#[test]
fn clip_whose_media_is_not_video_is_a_refusal() {
    let mut p = project();
    p["media_pool"]["bars"]["kind"] = json!("Image");
    refused(&p, "clip media kind");
}

#[test]
fn missing_media_reference_is_invalid() {
    let mut p = project();
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"]["media"] = json!("missing");
    invalid(&p);
}

#[test]
fn missing_composition_reference_is_invalid() {
    let mut p = project();
    let params = &mut p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"];
    params["kind"] = json!("CompositionRef");
    params["composition"] = json!("missing");
    invalid(&p);
}

#[test]
fn still_layer_whose_media_is_not_a_picture_is_a_refusal() {
    let mut p = image_project();
    p["media_pool"]["bars"]["kind"] = json!("Audio");
    refused(&p, "still media kind");
}

#[test]
fn a_broken_packet_is_an_error_not_a_refusal() {
    let mut p = project();
    p.as_object_mut().unwrap().remove("root_id");
    let error = describe(&p, &Default::default(), |_| Ok("source.png".into()))
        .err()
        .unwrap();
    assert!(matches!(error, Error::Invalid(_)), "broken packet: {error}");
}

fn params(p: &mut Value) -> &mut Value {
    &mut p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"]
}

fn invalid(p: &Value) {
    assert!(
        matches!(
            describe(p, &Default::default(), |_| Ok("source.png".into())),
            Err(Error::Invalid(_))
        ),
        "expected Invalid for {p}"
    );
}

#[test]
fn untagged_proxy_uses_original_dimensions_and_jpeg_range_respects_tags() {
    use weftcut_video::description::{Matrix, MediaSource};
    for (range, full) in [
        (Value::Null, true),
        (json!("tv"), false),
        (json!("pc"), true),
    ] {
        let mut p = project();
        let item = &mut p["media_pool"]["bars"];
        item["preview_extent"] = json!({"width":1920,"height":1080});
        item["metadata"]["video"] = json!({"width":960,"height":540,"pix_fmt":"yuvj420p","color_transfer":"iec61966-2-1","color_range":range});
        let scene = describe(&p, &Default::default(), |_| Ok("source.mp4".into())).unwrap();
        let MediaSource::Video(source) = &scene.media["bars"] else {
            panic!()
        };
        assert_eq!(
            (source.color.matrix, source.color.full_range),
            (Matrix::Bt709, full)
        );
    }
    for (name, value) in [("color_matrix", "smpte240m"), ("color_transfer", "gamma22")] {
        let mut p = project();
        p["media_pool"]["bars"]["metadata"]["video"][name] = json!(value);
        refused(&p, name);
    }
}

#[test]
fn group_autofit_can_leave_only_the_empty_skeleton() {
    let mut p = project();
    let mut child = p["compositions"]["timeline"].clone();
    child["duration_us"] = json!(0);
    child["tracks"] = json!([{"enabled":true,"layers":[]},{"enabled":true,"layers":[]}]);
    p["compositions"]["child"] = child;
    let g = params(&mut p);
    g.as_object_mut().unwrap().remove("media");
    g["kind"] = json!("CompositionRef");
    g["composition"] = json!("child");
    let result = describe(&p, &Default::default(), |_| Ok("unused".into()));
    assert!(result.is_ok(), "transparent group");
    let scene = result.unwrap();
    assert_eq!(scene.compositions["child"].duration_us, 0);
    assert!(scene.compositions["child"].tracks.is_empty());
}

fn node() -> Value {
    json!({"tangent_mode":"Corner","id":"corner","point":{"x":37,"y":9},"in_handle":{"x":0,"y":0},"out_handle":{"x":0,"y":0},"segment":"Line"})
}

#[test]
fn initial_path_preserves_the_static_position() {
    let mut p = project();
    params(&mut p)["transform"]["position"] =
        json!({"mode":"Path","path":{"nodes":[node()]},"progress":{"mode":"Static","value":0}});
    let s = describe(&p, &Default::default(), |_| Ok("source.mp4".into())).expect("initial path");
    let snapshot = weftcut_video::Snapshot::new(&s).unwrap();
    assert_eq!(snapshot.passes(0)[0].draws[0].params.position, [37., 9.]);
}

#[test]
fn optional_records_cannot_disappear_or_default_wrong_types() {
    for name in [
        "fade_phase",
        "source_phase",
        "content_window",
        "time_map",
        "frame_interpolation",
        "crop",
        "preserve_pitch",
    ] {
        let mut p = project();
        params(&mut p)[name] = json!("bad");
        invalid(&p);
    }
    for lane in [
        json!({"lane":3}),
        json!({"lane":"vaapi"}),
        json!({"lane":"vaapi","device":false}),
        Value::Null,
    ] {
        let mut p = project();
        p["media_pool"]["bars"]["decode_path"] = lane;
        invalid(&p);
    }
    for field in ["fade_phase", "source_phase", "content_window", "time_map"] {
        let mut p = image_project();
        params(&mut p)[field] = json!({});
        invalid(&p);
    }
}

fn animation() -> Value {
    json!({"mode":"Keyframed","extrapolate":{"before":"Hold","after":"Hold"},"value":[{"id":"key","t_us":1,"value":1,"in":{"mode":"Free","x":1,"y":1},"out":{"mode":"Free","x":0,"y":0},"continuity":"Broken","segment":{"kind":"Linear"}}]})
}

#[test]
fn every_time_uses_canonical_wire_integers() {
    let mut p = project();
    let pa = params(&mut p);
    pa["opacity"] = animation();
    pa["opacity"]["value"][0]["time_fraction"] = json!({"num":1,"den":4});
    pa["fade_in_us"] = json!(3);
    pa["fade_phase"] = json!({"in":{"num":3,"den":4},"out":{"num":0,"den":1}});
    let scene = describe(&p, &Default::default(), |_| Ok("clip.mp4".into())).unwrap();
    let weftcut_video::description::LayerInput::VideoClip { transform, .. } =
        &scene.compositions["timeline"].tracks[0].layers[0].input
    else {
        panic!()
    };
    assert_eq!(transform.fade_us, [3.75, 0.]);
    let weftcut_video::description::Animated::Keyframed(keys, _) = &transform.opacity else {
        panic!()
    };
    assert_eq!(keys[0].t_us, 1.25);
    for field in ["fade_phase", "time_fraction", "source_phase"] {
        for frac in [
            json!({"num":0.5,"den":1}),
            json!({"num":1,"den":2.5}),
            json!({"num":2,"den":4}),
            json!({"num":1,"den":1}),
            json!({"num":0,"den":0}),
            json!({"num":1,"den":9007199254740992_i64}),
        ] {
            let mut p = project();
            let pa = params(&mut p);
            if field == "time_fraction" {
                pa["opacity"] = animation();
                pa["opacity"]["value"][0][field] = frac;
            } else {
                pa[field] = json!({"in":frac,"out":{"num":0,"den":1}});
            }
            invalid(&p);
        }
    }
    for key in ["fade_in_us", "fade_out_us", "src_in_us", "t_us"] {
        let mut p = project();
        let pa = params(&mut p);
        if key == "t_us" {
            pa["opacity"] = animation();
            pa["opacity"]["value"][0][key] = json!(1.5);
        } else {
            pa[key] = json!(1.5);
        }
        invalid(&p);
    }
}

#[test]
fn duplicate_enabled_ids_are_invalid_before_resolution() {
    for across in [false, true] {
        let mut p = project();
        let copy = p["compositions"]["timeline"].clone();
        if across {
            p["compositions"]["child"] = copy;
            let g = params(&mut p);
            g["kind"] = json!("CompositionRef");
            g["composition"] = json!("child");
        } else {
            p["compositions"]["timeline"]["tracks"]
                .as_array_mut()
                .unwrap()
                .push(copy["tracks"][0].clone());
        }
        let mut calls = 0;
        let result = describe(&p, &Default::default(), |_| {
            calls += 1;
            Ok("source.mp4".into())
        });
        assert_eq!(calls, 0);
        assert!(matches!(result, Err(Error::Invalid(_))));
    }
}

#[test]
fn document_mutations_always_return_a_typed_outcome() {
    fn visit(p: &Value, part: &Value, path: &str, seed: &mut u32) {
        *seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let mut copy = p.clone();
        let replacements = [
            Value::Null,
            json!(false),
            json!([]),
            json!({}),
            json!(-1),
            json!(1.25),
            json!("bad"),
        ];
        *copy.pointer_mut(path).unwrap() =
            replacements[*seed as usize % replacements.len()].clone();
        match describe(&copy, &Default::default(), |_| Ok("source.mp4".into())) {
            Ok(s) => {
                let _ = weftcut_video::Snapshot::new(&s);
            }
            Err(Error::MissingPictures(ids)) => assert!(!ids.is_empty()),
            Err(Error::Invalid(e) | Error::Refused(e)) => assert!(!e.is_empty()),
        }
        if let Some(m) = part.as_object() {
            for (k, v) in m {
                visit(p, v, &format!("{path}/{k}"), seed);
            }
        }
        if let Some(a) = part.as_array() {
            for (k, v) in a.iter().enumerate() {
                visit(p, v, &format!("{path}/{k}"), seed);
            }
        }
    }
    let mut p = project();
    params(&mut p)["opacity"] = animation();
    params(&mut p)["fade_phase"] = json!({"in":{"num":1,"den":2},"out":{"num":0,"den":1}});
    visit(&p, &p, "", &mut 0x2b4a1234);
}

#[test]
fn malformed_geometry_timing_and_references_are_invalid() {
    for field in ["continuity", "id"] {
        let mut p = project();
        let pa = params(&mut p);
        pa["opacity"] = animation();
        pa["opacity"]["value"][0]
            .as_object_mut()
            .unwrap()
            .remove(field);
        invalid(&p);
    }
    for (key, value) in [
        ("crop", json!({"x":0,"y":0,"w":2,"h":1})),
        ("src_out_us", json!(0)),
        (
            "time_map",
            json!({"kind":"Affine","rate":{"num":-1,"den":1}}),
        ),
        ("fade_in_us", json!(-1)),
        ("source_phase", json!({"in":{"num":0,"den":1}})),
        ("flip_h", Value::Null),
    ] {
        let mut p = project();
        params(&mut p)[key] = value;
        invalid(&p);
    }
    let mut p = project();
    p["compositions"]["timeline"]["transitions"] = json!([{"from_layer":"base","to_layer":"absent","duration_us":3,"kind":{"kind":"Crossfade"}}]);
    invalid(&p);
    let mut p = project();
    p["media_pool"]["bars"]["metadata"]["duration_us"] = json!(499_999);
    invalid(&p);
    let mut p = project();
    params(&mut p)["transform"]["position"] = json!({"mode":"Path","path":{"nodes":[node(),node()]},"progress":{"mode":"Static","value":0}});
    invalid(&p);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Outcome {
    Accepted,
    Invalid,
    Refused,
}

fn check(p: &Value, expected: Outcome, case: &str) {
    let result = describe(p, &Default::default(), |_| Ok("source.png".into()));
    let actual = match &result {
        Ok(_) => Outcome::Accepted,
        Err(Error::Invalid(_)) => Outcome::Invalid,
        Err(Error::Refused(_) | Error::MissingPictures(_)) => Outcome::Refused,
    };
    assert_eq!(actual, expected, "{case} {:?}", result.err());
}

fn paired(mut p: Value) -> Value {
    let c = &mut p["compositions"]["timeline"];
    let layers = c["tracks"][0]["layers"].as_array_mut().unwrap();
    let mut second = layers[0].clone();
    second["id"] = json!("second");
    layers.push(second);
    c["transitions"] = json!([{"id":"crossfade","from_layer":"base","to_layer":"second","duration_us":500000,"extended_us":0,"kind":{"kind":"Crossfade"}}]);
    p
}

#[test]
fn hidden_participants_leave_only_the_enabled_picture() {
    for (enabled, expected) in [
        ([true, true], vec!["base", "second"]),
        ([true, false], vec!["base"]),
        ([false, true], vec!["second"]),
    ] {
        let mut p = paired(project());
        let layers = &mut p["compositions"]["timeline"]["tracks"][0]["layers"];
        for (i, v) in enabled.into_iter().enumerate() {
            layers[i]["enabled"] = json!(v);
        }
        let scene = describe(&p, &Default::default(), |_| Ok("source.mp4".into()));
        assert!(scene.is_ok(), "enabled {enabled:?}");
        let scene = scene.unwrap();
        let both = enabled.into_iter().all(|v| v);
        assert_eq!(
            scene.compositions["timeline"].transitions.len(),
            usize::from(both)
        );
        let planned = weftcut_video::Snapshot::new(&scene).unwrap();
        let ids: Vec<_> = planned.active(0).map(|(_, clip, _)| &*clip.id).collect();
        assert_eq!(ids, expected);
        let passes = planned.passes(0);
        let root = passes.last().unwrap();
        assert_eq!(root.draws.len(), 1);
        assert_eq!(root.draws[0].second.is_some(), both);
    }
}

#[test]
fn a_disabled_track_contributes_no_draw_or_media_resolution() {
    let mut p = project();
    let mut overlay = p["compositions"]["timeline"]["tracks"][0].clone();
    overlay["enabled"] = json!(false);
    overlay["layers"][0]["id"] = json!("overlay");
    overlay["layers"][0]["params"]["media"] = json!("other");
    p["media_pool"]["other"] = p["media_pool"]["bars"].clone();
    p["compositions"]["timeline"]["tracks"]
        .as_array_mut()
        .unwrap()
        .push(overlay);
    let mut resolved = vec![];
    let scene = describe(&p, &Default::default(), |id| {
        resolved.push(id.to_owned());
        Ok(id.into())
    })
    .unwrap();
    assert_eq!(resolved, ["bars"]);
    let planned = weftcut_video::Snapshot::new(&scene).unwrap();
    let passes = planned.passes(0);
    assert_eq!(passes.last().unwrap().draws.len(), 1);
    assert_eq!(planned.clips().len(), 1);
    assert_eq!(&*planned.clips()[0].id, "base");
}

#[test]
fn identity_and_transition_errors_are_invalid() {
    use Outcome::*;
    for (id, layer, extension, outcome) in [
        ("timeline", "base", 0, Accepted),
        ("timeline", "base", 500000, Accepted),
        ("other", "base", 0, Invalid),
        ("timeline", "base", -1, Invalid),
        ("timeline", "base", 500001, Invalid),
        ("timeline", "", 0, Invalid),
    ] {
        let mut p = paired(project());
        let c = &mut p["compositions"]["timeline"];
        c["id"] = json!(id);
        c["tracks"][0]["layers"][0]["id"] = json!(layer);
        c["transitions"][0]["from_layer"] = json!(layer);
        c["transitions"][0]["extended_us"] = json!(extension);
        check(
            &p,
            outcome,
            &format!("composition {id} layer {layer:?} extended {extension}"),
        );
    }
    for (field, value) in [
        ("duration_us", json!(0)),
        ("from_layer", json!("second")),
        ("kind", json!({"kind":"Wipe","direction":"diagonal"})),
    ] {
        let mut p = paired(project());
        p["compositions"]["timeline"]["transitions"][0][field] = value;
        check(&p, Invalid, field);
    }
}

#[test]
fn missing_probe_facts_require_fallback_and_malformed_facts_are_invalid() {
    use Outcome::*;
    for (field, value, outcome) in [
        ("width", None, Refused),
        ("height", None, Refused),
        ("pix_fmt", None, Refused),
        ("width", Some(json!("320")), Invalid),
        ("height", Some(json!(0)), Invalid),
        ("nb_frames", Some(json!(-1)), Invalid),
        ("nb_frames", Some(json!(0)), Accepted),
        ("color_transfer", Some(json!(42)), Invalid),
    ] {
        let mut p = project();
        let v = &mut p["media_pool"]["bars"]["metadata"]["video"];
        if let Some(value) = value {
            v[field] = value;
        } else {
            v.as_object_mut().unwrap().remove(field);
        }
        check(&p, outcome, field);
    }
    for (field, value) in [
        ("preview_extent", json!([])),
        ("version", json!(false)),
        ("metadata", json!("bad")),
    ] {
        let mut p = project();
        p["media_pool"]["bars"][field] = value;
        check(&p, Invalid, field);
    }
}

#[test]
fn exact_video_end_may_equal_but_never_exceed_known_media_duration() {
    use Outcome::*;
    for (duration, fraction, outcome) in [
        (Some(500000), false, Accepted),
        (Some(499999), false, Invalid),
        (Some(500000), true, Invalid),
        (Some(500001), true, Accepted),
        (None, true, Accepted),
    ] {
        let mut p = project();
        p["media_pool"]["bars"]["metadata"]["duration_us"] = json!(duration);
        if fraction {
            params(&mut p)["source_phase"] =
                json!({"in":{"num":0,"den":1},"out":{"num":1,"den":2}});
        }
        check(
            &p,
            outcome,
            &format!("duration {duration:?} fractional end {fraction}"),
        );
    }
}

#[test]
fn unsupported_picture_modes_are_refused_and_malformed_modes_are_invalid() {
    use Outcome::*;
    for (field, value, outcome) in [
        ("blend_mode", json!("Normal"), Accepted),
        ("blend_mode", json!("Multiply"), Refused),
        ("blend_mode", json!(true), Invalid),
        (
            "frame_interpolation",
            json!({"kind":"FrameSampling"}),
            Accepted,
        ),
        (
            "frame_interpolation",
            json!({"kind":"FrameBlending"}),
            Refused,
        ),
        (
            "frame_interpolation",
            json!({"kind":"OpticalFlow"}),
            Refused,
        ),
        ("frame_interpolation", json!({"kind":"bad"}), Invalid),
        (
            "time_map",
            json!({"kind":"Curve","rate":{"num":1,"den":1}}),
            Refused,
        ),
        (
            "time_map",
            json!({"kind":"Affine","rate":{"num":1,"den":1}}),
            Accepted,
        ),
        ("time_map", json!({"kind":null}), Invalid),
        ("crop", json!({"x":0,"y":0,"w":0.0000001,"h":1}), Invalid),
        ("crop", json!({"x":0,"y":0,"w":1,"h":1,"extra":1}), Invalid),
    ] {
        let mut p = project();
        let case = format!("{field} {value}");
        params(&mut p)[field] = value;
        check(&p, outcome, &case);
    }
}

#[test]
fn static_images_still_require_valid_content_timing() {
    use Outcome::*;
    for (start, end, rate, outcome) in [
        (0, 1, 1, Accepted),
        (-1, 1, 1, Invalid),
        (1, 1, 1, Invalid),
        (1, 0, 1, Invalid),
        (0, 1, 0, Invalid),
    ] {
        let mut p = image_project();
        params(&mut p)["content_window"] = json!({"in_us":start,"out_us":end});
        params(&mut p)["time_map"] = json!({"kind":"Affine","rate":{"num":rate,"den":1}});
        check(&p, outcome, &format!("{start}..{end} rate {rate}"));
    }
}

#[test]
fn every_use_of_a_shared_media_entry_must_match_its_kind() {
    use Outcome::*;
    for (base, kind, outcome) in [
        (image_project(), "ImageOverlay", Accepted),
        (image_project(), "VideoClip", Refused),
        (project(), "VideoClip", Accepted),
        (project(), "ImageOverlay", Refused),
    ] {
        let mut p = paired(base);
        p["compositions"]["timeline"]["tracks"][0]["layers"][1]["params"]["kind"] = json!(kind);
        check(&p, outcome, kind);
    }
}

#[test]
fn malformed_paths_and_keys_are_invalid_and_unrepresentable_keys_are_refused() {
    use weftcut_video::description::{MAX_NODES, MAX_RESIDENT_KEYFRAMES};
    use Outcome::*;
    for (case, outcome) in [
        ("mixed position", Invalid),
        ("missing node id", Invalid),
        ("node mode", Invalid),
        ("path segment", Invalid),
        ("coordinate", Invalid),
        ("offset", Invalid),
        ("continue", Invalid),
        ("empty path", Invalid),
        ("long path", Invalid),
        ("linked", Invalid),
        ("empty keys", Invalid),
        ("tangent mode", Invalid),
        ("interp", Invalid),
        ("elastic", Invalid),
        ("duplicate key", Invalid),
        ("unordered", Invalid),
        ("coincident", Refused),
        ("long track", Refused),
    ] {
        let mut p = project();
        let t = &mut params(&mut p)["transform"];
        t["position"] = json!({"mode":"Path","path":{"nodes":[node()]},"progress":animation()});
        let pos = &mut t["position"];
        let path_node = &mut pos["path"]["nodes"][0];
        match case {
            "mixed position" => pos["x"] = json!({"mode":"Static","value":0}),
            "missing node id" => {
                path_node.as_object_mut().unwrap().remove("id");
            }
            "node mode" => path_node["tangent_mode"] = json!("bad"),
            "path segment" => path_node["segment"] = json!("bad"),
            "coordinate" => path_node["point"]["x"] = json!(1e8),
            "offset" => pos["progress"]["extrapolate"]["before"] = json!("Offset"),
            "continue" => pos["progress"]["extrapolate"]["after"] = json!("Continue"),
            "empty path" => pos["path"]["nodes"] = json!([]),
            "long path" => {
                pos["path"]["nodes"] = Value::Array(
                    (0..=MAX_NODES)
                        .map(|i| {
                            let mut n = node();
                            n["id"] = json!(i.to_string());
                            n
                        })
                        .collect(),
                )
            }
            "linked" => t["scale_linked"] = json!(1),
            "empty keys" => pos["progress"]["value"] = json!([]),
            "tangent mode" => pos["progress"]["value"][0]["out"]["mode"] = json!("bad"),
            "interp" => pos["progress"]["value"][0]["interp"] = json!("Linear"),
            "elastic" => {
                pos["progress"]["value"][0]["segment"] =
                    json!({"kind":"Elastic","dir":"Out","amplitude":0,"period":1})
            }
            "duplicate key" | "unordered" | "coincident" | "long track" => {
                let keys = pos["progress"]["value"].as_array_mut().unwrap();
                let count = if case == "long track" {
                    MAX_RESIDENT_KEYFRAMES
                } else {
                    1
                };
                for i in 1..=count {
                    let mut k = keys[0].clone();
                    if case != "duplicate key" {
                        k["id"] = json!(i.to_string());
                    }
                    if case == "coincident" {
                        keys[0]["time_fraction"] = json!({"num":1,"den":9007199254740991_i64});
                        k["time_fraction"] = json!({"num":1,"den":9007199254740990_i64});
                        keys[0]["t_us"] = json!(0);
                        k["t_us"] = json!(0);
                    } else if case != "unordered" {
                        k["t_us"] = json!(i + 1);
                    }
                    keys.push(k);
                }
            }
            _ => unreachable!(),
        }
        check(&p, outcome, case);
    }
}

#[test]
fn another_schema_and_an_unknown_transition_kind_are_refusals() {
    use Outcome::*;
    for (version, outcome) in [
        (json!(8), Accepted),
        (json!(7), Refused),
        (json!(9), Refused),
        (json!("8"), Invalid),
    ] {
        let mut p = project();
        p["schema_version"] = version.clone();
        check(&p, outcome, &format!("schema {version}"));
    }
    for (kind, outcome) in [
        (json!({"kind":"Wipe","direction":"left"}), Accepted),
        (json!({"kind":"Dissolve"}), Refused),
        (json!({"kind":7}), Invalid),
    ] {
        let mut p = paired(project());
        p["compositions"]["timeline"]["transitions"][0]["kind"] = kind.clone();
        check(&p, outcome, &format!("transition {kind}"));
    }
}

#[test]
fn explicit_decode_paths_apply_only_to_used_video() {
    let mut packet = project();
    let item = &mut packet["media_pool"]["bars"];
    item.as_object_mut().unwrap().remove("decode_path");
    assert!(matches!(
        crate::describe_with_explicit_paths(&packet, &Default::default(), |_| panic!("resolved before validation")),
        Err(Error::Invalid(s)) if s.contains("decode_path")
    ));
    packet["media_pool"]["unused"] = packet["media_pool"]["bars"].clone();
    packet["media_pool"]["bars"]["decode_path"] = json!({"lane":"sw"});
    let scene = crate::describe_with_explicit_paths(&packet, &Default::default(), |id| {
        assert_eq!(id, "bars");
        Ok("video.mp4".into())
    })
    .unwrap();
    assert_eq!(scene.media.len(), 1);
    let mut still = image_project();
    still["media_pool"]["bars"]
        .as_object_mut()
        .unwrap()
        .remove("decode_path");
    crate::describe_with_explicit_paths(&still, &Default::default(), |_| Ok("still.png".into()))
        .unwrap();
}

#[path = "picture_tests.rs"]
mod pictures;

#[test]
fn effects_drop_disabled_and_unknown_entries_and_sample_in_list_order() {
    use weftcut_video::{description::EffectKind::*, Snapshot};
    let mut p = project();
    let mut keys = animation();
    let mut end = keys["value"][0].clone();
    keys["value"][0]["t_us"] = json!(0);
    keys["value"][0]["value"] = json!(-80);
    end["id"] = json!("end");
    end["value"] = json!(40);
    end["t_us"] = json!(200_000);
    keys["value"].as_array_mut().unwrap().push(end);
    keys["extrapolate"]["after"] = json!("Offset");
    let mut empty = animation();
    empty["value"] = json!([]);
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["effects"] = json!([
        {"enabled":true,"kind":"highlights","params":{"amount":keys}},
        {"enabled":false,"kind":"blur"},
        {"enabled":true,"kind":"blur","params":{"strength":keys, "amount":"ignored"}},
        {"enabled":true,"kind":"blur","params":{"strength":empty}},
        {"enabled":true,"kind":"blur","params":{}},
        {"enabled":true,"kind":"blur"},
        {"enabled":false,"kind":"chromakey"},
        {"enabled":false,"kind":"sharpen"},
        {"enabled":false,"kind":"contrast","params":{"amount":"ignored"}},
        {"enabled":true,"kind":"future","params":"ignored"},
        {"enabled":true,"kind":"saturation","params":{"amount":{"mode":"Static","value":-150}}},
        {"enabled":true,"kind":"brightness","params":{"another":5}},
        {"enabled":true,"kind":"contrast","params":{"amount":empty}},
        {"enabled":true,"kind":"brightness"},
        {"enabled":true,"kind":"highlights","params":{"amount":null}},
    ]);
    let scene = describe(&p, &Default::default(), |_| Ok("clip".into())).unwrap();
    let snapshot = Snapshot::new(&scene).unwrap();
    for (time, amount) in [(100_000, -20.), (300_000, 100.)] {
        assert_eq!(
            snapshot.passes(time)[0].draws[0]
                .effects()
                .map(|(k, mut p)| (k, p.next().unwrap()))
                .collect::<Vec<_>>(),
            [
                (Highlights, amount),
                (Blur, amount),
                (Blur, 8.),
                (Blur, 8.),
                (Blur, 8.),
                (Saturation, -150.),
                (Brightness, 0.),
                (Contrast, 0.),
                (Brightness, 0.),
                (Highlights, 0.)
            ]
        );
    }
}

#[test]
fn sharpen_and_key_read_all_tracks_and_use_catalog_defaults() {
    use weftcut_video::{description::EffectKind::*, Snapshot};
    let mut p = project();
    let mut empty = animation();
    empty["value"] = json!([]);
    let names = [
        "keyR",
        "keyG",
        "keyB",
        "balance",
        "clipBlack",
        "clipWhite",
        "despill",
        "feather",
        "shrink",
        "viewMatte",
    ];
    let mut specified = json!({});
    let mut cleared = json!({});
    for (i, name) in names.iter().enumerate() {
        let mut keys = animation();
        let mut end = keys["value"][0].clone();
        keys["value"][0]["t_us"] = json!(0);
        keys["value"][0]["value"] = json!(0);
        end["id"] = json!("end");
        end["t_us"] = json!(200_000);
        end["value"] = json!(2 * (i + 1));
        keys["value"].as_array_mut().unwrap().push(end);
        specified[name] = keys;
        cleared[name] = empty.clone();
    }
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["effects"] = json!([
        {"kind":"sharpen","enabled":true,"params":{"amount":{"mode":"Static","value":138}}},
        {"kind":"chromakey","enabled":true,"params":specified},
        {"kind":"sharpen","enabled":true,"params":{"amount":empty}},
        {"kind":"chromakey","enabled":true,"params":cleared},
        {"kind":"chromakey","enabled":true},
    ]);
    let scene = describe(&p, &Default::default(), |_| Ok("clip".into())).unwrap();
    let snapshot = Snapshot::new(&scene).unwrap();
    let defaults = vec![0., 1., 0., 0.5, 0., 1., 1., 0., 0., 0.];
    assert_eq!(
        snapshot.passes(100_000)[0].draws[0]
            .effects()
            .map(|(k, p)| (k, p.collect::<Vec<_>>()))
            .collect::<Vec<_>>(),
        [
            (Sharpen, vec![138.]),
            (ChromaKey, (1..=10).map(|i| i as f32).collect()),
            (Sharpen, vec![0.]),
            (ChromaKey, defaults.clone()),
            (ChromaKey, defaults)
        ]
    );
}

#[test]
fn ignored_effects_leave_no_draw_or_storage_changes() {
    let plan = |p: &Value| {
        let scene = describe(p, &Default::default(), |_| Ok("clip".into())).unwrap();
        weftcut_video::Snapshot::new(&scene).unwrap()
    };
    let mut p = project();
    let plain = plan(&p);
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["effects"] =
        json!([{"kind":"brightness","enabled":false},{"kind":"future","enabled":true}]);
    let ignored = plan(&p);
    assert_eq!(ignored.demand().effect_bytes, 0);
    assert_eq!(ignored.demand().scene_bytes, plain.demand().scene_bytes);
    assert_eq!(ignored.demand().texture_bytes, plain.demand().texture_bytes);
    let passes = ignored.passes(0);
    assert_eq!(passes.len(), 1);
    assert_eq!(passes[0].draws.len(), 1);
    assert_eq!(
        passes[0].draws[0].params,
        plain.passes(0)[0].draws[0].params
    );
    assert_eq!(passes[0].draws[0].effects().len(), 0);
}

#[test]
fn probed_sampling_reaches_the_compiled_source_and_selects_playback_depth() {
    use weftcut_video::{
        description::{BitDepth::*, Chroma::*, YuvFormat},
        PlaneLayout, Snapshot,
    };

    for (chroma, depth, names) in [
        (Yuv420, Eight, "yuv420p yuvj420p nv12 nv21"),
        (Yuv422, Eight, "yuv422p yuvj422p nv16"),
        (Yuv440, Eight, "yuv440p yuvj440p"),
        (Yuv444, Eight, "yuv444p yuvj444p nv24 nv42"),
        (Yuv420, Nine, "yuv420p9le"),
        (Yuv422, Nine, "yuv422p9le"),
        (Yuv444, Nine, "yuv444p9le"),
        (Yuv420, Ten, "yuv420p10le p010le"),
        (Yuv422, Ten, "yuv422p10le p210le nv20le"),
        (Yuv440, Ten, "yuv440p10le"),
        (Yuv444, Ten, "yuv444p10le yuv444p10msble p410le"),
        (Yuv420, Twelve, "yuv420p12le p012le"),
        (Yuv422, Twelve, "yuv422p12le p212le"),
        (Yuv440, Twelve, "yuv440p12le"),
        (Yuv444, Twelve, "yuv444p12le yuv444p12msble p412le"),
        (Yuv420, Fourteen, "yuv420p14le"),
        (Yuv422, Fourteen, "yuv422p14le"),
        (Yuv444, Fourteen, "yuv444p14le"),
        (Yuv420, Sixteen, "yuv420p16le p016le"),
        (Yuv422, Sixteen, "yuv422p16le p216le"),
        (Yuv444, Sixteen, "yuv444p16le p416le"),
    ] {
        for name in names.split_whitespace() {
            let mut p = project();
            p["media_pool"]["bars"]["metadata"]["video"]["pix_fmt"] = name.into();
            let scene = describe(&p, &Default::default(), |_| Ok("clip.mov".into())).unwrap();
            let snapshot = Snapshot::new(&scene).unwrap();
            let source = &snapshot.clips()[0].source;
            assert_eq!(source.format, YuvFormat { chroma, depth }, "{name}");
            assert_eq!(source.full_range, name.contains("yuvj"), "{name}");
            let frame = source.planes();
            let expected = if depth == Eight {
                (PlaneLayout::Nv12, Some(8))
            } else {
                (PlaneLayout::I420p10, Some(10))
            };
            assert_eq!((frame.layout, frame.color.bits), expected, "{name}");
        }
    }
}

#[test]
fn refused_video_names_the_category_and_probe_value_before_path_resolution() {
    for (field, reason, names) in [
        ("color_transfer", "transfer", "gamma22"),
        (
            "pix_fmt",
            "alpha",
            "yuva420p yuva444p10le ayuv64le vuya uyva ya8 gbrap rgba bgra argb abgr",
        ),
        (
            "pix_fmt",
            "RGB",
            "rgb24 bgr24 gbrp10le 0rgb 0bgr x2rgb10le x2bgr10le",
        ),
        ("pix_fmt", "palette", "pal8"),
        ("pix_fmt", "gray", "gray gray16le monob"),
        ("pix_fmt", "big-endian", "yuv420p10be p010be"),
        (
            "pix_fmt",
            "unknown pixel format",
            "unrecognized yuv420p11le yuv444p10le-extra yuvj420p10le nv13 p010 yuv440p16le",
        ),
    ] {
        for name in names.split_whitespace() {
            let mut p = project();
            p["media_pool"]["bars"]["metadata"]["video"][field] = name.into();
            let Err(Error::Refused(detail)) =
                describe(&p, &Default::default(), |_| panic!("resolved {name}"))
            else {
                panic!("expected a refusal for {name}")
            };
            assert!(detail.contains(reason) && detail.contains(name), "{detail}");
        }
    }
}

#[test]
fn admitted_sdr_transfers_keep_the_display_referred_profile() {
    for transfer in [
        "bt709",
        "smpte170m",
        "iec61966-2-1",
        "bt2020-10",
        "bt2020-12",
    ] {
        let mut p = project();
        let v = &mut p["media_pool"]["bars"]["metadata"]["video"];
        v["pix_fmt"] = "yuv420p10le".into();
        v["color_transfer"] = transfer.into();
        let scene = describe(&p, &Default::default(), |_| Ok("clip.mp4".into())).unwrap();
        let snapshot = weftcut_video::Snapshot::new(&scene).unwrap();
        let frame = snapshot.clips()[0].source.planes();
        assert_eq!(frame.validate(), Ok(()));
        assert_eq!(
            frame.color.transfer,
            weftcut_video::description::Transfer::Bt1886
        );
    }
}

#[test]
fn hdr_tags_reach_both_plane_layouts_and_preserve_format_refusals() {
    use weftcut_video::description::Transfer;
    for (tag, transfer) in [("smpte2084", Transfer::Pq), ("arib-std-b67", Transfer::Hlg)] {
        let mut p = project();
        p["media_pool"]["bars"]["metadata"]["video"]["color_transfer"] = tag.into();
        for fmt in ["yuv420p", "yuv420p10le"] {
            p["media_pool"]["bars"]["metadata"]["video"]["pix_fmt"] = fmt.into();
            let scene = describe(&p, &Default::default(), |_| Ok("clip.mp4".into())).unwrap();
            let snapshot = weftcut_video::Snapshot::new(&scene).unwrap();
            let frame = snapshot.clips()[0].source.planes();
            assert_eq!(frame.color.transfer, transfer);
            assert_eq!(frame.validate(), Ok(()));
        }
        p["media_pool"]["bars"]["metadata"]["video"]["pix_fmt"] = "yuva420p10le".into();
        let Err(Error::Refused(reason)) = describe(&p, &Default::default(), |_| panic!()) else {
            panic!()
        };
        assert_eq!(reason, "video with alpha: yuva420p10le");
    }
}
