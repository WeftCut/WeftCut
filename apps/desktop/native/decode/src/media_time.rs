const MICROSECONDS_PER_SECOND: i128 = 1_000_000;

/// Convert integer container ticks to integer microseconds using truncation
/// toward zero. This is the native adapter for Mediabunny/WebCodecs'
/// `microsecondTimestamp` contract; origin and sample PTS must both pass
/// through this function before subtraction.
pub(crate) fn ticks_to_us(ticks: i64, time_base: (i32, i32)) -> i64 {
    let (num, den) = (time_base.0 as i128, time_base.1 as i128);
    debug_assert!(num > 0 && den > 0, "invalid media time base {num}/{den}");
    (ticks as i128 * num * MICROSECONDS_PER_SECOND / den) as i64
}

/// Container PTS ticks → source-normalized microseconds.
pub(crate) fn ticks_to_source_us(ticks: i64, time_base: (i32, i32), origin_us: i64) -> i64 {
    ticks_to_us(ticks, time_base) - origin_us
}

/// Source-normalized microseconds → container ticks for an at-or-before seek.
/// Integer division in Rust truncates toward zero, which is AFTER the target
/// for negative values; use mathematical floor so AVSEEK_FLAG_BACKWARD never
/// starts from a tick later than requested.
pub(crate) fn source_us_to_ticks_floor(
    source_us: i64,
    time_base: (i32, i32),
    origin_us: i64,
) -> i64 {
    let (num, den) = (time_base.0 as i128, time_base.1 as i128);
    debug_assert!(num > 0 && den > 0, "invalid media time base {num}/{den}");
    let numerator = (source_us as i128 + origin_us as i128) * den;
    let denominator = num * MICROSECONDS_PER_SECOND;
    div_floor(numerator, denominator) as i64
}

/// The frame at `pts_us` lasting `dur_us` ends at or before `t_us`, so a walk
/// toward `t_us` has passed it: a GOP prefix decoded only as a reference, or a
/// frame the consumer already holds. The frame covering `t_us` has not ended,
/// even when `t_us` falls inside it rather than on its start. `.max(1)` guards
/// a 0/unknown duration, so the frame at pts ≈ t is never taken for a passed
/// one. Every lane's walk uses this one rule.
pub(crate) fn frame_ends_by(pts_us: i64, dur_us: i64, t_us: i64) -> bool {
    pts_us.saturating_add(dur_us.max(1)) <= t_us
}

/// The presentation time of each frame one stream decodes, in stream ticks.
/// Every lane's stream owns one, stamps each decoded frame through it, and
/// resets it at each seek.
///
/// Some files stamp only some frames: H.264 in MPEG-PS leaves frames, key
/// frames among them, with no PTS and no packet DTS, so no best-effort
/// timestamp either. Decoded frames arrive in presentation order, so such a
/// frame starts where the frame before it ends.
#[derive(Debug, Default)]
pub(crate) struct FrameClock {
    /// Where the last stamped frame ends. `None` before the first stamped
    /// frame since open or a seek (the frame decoded before a seek is not the
    /// one before the next frame), and after a frame of unknown duration.
    next_ticks: Option<i64>,
}

impl FrameClock {
    /// `frame`'s PTS in stream ticks: its own PTS, else its best-effort
    /// timestamp, else the end of the frame stamped before it. `None` when it
    /// has none of the three: no time can be shown for it, so the caller drops
    /// it. A seek's first frames can be such frames; the seek then lands late,
    /// and [`crate::seek_retry::SeekRetry`] steps back to a stamped key frame.
    pub(crate) fn stamp(&mut self, frame: &ffmpeg_next::frame::Video) -> Option<i64> {
        // SAFETY: `frame` owns a valid AVFrame for the borrow.
        let duration = unsafe { (*frame.as_ptr()).duration };
        self.follow(frame.pts().or_else(|| frame.timestamp()), duration)
    }

    /// Forget the frame stamped before, at a seek.
    pub(crate) fn reset(&mut self) {
        self.next_ticks = None;
    }

    fn follow(&mut self, own_ticks: Option<i64>, duration: i64) -> Option<i64> {
        let ticks = own_ticks.or(self.next_ticks)?;
        self.next_ticks = (duration > 0).then(|| ticks.saturating_add(duration));
        Some(ticks)
    }
}

fn div_floor(numerator: i128, denominator: i128) -> i128 {
    debug_assert!(denominator > 0);
    let quotient = numerator / denominator;
    let remainder = numerator % denominator;
    if remainder < 0 {
        quotient - 1
    } else {
        quotient
    }
}

#[cfg(test)]
mod tests {
    use super::{source_us_to_ticks_floor, ticks_to_source_us, ticks_to_us, FrameClock};

    #[test]
    fn a_frame_without_a_time_follows_the_frame_before_it_until_a_seek() {
        let mut clock = FrameClock::default();
        assert_eq!(clock.follow(Some(100), 10), Some(100));
        assert_eq!(clock.follow(None, 10), Some(110));
        assert_eq!(clock.follow(None, 10), Some(120));
        // A frame's own time wins over the one the frame before it implies.
        assert_eq!(clock.follow(Some(200), 10), Some(200));
        clock.reset();
        assert_eq!(clock.follow(None, 10), None);
        assert_eq!(clock.follow(Some(300), 0), Some(300));
        // After a frame of unknown length the next one has no time either.
        assert_eq!(clock.follow(None, 10), None);
    }

    #[test]
    fn matches_webcodecs_shared_golden_vectors() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../fixtures/decode-time-golden.json"))
                .expect("decode time fixture must be valid JSON");

        for vector in fixture["vectors"].as_array().expect("vectors array") {
            let name = vector["name"].as_str().expect("vector name");
            let time_base = (
                vector["timeBaseNum"].as_i64().expect("timeBaseNum") as i32,
                vector["timeBaseDen"].as_i64().expect("timeBaseDen") as i32,
            );
            let origin_us = vector["originUs"].as_i64().expect("originUs");

            for sample in vector["samples"].as_array().expect("samples array") {
                let ticks = sample["ticks"].as_i64().expect("ticks");
                let container_us = sample["containerUs"].as_i64().expect("containerUs");
                let source_us = sample["sourceUs"].as_i64().expect("sourceUs");
                assert_eq!(ticks_to_us(ticks, time_base), container_us, "{name}");
                assert_eq!(
                    ticks_to_source_us(ticks, time_base, origin_us),
                    source_us,
                    "{name}"
                );
            }
        }
    }

    #[test]
    fn seek_conversion_floors_negative_container_time() {
        // source 0 maps to -66,666 µs. At time_base 1/30 this is -1.99998
        // ticks, so an at-or-before seek must choose -2, never trunc to -1.
        assert_eq!(source_us_to_ticks_floor(0, (1, 30), -66_666), -2);
    }
}
