use super::*;
use wgpu::{util::DeviceExt, *};

pub(super) fn descriptors() -> impl Iterator<Item = FrameDesc> {
    [8, 10].into_iter().flat_map(|bits| {
        [false, true].into_iter().flat_map(move |full| {
            [
                (Matrix::Bt709, Primaries::Bt709),
                (Matrix::Bt470bg, Primaries::Bt470bg),
                (Matrix::Smpte170m, Primaries::Smpte170m),
                (Matrix::Bt2020Ncl, Primaries::Bt2020),
            ]
            .into_iter()
            .map(move |(m, p)| desc(bits, m, p, full))
        })
    })
}

#[test]
fn all_input_chains_share_a_module_and_match_f64_on_device() {
    let run = Run::new();
    let _h = run.start(layers(&[90]));
    let device = run.picture().device;
    let queue = device.queue();
    let mut functions = String::new();
    let mut cases = String::new();
    let mut bytes = Vec::new();
    let mut expected = Vec::new();
    let levels = [0., 0.125, 0.5, 0.75, 1.];
    let alphas = [0., 0.25, 0.75, 1.];
    let stride = levels.len().pow(3) * alphas.len();
    let hdr = [Transfer::Pq, Transfer::Hlg]
        .into_iter()
        .flat_map(|transfer| {
            [
                weftcut_color::Hdr::default(),
                weftcut_color::Hdr {
                    reference_white: 120.,
                    content_peak: 4000.,
                },
            ]
            .map(move |policy| {
                let mut d = desc(10, Matrix::Bt2020Ncl, Primaries::Bt2020, false);
                d.color.transfer = transfer;
                (d.color, policy)
            })
        });
    for (index, (color, policy)) in descriptors()
        .flat_map(|d| {
            [
                Primaries::Bt709,
                Primaries::Smpte170m,
                Primaries::Bt470bg,
                Primaries::Bt2020,
            ]
            .map(|primaries| ColorDesc {
                primaries,
                ..d.color
            })
        })
        .chain([ColorDesc::SRGB_STRAIGHT])
        .map(|color| (color, weftcut_color::Hdr::default()))
        .chain(hdr)
        .enumerate()
    {
        let chain = ColorChain::with_hdr(color, ColorDesc::WORKING, policy).unwrap();
        let name = format!("chain{index}");
        functions += &chain.wgsl(&name);
        cases += &format!("case {index}u: {{ values[i] = {name}(values[i]); }}\n");
        let max = match color.encoding {
            Encoding::Rgb => 1.,
            Encoding::YCbCr(_) => f64::from((1u16 << color.bits.unwrap()) - 1),
        };
        let grid = levels.map(|v: f64| (v * max) as f32);
        for x in grid {
            for y in grid {
                for z in grid {
                    for a in alphas {
                        let input = [x, y, z, a];
                        bytes.extend(input.into_iter().flat_map(f32::to_le_bytes));
                        expected.push((color, input, chain.evaluate(input.map(f64::from))));
                    }
                }
            }
        }
    }
    let source = format!(
        "{functions}
        @group(0) @binding(0) var<storage,read_write> values: array<vec4f>;
        @compute @workgroup_size(1) fn run(@builtin(global_invocation_id) p:vec3u) {{
            let i=p.x;
            switch (i/{stride}u) {{ {cases} default: {{}} }}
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
        entry_point: Some("run"),
        compilation_options: Default::default(),
        cache: None,
    });
    let values = device.create_buffer_init(&util::BufferInitDescriptor {
        label: None,
        contents: &bytes,
        usage: BufferUsages::STORAGE | BufferUsages::COPY_SRC,
    });
    let staging = device.create_buffer(&BufferDescriptor {
        label: None,
        size: values.size(),
        usage: BufferUsages::COPY_DST | BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let group = device.create_bind_group(&BindGroupDescriptor {
        label: None,
        layout: &pipeline.get_bind_group_layout(0),
        entries: &[BindGroupEntry {
            binding: 0,
            resource: values.as_entire_binding(),
        }],
    });
    let mut encoder = device.create_command_encoder(&Default::default());
    {
        let mut pass = encoder.begin_compute_pass(&Default::default());
        pass.set_pipeline(&pipeline);
        pass.set_bind_group(0, &group, &[]);
        pass.dispatch_workgroups(expected.len().try_into().unwrap(), 1, 1);
    }
    encoder.copy_buffer_to_buffer(&values, 0, &staging, 0, values.size());
    let index = queue.submit([encoder.finish()]).unwrap();
    let (tx, rx) = mpsc::channel();
    staging.map_async(MapMode::Read, .., move |r| tx.send(r).unwrap());
    device
        .poll(PollType::Wait {
            submission_index: Some(index),
            timeout: Some(LIMIT),
        })
        .unwrap();
    recv(&rx).unwrap();
    let mapped = staging.get_mapped_range(..).unwrap();
    assert_eq!(mapped.len(), expected.len() * 16);
    for (result, (color, input, want)) in mapped.as_chunks::<16>().0.iter().zip(expected) {
        for (component, reference) in result.as_chunks::<4>().0.iter().zip(want) {
            let got = f64::from(f32::from_le_bytes(*component));
            assert!(
                (got - reference).abs() * 255. <= 0.01,
                "{color:?} {input:?}: {got} vs {reference}"
            );
        }
    }
    run.stop();
}
