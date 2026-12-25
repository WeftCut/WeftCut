use super::*;
use crate::{describe_with_explicit_paths, Pictures};
use std::{num::NonZeroU16, sync::Arc};
use weftcut_video::{description::*, Snapshot};

fn title(id: &str) -> Value {
    let mut l = project()["compositions"]["timeline"]["tracks"][0]["layers"][0].take();
    l["id"] = json!(id);
    l["t_start_us"] = json!(100_000);
    l["t_end_us"] = json!(1_300_000);
    l["params"] = json!({"kind":"Text","transform":l["params"]["transform"],"opacity":l["params"]["opacity"],
        "color":{"mode":"Static","value":{"r":1,"g":2,"b":3,"a":4}}});
    l
}

fn raster() -> PictureSource {
    PictureSource {
        key: 7,
        extent: (4, 2),
        frame: Some(AnchorFrame {
            origin: [-1., 0.5],
            size: [8., 4.],
        }),
    }
}

fn group(id: &str) -> Value {
    let mut g = project()["compositions"]["timeline"]["tracks"][0]["layers"][0].take();
    g["id"] = json!(id);
    g["params"]["kind"] = json!("CompositionRef");
    g["params"]["composition"] = json!("child");
    g["t_start_us"] = json!(200_000);
    g["t_end_us"] = json!(1_600_000);
    g["params"]["src_out_us"] = json!(1_400_000);
    g
}

fn document(layers: Value) -> Value {
    let mut p = project();
    p["compositions"]["timeline"]["tracks"][0]["layers"] = layers;
    p
}

fn bindings(layers: [(String, Option<PictureSource>); 1]) -> Pictures {
    Pictures {
        layers: layers.into(),
        ..Default::default()
    }
}

fn snapshot(p: &Value, supplied: &Pictures) -> Snapshot {
    let scene = describe_with_explicit_paths(p, supplied, |_| panic!("unexpected file")).unwrap();
    Snapshot::with_pictures(
        &scene,
        NonZeroU16::MIN,
        &[(7, Arc::new(vec![0; 32]))].into(),
    )
    .unwrap()
}

#[test]
fn missing_is_the_sorted_reachable_set_and_empty_is_an_explicit_decision() {
    let mut hidden = title("hidden");
    hidden["enabled"] = json!(false);
    let mut root = document(json!([
        title("z"),
        group("g"),
        group("again"),
        hidden,
        title("blank")
    ]));
    root["compositions"]["timeline"]["tracks"]
        .as_array_mut()
        .unwrap()
        .push(json!({"enabled":false,"layers":[title("disabled")]}));
    root["compositions"]["child"] =
        document(json!([title("a"), title("c")]))["compositions"]["timeline"].take();
    root["compositions"]["orphan"] =
        document(json!([title("orphan")]))["compositions"]["timeline"].take();
    let mut pictures = bindings([("blank".into(), None)]);
    for result in [
        describe(&root, &pictures, |_| panic!()),
        describe_with_explicit_paths(&root, &pictures, |_| panic!()),
    ] {
        let Err(Error::MissingPictures(ids)) = result else {
            panic!("missing set")
        };
        assert_eq!(ids, ["a", "c", "z"]);
    }
    for id in ["z", "a", "c"] {
        pictures.layers.insert(id.into(), Some(raster()));
    }
    let before = snapshot(&root, &pictures);
    for id in ["g", "disabled", "hidden", "orphan", "gone"] {
        pictures.layers.insert(
            id.into(),
            Some(PictureSource {
                key: 99,
                extent: (0, 0),
                frame: None,
            }),
        );
    }
    let after = snapshot(&root, &pictures);
    assert_eq!(before.demand().scene_bytes, after.demand().scene_bytes);
    assert_eq!(
        after
            .passes(400_000)
            .iter()
            .map(|pass| pass.draws.len())
            .collect::<Vec<_>>(),
        [2, 2, 3]
    );
}

fn keys(a: Value, b: Value) -> Value {
    let mut track = animation();
    let mut second = track["value"][0].clone();
    track["value"][0]["t_us"] = json!(0);
    track["value"][0]["value"] = a;
    second["t_us"] = json!(400_000);
    second["id"] = json!("end");
    second["value"] = b;
    track["value"].as_array_mut().unwrap().push(second);
    track
}

#[test]
fn text_tracks_follow_the_same_local_clock_in_root_and_group() {
    let mut l = title("cue");
    let p = &mut l["params"];
    p["opacity"] = keys(json!(0.25), json!(0.75));
    p["intro"] = json!("SlideUp");
    p["outro"] = json!("SlideDown");
    p["font"] = json!({"size_px":48});
    p["box_w"] = json!(990);
    let t = &mut p["transform"];
    t["position"]["x"] = keys(json!(8), json!(16));
    t["position"]["y"] = keys(json!(20), json!(28));
    t["scale_x"] = keys(json!(1), json!(2));
    t["scale_y"] = keys(json!(2), json!(4));
    t["rotation_deg"] = keys(json!(0), json!(180));
    t["anchor_x"] = keys(json!(0), json!(0.5));
    t["anchor_y"] = keys(json!(0.5), json!(1));
    let mut root = document(json!([l]));
    let mut nested = document(json!([group("group")]));
    nested["compositions"]["child"] = root["compositions"]["timeline"].take();
    let mut pictures = bindings([("cue".into(), Some(raster()))]);
    let direct = snapshot(&document(json!([l])), &pictures);
    let indirect = snapshot(&nested, &pictures);
    for time in [100_000, 300_000, 500_000, 1_100_000] {
        let d = direct.passes(time)[0].draws[0].params;
        assert_eq!(indirect.passes(time + 200_000)[0].draws[0].params, d);
        match time {
            100_000 => assert_eq!((d.position, d.alpha), ([8., 44.], 0.)),
            300_000 => {
                assert_eq!(d.position, [12., 27.]);
                assert_eq!(d.extent, [6., 6.]);
                assert_eq!(d.anchor, [0.25, 1.75]);
                assert_eq!(d.alpha, 0.5 * 0.875);
                assert!(d.rotation[0].abs() < 1e-6);
                assert_eq!(d.rotation[1], 1.);
            }
            500_000 => assert_eq!((d.position, d.alpha), ([16., 28.], 0.75)),
            _ => assert_eq!((d.position, d.alpha), ([16., 31.], 0.75 * 0.875)),
        }
    }
    let mut path = title("cue");
    path["params"]["transform"]["position"] =
        json!({"mode":"Path","path":{"nodes":[node()]},"progress":{"mode":"Static","value":0}});
    let d = snapshot(&document(json!([path])), &pictures).passes(300_000)[0].draws[0].params;
    assert_eq!(d.position, [37., 9.]);
    assert_eq!(d.anchor, [-0.25, 0.25]);
    pictures.snap_at_rest = true;
    let d = snapshot(&document(json!([path])), &pictures).passes(300_000)[0].draws[0].params;
    assert_eq!(d.position, [38., 9.]);
    assert_eq!(d.anchor, [0.; 2]);
}

#[test]
fn changing_rasters_win_over_missing_even_with_an_empty_decision() {
    let mut l = title("changing");
    let color = l["params"]["color"]["value"].clone();
    l["params"]["color"] = keys(color.clone(), color);
    let supplied = bindings([("changing".into(), Some(raster()))]);
    snapshot(&document(json!([l])), &supplied);
    let mut single = l.clone();
    single["params"]["color"]["value"]
        .as_array_mut()
        .unwrap()
        .pop();
    snapshot(&document(json!([single])), &supplied);
    for feature in ["Typewriter", "color"] {
        let mut bad = l.clone();
        if feature == "Typewriter" {
            bad["params"]["intro"] = json!(feature);
        } else {
            bad["params"]["color"]["value"][1]["value"]["a"] = json!(5);
        }
        for pictures in [
            Pictures::default(),
            supplied.clone(),
            bindings([("changing".into(), None)]),
        ] {
            let p = document(json!([title("missing"), bad]));
            let Err(Error::Refused(reason)) = describe(&p, &pictures, |_| panic!()) else {
                panic!("expected refusal")
            };
            assert!(
                reason.contains("changing") && reason.contains(feature),
                "{reason}"
            );
        }
    }
    single["params"]["color"]["value"] = json!([]);
    assert!(matches!(
        describe(&document(json!([single])), &supplied, |_| panic!()),
        Err(Error::Invalid(_))
    ));
}

#[test]
fn picture_refusals_precede_missing_and_empty_decisions() {
    for (field, value, feature) in [
        ("blend_mode", json!("Multiply"), "blend_mode"),
        ("effects", json!([{}]), "effects"),
        ("intro", json!("Spin"), "Spin"),
        ("outro", json!("Blink"), "Blink"),
        ("intro", json!(""), "intro"),
        ("outro", json!(""), "outro"),
    ] {
        let mut l = title("title");
        if field == "effects" {
            l[field] = value;
        } else {
            l["params"][field] = value;
        }
        for supplied in [
            Pictures::default(),
            bindings([("title".into(), None)]),
            bindings([("title".into(), Some(raster()))]),
        ] {
            assert!(
                matches!(describe(&document(json!([l])), &supplied, |_| panic!()), Err(Error::Refused(s)) if s.contains(feature) && s.contains("title")),
                "{field}"
            );
        }
    }
}

#[test]
fn text_uses_the_trimmed_interval_and_ignores_typewriter_outro() {
    let mut l = title("trim");
    l["t_end_us"] = json!(400_000);
    l["params"]["intro"] = json!("FadeIn");
    l["params"]["outro"] = json!("Typewriter");
    l["params"]["blend_mode"] = json!("Normal");
    l["effects"] = json!([]);
    let mut doc = document(json!([l]));
    doc["compositions"]["timeline"]["fps"]["num"] = json!(20);
    let s = snapshot(&doc, &bindings([("trim".into(), Some(raster()))]));
    assert_eq!(s.passes(150_000)[0].draws[0].params.alpha, 0.875);
    assert_eq!(s.passes(350_000)[0].draws[0].params.alpha, 1.);
}
