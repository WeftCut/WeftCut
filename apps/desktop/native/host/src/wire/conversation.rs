//! Ordered application of records in both directions.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

/// Disposition of a decoded record. A stale record still consumes its serial.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    /// Dispatch once to the addressed handler.
    Deliver,
    /// Do no engine work. Settle ownership or issue a receipt as specified.
    Stale(Stale),
    /// Stop dispatch permanently and interrupt the worker.
    Fault(Violation),
}

/// Reason for ignoring work.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum Stale {
    /// No such live observation writer.
    Observation,
    /// Publication is no longer held under this identity.
    Release,
    /// Main reclaims the provisional grant. An acknowledged answer can
    /// still miss the engine cell. A crossing answer does no worker work.
    Withdrawn,
    /// The attempt already has park work pending. Each distinct command
    /// gets its own receipt at retirement. Retries share the original.
    ParkPending,
    /// The attempt ended unseen. The worker transport queues the receipt
    /// before dispatching this notification.
    ParkRetired,
    /// The original receipt is already on the wire. Do not send a second.
    AlreadyParked,
    /// Scoped host failure arrived after its attempt.
    Fault,
}

type Check<T = ()> = Result<T, Violation>;

#[derive(Clone)]
enum Phase {
    Hello,
    Ack(HelloAck),
    Live(HelloAck),
    Fault {
        ack: HelloAck,
        cause: Violation,
        reporter: Endpoint,
    },
    Terminal(Violation),
}

#[derive(Clone)]
struct Candidate {
    pictures: BTreeSet<Input>,
    command: U,
    view: U,
    revision: U,
    output: Format,
    hardware: bool,
    scope: Option<Scope>,
    quote: Option<Box<Planned>>,
    binding: Option<Binding>,
    transfers: Vec<U>,
    rejected: bool,
}
impl Candidate {
    fn matches(&self, command: U, scope: Scope) -> bool {
        self.command == command
            && self.view == scope.view
            && self.revision == scope.revision
            && self.scope.is_none_or(|s| s == scope)
    }
}

#[derive(Clone, Copy)]
struct Binding {
    count: u16,
    threads: u32,
    payload: Option<u64>,
    spare: bool,
}

fn distinct(ids: &[U]) -> bool {
    let mut seen = BTreeSet::new();
    ids.iter().all(|id| id.0 != 0 && seen.insert(id))
}

// A pending Reply needs these checks but need not keep the clip dictionary.
pub(crate) struct BindingQuote {
    slots: usize,
    adapter_luid: Option<String>,
    preparation_possible: bool,
    width: u32,
    height: u32,
    output: Format,
    pub(crate) output_bytes: U,
}
impl BindingQuote {
    pub(crate) fn shared_error(&self, outputs: &Outputs) -> Option<&'static str> {
        let Outputs::SharedD3d11 {
            adapter_luid,
            handles,
            ..
        } = outputs
        else {
            return None;
        };
        if self.adapter_luid.as_ref() != Some(adapter_luid) {
            Some("shared adapter mismatch")
        } else if !distinct(handles) {
            Some("zero or duplicate shared handle")
        } else {
            None
        }
    }
}
impl Planned {
    pub(crate) fn binding_quote(&self) -> BindingQuote {
        BindingQuote {
            slots: self.slots.len(),
            adapter_luid: self.adapter_luid.clone(),
            preparation_possible: self.preparation_possible,
            width: self.width,
            height: self.height,
            output: self.output.clone(),
            output_bytes: self.output_bytes,
        }
    }
}

impl Binding {
    // A malformed grant still goes to the host for an Invalid response.
    // Only a consistent quote and grant can authorize Ready.
    fn check(p: &BindingQuote, g: &Grant, ack: &HelloAck) -> Option<Self> {
        let slots = u32::try_from(p.slots).ok()?;
        if !(1..=weftcut_media::stream::MAX_SOFTWARE_THREADS).contains(&g.software_threads)
            || [g.decoder_threads, g.max_active_decoders]
                .into_iter()
                .any(|n| n > slots || (n == 0) != (slots == 0))
            || (g.allow_spare && !p.preparation_possible)
            || g.fixed_reservation.0 == 0
        {
            return None;
        }
        let viewer = |width, height| {
            p.output == Format::Rgba8
                && (width, height) == (p.width, p.height)
                && width != 0
                && height != 0
                && (u64::from(width) * u64::from(height)).checked_mul(4) == Some(p.output_bytes.0)
        };
        let (count, payload) = match (&g.outputs, &ack.mode, ack.delivery) {
            (
                Outputs::Inspection {
                    count: 1,
                    output_set,
                },
                Mode::Inspection,
                _,
            ) if output_set.0 != 0 => (1, None),
            (
                Outputs::Bytes {
                    output_set,
                    width,
                    height,
                    count,
                    bytes_per_output,
                    reservation_ids,
                    ..
                },
                Mode::Viewer,
                Delivery::Bytes,
            ) if output_set.0 != 0
                && viewer(*width, *height)
                && *bytes_per_output == p.output_bytes
                && bytes_per_output <= &ack.limits.max_payload_bytes
                && *count != 0
                && usize::from(*count) == reservation_ids.len()
                && distinct(reservation_ids) =>
            {
                (*count, Some(bytes_per_output.0))
            }
            (
                Outputs::SharedD3d11 {
                    output_set,
                    width,
                    height,
                    handles,
                    reservation_ids,
                    ..
                },
                Mode::Viewer,
                Delivery::SharedD3d11,
            ) if output_set.0 != 0
                && viewer(*width, *height)
                && p.shared_error(&g.outputs).is_none()
                && !handles.is_empty()
                && handles.len() == reservation_ids.len()
                && distinct(reservation_ids) =>
            {
                (u16::try_from(handles.len()).ok()?, Some(0))
            }
            (
                Outputs::SharedIosurface {
                    output_set,
                    width,
                    height,
                    reservation_ids,
                    ..
                },
                Mode::Viewer,
                Delivery::SharedIosurface,
            ) if output_set.0 != 0
                && viewer(*width, *height)
                && !reservation_ids.is_empty()
                && distinct(reservation_ids) =>
            {
                (u16::try_from(reservation_ids.len()).ok()?, Some(0))
            }
            _ => return None,
        };
        Some(Self {
            count,
            threads: g.decoder_threads,
            spare: g.allow_spare,
            payload,
        })
    }
}

impl Grant {
    // A delivered grant can still be malformed. Share Ready's exact resource
    // check with the host before it transfers the binding to the engine.
    pub(crate) fn binding_count(&self, quote: &BindingQuote, ack: &HelloAck) -> Option<u16> {
        Binding::check(quote, self, ack).map(|b| b.count)
    }
}

#[derive(Clone)]
struct Active {
    pictures: BTreeSet<Input>,
    scope: Scope,
    command: U,
    plan: U,
    set: U,
    binding: Binding,
    slots: Vec<Slot>,
    leases: BTreeMap<u16, Publication>,
}

#[derive(Clone)]
struct Receipt {
    target: ParkTarget,
    stage: U,
    ended: Option<(Scope, Option<U>)>,
    sent: Option<U>,
}

impl Receipt {
    fn pending_for(&self, stage: U) -> bool {
        self.stage == stage && self.ended.is_none()
    }
}

#[derive(Clone, Copy)]
struct Retirement {
    scope: Scope,
    set: Option<U>,
    at: U,
}

type Input = (U, u32, u32);

#[derive(Clone, PartialEq, Eq)]
enum Address {
    Plan { command: U, plan: U },
    Capacity { spare: bool, count: usize },
    Picture { input: Input, issued: U },
}

#[derive(Clone)]
enum State {
    Waiting,
    Answered(U, Vec<U>),
    Withdrawn(U),
}

#[derive(Clone)]
struct QuestionState {
    scope: Scope,
    address: Address,
    state: State,
}

#[derive(Default, Clone)]
struct Ledger {
    questions: BTreeMap<U, QuestionState>,
    withdrawn: BTreeMap<U, QuestionState>,
    held: BTreeMap<U, Scope>,
    retired: BTreeMap<U, (Scope, U)>,
    last_credit: U,
    last_id: U,
    receipts: BTreeMap<U, U>,
    upload: Option<U>,
    released: U,
}

impl Ledger {
    fn issue(&mut self, id: U, scope: Scope, address: Address, seen: U) -> Check {
        if id <= self.last_id {
            return Err(Violation::Answer);
        }
        self.last_id = id;
        if let Address::Capacity { spare, .. } = address {
            let previous = self.questions.iter().find(|(_, q)| {
                q.scope == scope
                    && matches!(q.address, Address::Capacity { spare: s, .. } if s == spare)
            });
            if let Some((&key, q)) = previous {
                if !matches!(q.state, State::Answered(at, _) if at <= seen) {
                    return Err(Violation::Answer);
                }
                self.questions.remove(&key);
            }
        }
        self.questions.insert(
            id,
            QuestionState {
                scope,
                address,
                state: State::Waiting,
            },
        );
        Ok(())
    }

    fn answer(
        &mut self,
        id: U,
        scope: Scope,
        plan: Option<(U, U)>,
        credits: Option<&[U]>,
        serial: U,
    ) -> Check<Outcome> {
        let q = self
            .questions
            .get_mut(&id)
            .or_else(|| self.withdrawn.get_mut(&id))
            .filter(|q| q.scope == scope)
            .ok_or(Violation::Answer)?;
        match (&q.address, plan) {
            (Address::Plan { command, plan }, Some(pair)) if (*command, *plan) == pair => (),
            (Address::Capacity { .. }, None) => (),
            _ => return Err(Violation::Answer),
        }
        match q.state {
            State::Withdrawn(_) => {
                // Main already issued the IDs even if withdrawal crossed
                // the grant. Burn them without taking ownership.
                if let Some(max) = credits.and_then(|ids| ids.iter().max()) {
                    self.last_credit = self.last_credit.max(*max);
                }
                return Ok(Outcome::Stale(Stale::Withdrawn));
            }
            State::Answered(..) => return Err(Violation::Answer),
            State::Waiting => (),
        }
        let mut granted = vec![];
        if let (Address::Capacity { count, .. }, Some(ids)) = (&q.address, credits) {
            if ids.len() != *count || !distinct(ids) || ids.iter().any(|id| *id <= self.last_credit)
            {
                return Err(Violation::Credits);
            }
            if let Some(max) = ids.iter().max() {
                self.last_credit = *max;
            }
            self.held.extend(ids.iter().map(|&id| (id, scope)));
            granted.extend_from_slice(ids);
        }
        q.state = State::Answered(serial, granted);
        Ok(Outcome::Deliver)
    }

    fn picture_answer(&mut self, a: &PictureAnswer, serial: U, seen: U) -> Check<Outcome> {
        let q = self
            .questions
            .get_mut(&a.request)
            .or_else(|| self.withdrawn.get_mut(&a.request))
            .ok_or(Violation::Answer)?;
        if !matches!(q.address, Address::Picture { issued, .. } if issued <= seen)
            || matches!(q.state, State::Answered(..))
        {
            return Err(Violation::Answer);
        }
        if a.reason.is_none() && (seen < self.released || self.upload.replace(a.request).is_some())
        {
            return Err(Violation::Payload);
        }
        self.receipts.insert(a.request, serial);
        if matches!(q.state, State::Withdrawn(_)) {
            self.withdrawn.remove(&a.request);
            return Ok(Outcome::Stale(Stale::Withdrawn));
        }
        q.state = State::Answered(serial, vec![]);
        Ok(Outcome::Deliver)
    }

    fn retire(&mut self, t: &Retired, serial: U) -> Check {
        for &id in &t.credits {
            if self.retired.get(&id).is_some_and(|(s, _)| *s == t.scope) {
                continue;
            }
            if self.held.get(&id) != Some(&t.scope) {
                return Err(Violation::Credits);
            }
            self.held.remove(&id);
            self.retired.insert(id, (t.scope, serial));
        }
        Ok(())
    }

    fn withdraw(&mut self, w: &Withdrawn, serial: U) -> Check<Outcome> {
        let mut q = self
            .questions
            .remove(&w.request)
            .filter(|q| q.scope == w.scope)
            .ok_or(Violation::Answer)?;
        if !matches!(
            (&w.kind, &q.address),
            (Question::Plan, Address::Plan { .. })
                | (Question::Capacity, Address::Capacity { .. })
                | (Question::Picture, Address::Picture { .. })
        ) {
            return Err(Violation::Answer);
        }
        // Main can have sent an answer which never reached the engine cell.
        let mut result = Outcome::Deliver;
        if let State::Answered(_, ids) = &q.state {
            result = Outcome::Stale(Stale::Withdrawn);
            for id in ids {
                self.held.remove(id);
            }
        }
        if result == Outcome::Stale(Stale::Withdrawn)
            && matches!(q.address, Address::Picture { .. })
        {
            return Ok(result);
        }
        q.state = State::Withdrawn(serial);
        self.withdrawn.insert(w.request, q);
        Ok(result)
    }
}

/// Pure duplex protocol state for one launch. Supply the worker offer
/// known at launch on both ends. Apply sends in accepted queue order and
/// receives before dispatch. There can be one serving scope, one candidate,
/// one foreground and one spare question. Main's seen retires history
/// through that worker serial. Before acknowledgement a crossing reference
/// is stale. After acknowledgement it is a protocol fault. Each new decoder
/// credit must exceed every ID from earlier batches, in either lane. Within
/// a batch the IDs are distinct and in slot order. Retention reuses an
/// existing reservation. The governor must scope retirements to the
/// final holder. Fixed reservations are accounted by the host separately.
///
/// # Applying the table
///
/// * Start with Hello, then exactly [negotiate]'s HelloAck. Prefix version
///   echoes each handshake header, then stays at the agreed version. Check
///   worker and direction on every record. All post-handshake records,
///   including stale records and repeated commands, consume a serial.
/// * Use increasing positive Stage and Park IDs (separate sequences). A pending Stage
///   blocks another Stage until Ready or finalization. An unsettled Park
///   also blocks Stage. Use the command to park before learning the session.
///   That address still works if Ready crosses the request. Settle each
///   distinct command once. A retry before seeing retirement shares the
///   original receipt. After seeing retirement even a retry is a fault.
///   A new park crossing retirement needs an immediate Parked receipt.
///   A distinct command joining a pending park earns another receipt
///   without repeating cleanup. The worker transport emits all receipts
///   directly behind retirement, including non-park ends and session-zero
///   rejections. A handler must never send Parked.
/// * Sessions, admission addresses (all governor methods together),
///   bound output sets and tickets are increasing positive engine IDs.
///   A quote can coexist with the current scene. The plan answer echoes
///   command, plan and request. Retention is a distinct subset of quoted
///   credits. Each Capacity has distinct quoted slots. A grant supplies
///   one distinct fresh credit per slot, in order. The worker may withdraw
///   a waiting or answered question until settlement, even if it has
///   acknowledged the answer. Applying an answer precedes filling the
///   engine cell. Withdrawal voids provisional ownership. Main may only
///   cross an unseen withdrawal. Ready settles the plan. A new question
///   on the same lane settles the previous acknowledged answer. Ended
///   settles remaining answers and requires every waiting question withdrawn.
///   The final holder sends each Retired credit once. Reprocessing
///   an unacknowledged retirement is idempotent.
/// * PictureRequest names a bound input after Grant. PictureOwner moves
///   the same request to another granted scope binding that input. Before
///   Ended, withdraw, move or receipt each picture question. PictureReceived
///   acknowledges one answer even across withdrawal. Only a refusal may
///   cross an upload whose receipt main has yet to see.
/// * Invalid grants still require a host decision. The wire prevents
///   Ready for a malformed binding. Hosts must validate actual resources
///   before answering the engine. An engine Refused or Invalid is followed
///   by Ended. An adapter rejection with session zero is final by itself.
///   Previous Ended precedes replacement Ready. A scope's Ended precedes
///   Parked and leaves late releases to the original host ownership log.
/// * Observation ordering and expiry belong to playback. A matching wire
///   release is evidence for looking up the exact engine capability. Only
///   its owner can return it. Epoch changes do not cancel release rights.
///   An invalid or duplicate release within the live scope is stale.
///   After Ended, Observe, Release and scoped Fault need an unseen
///   retirement of that exact nonzero scope to count as stale.
/// * Shutdown prevents new stages. Finish reporting before Bye. Protocol
///   faults permanently stop dispatch. See [Stale] for the only ignored
///   cases and [Violation] for fault categories. Only the endpoint detecting
///   a fault on negotiated input or local send may send one final ProtocolError with
///   the original violation. Never echo a received ProtocolError.
#[derive(Clone)]
pub struct Conversation {
    worker: U,
    bootstrap: Limits,
    offer: Hello,
    phase: Phase,
    main: Serial,
    main_seen: U,
    worker_seen: U,
    last_stage: U,
    last_park: U,
    ended: BTreeMap<U, Retirement>,
    worker_serial: Serial,
    candidate: Option<Candidate>,
    active: Option<Active>,
    ledger: Ledger,
    parks: BTreeMap<U, Receipt>,
    stale: BTreeMap<Stale, u64>,
    shutdown: Option<U>,
    last_session: U,
    last_set: U,
    last_ticket: U,
}

impl Conversation {
    /// Before Hello only the bootstrap ceilings apply.
    pub fn new(worker: U, bootstrap: Limits, offer: Hello) -> Self {
        Self {
            worker,
            bootstrap,
            offer,
            phase: Phase::Hello,
            main: Serial::default(),
            main_seen: U(0),
            worker_seen: U(0),
            last_stage: U(0),
            last_park: U(0),
            ended: BTreeMap::new(),
            worker_serial: Serial::default(),
            candidate: None,
            active: None,
            ledger: Ledger::default(),
            parks: BTreeMap::new(),
            stale: BTreeMap::new(),
            shutdown: None,
            last_session: U(0),
            last_set: U(0),
            last_ticket: U(0),
        }
    }

    /// Launch identity for both endpoints.
    pub fn worker(&self) -> U {
        self.worker
    }

    /// The exact acknowledgement due or already negotiated.
    pub fn agreement(&self) -> Option<&HelloAck> {
        match &self.phase {
            Phase::Ack(a) | Phase::Live(a) => Some(a),
            _ => None,
        }
    }

    /// Bootstrap through HelloAck inclusive, then the negotiated ceilings.
    pub fn limits(&self) -> Limits {
        match &self.phase {
            Phase::Live(a) | Phase::Fault { ack: a, .. } => a.limits,
            _ => self.bootstrap,
        }
    }

    /// Exact bytes for the bound viewer generation. Shared uses zero.
    pub fn admitted(&self) -> Option<u64> {
        self.active.as_ref().and_then(|a| a.binding.payload)
    }

    /// Next non-handshake record number, or None on exhaustion.
    pub fn next_serial(&self, from: Endpoint) -> Option<U> {
        match from {
            Endpoint::Main => self.main.0,
            Endpoint::Worker => self.worker_serial.0,
        }
        .checked_add(1)
        .map(U)
    }

    /// Original terminal cause, including Closed after Bye.
    pub fn terminal(&self) -> Option<Violation> {
        match self.phase {
            Phase::Fault { cause: v, .. } | Phase::Terminal(v) => Some(v),
            _ => None,
        }
    }

    /// Highest applied peer serial to put on a fresh record from this endpoint.
    pub fn seen(&self, from: Endpoint) -> U {
        U(match from {
            Endpoint::Main => self.worker_serial.0,
            Endpoint::Worker => self.main.0,
        })
    }

    fn reporting(&self, from: Endpoint, m: &Message) -> bool {
        matches!(
            (&self.phase, m),
            (Phase::Fault { cause, reporter, .. }, Message::ProtocolError(p))
                if from == *reporter && p.kind == *cause
        )
    }

    fn acknowledge(&mut self, from: Endpoint, seen: U) -> Check {
        if seen > self.seen(from) {
            return Err(Violation::Seen);
        }
        match from {
            Endpoint::Main => {
                if seen < self.main_seen {
                    return Err(Violation::Seen);
                }
                if seen == self.main_seen {
                    return Ok(());
                }
                self.main_seen = seen;
                self.ended.retain(|_, r| r.at > seen);
                self.parks.retain(|_, p| p.sent.is_none_or(|at| at > seen));
                self.ledger.retired.retain(|_, (_, at)| *at > seen);
                self.ledger
                    .withdrawn
                    .retain(|_, q| matches!(q.state, State::Withdrawn(at) if at > seen));
            }
            Endpoint::Worker => {
                if seen < self.worker_seen {
                    return Err(Violation::Seen);
                }
                self.worker_seen = seen;
            }
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn collection_sizes(&self) -> [usize; 6] {
        [
            self.ended.len(),
            self.parks.len(),
            self.ledger.held.len(),
            self.ledger.questions.len(),
            self.ledger.retired.len(),
            self.ledger.withdrawn.len(),
        ]
    }

    pub(crate) fn outgoing(
        &self,
        from: Endpoint,
        message: Message,
        payload: Vec<u8>,
    ) -> Check<Record> {
        if let Some(v) = self.terminal().filter(|_| !self.reporting(from, &message)) {
            return Err(v);
        }
        if message.kind().sender().is_some_and(|s| s != from) {
            return Err(Violation::Direction);
        }
        let (version, serial) = match &message {
            Message::Hello(h) => (
                Version {
                    major: h.major,
                    minor: h.minor,
                },
                None,
            ),
            Message::HelloAck(h) => (
                Version {
                    major: h.major,
                    minor: h.minor,
                },
                None,
            ),
            _ => {
                let (Phase::Live(a) | Phase::Fault { ack: a, .. }) = &self.phase else {
                    return Err(Violation::Handshake);
                };
                (
                    Version {
                        major: a.major,
                        minor: a.minor,
                    },
                    Some(self.next_serial(from).ok_or(Violation::Serial)?),
                )
            }
        };
        Ok(Record {
            worker: self.worker,
            version,
            serial,
            seen: serial.map(|_| self.seen(from)),
            message,
            payload,
        })
    }

    pub(crate) fn check_progress(&self, scope: Scope) -> Check {
        if self.active.as_ref().is_some_and(|a| a.scope == scope) {
            Ok(())
        } else {
            Err(Violation::Graph)
        }
    }

    /// Saturating count since launch.
    pub fn stale_count(&self, reason: Stale) -> u64 {
        self.stale.get(&reason).copied().unwrap_or_default()
    }

    /// Latch a fault in input from this sender, including framing errors.
    pub fn fail(&mut self, from: Endpoint, v: Violation) -> Outcome {
        self.fail_local(from.peer(), v)
    }

    /// Latch a fault detected locally before enqueue. Only this endpoint
    /// may send one matching ProtocolError after negotiation.
    pub fn fail_local(&mut self, local: Endpoint, v: Violation) -> Outcome {
        if let Some(first) = self.terminal() {
            return Outcome::Fault(first);
        }
        self.phase = match &self.phase {
            Phase::Live(ack) => Phase::Fault {
                ack: ack.clone(),
                cause: v,
                reporter: local,
            },
            _ => Phase::Terminal(v),
        };
        Outcome::Fault(v)
    }

    /// Apply peer input before dispatch. The receiving endpoint reports
    /// any fault. Only accepted records advance the applied serial.
    pub fn apply(&mut self, from: Endpoint, r: &Record) -> Outcome {
        self.apply_at(from.peer(), from, r)
    }

    /// Apply a local send at acceptance. This endpoint reports a failure
    /// using the unconsumed serial. An outgoing withdrawal voiding a
    /// provisional answer succeeds. Only its receiver needs reconciliation.
    pub fn apply_sent(&mut self, local: Endpoint, r: &Record) -> Outcome {
        self.apply_at(local, local, r)
    }

    fn apply_at(&mut self, local: Endpoint, from: Endpoint, r: &Record) -> Outcome {
        let outcome = match self.transition(from, r) {
            Err(v) => return self.fail_local(local, v),
            Ok(Outcome::Stale(Stale::Withdrawn)) if from == local && from == Endpoint::Worker => {
                Outcome::Deliver
            }
            Ok(result) => result,
        };
        if let Some(id) = r.serial {
            match from {
                Endpoint::Main => self.main.0 = id.0,
                Endpoint::Worker => self.worker_serial.0 = id.0,
            }
        }
        if let Outcome::Stale(reason) = outcome {
            let n = self.stale.entry(reason).or_default();
            *n = n.saturating_add(1);
        }
        outcome
    }

    fn transition(&mut self, from: Endpoint, r: &Record) -> Check<Outcome> {
        if let Some(v) = self
            .terminal()
            .filter(|_| !self.reporting(from, &r.message))
        {
            return Err(v);
        }
        if r.worker != self.worker {
            return Err(Violation::Worker);
        }
        if r.message.kind().sender().is_some_and(|s| s != from) {
            return Err(Violation::Direction);
        }
        let ack = match (&self.phase, &r.message) {
            (Phase::Hello, Message::Hello(h)) => {
                r.validate(None)?;
                self.phase = Phase::Ack(negotiate(h, &self.offer)?);
                return Ok(Outcome::Deliver);
            }
            (Phase::Ack(a), Message::HelloAck(h)) if a == h.as_ref() => {
                r.validate(None)?;
                self.phase = Phase::Live(a.clone());
                return Ok(Outcome::Deliver);
            }
            (_, Message::Hello(_) | Message::HelloAck(_)) => return Err(Violation::Handshake),
            (Phase::Live(a) | Phase::Fault { ack: a, .. }, _) => a,
            _ => return Err(Violation::Handshake),
        };
        if (r.version.major, r.version.minor) != (ack.major, ack.minor) {
            return Err(Violation::Version);
        }
        let serial = r.serial.ok_or(Violation::Serial)?;
        let mut counter = match from {
            Endpoint::Main => self.main.clone(),
            Endpoint::Worker => self.worker_serial.clone(),
        };
        counter.accept(serial)?;
        self.acknowledge(from, r.seen.ok_or(Violation::Seen)?)?;
        let (Phase::Live(ack) | Phase::Fault { ack, .. }) = &self.phase else {
            return Err(Violation::Handshake);
        };
        r.validate(self.admitted())?;
        let len = u64::try_from(r.payload.len()).map_err(|_| Violation::Limit)?;
        if matches!(r.message, Message::Picture(_)) {
            if self.admitted() != Some(len) {
                return Err(Violation::Payload);
            }
        } else if len != 0 && !matches!(r.message, Message::PictureAnswer(_)) {
            return Err(Violation::Payload);
        }
        match &r.message {
            Message::Hello(_) | Message::HelloAck(_) => return Err(Violation::Handshake),
            Message::PictureRequest(q) => {
                let input = (q.key, q.width, q.height);
                self.picture_scope(q.scope, input)?;
                self.ledger.issue(
                    q.request,
                    q.scope,
                    Address::Picture {
                        input,
                        issued: serial,
                    },
                    self.worker_seen,
                )?;
            }
            Message::PictureOwner(o) => {
                let q = self
                    .ledger
                    .questions
                    .get(&o.request)
                    .filter(|q| q.scope != o.scope)
                    .ok_or(Violation::Answer)?;
                let Address::Picture { input, .. } = q.address else {
                    return Err(Violation::Answer);
                };
                self.picture_scope(o.scope, input)?;
                self.ledger.questions.get_mut(&o.request).unwrap().scope = o.scope;
            }
            Message::PictureAnswer(a) => {
                return self.ledger.picture_answer(a, serial, self.main_seen)
            }
            Message::PictureReceived(r) => {
                self.ledger
                    .receipts
                    .remove(&r.request)
                    .filter(|at| *at <= self.worker_seen)
                    .ok_or(Violation::Answer)?;
                self.ledger.questions.remove(&r.request);
                if self.ledger.upload == Some(r.request) {
                    self.ledger.upload = None;
                    self.ledger.released = serial;
                }
            }
            Message::Stage(s) => {
                if self.shutdown.is_some()
                    || self.candidate.is_some()
                    || self.parks.values().any(|p| p.sent.is_none())
                    || s.command <= self.last_stage
                {
                    return Err(Violation::Graph);
                }
                if s.delivery != ack.delivery {
                    return Err(Violation::Delivery);
                }
                self.last_stage = s.command;
                self.candidate = Some(Candidate {
                    pictures: s
                        .pictures
                        .iter()
                        .filter_map(|b| b.picture.as_ref().map(|p| (p.key, p.width, p.height)))
                        .collect(),
                    command: s.command,
                    view: s.view,
                    revision: s.revision,
                    output: s.output.clone(),
                    hardware: s.require_hardware,
                    scope: None,
                    quote: None,
                    binding: None,
                    transfers: Vec::new(),
                    rejected: false,
                });
            }
            Message::Planned(p) => {
                if p.delivery != ack.delivery || p.plan.0 == 0 {
                    return Err(Violation::Graph);
                }
                let c = self
                    .candidate
                    .as_mut()
                    .filter(|c| {
                        c.matches(p.command, p.scope)
                            && c.scope.is_none()
                            && c.output == p.output
                            && c.hardware == p.require_hardware
                    })
                    .ok_or(Violation::Graph)?;
                if p.scope.session <= self.last_session {
                    return Err(Violation::Graph);
                }
                self.last_session = p.scope.session;
                self.ledger.issue(
                    p.request,
                    p.scope,
                    Address::Plan {
                        command: p.command,
                        plan: p.plan,
                    },
                    self.worker_seen,
                )?;
                c.scope = Some(p.scope);
                c.quote = Some(p.clone());
            }
            Message::Grant(g) => {
                let result = self.ledger.answer(
                    g.request,
                    g.scope,
                    Some((g.command, g.plan)),
                    None,
                    serial,
                )?;
                if result != Outcome::Deliver {
                    return Ok(result);
                }
                let c = self
                    .candidate
                    .as_mut()
                    .filter(|c| !c.rejected && c.scope == Some(g.scope))
                    .ok_or(Violation::Answer)?;
                let p = c.quote.as_ref().ok_or(Violation::Answer)?;
                let available: BTreeSet<_> = p.retained.iter().map(|r| r.credit).collect();
                if !distinct(&g.retained_credits)
                    || g.retained_credits.iter().any(|id| !available.contains(id))
                {
                    return Err(Violation::Credits);
                }
                c.binding = Binding::check(&p.binding_quote(), g, ack);
                c.transfers.clone_from(&g.retained_credits);
            }
            Message::DenyPlan(d) => {
                return self.ledger.answer(
                    d.request,
                    d.scope,
                    Some((d.command, d.plan)),
                    None,
                    serial,
                )
            }
            Message::Capacity(q) => {
                let a = self
                    .active
                    .as_ref()
                    .filter(|a| a.scope == q.scope && a.plan == q.plan)
                    .ok_or(Violation::Answer)?;
                let mut seen = BTreeSet::new();
                if q.slots.is_empty()
                    || (q.spare && (!a.binding.spare || q.slots.len() != 1))
                    || q.slots.iter().any(|s| {
                        !seen.insert(s.slot)
                            || usize::try_from(s.slot).ok().and_then(|i| a.slots.get(i)) != Some(s)
                    })
                {
                    return Err(Violation::Answer);
                }
                self.ledger.issue(
                    q.request,
                    q.scope,
                    Address::Capacity {
                        spare: q.spare,
                        count: q.slots.len(),
                    },
                    self.worker_seen,
                )?;
            }
            Message::CapacityAnswer(a) => {
                return self.ledger.answer(
                    a.request,
                    a.scope,
                    None,
                    match &a.decision {
                        Decision::Granted(ids) => Some(ids),
                        Decision::Denied(_) => None,
                    },
                    serial,
                )
            }
            Message::Withdrawn(w) => {
                let result = self.ledger.withdraw(w, serial)?;
                if w.kind == Question::Plan {
                    let c = self
                        .candidate
                        .as_mut()
                        .filter(|c| c.scope == Some(w.scope))
                        .ok_or(Violation::Answer)?;
                    c.binding = None;
                    c.transfers.clear();
                }
                return Ok(result);
            }
            Message::Retired(t) => self.ledger.retire(t, serial)?,
            Message::Ready(r) => {
                if self.active.is_some()
                    || ack.delivery != r.delivery
                    || r.output_set <= self.last_set
                {
                    return Err(Violation::Binding);
                }
                let c = self
                    .candidate
                    .take()
                    .filter(|c| !c.rejected && c.matches(r.command, r.scope))
                    .ok_or(Violation::Graph)?;
                let p = c
                    .quote
                    .filter(|p| p.plan == r.plan)
                    .ok_or(Violation::Binding)?;
                let binding = c
                    .binding
                    .filter(|b| b.count == r.output_count && b.threads == r.decoder_threads)
                    .ok_or(Violation::Binding)?;
                self.grant_seen(p.request)?;
                self.ledger.questions.remove(&p.request);
                self.last_set = r.output_set;
                self.active = Some(Active {
                    pictures: c.pictures,
                    scope: r.scope,
                    command: r.command,
                    plan: r.plan,
                    set: r.output_set,
                    binding,
                    slots: p.slots,
                    leases: BTreeMap::new(),
                });
            }
            Message::Observe(o) if !self.live(o.scope) => {
                return self.late(o.scope, Stale::Observation)
            }
            Message::Fault(f) if f.scope.is_some_and(|s| !self.live(s)) => {
                return self.late(f.scope.ok_or(Violation::Graph)?, Stale::Fault)
            }
            Message::Observe(_) | Message::Fault(_) => (),
            Message::Release(r) => {
                let Some(a) = self.active.as_mut().filter(|a| a.scope == r.scope) else {
                    return self.late(r.scope, Stale::Release);
                };
                if a.set != r.output_set
                    || !a
                        .leases
                        .get(&r.output)
                        .is_some_and(|p| p.epoch == r.epoch && p.ticket == r.ticket)
                {
                    return Ok(Outcome::Stale(Stale::Release));
                }
                a.leases.remove(&r.output);
            }
            Message::Picture(p) => {
                if p.delivery != ack.delivery {
                    return Err(Violation::Delivery);
                }
                self.publish(p.scope, p.publication, true)?
            }
            Message::Inspection(p) => self.publish(p.scope, p.publication, false)?,
            Message::SourceFailed(p) => self.check_progress(p.scope)?,
            Message::Progress(p) => self.check_progress(p.scope)?,
            Message::Park(p) => return self.park(p),
            Message::Parked(p) => {
                let receipt = self
                    .parks
                    .get_mut(&p.command)
                    .filter(|r| {
                        r.sent.is_none() && r.ended == Some((p.scope, p.retired_output_set))
                    })
                    .ok_or(Violation::Graph)?;
                receipt.sent = Some(serial);
            }
            Message::Refused(f) => self.reject(f.scope, f.command, serial)?,
            Message::Invalid(f) => self.reject(f.scope, f.command, serial)?,
            Message::Ended(e) => self.end(e.scope, e.command, serial)?,
            Message::ProtocolError(p) => self.phase = Phase::Terminal(p.kind),
            Message::Shutdown(s) => {
                if self.shutdown.replace(s.command).is_some() {
                    return Err(Violation::Graph);
                }
            }
            Message::Bye(b) => {
                if self.shutdown != Some(b.command)
                    || self.active.is_some()
                    || self.parks.values().any(|p| p.sent.is_none())
                    || self.candidate.is_some()
                {
                    return Err(Violation::Graph);
                }
                self.phase = Phase::Terminal(Violation::Closed)
            }
        }
        Ok(Outcome::Deliver)
    }

    fn grant_seen(&self, request: U) -> Check {
        match self.ledger.questions[&request].state {
            State::Answered(at, _) if at <= self.worker_seen => Ok(()),
            _ => Err(Violation::Answer),
        }
    }

    fn picture_scope(&self, scope: Scope, input: Input) -> Check {
        let bound = if let Some(active) = self.active.as_ref().filter(|a| a.scope == scope) {
            &active.pictures
        } else {
            let c = self
                .candidate
                .as_ref()
                .filter(|c| c.scope == Some(scope) && !c.rejected && c.binding.is_some())
                .ok_or(Violation::Answer)?;
            self.grant_seen(c.quote.as_ref().unwrap().request)?;
            &c.pictures
        };
        bound
            .contains(&input)
            .then_some(())
            .ok_or(Violation::Answer)
    }

    fn late(&self, scope: Scope, reason: Stale) -> Check<Outcome> {
        if scope.session.0 != 0 && self.ended.values().any(|e| e.scope == scope) {
            Ok(Outcome::Stale(reason))
        } else {
            Err(Violation::Graph)
        }
    }

    fn live(&self, s: Scope) -> bool {
        self.active.as_ref().is_some_and(|a| a.scope == s)
            || self.candidate.as_ref().is_some_and(|c| c.scope == Some(s))
    }

    fn publish(&mut self, s: Scope, p: Publication, viewer: bool) -> Check {
        let a = self
            .active
            .as_mut()
            .filter(|a| a.scope == s && a.set == p.output_set)
            .ok_or(Violation::Binding)?;
        if a.binding.payload.is_some() != viewer
            || p.output >= a.binding.count
            || p.ticket <= self.last_ticket
            || a.leases.contains_key(&p.output)
        {
            return Err(Violation::Binding);
        }
        self.last_ticket = p.ticket;
        if viewer {
            a.leases.insert(p.output, p);
        }
        Ok(())
    }

    /// Receipt owed for one command. See [Self::park_receipts] for the
    /// complete batch. Applying Parked consumes the obligation.
    pub fn park_receipt(&self, command: U) -> Option<Parked> {
        let receipt = self.parks.get(&command).filter(|p| p.sent.is_none())?;
        let (scope, retired_output_set) = receipt.ended?;
        Some(Parked {
            scope,
            command,
            retired_output_set,
        })
    }

    /// All receipts due in command order. A worker using the pure
    /// conversation must send these before any other record after applying
    /// a retirement or crossing Park. The transport does this automatically.
    pub fn park_receipts(&self) -> impl Iterator<Item = Parked> + '_ {
        self.parks
            .keys()
            .filter_map(|&command| self.park_receipt(command))
    }

    // Preview the fixed-size receipt fields so the transport can reserve
    // and validate the complete batch before committing the retirement.
    pub(crate) fn retiring_receipts(
        &self,
        message: &Message,
    ) -> impl Iterator<Item = Parked> + Clone + '_ {
        let retiring = match message {
            Message::Ended(e) => Some((e.command, e.scope)),
            Message::Invalid(e) if e.scope.session.0 == 0 => Some((e.command, e.scope)),
            Message::Refused(e) if e.scope.session.0 == 0 => Some((e.command, e.scope)),
            _ => None,
        };
        retiring.into_iter().flat_map(move |(stage, scope)| {
            let retired_output_set = self
                .active
                .as_ref()
                .filter(|a| a.command == stage)
                .map(|a| a.set);
            self.parks.iter().filter_map(move |(&command, p)| {
                p.pending_for(stage).then_some(Parked {
                    command,
                    scope,
                    retired_output_set,
                })
            })
        })
    }

    fn park(&mut self, p: &Park) -> Check<Outcome> {
        if let Some(receipt) = self.parks.get(&p.command) {
            if receipt.target != p.target
                || (receipt.ended.is_some() && !self.ended.contains_key(&receipt.stage))
            {
                return Err(Violation::Graph);
            }
            return Ok(Outcome::Stale(if receipt.sent.is_some() {
                Stale::AlreadyParked
            } else {
                Stale::ParkPending
            }));
        }
        if p.command <= self.last_park {
            return Err(Violation::Graph);
        }
        self.last_park = p.command;
        let retired = match p.target {
            ParkTarget::StageCommand(id) => self.ended.get_key_value(&id),
            ParkTarget::Scope(s) => self
                .ended
                .iter()
                .find(|(_, e)| s.session.0 != 0 && e.scope == s),
        };
        if let Some((&stage, e)) = retired {
            self.parks.insert(
                p.command,
                Receipt {
                    target: p.target.clone(),
                    stage,
                    ended: Some((e.scope, e.set)),
                    sent: None,
                },
            );
            return Ok(Outcome::Stale(Stale::ParkRetired));
        }
        let command = match p.target {
            ParkTarget::Scope(s) => self
                .active
                .as_ref()
                .filter(|a| a.scope == s)
                .map(|a| a.command)
                .or_else(|| {
                    self.candidate
                        .as_ref()
                        .filter(|c| c.scope == Some(s))
                        .map(|c| c.command)
                }),
            ParkTarget::StageCommand(id) => self
                .candidate
                .as_ref()
                .filter(|c| c.command == id)
                .map(|c| c.command)
                .or_else(|| {
                    self.active
                        .as_ref()
                        .filter(|a| a.command == id)
                        .map(|a| a.command)
                }),
        }
        .ok_or(Violation::Graph)?;
        let pending = self.parks.values().any(|r| r.pending_for(command));
        self.parks.insert(
            p.command,
            Receipt {
                stage: command,
                target: p.target.clone(),
                ended: None,
                sent: None,
            },
        );
        Ok(if pending {
            Outcome::Stale(Stale::ParkPending)
        } else {
            Outcome::Deliver
        })
    }

    fn reject(&mut self, s: Scope, command: U, serial: U) -> Check {
        let c = self
            .candidate
            .as_mut()
            .filter(|c| !c.rejected && c.matches(command, s))
            .ok_or(Violation::Graph)?;
        if s.session.0 == 0 {
            self.finish_stage(s, command, None, serial);
            self.candidate = None;
        } else {
            if c.scope.is_none() {
                if s.session <= self.last_session {
                    return Err(Violation::Graph);
                }
                self.last_session = s.session;
            }
            c.scope = Some(s);
            c.rejected = true;
        }
        Ok(())
    }

    fn end(&mut self, s: Scope, command: U, serial: U) -> Check {
        if s.session.0 == 0 {
            return Err(Violation::Graph);
        }
        let set = if self
            .active
            .as_ref()
            .is_some_and(|a| a.scope == s && a.command == command)
        {
            // The old finalizer retires rejected cursors before Ended.
            // Only surviving approvals can cross into the candidate.
            if let Some(c) = self.candidate.as_ref().filter(|c| c.binding.is_some()) {
                if let Some(next) = c.scope {
                    for id in &c.transfers {
                        if let Some(owner) = self.ledger.held.get_mut(id).filter(|o| **o == s) {
                            *owner = next;
                        }
                    }
                }
            }
            self.active.take().map(|a| a.set)
        } else {
            let c = self
                .candidate
                .take()
                .filter(|c| c.matches(command, s))
                .ok_or(Violation::Graph)?;
            if c.scope.is_none() {
                if s.session <= self.last_session {
                    return Err(Violation::Graph);
                }
                self.last_session = s.session;
            }
            None
        };
        if self.ledger.questions.values().any(|q| {
            q.scope == s
                && (matches!(q.state, State::Waiting)
                    || matches!(q.address, Address::Picture { .. }))
        }) {
            return Err(Violation::Answer);
        }
        self.ledger.questions.retain(|_, q| q.scope != s);
        if self.ledger.held.values().any(|&owner| owner == s) {
            return Err(Violation::Credits);
        }
        self.finish_stage(s, command, set, serial);
        Ok(())
    }

    fn finish_stage(&mut self, s: Scope, command: U, set: Option<U>, serial: U) {
        self.ended.insert(
            command,
            Retirement {
                scope: s,
                set,
                at: serial,
            },
        );
        for receipt in self.parks.values_mut().filter(|p| p.pending_for(command)) {
            receipt.ended = Some((s, set));
        }
    }
}
