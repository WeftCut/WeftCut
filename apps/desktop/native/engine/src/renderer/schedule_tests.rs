use super::*;

#[test]
fn schedule_sorts_half_open_intervals_and_skips_unreachable_cuts() {
    let grid = playback::Grid::new(10, 1, 500_000).unwrap();
    let mut schedule = SlotSchedule::default();
    for (index, interval) in [
        (0, 200_001..400_000),
        (1, 0..100_000),
        (2, 100_001..200_000),
    ] {
        schedule.push(index, interval, grid).unwrap();
    }
    schedule.sort();
    assert_eq!(schedule.next_incoming(-1), Some((1, 0)));
    assert_eq!(schedule.next_incoming(0), Some((0, 300_000)));
    assert_eq!(schedule.next_incoming(300_000), None);
}
