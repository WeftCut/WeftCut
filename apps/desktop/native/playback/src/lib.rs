//! Headless transport ingress, frame scheduling and publication accounting.
//! The caller owns the producer, renderer, output reservation and notification loop.
//!
//! # Parking a producer thread
//!
//! Pass a clone of the ingress clock for deadline calculations. Register the host's
//! waker before moving the reader into the session. Share the same
//! pending flag with other wake sources. Clear it before draining events and recheck it
//! before parking. An unpark racing the final check leaves a token for the next park.
//!
//! ```no_run
//! use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
//! use std::task::{Wake, Waker};
//! use std::{thread, time::Duration};
//! use weftcut_playback::*;
//!
//! struct Host {
//!     pending: AtomicBool,
//!     producer: thread::Thread,
//! }
//! impl Wake for Host {
//!     fn wake(self: Arc<Self>) {
//!         self.pending.store(true, Ordering::Release);
//!         self.producer.unpark();
//!     }
//! }
//!
//! fn run(mut input: Observations, clock: Clock) -> EndReason {
//!     let host = Arc::new(Host {
//!         pending: AtomicBool::new(false),
//!         producer: thread::current(),
//!     });
//!     input.register_waker(Waker::from(host.clone()));
//!     let mut session = Session::new(input);
//!     loop {
//!         host.pending.swap(false, Ordering::AcqRel);
//!         match session.poll(true) {
//!             Action::Render(request) => {
//!                 session.complete(request, ());
//!             }
//!             Action::Publish => {
//!                 let decision = session.finish_publication(Publication::Published);
//!                 match decision {
//!                     PublicationDecision::Committed => { /* advertise the ticket */ }
//!                     PublicationDecision::Discarded => { /* return the output */ }
//!                 }
//!             }
//!             Action::Wait { until_us } => {
//!                 let delay = until_us.map(|t| Duration::from_micros(t.saturating_sub(clock.now_us())));
//!                 if !host.pending.load(Ordering::Acquire) {
//!                     match delay {
//!                         None => thread::park(),
//!                         Some(d) => thread::park_timeout(d),
//!                     }
//!                 }
//!             }
//!             Action::Ended(reason) => return reason,
//!         }
//!     }
//! }
//! ```

#![forbid(unsafe_code)]
#![deny(missing_docs)]

mod clock;
mod grid;
mod ingress;
mod session;

pub use clock::{Clock, ManualTime, Regression};
pub use grid::{Frame, Grid};
pub use ingress::{
    observations, Accepted, Observation, ObservationWriter, Observations, Rejected, Signals,
};
pub use session::{
    Action, Completion, EndReason, Publication, PublicationDecision, Ready, Request, Session,
};

/// Microseconds relative to one shared monotonic clock origin.
pub type MonoUs = u64;
/// Composition time in microseconds.
pub type PositionUs = i64;

/// A rejected scheduling configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigError {
    /// The rational rate must be positive and its period at least one microsecond.
    Rate,
    /// The exclusive end must admit frame zero.
    Duration,
    /// Playing predictions need a nonempty validity interval.
    ZeroExpiry,
}

/// Host policy shared by the writer and producer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Timing {
    lead_frames: u32,
    observation_expiry_us: u64,
}
impl Timing {
    /// Lead is measured in frame intervals. Expiry must be positive and applies only to playback.
    pub fn new(lead_frames: u32, observation_expiry_us: u64) -> Result<Self, ConfigError> {
        if observation_expiry_us == 0 {
            return Err(ConfigError::ZeroExpiry);
        }
        Ok(Self {
            lead_frames,
            observation_expiry_us,
        })
    }
    /// Maximum speculative distance while playing.
    pub fn lead_frames(self) -> u32 {
        self.lead_frames
    }
    /// Age at which a playing prediction becomes invalid.
    pub fn observation_expiry_us(self) -> u64 {
        self.observation_expiry_us
    }
}

/// Session totals and monotonic event timestamps. Counts saturate on overflow.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Counters {
    /// Valid observations, including replacements.
    pub observations_accepted: u64,
    /// Invalid submissions while input was open.
    pub observations_rejected: u64,
    /// Unread samples replaced by a newer one.
    pub observations_coalesced: u64,
    /// Playing prediction intervals that expired.
    pub prediction_expiries: u64,
    /// Fresh intervals following an outage in the same epoch.
    pub prediction_resumptions: u64,
    /// Changes from one accepted epoch to another.
    pub discontinuities: u64,
    /// Requests issued, including retries.
    pub dispatched: u64,
    /// Matching render results, including late results.
    pub completed: u64,
    /// Uncommitted work withdrawn or explicitly cancelled.
    pub cancelled: u64,
    /// Completions with no matching live request.
    pub obsolete_completions: u64,
    /// Renders finishing after their frame window.
    pub late_at_completion: u64,
    /// Completed frames lost before output reservation.
    pub late_waiting_for_output: u64,
    /// Copies whose frame window closed before publication.
    pub late_during_copy: u64,
    /// Missing indices between committed attempts within an interval.
    pub skipped_grid_frames: u64,
    /// Transitions to horizon recovery.
    pub recovery_entries: u64,
    /// Recoveries ending in a successful publication.
    pub recovery_exits: u64,
    /// Pictures published after final validation.
    pub published: u64,
    /// Sampling time of the first accepted observation.
    pub first_observation_us: Option<MonoUs>,
    /// First request issue time.
    pub first_dispatch_us: Option<MonoUs>,
    /// First matching completion time.
    pub first_completion_us: Option<MonoUs>,
    /// First successful publication time.
    pub first_publication_us: Option<MonoUs>,
    /// Sampling time that began the latest epoch.
    pub recovery_start_observed_us: Option<MonoUs>,
    /// First successful publication in that epoch.
    pub recovery_publication_us: Option<MonoUs>,
    /// At least one counter exceeded its representation.
    pub overflow: bool,
    /// Ingress or request serials ran out. Retire the enclosing loop.
    pub identity_exhausted: bool,
}

fn add(counter: &mut u64, amount: u64, overflow: &mut bool) {
    *counter = counter.checked_add(amount).unwrap_or_else(|| {
        *overflow = true;
        u64::MAX
    });
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Rate => "rate must be positive with at most one frame per microsecond",
            Self::Duration => "duration must include frame zero",
            Self::ZeroExpiry => "playing observation expiry must be positive",
        })
    }
}
impl std::error::Error for ConfigError {}
