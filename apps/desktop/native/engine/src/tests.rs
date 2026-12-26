use super::*;
use crate::admission::Cell;
use crate::{
    driver::{Driver, Next},
    renderer::*,
    wake::Bell,
};
use std::{
    cell::RefCell,
    rc::Rc,
    sync::Barrier,
    task::{Poll, Wake},
    thread,
};
use weftcut_playback::{ManualTime, Observation, Rejected, Timing};

fn project_fixture() -> serde_json::Value {
    serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap()
}

fn stage() -> Stage {
    scene(false)
}
fn scene(two: bool) -> Stage {
    let mut project = project_fixture();
    if two {
        let tracks = project["compositions"]["timeline"]["tracks"]
            .as_array_mut()
            .unwrap();
        let mut second = tracks[0].clone();
        second["layers"][0]["id"] = "second".into();
        tracks.push(second);
    }
    let scene =
        weftcut_project::describe(&project, &Default::default(), |key| Ok(key.into())).unwrap();
    Stage {
        snapshot: Snapshot::new(&scene).unwrap(),
        policy: Policy::new(Timing::new(0, 1_000_000).unwrap(), 0, true, false, 10_000).unwrap(),
        adapter: AdapterPolicy::AllowSoftware,
        output: OutputFormat::Working,
    }
}

pub(super) fn sample(epoch: u64) -> Observation {
    Observation {
        epoch,
        sequence: 1,
        observed_us: 0,
        audible_us: 0,
        playing: false,
    }
}

struct Factory(bool);
impl FrameSourceFactory for Factory {
    fn supports(&self, s: &Source) -> Result<InputRequirements, Refusal> {
        if self.0 {
            return Err(Refusal::Transport);
        }
        Ok(InputRequirements::Planes(FrameDesc {
            size: (s.width, s.height),
            layout: PlaneLayout::Nv12,
            color: ColorDesc {
                primaries: s.primaries,
                encoding: weftcut_color::Encoding::YCbCr(s.matrix),
                transfer: weftcut_color::Transfer::Bt1886,
                alpha: weftcut_color::Alpha::Opaque,
                full_range: s.full_range,
                bits: Some(8),
            },
        }))
    }
    fn open(
        &self,
        _: &Source,
        _: &OpenContext,
        _: &Cancel,
    ) -> Result<Box<dyn FrameSource>, OpenError> {
        unreachable!()
    }
}

#[derive(Default)]
struct Script {
    opened: usize,
    opening: bool,
    renders: usize,
    drained: Vec<bool>,
    failure: Option<EndReason>,
    cleanup: Option<EndReason>,
    configure_error: bool,
    need: bool,
    prepare: bool,
    on_prepare: Option<Box<dyn FnOnce()>>,
    idle_prepare: bool,
    step: Option<Step>,
    spare_results: Vec<Result<CreditId, Denial>>,
    cancel_action: Option<Box<dyn FnOnce()>>,
    pending: bool,
    cancel: Option<Cancel>,
    panic: bool,
    batch: Vec<u32>,
    cancel_once: bool,
    retire: Vec<CreditId>,
    reclaim: Vec<CreditId>,
    reclaim_pending: bool,
}

struct Fake(Rc<RefCell<Script>>);
impl Renderer for Fake {
    fn preflight(&mut self, stage: &Stage, _: &Plan, _: &Arc<Bell>) -> Result<(), EndReason> {
        if stage.adapter == AdapterPolicy::RequireHardware {
            return Err(EndReason::Refused(Refusal::Adapter));
        }
        Ok(())
    }
    fn reclaim(&mut self, cx: &mut Context<'_>) -> Result<Reclaim, EndReason> {
        let mut s = self.0.borrow_mut();
        if let Some(result) = cx.spare {
            s.spare_results.push(result)
        }
        Ok(if s.reclaim_pending {
            Reclaim::Pending
        } else {
            Reclaim::Retired(std::mem::take(&mut s.reclaim))
        })
    }
    fn configure(&mut self, _: Setup<'_>) -> Result<(), EndReason> {
        let mut s = self.0.borrow_mut();
        s.opened += 1;
        if s.configure_error {
            return Err(EndReason::Render(RenderFailure("configure".into())));
        }
        Ok(())
    }
    fn target(&self) -> Target<'_> {
        Target::new(None)
    }
    fn picture<'a>(&'a self, ready: playback::Ready<'a, Completed>) -> Picture<'a> {
        Picture::new(self.target(), *ready.frame, &ready.picture.selections)
    }
    fn poll(&mut self, cx: &mut Context<'_>) -> Result<Step, EndReason> {
        let mut s = self.0.borrow_mut();
        if let Some(e) = s.failure.take() {
            return Err(e);
        }
        if let Some(answer) = cx.spare {
            s.spare_results.push(answer)
        }
        if let Some(step) = s.step.take() {
            return Ok(step);
        }
        match cx.work {
            Work::Opening => Ok(if s.opening {
                Step::Pending
            } else {
                Step::Opened
            }),
            Work::Idle if std::mem::take(&mut s.idle_prepare) => Ok(Step::Prepare {
                slot: 0,
                cancel: s.cancel.clone().unwrap(),
            }),
            Work::Idle | Work::Admitting(_) => Ok(Step::Pending),
            Work::Render(cancel) => {
                s.cancel = Some(cancel.clone());
                assert!(!s.panic, "renderer panic");
                if std::mem::take(&mut s.prepare) {
                    if let Some(f) = s.on_prepare.take() {
                        f()
                    }
                    return Ok(Step::Prepare {
                        slot: 0,
                        cancel: cancel.clone(),
                    });
                }
                if std::mem::take(&mut s.cancel_once) {
                    if let Some(f) = s.cancel_action.take() {
                        f()
                    }
                    return Ok(Step::Cancelled);
                }
                if !s.retire.is_empty() {
                    return Ok(Step::Retired(std::mem::take(&mut s.retire)));
                }
                if s.need && cx.decision.is_none() {
                    let slots = if s.batch.is_empty() {
                        vec![0]
                    } else {
                        s.batch.clone()
                    };
                    return Ok(Step::Need { slots });
                }
                if s.pending {
                    return Ok(Step::Pending);
                }
                s.renders += 1;
                Ok(Step::Complete(Arc::default()))
            }
        }
    }
    fn drain(
        &mut self,
        cancel: &Cancel,
        _: &mut DecoderCounters,
        _: Option<Revision<'_>>,
    ) -> (Handover, Vec<EndReason>) {
        let mut s = self.0.borrow_mut();
        s.drained.push(cancel.is_cancelled());
        (Handover::default(), s.cleanup.take().into_iter().collect())
    }
}

#[derive(Default)]
pub(super) struct Gov {
    count: u32,
    hold: bool,
    deny: bool,
    deny_spare: bool,
    forward: Option<std::sync::mpsc::Sender<Reply<CapacityDecision>>>,
    spare: Option<Reply<CapacityDecision>>,
    cost: u64,
    fail: bool,
    plan: Option<Reply<Grant<Binding>>>,
    id: Option<PlanId>,
    capacity: Option<Reply<CapacityDecision>>,
    withdrawn: Vec<AdmissionId>,
    pub(super) retired: Vec<CreditId>,
    retirement_calls: usize,
}
#[derive(Debug)]
pub(super) struct Binding(u32, u64);
impl OutputBinding for Binding {
    fn count(&self) -> u32 {
        self.0
    }
    fn bytes(&self) -> u64 {
        self.1
    }
}
fn grant(id: PlanId, count: u32, cost: u64) -> Grant<Binding> {
    Grant {
        plan: id,
        retained: vec![],
        decoder_threads: 1,
        software_threads: 2,
        max_active_decoders: 1,
        allow_spare: false,
        outputs: Binding(count, cost * u64::from(count)),
    }
}
impl Governor for Gov {
    type Binding = Binding;
    fn plan(&mut self, p: &Plan, r: Reply<Grant<Binding>>) -> Result<(), HostError> {
        self.id = Some(p.id);
        self.cost = p.output_bytes;
        if self.fail {
            return Err(HostError("plan".into()));
        }
        if self.hold {
            self.plan = Some(r)
        } else if self.deny {
            r.deny(Denial::Bytes).unwrap()
        } else {
            let mut g = grant(p.id, self.count, p.output_bytes);
            g.allow_spare = p.preparation_possible;
            g.max_active_decoders = p.slots.len().try_into().unwrap();
            assert!(r.answer(g).is_ok());
        }
        Ok(())
    }
    fn capacity(
        &mut self,
        demand: &CapacityDemand,
        r: Reply<CapacityDecision>,
    ) -> Result<(), HostError> {
        if let Some(tx) = &self.forward {
            tx.send(r).unwrap();
        } else if demand.spare && self.deny_spare {
            r.deny(Denial::Sessions).unwrap()
        } else if demand.spare {
            self.spare = Some(r)
        } else {
            self.capacity = Some(r);
        }
        Ok(())
    }
    fn withdrawn(&mut self, id: AdmissionId) {
        self.withdrawn.push(id)
    }
    fn retired(&mut self, ids: &[CreditId]) {
        self.retirement_calls += 1;
        self.retired.extend_from_slice(ids)
    }
}

#[derive(Default)]
struct Out {
    sync: bool,
    park_on_bind: Option<SessionControl>,
    cancel_once: bool,
    fail: Option<&'static str>,
    copies: Vec<OutputId>,
    leases: Vec<Release>,
    published: Vec<PublicationSummary>,
    unbound: Vec<OutputSetId>,
    during: Option<Box<dyn FnMut()>>,
}
impl Sink for Out {
    type Binding = Binding;
    fn bind(&mut self, _: &Target<'_>, _: OutputSetId, _: Binding) -> Result<(), SinkError> {
        if let Some(c) = self.park_on_bind.take() {
            c.park().unwrap();
        }
        self.check("bind")
    }
    fn copy(&mut self, id: OutputId, _: Picture<'_>, _: &Cancel) -> Result<(), SinkError> {
        self.copies.push(id);
        if let Some(f) = &mut self.during {
            f()
        }
        if std::mem::take(&mut self.cancel_once) {
            return Err(SinkError::Cancelled);
        }

        self.check("copy")
    }
    fn publish(&mut self, p: PublicationInfo<'_>, r: Release) -> Result<(), SinkError> {
        self.check("publish")?;
        self.published.push(p.summary);
        if self.sync {
            r.release()
        } else {
            self.leases.push(r)
        }
        Ok(())
    }
    fn unbind(&mut self, id: OutputSetId) {
        self.unbound.push(id)
    }
}
impl Out {
    fn check(&self, at: &str) -> Result<(), SinkError> {
        if self.fail == Some(at) {
            Err(SinkError::Failed(at.into()))
        } else {
            Ok(())
        }
    }
}
#[derive(Default)]
struct Log {
    ready: Vec<SessionId>,
    ended: Vec<FinalReport>,
    events: Vec<&'static str>,
    panic: bool,
    panic_on_source: bool,
    source_calls: Vec<SessionId>,
    progress: Option<SessionReport>,
}
impl Reports for Log {
    fn source_failed(&mut self, session: SessionId, _: &SourceFailure) -> bool {
        self.source_calls.push(session);
        assert!(!self.panic_on_source, "source report failed");
        false
    }
    fn ready(&mut self, r: ReadyInfo) {
        self.ready.push(r.session)
    }
    fn ended(&mut self, r: &FinalReport) {
        self.events.push("ended");
        self.ended.push(r.clone());
        assert!(!self.panic, "report failed")
    }
    fn progress(&mut self, p: &SessionReport) {
        self.progress = Some(*p)
    }
    fn parked(&mut self, _: ParkId) {
        self.events.push("parked")
    }
    fn refused(&mut self, _: &StageRefusal) {
        self.events.push("refused")
    }
}

struct Rig {
    d: Driver<Fake, Binding>,
    c: Control,
    t: Rc<ManualTime>,
    g: Gov,
    o: Out,
    h: Log,
    s: Rc<RefCell<Script>>,
}
impl Rig {
    fn new() -> Self {
        Self::with(false)
    }
    fn with(unsupported: bool) -> Self {
        let (clock, t) = Clock::manual();
        let (p, c, _) = build(Arc::new(Factory(unsupported)), clock).unwrap();
        let s = Rc::new(RefCell::new(Script::default()));
        let fake = s.clone();
        Self {
            d: Driver::new(p, move || Fake(fake.clone())),
            c,
            t: Rc::new(t),
            s,
            g: Gov {
                count: 1,
                ..Gov::default()
            },
            o: Out::default(),
            h: Log::default(),
        }
    }
    fn stage(&self) -> StageHandle {
        self.c.stage(stage()).ok().unwrap()
    }
    fn start(&mut self) -> StageHandle {
        let mut h = self.stage();
        h.observations.observe(sample(1)).unwrap();
        self.drive();
        h
    }
    fn drive(&mut self) -> Option<u64> {
        // A script has finite input. Fail a spinning mutant before it can stall the suite.
        for _ in 0..100 {
            match self.d.tick(&mut self.g, &mut self.o, &mut self.h) {
                Next::Again => continue,
                Next::Wait(t) if self.d.bell().prepare(&self.d.p.ingress.clock, t).is_none() => {
                    continue
                }
                Next::Wait(t) => return t,
                Next::Exit => return None,
            }
        }
        panic!("did not return to an event wait")
    }
    fn seek(&mut self, h: &mut StageHandle, epoch: u64) {
        h.observations.observe(sample(epoch)).unwrap();
        self.drive();
    }
    fn only(&self) -> &FinalReport {
        assert_eq!(self.h.ended.len(), 1);
        &self.h.ended[0]
    }
}

#[test]
fn tickets_survive_park_and_reopen() {
    let mut r = Rig::new();
    r.start().control.park().unwrap();
    r.drive();
    r.start();
    assert!(r.o.published[1].ticket > r.o.published[0].ticket);
}

#[test]
fn old_release_cannot_free_a_smaller_generation() {
    let mut r = Rig::new();
    r.g.count = 2;
    r.start().control.park().unwrap();
    r.drive();
    r.g.count = 1;
    let mut h = r.start();
    assert_ne!(r.o.copies[0].set, r.o.copies[1].set);
    r.o.leases.remove(0).release();
    r.seek(&mut h, 2);
    assert_eq!(r.o.copies.len(), 2);
    r.o.leases.remove(0).release();
    r.drive();
    assert_eq!(r.o.published.last().unwrap().epoch, 2);
}

#[test]
fn release_inside_publish_needs_no_receiver() {
    let mut r = Rig::new();
    r.o.sync = true;
    let mut h = r.start();
    r.seek(&mut h, 2);
    assert_eq!(r.h.progress.unwrap().counters.released, 2);
}

#[test]
fn elapsed_time_never_reclaims_a_held_output() {
    let mut r = Rig::new();
    let mut h = r.start();
    r.seek(&mut h, 2);
    r.t.advance_to(u64::MAX).unwrap();
    r.drive();
    assert_eq!(r.o.copies.len(), 1);
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.only().counters.output_starved_us, u64::MAX);
}

#[test]
fn reversed_releases_choose_oldest_write() {
    let mut r = Rig::new();
    r.g.count = 2;
    let mut h = r.start();
    r.seek(&mut h, 2);
    assert_ne!(r.o.copies[0], r.o.copies[1]);
    r.o.leases.pop().unwrap().release();
    r.drive();
    r.o.leases.pop().unwrap().release();
    r.drive();
    r.seek(&mut h, 3);
    assert_eq!(r.o.copies[2], r.o.copies[0]);
}

#[test]
fn refused_revision_preserves_completed_payload() {
    let mut r = Rig::new();
    let mut h = r.start();
    r.seek(&mut h, 2);
    r.g.deny = true;
    let mut refused = r.stage();
    r.drive();
    assert_eq!(r.only().session, refused.id);
    assert_eq!(r.only().reason, EndReason::AdmissionDenied(Denial::Bytes));
    assert_eq!(r.only().counters.scheduling.dispatched, 0);
    assert_eq!(
        refused.observations.observe(sample(1)),
        Err(Rejected::Closed)
    );
    r.o.leases.pop().unwrap().release();
    r.drive();
    assert_eq!(r.s.borrow().renders, 2);
    assert_eq!(r.o.published[1].session, h.id);
    assert_eq!(r.o.published[1].epoch, 2);
}

#[test]
fn sink_failures_finalize_once_after_cancellation() {
    for phase in ["bind", "copy", "publish"] {
        let mut r = Rig::new();
        r.o.fail = Some(phase);
        r.start();
        assert_eq!(
            r.only().reason,
            EndReason::Output(SinkError::Failed(phase.into()))
        );
        assert_eq!(r.only().counters.scheduling.observations_accepted, 1);
        assert_eq!(r.s.borrow().drained, [true]);
        assert_eq!(r.o.unbound.len(), usize::from(phase != "bind"));
        assert_eq!(r.only().counters.published, 0);
    }
}

#[test]
fn park_withdraws_unanswered_plan_before_acknowledgement() {
    let mut r = Rig::new();
    r.g.hold = true;
    let h = r.start();
    let reply = r.g.plan.take().unwrap();
    let id = reply.id();
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.g.withdrawn, [id]);
    assert_eq!(r.h.events, ["ended", "parked"]);
    assert!(reply.answer(grant(r.g.id.unwrap(), 1, r.g.cost)).is_err());
    assert_eq!(r.only().reason, EndReason::Parked);
}

fn credits(ids: &[u64]) -> CapacityDecision {
    CapacityDecision {
        credits: ids.iter().map(|&v| CreditId::new(v).unwrap()).collect(),
    }
}

#[test]
fn withdrawn_capacity_cannot_answer_next_epoch() {
    let mut r = Rig::new();
    r.s.borrow_mut().need = true;
    let mut h = r.start();
    let old = r.g.capacity.take().unwrap();
    let id = old.id();
    r.seek(&mut h, 2);
    assert_eq!(r.g.withdrawn, [id]);
    assert!(old.answer(credits(&[7])).is_err());
    r.drive();
    assert!(r.o.copies.is_empty());
    r.g.capacity.take().unwrap().answer(credits(&[8])).unwrap();
    r.drive();
    assert_eq!(r.o.published[0].epoch, 2);
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.g.retired, credits(&[8]).credits);
}

#[test]
fn invalid_batch_returns_every_acquired_credit() {
    let mut r = Rig::new();
    r.s.borrow_mut().need = true;
    r.s.borrow_mut().batch = vec![0, 1];
    let mut h = r.c.stage(scene(true)).ok().unwrap();
    h.observations.observe(sample(1)).unwrap();
    r.drive();
    r.g.capacity.take().unwrap().answer(credits(&[1])).unwrap();
    r.drive();
    assert_eq!(r.g.retired, credits(&[1]).credits);
    assert!(matches!(r.only().reason, EndReason::Protocol(_)));
}

#[test]
fn unsupported_transport_refused_before_open() {
    let mut r = Rig::with(true);
    r.start();
    assert_eq!(r.s.borrow().opened, 0);
    assert_eq!(r.h.events, ["refused", "ended"]);
    assert_eq!(r.only().reason, EndReason::Refused(Refusal::Transport));
}

#[test]
fn aggregate_coded_area_is_checked() {
    let areas = [u64::from(u32::MAX) * u64::from(u32::MAX); 4];
    assert_eq!(plan::sum(areas), Err(StageError::Overflow));
}

#[test]
fn working_quote_omits_rgba_canvas() {
    let mut s = stage();
    let p = plan::quote(&mut s, None, &Factory(false), PlanId::new(1).unwrap(), 0).unwrap();
    let (w, h) = s.snapshot.size();
    assert_eq!(
        p.target_bytes,
        u64::from(w) * u64::from(h) * weftcut_video::WORKING_BYTES
    );
    assert_eq!(
        p.candidate_peak_bytes,
        p.scene_bytes + p.target_bytes + p.slots[0].input_bytes
    );
}

#[test]
fn control_ingress_remains_open_while_stage_is_full() {
    let mut r = Rig::new();
    let mut h = r.stage();
    assert!(matches!(r.c.stage(stage()), Err(SubmitError::Busy(_))));
    h.observations.observe(sample(1)).unwrap();
    h.observations.observe(sample(2)).unwrap();
    let park = h.control.park().unwrap();
    assert_eq!(r.c.park(h.id), Ok(park));
    r.c.fault(HostFault("first".into()));
    r.c.shutdown();
    r.drive();
    assert_eq!(r.only().reason, EndReason::Parked);
    assert_eq!(r.only().last_observation, Some(sample(2)));
    assert_eq!(r.only().counters.scheduling.observations_coalesced, 1);
    assert!(matches!(r.c.stage(stage()), Err(SubmitError::Closed(_))));
}

#[test]
fn all_sources_set_the_same_pending_predicate_before_drain() {
    let mut r = Rig::new();
    let bell = r.d.bell().clone();
    let mut h = r.stage();
    assert!(bell.pending());
    bell.begin();
    h.observations.observe(sample(1)).unwrap();
    assert!(bell.pending());
    bell.begin();
    assert!(h.observations.observe(sample(1)).is_err());
    assert!(!bell.pending());
    r.g.hold = true;
    r.drive();
    bell.begin();
    r.g.plan
        .take()
        .unwrap()
        .answer(grant(r.g.id.unwrap(), 1, r.g.cost))
        .unwrap();
    assert!(bell.pending());
    r.drive();
    bell.begin();
    r.o.leases.pop().unwrap().release();
    assert!(bell.pending());
    bell.begin();
    let mut job = Cell::default();
    let tx = job.job(
        JobId::new(1).unwrap(),
        OwnerId::new(1).unwrap(),
        bell.clone(),
    );
    thread::spawn(move || tx.answer(()).unwrap())
        .join()
        .unwrap();
    assert!(bell.pending());
    bell.begin();
    assert!(matches!(job.take(), Poll::Ready(Ok(()))));
    h.control.park().unwrap();
    assert!(bell.pending());
    bell.begin();
    r.c.shutdown();
    assert!(bell.pending());
    let other = Rig::new();
    other.c.fault(HostFault("pipe".into()));
    assert!(other.d.bell().pending());
}

#[test]
fn wake_between_drain_and_sleep_skips_the_wait() {
    let b = Arc::new(Bell::new().unwrap());
    b.begin();
    let barrier = Arc::new(Barrier::new(2));
    let send = barrier.clone();
    let tx = b.clone();
    let thread = thread::spawn(move || {
        send.wait();
        tx.wake();
    });
    assert!(!b.pending());
    barrier.wait();
    thread.join().unwrap();
    assert!(b.prepare(&Clock::manual().0, None).is_none());
    b.begin();
    let (clock, t) = Clock::manual();
    assert!(b.prepare(&clock, Some(1)).is_some());
    t.advance_to(1).unwrap();
    assert!(b.prepare(&clock, Some(1)).is_none());
}

#[test]
fn external_control_lifetime_excludes_internal_tokens() {
    let (p, c, _) = create(Arc::new(Factory(false))).unwrap();
    let h = c.stage(stage()).ok().unwrap();
    drop(c);
    assert!(h.control.park().is_ok());
    drop(h.control);
    let mut log = Log::default();
    let mut d = Driver::new(p, Video::factory());
    let mut g = Gov::default();
    let mut s = Out::default();
    assert!(matches!(d.tick(&mut g, &mut s, &mut log), Next::Again));
    assert!(matches!(d.tick(&mut g, &mut s, &mut log), Next::Exit));
    let exit = d.exit;
    assert_eq!(exit.fatal, Some(EndReason::HostGone));
    assert_eq!(exit.last.unwrap().reason, EndReason::Parked);
}

#[test]
fn opening_consumes_latest_observation_and_replacement_needs_its_own() {
    let mut r = Rig::new();
    r.s.borrow_mut().opening = true;
    let mut h = r.start();
    r.seek(&mut h, 2);
    assert!(r.h.ready.is_empty());
    r.s.borrow_mut().opening = false;
    r.drive();
    assert_eq!(r.o.published[0].epoch, 2);
    let mut next = r.stage();
    r.drive();
    assert_eq!(r.only().reason, EndReason::Replaced);
    assert_eq!(r.h.ready, [h.id, next.id]);
    assert_eq!(r.o.copies.len(), 1);
    assert_eq!(h.control.park(), Err(Closed));
    h.control.fault(HostFault("stale".into()));
    r.seek(&mut next, 1);
    assert_eq!(r.o.published[1].session, next.id);
}

#[test]
fn destructive_error_retires_both_and_allows_fresh_open() {
    let mut r = Rig::new();
    let mut first = r.start();
    r.s.borrow_mut().configure_error = true;
    r.start();
    assert_eq!(r.s.borrow().drained, [true, true]);
    assert_eq!(r.h.ended[0].reason, EndReason::Replaced);
    assert!(matches!(r.h.ended[1].reason, EndReason::Render(_)));
    assert_eq!(first.observations.observe(sample(2)), Err(Rejected::Closed));
    r.s.borrow_mut().configure_error = false;
    let fresh = r.start();
    assert_eq!(r.o.published.last().unwrap().session, fresh.id);
}

#[test]
fn grant_ranges_checked_before_destructive_replacement() {
    for (count, threads, active, spare) in [
        (0, 1, 1, false),
        (u32::from(u16::MAX) + 1, 1, 1, false),
        (1, 0, 1, false),
        (1, 2, 1, false),
        (1, 1, 0, false),
        (1, 1, 2, false),
        (1, 1, 1, true),
    ] {
        let mut r = Rig::new();
        r.start();
        r.g.hold = true;
        r.start();
        let mut g = grant(r.g.id.unwrap(), count, r.g.cost);
        g.decoder_threads = threads;
        g.max_active_decoders = active;
        g.allow_spare = spare;
        r.g.plan.take().unwrap().answer(g).unwrap();
        r.drive();
        assert_eq!(r.s.borrow().opened, 1);
        assert_eq!(r.only().reason, EndReason::InvalidStage(StageError::Grant));
        assert!(r.s.borrow().drained.is_empty());
    }
}

#[test]
fn first_fault_wins_over_shutdown_and_cleanup() {
    let mut r = Rig::new();
    r.start();
    r.s.borrow_mut().cleanup = Some(EndReason::Internal(InternalFailure::Panic));
    r.c.fault(HostFault("a".into()));
    r.c.fault(HostFault("b".into()));
    r.c.shutdown();
    r.drive();
    assert_eq!(r.only().reason, EndReason::Host(HostFault("a".into())));
    assert!(r
        .only()
        .secondary
        .contains(&EndReason::Internal(InternalFailure::Panic)));
}

#[test]
fn renderer_errors_keep_original_identity_and_frozen_counters() {
    let mut src = (*stage().snapshot.clips()[0].source).clone();
    src.decode_path = DecodePath::Nvdec;
    src.version = Some("cut".into());
    let failure = SourceFailure::from_source(
        &src,
        SourceError {
            phase: SourcePhase::Ahead,
            kind: SourceFailureKind::Decode,
            message: "bad packet".into(),
        },
    );
    assert_eq!(
        (&failure.path, &failure.version, &failure.decode_path),
        (&src.path, &src.version, &src.decode_path)
    );
    for reason in [
        EndReason::Source(failure),
        EndReason::DeviceLost(DeviceFailure("removed".into())),
        EndReason::Render(RenderFailure("draw".into())),
        EndReason::Protocol(ProtocolFailure("wire".into())),
        EndReason::DecoderOwnerLost(OwnerId::new(1).unwrap()),
        EndReason::IdentityExhausted,
        EndReason::Internal(InternalFailure::Panic),
    ] {
        let mut r = Rig::new();
        r.start();
        r.s.borrow_mut().failure = Some(reason.clone());
        r.drive();
        assert_eq!(r.only().reason, reason);
        assert_eq!(r.only().counters.published, 1);
        assert_eq!(r.only().last_publication, Some(r.o.published[0]));
        assert_eq!(r.only().outstanding.leased, 1);
    }
}

fn fail_with_credits(ids: &[u64]) -> Rig {
    let mut r = Rig::new();
    r.h.panic_on_source = true;
    r.s.borrow_mut().need = true;
    r.s.borrow_mut().batch = (0..ids.len() as u32).collect();
    let mut h = r.c.stage(scene(ids.len() == 2)).ok().unwrap();
    h.observations.observe(sample(1)).unwrap();
    r.drive();
    r.g.capacity.take().unwrap().answer(credits(ids)).unwrap();
    r.drive();
    let reason = EndReason::Source(SourceFailure::from_source(
        &stage().snapshot.clips()[0].source,
        SourceError {
            phase: SourcePhase::Receive,
            kind: SourceFailureKind::Decode,
            message: "lost decoder".into(),
        },
    ));
    r.s.borrow_mut().failure = Some(reason.clone());
    r.drive();
    assert_eq!(r.only().reason, reason);
    r
}

#[test]
fn single_credit_retires_without_asking_to_suspend() {
    let r = fail_with_credits(&[1]);
    assert!(r.h.source_calls.is_empty());
    assert_eq!(r.g.retired, credits(&[1]).credits);
}

#[test]
fn source_report_panic_marks_exit_and_preserves_failure() {
    let r = fail_with_credits(&[1, 2]);
    assert_eq!(r.h.source_calls, r.h.ready);
    assert!(r.d.exit.reporting_failed);
}

#[test]
fn reporting_panic_does_not_erase_terminal_record() {
    let (p, c, _) = create(Arc::new(Factory(false))).unwrap();
    let _h = c.stage(stage()).ok().unwrap();
    c.shutdown();
    let mut log = Log {
        panic: true,
        ..Log::default()
    };
    let exit = p.run(&mut Gov::default(), &mut Out::default(), &mut log);
    assert_eq!(log.ended.len(), 1);
    assert_eq!(exit.last.unwrap().reason, EndReason::Shutdown);
    assert!(exit.reporting_failed);
}

#[test]
fn panic_cancels_before_decoder_drain() {
    let mut r = Rig::new();
    r.s.borrow_mut().panic = true;
    r.start();
    assert_eq!(r.only().reason, EndReason::Internal(InternalFailure::Panic));
    assert_eq!(r.s.borrow().drained, [true]);
}

#[test]
fn shutdown_fault_park_and_seek_interrupt_without_producer_progress() {
    for cause in 0..4 {
        let mut r = Rig::new();
        r.s.borrow_mut().pending = true;
        let mut h = r.start();
        let cancel = r.s.borrow().cancel.clone().unwrap();
        assert!(!cancel.is_cancelled());
        assert_eq!(cancel.wait_until(0), WaitResult::Deadline);
        let c = r.c.clone();
        let id = h.id;
        thread::spawn(move || match cause {
            0 => c.shutdown(),
            1 => h.control.fault(HostFault("stop".into())),
            2 => {
                c.park(id).unwrap();
            }
            _ => {
                h.observations.observe(sample(2)).unwrap();
            }
        })
        .join()
        .unwrap();
        assert!(cancel.is_cancelled());
        assert_eq!(cancel.wait_until(0), WaitResult::Cancelled);
        r.drive();
        match cause {
            0 => assert_eq!(r.only().reason, EndReason::Shutdown),
            1 => assert_eq!(r.only().reason, EndReason::Host(HostFault("stop".into()))),
            2 => assert_eq!(r.only().reason, EndReason::Parked),
            _ => assert!(r.h.ended.is_empty()),
        }
    }
}

#[test]
fn expired_prediction_interrupts_pending_render_at_session_deadline() {
    let mut r = Rig::new();
    r.s.borrow_mut().pending = true;
    let mut h = r.stage();
    h.observations
        .observe(Observation {
            playing: true,
            ..sample(1)
        })
        .unwrap();
    let expiry = r.drive().unwrap();
    let cancel = r.s.borrow().cancel.clone().unwrap();
    r.t.advance_to(expiry).unwrap();
    assert!(cancel.is_cancelled());
    assert_eq!(r.drive(), None);
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.only().counters.scheduling.prediction_expiries, 1);
}

#[test]
fn late_copy_returns_output_without_advertising_ticket() {
    let mut r = Rig::new();
    let mut h = r.stage();
    h.observations
        .observe(Observation {
            playing: true,
            ..sample(1)
        })
        .unwrap();
    let t = r.t.clone();
    r.o.during = Some(Box::new(move || t.advance_to(100_000).unwrap()));
    r.drive();
    assert_eq!(r.o.copies.len(), 2);
    assert_eq!(r.o.published.len(), 1);
    assert_ne!(r.o.published[0].frame.index, 0);
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.only().counters.scheduling.late_during_copy, 1);
}

#[test]
fn dropped_release_is_abandoned_and_never_reused() {
    let mut r = Rig::new();
    let mut h = r.start();
    r.o.leases.clear();
    r.seek(&mut h, 2);
    assert_eq!(r.o.copies.len(), 1);
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.only().counters.abandoned_leases, 1);
}

#[test]
fn denied_or_abandoned_admission_ends_the_correct_attempt() {
    let mut r = Rig::new();
    r.s.borrow_mut().need = true;
    r.start();
    r.g.capacity.take().unwrap().deny(Denial::Sessions).unwrap();
    r.drive();
    assert_eq!(
        r.only().reason,
        EndReason::AdmissionDenied(Denial::Sessions)
    );
    assert_eq!(r.only().counters.capacity_denials, 1);
    let mut r = Rig::new();
    r.g.hold = true;
    r.start();
    drop(r.g.plan.take());
    r.drive();
    assert_eq!(r.only().reason, EndReason::HostGone);
    let mut r = Rig::new();
    r.g.fail = true;
    r.start();
    assert!(matches!(r.only().reason, EndReason::Host(_)));
}

#[test]
fn answered_but_unconsumed_capacity_rolls_back_on_park() {
    let mut r = Rig::new();
    r.s.borrow_mut().need = true;
    let h = r.start();
    r.g.capacity.take().unwrap().answer(credits(&[9])).unwrap();
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.g.retired, credits(&[9]).credits);
}

#[test]
fn serial_and_counter_overflow_never_wrap() {
    let mut serial = u64::MAX;
    assert_eq!(next(&mut serial), Err(EndReason::IdentityExhausted));
    let mut overflow = false;
    add(&mut serial, 1, &mut overflow);
    assert!(overflow);
    assert_eq!(serial, u64::MAX);
}

#[test]
fn policy_and_memory_limits_are_checked() {
    let t = Timing::new(0, 1).unwrap();
    for timeout in [0, u32::MAX] {
        assert_eq!(
            Policy::new(t, 0, false, false, timeout).err(),
            Some(ConfigError::GpuTimeout)
        );
    }
    assert!(Policy::new(t, u64::MAX, false, false, 10_000).is_err());
    assert!(Policy::new(t, 0, false, true, 10_000).is_err());
    assert!(MemoryGovernor::new(0, 1).is_err());
    let p = plan::quote(
        &mut stage(),
        None,
        &Factory(false),
        PlanId::new(1).unwrap(),
        0,
    )
    .unwrap();
    let mut g = MemoryGovernor::new(p.candidate_peak_bytes + p.readback_bytes, 1).unwrap();
    let mut slot = Cell::default();
    let bell = Arc::new(Bell::new().unwrap());
    g.plan(&p, slot.issue(AdmissionId::new(1).unwrap(), bell))
        .unwrap();
    assert!(matches!(
        slot.take(),
        Poll::Ready(Err(EndReason::AdmissionDenied(Denial::Bytes)))
    ));
}

#[test]
fn cancelling_one_job_spares_the_successor_and_parent() {
    let mut r = Rig::new();
    r.start();
    let parent = r.s.borrow().cancel.clone().unwrap();
    let address = Arc::default();
    let first = parent.job(&address, JobId::new(1).unwrap());
    first.interrupt_job();
    assert!(first.is_cancelled());
    let second = parent.job(&address, JobId::new(2).unwrap());
    first.interrupt_job();
    assert!(!second.is_cancelled());
    assert!(!parent.is_cancelled());
    r.c.shutdown();
    assert!(second.is_cancelled());
}

#[test]
fn retirement_returns_each_granted_credit_once() {
    let mut r = Rig::new();
    r.s.borrow_mut().need = true;

    r.o.sync = true;
    let mut h = r.start();
    r.g.capacity.take().unwrap().answer(credits(&[4])).unwrap();
    r.drive();
    assert_eq!(r.o.published[0].frame.index, 0);
    r.s.borrow_mut().retire = credits(&[4]).credits;
    r.s.borrow_mut().need = false;
    r.seek(&mut h, 2);
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.g.retired, credits(&[4]).credits);
}

#[test]
fn foreground_retry_requires_actual_reclamation() {
    let mut r = Rig::new();
    r.s.borrow_mut().need = true;
    r.o.sync = true;
    let mut h = r.start();
    r.g.capacity.take().unwrap().answer(credits(&[4])).unwrap();
    r.drive();
    r.s.borrow_mut().reclaim = credits(&[4]).credits;
    r.seek(&mut h, 2);
    assert_eq!(r.g.retired, credits(&[4]).credits);
    assert!(r.g.capacity.is_some());
    r.g.capacity.take().unwrap().answer(credits(&[5])).unwrap();
    r.drive();
    assert_eq!(r.o.published[1].epoch, 2);
}

#[test]
fn memory_governor_reserves_the_whole_batch_or_none() {
    let p = plan::quote(
        &mut scene(true),
        None,
        &Factory(false),
        PlanId::new(1).unwrap(),
        0,
    )
    .unwrap();
    let mut g = MemoryGovernor::new(u64::MAX, 1).unwrap();
    let bell = Arc::new(Bell::new().unwrap());
    let mut cell = Cell::default();
    let mut demand = CapacityDemand {
        id: AdmissionId::new(1).unwrap(),
        plan: p.id,
        slots: p.slots,
        spare: false,
    };
    g.capacity(&demand, cell.issue(demand.id, bell.clone()))
        .unwrap();
    assert!(matches!(
        cell.take(),
        Poll::Ready(Err(EndReason::AdmissionDenied(Denial::Sessions)))
    ));
    demand.slots.pop();
    demand.id = AdmissionId::new(2).unwrap();
    g.capacity(&demand, cell.issue(demand.id, bell)).unwrap();
    assert!(matches!(cell.take(),Poll::Ready(Ok(batch)) if batch.credits.len()==1));
}

#[test]
fn park_during_opening_does_not_issue_ready() {
    let mut r = Rig::new();
    r.s.borrow_mut().opening = true;
    let h = r.start();
    h.control.park().unwrap();
    r.drive();
    assert!(r.h.ready.is_empty());
    assert_eq!(r.s.borrow().drained, [true]);
    assert_eq!(r.only().reason, EndReason::Parked);
}

#[test]
fn admitted_scene_can_fail_while_a_revision_waits() {
    let mut r = Rig::new();
    let first = r.start();
    r.g.hold = true;
    let second = r.stage();
    r.drive();
    r.s.borrow_mut().failure = Some(EndReason::Render(RenderFailure("ahead".into())));
    r.drive();
    assert_eq!(r.only().session, first.id);
    let reply = r.g.plan.take().unwrap();
    reply.answer(grant(r.g.id.unwrap(), 1, r.g.cost)).unwrap();
    r.drive();
    assert_eq!(r.h.ready.last(), Some(&second.id));
}

#[test]
fn invalid_descriptor_is_refused_before_copy() {
    let s = stage();
    let src = &s.snapshot.clips()[0].source;
    #[allow(irrefutable_let_patterns)]
    let InputRequirements::Planes(mut desc) = Factory(false).supports(src).unwrap() else {
        panic!("planes")
    };
    desc.color.bits = Some(10);
    assert_eq!(
        plan::input(src, InputRequirements::Planes(desc), false),
        Err(EndReason::Refused(Refusal::Descriptor))
    );
}

#[test]
fn scene_cancellation_wakes_even_after_playback_closed() {
    let r = Rig::new();
    let h = r.stage();
    let scope = lock(&r.d.p.ingress.gate).candidate.clone().unwrap();
    scope.signals.retire();
    r.d.bell().begin();
    h.control.park().unwrap();
    assert!(r.d.bell().pending());
}

#[test]
fn readback_pitch_and_packed_length_match_compositor_representation() {
    let align = weftcut_video::compositor::wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
    assert_eq!(plan::readback((1, 2), 4), Ok(u64::from(align) * 2));
    assert_eq!(plan::readback((u32::MAX, 1), 8), Err(StageError::Overflow));
    assert_eq!(plan::readback((1, u32::MAX), 8), Err(StageError::Overflow));
}

#[test]
fn dropped_decoder_reply_names_its_owner() {
    let bell = Arc::new(Bell::new().unwrap());
    let mut cell = Cell::<()>::default();
    let id = JobId::new(1).unwrap();
    let owner = OwnerId::new(7).unwrap();
    let completion = cell.job(id, owner, bell.clone());
    thread::spawn(move || drop(completion)).join().unwrap();
    assert!(bell.pending());
    assert_eq!(
        cell.take(),
        Poll::Ready(Err(EndReason::DecoderOwnerLost(owner)))
    );
}

#[test]
fn scoped_control_cannot_retire_another_loop() {
    let a = Rig::new();
    let b = Rig::new();
    let x = a.stage();
    let y = b.stage();
    assert_eq!(b.c.park(x.id), Err(Closed));
    assert!(y.control.park().is_ok());
}

#[test]
fn park_inside_copy_discards_the_private_output() {
    let mut r = Rig::new();
    let mut h = r.stage();
    let ctrl = h.control.clone();
    r.o.during = Some(Box::new(move || {
        ctrl.park().unwrap();
    }));
    h.observations.observe(sample(1)).unwrap();
    r.drive();
    assert!(r.o.published.is_empty());
    assert_eq!(r.only().reason, EndReason::Parked);
    assert_eq!(r.only().outstanding.leased, 0);
}

#[test]
fn failing_drain_does_not_skip_unbind_or_park() {
    let mut r = Rig::new();
    let h = r.start();
    r.s.borrow_mut().cleanup = Some(EndReason::Render(RenderFailure("drain".into())));
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.o.unbound, [r.o.copies[0].set]);
    assert_eq!(r.h.events, ["ended", "parked"]);
}

#[test]
fn public_producer_reports_unsupported_transport_and_accepts_shutdown_from_ended() {
    struct End(Control);
    impl Reports for End {
        fn ended(&mut self, _: &FinalReport) {
            self.0.shutdown()
        }
    }
    let (p, c, _) = create(Arc::new(Factory(true))).unwrap();
    let h = c.stage(stage()).ok().unwrap();
    let mut g = MemoryGovernor::new(u64::MAX, 1).unwrap();
    let mut sink = Consume::new(|p, _| Ok(p.frame()), |_, _| Ok(())).unwrap();
    let mut d = Driver::new(p, Video::factory());
    let mut end = End(c);
    loop {
        match d.tick(&mut g, &mut sink, &mut end) {
            Next::Again => continue,
            Next::Wait(_) => panic!("missing host callback"),
            Next::Exit => break,
        }
    }
    let report = d.exit.last.unwrap();
    assert_eq!(report.session, h.id);
    assert_eq!(report.reason, EndReason::Refused(Refusal::Transport));
}

#[test]
fn waiting_for_owner_retirement_does_not_retry_or_block_park() {
    let mut r = Rig::new();
    r.s.borrow_mut().need = true;
    let h = r.start();
    r.s.borrow_mut().reclaim_pending = true;
    r.g.capacity.take().unwrap().deny(Denial::Sessions).unwrap();
    r.drive();
    assert!(r.h.ended.is_empty());
    assert!(r.g.capacity.is_none());
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.only().reason, EndReason::Parked);
    assert_eq!(r.only().counters.capacity_requests, 1);
}

#[test]
fn live_copy_cancellation_is_a_protocol_failure() {
    let mut r = Rig::new();
    r.o.cancel_once = true;
    r.start();
    assert_eq!(r.o.copies.len(), 1);
    assert!(matches!(r.only().reason, EndReason::Protocol(_)));
    assert!(r.o.published.is_empty());
}

#[test]
fn live_renderer_cancellation_is_a_protocol_failure() {
    let mut r = Rig::new();
    r.s.borrow_mut().cancel_once = true;
    r.start();
    assert!(r.o.copies.is_empty());
    assert!(matches!(r.only().reason, EndReason::Protocol(_)));

    let mut r = Rig::new();
    r.start();
    r.s.borrow_mut().step = Some(Step::Cancelled);
    r.drive();
    assert!(matches!(r.only().reason, EndReason::Protocol(_)));
}

#[test]
fn empty_retirement_is_rejected() {
    let mut r = Rig::new();
    r.start();
    r.s.borrow_mut().step = Some(Step::Retired(vec![]));
    r.drive();
    assert!(matches!(r.only().reason, EndReason::Protocol(_)));
}

#[test]
fn interrupted_copy_and_render_honor_the_new_epoch() {
    for copy in [true, false] {
        let mut r = Rig::new();
        let mut h = r.stage();
        h.observations.observe(sample(1)).unwrap();
        if copy {
            r.o.cancel_once = true;
            let mut writer = Some(h.observations);
            r.o.during = Some(Box::new(move || {
                if let Some(mut w) = writer.take() {
                    w.observe(sample(2)).unwrap();
                }
            }));
        } else {
            r.s.borrow_mut().cancel_once = true;
            r.s.borrow_mut().cancel_action = Some(Box::new(move || {
                h.observations.observe(sample(2)).unwrap();
            }));
        }
        r.drive();
        assert_eq!(
            r.o.published.iter().map(|p| p.epoch).collect::<Vec<_>>(),
            [2]
        );
        h.control.park().unwrap();
        r.drive();
        assert_eq!(r.only().counters.scheduling.cancelled, 1);
    }
}

#[test]
fn scope_failure_preserves_simultaneous_copy_error() {
    let mut r = Rig::new();
    let mut h = r.stage();
    let c = h.control.clone();
    r.o.fail = Some("copy");
    r.o.during = Some(Box::new(move || c.fault(HostFault("pipe".into()))));
    h.observations.observe(sample(1)).unwrap();
    r.drive();
    assert_eq!(r.only().reason, EndReason::Host(HostFault("pipe".into())));
    assert_eq!(
        r.only().secondary,
        [EndReason::Output(SinkError::Failed("copy".into()))]
    );
}

#[test]
fn ticket_exhaustion_closes_loop_without_committing_a_copy() {
    let mut r = Rig::new();
    r.d.exhaust_tickets();
    r.start();
    assert!(r.o.published.is_empty());
    assert_eq!(r.only().reason, EndReason::IdentityExhausted);
    assert_eq!(r.only().counters.scheduling.published, 0);
    assert!(matches!(r.c.stage(stage()), Err(SubmitError::Closed(_))));
}

#[test]
fn decoder_failure_interrupts_unanswered_capacity() {
    let mut r = Rig::new();
    r.s.borrow_mut().need = true;
    r.start();
    let pending = r.g.capacity.take().unwrap();
    let reason = EndReason::DecoderOwnerLost(OwnerId::new(7).unwrap());
    r.s.borrow_mut().failure = Some(reason.clone());
    r.drive();
    assert_eq!(r.only().reason, reason);
    assert_eq!(r.g.withdrawn, [pending.id()]);
}

fn preparation_stage() -> Stage {
    let mut project = project_fixture();
    let layers = project["compositions"]["timeline"]["tracks"][0]["layers"]
        .as_array_mut()
        .unwrap();
    let mut second = layers[0].clone();
    second["id"] = "next".into();
    second["t_start_us"] = 500_000.into();
    second["t_end_us"] = 1_000_000.into();
    layers.push(second);
    let scene = weftcut_project::describe(&project, &Default::default(), |k| Ok(k.into())).unwrap();
    let mut candidate = stage();
    candidate.snapshot = Snapshot::new(&scene).unwrap();
    candidate.policy = Policy::new(candidate.policy.timing, 500_000, false, true, 10_000).unwrap();
    candidate
}

fn preparing(r: &mut Rig) -> StageHandle {
    r.o.sync = true;
    let mut h = r.c.stage(preparation_stage()).ok().unwrap();
    h.observations
        .observe(Observation {
            playing: true,
            ..sample(1)
        })
        .unwrap();
    r.drive();
    h
}

#[test]
fn device_preflight_failure_preserves_the_installed_binding() {
    let mut r = Rig::new();
    r.start();
    let mut candidate = stage();
    candidate.adapter = AdapterPolicy::RequireHardware;
    let h = r.c.stage(candidate).ok().unwrap();
    r.drive();
    assert_eq!(r.only().session, h.id);
    assert_eq!(r.only().reason, EndReason::Refused(Refusal::Adapter));
    assert!(r.o.unbound.is_empty());
}

#[test]
fn memory_credit_exhaustion_is_an_identity_failure() {
    let p = plan::quote(
        &mut stage(),
        None,
        &Factory(false),
        PlanId::new(1).unwrap(),
        0,
    )
    .unwrap();
    let mut g = MemoryGovernor::new(u64::MAX, 1).unwrap();
    g.exhaust_credits();
    let demand = CapacityDemand {
        id: AdmissionId::new(1).unwrap(),
        plan: p.id,
        slots: p.slots,
        spare: false,
    };
    let mut cell = Cell::default();
    let reply = cell.issue(demand.id, Arc::new(Bell::new().unwrap()));
    g.capacity(&demand, reply).unwrap();
    assert!(matches!(
        cell.take(),
        Poll::Ready(Err(EndReason::IdentityExhausted))
    ));
}

#[test]
fn spare_answer_survives_two_more_frames_and_reaches_idle_once() {
    let mut r = Rig::new();
    r.s.borrow_mut().prepare = true;
    let _h = preparing(&mut r);
    let reply = r.g.spare.take().unwrap();
    for _ in 0..2 {
        let due = r.drive().unwrap();
        r.t.advance_to(due).unwrap();
        r.drive();
    }
    assert_eq!(r.o.published.len(), 3);
    assert!(r.g.withdrawn.is_empty());
    assert!(reply.answer(credits(&[9])).is_ok());
    r.drive();
    r.drive();
    assert_eq!(r.s.borrow().spare_results, [Ok(CreditId::new(9).unwrap())]);
}

#[test]
fn seek_withdraws_idle_spare_or_returns_its_racing_credit() {
    for answered in [false, true] {
        let mut r = Rig::new();
        r.s.borrow_mut().idle_prepare = true;
        let mut h = preparing(&mut r);
        let reply = r.g.spare.take().unwrap();
        if answered {
            reply.answer(credits(&[8])).unwrap();
            r.seek(&mut h, 2);
            assert_eq!(r.g.retired, credits(&[8]).credits);
        } else {
            r.seek(&mut h, 2);
            assert_eq!(r.g.withdrawn, [reply.id()]);
            assert!(reply.answer(credits(&[8])).is_err());
        }
        assert!(r.s.borrow().spare_results.is_empty());
    }
}

#[test]
fn spare_and_foreground_are_independent_during_denial_and_reclamation() {
    let mut r = Rig::new();
    r.s.borrow_mut().prepare = true;
    r.s.borrow_mut().need = true;
    let _h = preparing(&mut r);
    let spare = r.g.spare.take().unwrap();
    assert!(r.g.capacity.is_some());
    let foreground = r.g.capacity.take().unwrap();
    assert_ne!(foreground.id(), spare.id());
    foreground.answer(credits(&[1])).unwrap();
    r.drive();
    r.s.borrow_mut().reclaim = credits(&[1]).credits;
    let due = r.drive().unwrap();
    r.t.advance_to(due).unwrap();
    r.drive();
    assert_eq!(r.g.retired, credits(&[1]).credits);
    assert!(r.g.withdrawn.is_empty());
    spare.deny(Denial::Bytes).unwrap();
    r.drive();
    assert_eq!(r.s.borrow().spare_results, [Err(Denial::Bytes)]);
    r.g.capacity.take().unwrap().answer(credits(&[2])).unwrap();
    r.drive();
    assert_eq!(r.o.published.len(), 2);
}

#[test]
fn renderer_can_withdraw_spare_without_losing_foreground() {
    let mut r = Rig::new();
    r.s.borrow_mut().prepare = true;
    let _h = preparing(&mut r);
    let reply = r.g.spare.take().unwrap();
    r.s.borrow_mut().step = Some(Step::WithdrawSpare);
    r.drive();
    assert_eq!(r.g.withdrawn, [reply.id()]);
    assert!(r.h.ended.is_empty());
}

#[test]
fn spare_denial_reaches_renderer_without_ending_foreground() {
    let mut r = Rig::new();
    r.s.borrow_mut().prepare = true;
    r.g.deny_spare = true;
    let _h = preparing(&mut r);
    assert_eq!(r.o.published.len(), 1);
    assert_eq!(r.s.borrow().spare_results, [Err(Denial::Sessions)]);
}

#[test]
fn shutdown_is_orderly_but_fault_and_host_loss_are_fatal() {
    for cause in [
        None,
        Some(EndReason::Host(HostFault("pipe".into()))),
        Some(EndReason::HostGone),
    ] {
        let mut r = Rig::new();
        match &cause {
            None => r.c.shutdown(),
            Some(EndReason::Host(e)) => r.c.fault(e.clone()),
            _ => drop(r.c),
        }
        assert!(matches!(r.d.tick(&mut r.g, &mut r.o, &mut r.h), Next::Exit));
        assert_eq!(r.d.exit.fatal, cause);
    }
}

#[test]
fn binding_must_fund_every_output() {
    let mut r = Rig::new();
    r.g.hold = true;
    r.start();
    let mut g = grant(r.g.id.unwrap(), 2, r.g.cost);
    g.outputs.1 -= 1;
    r.g.plan.take().unwrap().answer(g).unwrap();
    r.drive();
    assert_eq!(r.only().reason, EndReason::InvalidStage(StageError::Grant));
    assert_eq!(r.s.borrow().opened, 0);
}

#[test]
fn foreign_plan_is_rejected_before_open() {
    let mut r = Rig::new();
    r.g.hold = true;
    r.start();
    let foreign = PlanId::new(r.g.id.unwrap().get() + 1).unwrap();
    r.g.plan
        .take()
        .unwrap()
        .answer(grant(foreign, 1, r.g.cost))
        .unwrap();
    r.drive();
    assert_eq!(r.only().reason, EndReason::InvalidStage(StageError::Grant));
    assert_eq!(r.s.borrow().opened, 0);
}

#[test]
fn park_inside_bind_unbinds_without_ready() {
    let mut r = Rig::new();
    let h = r.stage();
    r.o.park_on_bind = Some(h.control);
    r.drive();
    assert!(r.h.ready.is_empty());
    assert_eq!(r.o.unbound.len(), 1);
    assert_eq!(r.only().reason, EndReason::Parked);
}

pub(super) fn answered_spare(id: CreditId) -> (Driver<impl Renderer, Binding>, Gov, StageHandle) {
    let mut r = Rig::new();
    r.s.borrow_mut().prepare = true;
    let h = preparing(&mut r);
    r.g.spare
        .take()
        .unwrap()
        .answer(CapacityDecision { credits: vec![id] })
        .unwrap();
    (r.d, r.g, h)
}

mod guards;
mod threaded;

#[test]
fn revision_withdraws_the_previous_spare() {
    let mut r = Rig::new();
    r.s.borrow_mut().prepare = true;
    let old = preparing(&mut r);
    let reply = r.g.spare.take().unwrap();
    let next = r.stage();
    r.drive();
    assert_eq!(r.g.withdrawn, [reply.id()]);
    assert!(reply.answer(credits(&[3])).is_err());
    assert_eq!(r.h.ready, [old.id, next.id]);
}

#[test]
fn simultaneous_spare_and_foreground_grants_are_delivered_and_retired_once() {
    let mut r = Rig::new();
    r.s.borrow_mut().prepare = true;
    r.s.borrow_mut().need = true;
    let h = preparing(&mut r);
    r.g.spare.take().unwrap().answer(credits(&[1])).unwrap();
    r.g.capacity.take().unwrap().answer(credits(&[2])).unwrap();
    r.drive();
    assert_eq!(r.o.published.len(), 1);
    assert_eq!(r.s.borrow().spare_results, [Ok(CreditId::new(1).unwrap())]);
    h.control.park().unwrap();
    r.drive();
    r.g.retired.sort();
    assert_eq!(r.g.retired, credits(&[1, 2]).credits);
}

#[test]
fn seek_during_preparation_request_does_not_end_the_scene() {
    let mut r = Rig::new();
    let mut h = preparing(&mut r);
    r.s.borrow_mut().prepare = true;
    r.s.borrow_mut().on_prepare = Some(Box::new(move || {
        h.observations.observe(sample(2)).unwrap();
    }));
    let due = r.drive().unwrap();
    r.t.advance_to(due).unwrap();
    r.drive();
    assert!(r.h.ended.is_empty());
    assert_eq!(r.o.published.last().unwrap().epoch, 2);
    assert!(r.g.spare.is_none());
}

#[test]
fn pending_reclamation_receives_a_spare_answer_once() {
    let mut r = Rig::new();
    r.s.borrow_mut().prepare = true;
    r.s.borrow_mut().need = true;
    r.s.borrow_mut().reclaim_pending = true;
    let h = preparing(&mut r);
    r.g.capacity.take().unwrap().deny(Denial::Sessions).unwrap();
    r.drive();
    r.g.spare.take().unwrap().answer(credits(&[4])).unwrap();
    r.drive();
    r.drive();
    assert_eq!(r.s.borrow().spare_results, [Ok(CreditId::new(4).unwrap())]);
    h.control.park().unwrap();
    r.drive();
    assert_eq!(r.g.retired, credits(&[4]).credits);
}

pub(crate) mod render;

#[test]
fn standalone_cancellation_is_private_to_the_token_and_its_clones() {
    let (producer, control, _) = create(Arc::new(Factory(false))).unwrap();
    let _stage = control.stage(stage()).ok().unwrap();
    let scope = lock(&producer.ingress.gate).candidate.clone().unwrap();
    let (token, handle) = Cancel::standalone().unwrap();
    let other = Cancel::standalone().unwrap().0;
    assert!(!token.belongs_to(&scope));
    assert!(!token.is_cancelled());
    assert_eq!(
        token.wait_until(token.clock().now_us()),
        WaitResult::Deadline
    );
    let child = token.clone();
    handle.cancel();
    assert!(token.is_cancelled());
    assert_eq!(child.wait_until(0), WaitResult::Cancelled);
    assert!(!other.is_cancelled());
    assert!(!scope.stopped());
}

#[test]
fn render_divisor_quotes_picture_storage_and_keeps_the_source_slot() {
    let description =
        weftcut_project::describe(
            &project_fixture(),
            &Default::default(),
            |key| Ok(key.into()),
        )
        .unwrap();
    let quote = |divisor: u16, output| {
        let mut s = Stage {
            snapshot: Snapshot::scaled(&description, divisor.try_into().unwrap()).unwrap(),
            output,
            ..stage()
        };
        plan::quote(&mut s, None, &Factory(false), PlanId::new(1).unwrap(), 0).unwrap()
    };
    let full = quote(1, OutputFormat::Rgba8);
    for (d, w, h) in [(1, 320, 240), (2, 160, 120), (4, 80, 60)] {
        for (format, target, packed) in [
            (OutputFormat::Rgba8, 12, 4u32),
            (OutputFormat::Working, 8, 8),
        ] {
            let p = quote(d, format);
            assert_eq!(p.size, (w, h));
            assert_eq!(p.target_bytes, u64::from(w * h) * target);
            assert_eq!(p.output_bytes, u64::from(w * h * packed));
            assert_eq!(p.readback_bytes, plan::readback((w, h), packed).unwrap());
            assert_eq!(p.slots, full.slots);
            assert_eq!(p.coded_pixels, 320 * 240);
            assert_eq!(
                p.candidate_peak_bytes,
                p.target_bytes + p.slots[0].input_bytes
            );
        }
    }
}
