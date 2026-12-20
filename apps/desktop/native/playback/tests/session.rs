use std::sync::Arc;
use weftcut_eval::{frame_index_round, frame_round_start_us, time_us_at_frame};
use weftcut_playback::{Frame, Grid, Observation, Request, Session, Step, Update, SLOT_COUNT};

fn sample(epoch: u64, observed_us: i64, audible_us: i64, playing: bool) -> Observation {
    Observation {
        epoch,
        observed_us,
        audible_us,
        playing,
    }
}

fn grid() -> Grid {
    Grid::new(60, 1, 10_000_000).unwrap()
}

fn render<T>(s: &mut Session<T>, now: i64) -> (Frame, Request<T>) {
    let Step::Render { frame, request } = s.poll(now) else {
        panic!("expected demand")
    };
    assert_eq!(request.position_us, frame.position_us());
    assert!(s.is_current(frame, now));
    (frame, request)
}

fn publish<T>(s: &mut Session<T>, now: i64) -> Frame {
    let (frame, _) = render(s, now);
    assert!(s.finish(frame, now));
    frame
}

#[test]
fn deadlines_are_the_first_microsecond_selecting_each_new_frame() {
    for (num, den) in [
        (24, 1),
        (60, 1),
        (24000, 1001),
        (30000, 1001),
        (60000, 1001),
    ] {
        let duration = time_us_at_frame(1001, num, den);
        let mut s = Session::new(Arc::new(()), Grid::new(num, den, duration).unwrap());
        let start = 987_654;
        s.observe(sample(1, start, 0, true), start);
        s.attach(start);
        let mut now = start;
        for i in 0..1001 {
            let frame = publish(&mut s, now);
            assert_eq!(frame.position_us(), time_us_at_frame(i, num, den));
            assert_eq!(s.take(now), Some(frame));
            assert!(s.release(frame));
            if i == 1000 {
                break;
            }
            let Step::WakeAt(deadline) = s.poll(now) else {
                panic!("missing deadline")
            };
            assert!(deadline > now);
            assert_eq!(frame_index_round(deadline - start - 1, num, den), i);
            assert_eq!(frame_index_round(deadline - start, num, den), i + 1);
            now = deadline;
        }
        assert!(matches!(s.poll(now), Step::Idle));
        assert_eq!(s.position_us(i64::MAX), time_us_at_frame(1000, num, den));
        assert_eq!(s.stats().skipped, 0);
    }
}

#[test]
fn rejects_degenerate_rates_and_off_grid_project_boundaries() {
    for args in [
        (0, 1, 1),
        (1, 0, 1),
        (60, 1, 0),
        (60, 1, 10_001),
        (1_000_001, 1, 1),
    ] {
        assert!(Grid::new(args.0, args.1, args.2).is_none());
    }
}

#[test]
fn only_a_playing_dispatch_with_a_following_grid_frame_names_a_next_position() {
    let mut playing = Session::new(Arc::new(()), grid());
    playing.observe(sample(1, 0, 0, true), 0);
    playing.attach(0);
    let (_, request) = render(&mut playing, 0);
    assert_eq!(request.next_position_us, Some(time_us_at_frame(1, 60, 1)));

    let mut paused = Session::new(Arc::new(()), grid());
    paused.observe(sample(1, 0, 0, false), 0);
    paused.attach(0);
    assert_eq!(render(&mut paused, 0).1.next_position_us, None);
    assert_eq!(paused.inspect(0).next_position_us, None);

    let mut last = Session::new(Arc::new(()), grid());
    last.observe(sample(1, 10_000_000, 10_000_000, true), 10_000_000);
    last.attach(10_000_000);
    let (_, request) = render(&mut last, 10_000_000);
    assert_eq!(request.next_position_us, None);
}

#[test]
fn delayed_audio_correction_holds_without_reversing_and_seek_can_reverse() {
    let mut s = Session::new(Arc::new(()), grid());
    s.attach(0);
    s.observe(sample(1, 0, 0, true), 0);
    let before = publish(&mut s, 500_000);
    assert_eq!(s.take(500_000), Some(before));
    assert!(s.release(before));
    let delayed = sample(1, 450_000, 350_000, true);
    assert_eq!(
        s.observe(delayed, 500_000),
        Update::Correction { error_us: 100_000 }
    );
    assert_eq!(s.position_us(599_999), before.position_us());
    let Step::WakeAt(t) = s.poll(500_000) else {
        panic!()
    };
    assert_eq!(s.position_us(t - 1), before.position_us());
    assert!(s.position_us(t) > before.position_us());
    for bad in [
        delayed,
        sample(1, 440_000, 0, true),
        sample(1, t + 1, 0, true),
        sample(0, t, 0, false),
    ] {
        assert_eq!(s.observe(bad, t), Update::Rejected);
    }
    assert_eq!(s.observe(sample(2, t, 0, false), t), Update::Discontinuity);
    assert_eq!(publish(&mut s, t).position_us(), 0);
    assert!(matches!(s.poll(t + 1_000_000), Step::Idle));
}

#[test]
fn a_borrowed_picture_survives_stalls_detach_and_slot_reuse() {
    let mut slots = [None; SLOT_COUNT];
    let mut s = Session::new(Arc::new(()), grid());
    s.observe(sample(1, 0, 0, true), 0);
    s.attach(0);
    let first = publish(&mut s, 0);
    slots[first.slot()] = Some(first);
    assert_eq!(s.take(0), Some(first));
    s.set_lead_us(50_000);
    let pending = render(&mut s, 0).0;
    assert!(s.finish(pending, 0));
    for i in 2..=121 {
        let now = time_us_at_frame(i, 60, 1);
        assert!(s.take(now).is_none());
        let (frame, _) = render(&mut s, now);
        assert_ne!(frame.slot(), first.slot());
        assert_eq!(slots[first.slot()], Some(first));
        slots[frame.slot()] = Some(frame);
        assert!(s.finish(frame, now));
    }
    assert!(s.stats().replaced > 0);
    s.detach();
    assert!(matches!(s.poll(4_000_000), Step::Idle));
    s.attach(4_000_000);
    let recovered = publish(&mut s, 4_002_000);
    assert_ne!(recovered.slot(), first.slot());
    assert_eq!(recovered.position_us(), 4_000_000);
    assert!(s.release(first));
    assert_eq!(s.take(4_003_000), Some(recovered));
    assert_eq!(s.stats().recovery_us, Some(3000));
    assert!(!s.release(first));
    assert!(s.release(recovered));
    assert!(!s.release(recovered));
    let reused = publish(&mut s, 5_000_000);
    assert_eq!(reused.slot(), first.slot());
    assert_eq!(s.take(5_000_000), Some(reused));
    assert!(!s.release(first));
    assert!(s.release(reused));
}

#[test]
fn an_edit_at_the_same_timestamp_invalidates_a_handoff_but_preserves_its_lease() {
    let mut s = Session::new(Arc::new("before"), grid());
    s.attach(0);
    publish(&mut s, 0);
    let lease = s.take(0).unwrap();
    assert!(s.can_present(lease, 0));
    s.replace_snapshot(Arc::new("after"), grid());
    assert!(!s.can_present(lease, 1));
    let (new, request) = render(&mut s, 1);
    assert_eq!(*request.snapshot, "after");
    assert_ne!(new.slot(), lease.slot());
    assert!(s.finish(new, 2));
    assert!(s.take(2).is_none());
    assert!(s.release(lease));
    assert_eq!(s.take(2), Some(new));
    assert!(s.can_present(new, 2));
    assert!(s.release(new));
    assert!(!s.can_present(new, 2));
}

#[test]
fn misses_skip_expired_work_and_foreign_or_duplicate_completions_are_inert() {
    let mut s = Session::new(Arc::new(()), grid());
    let mut other = Session::new(Arc::new(()), grid());
    for session in [&mut s, &mut other] {
        session.observe(sample(1, 0, 0, true), 0);
        session.attach(0);
    }
    let old = render(&mut s, 0).0;
    let foreign = render(&mut other, 0).0;
    assert!(!s.finish(foreign, 0));
    assert!(!s.is_current(old, 100_000));
    assert!(!s.finish(old, 100_000));
    let latest = render(&mut s, 100_000).0;
    assert_eq!(s.stats().late, 1);
    assert_eq!(s.stats().skipped, 5);
    assert!(!s.abandon(old));
    assert!(s.finish(latest, 100_000));
    assert!(!s.finish(latest, 100_000));
    assert!(s.take(200_000).is_none());
    assert_eq!(publish(&mut s, 200_000).position_us(), 200_000);
}

#[test]
fn recovery_restarts_at_an_attached_discontinuity_and_finishes_on_take() {
    let mut s = Session::new(Arc::new(()), grid());
    s.observe(sample(1, 0, 0, false), 0);
    s.attach(0);
    let first = publish(&mut s, 0);
    assert_eq!(s.take(0), Some(first));
    assert_eq!(s.stats().recovery_us, Some(0));
    assert!(s.release(first));

    assert_eq!(
        s.observe(sample(2, 100_000, 500_000, false), 100_000),
        Update::Discontinuity
    );
    assert_eq!(s.stats().recovery_us, None);
    let next = publish(&mut s, 100_000);
    assert_eq!(s.stats().recovery_us, None);
    assert_eq!(s.take(105_000), Some(next));
    assert_eq!(s.stats().recovery_us, Some(5_000));
}

#[test]
fn every_busy_slot_stays_reserved_until_its_own_completion() {
    let mut s = Session::new(Arc::new(()), grid());
    s.attach(0);
    let mut writes = Vec::new();
    for i in 0..SLOT_COUNT {
        s.observe(sample(i as u64, 0, 0, false), 0);
        let (frame, _) = render(&mut s, 0);
        assert!(writes.iter().all(|old: &Frame| old.slot() != frame.slot()));
        writes.push(frame);
    }
    s.detach();
    s.attach(1);
    assert!(matches!(s.poll(1), Step::Idle));
    let old = writes.pop().unwrap();
    assert!(s.abandon(old));
    let new = publish(&mut s, 1);
    assert_eq!(new.slot(), old.slot());
    for stale in writes {
        assert!(!s.finish(stale, 1));
    }
    assert_eq!(s.take(1), Some(new));
}

#[test]
fn a_ready_picture_waits_for_either_of_two_leases() {
    let mut s = Session::new(Arc::new(()), grid());
    s.set_lease_count(2);
    s.set_lead_us(100_000);
    s.observe(sample(1, 0, 0, true), 0);
    s.attach(0);
    let first = publish(&mut s, 0);
    assert_eq!(s.take(0), Some(first));
    let second = publish(&mut s, 0);
    assert_eq!(s.take(0), Some(second));
    let third = publish(&mut s, 0);
    assert!(s.take(0).is_none());
    assert!(matches!(s.poll(0), Step::Idle));

    assert!(s.release(first));
    assert_eq!(s.take(0), Some(third));
    assert!(s.can_present(second, 0));
    assert!(s.can_present(third, 0));
    assert!(!s.release(first));
    assert!(s.release(second));
    assert!(s.release(third));
}

#[test]
fn multiple_leases_are_independent_and_a_write_can_start_when_all_are_out() {
    let mut s = Session::new(Arc::new(()), grid());
    s.set_lease_count(3);
    s.observe(sample(1, 0, 0, true), 0);
    s.set_lead_us(100_000);
    s.attach(0);

    let first = publish(&mut s, 0);
    assert_eq!(s.take(0), Some(first));
    let second = publish(&mut s, 0);
    assert_eq!(s.take(0), Some(second));
    let third = publish(&mut s, 0);
    assert_eq!(s.take(0), Some(third));
    assert!(s.can_present(first, 0));
    assert!(s.can_present(second, 0));
    assert!(s.can_present(third, 0));

    let fourth = render(&mut s, 0).0;
    assert!([first, second, third]
        .iter()
        .all(|out| out.slot() != fourth.slot()));
    assert!(s.finish(fourth, 0));
    assert!(s.take(0).is_none());
    assert!(matches!(s.poll(0), Step::Idle));

    assert!(s.release(second));
    assert_eq!(s.take(0), Some(fourth));
    assert!(!s.release(second));
    assert!(s.release(first));
    let next = render(&mut s, 0).0;
    assert_eq!(next.slot(), first.slot());
    assert!(s.finish(next, 0));
    assert!(s.can_present(third, 0));
    assert!(s.can_present(fourth, 0));
    assert!(s.release(third));
    assert!(s.release(fourth));
    assert_eq!(s.take(0), Some(next));
    assert!(s.release(next));
}

#[test]
fn a_lease_count_above_the_slots_still_leaves_a_slot_to_write() {
    let mut s = Session::new(Arc::new(()), grid());
    s.set_lease_count(usize::MAX);
    s.set_lead_us(200_000);
    s.observe(sample(1, 0, 0, true), 0);
    s.attach(0);
    for _ in 1..SLOT_COUNT {
        let frame = publish(&mut s, 0);
        assert_eq!(s.take(0), Some(frame));
    }
    let waiting = publish(&mut s, 0);
    assert!(s.take(0).is_none());
    assert!(!s.can_present(waiting, 0));
}

#[test]
fn a_discontinuity_keeps_every_out_picture_releasable() {
    let mut s = Session::new(Arc::new(()), grid());
    s.set_lease_count(2);
    s.set_lead_us(50_000);
    s.observe(sample(1, 0, 0, true), 0);
    s.attach(0);
    let first = publish(&mut s, 0);
    assert_eq!(s.take(0), Some(first));
    let second = publish(&mut s, 0);
    assert_eq!(s.take(0), Some(second));

    assert_eq!(
        s.observe(sample(2, 1, 500_000, false), 1),
        Update::Discontinuity
    );
    assert!(!s.can_present(first, 1));
    assert!(!s.can_present(second, 1));
    assert!(s.release(first));
    let next = publish(&mut s, 1);
    assert_eq!(next.position_us(), 500_000);
    assert_eq!(s.take(1), Some(next));
    assert!(s.release(second));
    assert!(!s.release(first));
    assert!(s.release(next));
}

struct Cut {
    cut_us: i64,
    left: u8,
    right: u8,
}

#[derive(Default)]
struct Cursor {
    history: Vec<i64>,
}

impl Cursor {
    fn draw(&mut self, request: &Request<Cut>) -> (i64, [u8; 4]) {
        let t = request.position_us;
        self.history.push(t);
        let scene = &request.snapshot;
        let (offset, color) = if t < scene.cut_us {
            (0, scene.left)
        } else {
            (scene.cut_us, scene.right)
        };
        let source = t - offset;
        let pts = [0, 41_000, 300_000, 490_000, 700_000]
            .into_iter()
            .rev()
            .find(|&p| p <= source)
            .unwrap();
        (pts, [color, (pts / 10_000) as u8, 0, 255])
    }
}

#[test]
fn late_decode_and_gpu_work_cannot_publish_over_a_new_snapshot_at_a_cut() {
    for (requested, expected) in [
        (483_333, (300_000, [7, 30, 0, 255])),
        (499_999, (0, [9, 0, 0, 255])),
    ] {
        let mut s = Session::new(
            Arc::new(Cut {
                cut_us: 500_000,
                left: 1,
                right: 2,
            }),
            grid(),
        );
        s.attach(0);
        let decode = render(&mut s, 0).0;
        s.observe(sample(1, 1, requested, false), 1);
        let (gpu, old) = render(&mut s, 1);
        let mut slots = [None; SLOT_COUNT];
        slots[gpu.slot()] = Some(Cursor::default().draw(&old));
        s.replace_snapshot(
            Arc::new(Cut {
                cut_us: 500_000,
                left: 7,
                right: 9,
            }),
            grid(),
        );
        assert!(!s.is_current(gpu, 1));
        for (epoch, t) in [(2, 900_000), (3, 0), (4, requested)] {
            s.observe(sample(epoch, epoch as i64, t, false), epoch as i64);
        }
        assert!(!s.is_current(decode, 5));
        assert!(!s.is_current(gpu, 5));
        let (fresh, request) = render(&mut s, 5);
        slots[fresh.slot()] = Some(Cursor::default().draw(&request));
        assert!(s.finish(fresh, 6));
        assert!(!s.finish(gpu, 7));
        assert!(s.abandon(decode));
        let frame = s.take(8).unwrap();
        assert_eq!(frame, fresh);
        let direct = Cursor::default().draw(&s.inspect(requested));
        assert_eq!(direct, expected);
        assert_eq!(slots[frame.slot()], Some(direct));
        assert!(matches!(s.poll(9), Step::Idle));
    }
}

#[test]
fn inspection_has_its_own_cursor_and_does_not_touch_preview_demand() {
    let mut s = Session::new(
        Arc::new(Cut {
            cut_us: 500_000,
            left: 1,
            right: 2,
        }),
        grid(),
    );
    s.observe(sample(1, 0, 0, true), 0);
    s.attach(0);
    let (frame, request) = render(&mut s, 100_000);
    let mut preview = Cursor::default();
    let picture = preview.draw(&request);
    let before = s.stats();
    let inspection = s.inspect(500_000);
    assert_ne!(Cursor::default().draw(&inspection), picture);
    assert_eq!(s.stats(), before);
    assert_eq!(preview.history, [100_000]);
    assert!(s.finish(frame, 101_000));
    assert_eq!(s.take(101_000), Some(frame));
    assert_eq!(s.position_us(200_000), 200_000);
}

#[test]
fn lead_dispatches_in_order_and_wakes_when_the_next_window_enters() {
    let mut s = Session::new(Arc::new(()), grid());
    s.observe(sample(1, 0, 0, true), 0);
    s.set_lead_us(20_000);
    s.attach(0);
    let first = publish(&mut s, 0);
    assert_eq!(s.take(0), Some(first));
    let (second, _) = render(&mut s, 0);
    assert!(second.position_us() > first.position_us());
    let index = frame_index_round(second.position_us(), 60, 1);
    assert!(frame_round_start_us(index, 60, 1) > 0);
    assert!(frame_round_start_us(index, 60, 1) <= 20_000);
    assert!(s.finish(second, 0));
    assert!(s.take(0).is_none());
    assert!(s.release(first));
    assert_eq!(s.take(0), Some(second));
    assert!(s.release(second));
    let Step::WakeAt(wake) = s.poll(0) else {
        panic!("expected horizon wake")
    };
    assert_eq!(wake, frame_round_start_us(2, 60, 1) - 20_000);
}

#[test]
fn a_picture_finishing_inside_its_window_is_published_even_when_later_frames_entered() {
    let mut s = Session::new(Arc::new(()), grid());
    s.observe(sample(1, 0, 0, true), 0);
    s.set_lead_us(50_000);
    s.attach(0);
    let (frame, _) = render(&mut s, 0);
    assert!(s.finish(frame, 8_000));
    assert_eq!(s.stats().late, 0);
    assert_eq!(s.take(8_000), Some(frame));
}

#[test]
fn an_expired_picture_is_late_and_recovery_skips_to_the_clock_frame() {
    let mut s = Session::new(Arc::new(()), grid());
    s.observe(sample(1, 0, 0, true), 0);
    s.attach(0);
    let (frame, _) = render(&mut s, 0);
    assert!(!s.finish(frame, 100_000));
    assert_eq!(s.stats().late, 1);
    let recovered = render(&mut s, 100_000).0;
    assert_eq!(recovered.position_us(), s.position_us(100_000));
    assert_eq!(s.stats().skipped, 5);
}

#[test]
fn a_backward_observation_cannot_dispatch_at_or_before_the_last_lookahead_frame() {
    let mut s = Session::new(Arc::new(()), grid());
    s.observe(sample(1, 0, 0, true), 0);
    s.set_lead_us(50_000);
    s.attach(0);
    let mut last = publish(&mut s, 0);
    assert_eq!(s.take(0), Some(last));
    let index = frame_index_round(last.position_us(), 60, 1);
    assert!(frame_round_start_us(index, 60, 1) <= 50_000);
    for _ in 0..3 {
        let (frame, _) = render(&mut s, 0);
        assert!(frame.position_us() > last.position_us());
        let index = frame_index_round(frame.position_us(), 60, 1);
        assert!(frame_round_start_us(index, 60, 1) <= 50_000);
        assert!(s.finish(frame, 0));
        assert!(s.release(last));
        assert_eq!(s.take(0), Some(frame));
        last = frame;
    }
    s.observe(sample(1, 1_000, 0, true), 1_000);
    let next_index = frame_index_round(last.position_us(), 60, 1) + 1;
    let next_enter = 1_000 + frame_round_start_us(next_index, 60, 1) - 50_000;
    let Step::WakeAt(wake) = s.poll(1_000) else {
        panic!("expected a wake while the next frame remains outside the horizon")
    };
    assert!(wake >= next_enter);
    let next = render(&mut s, next_enter).0;
    assert!(next.position_us() > last.position_us());
}

#[test]
fn ready_picture_waits_behind_a_lease_then_expires_before_handout() {
    let mut s = Session::new(Arc::new(()), grid());
    s.observe(sample(1, 0, 0, true), 0);
    s.set_lead_us(50_000);
    s.attach(0);
    let first = publish(&mut s, 0);
    assert_eq!(s.take(0), Some(first));
    let (second, _) = render(&mut s, 0);
    assert!(s.finish(second, 0));
    assert!(matches!(s.poll(0), Step::Idle));
    assert!(s.take(0).is_none());
    assert!(s.take(41_667).is_none());
    assert_eq!(s.stats().replaced, 1);
    assert!(s.release(first));
    let next = render(&mut s, 41_667).0;
    assert!(next.position_us() > second.position_us());
}
