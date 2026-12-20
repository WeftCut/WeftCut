use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Condvar, Mutex,
    },
    thread,
    time::Duration,
};
use weftcut_color::{Alpha, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_engine::{
    serve::{self, Event, EventSender, Governor, Plan, SessionEvent, SessionReports, Sink},
    video::{
        Backend, FrameData, FrameSource, FrameSourceDesc, FrameSourceFactory, FrameTransport,
        OpenedFrameSource, Picture, Renderer, SourceFailure, SourceFrame, SourceResult,
    },
};
use weftcut_playback::Observation;
use weftcut_video::{description::SceneDescription, DecodePath, FrameDesc, PlaneLayout, Source};

#[derive(Clone, Debug, PartialEq, Eq)]
enum Record {
    Plan(Vec<usize>),
    Capacity(Vec<usize>, bool, bool),
    Retired(Vec<usize>, bool),
    Picture(u64, u64, i64),
    Output(u64, usize),
    Window(i64, i64),
    Report(SessionEvent),
}

#[derive(Default)]
struct Log {
    records: Mutex<Vec<Record>>,
    changed: Condvar,
}

impl Log {
    fn push(&self, record: Record) {
        self.records.lock().unwrap().push(record);
        self.changed.notify_all();
    }

    fn snapshot(&self) -> Vec<Record> {
        self.records.lock().unwrap().clone()
    }

    fn wait_for(&self, predicate: impl Fn(&[Record]) -> bool) {
        let mut records = self.records.lock().unwrap();
        while !predicate(&records) {
            let (next, timeout) = self
                .changed
                .wait_timeout(records, Duration::from_secs(20))
                .unwrap();
            records = next;
            assert!(
                !timeout.timed_out(),
                "producer did not reach the requested event: {records:?}"
            );
        }
    }
}

struct TestGovernor {
    log: Arc<Log>,
    events: Arc<Mutex<Option<EventSender>>>,
    deny_after: Option<usize>,
    foreground_calls: usize,
}

impl Governor for TestGovernor {
    fn plan(&mut self, plan: &Plan) -> serve::Result<()> {
        self.log.push(Record::Plan(plan.retained.clone()));
        self.events
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .send(Event::Grant { workers: 2 })
    }

    fn capacity(&mut self, slots: &[usize]) -> serve::Result<bool> {
        self.foreground_calls += 1;
        let granted = self
            .deny_after
            .is_none_or(|after| self.foreground_calls < after);
        self.log
            .push(Record::Capacity(slots.to_vec(), false, granted));
        Ok(granted)
    }

    fn spare(&mut self, slot: usize) -> serve::Result<bool> {
        self.log.push(Record::Capacity(vec![slot], true, true));
        Ok(true)
    }

    fn retired(&mut self, slots: &[usize]) -> serve::Result<()> {
        self.log.push(Record::Retired(slots.to_vec(), false));
        Ok(())
    }

    fn spare_retired(&mut self) -> serve::Result<()> {
        self.log.push(Record::Retired(Vec::new(), true));
        Ok(())
    }
}

struct TestSink {
    log: Arc<Log>,
    outputs: usize,
    clock: serve::Clock,
}

impl Sink for TestSink {
    fn opened(&mut self, _renderer: &Renderer<'_>) -> serve::Result<()> {
        Ok(())
    }

    fn outputs(&self) -> usize {
        self.outputs
    }

    fn picture(
        &mut self,
        picture: &Picture<'_>,
        epoch: u64,
        ticket: u64,
        output: usize,
    ) -> serve::Result<()> {
        self.log
            .push(Record::Picture(epoch, ticket, picture.position_us));
        self.log
            .push(Record::Window(picture.position_us, self.clock.now()));
        self.log.push(Record::Output(ticket, output));
        Ok(())
    }
}

struct TestReports(Arc<Log>);

impl SessionReports for TestReports {
    fn report(&mut self, event: SessionEvent) -> serve::Result<()> {
        self.0.push(Record::Report(event));
        Ok(())
    }
}

struct Block {
    entered: mpsc::SyncSender<()>,
    resume: AtomicBool,
    seen_cancel: mpsc::SyncSender<bool>,
}

struct MemoryFactory {
    planes: Arc<Vec<u8>>,
    frame: FrameDesc,
    block: Option<Arc<Block>>,
    refusal: Option<String>,
    opens: Arc<AtomicUsize>,
    open_failure: Option<String>,
    frame_failure: bool,
}

struct MemorySource {
    planes: Arc<Vec<u8>>,
    block: Option<Arc<Block>>,
    first: Arc<AtomicBool>,
    frame_failure: bool,
}

impl FrameSourceFactory for MemoryFactory {
    fn transport(&self) -> FrameTransport {
        FrameTransport::Planes
    }

    fn can_carry(&self, source: &Source) -> Result<(), String> {
        match &self.refusal {
            Some(reason) if source.decode_path != DecodePath::Software => Err(reason.clone()),
            _ => Ok(()),
        }
    }

    fn open(&self, _source: &Source) -> SourceResult<OpenedFrameSource> {
        self.opens.fetch_add(1, Ordering::Relaxed);
        if let Some(message) = &self.open_failure {
            return Err(message.clone().into());
        }
        Ok(OpenedFrameSource {
            source: Box::new(MemorySource {
                planes: self.planes.clone(),
                block: self.block.clone(),
                first: Arc::new(AtomicBool::new(true)),
                frame_failure: self.frame_failure,
            }),
            description: FrameSourceDesc::Planes(self.frame),
        })
    }
}

impl FrameSource for MemorySource {
    fn frame_at_or_before(
        &mut self,
        source_us: i64,
        cancelled: &dyn Fn() -> bool,
    ) -> SourceResult<Option<SourceFrame>> {
        if let Some(block) = &self.block {
            if self.first.swap(false, Ordering::AcqRel) {
                let _ = block.entered.send(());
                loop {
                    if cancelled() {
                        let _ = block.seen_cancel.send(true);
                        return Ok(None);
                    }
                    if block.resume.load(Ordering::Acquire) {
                        let was_cancelled = cancelled();
                        let _ = block.seen_cancel.send(was_cancelled);
                        if was_cancelled {
                            return Ok(None);
                        }
                        break;
                    }
                    thread::yield_now();
                }
            }
        }
        if cancelled() {
            return Ok(None);
        }
        if self.frame_failure {
            return Err("frame failure".into());
        }
        Ok(Some(SourceFrame {
            pts_us: source_us,
            data: FrameData::Planes(self.planes.clone()),
        }))
    }
}

fn factory(block: Option<Arc<Block>>) -> Arc<MemoryFactory> {
    factory_with_refusal(block, None)
}

fn factory_with_refusal(block: Option<Arc<Block>>, refusal: Option<String>) -> Arc<MemoryFactory> {
    let width = 320;
    let height = 240;
    Arc::new(MemoryFactory {
        planes: Arc::new(
            std::iter::repeat_n(96, width * height)
                .chain(std::iter::repeat_n([128, 128], width * height / 4).flatten())
                .collect(),
        ),
        frame: FrameDesc {
            size: (width as u32, height as u32),
            layout: PlaneLayout::Nv12,
            color: ColorDesc {
                primaries: Primaries::Bt709,
                transfer: Transfer::Bt1886,
                encoding: Encoding::YCbCr(Matrix::Bt709),
                full_range: false,
                bits: Some(8),
                alpha: Alpha::Opaque,
            },
        },
        block,
        refusal,
        opens: Arc::new(AtomicUsize::new(0)),
        open_failure: None,
        frame_failure: false,
    })
}

/// Carries software sources only.
fn refusing_factory() -> Arc<MemoryFactory> {
    factory_with_refusal(None, Some("test factory refusal".into()))
}

fn hardware_project() -> serde_json::Value {
    let mut project = project();
    project["media_pool"]["bars"]["decode_path"] = serde_json::json!({"lane":"d3d11va"});
    project
}

fn project() -> serde_json::Value {
    serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap()
}

fn description(project: &serde_json::Value) -> SceneDescription {
    weftcut_project::describe(project, |id| Ok(PathBuf::from(id))).unwrap()
}

fn two_cut(start_us: u64) -> serde_json::Value {
    let mut project = project();
    let root = &mut project["compositions"]["timeline"]["tracks"][0]["layers"];
    let mut second = root[0].clone();
    second["id"] = "middle".into();
    second["t_start_us"] = start_us.into();
    second["t_end_us"] = 1_000_000.into();
    second["params"]["media"] = "middle".into();
    second["params"]["src_out_us"] = (1_000_000 - start_us).into();
    root.as_array_mut().unwrap().push(second);
    project["media_pool"]["middle"] = project["media_pool"]["bars"].clone();
    weftcut_video::Snapshot::new(&description(&project)).unwrap();
    project
}

fn future_cut(at_us: u64) -> serde_json::Value {
    let mut project = two_cut(at_us);
    let root = &mut project["compositions"]["timeline"]["tracks"][0]["layers"];
    root[0]["t_end_us"] = at_us.into();
    root[0]["params"]["src_out_us"] = at_us.into();
    root[1]["t_start_us"] = at_us.into();
    project
}

struct Running {
    events: EventSender,
    grant_sender: Arc<Mutex<Option<EventSender>>>,
    clock: serve::Clock,
    join: thread::JoinHandle<std::result::Result<(), JoinFailure>>,
    log: Arc<Log>,
}

#[derive(Debug)]
enum JoinFailure {
    Source(SourceFailure),
    Other(String),
}

impl std::fmt::Display for JoinFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Source(error) => error.fmt(formatter),
            Self::Other(message) => formatter.write_str(message),
        }
    }
}

fn start(factory: Arc<MemoryFactory>, deny_after: Option<usize>) -> Running {
    start_with_outputs(factory, deny_after, 1)
}

fn start_with_outputs(
    factory: Arc<MemoryFactory>,
    deny_after: Option<usize>,
    outputs: usize,
) -> Running {
    start_with_policy(factory, deny_after, outputs, serve::Policy::default())
}

fn start_with_policy(
    factory: Arc<MemoryFactory>,
    deny_after: Option<usize>,
    outputs: usize,
    policy: serve::Policy,
) -> Running {
    let log = Arc::new(Log::default());
    let (events, clock, mut loop_value) = serve::new(policy).unwrap();
    let grant_sender = Arc::new(Mutex::new(Some(events.clone())));
    let governor = TestGovernor {
        log: log.clone(),
        events: grant_sender.clone(),
        deny_after,
        foreground_calls: 0,
    };
    let sink = TestSink {
        log: log.clone(),
        outputs,
        clock,
    };
    let reports = TestReports(log.clone());
    let backend = Backend::new(factory, false);
    let join = thread::spawn(move || {
        let mut governor = governor;
        let mut sink = sink;
        let mut reports = reports;
        loop_value
            .run(backend, &mut governor, &mut sink, &mut reports)
            .map_err(|error| match error.downcast::<SourceFailure>() {
                Ok(source) => JoinFailure::Source(*source),
                Err(other) => JoinFailure::Other(other.to_string()),
            })
    });
    Running {
        events,
        grant_sender,
        clock,
        join,
        log,
    }
}

fn stage(events: &EventSender, scene: &serde_json::Value) {
    events
        .send(Event::Stage(Ok(serve::Stage {
            description: description(scene),
            workers: 2,
        })))
        .unwrap();
}

fn failure_project() -> serde_json::Value {
    let mut scene = project();
    scene["media_pool"]["bars"]["version"] = "revision-one".into();
    scene
}

fn assert_source_failure(error: JoinFailure, message: &str) {
    let JoinFailure::Source(failure) = error else {
        panic!("expected typed source failure")
    };
    assert_eq!(failure.path, PathBuf::from("bars"));
    assert_eq!(failure.version.as_deref(), Some("revision-one"));
    assert_eq!(failure.decode_path, DecodePath::Software);
    assert_eq!(failure.message, message);
}

#[test]
fn a_factory_open_failure_reaches_the_loop_caller_with_source_identity() {
    let mut source_factory = factory(None);
    Arc::get_mut(&mut source_factory).unwrap().open_failure = Some("open failure".into());
    let running = start(source_factory, None);
    stage(&running.events, &failure_project());
    let error = running.join.join().unwrap().unwrap_err();
    assert_source_failure(error, "open failure");
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_later_frame_failure_reaches_the_loop_caller_with_source_identity() {
    let mut source_factory = factory(None);
    Arc::get_mut(&mut source_factory).unwrap().frame_failure = true;
    let running = start(source_factory, None);
    stage(&running.events, &failure_project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    observe(&running.events, &running.clock, 1, 0, false);
    let error = running.join.join().unwrap().unwrap_err();
    assert_source_failure(error, "frame failure");
}

#[test]
fn factory_refusal_answers_unsupported_without_opening_and_accepts_the_next_stage() {
    let factory = refusing_factory();
    let opens = factory.opens.clone();
    let running = start(factory, None);
    stage(&running.events, &hardware_project());
    let refusal = Record::Report(SessionEvent::Unsupported("test factory refusal".into()));
    running.log.wait_for(|records| records.contains(&refusal));
    assert_eq!(opens.load(Ordering::Relaxed), 0);
    assert!(!running
        .log
        .snapshot()
        .iter()
        .any(|record| matches!(record, Record::Plan(_))));

    running
        .events
        .send(Event::Stage(Err("no scene to stage".into())))
        .unwrap();
    running.log.wait_for(|records| {
        records.contains(&Record::Report(SessionEvent::Unsupported(
            "no scene to stage".into(),
        )))
    });
    running.grant_sender.lock().unwrap().take();
    drop(running.events);
    running.join.join().unwrap().unwrap();
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_revision_the_factory_refuses_answers_unsupported_and_opens_nothing_more() {
    let factory = refusing_factory();
    let opens = factory.opens.clone();
    let running = start(factory, None);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    let opened = opens.load(Ordering::Relaxed);
    stage(&running.events, &hardware_project());
    let refusal = Record::Report(SessionEvent::Unsupported("test factory refusal".into()));
    running.log.wait_for(|records| records.contains(&refusal));
    assert_eq!(opens.load(Ordering::Relaxed), opened);
    let plans = running
        .log
        .snapshot()
        .iter()
        .filter(|record| matches!(record, Record::Plan(_)))
        .count();
    assert_eq!(plans, 1);
    park(running);
}

fn observe(events: &EventSender, clock: &serve::Clock, epoch: u64, audible_us: i64, playing: bool) {
    observe_with_lead(events, clock, epoch, audible_us, playing, 0);
}

fn observe_with_lead(
    events: &EventSender,
    clock: &serve::Clock,
    epoch: u64,
    audible_us: i64,
    playing: bool,
    lead: i64,
) {
    events
        .send(Event::Observation {
            sample: Observation {
                epoch,
                observed_us: clock.now(),
                audible_us,
                playing,
            },
            lead,
        })
        .unwrap();
}

fn picture_records(log: &Log) -> Vec<(u64, u64, i64)> {
    log.snapshot()
        .into_iter()
        .filter_map(|record| match record {
            Record::Picture(epoch, ticket, position) => Some((epoch, ticket, position)),
            _ => None,
        })
        .collect()
}

/// Gives each picture back as it is handed out, until `done` holds.
fn release_until(running: &Running, done: impl Fn(&[Record]) -> bool) {
    let released = std::cell::Cell::new(0);
    running.log.wait_for(|records| {
        let tickets = records.iter().filter_map(|record| match record {
            Record::Picture(_, ticket, _) => Some(*ticket),
            _ => None,
        });
        for ticket in tickets.skip(released.get()) {
            running.events.send(Event::Release(ticket)).unwrap();
            released.set(released.get() + 1);
        }
        done(records)
    });
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_lead_of_many_frames_hands_out_pictures_that_far_ahead() {
    const LEAD: i64 = 500_000;
    let running = start_with_outputs(factory(None), None, 3);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    let observed = running.clock.now();
    observe_with_lead(&running.events, &running.clock, 1, 0, true, LEAD);
    // The clock reads at most `at - observed` when a picture is handed out.
    // Only a lead of several frames puts a picture this far ahead of it.
    release_until(&running, |records| {
        records.iter().any(|record| {
            matches!(record, Record::Window(position, at) if *position > *at - observed + LEAD / 4)
        })
    });
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_longer_expiry_keeps_an_older_observation_producing() {
    let age = serve::Policy::default().observation_expiry_us + 100_000;
    let policy = serve::Policy {
        observation_expiry_us: age * 100,
        ..serve::Policy::default()
    };
    let running = start_with_policy(factory(None), None, 1, policy);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    while running.clock.now() <= age {
        std::thread::sleep(Duration::from_millis(10));
    }
    running
        .events
        .send(Event::Observation {
            sample: Observation {
                epoch: 1,
                observed_us: running.clock.now() - age,
                audible_us: 0,
                playing: true,
            },
            lead: 0,
        })
        .unwrap();
    // The last frame's window never closes, so a loop that still trusts the
    // observation hands out a picture however slow the adapter is.
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|record| matches!(record, Record::Picture(1, _, _)))
    });
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_zero_cut_look_ahead_asks_for_no_spare_before_the_cut() {
    const CUT: i64 = 800_000;
    // One observation has to last past the cut.
    let policy = serve::Policy {
        cut_lookahead_us: 0,
        observation_expiry_us: 60_000_000,
    };
    let running = start_with_policy(factory(None), None, 1, policy);
    stage(&running.events, &future_cut(CUT as u64));
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    observe(&running.events, &running.clock, 1, 0, true);
    release_until(&running, |records| {
        records
            .iter()
            .any(|record| matches!(record, Record::Picture(1, _, position) if *position >= CUT))
    });
    assert!(!running
        .log
        .snapshot()
        .iter()
        .any(|record| matches!(record, Record::Capacity(_, true, _))));
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_decoder_whose_next_clip_is_beyond_the_look_ahead_is_retired() {
    const NEXT: i64 = 500_000;
    let policy = serve::Policy {
        cut_lookahead_us: 100_000,
        ..serve::Policy::default()
    };
    let running = start_with_policy(factory(None), None, 1, policy);
    // The first clip ends early; the second reuses its decoder slot after a gap.
    let mut scene = future_cut(NEXT as u64);
    let first = &mut scene["compositions"]["timeline"]["tracks"][0]["layers"][0];
    first["t_end_us"] = 300_000.into();
    first["params"]["src_out_us"] = 300_000.into();
    stage(&running.events, &scene);
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    // In the gap, further from the second clip than the look-ahead.
    observe(&running.events, &running.clock, 1, NEXT - 150_000, false);
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|record| matches!(record, Record::Picture(1, _, _)))
    });
    let slot = weftcut_video::Snapshot::new(&description(&scene))
        .unwrap()
        .clips()[1]
        .slot;
    let records = running.log.snapshot();
    assert!(
        records.contains(&Record::Retired(vec![slot], false)),
        "{records:?}"
    );
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn output_leases_are_assigned_released_and_reused_by_ticket() {
    let running = start_with_outputs(factory(None), None, 2);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    observe_with_lead(&running.events, &running.clock, 1, 0, true, 50_000);
    running.log.wait_for(|records| {
        records
            .iter()
            .filter(|record| matches!(record, Record::Picture(1, _, _)))
            .count()
            >= 2
            && records
                .iter()
                .filter(|record| matches!(record, Record::Output(_, _)))
                .count()
                >= 2
    });
    let pictures = picture_records(&running.log);
    let outputs: Vec<_> = running
        .log
        .snapshot()
        .into_iter()
        .filter_map(|record| match record {
            Record::Output(ticket, output) if pictures.iter().any(|p| p.1 == ticket) => {
                Some((ticket, output))
            }
            _ => None,
        })
        .collect();
    assert_ne!(outputs[0].1, outputs[1].1);
    running.events.send(Event::Release(u64::MAX)).unwrap();
    running.events.send(Event::Release(pictures[0].1)).unwrap();
    running.log.wait_for(|records| {
        records
            .iter()
            .filter(|record| matches!(record, Record::Picture(1, _, _)))
            .count()
            >= 3
            && records
                .iter()
                .filter(|record| matches!(record, Record::Output(_, _)))
                .count()
                >= 3
    });
    let pictures = picture_records(&running.log);
    let reused = running
        .log
        .snapshot()
        .into_iter()
        .find_map(|record| match record {
            Record::Output(ticket, output) if ticket == pictures[2].1 => Some(output),
            _ => None,
        })
        .unwrap();
    assert_eq!(reused, outputs[0].1);
    running.events.send(Event::Release(pictures[1].1)).unwrap();
    running.events.send(Event::Release(pictures[2].1)).unwrap();
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_freed_output_rests_while_the_others_are_used() {
    let running = start_with_outputs(factory(None), None, 3);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    observe_with_lead(&running.events, &running.clock, 1, 0, true, 0);
    let mut used = Vec::new();
    while used.len() < 3 {
        let seen = used.len();
        running.log.wait_for(|records| {
            records
                .iter()
                .filter(|record| matches!(record, Record::Output(_, _)))
                .count()
                > seen
        });
        let (ticket, output) = running
            .log
            .snapshot()
            .into_iter()
            .filter_map(|record| match record {
                Record::Output(ticket, output) => Some((ticket, output)),
                _ => None,
            })
            .nth(seen)
            .unwrap();
        used.push(output);
        running.events.send(Event::Release(ticket)).unwrap();
    }
    used.sort_unstable();
    assert_eq!(used, [0, 1, 2]);
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_slow_first_play_picture_is_followed_by_increasing_pictures() {
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let (seen_tx, _seen_rx) = mpsc::sync_channel(1);
    let block = Arc::new(Block {
        entered: entered_tx,
        resume: AtomicBool::new(false),
        seen_cancel: seen_tx,
    });
    let running = start(factory(Some(block.clone())), None);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));

    let observed_us = running.clock.now();
    running
        .events
        .send(Event::Observation {
            sample: Observation {
                epoch: 1,
                observed_us,
                audible_us: 0,
                playing: true,
            },
            lead: 50_000,
        })
        .unwrap();
    entered_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    while running.clock.now() <= observed_us + 16_667 {
        thread::yield_now();
    }
    block.resume.store(true, Ordering::Release);
    running.log.wait_for(|records| {
        records
            .iter()
            .filter(|record| matches!(record, Record::Picture(1, _, _)))
            .count()
            == 1
    });
    let first = picture_records(&running.log)[0];
    assert!(first.2 > 0);
    running.events.send(Event::Release(first.1)).unwrap();
    running.log.wait_for(|records| {
        records
            .iter()
            .filter(|record| matches!(record, Record::Picture(1, _, _)))
            .count()
            >= 2
    });
    let pictures = picture_records(&running.log);
    assert!(pictures[1].2 > pictures[0].2);
    running.events.send(Event::Release(pictures[1].1)).unwrap();
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_backward_playing_correction_never_sends_an_earlier_position() {
    let running = start(factory(None), None);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    observe_with_lead(&running.events, &running.clock, 1, 0, true, 50_000);
    running.log.wait_for(|records| {
        records
            .iter()
            .filter(|record| matches!(record, Record::Picture(1, _, _)))
            .count()
            >= 1
    });
    let first = picture_records(&running.log)[0];
    running.events.send(Event::Release(first.1)).unwrap();
    running.log.wait_for(|records| {
        records
            .iter()
            .filter(|record| matches!(record, Record::Picture(1, _, _)))
            .count()
            >= 2
    });
    let pictures = picture_records(&running.log);
    let second = pictures[1];
    running.events.send(Event::Release(second.1)).unwrap();
    running
        .events
        .send(Event::Observation {
            sample: Observation {
                epoch: 1,
                observed_us: running.clock.now(),
                audible_us: 0,
                playing: true,
            },
            lead: 50_000,
        })
        .unwrap();
    running.log.wait_for(|records| {
        records
            .iter()
            .filter(|record| matches!(record, Record::Picture(1, _, _)))
            .count()
            >= 3
    });
    let pictures = picture_records(&running.log);
    assert!(pictures.windows(2).all(|pair| pair[0].2 < pair[1].2));
    let last = pictures.last().unwrap();
    running.events.send(Event::Release(last.1)).unwrap();
    park(running);
}

fn park(running: Running) {
    let _ = running.events.send(Event::Park);
    running.grant_sender.lock().unwrap().take();
    drop(running.events);
    running.join.join().unwrap().unwrap();
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_paused_observation_publishes_once_until_release_and_clock_advance() {
    let running = start(factory(None), None);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    observe(&running.events, &running.clock, 1, 0, false);
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Picture(1, _, 0)))
    });
    let first = picture_records(&running.log)[0];
    running.events.send(Event::Release(first.1)).unwrap();
    observe(&running.events, &running.clock, 2, 33_333, false);
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Picture(2, _, 33_333)))
    });
    assert_eq!(picture_records(&running.log).len(), 2);
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_new_epoch_interrupts_an_in_flight_decode_before_any_old_picture_is_presented() {
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let (seen_tx, seen_rx) = mpsc::sync_channel(1);
    let block = Arc::new(Block {
        entered: entered_tx,
        resume: AtomicBool::new(false),
        seen_cancel: seen_tx,
    });
    let running = start(factory(Some(block.clone())), None);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    observe(&running.events, &running.clock, 1, 0, false);
    entered_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    observe(&running.events, &running.clock, 2, 333_333, false);
    block.resume.store(true, Ordering::Release);
    assert!(seen_rx.recv_timeout(Duration::from_secs(20)).unwrap());
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Picture(2, _, 333_333)))
    });
    assert!(picture_records(&running.log)
        .iter()
        .all(|(epoch, _, _)| *epoch != 1));
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_same_epoch_observation_does_not_interrupt_an_in_flight_decode() {
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let (seen_tx, seen_rx) = mpsc::sync_channel(1);
    let block = Arc::new(Block {
        entered: entered_tx,
        resume: AtomicBool::new(false),
        seen_cancel: seen_tx,
    });
    let running = start(factory(Some(block.clone())), None);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    observe(&running.events, &running.clock, 1, 0, false);
    entered_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    running
        .events
        .send(Event::Observation {
            sample: Observation {
                epoch: 1,
                observed_us: running.clock.now(),
                audible_us: 0,
                playing: false,
            },
            lead: 0,
        })
        .unwrap();
    block.resume.store(true, Ordering::Release);
    assert!(!seen_rx.recv_timeout(Duration::from_secs(20)).unwrap());
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Picture(1, _, 0)))
    });
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn denied_foreground_capacity_retires_inactive_slots_before_retrying() {
    let running = start(factory(None), Some(1));
    let scene = two_cut(250_000);
    stage(&running.events, &scene);
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    observe(&running.events, &running.clock, 1, 0, false);
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Picture(1, _, 0)))
    });
    let first = picture_records(&running.log)[0];
    running.events.send(Event::Release(first.1)).unwrap();
    observe(&running.events, &running.clock, 2, 600_000, false);
    running.log.wait_for(|records| {
        records
            .iter()
            .filter(|r| matches!(r, Record::Capacity(_, false, false)))
            .count()
            == 2
    });
    let result = running.join.join().unwrap();
    assert_eq!(result.unwrap_err().to_string(), "foreground decoder denied");
    let records = running.log.snapshot();
    let denied: Vec<_> = records
        .iter()
        .enumerate()
        .filter_map(|(index, record)| match record {
            Record::Capacity(slots, false, granted) if !granted => Some((index, slots.clone())),
            _ => None,
        })
        .collect();
    assert_eq!(denied.len(), 2);
    let retired = records
        .iter()
        .position(|r| matches!(r, Record::Retired(slots, false) if !slots.is_empty()))
        .unwrap();
    assert!(denied[0].0 < retired && retired < denied[1].0);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn revision_retains_slots_and_refusal_waits_for_a_new_observation() {
    let running = start(factory(None), None);
    let initial = project();
    stage(&running.events, &initial);
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    observe(&running.events, &running.clock, 1, 0, false);
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Picture(1, _, 0)))
    });
    let first = picture_records(&running.log)[0];
    running.events.send(Event::Release(first.1)).unwrap();
    let mut revised = initial.clone();
    revised["compositions"]["timeline"]["tracks"][0]["layers"][0]["params"]["opacity"]["value"] =
        0.5.into();
    stage(&running.events, &revised);
    running.log.wait_for(|records| {
        records
            .iter()
            .filter(|r| **r == Record::Report(SessionEvent::Ready))
            .count()
            == 2
    });
    let plans: Vec<_> = running
        .log
        .snapshot()
        .into_iter()
        .filter_map(|record| match record {
            Record::Plan(slots) => Some(slots),
            _ => None,
        })
        .collect();
    assert_eq!(plans.len(), 2);
    assert!(!plans[1].is_empty());
    observe(&running.events, &running.clock, 2, 33_333, false);
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Picture(2, _, 33_333)))
    });
    let second = picture_records(&running.log)[1];
    running.events.send(Event::Release(second.1)).unwrap();
    running
        .events
        .send(Event::Stage(Err("no scene to stage".into())))
        .unwrap();
    running.log.wait_for(|records| {
        records.contains(&Record::Report(SessionEvent::Unsupported(
            "no scene to stage".into(),
        )))
    });
    observe(&running.events, &running.clock, 3, 66_667, false);
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Picture(3, _, 66_667)))
    });
    let records = running.log.snapshot();
    let refused = records
        .iter()
        .position(|r| *r == Record::Report(SessionEvent::Unsupported("no scene to stage".into())))
        .unwrap();
    let next_picture = records
        .iter()
        .position(|r| matches!(r, Record::Picture(3, _, _)))
        .unwrap();
    assert!(refused < next_picture);
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn park_returns_the_spare_before_reporting_and_a_later_stage_keeps_the_engine_alive() {
    let running = start(factory(None), None);
    let scene = future_cut(400_000);
    stage(&running.events, &scene);
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    // The spare is asked for when a picture lands within the look-ahead of the
    // cut. How late the first picture of a playing epoch is depends on the
    // machine, so seek again until one lands there.
    let mut epoch = 0;
    loop {
        epoch += 1;
        assert!(epoch < 20, "no picture landed just before the cut");
        observe(&running.events, &running.clock, epoch, 200_000, true);
        running.log.wait_for(|records| {
            records
                .iter()
                .any(|r| matches!(r, Record::Picture(e, _, _) if *e == epoch))
        });
        let (_, ticket, position) = *picture_records(&running.log)
            .iter()
            .find(|(e, _, _)| *e == epoch)
            .unwrap();
        if (150_000..400_000).contains(&position) {
            break;
        }
        running.events.send(Event::Release(ticket)).unwrap();
    }
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Capacity(_, true, true)))
    });
    running.events.send(Event::Park).unwrap();
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Parked)));
    let records = running.log.snapshot();
    let retired = records
        .iter()
        .rposition(|r| matches!(r, Record::Retired(_, true)))
        .unwrap();
    let parked = records
        .iter()
        .rposition(|r| *r == Record::Report(SessionEvent::Parked))
        .unwrap();
    assert!(retired < parked);
    let upcoming = weftcut_video::Snapshot::new(&description(&scene))
        .unwrap()
        .clips()[1]
        .slot;
    assert!(records.contains(&Record::Capacity(vec![upcoming], true, true)));
    stage(&running.events, &scene);
    running.log.wait_for(|records| {
        records
            .iter()
            .filter(|r| **r == Record::Report(SessionEvent::Ready))
            .count()
            == 2
    });
    observe(&running.events, &running.clock, epoch + 1, 0, false);
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Picture(e, _, 0) if *e == epoch + 1))
    });
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_playing_observation_uses_its_sampling_time_when_it_arrives_late() {
    let running = start(factory(None), None);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    let frame_us = 33_333;
    let age = 6 * frame_us;
    assert!(age < 500_000);
    while running.clock.now() < age {
        thread::yield_now();
    }
    let audible_us = 0;
    let observed_us = running.clock.now() - age;
    running
        .events
        .send(Event::Observation {
            sample: Observation {
                epoch: 1,
                observed_us,
                audible_us,
                playing: true,
            },
            lead: 0,
        })
        .unwrap();
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Picture(1, _, _)))
    });
    let position = picture_records(&running.log)[0].2;
    assert!(position >= audible_us + age - frame_us);
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn late_pictures_and_park_report_session_counters() {
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let (seen_tx, seen_rx) = mpsc::sync_channel(1);
    let block = Arc::new(Block {
        entered: entered_tx,
        resume: AtomicBool::new(false),
        seen_cancel: seen_tx,
    });
    let running = start(factory(Some(block.clone())), None);
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));

    let started = running.clock.now();
    observe(&running.events, &running.clock, 1, 0, true);
    entered_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    while running.clock.now() < started + 40_000 {
        thread::yield_now();
    }
    observe(&running.events, &running.clock, 1, 40_000, true);
    block.resume.store(true, Ordering::Release);
    assert!(!seen_rx.recv_timeout(Duration::from_secs(20)).unwrap());
    running.log.wait_for(|records| {
        records.iter().any(
            |record| matches!(record, Record::Report(SessionEvent::Stats(stats)) if stats.late > 0),
        )
    });
    let late_stats = running
        .log
        .snapshot()
        .into_iter()
        .find_map(|record| match record {
            Record::Report(SessionEvent::Stats(stats)) if stats.late > 0 => Some(stats),
            _ => None,
        })
        .unwrap();

    observe(&running.events, &running.clock, 2, 100_000, false);
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|record| matches!(record, Record::Picture(2, _, 100_000)))
    });
    running.events.send(Event::Park).unwrap();
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Parked)));
    let records = running.log.snapshot();
    let parked = records
        .iter()
        .position(|record| *record == Record::Report(SessionEvent::Parked))
        .unwrap();
    assert!(records[..parked].iter().any(|record| {
        matches!(record, Record::Report(SessionEvent::Stats(stats)) if stats.published > late_stats.published)
    }));
    park(running);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn faults_are_ignored_while_parked_and_end_a_serving_session() {
    let running = start(factory(None), None);
    running
        .events
        .send(Event::Fault("parked fault".into()))
        .unwrap();
    stage(&running.events, &project());
    running
        .log
        .wait_for(|records| records.contains(&Record::Report(SessionEvent::Ready)));
    observe(&running.events, &running.clock, 1, 0, false);
    running.log.wait_for(|records| {
        records
            .iter()
            .any(|r| matches!(r, Record::Picture(1, _, 0)))
    });
    running
        .events
        .send(Event::Fault("serving fault".into()))
        .unwrap();
    let error = running.join.join().unwrap().unwrap_err();
    assert_eq!(error.to_string(), "serving fault");
    assert!(matches!(error, JoinFailure::Other(_)));
}
