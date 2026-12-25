//! Canonical composition frames and their selection boundaries.

use super::{ConfigError, PositionUs};
use weftcut_eval::{frame_index_round, frame_round_start_us, time_us_at_frame, US_PER_SEC};

/// A nonempty half-open composition on a strictly increasing microsecond grid.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Grid {
    num: u32,
    den: u32,
    duration_us: i64,
    last: Frame,
}

/// A composition frame and its canonical timestamp.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Frame {
    /// Zero-based index within the composition.
    pub index: u64,
    /// Half-up rounded composition time in microseconds.
    pub position_us: PositionUs,
}

impl Grid {
    /// Accepts positive rates up to one frame per microsecond and a positive exclusive end.
    pub fn new(num: u32, den: u32, duration_us: i64) -> Result<Self, ConfigError> {
        let index = Self::index_before(num, den, duration_us.max(0) as u128)?;
        let last = Frame {
            index,
            position_us: time_us_at_frame(index as i64, num, den),
        };
        Ok(Self {
            num,
            den,
            duration_us,
            last,
        })
    }

    /// Last canonical timestamp index strictly before a positive microsecond end.
    pub fn index_before(num: u32, den: u32, end_us: u128) -> Result<u64, ConfigError> {
        let unit = US_PER_SEC as u128 * u128::from(den);
        let n = u128::from(num);
        if n == 0 || n > unit {
            return Err(ConfigError::Rate);
        }
        if end_us == 0 {
            return Err(ConfigError::Duration);
        }
        // eval's frame_count probes the first invisible timestamp, which can exceed i64.
        // Solve i*unit + floor(n/2) < end_us*n instead. The unit is at most 52 bits,
        // so an overflowing product already implies an index beyond u64.
        Ok(((end_us.saturating_mul(n) - 1 - n / 2) / unit).min(u128::from(u64::MAX)) as u64)
    }

    /// Tests for a canonical timestamp inside the composition.
    pub fn contains(self, position_us: i64) -> bool {
        self.nearest(position_us).position_us == position_us
    }

    /// Selects the later frame on rational half-frame ties and clamps to visible frames.
    pub fn nearest(self, position_us: i64) -> Frame {
        let index = frame_index_round(position_us.max(0), self.num, self.den);
        self.frame(index.unsigned_abs()).unwrap_or(self.last)
    }

    /// First frame index at or after the timestamp, or one past the last.
    pub fn lower_bound(self, position_us: i64) -> u64 {
        let near = self.nearest(position_us);
        near.index + u64::from(near.position_us < position_us)
    }

    /// Returns the canonical frame, or None outside the composition.
    pub fn frame(self, index: u64) -> Option<Frame> {
        if index > self.last.index {
            return None;
        }
        Some(Frame {
            index,
            position_us: time_us_at_frame(i64::try_from(index).ok()?, self.num, self.den),
        })
    }

    pub(crate) fn boundary(self, index: u64) -> Option<i64> {
        if index > self.last.index {
            return None;
        }
        Some(frame_round_start_us(i64::try_from(index).ok()?, self.num, self.den).max(0))
    }

    /// The last frame strictly before the exclusive end.
    pub fn last(self) -> Frame {
        self.last
    }
    /// Frame-rate numerator and denominator in frames per second.
    pub fn rate(self) -> (u32, u32) {
        (self.num, self.den)
    }
    /// Exclusive end in composition microseconds.
    pub fn duration_us(self) -> i64 {
        self.duration_us
    }
}
