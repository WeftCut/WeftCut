use super::{tests::*, *};

pub(crate) fn fresh() -> Conversation {
    Conversation::new(U(1), LIMITS, offer())
}
fn accept(c: &mut Conversation, message: impl Into<Message>) -> Outcome {
    let message = message.into();
    let sender = message.kind().sender().unwrap();
    let serial = c.next_serial(sender);
    let mut r = record(message, serial.map_or(0, |n| n.0));
    if matches!(r.message, Message::Hello(_) | Message::HelloAck(_)) {
        r.serial = None;
        r.seen = None;
    }
    if r.serial.is_some() {
        r.seen = Some(c.seen(sender));
    }
    c.apply(sender, &r)
}
pub(crate) fn deliver(c: &mut Conversation, message: impl Into<Message>) {
    assert_eq!(accept(c, message), Outcome::Deliver);
}
pub(crate) fn parked() -> Conversation {
    let mut c = fresh();
    deliver(&mut c, offer());
    deliver(&mut c, negotiate(&offer(), &offer()).unwrap());
    c
}
pub(crate) fn awaiting() -> Conversation {
    let mut c = parked();
    deliver(&mut c, stage());
    deliver(&mut c, planned());
    c
}
pub(crate) fn serving() -> Conversation {
    let mut c = awaiting();
    deliver(&mut c, grant());
    deliver(&mut c, ready());
    c
}

#[test]
fn stage_must_use_negotiated_delivery() {
    let wrong = Stage {
        delivery: Delivery::SharedD3d11,
        ..stage()
    };
    assert_eq!(
        accept(&mut parked(), wrong),
        Outcome::Fault(Violation::Delivery)
    );
}

#[test]
fn plan_must_use_negotiated_delivery() {
    let mut c = parked();
    deliver(&mut c, stage());
    let wrong = Planned {
        delivery: Delivery::SharedD3d11,
        ..planned()
    };
    assert_eq!(accept(&mut c, wrong), Outcome::Fault(Violation::Graph));
}

#[test]
fn ready_must_use_negotiated_delivery() {
    let mut c = awaiting();
    deliver(&mut c, grant());
    let wrong = Ready {
        delivery: Delivery::SharedD3d11,
        ..ready()
    };
    assert_eq!(accept(&mut c, wrong), Outcome::Fault(Violation::Binding));
}

#[test]
fn source_failure_belongs_to_the_serving_scope() {
    let mut c = serving();
    let mut event = SourceFailed {
        scope: S,
        source: SourceFailure {
            path: "clip".into(),
            version: None,
            decode_path: DecodePath::D3d11va,
            phase: SourcePhase::Open,
            kind: SourceFailureKind::Decode,
            message: "open failed".into(),
        },
    };
    deliver(&mut c, event.clone());
    event.scope.session = U(S.session.0 + 1);
    assert_eq!(accept(&mut c, event), Outcome::Fault(Violation::Graph));
}

#[test]
fn negotiation_is_mandatory_and_faults_are_sticky() {
    let mut c = fresh();
    assert_eq!(
        accept(&mut c, stage()),
        Outcome::Fault(Violation::Handshake)
    );
    assert_eq!(
        accept(&mut c, offer()),
        Outcome::Fault(Violation::Handshake)
    );
    let mut c = fresh();
    deliver(&mut c, offer());
    assert_eq!(
        accept(&mut c, stage()),
        Outcome::Fault(Violation::Handshake)
    );
    let mut c = fresh();
    let mut h = offer();
    h.features.push("unknown".into());
    assert_eq!(accept(&mut c, h), Outcome::Fault(Violation::Feature));
    let mut c = fresh();
    deliver(&mut c, offer());
    let mut ack = negotiate(&offer(), &offer()).unwrap();
    ack.limits.max_header_bytes += 1;
    assert_eq!(accept(&mut c, ack), Outcome::Fault(Violation::Handshake));
    let mut c = parked();
    assert_eq!(
        accept(&mut c, offer()),
        Outcome::Fault(Violation::Handshake)
    );
}

#[test]
fn scope_serial_version_and_direction_are_checked_across_kinds() {
    let c = awaiting();
    let mut wrong = record(grant(), 2);
    wrong.worker = U(9);
    assert_eq!(
        c.clone().apply(Endpoint::Main, &wrong),
        Outcome::Fault(Violation::Worker)
    );
    wrong.worker = U(1);
    wrong.version.minor = 1;
    assert_eq!(
        c.clone().apply(Endpoint::Main, &wrong),
        Outcome::Fault(Violation::Version)
    );
    for n in [0, 1, 3] {
        assert_eq!(
            c.clone().apply(Endpoint::Main, &record(grant(), n)),
            Outcome::Fault(Violation::Serial)
        );
    }
    assert_eq!(
        c.clone().apply(Endpoint::Worker, &record(grant(), 2)),
        Outcome::Fault(Violation::Direction)
    );
    assert_eq!(accept(&mut c.clone(), grant()), Outcome::Deliver);
}

#[test]
fn one_candidate_can_coexist_with_the_previous_scene() {
    let mut c = serving();
    let mut next = stage();
    next.command = U(22);
    next.revision = U(30);
    deliver(&mut c, next.clone());
    assert_eq!(
        accept(&mut c.clone(), next.clone()),
        Outcome::Fault(Violation::Graph)
    );
    deliver(&mut c, observe());
    let scope = Scope {
        revision: next.revision,
        session: U(0),
        ..S
    };
    deliver(
        &mut c,
        Invalid {
            scope,
            command: next.command,
            error: Invalidity::Project("broken".into()),
            previous_scene_usable: true,
        },
    );
    deliver(&mut c, picture());
    next.command = U(23);
    deliver(&mut c, next);
}

#[test]
fn grants_are_exact_single_use_and_opening_can_observe() {
    let mut c = awaiting();
    deliver(&mut c, observe());
    for bad in [
        Grant {
            plan: U(0),
            ..grant()
        },
        Grant {
            request: U(30),
            ..grant()
        },
        Grant {
            command: U(99),
            ..grant()
        },
        Grant {
            scope: Scope {
                revision: U(91),
                ..S
            },
            ..grant()
        },
    ] {
        assert_eq!(
            accept(&mut c.clone(), bad),
            Outcome::Fault(Violation::Answer)
        );
    }
    assert_eq!(
        accept(
            &mut c.clone(),
            Grant {
                retained_credits: vec![U(9)],
                ..grant()
            }
        ),
        Outcome::Fault(Violation::Credits)
    );
    deliver(&mut c, grant());
    assert_eq!(accept(&mut c, grant()), Outcome::Fault(Violation::Answer));
    assert_eq!(accept(&mut c, ready()), Outcome::Fault(Violation::Answer));
}

fn crossing(c: &mut Conversation, message: impl Into<Message>, seen: u64) -> Outcome {
    let m = message.into();
    let sender = m.kind().sender().unwrap();
    let mut r = record(m, c.next_serial(sender).unwrap().0);
    r.seen = Some(U(seen));
    c.apply(sender, &r)
}

#[test]
fn withdrawals_win_on_either_side_of_a_crossing_answer() {
    let mut c = serving();
    deliver(&mut c, capacity());
    let w = Withdrawn {
        scope: S,
        request: U(14),
        kind: Question::Capacity,
    };
    let mut main = c.clone();
    deliver(&mut c, w.clone());
    assert_eq!(
        accept(&mut c.clone(), answer()),
        Outcome::Fault(Violation::Answer)
    );
    assert_eq!(
        crossing(&mut c, answer(), 3),
        Outcome::Stale(Stale::Withdrawn)
    );
    deliver(&mut main, answer());
    assert_eq!(
        accept(&mut main.clone(), w.clone()),
        Outcome::Stale(Stale::Withdrawn)
    );
    assert_eq!(crossing(&mut main, w, 2), Outcome::Stale(Stale::Withdrawn));
    for side in [&mut main, &mut c] {
        deliver(
            side,
            Capacity {
                request: U(16),
                ..capacity()
            },
        );
        assert_eq!(
            accept(
                &mut side.clone(),
                CapacityAnswer {
                    request: U(16),
                    ..answer()
                }
            ),
            Outcome::Fault(Violation::Credits)
        );
        deliver(
            side,
            CapacityAnswer {
                request: U(16),
                decision: Decision::Granted(vec![U(17)]),
                ..answer()
            },
        );
    }
}

#[test]
fn simultaneous_questions_require_distinct_ordered_credit_batches() {
    let mut c = serving();
    assert_eq!(
        accept(&mut c.clone(), answer()),
        Outcome::Fault(Violation::Answer)
    );
    deliver(&mut c, capacity());
    assert_eq!(
        accept(
            &mut c.clone(),
            CapacityAnswer {
                request: U(17),
                ..answer()
            }
        ),
        Outcome::Fault(Violation::Answer)
    );
    deliver(
        &mut c,
        Capacity {
            spare: true,
            request: U(16),
            ..capacity()
        },
    );
    deliver(
        &mut c,
        CapacityAnswer {
            request: U(16),
            decision: Decision::Granted(vec![U(25)]),
            ..answer()
        },
    );
    for ids in [
        vec![],
        vec![U(0)],
        vec![U(24)],
        vec![U(25)],
        vec![U(15), U(16)],
    ] {
        assert_eq!(
            accept(
                &mut c.clone(),
                CapacityAnswer {
                    decision: Decision::Granted(ids),
                    ..answer()
                }
            ),
            Outcome::Fault(Violation::Credits)
        );
    }
    assert_eq!(
        crossing(
            &mut c.clone(),
            Capacity {
                spare: true,
                request: U(17),
                ..capacity()
            },
            2
        ),
        Outcome::Fault(Violation::Answer)
    );
    let next = CapacityAnswer {
        decision: Decision::Granted(vec![U(26)]),
        ..answer()
    };
    deliver(&mut c, next.clone());
    assert_eq!(accept(&mut c, next), Outcome::Fault(Violation::Answer));
}

#[test]
fn old_samples_and_bad_releases_never_reach_current_ownership() {
    let mut c = serving();
    deliver(&mut c, picture());
    assert_eq!(
        accept(
            &mut c,
            Release {
                ticket: U(99),
                ..release()
            }
        ),
        Outcome::Stale(Stale::Release)
    );
    assert_eq!(
        accept(
            &mut c,
            Release {
                output_set: U(99),
                ..release()
            }
        ),
        Outcome::Stale(Stale::Release)
    );
    deliver(&mut c, release());
    assert_eq!(accept(&mut c, release()), Outcome::Stale(Stale::Release));
    assert_eq!(c.stale_count(Stale::Release), 3);
    deliver(&mut c, ended());
    for (m, why) in [
        (observe().into(), Stale::Observation),
        (Message::from(release()), Stale::Release),
        (
            Fault {
                scope: Some(S),
                origin: Origin::Main,
                kind: FaultKind::Host,
                message: String::new(),
            }
            .into(),
            Stale::Fault,
        ),
    ] {
        assert_eq!(crossing(&mut c.clone(), m.clone(), 3), Outcome::Stale(why));
        assert_eq!(accept(&mut c.clone(), m), Outcome::Fault(Violation::Graph));
    }
}

#[test]
fn park_is_work_once_and_completion_follows_ended() {
    let mut c = serving();
    let park = Park {
        command: U(42),
        target: ParkTarget::Scope(S),
    };
    let ack = Parked {
        command: U(42),
        scope: S,
        retired_output_set: Some(U(11)),
    };
    deliver(&mut c, park.clone());
    assert_eq!(
        accept(&mut c, park.clone()),
        Outcome::Stale(Stale::ParkPending)
    );
    assert_eq!(
        accept(&mut c.clone(), ack.clone()),
        Outcome::Fault(Violation::Graph)
    );
    deliver(&mut c, ended());
    assert_eq!(
        accept(&mut c.clone(), park.clone()),
        Outcome::Fault(Violation::Graph)
    );
    deliver(&mut c, ack.clone());
    assert_eq!(
        crossing(&mut c.clone(), park.clone(), 2),
        Outcome::Stale(Stale::AlreadyParked)
    );
    assert_eq!(
        crossing(&mut c.clone(), park.clone(), 3),
        Outcome::Fault(Violation::Graph)
    );
    assert_eq!(
        accept(&mut c.clone(), park),
        Outcome::Fault(Violation::Graph)
    );
    assert_eq!(accept(&mut c, ack), Outcome::Fault(Violation::Graph));
    let mut c = parked();
    deliver(&mut c, stage());
    deliver(
        &mut c,
        Park {
            command: U(42),
            target: ParkTarget::StageCommand(U(2)),
        },
    );
    deliver(&mut c, ended());
    deliver(
        &mut c,
        Parked {
            command: U(42),
            scope: S,
            retired_output_set: None,
        },
    );
}

#[test]
fn grant_and_binding_must_agree_before_any_picture() {
    let mut c = awaiting();
    let mut invalid = grant();
    if let Outputs::Bytes { count, .. } = &mut invalid.outputs {
        *count = 0;
    }
    deliver(&mut c, invalid);
    assert_eq!(accept(&mut c, ready()), Outcome::Fault(Violation::Binding));
    let mut c = awaiting();
    deliver(&mut c, grant());
    assert_eq!(
        accept(
            &mut c,
            Ready {
                output_count: 2,
                ..ready()
            }
        ),
        Outcome::Fault(Violation::Binding)
    );
    let mut c = serving();
    assert_eq!(c.admitted(), Some(8));
    deliver(&mut c, picture());
    assert_eq!(
        accept(&mut c, picture()),
        Outcome::Fault(Violation::Binding)
    );
}

#[test]
fn shutdown_allows_cleanup_and_terminates_at_bye() {
    let mut c = serving();
    deliver(
        &mut c,
        Shutdown {
            command: U(12),
            reason: "done".into(),
        },
    );
    assert_eq!(
        accept(
            &mut c.clone(),
            Stage {
                command: U(99),
                ..stage()
            }
        ),
        Outcome::Fault(Violation::Graph)
    );
    deliver(&mut c, ended());
    deliver(
        &mut c,
        Bye {
            command: U(12),
            reason: "done".into(),
            last_session: Some(S.session),
            fatal: None,
            reporting_failed: false,
        },
    );
    assert_eq!(
        accept(&mut c, progress(1)),
        Outcome::Fault(Violation::Closed)
    );
    assert_eq!(accept(&mut c, stage()), Outcome::Fault(Violation::Closed));
}

#[test]
fn shared_handles_and_inspection_are_bound_to_their_modes() {
    for (mode, delivery) in [
        (Mode::Viewer, Delivery::SharedD3d11),
        (Mode::Viewer, Delivery::SharedIosurface),
        (Mode::Inspection, Delivery::Bytes),
        (Mode::Inspection, Delivery::SharedD3d11),
    ] {
        let h = Hello {
            mode: mode.clone(),
            deliveries: vec![delivery],
            ..offer()
        };
        let mut c = Conversation::new(U(1), LIMITS, h.clone());
        deliver(&mut c, h.clone());
        deliver(&mut c, negotiate(&h, &h).unwrap());
        deliver(
            &mut c,
            Stage {
                delivery,
                ..stage()
            },
        );
        deliver(
            &mut c,
            Planned {
                adapter_luid: Some("00000000:00000001".into()),
                delivery,
                ..planned()
            },
        );
        let r = Ready {
            delivery,
            ..ready()
        };
        let outputs = match mode {
            Mode::Viewer if delivery == Delivery::SharedIosurface => Outputs::SharedIosurface {
                output_set: U(6),
                width: 2,
                height: 1,
                format: Rgba::Rgba8,
                alpha: Premultiplied::Premultiplied,
                reservation_ids: vec![U(8)],
            },
            Mode::Viewer => Outputs::SharedD3d11 {
                output_set: U(6),
                width: 2,
                height: 1,
                format: Rgba::Rgba8,
                alpha: Premultiplied::Premultiplied,
                adapter_luid: "00000000:00000001".into(),
                owner_pid: 1,
                handles: vec![U(7)],
                reservation_ids: vec![U(8)],
            },
            Mode::Inspection => Outputs::Inspection {
                output_set: U(6),
                count: 1,
            },
        };
        let mut bad = outputs.clone();
        match &mut bad {
            Outputs::SharedD3d11 {
                handles,
                reservation_ids,
                ..
            } => {
                handles.clear();
                reservation_ids.clear();
            }
            Outputs::SharedIosurface {
                reservation_ids, ..
            } => reservation_ids[0] = U(0),
            Outputs::Inspection { count, .. } => *count = 0,
            _ => unreachable!(),
        }
        let mut invalid = c.clone();
        deliver(
            &mut invalid,
            Grant {
                outputs: bad,
                ..grant()
            },
        );
        assert_eq!(
            accept(&mut invalid, r.clone()),
            Outcome::Fault(Violation::Binding)
        );
        deliver(&mut c, Grant { outputs, ..grant() });
        deliver(&mut c, r);
        let mut p = picture();
        p.delivery = delivery;
        if mode == Mode::Viewer {
            assert_eq!(c.admitted(), Some(0));
            let other = if delivery == Delivery::SharedD3d11 {
                Delivery::SharedIosurface
            } else {
                Delivery::SharedD3d11
            };
            assert_eq!(
                accept(
                    &mut c.clone(),
                    Picture {
                        delivery: other,
                        ..p.clone()
                    }
                ),
                Outcome::Fault(Violation::Delivery)
            );
            deliver(&mut c, p);
            deliver(&mut c, release());
        } else {
            assert_eq!(c.admitted(), None);
            assert_eq!(
                accept(&mut c.clone(), p.clone()),
                Outcome::Fault(Violation::Payload)
            );
            deliver(
                &mut c,
                Inspection {
                    scope: S,
                    publication: p.publication,
                    selections: p.selections,
                    timing: p.timing,
                    observation: p.observation,
                },
            );
        }
    }
}

#[test]
fn replacement_preserves_retained_credits_and_original_ticket_scope() {
    let mut c = serving();
    deliver(&mut c, capacity());
    deliver(&mut c, answer());
    deliver(&mut c, picture());
    let scope = Scope {
        revision: U(18),
        session: U(19),
        ..S
    };
    let command = U(20);
    let plan = U(21);
    let request = U(22);
    deliver(
        &mut c,
        Stage {
            command,
            revision: scope.revision,
            ..stage()
        },
    );
    deliver(
        &mut c,
        Planned {
            scope,
            command,
            plan,
            request,
            retained: vec![Retained {
                slot: 0,
                owner: U(2),
                credit: U(15),
            }],
            ..planned()
        },
    );
    deliver(
        &mut c,
        Grant {
            scope,
            command,
            plan,
            request,
            retained_credits: vec![U(15)],
            ..grant()
        },
    );
    let r = Ready {
        scope,
        command,
        plan,
        output_set: U(23),
        ..ready()
    };
    assert_eq!(
        accept(&mut c.clone(), r.clone()),
        Outcome::Fault(Violation::Binding)
    );
    deliver(
        &mut c,
        Ended {
            reason: Reason::Replaced,
            ..ended()
        },
    );
    deliver(&mut c, r);
    deliver(
        &mut c.clone(),
        Retired {
            scope,
            credits: vec![U(15)],
            fixed_reservations: vec![],
        },
    );
    assert_eq!(
        crossing(&mut c, release(), 5),
        Outcome::Stale(Stale::Release)
    );
    deliver(
        &mut c,
        Capacity {
            scope,
            request: U(24),
            plan,
            ..capacity()
        },
    );
    assert_eq!(
        accept(
            &mut c,
            CapacityAnswer {
                scope,
                request: U(24),
                ..answer()
            }
        ),
        Outcome::Fault(Violation::Credits)
    );
}

#[test]
fn capacity_matches_exact_quoted_slots_and_lane() {
    let mut c = serving();
    let mut bad = capacity();
    bad.slots[0].input_bytes = U(0);
    assert_eq!(
        accept(&mut c.clone(), bad),
        Outcome::Fault(Violation::Answer)
    );
    let mut repeated = capacity();
    repeated.slots.extend(capacity().slots);
    assert_eq!(
        accept(&mut c.clone(), repeated),
        Outcome::Fault(Violation::Answer)
    );
    deliver(&mut c, capacity());
    assert_eq!(
        accept(
            &mut c,
            Capacity {
                request: U(15),
                ..capacity()
            }
        ),
        Outcome::Fault(Violation::Answer)
    );
}

#[test]
fn control_during_admission_requires_withdrawal_before_end() {
    let mut c = awaiting();
    deliver(
        &mut c,
        Park {
            command: U(5),
            target: ParkTarget::Scope(S),
        },
    );
    assert_eq!(
        accept(&mut c.clone(), ended()),
        Outcome::Fault(Violation::Answer)
    );
    deliver(
        &mut c,
        Withdrawn {
            scope: S,
            kind: Question::Plan,
            request: U(3),
        },
    );
    deliver(&mut c, ended());
    assert_eq!(
        accept(&mut c.clone(), grant()),
        Outcome::Fault(Violation::Answer)
    );
    assert_eq!(
        crossing(&mut c, grant(), 1),
        Outcome::Stale(Stale::Withdrawn)
    );
}

#[test]
fn pending_park_crossing_ready_still_addresses_the_original_command() {
    let mut c = serving();
    let park = Park {
        command: U(50),
        target: ParkTarget::StageCommand(U(2)),
    };
    deliver(&mut c, park);
    deliver(&mut c, ended());
    deliver(
        &mut c,
        Parked {
            command: U(50),
            scope: S,
            retired_output_set: Some(U(11)),
        },
    );
}

#[test]
fn only_exact_retirements_can_remove_held_credits() {
    let mut c = serving();
    deliver(&mut c, capacity());
    deliver(&mut c, answer());
    let t = Retired {
        scope: S,
        credits: vec![U(15)],
        fixed_reservations: vec![],
    };
    let wrong = Retired {
        scope: Scope {
            session: U(30),
            ..S
        },
        ..t.clone()
    };
    assert_eq!(
        accept(&mut c.clone(), wrong),
        Outcome::Fault(Violation::Credits)
    );
    deliver(&mut c, t.clone());
    deliver(&mut c, t.clone());
    let mut acknowledged = c.clone();
    deliver(&mut acknowledged, observe());
    assert_eq!(
        accept(&mut acknowledged, t),
        Outcome::Fault(Violation::Credits)
    );
    deliver(
        &mut c,
        Capacity {
            request: U(17),
            ..capacity()
        },
    );
    assert_eq!(
        accept(
            &mut c,
            CapacityAnswer {
                request: U(17),
                ..answer()
            }
        ),
        Outcome::Fault(Violation::Credits)
    );
}

fn park_pair(c: Conversation, target: ParkTarget, scope: Scope, set: Option<U>) {
    let p = Park {
        command: U(60),
        target,
    };
    let mut late = c.clone();
    assert_eq!(
        accept(&mut late, p.clone()),
        Outcome::Fault(Violation::Graph)
    );
    let mut early = c;
    let prior = early.seen(Endpoint::Main).0 - 1;
    assert_eq!(
        crossing(&mut early, p, prior),
        Outcome::Stale(Stale::ParkRetired)
    );
    let receipt = Parked {
        command: U(60),
        scope,
        retired_output_set: set,
    };
    assert_eq!(early.park_receipt(U(60)), Some(receipt.clone()));
    assert_eq!(
        early.park_receipts().collect::<Vec<_>>(),
        std::slice::from_ref(&receipt)
    );
    deliver(&mut early, receipt.clone());
    assert_eq!(early.park_receipt(U(60)), None);
    assert_eq!(early.park_receipts().next(), None);
    assert_eq!(
        accept(&mut early, receipt),
        Outcome::Fault(Violation::Graph)
    );
}

#[test]
fn spontaneous_end_settles_only_unseen_parks() {
    let mut c = serving();
    deliver(
        &mut c,
        Ended {
            reason: Reason::Render("failed".into()),
            ..ended()
        },
    );
    for target in [ParkTarget::Scope(S), ParkTarget::StageCommand(U(2))] {
        park_pair(c.clone(), target, S, Some(U(11)));
    }
}

#[test]
fn adapter_rejection_settles_only_unseen_parks() {
    let mut c = parked();
    deliver(&mut c, stage());
    let scope = Scope { session: U(0), ..S };
    deliver(
        &mut c,
        Invalid {
            scope,
            command: U(2),
            error: Invalidity::Project("invalid".into()),
            previous_scene_usable: false,
        },
    );
    park_pair(c, ParkTarget::StageCommand(U(2)), scope, None);
}

#[test]
fn acknowledgements_cannot_regress_or_claim_unsent_serials() {
    let c = serving();
    for (m, n) in [
        (Message::from(observe()), 0),
        (observe().into(), 3),
        (progress(1).into(), 1),
        (progress(1).into(), 3),
    ] {
        assert_eq!(
            crossing(&mut c.clone(), m, n),
            Outcome::Fault(Violation::Seen)
        );
    }
}

#[test]
fn acknowledged_cycles_leave_only_live_state() {
    let mut c = parked();
    let empty = c.collection_sizes();
    for i in 1..=256u64 {
        let scope = Scope { session: U(i), ..S };
        let command = U(i);
        let plan = U(i);
        let request = U(3 * i);
        let credit = U(i);
        deliver(&mut c, Stage { command, ..stage() });
        deliver(
            &mut c,
            Planned {
                scope,
                command,
                plan,
                request,
                ..planned()
            },
        );
        deliver(
            &mut c,
            Grant {
                scope,
                command,
                plan,
                request,
                ..grant()
            },
        );
        deliver(
            &mut c,
            Ready {
                scope,
                command,
                plan,
                output_set: U(i),
                ..ready()
            },
        );
        deliver(
            &mut c,
            Capacity {
                scope,
                request: U(3 * i + 1),
                plan,
                ..capacity()
            },
        );
        deliver(
            &mut c,
            CapacityAnswer {
                scope,
                request: U(3 * i + 1),
                decision: Decision::Granted(vec![credit]),
            },
        );
        deliver(
            &mut c,
            Capacity {
                scope,
                request: U(3 * i + 2),
                plan,
                spare: true,
                ..capacity()
            },
        );
        deliver(
            &mut c,
            Park {
                command,
                target: ParkTarget::Scope(scope),
            },
        );
        deliver(
            &mut c,
            Withdrawn {
                scope,
                request: U(3 * i + 2),
                kind: Question::Capacity,
            },
        );
        if i % 2 == 0 {
            assert_eq!(
                accept(
                    &mut c,
                    Withdrawn {
                        scope,
                        request: U(3 * i + 1),
                        kind: Question::Capacity,
                    }
                ),
                Outcome::Stale(Stale::Withdrawn)
            );
        } else {
            deliver(
                &mut c,
                Retired {
                    scope,
                    credits: vec![credit],
                    fixed_reservations: vec![],
                },
            );
        }
        deliver(
            &mut c,
            Ended {
                scope,
                command,
                reason: Reason::Render("lost".into()),
                ..ended()
            },
        );
        deliver(
            &mut c,
            Parked {
                command,
                scope,
                retired_output_set: Some(U(i)),
            },
        );
        deliver(
            &mut c,
            Fault {
                scope: None,
                origin: Origin::Main,
                kind: FaultKind::Host,
                message: String::new(),
            },
        );
        assert_eq!(c.collection_sizes(), empty);
    }
}

#[test]
fn worker_can_void_an_applied_answer_until_consumption() {
    for plan in [false, true] {
        let mut c = if plan { awaiting() } else { serving() };
        let withdrawal = if plan {
            deliver(&mut c, grant());
            Withdrawn {
                scope: S,
                request: U(3),
                kind: Question::Plan,
            }
        } else {
            deliver(&mut c, capacity());
            deliver(&mut c, answer());
            Withdrawn {
                scope: S,
                request: U(14),
                kind: Question::Capacity,
            }
        };
        let mut settled = c.clone();
        if plan {
            deliver(&mut settled, ready());
            let [_, _, _, questions, _, _] = settled.collection_sizes();
            assert_eq!(questions, 0);
        } else {
            deliver(
                &mut settled,
                Capacity {
                    request: U(16),
                    ..capacity()
                },
            );
        }
        assert_eq!(
            accept(&mut settled, withdrawal.clone()),
            Outcome::Fault(Violation::Answer)
        );
        let mut main = c.clone();
        let w = c
            .outgoing(Endpoint::Worker, withdrawal.into(), vec![])
            .unwrap();
        assert_eq!(c.apply_sent(Endpoint::Worker, &w), Outcome::Deliver);
        assert_eq!(
            main.apply(Endpoint::Worker, &w),
            Outcome::Stale(Stale::Withdrawn)
        );
        for side in [&mut c, &mut main] {
            if plan {
                assert_eq!(
                    accept(&mut side.clone(), ready()),
                    Outcome::Fault(Violation::Binding)
                );
            }
            deliver(side, ended());
            assert_eq!(side.terminal(), None);
        }
    }
}

#[test]
fn same_lane_consumption_leaves_only_the_current_question() {
    let mut c = serving();
    for i in 14..114 {
        deliver(
            &mut c,
            Capacity {
                request: U(i),
                ..capacity()
            },
        );
        deliver(
            &mut c,
            CapacityAnswer {
                request: U(i),
                decision: Decision::Granted(vec![U(i)]),
                ..answer()
            },
        );
        deliver(&mut c, progress(i));
        let [_, _, _, questions, _, _] = c.collection_sizes();
        assert_eq!(questions, 1);
    }
    deliver(
        &mut c,
        Retired {
            scope: S,
            credits: (14..114).map(U).collect(),
            fixed_reservations: vec![],
        },
    );
    deliver(&mut c, ended());
    let [_, _, _, questions, _, _] = c.collection_sizes();
    assert_eq!(questions, 0);
}

#[test]
fn local_fault_authorizes_only_the_detecting_sender() {
    let mut c = serving();
    let mut bad = progress(1);
    bad.scope.session = U(99);
    let rejected = c.outgoing(Endpoint::Worker, bad.into(), vec![]).unwrap();
    assert_eq!(
        c.apply_sent(Endpoint::Worker, &rejected),
        Outcome::Fault(Violation::Graph)
    );
    let report = ProtocolError {
        kind: Violation::Graph,
        scope: None,
        offending_serial: None,
        message: String::new(),
    };
    assert_eq!(
        c.outgoing(Endpoint::Main, report.clone().into(), vec![]),
        Err(Violation::Graph)
    );
    let last = c.outgoing(Endpoint::Worker, report.into(), vec![]).unwrap();
    assert_eq!(last.serial, rejected.serial);
    assert_eq!(c.apply_sent(Endpoint::Worker, &last), Outcome::Deliver);
}

#[test]
fn an_output_returns_only_through_its_release() {
    let mut c = serving();
    deliver(&mut c, picture());
    let mut next = picture();
    next.publication.ticket = U(14);
    assert_eq!(
        accept(&mut c.clone(), next.clone()),
        Outcome::Fault(Violation::Binding)
    );
    deliver(&mut c, release());
    deliver(&mut c, next);
}

#[test]
fn a_scope_cannot_end_while_it_holds_credits() {
    let mut c = serving();
    deliver(&mut c, capacity());
    deliver(&mut c, answer());
    assert_eq!(
        accept(&mut c.clone(), ended()),
        Outcome::Fault(Violation::Credits)
    );
    deliver(
        &mut c,
        Retired {
            scope: S,
            credits: vec![U(15)],
            fixed_reservations: vec![],
        },
    );
    deliver(&mut c, ended());
}

#[test]
fn only_the_retired_scope_itself_excuses_a_late_record() {
    let mut c = serving();
    let prior = c.seen(Endpoint::Main).0;
    deliver(&mut c, ended());
    let other = Observe {
        scope: Scope {
            session: U(99),
            ..S
        },
        ..observe()
    };
    assert_eq!(
        crossing(&mut c.clone(), other, prior),
        Outcome::Fault(Violation::Graph)
    );
    assert_eq!(
        crossing(&mut c, observe(), prior),
        Outcome::Stale(Stale::Observation)
    );
}

#[test]
fn a_new_stage_waits_for_the_park_receipt() {
    let mut c = serving();
    deliver(
        &mut c,
        Park {
            command: U(5),
            target: ParkTarget::Scope(S),
        },
    );
    let next = Stage {
        command: U(3),
        ..stage()
    };
    assert_eq!(
        accept(&mut c.clone(), next.clone()),
        Outcome::Fault(Violation::Graph)
    );
    deliver(&mut c, ended());
    assert_eq!(
        accept(&mut c.clone(), next.clone()),
        Outcome::Fault(Violation::Graph)
    );
    let receipt = c.park_receipt(U(5)).unwrap();
    deliver(&mut c, receipt);
    deliver(&mut c, next);
}

#[test]
fn bye_follows_every_owed_receipt() {
    let mut c = serving();
    deliver(
        &mut c,
        Shutdown {
            command: U(12),
            reason: "done".into(),
        },
    );
    let prior = c.seen(Endpoint::Main).0;
    deliver(&mut c, ended());
    let park = Park {
        command: U(60),
        target: ParkTarget::Scope(S),
    };
    assert_eq!(
        crossing(&mut c, park, prior),
        Outcome::Stale(Stale::ParkRetired)
    );
    let bye = Bye {
        command: U(12),
        reason: "done".into(),
        last_session: Some(S.session),
        fatal: None,
        reporting_failed: false,
    };
    assert_eq!(
        accept(&mut c.clone(), bye.clone()),
        Outcome::Fault(Violation::Graph)
    );
    let receipt = c.park_receipt(U(60)).unwrap();
    deliver(&mut c, receipt);
    deliver(&mut c, bye);
}

#[test]
fn the_host_and_ready_use_the_same_binding_check() {
    let ack = negotiate(&offer(), &offer()).unwrap();
    let quote = planned();
    let mut empty = grant();
    empty.fixed_reservation = U(0);
    let mut short = grant();
    if let Outputs::Bytes {
        bytes_per_output, ..
    } = &mut short.outputs
    {
        *bytes_per_output = U(7);
    }
    for (g, expected) in [(grant(), Some(1)), (empty, None), (short, None)] {
        assert_eq!(g.binding_count(&quote.binding_quote(), &ack), expected);
        let mut c = awaiting();
        deliver(&mut c, g);
        assert_eq!(
            accept(&mut c, ready()) == Outcome::Deliver,
            expected.is_some()
        );
    }
}

#[test]
fn shared_ready_requires_the_quoted_adapter_and_distinct_handles() {
    let delivery = Delivery::SharedD3d11;
    let id = "00000000:00000001";
    for (quoted, handles) in [
        (None, vec![U(7)]),
        (Some("00000000:00000002"), vec![U(7)]),
        (Some(id), vec![U(7), U(7)]),
    ] {
        let h = Hello {
            deliveries: vec![delivery],
            ..offer()
        };
        let mut c = Conversation::new(U(1), LIMITS, h.clone());
        deliver(&mut c, h.clone());
        deliver(&mut c, negotiate(&h, &h).unwrap());
        deliver(
            &mut c,
            Stage {
                delivery,
                ..stage()
            },
        );
        deliver(
            &mut c,
            Planned {
                adapter_luid: quoted.map(str::to_owned),
                delivery,
                ..planned()
            },
        );
        let count = handles.len() as u16;
        deliver(
            &mut c,
            Grant {
                outputs: Outputs::SharedD3d11 {
                    output_set: U(6),
                    width: 2,
                    height: 1,
                    format: Rgba::Rgba8,
                    alpha: Premultiplied::Premultiplied,
                    adapter_luid: id.into(),
                    owner_pid: 1,
                    handles,
                    reservation_ids: (1..=u64::from(count)).map(U).collect(),
                },
                ..grant()
            },
        );
        assert_eq!(
            accept(
                &mut c,
                Ready {
                    delivery,
                    output_count: count,
                    ..ready()
                }
            ),
            Outcome::Fault(Violation::Binding)
        );
    }
}

#[test]
fn an_iosurface_grant_binds_exactly_one_nonempty_set_at_the_quoted_extent() {
    let delivery = Delivery::SharedIosurface;
    let hello = Hello {
        deliveries: vec![delivery],
        ..offer()
    };
    let ack = negotiate(&hello, &hello).unwrap();
    let p = Planned {
        delivery,
        adapter_luid: None,
        ..planned()
    };
    let quote = p.binding_quote();
    let binding = |set, width, height, reservation_ids| {
        Grant {
            outputs: Outputs::SharedIosurface {
                output_set: U(set),
                width,
                height,
                format: Rgba::Rgba8,
                alpha: Premultiplied::Premultiplied,
                reservation_ids,
            },
            ..grant()
        }
        .binding_count(&quote, &ack)
    };
    let (w, h) = (p.width, p.height);
    assert_eq!(binding(1, w, h, vec![U(1), U(2)]), Some(2));
    assert_eq!(binding(1, w, h, vec![]), None);
    assert_eq!(binding(1, w, h, vec![U(1), U(1)]), None);
    assert_eq!(binding(0, w, h, vec![U(1)]), None);
    assert_eq!(binding(1, w + 1, h, vec![U(1)]), None);
    assert_eq!(binding(1, w, h + 1, vec![U(1)]), None);
}

fn with_titles(ready_now: bool) -> Conversation {
    let mut c = parked();
    let mut s = stage();
    s.pictures = (5..12)
        .map(|key| LayerPicture {
            layer_id: key.to_string(),
            picture: Some(Placement {
                key: U(key),
                width: 2,
                height: 1,
                frame: None,
            }),
        })
        .collect();
    deliver(&mut c, s);
    deliver(&mut c, planned());
    if ready_now {
        deliver(&mut c, grant());
        deliver(&mut c, ready());
    }
    c
}

fn raster(request: u64) -> PictureRequest {
    PictureRequest {
        scope: S,
        request: U(request),
        key: U(request),
        width: 2,
        height: 1,
    }
}
fn pixels(request: u64) -> PictureAnswer {
    PictureAnswer {
        request: U(request),
        width: 2,
        height: 1,
        reason: None,
    }
}

#[test]
fn a_plan_answer_alone_cannot_authorize_picture_requests() {
    let mut unbound = with_titles(false);
    deliver(
        &mut unbound,
        Grant {
            fixed_reservation: U(0),
            ..grant()
        },
    );
    assert_eq!(
        accept(&mut unbound, raster(10)),
        Outcome::Fault(Violation::Answer)
    );
}

#[test]
fn a_rejected_candidate_cannot_request_pictures_while_awaiting_ended() {
    let mut c = with_titles(false);
    deliver(&mut c, grant());
    deliver(
        &mut c,
        Refused {
            command: planned().command,
            scope: S,
            previous_scene_usable: false,
            reason: Reason::Refused(Refusal::Adapter),
        },
    );
    assert_eq!(
        accept(&mut c, raster(10)),
        Outcome::Fault(Violation::Answer)
    );
}

#[test]
fn pictures_require_a_grant_a_live_scope_and_one_answer_at_the_right_address() {
    let bad = Outcome::Fault(Violation::Answer);
    let mut c = with_titles(false);
    assert_eq!(accept(&mut c.clone(), raster(10)), bad);
    deliver(&mut c, grant());
    assert_eq!(crossing(&mut c.clone(), raster(10), 1), bad);
    assert_eq!(crossing(&mut c.clone(), ready(), 1), bad);
    for bad_input in [
        PictureRequest {
            width: 1,
            ..raster(10)
        },
        PictureRequest {
            height: 2,
            ..raster(10)
        },
        raster(12),
    ] {
        assert_eq!(accept(&mut c.clone(), bad_input), bad);
    }
    deliver(&mut c, raster(10));
    assert_eq!(
        crossing(&mut c.clone(), pixels(10), c.seen(Endpoint::Main).0 - 1),
        bad
    );
    assert_eq!(accept(&mut c.clone(), raster(10)), bad);
    assert_eq!(accept(&mut c.clone(), pixels(11)), bad);
    assert_eq!(accept(&mut c.clone(), pixels(3)), bad);
    assert_eq!(accept(&mut c.clone(), ended()), bad);
    assert_eq!(
        accept(
            &mut c.clone(),
            PictureOwner {
                request: U(10),
                scope: S
            }
        ),
        bad
    );
    let mut wrong = S;
    wrong.revision.0 += 1;
    assert_eq!(
        accept(
            &mut c.clone(),
            PictureRequest {
                scope: wrong,
                ..raster(11)
            }
        ),
        bad
    );
    assert_eq!(
        accept(
            &mut c.clone(),
            PictureOwner {
                request: U(10),
                scope: wrong
            }
        ),
        bad
    );
    for (scope, kind) in [(wrong, Question::Picture), (S, Question::Capacity)] {
        assert_eq!(
            accept(
                &mut c.clone(),
                Withdrawn {
                    request: U(10),
                    scope,
                    kind
                }
            ),
            bad
        );
    }
    let receipt = PictureReceived { request: U(10) };
    assert_eq!(accept(&mut c.clone(), receipt.clone()), bad);
    deliver(&mut c, pixels(10));
    assert_eq!(accept(&mut c.clone(), ended()), bad);
    assert_eq!(crossing(&mut c.clone(), receipt.clone(), 2), bad);
    assert_eq!(
        accept(
            &mut c.clone(),
            PictureAnswer {
                reason: Some("again".into()),
                ..pixels(10)
            }
        ),
        bad
    );
    deliver(&mut c, receipt.clone());
    assert_eq!(accept(&mut c.clone(), receipt), bad);
    assert_eq!(accept(&mut c.clone(), pixels(10)), bad);
    deliver(&mut c, ready());
    deliver(&mut c, ended());
    assert_eq!(accept(&mut c, raster(11)), bad);
}

#[test]
fn controls_and_refusals_cross_one_upload_but_only_its_receipt_releases_it() {
    let mut c = with_titles(true);
    for i in 5..8 {
        deliver(&mut c, raster(i))
    }
    deliver(&mut c, pixels(5));
    deliver(&mut c, observe());
    deliver(&mut c, capacity());
    deliver(&mut c, answer());
    deliver(
        &mut c,
        Park {
            command: U(1),
            target: ParkTarget::Scope(S),
        },
    );
    deliver(
        &mut c,
        PictureAnswer {
            reason: Some("offline".into()),
            ..pixels(6)
        },
    );
    deliver(&mut c, PictureReceived { request: U(6) });
    assert_eq!(
        accept(&mut c.clone(), pixels(7)),
        Outcome::Fault(Violation::Payload)
    );
    deliver(&mut c, PictureReceived { request: U(5) });
    assert_eq!(
        crossing(&mut c.clone(), pixels(7), c.seen(Endpoint::Main).0 - 1),
        Outcome::Fault(Violation::Payload)
    );
    deliver(&mut c, pixels(7));
}

#[test]
fn only_one_unseen_crossing_picture_answer_is_stale_in_either_order() {
    let mut c = with_titles(true);
    deliver(&mut c, raster(5));
    let w = Withdrawn {
        scope: S,
        request: U(5),
        kind: Question::Picture,
    };
    let seen = c.seen(Endpoint::Main).0;
    for first in [true, false] {
        let mut peer = c.clone();
        if first {
            deliver(&mut peer, pixels(5));
            assert_eq!(
                accept(&mut peer, w.clone()),
                Outcome::Stale(Stale::Withdrawn)
            );
        } else {
            deliver(&mut peer, w.clone());
            assert_eq!(
                accept(&mut peer.clone(), pixels(5)),
                Outcome::Fault(Violation::Answer)
            );
            deliver(&mut peer, ended());
            assert_eq!(
                crossing(&mut peer, pixels(5), seen),
                Outcome::Stale(Stale::Withdrawn)
            );
        }
        assert_eq!(
            crossing(
                &mut peer.clone(),
                PictureAnswer {
                    reason: Some("again".into()),
                    ..pixels(5)
                },
                seen
            ),
            Outcome::Fault(Violation::Answer)
        );
        deliver(&mut peer, PictureReceived { request: U(5) });
    }
}
