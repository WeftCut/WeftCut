use super::*;

impl Playback {
    fn release_on_drain(&self, token: Cancel, go: Sender<()>) -> impl FnOnce() {
        let (tx, rx) = mpsc::channel();
        self.d.bell().parked.set(tx.clone()).unwrap();
        let release = thread::spawn(move || {
            let event = recv(&rx);
            let cancelled = token.is_cancelled();
            go.send(()).unwrap();
            (event, cancelled)
        });
        move || {
            // The tick fixture leaves iterations at zero. Race the actual
            // retirement wait against an early return from replacement.
            let _ = tx.send(usize::MAX);
            assert_eq!(release.join().unwrap(), (0, true));
        }
    }
    pub(super) fn replace(&mut self, stage: Stage, pos: i64) -> FinalReport {
        let mut h = self.control.stage(stage).ok().unwrap();
        h.observations
            .observe(Observation {
                audible_us: pos,
                ..sample(1)
            })
            .unwrap();
        let old = self.handover(h);
        assert!(old.secondary.is_empty(), "{:?}", old.secondary);
        old
    }
    pub(super) fn handover(&mut self, h: StageHandle) -> FinalReport {
        self.session = h.control;
        self.observations = Some(h.observations);
        let old = self.end();
        assert_eq!(old.reason, EndReason::Replaced);
        self.reports.progress = None;
        self.g.questions.clear();
        old
    }
}

#[test]
fn same_position_reuses_only_the_cursor_and_paints_the_edited_scene() {
    let run = Run::with(
        nv12(),
        vec![
            action(Call::Decode(FIRST), None),
            action(Call::Decode(FIRST), Some(Fault::SameContent)),
        ],
    );
    let _first = run.start(layers(&[60]));
    let before = run.picture();
    let mut edit = description(nv12(), &[(60, 0, CUT)]);
    let LayerInput::VideoClip { transform, .. } =
        &mut edit.compositions.get_mut("root").unwrap().tracks[0].layers[0].input
    else {
        panic!()
    };
    transform.opacity = Animated::Constant(0.5);
    let second = run.start(candidate(edit, OutputFormat::Rgba8));
    let after = run.picture();
    assert_eq!(after.summary.session, second.id);
    assert_ne!(before.summary.output.set, after.summary.output.set);
    assert_eq!(after.selections[0].owner, before.selections[0].owner);
    for (a, b) in before.bytes.iter().zip(after.bytes) {
        assert!(a.abs_diff(b.saturating_mul(2)) <= 1);
    }
    let calls: Vec<_> = run
        .calls
        .try_iter()
        .filter(|v| v.0 != Call::Input)
        .collect();
    assert_eq!(
        calls.iter().map(|v| v.0).collect::<Vec<_>>(),
        [Call::Open, Call::Decode(FIRST), Call::Decode(FIRST)]
    );
    assert!(calls.iter().all(|v| v.1 == calls[0].1));
    assert!(calls[1].2.is_cancelled() && !calls[2].2.is_cancelled());
    run.stop();
}

#[test]
fn one_credit_survives_repeated_edits_and_retires_once() {
    let mut p = Playback::new(layers(&[60]), vec![]);
    p.picture(1);
    for generation in 0..2 {
        let old = p.replace(layers(&[60]), PERIOD).counters;
        assert_eq!((old.credits_transferred, old.credits_retired), (1, 0));
        assert_eq!(
            (old.decoder.opens, old.decoder.closes),
            (u64::from(generation == 0), 0)
        );
        assert!(p.g.retired.is_empty());
        assert_picture(&p.picture(1), 60, PERIOD, nv12());
        assert!(p.g.questions.is_empty());
        let new = p.counters();
        assert_eq!(
            (
                new.credits_retained,
                new.credits_granted,
                new.capacity_requests
            ),
            (1, 0, 0)
        );
    }
    let d = p.park();
    assert_eq!((d.opens, d.closes), (0, 1));
    assert_eq!(p.g.retired, credits(&[1]).credits);
}

#[test]
fn a_fully_retained_revision_wakes_owners_only_for_decode_then_sleeps() {
    let run = Run::new();
    let (tx, waits) = mpsc::channel();
    run.bell.owner_wait.set(tx).unwrap();
    let _first = run.start(layers(&[60]));
    run.picture();
    // One receive each after startup, open and first decode.
    for _ in 0..3 {
        recv(&waits);
    }
    run.quiet();
    let _second = run.start(layers(&[60]));
    run.picture();
    recv(&waits);
    run.quiet();
    assert_eq!(
        waits.recv_timeout(QUIET),
        Err(mpsc::RecvTimeoutError::Timeout)
    );
    run.stop();
}

#[test]
fn each_source_input_or_device_requirement_change_closes_then_opens() {
    for part in ["path", "version", "decode", "colour", "input", "output"] {
        let mut p = Playback::new(layers(&[60]), vec![]);
        let first = p.picture(1);
        p.calls();
        let mut next = description(nv12(), &[(60, 0, CUT)]);
        let MediaSource::Video(v) = next.media.get_mut("60").unwrap() else {
            panic!()
        };
        let mut d = nv12();
        let mut output = OutputFormat::Rgba8;
        match part {
            "path" => v.path = "80".into(),
            "version" => v.version = None,
            "decode" => v.decode_path = DecodePath::Software,
            "colour" => {
                v.color.full_range = true;
                d.color.full_range = true;
            }
            "input" => {
                v.color.format.depth = BitDepth::Ten;
                d = desc(10, Matrix::Bt709, Primaries::Bt709, false);
            }
            _ => output = OutputFormat::Working,
        }
        lock(&p.factory).desc = d;
        p.replace(candidate(next, output), 0);
        assert!(p.g.proposed.is_empty(), "{part}");
        assert_eq!(p.g.retired, credits(&[1]).credits);
        let after = p.picture(1);
        assert_ne!(
            after.selections[0].owner, first.selections[0].owner,
            "{part}"
        );
        assert_picture(&after, if part == "path" { 80 } else { 60 }, 0, d);
        assert_eq!(
            p.calls().iter().map(|v| v.0).collect::<Vec<_>>(),
            [Call::Drop, Call::Open, Call::Decode(FIRST)]
        );
        p.park();
    }
}

#[test]
fn aligned_permutation_keeps_each_owner_and_shrink_can_move_it_to_another_index() {
    let mut p = Playback::new(layers(&[60, 90]), vec![]);
    let a = p.picture(1);
    let mut reversed = description(nv12(), &[(60, 0, CUT), (90, 0, CUT)]);
    reversed
        .compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .reverse();
    let next = candidate(reversed, OutputFormat::Rgba8);
    assert_eq!(next.snapshot.clips()[0].slot, 0);
    p.replace(next, 0);
    let b = p.picture(1);
    for (prev, next) in a.selections.iter().rev().zip(&b.selections) {
        assert_eq!((next.slot, next.owner), (prev.slot, prev.owner));
    }
    assert_picture(&b, 60, 0, nv12());
    p.replace(layers(&[90]), 0);
    let c = p.picture(1);
    assert_eq!(c.selections[0].owner, a.selections[1].owner);
    assert_ne!(c.selections[0].slot, a.selections[1].slot);
    assert_eq!(p.g.retired, credits(&[1]).credits);
    p.park();
}

#[test]
fn host_subset_moves_only_accepted_cursors_on_a_shared_worker() {
    for keep in [true, false] {
        let mut p = Playback::new(layers(&[60, 90]), vec![]);
        p.g.workers = Some(1);
        let a = p.picture(1);
        let worker = p.calls()[0].1;
        p.g.accept = Some(if keep { credits(&[2]).credits } else { vec![] });
        let old = p.replace(layers(&[60, 90]), 0);
        assert_eq!(
            p.g.proposed,
            [
                (0, CreditId::new(1).unwrap()),
                (1, CreditId::new(2).unwrap())
            ]
        );
        assert_eq!(
            p.g.retired,
            if keep {
                credits(&[1])
            } else {
                credits(&[1, 2])
            }
            .credits
        );
        assert_eq!(old.counters.decoder.closes, if keep { 1 } else { 2 });
        let b = p.picture(1);
        assert_eq!(
            p.g.questions,
            [(false, if keep { vec![0] } else { vec![0, 1] })]
        );
        assert_ne!(a.selections[0].owner, b.selections[0].owner);
        assert_eq!(a.selections[1].owner == b.selections[1].owner, keep);
        if keep {
            let calls = p.calls();
            assert!(calls.iter().all(|(_, t)| *t == worker));
            assert_eq!(calls[0].0, Call::Drop);
            assert_eq!(calls.iter().filter(|(op, _)| *op == Call::Open).count(), 1);
        }
        let d = p.park();
        assert_eq!((d.opens, d.closes), (if keep { 1 } else { 2 }, 2));
    }
}

#[test]
fn unknown_or_duplicate_retention_refuses_only_the_candidate() {
    for ids in [&[3][..], &[1, 1]] {
        let mut p = Playback::new(layers(&[60, 90]), vec![]);
        let a = p.picture(1);
        p.g.accept = Some(credits(ids).credits);
        let h = p.control.stage(layers(&[60, 90])).ok().unwrap();
        let e = p.end();
        assert_eq!(e.reason, EndReason::InvalidStage(StageError::Grant));
        assert_eq!(e.session, h.id);
        p.at(PERIOD);
        assert_eq!(p.picture(2).selections[0].owner, a.selections[0].owner);
        assert!(p.g.retired.is_empty());
        p.park();
    }
}

#[test]
fn rebind_while_the_grant_waits_invalidates_even_a_matching_credit_and_source() {
    let mut p = Playback::new(
        scene(&[(60, 0, PERIOD), (90, PERIOD, CUT)], false, 0),
        vec![],
    );
    let first = p.picture(1);
    p.g.delay = true;
    let mut h = p.control.stage(layers(&[60])).ok().unwrap();
    h.observations.observe(sample(1)).unwrap();
    p.drive(|p| p.g.pending.is_some());
    assert_eq!(p.g.proposed.len(), 1);
    p.at(PERIOD);
    p.picture(2);
    p.seek(2, 0);
    let rebound = p.picture(3);
    assert_ne!(rebound.selections[0].owner, first.selections[0].owner);
    let (reply, g) = p.g.pending.take().unwrap();
    reply.answer(g).unwrap();
    let old = p.end();
    assert_eq!(old.counters.credits_transferred, 0);
    assert_eq!(p.g.retired, credits(&[1]).credits);
    p.reports.progress = None;
    let after = p.picture(1);
    assert_ne!(after.selections[0].owner, rebound.selections[0].owner);
    h.control.park().unwrap();
    p.end();
}

#[test]
fn old_foreground_and_ahead_results_drain_without_reaching_the_new_import() {
    for ahead in [true, false] {
        let (job, go) = block(Call::Decode(NEXT), Some(Fault::NewContent));
        let mut p = Playback::new(scene(&[(60, 0, CUT)], ahead, 0), vec![job]);
        let a = p.picture(1);
        if !ahead {
            p.at(PERIOD);
            p.drive(|p| p.counters().scheduling.dispatched == 2);
            assert!(matches!(p.tick(), Next::Wait(_)));
        }
        let (owner, old_token) = p.call(Call::Decode(NEXT));
        let release = p.release_on_drain(old_token, go);
        let old = p.replace(layers(&[60]), PERIOD);
        release();
        assert_eq!(old.counters.decoder.ahead_cancelled, u64::from(ahead));
        assert_eq!(old.counters.decoder.frames_decoded, 6);
        let b = p.picture(1);
        assert_eq!(a.selections[0].owner, b.selections[0].owner);
        assert_picture(&b, 60, PERIOD, nv12());
        assert_eq!(p.calls(), [(Call::Decode(NEXT), owner)]);
        assert_eq!(p.counters().decoder.frames_decoded, 3);
        p.park();
    }
}

#[test]
fn revision_ends_every_spare_phase_and_keeps_only_the_foreground_owner() {
    for phase in [
        Phase::Requested,
        Phase::Opening,
        Phase::Prepared,
        Phase::AwaitOpen,
        Phase::Promoting,
    ] {
        let blocked = matches!(phase, Phase::Opening | Phase::AwaitOpen | Phase::Promoting);
        let op = if phase == Phase::Promoting {
            Call::Decode(NEXT)
        } else {
            Call::Open
        };
        let (job, go) = block(op, Some(Fault::Cancel));
        let mut p = Playback::new(
            cut(),
            if blocked {
                vec![action(Call::Open, None), job]
            } else {
                vec![]
            },
        );
        p.g.hold = phase == Phase::Requested;
        let a = p.picture(1);
        p.call(Call::Open);
        if phase != Phase::Requested {
            p.drive(|p| p.counters().credits_granted == 2);
        }
        if matches!(phase, Phase::Prepared | Phase::Promoting) {
            p.prepared();
        }
        if matches!(phase, Phase::AwaitOpen | Phase::Promoting) {
            p.at(3 * PERIOD);
            p.drive(|p| p.counters().scheduling.dispatched == 2);
            let _ = p.tick();
        }
        let release = blocked.then(|| {
            let (_, token) = p.call(op);
            p.release_on_drain(token, go)
        });
        let old = p.replace(layers(&[60, 130]), 0);
        if let Some(check) = release {
            check();
        }
        assert_eq!(old.counters.decoder.prepare_cancelled, 1, "{phase:?}");
        assert_eq!(p.g.proposed, [(0, CreditId::new(1).unwrap())]);
        if phase == Phase::Requested {
            let loan = p.g.spare.take().unwrap();
            assert_eq!(p.g.withdrawn, [loan.id()]);
            assert!(loan.answer(credits(&[2])).is_err());
        } else {
            assert_eq!(p.g.retired, credits(&[2]).credits);
        }
        let b = p.picture(1);
        assert_eq!(b.selections[0].owner, a.selections[0].owner);
        assert_eq!(p.g.questions, [(false, vec![1])]);
        p.park();
    }
}

#[test]
fn retiring_displaced_loan_stays_behind_the_promoted_cursor() {
    let (drop, go) = block(Call::Drop, None);
    let mut p = Playback::new(cut(), vec![drop]);
    p.picture(1);
    p.prepared();
    p.at(CUT);
    let promoted = p.picture(2);
    p.call(Call::Drop);
    let (tx, rx) = mpsc::channel();
    p.d.bell().parked.set(tx).unwrap();
    let release = thread::spawn(move || {
        let waiting = rx.recv_timeout(LIMIT / 2);
        go.send(()).unwrap();
        assert!(waiting.is_ok());
    });
    let old = p.replace(layers(&[130]), 0);
    release.join().unwrap();
    assert_eq!(old.counters.decoder.prepare_promoted, 1);
    assert_eq!(p.g.retired, credits(&[1]).credits);
    assert_eq!(p.g.proposed, [(0, CreditId::new(2).unwrap())]);
    assert_eq!(
        p.picture(1).selections[0].owner,
        promoted.selections[0].owner
    );
    p.park();
}

#[test]
fn smaller_limit_prefers_visible_then_lower_aligned_slots() {
    let mut p = Playback::new(layers(&[60, 90, 120]), vec![]);
    let a = p.picture(1);
    p.g.limit = Some(2);
    p.g.accept = Some(credits(&[3, 2, 1]).credits);
    p.replace(
        scene(
            &[(60, 0, CUT), (90, 0, CUT), (120, PERIOD, 4 * PERIOD)],
            false,
            0,
        ),
        CUT,
    );
    assert_eq!(p.g.retired, credits(&[2]).credits);
    let b = p.picture(1);
    assert_eq!(b.selections[0].owner, a.selections[2].owner);
    assert_eq!(p.counters().credits_retained, 2);
    p.park();
}

#[test]
fn an_inactive_retained_cursor_is_reclaimed_on_foreground_denial() {
    let mut p = Playback::new(layers(&[60]), vec![]);
    p.picture(1);
    p.g.limit = Some(1);
    p.replace(
        scene(&[(60, 0, CUT), (90, PERIOD, 4 * PERIOD)], false, 0),
        CUT,
    );
    assert!(p.g.retired.is_empty());
    let b = p.picture(1);
    assert_picture(&b, 90, PERIOD, nv12());
    let c = p.counters();
    assert_eq!(
        (c.credits_retained, c.capacity_denials, c.credits_retired),
        (1, 1, 1)
    );
    assert_eq!(p.g.retired, credits(&[1]).credits);
    assert_eq!(p.g.questions, [(false, vec![1])]);
    p.park();
}

#[test]
fn shrinking_workers_keeps_the_first_thread_and_growth_pins_its_shared_cursors() {
    let mut p = Playback::new(layers(&[60, 90]), vec![]);
    let a = p.picture(1);
    p.g.workers = Some(1);
    p.replace(layers(&[60, 90]), 0);
    assert_eq!(p.g.retired, credits(&[2]).credits);
    let b = p.picture(1);
    assert_eq!(b.selections[0].owner, a.selections[0].owner);
    assert_ne!(b.selections[1].owner, a.selections[1].owner);
    assert_eq!(p.counters().decoder.active_owners, 1);
    p.g.workers = Some(2);
    p.replace(layers(&[60, 90]), 0);
    p.picture(1);
    assert_eq!(
        p.counters().decoder.active_owners,
        1,
        "both slots remain pinned"
    );
    p.replace(layers(&[60, 90, 120]), 0);
    let c = p.picture(1);
    assert_eq!(p.g.questions, [(false, vec![2])]);
    assert_eq!(p.counters().decoder.active_owners, 2);
    for (before, after) in b.selections.iter().zip(&c.selections) {
        assert_eq!(before.owner, after.owner);
    }
    p.park();
}

#[test]
fn live_threads_never_exceed_the_larger_grant_including_the_spare() {
    let mut p = Playback::new(cut(), vec![]);
    let (tx, rx) = mpsc::channel();
    p.d.bell().owner_life.set(tx).unwrap();
    p.g.hold = true;
    p.picture(1);
    let mut live = std::collections::HashSet::new();
    let mut previous = 0;
    let mut verify = |grant: usize| {
        for (thread, started) in rx.try_iter() {
            if started {
                assert!(live.insert(thread));
            } else {
                assert!(live.remove(&thread));
            }
            assert!(live.len() <= previous.max(grant), "overlapping pools");
        }
        assert_eq!(live.len(), grant);
        previous = grant;
    };
    verify(p.g.thread_budget);
    p.replace(layers(&[60, 90]), 0);
    p.picture(1);
    verify(p.g.thread_budget);
    p.g.spare = None;
    p.replace(cut(), 0);
    p.picture(1);
    verify(p.g.thread_budget);
    p.park();
    verify(0);
}

#[test]
fn errors_after_transfer_join_the_inherited_owner_and_return_its_credit_once() {
    for fault in ["configure", "bind", "open", "decode", "loss"] {
        let actions = match fault {
            "open" => vec![
                action(Call::Open, None),
                action(Call::Open, Some(Fault::Fail)),
            ],
            "decode" => vec![action(Call::Decode(NEXT), Some(Fault::Fail))],
            _ => vec![],
        };
        let mut p = Playback::new(layers(&[60]), actions);
        let (tx, rx) = mpsc::channel();
        p.d.bell().owner_life.set(tx).unwrap();
        let first = p.picture(1);
        let worker = p.calls()[0].1;
        let mut missing = None;
        let next = match fault {
            "configure" => {
                let mut bad = description(nv12(), &[(60, 0, CUT), (80, 0, CUT)]);
                missing = Some(missing_still(&mut bad, 1));
                candidate(bad, OutputFormat::Rgba8)
            }
            "open" => layers(&[60, 90]),
            _ => layers(&[60]),
        };
        p.sink.fail_bind = fault == "bind";
        let old = p.replace(next, PERIOD);
        assert_eq!(old.counters.credits_transferred, 1);
        assert!(p.g.retired.is_empty());
        if fault == "loss" {
            first.device.destroy();
            let _ = first.device.poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: Some(LIMIT),
            });
        }
        let end = p.end();
        match fault {
            "configure" => assert_eq!(end.reason, missing_still_reason(missing.unwrap())),
            "bind" => assert!(matches!(end.reason, EndReason::Output(_))),
            "loss" => assert!(matches!(end.reason, EndReason::DeviceLost(_))),
            _ => {
                let open = fault == "open";
                let s = layers(&[60, 90]);
                assert_eq!(
                    end.reason,
                    EndReason::Source(SourceFailure::from_source(
                        &s.snapshot.clips()[usize::from(open)].source,
                        failure(if open {
                            SourcePhase::Open
                        } else {
                            SourcePhase::Receive
                        })
                    ))
                );
            }
        }
        assert_eq!(end.counters.credits_retained, 1);
        assert_eq!(end.counters.decoder.closes, 1);
        let calls = p.calls();
        assert_eq!(
            calls.iter().filter(|v| v.0 == Call::Open).count(),
            usize::from(fault == "open")
        );
        assert!(calls.contains(&(Call::Drop, worker)));
        assert!(rx.try_iter().any(|event| event == (worker, false)));
        p.g.retired.sort();
        assert_eq!(
            p.g.retired,
            if fault == "open" {
                credits(&[1, 2])
            } else {
                credits(&[1])
            }
            .credits
        );
    }
}

#[test]
fn park_fault_and_shutdown_during_transfer_precede_configuration() {
    for cause in [
        EndReason::Parked,
        EndReason::Host(HostFault("stop".into())),
        EndReason::Shutdown,
    ] {
        let (job, go) = block(Call::Decode(NEXT), None);
        let mut p = Playback::new(ahead(), vec![job]);
        p.picture(1);
        let (worker, token) = p.call(Call::Decode(NEXT));
        let (tx, rx) = mpsc::channel();
        p.d.bell().parked.set(tx).unwrap();
        let c = p.control.clone();
        // Configuring this scene would report a missing still.
        let mut bad = description(nv12(), &[(60, 0, CUT), (80, 0, CUT)]);
        missing_still(&mut bad, 1);
        let next = c.stage(candidate(bad, OutputFormat::Rgba8)).ok().unwrap();
        let reason = cause.clone();
        let release = thread::spawn(move || {
            let waiting = rx.recv_timeout(LIMIT / 2);
            let cancelled = token.is_cancelled();
            match reason {
                EndReason::Parked => {
                    next.control.park().unwrap();
                }
                EndReason::Host(e) => c.fault(e),
                _ => c.shutdown(),
            }
            go.send(()).unwrap();
            assert!(waiting.is_ok() && cancelled);
        });
        let old = p.end();
        release.join().unwrap();
        assert_eq!(old.reason, EndReason::Replaced);
        assert_eq!(old.counters.credits_transferred, 1);
        assert!(p.g.retired.is_empty());
        let end = p.end();
        assert_eq!(end.reason, cause);
        assert!(end.secondary.is_empty());
        assert_eq!(end.counters.decoder.peak_owners, 1);
        assert_eq!(end.counters.credits_retained, 1);
        assert_eq!(end.counters.decoder.closes, 1);
        assert_eq!(end.counters.credits_retired, 1);
        assert_eq!(p.calls(), [(Call::Drop, worker)]);
        assert_eq!(p.reports.ready.len(), 1);
        assert_eq!(p.g.retired, credits(&[1]).credits);
    }
}

#[test]
fn another_device_even_on_the_same_adapter_requires_a_fresh_open() {
    // Allocate the candidate independently of the producer cache.
    let mut p = Playback::with_renderer(layers(&[60]), vec![], Video::default);
    let a = p.picture(1);
    p.calls();
    p.replace(layers(&[60]), 0);
    assert!(p.g.proposed.is_empty());
    let b = p.picture(1);
    assert_ne!(a.device, b.device);
    assert_eq!(
        p.calls().iter().map(|c| c.0).collect::<Vec<_>>(),
        [Call::Drop, Call::Open, Call::Decode(FIRST)]
    );
    p.park();
}

#[test]
fn a_healthy_open_finishing_during_replacement_keeps_its_credit() {
    let (open, go) = block(Call::Open, None);
    let mut p = Playback::new(layers(&[60, 90]), vec![action(Call::Open, None), open]);
    p.g.workers = Some(1);
    p.drive(|p| p.counters().credits_granted == 2);
    p.call(Call::Open);
    let (_, token) = p.call(Call::Open);
    let release = p.release_on_drain(token, go);
    let old = p.replace(layers(&[90]), 0);
    release();
    assert_eq!(old.counters.credits_transferred, 1);
    assert_eq!(p.g.retired, credits(&[1]).credits);
    assert_picture(&p.picture(1), 90, 0, nv12());
    p.park();
}

#[test]
fn a_racing_open_on_a_surviving_worker_is_closed_only_if_it_succeeded() {
    for fault in [None, Some(Fault::Cancel)] {
        let (open, go) = block(Call::Open, fault);
        let mut p = Playback::new(
            scene(&[(60, 0, 4 * PERIOD), (90, PERIOD, CUT)], false, 0),
            vec![action(Call::Open, None), open],
        );
        p.g.workers = Some(1);
        let a = p.picture(1);
        let worker = p.calls()[0].1;
        p.at(PERIOD);
        p.drive(|p| p.counters().credits_granted == 2);
        let (_, token) = p.call(Call::Open);
        let release = p.release_on_drain(token, go);
        let old = p.replace(layers(&[60]), 0);
        release();
        assert_eq!(p.g.retired, credits(&[2]).credits);
        assert_eq!(old.counters.decoder.closes, u64::from(fault.is_none()));
        assert_eq!(
            p.calls(),
            if fault.is_none() {
                vec![(Call::Drop, worker)]
            } else {
                vec![]
            }
        );
        assert_eq!(p.picture(1).selections[0].owner, a.selections[0].owner);
        p.park();
    }
}

#[test]
fn a_retained_worker_can_queue_the_entire_larger_assignment() {
    let (decode, go) = block(Call::Decode(NEXT), None);
    let mut p = Playback::new(layers(&[60]), vec![decode]);
    let a = p.picture(1);
    p.g.workers = Some(1);
    p.replace(layers(&[60, 90, 120]), PERIOD);
    p.drive(|p| p.counters().capacity_requests == 1);
    let (tx, rx) = mpsc::channel();
    // A rejected send could synchronously drain before tick returns.
    p.d.bell().parked.set(tx.clone()).unwrap();
    let release = thread::spawn(move || {
        recv(&rx);
        go.send(()).unwrap();
    });
    // The first decode cannot return until all the other slots have queued.
    let pending = p.tick();
    let _ = tx.send(0);
    release.join().unwrap();
    assert!(matches!(pending, Next::Wait(_)));
    let b = p.picture(1);
    assert_eq!(b.selections[0].owner, a.selections[0].owner);
    assert_picture(&b, 120, PERIOD, nv12());
    p.park();
}

#[test]
fn aligned_cursors_keep_their_own_source_times_before_any_relocation() {
    let clips = [(60, 0, CUT), (60, PERIOD, 5 * PERIOD)];
    let mut p = Playback::new(scene(&clips, false, 0), vec![]);
    p.seek(2, PERIOD);
    let both = p.picture(1);
    assert_eq!(both.selections[0].pts_us, PERIOD);
    assert_eq!(both.selections[1].pts_us, 0);
    // Slot one has first priority, even though slot zero has a matching source.
    p.replace(scene(&clips, false, 0), CUT);
    assert_eq!(p.picture(1).selections[0].owner, both.selections[1].owner);
    p.seek(2, PERIOD);
    let again = p.picture(2);
    for (a, b) in both.selections.iter().zip(&again.selections) {
        assert_eq!((a.slot, a.owner, a.pts_us), (b.slot, b.owner, b.pts_us));
    }
    p.park();

    // Only slot one opened. The edit extends the earlier layer under the playhead.
    let mut p = Playback::new(scene(&clips, false, 0), vec![]);
    p.seek(2, CUT);
    let only = p.picture(1).selections[0];
    assert_eq!(only.slot, 1);
    p.replace(scene(&[(60, 0, 5 * PERIOD), clips[1]], false, 0), CUT);
    assert_eq!(p.g.proposed, [(1, CreditId::new(1).unwrap())]);
    let both = p.picture(1);
    assert_eq!(both.selections[1].owner, only.owner);
    assert_eq!(both.selections[1].pts_us, only.pts_us);
    assert_eq!(p.g.questions, [(false, vec![0])]);
    p.park();
}

#[test]
fn one_cursor_is_proposed_once_when_two_slots_need_the_same_source() {
    let mut p = Playback::new(layers(&[60]), vec![]);
    let owner = p.picture(1).selections[0].owner;
    let mut h = p.control.stage(layers(&[60, 60])).ok().unwrap();
    h.observations.observe(sample(1)).unwrap();
    let _ = p.tick();
    assert_eq!(p.g.proposed, [(0, CreditId::new(1).unwrap())]);
    p.handover(h);
    let next = p.picture(1);
    assert_eq!(next.selections[0].owner, owner);
    assert_ne!(next.selections[1].owner, owner);
    assert_eq!(p.g.questions, [(false, vec![1])]);
    p.park();
}

#[test]
fn a_slot_with_two_matching_clips_gets_only_the_visible_cursor() {
    let mut p = Playback::new(layers(&[60, 90]), vec![]);
    let owner = p.picture(1).selections[0].owner;
    let next = scene(&[(60, 0, CUT), (90, CUT, 4 * PERIOD)], false, 0);
    let mut h = p.control.stage(next).ok().unwrap();
    h.observations.observe(sample(1)).unwrap();
    let _ = p.tick();
    assert_eq!(p.g.proposed, [(0, CreditId::new(1).unwrap())]);
    p.handover(h);
    assert_eq!(p.g.retired, credits(&[2]).credits);
    assert_eq!(p.picture(1).selections[0].owner, owner);
    p.park();
}

#[test]
fn losing_a_shared_worker_while_closing_a_rejected_cursor_prevents_transfer() {
    let mut p = Playback::new(
        layers(&[60, 90]),
        vec![action(Call::Drop, Some(Fault::Panic))],
    );
    p.g.workers = Some(1);
    let before = p.picture(1);
    let worker = p.calls()[0].1;
    p.g.accept = Some(credits(&[1]).credits);
    let h = p.control.stage(layers(&[60, 90])).ok().unwrap();
    let old = p.handover(h);
    assert_eq!(
        old.secondary,
        [EndReason::DecoderOwnerLost(before.selections[1].owner)]
    );
    assert_eq!(old.counters.credits_transferred, 0);
    assert_eq!(old.counters.credits_retired, 2);
    assert_eq!(p.g.retired, credits(&[1, 2]).credits);
    assert_eq!(p.calls(), [(Call::Drop, worker), (Call::Drop, worker)]);
    p.seek(1, 0);
    assert_ne!(p.picture(1).selections[0].owner, before.selections[0].owner);
    p.park();
    assert_eq!(p.g.retired, credits(&[1, 2, 3, 4]).credits);
}

#[test]
fn a_decode_failure_during_the_old_drain_prevents_transfer() {
    let (job, go) = block(Call::Decode(NEXT), Some(Fault::Fail));
    let files = pixels::Stills::new();
    let mut p = Playback::new(files.with_clip(), vec![job]);
    let before = p.picture(1);
    p.at(PERIOD);
    p.drive(|p| p.counters().scheduling.dispatched == 2);
    assert!(matches!(p.tick(), Next::Wait(_)));
    let (worker, token) = p.call(Call::Decode(NEXT));
    let release = p.release_on_drain(token, go);
    let next = files.with_clip();
    let failure = SourceFailure::from_source(
        &next.snapshot.clips()[0].source,
        failure(SourcePhase::Receive),
    );
    let h = p.control.stage(next).ok().unwrap();
    let old = p.handover(h);
    release();
    assert_eq!(old.secondary, [EndReason::Source(failure)]);
    assert_eq!(old.counters.credits_transferred, 0);
    assert_eq!(old.counters.credits_retired, 1);
    assert_eq!(p.g.retired, credits(&[1]).credits);
    assert_eq!(p.calls(), [(Call::Drop, worker)]);
    p.seek(1, PERIOD);
    assert_ne!(p.picture(1).selections[0].owner, before.selections[0].owner);
    let d = p.park();
    assert_eq!((d.stills_decoded, d.stills_reused), (1, 0));
    assert_eq!(p.g.retired, credits(&[1, 2]).credits);
}

#[test]
fn a_large_retained_slot_sends_both_smaller_opens_to_the_other_worker() {
    let stage = |clips: &[(u8, i64, i64)]| {
        let mut desc = description(nv12(), clips);
        let MediaSource::Video(v) = desc.media.get_mut("60").unwrap() else {
            panic!()
        };
        v.size = (2 * SIZE.0, 2 * SIZE.1);
        candidate(desc, OutputFormat::Rgba8)
    };
    let mut p = Playback::new(stage(&[(60, 0, CUT)]), vec![]);
    let first = p.picture(1);
    let retained = p.call(Call::Open).0;
    p.g.workers = Some(2);
    p.replace(stage(&[(60, 0, CUT), (90, 0, CUT), (120, 0, CUT)]), 0);
    assert_eq!(p.picture(1).selections[0].owner, first.selections[0].owner);
    let opens: Vec<_> = p
        .calls()
        .into_iter()
        .filter_map(|(op, id)| (op == Call::Open).then_some(id))
        .collect();
    assert_eq!(opens.len(), 2);
    assert_ne!(opens[0], retained);
    assert_eq!(opens[1], opens[0]);
    p.park();
}

#[test]
fn before_the_first_candidate_observation_the_current_playhead_wins_a_smaller_grant() {
    let clips = [(60, 0, CUT), (90, PERIOD, 6 * PERIOD)];
    let mut p = Playback::new(scene(&clips, false, 0), vec![]);
    p.picture(1);
    p.seek(2, 4 * PERIOD);
    let playing = p.picture(2).selections[0];
    assert_eq!(playing.slot, 1);
    p.g.limit = Some(1);
    let h = p.control.stage(scene(&clips, false, 0)).ok().unwrap();
    let old = p.handover(h);
    assert_eq!(
        p.g.proposed,
        [
            (1, CreditId::new(2).unwrap()),
            (0, CreditId::new(1).unwrap())
        ]
    );
    assert_eq!(old.counters.credits_transferred, 1);
    assert_eq!(p.g.retired, credits(&[1]).credits);
    p.seek(1, 4 * PERIOD);
    assert_eq!(p.picture(1).selections[0].owner, playing.owner);
    assert!(p.g.questions.is_empty());
    p.park();
}

#[test]
fn relocated_matches_share_the_same_visible_then_slot_priority() {
    let mut p = Playback::new(layers(&[60, 90, 120, 150]), vec![]);
    let old = p.picture(1);
    p.g.limit = Some(2);
    p.replace(
        scene(
            &[(150, 0, 4 * PERIOD), (90, 0, 4 * PERIOD), (120, 0, CUT)],
            false,
            0,
        ),
        CUT,
    );
    assert_eq!(
        p.g.proposed,
        [
            (0, CreditId::new(4).unwrap()),
            (1, CreditId::new(2).unwrap()),
            (2, CreditId::new(3).unwrap()),
        ]
    );
    let new = p.picture(1);
    assert_eq!(new.selections[0].owner, old.selections[3].owner);
    assert_eq!(new.selections[1].owner, old.selections[1].owner);
    assert!(p.g.questions.is_empty());
    p.park();
}

#[test]
fn park_and_abandonment_release_stills_before_the_next_stage() {
    for abandon in [false, true] {
        let files = pixels::Stills::new();
        let mut p = Playback::new(files.with_clip(), vec![]);
        p.picture(1);
        if abandon {
            let next = p.control.stage(files.with_clip()).ok().unwrap();
            let old = p.handover(next);
            assert_eq!(old.counters.credits_transferred, 1);
        }
        let end = p.park();
        assert_eq!(end.stills_decoded, u64::from(!abandon));
        assert_eq!(p.g.retired, credits(&[1]).credits);
        let mut h = p.control.stage(files.with_clip()).ok().unwrap();
        h.observations.observe(sample(1)).unwrap();
        p.session = h.control;
        p.observations = Some(h.observations);
        p.reports.progress = None;
        p.picture(1);
        let d = p.park();
        assert_eq!((d.stills_decoded, d.stills_reused), (1, 0));
    }
}

#[test]
fn quoted_slots_follow_the_selection_indices_after_paint_order_changes() {
    let mut p = Playback::new(layers(&[60, 90]), vec![]);
    let first = p.picture(1);
    let mut scene = description(nv12(), &[(60, 0, CUT), (90, 0, CUT)]);
    scene.compositions.get_mut("root").unwrap().tracks.reverse();
    p.replace(candidate(scene, OutputFormat::Rgba8), 0);
    let next = p.picture(1);
    assert_eq!(p.g.schedule.len(), 2);
    assert_eq!(next.selections.len(), 2);
    for (i, selection) in next.selections.iter().enumerate() {
        let (id, slot) = &p.g.schedule[selection.clip_index as usize];
        assert_eq!(id, &format!("layer-{}", 1 - i));
        assert_eq!(*slot, selection.slot);
        assert_eq!(selection.slot, first.selections[1 - i].slot);
    }
    p.park();
}
