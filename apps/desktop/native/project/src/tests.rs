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
    let described = describe(&packet, |_| Ok("source.mp4".into())).unwrap();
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
    let described = describe(&packet, |_| Ok("source.mp4".into())).unwrap();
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
    let error = describe(project, |_| Ok("source.png".into()))
        .err()
        .unwrap();
    assert!(matches!(error, Error::Refused(_)), "{path}: {error}");
}

#[test]
fn unknown_visual_layer_kind_is_a_refusal() {
    let mut p = project();
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"]["kind"] = json!("Text");
    refused(&p, "unknown visual layer kind");
}

#[test]
fn effects_are_a_refusal() {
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
        let description = describe(project, |_| Ok("source.mp4".into())).unwrap();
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
    let error = describe(&p, |_| Ok("source.gif".into())).err().unwrap();
    assert!(matches!(error, Error::Refused(_)), "still format: {error}");
}

#[test]
fn clip_whose_media_is_not_video_is_a_refusal() {
    let mut p = project();
    p["media_pool"]["bars"]["kind"] = json!("Image");
    refused(&p, "clip media kind");
}

#[test]
fn missing_media_reference_is_a_refusal() {
    let mut p = project();
    p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"]["media"] = json!("missing");
    refused(&p, "missing media reference");
}

#[test]
fn missing_composition_reference_is_a_refusal() {
    let mut p = project();
    let params = &mut p["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"];
    params["kind"] = json!("CompositionRef");
    params["composition"] = json!("missing");
    refused(&p, "missing composition reference");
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
    let error = describe(&p, |_| Ok("source.png".into())).err().unwrap();
    assert!(matches!(error, Error::Invalid(_)), "broken packet: {error}");
}
