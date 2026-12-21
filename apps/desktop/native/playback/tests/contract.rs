use std::{
    cell::Cell,
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc, Barrier, Mutex,
    },
    task::{Wake, Waker},
    thread,
};
use weftcut_eval::{frame_round_start_us, US_PER_SEC};
use weftcut_playback::*;

const PERIOD: i64 = US_PER_SEC / 10;
const HALF: u64 = PERIOD.unsigned_abs() / 2;
const EXPIRY: u64 = US_PER_SEC.unsigned_abs();
fn grid() -> Grid {
    Grid::new(10, 1, 10 * US_PER_SEC).unwrap()
}
fn sample(
    epoch: u64,
    sequence: u64,
    observed_us: u64,
    audible_us: i64,
    playing: bool,
) -> Observation {
    Observation {
        epoch,
        sequence,
        observed_us,
        audible_us,
        playing,
    }
}
fn play() -> Observation {
    sample(1, 1, 0, 0, true)
}
fn pause() -> Observation {
    sample(2, 1, 0, PERIOD, false)
}

struct Rig<P = ()> {
    time: ManualTime,
    writer: ObservationWriter,
    signals: Signals,
    s: Session<P>,
}
impl<P> Rig<P> {
    fn new(g: Grid, lead: u32, expiry: u64) -> Self {
        let timing = Timing::new(lead, expiry).unwrap();
        let (clock, time) = Clock::manual();
        let (writer, input) = observations(g, timing, clock);
        let signals = input.signals();
        Self {
            time,
            writer,
            signals,
            s: Session::new(input),
        }
    }
    fn send(&mut self, o: Observation, now: u64) {
        self.time.advance_to(now).unwrap();
        self.writer.observe(o).unwrap();
    }
    fn poll(&mut self, t: u64, output: bool) -> Action {
        self.time.advance_to(t).unwrap();
        self.s.poll(output)
    }
    fn render(&mut self, t: u64) -> Request {
        let Action::Render(r) = self.poll(t, true) else {
            panic!("expected a dispatch")
        };
        r
    }
    fn wait(&mut self, t: u64, output: bool, expected: Option<u64>) {
        let Action::Wait { until_us } = self.poll(t, output) else {
            panic!("expected a wait")
        };
        assert_eq!(until_us, expected);
        assert!(until_us.is_none_or(|d| d > t));
    }
    fn complete(&mut self, r: Request, p: P, t: u64) -> Completion {
        self.time.advance_to(t).unwrap();
        self.s.complete(r, p)
    }
    fn copy(&mut self, t: u64) {
        assert!(matches!(self.poll(t, true), Action::Publish));
    }
    fn finish(&mut self, outcome: Publication, t: u64) -> PublicationDecision {
        self.time.advance_to(t).unwrap();
        let before = self.s.counters().published;
        let decision = self.s.finish_publication(outcome);
        assert_eq!(
            self.s.counters().published,
            before + u64::from(decision == PublicationDecision::Committed)
        );
        decision
    }
}
fn start(o: Observation, lead: u32) -> Rig {
    let mut r = Rig::new(grid(), lead, EXPIRY);
    r.send(o, 0);
    r
}
impl Rig {
    fn publish(&mut self, t: u64) -> u64 {
        let req = self.render(t);
        let index = req.frame.index;
        assert_eq!(self.complete(req, (), t), Completion::Ready);
        self.copy(t);
        assert_eq!(
            self.finish(Publication::Published, t),
            PublicationDecision::Committed
        );
        index
    }
}

#[test]
fn unanchored_waits_then_dispatches_the_current_frame_before_lead() {
    let mut r: Rig = Rig::new(grid(), 2, EXPIRY);
    r.wait(0, true, None);
    r.send(play(), HALF);
    let req = r.render(HALF);
    assert_eq!(req.frame.index, 1);
    assert_eq!(req.next_frame, grid().frame(2));
    assert_eq!(req.epoch, 1);
    assert!(r.s.ready().is_none());
    r.wait(HALF, true, Some(EXPIRY));
    assert_eq!(r.s.counters().dispatched, 1);
}

#[test]
fn stale_epoch_cannot_interrupt_paused_work() {
    let mut r = start(pause(), 0);
    let req = r.render(0);
    let accepted = r.s.counters().observations_accepted;
    assert_eq!(r.writer.observe(play()), Err(Rejected::OlderEpoch));
    assert!(!req.interrupted());
    assert_eq!(accepted, r.s.counters().observations_accepted);
    assert_eq!(r.complete(req, (), 0), Completion::Ready);
}

#[test]
fn invalid_newer_samples_never_change_the_anchor_or_generation() {
    let mut r = start(pause(), 0);
    let req = r.render(0);
    let accepted = r.s.counters().observations_accepted;
    r.time.advance_to(EXPIRY).unwrap();
    for o in [
        sample(3, 1, 0, -1, false),
        sample(3, 1, 0, 0, true),
        sample(3, 0, 0, 0, false),
        sample(3, 1, EXPIRY + 1, 0, false),
        sample(0, 1, 0, 0, false),
    ] {
        assert!(r.writer.observe(o).is_err());
        assert!(!req.interrupted());
        assert_eq!(r.s.counters().observations_accepted, accepted);
    }
    assert_eq!(r.complete(req, (), EXPIRY), Completion::Ready);
    assert_eq!(r.s.counters().observations_accepted, 1);
}

#[test]
fn ordering_and_mode_rejections_leave_the_next_sequence_available() {
    let mut r: Rig = Rig::new(grid(), 0, EXPIRY);
    r.send(sample(1, 2, 1, 0, false), 1);
    let bad = [
        sample(1, 1, 1, 0, false),
        sample(1, 2, 1, 0, false),
        sample(1, 3, 0, 0, false),
        sample(2, 1, 0, 0, false),
        sample(1, 3, 1, 0, true),
        sample(1, 3, 1, 1, false),
    ];
    for o in bad {
        assert!(r.writer.observe(o).is_err(), "{o:?}");
    }
    r.send(sample(1, 3, 1, 0, false), 1);
    r.send(sample(2, 1, 1, PERIOD, true), 1);
    assert_eq!(
        r.s.counters().observations_rejected,
        u64::try_from(bad.len()).unwrap()
    );
    assert_eq!(r.render(1).epoch, 2);
}

#[test]
fn coalescing_retains_epoch_origin_and_latest_position() {
    let mut r: Rig = Rig::new(grid(), 0, EXPIRY);
    r.send(play(), 0);
    r.send(sample(2, 1, 1, PERIOD, true), 2);
    r.send(sample(2, 2, 3, 2 * PERIOD, true), 4);
    assert_eq!(r.publish(4), 2);
    let c = r.s.counters();
    assert_eq!(c.observations_coalesced, 2);
    assert_eq!(c.discontinuities, 1);
    assert_eq!(c.first_observation_us, Some(0));
    assert_eq!(c.recovery_start_observed_us, Some(1));
    assert_eq!(c.recovery_publication_us, Some(4));
}

#[test]
fn paused_repeats_never_dispatch_a_second_picture() {
    let mut r = start(pause(), u32::MAX);
    assert_eq!(r.publish(0), 1);
    r.wait(EXPIRY, true, None);
    r.send(
        Observation {
            sequence: 2,
            ..pause()
        },
        u64::MAX,
    );
    r.wait(u64::MAX, true, None);
    assert_eq!(r.s.counters().published, 1);
}

#[test]
fn expiry_stops_prediction_and_resumption_tracks_stalled_audio() {
    let mut r = start(play(), 0);
    assert_eq!(r.publish(HALF), 1);
    r.wait(EXPIRY, true, None);
    let resume = EXPIRY * 3;
    r.time.advance_to(resume).unwrap();
    assert_eq!(r.s.predicted_us(), Some(i128::from(EXPIRY)));
    r.send(sample(1, 2, resume, 0, true), resume);
    assert_eq!(r.publish(resume), 0);
    let c = r.s.counters();
    assert_eq!((c.prediction_expiries, c.prediction_resumptions), (1, 1));
    assert_eq!(c.discontinuities, 0);
}

#[test]
fn a_hidden_outage_cancels_old_work_but_preserves_a_useful_publication() {
    let mut r = start(play(), 1);
    assert_eq!(r.publish(0), 0);
    let old = r.render(0);
    r.send(sample(1, 2, EXPIRY, 0, true), EXPIRY);
    r.send(sample(1, 3, EXPIRY, 0, true), EXPIRY);
    assert!(old.interrupted());
    assert_eq!(r.complete(old, (), EXPIRY), Completion::Cancelled);
    assert_eq!(r.publish(EXPIRY), 1);
    assert_eq!(r.s.counters().prediction_resumptions, 1);
}

#[test]
fn backward_correction_delays_the_successor_without_redrawing() {
    let mut r = start(play(), 0);
    assert_eq!(r.publish(HALF), 1);
    r.send(sample(1, 2, HALF, 0, true), HALF);
    let due = HALF + 3 * HALF;
    r.wait(HALF, true, Some(due));
    assert_eq!(r.publish(due), 2);
}

#[test]
fn fractional_deadlines_open_on_eval_boundaries() {
    let g = Grid::new(30_000, 1001, US_PER_SEC).unwrap();
    let mut r = Rig::new(g, 0, EXPIRY);
    r.send(play(), 0);
    assert_eq!(r.publish(0), 0);
    for i in 1..=g.last().index {
        let boundary = u64::try_from(frame_round_start_us(
            i64::try_from(i).unwrap(),
            30_000,
            1001,
        ))
        .unwrap();
        r.wait(boundary - 1, true, Some(boundary));
        assert_eq!(r.publish(boundary), i);
    }
}

#[test]
fn saturated_deadlines_and_final_frame_never_spin() {
    let mut r: Rig = Rig::new(grid(), u32::MAX, u64::MAX);
    let t = u64::MAX - 1;
    r.send(sample(1, 1, t, i64::MAX, true), t);
    let req = r.render(t);
    assert_eq!(req.frame, grid().last());
    assert_eq!(req.next_frame, None);
    assert_eq!(r.complete(req, (), t), Completion::Ready);
    r.copy(t);
    assert_eq!(
        r.finish(Publication::Published, t),
        PublicationDecision::Committed
    );
    r.wait(t, true, Some(u64::MAX));
    r.wait(u64::MAX, true, None);
    assert_eq!(r.s.predicted_us(), Some(i128::from(i64::MAX) + 1));
}

#[test]
fn cancelling_a_render_retries_the_same_index_with_a_new_identity() {
    let mut r = start(play(), 1);
    let old = r.render(0);
    r.s.cancelled(old.clone());
    let current = r.render(0);
    assert_eq!(current.frame, old.frame);
    r.s.cancelled(old.clone());
    assert_eq!(r.complete(old, (), 0), Completion::Obsolete);
    assert_eq!(r.complete(current, (), 0), Completion::Ready);
    assert_eq!(r.s.counters().cancelled, 1);
}

#[test]
fn foreign_and_modified_requests_cannot_consume_the_live_render() {
    let mut a = start(play(), 0);
    let mut b = start(play(), 0);
    let req = a.render(0);
    let other = b.render(0);
    assert_eq!(a.complete(other, (), 0), Completion::Obsolete);
    let mut altered = req.clone();
    altered.next_frame = None;
    assert_eq!(a.complete(altered, (), 0), Completion::Obsolete);
    assert_eq!(a.complete(req.clone(), (), 0), Completion::Ready);
    assert_eq!(a.complete(req, (), 0), Completion::Obsolete);
    assert_eq!(a.s.counters().obsolete_completions, 3);
}

struct Payload<'a>(&'a Cell<usize>);
impl Drop for Payload<'_> {
    fn drop(&mut self) {
        self.0.set(self.0.get() + 1);
    }
}

#[test]
fn readiness_borrows_the_one_payload_until_exactly_one_disposition() {
    for outcome in [
        Publication::Published,
        Publication::Cancelled,
        Publication::Expired,
        Publication::Failed,
    ] {
        let drops = Cell::new(0);
        let mut r = Rig::new(grid(), 1, EXPIRY);
        r.send(play(), 0);
        let req = r.render(0);
        assert_eq!(
            r.complete(req.clone(), Payload(&drops), 0),
            Completion::Ready
        );
        assert_eq!(
            r.finish(Publication::Published, 0),
            PublicationDecision::Discarded
        );
        r.wait(0, false, Some(HALF));
        r.copy(0);
        r.wait(0, true, Some(HALF));
        let ready = r.s.ready().unwrap();
        assert_eq!((*ready.epoch, *ready.frame), (req.epoch, req.frame));
        assert!(std::ptr::eq(ready.picture.0, &drops));
        assert_eq!(drops.get(), 0);
        assert_eq!(
            r.finish(outcome, 0),
            if outcome == Publication::Published {
                PublicationDecision::Committed
            } else {
                PublicationDecision::Discarded
            }
        );
        assert!(r.s.ready().is_none());
        assert_eq!(drops.get(), 1);
        assert_eq!(
            r.finish(Publication::Published, 0),
            PublicationDecision::Discarded
        );
        assert_eq!(
            r.s.end().published,
            u64::from(outcome == Publication::Published)
        );
        assert_eq!(drops.get(), 1);
    }
}

#[test]
fn late_render_recovers_at_the_horizon_then_returns_to_order() {
    let lead = 2;
    let mut r = start(play(), lead);
    let first = r.render(0);
    assert_eq!(r.complete(first, (), HALF), Completion::Late);
    assert!(r.s.ready().is_none());
    let horizon = 1 + u64::from(lead);
    assert_eq!(r.publish(HALF), horizon);
    r.wait(HALF, true, Some(3 * HALF));
    assert_eq!(r.publish(3 * HALF), horizon + 1);
    let c = r.s.counters();
    assert_eq!((c.recovery_entries, c.recovery_exits), (1, 1));
    assert_eq!(c.skipped_grid_frames, horizon - 1);
    assert_eq!(c.late_at_completion, 1);
}

#[test]
fn a_stalled_successor_skips_only_committed_gaps() {
    let mut r = start(play(), 1);
    assert_eq!(r.publish(0), 0);
    let t = 5 * HALF;
    let req = r.render(t);
    assert_eq!(req.frame.index, 4);
    r.s.cancelled(req);
    assert_eq!(r.s.counters().skipped_grid_frames, 0);
    assert_eq!(r.publish(t), 4);
    assert_eq!(r.s.counters().skipped_grid_frames, 3);
}

#[test]
fn recovery_waits_when_a_correction_reopens_an_attempted_horizon() {
    let mut r = start(play(), 0);
    let req = r.render(0);
    assert_eq!(r.complete(req, (), HALF), Completion::Late);
    r.send(sample(1, 2, HALF, 0, true), HALF);
    r.wait(HALF, true, Some(2 * HALF));
    assert_eq!(r.publish(2 * HALF), 1);
}

#[test]
fn service_below_at_and_above_a_period_recovers_without_starvation() {
    let period = 2 * HALF;
    for cost in [period - 1, period, period + 1] {
        let mut r = start(play(), 1);
        let req = r.render(0);
        assert_eq!(r.complete(req, (), cost), Completion::Late);
        let req = r.render(cost);
        assert_eq!(req.frame.index, 2);
        assert_eq!(r.complete(req, (), 2 * cost), Completion::Ready);
        r.copy(2 * cost);
        assert_eq!(
            r.finish(Publication::Published, 2 * cost),
            PublicationDecision::Committed
        );
        assert_eq!(r.publish(2 * cost), 3);
    }
}

#[test]
fn late_while_waiting_for_output_drops_before_copy() {
    let mut r = start(play(), 1);
    let req = r.render(0);
    assert_eq!(r.complete(req, (), 0), Completion::Ready);
    r.wait(HALF - 1, false, Some(HALF));
    assert_eq!(r.render(HALF).frame.index, 2);
    assert!(r.s.ready().is_none());
    assert_eq!(r.s.counters().late_waiting_for_output, 1);
}

#[test]
fn post_copy_recheck_discards_a_picture_at_the_boundary() {
    let mut r = start(play(), 0);
    let req = r.render(0);
    assert_eq!(r.complete(req, (), 0), Completion::Ready);
    r.copy(0);
    assert_eq!(
        r.finish(Publication::Published, HALF),
        PublicationDecision::Discarded
    );
    let c = r.s.counters();
    assert_eq!(c.published, 0);
    assert_eq!(c.late_during_copy, 1);
    assert_eq!(r.publish(HALF), 1);
}

#[test]
fn a_live_correction_is_applied_before_completion_and_publication() {
    for copying in [false, true] {
        let mut r = start(play(), 0);
        let req = r.render(0);
        if copying {
            r.complete(req.clone(), (), 0);
            r.copy(0);
        }
        r.send(sample(1, 2, 0, PERIOD, true), 0);
        assert!(!req.interrupted());
        if copying {
            assert_eq!(
                r.finish(Publication::Published, 0),
                PublicationDecision::Discarded
            );
            assert_eq!(r.s.counters().late_during_copy, 1);
        } else {
            assert_eq!(r.complete(req, (), 0), Completion::Late);
        }
        assert_eq!(r.s.counters().published, 0);
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Phase {
    Idle,
    Rendering,
    Ready,
    Copying,
}
const LIVE: [Phase; 4] = [Phase::Idle, Phase::Rendering, Phase::Ready, Phase::Copying];
fn enter(r: &mut Rig, phase: Phase) -> Option<Request> {
    match phase {
        Phase::Idle => {
            r.publish(0);
            None
        }
        Phase::Rendering => Some(r.render(0)),
        Phase::Ready | Phase::Copying => {
            let req = r.render(0);
            r.complete(req.clone(), (), 0);
            if phase == Phase::Copying {
                r.copy(0);
            }
            Some(req)
        }
    }
}

#[test]
fn discontinuity_invalidates_every_phase_even_during_copy() {
    for phase in LIVE {
        let mut r = start(play(), 0);
        let old = enter(&mut r, phase);
        r.send(pause(), 0);
        if let Some(req) = old {
            assert!(req.interrupted());
            if phase == Phase::Rendering {
                assert_eq!(r.complete(req, (), 0), Completion::Cancelled);
            }
        }
        if phase == Phase::Copying {
            assert_eq!(
                r.finish(Publication::Published, 0),
                PublicationDecision::Discarded
            );
        }
        let req = r.render(0);
        assert_eq!((req.epoch, req.frame.index), (2, 1));
        assert!(r.s.ready().is_none());
        assert_eq!(r.s.counters().published, u64::from(phase == Phase::Idle));
    }
}

#[test]
fn playing_expiry_invalidates_every_phase_and_cancellation_waits_for_an_anchor() {
    for phase in LIVE {
        let mut r = start(play(), 0);
        let old = enter(&mut r, phase);
        r.time.advance_to(EXPIRY).unwrap();
        if let Some(req) = old {
            assert!(req.interrupted());
            if phase == Phase::Rendering {
                r.s.cancelled(req);
            }
        }
        if phase == Phase::Copying {
            assert_eq!(
                r.finish(Publication::Published, EXPIRY),
                PublicationDecision::Discarded
            );
        }
        r.wait(EXPIRY, true, None);
        assert!(r.s.ready().is_none());
        let c = r.s.counters();
        assert_eq!(c.prediction_expiries, 1);
        assert_eq!(c.published, u64::from(phase == Phase::Idle));
    }
}

#[test]
fn publication_failure_is_terminal_and_preserves_the_first_cause() {
    let mut r = start(play(), 0);
    let req = r.render(0);
    r.complete(req.clone(), (), 0);
    r.copy(0);
    assert_eq!(
        r.finish(Publication::Failed, 0),
        PublicationDecision::Discarded
    );
    assert_eq!(r.writer.observe(pause()), Err(Rejected::Closed));
    r.signals.retire();
    assert_ended(&mut r, EndReason::PublicationFailed, req);
    assert_eq!(r.s.end().published, 0);
}

#[test]
fn ending_in_any_phase_retires_requests_and_freezes_accounting() {
    for phase in LIVE {
        let mut r = start(play(), 0);
        let old = enter(&mut r, phase);
        let c = r.s.end();
        assert_eq!(r.writer.observe(pause()), Err(Rejected::Closed));
        assert!(old.is_none_or(|req| req.interrupted()));
        assert_eq!(c.cancelled, u64::from(phase != Phase::Idle));
        assert_eq!(c.published, u64::from(phase == Phase::Idle));
    }
    let r: Rig = Rig::new(grid(), 0, EXPIRY);
    drop(r.s);
    let mut writer = r.writer;
    assert_eq!(writer.observe(play()), Err(Rejected::Closed));
}

#[test]
fn retirement_interrupts_an_undrained_stream_without_producer_progress() {
    let mut r = start(play(), 0);
    let req = r.render(0);
    let barrier = Barrier::new(2);
    thread::scope(|scope| {
        let (tx, rx) = mpsc::channel();
        let writer = &mut r.writer;
        let start = &barrier;
        scope.spawn(move || {
            for sequence in 2..=3 {
                writer.observe(Observation { sequence, ..play() }).unwrap();
            }
            tx.send(()).unwrap();
            start.wait();
            assert_eq!(writer.observe(pause()), Err(Rejected::Closed));
        });
        rx.recv().unwrap();
        assert!(!req.interrupted());
        r.signals.retire();
        barrier.wait();
        assert!(req.interrupted());
    });
    assert!(matches!(r.poll(0, true), Action::Ended(EndReason::Retired)));
    assert_eq!(r.s.counters().observations_coalesced, 1);
}

#[test]
fn manual_clocks_share_an_origin_and_refuse_regression() {
    let (clock, time) = Clock::manual();
    let clone = clock.clone();
    time.advance_to(u64::MAX).unwrap();
    assert!(time.advance_to(0).is_err());
    assert_eq!(clone.now_us(), u64::MAX);
    assert_eq!(clock.now_us(), clone.now_us());
}

#[test]
fn cancelled_copy_retries_without_recording_a_skip() {
    let mut r = start(play(), 1);
    enter(&mut r, Phase::Copying);
    assert_eq!(
        r.finish(Publication::Cancelled, 0),
        PublicationDecision::Discarded
    );
    assert_eq!(r.publish(0), 0);
    assert_eq!(r.s.counters().skipped_grid_frames, 0);
    assert_eq!(r.s.counters().cancelled, 1);
}

#[test]
fn live_work_never_outlives_its_only_payload_owner() {
    for copy in [false, true] {
        let drops = Cell::new(0);
        let mut r = Rig::new(grid(), 0, EXPIRY);
        r.send(play(), 0);
        let req = r.render(0);
        r.complete(req, Payload(&drops), 0);
        if copy {
            r.copy(0);
        }
        r.send(pause(), 0);
        r.render(0);
        assert_eq!(drops.get(), 1);
        r.s.end();
        assert_eq!(drops.get(), 1);
    }
}

#[test]
fn recovery_preserves_only_the_publication_selected_by_resumed_audio() {
    let mut r = start(play(), 1);
    assert_eq!(r.publish(0), 0);
    assert_eq!(r.publish(0), 1);
    r.wait(EXPIRY, true, None);
    r.send(sample(1, 2, EXPIRY, 0, true), EXPIRY);
    assert_eq!(r.publish(EXPIRY), 0);
}

#[test]
fn an_unread_seek_cannot_inherit_the_previous_publication_time() {
    let mut r = start(play(), 0);
    r.publish(0);
    r.send(
        Observation {
            observed_us: 1,
            ..pause()
        },
        1,
    );
    let c = r.s.end();
    assert_eq!(c.recovery_start_observed_us, Some(1));
    assert_eq!(c.recovery_publication_us, None);
}

#[test]
fn cancelling_an_obsolete_copy_does_not_publish_or_consume_the_replacement() {
    let mut r = start(play(), 0);
    enter(&mut r, Phase::Copying);
    r.send(
        Observation {
            audible_us: 0,
            ..pause()
        },
        0,
    );
    assert_eq!(
        r.finish(Publication::Published, 0),
        PublicationDecision::Discarded
    );
    assert_eq!(r.s.counters().published, 0);
    assert_eq!(r.s.counters().cancelled, 1);
    assert_eq!(r.s.counters().late_during_copy, 0);
    assert_eq!(r.publish(0), 0);
    assert_eq!(r.s.counters().published, 1);
}

#[test]
fn a_seek_first_seen_expired_cannot_preserve_another_epochs_picture() {
    let mut r = start(play(), 0);
    assert_eq!(r.publish(0), 0);
    r.send(Observation { epoch: 2, ..play() }, 0);
    r.wait(EXPIRY, true, None);
    r.send(sample(2, 2, EXPIRY, 0, true), EXPIRY);
    assert_eq!(r.publish(EXPIRY), 0);
}

fn assert_ended(r: &mut Rig, reason: EndReason, request: Request) {
    for output in [false, true] {
        assert!(matches!(r.s.poll(output), Action::Ended(cause) if cause == reason));
        assert!(r.s.ready().is_none());
        let frozen = r.s.counters();
        assert_eq!(r.s.complete(request.clone(), ()), Completion::Cancelled);
        assert_eq!(
            r.s.finish_publication(Publication::Published),
            PublicationDecision::Discarded
        );
        assert_eq!(r.s.counters(), frozen);
    }
}

#[test]
fn external_retirement_is_terminal_in_every_phase() {
    for phase in LIVE.into_iter().map(Some).chain([None]) {
        let mut r: Rig = Rig::new(grid(), 1, EXPIRY);
        let request = phase
            .and_then(|p| {
                r.send(play(), 0);
                enter(&mut r, p)
            })
            .unwrap_or_else(|| start(play(), 0).render(0));
        r.signals.retire();
        if phase == Some(Phase::Copying) {
            assert_eq!(
                r.s.finish_publication(Publication::Failed),
                PublicationDecision::Discarded
            );
        }
        if phase == Some(Phase::Rendering) {
            assert_eq!(r.s.complete(request.clone(), ()), Completion::Cancelled);
        }
        assert_ended(&mut r, EndReason::Retired, request);
        assert_eq!(
            r.s.counters().cancelled,
            u64::from(phase.is_some_and(|p| p != Phase::Idle))
        );
        assert_eq!(r.writer.observe(pause()), Err(Rejected::Closed));
    }
}

#[test]
fn an_exactly_current_successor_stays_sequential_with_positive_lead() {
    let mut r = start(play(), 1);
    let first = r.publish(0);
    assert_eq!(r.publish(HALF), first + 1);
    let c = r.s.counters();
    assert_eq!(c.recovery_entries, 0);
    assert_eq!(c.skipped_grid_frames, 0);
}

#[test]
fn prediction_and_disposition_sample_the_shared_clock_at_each_call() {
    let mut r = start(play(), 0);
    let req = r.render(0);
    r.time.advance_to(HALF).unwrap();
    assert_eq!(r.s.predicted_us(), Some(i128::from(HALF)));
    assert_eq!(r.s.complete(req, ()), Completion::Late);
    let req = r.render(HALF);
    assert_eq!(req.frame.index, 1);
    assert_eq!(r.s.complete(req, ()), Completion::Ready);
    r.copy(HALF);
    r.time.advance_to(3 * HALF).unwrap();
    assert_eq!(
        r.s.finish_publication(Publication::Published),
        PublicationDecision::Discarded
    );
    let c = r.s.counters();
    assert_eq!(
        (c.late_at_completion, c.late_during_copy, c.published),
        (1, 1, 0)
    );
}

struct Probe<F> {
    calls: AtomicUsize,
    inspect: F,
}

impl<F: Fn(usize) + Send + Sync> Wake for Probe<F> {
    fn wake(self: Arc<Self>) {
        let index = self.calls.fetch_add(1, Ordering::Relaxed);
        (self.inspect)(index);
    }
}

fn register(
    input: &mut Observations,
    inspect: impl Fn(usize) + Send + Sync + 'static,
) -> impl Fn() -> usize {
    let probe = Arc::new(Probe {
        calls: AtomicUsize::new(0),
        inspect,
    });
    input.register_waker(Waker::from(probe.clone()));
    move || probe.calls.load(Ordering::Relaxed)
}

#[test]
fn accepted_samples_are_pollable_inside_the_wake_and_rejections_are_silent() {
    let (mut writer, mut input) =
        observations(grid(), Timing::new(0, EXPIRY).unwrap(), Clock::manual().0);
    let owner = Arc::new(Mutex::new(None::<Session<()>>));
    let session = Arc::downgrade(&owner);
    let calls = register(&mut input, move |index| {
        if let Some(s) = session.upgrade() {
            let mut guard = s.try_lock().unwrap();
            let Action::Render(req) = guard.as_mut().unwrap().poll(true) else {
                panic!("sample unavailable during wake")
            };
            let expected = [play(), pause()][index];
            assert_eq!(req.epoch, expected.epoch);
            assert_eq!(req.frame, grid().nearest(expected.audible_us));
            assert!(!req.interrupted());
        }
    });
    *owner.lock().unwrap() = Some(Session::new(input));
    let first = writer.observe(play()).unwrap();
    assert_eq!(calls(), 1);
    assert_eq!(writer.observe(play()), Err(Rejected::Sequence));
    assert_eq!(calls(), 1);
    let second = writer.observe(pause()).unwrap();
    assert_eq!(calls(), 2);
    assert_eq!(second.sequence, first.sequence + 1);
    assert_ne!(second.generation, first.generation);
}

#[test]
fn retirement_wakes_once_with_interruption_and_writer_closure_already_visible() {
    let (mut writer, mut input) =
        observations(grid(), Timing::new(0, EXPIRY).unwrap(), Clock::manual().0);
    writer.observe(play()).unwrap();
    let signals = input.signals();
    let request = Arc::new(std::sync::OnceLock::<Request>::new());
    let live = request.clone();
    let writer = Mutex::new(writer);
    let calls = register(&mut input, move |_| {
        assert!(live.get().unwrap().interrupted());
        assert_eq!(
            writer.try_lock().unwrap().observe(pause()),
            Err(Rejected::Closed)
        );
    });
    let mut session = Session::<()>::new(input);
    let Action::Render(req) = session.poll(true) else {
        panic!("missing dispatch")
    };
    assert!(request.set(req).is_ok());
    signals.retire();
    assert_eq!(calls(), 1);
    signals.retire();
    assert_eq!(calls(), 1);
}

#[test]
fn dropping_the_only_reader_wakes_after_closing_its_writer() {
    let (writer, mut input) =
        observations(grid(), Timing::new(0, EXPIRY).unwrap(), Clock::manual().0);
    let writer = Mutex::new(writer);
    let calls = register(&mut input, move |_| {
        assert_eq!(
            writer.try_lock().unwrap().observe(play()),
            Err(Rejected::Closed)
        );
    });
    drop(input);
    assert_eq!(calls(), 1);
}

#[test]
fn a_copy_retired_before_finish_cannot_advertise_its_output() {
    let mut r = start(play(), 0);
    enter(&mut r, Phase::Copying);
    r.signals.retire();
    assert_eq!(
        r.finish(Publication::Published, 0),
        PublicationDecision::Discarded
    );
    assert_eq!(r.s.counters().published, 0);
    assert_eq!(r.s.counters().cancelled, 1);
    assert!(matches!(r.s.poll(true), Action::Ended(EndReason::Retired)));
}
