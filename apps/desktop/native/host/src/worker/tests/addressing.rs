use super::*;

fn question(app: &mut App, command: u64) -> Box<Planned> {
    app.send(stage(command, 0));
    let Message::Planned(p) = app.next(Kind::Planned).message else {
        unreachable!()
    };
    p
}

fn fail(scope: Scope, origin: Origin) -> Fault {
    Fault {
        scope: Some(scope),
        origin,
        kind: FaultKind::Delivery,
        message: "delivery".into(),
    }
}

#[test]
fn park_by_scope_leaves_the_other_attempt_live() {
    for serving in [true, false] {
        let (mut app, rx) = real(Mode::Inspection);
        let old = app.ready(stage(1, 0));
        let q = question(&mut app, 2);
        let target = if serving { old } else { q.scope };
        app.send(Park {
            command: U(1),
            target: ParkTarget::Scope(target),
        });
        if !serving {
            app.next(Kind::Withdrawn);
        }
        let end = app.ended(if serving { 1 } else { 2 });
        assert_eq!((end.scope, end.reason), (target, Reason::Parked));
        app.next(Kind::Parked);
        let live = if serving {
            app.send(app.grant(&q));
            let Message::Ready(r) = app.next(Kind::Ready).message else {
                unreachable!()
            };
            assert_eq!(r.scope, q.scope);
            q.scope
        } else {
            old
        };
        app.send(observe(live, 1));
        let Message::Inspection(pic) = app.next(Kind::Inspection).message else {
            unreachable!()
        };
        assert_eq!(pic.scope, live);
        app.send(shutdown());
        assert_eq!(
            app.ended(if serving { 2 } else { 1 }).reason,
            Reason::Shutdown
        );
        app.bye();
        assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
    }
}

#[test]
fn scoped_fault_preserves_the_first_origin_and_the_other_attempt() {
    let (hold, h) = Gate::at(Point::Withdrawing);
    let (seen, a) = applied(Kind::Fault);
    let (mut app, rx) = controlled(launch(Mode::Inspection), vec![h, a]);
    let live = app.ready(stage(1, 0));
    let q = question(&mut app, 2);
    app.send(fail(q.scope, Origin::Page));
    hold.wait();
    app.send(fail(q.scope, Origin::Preload));
    seen.recv_timeout(WATCH).unwrap();
    seen.recv_timeout(WATCH).unwrap();
    hold.open();
    app.next(Kind::Withdrawn);
    let end = app.ended(2);
    assert_eq!(
        (end.scope, end.origin, end.reason),
        (q.scope, Origin::Page, Reason::Host("delivery".into()))
    );
    app.send(observe(live, 1));
    app.next(Kind::Inspection);
    app.send(shutdown());
    assert_eq!(app.ended(1).reason, Reason::Shutdown);
    app.bye();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

#[test]
fn both_rejection_paths_report_whether_the_serving_scene_can_continue() {
    for engine in [true, false] {
        for invalid in [false, true] {
            for stop in [
                None,
                Some(Kind::Park),
                Some(Kind::Fault),
                Some(Kind::Shutdown),
            ] {
                let (decision, d) = Gate::at(if engine {
                    Point::Refusing
                } else {
                    Point::Adapting(U(2))
                });
                let (applied, a) = Gate::at(Point::After(stop.unwrap_or(Kind::Fault)));
                let (retiring, u) = Gate::at(Point::Unbinding);
                let (mut app, rx) = controlled(launch(Mode::Inspection), vec![d, a, u]);
                let live = app.ready(stage(1, 0));
                if engine {
                    let q = question(&mut app, 2);
                    if invalid {
                        let mut grant = app.grant(&q);
                        grant.fixed_reservation = U(0);
                        app.send(grant);
                    } else {
                        app.send(DenyPlan {
                            scope: q.scope,
                            command: q.command,
                            request: q.request,
                            plan: q.plan,
                            reason: Denial::Area,
                            detail: "area".into(),
                        });
                    }
                } else {
                    let mut s = stage(2, 1);
                    if invalid {
                        s.project.clear()
                    } else {
                        s.paths.clear()
                    }
                    app.send(s);
                }
                decision.wait();
                match stop {
                    Some(Kind::Park) => app.send(Park {
                        target: ParkTarget::Scope(live),
                        command: U(1),
                    }),
                    Some(Kind::Fault) => app.send(fail(live, Origin::Page)),
                    Some(Kind::Shutdown) => app.send(shutdown()),
                    None => {}
                    _ => unreachable!(),
                }
                if stop.is_some() {
                    applied.wait();
                    applied.open();
                }
                decision.open();
                let (session, usable) = match app
                    .next(if invalid {
                        Kind::Invalid
                    } else {
                        Kind::Refused
                    })
                    .message
                {
                    Message::Invalid(i) => (i.scope.session, i.previous_scene_usable),
                    Message::Refused(f) => (f.scope.session, f.previous_scene_usable),
                    _ => unreachable!(),
                };
                assert_eq!(session != U(0), engine);
                assert_eq!(usable, stop.is_none(), "{stop:?}, engine {engine}");
                if engine {
                    app.ended(2);
                }
                if stop.is_none() {
                    app.send(shutdown())
                }
                retiring.wait();
                retiring.open();
                app.ended(1);
                if stop == Some(Kind::Park) {
                    app.next(Kind::Parked);
                }
                if matches!(stop, Some(Kind::Park | Kind::Fault)) {
                    app.send(shutdown());
                }
                app.bye();
                assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
            }
        }
    }
}

#[test]
fn finishing_a_rejection_preserves_the_next_commands_pending_park() {
    let (rejected, r) = Gate::at(Point::Rejected);
    let (parked, p) = Gate::at(Point::After(Kind::Park));
    let (mut app, rx) = controlled(launch(Mode::Inspection), vec![r, p]);
    let mut bad = stage(1, 0);
    bad.project.clear();
    app.send(bad);
    rejected.wait();
    app.next(Kind::Invalid);
    app.send(stage(2, 0));
    app.send(Park {
        command: U(1),
        target: ParkTarget::StageCommand(U(2)),
    });
    parked.wait();
    parked.open();
    rejected.open();
    assert_eq!(app.ended(2).reason, Reason::Parked);
    app.next(Kind::Parked);
    done(app, rx);
}
