//! Compare the portable frame copy and native texture import against CPU pixels.

use crate::{
    color::Conversion,
    preview_sw::decoder::{DecodeAccel, OutScale, PlaneColor, SwFrame, SwOutFormat, SwVideoStream},
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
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

fn check_pixels(actual: &[u8], expected: &[u8], position_us: i64) {
    assert_eq!(actual.len(), expected.len());
    if let Some(i) = actual.iter().zip(expected).position(|(a, b)| a != b) {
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
    let layer = gpu.bind(&input, clip);
    let mut first = Vec::new();
    for t in [0, 33_333, 500_000, 1_000_000, 0] {
        let t = session.inspect(t).position_us;
        let Some((_, active, source_us)) = snapshot.active(t).next() else {
            assert_eq!(t, 1_000_000);
            gpu.draw([])?;
            check_pixels(&gpu.read_rgba()?, &vec![0; first.len()], t);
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
        gpu.update(&layer, active);
        gpu.draw([&layer])?;
        let expected = if t == 500_000 {
            pixels
                .iter()
                .map(|&v| ((u16::from(v) * 127 + 127) / 255) as u8)
                .collect()
        } else {
            pixels
        };
        check_pixels(&gpu.read_rgba()?, &expected, t);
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
    let instance = Instance::new(InstanceDescriptor::new_without_display_handle());
    let adapters = pollster::block_on(instance.enumerate_adapters(Backends::PRIMARY));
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
        let mut gpu = Compositor::new(device, queue, snapshot.size())?;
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
    use crate::video::{Backend, Budget, Renderer};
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
    let mut renderer = Renderer::resume_with(
        snapshot.clone(),
        &mut budget,
        None,
        Backend::Copy(DecodeAccel::Software),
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
    let mut other = Renderer::resume_with(snapshot.clone(), &mut other_budget, None, backend)?;
    for t in [0, 33_333, 66_667, 100_000] {
        let frame = decoder.next_frame()?.ok_or("no decoded frame")?;
        let picture = renderer
            .render(&session.inspect(t), || false)?
            .ok_or("cancelled")?;
        assert_eq!(picture.selections[0].pts_us, frame.pts_us);
        let expected = picture.read_rgba()?;
        check_pixels(&expected, &rgba(&frame, &conversion), t);
        let second = other
            .render(&session.inspect(t), || false)?
            .ok_or("cancelled")?;
        assert_eq!(second.selections[0].pts_us, frame.pts_us);
        check_pixels(&second.read_rgba()?, &expected, t);
    }
    for t in [500_000, 1_000_000, 0] {
        let request = session.inspect(t);
        let expected = renderer.render(&request, || false)?.unwrap().read_rgba()?;
        let actual = other.render(&request, || false)?.unwrap().read_rgba()?;
        check_pixels(&actual, &expected, t);
    }
    Ok(())
}
