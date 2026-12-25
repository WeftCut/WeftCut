use super::*;
use serde_json::json;
use weftcut_video::{STILL_BYTES, WORKING_BYTES};

pub(super) fn park(app: &mut App, scope: Scope) {
    app.send(Park {
        command: scope.session,
        target: ParkTarget::Scope(scope),
    });
    assert_eq!(app.ended(scope.revision.0).reason, Reason::Parked);
    app.next(Kind::Parked);
}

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
fn planning_refusals_precede_requests_and_leave_the_previous_scene_usable() {
    let (mut app, rx) = real(Mode::Inspection);
    let serving = app.ready(stage(1, 0));
    let mut duplicate = title(2, 9);
    duplicate.pictures.push(duplicate.pictures[0].clone());
    app.send(duplicate);
    let Message::Invalid(i) = app.next(Kind::Invalid).message else {
        panic!()
    };
    assert!(matches!(i.error,Invalidity::Host(ref s) if s.contains("duplicate")));
    assert!(i.previous_scene_usable);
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

    s.command = U(3);
    let mut conflict = s.clone();
    conflict.pictures[3].picture.as_mut().unwrap().width = 1;
    refusal(&mut app, conflict, Refusal::PictureExtent(U(2)));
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

fn track(n: u64, count: u64) -> Stage {
    let mut s = title(n, 1);
    let root = &mut s.project["compositions"]["timeline"];
    root["fps"]["num"] = json!(10);
    root["duration_us"] = json!(count * 100_000);
    let layers = &mut root["tracks"][0]["layers"];
    let mut all = vec![];
    let binding = s.pictures.pop().unwrap();
    for i in 0..count {
        let mut layer = layers[0].clone();
        let mut b = binding.clone();
        b.layer_id = format!("title{i}");
        b.picture.as_mut().unwrap().key = U(i + 1);
        layer["id"] = json!(b.layer_id);
        layer["t_start_us"] = json!(i * 100_000);
        layer["t_end_us"] = json!((i + 1) * 100_000);
        all.push(layer);
        s.pictures.push(b);
    }
    *layers = json!(all);
    s
}

fn seek(app: &App, scope: Scope, epoch: u64, key: u64) {
    app.send(Observe {
        audible_us: I((key as i64 - 1) * 100_000),
        ..observe(scope, epoch)
    });
}

fn rows(key: u64) -> [u8; 8] {
    [key as u8, 0, 0, 255, 0, 255, 0, 255]
}

fn drawn(app: &mut App, scope: Scope, key: u64) {
    let r = app.next(Kind::Picture);
    let Message::Picture(p) = r.message else {
        panic!()
    };
    assert_eq!(p.scope, scope);
    let mut expected = vec![0; 8 * 6 * 4];
    let offset = (3 * 8 + 3) * 4;
    expected[offset..offset + 8].copy_from_slice(&rows(key));
    assert_eq!(r.payload, expected);
    app.send(release(scope, p.publication));
}

#[test]
fn first_frame_and_seeks_use_only_the_recent_answers_that_fit() {
    for budget in [0, 7, 16] {
        let mut config = launch(Mode::Viewer);
        config.store_bytes = budget;
        let (tx, rx) = mpsc::channel();
        let (mut app, end) = controlled(
            config,
            vec![Arc::new(move |point| {
                if let Point::PackedBytes(bytes) = point {
                    tx.send(bytes).unwrap()
                }
            })],
        );
        let scope = app.ready(track(1, 300));
        for (i, (key, hit)) in [
            (1, false),
            (2, false),
            (1, true),
            (3, false),
            (1, true),
            (2, false),
            (300, false),
        ]
        .into_iter()
        .enumerate()
        {
            seek(&app, scope, i as u64 + 1, key);
            if !hit || budget < 16 {
                let q = request(&mut app);
                assert_eq!((q.scope, q.key, q.width, q.height), (scope, U(key), 2, 1));
                answer_picture(&app, &q, &rows(key));
                // The previous draw was delivered and the current answer
                // is the only allocation that can still await upload.
                let live = rx.recv_timeout(WATCH).unwrap();
                assert!(live <= budget.max(rows(key).len() as u64));
            }
            drawn(&mut app, scope, key);
        }
        park(&mut app, scope);
        done(app, end);
    }
}

#[test]
fn both_distances_are_quoted_but_only_the_lead_is_requested_on_seek() {
    for (lead, behind) in [(0, 0), (2, 1), (1, 2)] {
        let (mut app, rx) = real(Mode::Viewer);
        let mut s = track(1, 8);
        s.policy.picture_lead = lead;
        s.policy.picture_behind = behind;
        app.send(s);
        let Message::Planned(p) = app.next(Kind::Planned).message else {
            panic!()
        };
        assert_eq!(
            p.scene_bytes,
            U(u64::from(1 + lead + behind) * 2 * (STILL_BYTES + WORKING_BYTES))
        );
        app.send(app.grant(&p));
        app.next(Kind::Ready);
        seek(&app, p.scope, 1, 4);
        let mut pending = vec![];
        for key in 4..=4 + lead {
            let q = request(&mut app);
            assert_eq!(q.key, U(key.into()));
            pending.push(q);
        }
        pending.sort_by_key(|q| q.key == U(4));
        for q in &pending {
            answer_picture(&app, q, &rows(q.key.0));
            app.next(Kind::PictureReceived);
        }
        drawn(&mut app, p.scope, 4);
        park(&mut app, p.scope);
        done(app, rx);
    }
}

#[test]
fn seek_park_and_retirement_withdraw_unanswered_questions() {
    let (mut app, rx) = real(Mode::Viewer);
    let scope = app.ready(track(1, 2));
    seek(&app, scope, 1, 1);
    for i in 1..=3 {
        let q = request(&mut app);
        match i {
            1 => seek(&app, scope, 2, 2),
            2 => app.send(Park {
                command: U(1),
                target: ParkTarget::Scope(scope),
            }),
            _ => app.send(shutdown()),
        }
        assert_eq!(
            app.next(Kind::Withdrawn).message,
            Withdrawn {
                scope: q.scope,
                request: q.request,
                kind: Question::Picture
            }
            .into()
        );
        if i == 2 {
            app.ended(1);
            app.next(Kind::Parked);
            let next = app.ready(title(2, 5));
            app.send(observe(next, 1));
        }
    }
    assert_eq!(app.ended(2).reason, Reason::Shutdown);
    app.bye();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

#[test]
fn candidate_errors_are_typed_and_never_replace_the_live_pixels() {
    let (mut app, rx) = real(Mode::Viewer);
    let live = app.ready(title(1, 1));
    app.send(observe(live, 1));
    let q = request(&mut app);
    answer_picture(&app, &q, &rows(1));
    drawn(&mut app, live, 1);
    for (n, reason) in [
        (2, "offline"),
        (3, "extent"),
        (4, "length"),
        (5, "conflict"),
    ] {
        let mut s = title(n, if n == 5 { 1 } else { 2 });
        if n == 5 {
            s.pictures[0].picture.as_mut().unwrap().width = 1
        }
        app.send(s);
        if n != 5 {
            let mut q = request(&mut app);
            assert_eq!(q.scope.revision, U(n));
            match n {
                2 => app.send(PictureAnswer {
                    request: q.request,
                    width: 2,
                    height: 1,
                    reason: Some(reason.into()),
                }),
                3 => {
                    q.width = 1;
                    q.height = 2;
                    answer_picture(&app, &q, &rows(2))
                }
                _ => answer_picture(&app, &q, &[0; 7]),
            }
        }
        let Message::Refused(r) = app.next(Kind::Refused).message else {
            panic!()
        };
        let expected = Reason::Refused(Refusal::Picture(PictureFailure {
            key: U(if n == 5 { 1 } else { 2 }),
            reason: reason.into(),
        }));
        assert!(r.previous_scene_usable);
        assert_eq!(r.reason, expected);
        assert_eq!(app.ended(n).reason, expected);
        app.send(observe(live, n));
        drawn(&mut app, live, 1);
    }
    park(&mut app, live);
    done(app, rx);
}

#[test]
fn sharing_survives_either_waiter_leaving_and_the_last_one_withdraws() {
    for owner_leaves in [true, false] {
        let (joined, probe) = Gate::at(Point::Joined);
        let (mut app, rx) = controlled(launch(Mode::Viewer), vec![probe]);
        let live = app.ready(title(1, 1));
        app.send(observe(live, 1));
        let q = request(&mut app);
        app.send(title(2, 1));
        let Message::Planned(p) = app.next(Kind::Planned).message else {
            panic!()
        };
        app.send(app.grant(&p));
        joined.wait();
        joined.open();
        let (leaving, remaining) = if owner_leaves {
            (live, p.scope)
        } else {
            (p.scope, live)
        };
        app.send(Park {
            command: U(1),
            target: ParkTarget::Scope(leaving),
        });
        if owner_leaves {
            assert_eq!(
                app.next(Kind::PictureOwner).message,
                PictureOwner {
                    scope: remaining,
                    request: q.request
                }
                .into()
            );
        }
        app.next_of(&[Kind::Refused, Kind::Ended]);
        if matches!(app.log.last(), Some(Message::Refused(_))) {
            app.ended(leaving.revision.0);
        }
        app.next(Kind::Parked);
        if owner_leaves {
            answer_picture(&app, &q, &rows(1));
            app.next(Kind::Ready);
            app.send(observe(remaining, 1));
            drawn(&mut app, remaining, 1);
        }
        app.send(shutdown());
        if !owner_leaves {
            assert_eq!(
                app.next(Kind::Withdrawn).message,
                Withdrawn {
                    scope: remaining,
                    request: q.request,
                    kind: Question::Picture
                }
                .into()
            );
        }
        app.ended(remaining.revision.0);
        app.bye();
        assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
    }
}

#[test]
fn an_answer_crossing_park_releases_the_upload_without_reaching_a_later_request() {
    for hold in [Point::After(Kind::Park), Point::Before(Kind::PictureAnswer)] {
        let (withdraw, w) = Gate::at(Point::Withdrawing);
        // Hold the reader on either side of applying the answer to its conversation.
        let (answer, a) = Gate::at(hold);
        let (mut app, rx) = controlled(launch(Mode::Viewer), vec![w, a]);
        let scope = app.ready(title(1, 1));
        app.send(observe(scope, 1));
        let old = request(&mut app);
        app.send(Park {
            command: U(1),
            target: ParkTarget::Scope(scope),
        });
        withdraw.wait();
        answer_picture(&app, &old, &rows(1));
        answer.wait();
        withdraw.open();
        app.next(Kind::Withdrawn);
        assert_eq!(app.ended(1).reason, Reason::Parked);
        app.next(Kind::Parked);
        answer.open();
        app.send(title(2, 1));
        assert_eq!(
            app.next(Kind::PictureReceived).message,
            PictureReceived {
                request: old.request
            }
            .into()
        );
        let Message::Ready(ready) = app.next(Kind::Ready).message else {
            panic!()
        };
        let live = ready.scope;
        app.send(observe(live, 1));
        let new = request(&mut app);
        assert!(new.request > old.request);
        answer_picture(&app, &new, &rows(1));
        drawn(&mut app, live, 1);
        park(&mut app, live);
        done(app, rx);
    }
}

#[test]
fn different_extents_of_one_key_need_independent_answers() {
    let (mut app, rx) = real(Mode::Viewer);
    let live = app.ready(title(1, 1));
    app.send(observe(live, 1));
    let first = request(&mut app);
    let mut candidate = track(2, 2);
    // A second visible key witnesses a skipped request without waiting for a timeout.
    candidate.project["compositions"]["timeline"]["tracks"][0]["layers"][1]["t_start_us"] =
        json!(0);
    let input = candidate.pictures[0].picture.as_mut().unwrap();
    input.width = 1;
    input.height = 2;
    app.send(candidate);
    let second = request(&mut app);
    assert_eq!((second.key, second.width, second.height), (first.key, 1, 2));
    assert_ne!(first.request, second.request);
    let other = request(&mut app);
    assert_eq!(other.key, U(2));
    answer_picture(&app, &other, &rows(2));
    app.next(Kind::PictureReceived);
    answer_picture(&app, &first, &rows(1));
    drawn(&mut app, live, 1);
    answer_picture(&app, &second, &rows(2));
    app.next(Kind::Refused);
    assert_eq!(
        app.ended(2).reason,
        Reason::Refused(Refusal::Picture(PictureFailure {
            key: first.key,
            reason: "conflict".into(),
        }))
    );
    park(&mut app, live);
    done(app, rx);
}

#[test]
fn joining_an_older_request_makes_it_the_most_recent_demand() {
    let (joined, probe) = Gate::at(Point::Joined);
    let mut config = launch(Mode::Viewer);
    config.store_bytes = rows(1).len() as u64;
    let (mut app, rx) = controlled(config, vec![probe]);
    let mut track = track(1, 2);
    track.policy.picture_lead = 1;
    let live = app.ready(track);
    app.send(observe(live, 1));
    let first = request(&mut app);
    let second = request(&mut app);
    assert_eq!((first.key, second.key), (U(1), U(2)));
    app.send(title(2, 1));
    let Message::Planned(p) = app.next(Kind::Planned).message else {
        panic!()
    };
    app.send(app.grant(&p));
    joined.wait();
    joined.open();
    answer_picture(&app, &second, &rows(2));
    app.next(Kind::PictureReceived);
    app.send(Park {
        command: live.session,
        target: ParkTarget::Scope(live),
    });
    app.next(Kind::PictureOwner);
    app.ended(1);
    app.next(Kind::Parked);
    answer_picture(&app, &first, &rows(1));
    app.next(Kind::Ready);
    park(&mut app, p.scope);
    let fresh = app.ready(title(3, 1));
    app.send(observe(fresh, 1));
    drawn(&mut app, fresh, 1);
    park(&mut app, fresh);
    done(app, rx);
}

#[test]
fn one_answer_reaches_every_waiter_even_with_retention_disabled() {
    let (joined, probe) = Gate::at(Point::Joined);
    let mut config = launch(Mode::Viewer);
    config.store_bytes = 0;
    let (mut app, rx) = controlled(config, vec![probe]);
    let live = app.ready(title(1, 1));
    app.send(observe(live, 1));
    let q = request(&mut app);
    app.send(title(2, 1));
    let Message::Planned(p) = app.next(Kind::Planned).message else {
        panic!()
    };
    app.send(app.grant(&p));
    joined.wait();
    app.send(PictureAnswer {
        request: q.request,
        width: q.width,
        height: q.height,
        reason: Some("lost".into()),
    });
    joined.open();
    let expected = Reason::Refused(Refusal::Picture(PictureFailure {
        key: q.key,
        reason: "lost".into(),
    }));
    let mut ended = vec![];
    while ended.len() < 2 {
        if let Message::Ended(e) = app
            .next_of(&[Kind::Ended, Kind::Refused, Kind::Ready])
            .message
        {
            assert_eq!(e.reason, expected);
            ended.push(e.scope);
        }
    }
    assert!(ended.contains(&live) && ended.contains(&p.scope));
    done(app, rx);
}
