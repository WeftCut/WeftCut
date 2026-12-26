//! Real slot transitions under virtual playback and addressed capacity replies.
use super::*;
mod pictures;
mod retention;

const SOFTWARE_THREADS: u32 = 5;
const FIRST: i64 = 17;
const NEXT: i64 = PERIOD + FIRST;
const CUT: i64 = 2 * PERIOD;

fn scene(clips: &[(u8, i64, i64)], ahead: bool, horizon: i64) -> Stage {
    let mut s = candidate(description(nv12(), clips), OutputFormat::Rgba8);
    s.policy = Policy::new(
        s.policy.timing,
        horizon.try_into().unwrap(),
        ahead,
        horizon > 0,
        10_000,
    )
    .unwrap();
    s
}
fn cut() -> Stage {
    scene(&[(60, 0, CUT), (130, CUT, 5 * PERIOD)], false, CUT)
}
fn ahead() -> Stage {
    scene(&[(60, 0, CUT)], true, 0)
}
fn action(call: Call, fault: Option<Fault>) -> Action {
    Action {
        call,
        gate: None,
        fault,
    }
}

#[derive(Default)]
struct Offers {
    scene_bytes: u64,
    requests: Vec<PictureDemand>,
    delayed: Vec<PictureReply>,
    prompt: bool,
    uploads: Vec<std::sync::Weak<Vec<u8>>>,
    schedule: Vec<(String, u32)>,
    proposed: Vec<(u32, CreditId)>,
    accept: Option<Vec<CreditId>>,
    delay: bool,
    pending: Option<(Reply<Grant<MemoryBinding>>, Grant<MemoryBinding>)>,
    questions: Vec<(bool, Vec<u32>)>,
    retired: Vec<CreditId>,
    withdrawn: Vec<AdmissionId>,
    spare: Option<Reply<CapacityDecision>>,
    deny: bool,
    hold: bool,
    refuse_foreground: bool,
    serial: u64,
    limit: Option<u32>,
    workers: Option<u32>,
    thread_budget: usize,
}
impl Offers {
    fn batch(&mut self, count: usize) -> CapacityDecision {
        CapacityDecision {
            credits: (0..count)
                .map(|_| {
                    self.serial += 1;
                    CreditId::new(self.serial).unwrap()
                })
                .collect(),
        }
    }
    fn loans(&self) -> Vec<u32> {
        self.questions
            .iter()
            .filter(|(s, _)| *s)
            .map(|(_, slots)| slots[0])
            .collect()
    }
}
impl Governor for Offers {
    type Binding = MemoryBinding;
    fn plan(&mut self, p: &Plan, r: Reply<Grant<MemoryBinding>>) -> Result<(), HostError> {
        self.scene_bytes = p.scene_bytes;
        self.schedule = p
            .clips
            .iter()
            .map(|c| (c.layer.to_string(), c.slot))
            .collect();
        let n = u32::try_from(p.slots.len()).unwrap();
        let mut answer = Cell::default();
        MemoryGovernor::new(u64::MAX, u32::MAX)
            .unwrap()
            .plan(p, answer.issue(r.id(), Arc::new(Bell::new().unwrap())))?;
        let Poll::Ready(Ok(mut g)) = answer.take() else {
            panic!("quote refused")
        };
        g.max_active_decoders = self.limit.unwrap_or(n);
        g.decoder_threads = self.workers.unwrap_or(n);
        g.software_threads = SOFTWARE_THREADS;
        self.thread_budget =
            usize::try_from(g.decoder_threads).unwrap() + usize::from(g.allow_spare);
        self.proposed = p.retained.iter().map(|v| (v.slot, v.credit)).collect();
        if let Some(ids) = self.accept.take() {
            g.retained = ids;
        }
        if self.delay {
            self.pending = Some((r, g));
        } else {
            r.answer(g).unwrap();
        }
        Ok(())
    }
    fn picture(&mut self, demand: PictureDemand, reply: PictureReply) {
        self.requests.push(demand);
        if self.prompt {
            let rows = Arc::new(
                [
                    (demand.id.key + u64::from(demand.id.frame)) as u8,
                    0,
                    0,
                    255,
                ]
                .repeat((demand.extent.0 * demand.extent.1) as usize),
            );
            self.uploads.push(Arc::downgrade(&rows));
            reply.answer(Ok(rows)).unwrap();
        } else {
            self.delayed.push(reply);
        }
    }
    fn capacity(
        &mut self,
        d: &CapacityDemand,
        r: Reply<CapacityDecision>,
    ) -> Result<(), HostError> {
        self.questions
            .push((d.spare, d.slots.iter().map(|s| s.slot).collect()));
        if d.spare && self.hold {
            assert!(self.spare.replace(r).is_none());
        } else if (d.spare && self.deny)
            || (!d.spare && std::mem::take(&mut self.refuse_foreground))
        {
            r.deny(Denial::Area).unwrap();
        } else {
            r.answer(self.batch(d.slots.len())).unwrap();
        }
        Ok(())
    }
    fn retired(&mut self, ids: &[CreditId]) {
        self.retired.extend_from_slice(ids);
    }
    fn withdrawn(&mut self, id: AdmissionId) {
        self.withdrawn.push(id);
    }
}

impl Synthetic {
    fn for_source(&self, s: &Source) -> Self {
        let mut factory = self.clone();
        factory.desc.size = (s.width, s.height);
        factory
    }
}
impl FrameSourceFactory for Mutex<Synthetic> {
    fn supports(&self, s: &Source) -> Result<InputRequirements, Refusal> {
        lock(self).for_source(s).supports(s)
    }
    fn open(
        &self,
        s: &Source,
        context: &OpenContext,
        c: &Cancel,
    ) -> Result<Box<dyn FrameSource>, OpenError> {
        assert_eq!(context.software_threads, SOFTWARE_THREADS);
        let factory = lock(self).for_source(s);
        factory.open(s, context, c)
    }
}

struct Playback {
    factory: Arc<Mutex<Synthetic>>,
    d: Driver<Video, MemoryBinding>,
    g: Offers,
    sink: Capture,
    reports: Log,
    control: Control,
    session: SessionControl,
    observations: Option<playback::ObservationWriter>,
    time: ManualTime,
    calls: Receiver<(Call, ThreadId, Cancel)>,
    frames: Receiver<Event>,
}
impl Playback {
    fn new(stage: Stage, actions: Vec<Action>) -> Self {
        Self::with_renderer(stage, actions, Video::factory())
    }
    fn with_renderer(
        stage: Stage,
        actions: Vec<Action>,
        make: impl Fn() -> Video + 'static,
    ) -> Self {
        let (clock, time) = Clock::manual();
        let (events, calls) = mpsc::channel();
        let factory = Arc::new(Mutex::new(Synthetic {
            desc: nv12(),
            script: Arc::new(Mutex::new(actions.into())),
            events,
        }));
        let (p, control, _) = build(factory.clone(), clock).unwrap();
        let mut h = control.stage(stage).ok().unwrap();
        h.observations
            .observe(Observation {
                playing: true,
                ..sample(1)
            })
            .unwrap();
        let (pictures, frames) = mpsc::channel();
        Self {
            factory,
            d: Driver::new(p, make),
            g: Offers::default(),
            sink: Capture {
                binding_size: SIZE,
                fail_bind: false,
                pictures,
                pending: None,
                device: None,
            },
            reports: Log::default(),
            control,
            session: h.control,
            observations: Some(h.observations),
            time,
            calls,
            frames,
        }
    }
    fn counters(&self) -> Counters {
        self.reports
            .progress
            .map(|r| r.counters)
            .unwrap_or_default()
    }
    fn tick(&mut self) -> Next {
        let next = self.d.tick(&mut self.g, &mut self.sink, &mut self.reports);
        self.d.resident_pictures();
        next
    }
    fn declined(&mut self, total: u64) {
        // The test governor answers synchronously. One turn submits a loan
        // and the next must return to waiting after consuming its denial.
        if self.g.loans().len() < total as usize {
            let _ = self.tick();
        }
        assert_eq!(self.g.loans().len(), total as usize);
        assert!(matches!(self.tick(), Next::Wait(_)));
        assert_eq!(self.counters().decoder.prepare_denied, total);
        assert_eq!(self.g.loans().len(), total as usize);
    }
    fn drive(&mut self, done: impl Fn(&Self) -> bool) {
        let clock = Clock::new();
        let limit = LIMIT.as_micros() as u64;
        loop {
            let next = self.tick();
            assert!(
                self.g.loans().len()
                    <= self.counters().scheduling.dispatched as usize + self.g.retired.len(),
                "repeated loan without progress"
            );
            if done(self) || !self.reports.ended.is_empty() {
                return;
            }
            assert!(
                clock.now_us() < limit,
                "missing transition, {:?}",
                self.counters()
            );
            match next {
                Next::Again => (),
                Next::Wait(_) => self.d.bell().wait(&clock, Some(limit)).unwrap(),
                Next::Exit => panic!("unexpected exit"),
            }
        }
    }
    fn picture(&mut self, index: u64) -> Captured {
        self.drive(|p| p.counters().published >= index);
        assert!(self.reports.ended.is_empty(), "{:?}", self.reports.ended);
        recv(&self.frames).unwrap()
    }
    fn at(&mut self, pos: i64) {
        self.time.advance_to(pos.try_into().unwrap()).unwrap();
    }
    fn seek(&mut self, epoch: u64, pos: i64) {
        self.observations
            .as_mut()
            .unwrap()
            .observe(Observation {
                audible_us: pos,
                ..sample(epoch)
            })
            .unwrap();
    }
    fn end(&mut self) -> FinalReport {
        if self.reports.ended.is_empty() {
            self.drive(|_| false);
        }
        self.reports.ended.pop().unwrap()
    }
    fn park(&mut self) -> DecoderCounters {
        self.session.park().unwrap();
        let end = self.end();
        assert_eq!(end.reason, EndReason::Parked);
        assert_eq!(
            end.counters.credits_retired,
            end.counters.credits_granted + end.counters.credits_retained
        );
        end.counters.decoder
    }
    fn call(&self, op: Call) -> (ThreadId, Cancel) {
        loop {
            let (call, worker, cancel) = recv(&self.calls);
            if call == op {
                return (worker, cancel);
            }
        }
    }
    fn calls(&self) -> Vec<(Call, ThreadId)> {
        self.calls
            .try_iter()
            .filter_map(|(c, t, _)| (c != Call::Input).then_some((c, t)))
            .collect()
    }
    fn prepared(&mut self) {
        self.drive(|p| p.counters().decoder.prepare_opened == 1);
        assert_eq!(self.counters().decoder.prepare_opened, 1);
    }
}
impl Drop for Playback {
    fn drop(&mut self) {
        self.control.shutdown();
    }
}

#[test]
fn one_same_clip_successor_wakes_idle_production_and_stops_at_the_cut() {
    let (job, go) = block(Call::Decode(NEXT), None);
    let run = Run::with(nv12(), vec![job]);
    let (tx, waiting) = mpsc::channel();
    run.bell.owner_wait.set(tx).unwrap();
    let h = run.start(ahead());
    assert_picture(&run.picture(), 60, 0, nv12());
    run.until(Call::Decode(NEXT));
    run.quiet();
    let before = run.bell.iterations.load(Ordering::Acquire);
    waiting.try_iter().for_each(drop);
    go.send(()).unwrap();
    recv(&waiting);
    assert!(recv(&run.idle) > before);
    assert_eq!(
        waiting.recv_timeout(QUIET),
        Err(mpsc::RecvTimeoutError::Timeout)
    );
    assert!(run.calls.try_iter().all(|(c, _, _)| c == Call::Input));
    h.control.park().unwrap();
    let c = run.end().counters.decoder;
    assert_eq!((c.ahead_issued, c.ahead_cancelled), (1, 1));
    run.stop();
}

#[test]
fn matching_foreground_joins_the_unresolved_job_once() {
    let (job, go) = block(Call::Decode(NEXT), Some(Fault::NewContent));
    let mut p = Playback::new(ahead(), vec![job]);
    p.picture(1);
    let (_, token) = p.call(Call::Decode(NEXT));
    p.at(PERIOD);
    p.drive(|p| p.counters().scheduling.dispatched == 2);
    assert!(matches!(p.tick(), Next::Wait(_)));
    let interrupted = token.is_cancelled();
    go.send(()).unwrap();
    assert!(!interrupted);
    assert_picture(&p.picture(2), 100, PERIOD, nv12());
    assert!(!p.calls().iter().any(|(c, _)| *c == Call::Decode(NEXT)));
    let c = p.park();
    assert_eq!(
        (c.ahead_issued, c.ahead_matched, c.ahead_cancelled),
        (1, 1, 0)
    );
}

#[test]
fn different_clip_at_identical_source_time_discards_ahead_before_reuse() {
    let mut s = description(nv12(), &[(60, 0, CUT), (60, CUT, 3 * PERIOD)]);
    let LayerInput::VideoClip { time, .. } =
        &mut s.compositions.get_mut("root").unwrap().tracks[1].layers[0].input
    else {
        panic!()
    };
    time.source_in = Exact::new(NEXT, 1).unwrap();
    time.source_out = Exact::new(NEXT + PERIOD, 1).unwrap();
    let mut stage = candidate(s, OutputFormat::Rgba8);
    stage.policy.decode_ahead = true;
    let (job, go) = block(Call::Decode(NEXT), Some(Fault::NewContent));
    let mut p = Playback::new(stage, vec![job]);
    let first = p.picture(1);
    let (_, token) = p.call(Call::Decode(NEXT));
    p.at(CUT);
    p.drive(|p| p.counters().scheduling.dispatched == 2);
    let _ = p.tick();
    let interrupted = token.is_cancelled();
    go.send(()).unwrap();
    assert!(interrupted, "obsolete successor still running");
    let next = p.picture(2);
    assert_eq!(first.selections[0].owner, next.selections[0].owner);
    assert_ne!(
        first.selections[0].clip_index,
        next.selections[0].clip_index
    );
    assert_picture(&next, 60, PERIOD, nv12());
    assert_eq!(
        p.calls()
            .iter()
            .filter(|(c, _)| *c == Call::Decode(NEXT))
            .count(),
        1
    );
    let c = p.park();
    assert_eq!((c.ahead_cancelled, c.ahead_matched), (1, 0));
}

#[test]
fn ahead_failure_keeps_the_source_while_idle_and_during_interruption() {
    for cause in ["idle", "park", "seek"] {
        let (job, go) = block(Call::Decode(NEXT), Some(Fault::Fail));
        let run = Run::with(nv12(), vec![job]);
        let s = ahead();
        let error = EndReason::Source(SourceFailure::from_source(
            &s.snapshot.clips()[0].source,
            failure(SourcePhase::Receive),
        ));
        let mut h = run.start(s);
        run.picture();
        let token = run.until(Call::Decode(NEXT));
        run.quiet();
        match cause {
            "park" => {
                h.control.park().unwrap();
            }
            "seek" => {
                h.observations.observe(sample(2)).unwrap();
            }
            _ => (),
        }
        assert_eq!(token.is_cancelled(), cause != "idle");
        go.send(()).unwrap();
        let end = run.end();
        if cause == "park" {
            assert_eq!(end.secondary, [error]);
        } else {
            assert_eq!(end.reason, error);
        }
        let c = end.counters.decoder;
        assert_eq!((c.ahead_failed, c.ahead_cancelled), (1, 0));
        run.stop();
    }
}

#[test]
fn prepared_owner_pixels_and_credit_survive_two_promotions_without_reopening() {
    let mut p = Playback::new(
        scene(
            &[
                (60, 0, CUT),
                (130, CUT, 4 * PERIOD),
                (95, 4 * PERIOD, 6 * PERIOD),
            ],
            false,
            2 * PERIOD,
        ),
        vec![],
    );
    let a = p.picture(1);
    p.prepared();
    let calls = p.calls();
    let opens: Vec<_> = calls
        .iter()
        .filter(|(c, _)| *c == Call::Open)
        .map(|(_, t)| *t)
        .collect();
    assert_eq!(opens.len(), 2);
    assert_ne!(opens[0], opens[1]);
    assert_eq!(a.selections[0].pts_us, 0);
    assert_picture(&a, 60, 0, nv12());
    p.at(3 * PERIOD);
    let b = p.picture(2);
    let b_owner = b.selections[0].owner;
    assert_ne!(b_owner, a.selections[0].owner);
    assert_eq!(
        (b.selections[0].clip_index, b.selections[0].pts_us),
        (1, PERIOD)
    );
    assert_picture(&b, 130, PERIOD, nv12());
    p.drive(|p| p.counters().decoder.prepare_opened == 2);
    let calls = p.calls();
    assert!(calls.contains(&(Call::Decode(NEXT), opens[1])));
    assert!(calls.contains(&(Call::Drop, opens[0])));
    assert_eq!(
        calls
            .iter()
            .filter(|(c, _)| *c == Call::Open)
            .collect::<Vec<_>>(),
        [&(Call::Open, opens[0])]
    );
    assert_eq!(p.g.retired, credits(&[1]).credits);
    p.at(4 * PERIOD);
    let c = p.picture(3);
    assert_ne!(c.selections[0].owner, b_owner);
    assert_picture(&c, 95, 0, nv12());
    p.drive(|p| p.g.retired.len() == 2);
    assert_eq!(p.g.retired, credits(&[1, 2]).credits);
    assert_eq!(p.g.loans(), [0, 0]);
    let counters = p.park();
    assert_eq!(
        (
            counters.opens,
            counters.closes,
            counters.prepare_requested,
            counters.prepare_opened,
            counters.prepare_promoted
        ),
        (3, 3, 2, 2, 2)
    );
    assert_eq!(p.g.retired, credits(&[1, 2, 3]).credits);
}

#[test]
fn opening_and_prepared_spare_sleep_until_result_or_control() {
    let (job, go) = block(Call::Open, None);
    let run = Run::with(nv12(), vec![action(Call::Open, None), job]);
    let h = run.start(cut());
    run.picture();
    run.until(Call::Open);
    let token = run.until(Call::Open);
    run.quiet();
    let before = run.bell.iterations.load(Ordering::Acquire);
    go.send(()).unwrap();
    let after = recv(&run.idle);
    assert!(after > before);
    assert_eq!(
        run.idle.recv_timeout(QUIET),
        Err(mpsc::RecvTimeoutError::Timeout)
    );
    assert_eq!(run.bell.iterations.load(Ordering::Acquire), after);
    assert!(!token.is_cancelled());
    h.control.park().unwrap();
    let d = run.end().counters.decoder;
    assert_eq!(
        (d.prepare_opened, d.prepare_cancelled, d.prepare_promoted),
        (1, 1, 0)
    );
    run.stop();
}

#[test]
fn denied_cut_needs_a_new_reason_and_never_blocks_foreground() {
    let mut p = Playback::new(
        scene(
            &[(60, 0, 3 * PERIOD), (130, 3 * PERIOD, 5 * PERIOD)],
            false,
            CUT,
        ),
        vec![],
    );
    p.g.deny = true;
    p.picture(1);
    let _ = p.tick();
    assert!(p.g.loans().is_empty());
    p.at(PERIOD);
    p.picture(2);
    p.declined(1);
    for _ in 0..3 {
        p.d.bell().signal();
        assert!(matches!(p.tick(), Next::Wait(_)));
    }
    p.at(CUT);
    p.picture(3);
    p.seek(2, PERIOD);
    p.picture(4);
    let _ = p.tick();
    assert_eq!(p.g.loans(), [0]);
    p.seek(3, 0);
    p.picture(5);
    p.seek(4, PERIOD);
    p.picture(6);
    p.declined(2);
    assert_eq!(p.g.loans(), [0, 0]);
    p.seek(5, 3 * PERIOD);
    assert_picture(&p.picture(7), 130, 0, nv12());
    let c = p.park();
    assert_eq!(
        (c.prepare_requested, c.prepare_denied, c.prepare_failed),
        (2, 2, 0)
    );
}

#[test]
fn cut_selection_waits_for_all_foreground_bindings_even_when_the_later_cut_is_ready() {
    // Slot zero binds alone, before its cut enters the window. Both cuts
    // enter range while slot one's foreground open is blocked.
    let s = scene(
        &[
            (55, 0, 3 * PERIOD),
            (60, PERIOD, CUT),
            (100, 3 * PERIOD, 5 * PERIOD),
            (110, CUT, 5 * PERIOD),
        ],
        false,
        CUT,
    );
    let (open, release) = block(Call::Open, None);
    let mut p = Playback::new(s, vec![action(Call::Open, None), open]);
    p.g.hold = true;
    p.picture(1);
    let (first, _) = p.call(Call::Open);
    let decoded = p.counters().decoder.frames_decoded;

    p.at(PERIOD);
    p.drive(|p| p.counters().decoder.frames_decoded > decoded);
    let (second, _) = p.call(Call::Open);
    let waiting = p.tick();
    let before = (p.g.loans(), p.counters().decoder.prepare_requested);
    release.send(()).unwrap();
    assert_ne!(first, second);
    assert!(matches!(waiting, Next::Wait(_)));
    assert_eq!(before, (vec![], 0));

    p.picture(2);
    assert_eq!(p.g.loans(), [1]);
    assert_eq!(p.park().prepare_requested, 1);
}

#[test]
fn eligibility_uses_reachable_cut_then_slot_and_requires_an_exclusive_worker() {
    for (earlier, workers, expected) in
        [(true, 2, vec![1]), (false, 2, vec![0]), (false, 1, vec![])]
    {
        let end = if earlier { PERIOD } else { CUT };
        let mut p = Playback::new(
            scene(
                &[
                    (55, 0, CUT),
                    (60, 0, end),
                    (100, CUT, 4 * PERIOD),
                    (110, end, 4 * PERIOD),
                ],
                false,
                CUT,
            ),
            vec![],
        );
        p.g.workers = Some(workers);
        p.g.hold = true;
        p.picture(1);
        let _ = p.tick();
        p.park();
        assert_eq!(p.g.loans(), expected);
    }
    let mut p = Playback::new(
        scene(
            &[
                (60, 0, PERIOD),
                (60, PERIOD, CUT),
                (75, CUT + 1, 3 * PERIOD),
            ],
            false,
            4 * PERIOD,
        ),
        vec![],
    );
    p.picture(1);
    p.at(PERIOD);
    p.picture(2);
    let _ = p.tick();
    assert_eq!(p.park().prepare_requested, 0);
}

#[test]
fn unanswered_loan_is_withdrawn_at_the_cut() {
    let mut p = Playback::new(cut(), vec![]);
    p.g.hold = true;
    p.picture(1);
    p.drive(|p| p.g.spare.is_some());
    let reply = p.g.spare.take().unwrap();
    p.at(CUT);
    assert_picture(&p.picture(2), 130, 0, nv12());
    assert_eq!(p.g.withdrawn, [reply.id()]);
    assert!(reply.answer(credits(&[8])).is_err());
    assert_eq!(p.park().prepare_cancelled, 1);
}

#[test]
fn failed_prepared_open_and_first_decode_preserve_the_incoming_failure() {
    for phase in [SourcePhase::Open, SourcePhase::Receive] {
        let mut actions = vec![action(Call::Open, None)];
        let (job, release) = block(Call::Open, Some(Fault::Fail));
        if phase == SourcePhase::Open {
            actions.push(job);
        } else {
            actions.push(action(Call::Decode(NEXT), Some(Fault::Fail)));
        }
        let s = cut();
        let error = EndReason::Source(SourceFailure::from_source(
            &s.snapshot.clips()[1].source,
            failure(phase),
        ));
        let mut p = Playback::new(s, actions);
        p.picture(1);
        if phase == SourcePhase::Open {
            release.send(()).unwrap();
        } else {
            p.prepared();
            p.at(3 * PERIOD);
        }
        let end = p.end();
        assert_eq!(end.reason, error);
        assert_eq!(end.counters.decoder.prepare_failed, 1);
        assert_eq!(
            p.calls().iter().filter(|(c, _)| *c == Call::Open).count(),
            2
        );
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Phase {
    Requested,
    Opening,
    Prepared,
    AwaitOpen,
    Promoting,
}
#[test]
fn every_live_preparation_phase_observes_interruption_and_retires_once() {
    for phase in [
        Phase::AwaitOpen,
        Phase::Requested,
        Phase::Opening,
        Phase::Prepared,
        Phase::Promoting,
    ] {
        for cause in ["park", "shutdown", "fault", "revision", "seek", "expiry"] {
            let blocked = matches!(phase, Phase::Opening | Phase::AwaitOpen | Phase::Promoting);
            let op = if phase == Phase::Promoting {
                Call::Decode(NEXT)
            } else {
                Call::Open
            };
            let (job, go) = block(op, Some(Fault::Cancel));
            let mut p = Playback::new(
                cut(),
                if blocked {
                    vec![action(Call::Open, None), job]
                } else {
                    vec![]
                },
            );
            p.g.hold = phase == Phase::Requested;
            p.picture(1);
            p.drive(|p| !p.g.loans().is_empty());
            if phase == Phase::AwaitOpen {
                p.drive(|p| p.counters().credits_granted == 2);
            }
            if phase == Phase::Prepared || phase == Phase::Promoting {
                p.prepared();
            }
            if matches!(phase, Phase::AwaitOpen | Phase::Promoting) {
                p.at(3 * PERIOD);
                p.drive(|p| p.counters().scheduling.dispatched == 2);
            }
            let _ = p.tick();
            let token = blocked.then(|| {
                let mut opened = false;
                loop {
                    let (call, _, token) = recv(&p.calls);
                    if call == Call::Open && !opened {
                        opened = true;
                        continue;
                    }
                    if call == op {
                        break token;
                    }
                }
            });
            let terminal = match cause {
                "park" => {
                    p.session.park().unwrap();
                    Some(EndReason::Parked)
                }
                "shutdown" => {
                    p.control.shutdown();
                    Some(EndReason::Shutdown)
                }
                "fault" => {
                    let f = HostFault("fault".into());
                    p.session.fault(f.clone());
                    Some(EndReason::Host(f))
                }
                "revision" => {
                    let _h = p.control.stage(layers(&[40])).ok().unwrap();
                    Some(EndReason::Replaced)
                }
                "seek" => {
                    p.seek(2, 7 * PERIOD);
                    None
                }
                _ => {
                    p.at(10 * PERIOD);
                    None
                }
            };
            let mut release = None;
            if let Some(t) = token {
                if cause == "revision" {
                    let (tx, rx) = mpsc::channel();
                    p.d.bell().parked.set(tx).unwrap();
                    release = Some(thread::spawn(move || {
                        recv(&rx);
                        let interrupted = t.is_cancelled();
                        go.send(()).unwrap();
                        assert!(interrupted);
                    }));
                } else {
                    let interrupted = t.is_cancelled();
                    go.send(()).unwrap();
                    assert!(interrupted, "{phase:?} {cause}");
                }
            }
            let d = if let Some(reason) = terminal {
                let end = p.end();
                if let Some(release) = release {
                    release.join().unwrap();
                }
                assert_eq!(end.reason, reason);
                assert!(end.secondary.is_empty(), "{:?}", end.secondary);
                end.counters.decoder
            } else {
                p.drive(|p| {
                    p.counters().decoder.prepare_cancelled == 1
                        && (phase == Phase::Requested || !p.g.retired.is_empty())
                });
                p.park()
            };
            assert_eq!(d.prepare_cancelled, 1, "{phase:?} {cause}");
            assert_eq!(d.prepare_promoted, 0);
            assert_eq!(d.opens, d.closes);
            if phase == Phase::Requested {
                assert_eq!(p.g.withdrawn, [p.g.spare.take().unwrap().id()]);
            }
            p.g.retired.sort();
            assert_eq!(
                p.g.retired,
                if phase == Phase::Requested {
                    credits(&[1])
                } else {
                    credits(&[1, 2])
                }
                .credits
            );
        }
    }
}

#[test]
fn denial_reclaims_only_inactive_cursors_after_destruction_then_retries() {
    // Slot zero stays visible. Slot one goes away, slot two first appears
    // between observations while slot one is still scheduled.
    let s = scene(
        &[(60, 0, 5 * PERIOD), (90, 0, CUT), (130, PERIOD, 4 * PERIOD)],
        false,
        0,
    );
    let (job, go) = block(Call::Drop, None);
    let mut p = Playback::new(s, vec![job]);
    p.g.limit = Some(2);
    let first = p.picture(1);
    let calls = p.calls();
    assert!(p.g.retired.is_empty());
    p.at(CUT);
    p.drive(|p| p.counters().capacity_denials == 1);
    let waiting = p.tick();
    let (op, worker, _) = recv(&p.calls);
    let held = p.g.retired.is_empty();
    go.send(()).unwrap();
    assert!(matches!(waiting, Next::Wait(_)));
    assert_eq!(op, Call::Drop);
    assert!(calls.contains(&(Call::Open, worker)));
    assert!(held);
    let next = p.picture(2);
    assert_eq!(next.selections[0].owner, first.selections[0].owner);
    assert_picture(&next, 130, PERIOD, nv12());
    assert_eq!(p.g.retired, credits(&[2]).credits);
    assert_eq!(p.g.questions, [(false, vec![0, 1]), (false, vec![2])]);
    assert_eq!(p.counters().capacity_requests, 3);
    p.park();
}

#[test]
fn denial_with_only_needed_bindings_ends_with_the_original_reason() {
    let mut p = Playback::new(
        scene(&[(60, 0, 4 * PERIOD), (90, PERIOD, 4 * PERIOD)], false, 0),
        vec![],
    );
    p.picture(1);
    p.g.refuse_foreground = true;
    p.at(PERIOD);
    let end = p.end();
    assert_eq!(end.reason, EndReason::AdmissionDenied(Denial::Area));
    assert_eq!(end.counters.capacity_requests, 2);
    assert_eq!(end.counters.decoder.opens, 1);
    assert_eq!(end.counters.published, 1);
}

#[test]
fn nearby_inactive_slot_is_last_to_go_unless_the_horizon_is_zero() {
    for (horizon, retired) in [(PERIOD, 2), (0, 1)] {
        let mut s = scene(
            &[
                (60, 0, CUT),
                (90, 0, CUT),
                (130, PERIOD, 5 * PERIOD),
                (60, 3 * PERIOD, 5 * PERIOD),
            ],
            false,
            horizon,
        );
        s.policy.prepare_next = false;
        let mut p = Playback::new(s, vec![]);
        p.g.limit = Some(2);
        p.picture(1);
        p.at(CUT);
        assert_picture(&p.picture(2), 130, PERIOD, nv12());
        assert_eq!(p.g.retired, credits(&[retired]).credits);
        p.park();
    }
}

#[test]
fn foreground_denial_sheds_the_spare_first_but_protects_a_promoting_binding() {
    for incoming in [false, true] {
        let start = if incoming { CUT } else { PERIOD };
        // The third clip needs the second slot even when it begins at the cut.
        let clips = if incoming {
            vec![
                (60, 0, CUT),
                (130, CUT, 4 * PERIOD),
                (90, start, 4 * PERIOD),
            ]
        } else {
            vec![
                (60, 0, CUT),
                (90, start, 4 * PERIOD),
                (130, CUT, 4 * PERIOD),
            ]
        };
        let mut p = Playback::new(scene(&clips, false, CUT), vec![]);
        p.picture(1);
        p.prepared();
        p.g.refuse_foreground = true;
        p.at(start);
        if incoming {
            p.drive(|p| p.counters().published == 2);
            assert_eq!(p.counters().published, 1);
            let end = p.end();
            assert_eq!(end.reason, EndReason::AdmissionDenied(Denial::Area));
            assert_eq!(end.counters.capacity_denials, 1);
        } else {
            assert_picture(&p.picture(2), 90, 0, nv12());
            assert_eq!(p.g.retired, credits(&[2]).credits);
            assert_eq!(p.counters().decoder.prepare_cancelled, 1);
            p.park();
        }
    }
}

#[test]
fn a_loan_answer_racing_reclaim_is_settled_once() {
    for granted in [None, Some(false), Some(true)] {
        let mut p = Playback::new(
            scene(
                &[
                    (60, 0, CUT),
                    (90, PERIOD, 4 * PERIOD),
                    (130, CUT, 4 * PERIOD),
                ],
                false,
                CUT,
            ),
            vec![],
        );
        p.g.hold = true;
        p.picture(1);
        p.drive(|p| p.g.spare.is_some());
        let reply = p.g.spare.take().unwrap();
        p.g.refuse_foreground = true;
        p.at(PERIOD);
        p.drive(|p| p.counters().capacity_denials == 1);
        match granted {
            None => {
                assert!(matches!(p.tick(), Next::Again));
                assert!(p.reports.ended.is_empty());
                assert_eq!(p.g.withdrawn, [reply.id()]);
                let end = p.end();
                assert_eq!(end.reason, EndReason::AdmissionDenied(Denial::Area));
                assert_eq!(p.g.withdrawn, [reply.id()]);
                assert!(reply.answer(credits(&[8])).is_err());
                assert_eq!(end.counters.decoder.prepare_cancelled, 1);
            }
            Some(false) => {
                reply.deny(Denial::Bytes).unwrap();
                let end = p.end();
                assert_eq!(end.reason, EndReason::AdmissionDenied(Denial::Area));
                assert_eq!(end.counters.decoder.prepare_denied, 1);
            }
            Some(true) => {
                reply.answer(credits(&[8])).unwrap();
                assert_picture(&p.picture(2), 90, 0, nv12());
                assert_eq!(p.g.retired, credits(&[8]).credits);
                assert_eq!(p.counters().decoder.prepare_opened, 0);
                p.park();
            }
        }
    }
}

struct FirstDecode {
    video: Video,
    stage: Stage,
    scope: Arc<crate::control::Scope>,
    session: playback::Session<()>,
    token: Cancel,
    counters: DecoderCounters,
    waiting: Receiver<()>,
}

fn first_decode(p: &Playback, adjust: impl FnOnce(&mut Plan)) -> FirstDecode {
    let producer = &p.d.p;
    let factory = &producer.factory;
    let Command {
        mut stage,
        scope,
        input,
    } = lock(&producer.ingress.gate).pending.take().unwrap();
    let mut session = playback::Session::<()>::new(input);
    let mut plan = plan::quote(&mut stage, None, &**factory, PlanId::new(1).unwrap(), 0).unwrap();
    adjust(&mut plan);
    let mut video = Video::default();
    let bell = &producer.ingress.bell;
    let (wait, waiting) = mpsc::channel();
    bell.owner_wait.set(wait).unwrap();
    video.preflight(&stage, &plan, bell).unwrap();
    let root = Cancel::new(&scope, None);
    video
        .configure(Setup {
            counters: &mut DecoderCounters::default(),
            handover: Handover::default(),
            stage: &stage,
            plan: &plan,
            factory,
            cancel: &root,
            bell,
            decoder_threads: 1,
            software_threads: SOFTWARE_THREADS,
            max_active_decoders: 1,
            allow_spare: true,
        })
        .unwrap();
    let mut d = DecoderCounters::default();
    let mut poll = |work, decision, spare| {
        video.poll(&mut Context {
            work,
            stage: &stage,
            counters: &mut d,
            decision,
            spare,
        })
    };
    recv(&waiting);
    recv(&waiting);
    assert!(matches!(poll(Work::Opening, None, None), Ok(Step::Opened)));
    let playback::Action::Render(first) = session.poll(true) else {
        panic!()
    };
    let token = Cancel::new(&scope, Some(first));
    let batch = credits(&[1]);
    let render = || Work::Render(&token);
    assert!(matches!(poll(render(), None, None), Ok(Step::Need { .. })));
    assert!(matches!(
        poll(render(), Some(&batch.credits), None),
        Ok(Step::Pending)
    ));
    recv(&waiting);
    assert!(matches!(
        poll(render(), None, None),
        Ok(Step::Prepare { .. })
    ));
    recv(&waiting);
    FirstDecode {
        video,
        stage,
        scope,
        session,
        token,
        counters: d,
        waiting,
    }
}

pub(crate) fn with_decoded_cut(
    check: impl FnOnce(
        &mut Video,
        &Stage,
        &Cancel,
        &mut DecoderCounters,
        &crate::control::Scope,
        &mut dyn FnMut(),
    ),
) {
    let mut stage = cut();
    stage.policy.decode_ahead = true;
    let mut p = Playback::new(stage, vec![]);
    let mut frame = first_decode(&p, |_| {});
    check(
        &mut frame.video,
        &frame.stage,
        &frame.token,
        &mut frame.counters,
        &frame.scope,
        &mut || p.seek(2, PERIOD),
    );
}

#[test]
fn promotion_propagates_the_compositors_import_error_without_a_retry() {
    let (open, finish) = block(Call::Open, Some(Fault::Odd));
    let mut p = Playback::new(cut(), vec![action(Call::Open, None), open]);
    let FirstDecode {
        mut video,
        stage,
        scope,
        mut session,
        token,
        counters: mut d,
        waiting,
    } = first_decode(&p, |plan| {
        // Simulate a descriptor that passed preflight and owner validation but
        // which the real plane importer rejects. No graphics fault is injected.
        let mut odd = nv12();
        odd.size.0 -= 1;
        Arc::make_mut(&mut plan.inputs)[1] = InputRequirements::Planes(odd);
    });
    let root = Cancel::new(&scope, None);
    let mut poll = |work, decision, spare| {
        video.poll(&mut Context {
            work,
            stage: &stage,
            counters: &mut d,
            decision,
            spare,
        })
    };
    assert!(matches!(
        poll(Work::Render(&token), None, None),
        Ok(Step::Complete(_))
    ));
    session.complete(token.request.clone().unwrap(), ());
    assert!(matches!(session.poll(true), playback::Action::Publish));
    let _ = session.finish_publication(playback::Publication::Published);

    assert!(matches!(
        poll(Work::Idle, None, Some(Ok(CreditId::new(2).unwrap()))),
        Ok(Step::Pending)
    ));
    p.at(CUT);
    let playback::Action::Render(next) = session.poll(true) else {
        panic!()
    };
    let next = Cancel::new(&scope, Some(next));
    let pending = matches!(poll(Work::Render(&next), None, None), Ok(Step::Pending));
    finish.send(()).unwrap();
    assert!(pending);
    recv(&waiting);
    let result = poll(Work::Render(&next), None, None);
    assert_eq!(
        result.err(),
        Some(EndReason::Render(RenderFailure(
            "4:2:0 planes require even dimensions".into()
        )))
    );
    scope.close(EndReason::Shutdown);
    assert!(video.drain(&root, &mut d, None).1.is_empty());
    assert_eq!(d.prepare_failed, 1);
    assert_eq!(
        p.calls
            .try_iter()
            .filter(|(c, _, _)| *c == Call::Open)
            .count(),
        2
    );
}

#[test]
fn a_ready_successor_matches_only_the_exact_mapped_target() {
    for (position, matched, code) in [(PERIOD, 1, 100), (CUT, 0, 60)] {
        let mut p = Playback::new(
            scene(&[(60, 0, 3 * PERIOD)], true, 0),
            vec![action(Call::Decode(NEXT), Some(Fault::NewContent))],
        );
        let (tx, waiting) = mpsc::channel();
        p.d.bell().owner_wait.set(tx).unwrap();
        let first = p.picture(1);
        // Startup, open, first decode and the one allowed successor.
        for _ in 0..4 {
            recv(&waiting);
        }
        let _ = p.tick();
        p.at(position);
        let next = p.picture(2);
        assert_eq!(first.selections[0].owner, next.selections[0].owner);
        assert_picture(&next, code, position, nv12());
        let c = p.park();
        assert_eq!(c.ahead_matched, matched);
        assert_eq!(c.ahead_issued, c.ahead_matched + c.ahead_cancelled);
    }
}

#[test]
fn skipped_cut_cancels_the_open_and_holds_its_credit_through_destruction() {
    let (job, finish) = block(Call::Open, None);
    let (close, allow_close) = block(Call::Drop, None);
    let mut p = Playback::new(cut(), vec![action(Call::Open, None), job, close]);
    let destroy = allow_close;
    p.picture(1);
    p.drive(|p| p.counters().credits_granted == 2);
    p.call(Call::Open);
    let (owner, token) = p.call(Call::Open);
    p.at(6 * PERIOD);
    let empty = p.picture(2);
    let interrupted = token.is_cancelled();
    finish.send(()).unwrap();
    assert!(empty.selections.is_empty());
    assert!(interrupted);
    p.drive(|p| p.counters().decoder.prepare_cancelled == 1);
    let (thread, _) = p.call(Call::Drop);
    let held = p.g.retired.is_empty();
    destroy.send(()).unwrap();
    assert!(held);
    assert_eq!(owner, thread);
    p.drive(|p| !p.g.retired.is_empty());
    assert_eq!(p.g.retired, credits(&[2]).credits);
    p.park();
}

#[test]
fn returning_capacity_allows_the_same_denied_cut_again() {
    let mut p = Playback::new(
        scene(
            &[
                (60, 0, 4 * PERIOD),
                (80, 0, CUT),
                (90, PERIOD, 6 * PERIOD),
                (130, 4 * PERIOD, 6 * PERIOD),
            ],
            false,
            4 * PERIOD,
        ),
        vec![],
    );
    p.g.deny = true;
    p.g.limit = Some(2);
    p.picture(1);
    p.declined(1);
    p.at(CUT);
    p.picture(2);
    assert_eq!(p.g.retired, credits(&[2]).credits);
    p.declined(2);
    assert_eq!(p.g.loans(), [0, 0]);
    p.park();
}

#[test]
fn plane_successor_quote_covers_one_waiting_packed_frame_per_slot() {
    for d in [nv12(), desc(10, Matrix::Bt709, Primaries::Bt709, false)] {
        let mut s = candidate(
            description(d, &[(60, 0, CUT), (70, CUT, 4 * PERIOD)]),
            OutputFormat::Working,
        );
        let provider = Synthetic {
            desc: d,
            script: Default::default(),
            events: mpsc::channel().0,
        };
        let quote =
            |s: &mut Stage| plan::quote(s, None, &provider, PlanId::new(1).unwrap(), 0).unwrap();
        let base = quote(&mut s);
        s.policy.decode_ahead = true;
        let with = quote(&mut s);
        let packed = planes(codes(60, 0, d), d).len() as u64;
        assert_eq!(
            with.slots[0].input_bytes,
            base.slots[0].input_bytes + packed
        );
        assert_eq!(
            with.candidate_peak_bytes,
            base.candidate_peak_bytes + packed
        );
    }
}

#[test]
fn compatible_placements_do_not_hide_the_next_distinct_cut() {
    let mut p = Playback::new(
        scene(
            &[(60, 0, PERIOD), (60, PERIOD, CUT), (130, CUT, 4 * PERIOD)],
            true,
            CUT,
        ),
        vec![],
    );
    p.picture(1);
    let _ = p.tick();
    assert_eq!(p.counters().decoder.ahead_issued, 0);
    assert_eq!(p.g.loans(), [0]);
    p.prepared();
    p.at(PERIOD);
    assert_picture(&p.picture(2), 60, 0, nv12());
    p.at(CUT);
    assert_picture(&p.picture(3), 130, 0, nv12());
    let c = p.park();
    assert_eq!((c.opens, c.prepare_promoted), (2, 1));
}

#[test]
fn earlier_cut_supersedes_an_unanswered_question_when_its_slot_binds() {
    let mut p = Playback::new(
        scene(
            &[
                (60, 0, 4 * PERIOD),
                (90, PERIOD, CUT),
                (130, CUT, 5 * PERIOD),
                (75, 4 * PERIOD, 6 * PERIOD),
            ],
            false,
            4 * PERIOD,
        ),
        vec![],
    );
    p.g.hold = true;
    p.picture(1);
    p.drive(|p| p.g.spare.is_some());
    let first = p.g.spare.take().unwrap();
    p.at(PERIOD);
    p.picture(2);
    assert_eq!(p.g.withdrawn, [first.id()]);
    assert_eq!(p.g.loans(), [0, 1]);
    assert!(first.answer(credits(&[10])).is_err());
    p.park();
}

#[test]
fn seek_during_reclamation_drains_the_close_before_reopening_the_slot() {
    let s = scene(
        &[(60, 0, 5 * PERIOD), (90, 0, CUT), (130, PERIOD, 4 * PERIOD)],
        false,
        0,
    );
    let (job, finish) = block(Call::Drop, None);
    let mut p = Playback::new(s, vec![job]);
    p.g.limit = Some(2);
    let initial = p.picture(1);
    p.at(CUT);
    p.drive(|p| p.counters().capacity_denials == 1);
    let _ = p.tick();
    p.call(Call::Drop);
    p.seek(2, 0);
    p.drive(|p| p.counters().scheduling.dispatched == 3);
    let wait = p.tick();
    finish.send(()).unwrap();
    assert!(matches!(wait, Next::Wait(_)));
    assert!(p.g.retired.is_empty());
    let after = p.picture(2);
    assert_picture(&after, 90, 0, nv12());
    assert_ne!(after.selections[1].owner, initial.selections[1].owner);
    assert_eq!(after.selections[0].owner, initial.selections[0].owner);
    assert_eq!(p.g.retired, credits(&[2]).credits);
    p.park();
}

#[test]
fn a_cut_inside_the_playback_lead_can_promote_without_an_idle_turn() {
    let mut s = scene(&[(60, 0, PERIOD), (130, PERIOD, 3 * PERIOD)], false, PERIOD);
    s.policy.timing = Timing::new(1, 1_000_000).unwrap();
    let mut p = Playback::new(s, vec![]);
    assert_picture(&p.picture(1), 60, 0, nv12());
    assert_picture(&p.picture(2), 130, 0, nv12());
    assert_eq!(p.g.loans(), [0]);
    assert_eq!(p.park().prepare_promoted, 1);
}

#[test]
fn a_ready_ahead_hit_can_start_preparation_before_the_next_dispatch() {
    let mut s = scene(&[(60, 0, CUT), (130, CUT, 3 * PERIOD)], true, PERIOD);
    s.policy.timing = Timing::new(2, 1_000_000).unwrap();
    let mut p = Playback::new(s, vec![]);
    let (tx, waiting) = mpsc::channel();
    p.d.bell().owner_wait.set(tx).unwrap();
    p.picture(1);
    // Both workers started, then the foreground open, decode and ahead returned.
    for _ in 0..5 {
        recv(&waiting);
    }
    assert!(p.g.loans().is_empty());
    assert_picture(&p.picture(2), 60, PERIOD, nv12());
    assert_eq!(p.g.loans(), [0]);
    assert_picture(&p.picture(3), 130, 0, nv12());
    let c = p.park();
    assert_eq!((c.ahead_matched, c.prepare_promoted), (1, 1));
}

#[test]
fn a_different_earliest_question_reopens_a_denied_cut_without_a_credit_return() {
    let mut p = Playback::new(
        scene(
            &[
                (60, 0, 4 * PERIOD),
                (90, PERIOD, CUT),
                (130, CUT, 5 * PERIOD),
                (75, 4 * PERIOD, 6 * PERIOD),
            ],
            false,
            4 * PERIOD,
        ),
        vec![],
    );
    p.g.deny = true;
    p.picture(1);
    p.declined(1);
    assert_eq!(p.g.loans(), [0]);

    // Slot one binds inside slot zero's window. Keep its earlier loan
    // unanswered so neither a denial nor a retirement replaces the first miss.
    p.g.hold = true;
    p.at(PERIOD);
    p.picture(2);
    assert_eq!(p.g.loans(), [0, 1]);
    let earlier = p.g.spare.take().unwrap();
    p.g.hold = false;
    p.at(CUT);
    assert_picture(&p.picture(3), 130, 0, nv12());
    assert_eq!(p.g.withdrawn, [earlier.id()]);
    assert!(p.g.retired.is_empty());
    assert_eq!(p.g.loans(), [0, 1, 0]);
    assert_eq!(p.park().prepare_denied, 2);
}

#[test]
fn an_earlier_shared_worker_cut_yields_to_the_exclusive_slot() {
    // Equal areas assign slots zero and two to one worker and slot one
    // to the other. Both workers have a change of source inside the horizon.
    let s = scene(
        &[
            (60, 0, PERIOD),
            (70, 0, CUT),
            (80, 0, 4 * PERIOD),
            (90, PERIOD, 4 * PERIOD),
            (100, CUT, 4 * PERIOD),
        ],
        false,
        CUT,
    );
    let mut p = Playback::new(s, vec![]);
    p.g.workers = Some(2);
    p.g.hold = true;
    p.picture(1);
    assert_eq!(p.g.loans(), [1]);
    p.park();
}

#[test]
fn the_spare_thread_counts_toward_live_and_peak_owners_before_a_loan() {
    let mut p = Playback::new(cut(), vec![]);
    p.g.hold = true;
    p.picture(1);
    assert!(p.g.spare.is_some());
    assert_eq!(p.counters().credits_granted, 1);
    let d = p.counters().decoder;
    assert_eq!((d.active_owners, d.peak_owners), (2, 2));
    let d = p.park();
    assert_eq!((d.active_owners, d.peak_owners), (0, 2));
}

#[test]
fn a_grant_at_activation_retires_without_opening_the_incoming_source() {
    let mut p = Playback::new(cut(), vec![]);
    p.g.hold = true;
    p.picture(1);
    p.call(Call::Open);
    let loan = p.g.spare.take().unwrap();
    p.at(CUT);
    p.drive(|p| p.counters().scheduling.dispatched == 2);
    loan.answer(credits(&[8])).unwrap();
    let _ = p.tick();
    // Stop before ordinary foreground rebinding can open the same source.
    assert_eq!(p.g.retired, credits(&[8]).credits);
    let c = p.park();
    assert_eq!((c.prepare_cancelled, c.prepare_opened), (1, 0));
    assert!(p.calls().iter().all(|(op, _)| *op != Call::Open));
}

#[test]
fn a_seek_to_the_cut_does_not_wait_for_an_interrupted_spare_open() {
    let (open, finish) = block(Call::Open, Some(Fault::Cancel));
    let mut p = Playback::new(cut(), vec![action(Call::Open, None), open]);
    p.g.hold = true;
    p.picture(1);
    let (outgoing, _) = p.call(Call::Open);
    p.g.spare.take().unwrap().answer(credits(&[8])).unwrap();
    p.drive(|p| p.counters().credits_granted == 2);
    let (spare, token) = p.call(Call::Open);
    assert_ne!(outgoing, spare);
    p.seek(2, CUT);
    p.drive(|p| p.counters().scheduling.dispatched == 2);
    let _ = p.tick();
    let closed = p.calls.recv_timeout(LIMIT / 2);
    finish.send(()).unwrap();
    assert!(token.is_cancelled());
    assert_eq!(
        closed.map(|(op, owner, _)| (op, owner)),
        Ok((Call::Drop, outgoing))
    );
    assert_picture(&p.picture(2), 130, 0, nv12());
    let (reopened, _) = p.call(Call::Open);
    assert_eq!(reopened, outgoing);
    let d = p.park();
    assert_eq!((d.prepare_cancelled, d.prepare_promoted), (1, 0));
}

#[test]
fn a_seek_during_the_incoming_upload_prevents_the_owner_exchange() {
    let mut p = Playback::new(cut(), vec![]);
    let first = p.picture(1);
    p.prepared();
    let (old, _) = p.call(Call::Open);
    let (prepared, _) = p.call(Call::Open);
    assert_ne!(old, prepared);
    p.g.deny = true;
    let mut writer = p.observations.take().unwrap();
    // The first readback has completed. The next queue submission is the
    // incoming plane conversion, before the binding exchange can commit.
    first.device.queue().on_submitted_work_done(move || {
        writer.observe(sample(2)).unwrap();
    });
    p.at(CUT);
    let after = p.picture(2);
    assert!(p.calls().contains(&(Call::Decode(FIRST), prepared)));
    assert_eq!(after.summary.epoch, 2);
    assert_eq!(after.selections[0].owner, first.selections[0].owner);
    assert_picture(&after, 60, 0, nv12());
    let d = p.park();
    assert_eq!((d.prepare_promoted, d.prepare_cancelled), (0, 1));
    assert_eq!(d.opens, 2);
}

#[test]
fn promotion_drains_the_outgoing_successor_before_decoding_on_the_prepared_owner() {
    let (ahead, finish) = block(Call::Decode(NEXT), None);
    let mut s = cut();
    s.policy.decode_ahead = true;
    let mut p = Playback::new(s, vec![ahead]);
    p.g.hold = true;
    p.picture(1);
    let (old, _) = p.call(Call::Open);
    let (owner, job) = p.call(Call::Decode(NEXT));
    p.g.spare.take().unwrap().answer(credits(&[8])).unwrap();
    p.prepared();
    let (prepared, _) = p.call(Call::Open);
    assert!(p.calls().is_empty());
    assert_eq!(owner, old);
    assert_ne!(old, prepared);
    p.at(CUT);
    p.drive(|p| p.counters().scheduling.dispatched == 2);
    let waiting = p.tick();
    let early = p.calls.recv_timeout(QUIET);
    finish.send(()).unwrap();
    assert!(matches!(waiting, Next::Wait(_)));
    assert!(job.is_cancelled());
    // The outgoing owner validates its last result before replying.
    // The prepared owner can only begin decoding after that reply.
    assert!(matches!(early, Err(mpsc::RecvTimeoutError::Timeout)));
    let frame = p.picture(2);
    assert_picture(&frame, 130, 0, nv12());
    let d = p.park();
    let events: Vec<_> = p.calls.try_iter().map(|(op, id, _)| (op, id)).collect();
    assert_eq!(events[0], (Call::Input, old));
    assert_eq!(events[1], (Call::Decode(FIRST), prepared));
    assert_eq!(
        events.iter().filter(|&&e| e == (Call::Drop, old)).count(),
        1
    );
    assert_eq!((d.ahead_cancelled, d.prepare_promoted), (2, 1));
}
