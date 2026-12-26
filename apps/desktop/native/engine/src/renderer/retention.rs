//! Revision proposals, owner selection and the transfer between scene lifetimes.
use super::*;

struct Retained {
    slot: usize,
    worker: usize,
    cursor: CursorBinding,
    input: Input,
}

#[derive(Default)]
pub(crate) struct Handover {
    pub(crate) stills: weftcut_video::compositor::Stills,
    pub(super) workers: Vec<Worker>,
    bindings: Vec<Retained>,
}
impl Handover {
    pub(crate) fn credits(&self) -> impl Iterator<Item = CreditId> + '_ {
        self.bindings.iter().map(|b| b.cursor.credit)
    }
    pub(super) fn bind(&mut self, video: &mut Video) -> Result<(), EndReason> {
        for b in self.bindings.drain(..) {
            let binding = b
                .cursor
                .bind(video.surface.as_mut().ok_or(INVALID)?, b.input)?;
            let slot = video.slots.get_mut(b.slot).ok_or(INVALID)?;
            if !matches!(slot.install(b.worker, binding), State::Vacant) {
                return Err(INVALID);
            }
        }
        Ok(())
    }
    pub(crate) fn stop(mut self, c: &mut DecoderCounters) -> Vec<EndReason> {
        self.bindings.clear();
        let mut failures = Vec::new();
        stop(&mut self.workers, c, &mut failures);
        failures
    }
}

fn stop(workers: &mut Vec<Worker>, c: &mut DecoderCounters, failures: &mut Vec<EndReason>) {
    c.peak_owners = c
        .peak_owners
        .max(u64::try_from(workers.len()).unwrap_or(u64::MAX));
    for worker in workers.iter_mut() {
        worker.close();
    }
    for mut worker in workers.drain(..) {
        failures.extend(worker.stop().into_iter().map(EndReason::DecoderOwnerLost));
        worker.account(c);
    }
    c.active_owners = 0;
}

impl Slot {
    fn cursor(&self) -> Option<&CursorBinding> {
        match &self.state {
            State::Opening(cursor) | State::Opened(cursor, _) => Some(cursor),
            State::Bound(b) | State::Decoding(b) => Some(&b.cursor),
            _ => None,
        }
    }
}

impl Video {
    // Match any grid-reachable placement by full source and input requirements
    // on the same device (including its LUID) and output format. Settle all
    // aligned matches before relocating any cursor, so an earlier slot cannot
    // steal a later slot's position in the same source. Within each pass
    // prefer visible clips, then lower slots, then timeline order.
    //
    // The owner incarnation identifies the cursor. Its credit is fixed at Open
    // and can be reused only with a new incarnation. After a clean drain take
    // still-bound, approved proposals in plan order up to the active limit.
    // Once all threads are taken, only cursors on those workers can follow.
    pub(super) fn proposals(
        &self,
        previous: &Video,
        stage: &Stage,
        position: i64,
        plan: &mut Plan,
    ) -> Result<(), EndReason> {
        let graphics = self.state.graphics.get().ok_or(INVALID)?;
        let prior = previous.surface.as_ref().ok_or(INVALID)?;
        if !Rc::ptr_eq(graphics, &prior.graphics) || prior.gpu.output() != stage.output {
            return Ok(());
        }
        let snapshot = &stage.snapshot;
        let position = snapshot.grid().nearest(position).position_us;
        let mut matches = Vec::<(bool, RetainedCredit)>::new();
        matches
            .try_reserve_exact(self.slots.len().min(previous.slots.len()))
            .map_err(|_| StageError::Allocation)?;
        for aligned in [true, false] {
            for visible in [true, false] {
                for (index, slot) in self.slots.iter().enumerate() {
                    let destination = u32::try_from(index).map_err(|_| StageError::Overflow)?;
                    if matches.iter().any(|(_, r)| r.slot == destination) {
                        continue;
                    }
                    let candidates = if aligned {
                        let Some(old) = previous.slots.get(index) else {
                            continue;
                        };
                        std::slice::from_ref(old)
                    } else {
                        previous.slots.as_slice()
                    };
                    for placement in &slot.schedule.0 {
                        let clip = snapshot.clips().get(placement.index).ok_or(INVALID)?;
                        if clip.interval.contains(&position) != visible {
                            continue;
                        }
                        let input = *plan.inputs.get(placement.index).ok_or(INVALID)?;
                        let found = candidates.iter().filter_map(Slot::cursor).find(|cursor| {
                            cursor.compatible(&clip.source, input)
                                && !matches.iter().any(|(_, r)| r.owner == cursor.owner)
                        });
                        if let Some(cursor) = found {
                            matches.push((
                                visible,
                                RetainedCredit {
                                    slot: destination,
                                    credit: cursor.credit,
                                    owner: cursor.owner,
                                },
                            ));
                            break;
                        }
                    }
                }
            }
        }
        // A relocated cursor can still win a smaller grant or a prefix approval.
        matches.sort_unstable_by_key(|(visible, r)| (!visible, r.slot));
        plan.retained
            .try_reserve_exact(matches.len())
            .map_err(|_| StageError::Allocation)?;
        plan.retained.extend(matches.into_iter().map(|(_, r)| r));
        Ok(())
    }

    fn transfer(
        &mut self,
        cancel: &Cancel,
        revision: Revision<'_>,
        c: &mut DecoderCounters,
        failures: &mut Vec<EndReason>,
    ) -> Result<Handover, EndReason> {
        let threads = usize::try_from(revision.threads).map_err(|_| StageError::Overflow)?;
        let limit = usize::try_from(revision.limit).map_err(|_| StageError::Overflow)?;
        let mut keep = Handover::default();
        let mut workers = Vec::new();
        let capacity = revision.accepted.len().min(limit);
        keep.bindings
            .try_reserve_exact(capacity)
            .map_err(|_| StageError::Allocation)?;
        workers
            .try_reserve_exact(capacity.min(threads))
            .map_err(|_| StageError::Allocation)?;
        for proposal in revision.proposed {
            if keep.bindings.len() == limit {
                break;
            }
            if !revision.accepted.contains(&proposal.credit) {
                continue;
            }
            let Some(slot) = self.slots.iter_mut().find(|s| {
                s.cursor()
                    .is_some_and(|cursor| cursor.owner == proposal.owner)
            }) else {
                continue;
            };
            if !workers.contains(&slot.worker) {
                if workers.len() == threads {
                    continue;
                }
                workers.push(slot.worker);
            }
            let (cursor, input) = match std::mem::replace(&mut slot.state, State::Vacant) {
                State::Bound(b) | State::Decoding(b) => (b.cursor, b.input),
                State::Opened(cursor, input) => (cursor, input),
                _ => return Err(INVALID),
            };
            keep.bindings.push(Retained {
                slot: usize::try_from(proposal.slot).map_err(|_| StageError::Overflow)?,
                worker: slot.worker,
                cursor,
                input,
            });
        }
        if workers.is_empty() {
            return Ok(keep);
        }

        // A successful Open racing cancellation left a cursor in the
        // thread's table even if the replacement declined it.
        let mut closing = false;
        for slot in &mut self.slots {
            if !workers.contains(&slot.worker) {
                continue;
            }
            let owner = match std::mem::replace(&mut slot.state, State::Vacant) {
                State::Opened(cursor, _) => cursor.owner,
                State::Bound(b) | State::Decoding(b) => b.cursor.owner,
                State::Discard(owner) => owner,
                _ => continue,
            };
            slot.job.send(
                self.workers.get(slot.worker).ok_or(INVALID)?,
                owner,
                Operation::Close,
                &Dispatch {
                    state: &self.state,
                    bell: self.bell.as_ref().ok_or(INVALID)?,
                    cancel,
                },
            )?;
            closing = true;
        }
        if closing {
            self.drain_jobs(c, failures);
            if !failures.is_empty() {
                return Ok(Handover::default());
            }
        }
        keep.workers
            .try_reserve_exact(workers.len())
            .map_err(|_| StageError::Allocation)?;
        workers.sort_unstable();
        for binding in &mut keep.bindings {
            binding.worker = workers
                .binary_search(&binding.worker)
                .map_err(|_| INVALID)?;
        }
        let mut retiring = Vec::new();
        retiring
            .try_reserve_exact(self.workers.len().saturating_sub(workers.len()))
            .map_err(|_| StageError::Allocation)?;
        for (index, worker) in self.workers.drain(..).enumerate() {
            if workers.binary_search(&index).is_ok() {
                worker.account(c);
                keep.workers.push(worker);
            } else {
                retiring.push(worker);
            }
        }
        self.workers = retiring;
        Ok(keep)
    }

    pub(super) fn shutdown(
        &mut self,
        c: &mut DecoderCounters,
        revision: Option<(&Cancel, Revision<'_>)>,
    ) -> (Handover, Vec<EndReason>) {
        let mut failures = Vec::new();
        self.drain_jobs(c, &mut failures);
        // Owner totals include opens rejected during descriptor validation
        // and work completed during drain. Sample each surviving worker once
        // here and each retiring worker after its destructors have run.
        c.opens = 0;
        c.closes = 0;
        let mut handover = Handover::default();
        if let Some((cancel, revision)) = revision.filter(|_| failures.is_empty()) {
            match self.transfer(cancel, revision, c, &mut failures) {
                Ok(ready) => handover = ready,
                Err(e) => failures.push(e),
            }
        }
        self.slots.clear();
        stop(&mut self.workers, c, &mut failures);
        if failures.is_empty() {
            if let Some(s) = &mut self.surface {
                match s.graphics.render(s.gpu.take_stills(s.gpu_timeout())) {
                    Ok(stills) => handover.stills = stills,
                    Err(e) => failures.push(e),
                }
            }
        }
        (handover, failures)
    }
}
