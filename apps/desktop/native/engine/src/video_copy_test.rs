//! Compare the portable frame copy and native texture import against CPU pixels.

use crate::video::{Backend, Budget, OutputFormat, Renderer};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use weftcut_color::Conversion;
use weftcut_media::software::{
    DecodeAccel, OutScale, PlaneColor, SwFrame, SwOutFormat, SwVideoStream,
};
use weftcut_playback::Session;
use weftcut_video::{
    compositor::{wgpu::*, Compositor},
    Snapshot, Source,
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

fn rgba(frame: &SwFrame, conversion: &Conversion) -> Vec<u8> {
    let width = frame.width as usize;
    let (y, uv) = frame.data.split_at(width * frame.height as usize);
    let mut pixels = Vec::with_capacity(y.len() * 4);
    for (i, &luma) in y.iter().enumerate() {
        let pair = (i / width / 2) * width + (i % width / 2) * 2;
        let rgb = conversion.reference([luma, uv[pair], uv[pair + 1]]);
        pixels.extend(rgb.map(|v| (v * 255.).round() as u8));
        pixels.push(255);
    }
    pixels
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

fn open(source: &Source, accel: DecodeAccel) -> Result<(SwVideoStream, Conversion)> {
    let stream = SwVideoStream::open_with_accel(
        source.path.to_str().unwrap(),
        SwOutFormat::Nv12,
        accel,
        OutScale::FULL,
        PlaneColor::parse(&source.matrix, source.full_range)?,
    )?;
    let conversion = Conversion::parse(&source.matrix, source.full_range, &source.primaries)?;
    Ok((stream, conversion))
}

fn check_frames(gpu: &mut Compositor, snapshot: &Arc<Snapshot>, accel: DecodeAccel) -> Result<()> {
    let session = Session::new(snapshot.clone(), snapshot.grid());
    eprintln!("decode {accel:?}");
    let clip = &snapshot.clips()[0];
    let source = &clip.source;
    let (mut decoder, conversion) = open(source, accel)?;
    let input = gpu.input(source.width, source.height)?;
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
        let pixels = rgba(&frame, &conversion);
        if first.is_empty() {
            assert!(pixels.as_chunks::<4>().0.iter().any(|p| p[0] != p[1]));
            first = pixels.clone();
        }
        assert_eq!(first == pixels, source_us == 0);
        gpu.queue().write_texture(
            input.as_image_copy(),
            &pixels,
            TexelCopyBufferLayout {
                bytes_per_row: Some(frame.width * 4),
                ..Default::default()
            },
            input.size(),
        );
        gpu.draw(snapshot, t, |_| Some(&input))?;
        if t == 500_000 {
            // Half of an odd value lies between two code values.
            let half: Vec<_> = pixels.iter().map(|v| v.div_ceil(2)).collect();
            check_pixels(&gpu.read_rgba()?, &half, 1, t);
        } else {
            check_pixels(&gpu.read_rgba()?, &pixels, 0, t);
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
    let (mut decoder, conversion) = open(source, DecodeAccel::Software)?;
    let frame = decoder.next_frame()?.ok_or("no decoded frame")?;
    let mut budget = Budget {
        workers: 1,
        decoders: 1,
        pixels: u64::from(source.width) * u64::from(source.height),
        texture_bytes: snapshot.demand().texture_bytes,
    };
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        Backend::Copy(DecodeAccel::Software),
        OutputFormat::Working,
    )?;
    let session = Session::new(snapshot.clone(), snapshot.grid());
    let picture = renderer
        .render(&session.inspect(0), || false)?
        .ok_or("cancelled")?;
    let working = picture.read_working()?;
    let decoded = rgba(&frame, &conversion);
    assert_eq!(working.len(), decoded.len());
    let cover = f64::from(COVER_ALPHA) / 255.;
    for (i, (&actual, &below)) in working.iter().zip(&decoded).enumerate() {
        let expected = cover + f64::from(below) / 255. * RAMP_OPACITY * (1. - cover);
        // Rounding to eight bits anywhere on the way costs up to 0.4 of a step.
        let steps = (half_to_f64(actual) - expected).abs() * 255.;
        assert!(steps < 0.25, "sample {i} is {steps} code values off");
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn linux_copyback(snapshot: &Snapshot) -> Result<Vec<DecodeAccel>> {
    let mut lanes = Vec::new();
    if std::env::var("WEFTCUT_TEST_NVDEC").is_ok_and(|v| v == "1") {
        lanes.push(DecodeAccel::Nvdec);
    }
    if let Ok(device) = std::env::var("WEFTCUT_TEST_VAAPI_DEVICE") {
        lanes.push(DecodeAccel::Vaapi { device });
    }
    let source = &snapshot.clips()[0].source;
    for lane in &lanes {
        let (mut reference, _) = open(source, DecodeAccel::Software)?;
        let (mut hardware, _) = open(source, lane.clone())?;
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

#[test]
#[ignore = "requires a wgpu adapter"]
fn decoded_frames_survive_upload_composition_and_readback() -> Result<()> {
    let adapters =
        pollster::block_on(crate::video::instance().enumerate_adapters(Backends::PRIMARY));
    let require_hw = std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|v| v == "1");
    let snapshot = snapshot();
    #[cfg(target_os = "linux")]
    let copyback = linux_copyback(&snapshot)?;
    let mut tested = false;
    for adapter in adapters {
        let info = adapter.get_info();
        if require_hw
            && !matches!(
                info.device_type,
                DeviceType::IntegratedGpu | DeviceType::DiscreteGpu
            )
        {
            continue;
        }
        eprintln!("{:?} {:?} {}", info.backend, info.device_type, info.name);
        let (device, queue) = pollster::block_on(adapter.request_device(&Default::default()))?;
        let mut gpu = Compositor::new(device, queue, snapshot.size(), OutputFormat::Rgba8)?;
        check_frames(&mut gpu, &snapshot, DecodeAccel::Software)?;
        #[cfg(target_os = "macos")]
        check_frames(&mut gpu, &snapshot, DecodeAccel::VideoToolbox)?;
        #[cfg(target_os = "linux")]
        for lane in &copyback {
            check_frames(&mut gpu, &snapshot, lane.clone())?;
        }
        tested = true;
    }
    assert!(tested, "no eligible wgpu adapter");
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter and D3D11VA on Windows"]
fn production_frames_match_the_software_reference() -> Result<()> {
    let snapshot = snapshot();
    let session = Session::new(snapshot.clone(), snapshot.grid());
    let source = &snapshot.clips()[0].source;
    let (mut decoder, conversion) = open(source, DecodeAccel::Software)?;
    let mut budget = Budget {
        workers: 1,
        decoders: 1,
        pixels: u64::from(source.width) * u64::from(source.height),
        texture_bytes: snapshot.demand().texture_bytes,
    };
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        Backend::Copy(DecodeAccel::Software),
        OutputFormat::Rgba8,
    )?;
    let mut other_budget = Budget {
        workers: 1,
        decoders: 1,
        pixels: u64::from(source.width) * u64::from(source.height),
        texture_bytes: snapshot.demand().texture_bytes,
    };
    #[cfg(windows)]
    let backend = Backend::Shared;
    #[cfg(not(windows))]
    let backend = Backend::configured()?;
    let mut other = Renderer::open(
        snapshot.clone(),
        &mut other_budget,
        None,
        backend,
        OutputFormat::Rgba8,
    )?;
    for t in [0, 33_333, 66_667, 100_000] {
        let frame = decoder.next_frame()?.ok_or("no decoded frame")?;
        let picture = renderer
            .render(&session.inspect(t), || false)?
            .ok_or("cancelled")?;
        assert_eq!(picture.selections[0].pts_us, frame.pts_us);
        let expected = picture.read_rgba()?;
        check_pixels(&expected, &rgba(&frame, &conversion), 0, t);
        let second = other
            .render(&session.inspect(t), || false)?
            .ok_or("cancelled")?;
        assert_eq!(second.selections[0].pts_us, frame.pts_us);
        check_pixels(&second.read_rgba()?, &expected, 0, t);
    }
    for t in [500_000, 1_000_000, 0] {
        let request = session.inspect(t);
        let expected = renderer.render(&request, || false)?.unwrap().read_rgba()?;
        let actual = other.render(&request, || false)?.unwrap().read_rgba()?;
        check_pixels(&actual, &expected, 0, t);
    }
    Ok(())
}
