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

#[test]
fn interruption_after_foreground_import_prevents_successor_dispatch() {
    crate::tests::render::with_decoded_cut(|video, stage, token, counters, scope| {
        let slot = &mut video.slots[0];
        slot.collect(video.surface.as_mut().unwrap(), counters, &mut Vec::new())
            .unwrap();
        assert!(slot.selected.is_some());
        assert!(!token.is_cancelled());
        let next = token.request.as_ref().unwrap().next_frame.unwrap();
        assert!(stage.snapshot.clips()[0]
            .source_us(next.position_us)
            .is_some());

        scope.close(EndReason::Parked);
        assert!(token.is_cancelled());
        assert!(matches!(
            video.finish_picture(stage, token, counters),
            Ok(Step::Cancelled)
        ));
        assert_eq!(counters.ahead_issued, 0);
        assert!(video.slots[0].job.pending.is_none());
    });
}
