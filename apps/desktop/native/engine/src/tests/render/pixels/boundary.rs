use super::*;
use weftcut_video::compositor::{Compositor, StillEvent};

#[test]
fn configuration_requires_a_capable_paired_device_and_matching_pipeline() {
    let stage = layers(&[80]);
    let a = surface_for(&stage);
    let b = surface_for(&stage);
    let gpu = &a.gpu;
    let other = &b.gpu;
    let configure = |device: &wgpu::Device, queue: &wgpu::Queue, output, cached| {
        Compositor::new(
            (device, queue),
            output,
            cached,
            &stage.snapshot,
            Default::default(),
            || false,
            |_| {},
        )
    };
    // Device requirements are checked before even a cancelled preparation.
    for limit in [0, weftcut_video::compositor::LAYER_BYTES - 4] {
        let (device, queue) = video::test_device(limit);
        assert!(
            Compositor::new(
                (&device, &queue),
                stage.output,
                None,
                &stage.snapshot,
                Default::default(),
                || true,
                |_| {}
            )
            .is_err(),
            "immediate bytes {limit}"
        );
    }
    assert!(configure(gpu.device(), other.queue(), stage.output, None).is_err());
    assert!(configure(
        gpu.device(),
        gpu.queue(),
        stage.output,
        Some(other.pipeline())
    )
    .is_err());
    assert!(configure(
        gpu.device(),
        gpu.queue(),
        OutputFormat::Working,
        Some(gpu.pipeline())
    )
    .is_err());
}

#[test]
fn canvas_and_plane_sizes_must_fit_the_device_before_allocation() {
    let stage = layers(&[80]);
    let mut s = surface_for(&stage);
    let too_wide = s.gpu.device().limits().max_texture_dimension_2d + 2;
    let mut scene = solid(1);
    scene.compositions.get_mut("root").unwrap().size = (too_wide, 2);
    let big = candidate(scene, stage.output);
    assert!(Compositor::new(
        (s.gpu.device(), s.gpu.queue()),
        big.output,
        Some(s.gpu.pipeline()),
        &big.snapshot,
        Default::default(),
        || false,
        |_| {}
    )
    .is_err());
    let large = FrameDesc {
        size: (too_wide, 2),
        ..nv12()
    };
    assert!(large.validate().is_ok());
    assert!(s.gpu.plane_input(large).is_err());
    s.graphics.check().unwrap();
}

#[test]
fn uploads_require_exact_packing_and_compatible_bindings() {
    let stage = layers(&[80]);
    let mut s = surface_for(&stage);
    let mut foreign = surface_for(&stage);
    let mut data = planes([96, 128, 128], nv12());
    let local = s.gpu.plane_input(nv12()).unwrap();
    let other = foreign.gpu.plane_input(nv12()).unwrap();
    assert!(s
        .gpu
        .upload(&mut foreign.gpu.commands(), &local, &data)
        .is_err());
    assert!(s.gpu.upload(&mut s.gpu.commands(), &other, &data).is_err());
    data.push(0);
    assert!(s.gpu.upload(&mut s.gpu.commands(), &local, &data).is_err());
    s.graphics.check().unwrap();
    foreign.graphics.check().unwrap();
}

#[test]
fn video_samples_must_match_the_pipeline_and_source_extent() {
    let stage = layers(&[80]);
    let mut s = surface_for(&stage);
    let foreign = s.graphics.configure(&stage, Clock::manual().0).unwrap();
    for sample in [
        foreign.gpu.input(4, 4).unwrap(),
        s.gpu.input(2, 4).unwrap(),
        s.gpu.input(4, 2).unwrap(),
    ] {
        let result = s
            .gpu
            .draw(s.gpu.commands(), &stage.snapshot, 0, |_| Some(&sample));
        assert_eq!(
            result.err().map(|e| e.to_string()).as_deref(),
            Some("incompatible video input")
        );
    }
    s.graphics.check().unwrap();
}

fn scaled(scale: f64) -> SceneDescription {
    let mut scene = description(nv12(), &[(80, 0, PERIOD)]);
    let LayerInput::VideoClip { transform, .. } =
        &mut scene.compositions.get_mut("root").unwrap().tracks[0].layers[0].input
    else {
        panic!()
    };
    transform.scale[1] = Animated::Constant(scale);
    scene
}

#[test]
fn collapsed_video_contributes_no_pixels() {
    let run = Run::new();
    let _h = run.start(candidate(scaled(0.), OutputFormat::Rgba8));
    let p = run.picture();
    assert_eq!(p.selections.len(), 1);
    assert_eq!(p.bytes, [0; 64]);
    run.stop();
}

#[test]
fn unrepresentable_shader_transform_is_refused_before_staging() {
    assert!(matches!(
        Snapshot::new(&scaled(f64::MAX)),
        Err(weftcut_video::PlanError::Representation(_))
    ));
}

#[test]
fn changing_device_decodes_the_still_again() {
    let files = Stills::new();
    let stage = candidate(tile(&files), OutputFormat::Rgba8);
    let mut s = surface_for(&stage);
    let other = surface_for(&layers(&[80]));
    let mut events = vec![];
    let reused = std::cell::Cell::new(false);
    let next = other.graphics.configure_scene(
        &stage,
        Clock::manual().0,
        s.gpu.take_stills(LIMIT).unwrap(),
        || reused.get(),
        |event| {
            reused.set(event == StillEvent::Reused);
            events.push(event);
        },
    );
    assert_eq!(events, [StillEvent::Decoded]);
    assert!(next.unwrap().is_some());
}

#[test]
fn preflight_checks_each_source_colour_field_independently() {
    let stage = layers(&[80]);
    let source = &stage.snapshot.clips()[0].source;
    let d = nv12();
    for color in [
        ColorDesc {
            primaries: Primaries::Bt470bg,
            ..d.color
        },
        ColorDesc {
            transfer: Transfer::Srgb,
            ..d.color
        },
        ColorDesc {
            encoding: Encoding::YCbCr(Matrix::Smpte170m),
            ..d.color
        },
        ColorDesc {
            full_range: true,
            ..d.color
        },
    ] {
        let frame = FrameDesc { color, ..d };
        assert_eq!(frame.validate(), Ok(()));
        assert_eq!(
            plan::input(source, InputRequirements::Planes(frame), false),
            Err(EndReason::Refused(Refusal::Descriptor)),
            "{color:?}"
        );
    }
}

#[test]
fn render_divisor_cannot_admit_an_oversized_source() {
    let surface = surface_for(&layers(&[80]));
    let width = surface.gpu.device().limits().max_texture_dimension_2d + 2;
    let mut scene = description(nv12(), &[(80, 0, PERIOD)]);
    scene.compositions.get_mut("root").unwrap().size = (width, 4);
    let check = |scene: &SceneDescription| {
        let mut stage = Stage {
            snapshot: Snapshot::scaled(scene, 4.try_into().unwrap()).unwrap(),
            ..layers(&[80])
        };
        let quote = plan::quote(
            &mut stage,
            None,
            &Factory(false),
            PlanId::new(1).unwrap(),
            0,
        )
        .unwrap();
        surface.graphics.preflight(&stage, &quote)
    };
    assert_eq!(check(&scene), Ok(()));
    let MediaSource::Video(source) = scene.media.get_mut("80").unwrap() else {
        panic!()
    };
    source.size = (width, 4);
    assert_eq!(
        check(&scene),
        Err(EndReason::InvalidStage(StageError::Extent))
    );
}

#[test]
fn a_valid_frame_at_another_depth_cannot_stand_in_for_the_source() {
    let eight = nv12();
    let ten = desc(10, Matrix::Bt709, Primaries::Bt709, false);
    for (declared, offered) in [(eight, ten), (ten, eight)] {
        let stage = candidate(
            description(declared, &[(80, 0, PERIOD)]),
            OutputFormat::Working,
        );
        let source = &stage.snapshot.clips()[0].source;
        assert_eq!(offered.validate(), Ok(()));
        assert_eq!(
            plan::input(source, InputRequirements::Planes(offered), false),
            Err(EndReason::Refused(Refusal::Descriptor))
        );
        #[cfg(windows)]
        {
            let shared = InputRequirements::Shared {
                size: SIZE,
                color: ColorDesc {
                    alpha: Alpha::Opaque,
                    ..ColorDesc::RGBA8_PREMULTIPLIED
                },
            };
            assert_eq!(
                plan::input(source, shared, false).is_ok(),
                declared == eight
            );
        }
    }
}

#[cfg(windows)]
#[test]
fn hdr_requires_planes_even_at_eight_bits() {
    for transfer in [Transfer::Pq, Transfer::Hlg] {
        let mut frame = nv12();
        frame.color.transfer = transfer;
        let stage = candidate(
            description(frame, &[(80, 0, PERIOD)]),
            OutputFormat::Working,
        );
        let source = &stage.snapshot.clips()[0].source;
        assert!(plan::input(source, InputRequirements::Planes(frame), false).is_ok());
        let shared = InputRequirements::Shared {
            size: SIZE,
            color: ColorDesc {
                alpha: Alpha::Opaque,
                ..ColorDesc::RGBA8_PREMULTIPLIED
            },
        };
        assert_eq!(
            plan::input(source, shared, false),
            Err(EndReason::Refused(Refusal::Descriptor))
        );
    }
}
