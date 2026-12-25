use super::{
    animation::{animated, color},
    invalid, refused,
    wire::*,
    Result,
};
use weftcut_video::description::{Animated, EdgeMotion, Fade};

pub(super) fn motion(p: Record<'_>, id: &str, duration: f64) -> Result<EdgeMotion> {
    let intro = p.nullable("intro", text)?;
    let outro = p.nullable("outro", text)?;
    for (field, preset) in [("intro", intro), ("outro", outro)] {
        match preset {
            None | Some("FadeIn" | "FadeOut" | "SlideUp" | "SlideDown") => (),
            Some("Typewriter") if field == "outro" => (),
            Some(name) => return Err(refused(format!("unsupported {field} {name} on {id}"))),
        }
    }
    if let Animated::Keyframed(keys, _) = animated(p.object("color")?, color)? {
        if keys.is_empty() {
            return Err(invalid("empty color keys"));
        }
        if keys.windows(2).any(|pair| pair[0].value != pair[1].value) {
            return Err(refused(format!("animated color on {id}")));
        }
    }
    let size = if [intro, outro]
        .into_iter()
        .any(|v| matches!(v, Some("SlideUp" | "SlideDown")))
    {
        p.object("font")?.number("size_px")?
    } else {
        0.
    };
    Ok(presets(intro, outro, size, duration))
}

// Keep timing and travel in sync with src/shared/textAnimation.ts. Its FadeOut
// entrance fades in, while FadeIn and Typewriter exits do nothing.
fn presets(intro: Option<&str>, outro: Option<&str>, size: f64, duration: f64) -> EdgeMotion {
    let span_us = 400_000_f64.min(duration / 3.);
    let fade = |offset| Some(Fade { span_us, offset });
    let travel = size * 0.5;
    let offset = |preset, up: f64, entrance: bool| match preset {
        Some("SlideUp") => fade(up),
        Some("SlideDown") => fade(-up),
        Some("FadeOut") => fade(0.),
        Some("FadeIn") if entrance => fade(0.),
        _ => None,
    };
    EdgeMotion {
        entrance: offset(intro, travel, true),
        exit: offset(outro, -travel, false),
    }
}

#[test]
fn shipped_fades_and_slides() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("../tests/textAnimation.json")).unwrap();
    for c in cases.as_array().unwrap() {
        let params = serde_json::json!({
            "intro":c["intro"], "outro":c["outro"], "font":{"size_px":c["size"]},
            "color":{"mode":"Static","value":{"r":0,"g":0,"b":0,"a":255}}
        });
        let motion = motion(
            record(&params).unwrap(),
            "cue",
            c["duration"].as_f64().unwrap(),
        )
        .unwrap();
        for row in c["samples"].as_array().unwrap() {
            let (opacity, dy) =
                motion.sample(row[0].as_f64().unwrap(), c["duration"].as_f64().unwrap());
            assert!(
                (opacity - row[1].as_f64().unwrap()).abs() < 1e-10,
                "{c} {row}"
            );
            assert!((dy - row[2].as_f64().unwrap()).abs() < 1e-10, "{c} {row}");
        }
    }
}
