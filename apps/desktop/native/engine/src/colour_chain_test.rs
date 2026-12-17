//! The WGSL a colour chain prints, run on a GPU, against its own f64 evaluation.

use weftcut_color::{Alpha, ColorChain, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_video::compositor::wgpu::{util::DeviceExt, *};

/// f32 shader arithmetic and an implementation's own `pow` both round. A
/// hundredth of an 8-bit level cannot change which code a colour lands on,
/// except at an exact tie.
const TOLERANCE: f64 = 0.01 / 255.0;

fn chains() -> Vec<(ColorChain, f64)> {
    let mut chains = vec![];
    for bits in [8, 10] {
        for full_range in [false, true] {
            for (matrix, primaries) in [
                (Matrix::Bt709, Primaries::Bt709),
                (Matrix::Smpte170m, Primaries::Smpte170m),
                (Matrix::Bt470bg, Primaries::Bt470bg),
                (Matrix::Bt2020Ncl, Primaries::Bt2020),
            ] {
                let from = ColorDesc {
                    primaries,
                    transfer: Transfer::Bt1886,
                    encoding: Encoding::YCbCr(matrix),
                    full_range,
                    bits: Some(bits),
                    alpha: Alpha::Opaque,
                };
                let max = f64::from((1u32 << bits) - 1);
                chains.push((ColorChain::new(from, ColorDesc::WORKING).unwrap(), max));
            }
        }
    }
    let still = ColorDesc {
        transfer: Transfer::Srgb,
        bits: Some(8),
        alpha: Alpha::Straight,
        ..ColorDesc::WORKING
    };
    chains.push((ColorChain::new(still, ColorDesc::WORKING).unwrap(), 1.0));
    chains
}

/// Runs every chain from one module, so the generated functions must not clash.
fn run(device: &Device, queue: &Queue, chains: &[(ColorChain, f64)], input: &[f32]) -> Vec<f32> {
    let functions: String = (chains.iter().enumerate())
        .map(|(i, (chain, _))| chain.wgsl(&format!("chain_{i}")))
        .collect();
    let count = input.len() / 4 / chains.len();
    let calls: String = (0..chains.len())
        .map(|i| format!("case {i}u: {{ data[i] = chain_{i}(data[i]); }}\n"))
        .collect();
    let source = format!(
        "{functions}
        @group(0) @binding(0) var<storage, read_write> data: array<vec4f>;
        @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {{
            let i = id.x;
            if i >= arrayLength(&data) {{ return; }}
            switch i / {count}u {{ {calls} default: {{}} }}
        }}"
    );
    let module = device.create_shader_module(ShaderModuleDescriptor {
        label: None,
        source: ShaderSource::Wgsl(source.into()),
    });
    let pipeline = device.create_compute_pipeline(&ComputePipelineDescriptor {
        label: None,
        layout: None,
        module: &module,
        entry_point: Some("main"),
        compilation_options: Default::default(),
        cache: None,
    });
    let bytes: Vec<u8> = input.iter().flat_map(|v| v.to_le_bytes()).collect();
    let data = device.create_buffer_init(&util::BufferInitDescriptor {
        label: None,
        contents: &bytes,
        usage: BufferUsages::STORAGE | BufferUsages::COPY_SRC,
    });
    let read = device.create_buffer(&BufferDescriptor {
        label: None,
        size: data.size(),
        usage: BufferUsages::MAP_READ | BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let group = device.create_bind_group(&BindGroupDescriptor {
        label: None,
        layout: &pipeline.get_bind_group_layout(0),
        entries: &[BindGroupEntry {
            binding: 0,
            resource: data.as_entire_binding(),
        }],
    });
    let mut encoder = device.create_command_encoder(&Default::default());
    {
        let mut pass = encoder.begin_compute_pass(&Default::default());
        pass.set_pipeline(&pipeline);
        pass.set_bind_group(0, &group, &[]);
        pass.dispatch_workgroups((input.len() as u32 / 4).div_ceil(64), 1, 1);
    }
    encoder.copy_buffer_to_buffer(&data, 0, &read, 0, data.size());
    queue.submit([encoder.finish()]);
    read.slice(..)
        .map_async(MapMode::Read, |result| result.unwrap());
    device.poll(PollType::wait_indefinitely()).unwrap();
    let mapped = read.slice(..).get_mapped_range().unwrap();
    (mapped.as_chunks::<4>().0.iter())
        .map(|b| f32::from_le_bytes(*b))
        .collect()
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn the_shader_matches_the_reference_for_every_input_chain() {
    let chains = chains();
    let mut input = vec![];
    for (_, max) in &chains {
        for i in 0..9 * 9 * 9 * 3 {
            let step = |n: usize| (i / n % 9) as f64 / 8.0;
            let rgb = [step(1), step(9), step(81)];
            // Whole codes for YCbCr; a still's samples are fractions of one.
            let sample = |v: f64| if *max > 1.0 { (v * max).round() } else { v };
            input.extend(rgb.map(|v| sample(v) as f32));
            input.push([0.0, 0.5, 1.0][i / 729]);
        }
    }
    let mut tested = false;
    for adapter in
        pollster::block_on(crate::video::instance().enumerate_adapters(Backends::PRIMARY))
    {
        let info = adapter.get_info();
        let (device, queue) =
            pollster::block_on(adapter.request_device(&Default::default())).unwrap();
        let output = run(&device, &queue, &chains, &input);
        let per_chain = input.len() / 4 / chains.len();
        for (i, (got, sample)) in (output.as_chunks::<4>().0.iter())
            .zip(input.as_chunks::<4>().0)
            .enumerate()
        {
            let want = chains[i / per_chain].0.evaluate(sample.map(f64::from));
            assert!(
                got.iter()
                    .zip(want)
                    .all(|(g, w)| (f64::from(*g) - w).abs() <= TOLERANCE),
                "{} chain {} {sample:?}: {got:?}, expected {want:?}",
                info.name,
                i / per_chain
            );
        }
        tested = true;
    }
    assert!(tested, "no wgpu adapter");
}
