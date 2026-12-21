//! Addressed operations and the owner-local cursor table.
use super::*;
use std::{
    cell::Cell as Value,
    panic::{catch_unwind, AssertUnwindSafe},
    rc::Rc,
    sync::mpsc::{sync_channel, SyncSender},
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
    closes: Rc<Value<u64>>,
}
impl Drop for Cursor {
    fn drop(&mut self) {
        self.closes.set(self.closes.get().saturating_add(1));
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
fn valid(frame: &Decoded, input: InputRequirements, target: i64) -> bool {
    if frame.pts_us > target || frame.duration_us.is_some_and(|d| d <= 0) {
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

#[derive(Default)]
struct Local {
    cursors: Vec<Cursor>,
    opens: u64,
    closes: Rc<Value<u64>>,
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
                let decoder = match f.open(&source, c) {
                    Ok(decoder) => decoder,
                    Err(OpenError::Cancelled) => return cancelled(c),
                    Err(OpenError::Failed(e)) => {
                        return Err(EndReason::Source(SourceFailure::from_source(&source, e)))
                    }
                };
                // Every successful open consumes a distinct producer serial.
                self.opens = self.opens.saturating_add(1);
                let cursor = Cursor {
                    owner,
                    source,
                    input,
                    decoder,
                    closes: self.closes.clone(),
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
                let Decode::Frame(frame) = result else {
                    return cancelled(c);
                };
                if !matches_input(cursor.decoder.input(), cursor.input)
                    || !valid(&frame, cursor.input, t)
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

struct Stopped {
    opens: u64,
    closes: u64,
    lost: Vec<OwnerId>,
}

pub(super) struct Worker {
    id: OwnerId,
    sender: Option<SyncSender<Command>>,
    thread: Option<JoinHandle<Stopped>>,
    startup: Option<Cell<()>>,
}
impl Worker {
    pub fn start(
        id: OwnerId,
        job: JobId,
        slots: usize,
        bell: &Arc<wake::Bell>,
        factory: Arc<dyn FrameSourceFactory>,
    ) -> Result<Self, EndReason> {
        // Each assigned slot has one addressed cell shared by foreground,
        // ahead and close. The independent spare has one cell on its own
        // worker. Only two single-slot workers can exchange assignments, so
        // even with no receiver scheduled every command fits in this queue.
        let (sender, rx) = sync_channel::<Command>(slots);
        let mut startup = Cell::default();
        let ack = startup.job(job, id, bell.clone());
        #[cfg(test)]
        let waiting = bell.owner_wait.get().cloned();
        let thread = Builder::new()
            .spawn(move || {
                let mut local = Local::default();
                let mut lost = Vec::new();
                let _ = ack.answer(());
                let receive = || {
                    #[cfg(test)]
                    if let Some(tx) = &waiting {
                        let _ = tx.send(());
                    }
                    rx.recv()
                };
                while let Ok(cmd) = receive() {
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
                Stopped {
                    opens: local.opens,
                    closes: local.closes.get(),
                    lost,
                }
            })
            .map_err(|_| EndReason::AdmissionDenied(Denial::Threads))?;
        Ok(Self {
            id,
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
            .try_send(cmd)
            .map_err(|_| EndReason::DecoderOwnerLost(owner))
    }
    pub fn close(&mut self) {
        self.sender.take();
    }
    pub fn stop(&mut self) -> (u64, u64, Vec<OwnerId>) {
        self.close();
        let Some(thread) = self.thread.take() else {
            return (0, 0, Vec::new());
        };
        match thread.join() {
            Ok(s) => (s.opens, s.closes, s.lost),
            Err(_) => (0, 0, vec![self.id]),
        }
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.stop();
    }
}
