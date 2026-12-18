use serde_json::{json, Value};
use weftcut_color::{Alpha, ColorChain, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_engine::video::OutputFormat;
use weftcut_video::{
    compositor::{wgpu::*, Compositor},
    FrameDesc, PlaneLayout, Snapshot,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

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

fn plan(
    project: &Value,
    resolve: impl FnMut(&str) -> std::result::Result<std::path::PathBuf, String>,
) -> Snapshot {
    let description = weftcut_project::describe(project, resolve).unwrap();
    Snapshot::new(&description).unwrap()
}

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

fn half_to_f64(bits: u16) -> f64 {
    let sign = if bits >> 15 == 0 { 1. } else { -1. };
    let fraction = f64::from(bits & 0x3ff) / 1024.;
    match i32::from(bits >> 10 & 0x1f) {
        0 => sign * fraction * 2f64.powi(-14),
        exponent => sign * (1. + fraction) * 2f64.powi(exponent - 15),
    }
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
    plan(&project, |_| Ok("unread.mp4".into()))
}

#[allow(clippy::disallowed_methods)]
fn require_hw() -> bool {
    std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|value| value == "1")
}

/// Every device, or only the real ones where the run demands hardware.
fn devices() -> Vec<(Device, Queue)> {
    let adapters =
        pollster::block_on(weftcut_engine::video::instance().enumerate_adapters(Backends::PRIMARY));
    let require_hw = require_hw();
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
