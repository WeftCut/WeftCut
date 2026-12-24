use super::*;

struct Stop(Control);
impl Reports for Stop {
    fn ended(&mut self, _: &FinalReport) {
        self.0.shutdown()
    }
}

#[test]
fn draw_submission_readback_and_mutex_charge_only_their_own_intervals() {
    const DRAW: u64 = 17;
    const READ: u64 = 23;
    const MUTEX: u64 = 31;
    struct Timed(Arc<ManualTime>, Control);
    impl Sink for Timed {
        type Binding = MemoryBinding;
        fn bind(
            &mut self,
            t: &Target<'_>,
            _: OutputSetId,
            _: MemoryBinding,
        ) -> Result<(), SinkError> {
            // Drain initialization before registering the clock step. With no
            // previous work left, the next submit (draw) dispatches it even
            // though the picture itself need not finish until readback.
            t.device()?
                .poll(wgpu::PollType::Wait {
                    submission_index: None,
                    timeout: Some(LIMIT),
                })
                .unwrap();
            let time = self.0.clone();
            t.device()?
                .queue()
                .on_submitted_work_done(move || time.advance_to(DRAW).unwrap());
            Ok(())
        }
        fn copy(&mut self, _: OutputId, p: Picture<'_>, _: &Cancel) -> Result<(), SinkError> {
            let time = self.0.clone();
            p.target
                .device()?
                .queue()
                .on_submitted_work_done(move || time.advance_to(DRAW + READ).unwrap());
            p.read_rgba()?;
            p.target
                .surface()?
                .wait_for_mutex(|| self.0.advance_to(DRAW + READ + MUTEX).unwrap());
            Ok(())
        }
        fn publish(&mut self, _: PublicationInfo<'_>, lease: Release) -> Result<(), SinkError> {
            lease.release();
            self.1.shutdown();
            Ok(())
        }
        fn unbind(&mut self, _: OutputSetId) {}
    }
    let (clock, time) = Clock::manual();
    let (p, c, _) = build(Arc::new(Factory(false)), clock).unwrap();
    let mut h = c
        .stage(candidate(solid(45), OutputFormat::Rgba8))
        .ok()
        .unwrap();
    h.observations.observe(sample(1)).unwrap();
    let report = p
        .run(
            &mut MemoryGovernor::new(u64::MAX, 0).unwrap(),
            &mut Timed(Arc::new(time), c.clone()),
            &mut Stop(c),
        )
        .last
        .unwrap();
    assert_eq!(report.reason, EndReason::Shutdown);
    let d = report.counters.decoder;
    assert_eq!(d.draw_record_submit_total_us, DRAW);
    assert_eq!(d.readback_wait_total_us, READ);
    assert_eq!(d.mutex_wait_total_us, MUTEX);
}

fn check_reuse<T: std::fmt::Debug + PartialEq>(
    format: OutputFormat,
    read: impl Fn(&Picture<'_>, &mut Vec<T>) -> Result<(), ReadError>,
    reference: impl Fn(&Picture<'_>) -> Result<Vec<T>, ReadError>,
) {
    let (p, c, _) = create(Arc::new(Synthetic {
        desc: nv12(),
        script: Default::default(),
        events: mpsc::channel().0,
    }))
    .unwrap();
    let mut stage = layers(&[80]);
    stage.output = format;
    let mut h = c.stage(stage).ok().unwrap();
    h.observations.observe(sample(1)).unwrap();
    let mut samples = Vec::new();
    let mut first = None;
    let mut sink = Consume::new(
        |p, _| {
            read(&p, &mut samples)?;
            let surface = p.target.surface()?;
            let expected = reference(&p).unwrap();
            assert_eq!(samples, expected);
            let storage = (samples.as_ptr(), samples.capacity());
            // The mapped staging buffer is as large as the picture: it is
            // kept with the target, not created for every read.
            let staging = surface.readback.take();
            surface.readback.set(staging.clone());
            let staging = staging.expect("the target keeps its staging buffer");
            if let Some((previous, allocation, kept)) = &first {
                assert_ne!(&samples, previous);
                assert_eq!(&storage, allocation);
                assert!(
                    staging == *kept,
                    "a second read created another staging buffer"
                );
            } else {
                first = Some((expected, storage, staging));
            }
            Ok(())
        },
        |info, ()| {
            if info.summary.epoch == 1 {
                h.observations
                    .observe(Observation {
                        audible_us: PERIOD,
                        ..sample(2)
                    })
                    .unwrap();
            } else {
                c.shutdown();
            }
            Ok(())
        },
    )
    .unwrap();
    let end = p
        .run(
            &mut MemoryGovernor::new(u64::MAX, 1).unwrap(),
            &mut sink,
            &mut Stop(c.clone()),
        )
        .last
        .unwrap();
    assert_eq!(end.reason, EndReason::Shutdown);
    assert_eq!(end.counters.published, 2);
}

#[test]
fn rgba_readback_reuses_storage_and_replaces_the_pixels() {
    check_reuse(
        OutputFormat::Rgba8,
        |p, v| p.read_rgba_into(v),
        |p| p.read_rgba(),
    );
}

#[test]
fn working_readback_reuses_storage_and_replaces_the_pixels() {
    check_reuse(
        OutputFormat::Working,
        |p, v| p.read_working_into(v),
        |p| p.read_working(),
    );
}

#[test]
fn readback_scratch_only_needs_the_aligned_rows_in_either_format() {
    for (format, bytes) in [(OutputFormat::Working, 8), (OutputFormat::Rgba8, 4)] {
        let mut stage = candidate(solid(45), format);
        let plan = plan::quote(
            &mut stage,
            None,
            &Factory(false),
            PlanId::new(1).unwrap(),
            0,
        )
        .unwrap();
        assert_eq!(plan.readback_bytes, plan::readback(SIZE, bytes).unwrap());
    }
}

#[cfg(target_os = "macos")]
#[test]
#[allow(unsafe_code)]
fn iosurface_refuses_mismatches_and_fences_premultiplied_pixels_without_readback() {
    use objc2_core_foundation::{CFDictionary, CFNumber, CFString};
    use objc2_io_surface::{
        kIOSurfaceBytesPerElement, kIOSurfaceHeight, kIOSurfacePixelFormat, kIOSurfaceWidth,
        IOSurfaceLockOptions, IOSurfaceRef,
    };
    let (producer, control, _) = create(Arc::new(Factory(false))).unwrap();
    let mut scene = solid(41);
    let LayerInput::SolidColor { color, .. } =
        &mut scene.compositions.get_mut("root").unwrap().tracks[0].layers[0].input
    else {
        unreachable!()
    };
    *color = Animated::Constant(Rgba8 {
        r: 41,
        g: 112,
        b: 173,
        a: 128,
    });
    let mut stage = candidate(scene, OutputFormat::Rgba8);
    stage.adapter = AdapterPolicy::RequireHardware;
    let mut h = control.stage(stage).ok().unwrap();
    h.observations.observe(sample(1)).unwrap();
    let mut sink = Consume::new(
        |p, _| {
            let (w, h) = p.size();
            let storage = |width: u32, height: u32, bpe, code| {
                let values = [
                    CFNumber::new_i64(width.into()),
                    CFNumber::new_i64(height.into()),
                    CFNumber::new_i32(bpe),
                    CFNumber::new_i32(i32::from_be_bytes(code)),
                ];
                // SAFETY: All four properties are numeric and live through creation.
                unsafe {
                    let keys = [
                        kIOSurfaceWidth,
                        kIOSurfaceHeight,
                        kIOSurfaceBytesPerElement,
                        kIOSurfacePixelFormat,
                    ];
                    let dict = CFDictionary::<CFString, CFNumber>::from_slices(
                        &keys,
                        &values.each_ref().map(|v| &**v),
                    );
                    IOSurfaceRef::new(dict.as_ref()).unwrap()
                }
            };
            for bad in [
                storage(w + 1, h, 4, *b"RGBA"),
                storage(w, h + 1, 4, *b"RGBA"),
                storage(w, h, 8, *b"RGBA"),
                storage(w, h, 4, *b"BGRA"),
            ] {
                assert!(matches!(
                    SharedOutput::bind(&p.target, bad),
                    Err(BindError::Incompatible)
                ));
            }
            let surface = storage(w, h, 4, *b"RGBA");
            let slot = SharedOutput::bind(&p.target, surface.clone())?;
            let (tx, rx) = mpsc::channel();
            // Drain the draw. The copy submit runs the first callback, which
            // registers the second against that very submission.
            let device = p.target.device()?;
            device
                .poll(wgpu::PollType::Wait {
                    submission_index: None,
                    timeout: Some(LIMIT),
                })
                .unwrap();
            let queue = device.queue();
            device.queue().on_submitted_work_done(move || {
                queue.on_submitted_work_done(move || tx.send(()).unwrap());
            });
            slot.write(&p)?;
            rx.try_recv()
                .expect("copy returned without polling completion");
            assert!(p.target.surface()?.readback.take().is_none());
            // SAFETY: The write is complete and this sink owns the only reader.
            let pixel = unsafe {
                let flags = IOSurfaceLockOptions::ReadOnly;
                assert_eq!(surface.lock(flags, std::ptr::null_mut()), 0);
                let first = surface.base_address().cast::<[u8; 4]>().read();
                assert_eq!(surface.unlock(flags, std::ptr::null_mut()), 0);
                first
            };
            assert_eq!(&pixel, &p.read_rgba()?[..4]);
            assert_eq!(pixel[3], 128);
            Ok(())
        },
        |_, ()| {
            control.shutdown();
            Ok(())
        },
    )
    .unwrap();
    let end = producer
        .run(
            &mut MemoryGovernor::new(u64::MAX, 0).unwrap(),
            &mut sink,
            &mut Stop(control.clone()),
        )
        .last
        .unwrap();
    assert_eq!(end.reason, EndReason::Shutdown);
    assert_eq!(end.counters.published, 1);
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
#[test]
fn iosurface_requires_packed_pixels_and_its_own_rgba_canvas() {
    use objc2_core_foundation::{CFArray, CFDictionary, CFNumber, CFString, CFType};
    use objc2_io_surface::*;
    let mut stage = candidate(solid(41), OutputFormat::Rgba8);
    let bell = Arc::new(Bell::new().unwrap());
    let gpu = Rc::new(video::Graphics::new(AdapterPolicy::RequireHardware, &bell).unwrap());
    let configure = |s: &Stage| gpu.configure(s, Clock::new()).unwrap();
    let first = configure(&stage);
    let target = Target::new(Some(&first));
    // SAFETY: All numeric values and the plane dictionaries live through creation.
    let storage = unsafe {
        let w = CFNumber::new_i64(SIZE.0.into());
        let h = CFNumber::new_i64(SIZE.1.into());
        let bytes = CFNumber::new_i32(4);
        let code = CFNumber::new_i32(i32::from_be_bytes(*b"RGBA"));
        let plane = CFDictionary::<CFString, CFNumber>::from_slices(
            &[
                kIOSurfacePlaneWidth,
                kIOSurfacePlaneHeight,
                kIOSurfacePlaneBytesPerElement,
            ],
            &[&*w, &*h, &*bytes],
        );
        let planes = CFArray::from_objects(&[&*plane, &*plane]);
        let make = |k: &CFString, value: &CFType| {
            let dict = CFDictionary::<CFString, CFType>::from_slices(
                &[
                    kIOSurfaceWidth,
                    kIOSurfaceHeight,
                    kIOSurfaceBytesPerElement,
                    kIOSurfacePixelFormat,
                    k,
                ],
                &[&w, &h, &bytes, &code, value],
            );
            IOSurfaceRef::new(dict.as_ref()).unwrap()
        };
        for bad in [
            make(kIOSurfacePlaneInfo, &planes),
            make(kIOSurfaceElementWidth, &CFNumber::new_i32(2)),
            make(kIOSurfaceElementHeight, &CFNumber::new_i32(2)),
        ] {
            assert!(matches!(
                SharedOutput::bind(&target, bad),
                Err(BindError::Incompatible)
            ));
        }
        make(kIOSurfaceElementWidth, &CFNumber::new_i32(1))
    };
    let slot = SharedOutput::bind(&target, storage.clone()).unwrap();
    let second = configure(&stage);
    let frame = stage.snapshot.grid().frame(0).unwrap();
    let foreign = Picture::new(Target::new(Some(&second)), frame, &[]);
    assert_eq!(slot.write(&foreign), Err(CopyError::Incompatible));
    stage.output = OutputFormat::Working;
    let working = configure(&stage);
    assert!(matches!(
        SharedOutput::bind(&Target::new(Some(&working)), storage),
        Err(BindError::Format)
    ));
}
