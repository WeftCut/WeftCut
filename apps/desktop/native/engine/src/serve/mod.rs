//! One producer thread owns the GPU. Pipe input interrupts a decode on
//! discontinuities and wakes the producer for clock corrections and leases.

mod admission;
#[cfg(windows)]
mod timer;

use admission::Admission;
#[cfg(windows)]
use std::os::windows::io::OwnedHandle;
use std::{
    collections::{HashMap, VecDeque},
    error::Error,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc::{self, Receiver, SyncSender},
        Arc, Mutex,
    },
    time::Instant,
};
use weftcut_playback::{Observation, Session, Stats, Step, Update};
use weftcut_video::{description::SceneDescription, Snapshot};

use crate::video::{Backend, Budget, OutputFormat, Picture, Renderer, WarmDevice};

/// The error type shared by the loop and its host callbacks.
pub type Result<T> = std::result::Result<T, Box<dyn Error>>;

/// Timing choices owned by the host that runs the serve loop.
#[derive(Clone, Copy, Debug)]
pub struct Policy {
    /// How long production may continue after an observation without a newer
    /// one; depends on how often the host observes its clock.
    pub observation_expiry_us: i64,
    /// How early the loop prepares for a cut; depends on the host's decoder
    /// open time.
    pub cut_lookahead_us: i64,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            observation_expiry_us: 500_000,
            cut_lookahead_us: 250_000,
        }
    }
}

/// What a scene needs before its renderer opens or is replaced.
#[derive(Clone, Debug)]
pub struct Plan {
    pub size: (u32, u32),
    pub scene_bytes: u64,
    /// Coded size of each decoder slot.
    pub inputs: Vec<(u32, u32)>,
    /// Slots whose decoders the renderer keeps across this plan.
    pub retained: Vec<usize>,
}

/// The owner of decoder and memory credits. Called on the thread that runs the
/// loop; the two requests may block it.
pub trait Governor {
    /// The loop takes the next event as the answer and expects [`Event::Grant`].
    fn plan(&mut self, plan: &Plan) -> Result<()>;
    /// Decoders for slots the picture being drawn needs.
    fn capacity(&mut self, slots: &[usize]) -> Result<bool>;
    /// One more decoder of `slot`'s size, to decode ahead of a cut.
    fn spare(&mut self, slot: usize) -> Result<bool>;
    /// The decoders of these slots have stopped.
    fn retired(&mut self, slots: &[usize]) -> Result<()>;
    /// The spare has stopped, or could not be opened after it was granted.
    fn spare_retired(&mut self) -> Result<()>;
}

/// Where pictures go. Called on the thread that runs the loop.
pub trait Sink {
    /// A renderer was opened or took a new scene; a target bound to it may need rebinding.
    fn opened(&mut self, renderer: &Renderer<'_>) -> Result<()>;
    /// Outputs held readable by the consumer after the renderer opens.
    fn outputs(&self) -> usize {
        1
    }
    /// The picture stays readable until its ticket comes back as [`Event::Release`].
    fn picture(
        &mut self,
        picture: &Picture<'_>,
        epoch: u64,
        ticket: u64,
        output: usize,
    ) -> Result<()>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SessionEvent {
    /// Why the host or engine refused the stage.
    Unsupported(String),
    Ready,
    Parked,
    Stats(Stats),
}

/// Answers to stage and park, in order with the pictures.
pub trait SessionReports {
    fn report(&mut self, event: SessionEvent) -> Result<()>;
}

pub enum Event {
    /// `sample.observed_us` is a reading of this loop's [`Clock`] taken when
    /// the host sampled its own clock, not when the event is sent.
    Observation {
        sample: Observation,
        lead: i64,
    },
    Release(u64),
    Park,
    /// A scene to stage, or the host's refusal reason.
    Stage(std::result::Result<Stage, String>),
    Grant {
        workers: usize,
    },
    /// Input the host could not translate. Ends a serving session with this
    /// text and is ignored while parked.
    Fault(String),
}

pub struct Stage {
    pub description: SceneDescription,
    pub workers: usize,
}

struct Message {
    event: Event,
    generation: u64,
}

struct SenderState {
    epoch: Option<u64>,
    tx: Option<SyncSender<Message>>,
}

struct SharedSender {
    state: Mutex<SenderState>,
    latest: Arc<AtomicU64>,
    #[cfg(windows)]
    signal: Arc<OwnedHandle>,
}

impl Drop for SharedSender {
    fn drop(&mut self) {
        self.latest.fetch_add(1, Ordering::Release);
        drop(self.state.get_mut().unwrap().tx.take());
        #[cfg(windows)]
        timer::notify(&self.signal);
    }
}

/// The host's end of the event queue.
#[derive(Clone)]
pub struct EventSender(Arc<SharedSender>);

impl EventSender {
    /// A stage, a park, a fault and an observation with a new epoch interrupt
    /// the decode in flight.
    pub fn send(&self, event: Event) -> Result<()> {
        let mut state = self.0.state.lock().unwrap();
        let interrupts = match &event {
            Event::Observation { sample, .. } => {
                let changed = state.epoch != Some(sample.epoch);
                state.epoch = Some(sample.epoch);
                changed
            }
            Event::Release(_) | Event::Grant { .. } => false,
            Event::Park | Event::Fault(_) | Event::Stage(_) => {
                state.epoch = None;
                true
            }
        };
        let generation = if interrupts {
            self.0.latest.fetch_add(1, Ordering::AcqRel) + 1
        } else {
            self.0.latest.load(Ordering::Acquire)
        };
        let tx = state.tx.as_ref().ok_or("event loop ended")?;
        tx.send(Message { event, generation })
            .map_err(|_| -> Box<dyn Error> { "event loop ended".into() })?;
        #[cfg(windows)]
        timer::notify(&self.0.signal);
        Ok(())
    }
}

/// The loop's time, in microseconds.
#[derive(Clone, Copy)]
pub struct Clock {
    origin: Instant,
}

impl Clock {
    pub fn now(&self) -> i64 {
        self.origin.elapsed().as_micros() as i64
    }
}

pub struct Loop {
    commands: Receiver<Message>,
    latest: Arc<AtomicU64>,
    clock: Clock,
    policy: Policy,
    #[cfg(windows)]
    timer: timer::Timer,
}

struct Callbacks<'a, G, S, R> {
    backend: Backend,
    governor: &'a mut G,
    sink: &'a mut S,
    reports: &'a mut R,
}

/// Starts no thread: the host runs the loop on a thread it chooses.
pub fn new(policy: Policy) -> Result<(EventSender, Clock, Loop)> {
    let (tx, commands) = mpsc::sync_channel(128);
    let clock = Clock {
        origin: Instant::now(),
    };
    #[cfg(windows)]
    let timer = timer::Timer::new()?;
    let latest = Arc::new(AtomicU64::new(0));
    let sender = EventSender(Arc::new(SharedSender {
        state: Mutex::new(SenderState {
            epoch: None,
            tx: Some(tx),
        }),
        latest: latest.clone(),
        #[cfg(windows)]
        signal: timer.signal.clone(),
    }));
    let loop_value = Loop {
        commands,
        latest,
        clock,
        policy,
        #[cfg(windows)]
        timer,
    };
    Ok((sender, clock, loop_value))
}

fn plan(snapshot: &Snapshot, retained: Vec<usize>) -> Plan {
    Plan {
        size: snapshot.size(),
        scene_bytes: snapshot.demand().scene_bytes,
        inputs: snapshot.demand().decoder_sizes.clone(),
        retained,
    }
}

impl Loop {
    /// Returns when every [`EventSender`] is gone, or with the first error.
    pub fn run(
        &mut self,
        backend: Backend,
        governor: &mut impl Governor,
        sink: &mut impl Sink,
        reports: &mut impl SessionReports,
    ) -> Result<()> {
        let mut callbacks = Callbacks {
            backend,
            governor,
            sink,
            reports,
        };
        let mut cache = None;
        while let Ok(msg) = self.commands.recv() {
            match msg.event {
                Event::Stage(stage) => {
                    let stage = match stage {
                        Ok(stage) => stage,
                        Err(reason) => {
                            callbacks
                                .reports
                                .report(SessionEvent::Unsupported(reason))?;
                            continue;
                        }
                    };
                    let snapshot = match Snapshot::new(&stage.description) {
                        Ok(snapshot) => Arc::new(snapshot),
                        Err(error) => {
                            callbacks
                                .reports
                                .report(SessionEvent::Unsupported(error.to_string()))?;
                            continue;
                        }
                    };
                    if let Some(reason) = callbacks.backend.refusal(&snapshot) {
                        callbacks
                            .reports
                            .report(SessionEvent::Unsupported(reason))?;
                        continue;
                    }
                    let slots = snapshot
                        .first_clip()
                        .map(|i| snapshot.clips()[i].slot)
                        .into_iter()
                        .collect::<Vec<_>>();
                    callbacks.governor.plan(&plan(&snapshot, slots.clone()))?;
                    let workers = self.grant()?;
                    let mut limits = Budget::quote(&snapshot, &callbacks.backend, workers)?;
                    let renderer = Renderer::open(
                        snapshot.clone(),
                        &mut limits,
                        cache.take(),
                        callbacks.backend.clone(),
                        OutputFormat::Rgba8,
                    )?;
                    callbacks.sink.opened(&renderer)?;
                    callbacks.reports.report(SessionEvent::Ready)?;
                    cache = self.serve(&mut callbacks, renderer, snapshot, slots)?;
                    if cache.is_none() {
                        break;
                    }
                    callbacks.reports.report(SessionEvent::Parked)?;
                }
                Event::Park => callbacks.reports.report(SessionEvent::Parked)?,
                _ => {}
            }
        }
        Ok(())
    }

    fn grant(&mut self) -> Result<usize> {
        match self.commands.recv()?.event {
            Event::Grant { workers } => Ok(workers),
            _ => Err("missing host grant".into()),
        }
    }

    fn serve<G: Governor, S: Sink, R: SessionReports>(
        &mut self,
        callbacks: &mut Callbacks<'_, G, S, R>,
        mut gpu: Renderer<'_>,
        mut snapshot: Arc<Snapshot>,
        slots: Vec<usize>,
    ) -> Result<Option<WarmDevice>> {
        let mut session = Session::new(snapshot.clone(), snapshot.grid());
        session.set_lease_count(callbacks.sink.outputs());
        let mut admission = Admission::default();
        admission.reset(&slots);
        let mut generation = 0;
        let mut reading = HashMap::new();
        // Oldest freed first: an output rests while the others are used, so
        // the copy into it does not queue behind the reader's GPU work.
        let mut free_outputs = (0..callbacks.sink.outputs()).collect::<VecDeque<_>>();
        let mut ready = None;
        let mut ticket = 0_u64;
        let mut epoch = 0;
        let mut playing = false;
        let mut anchored = false;
        let mut expires = 0;
        let mut reported_stats = session.stats();
        loop {
            let message = if !anchored || (playing && self.clock.now() > expires) {
                self.commands.recv().ok()
            } else {
                match self.commands.try_recv() {
                    Ok(msg) => Some(msg),
                    Err(mpsc::TryRecvError::Disconnected) => {
                        report_stats(&session, &mut reported_stats, callbacks.reports)?;
                        return Ok(None);
                    }
                    Err(mpsc::TryRecvError::Empty) => {
                        let now = self.clock.now();
                        if let Some(frame) = session.take(now) {
                            let (completed, picture) = ready.ok_or("missing completed picture")?;
                            if completed != frame {
                                return Err("picture superseded before delivery".into());
                            }
                            ticket += 1;
                            let output = free_outputs.pop_front().ok_or("no free viewer output")?;
                            callbacks.sink.picture(&picture, epoch, ticket, output)?;
                            reading.insert(ticket, (frame, output));
                            if playing {
                                admission.prepare(
                                    callbacks.governor,
                                    &gpu,
                                    &snapshot,
                                    frame.position_us(),
                                    self.policy.cut_lookahead_us,
                                )?
                            }
                            ready = None;
                            continue;
                        }
                        match session.poll(now) {
                            Step::Render { frame, request } => {
                                drop(ready);
                                admission.foreground(
                                    callbacks.governor,
                                    &mut gpu,
                                    &request,
                                    self.policy.cut_lookahead_us,
                                )?;
                                let latest = self.latest.clone();
                                ready = match gpu.render(&request, move || {
                                    latest.load(Ordering::Acquire) != generation
                                })? {
                                    Some(picture) if session.finish(frame, self.clock.now()) => {
                                        Some((frame, picture))
                                    }
                                    Some(_) => None,
                                    None => {
                                        session.abandon(frame);
                                        anchored = false;
                                        None
                                    }
                                };
                                continue;
                            }
                            Step::WakeAt(deadline) => {
                                let delay = deadline - self.clock.now();
                                if delay <= 0 {
                                    continue;
                                }
                                #[cfg(windows)]
                                {
                                    self.timer.wait(delay)?;
                                    continue;
                                }
                                #[cfg(not(windows))]
                                match self
                                    .commands
                                    .recv_timeout(std::time::Duration::from_micros(delay as u64))
                                {
                                    Ok(command) => Some(command),
                                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                                        report_stats(
                                            &session,
                                            &mut reported_stats,
                                            callbacks.reports,
                                        )?;
                                        return Ok(None);
                                    }
                                }
                            }
                            Step::Idle => self.commands.recv().ok(),
                        }
                    }
                }
            };
            let Some(Message {
                event,
                generation: version,
            }) = message
            else {
                report_stats(&session, &mut reported_stats, callbacks.reports)?;
                return Ok(None);
            };
            match event {
                Event::Park => {
                    admission.discontinuity(callbacks.governor)?;
                    report_stats(&session, &mut reported_stats, callbacks.reports)?;
                    return Ok(Some(gpu.park()));
                }
                Event::Stage(stage) => {
                    anchored = false;
                    ready = None;
                    admission.discontinuity(callbacks.governor)?;
                    let stage = match stage {
                        Ok(stage) => stage,
                        Err(reason) => {
                            callbacks
                                .reports
                                .report(SessionEvent::Unsupported(reason))?;
                            continue;
                        }
                    };
                    let mut next = match Snapshot::new(&stage.description) {
                        Ok(snapshot) => snapshot,
                        Err(error) => {
                            callbacks
                                .reports
                                .report(SessionEvent::Unsupported(error.to_string()))?;
                            continue;
                        }
                    };
                    if let Some(reason) = callbacks.backend.refusal(&next) {
                        callbacks
                            .reports
                            .report(SessionEvent::Unsupported(reason))?;
                        continue;
                    }
                    let retained = gpu.plan_revision(&mut next, stage.workers)?;
                    callbacks.governor.plan(&plan(&next, retained.clone()))?;
                    let granted_workers = self.grant()?;
                    let next = Arc::new(next);
                    gpu.replace(
                        next.clone(),
                        Budget::quote(&next, &callbacks.backend, granted_workers)?,
                    )?;
                    session.replace_snapshot(next.clone(), next.grid());
                    callbacks.sink.opened(&gpu)?;
                    session.set_lease_count(callbacks.sink.outputs());
                    free_outputs = (0..callbacks.sink.outputs())
                        .filter(|output| !reading.values().any(|(_, used)| used == output))
                        .collect();
                    snapshot = next;
                    admission.reset(&retained);
                    callbacks.reports.report(SessionEvent::Ready)?;
                }
                Event::Observation {
                    sample,
                    lead: incoming_lead,
                } => {
                    match session.observe(sample, self.clock.now()) {
                        Update::Rejected => continue,
                        Update::Discontinuity => {
                            ready = None;
                            admission.discontinuity(callbacks.governor)?;
                        }
                        Update::Correction { .. } => {}
                    }
                    generation = version;
                    epoch = sample.epoch;
                    playing = sample.playing;
                    let lead = if playing { incoming_lead.max(0) } else { 0 };
                    session.set_lead_us(lead);
                    // A stalled or suspended display cannot let the prediction
                    // run arbitrarily far ahead of the last audio observation.
                    expires = sample.observed_us + self.policy.observation_expiry_us;
                    anchored = true;
                    session.attach(sample.observed_us);
                    report_stats(&session, &mut reported_stats, callbacks.reports)?;
                }
                Event::Release(id) => {
                    if let Some((frame, output)) = reading.remove(&id) {
                        session.release(frame);
                        free_outputs.push_back(output);
                    }
                }
                Event::Fault(error) => {
                    let _ = report_stats(&session, &mut reported_stats, callbacks.reports);
                    return Err(error.into());
                }
                Event::Grant { .. } => return Err("invalid viewer command".into()),
            }
        }
    }
}

fn report_stats(
    session: &Session<Snapshot>,
    reported: &mut weftcut_playback::Stats,
    reports: &mut impl SessionReports,
) -> Result<()> {
    let stats = session.stats();
    if stats != *reported {
        reports.report(SessionEvent::Stats(stats))?;
        *reported = stats;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[derive(Default)]
    struct Reports(Vec<SessionEvent>);

    impl SessionReports for Reports {
        fn report(&mut self, event: SessionEvent) -> Result<()> {
            self.0.push(event);
            Ok(())
        }
    }

    #[test]
    fn late_completion_is_reported_on_observation_and_unchanged_counters_are_silent() {
        let project =
            serde_json::from_str(include_str!("../../../video/tests/snapshot.json")).unwrap();
        let snapshot = Arc::new(crate::test_snapshot(&project, |_| Ok("unused.mp4".into())));
        let mut session = Session::new(snapshot.clone(), snapshot.grid());
        session.observe(
            Observation {
                epoch: 1,
                observed_us: 0,
                audible_us: 0,
                playing: true,
            },
            0,
        );
        session.attach(0);
        let Step::Render { frame, .. } = session.poll(0) else {
            panic!("first observation should dispatch a picture")
        };
        assert!(!session.finish(frame, 40_000));

        let mut reports = Reports::default();
        let mut reported = Stats::default();
        session.observe(
            Observation {
                epoch: 1,
                observed_us: 40_000,
                audible_us: 40_000,
                playing: true,
            },
            40_000,
        );
        report_stats(&session, &mut reported, &mut reports).unwrap();
        assert!(matches!(
            reports.0.as_slice(),
            [SessionEvent::Stats(stats)] if stats.late > 0
        ));

        report_stats(&session, &mut reported, &mut reports).unwrap();
        assert_eq!(reports.0.len(), 1);

        let _ = session.poll(200_000);
        report_stats(&session, &mut reported, &mut reports).unwrap();
        assert!(matches!(
            reports.0.last(),
            Some(SessionEvent::Stats(stats)) if stats.skipped > 0
        ));
    }
}
