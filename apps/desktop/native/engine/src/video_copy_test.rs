//! Compare the portable frame copy and native texture import against CPU pixels.

use crate::video::{Backend, Budget, OutputFormat, Renderer};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use weftcut_color::{Alpha, ColorChain, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_media::software::{
    DecodeAccel, OutScale, PlaneColor, SwFrame, SwOutFormat, SwVideoStream,
};
use weftcut_playback::Session;
use weftcut_video::{
    compositor::{wgpu::*, Compositor},
    FrameDesc, PlaneLayout, Snapshot, Source,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn snapshot() -> Arc<Snapshot> {
    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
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
    Arc::new(Snapshot::from_project(&project, |_| Ok(path.clone())).unwrap())
}

fn ycbcr(matrix: &str, primaries: &str, full_range: bool, bits: u8) -> ColorDesc {
    ColorDesc {
        primaries: Primaries::parse(primaries).unwrap(),
        transfer: Transfer::Bt1886,
        encoding: Encoding::YCbCr(Matrix::parse(matrix).unwrap()),
        full_range,
        bits: Some(bits),
        alpha: Alpha::Opaque,
    }
}

fn desc(source: &Source) -> FrameDesc {
    FrameDesc {
        size: (source.width, source.height),
        layout: PlaneLayout::Nv12,
        color: ycbcr(&source.matrix, &source.primaries, source.full_range, 8),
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

fn open(source: &Source, accel: DecodeAccel) -> Result<SwVideoStream> {
    Ok(SwVideoStream::open_with_accel(
        source.path.to_str().unwrap(),
        SwOutFormat::Nv12,
        accel,
        OutScale::FULL,
        PlaneColor::parse(&source.matrix, source.full_range)?,
    )?)
}

fn check_frames(gpu: &mut Compositor, snapshot: &Arc<Snapshot>, accel: DecodeAccel) -> Result<()> {
    let session = Session::new(snapshot.clone(), snapshot.grid());
    eprintln!("decode {accel:?}");
    let clip = &snapshot.clips()[0];
    let source = &clip.source;
    let mut decoder = open(source, accel)?;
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
    Arc::new(Snapshot::from_project(&project, |_| Ok(path.clone())).unwrap())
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
    let mut decoder = open(source, DecodeAccel::Software)?;
    let frame = decoder.next_frame()?.ok_or("no decoded frame")?;
    let backend = test_backend(DecodeAccel::Software);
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
fn linux_copyback(snapshot: &Snapshot) -> Result<Vec<DecodeAccel>> {
    let lanes = requested_linux_lanes();
    let source = &snapshot.clips()[0].source;
    for lane in &lanes {
        let mut reference = open(source, DecodeAccel::Software)?;
        let mut hardware = open(source, lane.clone())?;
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
fn requested_linux_lanes() -> Vec<DecodeAccel> {
    let mut lanes = Vec::new();
    if std::env::var("WEFTCUT_TEST_NVDEC").is_ok_and(|v| v == "1") {
        lanes.push(DecodeAccel::Nvdec);
    }
    if let Ok(device) = std::env::var("WEFTCUT_TEST_VAAPI_DEVICE") {
        lanes.push(DecodeAccel::Vaapi { device });
    }
    lanes
}

/// Every device, or only the real ones where the run demands hardware.
fn devices() -> Vec<(Device, Queue)> {
    let adapters =
        pollster::block_on(crate::video::instance().enumerate_adapters(Backends::PRIMARY));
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
fn test_backend(accel: DecodeAccel) -> Backend {
    Backend::Copy {
        accel,
        require_hw: std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|value| value == "1"),
    }
}

#[allow(clippy::disallowed_methods)]
fn configured_test_backend() -> Result<Backend> {
    let accel = weftcut_media::software::parse_decode_accel(
        std::env::var("WEFTCUT_VIDEO_DECODER").ok().as_deref(),
    )?;
    Ok(test_backend(accel))
}

fn test_requires_hardware() -> bool {
    match test_backend(DecodeAccel::Software) {
        Backend::Copy { require_hw, .. } => require_hw,
        #[cfg(windows)]
        Backend::Shared => false,
    }
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn decoded_frames_survive_upload_composition_and_readback() -> Result<()> {
    let snapshot = snapshot();
    #[cfg(target_os = "linux")]
    let copyback = linux_copyback(&snapshot)?;
    for (device, queue) in devices() {
        let mut gpu = Compositor::new(device, queue, snapshot.size(), OutputFormat::Rgba8)?;
        check_frames(&mut gpu, &snapshot, DecodeAccel::Software)?;
        #[cfg(target_os = "macos")]
        check_frames(&mut gpu, &snapshot, DecodeAccel::VideoToolbox)?;
        #[cfg(target_os = "linux")]
        for lane in &copyback {
            check_frames(&mut gpu, &snapshot, lane.clone())?;
        }
    }
    Ok(())
}

/// The snapshot's one layer, showing a synthetic picture of `size`.
fn synthetic(size: (u32, u32), scale: (f64, f64)) -> Snapshot {
    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    let video = &mut project["media_pool"]["bars"]["metadata"]["video"];
    video["width"] = json!(size.0);
    video["height"] = json!(size.1);
    let params = &mut project["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"];
    params["transform"]["scale_x"]["value"] = json!(scale.0);
    params["transform"]["scale_y"]["value"] = json!(scale.1);
    Snapshot::from_project(&project, |_| Ok("unread.mp4".into())).unwrap()
}

fn draw_planes(
    gpu: &mut Compositor,
    snapshot: &Snapshot,
    frame: FrameDesc,
    data: &[u8],
) -> Result<Vec<f64>> {
    let input = gpu.plane_input(frame)?;
    gpu.configure(snapshot)?;
    gpu.upload(&input, data)?;
    gpu.draw(snapshot, 0, |_| Some(input.texture()))?;
    Ok(gpu.read_working()?.into_iter().map(half_to_f64).collect())
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn plane_codes_of_either_depth_reach_the_working_picture() -> Result<()> {
    const WIDTH: usize = 320;
    const HEIGHT: usize = 240;
    const NEUTRAL_ROWS: usize = 8;
    let size = (WIDTH as u32, HEIGHT as u32);
    let snapshot = synthetic(size, (1., 1.));
    let colors = [
        ("bt709", "bt709"),
        ("smpte170m", "smpte170m"),
        ("bt470bg", "bt470bg"),
        ("bt2020-ncl", "bt2020"),
    ];
    for (device, queue) in devices() {
        let mut gpu = Compositor::new(device, queue, size, OutputFormat::Working)?;
        for (layout, bits) in [(PlaneLayout::Nv12, 8), (PlaneLayout::I420p10, 10)] {
            let codes = 1usize << bits;
            let chroma = |factor: usize, i: usize| {
                let neutral = i / (WIDTH / 2) < NEUTRAL_ROWS / 2;
                if neutral {
                    codes / 2
                } else {
                    i * factor % codes
                }
            };
            let luma = (0..WIDTH * HEIGHT).map(|i| i % codes);
            // Different factors, so swapped chroma planes cannot pass.
            let (cb, cr) = (|i| chroma(7, i), |i| chroma(13, i));
            let count = WIDTH * HEIGHT / 4;
            let data: Vec<u8> = match layout {
                PlaneLayout::Nv12 => luma
                    .chain((0..count).flat_map(|i| [cb(i), cr(i)]))
                    .map(|code| code as u8)
                    .collect(),
                PlaneLayout::I420p10 => luma
                    .chain((0..count).map(cb))
                    .chain((0..count).map(cr))
                    .flat_map(|code| (code as u16).to_le_bytes())
                    .collect(),
            };
            for (matrix, primaries) in colors {
                for full_range in [false, true] {
                    let color = ycbcr(matrix, primaries, full_range, bits);
                    let frame = FrameDesc {
                        size,
                        layout,
                        color,
                    };
                    let working = draw_planes(&mut gpu, &snapshot, frame, &data)?;
                    let expected = reference(frame, &data);
                    assert_eq!(working.len(), expected.len());
                    for (i, (got, want)) in working.iter().zip(&expected).enumerate() {
                        // Conversion and composition each write half floats,
                        // an eighth of a code value apart near white.
                        let off = (got - want).abs() * 255.;
                        assert!(off < 0.26, "{color:?} sample {i} is {off} code values off");
                    }
                    // Sampling noise alone can take 256 codes a little past 256.
                    let greys = working[..WIDTH * NEUTRAL_ROWS * 4].iter().step_by(4);
                    let greys: std::collections::BTreeSet<_> = greys.map(|v| v.to_bits()).collect();
                    assert!(bits == 8 || greys.len() > 512, "{} greys", greys.len());
                }
            }
        }
    }
    Ok(())
}

/// Two pixel columns on either side of a chroma edge, stretched over the canvas.
#[test]
#[ignore = "requires a wgpu adapter"]
fn a_scaled_layer_filters_converted_colour() -> Result<()> {
    let size = (4, 2);
    let snapshot = synthetic(size, (80., 120.));
    let frame = FrameDesc {
        size,
        layout: PlaneLayout::Nv12,
        color: ycbcr("bt709", "bt709", false, 8),
    };
    let data = [60, 60, 180, 180, 60, 60, 180, 180, 90, 160, 160, 90];
    let source = reference(frame, &data);
    for (device, queue) in devices() {
        let mut gpu = Compositor::new(device, queue, snapshot.size(), OutputFormat::Working)?;
        let working = draw_planes(&mut gpu, &snapshot, frame, &data)?;
        for x in 0..320 {
            let at = ((x as f64 + 0.5) / 80. - 0.5).clamp(0., 3.);
            let (left, part) = (at.floor() as usize, at.fract());
            for channel in 0..3 {
                let texel = |column: usize| source[column.min(3) * 4 + channel];
                let expected = texel(left) * (1. - part) + texel(left + 1) * part;
                let got = working[(120 * 320 + x) * 4 + channel];
                // A sampler may hold its weights in as few as eight bits.
                let off = (got - expected).abs() * 255.;
                assert!(off < 1., "column {x} channel {channel} is {off} off");
            }
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter and D3D11VA on Windows"]
fn production_frames_match_the_software_reference() -> Result<()> {
    let snapshot = snapshot();
    let session = Session::new(snapshot.clone(), snapshot.grid());
    let source = &snapshot.clips()[0].source;
    let mut decoder = open(source, DecodeAccel::Software)?;
    let backend = test_backend(DecodeAccel::Software);
    let mut budget = Budget::quote(&snapshot, &backend, 1)?;
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        backend,
        OutputFormat::Rgba8,
    )?;
    #[cfg(windows)]
    let backend = Backend::Shared;
    #[cfg(not(windows))]
    let backend = configured_test_backend()?;
    let mut other_budget = Budget::quote(&snapshot, &backend, 1)?;
    let mut other = Renderer::open(
        snapshot.clone(),
        &mut other_budget,
        None,
        backend,
        OutputFormat::Rgba8,
    )?;
    let end = snapshot.clips()[0].interval.end;
    for t in (0..)
        .map(|i| (i * 1_000_000 + 15) / 30)
        .take_while(|t| *t < end)
    {
        let frame = decoder.next_frame()?.ok_or("no decoded frame")?;
        let picture = renderer
            .render(&session.inspect(t), || false)?
            .ok_or("cancelled")?;
        assert_eq!(picture.selections[0].pts_us, frame.pts_us);
        let expected = rgba(source, &frame);
        check_pixels(&picture.read_rgba()?, &expected, 1, t);
        let second = other
            .render(&session.inspect(t), || false)?
            .ok_or("cancelled")?;
        assert_eq!(second.selections[0].pts_us, frame.pts_us);
        check_pixels(&second.read_rgba()?, &expected, 1, t);
    }
    for t in [500_000, 1_000_000, 0] {
        let request = session.inspect(t);
        let expected = renderer.render(&request, || false)?.unwrap().read_rgba()?;
        let actual = other.render(&request, || false)?.unwrap().read_rgba()?;
        check_pixels(&actual, &expected, 1, t);
    }
    Ok(())
}
