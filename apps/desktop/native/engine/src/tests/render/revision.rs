use super::*;

#[test]
fn repeated_content_identity_keeps_the_import_even_when_the_supplied_bytes_change() {
    // Deliberately supply different bytes under the old identity. A second
    // upload would reveal the later timestamp's luma.
    let run = Run::with(
        nv12(),
        vec![Action {
            call: Call::Decode(PERIOD + 17),
            gate: None,
            fault: Some(Fault::SameContent),
        }],
    );
    let mut h = run.start(layers(&[80]));
    let a = run.picture();
    let b = run.seek(&mut h, 2, PERIOD);
    assert_ne!(a.selections[0].pts_us, b.selections[0].pts_us);
    assert_picture(&a, 80, 0, nv12());
    assert_eq!(a.bytes, b.bytes);
    run.stop();
}

#[test]
fn later_scene_reuses_the_pipeline_saved_after_plane_conversion() {
    let run = Run::new();
    let _first = run.start(layers(&[90]));
    let a = run.picture();
    assert_picture(&a, 90, 0, nv12());
    let _other = run.start(candidate(
        description(nv12(), &[(65, 0, PERIOD)]),
        OutputFormat::Working,
    ));
    let other = run.picture();
    let _last = run.start(layers(&[120]));
    let b = run.picture();
    assert_eq!(a.device, b.device);
    assert_picture(&b, 120, 0, nv12());
    run.stop();

    // Only the captured pipelines remain. Each compiled render pipeline owns
    // a device reference, whereas cloning its handle shares that owner. Dropping
    // the first bundle must release no more than dropping an ordinary clone,
    // even for the plane conversion learned after configuration.
    let device = a.device.as_core().unwrap();
    let released = |pipeline: weftcut_video::compositor::Pipeline| {
        let before = Arc::strong_count(&device);
        drop(pipeline);
        before - Arc::strong_count(&device)
    };
    let shared = released(b.pipeline.clone());
    assert!(released(other.pipeline) > shared);
    assert_eq!(released(a.pipeline), shared);
}

#[test]
fn seek_during_queued_close_destroys_once_before_replacement_opens() {
    let (action, go) = block(Call::Decode(PERIOD + 17), None);
    let (events, calls) = mpsc::channel();
    let (p, c, _) = build(
        Arc::new(Synthetic {
            desc: nv12(),
            script: Arc::new(Mutex::new([action].into())),
            events,
        }),
        Clock::manual().0,
    )
    .unwrap();
    let bell = p.ingress.bell.clone();
    let (wait, idle) = mpsc::channel();
    bell.parked.set(wait).unwrap();
    let mut h = c
        .stage(candidate(
            description(
                nv12(),
                &[
                    (40, 0, 4 * PERIOD),
                    (60, 0, PERIOD),
                    (80, PERIOD, 4 * PERIOD),
                ],
            ),
            OutputFormat::Rgba8,
        ))
        .ok()
        .unwrap();
    h.observations.observe(sample(1)).unwrap();
    struct OneWorker(MemoryGovernor);
    impl Governor for OneWorker {
        type Binding = Binding;
        fn plan(&mut self, p: &Plan, reply: Reply<Grant<Binding>>) -> Result<(), HostError> {
            let mut g = grant(p.id, 1, p.output_bytes);
            g.max_active_decoders = 2;
            reply.answer(g).unwrap();
            Ok(())
        }
        fn capacity(
            &mut self,
            d: &CapacityDemand,
            r: Reply<CapacityDecision>,
        ) -> Result<(), HostError> {
            self.0.capacity(d, r)
        }
        fn retired(&mut self, ids: &[CreditId]) {
            self.0.retired(ids)
        }
        fn withdrawn(&mut self, _: AdmissionId) {}
    }
    let (out, result) = mpsc::channel();
    struct Witness(Sender<Result<(), EndReason>>, u64);
    impl Reports for Witness {
        fn progress(&mut self, r: &SessionReport) {
            if r.counters.published > self.1 {
                self.1 = r.counters.published;
                self.0.send(Ok(())).unwrap();
            }
        }
        fn ended(&mut self, r: &FinalReport) {
            self.0.send(Err(r.reason.clone())).ok();
        }
    }
    let worker = thread::spawn(move || {
        let mut g = OneWorker(MemoryGovernor::new(u64::MAX, 2).unwrap());
        p.run(
            &mut g,
            &mut Out {
                sync: true,
                ..Default::default()
            },
            &mut Witness(out, 0),
        )
    });
    recv(&result).unwrap();
    h.observations
        .observe(Observation {
            audible_us: PERIOD,
            ..sample(2)
        })
        .unwrap();
    let cancel = loop {
        let (call, _, cancel) = recv(&calls);
        if call == Call::Decode(PERIOD + 17) {
            break cancel;
        }
    };
    // The first slot holds the only worker. Once the producer parks, the
    // second slot's close is queued behind that decode and cannot have run.
    let iteration = bell.iterations.load(Ordering::Acquire);
    while recv(&idle) < iteration {}
    h.observations
        .observe(Observation {
            audible_us: 2 * PERIOD,
            ..sample(3)
        })
        .unwrap();
    assert!(cancel.is_cancelled());
    go.send(()).unwrap();
    assert_eq!(recv(&result), Ok(()));
    let order: Vec<_> = calls
        .try_iter()
        .map(|e| e.0)
        .filter(|c| matches!(c, Call::Drop | Call::Open))
        .collect();
    assert_eq!(order, [Call::Drop, Call::Open]);
    c.shutdown();
    let d = worker.join().unwrap().last.unwrap().counters.decoder;
    assert_eq!((d.opens, d.closes), (3, 3));
}

#[test]
fn two_producers_publish_on_independent_devices() {
    let a = Run::new();
    let b = Run::new();
    let mut x = a.start(layers(&[60]));
    let mut y = b.start(layers(&[120]));
    let first = a.picture();
    let second = b.picture();
    assert_ne!(first.producer, second.producer);
    assert_ne!(first.device, second.device);
    assert_picture(&first, 60, 0, nv12());
    assert_picture(&second, 120, 0, nv12());
    assert_picture(&a.seek(&mut x, 2, PERIOD), 60, PERIOD, nv12());
    assert_picture(&b.seek(&mut y, 2, PERIOD), 120, PERIOD, nv12());
    a.stop();
    b.stop();
    assert_eq!(first.instance, second.instance);
}

#[test]
fn device_creation_never_overlaps() {
    let start = Arc::new(std::sync::Barrier::new(4));
    let creators: Vec<_> = (0..4)
        .map(|_| {
            let start = start.clone();
            std::thread::spawn(move || {
                let bell = Arc::new(Bell::new().unwrap());
                start.wait();
                video::Graphics::new(layers(&[70]).adapter, &bell).unwrap();
            })
        })
        .collect();
    for creator in creators {
        creator.join().unwrap();
    }
    assert!(
        !video::creating::overlapped(),
        "two device creations ran at the same time"
    );
}

#[test]
fn copy_rejects_matching_storage_on_another_device() {
    let bell = Arc::new(Bell::new().unwrap());
    let stage = layers(&[70]);
    let surface = || {
        Rc::new(video::Graphics::new(stage.adapter, &bell).unwrap())
            .configure(&stage, Clock::manual().0)
            .unwrap()
    };
    let source = surface();
    let other = surface();
    let target = Target::new(Some(&other));
    let destination = target.allocate().unwrap();
    let frame = stage.snapshot.grid().frame(0).unwrap();
    let picture = Picture::new(Target::new(Some(&source)), frame, &[]);
    assert_ne!(picture.target.device().unwrap(), target.device().unwrap());
    assert_eq!(picture.copy_to(&destination), Err(CopyError::Incompatible));
    picture
        .copy_to(&picture.target.allocate().unwrap())
        .unwrap();
}
