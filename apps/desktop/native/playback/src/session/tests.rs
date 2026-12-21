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
