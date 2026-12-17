/// Both timestamps refer to the same instant. Map the sender's monotonic
/// clock into the session's domain before delivery. Advance the epoch on
/// seek or transport restart, including seeks to the same position.
#[derive(Clone, Copy, Debug)]
pub struct Observation {
    pub epoch: u64,
    pub observed_us: i64,
    pub audible_us: i64,
    pub playing: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Update {
    Rejected,
    Discontinuity,
    /// Predicted minus observed audible time at the sample, before correction.
    Correction {
        error_us: i64,
    },
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub enum Direction {
    #[default]
    Forward,
    Reverse,
}

#[derive(Default)]
pub(crate) struct Clock {
    anchor: Option<Observation>,
    limit_us: i64,
    pub direction: Direction,
}

impl Clock {
    pub fn position(&self, now: i64) -> i64 {
        let Some(a) = self.anchor else { return 0 };
        let elapsed = if a.playing {
            now.saturating_sub(a.observed_us).max(0)
        } else {
            0
        };
        match self.direction {
            Direction::Forward => a.audible_us.saturating_add(elapsed).max(self.limit_us),
            Direction::Reverse => (a.audible_us - elapsed).max(0).min(self.limit_us),
        }
    }

    pub fn deadline(&self, boundary_us: i64) -> Option<i64> {
        let a = self.anchor.filter(|a| a.playing)?;
        let delay = match self.direction {
            Direction::Forward => boundary_us - a.audible_us,
            Direction::Reverse => a.audible_us - boundary_us,
        };
        a.observed_us.checked_add(delay)
    }

    pub fn observe(&mut self, a: Observation, now: i64, direction: Direction) -> Update {
        if a.observed_us < 0 || a.observed_us > now || a.audible_us < 0 {
            return Update::Rejected;
        }
        if let Some(prev) = self.anchor {
            if a.epoch < prev.epoch
                || a.observed_us < prev.observed_us
                || (a.epoch == prev.epoch && a.observed_us == prev.observed_us)
            {
                return Update::Rejected;
            }
            if a.epoch == prev.epoch && a.playing == prev.playing && self.direction == direction {
                let error_us = self.position(a.observed_us) - a.audible_us;
                // A latency increase holds the picture until audio catches up.
                // Include time already presented during delivery of this sample.
                self.limit_us = self.position(now);
                self.anchor = Some(a);
                return Update::Correction { error_us };
            }
        }
        self.anchor = Some(a);
        self.direction = direction;
        self.limit_us = if direction == Direction::Reverse {
            i64::MAX
        } else {
            0
        };
        Update::Discontinuity
    }
}
