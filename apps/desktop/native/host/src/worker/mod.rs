//! Desktop playback worker. See [crate::wire::Kind] for field definitions and
//! [crate::wire::Conversation] for ordering and ownership across the pipe.
//!
//! ## Wire outcome → worker action
//!
//! | Outcome | Thread | Action |
//! |---|---|---|
//! | Deliver Hello | Reader | Queue the negotiated HelloAck before reading again. |
//! | Deliver Stage | Reader → adapter | Reserve the command and hand off the packet. Describe, compile and submit once. Reject before submission with session-zero Invalid or Refused. |
//! | Deliver Grant | Reader | Check the binding and owner, duplicate shared handles and answer the exact plan Reply. An invalid binding admits no outputs. |
//! | Deliver DenyPlan | Reader | Deny the addressed plan Reply. |
//! | Deliver PictureAnswer | Reader | Queue PictureReceived and resolve all waiting replies. |
//! | Deliver CapacityAnswer | Reader | Answer the addressed batch in slot order or deny it. A withdrawn Reply owes no further record. |
//! | Deliver Observe | Reader | Stamp with the engine clock. Keep sender stamps only for accepted observations. |
//! | Deliver Release | Reader | Return the exact live publication capability, if still held. |
//! | Deliver Park | Reader | Park by scope or stage command. Remember a park during adaptation for submission. |
//! | Deliver Fault | Reader | Fail the addressed session or the whole loop, preserving the origin. |
//! | Deliver Shutdown | Reader | Interrupt the loop. After retirement the caller answers Bye, including any fatal loop cause. |
//! | Deliver ProtocolError | Reader | Interrupt and exit without echo. |
//! | Stale (any kind) | Reader | Receipt any crossing PictureAnswer without resolving a reply. Transport owns park receipts and main reclaims withdrawn grants. |
//! | Protocol fault | Detecting thread | Interrupt and attempt one ProtocolError if negotiated. |
//! | Boundary EOF | Reader | Before Shutdown interrupt and retire without waiting for output. After Shutdown continue retirement and flush Bye. |
//! | Truncation, I/O failure or lifecycle overflow | Detecting thread | Stop the conversation and interrupt the loop. |
//!
//! ## Engine callback → worker record
//!
//! All callbacks run on the caller's producer thread. Only the transport
//! output thread writes to the stream.
//!
//! | Callback | Record or ownership action |
//! |---|---|
//! | Governor::plan | Register the move-only Reply and queue Planned for the candidate. |
//! | Governor::picture | Share cached pixels, join a pending request or issue PictureRequest. |
//! | Governor::capacity | Register the independent foreground or spare Reply and queue Capacity for the serving scene. |
//! | Governor::withdrawn | Move shared demand with PictureOwner. Send Withdrawn when the last waiter leaves an open question. |
//! | Governor::retired | Send Retired under the final holder, including a successor stopped before Ready. |
//! | Sink::bind | Validate and import shared textures in output order, closing duplicates and rolling back partial imports on failure. Otherwise accept the byte or inspection count. No record. |
//! | Sink::copy | Secure straight RGBA8 bytes, fence a shared output, or record inspection timing. No record. |
//! | Sink::publish | Queue Picture and retain Release, or queue Inspection and release synchronously. On picture pressure return the unpublished lease and fail delivery. |
//! | Sink::unbind | Drop imports and pending copy and close the generation. No Parked. |
//! | Reports::ready | Send Ready after any prior Ended. |
//! | Reports::source_failed | Send SourceFailed for a D3D11VA failure with other credits still live. |
//! | Reports::progress | Send Progress at the launch cadence. Skip a full snapshot queue. |
//! | Reports::refused | Send Invalid for an invalid stage or grant, otherwise Refused. |
//! | Reports::ended | Return any fixed reservation with Retired, then send Ended with the frozen first cause and secondary diagnoses. |
//! | Reports::parked | No record. Transport appends Parked to retirement or handles a crossing Park. |

mod adapter;
mod callbacks;
mod convert;
mod ingress;
mod pictures;
mod sink;
#[cfg(test)]
mod tests;
#[cfg(test)]
use tests::{Point, Probe};

use crate::{
    transport::{self, Allowance, Class, Finish, SendError, Terminal},
    wire::{self as w, U},
};
use std::{
    collections::BTreeMap,
    io::{self, Read, Write},
    sync::{Arc, Condvar, Mutex, MutexGuard},
    thread,
    time::{Duration, Instant},
};
use weftcut_engine as e;

/// One process, one clock domain and one fixed route.
#[derive(Clone, Debug)]
pub struct Launch {
    /// Identity supplied by the application.
    pub worker: U,
    /// A viewer consumes bytes asynchronously. Inspection consumes metadata synchronously.
    pub mode: w::Mode,
    /// The only route allowed for this launch.
    pub delivery: w::Delivery,
    /// Pinned consumer process for shared delivery. Use the launch parent
    /// in the worker binary or the current process for an embedded consumer.
    #[cfg(windows)]
    pub owner: Option<weftcut_d3d::HandleOwner>,
    /// Return channel introduced to the launch parent before HelloAck.
    #[cfg(target_os = "macos")]
    pub parent: Option<Arc<weftcut_iosurface::Parent>>,
    /// Bootstrap ceilings and the worker's negotiation offer.
    pub limits: w::Limits,
    /// Maximum packed bytes retained for future stages.
    pub store_bytes: u64,
    /// Include in-flight records, overlapping grants and automatic receipts.
    pub allowance: Allowance,
    /// Minimum interval between progress snapshots per session. Zero forwards every callback.
    pub progress_us: u64,
    /// Total time allowed for retirement and final delivery.
    pub retirement: Duration,
    /// Last resort if the producer itself cannot return by the deadline.
    /// Terminate the isolated process here. This runs on the adapter thread.
    pub on_stuck: fn() -> !,
}

impl Launch {
    /// The application's conversation must use this same worker offer.
    pub fn offer(&self) -> w::Hello {
        w::Hello {
            major: w::Version::CURRENT.major,
            minor: w::Version::CURRENT.minor,
            mode: self.mode.clone(),
            deliveries: match self.delivery {
                w::Delivery::Bytes => vec![w::Delivery::Bytes],
                #[cfg(windows)]
                w::Delivery::SharedD3d11 if self.owner.is_some() => {
                    vec![w::Delivery::SharedD3d11]
                }
                #[cfg(target_os = "macos")]
                w::Delivery::SharedIosurface
                    if self.parent.is_some() && self.mode == w::Mode::Viewer =>
                {
                    vec![self.delivery]
                }
                _ => vec![],
            },
            features: vec![],
            limits: self.limits,
        }
    }
}

/// Process disposition after the producer returns.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ending {
    /// Cooperative retirement and flushed Bye, including a reported fatal engine exit.
    Bye,
    /// Boundary EOF before the reader delivered Shutdown.
    ApplicationLost,
    /// Local or peer wire diagnosis.
    Protocol(w::Violation),
    /// Incomplete record, stream failure or lifecycle overflow.
    Transport,
    /// Retirement or output failed to complete in the allotted time.
    Deadline,
}

struct Attempt {
    command: U,
    scope: w::Scope,
    handle: e::StageHandle,
    dictionary: Option<convert::Dictionary>,
    sources: pictures::Sources,
    grant: Option<GrantInfo>,
    latest: Option<w::Sample>,
    published: Option<w::Publication>,
    origin: Option<w::Origin>,
    stopping: bool,
}

struct GrantInfo {
    invalid: Option<String>,
    fixed: U,
    plan: U,
    count: u16,
    threads: u32,
}

enum Question {
    Plan(w::BindingQuote, e::Reply<e::Grant<convert::Binding>>),
    Capacity(e::Reply<e::CapacityDecision>),
}

#[derive(Default)]
struct Book {
    agreement: Option<w::HelloAck>,
    packet: Option<Box<w::Stage>>,
    adapting: Option<(U, bool)>,
    candidate: Option<Attempt>,
    active: Option<Attempt>,
    questions: BTreeMap<U, Question>,
    leases: BTreeMap<U, e::Release>,
    shutdown: Option<w::Shutdown>,
    ending: Option<Ending>,
    deadline: Option<Instant>,
    retired: bool,
    output_done: bool,
}

impl Book {
    fn attempts(&mut self) -> impl Iterator<Item = &mut Attempt> {
        self.active.iter_mut().chain(&mut self.candidate)
    }
    fn usable(&self) -> bool {
        self.active.as_ref().is_some_and(|a| !a.stopping)
    }
}

struct Desk {
    config: Launch,
    control: e::Control,
    clock: e::Clock,
    sender: transport::Sender,
    #[cfg(test)]
    probe: Probe,
    book: Mutex<Book>,
    pictures: Arc<Mutex<pictures::Store>>,
    changed: Condvar,
}

fn recover<T>(result: std::sync::LockResult<T>) -> T {
    match result {
        Ok(value) => value,
        Err(poisoned) => poisoned.into_inner(),
    }
}

impl Desk {
    fn lock(&self) -> MutexGuard<'_, Book> {
        recover(self.book.lock())
    }

    fn watch(&self) {
        let mut b = self.lock();
        while !b.retired {
            let Some(deadline) = b.deadline else { return };
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                drop(b);
                (self.config.on_stuck)()
            }
            b = recover(self.changed.wait_timeout(b, remaining)).0;
        }
    }

    fn deadline(&self, b: &mut Book) {
        b.deadline.get_or_insert_with(|| {
            let now = Instant::now();
            match now.checked_add(self.config.retirement) {
                Some(t) => t,
                None => now,
            }
        });
        self.changed.notify_all();
    }

    fn stop(&self, ending: Ending) {
        let mut b = self.lock();
        if b.ending.is_none() {
            b.ending = Some(ending);
            self.deadline(&mut b);
            self.control.shutdown();
        }
    }

    fn send(&self, m: impl Into<w::Message>) -> Result<(), e::HostError> {
        self.enqueue(m.into(), vec![])
    }

    fn enqueue(&self, m: w::Message, bytes: Vec<u8>) -> Result<(), e::HostError> {
        if self.lock().ending.is_some() {
            return Err(e::HostError("conversation ended".into()));
        }
        let error = match self.sender.send(m, bytes) {
            Ok(_) | Err(SendError::Full(Class::Progress)) => return Ok(()),
            Err(error) => error,
        };
        match error {
            SendError::Full(Class::Picture) => {}
            SendError::Protocol(v) => self.stop(Ending::Protocol(v)),
            _ => self.stop(Ending::Transport),
        }
        Err(e::HostError(format!("{error:?}")))
    }

    fn terminal(&self, t: Terminal) {
        self.stop(match t {
            Terminal::Eof if self.lock().shutdown.is_some() => return,
            Terminal::Eof => Ending::ApplicationLost,
            Terminal::Protocol(v) => Ending::Protocol(v),
            Terminal::Bye => return,
            _ => Ending::Transport,
        })
    }

    fn wait<'a>(&self, b: MutexGuard<'a, Book>) -> Option<MutexGuard<'a, Book>> {
        let Some(deadline) = b.deadline else {
            return Some(recover(self.changed.wait(b)));
        };
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        Some(recover(self.changed.wait_timeout(b, remaining)).0)
    }

    fn finish(&self, exit: e::LoopExit, writer: transport::Writer) -> Ending {
        let (shutdown, mut end) = {
            let mut b = self.lock();
            b.retired = true;
            self.changed.notify_all();
            while b.ending.is_none() && (b.shutdown.is_none() || b.adapting.is_some()) {
                let Some(next) = self.wait(b) else {
                    return Ending::Deadline;
                };
                b = next;
            }
            (b.shutdown.clone(), b.ending)
        };
        if let (None, Some(s)) = (end, shutdown) {
            match exit
                .fatal
                .as_ref()
                .map(|r| convert::reason(r, &pictures::Sources::new()))
                .transpose()
            {
                Ok(fatal) => {
                    let _ = self.send(w::Bye {
                        command: s.command,
                        reason: s.reason,
                        last_session: exit.last.map(|r| U(r.session.get())),
                        fatal,
                        reporting_failed: exit.reporting_failed,
                    });
                }
                Err(v) => self.stop(Ending::Protocol(v)),
            }
            end = self.lock().ending;
        }
        match end {
            Some(Ending::Protocol(kind)) => {
                let diagnosis = w::ProtocolError {
                    kind,
                    offending_serial: None,
                    scope: None,
                    message: format!("{kind:?}"),
                };
                if self.sender.send(diagnosis.into(), vec![]).is_err() {
                    return Ending::Protocol(kind);
                }
            }
            Some(other) => return other,
            None => {}
        }
        // Both final records must drain. A read failure during shutdown can
        // still interrupt the wait, while a protocol diagnosis stays first.
        drop(writer);
        let mut b = self.lock();
        while !b.output_done && b.ending == end {
            #[cfg(test)]
            (self.probe)(Point::OutputPending);
            let Some(next) = self.wait(b) else {
                return end.unwrap_or(Ending::Deadline);
            };
            b = next;
        }
        b.ending.unwrap_or(Ending::Bye)
    }
}

/// Run a single negotiated conversation on the calling producer thread.
/// Both streams move to dedicated I/O threads. Close the input when done
/// to free a blocked reader. Setup failures precede any protocol output.
pub fn run(
    input: impl Read + Send + 'static,
    output: impl Write + Send + 'static,
    config: Launch,
    factory: Arc<dyn e::FrameSourceFactory>,
) -> io::Result<Ending> {
    run_inner(
        input,
        output,
        config,
        factory,
        #[cfg(test)]
        Arc::new(|_| {}),
    )
}

fn run_inner(
    input: impl Read + Send + 'static,
    output: impl Write + Send + 'static,
    config: Launch,
    factory: Arc<dyn e::FrameSourceFactory>,
    #[cfg(test)] probe: Probe,
) -> io::Result<Ending> {
    if config.retirement.is_zero() || Instant::now().checked_add(config.retirement).is_none() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let (producer, control, clock) =
        e::create(factory).map_err(|e| io::Error::other(format!("{e:?}")))?;
    let conversation = w::Conversation::new(config.worker, config.limits, config.offer());
    let notify = Arc::new(std::sync::OnceLock::<std::sync::Weak<Desk>>::new());
    let owner = notify.clone();
    let (reader, writer) = transport::connect_notifying(
        output,
        w::Endpoint::Worker,
        conversation,
        config.allowance,
        move |result| {
            if let Some(desk) = owner.get().and_then(std::sync::Weak::upgrade) {
                if result != Finish::Drained {
                    desk.stop(Ending::Transport)
                }
                desk.lock().output_done = true;
                desk.changed.notify_all();
            }
        },
    )?;
    let desk = Arc::new(Desk {
        config,
        control,
        clock,
        sender: writer.sender(),
        #[cfg(test)]
        probe,
        book: Mutex::default(),
        pictures: Default::default(),
        changed: Condvar::new(),
    });
    let _ = notify.set(Arc::downgrade(&desk));
    let adapter = desk.clone();
    thread::Builder::new().spawn(move || {
        adapter.adapt();
        adapter.watch()
    })?;
    let inbox = desk.clone();
    if let Err(error) = thread::Builder::new().spawn(move || {
        let t = reader.run(input, |event| inbox.handle(event));
        inbox.terminal(t);
        #[cfg(test)]
        (inbox.probe)(Point::InputEnded);
    }) {
        desk.stop(Ending::Transport);
        return Err(error);
    }
    let exit = producer.run(
        &mut callbacks::Governor::new(&desk),
        &mut sink::Sink::new(&desk),
        &mut callbacks::Reports::new(&desk),
    );
    #[cfg(test)]
    (desk.probe)(Point::Retired);
    desk.stop_reads();
    Ok(desk.finish(exit, writer))
}
