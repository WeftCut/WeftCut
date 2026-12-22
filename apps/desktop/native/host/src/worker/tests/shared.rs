use super::*;
use support::shared::config;
use weftcut_d3d::test_support::Pool;

fn scene(command: u64) -> Stage {
    Stage {
        transport: Transport::SharedD3d11,
        require_hardware: true,
        ..stage(command, 0)
    }
}

impl App {
    pub fn shared_picture(&mut self) -> Box<Picture> {
        Self::picture_record(self.next(Kind::Picture))
    }
}

fn viewer(probes: Vec<Probe>) -> (App, mpsc::Receiver<Ending>) {
    controlled(config(Mode::Viewer), probes)
}

fn park(app: &mut App, scope: Scope, command: u64) -> Ended {
    app.send(Park {
        command: U(command),
        target: ParkTarget::Scope(scope),
    });
    let end = app.ended(command);
    assert_eq!(end.reason, Reason::Parked);
    app.next(Kind::Parked);
    end
}

#[test]
fn paused_texture_is_the_fenced_premultiplied_target() {
    let (written, events) = mpsc::channel();
    let (mut app, rx) = viewer(vec![Arc::new(move |point| {
        if point == Point::Written {
            let _ = written.send(());
        }
    })]);
    let s = scene(1);
    let Some(p) = app.shared_plan(s.clone()) else {
        return done(app, rx);
    };
    let expected = reference(&s);
    assert!(expected
        .as_chunks::<4>()
        .0
        .iter()
        .any(|c| c[3] > 0 && c[3] < 255));
    let (g, pool) = app.shared_grant(&p, 1);
    app.send(g);
    let ready = app.shared_ready(&p);
    app.send(observe(ready.scope, 1));
    let pic = app.shared_picture();
    events
        .try_recv()
        .expect("notification before the publication fence");
    let actual = pool.read(pic.publication.output);
    assert_eq!(actual.len(), expected.len());
    assert_eq!(actual.iter().zip(&expected).position(|(a, b)| a != b), None);
    app.send(release(p.scope, pic.publication));
    park(&mut app, p.scope, 1);
    done(app, rx)
}

#[test]
fn failed_shared_write_never_announces_a_picture() {
    let (mut app, rx) = viewer(vec![]);
    let mut s = scene(1);
    s.policy.gpu_timeout_ms = 1000;
    let Some(p) = app.shared_plan(s) else {
        return done(app, rx);
    };
    let (g, pool) = app.shared_grant(&p, 1);
    app.send(g);
    app.shared_ready(&p);
    pool.with_key(0, || {
        app.send(observe(p.scope, 1));
        let end = app.ended(1);
        let Reason::Output(SinkError::Failed(message)) = end.reason else {
            panic!("write failure expected, got {:?}", end.reason)
        };
        assert!(message.contains("timed out"), "{message}");
        assert_eq!(end.last_publication, None);
        assert_eq!(end.final_counters.published, U(0));
    });
    done(app, rx)
}

#[test]
fn shared_slots_wait_for_their_own_release() {
    for first in [true, false] {
        let (mut app, rx) = viewer(vec![]);
        let Some(p) = app.shared_plan(scene(1)) else {
            return done(app, rx);
        };
        let (g, pool) = app.shared_grant(&p, 2);
        app.send(g);
        assert_eq!(app.shared_ready(&p).output_count, 2);
        app.send(observe(p.scope, 1));
        let a = app.shared_picture().publication;
        let old = pool.read(a.output);
        let mut next = observe(p.scope, 2);
        next.audible_us = I(600_000);
        app.send(next);
        let b = app.shared_picture().publication;
        assert_ne!(a.output, b.output);
        assert!(pool.read(b.output).iter().all(|v| *v == 0));
        app.send(observe(p.scope, 3));
        loop {
            let Message::Progress(r) = app.next(Kind::Progress).message else {
                unreachable!()
            };
            if r.counters.scheduling.completed >= U(3) {
                assert_eq!((r.counters.published, r.counters.released), (U(2), U(0)));
                break;
            }
        }
        assert!(pool.read(a.output) == old);
        let (free, held) = if first { (a, b) } else { (b, a) };
        app.send(release(p.scope, free));
        let c = app.shared_picture().publication;
        assert_eq!((c.output, c.epoch), (free.output, U(3)));
        assert!(pool.read(c.output) == old);
        app.send(release(p.scope, held));
        app.send(observe(p.scope, 4));
        assert_eq!(app.shared_picture().publication.output, held.output);
        assert_eq!(park(&mut app, p.scope, 1).final_counters.released, U(2));
        done(app, rx)
    }
}

fn resources() -> (mpsc::Receiver<Point>, Probe) {
    let (tx, rx) = mpsc::channel();
    (
        rx,
        Arc::new(move |p| {
            if matches!(p, Point::Duplicate(..) | Point::ImportsDropped(_)) {
                let _ = tx.send(p);
            }
        }),
    )
}

fn closed(events: &mpsc::Receiver<Point>, pool: &Pool, count: u16) {
    for i in 0..count {
        let Point::Duplicate(value) = events.try_recv().unwrap() else {
            panic!("expected a duplicate")
        };
        assert!(
            !pool.names(i, value),
            "worker still has the duplicate for output {i}"
        );
    }
    assert!(events.try_recv().is_err());
}

#[test]
fn ready_releases_duplicates_and_ended_releases_imports() {
    let (events, probe) = resources();
    let (mut app, rx) = viewer(vec![probe]);
    let Some(p) = app.shared_plan(scene(1)) else {
        return done(app, rx);
    };
    let (g, pool) = app.shared_grant(&p, 2);
    app.send(g);
    app.shared_ready(&p);
    closed(&events, &pool, 2);
    app.send(observe(p.scope, 1));
    assert!(pool
        .read(app.shared_picture().publication.output)
        .iter()
        .any(|v| *v != 0));
    park(&mut app, p.scope, 1);
    assert_eq!(events.try_recv(), Ok(Point::ImportsDropped(true)));
    done(app, rx)
}

#[test]
fn invalid_shared_handles_preserve_the_serving_pool() {
    let (events, probe) = resources();
    let (mut app, rx) = viewer(vec![probe]);
    let Some(live) = app.shared_plan(scene(1)) else {
        return done(app, rx);
    };
    let (g, pool) = app.shared_grant(&live, 1);
    app.send(g);
    app.shared_ready(&live);
    closed(&events, &pool, 1);
    for (command, category) in [
        (2, "adapter"),
        (3, "owner"),
        (4, "handle"),
        (5, "duplicate"),
        (6, "zero"),
    ] {
        let p = app.shared_plan(scene(command)).unwrap();
        let (mut g, rejected) = app.shared_grant(&p, 2);
        let Outputs::Shared {
            adapter_luid,
            owner_pid,
            handles,
            ..
        } = &mut g.outputs
        else {
            unreachable!()
        };
        match category {
            "adapter" => {
                *adapter_luid = if adapter_luid == "00000000:00000001" {
                    "00000000:00000002"
                } else {
                    "00000000:00000001"
                }
                .into()
            }
            "owner" => *owner_pid = owner_pid.wrapping_add(1),
            "handle" => handles[1] = U(0x7fff_fffc),
            "zero" => handles[1] = U(0),
            "duplicate" => handles[1] = handles[0],
            _ => unreachable!(),
        }
        app.send(g);
        let Message::Invalid(invalid) = app.next(Kind::Invalid).message else {
            unreachable!()
        };
        assert_eq!(invalid.scope, p.scope);
        assert!(invalid.previous_scene_usable);
        assert!(
            matches!(&invalid.error,Invalidity::Host(m) if m.contains(category)),
            "{:?}",
            invalid.error
        );
        let end = app.ended(command);
        assert_eq!(end.reason, Reason::InvalidStage(StageError::Grant));
        assert_eq!(end.last_publication, None);
        closed(&events, &rejected, u16::from(category == "handle"));
        app.send(observe(live.scope, command));
        let pic = app.shared_picture();
        assert_eq!(pic.scope, live.scope);
        assert!(pool.read(pic.publication.output).iter().any(|v| *v != 0));
        app.send(release(pic.scope, pic.publication));
    }
    park(&mut app, live.scope, 1);
    done(app, rx)
}

#[test]
fn bad_middle_texture_ends_after_replacement_and_releases_the_whole_grant() {
    let (events, probe) = resources();
    let (mut app, rx) = viewer(vec![probe]);
    let Some(live) = app.shared_plan(scene(1)) else {
        return done(app, rx);
    };
    let (g, pool) = app.shared_grant(&live, 1);
    app.send(g);
    app.shared_ready(&live);
    closed(&events, &pool, 1);

    let next = app.shared_plan(scene(2)).unwrap();
    let (mut g, good) = app.shared_grant(&next, 3);
    let Outputs::Shared {
        adapter_luid,
        handles,
        ..
    } = &mut g.outputs
    else {
        unreachable!()
    };
    let wrong = Pool::new(adapter_luid, (next.width + 1, next.height), 1);
    handles[1] = U(wrong.value(0));
    app.send(g);
    assert_eq!(app.ended(1).reason, Reason::Replaced);
    let end = app.ended(2);
    let Reason::Output(SinkError::Failed(detail)) = end.reason else {
        panic!("expected output failure, got {:?}", end.reason)
    };
    assert!(
        detail.contains("output 1") && detail.contains("RGBA8"),
        "{detail}"
    );
    assert_eq!(end.last_publication, None);
    assert_eq!(end.final_counters.published, U(0));

    for (i, original) in [(0, &good), (0, &wrong), (2, &good)] {
        let Point::Duplicate(value) = events.try_recv().unwrap() else {
            panic!("missing duplicate")
        };
        assert!(!original.names(i, value), "duplicate survived failed bind");
    }
    // The old generation unbound, then the failed bind released its prefix.
    assert_eq!(events.try_recv(), Ok(Point::ImportsDropped(true)));
    assert_eq!(events.try_recv(), Ok(Point::ImportsDropped(true)));
    assert!(events.try_recv().is_err());
    done(app, rx)
}

#[test]
fn shared_inspection_needs_no_pool_and_refuses_software_sources() {
    let (mut app, rx) = controlled(config(Mode::Inspection), vec![]);
    let mut software = stage(1, 1);
    software.transport = Transport::SharedD3d11;
    app.send(software);
    let Message::Refused(f) = app.next(Kind::Refused).message else {
        unreachable!()
    };
    assert_eq!(f.reason, Reason::Refused(Refusal::Transport));
    assert_ne!(f.scope.session, U(0));
    assert_eq!(app.ended(1).reason, f.reason);
    let Some(p) = app.shared_plan(scene(2)) else {
        return done(app, rx);
    };
    app.send(app.grant(&p));
    app.shared_ready(&p);
    app.send(observe(p.scope, 1));
    let r = app.next(Kind::Inspection);
    assert!(r.payload.is_empty());
    assert_eq!(park(&mut app, p.scope, 2).final_counters.released, U(1));
    done(app, rx)
}

#[test]
fn withdrawal_crossing_a_shared_answer_discards_the_duplicates() {
    let (events, probe) = resources();
    let (withdrawal, w) = Gate::at(Point::Withdrawing);
    let (answer, a) = Gate::at(Point::Answering(Kind::Grant));
    let (handled, h) = applied(Kind::Grant);
    let (mut app, rx) = viewer(vec![probe, w, a, h]);
    let Some(p) = app.shared_plan(scene(1)) else {
        return done(app, rx);
    };
    let (g, pool) = app.shared_grant(&p, 1);
    app.send(Park {
        command: U(1),
        target: ParkTarget::Scope(p.scope),
    });
    // The engine has closed the reply cell. The reader can still take
    // the pending question until the governor removes it.
    withdrawal.wait();
    app.send(g);
    answer.wait();
    let Ok(Point::Duplicate(value)) = events.try_recv() else {
        panic!("the crossing answer must own its duplicate")
    };
    assert!(pool.names(0, value));
    withdrawal.open();
    let Message::Withdrawn(t) = app.next(Kind::Withdrawn).message else {
        unreachable!()
    };
    assert_eq!(t.request, p.request);
    assert_eq!(app.ended(1).reason, Reason::Parked);
    app.next(Kind::Parked);
    answer.open();
    handled.recv_timeout(WATCH).unwrap();
    assert!(
        !pool.names(0, value),
        "unaccepted reply retained a duplicate"
    );
    assert!(events.try_recv().is_err());
    done(app, rx)
}

#[test]
fn d3d11va_reaches_the_shared_pool_with_the_software_selection_and_sdr_codes() {
    let (mut app, rx) = viewer(vec![]);
    let video = support::shared::video(1);
    let Some(p) = app.shared_plan(video.clone()) else {
        return done(app, rx);
    };
    assert_eq!(p.clips[0].decode_path, DecodePath::D3d11va);
    let (g, pool) = app.shared_grant(&p, 1);
    app.send(g);
    app.shared_ready(&p);
    let mut software = video.clone();
    software.transport = Transport::Planes;
    software.project.get_mut("media_pool").unwrap()["item0"]["decode_path"]["lane"] = "sw".into();
    let mut last = None;
    for (epoch, time) in [(1, 0), (2, 40_000)] {
        let mut sample = observe(p.scope, epoch);
        sample.audible_us = I(time);
        app.send(sample);
        let Some(pic) = app.decoded_picture() else {
            return done(app, rx);
        };
        let actual = pool.read(pic.publication.output);
        let (expected, pts) = render(&software, time);
        assert_eq!(pic.selections.len(), 1);
        assert_eq!(Some(pic.selections[0].pts_us.0), pts);
        assert_eq!(actual.len(), expected.len());
        assert!(actual
            .as_chunks::<4>()
            .0
            .iter()
            .chain(expected.as_chunks::<4>().0)
            .all(|px| px[3] == 255));
        // Shared input rounds before composition. At the half-float boundary
        // the planes route can export the adjacent code.
        assert!(actual.iter().zip(expected).all(|(a, b)| a.abs_diff(b) <= 1));
        let (exact, _) = render(&video, time);
        assert_eq!(actual.len(), exact.len());
        assert_eq!(actual.iter().zip(exact).position(|(a, b)| *a != b), None);
        assert!(last.as_ref() != Some(&actual));
        last = Some(actual);
        app.send(release(p.scope, pic.publication));
    }
    let end = park(&mut app, p.scope, 1);
    assert!(end.final_counters.decoder.frames_decoded.0 > 0);
    assert_eq!(end.final_counters.decoder.readback_wait_total_us, U(0));
    done(app, rx)
}

#[test]
fn replacement_retires_the_old_pool_before_publishing_into_the_new_one() {
    let (mut app, rx) = viewer(vec![]);
    let Some(old) = app.shared_plan(scene(1)) else {
        return done(app, rx);
    };
    let (g, first) = app.shared_grant(&old, 1);
    app.send(g);
    let before = app.shared_ready(&old);
    app.send(observe(old.scope, 1));
    let held = app.shared_picture();
    let pixels = first.read(held.publication.output);
    let mut change = scene(2);
    change.project.get_mut("compositions").unwrap()["timeline"]["tracks"][0]["layers"][0]
        ["params"]["color"]["value"]["r"] = 22.into();
    let next = app.shared_plan(change.clone()).unwrap();
    let (g, second) = app.shared_grant(&next, 1);
    assert!(first.read(held.publication.output) == pixels);
    app.send(g);
    let end = app.ended(1);
    assert_eq!(end.reason, Reason::Replaced);
    assert_eq!(end.last_publication, Some(held.publication));
    assert_eq!(end.outstanding.abandoned, U(1));
    assert!(first.read(held.publication.output) == pixels);
    drop(first);
    let after = app.shared_ready(&next);
    assert_ne!(before.output_set, after.output_set);
    app.send(observe(next.scope, 1));
    let pic = app.shared_picture();
    assert_eq!(pic.publication.output_set, after.output_set);
    let new = second.read(pic.publication.output);
    assert!(new != pixels);
    assert!(new == reference(&change));
    app.send(release(next.scope, pic.publication));
    park(&mut app, next.scope, 2);
    done(app, rx)
}
