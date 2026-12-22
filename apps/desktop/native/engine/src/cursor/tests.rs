use super::*;
use crate as engine;
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    Seek(i64),
    Read(usize),
    Pack(usize),
    Index(i64, i64),
}
use Step::*;

#[derive(Clone, Copy)]
enum Fault {
    Fail,
    Interrupt(bool),
    CancelAfter,
    LiveInterrupt,
}

#[derive(Default)]
struct Script {
    times: Vec<i64>,
    keys: Vec<usize>,
    next: usize,
    anchor: usize,
    veto: bool,
    late: bool,
    false_beginning: bool,
    work: DecodeWork,
    log: Vec<Step>,
    stop: Option<Arc<crate::CancelHandle>>,
    fault: Option<(Step, Fault)>,
}

impl Script {
    fn new(times: &[i64]) -> Self {
        Self {
            times: times.to_vec(),
            work: DecodeWork {
                frames_decoded: 1,
                seek_attempts: 0,
                seek_vetoes: 0,
            },
            ..Self::default()
        }
    }

    fn step(&mut self, step: Step) -> Result<(), StorageError> {
        // No test needs this many operations. A cursor that never settles fails here.
        assert!(self.log.len() < 10_000, "cursor does not terminate");
        self.log.push(step);
        let Some((at, fault)) = self.fault else {
            return Ok(());
        };
        if at != step {
            return Ok(());
        }
        self.fault = None;
        if !matches!(fault, Fault::LiveInterrupt) {
            self.stop.as_ref().unwrap().cancel();
        }
        match fault {
            Fault::Fail => Err(StorageError::Failed(SourceError {
                phase: match step {
                    Seek(_) => SourcePhase::Seek,
                    Read(_) => SourcePhase::Receive,
                    Pack(_) => SourcePhase::Transfer,
                    Index(..) => unreachable!(),
                },
                kind: SourceFailureKind::Io,
                message: format!("{step:?}"),
            })),
            Fault::Interrupt(needs_seek) => Err(StorageError::Interrupted { needs_seek }),
            Fault::LiveInterrupt => Err(StorageError::Interrupted { needs_seek: false }),
            Fault::CancelAfter => Ok(()),
        }
    }

    fn receive(&mut self) -> Option<Picture<usize>> {
        let handle = self.next;
        let pts_us = *self.times.get(handle)?;
        self.next += 1;
        self.work.frames_decoded += 1;
        Some(Picture {
            pts_us,
            duration_us: Some(1),
            key: self.keys.contains(&handle),
            handle,
        })
    }
}

impl Storage for Script {
    type Frame = usize;

    fn seek_at_or_before(&mut self, t: i64, _: &Cancel) -> Result<Landing<usize>, StorageError> {
        self.work.seek_attempts += 1;
        self.step(Seek(t))?;
        self.next = self.anchor;
        if self.false_beginning || !self.late && self.times.first().is_none_or(|p| *p > t) {
            return Ok(Landing::BeforeFirst);
        }
        Ok(Landing::Frame(self.receive().unwrap()))
    }

    fn next_frame(&mut self, _: &Cancel) -> Result<Option<Picture<usize>>, StorageError> {
        self.step(Read(self.next))?;
        Ok(self.receive())
    }

    fn materialise(&mut self, frame: &usize, _: &Cancel) -> Result<Pixels, StorageError> {
        self.step(Pack(*frame))?;
        Ok(Pixels::Planes(Arc::new(vec![
            u8::try_from(*frame).unwrap();
            6
        ])))
    }

    fn no_key_ahead(&mut self, frontier: i64, t: i64) -> bool {
        self.step(Index(frontier, t)).unwrap();
        self.veto
    }
    fn take_work(&mut self) -> DecodeWork {
        std::mem::take(&mut self.work)
    }
}

fn scripted(script: Script, policy: SeekPolicy) -> Cursor<Script> {
    let input = Input::Planes(engine::FrameDesc {
        size: (2, 2),
        layout: engine::PlaneLayout::Nv12,
        color: engine::ColorDesc {
            alpha: weftcut_color::Alpha::Opaque,
            encoding: weftcut_color::Encoding::YCbCr(weftcut_color::Matrix::Bt709),
            ..engine::ColorDesc::RGBA8_PREMULTIPLIED
        },
    });
    Cursor::new(script, input, policy)
}

fn cursor(times: &[i64]) -> Cursor<Script> {
    scripted(Script::new(times), SeekPolicy::default())
}

fn ask(c: &mut Cursor<Script>, t: i64) -> (Result<Decode, SourceError>, DecodeWork) {
    let (token, handle) = Cancel::standalone().unwrap();
    c.storage.stop = Some(handle);
    let mut work = DecodeWork::default();
    (c.frame_at_or_before(t, &token, &mut work), work)
}

fn frame(c: &mut Cursor<Script>, t: i64, expected: usize) -> (u64, Arc<Vec<u8>>, DecodeWork) {
    let (result, work) = ask(c, t);
    let f = match result.unwrap() {
        Decode::Frame(f) => {
            assert!(f.pts_us <= t);
            f
        }
        Decode::Opening(f) => {
            assert!(f.pts_us > t);
            f
        }
        Decode::Cancelled => panic!("unexpected cancellation"),
    };
    assert_eq!(f.pts_us, c.storage.times[expected]);
    assert_eq!(f.duration_us, Some(1));
    let data = match f.pixels {
        Pixels::Planes(bytes) => {
            assert_eq!(usize::from(bytes[0]), expected);
            bytes
        }
        #[cfg(windows)]
        Pixels::Shared => panic!("expected planes"),
    };
    (f.content.get(), data, work)
}

#[test]
fn last_equal_picture_is_packed_once_and_clean_end_holds() {
    let mut c = cursor(&[-1, 4, 4, 4, 8, 10]);
    let (id, bytes, w) = frame(&mut c, 4, 3);
    assert_eq!(
        w,
        DecodeWork {
            seek_attempts: 1,
            frames_decoded: 5,
            seek_vetoes: 0
        }
    );
    assert_eq!(
        c.storage.log,
        [Seek(4), Read(1), Read(2), Read(3), Read(4), Pack(3)]
    );
    c.storage.log.clear();
    for t in [4, 7, 5] {
        let (again, data, work) = frame(&mut c, t, 3);
        assert_eq!(again, id);
        assert!(Arc::ptr_eq(&data, &bytes));
        assert_eq!(work, DecodeWork::default());
    }
    assert!(c.storage.log.is_empty());
    let last = frame(&mut c, 10, 5);
    assert_ne!(last.0, id);
    assert_eq!(c.storage.log, [Read(5), Read(6), Pack(5)]);
    c.storage.log.clear();
    assert_eq!(frame(&mut c, i64::MAX, 5).0, last.0);
    assert!(c.storage.log.is_empty());
    assert!(frame(&mut c, 0, 0).0 > last.0);
}

#[test]
fn errors_win_over_cancellation_and_retire_the_cursor() {
    for (step, phase, decoded) in [
        (Seek(2), SourcePhase::Seek, 0),
        (Read(2), SourcePhase::Receive, 2),
        (Pack(2), SourcePhase::Transfer, 4),
    ] {
        let mut c = cursor(&[0, 1, 2, 3]);
        c.storage.fault = Some((step, Fault::Fail));
        for (i, t) in [2, 2, 99, 0].into_iter().enumerate() {
            let (result, w) = ask(&mut c, t);
            let Err(e) = result else {
                panic!("lost {step:?} for {t}")
            };
            assert_eq!(
                (e.phase, e.kind, e.message),
                (phase, SourceFailureKind::Io, format!("{step:?}"))
            );
            assert_eq!(
                w,
                if i == 0 {
                    DecodeWork {
                        seek_attempts: 1,
                        seek_vetoes: 0,
                        frames_decoded: decoded,
                    }
                } else {
                    DecodeWork::default()
                }
            );
        }
        assert_eq!(c.storage.log.last(), Some(&step));
        // A retired cursor repeats its failure even to a cancelled request.
        let (token, handle) = Cancel::standalone().unwrap();
        handle.cancel();
        let stale = c.frame_at_or_before(0, &token, &mut DecodeWork::default());
        assert!(matches!(stale, Err(e) if e.phase == phase));
    }
}

#[test]
fn only_verified_beginning_allows_a_future_picture() {
    let mut contradictory = cursor(&[0, 1]);
    contradictory.storage.false_beginning = true;
    assert!(matches!(
        ask(&mut contradictory, 0).0,
        Err(SourceError {
            phase: SourcePhase::Seek,
            kind: SourceFailureKind::Decode,
            ..
        })
    ));
    let mut c = cursor(&[5, 5, 8]);
    c.storage.late = true;
    assert!(matches!(
        ask(&mut c, 0).0,
        Err(SourceError {
            phase: SourcePhase::Seek,
            kind: SourceFailureKind::Decode,
            ..
        })
    ));
    assert!(matches!(
        ask(&mut cursor(&[]), 0).0,
        Err(SourceError {
            kind: SourceFailureKind::Decode,
            ..
        })
    ));
    let mut c = cursor(&[5, 5, 8]);
    let opening = frame(&mut c, 0, 0);
    assert_eq!(frame(&mut c, 4, 0).0, opening.0);
    assert_ne!(frame(&mut c, 5, 1).0, opening.0);
    let mut c = cursor(&[5, 8]);
    let opening = frame(&mut c, 2, 0);
    c.storage.log.clear();
    assert_eq!(frame(&mut c, 5, 0).0, opening.0);
    assert_eq!(frame(&mut c, 0, 0).0, opening.0);
    assert!(c.storage.log.is_empty());
}

#[test]
fn a_regression_is_a_receive_failure() {
    let mut c = cursor(&[0, 3, 1, 4]);
    assert!(matches!(
        ask(&mut c, 3).0,
        Err(SourceError {
            phase: SourcePhase::Receive,
            kind: SourceFailureKind::Decode,
            ..
        })
    ));
    assert!(!c.storage.log.iter().any(|s| matches!(s, Pack(_))));
}

#[test]
fn intact_interruptions_resume_at_the_unfinished_operation() {
    for (at, fault, resume, decoded) in [
        (Seek(4), Fault::CancelAfter, Read(1), 1),
        (Read(2), Fault::Interrupt(false), Read(2), 2),
        (Read(2), Fault::CancelAfter, Read(3), 3),
        (Read(5), Fault::CancelAfter, Pack(4), 5),
        (Pack(4), Fault::Interrupt(false), Pack(4), 5),
        (Pack(4), Fault::CancelAfter, Pack(4), 5),
    ] {
        let mut c = scripted(
            Script::new(&[0, 1, 2, 3, 4]),
            SeekPolicy::new(0, 0, 0, 0).unwrap(),
        );
        c.storage.fault = Some((at, fault));
        let (result, w) = ask(&mut c, 4);
        assert!(matches!(result, Ok(Decode::Cancelled)), "{at:?}");
        assert_eq!(
            w,
            DecodeWork {
                seek_attempts: 1,
                seek_vetoes: 0,
                frames_decoded: decoded
            }
        );
        assert_eq!(c.storage.log.last(), Some(&at));
        c.storage.log.clear();
        let again = frame(&mut c, 4, 4);
        assert_eq!(w.frames_decoded + again.2.frames_decoded, 5);
        if matches!((at, fault), (Pack(_), Fault::CancelAfter)) {
            assert!(c.storage.log.is_empty());
        } else {
            assert_eq!(c.storage.log.first(), Some(&resume));
        }
    }
}

#[test]
fn interrupted_beginning_retains_its_proof() {
    let mut c = cursor(&[8, 10]);
    c.storage.fault = Some((Seek(2), Fault::CancelAfter));
    assert!(matches!(ask(&mut c, 2).0, Ok(Decode::Cancelled)));
    assert_eq!(frame(&mut c, 1, 0).2.seek_attempts, 0);
}

#[test]
fn lost_position_requires_a_new_seek_and_a_live_interruption_fails() {
    for at in [Seek(1), Read(2), Pack(1)] {
        let mut c = cursor(&[0, 1, 2]);
        c.storage.fault = Some((at, Fault::Interrupt(true)));
        assert!(matches!(ask(&mut c, 1).0, Ok(Decode::Cancelled)));
        c.storage.log.clear();
        assert_eq!(frame(&mut c, 1, 1).2.seek_attempts, 1);
        assert_eq!(c.storage.log.first(), Some(&Seek(1)));
    }
    let mut c = cursor(&[0, 1]);
    c.storage.fault = Some((Read(1), Fault::LiveInterrupt));
    assert!(ask(&mut c, 0).0.is_err());
}

#[test]
fn only_a_costly_forward_gap_queries_the_index_and_a_veto_walks() {
    let mut c = scripted(
        Script::new(&[0, 10, 20, 30, 40, 50, 60, 70, 80, 90]),
        SeekPolicy::new(10, 0, 100, 3).unwrap(),
    );
    for (t, i) in [(0, 0), (3, 0), (10, 1), (30, 3), (9, 0)] {
        frame(&mut c, t, i);
    }
    assert!(!c.storage.log.iter().any(|e| matches!(e, Index(..))));
    c.storage.log.clear();
    c.storage.veto = true;
    let work = frame(&mut c, 35, 3).2;
    assert_eq!(
        work,
        DecodeWork {
            seek_attempts: 0,
            seek_vetoes: 1,
            frames_decoded: 3
        }
    );
    assert_eq!(
        c.storage.log,
        [Index(10, 35), Read(2), Read(3), Read(4), Pack(3)]
    );
    c.storage.log.clear();
    c.storage.veto = false;
    let work = frame(&mut c, 80, 8).2;
    assert_eq!((work.seek_attempts, work.seek_vetoes), (1, 0));
    assert_eq!(&c.storage.log[..2], [Index(40, 80), Seek(80)]);
}

#[test]
fn key_intervals_adjust_the_threshold_only_within_a_walk() {
    let mut script = Script::new(&[0, 10, 20, 100, 110, 120, 200]);
    script.keys = vec![0, 3];
    let mut c = scripted(script, SeekPolicy::new(20, 0, 100, 0).unwrap());
    frame(&mut c, 0, 0);
    c.storage.anchor = 3;
    frame(&mut c, 100, 3);
    frame(&mut c, 145, 5);
    assert!(
        c.storage.log.contains(&Index(110, 145)),
        "seek distance is not a GOP"
    );
    assert!(SeekPolicy::new(10, 20, 10, 3).is_none());
    for (weight, min, max, threshold) in [
        (3, 0, 100, 35),
        (1, 0, 100, 30),
        (0, 25, 100, 25),
        (3, 0, 30, 30),
    ] {
        for delta in [0, 1] {
            let mut s = Script::new(&[0, 10, 20, 30, 100]);
            s.keys = vec![0, 2];
            let mut c = scripted(s, SeekPolicy::new(40, min, max, weight).unwrap());
            frame(&mut c, 10, 1);
            let t = 20 + threshold + delta;
            frame(&mut c, t, 3);
            assert_eq!(c.storage.log.contains(&Index(20, t)), delta == 1);
        }
    }
}

#[test]
fn every_poll_can_cancel_without_redecoding_completed_steps() {
    let times = [0, 1, 2, 3, 4, 5];
    let fresh = frame(&mut cursor(&times), 4, 4).2;
    let mut interrupted_walk = false;
    for k in 1.. {
        let mut c = cursor(&times);
        let (token, handle) = Cancel::standalone().unwrap();
        handle.cancel_at_poll(k);
        let mut w = DecodeWork::default();
        let result = c.frame_at_or_before(4, &token, &mut w).unwrap();
        if !handle.was_cancelled_by_poll() {
            assert!(matches!(result, Decode::Frame(_)));
            break;
        }
        assert!(matches!(result, Decode::Cancelled));
        interrupted_walk |= w.frames_decoded > 1 && w.frames_decoded < fresh.frames_decoded;
        let resumed = frame(&mut c, 4, 4).2;
        assert_eq!(
            w.frames_decoded + resumed.frames_decoded,
            fresh.frames_decoded
        );
        assert_eq!(w.seek_attempts + resumed.seek_attempts, fresh.seek_attempts);
    }
    assert!(interrupted_walk);
}

#[test]
fn a_veto_is_charged_even_when_the_advance_fails_or_stops() {
    for fault in [Fault::Fail, Fault::Interrupt(false)] {
        let mut c = scripted(
            Script::new(&[0, 1, 2, 3, 4]),
            SeekPolicy::new(0, 0, 0, 0).unwrap(),
        );
        frame(&mut c, 0, 0);
        c.storage.veto = true;
        c.storage.fault = Some((Read(3), fault));
        let (result, w) = ask(&mut c, 3);
        assert_eq!(
            w,
            DecodeWork {
                seek_attempts: 0,
                seek_vetoes: 1,
                frames_decoded: 1
            }
        );
        match fault {
            Fault::Fail => {
                assert!(result.is_err());
                assert!(ask(&mut c, 0).0.is_err());
            }
            _ => {
                assert!(matches!(result, Ok(Decode::Cancelled)));
                let again = frame(&mut c, 3, 3);
                assert_eq!(
                    again.2,
                    DecodeWork {
                        frames_decoded: 2,
                        ..Default::default()
                    }
                );
            }
        }
    }
}

#[test]
fn resumed_beginning_prices_the_jump_from_the_first_picture() {
    for stop_after_first in [false, true] {
        for (t, expected, veto, seeks) in [(18, 2, false, 0), (100, 3, false, 1), (100, 3, true, 0)]
        {
            let mut c = scripted(
                Script::new(&[8, 12, 16, 100, 110]),
                SeekPolicy::new(10, 0, 100, 3).unwrap(),
            );
            c.storage.fault = Some((Seek(0), Fault::CancelAfter));
            assert!(matches!(ask(&mut c, 0).0, Ok(Decode::Cancelled)));
            assert_eq!(c.storage.log, [Seek(0)]);
            if stop_after_first {
                c.storage.fault = Some((Read(0), Fault::CancelAfter));
                assert!(matches!(ask(&mut c, 1).0, Ok(Decode::Cancelled)));
                assert_eq!(c.storage.log, [Seek(0), Read(0)]);
            }
            c.storage.anchor = 3;
            c.storage.veto = veto;
            c.storage.log.clear();
            let w = frame(&mut c, t, expected).2;
            assert_eq!(w.seek_attempts, seeks);
            assert_eq!(w.seek_vetoes, u64::from(veto));
            assert_eq!(c.storage.log.contains(&Index(8, t)), t == 100);
            if seeks > 0 {
                assert!(!c.storage.log.contains(&Read(1)));
            }
        }
    }
}

#[test]
fn interrupted_promotion_cannot_reuse_pixels_or_opening_proof() {
    let mut c = cursor(&[5, 10, 15]);
    let opening = frame(&mut c, 0, 0);
    c.storage.fault = Some((Pack(1), Fault::Interrupt(false)));
    assert!(matches!(ask(&mut c, 10).0, Ok(Decode::Cancelled)));
    let promoted = frame(&mut c, 10, 1);
    assert_ne!(opening.0, promoted.0);
    assert!(!Arc::ptr_eq(&opening.1, &promoted.1));
    assert_eq!(frame(&mut c, 0, 0).2.seek_attempts, 1);
}

#[test]
fn uncached_opening_and_clean_end_already_bound_the_answer() {
    for (t, next) in [(1, 0), (5, i64::MAX)] {
        let mut c = cursor(&[5]);
        c.storage.fault = Some((Pack(0), Fault::Interrupt(false)));
        assert!(matches!(ask(&mut c, t).0, Ok(Decode::Cancelled)));
        c.storage.log.clear();
        assert_eq!(frame(&mut c, next, 0).2, DecodeWork::default());
        assert_eq!(c.storage.log, [Pack(0)]);
    }
}

#[test]
fn cancellation_precedes_cached_answers_and_destructive_seeks() {
    let mut c = scripted(
        Script::new(&[0, 10, 20, 30]),
        SeekPolicy::new(0, 0, 0, 0).unwrap(),
    );
    let held = frame(&mut c, 0, 0);
    let (cancel, handle) = Cancel::standalone().unwrap();
    handle.cancel();
    assert!(matches!(
        c.frame_at_or_before(0, &cancel, &mut DecodeWork::default()),
        Ok(Decode::Cancelled)
    ));
    c.storage.log.clear();
    c.storage.fault = Some((Index(10, 30), Fault::CancelAfter));
    assert!(matches!(ask(&mut c, 30).0, Ok(Decode::Cancelled)));
    assert_eq!(c.storage.log, [Index(10, 30)]);
    assert_eq!(frame(&mut c, 0, 0).0, held.0);
}

#[test]
fn extending_an_interrupted_walk_remembers_the_new_target() {
    let mut c = scripted(
        Script::new(&[0, 5, 10, 15]),
        SeekPolicy::new(0, 0, 0, 0).unwrap(),
    );
    c.storage.fault = Some((Read(1), Fault::Interrupt(false)));
    assert!(matches!(ask(&mut c, 0).0, Ok(Decode::Cancelled)));
    c.storage.veto = true;
    c.storage.fault = Some((Read(1), Fault::Interrupt(false)));
    let (answer, w) = ask(&mut c, 10);
    assert!(matches!(answer, Ok(Decode::Cancelled)));
    assert_eq!(w.seek_vetoes, 1);
    c.storage.log.clear();
    frame(&mut c, 10, 2);
    assert_eq!(c.storage.log.first(), Some(&Read(1)));
}

#[test]
fn opening_key_counts_and_equal_keys_do_not_shorten_the_estimate() {
    for (times, keys, start, gap, seek) in [
        (vec![5, 15, 30, 60], vec![0, 1], 0, 11, true),
        (vec![0, 0, 10, 60], vec![0, 1], 0, 19, false),
    ] {
        let mut script = Script::new(&times);
        script.keys = keys;
        let mut c = scripted(script, SeekPolicy::new(20, 0, 100, 0).unwrap());
        let at = usize::from(times[0] == 0);
        frame(&mut c, start, at);
        let frontier = times[at + 1];
        let work = frame(&mut c, frontier + gap, at + 1).2;
        assert_eq!(work.seek_attempts > 0, seek);
    }
}

#[test]
fn default_decisions_use_seed_weight_floor_and_ceiling() {
    for (keys, spacing, threshold) in [
        (0, 1, 1_000_000),
        (2, 2_000_000, 1_250_000),
        (8, 10_000, 250_000),
        (2, 10_000_000, 3_000_000),
    ] {
        for extra in [0, 1] {
            let mut times: Vec<_> = (0..keys.max(2)).map(|i| i * spacing).collect();
            let frontier = *times.last().unwrap();
            times.push(frontier + threshold + 2);
            let mut s = Script::new(&times);
            s.keys = (0..keys as usize).collect();
            let mut c = scripted(s, SeekPolicy::default());
            frame(&mut c, frontier - spacing, times.len() - 3);
            let t = frontier + threshold + extra;
            let w = frame(&mut c, t, times.len() - 2).2;
            assert_eq!(
                w.seek_attempts, extra as u64,
                "keys={keys} spacing={spacing}"
            );
        }
    }
}
