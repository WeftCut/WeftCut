use super::*;
use std::{
    fs,
    io::Write,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};
use weftcut_color::{Alpha, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_engine::{Cancel, Decode, DecodeWork, Decoded};
use weftcut_media::software::{
    PS_25, PS_H264_25, TINY_H264, TINY_H264_640, TINY_HEVC10, TINY_HEVC_OPEN_GOP, TINY_MPEG2,
    TINY_PRORES, TS_25, TS_30_LATE_START,
};
use weftcut_video::description::{BitDepth, Chroma, YuvFormat};

fn factory() -> DecoderFactory {
    DecoderFactory::default()
}

fn context(software_threads: u32) -> OpenContext {
    OpenContext {
        software_threads,
        adapter_luid: None,
    }
}

pub(crate) struct Measured(pub std::sync::mpsc::Sender<usize>);

impl FrameSourceFactory for Measured {
    fn supports(&self, s: &Source) -> Result<InputRequirements, Refusal> {
        factory().supports(s)
    }

    fn open(
        &self,
        s: &Source,
        context: &OpenContext,
        cancel: &Cancel,
    ) -> Result<Box<dyn FrameSource>, OpenError> {
        let decoder = factory().decoder(s, context, cancel)?;
        self.0.send(decoder.stream.info().thread_count).unwrap();
        Ok(Box::new(decoder.into_cursor(SeekPolicy::default())))
    }
}

fn live() -> Cancel {
    Cancel::standalone().unwrap().0
}

fn predicate(c: &Cancel) -> stream::Cancel {
    let token = c.clone();
    Arc::new(move || token.is_cancelled())
}

fn source(path: &str, size: (u32, u32)) -> Source {
    Source {
        path: path.into(),
        version: None,
        decode_path: DecodePath::Software,
        width: size.0,
        height: size.1,
        format: YuvFormat {
            depth: BitDepth::Eight,
            chroma: Chroma::Yuv420,
        },
        matrix: Matrix::Smpte170m,
        primaries: Primaries::Bt470bg,
        transfer: Transfer::Bt1886,
        full_range: true,
    }
}

fn reference(path: &str) -> (Source, Vec<SwFrame>) {
    let token = predicate(&live());
    let mut s = source(path, (0, 0));
    let format = match path {
        TINY_HEVC10 | TINY_PRORES => {
            s.format.depth = BitDepth::Ten;
            if path == TINY_PRORES {
                s.format.chroma = Chroma::Yuv422;
            }
            SwOutFormat::I420p10
        }
        _ => SwOutFormat::Nv12,
    };
    let mut stream = Stream::open(
        path,
        DecodeAccel::Software,
        format,
        PlaneColor::new(s.matrix, s.full_range),
        1,
        &token,
    )
    .unwrap();
    (s.width, s.height) = (stream.info().width, stream.info().height);
    let mut frames = Vec::new();
    while let Some(f) = stream.next_frame(&token).unwrap() {
        frames.push(stream.materialise(&f, &token).unwrap());
    }
    assert!(!frames.is_empty());
    (s, frames)
}

fn bytes(frame: &Decoded) -> &Arc<Vec<u8>> {
    match &frame.pixels {
        Pixels::Planes(data) => data,
        #[cfg(windows)]
        Pixels::Shared => panic!("expected planes"),
    }
}

fn get(src: &mut dyn FrameSource, t: i64, token: &Cancel) -> (Decoded, DecodeWork) {
    let mut work = DecodeWork::default();
    let frame = match src.frame_at_or_before(t, token, &mut work).unwrap() {
        Decode::Frame(f) => {
            assert!(f.pts_us <= t);
            f
        }
        Decode::Opening(f) => {
            assert!(f.pts_us > t);
            f
        }
        Decode::Cancelled => panic!("live token"),
    };
    (frame, work)
}

#[test]
fn every_fixture_matches_a_sequential_read_in_three_orders() {
    let token = live();
    for path in [
        TINY_H264,
        TINY_H264_640,
        TINY_HEVC10,
        TINY_HEVC_OPEN_GOP,
        TINY_MPEG2,
        TINY_PRORES,
        TS_25,
        TS_30_LATE_START,
        PS_25,
        PS_H264_25,
    ] {
        let (s, frames) = reference(path);
        let spacing = frames
            .windows(2)
            .map(|w| w[1].pts_us - w[0].pts_us)
            .filter(|d| *d > 0)
            .min()
            .unwrap();
        let end = frames.last().unwrap().pts_us + spacing;
        let mut grid: Vec<_> = (0..=end)
            .step_by(usize::try_from(spacing / 2).unwrap())
            .collect();
        grid.extend(frames.iter().map(|f| f.pts_us).filter(|t| *t >= 0));
        grid.sort_unstable();
        grid.dedup();
        let mut shuffle = grid.clone();
        let mut seed = 1u32;
        for i in (1..shuffle.len()).rev() {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            shuffle.swap(i, seed as usize % (i + 1));
        }
        for threads in [1, 2, 8] {
            let mut src = factory().open(&s, &context(threads), &token).unwrap();
            let declared = factory().supports(&s).unwrap();
            assert!(
                matches!(src.input(), Input::Planes(d) if declared == InputRequirements::Planes(*d))
            );
            let mut previous = None;
            for &t in grid.iter().chain(grid.iter().rev()).chain(&shuffle) {
                let index = frames.partition_point(|f| f.pts_us <= t).saturating_sub(1);
                let expected = &frames[index];
                let (f, _) = get(&mut *src, t, &token);
                assert_eq!(
                    f.duration_us,
                    (expected.dur_us > 0).then_some(expected.dur_us)
                );
                assert_eq!(f.pts_us, expected.pts_us, "{path} target {t}");
                assert!(
                    **bytes(&f) == expected.data,
                    "{path} target {t} at {}",
                    f.pts_us
                );
                if let Some((last, id)) = previous {
                    if last == index {
                        assert_eq!(f.content, id);
                    } else {
                        assert!(f.content > id);
                    }
                }
                previous = Some((index, f.content));
                let (again, w) = get(&mut *src, t, &token);
                assert_eq!(w, DecodeWork::default());
                assert_eq!(again.content, f.content);
                assert!(Arc::ptr_eq(bytes(&f), bytes(&again)));
            }
        }
    }
}

struct Cut(PathBuf);
impl Cut {
    fn inside_gop() -> Self {
        let ts = fs::read(TS_25).unwrap();
        // Cut at the next video PES start after the opening key picture.
        let mut packets = ts
            .as_chunks::<188>()
            .0
            .iter()
            .enumerate()
            .filter(|(_, p)| p[1] & 0x40 != 0 && p.windows(4).any(|w| w == [0, 0, 1, 0xe0]));
        let offset = packets.nth(1).unwrap().0 * 188;
        Self::write(&ts[offset..], "ts")
    }
    fn write(data: &[u8], extension: &str) -> Self {
        for n in 0.. {
            let path =
                std::env::temp_dir().join(format!("planes-{}-{n}.{extension}", std::process::id()));
            match fs::File::create_new(&path) {
                Ok(mut file) => {
                    let cut = Self(path);
                    file.write_all(data).unwrap();
                    return cut;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("{e}"),
            }
        }
        unreachable!()
    }
}
impl Drop for Cut {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[test]
fn cut_inside_a_gop_shows_the_opening_until_its_true_time() {
    let cut = Cut::inside_gop();
    let (s, frames) = reference(cut.0.to_str().unwrap());
    let first = &frames[0];
    assert!(first.pts_us > 0);
    let token = live();
    for threads in [1, 2, 8] {
        let mut src = factory().open(&s, &context(threads), &token).unwrap();
        let (opening, _) = get(&mut *src, 0, &token);
        assert_eq!(opening.pts_us, first.pts_us);
        assert!(**bytes(&opening) == first.data);
        for t in [first.pts_us - 1, first.pts_us] {
            let (f, w) = get(&mut *src, t, &token);
            assert_eq!(w, DecodeWork::default());
            assert_eq!(f.content, opening.content);
            assert!(Arc::ptr_eq(bytes(&f), bytes(&opening)));
        }
    }
}

#[test]
fn preflight_uses_only_the_declaration_and_names_the_exact_path() {
    let mut s = source("absent.mp4", (80, 42));
    let expected = FrameDesc {
        size: (80, 42),
        layout: PlaneLayout::Nv12,
        color: ColorDesc {
            primaries: s.primaries,
            transfer: Transfer::Bt1886,
            encoding: Encoding::YCbCr(s.matrix),
            full_range: s.full_range,
            bits: Some(8),
            alpha: Alpha::Opaque,
        },
    };
    for (path, accel) in [
        (DecodePath::Software, DecodeAccel::Software),
        (DecodePath::Nvdec, DecodeAccel::Nvdec),
        (
            DecodePath::Vaapi {
                device: "node".into(),
            },
            DecodeAccel::Vaapi {
                device: "node".into(),
            },
        ),
        (DecodePath::VideoToolbox, DecodeAccel::VideoToolbox),
    ] {
        s.decode_path = path;
        assert_eq!(
            factory().supports(&s),
            Ok(InputRequirements::Planes(expected))
        );
        assert_eq!(accelerator(&s.decode_path), Some(accel));
    }
    s.full_range = false;
    let mut limited = expected;
    limited.color.full_range = false;
    assert_eq!(
        factory().supports(&s),
        Ok(InputRequirements::Planes(limited))
    );
    // 37838 squared times 3/2 is the first even square past FFmpeg's signed length.
    for (w, h) in [
        (1, 2),
        (2, 1),
        (0, 2),
        (2, 0),
        (37_838, 37_838),
        (u32::MAX - 1, u32::MAX - 1),
    ] {
        assert_eq!(
            factory().supports(&source("", (w, h))),
            Err(Refusal::Descriptor)
        );
    }
    assert!(factory().supports(&source("", (37_836, 37_836))).is_ok());
    #[cfg(not(windows))]
    {
        s.decode_path = DecodePath::D3d11va;
        assert_eq!(factory().supports(&s), Err(Refusal::Transport));
    }
}

#[test]
fn unavailable_named_device_never_falls_back_to_software() {
    let (mut s, _) = reference(TINY_H264);
    let c = live();
    let mut software = factory().open(&s, &context(1), &c).unwrap();
    get(&mut *software, 0, &c);
    for device in ["absent-render-node", "node\0suffix"] {
        s.decode_path = DecodePath::Vaapi {
            device: device.into(),
        };
        assert!(matches!(
            factory().open(&s, &context(1), &c),
            Err(OpenError::Failed(SourceError {
                phase: SourcePhase::Open,
                kind: SourceFailureKind::Negotiation,
                ..
            }))
        ));
    }
}

#[test]
fn open_honours_interruption_but_preserves_an_actual_error() {
    let (mut s, _) = reference(TINY_H264);
    let (c, stop) = Cancel::standalone().unwrap();
    let mut src = factory().open(&s, &context(1), &live()).unwrap();
    stop.cancel();
    assert!(matches!(
        factory().open(&s, &context(1), &c),
        Err(OpenError::Cancelled)
    ));
    assert!(matches!(
        src.frame_at_or_before(0, &c, &mut DecodeWork::default()),
        Ok(Decode::Cancelled)
    ));
    get(&mut *src, 0, &live());
    s.path = "bad\0path".into();
    assert!(matches!(
        factory().open(&s, &context(1), &c),
        Err(OpenError::Failed(SourceError {
            phase: SourcePhase::Open,
            kind: SourceFailureKind::Io,
            ..
        }))
    ));
}

#[test]
fn software_thread_count_reaches_the_codec_and_priming_is_excluded() {
    let (s, frames) = reference(TINY_H264);
    let token = live();
    for threads in [1, 2, 8, stream::MAX_SOFTWARE_THREADS] {
        let f = factory();
        let decoder = f.decoder(&s, &context(threads), &token).unwrap();
        assert_eq!(decoder.stream.info().thread_count, threads as usize);
        let mut src = f.open(&s, &context(threads), &token).unwrap();
        let mut stream = decoder.stream;
        stream.take_work();
        let t = frames[0].pts_us;
        let stream_token = predicate(&token);
        let stream::Landing::Frame(landing) = stream.seek_at_or_before(t, &stream_token).unwrap()
        else {
            panic!()
        };
        assert_eq!(landing.pts_us(), t);
        assert!(stream.next_frame(&stream_token).unwrap().unwrap().pts_us() > t);
        let spent = stream.take_work();
        let (_, work) = get(&mut *src, t, &token);
        assert_eq!(
            (work.seek_attempts, work.frames_decoded),
            (spent.seek_attempts, spent.frames_decoded)
        );
    }
}

#[test]
fn mismatched_extent_or_layout_is_rejected_before_selection() {
    let (mut s, _) = reference(TINY_H264);
    let c = live();
    let planes = factory().decoder(&s, &context(1), &c).unwrap();
    let other = Stream::open(
        TINY_H264,
        DecodeAccel::Software,
        SwOutFormat::I420p10,
        PlaneColor::BT709_LIMITED,
        1,
        &predicate(&c),
    )
    .unwrap();
    assert!(matches!(
        Planes::checked(other, planes.desc, planes.bridge),
        Err(OpenError::Failed(SourceError {
            phase: SourcePhase::Open,
            kind: SourceFailureKind::Descriptor,
            ..
        }))
    ));
    s.width += 2;
    assert!(matches!(
        factory().open(&s, &context(1), &c),
        Err(OpenError::Failed(SourceError {
            phase: SourcePhase::Open,
            kind: SourceFailureKind::Descriptor,
            ..
        }))
    ));
}

#[test]
fn packed_layout_extent_and_length_are_checked_and_the_buffer_moves() {
    let (s, mut frames) = reference(TINY_H264);
    let planes = factory().decoder(&s, &context(1), &live()).unwrap();
    for i in 0..5 {
        let mut f = frames.pop().unwrap();
        match i {
            0 => f.width += 2,
            1 => f.height += 2,
            2 => f.format = SwOutFormat::I420p10,
            3 => f.data.push(0),
            _ => {
                f.data.pop();
            }
        }
        assert!(matches!(
            planes.pixels(f),
            Err(Error::Failed {
                operation: Operation::Convert,
                kind: Kind::Descriptor,
                ..
            })
        ));
    }
    let f = frames.pop().unwrap();
    let ptr = f.data.as_ptr();
    let result = planes.pixels(f).unwrap();
    assert!(matches!(result,Pixels::Planes(data) if data.as_ptr()==ptr));
}

#[test]
fn phase_diagnosis_and_provider_detail_are_independent() {
    use SourceFailureKind as K;
    use SourcePhase as P;
    for (operation, phase) in [
        (Operation::Open, P::Open),
        (Operation::Probe, P::Open),
        (Operation::Read, P::Receive),
        (Operation::Decode, P::Receive),
        (Operation::Transfer, P::Transfer),
        (Operation::Convert, P::Convert),
        (Operation::Seek, P::Seek),
    ] {
        for (kind, expected) in [
            (Kind::Io, K::Io),
            (Kind::InvalidPath, K::Io),
            (Kind::Decode, K::Decode),
            (Kind::UnorderedPresentationTime, K::Decode),
            (Kind::UnverifiedLanding, K::Decode),
            (Kind::Negotiation, K::Negotiation),
            (Kind::Surface, K::Surface),
            (Kind::Descriptor, K::Descriptor),
            (Kind::InvalidDevice, K::Negotiation),
        ] {
            let detail = format!("{operation:?}/{kind:?}");
            let StorageError::Failed(e) = storage_error(Error::Failed {
                operation,
                kind,
                detail: detail.clone(),
            }) else {
                panic!()
            };
            assert_eq!((e.phase, e.kind, e.message), (phase, expected, detail));
        }
    }
}

#[test]
fn real_seek_and_walk_resume_at_every_cancellation_poll() {
    let (s, frames) = reference(TINY_H264);
    let expected = &frames[frames.len() / 2];
    let target = expected.pts_us;
    let token = live();
    for threads in [1, 2, 8] {
        let (_, fresh) = get(
            &mut *factory().open(&s, &context(threads), &token).unwrap(),
            target,
            &token,
        );
        assert!(
            fresh.frames_decoded > 2,
            "fixture must require a walk after landing"
        );
        let mut resumed_walk = false;
        for k in 1.. {
            let mut planes = factory().decoder(&s, &context(threads), &token).unwrap();
            let (c, handle) = Cancel::standalone().unwrap();
            let polls = AtomicUsize::new(0);
            let stop = planes.bridge.poll.clone();
            let cancel: stream::Cancel = Arc::new(move || {
                if polls.fetch_add(1, Ordering::Relaxed) + 1 == k {
                    handle.cancel();
                }
                stop()
            });
            let mut w = DecodeWork::default();
            planes.bridge.poll = cancel;
            let mut src = planes.into_cursor(SeekPolicy::default());
            let result = src.frame_at_or_before(target, &c, &mut w).unwrap();
            if !c.is_cancelled() {
                assert!(matches!(result, Decode::Frame(_)));
                break;
            }
            assert!(matches!(result, Decode::Cancelled), "poll {k}");
            let (f, more) = get(&mut src, target, &token);
            assert_eq!(f.pts_us, target);
            assert!(**bytes(&f) == expected.data);
            if more.seek_attempts == 0 {
                resumed_walk |= w.frames_decoded > 1 && w.frames_decoded < fresh.frames_decoded;
                assert_eq!(w.frames_decoded + more.frames_decoded, fresh.frames_decoded);
            } else {
                assert_eq!(more, fresh);
            }
        }
        assert!(resumed_walk);
    }
}

// The shipped rule's bounds and fold exist only where the shipped GPU lane does.
#[cfg(windows)]
#[test]
fn default_seek_policy_is_the_shipped_lanes_rule() {
    use weftcut_media::gop::{MAX_RESYNC_US, MIN_RESYNC_US, SEEK_FORWARD_THRESHOLD_US};
    // `gop::fold_key_interval` weights history three to one.
    let shipped = SeekPolicy::new(
        SEEK_FORWARD_THRESHOLD_US.unsigned_abs(),
        MIN_RESYNC_US.unsigned_abs(),
        MAX_RESYNC_US.unsigned_abs(),
        3,
    );
    assert_eq!(Some(SeekPolicy::default()), shipped);
}

#[test]
fn factory_policy_and_decoder_keys_control_real_forward_seeks() {
    let (s, frames) = reference(TS_25);
    let token = live();
    let target = frames[3].pts_us;
    let f = DecoderFactory::new(SeekPolicy::new(0, 0, u64::MAX, 0).unwrap());
    for threads in [1, 2, 8] {
        let mut src = f.open(&s, &context(threads), &token).unwrap();
        get(&mut *src, frames[0].pts_us, &token);
        assert!(get(&mut *src, target, &token).1.seek_attempts > 0);
        let mut decoder = f.decoder(&s, &context(threads), &token).unwrap();
        let mut keys = Vec::new();
        while let Some(frame) = decoder.stream.next_frame(&predicate(&token)).unwrap() {
            if frame.is_key() {
                keys.push(frame.pts_us());
            }
        }
        let mut src = f.open(&s, &context(threads), &token).unwrap();
        for frame in frames.iter().take_while(|f| f.pts_us < keys[1]) {
            get(&mut *src, frame.pts_us, &token);
        }
        let inside = keys[1] + (keys[1] - keys[0]) / 2;
        assert_eq!(get(&mut *src, inside, &token).1.seek_attempts, 0);
    }
}

#[test]
fn unpositioned_provider_error_is_a_seek_descriptor_failure() {
    let error = storage_error(Error::Failed {
        operation: Operation::Seek,
        kind: Kind::NeedsSeek,
        detail: "seek before use".into(),
    });
    let StorageError::Failed(e) = error else {
        panic!()
    };
    assert_eq!(
        (e.phase, e.kind),
        (SourcePhase::Seek, SourceFailureKind::Descriptor)
    );
    assert!(e.message.contains("unpositioned") && e.message.contains("seek before use"));
}

#[test]
fn real_index_vetoes_only_a_jump_without_an_intervening_key() {
    let (s, frames) = reference(TINY_HEVC_OPEN_GOP);
    let token = live();
    let f = DecoderFactory::new(SeekPolicy::new(0, 0, 0, 0).unwrap());
    for threads in [1, 2, 8] {
        let mut decoder = f.decoder(&s, &context(threads), &token).unwrap();
        let mut keys = Vec::new();
        let live = predicate(&token);
        while let Some(frame) = decoder.stream.next_frame(&live).unwrap() {
            if frame.is_key() {
                keys.push(frame.pts_us());
            }
        }
        let frontier = frames[1].pts_us;
        for veto in [true, false] {
            let target = frames
                .iter()
                .skip(2)
                .map(|f| f.pts_us)
                .find(|&t| {
                    let has_key = keys.iter().any(|&k| k > frontier && k <= t);
                    has_key != veto && decoder.stream.no_key_ahead(frontier, t) == veto
                })
                .expect("indexed fixture must cover both decisions");
            let mut src = f.open(&s, &context(threads), &token).unwrap();
            get(&mut *src, frames[0].pts_us, &token);
            let (_, w) = get(&mut *src, target, &token);
            assert_eq!(w.seek_vetoes, u64::from(veto));
            assert_eq!(w.seek_attempts > 0, !veto);
        }
    }
}

#[test]
fn rgb_input_is_packed_using_the_declared_matrix_and_range() {
    let mut ppm = b"P6\n64 48\n255\n".to_vec();
    ppm.extend([255, 0, 0].repeat(64 * 48));
    let file = Cut::write(&ppm, "ppm");
    let mut s = source(file.0.to_str().unwrap(), (64, 48));
    let token = live();
    let mut reds = Vec::new();
    for (matrix, full_range) in [
        (Matrix::Smpte170m, true),
        (Matrix::Bt709, true),
        (Matrix::Smpte170m, false),
    ] {
        (s.matrix, s.full_range) = (matrix, full_range);
        let mut planes = factory().decoder(&s, &context(1), &token).unwrap();
        let frame = planes.next_frame(&token).unwrap().unwrap();
        let result = planes.materialise(&frame.handle, &token).unwrap();
        match result {
            Pixels::Planes(data) => reds.push(data[0]),
            #[cfg(windows)]
            Pixels::Shared => panic!(),
        }
    }
    assert!(
        reds[0] > reds[1],
        "the red luma coefficient is larger in BT.601"
    );
    assert!(
        reds[2] > reds[0],
        "limited range lifts a dark luma above its full-range code"
    );
}

#[test]
fn bridge_uses_only_the_active_token_and_reuses_its_predicate() {
    let mut bridge = Bridge::new();
    let poll = bridge.poll.clone();
    let (c, stop) = Cancel::standalone().unwrap();
    bridge.run(&c, |active| {
        assert!(Arc::ptr_eq(active, &poll));
        assert!(!active());
        stop.cancel();
        assert!(active());
    });
    assert!(bridge.current.lock().unwrap().is_none());
    // Between operations no token could interrupt a blocked read, so the predicate says stop.
    assert!(poll());
    bridge.run(&live(), |active| {
        assert!(Arc::ptr_eq(active, &poll));
        assert!(!active());
    });
}

mod depth;
#[cfg(windows)]
mod shared;
