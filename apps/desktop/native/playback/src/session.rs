//! The producer owns one render target through dispatch, completion and copy.

use crate::{add, ingress::Anchor, Counters, Frame, MonoUs, Observation, Observations, Signals};

/// A single dispatch. Keep the original or a clone for completion or cancellation.
#[derive(Clone)]
pub struct Request {
    signals: Signals,
    generation: u64,
    serial: u64,
    /// Transport epoch that authorized the render.
    pub epoch: u64,
    /// Canonical render target.
    pub frame: Frame,
    /// Visible successor for optional preparation.
    pub next_frame: Option<Frame>,
}

impl Request {
    /// Check from decoder work without waiting for the session to poll.
    /// Combine with the engine's per-job cancellation and loop shutdown predicates.
    pub fn interrupted(&self) -> bool {
        self.signals.interrupted(self.generation)
    }

    /// Current prediction deadline for this request. None while paused, after a
    /// generation change or beyond the clock range. Corrections may move it.
    /// Always check interruption again on wake.
    pub fn expiry_us(&self) -> Option<MonoUs> {
        self.signals.expiry_us(self.generation)
    }

    fn matches(&self, other: &Self) -> bool {
        self.signals.same(&other.signals)
            && self.serial == other.serial
            && self.epoch == other.epoch
            && self.frame == other.frame
            && self.next_frame == other.next_frame
    }
}

/// First reason the scene stopped accepting work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EndReason {
    /// The scene was retired through its control handle or reader.
    Retired,
    /// The host reported an unsuccessful copy or publication.
    PublicationFailed,
    /// A dispatch or ingress serial would have wrapped.
    IdentityExhausted,
}

/// One producer decision. Recheck the host's pending events before parking.
pub enum Action {
    /// Stop polling and collect the final counters. The first cause persists.
    Ended(EndReason),
    /// Start work on the sole render target.
    Render(Request),
    /// Reserve the available output and copy the borrowed picture.
    Publish,
    /// Wait for an event or the indicated monotonic deadline, whichever comes first.
    Wait {
        /// None means that only an event can enable progress.
        until_us: Option<MonoUs>,
    },
}

/// Disposition of a submitted render.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Completion {
    /// Owned by the session until publication or invalidation.
    Ready,
    /// The frame window closed before completion.
    Late,
    /// The prediction was withdrawn during rendering or the session ended.
    Cancelled,
    /// No live request matched. The payload was discarded.
    Obsolete,
}

/// Result of the copy and publication attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Publication {
    /// Commit only if still valid at the supplied timestamp.
    Published,
    /// The frame window closed during copy.
    Expired,
    /// Output withdrawn without committing the index.
    Cancelled,
    /// Terminal copy or publication failure.
    Failed,
}

/// Disposition of the reserved output after the session rechecks the copy.
#[must_use = "advertise the ticket only for a committed copy"]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublicationDecision {
    /// Advertise the ticket for this output.
    Committed,
    /// Return the output without advertising its contents.
    Discarded,
}

/// The frame and payload share the lifetime of the same pending publication.
pub struct Ready<'a, P> {
    /// Epoch of the request that completed.
    pub epoch: &'a u64,
    /// Canonical composition frame.
    pub frame: &'a Frame,
    /// Borrow valid through the sink callback.
    pub picture: &'a P,
}

struct Completed<P> {
    request: Request,
    picture: P,
}

enum Work<P> {
    Idle,
    Rendering(Request),
    Ready(Completed<P>),
    Copying(Completed<P>),
}

#[derive(Default)]
struct Progress {
    attempted: Option<u64>,
    published: Option<u64>,
    recovering: bool,
}

#[derive(Clone, Copy)]
struct Demand {
    current: u64,
    horizon: u64,
    expiry: Option<MonoUs>,
}

/// A single producer's scheduling state. The reader supplies the authoritative policy.
pub struct Session<P> {
    input: Observations,
    anchor: Option<Anchor>,
    work: Work<P>,
    progress: Progress,
    counters: Counters,
}

impl<P> Session<P> {
    /// Consume the reader and use its grid, timing policy and monotonic clock.
    pub fn new(input: Observations) -> Self {
        Self {
            input,
            anchor: None,
            work: Work::Idle,
            progress: Progress::default(),
            counters: Counters::default(),
        }
    }

    /// Extrapolate the last applied observation to the shared clock, capped at expiry.
    /// Returns None before anchoring.
    pub fn predicted_us(&self) -> Option<i128> {
        Some(self.predict(self.anchor?.sample, self.input.now_us()))
    }

    fn predict(&self, sample: Observation, now_us: MonoUs) -> i128 {
        let age = if sample.playing {
            now_us
                .saturating_sub(sample.observed_us)
                .min(self.input.timing().observation_expiry_us)
        } else {
            0
        };
        i128::from(sample.audible_us) + i128::from(age)
    }

    fn withdraw(&mut self) {
        if !matches!(self.work, Work::Idle) {
            self.work = Work::Idle;
            add(&mut self.counters.cancelled, 1, &mut self.counters.overflow);
        }
    }

    fn stop(&mut self, reason: EndReason) -> EndReason {
        let first = self.input.signals().close(reason);
        self.withdraw();
        first
    }

    fn refresh(&mut self, now: MonoUs) -> Result<Option<Demand>, EndReason> {
        let (latest, expired) = self.input.read(now).inspect_err(|_| self.withdraw())?;
        let Some(anchor) = latest else {
            return Ok(None);
        };
        let sample = anchor.sample;
        let old = self.anchor.replace(anchor);
        let new_epoch = old.is_none_or(|prev| prev.sample.epoch != sample.epoch);
        if new_epoch {
            // An epoch can expire before its first poll. Its successor must never inherit
            // a matching frame index from the previous transport.
            self.progress = Progress::default();
            self.counters.recovery_publication_us = None;
        }
        let reset = old.is_none_or(|prev| prev.generation != anchor.generation);
        if reset || expired {
            self.withdraw();
        }
        if expired {
            return Ok(None);
        }

        let p = i64::try_from(self.predict(sample, now)).unwrap_or(i64::MAX);
        let current = self.input.grid.nearest(p).index;
        let timing = self.input.timing();
        let lead = if sample.playing {
            u64::from(timing.lead_frames)
        } else {
            0
        };
        let horizon = current
            .saturating_add(lead)
            .min(self.input.grid.last().index);
        if reset && !new_epoch {
            let keep = self.progress.published.filter(|&i| i == current);
            self.progress = Progress {
                attempted: keep,
                published: keep,
                recovering: false,
            };
        }
        let expiry = sample
            .expiry(timing)
            .map(|end| MonoUs::try_from(end).unwrap_or(MonoUs::MAX));
        Ok(Some(Demand {
            current,
            horizon,
            expiry,
        }))
    }

    fn wait(&self, now: MonoUs, d: Demand, boundary: Option<u64>) -> Action {
        let opens = boundary.and_then(|i| {
            let o = self.anchor?.sample;
            if !o.playing {
                return None;
            }
            let delta = self.input.grid.boundary(i)?.saturating_sub(o.audible_us);
            Some(o.observed_us.saturating_add(u64::try_from(delta).ok()?))
        });
        let until_us = d.expiry.into_iter().chain(opens).filter(|&t| t > now).min();
        Action::Wait { until_us }
    }

    fn recover(&mut self) {
        if !self.progress.recovering {
            self.progress.recovering = true;
            add(
                &mut self.counters.recovery_entries,
                1,
                &mut self.counters.overflow,
            );
        }
    }

    fn commit(&mut self, index: u64, late: bool) {
        let c = &mut self.counters;
        if let Some(prev) = self.progress.attempted.replace(index) {
            add(
                &mut c.skipped_grid_frames,
                index.saturating_sub(prev).saturating_sub(1),
                &mut c.overflow,
            );
        }
        if late {
            self.recover();
        } else {
            self.progress.published = Some(index);
            if self.progress.recovering {
                self.progress.recovering = false;
                add(&mut c.recovery_exits, 1, &mut c.overflow);
            }
        }
    }

    /// Apply ingress, then issue at most one action. Supply availability before reserving output.
    pub fn poll(&mut self, output_available: bool) -> Action {
        let now_us = self.input.now_us();
        let d = match self.refresh(now_us) {
            Ok(Some(d)) => d,
            Ok(None) => return Action::Wait { until_us: None },
            Err(reason) => return Action::Ended(reason),
        };
        match &self.work {
            Work::Rendering(_) => return self.wait(now_us, d, None),
            Work::Ready(done) | Work::Copying(done) => {
                let index = done.request.frame.index;
                if index < d.current {
                    let c = &mut self.counters;
                    if matches!(self.work, Work::Copying(_)) {
                        add(&mut c.late_during_copy, 1, &mut c.overflow);
                    } else {
                        add(&mut c.late_waiting_for_output, 1, &mut c.overflow);
                    }
                    self.work = Work::Idle;
                    self.commit(index, true);
                } else {
                    if output_available && matches!(self.work, Work::Ready(_)) {
                        if let Work::Ready(value) = std::mem::replace(&mut self.work, Work::Idle) {
                            self.work = Work::Copying(value);
                            return Action::Publish;
                        }
                    }
                    return self.wait(now_us, d, index.checked_add(1));
                }
            }
            Work::Idle => {}
        }
        let target = if let Some(last) = self.progress.attempted {
            let next = last.saturating_add(1);
            if next > d.horizon {
                let opens = if next <= self.input.grid.last().index {
                    Some(next.saturating_sub(u64::from(self.input.timing().lead_frames)))
                } else {
                    None
                };
                return self.wait(now_us, d, opens);
            }
            if next < d.current {
                self.recover();
            }
            if self.progress.recovering {
                d.horizon
            } else {
                next
            }
        } else {
            d.current
        };
        let (Some(frame), Some(anchor)) = (self.input.grid.frame(target), self.anchor) else {
            return self.wait(now_us, d, None);
        };
        let Some(serial) = self.counters.dispatched.checked_add(1) else {
            return Action::Ended(self.stop(EndReason::IdentityExhausted));
        };
        let request = Request {
            signals: self.input.signals(),
            generation: anchor.generation,
            serial,
            epoch: anchor.sample.epoch,
            frame,
            next_frame: target.checked_add(1).and_then(|i| self.input.grid.frame(i)),
        };
        self.counters.dispatched = serial;
        self.counters.first_dispatch_us.get_or_insert(now_us);
        self.work = Work::Rendering(request.clone());
        Action::Render(request)
    }

    fn matches(&self, request: &Request) -> bool {
        matches!(&self.work, Work::Rendering(live) if live.matches(request))
    }

    /// Transfer a render result. A stale or foreign submission cannot consume current work.
    pub fn complete(&mut self, request: Request, picture: P) -> Completion {
        let now_us = self.input.now_us();
        if !self.matches(&request) {
            if self.input.ended() {
                self.withdraw();
                return Completion::Cancelled;
            }
            add(
                &mut self.counters.obsolete_completions,
                1,
                &mut self.counters.overflow,
            );
            return Completion::Obsolete;
        }
        let Ok(Some(d)) = self.refresh(now_us) else {
            return Completion::Cancelled;
        };
        if !self.matches(&request) {
            return Completion::Cancelled;
        }
        let c = &mut self.counters;
        add(&mut c.completed, 1, &mut c.overflow);
        c.first_completion_us.get_or_insert(now_us);
        if request.frame.index < d.current {
            add(&mut c.late_at_completion, 1, &mut c.overflow);
            self.work = Work::Idle;
            self.commit(request.frame.index, true);
            Completion::Late
        } else {
            self.work = Work::Ready(Completed { request, picture });
            Completion::Ready
        }
    }

    /// Return a matching render without consuming its index. Poll again for fresh demand.
    pub fn cancelled(&mut self, request: Request) {
        if self.matches(&request) {
            self.withdraw();
        }
    }

    /// Borrow the pending payload. Only Action::Publish authorizes an output copy.
    pub fn ready(&self) -> Option<Ready<'_, P>> {
        match &self.work {
            Work::Ready(value) | Work::Copying(value) => Some(Ready {
                epoch: &value.request.epoch,
                frame: &value.request.frame,
                picture: &value.picture,
            }),
            _ => None,
        }
    }

    /// Finish each copy before polling again. Revalidate the private output immediately
    /// before ticket publication, including any withdrawal while the copy was in flight.
    pub fn finish_publication(&mut self, outcome: Publication) -> PublicationDecision {
        let now_us = self.input.now_us();
        if !matches!(self.work, Work::Copying(_)) {
            return PublicationDecision::Discarded;
        }
        if outcome == Publication::Failed {
            self.stop(EndReason::PublicationFailed);
            return PublicationDecision::Discarded;
        }
        let Ok(Some(d)) = self.refresh(now_us) else {
            return PublicationDecision::Discarded;
        };
        let Work::Copying(value) = &self.work else {
            return PublicationDecision::Discarded;
        };
        let index = value.request.frame.index;
        if outcome == Publication::Cancelled {
            self.withdraw();
            return PublicationDecision::Discarded;
        }
        self.work = Work::Idle;
        let c = &mut self.counters;
        if index < d.current || outcome == Publication::Expired {
            add(&mut c.late_during_copy, 1, &mut c.overflow);
            self.commit(index, true);
            PublicationDecision::Discarded
        } else {
            add(&mut c.published, 1, &mut c.overflow);
            c.first_publication_us.get_or_insert(now_us);
            c.recovery_publication_us.get_or_insert(now_us);
            self.commit(index, false);
            PublicationDecision::Committed
        }
    }

    /// Snapshot scheduling and ingress totals without acknowledging a pending observation.
    pub fn counters(&self) -> Counters {
        self.input
            .report(self.counters, self.anchor.map(|a| a.sample.epoch))
    }

    /// Retire input, withdraw all outstanding work and freeze the final report.
    /// Use on render failure as well as orderly teardown.
    pub fn end(mut self) -> Counters {
        self.stop(EndReason::Retired);
        self.counters()
    }
}

#[cfg(test)]
mod tests;
