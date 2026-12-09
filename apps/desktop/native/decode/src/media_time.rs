const MICROSECONDS_PER_SECOND: i128 = 1_000_000;

/// Convert integer container ticks to integer microseconds using truncation
/// toward zero.
pub(crate) fn ticks_to_us(ticks: i64, time_base: (i32, i32)) -> i64 {
    let (num, den) = (time_base.0 as i128, time_base.1 as i128);
    debug_assert!(num > 0 && den > 0, "invalid media time base {num}/{den}");
    (ticks as i128 * num * MICROSECONDS_PER_SECOND / den) as i64
}

/// Container PTS ticks → source-normalized microseconds: the distance from
/// `origin_ticks` (the stream's first PTS), converted once. Truncating the
/// origin and the PTS separately and then subtracting can put a frame 1 µs past
/// its own time, where a query at that time still picks the frame before it.
/// `renderer/render/decoder/decodeClock.ts` is the WebCodecs twin; both pass
/// `fixtures/decode-time-golden.json`.
pub(crate) fn ticks_to_source_us(ticks: i64, time_base: (i32, i32), origin_ticks: i64) -> i64 {
    ticks_to_us(ticks.saturating_sub(origin_ticks), time_base)
}

/// Source-normalized microseconds → container ticks for an at-or-before seek.
/// Integer division in Rust truncates toward zero, which is AFTER the target
/// for negative values; use mathematical floor so AVSEEK_FLAG_BACKWARD never
/// starts from a tick later than requested.
///
/// `origin_us` is the stream's first PTS truncated to microseconds, not its
/// exact tick: the truncation can only move the result earlier, so the seek
/// still lands at or before every frame [`ticks_to_source_us`] places at
/// `source_us`. An exact origin would put a seek to source 0 on the start tick
/// itself, which an MPEG-PS/TS stream can resolve to a packet inside the
/// first GOP.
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

/// The composition grid's time of frame `k` at `fps` (`num/den`), the time a
/// lane is asked for that frame: `time_us_at_frame` in `native/eval`, which
/// rounds half up.
#[cfg(test)]
pub(crate) fn grid_us(k: i64, fps: (i64, i64)) -> i64 {
    (k * 1_000_000 * fps.1 + fps.0 / 2).div_euclid(fps.0)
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
    use super::{grid_us, source_us_to_ticks_floor, ticks_to_source_us, ticks_to_us, FrameClock};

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
            let origin_ticks = vector["originTicks"].as_i64().expect("originTicks");
            let origin_us = vector["originUs"].as_i64().expect("originUs");
            assert_eq!(ticks_to_us(origin_ticks, time_base), origin_us, "{name}");

            for sample in vector["samples"].as_array().expect("samples array") {
                let ticks = sample["ticks"].as_i64().expect("ticks");
                let container_us = sample["containerUs"].as_i64().expect("containerUs");
                let source_us = sample["sourceUs"].as_i64().expect("sourceUs");
                assert_eq!(ticks_to_us(ticks, time_base), container_us, "{name}");
                assert_eq!(
                    ticks_to_source_us(ticks, time_base, origin_ticks),
                    source_us,
                    "{name}"
                );
            }
        }
    }

    /// Time `frames` frames `ticks_per_frame` apart from `start_ticks`, then
    /// pick for each grid time what every lane shows there: the last frame whose
    /// source time is at or before it. Grid frame `k` must show source frame `k`.
    fn assert_each_frame_shows_at_its_own_grid_time(
        start_ticks: i64,
        ticks_per_frame: i64,
        time_base: (i32, i32),
        fps: (i64, i64),
    ) {
        let frames = 300;
        let source_us: Vec<i64> = (0..frames)
            .map(|k| ticks_to_source_us(start_ticks + k * ticks_per_frame, time_base, start_ticks))
            .collect();
        for (k, _) in source_us.iter().enumerate() {
            let t_us = grid_us(k as i64, fps);
            let shown = source_us.iter().rposition(|&us| us <= t_us);
            assert_eq!(
                shown,
                Some(k),
                "start {start_ticks} ticks at {}/{}: grid {t_us} µs shows the wrong frame \
                 (source times from frame {}: {:?})",
                time_base.0,
                time_base.1,
                k.saturating_sub(1),
                &source_us[k.saturating_sub(1)..(k + 2).min(source_us.len())],
            );
        }
    }

    /// Frame spacing of a 90 kHz stream at 30, 29.97 and 60 fps, in whole ticks.
    const NINETY_KHZ_RATES: [(i64, (i64, i64)); 3] =
        [(3000, (30, 1)), (3003, (30_000, 1001)), (1500, (60, 1))];

    #[test]
    fn a_90khz_start_late_in_its_microsecond_still_shows_every_frame_once() {
        // A tick is 11.1 µs, so a start of `9n + r` ticks sits r/9 of the way
        // into a microsecond: r = 6..8 is a fraction of 2/3 or more.
        for start_ticks in [126_006, 126_007, 126_008, 48_006, 900_008] {
            for (ticks_per_frame, fps) in NINETY_KHZ_RATES {
                assert_each_frame_shows_at_its_own_grid_time(
                    start_ticks,
                    ticks_per_frame,
                    (1, 90_000),
                    fps,
                );
            }
        }
    }

    #[test]
    fn a_90khz_start_early_in_its_microsecond_shows_every_frame_once() {
        for start_ticks in [0, 48_000, 126_001, 126_002, 126_003, 126_004, 126_005] {
            for (ticks_per_frame, fps) in NINETY_KHZ_RATES {
                assert_each_frame_shows_at_its_own_grid_time(
                    start_ticks,
                    ticks_per_frame,
                    (1, 90_000),
                    fps,
                );
            }
        }
    }

    #[test]
    fn a_millisecond_time_base_shows_every_frame_once() {
        for start_ticks in [0, 1, 1_234] {
            assert_each_frame_shows_at_its_own_grid_time(start_ticks, 40, (1, 1000), (25, 1));
            assert_each_frame_shows_at_its_own_grid_time(start_ticks, 20, (1, 1000), (50, 1));
        }
    }

    #[test]
    fn a_seek_to_a_frames_source_time_lands_at_or_before_that_frame() {
        let time_base = (1, 90_000);
        for start_ticks in [126_000, 126_003, 126_006, 126_008] {
            let origin_us = ticks_to_us(start_ticks, time_base);
            for k in 0..300 {
                let ticks = start_ticks + k * 3000;
                let source_us = ticks_to_source_us(ticks, time_base, start_ticks);
                let seek_ticks = source_us_to_ticks_floor(source_us, time_base, origin_us);
                assert!(
                    seek_ticks <= ticks,
                    "start {start_ticks}: frame at {ticks} ticks seeks to {seek_ticks}"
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
