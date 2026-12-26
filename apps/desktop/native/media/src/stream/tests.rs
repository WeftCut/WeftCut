use super::fixture::Fixture;
use super::*;
use crate::software::{
    read_through, SwVideoStream, PS_25, PS_H264_25, TINY_H264, TINY_HEVC10, TINY_HEVC_OPEN_GOP,
    TINY_MPEG2, TINY_PRORES, TS_25, TS_30_LATE_START,
};
use std::{
    cell::RefCell,
    sync::atomic::{AtomicBool, Ordering},
};

fn live() -> Cancel {
    Arc::new(|| false)
}
fn cancelled() -> Cancel {
    Arc::new(|| true)
}
fn open(path: &str) -> Stream {
    open_with_threads(path, 1)
}
fn open_with_threads(path: &str, threads: u32) -> Stream {
    Stream::open(
        path,
        DecodeAccel::Software,
        SwOutFormat::Nv12,
        PlaneColor::BT709_LIMITED,
        threads,
        &live(),
    )
    .unwrap()
}

fn fails<T>(result: Result<T, Error>, op: Operation, why: Kind) -> String {
    match result {
        Err(Error::Failed {
            operation,
            kind,
            detail,
        }) => {
            assert_eq!((operation, kind), (op, why), "{detail}");
            assert!(!detail.is_empty());
            detail
        }
        Err(e) => panic!("unexpected {e:?}"),
        Ok(_) => panic!("expected {op:?} {why:?}"),
    }
}

fn interrupted<T>(result: Result<T, Error>, expected: bool) {
    assert!(matches!(result, Err(Error::Interrupted { needs_seek }) if needs_seek == expected));
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Call {
    Io(Operation),
    Receive(bool),
    Parameters,
    Codec,
    SeekTicks(i64),
    Send,
    Transfer,
    #[cfg(windows)]
    Draw,
    Scaler,
    Colour,
    Scale,
    Pack,
    Index,
}

type Hook = Box<dyn FnMut(Call, Option<ffs::AVIOInterruptCB>) -> Option<AvError>>;
thread_local! {
    pub(super) static SCALE_ROWS: std::cell::Cell<Option<i32>> = const { std::cell::Cell::new(None) };
    pub(super) static COPY_BACK: RefCell<Option<VideoFrame>> = const {RefCell::new(None)};
    pub(super) static FOREIGN_PACKET: std::cell::Cell<bool> = const {std::cell::Cell::new(false)};
    static UNSTAMP: std::cell::Cell<bool> = const {std::cell::Cell::new(false)};
    static AFTER_RECEIVE: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
    static LATE_UNTIL_REOPEN: std::cell::Cell<Option<i64>> = const { std::cell::Cell::new(None) };
    static HOOK: RefCell<Option<Hook>> = const {RefCell::new(None)};
    static CALLS: RefCell<Vec<Call>> = const {RefCell::new(Vec::new())};
}

pub(super) fn intercept(call: Call, callback: Option<ffs::AVIOInterruptCB>) -> Option<AvError> {
    if call == Call::Io(Operation::Open) {
        LATE_UNTIL_REOPEN.set(None)
    }
    CALLS.with_borrow_mut(|log| log.push(call));
    HOOK.with_borrow_mut(|h| h.as_mut().and_then(|hook| hook(call, callback)))
}

fn calls() -> Vec<Call> {
    CALLS.with_borrow_mut(std::mem::take)
}

fn fault(at: Call, error: AvError) {
    HOOK.replace(Some(Box::new(move |call, _| (call == at).then_some(error))));
}

#[test]
fn receive_failure_is_reported() {
    let mut s = open(TINY_H264);
    s.next_frame(&live()).unwrap().unwrap();
    fault(Call::Receive(false), AvError::InvalidData);
    let detail = fails(s.next_frame(&live()), Operation::Decode, Kind::Decode);
    assert!(detail.contains(&i32::from(AvError::InvalidData).to_string()));
}

#[test]
fn drain_failure_is_reported() {
    let mut s = open(TINY_HEVC10);
    fault(Call::Receive(true), AvError::InvalidData);
    loop {
        match s.next_frame(&live()) {
            Ok(Some(_)) => (),
            result => {
                fails(result, Operation::Decode, Kind::Decode);
                break;
            }
        }
    }
    assert!(calls().contains(&Call::Receive(true)));
}

#[test]
fn input_is_requested_only_on_receive_again() {
    let mut s = open(TINY_H264);
    s.next_frame(&live()).unwrap().unwrap();
    calls();
    fault(Call::Receive(false), AvError::Eof);
    let result = s.next_frame(&live());
    assert!(!calls().contains(&Call::Io(Operation::Read)));
    assert!(matches!(result, Ok(None)));
}

#[test]
fn packet_rejection_is_a_decode_failure() {
    let mut s = open(TINY_H264);
    fault(Call::Send, AvError::InvalidData);
    fails(
        s.seek_at_or_before(0, &live()),
        Operation::Decode,
        Kind::Decode,
    );
}

#[test]
fn permanent_read_failure_is_not_retried() {
    let mut s = open(TINY_H264);
    let mut failed = false;
    HOOK.replace(Some(Box::new(move |call, _| {
        if call != Call::Io(Operation::Read) {
            return None;
        }
        assert!(!failed, "retried a permanent read error");
        failed = true;
        Some(AvError::Other {
            errno: ffmpeg_next::error::EIO,
        })
    })));
    fails(s.seek_at_or_before(0, &live()), Operation::Read, Kind::Io);
}

#[test]
fn a_real_read_error_wins_over_concurrent_cancellation() {
    let mut s = open(TINY_H264);
    let flag = Arc::new(AtomicBool::new(false));
    let stop = Arc::clone(&flag);
    let token: Cancel = Arc::new(move || flag.load(Ordering::Acquire));
    HOOK.replace(Some(Box::new(move |call, _| {
        if call != Call::Io(Operation::Read) {
            return None;
        }
        stop.store(true, Ordering::Release);
        Some(AvError::InvalidData)
    })));
    fails(
        s.seek_at_or_before(0, &token),
        Operation::Read,
        Kind::Decode,
    );
}

fn poll(cb: ffs::AVIOInterruptCB) -> bool {
    let Some(callback) = cb.callback else {
        panic!("no interrupt callback installed")
    };
    // SAFETY: invoked synchronously in place of the call on this live context.
    unsafe { callback(cb.opaque) != 0 }
}

#[test]
fn stalled_read_uses_the_current_token_and_requires_a_seek() {
    let mut s = open(TINY_H264);
    let selected = s.next_frame(&live()).unwrap().unwrap();
    let flag = Arc::new(AtomicBool::new(false));
    let stop = flag.clone();
    let token: Cancel = Arc::new(move || flag.load(Ordering::Acquire));
    let (started, wait) = std::sync::mpsc::channel();
    let (sent, ack) = std::sync::mpsc::channel();
    let owner = std::thread::spawn(move || {
        wait.recv().unwrap();
        stop.store(true, Ordering::Release);
        sent.send(()).unwrap();
    });
    HOOK.replace(Some(Box::new(move |call, cb| {
        if call != Call::Io(Operation::Read) {
            return None;
        }
        let cb = cb.unwrap();
        assert!(!poll(cb));
        started.send(()).unwrap();
        ack.recv().unwrap();
        assert!(poll(cb), "stalled read cannot see cancellation");
        Some(AvError::Exit)
    })));
    loop {
        match s.next_frame(&token) {
            Ok(Some(_)) => (),
            result => {
                interrupted(result, true);
                break;
            }
        }
    }
    owner.join().unwrap();
    HOOK.replace(None);
    fails(
        s.materialise(&selected, &live()),
        Operation::Seek,
        Kind::NeedsSeek,
    );
    drop(selected);
    fails(s.next_frame(&live()), Operation::Seek, Kind::NeedsSeek);
    assert!(matches!(
        s.seek_at_or_before(0, &live()).unwrap(),
        Landing::Frame(_)
    ));
}

#[test]
fn open_probe_and_seek_observe_cancellation_inside_io() {
    for phase in [Operation::Open, Operation::Probe, Operation::Seek] {
        let mut s = open(TINY_H264);
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let token: Cancel = Arc::new(move || flag.load(Ordering::Acquire));
        HOOK.replace(Some(Box::new(move |call, cb| {
            if call == Call::Io(phase) {
                let cb = cb.unwrap();
                assert!(!poll(cb));
                stop.store(true, Ordering::Release);
                assert!(poll(cb));
            }
            None
        })));
        if phase == Operation::Seek {
            interrupted(s.seek_at_or_before(0, &token), true);
            fails(s.next_frame(&live()), Operation::Seek, Kind::NeedsSeek);
        } else {
            interrupted(
                Stream::open(
                    TINY_H264,
                    DecodeAccel::Software,
                    SwOutFormat::Nv12,
                    PlaneColor::BT709_LIMITED,
                    1,
                    &token,
                ),
                false,
            );
        }
        HOOK.replace(None);
    }
}

#[test]
fn cooperative_interruption_preserves_completed_progress() {
    let reference = read_through(TINY_H264);
    let mut s = open(TINY_H264);
    let selected = s.next_frame(&live()).unwrap().unwrap();
    interrupted(s.next_frame(&cancelled()), false);
    interrupted(s.materialise(&selected, &cancelled()), false);
    assert_eq!(
        s.next_frame(&live()).unwrap().unwrap().pts_us(),
        reference[1].0
    );
    assert_eq!(
        s.materialise(&selected, &live()).unwrap().pts_us,
        reference[0].0
    );
}

#[test]
fn a_regression_fails_at_that_frame() {
    let file = Fixture::reordered(512, 512);
    let reference = read_through(file.path());
    let at = reference.windows(2).position(|w| w[1].0 < w[0].0).unwrap() + 1;
    let mut s = open(file.path());
    for &(pts, _) in &reference[..at] {
        assert_eq!(s.next_frame(&live()).unwrap().unwrap().pts_us(), pts);
    }
    fails(
        s.next_frame(&live()),
        Operation::Decode,
        Kind::UnorderedPresentationTime,
    );
}

#[test]
fn equal_times_survive_in_decode_order() {
    let file = Fixture::reordered(512, 0);
    let reference = read_through(file.path());
    let at = reference.windows(2).position(|w| w[1].0 == w[0].0).unwrap() + 1;
    let mut s = open(file.path());
    for &(pts, _) in &reference[..=at] {
        assert!(matches!(s.next_frame(&live()), Ok(Some(f)) if f.pts_us() == pts));
    }
}

#[test]
fn every_walk_matches_the_full_read_including_missing_times_and_eof() {
    for path in [
        TINY_H264,
        TINY_HEVC10,
        TINY_PRORES,
        TS_25,
        PS_25,
        PS_H264_25,
        TINY_MPEG2,
        TINY_HEVC_OPEN_GOP,
        TS_30_LATE_START,
    ] {
        let reference = read_through(path);
        for threads in [1, 2, 8] {
            let mut s = open_with_threads(path, threads);
            for &(pts, duration) in &reference {
                let frame = s.next_frame(&live()).unwrap().unwrap();
                assert_eq!(
                    (frame.pts_us(), frame.duration_us()),
                    (pts, (duration > 0).then_some(duration)),
                    "{path}"
                );
            }
            assert!(matches!(s.next_frame(&live()), Ok(None)));
            assert!(matches!(s.next_frame(&live()), Ok(None)));
            let last = reference.last().unwrap().0;
            for target in [last + 5_000_000, last / 2, 0, last] {
                let Ok(Landing::Frame(first)) = s.seek_at_or_before(target, &live()) else {
                    panic!("expected a verified frame after repositioning to {target} in {path}")
                };
                assert!(first.pts_us() <= target);
                let mut selected = first;
                while let Some(candidate) = s.next_frame(&live()).unwrap() {
                    if candidate.pts_us() > target {
                        break;
                    }
                    selected = candidate;
                }
                assert_eq!(
                    selected.pts_us(),
                    reference.iter().rev().find(|f| f.0 <= target).unwrap().0,
                    "{path}"
                );
            }
        }
    }
}

pub(super) fn received(frame: &mut VideoFrame, info: &Info) {
    if UNSTAMP.take() {
        frame.set_pts(None);
        // SAFETY: the just-received frame is exclusively borrowed here.
        unsafe {
            (*frame.as_mut_ptr()).best_effort_timestamp = ffs::AV_NOPTS_VALUE;
        }
    }
    if let Some(stop) = AFTER_RECEIVE.take() {
        stop.store(true, Ordering::Release)
    }
    if let Some(pts) = LATE_UNTIL_REOPEN.get() {
        frame.set_pts(Some(source_us_to_ticks_floor(
            pts + 1_000_000,
            info.time_base,
            0,
        )));
    }
}

#[test]
fn late_retries_restart_from_the_first_packet() {
    let mut s = open(TINY_H264);
    let target = 600_000_000;
    let first = read_through(TINY_H264)[0].0;
    s.take_work();
    LATE_UNTIL_REOPEN.set(Some(target + 1));
    calls();
    let landing = s.seek_at_or_before(target, &live()).unwrap();
    let log = calls();
    let seeks = log
        .iter()
        .filter(|c| **c == Call::Io(Operation::Seek))
        .count();
    let mut policy = SeekRetry::new(target);
    let mut expected = 0;
    while policy.seek_us() > 0 {
        expected += 1;
        assert!(policy.retry(None));
    }
    assert_eq!(seeks, expected);
    assert!(matches!(landing, Landing::Frame(f) if f.pts_us() == first));
    assert!(log.contains(&Call::Io(Operation::Open)));
    let work = s.take_work();
    assert_eq!(work.frames_decoded, seeks as u64 + 1);
    assert_eq!(work.seek_attempts, seeks as u64 + 1);
}

#[test]
fn only_the_verified_beginning_can_show_absence() {
    let mut s = open(PS_25);
    let first = read_through(PS_25)[0].0;
    assert!(matches!(
        s.seek_at_or_before(first - 1, &live()).unwrap(),
        Landing::BeforeFirst
    ));
    assert_eq!(s.next_frame(&live()).unwrap().unwrap().pts_us(), first);
    fault(Call::Io(Operation::Probe), AvError::InvalidData);
    fails(
        s.seek_at_or_before(-1, &live()),
        Operation::Probe,
        Kind::Decode,
    );
}

#[test]
fn a_failed_seek_is_not_a_missing_picture() {
    let mut s = open(TINY_H264);
    fault(
        Call::Io(Operation::Seek),
        AvError::Other {
            errno: ffmpeg_next::error::EIO,
        },
    );
    fails(s.seek_at_or_before(0, &live()), Operation::Seek, Kind::Io);
}

#[test]
fn a_failed_seek_leaves_the_cursor_unpositioned() {
    let mut s = open(TINY_H264);
    let first = s.next_frame(&live()).unwrap().unwrap().pts_us();
    fault(
        Call::Io(Operation::Seek),
        AvError::Other {
            errno: ffmpeg_next::error::EIO,
        },
    );
    fails(
        s.seek_at_or_before(first, &live()),
        Operation::Seek,
        Kind::Io,
    );
    HOOK.replace(None);
    fails(s.next_frame(&live()), Operation::Seek, Kind::NeedsSeek);
    let Landing::Frame(landing) = s.seek_at_or_before(first, &live()).unwrap() else {
        panic!("missing frame");
    };
    assert_eq!(landing.pts_us(), first);
}

#[test]
fn only_the_caller_queries_the_index() {
    let mut s = open(TINY_H264);
    let first = s.next_frame(&live()).unwrap().unwrap();
    let next = s.next_frame(&live()).unwrap().unwrap();
    let (p, q) = (first.pts_us(), next.pts_us());
    drop((first, next));
    s.seek_at_or_before(p, &live()).unwrap();
    assert!(!calls().contains(&Call::Index));
    assert!(s.no_key_ahead(p, q));
    assert!(calls().contains(&Call::Index));
    assert!(!s.no_key_ahead(q, p));
    assert!(!calls().contains(&Call::Index));
    assert!(!s.no_key_ahead(p, i64::MAX));
    assert!(!open(TS_25).no_key_ahead(p, q));
    assert_eq!(s.next_frame(&live()).unwrap().unwrap().pts_us(), q);
}

#[test]
fn a_walk_packs_only_the_held_selection_and_reuses_the_scaler() {
    let mut s = open(TINY_PRORES);
    let mut reference = SwVideoStream::open(TINY_PRORES).unwrap();
    let mut selected = s.next_frame(&live()).unwrap().unwrap();
    let mut expected = reference.next_frame().unwrap().unwrap();
    let target = read_through(TINY_PRORES)[2].0;
    let future = loop {
        let frame = s.next_frame(&live()).unwrap().unwrap();
        let packed = reference.next_frame().unwrap().unwrap();
        if frame.pts_us() > target {
            break frame;
        }
        selected = frame;
        expected = packed;
    };
    assert!(!calls()
        .iter()
        .any(|e| matches!(e, Call::Transfer | Call::Scaler | Call::Scale | Call::Pack)));
    let packed = s.materialise(&selected, &live()).unwrap();
    assert!(packed.data == expected.data);
    assert_eq!(packed.pts_us, target);
    assert_eq!(
        calls(),
        [Call::Scaler, Call::Colour, Call::Scale, Call::Pack]
    );
    let later = s.materialise(&future, &live()).unwrap();
    assert_eq!(calls(), [Call::Scale, Call::Pack]);
    assert_ne!(later.pts_us, packed.pts_us);
    assert!(later.data != packed.data);
}

#[test]
fn full_cadence_and_both_plane_layouts_match_the_shipped_bytes() {
    for path in [TINY_H264, TINY_HEVC10, TINY_PRORES, TS_30_LATE_START] {
        for format in [SwOutFormat::Nv12, SwOutFormat::I420p10] {
            let color = PlaneColor::BT709_LIMITED;
            let mut s =
                Stream::open(path, DecodeAccel::Software, format, color, 1, &live()).unwrap();
            let mut reference = SwVideoStream::open_with_format(path, format, color).unwrap();
            let info = s.info();
            assert_eq!(
                (info.width, info.height),
                (reference.width, reference.height)
            );
            let (w, h) = info.coded_size.expect("fixture has coded dimensions");
            assert!(w >= info.width && h >= info.height);
            assert_eq!(info.color, reference.color);
            assert_eq!(info.start_ticks, reference.start_ticks);
            assert_eq!(info.time_base, reference.time_base);
            assert_eq!(
                info.pixel_format.unwrap().descriptor().unwrap().name(),
                reference.probe_identity().1
            );
            while let Some(expected) = reference.next_frame().unwrap() {
                let frame = s.next_frame(&live()).unwrap().unwrap();
                assert_eq!(frame.pixel_format(), s.info().pixel_format.unwrap());
                let got = s.materialise(&frame, &live()).unwrap();
                assert_eq!(
                    (got.width, got.height, got.format),
                    (expected.width, expected.height, format)
                );
                assert_eq!((got.pts_us, got.dur_us), (expected.pts_us, expected.dur_us));
                assert!(
                    got.data == expected.data,
                    "{path} {format:?} at {}",
                    got.pts_us
                );
            }
            assert!(s.next_frame(&live()).unwrap().is_none());
        }
    }
}

#[test]
fn rgb_packs_with_the_declared_matrix_and_range() {
    let mut frame = VideoFrame::new(Pixel::RGB24, 64, 48);
    frame.data_mut(0).as_chunks_mut::<3>().0.fill([255, 0, 0]);
    for (matrix, full, red) in [
        ("bt709", false, 63),
        ("bt709", true, 54),
        ("smpte170m", true, 76),
    ] {
        let mut packer = Packer::new(SwOutFormat::Nv12, PlaneColor::parse(matrix, full).unwrap());
        let data = packer.pack(&frame).unwrap();
        assert!(
            data[0].abs_diff(red) <= 1,
            "{matrix} full={full} got {}",
            data[0]
        );
    }
}

#[test]
fn conversion_failure_and_invalid_extent_do_not_publish_bytes() {
    let mut s = open(TINY_PRORES);
    let frame = s.next_frame(&live()).unwrap().unwrap();
    fault(Call::Scale, AvError::InvalidData);
    fails(
        s.materialise(&frame, &live()),
        Operation::Convert,
        Kind::Decode,
    );
    HOOK.replace(None);
    let odd = VideoFrame::new(Pixel::NV12, 63, 48);
    fails(s.packer.pack(&odd), Operation::Convert, Kind::Descriptor);
}

#[test]
fn a_named_unavailable_accelerator_cannot_open_as_software() {
    assert!(open(TINY_H264).next_frame(&live()).unwrap().is_some());
    let device = DecodeAccel::Vaapi {
        device: "/dev/dri/renderD999".into(),
    };
    fails(
        Stream::open(
            TINY_H264,
            device,
            SwOutFormat::Nv12,
            PlaneColor::BT709_LIMITED,
            1,
            &live(),
        ),
        Operation::Open,
        Kind::Negotiation,
    );
}

#[test]
fn the_first_surface_proves_negotiation_and_later_loss_is_distinct() {
    let mut s = open(TINY_H264);
    s.next_frame(&live()).unwrap().unwrap();
    s.expected = Some(Pixel::VAAPI);
    fails(s.next_frame(&live()), Operation::Decode, Kind::Surface);
    let mut s = open(TINY_H264);
    s.next_frame(&live()).unwrap().unwrap();
    s.expected = Some(Pixel::VAAPI);
    fails(s.prime(&live()), Operation::Open, Kind::Negotiation);
}

#[test]
fn transfer_failure_precedes_conversion() {
    let mut s = open(TINY_H264);
    let frame = s.next_frame(&live()).unwrap().unwrap();
    s.expected = Some(Pixel::VAAPI);
    fault(Call::Transfer, AvError::External);
    fails(
        s.materialise(&frame, &live()),
        Operation::Transfer,
        Kind::Surface,
    );
    assert!(!calls().contains(&Call::Pack));
}

#[test]
fn held_surfaces_cannot_exhaust_the_decoder_pool() {
    let mut s = open(TINY_H264);
    let a = s.next_frame(&live()).unwrap().unwrap();
    let b = s.next_frame(&live()).unwrap().unwrap();
    fails(s.next_frame(&live()), Operation::Decode, Kind::Descriptor);
    drop(a);
    assert!(s.next_frame(&live()).unwrap().unwrap().pts_us() > b.pts_us());
    fails(
        open(TINY_H264).materialise(&b, &live()),
        Operation::Convert,
        Kind::Descriptor,
    );
}

#[test]
fn invalid_strings_are_rejected_before_open() {
    for (path, accel, why) in [
        ("a\0b", DecodeAccel::Software, Kind::InvalidPath),
        (
            TINY_H264,
            DecodeAccel::Vaapi {
                device: "node\0suffix".into(),
            },
            Kind::InvalidDevice,
        ),
    ] {
        fails(
            Stream::open(
                path,
                accel,
                SwOutFormat::Nv12,
                PlaneColor::BT709_LIMITED,
                1,
                &live(),
            ),
            Operation::Open,
            why,
        );
        assert!(!calls().contains(&Call::Io(Operation::Open)));
    }
}

#[test]
fn missing_and_malformed_inputs_are_distinct() {
    let bad = Fixture::new(b"invalid video");
    let path = bad.path().to_owned();
    let attempt = || {
        Stream::open(
            &path,
            DecodeAccel::Software,
            SwOutFormat::Nv12,
            PlaneColor::BT709_LIMITED,
            1,
            &live(),
        )
    };
    fails(attempt(), Operation::Open, Kind::Decode);
    let absent = format!("{path}.absent");
    fails(
        Stream::open(
            &absent,
            DecodeAccel::Software,
            SwOutFormat::Nv12,
            PlaneColor::BT709_LIMITED,
            1,
            &live(),
        ),
        Operation::Open,
        Kind::Io,
    );
}

#[test]
fn a_receive_completed_during_cancellation_is_not_lost() {
    let mut s = open(TINY_H264);
    let reference = read_through(TINY_H264);
    let selected = s.next_frame(&live()).unwrap().unwrap();
    s.take_work();
    let stop = Arc::new(AtomicBool::new(false));
    AFTER_RECEIVE.replace(Some(stop.clone()));
    let token: Cancel = Arc::new(move || stop.load(Ordering::Acquire));
    interrupted(s.next_frame(&token), false);
    assert_eq!(s.take_work().frames_decoded, 1);
    let next = s.next_frame(&live()).unwrap().unwrap();
    assert_eq!(
        (selected.pts_us(), next.pts_us()),
        (reference[0].0, reference[1].0)
    );
    assert_eq!(s.take_work().frames_decoded, 0);
}

#[test]
fn completed_landing_survives_cancellation() {
    let mut s = open(TINY_H264);
    let stop = Arc::new(AtomicBool::new(false));
    AFTER_RECEIVE.replace(Some(stop.clone()));
    let token: Cancel = Arc::new(move || stop.load(Ordering::Acquire));
    let times = read_through(TINY_H264);
    assert!(
        matches!(s.seek_at_or_before(0,&token),Ok(Landing::Frame(f)) if f.pts_us()==times[0].0)
    );
    assert!(token());
    assert_eq!(s.next_frame(&live()).unwrap().unwrap().pts_us(), times[1].0);
}

#[test]
fn an_interrupted_read_cannot_masquerade_as_eof() {
    let mut s = open(TINY_H264);
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    let token: Cancel = Arc::new(move || flag.load(Ordering::Acquire));
    HOOK.replace(Some(Box::new(move |call, cb| {
        if call != Call::Io(Operation::Read) {
            return None;
        }
        stop.store(true, Ordering::Release);
        assert!(poll(cb.unwrap()));
        Some(AvError::Eof)
    })));
    loop {
        match s.next_frame(&token) {
            Ok(Some(_)) => (),
            result => {
                interrupted(result, true);
                break;
            }
        }
    }
}

#[test]
fn demux_eof_cannot_hide_an_io_failure() {
    let mut s = open(TINY_H264);
    let error = AvError::Other {
        errno: ffmpeg_next::error::EIO,
    };
    // SAFETY: the fixture owns a live, file-backed AVIOContext. Only its
    // documented error field is set before simulating demux EOF.
    unsafe { (*(*s.input.context.as_mut_ptr()).pb).error = error.into() };
    fault(Call::Io(Operation::Read), AvError::Eof);
    loop {
        match s.next_frame(&live()) {
            Ok(Some(_)) => (),
            result => {
                fails(result, Operation::Read, Kind::Io);
                break;
            }
        }
    }
}

#[test]
fn a_changed_stream_is_not_a_verified_anchor() {
    let mut s = open(TINY_H264);
    s.path = CString::new(TINY_HEVC10).unwrap();
    fails(
        s.seek_at_or_before(-1, &live()),
        Operation::Seek,
        Kind::UnverifiedLanding,
    );
}

#[test]
fn draining_cannot_request_more_input() {
    let mut s = open(TINY_HEVC10);
    let error = AvError::Other {
        errno: ffmpeg_next::error::EAGAIN,
    };
    fault(Call::Receive(true), error);
    loop {
        match s.next_frame(&live()) {
            Ok(Some(_)) => (),
            result => {
                let detail = fails(result, Operation::Decode, Kind::Decode);
                assert!(detail.contains(&i32::from(error).to_string()));
                break;
            }
        }
    }
}

#[test]
fn cancellation_after_a_late_landing_stops_before_the_next_attempt() {
    let mut s = open(TINY_H264);
    let target = 600_000_000;
    let stop = Arc::new(AtomicBool::new(false));
    AFTER_RECEIVE.replace(Some(stop.clone()));
    let token: Cancel = Arc::new(move || stop.load(Ordering::Acquire));
    LATE_UNTIL_REOPEN.set(Some(target + 1));
    s.take_work();
    interrupted(s.seek_at_or_before(target, &token), true);
    assert_eq!(s.take_work().seek_attempts, 1);
}

#[test]
fn exit_with_a_live_token_is_a_failure() {
    let mut s = open(TINY_H264);
    fault(Call::Io(Operation::Seek), AvError::Exit);
    fails(s.seek_at_or_before(0, &live()), Operation::Seek, Kind::Io);
}

mod contracts;
#[cfg(windows)]
mod d3d11;

#[cfg(any(windows, target_os = "macos"))]
mod hardware;

#[test]
fn streams_and_frames_stay_on_their_owner_thread() {
    use std::marker::PhantomData;

    // Method lookup borrows the probe for the fallback only if the value
    // itself lacks the Send implementation. A reference tests Sync.
    struct Probe<T>(PhantomData<T>);
    trait Movable {
        fn movable(self) -> bool;
    }
    impl<T: Send> Movable for Probe<T> {
        fn movable(self) -> bool {
            true
        }
    }
    impl<T> Movable for &Probe<T> {
        fn movable(self) -> bool {
            false
        }
    }

    assert!(Probe::<u8>(PhantomData).movable());
    assert!(!Probe::<Stream>(PhantomData).movable());
    assert!(!Probe::<&Stream>(PhantomData).movable());
    assert!(!Probe::<Frame>(PhantomData).movable());
    assert!(!Probe::<&Frame>(PhantomData).movable());
}

#[test]
fn only_the_first_key_sets_the_hardware_h264_presentation_floor() {
    use ffmpeg_next::codec::Id;
    let mut start = PacketStart::new(true, Id::H264);
    assert!(!start.accepts(false, None));
    assert!(!start.accepts(false, Some(100)));
    assert!(start.accepts(true, Some(10)));
    assert!(!start.accepts(false, Some(9)));
    assert!(start.accepts(false, Some(10)));
    assert!(start.accepts(false, None));
    assert!(start.accepts(true, Some(20)));
    assert!(start.accepts(false, Some(19)));
    let mut unstamped = PacketStart::new(true, Id::H264);
    assert!(unstamped.accepts(true, None));
    assert!(unstamped.accepts(false, Some(-1)));
    for mut other in [
        PacketStart::new(false, Id::H264),
        PacketStart::new(true, Id::HEVC),
    ] {
        assert!(other.accepts(false, Some(1)));
        assert!(other.accepts(true, Some(5)));
        assert!(other.accepts(false, Some(4)));
    }
}

#[test]
fn p010_copy_back_preserves_all_ten_bits_of_each_component() {
    let mut src = VideoFrame::new(Pixel::P010LE, 128, 32);
    for plane in 0..2 {
        let stride = src.stride(plane);
        for (y, row) in src.data_mut(plane).chunks_exact_mut(stride).enumerate() {
            for (x, word) in row[..256].as_chunks_mut::<2>().0.iter_mut().enumerate() {
                let i = if plane == 0 {
                    y * 128 + x
                } else {
                    y * 64 + x / 2
                };
                let code = if plane == 1 && x % 2 == 1 {
                    1023 - i
                } else {
                    i % 1024
                };
                *word = ((code as u16) << 6).to_le_bytes();
            }
        }
    }
    let mut packer = Packer::new(SwOutFormat::I420p10, PlaneColor::BT709_LIMITED);
    let bytes = packer.pack(&src).unwrap();
    let codes = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_le_bytes);
    assert!(codes.eq((0..1024).cycle().take(5 * 1024).chain((0..1024).rev())));
}

#[test]
fn twelve_bit_ramp_is_reduced_to_ten_bit_codes() {
    let mut stream = Stream::open(
        crate::software::TINY_12,
        DecodeAccel::Software,
        SwOutFormat::I420p10,
        PlaneColor::BT709_LIMITED,
        1,
        &live(),
    )
    .unwrap();
    let first = stream.next_frame(&live()).unwrap().unwrap();
    assert_eq!(first.pixel_format(), Pixel::YUV420P12LE);
    let packed = stream.materialise(&first, &live()).unwrap();
    let words = packed.data.as_chunks::<2>().0;
    for row in words[..64 * 16].as_chunks::<64>().0 {
        assert!(row.iter().copied().map(u16::from_le_bytes).eq(256..320));
    }
    assert!(words[64 * 16..]
        .iter()
        .all(|c| u16::from_le_bytes(*c) == 512));
}
