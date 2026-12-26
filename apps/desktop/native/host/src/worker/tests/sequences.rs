use super::*;
use serde_json::json;
use std::{fs, path::PathBuf};
use weftcut_motif_frame::encode;
use weftcut_video::RGBA8_BYTES;

struct Store(PathBuf);
impl Store {
    fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        loop {
            let i = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!("stored-{}-{i}", std::process::id()));
            match fs::create_dir(&path) {
                Ok(()) => return Self(path),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("{e}"),
            }
        }
    }
    fn frame(&self, n: u32) -> PathBuf {
        self.0.join(format!("{n}.wfrm"))
    }
    fn write(&self, n: u32, rgba: [u8; 4]) {
        fs::write(self.frame(n), encode((8, 8), &rgba.repeat(64)).unwrap()).unwrap();
    }
    fn stage(&self) -> Stage {
        let mut s = title(1, 0);
        s.pictures.clear();
        let c = &mut s.project["compositions"]["timeline"];
        c["height"] = json!(8);
        c["fps"]["num"] = json!(10);
        c["duration_us"] = json!(100_000_000);
        let l = &mut c["tracks"][0]["layers"][0];
        l["t_end_us"] = json!(100_000_000);
        l["params"]["kind"] = json!("Motif");
        let t = &mut l["params"]["transform"];
        t["position"]["x"]["value"] = json!(4);
        t["position"]["y"]["value"] = json!(2);
        s.sequences.push(LayerSequence {
            layer_id: "layer0".into(),
            sequence: Some(Sequence {
                key: U(73),
                directory: self.0.to_str().unwrap().into(),
                width: 8,
                height: 8,
                frames: 1,
                grid: Rate { num: 10, den: 1 },
                start_us: Offset {
                    num: I(0),
                    den: U(1),
                },
                rate: Speed {
                    num: U(1),
                    den: U(1),
                },
            }),
        });
        s
    }
}
impl Drop for Store {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn pixels(app: &mut App, scope: Scope) -> Vec<u8> {
    let r = app.next(Kind::Picture);
    let Message::Picture(p) = r.message else {
        panic!()
    };
    assert_eq!(p.scope, scope);
    app.send(release(scope, p.publication));
    r.payload
}

#[test]
fn sequence_reads_the_requested_scale_and_places_it_over_the_logical_rectangle() {
    let store = Store::new();
    let rgba: Vec<_> = (0..64)
        .flat_map(|i| [if i % 4 == 0 { 240 } else { 0 }, 80, 16, 255])
        .collect();
    let encoded = encode((8, 8), &rgba).unwrap();
    fs::write(store.frame(4), &encoded).unwrap();
    for div in [1u16, 2, 4] {
        let mut s = store.stage();
        let seq = s.sequences[0].sequence.as_mut().unwrap();
        seq.frames = 1000;
        s.project["compositions"]["timeline"]["tracks"][0]["layers"][0]["t_end_us"] =
            json!(200_000);
        store.write(1, [0; 4]);
        seq.grid = Rate { num: 20, den: 1 };
        seq.rate = Speed {
            num: U(4),
            den: U(3),
        };
        seq.start_us = Offset {
            num: I(200_000),
            den: U(3),
        };
        s.render_divisor = div.try_into().unwrap();
        let (mut app, rx) = real(Mode::Viewer);
        let (s_policy_lead, s_policy_behind) = (s.policy.picture_lead, s.policy.picture_behind);
        app.send(s);
        let Message::Planned(q) = app.next(Kind::Planned).message else {
            panic!()
        };
        let side = 8 / u64::from(div);
        assert_eq!(q.scene_bytes, U(side * side * 2 * RGBA8_BYTES));
        let seq = q.sequences.as_ref().unwrap();
        assert_eq!(seq.picture_bytes, q.scene_bytes);
        assert_eq!(
            (seq.picture_lead, seq.picture_behind),
            (s_policy_lead, s_policy_behind)
        );
        assert_eq!(
            seq.layers,
            [SequenceLayer {
                layer_id: "layer0".into(),
                key: U(73),
                width: 8,
                height: 8,
                frames: 1000
            }]
        );
        app.send(app.grant(&q));
        app.next(Kind::Ready);
        app.send(Observe {
            audible_us: I(100_000),
            ..observe(q.scope, 1)
        });
        let expected =
            weftcut_motif_frame::read_scaled(&encoded[..], (8, 8), div.into(), || false).unwrap();
        assert_eq!(pixels(&mut app, q.scope), expected);
        supplied::park(&mut app, q.scope);
        done(app, rx);
    }
}

#[test]
fn sequence_absence_names_the_exact_layer_and_frame_on_seek_and_play() {
    for playing in [false, true] {
        for case in ["missing", "unreadable", "truncated", "size", "checksum"] {
            let store = Store::new();
            store.write(0, [255, 0, 0, 255]);
            let bad = store.frame(1);
            store.write(1, [1; 4]);
            let mut s = store.stage();
            s.render_divisor = 4.try_into().unwrap();
            s.sequences[0].sequence.as_mut().unwrap().frames = 2;
            let (mut app, rx) = real(Mode::Viewer);
            let scope = app.ready(s);
            match case {
                "missing" => fs::remove_file(bad).unwrap(),
                "unreadable" => {
                    fs::remove_file(&bad).unwrap();
                    fs::create_dir(bad).unwrap();
                }
                "truncated" => fs::write(bad, b"WCMFRM03").unwrap(),
                "size" => fs::write(bad, encode((7, 8), &[0; 7 * 8 * 4]).unwrap()).unwrap(),
                _ => {
                    let mut file = encode((8, 8), &[1; 256]).unwrap();
                    *file.last_mut().unwrap() ^= 1;
                    fs::write(bad, file).unwrap();
                }
            }

            app.send(observe(scope, 1));
            assert_eq!(pixels(&mut app, scope), [255, 0, 0, 255].repeat(4));
            app.send(Observe {
                playing,
                audible_us: I(if playing { 0 } else { 100_000 }),
                ..observe(scope, 2)
            });
            if playing {
                assert_eq!(pixels(&mut app, scope), [255, 0, 0, 255].repeat(4));
            }
            let expected = Reason::Refused(absent(&[(1, 2)]));
            assert_eq!(app.ended(1).reason, expected, "{case}, playing {playing}");
            if case == "missing" {
                app.send(revision_with_frames(&store, 2, 2));
                let Message::Refused(r) = app.next(Kind::Refused).message else {
                    panic!()
                };
                assert_eq!(r.scope.session, U(0));
                assert_eq!(r.reason, expected);
            }
            done(app, rx);
        }
    }
}

#[test]
fn sequence_seek_discards_inflight_and_queued_reads_without_the_producer_waiting() {
    let store = Store::new();
    let mut s = revision_with_frames(&store, 1, 20);
    let (lead, behind) = (3, 1);
    s.policy.picture_lead = lead;
    s.policy.picture_behind = behind;
    for i in 0..=19 {
        store.write(i, [0, i as u8, 0, 255]);
    }
    let mut config = launch(Mode::Viewer);
    config.store_bytes = 8 * 8 * 4;
    let limit = config.store_bytes;
    let (gate, block) = Gate::at(Point::Reading(0));
    let (tx, events) = mpsc::channel();
    let (mut app, rx) = controlled(
        config,
        vec![
            Arc::new(move |p| {
                let _ = tx.send(p);
            }),
            block,
        ],
    );
    app.send(s);
    let Message::Planned(plan) = app.next(Kind::Planned).message else {
        panic!()
    };
    let policy = plan.sequences.as_ref().unwrap();
    assert_eq!((policy.picture_lead, policy.picture_behind), (lead, behind));
    assert_eq!(
        policy.picture_bytes,
        U((u64::from(1 + lead + behind) + 1) * 8 * 8 * RGBA8_BYTES)
    );
    let scope = plan.scope;
    app.send(app.grant(&plan));
    app.next(Kind::Ready);
    app.send(observe(scope, 1));
    gate.wait();
    app.send(Observe {
        audible_us: I(1_000_000),
        ..observe(scope, 2)
    });
    while events.recv_timeout(WATCH).unwrap() != Point::Queued(10 + lead) {}
    gate.open();
    let record = app.next(Kind::Picture);
    assert_eq!(record.payload, [0, 10, 0, 255].repeat(64));
    let Message::Picture(cold) = record.message else {
        panic!()
    };
    let inputs = cold.inputs.unwrap();
    assert_eq!((inputs.drawn, inputs.hits), (1, 0));
    assert!(!inputs.overflow);
    let arrival = inputs
        .arrivals
        .iter()
        .flatten()
        .find(|a| a.frame == 10)
        .unwrap();
    assert_eq!(
        (arrival.key, arrival.first_use, arrival.margin),
        (U(73), U(10), I(0))
    );
    let file = arrival.file.as_ref().unwrap();
    assert!(
        file.wait_us.0 > 0,
        "queued while the reader was blocked on frame zero"
    );
    assert!(arrival.total_us.0 >= file.wait_us.0 + file.read_us.0 + arrival.upload_us.0);
    app.send(release(scope, cold.publication));
    app.send(Observe {
        audible_us: I(1_100_000),
        ..observe(scope, 3)
    });
    assert_eq!(pixels(&mut app, scope), [0, 11, 0, 255].repeat(64));
    let mut reads = vec![];
    let mut sizes = vec![];
    let expected: Vec<_> = (10..=11 + lead).collect();
    while sizes.len() < expected.len() {
        match events.recv_timeout(WATCH).unwrap() {
            Point::Reading(n) => reads.push(n),
            Point::Stored(n) => sizes.push(n),
            _ => {}
        }
    }
    assert_eq!(reads, expected);
    assert_eq!(sizes, vec![limit; expected.len()]);
    app.send(Observe {
        audible_us: I(1_000_000),
        ..observe(scope, 4)
    });
    let Message::Picture(warm) = app.next(Kind::Picture).message else {
        panic!()
    };
    let inputs = warm.inputs.unwrap();
    assert_eq!((inputs.drawn, inputs.hits), (1, 1));
    assert!(inputs.peak >= inputs.drawn);
    assert!(inputs.arrivals.iter().flatten().all(|a| a.frame != 10));
    app.send(release(scope, warm.publication));
    supplied::park(&mut app, scope);
    done(app, rx);
}

#[test]
fn picture_publication_marks_a_truncated_batch_on_the_wire() {
    let store = Store::new();
    let frames = (e::ARRIVAL_LIMIT + 1) as u32;
    let mut stage = revision_with_frames(&store, 1, frames);
    let layers = stage.project["compositions"]["timeline"]["tracks"][0]["layers"]
        .as_array_mut()
        .unwrap();
    let template = layers.pop().unwrap();
    let binding = stage.sequences.pop().unwrap();
    // Each layer draws a different frame at time zero, so every upload must
    // precede the first publication regardless of reader scheduling.
    for frame in 0..frames {
        store.write(frame, [0, 0, 0, 255]);
        let mut layer = template.clone();
        let mut placement = binding.clone();
        placement.layer_id = format!("layer{frame}");
        layer["id"] = json!(placement.layer_id);
        layer["t_end_us"] = json!(100_000);
        placement.sequence.as_mut().unwrap().start_us.num = I(i64::from(frame) * 100_000);
        layers.push(layer);
        stage.sequences.push(placement);
    }

    let (mut app, rx) = real(Mode::Viewer);
    let scope = app.ready(stage);
    app.send(observe(scope, 1));
    let Message::Picture(picture) = app.next(Kind::Picture).message else {
        panic!()
    };
    let inputs = picture.inputs.unwrap();
    assert_eq!(inputs.drawn, frames);
    assert_eq!(inputs.arrivals.iter().flatten().count(), e::ARRIVAL_LIMIT);
    assert!(inputs.overflow);
    app.send(release(scope, picture.publication));
    supplied::park(&mut app, scope);
    done(app, rx);
}

#[test]
fn sequence_reupload_from_packed_rows_has_no_reader_interval() {
    let store = Store::new();
    store.write(0, [255, 0, 0, 255]);
    store.write(1, [0, 0, 255, 255]);
    let s = revision_with_frames(&store, 1, 2);
    let mut config = launch(Mode::Viewer);
    config.store_bytes = 2 * 8 * 8 * 4;
    let (mut app, rx) = controlled(config, vec![]);
    let scope = app.ready(s);
    for (epoch, frame) in [(1, 0), (2, 1), (3, 0)] {
        app.send(Observe {
            audible_us: I(100_000 * frame),
            ..observe(scope, epoch)
        });
        let Message::Picture(picture) = app.next(Kind::Picture).message else {
            panic!()
        };
        let inputs = picture.inputs.unwrap();
        assert_eq!((inputs.drawn, inputs.hits, inputs.peak), (1, 0, 1));
        let mut arrivals = inputs.arrivals.iter().flatten();
        let arrival = arrivals.next().unwrap();
        assert!(arrivals.next().is_none());
        assert_eq!(arrival.frame, frame as u32);
        assert_eq!(arrival.file.is_some(), epoch < 3);
        app.send(release(scope, picture.publication));
    }
    supplied::park(&mut app, scope);
    done(app, rx);
}

#[test]
fn sequence_and_title_share_the_cache_budget_but_never_a_texture() {
    let store = Store::new();
    store.write(0, [255, 0, 0, 255]);
    store.write(1, [0, 0, 255, 255]);
    let mut s = revision_with_frames(&store, 1, 2);
    let mut title = title(1, 0);
    let mut layer = title.project["compositions"]["timeline"]["tracks"][0]["layers"][0].take();
    layer["id"] = json!("cue");
    s.project["compositions"]["timeline"]["tracks"][0]["layers"]
        .as_array_mut()
        .unwrap()
        .push(layer);
    title.pictures[0].layer_id = "cue".into();
    s.pictures = title.pictures;
    let mut config = launch(Mode::Viewer);
    config.store_bytes = 8 * 8 * 4 + 8;
    let (tx, events) = mpsc::channel();
    let (mut app, rx) = controlled(
        config,
        vec![Arc::new(move |p| {
            if let Point::Reading(n) = p {
                tx.send(n).unwrap()
            }
        })],
    );
    let scope = app.ready(s);
    for (epoch, frame) in [(1, 0), (2, 0), (3, 1), (4, 0)] {
        app.send(Observe {
            audible_us: I(100_000 * frame),
            ..observe(scope, epoch)
        });
        if epoch == 1 {
            let q = request(&mut app);
            assert_eq!(q.key, U(0));
            answer_picture(&app, &q, &[0, 255, 0, 255].repeat(2));
        }
        let got = pixels(&mut app, scope);
        assert_eq!(
            got[..4],
            if frame == 0 {
                [255, 0, 0, 255]
            } else {
                [0, 0, 255, 255]
            }
        );
        assert_eq!(&got[(3 * 8 + 3) * 4..][..8], &[0, 255, 0, 255].repeat(2));
    }
    assert_eq!(events.try_iter().collect::<Vec<_>>(), [0, 1, 0]);
    supplied::park(&mut app, scope);
    done(app, rx);
}

#[test]
fn sequence_limits_fail_before_a_plan_with_the_layer_identified() {
    let store = Store::new();
    let (mut app, rx) = real(Mode::Viewer);
    let max = weftcut_motif_frame::MAX_DIMENSION;
    for (i, change) in [
        json!({"width":0}),
        json!({"height":0}),
        json!({"width":max+1}),
        json!({"height":max+1}),
        json!({"frames":0}),
        json!({"startUs":{"num":"1","den":"0"}}),
        json!({"startUs":{"num":i64::MAX.to_string(),"den":"1"}}),
        json!({"startUs":{"num":"1","den":u64::MAX.to_string()}}),
        json!({"grid":{"num":0,"den":1}}),
        json!({"grid":{"num":1,"den":0}}),
        json!({"grid":{"num":1000001,"den":1}}),
        json!({"rate":{"num":"0","den":"1"}}),
        json!({"rate":{"num":"1","den":"0"}}),
        json!({"rate":{"num":u64::MAX.to_string(),"den":"1"}}),
        json!({"rate":{"num":"1","den":u64::MAX.to_string()}}),
        json!({"directory":""}),
        json!({"directory":"a\0b"}),
        json!({"duplicate":true}),
        json!({"collision":true}),
    ]
    .into_iter()
    .enumerate()
    {
        let mut s = store.stage();
        s.command = U(i as u64 + 1);
        if change.get("duplicate").is_some() {
            s.sequences.push(s.sequences[0].clone());
        } else if change.get("collision").is_some() {
            s.pictures = title(1, 0).pictures;
        } else {
            let seq = &mut s.sequences[0].sequence;
            let mut v = serde_json::to_value(&seq).unwrap();
            v.as_object_mut()
                .unwrap()
                .extend(change.as_object().unwrap().clone());
            *seq = serde_json::from_value(v).unwrap();
        }
        app.send(s);
        let Message::Invalid(msg) = app.next_of(&[Kind::Invalid, Kind::Planned]).message else {
            panic!("accepted {change}")
        };
        assert!(
            matches!(msg.error,Invalidity::Host(ref why)|Invalidity::Project(ref why) if why.contains("layer0")),
            "{msg:?}"
        );
    }
    let mut valid = store.stage();
    valid.command = U(25);
    valid.project["compositions"]["timeline"]["tracks"][0]["layers"][0]["t_end_us"] =
        json!(100_000);
    fs::write(store.frame(0), []).unwrap();
    let seq = valid.sequences[0].sequence.as_mut().unwrap();
    seq.width = max;
    seq.height = max;
    seq.frames = u32::MAX;
    app.send(valid);
    let Message::Planned(plan) = app.next(Kind::Planned).message else {
        panic!()
    };
    assert_eq!(plan.scene_bytes.0, u64::from(max).pow(2) * 2 * RGBA8_BYTES);
    app.send(DenyPlan {
        scope: plan.scope,
        command: plan.command,
        request: plan.request,
        plan: plan.plan,
        reason: Denial::Resource,
        detail: "budget".into(),
    });
    app.next(Kind::Refused);
    app.ended(25);
    done(app, rx);
}

#[test]
fn sequence_skip_draws_nothing_and_a_new_stage_reads_its_own_directory() {
    let a = Store::new();
    let b = Store::new();
    let (mut app, rx) = real(Mode::Viewer);
    for (command, store, color) in [
        (1, &a, [5, 6, 7, 255]),
        (2, &b, [1, 2, 3, 255]),
        (3, &a, [0; 4]),
    ] {
        let mut s = store.stage();
        s.command = U(command);
        s.revision = U(command);
        if command == 3 {
            s.sequences[0].sequence = None;
            let layers = s.project["compositions"]["timeline"]["tracks"][0]["layers"]
                .as_array_mut()
                .unwrap();
            let mut later =
                stage(1, 0).project["compositions"]["timeline"]["tracks"][0]["layers"][0].take();
            later["id"] = json!("later");
            later["t_start_us"] = json!(100_000);
            later["t_end_us"] = json!(200_000);
            layers.push(later);
        } else {
            s.sequences[0].sequence.as_mut().unwrap().key = U(command);
            store.write(0, color);
        }
        let scope = app.ready(s);
        app.send(observe(scope, 1));
        assert_eq!(pixels(&mut app, scope), color.repeat(64));
        supplied::park(&mut app, scope);
    }
    done(app, rx);
}

#[test]
fn sequence_other_output_divisors_request_full_size_rows() {
    let store = Store::new();
    let mut s = store.stage();
    s.render_divisor = 3.try_into().unwrap();
    store.write(0, [20, 40, 80, 255]);
    let (mut app, rx) = real(Mode::Viewer);
    app.send(s);
    let Message::Planned(q) = app.next(Kind::Planned).message else {
        panic!()
    };
    assert_eq!(q.scene_bytes, U(8 * 8 * 2 * RGBA8_BYTES));
    app.send(app.grant(&q));
    app.next(Kind::Ready);
    app.send(observe(q.scope, 1));
    assert_eq!(pixels(&mut app, q.scope), [20, 40, 80, 255].repeat(9));
    supplied::park(&mut app, q.scope);
    done(app, rx);
}

fn revision(store: &Store, command: u64, key: u64, divisor: u16) -> Stage {
    let mut s = store.stage();
    s.command = U(command);
    s.revision = U(command);
    s.render_divisor = divisor.try_into().unwrap();
    s.sequences[0].sequence.as_mut().unwrap().key = U(key);
    s
}

fn reader(limit: u64) -> (App, mpsc::Receiver<Ending>, mpsc::Receiver<u32>) {
    let mut config = launch(Mode::Viewer);
    config.store_bytes = limit;
    let (tx, rx) = mpsc::channel();
    let (app, done) = controlled(
        config,
        vec![Arc::new(move |p| {
            if let Point::Reading(i) = p {
                tx.send(i).unwrap()
            }
        })],
    );
    (app, done, rx)
}

#[test]
fn sequence_replacement_preserves_resident_textures_and_drops_a_changed_key_or_scale() {
    let a = Store::new();
    let b = Store::new();
    a.write(0, [10, 20, 30, 255]);
    a.write(1, [20, 30, 40, 255]);
    b.write(0, [0; 4]);
    b.write(1, [80, 90, 100, 255]);
    let (mut app, rx, reads) = reader(0);
    let mut first = revision(&a, 1, 71, 1);
    first.sequences[0].sequence.as_mut().unwrap().frames = 2;
    first.policy.picture_behind = 1;
    let live = app.ready(first);
    for epoch in 1..=2 {
        app.send(Observe {
            audible_us: I((epoch as i64 - 1) * 100_000),
            ..observe(live, epoch)
        });
        pixels(&mut app, live);
    }
    assert_eq!(reads.try_iter().collect::<Vec<_>>(), [0, 1]);
    for (command, store, key, div, expected) in [
        (2, &a, 71, 1, [20, 30, 40, 255]),
        (3, &b, 72, 1, [80, 90, 100, 255]),
        (4, &b, 72, 2, [80, 90, 100, 255]),
    ] {
        let mut s = revision(store, command, key, div);
        s.sequences[0].sequence.as_mut().unwrap().frames = 2;
        s.policy.picture_behind = 1;
        app.send(s);
        let old = app.ended(command - 1);
        assert_eq!(old.reason, Reason::Replaced);
        assert_eq!(
            old.final_counters.decoder.stills_reused,
            U(if command == 3 { 2 } else { 0 })
        );
        let Message::Ready(r) = app.next(Kind::Ready).message else {
            panic!()
        };
        app.send(Observe {
            audible_us: I(100_000),
            ..observe(r.scope, 1)
        });
        assert_eq!(
            pixels(&mut app, r.scope),
            expected.repeat((8 / usize::from(div)).pow(2))
        );
        assert_eq!(
            reads.try_iter().collect::<Vec<_>>(),
            if command == 2 { vec![] } else { vec![1] }
        );
        if command == 4 {
            supplied::park(&mut app, r.scope);
        }
    }
    done(app, rx);
}

#[test]
fn sequence_cached_rows_survive_retirement_and_reject_a_conflicting_binding() {
    let store = Store::new();
    let other = Store::new();
    store.write(0, [20, 40, 60, 255]);
    let (mut app, rx, reads) = reader(8 * 8 * 4);
    let live = app.ready(store.stage());
    app.send(observe(live, 1));
    let expected = pixels(&mut app, live);
    assert_eq!(reads.try_iter().collect::<Vec<_>>(), [0]);
    supplied::park(&mut app, live);
    app.send(revision(&other, 2, 73, 1));
    named_conflict(&mut app, &["layer0"]);
    let next = app.ready(revision(&store, 3, 73, 1));
    app.send(observe(next, 1));
    assert_eq!(pixels(&mut app, next), expected);
    assert!(reads.try_recv().is_err());
    supplied::park(&mut app, next);
    done(app, rx);
}

fn named_conflict(app: &mut App, names: &[&str]) {
    let Message::Refused(r) = app.next_of(&[Kind::Refused, Kind::Planned]).message else {
        panic!("accepted conflicting key")
    };
    let Reason::Refused(Refusal::Other(reason)) = r.reason else {
        panic!()
    };
    for name in names {
        assert!(reason.contains(name), "{reason}");
    }
}

#[test]
fn sequence_key_sharing_requires_the_same_directory_and_logical_extent() {
    let store = Store::new();
    let (mut app, rx, _reads) = reader(0);
    for (command, field) in [(1, "directory"), (2, "width"), (3, "height"), (4, "title")] {
        let mut s = revision(&store, command, 73, 4);
        if field == "title" {
            s.pictures = title(1, 73).pictures;
            s.pictures[0].layer_id = "other".into();
        } else {
            let mut other = s.sequences[0].clone();
            other.layer_id = "other".into();
            let seq = other.sequence.as_mut().unwrap();
            match field {
                "directory" => seq.directory.push_str("-other"),
                "width" => seq.width -= 1,
                _ => seq.height -= 1,
            }
            s.sequences.push(other);
        }
        app.send(s);
        named_conflict(&mut app, &["layer0", "other"]);
    }
    let mut shared = revision(&store, 5, 73, 1);
    let mut other = shared.sequences[0].clone();
    other.layer_id = "copy".into();
    shared.sequences.push(other);
    let layers = shared.project["compositions"]["timeline"]["tracks"][0]["layers"]
        .as_array_mut()
        .unwrap();
    let mut layer = layers[0].clone();
    layer["id"] = json!("copy");
    layers.push(layer);
    store.write(0, [5, 10, 15, 255]);
    let live = app.ready(shared);
    app.send(observe(live, 1));
    assert_eq!(pixels(&mut app, live), [5, 10, 15, 255].repeat(64));
    app.send(revision(&Store::new(), 6, 73, 1));
    named_conflict(&mut app, &["layer0"]);
    supplied::park(&mut app, live);
    done(app, rx);
}

#[test]
fn sequence_backward_seek_reads_the_draw_before_still_useful_prefetches() {
    let store = Store::new();
    for frame in 0..=12 {
        store.write(frame, [frame as u8, 20, 30, 255]);
    }
    let mut s = revision_with_frames(&store, 1, 13);
    s.policy.picture_lead = 5;
    s.policy.picture_behind = 1;
    let (gate, block) = Gate::at(Point::Reading(6));
    let (tx, events) = mpsc::channel();
    let (mut app, rx) = controlled(
        launch(Mode::Viewer),
        vec![
            Arc::new(move |p| {
                let _ = tx.send(p);
            }),
            block,
        ],
    );
    let scope = app.ready(s);
    app.send(Observe {
        audible_us: I(600_000),
        ..observe(scope, 1)
    });
    gate.wait();
    app.send(Observe {
        audible_us: I(300_000),
        ..observe(scope, 2)
    });
    while events.recv_timeout(WATCH).unwrap() != Point::Queued(5) {}
    gate.open();
    let mut reads = Vec::new();
    let expected = [3, 4, 5, 7, 8];
    while reads.len() < expected.len() {
        if let Point::Reading(n) = events.recv_timeout(WATCH).unwrap() {
            reads.push(n);
        }
    }
    assert_eq!(reads, expected);
    assert_eq!(pixels(&mut app, scope), [3, 20, 30, 255].repeat(64));
    supplied::park(&mut app, scope);
    done(app, rx);
}

#[test]
fn sequence_cache_conflict_belongs_only_to_the_bound_key() {
    for cached_title in [true, false] {
        let old = Store::new();
        let new = Store::new();
        let (mut app, rx) = real(Mode::Viewer);
        let first = if cached_title {
            title(1, 73)
        } else {
            old.write(0, [10, 20, 30, 255]);
            revision(&old, 1, 73, 1)
        };
        let live = app.ready(first);
        app.send(observe(live, 1));
        if cached_title {
            let q = request(&mut app);
            answer_picture(&app, &q, &[10, 20, 30, 255].repeat(2));
        }
        pixels(&mut app, live);
        supplied::park(&mut app, live);

        new.write(0, [40, 50, 60, 255]);
        let next = app.ready(revision(&new, 2, 72, 1));
        app.send(observe(next, 1));
        assert_eq!(pixels(&mut app, next), [40, 50, 60, 255].repeat(64));
        supplied::park(&mut app, next);
        app.send(revision(&new, 3, 73, 1));
        named_conflict(&mut app, &["layer0"]);
        done(app, rx);
    }
}

#[cfg(unix)]
#[test]
fn sequence_withdrawal_leaves_unread_bytes_in_an_open_frame() {
    use std::io::{Read, Write};

    let store = Store::new();
    store.write(0, [0; 4]);
    store.write(1, [40, 50, 60, 255]);
    let path = store.frame(0);
    let (queued, probe) = Gate::at(Point::Queued(1));
    let (mut app, rx) = controlled(launch(Mode::Viewer), vec![probe]);
    let live = app.ready(revision_with_frames(&store, 1, 2));
    fs::remove_file(&path).unwrap();
    assert!(std::process::Command::new("mkfifo")
        .arg(&path)
        .status()
        .unwrap()
        .success());
    let encoded = encode((8, 8), &[10, 20, 30, 255].repeat(64)).unwrap();
    app.send(observe(live, 1));

    // The writer opens only once the worker has opened the frame. Keep a
    // second reader so the unread suffix survives the worker closing its end.
    let (tx, opened) = mpsc::channel();
    thread::spawn(move || {
        let writer = fs::OpenOptions::new().write(true).open(&path).unwrap();
        let remaining = fs::File::open(path).unwrap();
        let _ = tx.send((writer, remaining));
    });
    let (mut writer, mut remaining) = opened.recv_timeout(WATCH).unwrap();
    writer.write_all(&encoded[..1]).unwrap();
    app.send(Observe {
        audible_us: I(100_000),
        ..observe(live, 2)
    });
    queued.wait();
    queued.open();
    writer.write_all(&encoded[1..]).unwrap();
    drop(writer);
    assert_eq!(pixels(&mut app, live), [40, 50, 60, 255].repeat(64));
    let mut unread = vec![];
    remaining.read_to_end(&mut unread).unwrap();
    assert!(!unread.is_empty());
    assert!(encoded.ends_with(&unread));
    supplied::park(&mut app, live);
    done(app, rx);
}

fn absent(ranges: &[(u32, u32)]) -> Refusal {
    Refusal::Absent(AbsentFrames {
        key: U(73),
        layer: "layer0".into(),
        ranges: ranges
            .iter()
            .map(|&(start, end)| FrameRange { start, end })
            .collect(),
    })
}

fn revision_with_frames(store: &Store, command: u64, frames: u32) -> Stage {
    let mut s = revision(store, command, 73, 1);
    s.sequences[0].sequence.as_mut().unwrap().frames = frames;
    s
}

#[test]
fn sequence_stage_checks_only_drawn_frames_after_trims_rate_and_hold() {
    for group in [false, true] {
        let store = Store::new();
        let (mut app, rx) = real(Mode::Viewer);
        let mut s = revision_with_frames(&store, 1, 1000);
        let seq = s.sequences[0].sequence.as_mut().unwrap();
        seq.rate.num = U(2);
        let comps = &mut s.project["compositions"];
        if group {
            comps["child"] = comps["timeline"].clone();
            comps["child"]["id"] = json!("child");
            let g = &mut comps["timeline"]["tracks"][0]["layers"][0];
            g["id"] = json!("group");
            g["params"]["kind"] = json!("CompositionRef");
            g["params"]["composition"] = json!("child");
            g["params"]["src_in_us"] = json!(300_000);
            g["params"]["src_out_us"] = json!(600_000);
        } else {
            seq.start_us.num = I(600_000);
        }
        comps["timeline"]["tracks"][0]["layers"][0]["t_end_us"] = json!(300_000);
        for frame in [6, 8, 10] {
            store.write(frame, [frame as u8, 0, 0, 255]);
        }
        let live = app.ready(s);
        app.send(Observe {
            audible_us: I(200_000),
            ..observe(live, 1)
        });
        assert_eq!(pixels(&mut app, live)[0], 10);
        supplied::park(&mut app, live);
        let mut held = revision_with_frames(&store, 2, 11);
        held.sequences[0].sequence.as_mut().unwrap().start_us.num = I(1_000_000);
        let live = app.ready(held);
        app.send(Observe {
            audible_us: I(90_000_000),
            ..observe(live, 1)
        });
        assert_eq!(pixels(&mut app, live)[0], 10);
        supplied::park(&mut app, live);
        done(app, rx);
    }
}

#[test]
fn sequence_stage_refuses_a_missing_draw_on_the_second_key() {
    let first = Store::new();
    let second = Store::new();
    first.write(0, [0; 4]);
    second.write(0, [0; 4]);
    let mut stage = first.stage();
    let mut later = revision_with_frames(&second, 1, 2).sequences.remove(0);
    later.layer_id = "later".into();
    later.sequence.as_mut().unwrap().key = U(74);
    stage.sequences.push(later);
    let layers = stage.project["compositions"]["timeline"]["tracks"][0]["layers"]
        .as_array_mut()
        .unwrap();
    let mut layer = layers[0].clone();
    layers[0]["t_end_us"] = json!(100_000);
    layer["id"] = json!("later");
    layer["t_start_us"] = json!(100_000);
    layers.push(layer);

    let (mut app, rx) = real(Mode::Viewer);
    app.send(stage);
    let Message::Refused(r) = app.next(Kind::Refused).message else {
        panic!()
    };
    assert_eq!(r.scope.session, U(0));
    assert_eq!(
        r.reason,
        Reason::Refused(Refusal::Absent(AbsentFrames {
            key: U(74),
            layer: "later".into(),
            ranges: vec![FrameRange { start: 1, end: 2 }],
        }))
    );
    done(app, rx);
}

#[test]
fn sequence_stage_reports_all_holes_preserves_the_scene_and_probes_only_new_frames() {
    let store = Store::new();
    let (tx, checked) = mpsc::channel();
    let (mut app, rx) = controlled(
        launch(Mode::Viewer),
        vec![Arc::new(move |p| {
            if let Point::Checking(frame) = p {
                tx.send(frame).unwrap()
            }
        })],
    );
    store.write(0, [55, 0, 0, 255]);
    store.write(2, [22, 0, 0, 255]);
    fs::create_dir(store.frame(1)).unwrap();
    let live = app.ready(store.stage());
    assert_eq!(checked.try_iter().collect::<Vec<_>>(), [0]);
    for (command, missing, probes, arriving) in [
        (2, vec![(1, 2), (3, 4)], vec![1, 2, 3], 1),
        (3, vec![(3, 4)], vec![1, 3], 3),
    ] {
        app.send(revision_with_frames(&store, command, 4));
        let Message::Refused(r) = app.next(Kind::Refused).message else {
            panic!()
        };
        assert_eq!(r.scope.session, U(0));
        assert!(r.previous_scene_usable);
        assert_eq!(r.reason, Reason::Refused(absent(&missing)));
        assert_eq!(checked.try_iter().collect::<Vec<_>>(), probes);
        app.send(observe(live, command));
        assert_eq!(pixels(&mut app, live)[0], 55);
        if arriving == 1 {
            fs::remove_dir(store.frame(1)).unwrap();
        }
        store.write(arriving, [1; 4]);
    }
    supplied::park(&mut app, live);
    let live = app.ready(revision_with_frames(&store, 4, 4));
    assert_eq!(checked.try_iter().collect::<Vec<_>>(), [3]);
    supplied::park(&mut app, live);
    for frame in 0..4 {
        fs::remove_file(store.frame(frame)).unwrap();
    }
    let mut edit = revision_with_frames(&store, 5, 4);
    edit.project["compositions"]["timeline"]["duration_us"] = json!(101_000_000);
    let live = app.ready(edit);
    assert!(checked.try_recv().is_err());
    supplied::park(&mut app, live);
    done(app, rx);
}

#[test]
fn sequence_lists_once_for_many_unknown_frames_then_probes_only_remaining_holes() {
    let limit = worker::pictures::PROBE_LIMIT as u32;
    let store = Store::new();
    let (tx, checked) = mpsc::channel();
    let (mut app, rx) = controlled(
        launch(Mode::Viewer),
        vec![Arc::new(move |p| {
            if matches!(p, Point::Checking(_) | Point::Listing) {
                tx.send(p).unwrap();
            }
        })],
    );
    let checks = || checked.try_iter().collect::<Vec<_>>();
    let refused = |app: &mut App, command, n, missing: &[(u32, u32)]| {
        app.send(revision_with_frames(&store, command, n));
        let Message::Refused(r) = app.next(Kind::Refused).message else {
            panic!()
        };
        assert_eq!(r.reason, Reason::Refused(absent(missing)));
    };
    fs::remove_dir(&store.0).unwrap();
    app.send(revision_with_frames(&store, 1, limit + 1));
    let Message::Refused(first) = app.next(Kind::Refused).message else {
        panic!()
    };
    fs::create_dir(&store.0).unwrap();
    assert_eq!(first.reason, Reason::Refused(absent(&[(0, limit + 1)])));
    assert_eq!(checks(), [Point::Listing]);
    store.write(0, [0; 4]);
    store.write(4, [0; 4]);
    fs::create_dir(store.frame(2)).unwrap();
    fs::write(store.0.join("03.wfrm"), []).unwrap();
    fs::write(store.0.join("5.wfrm.tmp"), []).unwrap();
    store.write(limit + 1, [0; 4]);
    refused(&mut app, 2, limit + 1, &[(1, 4), (5, limit + 1)]);
    assert_eq!(checks(), [Point::Listing]);

    fs::remove_dir(store.frame(2)).unwrap();
    for i in 1..=limit {
        store.write(i, [0; 4]);
    }
    fs::remove_file(store.frame(limit + 1)).unwrap();
    refused(&mut app, 3, limit + 2, &[(limit + 1, limit + 2)]);
    assert_eq!(
        checks(),
        (1..limit + 2)
            .filter(|&i| i != 4)
            .map(Point::Checking)
            .collect::<Vec<_>>()
    );
    store.write(limit + 1, [0; 4]);
    let live = app.ready(revision_with_frames(&store, 4, limit + 2));
    assert_eq!(checks(), [Point::Checking(limit + 1)]);
    supplied::park(&mut app, live);
    let live = app.ready(revision_with_frames(&store, 5, limit + 2));
    assert!(checks().is_empty());
    supplied::park(&mut app, live);
    done(app, rx);
}

#[test]
fn sequence_presence_never_transfers_to_a_changed_binding_after_park() {
    let store = Store::new();
    let other = Store::new();
    let (mut app, rx, reads) = reader(0);
    store.write(0, [0; 4]);
    let live = app.ready(store.stage());
    supplied::park(&mut app, live);
    assert!(reads.try_recv().is_err());
    app.send(revision(&other, 2, 73, 1));
    named_conflict(&mut app, &["layer0"]);
    let mut resized = revision(&store, 3, 73, 1);
    resized.sequences[0].sequence.as_mut().unwrap().width = 4;
    app.send(resized);
    named_conflict(&mut app, &["layer0"]);
    done(app, rx);
}
