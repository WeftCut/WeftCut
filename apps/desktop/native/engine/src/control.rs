//! Nonblocking graph ingress and cancellation.
use super::*;
use crate::wake::Bell;
use playback::{ObservationWriter, Observations, Request, Signals};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// A retired or unknown address.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Closed;

/// Submission returns ownership on failure.
pub enum SubmitError<T> {
    /// A previous graph command is still settling.
    Busy(T),
    /// The producer no longer accepts commands.
    Closed(T),
    /// Session serials exhausted.
    IdentityExhausted(T),
}

/// Result of a cooperative wait.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WaitResult {
    /// Any ancestor or the job was interrupted.
    Cancelled,
    /// The requested clock instant was reached.
    Deadline,
}

/// Interruption token scoped to an owner operation or an output copy.
#[derive(Clone)]
pub struct Cancel {
    scope: Arc<CancelHandle>,
    pub(crate) request: Option<Request>,
    job: Option<(Arc<AtomicU64>, JobId)>,
}
/// Cancellation authority for a standalone token and all its clones.
pub struct CancelHandle {
    clock: Clock,
    bell: Arc<Bell>,
    cancelled: AtomicBool,
    #[cfg(test)]
    polls: std::sync::OnceLock<AtomicU64>,
}

impl CancelHandle {
    fn new(clock: Clock, bell: Arc<Bell>) -> Self {
        Self {
            clock,
            bell,
            cancelled: AtomicBool::new(false),
            #[cfg(test)]
            polls: Default::default(),
        }
    }
    #[cfg(test)]
    pub(crate) fn cancel_at_poll(&self, k: u64) {
        self.polls.set(AtomicU64::new(k)).unwrap();
    }

    #[cfg(test)]
    pub(crate) fn was_cancelled_by_poll(&self) -> bool {
        self.polls
            .get()
            .is_some_and(|p| p.load(Ordering::Relaxed) == 0)
    }

    /// Permanently cancel the token and wake cooperative waits.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.bell.signal();
    }
}

impl Cancel {
    /// Create an independent token and handle for source tests and adapters.
    /// The token belongs to no session. Dropping the handle leaves it live.
    pub fn standalone() -> Result<(Self, Arc<CancelHandle>), ConfigError> {
        let handle = Arc::new(CancelHandle::new(Clock::new(), Arc::new(Bell::new()?)));
        Ok((
            Self {
                scope: handle.clone(),
                request: None,
                job: None,
            },
            handle,
        ))
    }

    pub(crate) fn new(scope: &Arc<Scope>, request: Option<Request>) -> Self {
        Self {
            scope: scope.cancel.clone(),
            request,
            job: None,
        }
    }
    // A decoder owner reuses its generation cell only after draining the prior job.
    pub(crate) fn job(&self, address: &Arc<AtomicU64>, id: JobId) -> Self {
        address.store(id.get(), Ordering::Release);
        Self {
            job: Some((address.clone(), id)),
            ..self.clone()
        }
    }
    pub(crate) fn interrupt_job(&self) {
        if let Some((cell, id)) = &self.job {
            let _ = cell.compare_exchange(id.get(), 0, Ordering::AcqRel, Ordering::Acquire);
            self.scope.bell.signal();
        }
    }
    pub(crate) fn belongs_to(&self, scope: &Arc<Scope>) -> bool {
        Arc::ptr_eq(&self.scope, &scope.cancel) && self.request.is_some()
    }
    /// Check between bounded operations, including before returning a result.
    pub fn is_cancelled(&self) -> bool {
        #[cfg(test)]
        if let Some(polls) = self.scope.polls.get() {
            if polls.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_sub(1))
                == Ok(1)
            {
                self.scope.cancelled.store(true, Ordering::Release);
            }
        }
        self.scope.cancelled.load(Ordering::Acquire)
            || self.request.as_ref().is_some_and(Request::interrupted)
            || self
                .job
                .as_ref()
                .is_some_and(|(a, id)| a.load(Ordering::Acquire) != id.get())
    }
    /// Sleep until cancellation or this engine clock instant. Precision is that of
    /// the OS condition variable. Use the producer's deadline wait for frame pacing.
    pub fn wait_until(&self, deadline_us: MonoUs) -> WaitResult {
        self.scope.bell.wait_cancel(self, deadline_us)
    }
    /// Producer time domain for cooperative deadlines.
    pub fn clock(&self) -> &Clock {
        &self.scope.clock
    }
}

pub(crate) struct Scope {
    pub id: SessionId,
    pub signals: Signals,
    cancel: Arc<CancelHandle>,
    cause: Mutex<Option<(EndReason, MonoUs)>>,
}
impl Scope {
    pub fn stopped(&self) -> bool {
        self.cancel.cancelled.load(Ordering::Acquire)
    }
    pub fn close(&self, reason: EndReason) -> (EndReason, MonoUs) {
        let mut cause = lock(&self.cause);
        if cause.is_none() {
            *cause = Some((reason.clone(), self.cancel.clock.now_us()));
            self.cancel.cancelled.store(true, Ordering::Release);
            self.signals.retire();
            // A failed publication can already have consumed playback's final wake.
            self.cancel.bell.signal();
        }
        cause
            .clone()
            .unwrap_or((reason, self.cancel.clock.now_us()))
    }
}

pub(crate) struct Command {
    pub scope: Arc<Scope>,
    pub stage: Stage,
    pub input: Observations,
}
#[derive(Default)]
pub(crate) struct Gate {
    pub pending: Option<Command>,
    pub candidate: Option<Arc<Scope>>,
    pub active: Option<Arc<Scope>>,
    pub stop: Option<EndReason>,
}
impl Gate {
    fn find(&self, id: SessionId) -> Option<&Scope> {
        self.active
            .iter()
            .chain(&self.candidate)
            .find(|s| s.id == id)
            .map(Arc::as_ref)
    }
    fn stop(&mut self, reason: EndReason) {
        if self.stop.is_none() {
            self.stop = Some(reason.clone());
            for s in self.active.iter().chain(&self.candidate) {
                s.close(reason.clone());
            }
        }
    }
}
pub(crate) struct Ingress {
    pub clock: Clock,
    pub bell: Arc<Bell>,
    pub gate: Mutex<Gate>,
}
impl Ingress {
    pub fn stop(&self, reason: EndReason) {
        lock(&self.gate).stop(reason);
        self.bell.signal();
    }
}

struct External(Arc<Ingress>);
impl Drop for External {
    fn drop(&mut self) {
        self.0.stop(EndReason::HostGone)
    }
}

/// Cloneable external control endpoint. Last external drop interrupts the producer.
#[derive(Clone)]
pub struct Control(Arc<External>);
/// Scoped commands cannot affect a replacement scene.
#[derive(Clone)]
pub struct SessionControl {
    control: Control,
    id: SessionId,
}
/// Accepted attempt. Observations can start before readiness.
pub struct StageHandle {
    /// Stable command identity.
    pub id: SessionId,
    /// Single writer for the transport.
    pub observations: ObservationWriter,
    /// Retirement and fault endpoint.
    pub control: SessionControl,
}

/// Allocate a single-use loop and shared clock without starting any thread.
pub fn create(
    factory: Arc<dyn FrameSourceFactory>,
) -> Result<(Producer, Control, Clock), ConfigError> {
    build(factory, Clock::new())
}
pub(crate) fn build(
    factory: Arc<dyn FrameSourceFactory>,
    clock: Clock,
) -> Result<(Producer, Control, Clock), ConfigError> {
    let ingress = Arc::new(Ingress {
        clock: clock.clone(),
        bell: Arc::new(Bell::new()?),
        gate: Mutex::default(),
    });
    Ok((
        Producer {
            ingress: ingress.clone(),
            factory,
        },
        Control(Arc::new(External(ingress))),
        clock,
    ))
}

impl Control {
    /// Accept one pending graph command. Keep the newest intent on Busy.
    #[allow(clippy::result_large_err)]
    pub fn stage(&self, stage: Stage) -> Result<StageHandle, SubmitError<Stage>> {
        static SESSIONS: AtomicU64 = AtomicU64::new(0);
        let ingress = &self.0 .0;
        let mut gate = lock(&ingress.gate);
        if gate.stop.is_some() {
            return Err(SubmitError::Closed(stage));
        }
        if gate.candidate.is_some() {
            return Err(SubmitError::Busy(stage));
        }
        let Some(id) = SESSIONS
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
            .ok()
            .and_then(|n| n.checked_add(1))
            .and_then(|n| SessionId::new(n).ok())
        else {
            gate.stop(EndReason::IdentityExhausted);
            ingress.bell.signal();
            return Err(SubmitError::IdentityExhausted(stage));
        };
        let (observations, mut input) = playback::observations(
            stage.snapshot.grid(),
            stage.policy.timing,
            ingress.clock.clone(),
        );
        input.register_waker(ingress.bell.clone().into());
        let scope = Arc::new(Scope {
            id,
            signals: input.signals(),
            cancel: Arc::new(CancelHandle::new(
                ingress.clock.clone(),
                ingress.bell.clone(),
            )),
            cause: Mutex::default(),
        });
        gate.candidate = Some(scope.clone());
        gate.pending = Some(Command {
            scope,
            stage,
            input,
        });
        drop(gate);
        ingress.bell.signal();
        Ok(StageHandle {
            id,
            observations,
            control: SessionControl {
                control: self.clone(),
                id,
            },
        })
    }
    /// Interrupt the addressed attempt, including preflight and opening.
    pub fn park(&self, session: SessionId) -> Result<ParkId, Closed> {
        let gate = lock(&self.0 .0.gate);
        let scope = gate.find(session).ok_or(Closed)?;
        if scope.close(EndReason::Parked).0 == EndReason::Parked {
            Ok(ParkId(session.0))
        } else {
            Err(Closed)
        }
    }
    /// Stop accepting work and interrupt every scope.
    pub fn shutdown(&self) {
        self.0 .0.stop(EndReason::Shutdown)
    }
    /// Record the first irreversible host failure.
    pub fn fault(&self, error: HostFault) {
        self.0 .0.stop(EndReason::Host(error))
    }
}
impl SessionControl {
    /// Request retirement of this session.
    pub fn park(&self) -> Result<ParkId, Closed> {
        self.control.park(self.id)
    }
    /// Fail this session if still live.
    pub fn fault(&self, error: HostFault) {
        if let Some(scope) = lock(&self.control.0 .0.gate).find(self.id) {
            scope.close(EndReason::Host(error));
        }
    }
}

#[cfg(test)]
#[test]
fn standalone_cancel_wakes_a_parked_waiter() {
    use std::{sync::mpsc, thread, time::Duration};
    let (token, handle) = Cancel::standalone().unwrap();
    let (waiting, parked) = mpsc::channel();
    handle.bell.waiting.set(waiting).unwrap();
    let (send, done) = mpsc::channel();
    let waiter = thread::spawn(move || send.send(token.wait_until(u64::MAX)).unwrap());
    let limit = Duration::from_secs(10);
    assert_eq!(parked.recv_timeout(limit).unwrap(), u64::MAX);
    handle.cancel();
    assert!(
        handle.bell.pending(),
        "cancellation did not signal the waiter"
    );
    assert_eq!(done.recv_timeout(limit).unwrap(), WaitResult::Cancelled);
    waiter.join().unwrap();
}
