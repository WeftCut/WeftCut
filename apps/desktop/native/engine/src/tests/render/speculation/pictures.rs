use super::*;
use crate::tests::render::pixels::supplied::{raster, supplied};
use weftcut_video::RGBA8_BYTES;

pub(super) fn rows(key: u64) -> Arc<Vec<u8>> {
    Arc::new([key as u8, 0, 0, 255].repeat(4))
}

fn cues(lead: u32, behind: u32, times: &[(u64, i64, i64)]) -> Stage {
    let layers = times
        .iter()
        .enumerate()
        .map(|(i, &(key, start, end))| {
            let mut layer = raster(key, 0.);
            layer.id = i.to_string();
            layer.interval = start * PERIOD..end * PERIOD;
            layer
        })
        .collect();
    let mut stage = supplied(layers, 1);
    stage.policy = stage
        .policy
        .with_picture_window(PictureWindow { lead, behind });
    stage
}

impl Playback {
    fn inputs(&self) -> Vec<u64> {
        self.g.requests.iter().map(|d| d.id.key).collect()
    }

    fn frame(&mut self, publication: u64, index: u64, expected: &[u64]) -> Vec<u8> {
        let got = self.picture(publication);
        assert_eq!(got.summary.frame.index, index);
        assert_eq!(self.d.resident_pictures(), expected);
        assert!(self.g.uploads.iter().all(|weak| weak.upgrade().is_none()));
        got.bytes
    }
}

#[test]
fn picture_window_prepares_on_the_lead_releases_after_the_tail_and_reasks_on_return() {
    let mut p = Playback::new(
        cues(2, 1, &[(31, 3, 5), (31, 4, 5), (42, 6, 7), (53, 9, 10)]),
        vec![],
    );
    p.g.prompt = true;
    assert_eq!(p.frame(1, 0, &[]), [0; 64]);
    assert!(p.inputs().is_empty());
    assert_eq!(p.g.scene_bytes, 3 * 4 * RGBA8_BYTES);
    let mut first = vec![];
    for (index, resident, requests) in [
        (1, &[31][..], &[31][..]),
        (2, &[31], &[31]),
        (3, &[31], &[31]),
        (4, &[31, 42], &[31, 42]),
        (5, &[31, 42], &[31, 42]),
        (6, &[42], &[31, 42]),
        (7, &[42, 53], &[31, 42, 53]),
        (8, &[53], &[31, 42, 53]),
        (9, &[53], &[31, 42, 53]),
    ] {
        p.at(index * PERIOD);
        let bytes = p.frame(index as u64 + 1, index as u64, resident);
        assert_eq!(p.inputs(), requests);
        if index == 3 {
            assert_eq!(&bytes[..8], &rows(31)[..8]);
            first = bytes;
        }
    }
    p.seek(2, 3 * PERIOD);
    assert_eq!(p.frame(11, 3, &[31]), first);
    p.seek(3, 9 * PERIOD);
    p.frame(12, 9, &[53]);
    assert_eq!(p.inputs(), [31, 42, 53, 31, 53]);
    let c = p.counters();
    p.park();
    assert_eq!(c.scheduling.late_at_completion, 0);
    assert_eq!(c.scheduling.skipped_grid_frames, 0);
}

#[test]
fn picture_waits_only_on_a_draw_and_another_thread_can_wake_it() {
    let mut p = Playback::new(cues(2, 0, &[(11, 2, 4), (12, 3, 4)]), vec![]);
    p.frame(1, 0, &[]);
    let first = p.g.delayed.pop().unwrap();
    p.at(PERIOD);
    p.frame(2, 1, &[]);
    assert_eq!(p.inputs(), [11, 12]);
    p.at(2 * PERIOD);
    p.drive(|p| p.counters().scheduling.dispatched == 3);
    assert!(matches!(p.tick(), Next::Wait(_)));
    assert_eq!(p.counters().scheduling.completed, 2);
    assert!(p.frames.try_recv().is_err());
    let pixels = rows(11);
    let weak = Arc::downgrade(&pixels);
    thread::spawn(move || first.answer(Ok(pixels)))
        .join()
        .unwrap()
        .unwrap();
    assert!(p.d.bell().pending());
    assert_eq!(&p.frame(3, 2, &[11])[..8], &rows(11)[..8]);
    assert!(weak.upgrade().is_none());
    assert_eq!(p.inputs(), [11, 12]);
    p.park();
}

#[test]
fn picture_seeks_park_and_replacement_close_unanswered_cells_before_notification() {
    let mut p = Playback::new(cues(1, 0, &[(1, 1, 2), (2, 6, 7)]), vec![]);
    p.frame(1, 0, &[]);
    let seek = p.g.delayed.pop().unwrap();
    p.seek(2, 6 * PERIOD);
    p.drive(|p| p.g.delayed.len() == 1);
    assert_eq!(p.g.withdrawn, [seek.id()]);
    assert_eq!(seek.answer(Err("obsolete".into())), Err(Closed));
    let retired = p.g.delayed.pop().unwrap();
    p.replace(cues(1, 0, &[(3, 1, 2)]), 0);
    assert_eq!(p.g.withdrawn.last(), Some(&retired.id()));
    let late = rows(2);
    let weak = Arc::downgrade(&late);
    assert_eq!(retired.answer(Ok(late)), Err(Closed));
    assert!(weak.upgrade().is_none());
    p.frame(1, 0, &[]);
    let parked = p.g.delayed.pop().unwrap();
    p.park();
    assert_eq!(p.g.withdrawn.last(), Some(&parked.id()));
    assert_eq!(parked.answer(Ok(rows(3))), Err(Closed));
    assert_eq!(p.inputs(), [1, 2, 3]);
}

#[test]
fn picture_replacement_inherits_only_the_new_window_then_fills_vacancies() {
    let mut p = Playback::new(cues(0, 0, &[(1, 0, 1), (2, 0, 1), (3, 0, 1)]), vec![]);
    p.g.prompt = true;
    p.frame(1, 0, &[1, 2, 3]);
    p.replace(
        cues(1, 0, &[(1, 0, 1), (2, 6, 7), (3, 0, 1), (4, 5, 6)]),
        5 * PERIOD,
    );
    assert_eq!(p.frame(1, 5, &[2, 4])[0], 4);
    assert_eq!(p.counters().decoder.stills_reused, 1);
    assert_eq!(p.inputs(), [1, 2, 3, 4]);
    p.seek(2, 0);
    p.frame(2, 0, &[1, 3]);
    assert_eq!(p.inputs(), [1, 2, 3, 4, 1, 3]);
    p.park();
}

#[test]
fn picture_on_another_device_is_asked_again_after_replacement() {
    // Allocate the candidate independently of the producer cache.
    let mut p = Playback::with_renderer(cues(0, 0, &[(9, 0, 1)]), vec![], Video::default);
    p.g.prompt = true;
    let first = p.frame(1, 0, &[9]);
    p.replace(cues(0, 0, &[(9, 0, 1)]), 0);
    assert_eq!(p.inputs(), [9]);
    assert_eq!(p.frame(1, 0, &[9]), first);
    assert_eq!(p.inputs(), [9, 9]);
    assert_eq!(p.counters().decoder.stills_reused, 0);
    p.park();
}

#[test]
fn picture_failure_names_the_key_before_replacement_and_during_idle_preparation() {
    let mut p = Playback::new(cues(0, 0, &[(1, 0, 4)]), vec![]);
    p.g.prompt = true;
    let first = p.frame(1, 0, &[1]);
    p.g.prompt = false;
    for (key, answer, reason) in [
        (2, Err("unreadable".to_string()), "unreadable"),
        (3, Ok(Arc::new(vec![0; 15])), "Length"),
        (4, Ok(Arc::new(vec![0; 17])), "Length"),
    ] {
        let mut h = p.control.stage(cues(0, 0, &[(key, 7, 8)])).ok().unwrap();
        h.observations
            .observe(Observation {
                audible_us: 7 * PERIOD,
                ..sample(1)
            })
            .unwrap();
        p.drive(|p| !p.g.delayed.is_empty());
        let d = p.g.requests.last().unwrap();
        assert_eq!((d.session, d.id.key, d.extent), (h.id, key, (2, 2)));
        let reply = p.g.delayed.pop().unwrap();
        p.seek(key, PERIOD);
        assert_eq!(p.frame(key, 1, &[1]), first);
        reply.answer(answer).unwrap();
        let end = p.end();
        assert_eq!(end.session, h.id);
        assert_eq!(
            end.reason,
            EndReason::Refused(Refusal::Picture {
                key,
                reason: reason.into()
            })
        );
    }
    p.replace(cues(2, 0, &[(5, 2, 3)]), 0);
    p.frame(1, 0, &[]);
    p.g.delayed
        .pop()
        .unwrap()
        .answer(Err("lost".into()))
        .unwrap();
    assert_eq!(
        p.end().reason,
        EndReason::Refused(Refusal::Picture {
            key: 5,
            reason: "lost".into()
        })
    );
}

#[test]
fn picture_expiry_withdraws_speculation_and_a_crossing_seek_discards_an_answer() {
    let mut p = Playback::new(cues(2, 0, &[(1, 2, 3)]), vec![]);
    p.frame(1, 0, &[]);
    let expired = p.g.delayed.pop().unwrap();
    p.at(10 * PERIOD);
    assert!(matches!(p.tick(), Next::Wait(None)));
    assert_eq!(p.g.withdrawn, [expired.id()]);
    assert_eq!(expired.answer(Ok(rows(1))), Err(Closed));
    p.seek(2, 0);
    p.frame(2, 0, &[]);
    let crossing = p.g.delayed.pop().unwrap();
    crossing.answer(Err("crossing".into())).unwrap();
    p.seek(3, 5 * PERIOD);
    p.frame(3, 5, &[]);
    assert_eq!(p.g.withdrawn.len(), 1);
    p.park();
}

#[test]
fn picture_keeps_a_needed_request_across_a_seek_and_prepares_while_idle() {
    let mut p = Playback::new(cues(3, 0, &[(7, 3, 4), (8, 3, 4)]), vec![]);
    p.frame(1, 0, &[]);
    p.seek(2, PERIOD);
    p.frame(2, 1, &[]);
    assert_eq!(p.inputs(), [7, 8]);
    let pixels = rows(8);
    let weak = Arc::downgrade(&pixels);
    p.g.delayed.pop().unwrap().answer(Ok(pixels)).unwrap();
    assert!(matches!(p.tick(), Next::Wait(None)));
    assert!(weak.upgrade().is_none());
    assert_eq!(p.d.resident_pictures(), [8]);
    p.seek(3, 3 * PERIOD);
    p.drive(|p| p.counters().scheduling.dispatched == 3);
    assert!(matches!(p.tick(), Next::Wait(None)));
    p.g.delayed.pop().unwrap().answer(Ok(rows(7))).unwrap();
    assert_eq!(p.frame(3, 3, &[7, 8])[0], 8);
    assert!(p.g.withdrawn.is_empty());
    assert_eq!(p.inputs(), [7, 8]);
    p.park();
}

#[test]
fn picture_candidate_seek_rechecks_the_opening_draw_and_live_transfers() {
    let mut p = Playback::new(cues(0, 0, &[(9, 0, 1)]), vec![]);
    p.g.prompt = true;
    p.frame(1, 0, &[9]);
    p.g.prompt = false;
    let mut h = p
        .control
        .stage(cues(0, 0, &[(9, 0, 2), (7, 0, 1), (8, 1, 2)]))
        .ok()
        .unwrap();
    h.observations.observe(sample(1)).unwrap();
    p.drive(|p| !p.g.delayed.is_empty());
    assert_eq!(p.inputs(), [9, 7]);
    let obsolete = p.g.delayed.pop().unwrap();
    p.at(PERIOD);
    p.frame(2, 1, &[]);
    h.observations
        .observe(Observation {
            audible_us: PERIOD,
            ..sample(2)
        })
        .unwrap();
    p.drive(|p| p.g.delayed.len() == 2);
    assert_eq!(p.g.withdrawn, [obsolete.id()]);
    assert_eq!(obsolete.answer(Err("unused".into())), Err(Closed));
    assert_eq!(p.inputs(), [9, 7, 9, 8]);
    p.g.delayed.remove(0).answer(Ok(rows(9))).unwrap();
    assert!(matches!(p.tick(), Next::Wait(_)));
    assert!(p.reports.ended.is_empty());
    p.g.delayed.pop().unwrap().answer(Ok(rows(8))).unwrap();
    p.handover(h);
    assert_eq!(p.frame(1, 1, &[8, 9])[0], 8);
    p.park();
}

#[test]
fn picture_unobserved_replacement_uses_the_playhead_and_rechecks_extent() {
    let mut p = Playback::new(cues(0, 0, &[(4, 1, 2)]), vec![]);
    p.g.prompt = true;
    p.frame(1, 0, &[]);
    p.seek(2, PERIOD);
    p.frame(2, 1, &[4]);
    p.g.prompt = false;
    let mut tile = raster(4, 0.);
    tile.interval = PERIOD..2 * PERIOD;
    let LayerInput::Picture { picture, .. } = &mut tile.input else {
        unreachable!()
    };
    picture.extent = (1, 1);
    let h = p.control.stage(supplied(vec![tile], 1)).ok().unwrap();
    p.drive(|p| !p.g.delayed.is_empty());
    assert!(p.reports.ended.is_empty());
    assert_eq!(p.inputs(), [4, 4]);
    assert_eq!(p.g.requests[1].extent, (1, 1));
    let pixel = [7, 0, 0, 255];
    p.g.delayed
        .pop()
        .unwrap()
        .answer(Ok(Arc::new(pixel.to_vec())))
        .unwrap();
    p.handover(h);
    p.drive(|p| !p.d.resident_pictures().is_empty());
    assert_eq!(p.counters().scheduling.dispatched, 0);
    p.seek(1, PERIOD);
    assert_eq!(&p.frame(1, 1, &[4])[..4], &pixel);
    assert_eq!(p.counters().decoder.stills_reused, 0);
    assert_eq!(p.inputs(), [4, 4]);
    p.park();
}

#[test]
fn picture_abandoning_a_live_request_signals_host_loss() {
    let mut p = Playback::new(cues(0, 0, &[(1, 0, 1)]), vec![]);
    p.drive(|p| !p.g.delayed.is_empty());
    drop(p.g.delayed.pop().unwrap());
    assert_eq!(p.end().reason, EndReason::HostGone);
    assert!(p.g.withdrawn.is_empty());
    assert!(p.frames.try_recv().is_err());
}

fn indexed(rate: Exact, lead: u32, behind: u32) -> Stage {
    sequence_stage(31, 1, rate, lead, behind)
}

fn sequence_stage(key: u64, divisor: u16, rate: Exact, lead: u32, behind: u32) -> Stage {
    let mut layer = raster(key, 0.);
    let LayerInput::Picture { picture, .. } = &mut layer.input else {
        panic!()
    };
    picture.sequence = Some(PictureSequence {
        frames: 18,
        grid: (10, 1),
        start_us: Exact::ZERO,
        rate,
        divisor: divisor.try_into().unwrap(),
    });
    let mut stage = supplied(vec![layer], 1);
    stage.policy = stage
        .policy
        .with_picture_window(PictureWindow { lead, behind });
    stage
}

#[test]
fn sequence_requests_only_entries_and_evicts_before_upload_on_play_and_bidirectional_seeks() {
    use std::collections::BTreeSet;
    for (num, den) in [(1, 2), (2, 1)] {
        let mut p = Playback::new(indexed(Exact::new(num, den).unwrap(), 2, 1), vec![]);
        p.g.prompt = true;
        let content = |i: i64| (i * num / den).min(17) as u32;
        let mut previous = BTreeSet::new();
        let mut total = 0;
        for (step, i) in [0i64, 1, 2, 3, 4, 5, 6, 7, 1, 9, 6].into_iter().enumerate() {
            if step < 8 {
                p.at(i * PERIOD)
            } else {
                p.seek(step as u64, i * PERIOD)
            }
            let got = p.picture(step as u64 + 1);
            assert_eq!(got.summary.frame.index, i as u64);
            assert_eq!(&got.bytes[..8], &rows(31 + u64::from(content(i)))[..8]);
            let mut expected: BTreeSet<_> = (i..=(i + 2).min(9)).map(content).collect();
            if i > 0 && previous.contains(&content(i - 1)) {
                expected.insert(content(i - 1));
            }
            let held: Vec<_> = p.d.resident_ids().iter().map(|id| id.frame).collect();
            assert_eq!(held, expected.iter().copied().collect::<Vec<_>>());
            let requested: Vec<_> = p.g.requests[total..].iter().map(|d| d.id.frame).collect();
            assert_eq!(
                requested,
                expected.difference(&previous).copied().collect::<Vec<_>>()
            );
            assert!(p.g.uploads.iter().all(|w| w.upgrade().is_none()));
            total = p.g.requests.len();
            previous = expected;
        }
        p.park();
    }
}

#[test]
fn sequence_lateness_keeps_the_draw_waiting_and_seek_rejects_a_crossing_frame() {
    let mut p = Playback::new(indexed(Exact::ONE, 0, 1), vec![]);
    p.g.prompt = true;
    p.frame(1, 0, &[31]);
    p.g.prompt = false;
    p.at(PERIOD);
    p.drive(|p| !p.g.delayed.is_empty());
    let late = p.g.delayed.pop().unwrap();
    assert!(matches!(p.tick(), Next::Wait(_)));
    assert!(p.frames.try_recv().is_err());
    assert_eq!(p.counters().scheduling.completed, 1);
    p.seek(2, 8 * PERIOD);
    p.drive(|p| !p.g.delayed.is_empty());
    assert_eq!(late.answer(Ok(rows(32))), Err(Closed));
    assert_eq!(
        p.g.requests[2..]
            .iter()
            .map(|q| q.id.frame)
            .collect::<Vec<_>>(),
        [8]
    );
    let current = p.g.delayed.pop().unwrap();
    assert!(matches!(p.tick(), Next::Wait(_)));
    assert!(p.frames.try_recv().is_err());
    current.answer(Ok(rows(39))).unwrap();
    assert_eq!(&p.frame(2, 8, &[31])[..8], &rows(39)[..8]);
    p.park();
}

#[test]
fn picture_publication_counts_resident_draw_and_prefetch_without_new_uploads() {
    let mut p = Playback::new(indexed(Exact::new(1, 3).unwrap(), 3, 0), vec![]);
    p.g.prompt = true;
    p.picture(1);
    let resident = p.d.resident_ids();
    assert_eq!(
        resident.iter().map(|id| id.frame).collect::<Vec<_>>(),
        [0, 1]
    );
    let requests = p.g.requests.len();

    p.at(PERIOD);
    let held = p.picture(2);
    assert_eq!(p.g.requests.len(), requests);
    assert_eq!(p.d.resident_ids(), resident);
    assert_eq!(held.picture_peak, resident.len());
    p.park();
}

#[test]
fn picture_publication_resets_peak_when_a_smaller_set_replaces_the_previous_draw() {
    let mut p = Playback::new(cues(0, 0, &[(31, 0, 1), (42, 0, 1), (53, 1, 2)]), vec![]);
    p.g.prompt = true;
    let first = p.picture(1);
    assert_eq!(p.d.resident_pictures(), [31, 42]);
    assert_eq!(first.picture_peak, p.d.resident_ids().len());

    p.at(PERIOD);
    let next = p.picture(2);
    assert_eq!(p.d.resident_pictures(), [53]);
    assert_eq!(next.picture_peak, p.d.resident_ids().len());
    p.park();
}

#[test]
fn sequence_wait_and_total_include_the_outstanding_demand_and_preserve_prefetch_order() {
    use std::time::Instant;

    let mut p = Playback::new(indexed(Exact::ONE, 1, 0), vec![]);
    p.drive(|p| p.g.delayed.len() == 2);
    let outstanding = Instant::now();
    let ahead = p.g.delayed.pop().unwrap();
    let draw = p.g.delayed.pop().unwrap();
    assert!(matches!(p.tick(), Next::Wait(_)));
    let file_start = Instant::now();
    draw.stored(Ok(rows(31)), None).unwrap();
    let file_end = Instant::now();
    ahead
        .stored(Ok(rows(32)), Some((file_start, file_end)))
        .unwrap();
    let answered = Instant::now();
    let frame = p.picture(1);
    let [current, next] = frame.arrivals.as_slice() else {
        panic!()
    };
    assert!(current.file_us.is_none());
    assert_eq!(next.first_use, p.g.requests[1].first_use);
    assert_eq!(next.margin, 1);
    let (wait, read) = next.file_us.unwrap();
    assert!(u128::from(wait) >= (file_start - outstanding).as_micros());
    assert_eq!(u128::from(read), (file_end - file_start).as_micros());
    for arrival in [current, next] {
        assert!(
            u128::from(arrival.total_us)
                >= (answered - outstanding).as_micros() + u128::from(arrival.upload_us)
        );
    }
    p.park();
}

#[test]
fn sequence_arrival_limit_marks_only_the_overfull_batch() {
    let layers: Vec<_> = (0..=ARRIVAL_LIMIT as u64).map(|key| (key, 0, 2)).collect();
    let mut p = Playback::new(cues(0, 0, &layers), vec![]);
    p.drive(|p| p.g.delayed.len() == layers.len());
    for (demand, reply) in p.g.requests.iter().zip(p.g.delayed.drain(..)) {
        reply.stored(Ok(rows(demand.id.key)), None).unwrap();
    }
    p.tick();
    assert_eq!(
        p.d.resident_pictures(),
        layers.iter().map(|l| l.0).collect::<Vec<_>>()
    );
    let first = p.picture(1);
    assert_eq!(first.arrivals.len(), ARRIVAL_LIMIT);
    assert!(first.overflow);
    p.at(PERIOD);
    let next = p.picture(2);
    assert!(next.arrivals.is_empty());
    assert!(!next.overflow);
    p.park();
}

#[test]
fn sequence_late_completion_is_unpublished_and_recovers_on_the_current_grid_frame() {
    let mut p = Playback::new(indexed(Exact::ONE, 0, 0), vec![]);
    p.g.prompt = true;
    p.frame(1, 0, &[31]);
    p.g.prompt = false;
    p.at(PERIOD);
    p.drive(|p| !p.g.delayed.is_empty());
    let late = p.g.delayed.pop().unwrap();
    p.at(3 * PERIOD);
    p.g.prompt = true;
    late.stored(Ok(rows(32)), None).unwrap();
    let recovery = p.picture(2);
    assert_eq!(recovery.summary.frame.index, 3);
    assert_eq!(p.d.resident_pictures(), [31]);
    assert_eq!(&recovery.bytes[..8], &rows(34)[..8]);
    let [arrival] = recovery.arrivals.as_slice() else {
        panic!()
    };
    assert_eq!(arrival.id.frame, 1);
    assert_eq!(arrival.margin, -2);
    assert!(arrival.file_us.is_none());
    p.at(4 * PERIOD);
    assert!(p.picture(3).arrivals.is_empty());
    assert_eq!(p.counters().scheduling.late_at_completion, 1);
    assert_eq!(p.counters().scheduling.skipped_grid_frames, 1);
    p.park();
}

#[test]
fn sequence_replacement_reuses_the_window_only_for_matching_keys_and_divisors() {
    let stage = |key, div| sequence_stage(key, div, Exact::ONE, 2, 1);
    let mut p = Playback::new(stage(31, 1), vec![]);
    p.g.prompt = true;
    p.frame(1, 0, &[31; 3]);
    p.at(PERIOD);
    p.frame(2, 1, &[31; 4]);
    let requests = p.g.requests.len();
    p.replace(stage(31, 1), PERIOD);
    p.frame(1, 1, &[31; 4]);
    assert_eq!(p.g.requests.len(), requests);
    assert_eq!(p.counters().decoder.stills_reused, 4);
    for (key, divisor) in [(32, 1), (32, 2), (32, 4)] {
        let before = p.g.requests.len();
        p.replace(stage(key, divisor), PERIOD);
        p.frame(1, 1, &[key; 3]);
        assert_eq!(p.counters().decoder.stills_reused, 0);
        let asked: Vec<_> = p.g.requests[before..]
            .iter()
            .map(|q| (q.id.key, q.id.frame, q.id.divisor))
            .collect();
        assert_eq!(
            asked,
            [(key, 1, divisor), (key, 2, divisor), (key, 3, divisor)]
        );
    }
    p.park();
}

#[test]
fn picture_seek_orders_by_first_use_and_only_retains_the_tail() {
    let mut p = Playback::new(
        cues(
            2,
            2,
            &[
                (80, 2, 3),
                (70, 3, 4),
                (60, 4, 5),
                (30, 5, 6),
                (10, 6, 7),
                (30, 7, 8),
            ],
        ),
        vec![],
    );
    p.g.prompt = true;
    p.frame(1, 0, &[80]);
    p.seek(2, 4 * PERIOD);
    p.frame(2, 4, &[10, 30, 60, 80]);
    assert_eq!(p.inputs(), [80, 60, 30, 10]);
    assert_eq!(
        p.g.requests.iter().map(|r| r.first_use).collect::<Vec<_>>(),
        [2, 4, 5, 6]
    );
    assert_eq!(p.g.scene_bytes, 6 * 4 * RGBA8_BYTES);
    p.seek(3, 5 * PERIOD);
    p.frame(3, 5, &[10, 30, 60]);
    assert_eq!(p.inputs(), [80, 60, 30, 10]);
    p.park();
}
