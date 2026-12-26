use crate::{
    transport,
    wire::{self, *},
    worker::{self, Ending},
    DecoderFactory,
};
use std::{
    sync::{mpsc, Arc},
    thread,
};
use weftcut_engine as e;
mod addressing;
mod depth;
mod endings;
mod sequences;
mod supplied;
#[path = "../../tests/support/mod.rs"]
pub(super) mod support;
mod values;
use support::*;

fn start(
    config: worker::Launch,
    factory: Arc<dyn e::FrameSourceFactory>,
) -> (App, mpsc::Receiver<Ending>) {
    let (mut app, read, write) = pipes(&config);
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        tx.send(worker::run(read, write, config, factory).unwrap())
            .unwrap()
    });
    app.hello();
    (app, rx)
}
fn real(mode: Mode) -> (App, mpsc::Receiver<Ending>) {
    start(launch(mode), Arc::new(DecoderFactory::default()))
}
fn done(mut app: App, rx: mpsc::Receiver<Ending>) {
    app.send(shutdown());
    assert_eq!(app.bye().fatal, None);
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
    app.disconnect();
}

#[test]
fn inspection_reports_accepted_ingress_and_returns_the_lease() {
    let (mut app, rx) = real(Mode::Inspection);
    let mut s = stage(1, 1);
    s.output = Format::Working;
    app.send(s);
    let Message::Planned(plan) = app.next(Kind::Planned).message else {
        unreachable!()
    };
    assert_eq!(plan.delivery, Delivery::Bytes);
    assert_eq!(plan.slots[0].source_kind, SourceKind::Planes);
    app.send(app.grant(&plan));
    let Message::Ready(ready) = app.next(Kind::Ready).message else {
        unreachable!()
    };
    let scope = ready.scope;
    let o = observe(scope, 1);
    app.send(o.clone());
    let Message::Capacity(q) = app.next(Kind::Capacity).message else {
        unreachable!()
    };
    assert_eq!(q.slots, plan.slots);
    let answer = app.batch(&q);
    app.send(answer);
    let record = app.next(Kind::Inspection);
    assert!(record.payload.is_empty());
    let Message::Inspection(p) = record.message else {
        unreachable!()
    };
    assert_eq!(p.selections.len(), 1);
    assert_eq!(p.selections[0].requested_source_us, I(0));
    let echo = p.observation.unwrap();
    assert_eq!(echo.page_observed_us, o.page_observed_us);
    assert_eq!(echo.main_send_us, o.main_send_us);
    assert!(echo.observed_us <= p.timing.copy_started_us);
    assert!(
        p.timing.copy_started_us <= p.timing.copy_completed_us
            && p.timing.copy_completed_us <= p.timing.published_us
    );
    app.send(Observe {
        audible_us: I(-1),
        sequence: U(2),
        ..o
    });
    app.send(Park {
        command: U(6),
        target: ParkTarget::Scope(scope),
    });
    let end = app.ended(1);
    assert_eq!(end.reason, Reason::Parked);
    assert_eq!(end.last_observation, Some(echo));
    assert_eq!(end.last_publication, Some(p.publication));
    assert_eq!(end.final_counters.scheduling.observations_rejected, U(1));
    assert_eq!(end.final_counters.released, U(1));
    assert_eq!(end.outstanding.leased, U(0));
    assert!(app.log.iter().any(
        |m| matches!(m,Message::Retired(t) if t.scope==scope && t.fixed_reservations==[U(1)])
    ));
    app.next(Kind::Parked);
    done(app, rx);
}

#[test]
fn a_retained_owner_opens_only_the_new_cursor_with_the_new_grant() {
    let (tx, counts) = mpsc::channel();
    let (mut app, rx) = start(
        launch(Mode::Inspection),
        Arc::new(crate::decoder::tests::Measured(tx)),
    );
    let mut owners = Vec::new();
    for (command, threads) in [(1, 1), (2, weftcut_media::stream::MAX_SOFTWARE_THREADS)] {
        let mut scene = stage(command, command as usize);
        for path in scene.paths.values_mut() {
            *path = weftcut_media::software::TINY_H264.into();
        }
        app.send(scene);
        let Message::Planned(p) = app.next(Kind::Planned).message else {
            unreachable!()
        };
        assert_eq!(
            p.retained.iter().map(|r| r.owner).collect::<Vec<_>>(),
            owners
        );
        let mut grant = app.grant(&p);
        grant.decoder_threads = 1;
        grant.software_threads = threads;
        app.send(grant);
        if command == 2 {
            assert_eq!(app.ended(1).final_counters.credits_transferred, U(1));
        }
        app.next(Kind::Ready);
        app.send(observe(p.scope, 1));
        let Message::Inspection(pic) = app.next(Kind::Inspection).message else {
            unreachable!()
        };
        assert_eq!(counts.try_iter().collect::<Vec<_>>(), [threads as usize]);
        assert_eq!(pic.selections.len(), command as usize);
        let current: Vec<_> = pic.selections.iter().map(|s| s.owner).collect();
        assert!(owners.iter().all(|id| current.contains(id)));
        owners = current;
    }
    app.send(shutdown());
    app.ended(2);
    app.bye();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

#[test]
fn candidate_rejections_preserve_the_serving_scene_and_settle_once() {
    let (mut app, rx) = real(Mode::Inspection);
    let serving = app.ready(stage(1, 0));
    let mut broken = stage(2, 0);
    broken.project.clear();
    app.send(broken);
    let Message::Invalid(i) = app.next(Kind::Invalid).message else {
        unreachable!()
    };
    assert!(
        matches!(i.error, Invalidity::Project(_))
            && i.previous_scene_usable
            && i.scope.session == U(0)
    );
    let mut unsupported = stage(3, 0);
    unsupported.project.get_mut("compositions").unwrap()["timeline"]["color_space"] = "Hdr".into();
    app.send(unsupported);
    let Message::Refused(f) = app.next(Kind::Refused).message else {
        unreachable!()
    };
    assert!(
        matches!(f.reason, Reason::Refused(Refusal::Other(_)))
            && f.previous_scene_usable
            && f.scope.session == U(0)
    );
    for n in [4, 5, 6, 7] {
        app.send(stage(n, 1));
        let Message::Planned(p) = app.next(Kind::Planned).message else {
            unreachable!()
        };
        if n == 4 {
            app.send(DenyPlan {
                scope: p.scope,
                command: p.command,
                plan: p.plan,
                request: p.request,
                reason: Denial::Area,
                detail: "area".into(),
            });
            app.next(Kind::Refused);
            assert_eq!(app.ended(n).reason, Reason::AdmissionDenied(Denial::Area));
        } else {
            let mut g = app.grant(&p);
            match n {
                5 => g.fixed_reservation = U(0),
                6 => g.software_threads = 0,
                _ => g.software_threads = weftcut_media::stream::MAX_SOFTWARE_THREADS + 1,
            }
            app.send(g);
            app.next(Kind::Invalid);
            assert_eq!(app.ended(n).reason, Reason::InvalidStage(StageError::Grant));
        }
    }
    app.send(observe(serving, 1));
    app.next(Kind::Inspection);
    app.send(shutdown());
    assert_eq!(app.ended(1).reason, Reason::Shutdown);
    assert_eq!(app.bye().last_session, Some(serving.session));
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

fn failures(mode: Mode) {
    let (mut app, rx) = real(mode);
    let mut video = stage(1, 1);
    video.paths.insert("item0".into(), "absent.mp4".into());
    let scope = app.ready(video);
    app.send(observe(scope, 1));
    let end = app.ended(1);
    let Reason::Source(f) = end.reason else {
        panic!("{:?}", end.reason)
    };
    assert_eq!(
        (f.path, f.version, f.decode_path, f.phase, f.kind),
        (
            "absent.mp4".into(),
            Some("revision".into()),
            DecodePath::Sw,
            SourcePhase::Open,
            SourceFailureKind::Io
        )
    );
    assert!(!f.message.is_empty());
    let mut still = stage(2, 1);
    still.paths.insert("item0".into(), "absent.png".into());
    still.project.get_mut("compositions").unwrap()["timeline"]["tracks"][0]["layers"][0]
        ["params"]["kind"] = "ImageOverlay".into();
    let item = &mut still.project.get_mut("media_pool").unwrap()["item0"];
    item["kind"] = "Image".into();
    item["animated"] = false.into();
    app.send(still);
    app.next(Kind::Refused);
    assert_eq!(
        app.ended(2).reason,
        Reason::Refused(Refusal::Still(StillFailure {
            path: "absent.png".into(),
            reason: StillError::Io("NotFound".into())
        }))
    );
    let mut shared = stage(3, 1);
    shared.project.get_mut("media_pool").unwrap()["item0"]["decode_path"]["lane"] =
        "d3d11va".into();
    app.send(shared);
    let Message::Refused(f) = app.next(Kind::Refused).message else {
        unreachable!()
    };
    assert_eq!(f.scope.session, U(0));
    assert_eq!(f.reason, Reason::Refused(Refusal::Transport));
    let mut invalid = stage(4, 0);
    invalid.project.clear();
    app.send(invalid);
    let Message::Invalid(i) = app.next(Kind::Invalid).message else {
        unreachable!()
    };
    assert_eq!((i.command, i.scope.session), (U(4), U(0)));
    assert!(matches!(i.error, Invalidity::Project(ref s) if !s.is_empty()));
    let mut refused = stage(5, 0);
    refused.project.get_mut("compositions").unwrap()["timeline"]["color_space"] = "Hdr".into();
    app.send(refused);
    let Message::Refused(f) = app.next(Kind::Refused).message else {
        unreachable!()
    };
    assert_eq!((f.command, f.scope.session), (U(5), U(0)));
    assert!(matches!(f.reason, Reason::Refused(Refusal::Other(ref s)) if !s.is_empty()));
    done(app, rx);
}
#[test]
fn inspection_preserves_adapter_and_decoder_failures() {
    failures(Mode::Inspection)
}

struct LateFailure(DecoderFactory);
struct BrokenCursor(Box<dyn e::FrameSource>);
impl e::FrameSourceFactory for LateFailure {
    fn supports(&self, s: &e::Source) -> Result<e::InputRequirements, e::Refusal> {
        self.0.supports(s)
    }
    fn open(
        &self,
        s: &e::Source,
        c: &e::OpenContext,
        cancel: &e::Cancel,
    ) -> Result<Box<dyn e::FrameSource>, e::OpenError> {
        let cursor = self.0.open(s, c, cancel)?;
        if s.version.as_deref() == Some("healthy") {
            return Ok(cursor);
        }
        Ok(Box::new(BrokenCursor(cursor)))
    }
}
impl e::FrameSource for BrokenCursor {
    fn input(&self) -> &e::Input {
        self.0.input()
    }
    fn frame_at_or_before(
        &mut self,
        t: i64,
        c: &e::Cancel,
        work: &mut e::DecodeWork,
    ) -> Result<e::Decode, e::SourceError> {
        if t == 0 {
            return self.0.frame_at_or_before(t, c, work);
        }
        Err(e::SourceError {
            phase: e::SourcePhase::Receive,
            kind: e::SourceFailureKind::Decode,
            message: "lost picture after opening".into(),
        })
    }
}

fn after_first(mode: Mode, kind: Kind) {
    let (mut app, rx) = start(
        launch(mode),
        Arc::new(LateFailure(DecoderFactory::default())),
    );
    let scope = app.ready(stage(1, 1));
    app.send(observe(scope, 1));
    app.next(kind);
    app.send(Observe {
        audible_us: I(100_000),
        ..observe(scope, 2)
    });
    let end = app.ended(1);
    assert_eq!(end.final_counters.published, U(1));
    assert_eq!(end.origin, Origin::Decoder);
    let Reason::Source(f) = end.reason else {
        panic!("lost source evidence")
    };
    assert_eq!(f.phase, SourcePhase::Receive);
    assert_eq!(f.kind, SourceFailureKind::Decode);
    assert_eq!(f.message, "lost picture after opening");
    assert_eq!(f.path, weftcut_media::software::TS_25);
    done(app, rx);
}

#[test]
fn inspection_keeps_the_failure_after_publication() {
    after_first(Mode::Inspection, Kind::Inspection)
}

#[test]
fn viewer_preserves_adapter_and_decoder_failures() {
    failures(Mode::Viewer)
}

#[test]
fn viewer_keeps_the_failure_after_publication() {
    after_first(Mode::Viewer, Kind::Picture)
}

fn reference(s: &Stage) -> Vec<u8> {
    render(s, 0).0
}

fn render(s: &Stage, audible_us: i64) -> (Vec<u8>, Option<i64>) {
    let scene = weftcut_project::describe(
        &serde_json::Value::Object(s.project.clone()),
        &Default::default(),
        |id| Ok(s.paths[id].clone().into()),
    )
    .unwrap();
    let (producer, control, clock) = e::create(Arc::new(DecoderFactory::default())).unwrap();
    let mut handle = control
        .stage(e::Stage {
            snapshot: e::Snapshot::new(&scene).unwrap(),
            policy: e::Policy::new(
                e::Timing::new(0, 1_000_000).unwrap(),
                0,
                false,
                false,
                s.policy.gpu_timeout_ms,
            )
            .unwrap(),
            adapter: if s.require_hardware {
                e::AdapterPolicy::RequireHardware
            } else {
                e::AdapterPolicy::AllowSoftware
            },
            output: e::OutputFormat::Rgba8,
        })
        .map_err(|_| ())
        .unwrap();
    handle
        .observations
        .observe(weftcut_playback::Observation {
            epoch: 1,
            sequence: 1,
            observed_us: clock.now_us(),
            audible_us,
            playing: false,
        })
        .unwrap();
    struct Stop(e::Control);
    impl e::Reports for Stop {
        fn ended(&mut self, _: &e::FinalReport) {
            self.0.shutdown()
        }
    }
    let mut pixels = vec![];
    let mut pts = None;
    let mut sink = e::Consume::new(
        |p, _| Ok(p.read_rgba()?),
        |info, bytes| {
            pts = info.selections.first().map(|s| s.pts_us);
            pixels = bytes;
            control.shutdown();
            Ok(())
        },
    )
    .unwrap();
    let exit = producer.run(
        &mut e::MemoryGovernor::new(u64::MAX, 1).unwrap(),
        &mut sink,
        &mut Stop(control.clone()),
    );
    assert_eq!(exit.last.unwrap().reason, e::EndReason::Shutdown);
    (pixels, pts)
}

#[test]
fn viewer_converts_the_paused_engine_picture_to_straight_alpha() {
    let s = stage(1, 1);
    let premultiplied = reference(&s);
    let (mut app, rx) = real(Mode::Viewer);
    let scope = app.ready(s);
    app.send(observe(scope, 1));
    let record = app.next(Kind::Picture);
    assert_eq!(record.payload.len(), premultiplied.len());
    assert_ne!(record.payload, premultiplied);
    for (out, src) in record
        .payload
        .as_chunks::<4>()
        .0
        .iter()
        .zip(premultiplied.as_chunks::<4>().0.iter())
    {
        assert_eq!(out[3], src[3]);
        for i in 0..3 {
            let expected = if src[3] == 0 {
                0
            } else {
                (f64::from(src[i]) * 255.0 / f64::from(src[3]))
                    .round()
                    .min(255.) as u8
            };
            assert_eq!(out[i], expected);
        }
    }
    app.send(Park {
        command: U(1),
        target: ParkTarget::Scope(scope),
    });
    app.ended(1);
    app.next(Kind::Parked);
    done(app, rx)
}

#[test]
fn only_an_exact_release_returns_a_written_picture() {
    let (mut app, rx) = real(Mode::Viewer);
    let scope = app.ready(stage(1, 0));
    app.send(observe(scope, 1));
    let Message::Picture(first) = app.next(Kind::Picture).message else {
        unreachable!()
    };
    let p = first.publication;
    let exact = Release {
        scope,
        epoch: p.epoch,
        output_set: p.output_set,
        output: p.output,
        ticket: p.ticket,
    };
    for wrong in [
        Release {
            epoch: U(2),
            ..exact.clone()
        },
        Release {
            output_set: U(0),
            ..exact.clone()
        },
        Release {
            output: 1,
            ..exact.clone()
        },
        Release {
            ticket: U(0),
            ..exact.clone()
        },
    ] {
        app.send(wrong)
    }
    app.send(observe(scope, 2));
    loop {
        let Message::Progress(progress) = app.next(Kind::Progress).message else {
            unreachable!()
        };
        if progress.counters.scheduling.completed.0 >= 2 {
            assert_eq!(progress.counters.released, U(0));
            assert_eq!(progress.last_publication, Some(p));
            break;
        }
    }
    app.send(exact.clone());
    let Message::Picture(second) = app.next(Kind::Picture).message else {
        unreachable!()
    };
    assert_eq!(second.publication.output, p.output);
    assert_eq!(second.publication.epoch, U(2));
    assert_ne!(second.publication.ticket, p.ticket);
    app.send(exact);
    app.send(shutdown());
    let end = app.ended(1);
    assert_eq!(end.final_counters.released, U(1));
    assert_eq!(end.outstanding.leased, U(1));
    app.bye();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

#[test]
fn full_picture_queue_returns_the_unpublished_output() {
    let mut config = launch(Mode::Viewer);
    config.allowance.picture_bytes = 1;
    let (mut app, rx) = start(config, Arc::new(DecoderFactory::default()));
    let scope = app.ready(stage(1, 0));
    app.send(observe(scope, 1));
    let end = app.ended(1);
    assert_eq!(
        end.reason,
        Reason::Output(SinkError::Failed("Full(Picture)".into()))
    );
    assert_eq!(end.final_counters.published, U(0));
    assert_eq!(end.final_counters.released, U(1));
    assert_eq!(end.outstanding.leased, U(0));
    done(app, rx)
}

#[test]
fn fatal_exit_settles_new_attempts_until_shutdown() {
    let (mut app, rx) = real(Mode::Inspection);
    let scope = app.ready(stage(1, 0));
    app.send(Fault {
        scope: None,
        origin: Origin::Page,
        kind: FaultKind::Presentation,
        message: "first".into(),
    });
    let end = app.ended(1);
    assert_eq!(end.scope, scope);
    assert_eq!(end.origin, Origin::Page);
    assert_eq!(end.reason, Reason::Host("first".into()));
    app.send(stage(2, 1));
    let Message::Refused(f) = app.next(Kind::Refused).message else {
        unreachable!()
    };
    assert_eq!((f.command, f.scope.session), (U(2), U(0)));
    assert!(!f.previous_scene_usable);
    app.send(shutdown());
    let bye = app.bye();
    assert_eq!(bye.fatal, Some(end.reason));
    assert_eq!(bye.last_session, Some(scope.session));
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

#[test]
fn scoped_fault_keeps_its_origin_and_does_not_poison_the_loop() {
    let (mut app, rx) = real(Mode::Inspection);
    let scope = app.ready(stage(1, 0));
    app.send(Fault {
        scope: Some(scope),
        origin: Origin::Preload,
        kind: FaultKind::Delivery,
        message: "delivery failed".into(),
    });
    let end = app.ended(1);
    assert_eq!(end.reason, Reason::Host("delivery failed".into()));
    assert_eq!(end.origin, Origin::Preload);
    let scope = app.ready(stage(2, 0));
    app.send(Park {
        command: U(1),
        target: ParkTarget::Scope(scope),
    });
    app.ended(2);
    app.next(Kind::Parked);
    done(app, rx)
}

#[test]
fn replacement_transfers_only_retained_credits_and_survives_denial() {
    for deny in [false, true] {
        let (mut app, rx) = real(Mode::Inspection);
        revisions(&mut app, deny);
        done(app, rx);
    }
}

#[test]
fn application_loss_interrupts_each_phase() {
    for phase in Loss::ALL {
        let config = launch(Mode::Inspection);
        let (mut app, read, write) = pipes(&config);
        let (tx, rx) = mpsc::channel();
        let factory = Arc::new(DecoderFactory::default());
        let remaining = Arc::downgrade(&factory);
        thread::spawn(move || {
            tx.send(worker::run(read, write, config, factory).unwrap())
                .unwrap()
        });
        app.lose(phase);
        assert_eq!(
            rx.recv_timeout(WATCH).unwrap(),
            Ending::ApplicationLost,
            "{phase:?}"
        );
        assert!(
            remaining.upgrade().is_none(),
            "producer or owner retained factory during {phase:?}"
        );
        app.terminal(transport::Terminal::Eof);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Point {
    PackedBytes(u64),
    Checking(u32),
    Listing,
    Reading(u32),
    Queued(u32),
    Stored(u64),
    Joined,
    Adapting(U),
    Before(Kind),
    After(Kind),
    Quoting,
    Publishing,
    #[cfg(any(windows, target_os = "macos"))]
    Written,
    #[cfg(windows)]
    Duplicate(u64),
    #[cfg(any(windows, target_os = "macos"))]
    ImportsDropped(bool),
    Rejected,
    Refusing,
    Withdrawing,
    Answering(Kind),
    Unbinding,
    Ready,
    Retired,
    InputEnded,
    OutputPending,
    Decode,
    Flush,
}
pub(super) type Probe = Arc<dyn Fn(Point) + Send + Sync>;
struct Gate {
    arrived: mpsc::Receiver<()>,
    resume: mpsc::Sender<()>,
}

impl Gate {
    fn at(point: Point) -> (Self, Probe) {
        let (notify, arrived) = mpsc::channel();
        let (resume, wait) = mpsc::channel();
        let once = std::sync::Mutex::new(Some(wait));
        (
            Self { arrived, resume },
            Arc::new(move |p| {
                if p == point {
                    let rx = once.lock().unwrap().take();
                    if let Some(rx) = rx {
                        let _ = notify.send(());
                        let _ = rx.recv_timeout(WATCH);
                    }
                }
            }),
        )
    }
    fn wait(&self) {
        self.arrived.recv_timeout(WATCH).unwrap()
    }
    fn open(&self) {
        self.resume.send(()).unwrap()
    }
}

fn applied(kind: Kind) -> (mpsc::Receiver<()>, Probe) {
    let (tx, rx) = mpsc::channel();
    (
        rx,
        Arc::new(move |point| {
            if point == Point::After(kind) {
                let _ = tx.send(());
            }
        }),
    )
}

fn controlled(config: worker::Launch, probes: Vec<Probe>) -> (App, mpsc::Receiver<Ending>) {
    let (mut app, read, write) = pipes(&config);
    let rx = with_streams(config, read, write, probes);
    app.hello();
    (app, rx)
}

fn with_streams(
    config: worker::Launch,
    read: impl io::Read + Send + 'static,
    write: impl io::Write + Send + 'static,
    probes: Vec<Probe>,
) -> mpsc::Receiver<Ending> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let end = super::run_inner(
            read,
            write,
            config,
            Arc::new(DecoderFactory::default()),
            Arc::new(move |p| {
                for probe in &probes {
                    probe(p)
                }
            }),
        )
        .unwrap();
        tx.send(end).unwrap();
    });
    rx
}

#[test]
fn lifecycle_overflow_cannot_partially_retire_a_park_batch() {
    let mut config = launch(Mode::Inspection);
    config.allowance.lifecycle = 2;
    let (hold, probe) = Gate::at(Point::Withdrawing);
    let (second, p2) = Gate::at(Point::After(Kind::Observe));
    let (mut app, rx) = controlled(config, vec![probe, p2]);
    app.send(stage(1, 1));
    let Message::Planned(p) = app.next(Kind::Planned).message else {
        unreachable!()
    };
    app.send(Park {
        command: U(1),
        target: ParkTarget::Scope(p.scope),
    });
    hold.wait();
    app.send(Park {
        command: U(2),
        target: ParkTarget::Scope(p.scope),
    });
    app.send(observe(p.scope, 1));
    second.wait();
    second.open();
    hold.open();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Transport);
    app.terminal(transport::Terminal::Eof);
    assert!(!app
        .log
        .iter()
        .any(|m| matches!(m, Message::Parked(_) | Message::Ended(_))));
}

#[test]
fn withdrawal_wins_before_and_after_answer_application() {
    for plan in [true, false] {
        for apply_first in [false, true] {
            let kind = if plan {
                Kind::Grant
            } else {
                Kind::CapacityAnswer
            };
            let (withdraw, w) = Gate::at(Point::Withdrawing);
            let (answer, a) = Gate::at(Point::Before(kind));
            let (park, h) = Gate::at(Point::After(Kind::Park));
            let (record, attempts) = mpsc::channel();
            let (mut app, rx) = controlled(
                launch(Mode::Inspection),
                vec![
                    w,
                    a,
                    h,
                    Arc::new(move |point| {
                        if point == Point::Answering(kind) {
                            let _ = record.send(());
                        }
                    }),
                ],
            );
            let (scope, decision, request) = if plan {
                app.send(stage(1, 1));
                let Message::Planned(p) = app.next(Kind::Planned).message else {
                    unreachable!()
                };
                (p.scope, Message::from(app.grant(&p)), p.request)
            } else {
                let scope = app.ready(stage(1, 1));
                app.send(observe(scope, 1));
                let Message::Capacity(q) = app.next(Kind::Capacity).message else {
                    unreachable!()
                };
                (scope, Message::from(app.batch(&q)), q.request)
            };
            app.send(Park {
                command: U(1),
                target: ParkTarget::Scope(scope),
            });
            park.wait();
            withdraw.wait();
            app.send(decision);
            if apply_first {
                park.open();
                answer.wait();
                withdraw.open()
            } else {
                withdraw.open()
            }
            let Message::Withdrawn(t) = app.next(Kind::Withdrawn).message else {
                unreachable!()
            };
            assert_eq!(t.request, request);
            assert_eq!(
                t.kind,
                if plan {
                    Question::Plan
                } else {
                    Question::Capacity
                }
            );
            assert_eq!(app.ended(1).reason, Reason::Parked);
            app.next(Kind::Parked);
            if apply_first {
                answer.open()
            } else {
                park.open()
            }
            assert!(!app
                .log
                .iter()
                .any(|m| matches!(m,Message::Retired(t) if !t.credits.is_empty() || plan)));
            done(app, rx);
            assert_eq!(
                attempts.try_iter().count(),
                0,
                "answered a withdrawn question"
            );
        }
    }
}

#[test]
fn park_by_command_survives_adaptation_and_ready() {
    for point in [Point::Adapting(U(1)), Point::Ready] {
        let (hold, p) = Gate::at(point);
        let (park, h) = Gate::at(Point::After(Kind::Park));
        let (mut app, rx) = controlled(launch(Mode::Inspection), vec![p, h]);
        app.send(stage(1, 0));
        if point == Point::Ready {
            let Message::Planned(p) = app.next(Kind::Planned).message else {
                unreachable!()
            };
            app.send(app.grant(&p));
        }
        hold.wait();
        app.send(Park {
            command: U(1),
            target: ParkTarget::StageCommand(U(1)),
        });
        park.wait();
        park.open();
        hold.open();
        if point == Point::Ready {
            app.next(Kind::Ready);
        }
        let end = app.ended(1);
        assert_eq!(end.reason, Reason::Parked);
        let Message::Parked(p) = app.next(Kind::Parked).message else {
            unreachable!()
        };
        assert_eq!(p.scope, end.scope);
        done(app, rx);
    }
}

#[test]
fn park_and_shutdown_cross_the_producers_quote() {
    for park in [false, true] {
        let (hold, p) = Gate::at(Point::Quoting);
        let (applied, h) = Gate::at(Point::After(if park { Kind::Park } else { Kind::Shutdown }));
        let (mut app, rx) = controlled(launch(Mode::Inspection), vec![p, h]);
        app.send(stage(1, 1));
        hold.wait();
        if park {
            app.send(Park {
                command: U(1),
                target: ParkTarget::StageCommand(U(1)),
            });
        } else {
            app.send(shutdown());
        }
        applied.wait();
        applied.open();
        hold.open();
        let Message::Planned(q) = app.next(Kind::Planned).message else {
            unreachable!()
        };
        let Message::Withdrawn(w) = app.next(Kind::Withdrawn).message else {
            unreachable!()
        };
        assert_eq!(w.request, q.request);
        let end = app.ended(1);
        assert_eq!(end.scope, q.scope);
        if park {
            assert_eq!(end.reason, Reason::Parked);
            app.next(Kind::Parked);
            app.send(shutdown());
        } else {
            assert_eq!(end.reason, Reason::Shutdown);
        }
        app.bye();
        assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
    }
}

#[test]
fn shutdown_during_adaptation_rejects_before_bye() {
    let (hold, p) = Gate::at(Point::Adapting(U(1)));
    let (exit, h) = Gate::at(Point::Retired);
    let (mut app, rx) = controlled(launch(Mode::Inspection), vec![p, h]);
    app.send(stage(1, 1));
    hold.wait();
    app.send(shutdown());
    exit.wait();
    exit.open();
    hold.open();
    let Message::Refused(r) = app.next(Kind::Refused).message else {
        unreachable!()
    };
    assert_eq!((r.scope.session, r.command), (U(0), U(1)));
    assert_eq!(app.bye().last_session, None);
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

fn release(scope: Scope, p: Publication) -> Release {
    Release {
        scope,
        epoch: p.epoch,
        output_set: p.output_set,
        output: p.output,
        ticket: p.ticket,
    }
}

#[test]
fn serving_observations_and_releases_pass_a_blocked_adapter() {
    let (hold, p) = Gate::at(Point::Adapting(U(2)));
    let (mut app, rx) = controlled(launch(Mode::Viewer), vec![p]);
    let scope = app.ready(stage(1, 0));
    app.send(observe(scope, 1));
    let Message::Picture(first) = app.next(Kind::Picture).message else {
        unreachable!()
    };
    app.send(stage(2, 1));
    hold.wait();
    app.send(observe(scope, 2));
    app.send(release(scope, first.publication));
    let Message::Picture(second) = app.next(Kind::Picture).message else {
        unreachable!()
    };
    assert_eq!((second.scope, second.publication.epoch), (scope, U(2)));
    hold.open();
    assert_eq!(app.ended(1).reason, Reason::Replaced);
    app.next(Kind::Ready);
    app.send(shutdown());
    app.ended(2);
    app.bye();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

#[test]
fn park_release_and_observation_cross_an_independent_end() {
    for retirement_first in [false, true] {
        for kind in [Kind::Park, Kind::Release, Kind::Observe] {
            let (unbind, u) = Gate::at(Point::Unbinding);
            let boundary = if retirement_first {
                Point::Before(kind)
            } else {
                Point::After(kind)
            };
            let (handler, h) = Gate::at(boundary);
            let armed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let flag = armed.clone();
            let (mut app, rx) = controlled(
                launch(Mode::Viewer),
                vec![
                    u,
                    Arc::new(move |p| {
                        if flag.load(std::sync::atomic::Ordering::Acquire) {
                            h(p)
                        }
                    }),
                ],
            );
            let mut s = stage(1, 2);
            s.project.get_mut("compositions").unwrap()["timeline"]["tracks"][1]["layers"][0]
                ["t_start_us"] = 100_000.into();
            s.paths.insert("item1".into(), "missing.mp4".into());
            let scope = app.ready(s);
            app.send(observe(scope, 1));
            let Message::Picture(first) = app.next(Kind::Picture).message else {
                unreachable!()
            };
            app.send(Observe {
                audible_us: I(200_000),
                ..observe(scope, 2)
            });
            let Message::Capacity(q) = app.next(Kind::Capacity).message else {
                unreachable!()
            };
            let a = app.batch(&q);
            app.send(a);
            unbind.wait();
            armed.store(true, std::sync::atomic::Ordering::Release);
            match kind {
                Kind::Park => app.send(Park {
                    command: U(1),
                    target: ParkTarget::Scope(scope),
                }),
                Kind::Release => app.send(release(scope, first.publication)),
                Kind::Observe => app.send(observe(scope, 3)),
                _ => unreachable!(),
            }
            handler.wait();
            unbind.open();
            let end = app.ended(1);
            assert!(matches!(end.reason, Reason::Source(_)));
            assert_eq!(end.last_observation.unwrap().epoch, U(2));
            assert_eq!(
                end.final_counters.released,
                U(u64::from(kind == Kind::Release && !retirement_first))
            );
            if kind == Kind::Park {
                app.next(Kind::Parked);
            }
            handler.open();
            done(app, rx)
        }
    }
}

#[test]
fn failure_flushing_the_handshake_interrupts_without_further_input() {
    struct Closed(std::io::PipeWriter);
    impl std::io::Write for Closed {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.write(b)
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Err(std::io::ErrorKind::BrokenPipe.into())
        }
    }
    let config = launch(Mode::Inspection);
    let (mut app, input, output) = pipes(&config);
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        tx.send(
            worker::run(
                input,
                Closed(output),
                config,
                Arc::new(DecoderFactory::default()),
            )
            .unwrap(),
        )
        .unwrap()
    });
    app.hello();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Transport);
    app.terminal(transport::Terminal::Eof);
}

#[test]
fn stalled_payload_does_not_strand_loss_or_shutdown() {
    for (shutdown_sent, close) in [(false, true), (true, true), (true, false)] {
        let mut config = launch(Mode::Viewer);
        config.retirement = std::time::Duration::from_secs(3);
        let (read, parent) = std::io::pipe().unwrap();
        let (child, write) = std::io::pipe().unwrap();
        let (stall, gate) = Stall::new(child);
        let mut app = App::connect(stall, parent, &config);
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            tx.send(worker::run(read, write, config, Arc::new(DecoderFactory::default())).unwrap())
                .unwrap()
        });
        app.stall(&gate);
        if shutdown_sent {
            app.send(shutdown())
        }
        if close {
            app.disconnect()
        }
        assert_eq!(
            rx.recv_timeout(WATCH).unwrap(),
            if !shutdown_sent {
                Ending::ApplicationLost
            } else {
                Ending::Deadline
            }
        );
        drop(gate);
        app.terminal(if !shutdown_sent {
            transport::Terminal::Eof
        } else {
            transport::Terminal::Bye
        });
    }
}

use std::io;
pub fn pipes(config: &worker::Launch) -> (App, io::PipeReader, io::PipeWriter) {
    let (read, parent) = io::pipe().unwrap();
    let (child, write) = io::pipe().unwrap();
    (App::connect(child, parent, config), read, write)
}

#[test]
fn admission_answer_lost_to_a_closed_cell_needs_no_retirement() {
    for kind in [Kind::Grant, Kind::CapacityAnswer] {
        let (withdraw, w) = Gate::at(Point::Withdrawing);
        let (answer, a) = Gate::at(Point::After(kind));
        let (mut app, rx) = controlled(launch(Mode::Inspection), vec![w, a]);
        let (scope, decision) = if kind == Kind::Grant {
            app.send(stage(1, 1));
            let Message::Planned(p) = app.next(Kind::Planned).message else {
                unreachable!()
            };
            (p.scope, Message::from(app.grant(&p)))
        } else {
            let scope = app.ready(stage(1, 1));
            app.send(observe(scope, 1));
            let Message::Capacity(q) = app.next(Kind::Capacity).message else {
                unreachable!()
            };
            (scope, Message::from(app.batch(&q)))
        };
        app.send(Park {
            command: U(1),
            target: ParkTarget::Scope(scope),
        });
        withdraw.wait();
        app.send(decision);
        answer.wait();
        answer.open();
        withdraw.open();
        app.next(Kind::Withdrawn);
        assert_eq!(app.ended(1).reason, Reason::Parked);
        app.next(Kind::Parked);
        assert!(!app
            .log
            .iter()
            .any(|m| matches!(m,Message::Retired(r) if kind==Kind::Grant||!r.credits.is_empty())));
        done(app, rx)
    }
}

#[test]
fn progress_cadence_and_queue_are_independent_of_final_counters() {
    for enabled in [false, true] {
        let mut config = launch(Mode::Inspection);
        if enabled {
            config.progress_us = u64::MAX
        } else {
            config.allowance.progress = 0
        }
        let (mut app, rx) = start(config, Arc::new(DecoderFactory::default()));
        let scope = app.ready(stage(1, 0));
        for epoch in 1..=2 {
            app.send(observe(scope, epoch));
            app.next(Kind::Inspection);
        }
        app.send(shutdown());
        let end = app.ended(1);
        assert_eq!(end.final_counters.published, U(2));
        let reports: Vec<_> = app
            .log
            .iter()
            .filter_map(|m| match m {
                Message::Progress(p) => Some(p.report_sequence),
                _ => None,
            })
            .collect();
        assert_eq!(reports, if enabled { vec![U(1)] } else { vec![] });
        app.bye();
        assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
    }
}

#[test]
fn viewer_requires_an_explicit_video_path_and_a_byte_format() {
    let (mut app, rx) = real(Mode::Viewer);
    let mut s = stage(1, 1);
    s.project.get_mut("media_pool").unwrap()["item0"]
        .as_object_mut()
        .unwrap()
        .remove("decode_path");
    let mut bad_format = stage(2, 0);
    bad_format.output = Format::Working;
    let mut bad_device = stage(3, 1);
    bad_device.project.get_mut("media_pool").unwrap()["item0"]["decode_path"] =
        serde_json::json!({"lane":"vaapi","device":"x\0y"});
    for packet in [s, bad_format, bad_device] {
        let command = packet.command;
        app.send(packet);
        let Message::Invalid(i) = app.next(Kind::Invalid).message else {
            unreachable!()
        };
        assert_eq!((i.command, i.scope.session), (command, U(0)));
        if command == U(1) {
            assert!(matches!(i.error, Invalidity::Project(s) if s.contains("decode_path")));
        } else {
            assert!(matches!(i.error, Invalidity::Host(_)));
        }
    }
    done(app, rx)
}

#[test]
fn inspection_plans_a_video_without_an_explicit_decode_path() {
    let (mut app, rx) = real(Mode::Inspection);
    let mut s = stage(1, 1);
    s.project.get_mut("media_pool").unwrap()["item0"]
        .as_object_mut()
        .unwrap()
        .remove("decode_path");
    app.ready(s);
    app.send(shutdown());
    assert_eq!(app.ended(1).reason, Reason::Shutdown);
    assert_eq!(app.bye().fatal, None);
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
    app.disconnect();
}

#[test]
fn aligned_quote_identifies_each_layer_when_two_media_share_a_file() {
    let (mut app, rx) = real(Mode::Inspection);
    let scope = app.ready(stage(1, 2));
    app.send(observe(scope, 1));
    app.next(Kind::Inspection);
    let mut next = stage(2, 2);
    next.project.get_mut("compositions").unwrap()["timeline"]["tracks"]
        .as_array_mut()
        .unwrap()
        .reverse();
    app.send(next);
    let Message::Planned(p) = app.next(Kind::Planned).message else {
        unreachable!()
    };
    assert_eq!(p.clips[0].media_id, "item1");
    assert_eq!(p.clips[1].media_id, "item0");
    assert_eq!(p.clips[0].path, p.clips[1].path);
    app.send(app.grant(&p));
    assert_eq!(app.ended(1).reason, Reason::Replaced);
    app.next(Kind::Ready);
    app.send(observe(p.scope, 1));
    let Message::Inspection(pic) = app.next(Kind::Inspection).message else {
        unreachable!()
    };
    for s in &pic.selections {
        let entry = p
            .clips
            .iter()
            .find(|c| c.clip_index == s.clip_index)
            .unwrap();
        assert_eq!(s.slot, entry.slot);
    }
    app.send(shutdown());
    app.ended(2);
    app.bye();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

#[test]
fn denial_of_foreground_capacity_ends_only_that_attempt() {
    let (mut app, rx) = real(Mode::Inspection);
    let scope = app.ready(stage(1, 1));
    app.send(observe(scope, 1));
    let Message::Capacity(q) = app.next(Kind::Capacity).message else {
        unreachable!()
    };
    app.send(CapacityAnswer {
        scope,
        request: q.request,
        decision: Decision::Denied(Denied {
            reason: Denial::Bytes,
            detail: "no space".into(),
        }),
    });
    let end = app.ended(1);
    assert_eq!(end.reason, Reason::AdmissionDenied(Denial::Bytes));
    assert_eq!(end.final_counters.credits_granted, U(0));
    done(app, rx);
}

#[test]
fn duplicate_capacity_answers_cannot_strand_the_reader() {
    use std::io::Write;
    struct Repeat {
        pipe: io::PipeWriter,
        buffer: Vec<u8>,
        limits: Limits,
        saved: Option<Message>,
        batch: Vec<u8>,
        copies: u8,
    }
    impl Write for Repeat {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.buffer.write(bytes)
        }
        fn flush(&mut self) -> io::Result<()> {
            let mut r = Record::read(&mut self.buffer.as_slice(), &mut vec![], self.limits, None)
                .unwrap()
                .unwrap();
            self.buffer.clear();
            if let Some(answer) = &self.saved {
                r.message = answer.clone();
                self.copies += 1;
            } else if r.message.kind() == Kind::CapacityAnswer {
                self.saved = Some(r.message.clone())
            }
            r.write(&mut self.batch, self.limits, None)
                .map_err(|_| io::ErrorKind::BrokenPipe)?;
            if self.saved.is_none() || self.copies == 2 {
                self.pipe.write_all(&self.batch)?;
                self.batch.clear();
            }
            self.pipe.flush()
        }
    }
    let config = launch(Mode::Inspection);
    let (read, pipe) = io::pipe().unwrap();
    let (child, write) = io::pipe().unwrap();
    let mut app = App::connect(
        child,
        Repeat {
            pipe,
            limits: config.limits,
            buffer: vec![],
            saved: None,
            batch: vec![],
            copies: 0,
        },
        &config,
    );
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        tx.send(worker::run(read, write, config, Arc::new(DecoderFactory::default())).unwrap())
            .unwrap()
    });
    app.hello();
    let scope = app.ready(stage(1, 1));
    app.send(observe(scope, 1));
    let Message::Capacity(q) = app.next(Kind::Capacity).message else {
        unreachable!()
    };
    let a = app.batch(&q);
    app.send(a);
    app.send(observe(scope, 2));
    app.send(observe(scope, 3));
    assert_eq!(
        rx.recv_timeout(WATCH).unwrap(),
        Ending::Protocol(Violation::Answer)
    );
    app.terminal(transport::Terminal::Protocol(Violation::Answer));
    assert_eq!(
        app.log
            .iter()
            .filter(|m| m.kind() == Kind::ProtocolError)
            .count(),
        1
    );
}

#[cfg(windows)]
mod shared;

#[test]
fn shared_offer_requires_a_windows_owner() {
    let mut config = launch(Mode::Viewer);
    config.delivery = Delivery::SharedD3d11;
    assert!(config.offer().deliveries.is_empty());
    #[cfg(windows)]
    {
        config.owner = Some(weftcut_d3d::HandleOwner::current().unwrap());
        assert_eq!(config.offer().deliveries, [Delivery::SharedD3d11]);
    }
}

#[test]
fn iosurface_is_not_offered_without_a_parent_channel() {
    let mut config = launch(Mode::Viewer);
    config.delivery = Delivery::SharedIosurface;
    assert!(config.offer().deliveries.is_empty());
}

#[cfg(target_os = "macos")]
#[test]
fn even_a_connected_inspector_cannot_offer_iosurfaces() {
    let name = format!("test.inspect.{}", std::process::id());
    let _main = weftcut_iosurface::Inbox::register(&name).unwrap();
    let mut config = launch(Mode::Inspection);
    config.delivery = Delivery::SharedIosurface;
    config.parent = Some(Arc::new(weftcut_iosurface::Parent::connect(&name).unwrap()));
    assert!(config.offer().deliveries.is_empty());
    config.mode = Mode::Viewer;
    assert_eq!(config.offer().deliveries, [Delivery::SharedIosurface]);
}

#[test]
fn render_divisor_sizes_the_quote_and_publication_in_both_modes() {
    for (mode, divisor, size) in [
        (Mode::Viewer, 2u16, (161u32, 120u32)),
        (Mode::Viewer, 4, (81, 60)),
        (Mode::Inspection, 4, (81, 60)),
    ] {
        let mut config = launch(mode.clone());
        if mode == Mode::Viewer {
            config.limits.max_payload_bytes = U(u64::from(size.0 * size.1 * 4));
        }
        let (mut app, rx) = start(config, Arc::new(DecoderFactory::default()));
        let mut s = stage(1, 1);
        s.render_divisor = divisor.try_into().unwrap();
        let root = &mut s.project.get_mut("compositions").unwrap()["timeline"];
        root["width"] = 321.into();
        root["height"] = 239.into();
        app.send(s);
        let Message::Planned(p) = app.next(Kind::Planned).message else {
            unreachable!()
        };
        assert_eq!((p.width, p.height), size);
        assert_eq!((p.slots[0].width, p.slots[0].height), (192, 144));
        assert_eq!(p.output_bytes, U(u64::from(size.0 * size.1 * 4)));
        assert_eq!(p.target_bytes, U(p.output_bytes.0 * 3));
        app.send(app.grant(&p));
        app.next(Kind::Ready);
        app.send(observe(p.scope, 1));
        if mode == Mode::Viewer {
            let record = app.next(Kind::Picture);
            assert_eq!(record.payload.len() as u64, p.output_bytes.0);
            let Message::Picture(pic) = record.message else {
                unreachable!()
            };
            app.send(release(p.scope, pic.publication));
        } else {
            app.next(Kind::Inspection);
        }
        app.send(Park {
            command: U(1),
            target: ParkTarget::Scope(p.scope),
        });
        app.ended(1);
        app.next(Kind::Parked);
        done(app, rx);
    }
}
