use super::*;
use weftcut_media::software::{SwVideoStream, TINY_12, TINY_422, TINY_H264_HIGH10};

fn probed(path: &str, pix_fmt: &str, size: (u32, u32)) -> Source {
    let mut project: serde_json::Value =
        serde_json::from_str(include_str!("../../../../video/tests/snapshot.json")).unwrap();
    project["media_pool"]["bars"]["metadata"]["video"] = serde_json::json!({
        "width": size.0, "height": size.1, "pix_fmt": pix_fmt,
    });
    let scene =
        weftcut_project::describe(&project, &Default::default(), |_| Ok(path.into())).unwrap();
    let snapshot = weftcut_video::Snapshot::new(&scene).unwrap();
    (*snapshot.clips()[0].source).clone()
}

fn check(s: &Source, context: &OpenContext, format: SwOutFormat) {
    let mut reference = SwVideoStream::open_with_format(
        s.path.to_str().unwrap(),
        format,
        PlaneColor::new(s.matrix, s.full_range),
    )
    .unwrap();
    let token = live();
    let mut decoder = factory().open(s, context, &token).unwrap();
    #[allow(irrefutable_let_patterns)]
    let Input::Planes(desc) = decoder.input() else {
        panic!("expected planes")
    };
    let layout = match format {
        SwOutFormat::Nv12 => (PlaneLayout::Nv12, Some(8)),
        SwOutFormat::I420p10 => (PlaneLayout::I420p10, Some(10)),
    };
    assert_eq!((desc.layout, desc.color.bits), layout);
    assert_eq!(factory().supports(s), Ok(InputRequirements::Planes(*desc)));
    let mut any = false;
    while let Some(expected) = reference.next_frame().unwrap() {
        let (frame, _) = get(&mut *decoder, expected.pts_us, &token);
        assert_eq!(frame.pts_us, expected.pts_us);
        assert!(
            **bytes(&frame) == expected.data,
            "{:?} at {}",
            s.decode_path,
            frame.pts_us
        );
        any = true;
    }
    assert!(any);
}

#[test]
fn probed_depth_selects_the_declared_and_materialised_planes() {
    use SwOutFormat::*;
    for (path, name, size, format) in [
        (TINY_H264, "yuv420p", (192, 144), Nv12),
        (TINY_422, "yuv422p", (64, 48), Nv12),
        (TINY_H264_HIGH10, "yuv420p10le", (192, 144), I420p10),
        (TINY_HEVC10, "yuv420p10le", (192, 144), I420p10),
        (TINY_PRORES, "yuv422p10le", (320, 240), I420p10),
        (TINY_12, "yuv420p12le", (64, 16), I420p10),
    ] {
        let s = probed(path, name, size);
        for threads in [1, 2, 8] {
            check(&s, &context(threads), format);
        }
    }
}

#[test]
fn ten_bit_declaration_rejects_an_eight_bit_stream_or_packed_frame() {
    let s = probed(TINY_HEVC10, "yuv420p10le", (192, 144));
    let token = live();
    let planes = factory().decoder(&s, &context(1), &token).unwrap();
    let mut stream = Stream::open(
        TINY_HEVC10,
        DecodeAccel::Software,
        SwOutFormat::Nv12,
        PlaneColor::BT709_LIMITED,
        1,
        &predicate(&token),
    )
    .unwrap();
    let first = stream.next_frame(&predicate(&token)).unwrap().unwrap();
    let mut f = stream.materialise(&first, &predicate(&token)).unwrap();
    f.data.resize(192 * 144 * 3, 0);
    assert!(matches!(
        planes.pixels(f),
        Err(Error::Failed {
            kind: Kind::Descriptor,
            ..
        })
    ));
    assert!(matches!(
        Planes::checked(stream, planes.desc, planes.bridge),
        Err(OpenError::Failed(SourceError {
            kind: SourceFailureKind::Descriptor,
            ..
        }))
    ));
}

#[test]
fn packed_length_must_fit_ffmpeg_at_the_selected_depth() {
    let mut s = source("clip.mov", (2, (i32::MAX as u32 / 6) & !1));
    s.format.depth = BitDepth::Ten;
    assert!(factory().supports(&s).is_ok());
    s.height += 2;
    assert_eq!(factory().supports(&s), Err(Refusal::Descriptor));
    s.format.depth = BitDepth::Eight;
    assert!(factory().supports(&s).is_ok());
}

#[cfg(windows)]
#[test]
fn main10_d3d11va_copies_back_on_the_requested_adapter() {
    let mut s = probed(TINY_HEVC10, "yuv420p10le", (192, 144));
    s.decode_path = DecodePath::D3d11va;
    let mut context = context(1);
    context.adapter_luid = Some("absent".into());
    assert!(matches!(
        factory().open(&s, &context, &live()),
        Err(OpenError::Failed(SourceError {
            kind: SourceFailureKind::Negotiation,
            ..
        }))
    ));
    let Some(mut context) = shared::gpu() else {
        return;
    };
    let (planes, _) = d3d11_decoder(&s, &context, &live()).unwrap();
    assert!(planes.stream.info().surface_format.is_some());
    drop(planes);
    for threads in [1, stream::MAX_SOFTWARE_THREADS] {
        context.software_threads = threads;
        check(&s, &context, SwOutFormat::I420p10);
    }
}

#[test]
fn main10_copy_back_matches_software_on_each_requested_device() {
    let mut s = probed(TINY_HEVC10, "yuv420p10le", (192, 144));
    let mut lanes = Vec::new();
    #[cfg(target_os = "macos")]
    lanes.push(DecodePath::VideoToolbox);
    if std::env::var("WEFTCUT_TEST_NVDEC").as_deref() == Ok("1") {
        lanes.push(DecodePath::Nvdec);
    }
    if let Ok(device) = std::env::var("WEFTCUT_TEST_VAAPI_DEVICE") {
        lanes.push(DecodePath::Vaapi { device });
    }
    for lane in lanes {
        s.decode_path = lane;
        let decoder = factory().decoder(&s, &context(1), &live()).unwrap();
        assert!(decoder.stream.info().surface_format.is_some());
        drop(decoder);
        for threads in [1, stream::MAX_SOFTWARE_THREADS] {
            check(&s, &context(threads), SwOutFormat::I420p10);
        }
    }
}

#[cfg(windows)]
#[test]
fn hdr_tagged_nv12_bypasses_the_shared_sdr_conversion() {
    let Some(context) = shared::gpu() else { return };
    let mut s = probed(TINY_H264, "yuv420p", (192, 144));
    s.decode_path = DecodePath::D3d11va;
    for transfer in [Transfer::Pq, Transfer::Hlg] {
        s.transfer = transfer;
        assert_eq!(
            factory().supports(&s),
            Ok(InputRequirements::Planes(s.planes()))
        );
        check(&s, &context, SwOutFormat::Nv12);
    }
}
