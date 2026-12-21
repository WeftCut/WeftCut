//! Monotonic time shared by a transport and its producer.

use super::MonoUs;
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Instant,
};

/// Clones read from the same monotonic origin.
#[derive(Clone)]
pub struct Clock(Source);

#[derive(Clone)]
enum Source {
    Elapsed(Instant),
    Manual(Arc<AtomicU64>),
}

/// The advance-only endpoint of a virtual clock.
pub struct ManualTime(Arc<AtomicU64>);

/// The proposed virtual time precedes the current reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Regression;

impl ManualTime {
    /// Advances all readers to an absolute timestamp, leaving them unchanged on regression.
    pub fn advance_to(&self, now_us: MonoUs) -> Result<(), Regression> {
        if self.0.fetch_max(now_us, Ordering::Relaxed) > now_us {
            Err(Regression)
        } else {
            Ok(())
        }
    }
}

impl Default for Clock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock {
    /// Starts a fresh production clock at this instant.
    pub fn new() -> Self {
        Self(Source::Elapsed(Instant::now()))
    }

    /// Creates a clock fixed at zero until its controller advances it.
    pub fn manual() -> (Self, ManualTime) {
        let time = Arc::new(AtomicU64::new(0));
        (Self(Source::Manual(time.clone())), ManualTime(time))
    }

    /// Microseconds from this clock's origin, saturating at the time domain limit.
    pub fn now_us(&self) -> MonoUs {
        match &self.0 {
            Source::Elapsed(origin) => {
                u64::try_from(origin.elapsed().as_micros()).unwrap_or(u64::MAX)
            }
            Source::Manual(time) => time.load(Ordering::Relaxed),
        }
    }
}

impl std::fmt::Display for Regression {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("virtual time cannot decrease")
    }
}
impl std::error::Error for Regression {}
