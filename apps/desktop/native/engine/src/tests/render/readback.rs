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
