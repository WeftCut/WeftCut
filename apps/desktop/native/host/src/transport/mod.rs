//! Duplex pipe endpoints. See [connect] for the threading and delivery contract.

use crate::wire::{
    record::{Body, Header},
    *,
};
use std::{
    io::{self, Read, Write},
    sync::{mpsc, Arc, Mutex, Weak},
    thread,
    time::Instant,
};

#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) use tests::stepped_output;

/// Caller budgets, in addition to the negotiated per-record limits.
/// Include in-flight writes and allow for overlapping generations.
#[derive(Clone, Copy, Debug)]
pub struct Allowance {
    /// Independent slots for all non-picture, non-progress records.
    pub lifecycle: usize,
    /// Snapshot slots. Allow two for replacement while a write is in flight.
    pub progress: usize,
    /// Picture records charged until flush completion or an earlier exact Release.
    pub pictures: usize,
    /// Sum of the charged pictures' payload lengths. Shared pictures cost zero bytes.
    pub picture_bytes: u64,
}

/// Independent queue allowances.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Class {
    /// Ordered controls, decisions, reports and inspection results.
    Lifecycle,
    /// Replaceable per scope until writing begins.
    Progress,
    /// Queued and in-flight pictures still awaiting delivery.
    Picture,
}

/// Successful enqueue. Neither result releases an output.
#[derive(Debug, Eq, PartialEq)]
pub enum Queued {
    /// Tail of FIFO.
    Appended,
    /// Updated the pending snapshot at its existing position and serial.
    Replaced,
}

/// Immediate send refusal.
#[derive(Debug, Eq, PartialEq)]
pub enum SendError {
    /// Retain mandatory work or terminate on pressure. Progress may be skipped.
    Full(Class),
    /// The stream has failed or finish has started.
    Closed,
    /// The supplied record violates framing or conversation rules.
    Protocol(Violation),
}

/// Outcome of closing admission and waiting for output.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Finish {
    /// All accepted records written and flushed.
    Drained,
    /// A write or flush failed.
    Failed(io::ErrorKind),
    /// No completion by the deadline. The process owns cancellation.
    Deadline,
}

/// The reader returns exactly one of these. All end input dispatch.
#[derive(Debug, Eq, PartialEq)]
pub enum Terminal {
    /// Clean EOF at a boundary. On the worker initiate host-loss retirement.
    Eof,
    /// EOF inside a record.
    Truncated,
    /// Read failure.
    Io(io::ErrorKind),
    /// Local protocol failure or received ProtocolError.
    Protocol(Violation),
    /// A crossing Park could not reserve its mandatory lifecycle slot.
    /// Admission is closed. Apply the host lifecycle overflow policy.
    LifecycleFull,
    /// A mandatory receipt encountered a closed outgoing stream.
    OutputClosed,
    /// Received Bye or stopped reading after accepting it for output.
    Bye,
}

/// Handler input. Stale records carry ownership evidence only.
#[derive(Debug)]
pub enum Incoming {
    /// Work for the addressed handler.
    Message(Record),
    /// The complete upload was drained without allocating its payload.
    Drained(Supplied),
    /// Ignore as work. Reconcile any provisional grants.
    Stale(Stale, Record),
}

// Both senders and the reader serialize state transitions here. No
// stream I/O, callback or wait for queue space may run under this lock.
type Shared = Arc<Mutex<Connection>>;
struct Connection {
    conversation: Conversation,
    queue: Queue,
}

/// Single-use blocking input loop. No reader thread is created implicitly.
pub struct Reader {
    pub(crate) store_bytes: u64,
    from: Endpoint,
    shared: Shared,
}

impl Reader {
    /// Read and dispatch on this thread. The handler must be nonblocking,
    /// including admission replies. No lock is held across a read or callback.
    /// Accept HelloAck into the outgoing queue during Hello handling before
    /// reading further. Interrupt the engine on the returned terminal event.
    /// Dispatch live Park work only on Message. A stale Park never needs
    /// handler work. The worker queues Parked before dispatch or terminates
    /// with LifecycleFull on overflow. Treat that as Full(Lifecycle).
    /// Once the worker queues Bye, discard any input crossing it, including
    /// malformed or incomplete records. A stream error still returns Io.
    pub fn run(self, mut input: impl Read, mut handle: impl FnMut(Incoming)) -> Terminal {
        let mut scratch = vec![];
        loop {
            let (limits, admitted) = {
                let Ok(state) = self.shared.lock() else {
                    return Terminal::Io(io::ErrorKind::Other);
                };
                if let Some(end) = state.reader_terminal() {
                    return end;
                }
                let c = &state.conversation;
                (
                    c.limits(),
                    if self.from == Endpoint::Worker {
                        c.admitted()
                    } else {
                        None
                    },
                )
            };
            let read =
                Record::read_bounded(&mut input, &mut scratch, limits, admitted, self.store_bytes);
            let (record, drained, outcome) = {
                let Ok(mut state) = self.shared.lock() else {
                    return Terminal::Io(io::ErrorKind::Other);
                };
                // Bye can be accepted while read blocks. Recheck under
                // the same lock that applies the record or its diagnosis.
                let (record, drained) = match (read, state.reader_terminal()) {
                    (Err(ReadError::Io(e)), _) => return Terminal::Io(e.kind()),
                    (_, Some(end)) => return end,
                    (Ok(Some(r)), _) => r,
                    (Ok(None), _) => return Terminal::Eof,
                    (Err(ReadError::Truncated), _) => return Terminal::Truncated,
                    (Err(ReadError::Protocol(v)), _) => {
                        state.conversation.fail(self.from, v);
                        return Terminal::Protocol(v);
                    }
                };
                match state.receive(self.from, &record) {
                    Ok(result) => (record, drained, result),
                    Err(end) => return end,
                }
            };
            match outcome {
                Outcome::Fault(v) => return Terminal::Protocol(v),
                Outcome::Stale(why) => handle(Incoming::Stale(why, record)),
                Outcome::Deliver => {
                    let terminal = match &record.message {
                        Message::ProtocolError(p) => Some(Terminal::Protocol(p.kind)),
                        Message::Bye(_) => Some(Terminal::Bye),
                        _ => None,
                    };
                    match drained {
                        Some(reply) => handle(Incoming::Drained(reply)),
                        None => handle(Incoming::Message(record)),
                    }
                    if let Some(end) = terminal {
                        return end;
                    }
                }
            }
        }
    }
}

struct Frame {
    header: Header,
    payload: Box<[u8]>,
}

type Slot = Mutex<Option<Frame>>;

struct Pending {
    slot: Weak<Slot>,
    class: Class,
    bytes: u64,
    progress: Option<(Scope, U, U)>,
    ticket: Option<U>,
}

struct Queue {
    allowance: Allowance,
    pending: Vec<Pending>,
    tx: Option<mpsc::SyncSender<Arc<Slot>>>,
}

/// Cloneable sending capability. All clones use the same queue.
#[derive(Clone)]
pub struct Sender {
    local: Endpoint,
    shared: Shared,
}

/// Sole owner of finish. Dropping it closes admission for all senders.
pub struct Writer {
    sender: Sender,
    done: Mutex<mpsc::Receiver<Finish>>,
    result: Option<Finish>,
}

impl Drop for Writer {
    fn drop(&mut self) {
        self.sender.close()
    }
}

/// Start one blocking output thread and return the two halves sharing
/// a single conversation. The accepted FIFO preserves all lifecycle and
/// picture order. A progress replacement inherits the pending record's
/// queue position, serial and acknowledgement.
/// The writer takes a complete immutable record before writing its first
/// byte and never holds a lock during I/O. Supply one endpoint per stream.
pub fn connect(
    output: impl Write + Send + 'static,
    local: Endpoint,
    conversation: Conversation,
    allowance: Allowance,
) -> io::Result<(Reader, Writer)> {
    connect_notifying(output, local, conversation, allowance, |_| {})
}

// A worker idle on a plan reply may never send again after the write
// fails. Notify it without requiring another enqueue or a call to finish.
pub(crate) fn connect_notifying(
    output: impl Write + Send + 'static,
    local: Endpoint,
    conversation: Conversation,
    allowance: Allowance,
    notify: impl FnOnce(Finish) + Send + 'static,
) -> io::Result<(Reader, Writer)> {
    let capacity = allowance
        .lifecycle
        .checked_add(allowance.progress)
        .and_then(|n| n.checked_add(allowance.pictures))
        .ok_or(io::ErrorKind::InvalidInput)?;
    let mut pending = Vec::new();
    pending
        .try_reserve_exact(capacity)
        .map_err(|_| io::ErrorKind::OutOfMemory)?;
    let (tx, rx) = mpsc::sync_channel(capacity);
    let (end, done) = mpsc::channel();
    let from = local.peer();
    let shared = Arc::new(Mutex::new(Connection {
        conversation,
        queue: Queue {
            allowance,
            pending,
            tx: Some(tx),
        },
    }));
    let connection = Arc::downgrade(&shared);
    thread::Builder::new().spawn(move || {
        let result = match drain(output, &rx) {
            Ok(()) => Finish::Drained,
            Err(e) => Finish::Failed(e.kind()),
        };
        // Keep the receiver alive until admission is closed under the
        // same lock as serial assignment. A failed stream cannot consume
        // a serial for a record that try_send would refuse.
        if let Some(shared) = connection.upgrade() {
            if let Ok(mut state) = shared.lock() {
                state.queue.tx = None;
            }
        }
        notify(result);
        let _ = end.send(result);
    })?;
    Ok((
        Reader {
            store_bytes: u64::MAX,
            from,
            shared: shared.clone(),
        },
        Writer {
            sender: Sender { local, shared },
            done: Mutex::new(done),
            result: None,
        },
    ))
}

fn drain(mut output: impl Write, rx: &mpsc::Receiver<Arc<Slot>>) -> io::Result<()> {
    for slot in rx {
        let frame = slot
            .lock()
            .map_err(|_| io::ErrorKind::Other)?
            .take()
            .ok_or(io::ErrorKind::InvalidData)?;
        frame.header.write(&mut output, &frame.payload)?;
        drop(frame);
        output.flush()?;
        drop(slot);
    }
    Ok(())
}

impl Sender {
    fn close(&self) {
        if let Ok(mut state) = self.shared.lock() {
            state.queue.tx = None;
        }
    }

    /// Same admission contract as [Writer::send], callable concurrently.
    pub fn send(&self, message: Message, payload: Vec<u8>) -> Result<Queued, SendError> {
        let prepared = Header::prepare(&message);
        // Trim spare storage before locking. Boxing the queued buffer
        // below then takes ownership without copying a picture.
        let payload = payload.into_boxed_slice().into_vec();
        let mut state = self.shared.lock().map_err(|_| SendError::Closed)?;
        if state.queue.tx.is_none() {
            return Err(SendError::Closed);
        }
        let result = prepared
            .map_err(SendError::Protocol)
            .and_then(|body| state.send(self.local, message, payload, body));
        if let Err(SendError::Protocol(v)) = result {
            state.conversation.fail_local(self.local, v);
        }
        result
    }
}

impl Connection {
    fn reader_terminal(&self) -> Option<Terminal> {
        self.conversation.terminal().map(|v| match v {
            Violation::Closed => Terminal::Bye,
            _ => Terminal::Protocol(v),
        })
    }

    fn receive(&mut self, from: Endpoint, record: &Record) -> Result<Outcome, Terminal> {
        let outcome = self.conversation.apply(from, record);
        if let (Outcome::Deliver, Message::Release(r)) = (outcome, &record.message) {
            // Main can receive and release before drain returns from flush.
            // Conversation checked the complete identity. Tickets never repeat.
            self.queue.pending.retain(|p| p.ticket != Some(r.ticket));
        }
        if let (Outcome::Stale(Stale::ParkRetired), Message::Park(p)) = (outcome, &record.message) {
            if let Err(error) = self.crossing_receipt(p.command) {
                return Err(match error {
                    SendError::Full(_) => {
                        self.queue.tx = None;
                        Terminal::LifecycleFull
                    }
                    SendError::Closed => Terminal::OutputClosed,
                    SendError::Protocol(v) => {
                        self.conversation.fail_local(Endpoint::Worker, v);
                        Terminal::Protocol(v)
                    }
                });
            }
        }
        Ok(outcome)
    }

    fn crossing_receipt(&mut self, command: U) -> Result<(), SendError> {
        let c = &mut self.conversation;
        let queue = &mut self.queue;
        if queue.tx.is_none() {
            return Err(SendError::Closed);
        }
        queue.prune();
        queue.reserve(Class::Lifecycle, 1)?;
        let p = c
            .park_receipt(command)
            .ok_or(SendError::Protocol(Violation::Graph))?;
        let (r, header) = prepare_receipt(c, p, None)?;
        apply_sent(c, Endpoint::Worker, &r)?;
        queue.push_receipt(r, header)
    }

    fn send(
        &mut self,
        local: Endpoint,
        message: Message,
        payload: Vec<u8>,
        prepared: Body,
    ) -> Result<Queued, SendError> {
        let Self {
            conversation: c,
            queue,
        } = self;
        if matches!(message, Message::Parked(_)) {
            return Err(SendError::Protocol(Violation::Direction));
        }
        let (class, scope, ticket) = match &message {
            Message::Progress(p) => (Class::Progress, Some(p.scope), None),
            Message::Picture(p) => (Class::Picture, None, Some(p.publication.ticket)),
            _ => (Class::Lifecycle, None, None),
        };
        queue.prune();
        let bytes = u64::try_from(payload.len()).map_err(|_| SendError::Full(class))?;
        let mut r = c
            .outgoing(local, message, payload)
            .map_err(SendError::Protocol)?;
        let (limits, admitted) = (c.limits(), c.admitted());

        if let Some(scope) = scope {
            for pending in &queue.pending {
                let Some((s, id, seen)) = pending.progress else {
                    continue;
                };
                if s != scope {
                    continue;
                }
                let Some(slot) = pending.slot.upgrade() else {
                    continue;
                };
                let mut target = slot.lock().map_err(|_| SendError::Closed)?;
                if target.is_none() {
                    continue;
                }
                // The record was accepted at its FIFO position. Advancing
                // seen here could acknowledge input ahead of later records.
                r.serial = Some(id);
                r.seen = Some(seen);
                let header = prepared
                    .finish(&r, limits, admitted)
                    .map_err(SendError::Protocol)?;
                if let Some(v) = c.terminal() {
                    return Err(SendError::Protocol(v));
                }
                c.check_progress(scope).map_err(SendError::Protocol)?;
                *target = Some(Frame {
                    header,
                    payload: r.payload.into_boxed_slice(),
                });
                return Ok(Queued::Replaced);
            }
        }
        let receipts = c.retiring_receipts(&r.message);
        queue.reserve(class, 1 + receipts.clone().count())?;
        if class == Class::Picture {
            let remaining = queue
                .pending
                .iter()
                .filter(|p| p.class == class)
                .try_fold(queue.allowance.picture_bytes, |n, p| n.checked_sub(p.bytes));
            if remaining.is_none_or(|n| bytes > n) {
                return Err(SendError::Full(class));
            }
        }
        let header = prepared
            .finish(&r, limits, admitted)
            .map_err(SendError::Protocol)?;
        let mut previous = r.serial;
        let mut batch = Vec::new();
        for p in receipts {
            let (receipt, header) = prepare_receipt(c, p, previous)?;
            previous = receipt.serial;
            batch.push((receipt, header));
        }
        apply_sent(c, local, &r)?;
        for (receipt, _) in &batch {
            apply_sent(c, local, receipt)?;
        }
        queue.push(r, header, class, scope, ticket, bytes)?;
        for (receipt, header) in batch {
            queue.push_receipt(receipt, header)?;
        }
        Ok(Queued::Appended)
    }
}

fn apply_sent(c: &mut Conversation, local: Endpoint, r: &Record) -> Result<(), SendError> {
    match c.apply_sent(local, r) {
        Outcome::Fault(v) => Err(SendError::Protocol(v)),
        _ => Ok(()),
    }
}

fn prepare_receipt(
    c: &Conversation,
    p: Parked,
    previous: Option<U>,
) -> Result<(Record, Header), SendError> {
    let mut r = c
        .outgoing(Endpoint::Worker, p.into(), vec![])
        .map_err(SendError::Protocol)?;
    if let Some(n) = previous {
        r.serial = Some(U(n
            .0
            .checked_add(1)
            .ok_or(SendError::Protocol(Violation::Serial))?));
    }
    let header = Header::prepare(&r.message)
        .and_then(|body| body.finish(&r, c.limits(), c.admitted()))
        .map_err(SendError::Protocol)?;
    Ok((r, header))
}

impl Queue {
    fn prune(&mut self) {
        self.pending.retain(|p| p.slot.strong_count() > 0);
    }

    fn reserve(&self, class: Class, count: usize) -> Result<(), SendError> {
        let limit = match class {
            Class::Lifecycle => self.allowance.lifecycle,
            Class::Progress => self.allowance.progress,
            Class::Picture => self.allowance.pictures,
        };
        let used = self.pending.iter().filter(|p| p.class == class).count();
        if count > limit.saturating_sub(used) {
            return Err(SendError::Full(class));
        }
        Ok(())
    }

    fn push_receipt(&mut self, r: Record, header: Header) -> Result<(), SendError> {
        self.push(r, header, Class::Lifecycle, None, None, 0)
    }

    fn push(
        &mut self,
        r: Record,
        header: Header,
        class: Class,
        scope: Option<Scope>,
        ticket: Option<U>,
        bytes: u64,
    ) -> Result<(), SendError> {
        let tx = self.tx.as_ref().ok_or(SendError::Closed)?;
        let envelope = r.serial.zip(r.seen);
        let slot = Arc::new(Mutex::new(Some(Frame {
            header,
            payload: r.payload.into_boxed_slice(),
        })));
        let pending = Pending {
            slot: Arc::downgrade(&slot),
            class,
            bytes,
            progress: scope.zip(envelope).map(|(s, (id, seen))| (s, id, seen)),
            ticket,
        };
        // Even an early Release acknowledges a record already dequeued.
        // A free charge therefore implies a free channel slot.
        tx.try_send(slot).map_err(|_| SendError::Closed)?;
        self.pending.push(pending);
        Ok(())
    }
}

impl Writer {
    /// Give another thread sending rights without transferring finish.
    pub fn sender(&self) -> Sender {
        self.sender.clone()
    }

    /// Serialize queue acceptance with other sends and receives. No wait
    /// for the parent, I/O or queue capacity. The worker appends all due
    /// Parked receipts automatically, even on a non-park end. Caller-supplied
    /// Parked is a terminal Direction violation. Budget one lifecycle slot
    /// per receipt plus the retiring record. If the batch cannot fit,
    /// Full(Lifecycle) leaves the entire transition unapplied and requires
    /// host transport policy, usually process termination. Skip a
    /// Full(Progress) snapshot. Budget picture slots and payload bytes across
    /// all overlapping generations until flush completes or the reader applies
    /// the matching Release, whichever comes first. Full(Picture) means the
    /// count or byte allowance cannot cover this enqueue. Stop on Closed.
    /// On Protocol interrupt the worker. A local send violation latches
    /// the first fault without consuming a serial. After negotiation the
    /// detecting endpoint may send one matching ProtocolError. Never echo
    /// one from the peer. No send releases a ticket.
    pub fn send(&self, message: Message, payload: Vec<u8>) -> Result<Queued, SendError> {
        self.sender.send(message, payload)
    }

    /// Stop accepting records. Wait only for completion notification up
    /// to the caller's absolute deadline. No thread join, even on success.
    /// Deadline does not cancel the write. Exit the process to abandon it.
    pub fn finish(&mut self, deadline: Instant) -> Finish {
        self.sender.close();
        if let Some(result) = self.result {
            return result;
        }
        let Ok(done) = self.done.get_mut() else {
            return Finish::Failed(io::ErrorKind::Other);
        };
        let result = match done.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(r) => r,
            Err(mpsc::RecvTimeoutError::Timeout) => return Finish::Deadline,
            Err(mpsc::RecvTimeoutError::Disconnected) => Finish::Failed(io::ErrorKind::Other),
        };
        self.result = Some(result);
        result
    }
}
