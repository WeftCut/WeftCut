use super::*;
use crate::{observations, Clock, Grid, Observation, Rejected, Timing};

#[test]
fn counter_overflow_is_sticky_and_saturates() {
    let mut c = Counters {
        dispatched: u64::MAX,
        ..Counters::default()
    };
    add(&mut c.dispatched, 1, &mut c.overflow);
    assert_eq!(c.dispatched, u64::MAX);
    add(&mut c.completed, 1, &mut c.overflow);
    assert!(c.overflow);
}

#[test]
fn request_exhaustion_retires_without_reusing_an_identity() {
    let g = Grid::new(1, 1, 1).unwrap();
    let t = Timing::new(0, 1).unwrap();
    let (mut w, i) = observations(g, t, Clock::manual().0);
    let mut s = Session::<()>::new(i);
    let o = Observation {
        epoch: 1,
        sequence: 1,
        observed_us: 0,
        audible_us: 0,
        playing: false,
    };
    w.observe(o).unwrap();
    s.counters.dispatched = u64::MAX;
    for available in [true, false] {
        assert!(matches!(
            s.poll(available),
            Action::Ended(EndReason::IdentityExhausted)
        ));
    }
    assert_eq!(w.observe(o), Err(Rejected::Closed));
    assert!(s.end().identity_exhausted);
}

#[test]
fn request_expiry_tracks_corrections_and_never_bounds_pause() {
    let (clock, time) = Clock::manual();
    let timing = Timing::new(0, 10).unwrap();
    let (mut w, input) = observations(Grid::new(1, 1, 100).unwrap(), timing, clock);
    let mut session = Session::<()>::new(input);
    let mut o = Observation {
        epoch: 1,
        sequence: 1,
        observed_us: 0,
        audible_us: 0,
        playing: false,
    };
    w.observe(o).unwrap();
    let Action::Render(paused) = session.poll(true) else {
        panic!()
    };
    assert_eq!(paused.expiry_us(), None);
    o.playing = true;
    o.epoch += 1;
    w.observe(o).unwrap();
    let Action::Render(playing) = session.poll(true) else {
        panic!()
    };
    assert_eq!(paused.expiry_us(), None);
    assert_eq!(playing.expiry_us(), Some(timing.observation_expiry_us()));
    time.advance_to(1).unwrap();
    o.observed_us = 1;
    o.sequence += 1;
    w.observe(o).unwrap();
    let end = o.observed_us + timing.observation_expiry_us();
    assert_eq!(playing.expiry_us(), Some(end));
    time.advance_to(end - 1).unwrap();
    assert!(!playing.interrupted());
    time.advance_to(end).unwrap();
    assert!(playing.interrupted());
}
