//! Scene-local slots and foreground dispatch on the producer.
use super::{
    owner::{self, Operation, Outcome, Worker},
    *,
};
use std::{
    cell::{Cell as Value, OnceCell},
    ops::Range,
    rc::Rc,
    sync::atomic::AtomicU64,
};
use video::{Graphics, Surface};
use weftcut_video::compositor::PlaneInput;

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
    first: Option<i64>,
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
        let near = grid.nearest(interval.start);
        let first = if near.position_us < interval.start {
            near.index.checked_add(1).and_then(|i| grid.frame(i))
        } else {
            Some(near)
        };
        self.0.try_reserve(1).map_err(|_| StageError::Allocation)?;
        self.0.push(Incoming {
            index,
            start: interval.start,
            first: first
                .map(|f| f.position_us)
                .filter(|t| interval.contains(t)),
        });
        Ok(())
    }
    fn sort(&mut self) {
        self.0.sort_unstable_by_key(|c| c.start);
    }
    #[allow(dead_code)]
    fn next_incoming(&self, after: i64) -> Option<(usize, i64)> {
        let next = self.0.partition_point(|c| c.start <= after);
        self.0
            .iter()
            .skip(next)
            .find_map(|c| Some((c.index, c.first?)))
    }
}
#[cfg(test)]
#[path = "schedule_tests.rs"]
mod tests;

enum Import {
    Planes(PlaneInput),
    #[cfg(windows)]
    Shared {
        texture: wgpu::Texture,
        copy: video::interop::SlotCopy,
    },
}
impl Import {
    fn bind(s: &mut Surface, input: Input, source: &Source) -> Result<Self, EndReason> {
        #[cfg(not(windows))]
        let _ = source;
        match input {
            Input::Planes(d) => s.graphics.render(s.gpu.plane_input(d)).map(Self::Planes),
            #[cfg(windows)]
            input @ Input::Shared { .. } => video::interop::import(s, input, source)
                .map(|(texture, copy)| Self::Shared { texture, copy }),
        }
    }
    fn upload(&self, s: &Surface, pixels: Pixels) -> Result<(), EndReason> {
        match (self, pixels) {
            (Self::Planes(input), Pixels::Planes(data)) => {
                s.graphics.render(s.gpu.upload(input, &data))
            }
            #[cfg(windows)]
            (Self::Shared { copy, .. }, Pixels::Shared) => s.graphics.render(copy.copy(s)),
            #[cfg(windows)]
            _ => Err(INVALID),
        }
    }
    fn texture(&self) -> &wgpu::Texture {
        match self {
            Self::Planes(p) => p.texture(),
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
struct Binding {
    cursor: CursorBinding,
    import: Import,
    // Scoped to this cursor incarnation. A new binding always starts empty.
    imported: Option<ContentId>,
}
enum State {
    Vacant,
    Admitting,
    Reserved(CreditId),
    Opening(CursorBinding),
    Bound(Binding),
    Decoding(Binding, Active),
    Closing(CreditId),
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
    state: State,
    job: Job,
    selected: Option<Selection>,
}
#[derive(Clone, Copy)]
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
    fn collect(
        &mut self,
        s: &mut Surface,
        c: &mut DecoderCounters,
        retired: &mut Vec<CreditId>,
    ) -> Result<(), EndReason> {
        let Some(reply) = self.job.take(c) else {
            return Ok(());
        };
        let state = std::mem::replace(&mut self.state, State::Failed);
        let (outcome, obsolete) = reply?;
        self.state = match (state, outcome) {
            (State::Opening(cursor), Outcome::Opened(input)) => {
                add(&mut c.opens, 1, &mut c.overflow);
                let import = Import::bind(s, input, &cursor.source)?;
                State::Bound(Binding {
                    cursor,
                    import,
                    imported: None,
                })
            }
            (State::Opening(cursor), Outcome::Cancelled) => {
                retired.push(cursor.credit);
                State::Vacant
            }
            (State::Decoding(binding, _), Outcome::Cancelled) => State::Bound(binding),
            (State::Decoding(mut binding, active), Outcome::Frame(frame)) => {
                // A shared materialization must be ordered behind the import,
                // even when the request was superseded while the owner ran.
                let shared = !matches!(frame.pixels, Pixels::Planes(_));
                if (!obsolete || shared) && binding.imported != Some(frame.content) {
                    binding.import.upload(s, frame.pixels)?;
                    binding.imported = Some(frame.content);
                }
                if !obsolete {
                    self.selected = Some(Selection {
                        clip_index: u32::try_from(active.clip).map_err(|_| StageError::Overflow)?,
                        slot: u32::try_from(active.slot).map_err(|_| StageError::Overflow)?,
                        owner: binding.cursor.owner,
                        requested_source_us: active.time,
                        pts_us: frame.pts_us,
                        duration_us: frame.duration_us,
                    });
                }
                State::Bound(binding)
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
        input: InputRequirements,
        d: &Dispatch<'_>,
    ) -> Result<(), EndReason> {
        if self.selected.is_some() || self.job.pending.is_some() {
            return Ok(());
        }
        let state = std::mem::replace(&mut self.state, State::Failed);
        self.state = match state {
            State::Reserved(credit) => {
                let owner = d.state.owner()?;
                let source = Arc::new(source.clone());
                self.job
                    .send(worker, owner, Operation::Open(source.clone(), input), d)?;
                State::Opening(CursorBinding {
                    source,
                    owner,
                    credit,
                    input,
                })
            }
            State::Bound(binding)
                if *binding.cursor.source == *source && binding.cursor.input == input =>
            {
                self.job.send(
                    worker,
                    binding.cursor.owner,
                    Operation::Decode(active.time),
                    d,
                )?;
                State::Decoding(binding, active)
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
    slots: Vec<Slot>,
    workers: Vec<Worker>,
    inputs: Arc<Vec<InputRequirements>>,
    bell: Option<Arc<wake::Bell>>,
    active: Vec<Active>,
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
    fn schedule(&mut self, setup: &Setup<'_>) -> Result<(), EndReason> {
        let plan = setup.plan;
        let threads = usize::try_from(setup.decoder_threads).map_err(|_| StageError::Overflow)?;
        let mut load = vec![0u64; threads];
        self.slots
            .try_reserve_exact(plan.slots.len())
            .map_err(|_| StageError::Allocation)?;
        for demand in &plan.slots {
            let (worker, area) = load
                .iter_mut()
                .enumerate()
                .min_by_key(|(_, a)| **a)
                .ok_or(INVALID)?;
            *area = area
                .checked_add(demand.coded_pixels)
                .ok_or(StageError::Overflow)?;
            self.slots.push(Slot {
                schedule: Default::default(),
                worker,
                state: State::Vacant,
                job: Job::default(),
                selected: None,
            });
        }
        let snapshot = &setup.stage.snapshot;
        for (index, clip) in snapshot.clips().iter().enumerate() {
            self.slots
                .get_mut(clip.slot)
                .ok_or(INVALID)?
                .schedule
                .push(index, clip.interval.clone(), snapshot.grid())?;
        }
        let mut counts = vec![0usize; threads];
        for slot in &mut self.slots {
            slot.schedule.sort();
            let count = counts.get_mut(slot.worker).ok_or(INVALID)?;
            *count = count.checked_add(1).ok_or(StageError::Overflow)?;
        }
        self.workers
            .try_reserve_exact(threads)
            .map_err(|_| StageError::Allocation)?;
        for count in counts {
            if setup.cancel.is_cancelled() {
                break;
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
    fn resolve(&mut self, snapshot: &Snapshot, token: &Cancel) -> Result<Option<Step>, EndReason> {
        let position = token.request.as_ref().ok_or(INVALID)?.frame.position_us;
        self.active.clear();
        let mut missing = Vec::new();
        for (clip, c, time) in snapshot.active(position) {
            let slot = self.slots.get_mut(c.slot).ok_or(INVALID)?;
            if matches!(slot.state, State::Vacant) {
                missing.push(u32::try_from(c.slot).map_err(|_| StageError::Overflow)?);
                slot.state = State::Admitting;
            }
            self.active.push(Active {
                slot: c.slot,
                clip,
                time,
            });
        }
        self.request = Some(token.clone());
        Ok((!missing.is_empty()).then_some(Step::Need { slots: missing }))
    }
    fn accept(&mut self, credits: &[CreditId]) -> Result<(), EndReason> {
        let mut credits = credits.iter();
        for a in &self.active {
            let slot = self.slots.get_mut(a.slot).ok_or(INVALID)?;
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
            if let Some(step) = self.resolve(snapshot, token)? {
                return Ok(step);
            }
        }
        let d = Dispatch {
            state: &self.state,
            bell: self.bell.as_ref().ok_or(INVALID)?,
            cancel: token,
        };
        let mut pending = false;
        for &a in &self.active {
            if token.is_cancelled() {
                return Ok(Step::Cancelled);
            }
            let slot = self.slots.get_mut(a.slot).ok_or(INVALID)?;
            let source = &snapshot.clips().get(a.clip).ok_or(INVALID)?.source;
            let input = *self.inputs.get(a.clip).ok_or(INVALID)?;
            slot.start(
                self.workers.get(slot.worker).ok_or(INVALID)?,
                a,
                source,
                input,
                &d,
            )?;
            pending |= slot.job.pending.is_some();
        }
        if pending {
            self.waiting.get_or_insert_with(|| token.clock().now_us());
            return Ok(Step::Pending);
        }
        self.finish_wait(c);
        let selection = Arc::get_mut(&mut self.selections).ok_or(INVALID)?;
        selection.clear();
        for a in &self.active {
            selection.push(
                self.slots
                    .get_mut(a.slot)
                    .and_then(|s| s.selected.take())
                    .ok_or(INVALID)?,
            );
        }
        self.request = None;
        self.active.clear();
        if token.is_cancelled() {
            return Ok(Step::Cancelled);
        }
        let s = self.surface.as_mut().ok_or(INVALID)?;
        let start = s.clock.now_us();
        let position = token.request.as_ref().ok_or(INVALID)?.frame.position_us;
        let result = s.gpu.draw(snapshot, position, |index| {
            let slot = self.slots.get(snapshot.clips().get(index)?.slot)?;
            let State::Bound(binding) = &slot.state else {
                return None;
            };
            Some(binding.import.texture())
        });
        add(
            &mut c.draw_wait_total_us,
            s.clock.now_us().saturating_sub(start),
            &mut c.overflow,
        );
        s.graphics.render(result)?;
        if token.is_cancelled() {
            return Ok(Step::Cancelled);
        }
        Ok(Step::Complete(self.selections.clone()))
    }
}
impl Renderer for Video {
    fn preflight(
        &mut self,
        stage: &Stage,
        _: &Plan,
        bell: &Arc<wake::Bell>,
    ) -> Result<(), EndReason> {
        if self.state.graphics.get().is_none() {
            let gpu = Graphics::new(stage.adapter, bell)?;
            self.state.graphics.set(Rc::new(gpu)).map_err(|_| INVALID)?;
        }
        self.state.graphics.get().ok_or(INVALID)?.preflight(stage)
    }
    fn configure(&mut self, setup: Setup<'_>) -> Result<(), EndReason> {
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
        self.surface = Some(
            self.state
                .graphics
                .get()
                .ok_or(INVALID)?
                .configure(setup.stage, setup.cancel.clock().clone())?,
        );
        self.schedule(&setup)
    }
    fn target(&self) -> Target<'_> {
        Target::new(self.surface.as_ref())
    }
    fn poll(&mut self, cx: &mut Context<'_>) -> Result<Step, EndReason> {
        let c = &mut *cx.counters;
        let s = self.surface.as_mut().ok_or(INVALID)?;
        s.graphics.check()?;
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
        let s = self.surface.as_mut().ok_or(INVALID)?;
        let mut retired = Vec::new();
        for a in &self.active {
            self.slots
                .get_mut(a.slot)
                .ok_or(INVALID)?
                .collect(s, c, &mut retired)?;
        }
        // The scheduler may withdraw a render before the next renderer poll.
        // Its cells stay owned until every outstanding result has been consumed.
        if self.request.as_ref().is_some_and(Cancel::is_cancelled) {
            let mut draining = false;
            for a in &self.active {
                let slot = self.slots.get_mut(a.slot).ok_or(INVALID)?;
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
                return Ok(Step::Retired(retired));
            }
            if draining {
                return Ok(Step::Pending);
            }
            self.finish_wait(c);
            self.request = None;
            self.active.clear();
        }
        if !retired.is_empty() {
            return Ok(Step::Retired(retired));
        }
        match cx.work {
            Work::Render(token) if token.is_cancelled() => Ok(Step::Cancelled),
            Work::Render(token) => self.render(cx.stage, token, c),
            _ => Ok(Step::Pending),
        }
    }
    fn drain(&mut self, _: &Cancel, c: &mut DecoderCounters) -> Vec<EndReason> {
        self.shutdown(c)
    }
}
impl Video {
    fn shutdown(&mut self, c: &mut DecoderCounters) -> Vec<EndReason> {
        let mut failures = Vec::new();
        // The driver closes the scene scope before drain. Every pending
        // foreground job inherits that cancellation, including queued work.
        if let (Some(bell), Some(s)) = (&self.bell, &self.surface) {
            loop {
                bell.begin();
                let mut pending = false;
                for slot in &mut self.slots {
                    if let Some(Err(e)) = slot.job.take(c) {
                        failures.push(e);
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
        self.slots.clear();
        for worker in &mut self.workers {
            worker.close();
        }
        c.peak_owners = c
            .peak_owners
            .max(u64::try_from(self.workers.len()).unwrap_or(u64::MAX));
        // Join supplies the authoritative lifetime counts, including opens
        // rejected during descriptor validation and jobs completed during drain.
        c.opens = 0;
        c.closes = 0;
        for worker in &mut self.workers {
            let (opens, closes, lost) = worker.stop();
            add(&mut c.closes, closes, &mut c.overflow);
            add(&mut c.opens, opens, &mut c.overflow);
            for owner in lost {
                failures.push(EndReason::DecoderOwnerLost(owner));
            }
        }
        self.workers.clear();
        c.active_owners = 0;
        failures
    }
}
impl Drop for Video {
    fn drop(&mut self) {
        if !self.workers.is_empty() {
            let _ = self.shutdown(&mut DecoderCounters::default());
        }
    }
}
