//! Independent cut loan, validation, promotion and owner exchange.
use super::*;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Cut {
    first: i64,
    slot: usize,
    clip: usize,
}

pub(super) enum Change {
    Returned,
    Position(i64),
    Earliest(Cut),
}

enum Phase {
    LoanRequested,
    Opening(CursorBinding),
    Prepared(Binding),
    Promoting(Binding),
    Retiring(CreditId),
}
pub(super) struct Preparation {
    cut: Cut,
    cancel: Cancel,
    phase: Phase,
    spare: Spare,
}
pub(super) struct Spare {
    worker: usize,
    job: Job,
}
impl Spare {
    pub(super) fn new(worker: usize) -> Self {
        Self {
            worker,
            job: Job::default(),
        }
    }
    fn retire(
        &mut self,
        binding: Binding,
        workers: &[Worker],
        d: &Dispatch<'_>,
    ) -> Result<Phase, EndReason> {
        let cursor = binding.cursor;
        drop(binding.import);
        self.job.send(
            workers.get(self.worker).ok_or(INVALID)?,
            cursor.owner,
            Operation::Close,
            d,
        )?;
        Ok(Phase::Retiring(cursor.credit))
    }
}

impl Preparation {
    pub(super) fn needed(&self, active: Option<Active>) -> bool {
        active.is_some_and(|a| a.clip == self.cut.clip)
            && !self.cancel.is_cancelled()
            && !matches!(self.phase, Phase::LoanRequested | Phase::Retiring(_))
    }

    pub(super) fn drain(&mut self, c: &mut DecoderCounters, failures: &mut Vec<EndReason>) -> bool {
        if let Some(Err(e)) = self.spare.job.take(c) {
            if !matches!(self.phase, Phase::Retiring(_)) {
                add(&mut c.prepare_failed, 1, &mut c.overflow);
            }
            failures.push(e);
        } else if self.spare.job.pending.is_some() {
            return true;
        } else if !matches!(self.phase, Phase::Retiring(_)) {
            add(&mut c.prepare_cancelled, 1, &mut c.overflow);
        }
        false
    }
}
impl Slot {
    pub(super) fn promote(
        &mut self,
        workers: &[Worker],
        d: &Dispatch<'_>,
    ) -> Result<bool, EndReason> {
        let Some(mut p) = self.preparation.take() else {
            return Ok(false);
        };
        let needed = p.needed(self.active);
        // The outgoing cursor can still owe an obsolete successor. Only
        // exchange idle workers, with both addressed replies consumed.
        if needed && self.job.pending.is_none() {
            if let Phase::Prepared(binding) = p.phase {
                let time = self.active.ok_or(INVALID)?.time;
                p.spare.job.send(
                    workers.get(p.spare.worker).ok_or(INVALID)?,
                    binding.cursor.owner,
                    Operation::Decode(time),
                    &Dispatch {
                        cancel: &p.cancel,
                        ..*d
                    },
                )?;
                p.phase = Phase::Promoting(binding);
            }
        }
        self.preparation = Some(p);
        Ok(needed)
    }
}

impl Video {
    fn earliest(&self, stage: &Stage) -> Option<(Cut, &Cancel)> {
        let cancel = self
            .request
            .as_ref()
            .or(self.served.as_ref())
            .filter(|t| !t.is_cancelled())?;
        // Do not let a race between foreground opens decide which cut wins.
        if self.active.iter().any(|&i| {
            self.slots
                .get(i)
                .is_none_or(|s| s.selected.is_none() && !matches!(s.state, State::Decoding(_)))
        }) {
            return None;
        }
        let position = cancel.request.as_ref()?.frame.position_us;
        self.slots
            .iter()
            .enumerate()
            .filter_map(|(slot, s)| {
                if !s.exclusive {
                    return None;
                }
                let (State::Bound(b) | State::Decoding(b)) = &s.state else {
                    return None;
                };
                let incoming = s.schedule.incoming(position)?;
                let next = stage.snapshot.clips().get(incoming.index)?;
                let (clip, first) = if b
                    .cursor
                    .compatible(&next.source, *self.inputs.get(incoming.index)?)
                {
                    incoming.change?
                } else {
                    (incoming.index, incoming.first)
                };
                if first.saturating_sub(position) > stage.policy.cut_lookahead_us() {
                    return None;
                }
                Some(Cut { first, slot, clip })
            })
            .min()
            .map(|cut| (cut, cancel))
    }

    // A denial sticks until we return capacity, serve outside this
    // window or find another earliest eligible cut. A new token alone
    // (including a seek within the window) changes none of those facts.
    pub(super) fn reconsider(&mut self, stage: &Stage, change: Change) {
        if self.denied.is_some_and(|cut| match change {
            Change::Returned => true,
            Change::Earliest(next) => next != cut,
            Change::Position(position) => {
                position >= cut.first
                    || cut.first.saturating_sub(position) > stage.policy.cut_lookahead_us()
            }
        }) {
            self.denied = None;
        }
    }

    pub(super) fn prepare(
        &mut self,
        stage: &Stage,
        c: &mut DecoderCounters,
    ) -> Result<Step, EndReason> {
        if self.available_spare.is_none() {
            return Ok(Step::Pending);
        }
        let Some((cut, cancel)) = self.earliest(stage) else {
            return Ok(Step::Pending);
        };
        if self.denied == Some(cut) {
            return Ok(Step::Pending);
        }
        let cancel = cancel.clone();
        self.reconsider(stage, Change::Earliest(cut));
        let slot = self.slots.get_mut(cut.slot).ok_or(INVALID)?;
        slot.preparation = Some(Preparation {
            cut,
            cancel: cancel.clone(),
            phase: Phase::LoanRequested,
            spare: self.available_spare.take().ok_or(INVALID)?,
        });
        add(&mut c.prepare_requested, 1, &mut c.overflow);
        Ok(Step::Prepare {
            slot: u32::try_from(cut.slot).map_err(|_| StageError::Overflow)?,
            cancel,
        })
    }

    pub(super) fn spare(
        &mut self,
        stage: &Stage,
        work: &Work<'_>,
        answer: Option<Result<CreditId, Denial>>,
        c: &mut DecoderCounters,
        reclaim: bool,
    ) -> Result<Option<Step>, EndReason> {
        let Some((index, mut p)) = self
            .slots
            .iter_mut()
            .enumerate()
            .find_map(|(i, s)| Some((i, s.preparation.take()?)))
        else {
            return if answer.is_none() {
                Ok(None)
            } else {
                Err(INVALID)
            };
        };
        // A newly bound slot can introduce an earlier cut before publication.
        let superseded = self.earliest(stage).is_some_and(|(next, _)| next < p.cut);
        let slot = self.slots.get_mut(index).ok_or(INVALID)?;
        let worker = self.workers.get(p.spare.worker).ok_or(INVALID)?;
        let s = self.surface.as_mut().ok_or(INVALID)?;
        let parent = p.cancel.clone();
        let d = Dispatch {
            state: &self.state,
            bell: self.bell.as_ref().ok_or(INVALID)?,
            cancel: &parent,
        };
        let clip = stage.snapshot.clips().get(p.cut.clip).ok_or(INVALID)?;
        let position = match work {
            Work::Render(t) | Work::Admitting(t) => {
                Some(t.request.as_ref().ok_or(INVALID)?.frame.position_us)
            }
            _ => None,
        };
        let interrupted = parent.is_cancelled();
        let mut obsolete = interrupted
            || superseded
            || position.is_some_and(|t| t >= clip.interval.end)
            || (reclaim && !p.needed(slot.active));
        let mut step = None;
        if matches!(p.phase, Phase::LoanRequested) {
            let missed = obsolete || position.is_some_and(|t| t >= p.cut.first);
            match answer {
                Some(Err(_)) => {
                    self.denied = Some(p.cut);
                    add(&mut c.prepare_denied, 1, &mut c.overflow);
                    self.available_spare = Some(p.spare);
                    return Ok(None);
                }
                Some(Ok(id)) if missed => {
                    add(&mut c.prepare_cancelled, 1, &mut c.overflow);
                    self.available_spare = Some(p.spare);
                    return Ok(Some(Step::Retired(vec![id])));
                }
                Some(Ok(credit)) => {
                    let input = *self.inputs.get(p.cut.clip).ok_or(INVALID)?;
                    let cursor = CursorBinding::open(
                        &mut p.spare.job,
                        worker,
                        &clip.source,
                        self.open_context.as_ref().ok_or(INVALID)?,
                        input,
                        credit,
                        &d,
                    )?;
                    p.phase = Phase::Opening(cursor);
                }
                None if missed => {
                    // Ingress interruption also withdraws the loop's question.
                    add(&mut c.prepare_cancelled, 1, &mut c.overflow);
                    self.available_spare = Some(p.spare);
                    return Ok((!interrupted).then_some(Step::WithdrawSpare));
                }
                None => {}
            }
        } else if answer.is_some() {
            return Err(INVALID);
        }
        if obsolete && !matches!(p.phase, Phase::Retiring(_)) {
            if let Some(token) = p.spare.job.pending.as_ref().filter(|t| !t.is_cancelled()) {
                token.interrupt_job();
            }
        }
        if let Some(result) = p.spare.job.take(c) {
            let (outcome, cancelled) = result.inspect_err(|_| {
                if !matches!(p.phase, Phase::Retiring(_)) {
                    add(&mut c.prepare_failed, 1, &mut c.overflow);
                }
            })?;
            obsolete |= cancelled;
            p.phase = match (p.phase, outcome) {
                (Phase::Opening(cursor), Outcome::Cancelled) => {
                    add(&mut c.prepare_cancelled, 1, &mut c.overflow);
                    self.available_spare = Some(p.spare);
                    return Ok(Some(Step::Retired(vec![cursor.credit])));
                }
                (Phase::Opening(cursor), Outcome::Opened(input)) => {
                    add(&mut c.opens, 1, &mut c.overflow);
                    let binding = cursor
                        .bind(s, input)
                        .inspect_err(|_| add(&mut c.prepare_failed, 1, &mut c.overflow))?;
                    add(&mut c.prepare_opened, 1, &mut c.overflow);
                    Phase::Prepared(binding)
                }
                (Phase::Promoting(mut binding), Outcome::Frame(frame)) if !cancelled => {
                    let active = slot.active.ok_or(INVALID)?;
                    let selection = binding
                        .select(s, active, frame, false)
                        .inspect_err(|_| add(&mut c.prepare_failed, 1, &mut c.overflow))?;
                    s.submit_uploads()
                        .inspect_err(|_| add(&mut c.prepare_failed, 1, &mut c.overflow))?;
                    // Submission and keyed import can both deliver a seek.
                    if parent.is_cancelled() {
                        obsolete = true;
                        Phase::Prepared(binding)
                    } else {
                        slot.selected = selection;
                        let incoming = binding.cursor.credit;
                        let outgoing = slot.worker;
                        let State::Bound(old) = slot.install(p.spare.worker, binding) else {
                            return Err(INVALID);
                        };
                        p.spare.worker = outgoing;
                        let displaced = old.cursor.credit;
                        step = Some(Step::Promoted {
                            incoming,
                            displaced,
                        });
                        add(&mut c.prepare_promoted, 1, &mut c.overflow);
                        p.spare.retire(old, &self.workers, &d)?
                    }
                }
                (Phase::Promoting(binding), Outcome::Frame(_) | Outcome::Cancelled)
                    if cancelled =>
                {
                    Phase::Prepared(binding)
                }
                (Phase::Retiring(id), Outcome::Closed) => {
                    add(&mut c.closes, 1, &mut c.overflow);
                    self.available_spare = Some(p.spare);
                    return Ok(Some(Step::Retired(vec![id])));
                }
                _ => return Err(INVALID),
            };
        }
        if obsolete || parent.is_cancelled() {
            if let Phase::Prepared(binding) = p.phase {
                p.phase = p.spare.retire(binding, &self.workers, &d)?;
                add(&mut c.prepare_cancelled, 1, &mut c.overflow);
            }
        }
        slot.preparation = Some(p);
        Ok(step)
    }
}
