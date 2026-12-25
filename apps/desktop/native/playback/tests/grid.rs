use weftcut_eval::{frame_index_round, frame_round_start_us, time_us_at_frame, US_PER_SEC};
use weftcut_playback::*;

#[test]
fn canonical_times_and_fractional_ties_follow_eval() {
    for (num, den) in [
        (24_000, 1_001),
        (30_000, 1_001),
        (24, 1),
        (2, 1),
        (1_000_000, 1),
    ] {
        let g = Grid::new(num, den, US_PER_SEC).unwrap();
        assert_eq!(g.rate(), (num, den));
        for i in 0..=g.last().index {
            let index = i64::try_from(i).unwrap();
            let t = time_us_at_frame(index, num, den);
            let f = Frame {
                index: i,
                position_us: t,
            };
            assert_eq!(g.frame(i), Some(f));
            assert!(g.contains(t));
            assert_eq!(g.nearest(t), f);
            let boundary = frame_round_start_us(index, num, den);
            for p in [boundary - 1, boundary] {
                assert_eq!(
                    g.nearest(p).index,
                    u64::try_from(frame_index_round(p.max(0), num, den)).unwrap()
                );
            }
        }
    }
}

#[test]
fn exclusive_end_has_no_successor() {
    for duration in [1, time_us_at_frame(3, 30_000, 1001), US_PER_SEC] {
        let g = Grid::new(30_000, 1001, duration).unwrap();
        assert_eq!(g.duration_us(), duration);
        assert!(g.last().position_us < duration);
        assert_eq!(g.nearest(i64::MAX), g.last());
        assert_eq!(g.nearest(i64::MIN).index, 0);
        assert!(!g.contains(duration));
        assert!(!g.contains(1));
        assert_eq!(g.frame(g.last().index + 1), None);
        assert_eq!(g.frame(u64::MAX), None);
    }
}

#[test]
fn invalid_policy_is_rejected_and_extreme_grids_stay_representable() {
    for (n, d, t) in [
        (0, 1, 1),
        (1, 0, 1),
        (1, 1, 0),
        (1, 1, i64::MIN),
        (1_000_001, 1, 1),
    ] {
        let reason = if t <= 0 {
            ConfigError::Duration
        } else {
            ConfigError::Rate
        };
        assert_eq!(Grid::new(n, d, t), Err(reason));
    }
    assert_eq!(Timing::new(0, 0), Err(ConfigError::ZeroExpiry));
    for (n, d) in [(1, u32::MAX), (u32::MAX, u32::MAX), (1_000_000, 1)] {
        let g = Grid::new(n, d, i64::MAX).unwrap();
        assert!(g.contains(g.last().position_us));
        assert_eq!(g.nearest(i64::MAX), g.last());
        assert!(g.last().position_us < i64::MAX);
    }
}

#[test]
fn retimed_end_can_exceed_the_timestamp_and_index_ranges() {
    let wide = 1u128 << 64;
    assert_eq!(
        Grid::index_before(1, 1, wide),
        Ok(((wide - 1) / 1_000_000) as u64)
    );
    assert_eq!(Grid::index_before(30, 1, u128::MAX), Ok(u64::MAX));
}
