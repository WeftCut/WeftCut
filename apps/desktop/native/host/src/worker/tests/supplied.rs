use super::*;
use weftcut_video::{MAX_PICTURE_SIDE, STILL_BYTES, WORKING_BYTES};

fn refusal(app: &mut App, stage: Stage, expected: Refusal) {
    let command = stage.command;
    app.send(stage);
    let Message::Refused(r) = app.next(Kind::Refused).message else {
        panic!()
    };
    assert_eq!(r.scope.session, U(0));
    assert_eq!(r.command, command);
    assert_eq!(r.reason, Reason::Refused(expected));
    assert!(r.previous_scene_usable);
}

#[test]
fn supplied_failures_preserve_the_serving_pixels_and_next_command() {
    let mut config = launch(Mode::Viewer);
    let pixels = [255, 0, 0, 255, 0, 255, 0, 255];
    config.store_bytes = pixels.len() as u64;
    let (mut app, rx) = start(config, Arc::new(DecoderFactory::new(1).unwrap()));
    supply(&mut app, 9, 2, 1, &pixels, None);
    supply(&mut app, 9, 2, 1, &[0; 8], None);
    let mut preview = title(1, 9);
    preview.project["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"]["transform"]
        ["position"]["x"]["value"] = serde_json::json!(5.25);
    let serving = app.ready(preview);
    for (key, w, h, bytes, error) in [
        (10, 0, 1, 0, SupplyError::Empty),
        (11, 1, MAX_PICTURE_SIDE + 1, 0, SupplyError::Extent),
        (
            12,
            MAX_PICTURE_SIDE,
            MAX_PICTURE_SIDE,
            0,
            SupplyError::Bytes,
        ),
        (13, 2, 1, 7, SupplyError::Length),
        (14, 1, 1, 5, SupplyError::Length),
        (9, 1, 2, 8, SupplyError::Conflict),
        (15, 1, 1, 4, SupplyError::Full),
    ] {
        supply(&mut app, key, w, h, &pixels[..bytes], Some(error));
    }
    refusal(&mut app, title(2, 15), Refusal::MissingKeys(vec![U(15)]));
    let mut missing = title(3, 9);
    missing.pictures.clear();
    refusal(
        &mut app,
        missing,
        Refusal::MissingPictures(vec!["layer0".into()]),
    );
    let mut duplicate = title(4, 9);
    duplicate.pictures.push(duplicate.pictures[0].clone());
    app.send(duplicate);
    let Message::Invalid(i) = app.next(Kind::Invalid).message else {
        panic!()
    };
    assert!(matches!(i.error,Invalidity::Host(ref s) if s.contains("duplicate")));
    assert!(i.previous_scene_usable);
    app.send(Retain { keys: vec![] });
    supply(&mut app, 15, 2, 1, &[0; 8], None);
    refusal(&mut app, title(5, 9), Refusal::MissingKeys(vec![U(9)]));
    app.send(observe(serving, 1));
    let record = app.next(Kind::Picture);
    let mut expected = vec![0; 8 * 6 * 4];
    let offset = (3 * 8 + 3) * 4;
    expected[offset..offset + 8].copy_from_slice(&pixels);
    assert!(record.payload == expected);
    app.send(Park {
        command: U(1),
        target: ParkTarget::Scope(serving),
    });
    assert_eq!(app.ended(1).reason, Reason::Parked);
    app.next(Kind::Parked);
    done(app, rx);
}

#[test]
fn supplied_retention_is_independent_of_admission_and_stage_captures() {
    let mut config = launch(Mode::Viewer);
    config.store_bytes = 8;
    let (mut app, rx) = start(config, Arc::new(DecoderFactory::new(1).unwrap()));
    let blue = [0, 0, 255, 255];
    supply(&mut app, 1, 1, 1, &blue, None);
    supply(&mut app, 2, 1, 1, &blue, None);
    supply(&mut app, 3, 1, 1, &blue, Some(SupplyError::Full));
    app.send(Retain {
        keys: vec![U(2), U(3)],
    });
    supply(&mut app, 3, 1, 1, &blue, None);
    let mut one = title(1, 2);
    one.pictures[0].picture.as_mut().unwrap().width = 1;
    app.send(one);
    let Message::Planned(p) = app.next(Kind::Planned).message else {
        panic!()
    };
    assert_eq!(p.scene_bytes, U(STILL_BYTES + WORKING_BYTES));
    app.send(DenyPlan {
        scope: p.scope,
        command: p.command,
        request: p.request,
        plan: p.plan,
        reason: Denial::Bytes,
        detail: "full".into(),
    });
    app.next(Kind::Refused);
    assert_eq!(app.ended(1).reason, Reason::AdmissionDenied(Denial::Bytes));
    let mut s = title(2, 2);
    s.pictures[0].picture.as_mut().unwrap().width = 1;
    s.pictures.push(LayerPicture {
        layer_id: "unused".into(),
        picture: Some(Placement {
            width: 1,
            height: 1,
            key: U(3),
            frame: None,
        }),
    });
    app.send(s);
    let Message::Planned(p) = app.next(Kind::Planned).message else {
        panic!()
    };
    assert_eq!(p.scene_bytes, U(STILL_BYTES + WORKING_BYTES));
    app.send(Retain { keys: vec![U(3)] });
    supply(&mut app, 4, 1, 1, &[0; 4], None);
    app.send(app.grant(&p));
    app.next(Kind::Ready);
    app.send(observe(p.scope, 1));
    let bytes = app.next(Kind::Picture).payload;
    assert_eq!(
        bytes
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|c| **c == blue)
            .count(),
        1
    );
    refusal(&mut app, title(3, 1), Refusal::MissingKeys(vec![U(1)]));
    refusal(&mut app, title(4, 2), Refusal::MissingKeys(vec![U(2)]));
    app.send(Park {
        command: U(1),
        target: ParkTarget::Scope(p.scope),
    });
    assert_eq!(app.ended(2).reason, Reason::Parked);
    app.next(Kind::Parked);
    done(app, rx);
}

#[test]
fn supplied_scene_requests_only_drawn_keys_after_document_refusals() {
    use serde_json::json;
    let mut config = launch(Mode::Inspection);
    config.store_bytes = 16;
    config.limits.max_payload_bytes = U(0);
    let (mut app, rx) = start(config, Arc::new(DecoderFactory::new(1).unwrap()));
    let serving = app.ready(stage(1, 0));
    supply(&mut app, 8, 1, 1, &[0; 20], Some(SupplyError::Full));
    supply(&mut app, 8, 5, 1, &[0; 20], Some(SupplyError::Full));
    supply(&mut app, 7, 2, 1, &[0; 8], None);
    let mut s = title(2, 91);
    let base = &mut s.project["compositions"]["timeline"]["tracks"][0]["layers"];
    let mut layers = vec![];
    for (id, key) in [
        ("later", 91),
        ("first", 2),
        ("middle", 12),
        ("repeat", 2),
        ("held", 7),
        ("hidden", 21),
    ] {
        let mut l = base[0].clone();
        l["enabled"] = json!(id != "hidden");
        l["id"] = json!(id);
        layers.push(l);
        let mut binding = s.pictures[0].clone();
        binding.layer_id = id.into();
        binding.picture.as_mut().unwrap().key = U(key);
        s.pictures.push(binding);
    }
    s.pictures.remove(0);
    *base = json!(layers);
    refusal(
        &mut app,
        s.clone(),
        Refusal::MissingKeys(vec![U(2), U(12), U(91)]),
    );
    s.command = U(3);
    let held = s.pictures[4].picture.as_mut().unwrap();
    (held.width, held.height) = (1, 2);
    refusal(&mut app, s.clone(), Refusal::PictureExtent(U(7)));
    s.command = U(4);
    s.pictures.remove(0);
    refusal(
        &mut app,
        s.clone(),
        Refusal::MissingPictures(vec!["later".into()]),
    );
    s.command = U(5);
    s.project["compositions"]["timeline"]["tracks"][0]["layers"][1]["effects"] = json!([{}]);
    app.send(s);
    let Message::Refused(answer) = app.next(Kind::Refused).message else {
        panic!()
    };
    assert!(
        matches!(&answer.reason, Reason::Refused(Refusal::Other(detail)) if detail.contains("effects") && detail.contains("first"))
    );
    app.send(observe(serving, 1));
    app.next(Kind::Inspection);
    app.send(Park {
        command: U(1),
        target: ParkTarget::Scope(serving),
    });
    app.ended(1);
    app.next(Kind::Parked);
    done(app, rx);
}

#[test]
fn supplied_plan_reports_the_peak_and_requests_use_the_addressed_stage_capture() {
    use serde_json::json;
    let mut config = launch(Mode::Viewer);
    config.store_bytes = 16;
    let (mut app, rx) = start(config, Arc::new(DecoderFactory::new(1).unwrap()));
    let red = [255, 0, 0, 255].repeat(2);
    let green = [0, 255, 0, 255].repeat(2);
    supply(&mut app, 1, 2, 1, &red, None);
    supply(&mut app, 2, 2, 1, &green, None);
    let window = worker::convert::PICTURE_WINDOW;
    let distance = i64::from(window.lead) + i64::from(window.behind);
    let unit = 100_000;
    for (command, start, simultaneous) in [(1, distance, 2), (2, distance + 1, 1)] {
        if command == 2 {
            app.send(Retain { keys: vec![U(2)] });
            supply(&mut app, 3, 2, 1, &red, None);
        }
        let mut s = title(command, if command == 1 { 1 } else { 3 });
        let root = &mut s.project["compositions"]["timeline"];
        root["fps"]["num"] = json!(10);
        root["duration_us"] = json!((start + 1) * unit);
        let layers = &mut root["tracks"][0]["layers"];
        layers[0]["t_end_us"] = json!(unit);
        let mut next = layers[0].clone();
        next["id"] = json!("next");
        next["t_start_us"] = json!(start * unit);
        next["t_end_us"] = json!((start + 1) * unit);
        layers.as_array_mut().unwrap().push(next);
        let mut binding = s.pictures[0].clone();
        binding.layer_id = "next".into();
        binding.picture.as_mut().unwrap().key = U(2);
        s.pictures.push(binding);
        app.send(s);
        let Message::Planned(p) = app.next(Kind::Planned).message else {
            panic!()
        };
        assert_eq!(
            p.scene_bytes,
            U(simultaneous * 2 * (STILL_BYTES + WORKING_BYTES))
        );
        app.send(app.grant(&p));
        if command == 2 {
            assert_eq!(app.ended(1).reason, Reason::Replaced);
        }
        app.next(Kind::Ready);
        if command == 2 {
            app.send(Retain { keys: vec![] });
            supply(&mut app, 2, 2, 1, &red, None);
            let mut sample = observe(p.scope, 1);
            sample.audible_us = I(start * unit);
            app.send(sample);
            let pixels = app.next(Kind::Picture).payload;
            assert!(pixels.windows(green.len()).any(|pair| pair == green));
            app.send(Park {
                command: U(1),
                target: ParkTarget::Scope(p.scope),
            });
            assert_eq!(app.ended(2).reason, Reason::Parked);
            app.next(Kind::Parked);
        }
    }
    done(app, rx);
}
