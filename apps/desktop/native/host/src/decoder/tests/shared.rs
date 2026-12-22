use super::*;
use std::{os::windows::io::AsRawHandle, sync::mpsc, time::Duration};
use weftcut_media::stream::test_support::{adapters, with_shared_key};

fn gpu() -> Option<OpenContext> {
    let mut context = OpenContext::default();
    context.adapter_luid = adapters()
        .into_iter()
        .find_map(|(id, software)| (!software).then_some(id));
    if context.adapter_luid.is_none() {
        weftcut_d3d::test_support::skip_without_hardware("D3D11 hardware adapter");
        return None;
    }
    Some(context)
}

fn hardware(path: &str) -> Source {
    let (mut s, _) = reference(path);
    s.decode_path = DecodePath::D3d11va;
    s
}

#[test]
fn only_d3d11va_declares_opaque_shared_rgb_without_opening_media() {
    let mut s = source("absent.mp4", (80, 42));
    for path in [
        DecodePath::Software,
        DecodePath::Nvdec,
        DecodePath::Vaapi {
            device: "node".into(),
        },
        DecodePath::VideoToolbox,
    ] {
        s.decode_path = path;
        assert_eq!(
            factory().supports(&s, Transport::SharedD3d11),
            Err(Refusal::Transport)
        );
    }
    s.decode_path = DecodePath::D3d11va;
    assert_eq!(
        factory().supports(&s, Transport::Planes),
        Err(Refusal::Transport)
    );
    assert_eq!(
        factory().supports(&s, Transport::SharedD3d11),
        Ok(InputRequirements::Shared {
            size: (80, 42),
            color: ColorDesc {
                alpha: Alpha::Opaque,
                ..ColorDesc::RGBA8_PREMULTIPLIED
            },
        })
    );
    for size in [(0, 2), (2, 0), (3, 4), (4, 3)] {
        (s.width, s.height) = size;
        assert_eq!(
            factory().supports(&s, Transport::SharedD3d11),
            Err(Refusal::Descriptor)
        );
    }
}

fn refused(s: &Source, context: &OpenContext, kind: SourceFailureKind) -> String {
    let Err(OpenError::Failed(e)) = factory().open(s, context, &live()) else {
        panic!("expected open failure")
    };
    assert_eq!(
        (e.phase, e.kind),
        (SourcePhase::Open, kind),
        "{}",
        e.message
    );
    e.message
}

#[test]
fn shared_open_requires_the_named_adapter_and_the_declared_nv12_extent() {
    let mut s = hardware(TINY_H264);
    let mut missing = OpenContext::default();
    refused(&s, &missing, SourceFailureKind::Negotiation);
    missing.adapter_luid = Some("absent".into());
    refused(&s, &missing, SourceFailureKind::Negotiation);
    let Some(context) = gpu() else { return };
    let (c, stop) = Cancel::standalone().unwrap();
    stop.cancel();
    assert!(matches!(
        factory().open(&s, &context, &c),
        Err(OpenError::Cancelled)
    ));
    let src = factory().open(&s, &context, &live()).unwrap();
    let Input::Shared {
        adapter_luid,
        size,
        color,
        ..
    } = src.input()
    else {
        panic!()
    };
    assert_eq!(Some(adapter_luid), context.adapter_luid.as_ref());
    assert_eq!(
        factory().supports(&s, Transport::SharedD3d11),
        Ok(InputRequirements::Shared {
            size: *size,
            color: *color
        })
    );
    s.width += 2;
    refused(&s, &context, SourceFailureKind::Descriptor);
    let message = refused(
        &hardware(TINY_HEVC10),
        &context,
        SourceFailureKind::Negotiation,
    );
    assert!(message.contains("P010"), "{message}");
}

#[test]
fn shared_selection_resumes_at_every_stream_interruption() {
    let Some(context) = gpu() else { return };
    let (mut s, frames) = reference(TINY_H264);
    s.decode_path = DecodePath::D3d11va;
    let t = frames[frames.len() / 2].pts_us;
    let token = live();
    let (_, fresh) = get(
        &mut *factory().open(&s, &context, &token).unwrap(),
        t,
        &token,
    );
    assert!(fresh.frames_decoded > 2);
    let mut resumed = false;
    for k in 1.. {
        let (mut shared, input) = shared_decoder(&s, &context, &token).unwrap();
        let (c, stop) = Cancel::standalone().unwrap();
        let poll = shared.bridge.poll.clone();
        let polls = AtomicUsize::new(0);
        shared.bridge.poll = Arc::new(move || {
            if polls.fetch_add(1, Ordering::Relaxed) + 1 == k {
                stop.cancel();
            }
            poll()
        });
        let mut cursor = Cursor::new(shared, input, SeekPolicy::default());
        let mut work = DecodeWork::default();
        let result = cursor.frame_at_or_before(t, &c, &mut work).unwrap();
        if !c.is_cancelled() {
            assert!(matches!(result, Decode::Frame(f) if f.pts_us == t));
            break;
        }
        assert!(matches!(result, Decode::Cancelled));
        let (f, more) = get(&mut cursor, t, &token);
        assert!(matches!(f.pixels, Pixels::Shared));
        assert_eq!(f.pts_us, t);
        if more.seek_attempts == 0 {
            resumed |= work.frames_decoded > 1 && work.frames_decoded < fresh.frames_decoded;
            assert_eq!(
                work.frames_decoded + more.frames_decoded,
                fresh.frames_decoded
            );
        } else {
            assert_eq!(more, fresh);
        }
    }
    assert!(resumed);
}

#[test]
fn repeat_needs_no_key_and_a_contended_write_cancels_without_losing_the_selection() {
    let Some(context) = gpu() else { return };
    let (mut s, frames) = reference(TINY_H264);
    s.decode_path = DecodePath::D3d11va;
    let token = live();
    let (mut shared, input) = shared_decoder(&s, &context, &token).unwrap();
    let Input::Shared {
        handle,
        adapter_luid,
        ..
    } = &input
    else {
        panic!()
    };
    let original = handle.as_raw_handle();
    let duplicate = handle.try_clone().unwrap();
    let id = adapter_luid.clone();
    let (held, acquired) = mpsc::channel();
    let (release, end) = mpsc::channel();
    let limit = Duration::from_secs(30);

    // Measure polls to the next selection without contention. A retry
    // after a key timeout must poll the active token again.
    let polls = Arc::new(AtomicUsize::new(0));
    let stop_at = Arc::new(AtomicUsize::new(usize::MAX));
    let (c, stop) = Cancel::standalone().unwrap();
    let count = polls.clone();
    let at = stop_at.clone();
    let poll = shared.bridge.poll.clone();
    shared.bridge.poll = Arc::new(move || {
        if count.fetch_add(1, Ordering::Relaxed) >= at.load(Ordering::Relaxed) {
            stop.cancel();
        }
        poll()
    });
    let mut cursor = Cursor::new(shared, input, SeekPolicy::default());
    let (first, _) = get(&mut cursor, frames[0].pts_us, &token);
    let t = frames[1].pts_us;
    polls.store(0, Ordering::Relaxed);
    let (_, normal) = get(&mut cursor, t, &token);
    let before_wait = polls.load(Ordering::Relaxed);
    let (again, _) = get(&mut cursor, frames[0].pts_us, &token);
    assert!(again.content > first.content);
    let reader = std::thread::spawn(move || {
        with_shared_key(&id, &duplicate, || {
            held.send(()).unwrap();
            end.recv_timeout(limit)
                .expect("writer did not finish under contention");
        });
    });
    acquired.recv_timeout(limit).unwrap();
    polls.store(0, Ordering::Relaxed);
    let (repeat, spent) = get(&mut cursor, frames[0].pts_us, &token);
    assert_eq!(repeat.content, again.content);
    assert_eq!(spent, DecodeWork::default());
    assert_eq!(polls.load(Ordering::Relaxed), 0);
    stop_at.store(before_wait, Ordering::Relaxed);
    let mut work = DecodeWork::default();
    let result = cursor.frame_at_or_before(t, &c, &mut work);
    release.send(()).unwrap();
    reader.join().unwrap();
    assert!(matches!(result, Ok(Decode::Cancelled)) && c.is_cancelled());
    assert_eq!(work, normal);
    let (next, resumed) = get(&mut cursor, t, &token);
    assert_eq!(next.pts_us, t);
    assert_eq!(resumed, DecodeWork::default());
    assert!(next.content > repeat.content);
    assert!(
        matches!(cursor.input(), Input::Shared { handle, .. } if handle.as_raw_handle() == original)
    );
}

mod render;
