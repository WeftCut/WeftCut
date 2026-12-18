//! Where a seek goes next when it must land at or before a target: the one rule
//! the software preview, the hardware preview and the export follow. Each lane
//! seeks and probes its own stream; this module only picks the next seek time.

/// Retries that step back from the target before the walk starts from the
/// file's beginning. The margins double from [`SEEK_RETRY_MARGIN_US`], so the
/// last one seeks 32 s before the target.
const MAX_SEEK_RETRIES: u32 = 6;

/// The first step back from the target after a late landing; doubles each
/// retry. About 1 s clears a typical GOP-sized overshoot in one retry.
const SEEK_RETRY_MARGIN_US: i64 = 1_000_000;

/// Where a seek goes to start from the file's first packet. It must lie a
/// margin before the start, not at it: the start is the first frame's PTS,
/// while the MPEG-PS/TS demuxers compare DTS, and with reordered frames a later
/// packet's DTS can equal that PTS, so a seek to 0 lands inside the first GOP.
const BEFORE_START_US: i64 = -SEEK_RETRY_MARGIN_US;

/// The seeks one target needs, one landing at a time.
///
/// `AVSEEK_FLAG_BACKWARD` lands at or before the target on indexed containers
/// (MOV/MP4) with no retry. Elsewhere it can land late:
/// - MPEG-PS/TS estimate a byte offset, so a seek can land after the target or
///   at EOF although the target lies inside the stream;
/// - an open-GOP keyframe (an HEVC CRA) decoded from a seek drops the leading
///   frames shown before it, so a target just before it lands on it.
///
/// A late landing, or one at EOF, seeks again earlier. A target past the last
/// frame lands at EOF every time until the margins reach the stream, and its
/// walk then passes every frame to the last one, which every lane sends for it.
#[derive(Debug)]
pub(crate) struct SeekRetry {
    target_us: i64,
    seek_us: i64,
    attempt: u32,
}

impl SeekRetry {
    pub(crate) fn new(target_us: i64) -> Self {
        Self {
            target_us,
            seek_us: target_us,
            attempt: 0,
        }
    }

    /// The time the next seek goes to.
    pub(crate) fn seek_us(&self) -> i64 {
        self.seek_us
    }

    /// Judge the landing of a seek to [`SeekRetry::seek_us`]: the PTS of the
    /// first frame decoded there, or `None` at EOF. True when the stream must
    /// seek again, to the updated [`SeekRetry::seek_us`]; false when the
    /// landing stands.
    pub(crate) fn retry(&mut self, landing_pts_us: Option<i64>) -> bool {
        let late = landing_pts_us.is_none_or(|pts| pts > self.target_us);
        // A seek a margin before the start reads the stream from its first
        // packet: no earlier landing exists.
        if !late || self.seek_us <= BEFORE_START_US {
            return false;
        }
        if self.attempt >= MAX_SEEK_RETRIES {
            // A frame after the target is still a frame near it. EOF this far
            // back leaves only the start.
            if landing_pts_us.is_some() {
                return false;
            }
            self.seek_us = BEFORE_START_US;
            return true;
        }
        let back = self
            .target_us
            .saturating_sub(SEEK_RETRY_MARGIN_US << self.attempt);
        self.attempt += 1;
        self.seek_us = if back <= 0 { BEFORE_START_US } else { back };
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The seek times a target goes through when every landing is `landing`.
    fn seeks(target_us: i64, landing: impl Fn(i64) -> Option<i64>) -> Vec<i64> {
        let mut r = SeekRetry::new(target_us);
        let mut out = vec![r.seek_us()];
        while r.retry(landing(r.seek_us())) {
            out.push(r.seek_us());
            assert!(out.len() < 20, "the retries never stop: {out:?}");
        }
        out
    }

    #[test]
    fn a_landing_at_or_before_the_target_stands() {
        assert_eq!(seeks(5_000_000, |_| Some(4_000_000)), [5_000_000]);
        assert_eq!(seeks(5_000_000, |_| Some(5_000_000)), [5_000_000]);
    }

    #[test]
    fn a_late_landing_steps_back_by_doubling_margins() {
        // Every seek lands late until it goes 3 s back.
        let landing = |s: i64| {
            Some(if s <= 37_000_000 {
                30_000_000
            } else {
                41_000_000
            })
        };
        assert_eq!(
            seeks(40_000_000, landing),
            [40_000_000, 39_000_000, 38_000_000, 36_000_000]
        );
    }

    #[test]
    fn a_seek_that_would_reach_the_start_goes_before_it() {
        // A target at the start whose seek lands in the first GOP: the next
        // seek goes before the start, and that landing stands even when it is
        // still later than the target (the stream's first frame).
        assert_eq!(seeks(0, |_| Some(480_000)), [0, BEFORE_START_US]);
        assert_eq!(
            seeks(1_500_000, |_| Some(1_600_000)),
            [1_500_000, 500_000, BEFORE_START_US]
        );
    }

    #[test]
    fn a_target_just_before_the_start_still_seeks_a_margin_before_it() {
        assert_eq!(
            seeks(-40_000, |_| Some(480_000)),
            [-40_000, BEFORE_START_US]
        );
        assert_eq!(seeks(-5_000_000, |_| Some(0)), [-5_000_000]);
    }

    #[test]
    fn a_landing_at_eof_steps_back_like_a_late_one() {
        // The stream ends at 2 s: the seeks from 1.9 s land at EOF until one
        // goes back far enough.
        let landing = |s: i64| (s < 1_000_000).then_some(s.max(0));
        assert_eq!(seeks(1_900_000, landing), [1_900_000, 900_000]);
    }

    #[test]
    fn eof_past_every_margin_starts_from_the_beginning() {
        let landing = |s: i64| (s < 0).then_some(0);
        let tried = seeks(600_000_000, landing);
        assert_eq!(tried.len(), 2 + MAX_SEEK_RETRIES as usize);
        assert_eq!(tried[MAX_SEEK_RETRIES as usize], 600_000_000 - 32_000_000);
        assert_eq!(*tried.last().unwrap(), BEFORE_START_US);
    }

    #[test]
    fn a_late_frame_past_every_margin_stands() {
        // Never start a long file over for a frame that is merely late.
        let tried = seeks(600_000_000, |_| Some(700_000_000));
        assert_eq!(tried.len(), 1 + MAX_SEEK_RETRIES as usize);
        assert!(tried.iter().all(|&s| s > 0));
    }
}
