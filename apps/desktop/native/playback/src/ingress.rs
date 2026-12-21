//! Scene-scoped observation ordering, cancellation and wake state.

use crate::{add, Clock, Counters, EndReason, Grid, MonoUs, PositionUs, Timing};
use std::{
    sync::{Arc, Mutex, MutexGuard},
    task::Waker,
};

/// One reading of the transport in the loop's clock domain.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Observation {
    /// Positive transport generation. Advance on seeks and mode changes.
    pub epoch: u64,
    /// Positive, strictly increasing within the epoch.
    pub sequence: u64,
    /// Sampling time, never later than the shared clock.
    pub observed_us: MonoUs,
    /// Nonnegative composition position at sampling time.
    pub audible_us: PositionUs,
    /// True for continuous 1× transport, false for a held position.
    pub playing: bool,
}

impl Observation {
    pub(crate) fn expiry(self, timing: Timing) -> Option<u128> {
        self.playing
            .then(|| u128::from(self.observed_us) + u128::from(timing.observation_expiry_us))
    }

    pub(crate) fn expired(self, now: MonoUs, timing: Timing) -> bool {
        self.expiry(timing)
            .is_some_and(|end| u128::from(now) >= end)
    }

    fn validate(self, prev: Option<Anchor>, now: MonoUs, timing: Timing) -> Result<(), Rejected> {
        if self.epoch == 0 || self.sequence == 0 {
            return Err(Rejected::ZeroIdentity);
        }
        if self.audible_us < 0 {
            return Err(Rejected::NegativePosition);
        }
        if self.observed_us > now {
            return Err(Rejected::Future);
        }
        if let Some(anchor) = prev {
            let old = anchor.sample;
            if self.epoch < old.epoch {
                return Err(Rejected::OlderEpoch);
            }
            if self.observed_us < old.observed_us {
                return Err(Rejected::TimeRegression);
            }
            if self.epoch == old.epoch {
                if self.sequence <= old.sequence {
                    return Err(Rejected::Sequence);
                }
                if self.playing != old.playing
                    || (!self.playing && self.audible_us != old.audible_us)
                {
                    return Err(Rejected::EpochRequired);
                }
            }
        }
        if self.expired(now, timing) {
            return Err(Rejected::Stale);
        }
        Ok(())
    }
}

/// Receipt for an accepted observation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Accepted {
    /// Diagnostic serial of this accepted sample within the scene.
    pub sequence: u64,
    /// Serial that opened this continuous prediction interval.
    pub generation: u64,
}

/// Reason the observation could not be published.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rejected {
    /// The scene has retired.
    Closed,
    /// Epoch and sequence must both be positive.
    ZeroIdentity,
    /// Composition time must be nonnegative.
    NegativePosition,
    /// Sampling time exceeds the ingress clock.
    Future,
    /// A newer transport epoch has already been accepted.
    OlderEpoch,
    /// Sampling time regressed, including across a seek.
    TimeRegression,
    /// Sequence repeated or regressed within the epoch.
    Sequence,
    /// A mode change or paused seek needs a fresh epoch.
    EpochRequired,
    /// The playing sample expired before arrival.
    Stale,
    /// The ingress serial space is exhausted. Retire the enclosing loop.
    IdentityExhausted,
}

#[derive(Clone, Copy)]
pub(crate) struct Anchor {
    pub sample: Observation,
    pub generation: u64,
    pub start: MonoUs,
}

#[derive(Default)]
struct Slot {
    latest: Option<Anchor>,
    unread: bool,
    expired: bool,
    ended: Option<EndReason>,
    // Cloning a host Waker can run host code. Only clone the Arc under this lock.
    waker: Option<Arc<Waker>>,
    stats: InputStats,
}

#[derive(Default, Clone, Copy)]
struct InputStats {
    accepted: u64,
    rejected: u64,
    coalesced: u64,
    discontinuities: u64,
    expiries: u64,
    resumptions: u64,
    first: Option<MonoUs>,
    overflow: bool,
}

impl Slot {
    fn check_expiry(&mut self, now: MonoUs, timing: Timing) {
        if !self.expired && self.latest.is_some_and(|a| a.sample.expired(now, timing)) {
            self.expired = true;
            add(&mut self.stats.expiries, 1, &mut self.stats.overflow);
        }
    }

    fn publish(
        &mut self,
        o: Observation,
        now: MonoUs,
        timing: Timing,
    ) -> Result<Accepted, Rejected> {
        if self.ended.is_some() {
            return Err(Rejected::Closed);
        }
        let Some(sequence) = self.stats.accepted.checked_add(1) else {
            self.ended = Some(EndReason::IdentityExhausted);
            return Err(Rejected::IdentityExhausted);
        };
        self.check_expiry(now, timing);
        let mut generation = sequence;
        let mut start = o.observed_us;
        let stats = &mut self.stats;
        if let Some(old) = self.latest {
            if old.sample.epoch != o.epoch {
                add(&mut stats.discontinuities, 1, &mut stats.overflow);
            } else {
                start = old.start;
                if self.expired {
                    add(&mut stats.resumptions, 1, &mut stats.overflow);
                } else {
                    generation = old.generation;
                }
            }
        }
        if self.unread {
            add(&mut stats.coalesced, 1, &mut stats.overflow);
        }
        stats.accepted = sequence;
        stats.first.get_or_insert(o.observed_us);
        self.latest = Some(Anchor {
            sample: o,
            generation,
            start,
        });
        self.expired = false;
        self.unread = true;
        Ok(Accepted {
            sequence,
            generation,
        })
    }
}

struct Shared {
    slot: Mutex<Slot>,
    clock: Clock,
    timing: Timing,
}

/// Cloneable control for this scene. Retirement interrupts jobs without a producer round trip.
#[derive(Clone)]
pub struct Signals(Arc<Shared>);

impl Signals {
    /// Inspect the latest accepted sample, even after retirement, without acknowledging it.
    pub fn latest(&self) -> Option<Observation> {
        self.lock().latest.map(|anchor| anchor.sample)
    }

    fn lock(&self) -> MutexGuard<'_, Slot> {
        self.0
            .slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Permanently close the scene on park, revision, shutdown or failure.
    pub fn retire(&self) {
        self.close(EndReason::Retired);
    }

    pub(crate) fn close(&self, reason: EndReason) -> EndReason {
        let waker = {
            let mut slot = self.lock();
            if let Some(first) = slot.ended {
                return first;
            }
            slot.ended = Some(reason);
            slot.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake_by_ref();
        }
        reason
    }

    pub(crate) fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    pub(crate) fn expiry_us(&self, generation: u64) -> Option<MonoUs> {
        let anchor = self.lock().latest?;
        if anchor.generation != generation {
            return None;
        }
        MonoUs::try_from(anchor.sample.expiry(self.0.timing)?).ok()
    }

    pub(crate) fn interrupted(&self, generation: u64) -> bool {
        let now = self.0.clock.now_us();
        let slot = self.lock();
        slot.ended.is_some()
            || slot.expired
            || slot
                .latest
                .is_none_or(|a| a.generation != generation || a.sample.expired(now, self.0.timing))
    }
}

/// Unique, movable input endpoint for one scene.
pub struct ObservationWriter {
    signals: Signals,
}

impl ObservationWriter {
    /// Replace the latest reading after validation. Rejections only affect diagnostics.
    pub fn observe(&mut self, sample: Observation) -> Result<Accepted, Rejected> {
        let now = self.signals.0.clock.now_us();
        let timing = self.signals.0.timing;
        let prev = {
            let slot = self.signals.lock();
            if slot.ended.is_some() {
                return Err(Rejected::Closed);
            }
            slot.latest
        };
        // Only this endpoint can replace the previous sample. Retirement can race validation.
        if let Err(reason) = sample.validate(prev, now, timing) {
            let mut slot = self.signals.lock();
            if slot.ended.is_some() {
                return Err(Rejected::Closed);
            }
            let stats = &mut slot.stats;
            add(&mut stats.rejected, 1, &mut stats.overflow);
            return Err(reason);
        }
        let (result, waker) = {
            let mut slot = self.signals.lock();
            let result = slot.publish(sample, now, timing);
            let waker = match result {
                Ok(_) => slot.waker.clone(),
                Err(Rejected::IdentityExhausted) => slot.waker.take(),
                Err(_) => None,
            };
            (result, waker)
        };
        if let Some(waker) = waker {
            waker.wake_by_ref();
        }
        result
    }
}

/// Single reader. Dropping it also closes the writer.
pub struct Observations {
    signals: Signals,
    pub(crate) grid: Grid,
}

/// Allocate an empty mailbox for one immutable scene. Both endpoints share the clock.
pub fn observations(grid: Grid, timing: Timing, clock: Clock) -> (ObservationWriter, Observations) {
    let signals = Signals(Arc::new(Shared {
        slot: Mutex::default(),
        clock,
        timing,
    }));
    (
        ObservationWriter {
            signals: signals.clone(),
        },
        Observations { signals, grid },
    )
}

impl Drop for Observations {
    fn drop(&mut self) {
        self.signals.retire();
    }
}

impl Observations {
    /// Obtain a control handle before moving this reader into a session.
    pub fn signals(&self) -> Signals {
        self.signals.clone()
    }

    /// Optionally install the host's waker before constructing the session.
    /// Accepted observations and closure wake after publication, outside the mailbox lock.
    /// The callback runs on the submitting thread. Signal the producer without blocking
    /// or panicking, including during reader drop.
    pub fn register_waker(&mut self, waker: Waker) {
        let waker = Arc::new(waker);
        let previous = {
            let mut slot = self.signals.lock();
            if slot.ended.is_some() {
                return;
            }
            slot.waker.replace(waker)
        };
        drop(previous);
    }

    pub(crate) fn now_us(&self) -> MonoUs {
        self.signals.0.clock.now_us()
    }

    pub(crate) fn ended(&self) -> bool {
        self.signals.lock().ended.is_some()
    }

    pub(crate) fn timing(&self) -> Timing {
        self.signals.0.timing
    }

    pub(crate) fn read(&self, now: MonoUs) -> Result<(Option<Anchor>, bool), EndReason> {
        let mut slot = self.signals.lock();
        if let Some(reason) = slot.ended {
            return Err(reason);
        }
        slot.check_expiry(now, self.timing());
        slot.unread = false;
        Ok((slot.latest, slot.expired))
    }

    pub(crate) fn report(&self, mut c: Counters, applied_epoch: Option<u64>) -> Counters {
        let slot = self.signals.lock();
        let s = slot.stats;
        c.observations_accepted = s.accepted;
        c.observations_rejected = s.rejected;
        c.observations_coalesced = s.coalesced;
        c.discontinuities = s.discontinuities;
        c.prediction_expiries = s.expiries;
        c.prediction_resumptions = s.resumptions;
        c.first_observation_us = s.first;
        c.recovery_start_observed_us = slot.latest.map(|a| a.start);
        if slot.latest.map(|a| a.sample.epoch) != applied_epoch {
            c.recovery_publication_us = None;
        }
        c.overflow |= s.overflow;
        c.identity_exhausted = slot.ended == Some(EndReason::IdentityExhausted);
        c
    }
}

impl std::fmt::Display for Rejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Closed => "scene retired",
            Self::ZeroIdentity => "epoch and sequence must be positive",
            Self::NegativePosition => "negative audible position",
            Self::Future => "sampling time exceeds the shared clock",
            Self::OlderEpoch => "superseded epoch",
            Self::TimeRegression => "sampling time regressed",
            Self::Sequence => "sequence must increase within an epoch",
            Self::EpochRequired => "transport change requires a new epoch",
            Self::Stale => "playing observation expired in transit",
            Self::IdentityExhausted => "ingress serial exhausted",
        })
    }
}
impl std::error::Error for Rejected {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Action, Completion, Publication, PublicationDecision, Session};

    #[test]
    fn terminal_snapshot_preserves_the_last_accepted_sample_without_consuming_it() {
        let (mut writer, input) = observations(
            Grid::new(1, 1, 1).unwrap(),
            Timing::new(0, 1).unwrap(),
            Clock::manual().0,
        );
        let signals = input.signals();
        let mut sample = Observation {
            epoch: 1,
            sequence: 1,
            observed_us: 0,
            audible_us: 0,
            playing: false,
        };
        writer.observe(sample).unwrap();
        assert_eq!(signals.latest(), Some(sample));
        sample.sequence += 1;
        writer.observe(sample).unwrap();
        drop(input);
        assert_eq!(signals.latest(), Some(sample));
        assert_eq!(signals.lock().stats.coalesced, 1);
    }

    #[test]
    fn ingress_exhaustion_ends_every_phase_without_reusing_a_serial() {
        enum Phase {
            Unanchored,
            Idle,
            Rendering,
            Ready,
            Copying,
        }
        use Phase::*;
        for phase in [Unanchored, Idle, Rendering, Ready, Copying] {
            let g = Grid::new(1, 1, 1).unwrap();
            let t = Timing::new(0, 1).unwrap();
            let (mut w, i) = observations(g, t, Clock::manual().0);
            let signals = i.signals();
            let sample = Observation {
                epoch: 1,
                sequence: 1,
                observed_us: 0,
                audible_us: 0,
                playing: false,
            };
            let mut session = Session::new(i);
            let mut request = None;
            if !matches!(phase, Unanchored) {
                w.observe(sample).unwrap();
                let Action::Render(r) = session.poll(true) else {
                    panic!("expected render")
                };
                request = Some(r.clone());
                if matches!(phase, Ready | Copying | Idle) {
                    assert_eq!(session.complete(r, ()), Completion::Ready);
                }
                if matches!(phase, Copying | Idle) {
                    assert!(matches!(session.poll(true), Action::Publish));
                }
                if matches!(phase, Idle) {
                    assert_eq!(
                        session.finish_publication(Publication::Published),
                        PublicationDecision::Committed
                    );
                }
            }
            signals.lock().stats.accepted = u64::MAX;
            assert_eq!(
                w.observe(Observation {
                    sequence: 2,
                    ..sample
                }),
                Err(Rejected::IdentityExhausted)
            );
            assert_eq!(signals.lock().stats.accepted, u64::MAX);
            assert_eq!(w.observe(sample), Err(Rejected::Closed));
            signals.retire();
            for available in [false, true] {
                assert!(matches!(
                    session.poll(available),
                    Action::Ended(EndReason::IdentityExhausted)
                ));
                let frozen = session.counters();
                if let Some(r) = &request {
                    assert!(r.interrupted());
                    assert_eq!(session.complete(r.clone(), ()), Completion::Cancelled);
                }
                assert_eq!(
                    session.finish_publication(Publication::Published),
                    PublicationDecision::Discarded
                );
                assert_eq!(session.counters(), frozen);
                assert!(session.ready().is_none());
            }
            assert!(session.end().identity_exhausted);
        }
    }
}
