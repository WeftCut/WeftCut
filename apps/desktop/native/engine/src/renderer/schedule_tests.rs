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
    crate::tests::render::with_decoded_cut(|video, stage, token, counters, scope, _| {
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

#[test]
fn a_seek_after_import_commits_the_conversion_before_reusing_the_binding() {
    crate::tests::render::with_decoded_cut(|video, stage, token, counters, _, seek| {
        let slot = &mut video.slots[0];
        slot.collect(video.surface.as_mut().unwrap(), counters, &mut Vec::new())
            .unwrap();
        assert!(slot.selected.is_some());
        seek();
        assert!(token.is_cancelled());
        assert!(matches!(
            video.finish_picture(stage, token, counters),
            Ok(Step::Cancelled)
        ));
        video
            .poll(&mut Context {
                work: Work::Idle,
                stage,
                counters,
                decision: None,
                spare: None,
            })
            .unwrap();

        // A repeated content ID skips upload. Read the bound picture in a
        // fresh batch, before another write can overwrite its source planes.
        let State::Bound(binding) = &video.slots[0].state else {
            panic!()
        };
        assert!(binding.imported.is_some());
        let s = video.surface.as_mut().unwrap();
        s.gpu
            .draw(s.gpu.commands(), &stage.snapshot, 0, |_| {
                Some(binding.import.sample())
            })
            .unwrap();
        let p = Picture::new(video.target(), token.request.as_ref().unwrap().frame, &[]);
        assert!(p
            .read_rgba()
            .unwrap()
            .as_chunks::<4>()
            .0
            .iter()
            .all(|px| px[3] == 255));
    });
}
