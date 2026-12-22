//! Addressed operations and the owner-local cursor table.
use super::*;
use std::{
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc::{sync_channel, Receiver, SyncSender},
    },
    thread::{Builder, JoinHandle},
};

pub(super) enum Operation {
    Open(Arc<Source>, InputRequirements),
    Decode(i64),
    Close,
}
pub(super) enum Outcome {
    Opened(Input),
    Frame(Decoded),
    Cancelled,
    Closed,
}
pub(super) struct Completion {
    pub result: Result<Outcome, EndReason>,
    pub work: DecodeWork,
}
pub(super) struct Command {
    pub owner: OwnerId,
    pub op: Operation,
    pub cancel: Cancel,
    pub reply: Reply<Completion>,
}

struct Cursor {
    owner: OwnerId,
    source: Arc<Source>,
    input: InputRequirements,
    decoder: Box<dyn FrameSource>,
    counts: Arc<Counts>,
}
impl Drop for Cursor {
    fn drop(&mut self) {
        self.counts.closes.fetch_add(1, Ordering::Relaxed);
    }
}
fn descriptor(source: &Source, phase: SourcePhase, detail: &str) -> EndReason {
    EndReason::Source(SourceFailure::from_source(
        source,
        SourceError {
            phase,
            kind: SourceFailureKind::Descriptor,
            message: detail.into(),
        },
    ))
}
fn matches_input(input: &Input, expected: InputRequirements) -> bool {
    match input {
        Input::Planes(d) => expected == InputRequirements::Planes(*d),
        #[cfg(windows)]
        Input::Shared { size, color, .. } => {
            expected
                == InputRequirements::Shared {
                    size: *size,
                    color: *color,
                }
        }
    }
}
fn duplicate(input: &Input, source: &Source) -> Result<Input, EndReason> {
    #[cfg(not(windows))]
    let _ = source;
    Ok(match input {
        Input::Planes(d) => Input::Planes(*d),
        #[cfg(windows)]
        Input::Shared {
            size,
            color,
            adapter_luid,
            handle,
        } => Input::Shared {
            size: *size,
            color: *color,
            adapter_luid: adapter_luid.clone(),
            handle: handle.try_clone().map_err(|e| {
                EndReason::Source(SourceFailure::from_source(
                    source,
                    SourceError {
                        phase: SourcePhase::Open,
                        kind: SourceFailureKind::Surface,
                        message: e.to_string(),
                    },
                ))
            })?,
        },
    })
}
fn valid(frame: &Decoded, input: InputRequirements, target: i64, opening: bool) -> bool {
    if (frame.pts_us > target) != opening || frame.duration_us.is_some_and(|d| d <= 0) {
        return false;
    }
    match (input, &frame.pixels) {
        (InputRequirements::Planes(d), Pixels::Planes(bytes)) => {
            let pixels = u64::from(d.size.0) * u64::from(d.size.1);
            let Ok(len) = u64::try_from(bytes.len()) else {
                return false;
            };
            let Some(triple) = pixels.checked_mul(3) else {
                return false;
            };
            match d.layout {
                PlaneLayout::Nv12 => len == triple / 2,
                PlaneLayout::I420p10 => {
                    len == triple && bytes.as_chunks::<2>().0.iter().all(|[_, high]| *high < 4)
                }
            }
        }
        #[cfg(windows)]
        (InputRequirements::Shared { .. }, Pixels::Shared) => true,
        #[cfg(windows)]
        _ => false,
    }
}
fn cancelled(c: &Cancel) -> Result<Outcome, EndReason> {
    if c.is_cancelled() {
        Ok(Outcome::Cancelled)
    } else {
        Err(EndReason::Protocol(ProtocolFailure(
            "decoder cancelled with a live token".into(),
        )))
    }
}

// A successful open consumes a unique producer serial, so neither total
// can wrap. Read only at a drained queue boundary or after joining.
#[derive(Default)]
struct Counts {
    opens: AtomicU64,
    closes: AtomicU64,
}
struct Local {
    context: OpenContext,
    cursors: Vec<Cursor>,
    counts: Arc<Counts>,
}
impl Local {
    fn execute(
        &mut self,
        f: &dyn FrameSourceFactory,
        owner: OwnerId,
        op: Operation,
        c: &Cancel,
        work: &mut DecodeWork,
    ) -> Result<Outcome, EndReason> {
        if c.is_cancelled() && !matches!(op, Operation::Close) {
            return Ok(Outcome::Cancelled);
        }
        match op {
            Operation::Open(source, input) => {
                let decoder = match f.open(&source, &self.context, c) {
                    Ok(decoder) => decoder,
                    Err(OpenError::Cancelled) => return cancelled(c),
                    Err(OpenError::Failed(e)) => {
                        return Err(EndReason::Source(SourceFailure::from_source(&source, e)))
                    }
                };
                self.counts.opens.fetch_add(1, Ordering::Relaxed);
                let cursor = Cursor {
                    owner,
                    source,
                    input,
                    decoder,
                    counts: self.counts.clone(),
                };
                let actual = cursor.decoder.input();
                if !matches_input(actual, input) {
                    return Err(descriptor(
                        &cursor.source,
                        SourcePhase::Open,
                        "opened input differs from quote",
                    ));
                }
                let binding = duplicate(actual, &cursor.source)?;
                self.cursors.push(cursor);
                Ok(Outcome::Opened(binding))
            }
            Operation::Decode(t) => {
                let cursor = self
                    .cursors
                    .iter_mut()
                    .find(|v| v.owner == owner)
                    .ok_or(INVALID)?;
                let result = cursor.decoder.frame_at_or_before(t, c, work).map_err(|e| {
                    EndReason::Source(SourceFailure::from_source(&cursor.source, e))
                })?;
                let (frame, opening) = match result {
                    Decode::Frame(f) => (f, false),
                    Decode::Opening(f) => (f, true),
                    Decode::Cancelled => return cancelled(c),
                };
                if !matches_input(cursor.decoder.input(), cursor.input)
                    || !valid(&frame, cursor.input, t, opening)
                {
                    return Err(descriptor(
                        &cursor.source,
                        SourcePhase::Receive,
                        "invalid decoded picture",
                    ));
                }
                Ok(Outcome::Frame(frame))
            }
            Operation::Close => {
                let index = self
                    .cursors
                    .iter()
                    .position(|v| v.owner == owner)
                    .ok_or(INVALID)?;
                self.cursors.swap_remove(index);
                Ok(Outcome::Closed)
            }
        }
    }
}

enum Message {
    Run(Command),
    Resize(Receiver<Message>),
}

pub(super) struct Worker {
    id: OwnerId,
    counts: Arc<Counts>,
    slots: usize,
    sender: Option<SyncSender<Message>>,
    thread: Option<JoinHandle<Vec<OwnerId>>>,
    startup: Option<Cell<()>>,
}
impl Worker {
    pub fn start(
        id: OwnerId,
        job: JobId,
        slots: usize,
        bell: &Arc<wake::Bell>,
        factory: Arc<dyn FrameSourceFactory>,
        context: OpenContext,
    ) -> Result<Self, EndReason> {
        // Each assigned slot has one addressed cell shared by foreground,
        // ahead and close. The independent spare has one cell on its own
        // worker. Only two single-slot workers can exchange assignments, so
        // even with no receiver scheduled every command fits in this queue.
        let (sender, mut rx) = sync_channel(slots);
        let counts = Arc::<Counts>::default();
        let totals = counts.clone();
        let mut startup = Cell::default();
        let ack = startup.job(job, id, bell.clone());
        #[cfg(test)]
        let waiting = bell.owner_wait.get().cloned();
        #[cfg(test)]
        let life = bell.owner_life.get().cloned();
        let thread = Builder::new()
            .spawn(move || {
                #[cfg(test)]
                if let Some(tx) = &life {
                    let _ = tx.send((std::thread::current().id(), true));
                }
                let mut local = Local {
                    context,
                    cursors: Vec::new(),
                    counts: totals,
                };
                let mut lost = Vec::new();
                let _ = ack.answer(());
                loop {
                    #[cfg(test)]
                    if let Some(tx) = &waiting {
                        let _ = tx.send(());
                    }
                    let cmd = match rx.recv() {
                        Ok(Message::Run(cmd)) => cmd,
                        Ok(Message::Resize(next)) => {
                            rx = next;
                            continue;
                        }
                        Err(_) => break,
                    };
                    let mut work = DecodeWork::default();
                    let result = catch_unwind(AssertUnwindSafe(|| {
                        local.execute(&*factory, cmd.owner, cmd.op, &cmd.cancel, &mut work)
                    }));
                    let Ok(result) = result else {
                        // Dropping the addressed reply reports this lost owner.
                        break;
                    };
                    let _ = cmd.reply.answer(Completion { result, work });
                }
                drop(rx);
                // A provider destructor may unwind. Still destroy every other cursor
                // here, including when this worker served several admitted slots.
                for cursor in local.cursors {
                    let owner = cursor.owner;
                    if catch_unwind(AssertUnwindSafe(|| drop(cursor))).is_err() {
                        lost.push(owner);
                    }
                }
                #[cfg(test)]
                if let Some(tx) = &life {
                    let _ = tx.send((std::thread::current().id(), false));
                }
                lost
            })
            .map_err(|_| EndReason::AdmissionDenied(Denial::Threads))?;
        Ok(Self {
            id,
            counts,
            slots,
            sender: Some(sender),
            thread: Some(thread),
            startup: Some(startup),
        })
    }
    pub fn ready(&mut self) -> Result<bool, EndReason> {
        if let Some(cell) = &mut self.startup {
            let Poll::Ready(r) = cell.take() else {
                return Ok(false);
            };
            r?;
            self.startup = None;
        }
        Ok(true)
    }
    pub fn send(&self, cmd: Command) -> Result<(), EndReason> {
        let owner = cmd.owner;
        self.sender
            .as_ref()
            .ok_or(INVALID)?
            .try_send(Message::Run(cmd))
            .map_err(|_| EndReason::DecoderOwnerLost(owner))
    }
    // The old scene drained every job before transferring this worker, so
    // its empty queue can take the new receiver before any revised dispatch.
    pub fn accommodate(&mut self, slots: usize) -> Result<(), EndReason> {
        if slots > self.slots {
            let (tx, rx) = sync_channel(slots);
            let sender = self.sender.as_mut().ok_or(INVALID)?;
            sender
                .try_send(Message::Resize(rx))
                .map_err(|_| EndReason::DecoderOwnerLost(self.id))?;
            *sender = tx;
            self.slots = slots;
        }
        Ok(())
    }
    pub fn account(&self, c: &mut DecoderCounters) {
        add(
            &mut c.opens,
            self.counts.opens.swap(0, Ordering::Relaxed),
            &mut c.overflow,
        );
        add(
            &mut c.closes,
            self.counts.closes.swap(0, Ordering::Relaxed),
            &mut c.overflow,
        );
    }
    pub fn close(&mut self) {
        self.sender.take();
    }
    pub fn stop(&mut self) -> Vec<OwnerId> {
        self.close();
        let Some(thread) = self.thread.take() else {
            return Vec::new();
        };
        match thread.join() {
            Ok(lost) => lost,
            Err(_) => vec![self.id],
        }
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.stop();
    }
}
