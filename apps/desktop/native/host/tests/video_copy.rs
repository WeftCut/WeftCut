//! Compare the portable frame copy and native texture import against CPU pixels.

use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use weftcut_color::{Alpha, ColorChain, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_engine::video::{Backend, Budget, OutputFormat, Renderer};
use weftcut_host::frame_source::FfmpegFrameSourceFactory;
#[cfg(windows)]
use weftcut_host::frame_source::SharedFrameSourceFactory;
use weftcut_media::software::{
    DecodeAccel, OutScale, PlaneColor, SwFrame, SwOutFormat, SwVideoStream,
};
use weftcut_playback::Session;
use weftcut_video::{
    compositor::{wgpu::*, Compositor},
    DecodePath, FrameDesc, PlaneLayout, Snapshot, Source,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn snapshot() -> Arc<Snapshot> {
    snapshot_with_path(DecodePath::Software)
}

fn snapshot_with_path(decode_path: DecodePath) -> Arc<Snapshot> {
    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    project["media_pool"]["bars"]["decode_path"] = match decode_path {
        DecodePath::Software => json!({"lane":"sw"}),
        DecodePath::D3d11va => json!({"lane":"d3d11va"}),
        DecodePath::Nvdec => json!({"lane":"nvdec"}),
        DecodePath::Vaapi { device } => json!({"lane":"vaapi","device":device}),
        DecodePath::VideoToolbox => json!({"lane":"videotoolbox"}),
    };
    let layers = project["compositions"]["timeline"]["tracks"][0]["layers"]
        .as_array_mut()
        .unwrap();
    let mut cut = layers[0].clone();
    cut["id"] = json!("translucent");
    cut["t_start_us"] = json!(500_000);
    cut["t_end_us"] = json!(1_000_000);
    cut["params"]["opacity"]["value"] = json!(0.5);
    layers.push(cut);
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/media/tiny.mp4");
    Arc::new(weftcut_host::plan_project(&project, |_| Ok(path.clone())).unwrap())
}

#[cfg(not(windows))]
#[allow(clippy::disallowed_methods)]
fn test_decode_path() -> Option<DecodePath> {
    match std::env::var("WEFTCUT_TEST_DECODE_PATH").ok()?.as_str() {
        "sw" => Some(DecodePath::Software),
        "d3d11va" => Some(DecodePath::D3d11va),
        "nvdec" => Some(DecodePath::Nvdec),
        path if path.starts_with("vaapi:") => Some(DecodePath::Vaapi {
            device: path[6..].into(),
        }),
        "videotoolbox" => Some(DecodePath::VideoToolbox),
        _ => None,
    }
}

fn ycbcr(matrix: Matrix, primaries: Primaries, full_range: bool, bits: u8) -> ColorDesc {
    ColorDesc {
        primaries,
        transfer: Transfer::Bt1886,
        encoding: Encoding::YCbCr(matrix),
        full_range,
        bits: Some(bits),
        alpha: Alpha::Opaque,
    }
}

fn desc(source: &Source) -> FrameDesc {
    FrameDesc {
        size: (source.width, source.height),
        layout: PlaneLayout::Nv12,
        color: ycbcr(source.matrix, source.primaries, source.full_range, 8),
    }
}

/// The picture in working values, from the f64 chain on the planes' own codes.
fn reference(frame: FrameDesc, data: &[u8]) -> Vec<f64> {
    let chain = ColorChain::new(frame.color, ColorDesc::WORKING).unwrap();
    let (width, height) = (frame.size.0 as usize, frame.size.1 as usize);
    let luma = width * height;
    let code = |i: usize| match frame.layout {
        PlaneLayout::Nv12 => f64::from(data[i]),
        PlaneLayout::I420p10 => f64::from(u16::from_le_bytes([data[2 * i], data[2 * i + 1]])),
    };
    let pixel = |i: usize| {
        let chroma = (i / width / 2) * (width / 2) + i % width / 2;
        let (cb, cr) = match frame.layout {
            PlaneLayout::Nv12 => (luma + 2 * chroma, luma + 2 * chroma + 1),
            PlaneLayout::I420p10 => (luma + chroma, luma + luma / 4 + chroma),
        };
        chain.evaluate([code(i), code(cb), code(cr), 1.])
    };
    (0..luma).flat_map(pixel).collect()
}

fn rgba(source: &Source, frame: &SwFrame) -> Vec<u8> {
    let working = reference(desc(source), &frame.data);
    working.iter().map(|v| (v * 255.).round() as u8).collect()
}

fn check_pixels(actual: &[u8], expected: &[u8], tolerance: u8, position_us: i64) {
    assert_eq!(actual.len(), expected.len());
    if let Some(i) = actual
        .iter()
        .zip(expected)
        .position(|(a, b)| a.abs_diff(*b) > tolerance)
    {
        let offset = i / 4 * 4;
        panic!(
            "at {position_us} us, pixel {} is {:?}, expected {:?}",
            i / 4,
            &actual[offset..offset + 4],
            &expected[offset..offset + 4]
        );
    }
}

fn open(source: &Source) -> Result<SwVideoStream> {
    let accel = match &source.decode_path {
        DecodePath::Software => DecodeAccel::Software,
        DecodePath::Nvdec => DecodeAccel::Nvdec,
        DecodePath::Vaapi { device } => DecodeAccel::Vaapi {
            device: device.clone(),
        },
        DecodePath::VideoToolbox => DecodeAccel::VideoToolbox,
        DecodePath::D3d11va => return Err("D3D11VA does not use the copy decoder".into()),
    };
    Ok(SwVideoStream::open_with_accel(
        source.path.to_str().unwrap(),
        SwOutFormat::Nv12,
        accel,
        OutScale::FULL,
        PlaneColor::new(source.matrix, source.full_range),
    )?)
}

fn check_frames(
    gpu: &mut Compositor,
    snapshot: &Arc<Snapshot>,
    decode_path: DecodePath,
) -> Result<()> {
    let session = Session::new(snapshot.clone(), snapshot.grid());
    eprintln!("decode {decode_path:?}");
    let clip = &snapshot.clips()[0];
    let mut source = clip.source.clone();
    source.decode_path = decode_path;
    let source = &source;
    let mut decoder = open(source)?;
    let input = gpu.plane_input(desc(source))?;
    gpu.configure(snapshot)?;
    let mut first = Vec::new();
    for t in [0, 33_333, 500_000, 1_000_000, 0] {
        let t = session.inspect(t).position_us;
        let Some((_, _, source_us)) = snapshot.active(t).next() else {
            assert_eq!(t, 1_000_000);
            gpu.draw(snapshot, t, |_| None)?;
            check_pixels(&gpu.read_rgba()?, &vec![0; first.len()], 0, t);
            continue;
        };
        let frame = if source_us == 0 {
            decoder.seek_at_or_before(0, || false)?
        } else {
            decoder.next_frame()?
        }
        .ok_or("no decoded frame")?;
        assert_eq!(frame.pts_us, source_us);
        assert_eq!((frame.width, frame.height), snapshot.size());
        let pixels = rgba(source, &frame);
        if first.is_empty() {
            assert!(pixels.as_chunks::<4>().0.iter().any(|p| p[0] != p[1]));
            first = pixels.clone();
        }
        assert_eq!(first == pixels, source_us == 0);
        gpu.upload(&input, &frame.data)?;
        gpu.draw(snapshot, t, |_| Some(input.texture()))?;
        if t == 500_000 {
            // Half of an odd value lies between two code values.
            let half: Vec<_> = pixels.iter().map(|v| v.div_ceil(2)).collect();
            check_pixels(&gpu.read_rgba()?, &half, 1, t);
        } else {
            check_pixels(&gpu.read_rgba()?, &pixels, 1, t);
        }
    }
    Ok(())
}

// Neither leaves a decoded value on an eight-bit code.
const RAMP_OPACITY: f64 = 0.3;
const COVER_ALPHA: u8 = 51;

fn grouped_ramp_snapshot() -> Arc<Snapshot> {
    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    let original = project["compositions"]["timeline"].clone();
    project["compositions"]["inner"] = original.clone();
    project["compositions"]["inner"]["tracks"][0]["layers"][0]["params"]["opacity"]["value"] =
        json!(RAMP_OPACITY);
    let root = &mut project["compositions"]["timeline"];
    let mut group = original["tracks"][0]["layers"][0].clone();
    group["id"] = json!("group");
    group["params"]["kind"] = json!("CompositionRef");
    group["params"]["composition"] = json!("inner");
    root["tracks"] = json!([
        {"enabled":true,"layers":[group]},
        {"enabled":true,"layers":[{
            "enabled":true,"id":"cover","t_start_us":0,"t_end_us":2_000_000,
            "params":{"kind":"Color","width":320,"height":240,
            "color":{"mode":"Static","value":{"r":255,"g":255,"b":255,"a":COVER_ALPHA}}}
        }]}
    ]);
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/media/tiny.mp4");
    Arc::new(weftcut_host::plan_project(&project, |_| Ok(path.clone())).unwrap())
}

/// Finite values only, which is all a picture holds.
fn half_to_f64(bits: u16) -> f64 {
    let sign = if bits >> 15 == 0 { 1. } else { -1. };
    let fraction = f64::from(bits & 0x3ff) / 1024.;
    match i32::from(bits >> 10 & 0x1f) {
        0 => sign * fraction * 2f64.powi(-14),
        exponent => sign * (1. + fraction) * 2f64.powi(exponent - 15),
    }
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn composition_through_a_group_rounds_only_at_the_output() -> Result<()> {
    let snapshot = grouped_ramp_snapshot();
    let source = &snapshot.clips()[0].source;
    let mut software_source = source.clone();
    software_source.decode_path = DecodePath::Software;
    let mut decoder = open(&software_source)?;
    let frame = decoder.next_frame()?.ok_or("no decoded frame")?;
    let backend = test_backend();
    let mut budget = Budget::quote(&snapshot, &backend, 1)?;
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        backend,
        OutputFormat::Working,
    )?;
    let session = Session::new(snapshot.clone(), snapshot.grid());
    let picture = renderer
        .render(&session.inspect(0), || false)?
        .ok_or("cancelled")?;
    let working = picture.read_working()?;
    let decoded = reference(desc(source), &frame.data);
    assert_eq!(working.len(), decoded.len());
    let cover = f64::from(COVER_ALPHA) / 255.;
    for (i, (&actual, &below)) in working.iter().zip(&decoded).enumerate() {
        let expected = cover + below * RAMP_OPACITY * (1. - cover);
        // Rounding to eight bits anywhere on the way costs up to 0.4 of a step.
        let steps = (half_to_f64(actual) - expected).abs() * 255.;
        assert!(steps < 0.25, "sample {i} is {steps} code values off");
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn linux_copyback(snapshot: &Snapshot) -> Result<Vec<DecodePath>> {
    let lanes = requested_linux_lanes();
    let source = &snapshot.clips()[0].source;
    for lane in &lanes {
        let mut sw = source.clone();
        sw.decode_path = DecodePath::Software;
        let mut hardware_source = source.clone();
        hardware_source.decode_path = lane.clone();
        let mut reference = open(&sw)?;
        let mut hardware = open(&hardware_source)?;
        let mut frames = 0;
        while let Some(expected) = reference.next_frame()? {
            let actual = hardware.next_frame()?.ok_or("early hardware EOF")?;
            assert_eq!(actual.pts_us, expected.pts_us, "{lane:?} frame {frames}");
            assert_eq!(
                (actual.width, actual.height),
                (expected.width, expected.height)
            );
            assert!(
                actual.data == expected.data,
                "{lane:?} NV12 mismatch at {} us",
                actual.pts_us
            );
            frames += 1;
        }
        assert!(frames > 0 && hardware.next_frame()?.is_none());
        eprintln!("{lane:?} matched {frames} software frames");
    }
    Ok(lanes)
}

#[cfg(target_os = "linux")]
#[allow(clippy::disallowed_methods)]
fn requested_linux_lanes() -> Vec<DecodePath> {
    let mut lanes = Vec::new();
    if std::env::var("WEFTCUT_TEST_NVDEC").as_deref() == Ok("1") {
        lanes.push(DecodePath::Nvdec);
    }
    if let Ok(device) = std::env::var("WEFTCUT_TEST_VAAPI_DEVICE") {
        lanes.push(DecodePath::Vaapi { device });
    }
    lanes
}

/// Every device, or only the real ones where the run demands hardware.
fn devices() -> Vec<(Device, Queue)> {
    let adapters =
        pollster::block_on(weftcut_engine::video::instance().enumerate_adapters(Backends::PRIMARY));
    let require_hw = test_requires_hardware();
    let real = [DeviceType::IntegratedGpu, DeviceType::DiscreteGpu];
    let devices: Vec<_> = adapters
        .iter()
        .filter(|a| !require_hw || real.contains(&a.get_info().device_type))
        .map(|a| {
            let info = a.get_info();
            eprintln!("{:?} {:?} {}", info.backend, info.device_type, info.name);
            pollster::block_on(a.request_device(&Default::default())).unwrap()
        })
        .collect();
    assert!(!devices.is_empty(), "no eligible wgpu adapter");
    devices
}

#[allow(clippy::disallowed_methods)]
fn test_backend() -> Backend {
    Backend::new(
        Arc::new(FfmpegFrameSourceFactory),
        std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|value| value == "1"),
    )
}

fn test_requires_hardware() -> bool {
    std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|value| value == "1")
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn decoded_frames_survive_upload_composition_and_readback() -> Result<()> {
    let snapshot = snapshot();
    #[cfg(target_os = "linux")]
    let copyback = linux_copyback(&snapshot)?;
    for (device, queue) in devices() {
        let mut gpu = Compositor::new(device, queue, snapshot.size(), OutputFormat::Rgba8)?;
        check_frames(&mut gpu, &snapshot, DecodePath::Software)?;
        #[cfg(target_os = "macos")]
        check_frames(&mut gpu, &snapshot, DecodePath::VideoToolbox)?;
        #[cfg(target_os = "linux")]
        for lane in &copyback {
            check_frames(&mut gpu, &snapshot, lane.clone())?;
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter and D3D11VA on Windows"]
fn production_frames_match_the_software_reference() -> Result<()> {
    let snapshot = snapshot();
    #[cfg(windows)]
    let selected = snapshot_with_path(DecodePath::D3d11va);
    #[cfg(not(windows))]
    let selected = snapshot_with_path(test_decode_path().unwrap_or(DecodePath::Software));
    let session = Session::new(snapshot.clone(), snapshot.grid());
    let selected_session = Session::new(selected.clone(), selected.grid());
    let source = &snapshot.clips()[0].source;
    let mut decoder = open(source)?;
    let backend = test_backend();
    let mut budget = Budget::quote(&snapshot, &backend, 1)?;
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        backend,
        OutputFormat::Rgba8,
    )?;
    #[cfg(windows)]
    let backend = Backend::new(Arc::new(SharedFrameSourceFactory), false);
    #[cfg(not(windows))]
    let backend = test_backend();
    let mut other_budget = Budget::quote(&selected, &backend, 1)?;
    let mut other = Renderer::open(
        selected,
        &mut other_budget,
        None,
        backend,
        OutputFormat::Rgba8,
    )?;
    let end = snapshot.clips()[0].interval.end;
    let times: Vec<i64> = (0..)
        .map(|i| (i * 1_000_000 + 15) / 30)
        .take_while(|t| *t < end)
        .collect();
    for (i, &t) in times.iter().enumerate() {
        let frame = decoder.next_frame()?.ok_or("no decoded frame")?;
        let picture = renderer
            .render(&session.inspect(t), || false)?
            .ok_or("cancelled")?;
        assert_eq!(picture.selections[0].pts_us, frame.pts_us);
        let expected = rgba(source, &frame);
        check_pixels(&picture.read_rgba()?, &expected, 1, t);
        // Asked as playback asks: the decoder is given the following frame
        // while this picture is still being drawn.
        let mut playing = selected_session.inspect(t);
        playing.next_position_us = times.get(i + 1).copied();
        let second = other.render(&playing, || false)?.ok_or("cancelled")?;
        assert_eq!(second.selections[0].pts_us, frame.pts_us);
        check_pixels(&second.read_rgba()?, &expected, 1, t);
    }
    for t in [500_000, 1_000_000, 0] {
        let request = session.inspect(t);
        let expected = renderer.render(&request, || false)?.unwrap().read_rgba()?;
        let actual = other
            .render(&selected_session.inspect(t), || false)?
            .unwrap()
            .read_rgba()?;
        check_pixels(&actual, &expected, 1, t);
    }
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter and D3D11VA on Windows"]
fn a_render_after_an_interrupted_one_shows_the_frame_it_names() -> Result<()> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let snapshot = snapshot();
    #[cfg(windows)]
    let selected = snapshot_with_path(DecodePath::D3d11va);
    #[cfg(not(windows))]
    let selected = snapshot_with_path(test_decode_path().unwrap_or(DecodePath::Software));
    let session = Session::new(snapshot.clone(), snapshot.grid());
    let selected_session = Session::new(selected.clone(), selected.grid());
    let at = |frame: i64| (frame * 1_000_000 + 15) / 30;
    let (start, target, later) = (at(0), at(4), at(6));
    // An interrupted walk can stop on any frame up to its target; each of
    // them, asked for next, is where a source may still hold the wrong picture.
    let follow_ups: Vec<i64> = (0..=4).map(at).collect();
    let backend = test_backend();
    let mut budget = Budget::quote(&snapshot, &backend, 1)?;
    let mut reference = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        backend,
        OutputFormat::Rgba8,
    )?;
    let mut picture_at = |t: i64| -> Result<Vec<u8>> {
        let picture = reference
            .render(&session.inspect(t), || false)?
            .ok_or("cancelled")?;
        picture.read_rgba()
    };
    let expected_later = picture_at(later)?;
    let expected = follow_ups
        .iter()
        .map(|&t| picture_at(t))
        .collect::<Result<Vec<_>>>()?;
    let production = || -> Result<Backend> {
        #[cfg(windows)]
        return Ok(Backend::new(Arc::new(SharedFrameSourceFactory), false));
        #[cfg(not(windows))]
        Ok(test_backend())
    };
    let checks = Arc::new(AtomicUsize::new(0));
    {
        let backend = production()?;
        let mut budget = Budget::quote(&selected, &backend, 1)?;
        let mut renderer = Renderer::open(
            selected.clone(),
            &mut budget,
            None,
            backend,
            OutputFormat::Rgba8,
        )?;
        renderer
            .render(&selected_session.inspect(start), || false)?
            .ok_or("cancelled")?;
        let seen = checks.clone();
        renderer
            .render(&selected_session.inspect(target), move || {
                seen.fetch_add(1, Ordering::SeqCst);
                false
            })?
            .ok_or("cancelled")?;
    }
    let count = checks.load(Ordering::SeqCst);
    assert!(count > 0, "the walk consults its predicate");
    // The predicate trips at its n-th check, for every n the walk reaches.
    for trip in 1..=count {
        for (&follow_up, expected) in follow_ups.iter().zip(&expected) {
            let backend = production()?;
            let mut budget = Budget::quote(&selected, &backend, 1)?;
            let mut renderer = Renderer::open(
                selected.clone(),
                &mut budget,
                None,
                backend,
                OutputFormat::Rgba8,
            )?;
            renderer
                .render(&selected_session.inspect(start), || false)?
                .ok_or("cancelled")?;
            let seen = Arc::new(AtomicUsize::new(0));
            let _ = renderer
                .render(&selected_session.inspect(target), move || {
                    seen.fetch_add(1, Ordering::SeqCst) + 1 >= trip
                })?
                .is_some();
            for (t, expected) in [(follow_up, expected), (later, &expected_later)] {
                let picture = renderer
                    .render(&selected_session.inspect(t), || false)?
                    .ok_or("cancelled")?;
                check_pixels(&picture.read_rgba()?, expected, 1, t);
            }
        }
    }
    Ok(())
}
