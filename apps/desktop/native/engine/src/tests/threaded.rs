//! End-to-end witnesses for the blocking runner and cooperative waits.
use super::*;
use std::{
    sync::{
        atomic::Ordering,
        mpsc::{self, Receiver, Sender},
    },
    time::Duration,
};

const LIVENESS: Duration = Duration::from_secs(10);
const QUIET: Duration = Duration::from_millis(30);

fn receive<T>(rx: &Receiver<T>) -> T {
    let result = rx.recv_timeout(LIVENESS);
    assert!(result.is_ok(), "missing producer witness");
    result.unwrap()
}

#[derive(Default)]
struct Options {
    pending: bool,
    hold: bool,
    capacity: bool,
    reclaim: bool,
    playing: bool,
}

struct Delivery(Sender<(PublicationSummary, Option<Release>)>, bool);
impl Sink for Delivery {
    type Binding = Binding;
    fn bind(&mut self, _: &Target<'_>, _: OutputSetId, _: Binding) -> Result<(), SinkError> {
        Ok(())
    }
    fn copy(&mut self, _: OutputId, _: Picture<'_>, _: &Cancel) -> Result<(), SinkError> {
        Ok(())
    }
    fn publish(&mut self, p: PublicationInfo<'_>, r: Release) -> Result<(), SinkError> {
        let lease = if self.1 {
            Some(r)
        } else {
            r.release();
            None
        };
        self.0.send((p.summary, lease)).unwrap();
        Ok(())
    }
    fn unbind(&mut self, _: OutputSetId) {}
}
struct Witness(Sender<SessionReport>, Sender<ParkId>);
impl Reports for Witness {
    fn progress(&mut self, p: &SessionReport) {
        let _ = self.0.send(*p);
    }
    fn parked(&mut self, id: ParkId) {
        let _ = self.1.send(id);
    }
}

struct Running {
    bell: Arc<Bell>,
    clock: Clock,
    control: Control,
    handle: StageHandle,
    idle: Receiver<usize>,
    pictures: Receiver<(PublicationSummary, Option<Release>)>,
    reports: Receiver<SessionReport>,
    parked: Receiver<ParkId>,
    requests: Receiver<Reply<CapacityDecision>>,
    done: Receiver<LoopExit>,
    thread: thread::JoinHandle<()>,
}
impl Running {
    fn spawn(options: Options) -> Self {
        let (p, control, clock) = create(Arc::new(Factory(false))).unwrap();
        let bell = p.ingress.bell.clone();
        let (sleep, idle) = mpsc::channel();
        bell.parked.set(sleep).unwrap();
        let (send, pictures) = mpsc::channel();
        let (progress, reports) = mpsc::channel();
        let (ack, parked) = mpsc::channel();
        let (ask, requests) = mpsc::channel();
        let (exit, done) = mpsc::channel();
        let mut candidate = stage();
        let grid = candidate.snapshot.grid();
        let expiry = grid.frame(12).unwrap().position_us.try_into().unwrap();
        candidate.policy =
            Policy::new(Timing::new(0, expiry).unwrap(), 0, false, false, 10_000).unwrap();
        let mut handle = control.stage(candidate).ok().unwrap();
        if !options.playing {
            handle.observations.observe(sample(1)).unwrap();
        }
        let thread = thread::spawn(move || {
            let mut governor = Gov {
                count: 1,
                forward: Some(ask),
                ..Gov::default()
            };
            let make = move || {
                Fake(Rc::new(RefCell::new(Script {
                    pending: options.pending,
                    need: options.capacity || options.reclaim,
                    reclaim_pending: options.reclaim,
                    ..Script::default()
                })))
            };
            let mut sink = Delivery(send, options.hold);
            let result = p.run_with(make, &mut governor, &mut sink, &mut Witness(progress, ack));
            exit.send(result).unwrap();
        });
        Self {
            bell,
            clock,
            control,
            handle,
            idle,
            pictures,
            reports,
            parked,
            requests,
            done,
            thread,
        }
    }
    fn observe(&mut self, epoch: u64, playing: bool) {
        self.handle
            .observations
            .observe(Observation {
                observed_us: self.clock.now_us(),
                playing,
                ..sample(epoch)
            })
            .unwrap();
    }
    fn quiet(&self) {
        let iteration = receive(&self.idle);
        assert_eq!(
            self.idle.recv_timeout(QUIET),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        assert_eq!(self.bell.iterations.load(Ordering::Acquire), iteration);
    }
    fn park(&self) {
        let park = self.handle.control.park().unwrap();
        assert_eq!(receive(&self.parked), park);
    }
    fn shutdown(self) -> LoopExit {
        self.control.shutdown();
        let result = receive(&self.done);
        self.thread.join().unwrap();
        assert!(result.fatal.is_none());
        result
    }
}

#[test]
fn paused_runner_sleeps_until_an_observation_then_joins_on_shutdown() {
    let mut r = Running::spawn(Options::default());
    assert_eq!(receive(&r.pictures).0.epoch, 1);
    r.quiet();
    r.observe(2, false);
    let (p, _lease) = receive(&r.pictures);
    assert_eq!(p.epoch, 2);
    r.quiet();
    assert_eq!(r.shutdown().last.unwrap().reason, EndReason::Shutdown);
}

#[test]
fn pending_render_sleeps_until_park() {
    let r = Running::spawn(Options {
        pending: true,
        ..Options::default()
    });
    r.quiet();
    assert!(r
        .reports
        .try_iter()
        .any(|p| p.counters.scheduling.dispatched > 0 && p.counters.scheduling.completed == 0));
    r.park();
    r.shutdown();
}

#[test]
fn held_output_sleeps_until_release() {
    let mut r = Running::spawn(Options {
        hold: true,
        ..Options::default()
    });
    let (_, lease) = receive(&r.pictures);
    r.quiet();
    r.observe(2, false);
    r.quiet();
    assert!(r
        .reports
        .try_iter()
        .any(|p| p.counters.scheduling.completed == 2 && p.counters.published == 1));
    lease.unwrap().release();
    let (p, _lease) = receive(&r.pictures);
    assert_eq!(p.epoch, 2);
    r.shutdown();
}

#[test]
fn pending_capacity_sleeps_until_the_answer() {
    let r = Running::spawn(Options {
        capacity: true,
        ..Options::default()
    });
    let reply = receive(&r.requests);
    r.quiet();
    reply.answer(credits(&[1])).unwrap();
    let (p, _lease) = receive(&r.pictures);
    assert_eq!(p.session, r.handle.id);
    r.shutdown();
}

#[test]
fn reclaiming_sleeps_until_park() {
    let r = Running::spawn(Options {
        reclaim: true,
        ..Options::default()
    });
    let reply = receive(&r.requests);
    r.quiet();
    reply.deny(Denial::Resource).unwrap();
    r.quiet();
    assert!(r
        .reports
        .try_iter()
        .any(|p| p.counters.capacity_denials == 1));
    r.park();
    r.shutdown();
}

#[test]
fn deadlines_advance_playback_then_expiry_sleeps_until_reanchored() {
    let mut r = Running::spawn(Options {
        playing: true,
        ..Options::default()
    });
    r.quiet();
    r.observe(1, true);
    r.quiet();
    let frames: Vec<_> = r.pictures.try_iter().map(|(p, _)| p.frame.index).collect();
    assert!(frames.windows(2).any(|pair| pair[1] > pair[0]));
    assert!(r
        .reports
        .try_iter()
        .any(|p| p.counters.scheduling.prediction_expiries > 0));
    r.observe(2, false);
    assert_eq!(receive(&r.pictures).0.epoch, 2);
    r.shutdown();
}

#[test]
fn scope_seek_and_job_interrupt_a_parked_cooperative_wait() {
    for cause in 0..3 {
        let mut r = Rig::new();
        let mut h = r.start();
        let cancel =
            r.s.borrow()
                .cancel
                .clone()
                .unwrap()
                .job(&Arc::default(), JobId::new(1).unwrap());
        let (tx, rx) = mpsc::channel();
        r.d.bell().waiting.set(tx).unwrap();
        let (done, finished) = mpsc::channel();
        let work = cancel.clone();
        let waiter = thread::spawn(move || done.send(work.wait_until(u64::MAX)).unwrap());
        assert_eq!(receive(&rx), u64::MAX);
        match cause {
            0 => {
                h.control.park().unwrap();
            }
            1 => {
                h.observations.observe(sample(2)).unwrap();
            }
            _ => cancel.interrupt_job(),
        }
        assert_eq!(receive(&finished), WaitResult::Cancelled);
        waiter.join().unwrap();
    }
}

#[test]
fn paused_wait_has_only_the_callers_deadline() {
    let mut r = Rig::new();
    let _h = r.start();
    let cancel = r.s.borrow().cancel.clone().unwrap();
    let (tx, rx) = mpsc::channel();
    r.d.bell().waiting.set(tx).unwrap();
    let (done, finished) = mpsc::channel();
    let waiter = thread::spawn(move || done.send(cancel.wait_until(u64::MAX)).unwrap());
    assert_eq!(receive(&rx), u64::MAX);
    r.t.advance_to(u64::MAX).unwrap();
    r.d.bell().signal();
    assert_eq!(receive(&finished), WaitResult::Deadline);
    waiter.join().unwrap();
}

#[test]
fn cooperative_wait_expires_without_another_observation() {
    let (p, c, clock) = create(Arc::new(Factory(false))).unwrap();
    let mut h = c.stage(stage()).ok().unwrap();
    let fake = Rc::new(RefCell::new(Script {
        pending: true,
        ..Script::default()
    }));
    let state = fake.clone();
    let mut d = Driver::new(p, move || Fake(state.clone()));
    let mut gov = Gov {
        count: 1,
        ..Gov::default()
    };
    let mut out = Out::default();
    let mut log = Log::default();
    h.observations
        .observe(Observation {
            observed_us: clock.now_us(),
            playing: true,
            ..sample(1)
        })
        .unwrap();
    let deadline = loop {
        match d.tick(&mut gov, &mut out, &mut log) {
            Next::Again => continue,
            Next::Wait(Some(t)) => break t,
            _ => panic!("expected expiry"),
        }
    };
    let token = fake.borrow().cancel.clone().unwrap();
    let (waiting, armed) = mpsc::channel();
    d.bell().waiting.set(waiting).unwrap();
    let (done, finished) = mpsc::channel();
    let waiter = thread::spawn(move || done.send(token.wait_until(u64::MAX)).unwrap());
    assert_eq!(receive(&armed), deadline);
    assert_eq!(receive(&finished), WaitResult::Cancelled);
    assert!(clock.now_us() >= deadline);
    waiter.join().unwrap();
}

#[test]
fn cooperative_deadline_needs_no_signal() {
    let (producer, c, clock) = create(Arc::new(Factory(false))).unwrap();
    let _h = c.stage(stage()).ok().unwrap();
    let scope = lock(&producer.ingress.gate).candidate.clone().unwrap();
    let token = Cancel::new(&scope, None);
    let (tx, rx) = mpsc::channel();
    let waiter = thread::spawn(move || {
        let deadline = clock.now_us() + 20_000;
        let result = token.wait_until(deadline);
        tx.send((result, clock.now_us() >= deadline)).unwrap();
    });
    assert_eq!(receive(&rx), (WaitResult::Deadline, true));
    waiter.join().unwrap();
}
