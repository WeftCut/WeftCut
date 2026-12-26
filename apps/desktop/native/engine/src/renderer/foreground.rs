//! Scene-local slots and foreground dispatch on the producer.
#[path = "retention.rs"]
mod retention;
pub(crate) use retention::Handover;
#[path = "preparation.rs"]
mod preparation;
use super::{
    owner::{self, Operation, Outcome, Worker},
    *,
};
use preparation::{Change, Cut, Preparation, Spare};
use std::{
    cell::{Cell as Value, OnceCell},
    ops::Range,
    rc::Rc,
    sync::atomic::AtomicU64,
};
use video::{Graphics, Surface};
use weftcut_video::compositor::{PlaneInput, Sample};

#[derive(Default)]
struct ProducerState {
    graphics: OnceCell<Rc<Graphics>>,
    jobs: Value<u64>,
    owners: Value<u64>,
}
fn serial(cell: &Value<u64>) -> Result<std::num::NonZeroU64, EndReason> {
    let mut value = cell.get();
    let n = next(&mut value)?;
    cell.set(n);
    std::num::NonZeroU64::new(n).ok_or(INVALID)
}
impl ProducerState {
    fn owner(&self) -> Result<OwnerId, EndReason> {
        serial(&self.owners).map(OwnerId)
    }
    fn job(&self) -> Result<JobId, EndReason> {
        serial(&self.jobs).map(JobId)
    }
}

struct Incoming {
    index: usize,
    start: i64,
    first: i64,
    change: Option<(usize, i64)>,
}
#[derive(Default)]
struct SlotSchedule(Vec<Incoming>);
impl SlotSchedule {
    fn push(
        &mut self,
        index: usize,
        interval: Range<i64>,
        grid: playback::Grid,
    ) -> Result<(), EndReason> {
        let first = grid.frame(grid.lower_bound(interval.start));
        if let Some(frame) = first.filter(|f| interval.contains(&f.position_us)) {
            self.0.try_reserve(1).map_err(|_| StageError::Allocation)?;
            self.0.push(Incoming {
                index,
                start: interval.start,
                first: frame.position_us,
                change: None,
            });
        }
        Ok(())
    }
    fn sort(&mut self) {
        self.0.sort_unstable_by_key(|c| c.start);
    }
    // Index runs too, so repeated placements of a compatible source cost
    // one lookup even when the horizon spans the entire scene.
    fn index_changes(
        &mut self,
        snapshot: &Snapshot,
        inputs: &[InputRequirements],
    ) -> Result<(), EndReason> {
        let mut next: Option<&Incoming> = None;
        for current in self.0.iter_mut().rev() {
            if let Some(after) = next {
                let source = |i: usize| snapshot.clips().get(i).map(|c| &c.source).ok_or(INVALID);
                current.change = if source(current.index)? == source(after.index)?
                    && inputs.get(current.index) == inputs.get(after.index)
                {
                    after.change
                } else {
                    Some((after.index, after.first))
                };
            }
            next = Some(current);
        }
        Ok(())
    }
    fn incoming(&self, after: i64) -> Option<&Incoming> {
        self.0.get(self.0.partition_point(|c| c.start <= after))
    }
    fn next_incoming(&self, after: i64) -> Option<(usize, i64)> {
        self.incoming(after).map(|c| (c.index, c.first))
    }
}
#[cfg(test)]
#[path = "schedule_tests.rs"]
mod tests;

enum Import {
    Planes(PlaneInput),
    #[cfg(windows)]
    Shared {
        texture: Sample,
        copy: video::interop::SlotCopy,
    },
}
impl Import {
    fn bind(s: &mut Surface, input: &Input, source: &Source) -> Result<Self, EndReason> {
        #[cfg(not(windows))]
        let _ = source;
        match input {
            Input::Planes(d) => s.graphics.render(s.gpu.plane_input(*d)).map(Self::Planes),
            #[cfg(windows)]
            input @ Input::Shared { .. } => video::interop::import(s, input, source)
                .map(|(texture, copy)| Self::Shared { texture, copy }),
        }
    }
    fn upload(&self, s: &Surface, pixels: Pixels) -> Result<(), EndReason> {
        match (self, pixels) {
            (Self::Planes(input), Pixels::Planes(data)) => s.upload(input, &data),
            #[cfg(windows)]
            (Self::Shared { copy, .. }, Pixels::Shared) => s.graphics.render(copy.copy(s)),
            #[cfg(windows)]
            _ => Err(INVALID),
        }
    }
    fn sample(&self) -> &Sample {
        match self {
            Self::Planes(p) => p.sample(),
            #[cfg(windows)]
            Self::Shared { texture, .. } => texture,
        }
    }
}
struct CursorBinding {
    source: Arc<Source>,
    input: InputRequirements,
    owner: OwnerId,
    credit: CreditId,
}
impl CursorBinding {
    fn compatible(&self, source: &Source, input: InputRequirements) -> bool {
        *self.source == *source && self.input == input
    }
    fn open(
        job: &mut Job,
        worker: &Worker,
        source: &Source,
        context: &Arc<OpenContext>,
        input: InputRequirements,
        credit: CreditId,
        d: &Dispatch<'_>,
    ) -> Result<Self, EndReason> {
        let owner = d.state.owner()?;
        let source = Arc::new(source.clone());
        job.send(
            worker,
            owner,
            Operation::Open(source.clone(), input, context.clone()),
            d,
        )?;
        Ok(Self {
            source,
            owner,
            credit,
            input,
        })
    }
    fn bind(self, s: &mut Surface, input: Input) -> Result<Binding, EndReason> {
        let import = Import::bind(s, &input, &self.source)?;
        Ok(Binding {
            cursor: self,
            input,
            import,
            imported: None,
        })
    }
}
struct Binding {
    input: Input,
    cursor: CursorBinding,
    import: Import,
    // Scoped to this cursor incarnation. A new binding always starts empty.
    imported: Option<ContentId>,
}
impl Binding {
    fn select(
        &mut self,
        s: &Surface,
        active: Active,
        frame: Decoded,
        obsolete: bool,
    ) -> Result<Option<Selection>, EndReason> {
        if obsolete {
            return Ok(None);
        }
        if self.imported != Some(frame.content) {
            self.import.upload(s, frame.pixels)?;
            self.imported = Some(frame.content);
        }
        Ok(Some(Selection {
            clip_index: u32::try_from(active.clip).map_err(|_| StageError::Overflow)?,
            slot: u32::try_from(active.slot).map_err(|_| StageError::Overflow)?,
            owner: self.cursor.owner,
            requested_source_us: active.time,
            pts_us: frame.pts_us,
            duration_us: frame.duration_us,
        }))
    }
}

// Scoped to the bound cursor. Resolution consumes or interrupts this
// successor before rebinding, and every close or exchange drains its job.
struct Ahead {
    target: Active,
    cancel: Cancel,
    ready: Option<Decoded>,
}
enum State {
    Vacant,
    Admitting,
    Reserved(CreditId),
    Opening(CursorBinding),
    Opened(CursorBinding, Input),
    Bound(Binding),
    Decoding(Binding),
    Closing(CreditId),
    Releasing(CreditId),
    Discard(OwnerId),
    Failed,
}
#[derive(Default)]
struct Job {
    reply: Cell<owner::Completion>,
    address: Arc<AtomicU64>,
    pending: Option<Cancel>,
}
impl Job {
    fn send(
        &mut self,
        worker: &Worker,
        owner: OwnerId,
        op: Operation,
        dispatch: &Dispatch<'_>,
    ) -> Result<(), EndReason> {
        if self.pending.is_some() {
            return Err(INVALID);
        }
        let id = dispatch.state.job()?;
        let cancel = dispatch.cancel.job(&self.address, id);
        let reply = self.reply.job(id, owner, dispatch.bell.clone());
        worker.send(owner::Command {
            owner,
            op,
            cancel: cancel.clone(),
            reply,
        })?;
        self.pending = Some(cancel);
        Ok(())
    }
    fn take(&mut self, c: &mut DecoderCounters) -> Option<Result<(Outcome, bool), EndReason>> {
        let token = self.pending.as_ref()?;
        let Poll::Ready(reply) = self.reply.take() else {
            return None;
        };
        let obsolete = token.is_cancelled();
        self.pending = None;
        Some(reply.and_then(|r| {
            let work = r.work;
            add(&mut c.seek_attempts, work.seek_attempts, &mut c.overflow);
            add(&mut c.seek_vetoes, work.seek_vetoes, &mut c.overflow);
            add(&mut c.frames_decoded, work.frames_decoded, &mut c.overflow);
            r.result.map(|v| (v, obsolete))
        }))
    }
}
struct Slot {
    schedule: SlotSchedule,
    worker: usize,
    exclusive: bool,
    preparation: Option<Preparation>,
    state: State,
    job: Job,
    active: Option<Active>,
    ahead: Option<Ahead>,
    selected: Option<Selection>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
struct Active {
    slot: usize,
    clip: usize,
    time: i64,
}
struct Dispatch<'a> {
    state: &'a ProducerState,
    bell: &'a Arc<wake::Bell>,
    cancel: &'a Cancel,
}
impl Slot {
    fn install(&mut self, worker: usize, binding: Binding) -> State {
        self.worker = worker;
        std::mem::replace(&mut self.state, State::Bound(binding))
    }
    fn speculate(
        &mut self,
        snapshot: &Snapshot,
        worker: &Worker,
        d: &Dispatch<'_>,
        c: &mut DecoderCounters,
    ) -> Result<(), EndReason> {
        let Some(next) = d.cancel.request.as_ref().and_then(|r| r.next_frame) else {
            return Ok(());
        };
        let a = self.active.ok_or(INVALID)?;
        let Some(time) = snapshot
            .clips()
            .get(a.clip)
            .ok_or(INVALID)?
            .source_us(next.position_us)
        else {
            return Ok(());
        };
        let State::Bound(b) = &self.state else {
            return Err(INVALID);
        };
        self.job
            .send(worker, b.cursor.owner, Operation::Decode(time), d)?;
        self.ahead = Some(Ahead {
            target: Active { time, ..a },
            cancel: self.job.pending.clone().ok_or(INVALID)?,
            ready: None,
        });
        add(&mut c.ahead_issued, 1, &mut c.overflow);
        Ok(())
    }
    fn collect_ahead(&mut self, s: &Surface, c: &mut DecoderCounters) -> Result<(), EndReason> {
        let Some(ahead) = &mut self.ahead else {
            return Ok(());
        };
        if let Some(reply) = self.job.take(c) {
            match reply {
                Ok((Outcome::Frame(frame), _)) => ahead.ready = Some(frame),
                Ok((Outcome::Cancelled, _)) => {}
                Err(e) => {
                    self.ahead = None;
                    add(&mut c.ahead_failed, 1, &mut c.overflow);
                    return Err(e);
                }
                _ => return Err(INVALID),
            }
        }
        let obsolete = ahead.cancel.is_cancelled();
        if self.job.pending.is_some() || (!obsolete && self.active.is_none()) {
            return Ok(());
        }
        let ahead = self.ahead.take().ok_or(INVALID)?;
        if let Some(frame) = ahead.ready {
            let State::Bound(b) = &mut self.state else {
                return Err(INVALID);
            };
            self.selected = b
                .select(s, ahead.target, frame, obsolete)
                .inspect_err(|_| add(&mut c.ahead_failed, 1, &mut c.overflow))?;
        } else if !obsolete {
            return Err(INVALID);
        }
        add(
            if obsolete {
                &mut c.ahead_cancelled
            } else {
                &mut c.ahead_matched
            },
            1,
            &mut c.overflow,
        );
        Ok(())
    }
    fn collect(
        &mut self,
        s: &mut Surface,
        c: &mut DecoderCounters,
        retired: &mut Vec<CreditId>,
    ) -> Result<(), EndReason> {
        if self.ahead.is_some() {
            return self.collect_ahead(s, c);
        }
        let Some(reply) = self.job.take(c) else {
            return Ok(());
        };
        let state = std::mem::replace(&mut self.state, State::Failed);
        // A failed decode still owns a cursor on a thread that a healthy
        // neighbour can retain. Failed opens have no cursor until Opened.
        if let State::Decoding(b) = &state {
            self.state = State::Discard(b.cursor.owner);
        }
        let (outcome, obsolete) = reply?;
        self.state = match (state, outcome) {
            (State::Opening(cursor), Outcome::Opened(input)) => {
                add(&mut c.opens, 1, &mut c.overflow);
                self.state = State::Discard(cursor.owner);
                State::Bound(cursor.bind(s, input)?)
            }
            (State::Opening(cursor), Outcome::Cancelled) => {
                retired.push(cursor.credit);
                State::Vacant
            }
            (State::Decoding(binding), Outcome::Cancelled) => State::Bound(binding),
            (State::Decoding(mut binding), Outcome::Frame(frame)) => {
                self.selected = binding.select(s, self.active.ok_or(INVALID)?, frame, obsolete)?;
                State::Bound(binding)
            }
            (State::Releasing(credit), Outcome::Closed) => {
                add(&mut c.closes, 1, &mut c.overflow);
                retired.push(credit);
                State::Vacant
            }
            (State::Closing(credit), Outcome::Closed) => {
                add(&mut c.closes, 1, &mut c.overflow);
                State::Reserved(credit)
            }
            _ => return Err(INVALID),
        };
        Ok(())
    }
    fn start(
        &mut self,
        worker: &Worker,
        active: Active,
        source: &Source,
        context: &Arc<OpenContext>,
        input: InputRequirements,
        d: &Dispatch<'_>,
    ) -> Result<(), EndReason> {
        if self.selected.is_some() || self.job.pending.is_some() {
            return Ok(());
        }
        let state = std::mem::replace(&mut self.state, State::Failed);
        self.state = match state {
            State::Reserved(credit) => State::Opening(CursorBinding::open(
                &mut self.job,
                worker,
                source,
                context,
                input,
                credit,
                d,
            )?),
            State::Bound(binding) if binding.cursor.compatible(source, input) => {
                self.job.send(
                    worker,
                    binding.cursor.owner,
                    Operation::Decode(active.time),
                    d,
                )?;
                State::Decoding(binding)
            }
            State::Bound(binding) => {
                let cursor = binding.cursor;
                drop(binding.import);
                self.job.send(worker, cursor.owner, Operation::Close, d)?;
                State::Closing(cursor.credit)
            }
            _ => return Err(INVALID),
        };
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct Video {
    state: Rc<ProducerState>,
    surface: Option<Surface>,
    open_context: Option<Arc<OpenContext>>,
    slots: Vec<Slot>,
    workers: Vec<Worker>,
    available_spare: Option<Spare>,
    served: Option<Cancel>,
    denied: Option<Cut>,
    inputs: Arc<Vec<InputRequirements>>,
    bell: Option<Arc<wake::Bell>>,
    active: Vec<usize>,
    selections: Arc<Vec<Selection>>,
    request: Option<Cancel>,
    waiting: Option<u64>,
}
impl Video {
    pub fn factory() -> impl Fn() -> Self {
        let state = Rc::new(ProducerState::default());
        move || {
            let mut video = Self::default();
            video.state.clone_from(&state);
            video
        }
    }
    fn schedule(&mut self, stage: &Stage, plan: &Plan) -> Result<(), EndReason> {
        self.slots
            .try_reserve_exact(plan.slots.len())
            .map_err(|_| StageError::Allocation)?;
        for _ in &plan.slots {
            self.slots.push(Slot {
                schedule: Default::default(),
                worker: 0,
                exclusive: false,
                preparation: None,
                state: State::Vacant,
                job: Job::default(),
                active: None,
                ahead: None,
                selected: None,
            });
        }
        let snapshot = &stage.snapshot;
        for (index, clip) in snapshot.clips().iter().enumerate() {
            self.slots
                .get_mut(clip.slot)
                .ok_or(INVALID)?
                .schedule
                .push(index, clip.interval.clone(), snapshot.grid())?;
        }
        for slot in &mut self.slots {
            slot.schedule.sort();
        }
        Ok(())
    }
    fn assign(&mut self, setup: &Setup<'_>) -> Result<(), EndReason> {
        let granted = usize::try_from(setup.decoder_threads).map_err(|_| StageError::Overflow)?;
        // A larger grant cannot divide cursors pinned to the same worker.
        let vacant = self
            .slots
            .iter()
            .filter(|slot| matches!(slot.state, State::Vacant))
            .count();
        let threads = granted.min(self.workers.len().saturating_add(vacant));
        let snapshot = &setup.stage.snapshot;
        let mut load = vec![0u64; threads];
        let mut counts = vec![0usize; threads];
        // Retained cursors pin their workers. Balance the remaining slots
        // against those assignments, including the area already committed.
        for (slot, demand) in self.slots.iter().zip(&setup.plan.slots) {
            if matches!(slot.state, State::Bound(_)) {
                let area = load.get_mut(slot.worker).ok_or(INVALID)?;
                *area = area
                    .checked_add(demand.coded_pixels)
                    .ok_or(StageError::Overflow)?;
            }
        }
        for (slot, demand) in self.slots.iter_mut().zip(&setup.plan.slots) {
            if matches!(slot.state, State::Vacant) {
                let (worker, area) = load
                    .iter_mut()
                    .enumerate()
                    .min_by_key(|(_, a)| **a)
                    .ok_or(INVALID)?;
                *area = area
                    .checked_add(demand.coded_pixels)
                    .ok_or(StageError::Overflow)?;
                slot.worker = worker;
            }
            let count = counts.get_mut(slot.worker).ok_or(INVALID)?;
            *count = count.checked_add(1).ok_or(StageError::Overflow)?;
        }
        if setup.allow_spare && setup.stage.policy.prepare_next {
            for slot in &mut self.slots {
                slot.exclusive = counts.get(slot.worker) == Some(&1);
                if slot.exclusive {
                    slot.schedule.index_changes(snapshot, &self.inputs)?;
                }
            }
            if self
                .slots
                .iter()
                .any(|s| s.exclusive && s.schedule.0.len() > 1)
            {
                self.available_spare = Some(Spare::new(threads));
                // The spare owns one cursor. Promotion only exchanges workers
                // assigned exactly one slot, preserving both queue bounds.
                counts.push(1);
            }
        }
        self.workers
            .try_reserve_exact(counts.len().saturating_sub(self.workers.len()))
            .map_err(|_| StageError::Allocation)?;
        for (index, count) in counts.into_iter().enumerate() {
            if setup.cancel.is_cancelled() {
                break;
            }
            if let Some(worker) = self.workers.get_mut(index) {
                worker.accommodate(count)?;
                continue;
            }
            self.workers.push(Worker::start(
                self.state.owner()?,
                self.state.job()?,
                count,
                setup.bell,
                setup.factory.clone(),
            )?);
        }
        Ok(())
    }
    fn finish_wait(&mut self, c: &mut DecoderCounters) {
        if let (Some(start), Some(s)) = (self.waiting.take(), &self.surface) {
            add(
                &mut c.decode_wait_total_us,
                s.clock.now_us().saturating_sub(start),
                &mut c.overflow,
            );
        }
    }
    fn resolve(
        &mut self,
        snapshot: &Snapshot,
        token: &Cancel,
        counters: &mut DecoderCounters,
    ) -> Result<Option<Step>, EndReason> {
        let position = token.request.as_ref().ok_or(INVALID)?.frame.position_us;
        self.active.clear();
        let mut missing = Vec::new();
        for (clip, c, time) in snapshot.active(position) {
            let slot = self.slots.get_mut(c.slot).ok_or(INVALID)?;
            if matches!(slot.state, State::Vacant) {
                missing.push(u32::try_from(c.slot).map_err(|_| StageError::Overflow)?);
                slot.state = State::Admitting;
            }
            self.active.push(c.slot);
            slot.active = Some(Active {
                slot: c.slot,
                clip,
                time,
            });
        }
        // Withdraw all unrelated speculation before queueing foreground work
        // on any worker, including a worker serving several slots.
        for slot in &mut self.slots {
            if let Some(ahead) = &slot.ahead {
                if slot.active != Some(ahead.target) {
                    ahead.cancel.interrupt_job();
                }
                slot.collect_ahead(self.surface.as_ref().ok_or(INVALID)?, counters)?;
            }
        }
        self.request = Some(token.clone());
        Ok((!missing.is_empty()).then_some(Step::Need { slots: missing }))
    }
    fn accept(&mut self, credits: &[CreditId]) -> Result<(), EndReason> {
        let mut credits = credits.iter();
        for &index in &self.active {
            let slot = self.slots.get_mut(index).ok_or(INVALID)?;
            if matches!(slot.state, State::Admitting) {
                slot.state = State::Reserved(*credits.next().ok_or(INVALID)?);
            }
        }
        if credits.next().is_some() {
            return Err(INVALID);
        }
        Ok(())
    }
    fn render(
        &mut self,
        stage: &Stage,
        token: &Cancel,
        c: &mut DecoderCounters,
    ) -> Result<Step, EndReason> {
        let snapshot = &stage.snapshot;
        if self.request.is_none() {
            self.reconsider(
                stage,
                Change::Position(token.request.as_ref().ok_or(INVALID)?.frame.position_us),
            );
            if let Some(step) = self.resolve(snapshot, token, c)? {
                return Ok(step);
            }
        }
        let d = Dispatch {
            state: &self.state,
            bell: self.bell.as_ref().ok_or(INVALID)?,
            cancel: token,
        };
        let mut pending = false;
        for &index in &self.active {
            if token.is_cancelled() {
                return Ok(Step::Cancelled);
            }
            let slot = self.slots.get_mut(index).ok_or(INVALID)?;
            if slot.promote(&self.workers, &d)? {
                pending = true;
                continue;
            }
            let a = slot.active.ok_or(INVALID)?;
            let source = &snapshot.clips().get(a.clip).ok_or(INVALID)?.source;
            let input = *self.inputs.get(a.clip).ok_or(INVALID)?;
            slot.start(
                self.workers.get(slot.worker).ok_or(INVALID)?,
                a,
                source,
                self.open_context.as_ref().ok_or(INVALID)?,
                input,
                &d,
            )?;
            pending |= slot.job.pending.is_some();
        }
        if pending {
            self.waiting.get_or_insert_with(|| token.clock().now_us());
        }
        // A ready ahead hit inside the playback lead can skip both the
        // foreground wait and the idle turn before the next dispatch.
        let preparation = self.prepare(stage, c)?;
        if pending || !matches!(preparation, Step::Pending) {
            return Ok(preparation);
        }
        self.finish_picture(stage, token, c)
    }
    fn finish_picture(
        &mut self,
        stage: &Stage,
        token: &Cancel,
        c: &mut DecoderCounters,
    ) -> Result<Step, EndReason> {
        let snapshot = &stage.snapshot;
        let selection = Arc::get_mut(&mut self.selections).ok_or(INVALID)?;
        selection.clear();
        for &index in &self.active {
            let slot = self.slots.get_mut(index).ok_or(INVALID)?;
            selection.push(slot.selected.take().ok_or(INVALID)?);
            // Every current import is complete. No speculation can get ahead
            // of a foreground operation still to be issued for this picture.
            if stage.policy.decode_ahead() && !token.is_cancelled() {
                slot.speculate(
                    snapshot,
                    self.workers.get(slot.worker).ok_or(INVALID)?,
                    &Dispatch {
                        state: &self.state,
                        bell: self.bell.as_ref().ok_or(INVALID)?,
                        cancel: token,
                    },
                    c,
                )?;
            }
            slot.active = None;
        }
        self.finish_wait(c);
        self.request = None;
        self.active.clear();
        if token.is_cancelled() {
            return Ok(Step::Cancelled);
        }
        let s = self.surface.as_mut().ok_or(INVALID)?;
        let start = s.clock.now_us();
        let position = token.request.as_ref().ok_or(INVALID)?.frame.position_us;
        let result = s.gpu.draw(s.commands(), snapshot, position, |index| {
            let slot = self.slots.get(snapshot.clips().get(index)?.slot)?;
            let State::Bound(binding) = &slot.state else {
                return None;
            };
            Some(binding.import.sample())
        });
        add(
            &mut c.draw_record_submit_total_us,
            s.clock.now_us().saturating_sub(start),
            &mut c.overflow,
        );
        s.graphics.render(result)?;
        if token.is_cancelled() {
            return Ok(Step::Cancelled);
        }
        self.served = Some(token.clone());
        Ok(Step::Complete(self.selections.clone()))
    }
}
impl Renderer for Video {
    #[cfg(windows)]
    fn adapter_luid(&self) -> Option<&str> {
        self.state.graphics.get().map(|gpu| gpu.luid.as_str())
    }
    fn preflight(
        &mut self,
        stage: &Stage,
        plan: &Plan,
        bell: &Arc<wake::Bell>,
    ) -> Result<(), EndReason> {
        if self.state.graphics.get().is_none() {
            let gpu = Graphics::new(stage.adapter, bell)?;
            self.state.graphics.set(Rc::new(gpu)).map_err(|_| INVALID)?;
        }
        self.state
            .graphics
            .get()
            .ok_or(INVALID)?
            .preflight(stage, plan)?;
        self.schedule(stage, plan)
    }
    fn propose(
        &self,
        previous: &Self,
        stage: &Stage,
        position: i64,
        plan: &mut Plan,
    ) -> Result<(), EndReason> {
        self.proposals(previous, stage, position, plan)
    }
    fn configure(&mut self, mut setup: Setup<'_>) -> Result<(), EndReason> {
        self.workers = std::mem::take(&mut setup.handover.workers);
        self.bell = Some(setup.bell.clone());
        self.inputs = setup.plan.inputs.clone();
        let max = setup.plan.slots.len();
        self.active
            .try_reserve_exact(max)
            .map_err(|_| StageError::Allocation)?;
        Arc::get_mut(&mut self.selections)
            .ok_or(INVALID)?
            .try_reserve_exact(max)
            .map_err(|_| StageError::Allocation)?;
        let graphics = self.state.graphics.get().ok_or(INVALID)?;
        self.open_context = Some(Arc::new(OpenContext {
            software_threads: setup.software_threads,
            #[cfg(windows)]
            adapter_luid: Some(graphics.luid.clone()),
            #[cfg(not(windows))]
            adapter_luid: None,
        }));
        self.surface = graphics.configure_scene(
            setup.stage,
            setup.cancel.clock().clone(),
            std::mem::take(&mut setup.handover.stills),
            || setup.cancel.is_cancelled(),
            |event| {
                let c = &mut *setup.counters;
                if event == weftcut_video::compositor::StillEvent::Reused {
                    add(&mut c.stills_reused, 1, &mut c.overflow);
                } else {
                    add(&mut c.stills_decoded, 1, &mut c.overflow);
                    #[cfg(test)]
                    if let Some(gate) = setup.bell.still_decoded.get() {
                        let (tx, rx) = std::sync::mpsc::channel();
                        if gate.send(tx).is_ok() {
                            let _ = rx.recv();
                        }
                    }
                }
            },
        )?;
        if self.surface.is_none() {
            return Ok(());
        }
        setup.handover.bind(self)?;
        self.assign(&setup)
    }
    fn surface(&mut self) -> Option<&mut Surface> {
        self.surface.as_mut()
    }
    fn target(&self) -> Target<'_> {
        Target::new(self.surface.as_ref())
    }
    fn poll(&mut self, cx: &mut Context<'_>) -> Result<Step, EndReason> {
        let c = &mut *cx.counters;
        let s = self.surface.as_mut().ok_or(INVALID)?;
        s.graphics.check()?;
        s.submit_uploads()?;
        s.flush(c);
        if matches!(cx.work, Work::Opening) {
            c.active_owners = u64::try_from(self.workers.len()).map_err(|_| INVALID)?;
            c.peak_owners = c.peak_owners.max(c.active_owners);
            for worker in &mut self.workers {
                if !worker.ready()? {
                    return Ok(Step::Pending);
                }
            }
            return Ok(Step::Opened);
        }
        if let Some(batch) = cx.decision {
            self.accept(batch)?;
        }
        if let Some(step) = self.spare(cx.stage, &cx.work, cx.spare, c, false)? {
            if matches!(step, Step::Retired(_)) {
                self.reconsider(cx.stage, Change::Returned);
            }
            return Ok(step);
        }
        let s = self.surface.as_mut().ok_or(INVALID)?;
        let mut retired = Vec::new();
        for slot in &mut self.slots {
            slot.collect(s, c, &mut retired)?;
        }
        // The scheduler may withdraw a render before the next renderer poll.
        // Its cells stay owned until every outstanding result has been consumed.
        if self.request.as_ref().is_some_and(Cancel::is_cancelled) {
            // A seek can abandon reclaim while its Close is still running.
            // Resolve the new batch against the post-destruction ledger.
            let mut draining = self
                .slots
                .iter()
                .any(|slot| matches!(slot.state, State::Releasing(_)));
            for &index in &self.active {
                let slot = self.slots.get_mut(index).ok_or(INVALID)?;
                slot.selected = None;
                draining |= slot.job.pending.is_some();
                match slot.state {
                    State::Admitting => slot.state = State::Vacant,
                    State::Reserved(id) => {
                        retired.push(id);
                        slot.state = State::Vacant;
                    }
                    _ => {}
                }
            }
            if !retired.is_empty() {
                self.reconsider(cx.stage, Change::Returned);
                return Ok(Step::Retired(retired));
            }
            if draining {
                return Ok(Step::Pending);
            }
            self.finish_wait(c);
            for &index in &self.active {
                self.slots.get_mut(index).ok_or(INVALID)?.active = None;
            }
            self.request = None;
            self.active.clear();
        }
        if !retired.is_empty() {
            self.reconsider(cx.stage, Change::Returned);
            return Ok(Step::Retired(retired));
        }
        match cx.work {
            Work::Render(token) if token.is_cancelled() => Ok(Step::Cancelled),
            Work::Render(token) => self.render(cx.stage, token, c),
            Work::Idle => self.prepare(cx.stage, c),
            _ => Ok(Step::Pending),
        }
    }
    fn reclaim(&mut self, cx: &mut Context<'_>) -> Result<Reclaim, EndReason> {
        let Work::Admitting(token) = cx.work else {
            return Err(INVALID);
        };
        let position = token.request.as_ref().ok_or(INVALID)?.frame.position_us;
        let c = &mut *cx.counters;
        self.surface.as_ref().ok_or(INVALID)?.graphics.check()?;
        if let Some(step) = self.spare(cx.stage, &cx.work, cx.spare, c, true)? {
            return match step {
                Step::WithdrawSpare => Ok(Reclaim::WithdrawSpare),
                Step::Retired(ids) => {
                    self.reconsider(cx.stage, Change::Returned);
                    Ok(Reclaim::Retired(ids))
                }
                _ => Err(INVALID),
            };
        }
        let s = self.surface.as_mut().ok_or(INVALID)?;
        let mut retired = Vec::new();
        let mut releasing = false;
        for slot in &mut self.slots {
            slot.collect(s, c, &mut retired)?;
            releasing |= matches!(slot.state, State::Releasing(_))
                || slot
                    .preparation
                    .as_ref()
                    .is_some_and(|p| !p.needed(slot.active));
        }
        if !retired.is_empty() {
            self.reconsider(cx.stage, Change::Returned);
            return Ok(Reclaim::Retired(retired));
        }
        if releasing || token.is_cancelled() {
            return Ok(Reclaim::Pending);
        }
        // Shed the unnecessary spare first. Then try one inactive binding
        // per denial, distant before nearby, lowest slot first within a tier.
        // Retry immediately after each return to avoid needless evictions.
        let horizon = cx.stage.policy.cut_lookahead_us();
        let victim = self
            .slots
            .iter_mut()
            .filter(|slot| slot.active.is_none() && matches!(slot.state, State::Bound(_)))
            .min_by_key(|slot| {
                horizon > 0
                    && slot
                        .schedule
                        .next_incoming(position)
                        .is_some_and(|(_, t)| t.saturating_sub(position) <= horizon)
            });
        let Some(slot) = victim else {
            return Ok(Reclaim::Retired(Vec::new()));
        };
        if slot.job.pending.is_some() {
            return Ok(Reclaim::Pending);
        }
        let State::Bound(binding) = std::mem::replace(&mut slot.state, State::Failed) else {
            return Err(INVALID);
        };
        drop(binding.import);
        slot.job.send(
            self.workers.get(slot.worker).ok_or(INVALID)?,
            binding.cursor.owner,
            Operation::Close,
            &Dispatch {
                state: &self.state,
                bell: self.bell.as_ref().ok_or(INVALID)?,
                cancel: token,
            },
        )?;
        slot.state = State::Releasing(binding.cursor.credit);
        Ok(Reclaim::Pending)
    }
    fn drain(
        &mut self,
        cancel: &Cancel,
        c: &mut DecoderCounters,
        revision: Option<Revision<'_>>,
    ) -> (Handover, Vec<EndReason>) {
        self.shutdown(c, revision.map(|r| (cancel, r)))
    }
}
impl Video {
    fn drain_jobs(&mut self, c: &mut DecoderCounters, failures: &mut Vec<EndReason>) {
        // The driver closes the scene scope before drain. Every pending
        // foreground job inherits that cancellation, including queued work.
        if let (Some(bell), Some(s)) = (&self.bell, &self.surface) {
            loop {
                bell.begin();
                let mut pending = false;
                for slot in &mut self.slots {
                    if let Some(p) = &mut slot.preparation {
                        if p.drain(c, failures) {
                            pending = true;
                        } else {
                            slot.preparation = None;
                        }
                    }
                    match slot.job.take(c) {
                        Some(Err(e)) => {
                            if slot.ahead.take().is_some() {
                                add(&mut c.ahead_failed, 1, &mut c.overflow);
                            }
                            failures.push(e);
                        }
                        Some(Ok((Outcome::Opened(input), _))) => {
                            if let State::Opening(cursor) =
                                std::mem::replace(&mut slot.state, State::Failed)
                            {
                                slot.state = State::Opened(cursor, input);
                            } else {
                                failures.push(INVALID);
                            }
                        }
                        Some(Ok((Outcome::Cancelled, _)))
                            if matches!(slot.state, State::Opening(_)) =>
                        {
                            slot.state = State::Vacant;
                        }
                        _ => {}
                    }
                    if slot.job.pending.is_none() && slot.ahead.take().is_some() {
                        add(&mut c.ahead_cancelled, 1, &mut c.overflow);
                    }
                    pending |= slot.job.pending.is_some();
                }
                if !pending {
                    break;
                }
                if let Err(e) = bell.wait(&s.clock, None) {
                    failures.push(EndReason::Internal(e));
                    break;
                }
            }
            s.flush(c);
        }
        self.finish_wait(c);
    }
}
impl Drop for Video {
    fn drop(&mut self) {
        if !self.workers.is_empty() {
            let _ = self.shutdown(&mut DecoderCounters::default(), None);
        }
    }
}
