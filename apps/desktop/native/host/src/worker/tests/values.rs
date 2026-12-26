use super::*;

fn picture(app: &mut App) -> Box<Picture> {
    let Message::Picture(pic) = app.next(Kind::Picture).message else {
        unreachable!()
    };
    pic
}

#[test]
fn picture_publication_omits_inputs_for_a_scene_without_supplied_pictures() {
    let (mut app, rx) = real(Mode::Viewer);
    let scope = app.ready(stage(1, 0));
    app.send(observe(scope, 1));
    let frame = picture(&mut app);
    assert!(frame.inputs.is_none());
    app.send(release(scope, frame.publication));
    supplied::park(&mut app, scope);
    done(app, rx);
}

#[test]
fn viewer_reuses_a_released_output_during_the_previous_flush() {
    let mut config = launch(Mode::Viewer);
    config.allowance.pictures = 1;
    config.allowance.progress = 0;
    let (mut app, input, pipe) = pipes(&config);
    let (output, step) = transport::stepped_output(pipe);
    let (publishing, started) = mpsc::channel();
    let (unbind, u) = Gate::at(Point::Unbinding);
    let probe: Probe = Arc::new(move |point| {
        if point == Point::Publishing {
            publishing.send(()).unwrap();
        }
    });
    let rx = with_streams(config, input, output, vec![probe, u]);
    app.hello();
    step.send(()).unwrap();
    app.send(stage(1, 0));
    let Message::Planned(p) = app.next(Kind::Planned).message else {
        unreachable!()
    };
    step.send(()).unwrap();
    app.send(app.grant(&p));
    app.next(Kind::Ready);
    step.send(()).unwrap();

    app.send(observe(p.scope, 1));
    let first = picture(&mut app).publication;
    app.send(release(p.scope, first));
    app.send(observe(p.scope, 2));
    started.recv_timeout(WATCH).unwrap();
    started.recv_timeout(WATCH).unwrap();
    // Publication is committed before the sink callback. Unbind proves
    // the second enqueue finished while the first flush was still held.
    app.send(shutdown());
    unbind.wait();
    drop(step);
    unbind.open();
    let second = picture(&mut app).publication;
    assert_eq!((second.output, second.epoch), (first.output, U(2)));
    assert!(second.ticket > first.ticket);
    let end = app.ended(1);
    assert_eq!(end.reason, Reason::Shutdown);
    assert_eq!(end.final_counters.published, U(2));
    assert_eq!(end.final_counters.released, U(1));
    app.bye();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

#[test]
fn two_outputs_wait_for_the_exact_destination_to_return() {
    for release_first in [false, true] {
        let (mut app, rx) = real(Mode::Viewer);
        app.send(stage(1, 0));
        let Message::Planned(plan) = app.next(Kind::Planned).message else {
            unreachable!()
        };
        let mut grant = app.grant(&plan);
        let Outputs::Bytes {
            count,
            reservation_ids,
            ..
        } = &mut grant.outputs
        else {
            unreachable!()
        };
        *count = 2;
        reservation_ids.push(U(2));
        app.send(grant);
        let Message::Ready(ready) = app.next(Kind::Ready).message else {
            unreachable!()
        };
        assert_eq!(ready.output_count, 2);
        let scope = ready.scope;
        app.send(observe(scope, 1));
        let first = picture(&mut app).publication;
        app.send(observe(scope, 2));
        let second = picture(&mut app).publication;
        assert_ne!(first.output, second.output);
        app.send(observe(scope, 3));
        loop {
            let Message::Progress(p) = app.next(Kind::Progress).message else {
                unreachable!()
            };
            if p.counters.scheduling.completed >= U(3) {
                assert_eq!((p.counters.published, p.counters.released), (U(2), U(0)));
                break;
            }
        }
        let (free, held) = if release_first {
            (first, second)
        } else {
            (second, first)
        };
        app.send(release(scope, free));
        let third = picture(&mut app).publication;
        assert_eq!((third.output, third.epoch), (free.output, U(3)));
        app.send(release(scope, held));
        app.send(observe(scope, 4));
        let fourth = picture(&mut app).publication;
        assert_eq!((fourth.output, fourth.epoch), (held.output, U(4)));
        app.send(shutdown());
        let end = app.ended(1);
        assert_eq!(end.final_counters.released, U(2));
        assert_eq!(end.outstanding.leased, U(2));
        assert_eq!(end.outstanding.abandoned, U(2));
        app.bye();
        assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
    }
}

#[test]
fn a_committed_picture_cannot_echo_a_newer_epoch() {
    let (publishing, p) = Gate::at(Point::Publishing);
    let (seen, after) = applied(Kind::Observe);
    let (mut app, rx) = controlled(launch(Mode::Viewer), vec![p, after]);
    let scope = app.ready(stage(1, 0));
    app.send(observe(scope, 1));
    publishing.wait();
    seen.recv_timeout(WATCH).unwrap();
    app.send(observe(scope, 2));
    seen.recv_timeout(WATCH).unwrap();
    publishing.open();
    let old = picture(&mut app);
    assert_eq!(old.publication.epoch, U(1));
    assert_eq!(old.observation, None);
    app.send(release(scope, old.publication));
    let current = picture(&mut app);
    assert_eq!(current.publication.epoch, U(2));
    assert_eq!(current.observation.unwrap().epoch, U(2));
    app.send(shutdown());
    app.ended(1);
    app.bye();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

#[test]
fn arrival_is_between_the_previous_publication_and_the_copy_it_drives() {
    let (mut app, rx) = real(Mode::Viewer);
    let scope = app.ready(stage(1, 0));
    app.send(observe(scope, 1));
    let first = picture(&mut app);
    app.send(release(scope, first.publication));
    let observation = observe(scope, 2);
    app.send(observation.clone());
    let second = picture(&mut app);
    let echo = second.observation.unwrap();
    assert_eq!(
        (echo.epoch, echo.sequence, echo.main_send_us),
        (
            observation.epoch,
            observation.sequence,
            observation.main_send_us
        )
    );
    assert!(first.timing.published_us <= echo.observed_us);
    assert!(echo.observed_us <= second.timing.copy_started_us);
    app.send(shutdown());
    app.ended(1);
    app.bye();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

#[test]
fn progress_starts_at_one_in_each_session() {
    let mut config = launch(Mode::Inspection);
    config.progress_us = u64::MAX;
    let (mut app, rx) = start(config, Arc::new(DecoderFactory::new(1).unwrap()));
    for command in [1, 2] {
        let scope = app.ready(stage(command, 0));
        app.send(observe(scope, 1));
        app.next(Kind::Inspection);
        app.send(Park {
            command: U(command),
            target: ParkTarget::Scope(scope),
        });
        app.ended(command);
        app.next(Kind::Parked);
        let sequences: Vec<_> = app
            .log
            .iter()
            .filter_map(|m| match m {
                Message::Progress(p) if p.scope == scope => Some(p.report_sequence),
                _ => None,
            })
            .collect();
        assert_eq!(sequences, [U(1)]);
    }
    done(app, rx)
}

fn hardware_must_exist() -> bool {
    std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|v| v == "1")
}

#[test]
fn quote_carries_the_project_grid_and_the_hardware_requirement() {
    let (mut app, rx) = real(Mode::Inspection);
    for (n, hardware) in [(1, false), (2, true)] {
        let mut s = stage(n, 0);
        let root = &mut s.project.get_mut("compositions").unwrap()["timeline"];
        root["fps"] = serde_json::json!({"num":30000,"den":1001});
        root["duration_us"] = 1_234_567.into();
        s.require_hardware = hardware;
        app.send(s);
        let q = match app.next_of(&[Kind::Planned, Kind::Refused]).message {
            Message::Planned(q) => q,
            Message::Refused(_) if hardware && !hardware_must_exist() => {
                assert_eq!(app.ended(n).reason, Reason::Refused(Refusal::Adapter));
                eprintln!("skipping the hardware quote: no hardware adapter");
                continue;
            }
            m => panic!("{m:?}"),
        };
        assert_eq!(
            (q.rate.num, q.rate.den, q.duration_us),
            (30000, 1001, I(1_234_567))
        );
        assert_eq!(q.require_hardware, hardware);
        #[cfg(not(windows))]
        assert_eq!(q.adapter_luid, None);
        app.send(DenyPlan {
            scope: q.scope,
            command: q.command,
            request: q.request,
            plan: q.plan,
            reason: Denial::Resource,
            detail: "stop at quote".into(),
        });
        app.next(Kind::Refused);
        app.ended(n);
    }
    done(app, rx)
}

#[test]
fn unresolved_empty_and_nul_paths_are_rejected_before_submission() {
    let (mut app, rx) = real(Mode::Inspection);
    for (n, path) in [(1, None), (2, Some("")), (3, Some("one\0two"))] {
        let mut s = stage(n, 1);
        s.paths.clear();
        if let Some(path) = path {
            s.paths.insert("item0".into(), path.into());
        }
        app.send(s);
        if path.is_none() {
            let Message::Refused(f) = app.next(Kind::Refused).message else {
                unreachable!()
            };
            assert_eq!((f.command, f.scope.session), (U(n), U(0)));
            assert!(matches!(f.reason,Reason::Refused(Refusal::Other(m)) if m.contains("item0")));
        } else {
            let Message::Invalid(i) = app.next(Kind::Invalid).message else {
                unreachable!()
            };
            assert_eq!((i.command, i.scope.session), (U(n), U(0)));
        }
    }
    done(app, rx)
}
