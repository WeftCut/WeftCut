//! Renderer transitions and governor replies at the admission boundary.
use super::*;

const INVALID: EndReason = EndReason::Internal(InternalFailure::State);

fn reject(r: &mut Rig, step: Step) {
    assert!(r.h.ended.is_empty());
    r.s.borrow_mut().step = Some(step);
    r.drive();
    assert_eq!(r.only().reason, INVALID);
}

fn prepare(r: &Rig, slot: u32) -> Step {
    Step::Prepare {
        slot,
        cancel: r.s.borrow().cancel.clone().unwrap(),
    }
}

#[test]
fn preparation_requires_a_request_from_this_scene() {
    let mut other = Rig::new();
    let _other = other.start();
    for foreign in [true, false] {
        let mut r = Rig::new();
        let _h = preparing(&mut r);
        let cancel = if foreign {
            other.s.borrow().cancel.clone().unwrap()
        } else {
            let gate = lock(&r.d.p.ingress.gate);
            Cancel::new(gate.active.as_ref().unwrap(), None)
        };
        assert!(!cancel.is_cancelled());
        reject(&mut r, Step::Prepare { slot: 0, cancel });
        assert!(r.g.spare.is_none());
    }
}

#[test]
fn preparation_requires_permission_and_a_planned_slot() {
    let mut r = Rig::new();
    r.start();
    let step = prepare(&r, 0);
    reject(&mut r, step);
    assert!(r.g.spare.is_none());

    let mut r = Rig::new();
    let _h = preparing(&mut r);
    let step = prepare(&r, 1);
    reject(&mut r, step);
    assert!(r.g.spare.is_none());
}

#[test]
fn a_second_preparation_cannot_replace_a_question_or_a_loan() {
    for granted in [false, true] {
        let mut r = Rig::new();
        r.s.borrow_mut().prepare = true;
        let _h = preparing(&mut r);
        let reply = r.g.spare.take().unwrap();
        let id = reply.id();
        if granted {
            reply.answer(credits(&[9])).unwrap();
            r.drive();
        }
        let step = prepare(&r, 0);
        reject(&mut r, step);
        assert!(r.g.spare.is_none());
        if granted {
            assert_eq!(r.g.retired, credits(&[9]).credits);
        } else {
            assert_eq!(r.g.withdrawn, [id]);
        }
    }
}

#[test]
fn spare_cannot_reuse_a_foreground_credit() {
    let mut r = Rig::new();
    r.s.borrow_mut().prepare = true;
    r.s.borrow_mut().need = true;
    let _h = preparing(&mut r);
    r.g.capacity.take().unwrap().answer(credits(&[7])).unwrap();
    r.drive();
    assert_eq!(r.o.published.len(), 1);
    r.g.spare.take().unwrap().answer(credits(&[7])).unwrap();
    r.drive();
    assert!(matches!(r.only().reason, EndReason::Protocol(_)));
    assert!(r.s.borrow().spare_results.is_empty());
    assert_eq!(r.g.retired, credits(&[7]).credits);
    assert_eq!(r.g.retirement_calls, 1);
}

#[test]
fn completion_requires_a_render_with_no_pending_demand() {
    for admitting in [true, false] {
        let mut r = Rig::new();
        r.s.borrow_mut().need = admitting;
        r.start();
        let pending = r.g.capacity.take();
        assert_eq!(pending.is_some(), admitting);
        reject(&mut r, Step::Complete(Arc::default()));
        if let Some(reply) = pending {
            assert!(r.o.published.is_empty());
            assert_eq!(r.g.withdrawn, [reply.id()]);
        }
    }
}

#[test]
fn serving_rejects_opened_and_unmatched_spare_withdrawal() {
    for step in [Step::Opened, Step::WithdrawSpare] {
        let mut r = Rig::new();
        let _h = preparing(&mut r);
        reject(&mut r, step);
    }
}

#[test]
fn only_an_unblocked_render_can_request_foreground_capacity() {
    for admitting in [false, true] {
        let mut r = Rig::new();
        r.s.borrow_mut().need = admitting;
        r.start();
        let pending = r.g.capacity.take();
        assert_eq!(pending.is_some(), admitting);
        reject(&mut r, Step::Need { slots: vec![0] });
        assert!(r.g.capacity.is_none());
        if let Some(reply) = pending {
            assert_eq!(r.g.withdrawn, [reply.id()]);
        }
    }
}

#[test]
fn foreground_request_requires_distinct_planned_slots() {
    for slots in [vec![], vec![0, 0], vec![2]] {
        let mut r = Rig::new();
        r.s.borrow_mut().pending = true;
        let mut h = r.c.stage(scene(true)).ok().unwrap();
        r.seek(&mut h, 1);
        reject(&mut r, Step::Need { slots });
        assert!(r.g.capacity.is_none());
    }
}

#[test]
fn a_batch_above_the_active_limit_never_reaches_the_governor() {
    let mut r = Rig::new();
    r.g.hold = true;
    r.s.borrow_mut().need = true;
    r.s.borrow_mut().batch = vec![0, 1];
    let mut h = r.c.stage(scene(true)).ok().unwrap();
    r.seek(&mut h, 1);
    let g = grant(r.g.id.unwrap(), 1, r.g.cost);
    r.g.plan.take().unwrap().answer(g).unwrap();
    r.drive();
    assert!(r.g.capacity.is_none());
    assert_eq!(
        r.only().reason,
        EndReason::AdmissionDenied(Denial::Sessions)
    );
}

#[test]
fn foreground_rejects_duplicate_credits_in_a_full_batch() {
    let mut r = Rig::new();
    r.s.borrow_mut().need = true;
    r.s.borrow_mut().batch = vec![0, 1];
    let mut h = r.c.stage(scene(true)).ok().unwrap();
    r.seek(&mut h, 1);
    r.g.capacity
        .take()
        .unwrap()
        .answer(credits(&[7, 7]))
        .unwrap();
    r.drive();
    assert!(matches!(r.only().reason, EndReason::Protocol(_)));
    assert_eq!(r.g.retired, credits(&[7]).credits);
    assert!(r.o.published.is_empty());
}

#[test]
fn foreground_cannot_reuse_a_spare_loan() {
    let mut r = Rig::new();
    r.s.borrow_mut().prepare = true;
    r.s.borrow_mut().need = true;
    let _h = preparing(&mut r);
    r.g.spare.take().unwrap().answer(credits(&[7])).unwrap();
    r.drive();
    assert_eq!(r.s.borrow().spare_results, [Ok(CreditId::new(7).unwrap())]);
    r.g.capacity.take().unwrap().answer(credits(&[7])).unwrap();
    r.drive();
    assert!(matches!(r.only().reason, EndReason::Protocol(_)));
    assert_eq!(r.g.retired, credits(&[7]).credits);
    assert!(r.o.published.is_empty());
}

#[test]
fn malformed_spare_returns_each_distinct_credit_once() {
    for (ids, expected) in [(&[][..], &[][..]), (&[3, 2, 3], &[2, 3])] {
        let mut r = Rig::new();
        r.s.borrow_mut().prepare = true;
        let _h = preparing(&mut r);
        r.g.spare.take().unwrap().answer(credits(ids)).unwrap();
        r.drive();
        assert!(matches!(r.only().reason, EndReason::Protocol(_)));
        assert!(r.s.borrow().spare_results.is_empty());
        r.g.retired.sort();
        assert_eq!(r.g.retired, credits(expected).credits);
        assert_eq!(r.g.retirement_calls, usize::from(!ids.is_empty()));
    }
}

#[test]
fn invalid_retirement_leaves_all_credits_for_drain() {
    for ids in [[7, 8], [7, 7]] {
        let mut r = Rig::new();
        r.s.borrow_mut().need = true;
        r.start();
        r.g.capacity.take().unwrap().answer(credits(&[7])).unwrap();
        r.drive();
        reject(&mut r, Step::Retired(credits(&ids).credits));
        assert_eq!(r.g.retired, credits(&[7]).credits);
    }
}

#[test]
fn retiring_a_loan_permits_another_preparation() {
    let mut r = Rig::new();
    r.s.borrow_mut().prepare = true;
    let h = preparing(&mut r);
    r.g.spare.take().unwrap().answer(credits(&[9])).unwrap();
    r.drive();
    r.s.borrow_mut().step = Some(Step::Retired(credits(&[9]).credits));
    r.drive();
    assert_eq!(r.g.retired, credits(&[9]).credits);
    r.s.borrow_mut().idle_prepare = true;
    r.drive();
    assert!(r.g.spare.is_some());
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.only().reason, EndReason::Parked);
    assert_eq!(r.g.retired, credits(&[9]).credits);
}

#[test]
fn abandoned_capacity_replies_end_the_scene_on_either_path() {
    for spare in [false, true] {
        let mut r = Rig::new();
        r.s.borrow_mut().prepare = spare;
        r.s.borrow_mut().need = !spare;
        let _h = preparing(&mut r);
        let reply = if spare {
            r.g.spare.take()
        } else {
            r.g.capacity.take()
        };
        assert!(reply.is_some());
        drop(reply);
        r.drive();
        assert_eq!(r.only().reason, EndReason::HostGone);
    }
}

#[test]
fn grant_peak_includes_overlap_output_and_permitted_spare() {
    let mut stage = preparation_stage();
    let id = PlanId::new(1).unwrap();
    let p = plan::quote(&mut stage, None, &Factory(false), id, 0).unwrap();
    let overlap = u64::MAX - p.candidate_peak_bytes - p.output_bytes;
    let mut g = grant(id, 1, p.output_bytes);
    let p = plan::quote(&mut stage, None, &Factory(false), id, overlap).unwrap();
    assert!(g.validate(&p).is_ok());
    g.allow_spare = true;
    assert_eq!(g.validate(&p), Err(StageError::Overflow));
    g.allow_spare = false;
    let p = plan::quote(&mut stage, None, &Factory(false), id, overlap + 1).unwrap();
    assert_eq!(g.validate(&p), Err(StageError::Overflow));
}

#[test]
fn foreground_cannot_reissue_a_held_foreground_credit() {
    let mut r = Rig::new();
    r.s.borrow_mut().need = true;
    r.o.sync = true;
    let mut h = r.c.stage(scene(true)).ok().unwrap();
    r.seek(&mut h, 1);
    r.g.capacity.take().unwrap().answer(credits(&[7])).unwrap();
    r.drive();
    r.s.borrow_mut().batch = vec![1];
    r.seek(&mut h, 2);
    r.g.capacity.take().unwrap().answer(credits(&[7])).unwrap();
    r.drive();
    assert!(matches!(r.only().reason, EndReason::Protocol(_)));
    assert_eq!(r.g.retired, credits(&[7]).credits);
    assert_eq!(r.o.published.len(), 1);
}

#[test]
fn graphics_only_plans_require_zero_decoder_limits() {
    use weftcut_video::description::{Animated, LayerInput, Rgba8};
    let mut scene =
        weftcut_project::describe(&project_fixture(), &Default::default(), |k| Ok(k.into()))
            .unwrap();
    let root = scene.compositions.get_mut(&scene.root).unwrap();
    root.tracks[0].layers[0].input = LayerInput::SolidColor {
        size: root.size,
        color: Animated::Constant(Rgba8 {
            r: 0,
            g: 0,
            b: 0,
            a: 255,
        }),
    };
    let mut stage = stage();
    stage.snapshot = Snapshot::new(&scene).unwrap();
    let p = plan::quote(
        &mut stage,
        None,
        &Factory(false),
        PlanId::new(1).unwrap(),
        0,
    )
    .unwrap();
    assert!(p.slots.is_empty());
    let mut g = grant(p.id, 1, p.output_bytes);
    g.decoder_threads = 0;
    assert_eq!(g.validate(&p), Err(StageError::Grant));
    g.max_active_decoders = 0;
    assert!(g.validate(&p).is_ok());
    g.decoder_threads = 1;
    assert_eq!(g.validate(&p), Err(StageError::Grant));
}

#[test]
fn retiring_one_decoder_leaves_the_other_credit_held() {
    let mut r = Rig::new();
    r.s.borrow_mut().need = true;
    r.s.borrow_mut().batch = vec![0, 1];
    let mut h = r.c.stage(scene(true)).ok().unwrap();
    r.seek(&mut h, 1);
    r.g.capacity
        .take()
        .unwrap()
        .answer(credits(&[4, 7]))
        .unwrap();
    r.drive();
    r.s.borrow_mut().step = Some(Step::Retired(credits(&[7]).credits));
    r.drive();
    assert_eq!(r.g.retired, credits(&[7]).credits);
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.g.retired, credits(&[7, 4]).credits);
}

#[test]
fn only_the_live_loan_can_replace_a_held_foreground_credit() {
    for (incoming, displaced) in [(7, 7), (8, 8), (9, 7), (8, 9)] {
        let mut r = Rig::new();
        {
            let mut script = r.s.borrow_mut();
            script.prepare = true;
            script.need = true;
        }
        let _h = preparing(&mut r);
        r.g.spare.take().unwrap().answer(credits(&[8])).unwrap();
        r.g.capacity.take().unwrap().answer(credits(&[7])).unwrap();
        r.s.borrow_mut().pending = true;
        r.s.borrow_mut().need = false;
        r.drive();
        reject(
            &mut r,
            Step::Promoted {
                incoming: CreditId::new(incoming).unwrap(),
                displaced: CreditId::new(displaced).unwrap(),
            },
        );
        r.g.retired.sort();
        assert_eq!(r.g.retired, credits(&[7, 8]).credits);
    }
}
