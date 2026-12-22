use ffmpeg_next::ffi as ffs;

/// A forward jump larger than this (beyond the decoded frontier) seeks to a
/// keyframe instead of decode-and-discarding the gap; smaller forward moves
/// decode naturally. Any backward move always seeks.
///
/// Also the SEED for the measured keyframe interval (`key_interval_us`) until two
/// keyframes have been seen.
pub const SEEK_FORWARD_THRESHOLD_US: i64 = 1_000_000;

/// Demuxers whose seek goes through the stream's index of key packets. The
/// others fill the index with whatever a seek probed or a read passed
/// (MPEG-TS/PS enter every packet as a key), so it says nothing about where a
/// seek lands.
const INDEXED_DEMUXERS: [&[u8]; 2] = [b"mov,mp4,m4a,3gp,3g2,mj2", b"matroska,webm"];

/// What the index holds for a seek to `target_ticks`: the key entry at or
/// before it and the last entry, in the stream's ticks. `None` for a demuxer
/// outside [`INDEXED_DEMUXERS`] or an index without such entries.
///
/// # Safety
/// `format` is an open format context with a stream at `stream_index`.
pub(crate) unsafe fn index_entries(
    format: *mut ffs::AVFormatContext,
    stream_index: usize,
    target_ticks: i64,
) -> Option<(i64, i64)> {
    let name = std::ffi::CStr::from_ptr((*(*format).iformat).name).to_bytes();
    if !INDEXED_DEMUXERS.contains(&name) {
        return None;
    }
    let stream = *(*format).streams.add(stream_index);
    let entry = ffs::avformat_index_get_entry_from_timestamp(
        stream,
        target_ticks,
        ffs::AVSEEK_FLAG_BACKWARD,
    );
    // SAFETY: both lookups belong to this live stream. Each pointer is
    // borrowed only until the next call on the stream or format context.
    unsafe {
        index_pair(entry, || {
            let count = ffs::avformat_index_get_entries_count(stream);
            ffs::avformat_index_get_entry(stream, count - 1)
        })
    }
}

/// # Safety
/// Each non-null entry must be readable until the next lookup.
unsafe fn index_pair(
    entry: *const ffs::AVIndexEntry,
    last: impl FnOnce() -> *const ffs::AVIndexEntry,
) -> Option<(i64, i64)> {
    // SAFETY: each borrow ends with the timestamp copy, before another lookup.
    unsafe {
        let key = entry.as_ref()?.timestamp;
        Some((key, last().as_ref()?.timestamp))
    }
}

/// Whether the index rules out a key packet after the decoded frontier and at
/// or before the target, so a seek to the target would land at or behind what
/// is already decoded. False when it shows one or cannot say: an index that
/// stops before the target is still being filled.
///
/// This only ever vetoes a seek. An MP4 entry is the key's decode time, which
/// is never after its frame's time, so the veto can overlook a key only within
/// the reorder distance of the frontier, where walking is right anyway. The
/// same entry cannot choose a seek: the key's frame can be after the target,
/// and the seek then steps back a whole margin (`SeekRetry`).
pub fn index_rules_out_key(
    frontier_us: i64,
    target_us: i64,
    key_entry_us: i64,
    index_extent_us: i64,
) -> bool {
    target_us > frontier_us && index_extent_us >= target_us && key_entry_us <= frontier_us
}

/// Floor/ceiling on the measured-keyframe-interval resync threshold
/// (`resync_threshold_us`). The floor keeps a short-GOP source (a 0.5 s-GOP quick
/// proxy) from re-seeking on every few frames of drift — a seek still costs a
/// decoder flush plus the re-approach. The ceiling keeps a pathological
/// keyframe-once-per-minute source from disabling resync entirely.
#[cfg(windows)]
pub const MIN_RESYNC_US: i64 = 250_000;
#[cfg(windows)]
pub const MAX_RESYNC_US: i64 = 3_000_000;

/// What a forward gap must exceed before seeking beats decoding through it.
///
/// A seek is not free: it flushes the decoder and must re-decode from the key
/// packet at/before the target, so it costs up to one keyframe interval of decode.
/// Decoding forward costs the gap. So seek when `gap > keyframe interval` —
/// measured, not guessed, because the right answer differs by an order of
/// magnitude between a 0.5 s-GOP proxy and a 3 s-GOP 4K original.
#[cfg(windows)]
pub fn resync_threshold_us(key_interval_us: i64) -> i64 {
    key_interval_us.clamp(MIN_RESYNC_US, MAX_RESYNC_US)
}

/// Fold an observed keyframe pts into the interval average. EWMA 3:1 toward
/// history — smooths an open-GOP source with irregular key spacing without
/// pinning to a first outlier. A non-advancing or first-ever key is a no-op.
#[cfg(windows)]
pub fn fold_key_interval(key_interval_us: i64, last_key_pts: i64, pts_us: i64) -> i64 {
    if last_key_pts == i64::MIN || pts_us <= last_key_pts {
        return key_interval_us;
    }
    (key_interval_us * 3 + (pts_us - last_key_pts)) / 4
}

#[cfg(test)]
mod tests {
    use super::index_rules_out_key;

    #[test]
    fn the_index_vetoes_a_seek_only_when_no_key_entry_lies_ahead() {
        // The key entry a seek would use is at or behind the frontier.
        assert!(index_rules_out_key(
            4_000_000, 8_000_000, 4_000_000, 9_000_000
        ));
        assert!(index_rules_out_key(4_000_000, 8_000_000, 0, 9_000_000));
        // A key entry lies between the frontier and the target.
        assert!(!index_rules_out_key(
            2_000_000, 8_000_000, 4_000_000, 9_000_000
        ));
        // The index stops before the target.
        assert!(!index_rules_out_key(
            4_000_000, 8_000_000, 4_000_000, 7_000_000
        ));
        // A target behind the frontier is not a forward jump.
        assert!(!index_rules_out_key(4_000_000, 3_000_000, 0, 9_000_000));
    }
}

#[cfg(test)]
#[test]
fn index_timestamp_is_copied_before_next_stream_call() {
    // SAFETY: AVIndexEntry contains only integer fields and bit storage.
    let mut slot: ffs::AVIndexEntry = unsafe { std::mem::zeroed() };
    slot.timestamp = 17;
    let entry = &raw mut slot;
    // SAFETY: the same live entry models storage recycled by the next call.
    let pair = unsafe {
        index_pair(entry, || {
            (*entry).timestamp = 29;
            entry
        })
    };
    assert_eq!(pair, Some((17, 29)));
}
