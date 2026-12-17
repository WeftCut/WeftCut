/// A forward jump larger than this (beyond the decoded frontier) seeks to a
/// keyframe instead of decode-and-discarding the gap; smaller forward moves
/// decode naturally. Any backward move always seeks.
///
/// Also the SEED for the measured keyframe interval (`key_interval_us`) until two
/// keyframes have been seen.
pub(crate) const SEEK_FORWARD_THRESHOLD_US: i64 = 1_000_000;

/// Floor/ceiling on the measured-keyframe-interval resync threshold
/// (`resync_threshold_us`). The floor keeps a short-GOP source (a 0.5 s-GOP quick
/// proxy) from re-seeking on every few frames of drift — a seek still costs a
/// decoder flush plus the re-approach. The ceiling keeps a pathological
/// keyframe-once-per-minute source from disabling resync entirely.
#[cfg(windows)]
pub(crate) const MIN_RESYNC_US: i64 = 250_000;
#[cfg(windows)]
pub(crate) const MAX_RESYNC_US: i64 = 3_000_000;

/// What a forward gap must exceed before seeking beats decoding through it.
///
/// A seek is not free: it flushes the decoder and must re-decode from the key
/// packet at/before the target, so it costs up to one keyframe interval of decode.
/// Decoding forward costs the gap. So seek when `gap > keyframe interval` —
/// measured, not guessed, because the right answer differs by an order of
/// magnitude between a 0.5 s-GOP proxy and a 3 s-GOP 4K original.
#[cfg(windows)]
pub(crate) fn resync_threshold_us(key_interval_us: i64) -> i64 {
    key_interval_us.clamp(MIN_RESYNC_US, MAX_RESYNC_US)
}

/// Fold an observed keyframe pts into the interval average. EWMA 3:1 toward
/// history — smooths an open-GOP source with irregular key spacing without
/// pinning to a first outlier. A non-advancing or first-ever key is a no-op.
#[cfg(windows)]
pub(crate) fn fold_key_interval(key_interval_us: i64, last_key_pts: i64, pts_us: i64) -> i64 {
    if last_key_pts == i64::MIN || pts_us <= last_key_pts {
        return key_interval_us;
    }
    (key_interval_us * 3 + (pts_us - last_key_pts)) / 4
}
