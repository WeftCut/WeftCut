use super::*;
use std::sync::atomic::AtomicUsize;

fn attempt(path: &str, threads: u32, cancel: &Cancel) -> Result<Stream, Error> {
    Stream::open(
        path,
        DecodeAccel::Software,
        SwOutFormat::Nv12,
        PlaneColor::BT709_LIMITED,
        threads,
        cancel,
    )
}

fn landing(s: &mut Stream, target: i64) -> (i64, u64, u64) {
    s.take_work();
    let Ok(Landing::Frame(frame)) = s.seek_at_or_before(target, &live()) else {
        panic!("no landing")
    };
    let work = s.take_work();
    (frame.pts_us(), work.seek_attempts, work.frames_decoded)
}

fn during(op: Operation, error: AvError) -> Cancel {
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    HOOK.replace(Some(Box::new(move |call, cb| {
        if call != Call::Io(op) {
            return None;
        }
        stop.store(true, Ordering::Release);
        assert!(poll(cb.unwrap()));
        Some(error)
    })));
    Arc::new(move || flag.load(Ordering::Acquire))
}

#[test]
fn recovery_repeats_the_targeted_search() {
    for path in [TINY_HEVC_OPEN_GOP, TS_25, PS_25, PS_H264_25] {
        let target = read_through(path).last().unwrap().0;
        let fresh = landing(&mut open(path), target);
        for phase in [
            None,
            Some(Operation::Decode),
            Some(Operation::Read),
            Some(Operation::Seek),
        ] {
            let mut s = open(path);
            let token = match phase {
                None => cancelled(),
                Some(Operation::Decode) => {
                    let stop = Arc::new(AtomicBool::new(false));
                    AFTER_RECEIVE.replace(Some(stop.clone()));
                    LATE_UNTIL_REOPEN.set(Some(target + 1));
                    let c: Cancel = Arc::new(move || stop.load(Ordering::Acquire));
                    c
                }
                Some(op) => during(op, AvError::Exit),
            };
            interrupted(s.seek_at_or_before(0, &token), true);
            HOOK.replace(None);
            LATE_UNTIL_REOPEN.set(None);
            calls();
            assert_eq!(landing(&mut s, target), fresh, "{path} {phase:?}");
            let log = calls();
            let first = log.iter().find(|c| matches!(c, Call::Io(_)));
            let expected = if matches!(phase, Some(Operation::Read | Operation::Seek)) {
                Operation::Open
            } else {
                Operation::Seek
            };
            assert_eq!(first, Some(&Call::Io(expected)), "{path} {phase:?}");
        }
    }
}

fn sweep(mut run: impl FnMut(&Cancel) -> Result<(), Error>) {
    for k in 1.. {
        let polls = AtomicUsize::new(0);
        let token: Cancel = Arc::new(move || polls.fetch_add(1, Ordering::Relaxed) + 1 >= k);
        match run(&token) {
            Ok(()) => return,
            Err(Error::Interrupted { .. }) => (),
            Err(e) => panic!("healthy file failed at poll {k}: {e:?}"),
        }
    }
}

#[test]
fn cancellation_at_any_open_poll_is_routine() {
    for path in [TINY_H264, TINY_HEVC_OPEN_GOP, TS_25] {
        let first = read_through(path)[0].0;
        sweep(|token| {
            let result = attempt(path, 1, token);
            let mut s = match result {
                Ok(s) => s,
                Err(e) => {
                    assert!(
                        matches!(e, Error::Interrupted { needs_seek: false }),
                        "{path}: {e:?}"
                    );
                    assert_eq!(
                        open(path).next_frame(&live()).unwrap().unwrap().pts_us(),
                        first
                    );
                    return Err(e);
                }
            };
            assert_eq!(s.next_frame(&live())?.unwrap().pts_us(), first);
            Ok(())
        });
    }
}

#[test]
fn cancellation_at_any_seek_or_walk_poll_is_routine() {
    for path in [TINY_H264, TS_25] {
        let times = read_through(path);
        let target = times.last().unwrap().0;
        let fresh = landing(&mut open(path), target);
        for seek in [true, false] {
            sweep(|token| {
                let mut s = open(path);
                let walk = if seek {
                    match s.seek_at_or_before(target, token) {
                        Ok(Landing::Frame(f)) => assert_eq!(f.pts_us(), fresh.0),
                        Ok(Landing::BeforeFirst) => panic!("missing frame"),
                        Err(e @ Error::Interrupted { needs_seek: true }) => {
                            assert_eq!(landing(&mut s, target), fresh);
                            return Err(e);
                        }
                        Err(e @ Error::Failed { .. }) => return Err(e),
                        Err(_) => panic!("unfinished seek left a positioned cursor"),
                    }
                    times.iter().position(|t| t.0 == fresh.0).unwrap() + 1
                } else {
                    0
                };
                let remaining = &times[walk..];
                // Cover the entire walk after seeking and the first few
                // transitions from priming on an untouched input.
                let limit = if seek { remaining.len() } else { 4 };
                for &(pts, _) in remaining.iter().take(limit) {
                    match s.next_frame(token) {
                        Ok(Some(f)) => assert_eq!(f.pts_us(), pts),
                        Ok(None) => panic!("premature EOF"),
                        Err(e @ Error::Interrupted { needs_seek: false }) => {
                            assert_eq!(s.next_frame(&live()).unwrap().unwrap().pts_us(), pts);
                            return Err(e);
                        }
                        Err(e @ Error::Interrupted { needs_seek: true }) => {
                            assert_eq!(landing(&mut s, target), fresh);
                            return Err(e);
                        }
                        Err(e) => return Err(e),
                    }
                }
                Ok(())
            });
        }
    }
}

#[test]
fn software_threads_are_per_open_and_preserve_pixels() {
    use ffmpeg_next::threading::Type;
    for (path, kind) in [(TINY_PRORES, Type::Slice), (TINY_H264, Type::Frame)] {
        let mut single = attempt(path, 1, &live()).unwrap();
        let mut multi = attempt(path, 4, &live()).unwrap();
        assert_eq!(single.decoder.threading().count, 1);
        assert_eq!(multi.decoder.threading().count, 4);
        assert_eq!(
            (single.info().thread_count, multi.info().thread_count),
            (1, 4)
        );
        assert_eq!(multi.decoder.threading().kind, kind);
        while let Some(a) = single.next_frame(&live()).unwrap() {
            let b = multi.next_frame(&live()).unwrap().unwrap();
            assert_eq!(a.pts_us(), b.pts_us());
            assert!(
                single.materialise(&a, &live()).unwrap().data
                    == multi.materialise(&b, &live()).unwrap().data
            );
        }
        assert!(multi.next_frame(&live()).unwrap().is_none());
    }
}

#[test]
fn callback_abort_overrides_demuxer_diagnostics() {
    for error in [
        AvError::InvalidData,
        AvError::Other { errno: 1 },
        AvError::Eof,
    ] {
        let mut s = open(TINY_H264);
        interrupted(
            s.seek_at_or_before(0, &during(Operation::Seek, error)),
            true,
        );
        HOOK.replace(None);
    }
}

#[test]
fn exit_without_callback_abort_keeps_the_io_failure() {
    let mut s = open(TINY_H264);
    let token = stop_at(Call::Io(Operation::Seek), Some(AvError::Exit));
    fails(s.seek_at_or_before(0, &token), Operation::Seek, Kind::Io);
    assert!(token());
}

#[test]
fn invalid_software_thread_counts_are_refused() {
    for n in [0, MAX_SOFTWARE_THREADS + 1] {
        fails(
            attempt(TINY_H264, n, &live()),
            Operation::Open,
            Kind::Descriptor,
        );
    }
}

#[test]
fn only_positive_time_bases_support_seeking() {
    for base in [(0, 1), (1, 0), (-1, 1), (1, -1)] {
        fails(validate_time_base(base), Operation::Probe, Kind::Decode);
    }
}

#[test]
fn hardware_reserves_the_held_surfaces_and_ignores_cpu_threads() {
    let mut ctx = ffmpeg_next::codec::Context::new();
    let before = ctx.threading().count;
    configure_resources(&mut ctx, true, 0).unwrap();
    // SAFETY: the unopened codec context lives until the end of the test.
    assert_eq!(unsafe { (*ctx.as_ptr()).extra_hw_frames }, HELD_FRAMES);
    assert_eq!(ctx.threading().count, before);
}

#[test]
fn unavailable_components_are_negotiation_failures() {
    fault(Call::Codec, AvError::DecoderNotFound);
    fails(
        attempt(TINY_H264, 1, &live()),
        Operation::Open,
        Kind::Negotiation,
    );
    for error in [AvError::DecoderNotFound, AvError::DemuxerNotFound] {
        fault(Call::Io(Operation::Probe), error);
        fails(
            attempt(TINY_H264, 1, &live()),
            Operation::Probe,
            Kind::Negotiation,
        );
    }
}

#[test]
fn hardware_open_requires_a_surface() {
    let mut s = open(TINY_H264);
    s.expected = Some(Pixel::VAAPI);
    s.info.pixel_format = None;
    fault(Call::Receive(false), AvError::Eof);
    fails(s.prime(&live()), Operation::Open, Kind::Negotiation);
}

#[test]
fn interrupted_prime_returns_no_cursor_to_reposition() {
    interrupted(
        attempt(TINY_H264, 1, &during(Operation::Read, AvError::Exit)),
        false,
    );
}

#[test]
fn audio_only_and_premature_probe_eof_are_decode_errors() {
    let wav = Fixture::new(
        b"RIFF\x28\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x40\x1f\0\0\x01\0\x08\0data\x04\0\0\0\x80\x80\x80\x80",
    );
    let detail = fails(
        attempt(wav.path(), 1, &live()),
        Operation::Probe,
        Kind::Decode,
    );
    assert!(detail.contains(&i32::from(AvError::StreamNotFound).to_string()));
    fault(Call::Io(Operation::Probe), AvError::Eof);
    fails(
        attempt(TINY_H264, 1, &live()),
        Operation::Probe,
        Kind::Decode,
    );
}

#[test]
fn a_foreign_packet_never_reaches_the_video_codec() {
    let mut s = open(TINY_H264);
    calls();
    FOREIGN_PACKET.set(true);
    let result = s.feed(&live());
    let log = calls();
    assert!(log.contains(&Call::Io(Operation::Read)));
    assert!(!log.contains(&Call::Send));
    result.unwrap();
}

#[test]
fn seeking_discards_the_prefetched_picture() {
    let mut s = open(TINY_H264);
    let reference = read_through(TINY_H264);
    landing(&mut s, 0);
    assert_eq!(
        s.next_frame(&live()).unwrap().unwrap().pts_us(),
        reference[1].0
    );
}

#[test]
fn missing_first_timestamp_cannot_inherit_a_pre_seek_duration() {
    let mut s = open(TINY_H264);
    let reference = read_through(TINY_H264);
    for _ in 0..3 {
        s.next_frame(&live()).unwrap().unwrap();
    }
    UNSTAMP.set(true);
    assert_eq!(landing(&mut s, reference[2].0).0, reference[1].0);
}

#[test]
fn seek_uses_container_ticks_relative_to_the_stream_origin() {
    for path in [TS_30_LATE_START, TS_25] {
        let target = read_through(path).last().unwrap().0;
        let mut s = open(path);
        let origin = ticks_to_us(s.info.start_ticks, s.info.time_base);
        let ticks = source_us_to_ticks_floor(target, s.info.time_base, origin);
        calls();
        let actual = landing(&mut s, target);
        assert_eq!(
            calls()
                .into_iter()
                .find(|c| matches!(c, Call::SeekTicks(_))),
            Some(Call::SeekTicks(ticks))
        );
        let mut control = open(path);
        control.info.start_ticks = 0;
        let (pts, attempts, frames) = landing(&mut control, target + origin);
        assert_eq!((actual.1, actual.2), (attempts, frames));
        assert!((actual.0 + origin).abs_diff(pts) <= 1);
    }
}

#[test]
fn unpositioned_streams_cannot_veto_a_seek() {
    let mut s = open(TINY_H264);
    let times = read_through(TINY_H264);
    let (p, q) = (times[0].0, times[1].0);
    assert!(s.no_key_ahead(p, q));
    interrupted(s.seek_at_or_before(p, &cancelled()), true);
    assert!(!s.no_key_ahead(p, q));
    fails(s.next_frame(&live()), Operation::Seek, Kind::NeedsSeek);
}

#[test]
fn materialisation_requires_the_open_extent() {
    let mut s = open(TINY_H264);
    let frame = s.next_frame(&live()).unwrap().unwrap();
    s.info.width += 2;
    fails(
        s.materialise(&frame, &live()),
        Operation::Convert,
        Kind::Descriptor,
    );
}

#[test]
fn zero_duration_is_unknown() {
    let mut frame = open(TINY_H264).next_frame(&live()).unwrap().unwrap();
    frame.dur_us = 0;
    assert_eq!(frame.duration_us(), None);
}

#[test]
fn callback_aborts_while_idle_and_stays_aborted_until_return() {
    let mut s = open(TINY_H264);
    // SAFETY: the stream owns the input and callback throughout the test.
    let cb = unsafe { (*s.input.context.as_ptr()).interrupt_callback };
    assert!(poll(cb));
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    let token: Cancel = Arc::new(move || flag.load(Ordering::Acquire));
    HOOK.replace(Some(Box::new(move |call, cb| {
        if call != Call::Io(Operation::Seek) {
            return None;
        }
        let cb = cb.unwrap();
        stop.store(true, Ordering::Release);
        assert!(poll(cb));
        stop.store(false, Ordering::Release);
        assert!(poll(cb));
        Some(AvError::Eof)
    })));
    interrupted(s.seek_at_or_before(0, &token), true);
    HOOK.replace(None);
    assert!(poll(cb));
    assert!(matches!(
        s.seek_at_or_before(0, &live()),
        Ok(Landing::Frame(_))
    ));
}

fn stop_at(at: Call, error: Option<AvError>) -> Cancel {
    let flag = Arc::new(AtomicBool::new(false));
    let stop = flag.clone();
    HOOK.replace(Some(Box::new(move |call, _| {
        if call == at {
            stop.store(true, Ordering::Release);
            return error;
        }
        None
    })));
    Arc::new(move || flag.load(Ordering::Acquire))
}

#[test]
fn cancellation_bounds_device_and_codec_open() {
    for accel in [
        DecodeAccel::Software,
        DecodeAccel::Vaapi {
            device: "unavailable".into(),
        },
    ] {
        calls();
        let token = stop_at(Call::Parameters, None);
        interrupted(
            Stream::open(
                TINY_H264,
                accel,
                SwOutFormat::Nv12,
                PlaneColor::BT709_LIMITED,
                1,
                &token,
            ),
            false,
        );
        assert!(!calls().contains(&Call::Codec));
    }
}

#[test]
fn cancelled_priming_cannot_publish_an_open_stream() {
    let stop = Arc::new(AtomicBool::new(false));
    AFTER_RECEIVE.replace(Some(stop.clone()));
    let token: Cancel = Arc::new(move || stop.load(Ordering::Acquire));
    interrupted(attempt(TINY_H264, 1, &token), false);
}

#[test]
fn a_cancelled_receive_cannot_start_a_read() {
    let mut s = open(TINY_H264);
    s.next_frame(&live()).unwrap().unwrap();
    calls();
    let token = stop_at(
        Call::Receive(false),
        Some(AvError::Other {
            errno: ffmpeg_next::error::EAGAIN,
        }),
    );
    interrupted(s.next_frame(&token), false);
    assert!(!calls().contains(&Call::Io(Operation::Read)));
}

#[test]
fn cancellation_preserves_the_pending_picture() {
    let mut s = open(TINY_H264);
    interrupted(s.next_frame(&cancelled()), false);
    assert_eq!(
        s.next_frame(&live()).unwrap().unwrap().pts_us(),
        read_through(TINY_H264)[0].0
    );
}

#[test]
fn a_cancelled_send_cannot_start_another_receive() {
    let mut s = open(TINY_H264);
    s.next_frame(&live()).unwrap().unwrap();
    calls();
    let token = stop_at(Call::Send, None);
    interrupted(s.next_frame(&token), false);
    assert_eq!(calls().last(), Some(&Call::Send));
}

#[test]
fn cancelled_materialisation_does_no_work_or_returns_no_bytes() {
    let mut s = open(TINY_H264);
    let frame = s.next_frame(&live()).unwrap().unwrap();
    calls();
    interrupted(s.materialise(&frame, &cancelled()), false);
    assert!(calls().is_empty());
    interrupted(s.materialise(&frame, &stop_at(Call::Pack, None)), false);
    assert!(calls().contains(&Call::Pack));
}

#[test]
fn copy_back_checks_extent_and_cancellation_before_packing() {
    let mut s = open(TINY_H264);
    let frame = s.next_frame(&live()).unwrap().unwrap();
    s.expected = Some(Pixel::VAAPI);
    for changed in [true, false] {
        let w = s.info.width + if changed { 2 } else { 0 };
        COPY_BACK.replace(Some(VideoFrame::new(Pixel::NV12, w, s.info.height)));
        let result = s.materialise(&frame, &stop_at(Call::Transfer, None));
        if changed {
            fails(result, Operation::Transfer, Kind::Descriptor);
        } else {
            interrupted(result, false)
        }
        assert!(!calls().contains(&Call::Pack));
    }
}

#[test]
fn matching_planes_skip_conversion() {
    let mut s = open(TINY_HEVC10);
    let frame = s.next_frame(&live()).unwrap().unwrap();
    assert_eq!(frame.pixel_format(), Pixel::YUV420P10LE);
    let mut packer = Packer::new(SwOutFormat::I420p10, PlaneColor::BT709_LIMITED);
    calls();
    packer.pack(&frame.video).unwrap();
    assert_eq!(calls(), [Call::Pack]);
}

#[test]
fn input_format_changes_rebuild_the_scaler() {
    let mut p = Packer::new(SwOutFormat::Nv12, PlaneColor::BT709_LIMITED);
    let mut a = open(TINY_H264);
    let mut b = open(TINY_HEVC10);
    let first = a.next_frame(&live()).unwrap().unwrap();
    let second = b.next_frame(&live()).unwrap().unwrap();
    assert_eq!(a.info.width, b.info.width);
    assert_eq!(a.info.height, b.info.height);
    assert_ne!(first.pixel_format(), second.pixel_format());
    p.pack(&first.video).unwrap();
    calls();
    fault(Call::Scale, AvError::InvalidData);
    fails(p.pack(&second.video), Operation::Convert, Kind::Decode);
    assert!(calls().contains(&Call::Scaler));
}

#[test]
fn scaler_creation_and_colour_configuration_fail_differently() {
    for (call, kind) in [
        (Call::Scaler, Kind::Negotiation),
        (Call::Colour, Kind::Decode),
    ] {
        let mut s = open(TINY_PRORES);
        let frame = s.next_frame(&live()).unwrap().unwrap();
        fault(call, AvError::InvalidData);
        fails(s.materialise(&frame, &live()), Operation::Convert, kind);
    }
}

#[test]
fn scale_errors_keep_the_code_and_short_writes_fail() {
    let mut s = open(TINY_PRORES);
    let frame = s.next_frame(&live()).unwrap().unwrap();
    fault(Call::Scale, AvError::InvalidData);
    let detail = fails(
        s.materialise(&frame, &live()),
        Operation::Convert,
        Kind::Decode,
    );
    assert!(detail.contains(&i32::from(AvError::InvalidData).to_string()));
    HOOK.replace(None);
    SCALE_ROWS.set(Some(1));
    fails(
        s.materialise(&frame, &live()),
        Operation::Convert,
        Kind::Decode,
    );
}

#[test]
fn key_flags_and_output_layout_describe_the_decoder_and_packer() {
    for format in [SwOutFormat::Nv12, SwOutFormat::I420p10] {
        let mut s = Stream::open(
            TINY_H264,
            DecodeAccel::Software,
            format,
            PlaneColor::BT709_LIMITED,
            1,
            &live(),
        )
        .unwrap();
        assert_eq!(s.output_format(), format);
        let mut flags = Vec::new();
        while let Some(f) = s.next_frame(&live()).unwrap() {
            assert_eq!(f.is_key(), f.video.is_key());
            flags.push(f.is_key());
            assert_eq!(
                s.materialise(&f, &live()).unwrap().format,
                s.output_format()
            );
        }
        assert!(flags.contains(&true) && flags.contains(&false));
    }
}
