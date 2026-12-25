//! Layer pipelines share source bindings, including retained decoder samples.
use super::*;
use crate::Draw;

fn binding(binding: u32, ty: BindingType) -> BindGroupLayoutEntry {
    BindGroupLayoutEntry {
        binding,
        visibility: ShaderStages::FRAGMENT,
        ty,
        count: None,
    }
}

pub(super) fn plain(device: &Device) -> RenderPipeline {
    let picture = BindingType::Texture {
        sample_type: TextureSampleType::Float { filterable: true },
        view_dimension: TextureViewDimension::D2,
        multisampled: false,
    };
    let sources = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
        label: None,
        entries: &[
            binding(0, picture),
            binding(1, BindingType::Sampler(SamplerBindingType::Filtering)),
            binding(2, picture),
        ],
    });
    let shader = device.create_shader_module(include_wgsl!("../project.wgsl"));
    render_pipeline(
        device,
        &shader,
        WORKING_FORMAT,
        ("vs", "fs"),
        Some(&device.create_pipeline_layout(&PipelineLayoutDescriptor {
            label: None,
            bind_group_layouts: &[Some(&sources)],
            immediate_size: LAYER_BYTES,
        })),
        true,
    )
}

fn filtered(device: &Device, plain: &RenderPipeline, entries: (&str, &str)) -> RenderPipeline {
    let params = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
        label: None,
        entries: &[binding(
            0,
            BindingType::Buffer {
                ty: BufferBindingType::Storage { read_only: true },
                has_dynamic_offset: false,
                min_binding_size: BufferSize::new(crate::EFFECT_BYTES),
            },
        )],
    });
    let layout = device.create_pipeline_layout(&PipelineLayoutDescriptor {
        label: None,
        bind_group_layouts: &[Some(&plain.get_bind_group_layout(0)), Some(&params)],
        immediate_size: LAYER_BYTES,
    });
    let shader = device.create_shader_module(ShaderModuleDescriptor {
        label: None,
        source: ShaderSource::Wgsl(
            concat!(
                include_str!("../project.wgsl"),
                include_str!("../effects.wgsl"),
                include_str!("../filters.wgsl")
            )
            .into(),
        ),
    });
    render_pipeline(
        device,
        &shader,
        WORKING_FORMAT,
        entries,
        Some(&layout),
        true,
    )
}

pub(super) struct Effects {
    pub pipeline: RenderPipeline,
    pub filters: Option<Filters>,
    pub buffer: Buffer,
    pub group: BindGroup,
}

pub(super) struct Filters {
    pub targets: [usize; 2],
    pub capture: RenderPipeline,
    pub neighbourhood: RenderPipeline,
}

impl Effects {
    pub fn new(gpu: &mut Pipeline, snapshot: &Snapshot) -> Result<Option<Self>> {
        let size = snapshot.demand().effect_bytes;
        if size == 0 {
            return Ok(None);
        }
        let device = &gpu.device;
        check_size(size, &device.limits())?;
        let pipeline = gpu
            .filtered
            .get_or_insert_with(|| filtered(device, &gpu.pipeline, ("vs", "filtered")))
            .clone();
        let buffer = device.create_buffer(&BufferDescriptor {
            label: None,
            size,
            usage: BufferUsages::STORAGE | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let group = device.create_bind_group(&BindGroupDescriptor {
            label: None,
            layout: &pipeline.get_bind_group_layout(1),
            entries: &[BindGroupEntry {
                binding: 0,
                resource: buffer.as_entire_binding(),
            }],
        });
        let filters = snapshot.filter_targets().map(|targets| Filters {
            targets,
            capture: gpu
                .capture
                .get_or_insert_with(|| filtered(device, &gpu.pipeline, ("vs", "capture")))
                .clone(),
            neighbourhood: gpu
                .neighbourhood
                .get_or_insert_with(|| {
                    filtered(device, &gpu.pipeline, ("filter_vertex", "neighbourhood"))
                })
                .clone(),
        });
        Ok(Some(Self {
            filters,
            pipeline,
            buffer,
            group,
        }))
    }

    pub fn upload(&self, queue: &Queue, plan: &FramePlan, size: BufferSize) -> Result<()> {
        let mut upload = queue
            .write_buffer_with(&self.buffer, 0, size)
            .ok_or("effect upload failed")?;
        let effects = plan
            .passes()
            .flat_map(|pass| &pass.draws)
            .flat_map(Draw::effects);
        let words = effects.flat_map(|(kind, params)| {
            std::iter::once(kind as u32).chain(params.map(f32::to_bits))
        });
        for (i, word) in words.enumerate() {
            let at = i * size_of::<u32>();
            upload
                .slice(at..at + size_of::<u32>())
                .copy_from_slice(&word.to_le_bytes());
        }
        Ok(())
    }
}

fn check_size(bytes: u64, limits: &Limits) -> Result<()> {
    let addressable = u64::from(u32::MAX) * crate::WORD_BYTES;
    if bytes
        > limits
            .max_storage_buffer_binding_size
            .min(limits.max_buffer_size)
            .min(addressable)
    {
        return Err("effect chain exceeds device buffer limit".into());
    }
    Ok(())
}

#[test]
fn effect_storage_must_fit_both_the_allocation_and_the_binding() {
    let wide = Limits {
        max_storage_buffer_binding_size: u64::MAX,
        max_buffer_size: u64::MAX,
        ..Default::default()
    };
    let last = u64::from(u32::MAX) * crate::WORD_BYTES;
    assert!(check_size(last, &wide).is_ok());
    assert!(check_size(last + crate::EFFECT_BYTES, &wide).is_err());
    let small = crate::EFFECT_BYTES;
    for (binding, buffer) in [(small, 2 * small), (2 * small, small)] {
        let limits = Limits {
            max_storage_buffer_binding_size: binding,
            max_buffer_size: buffer,
            ..Default::default()
        };
        assert!(check_size(small, &limits).is_ok());
        assert!(check_size(2 * small, &limits).is_err());
    }
}
