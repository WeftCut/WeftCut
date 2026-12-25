//! Producer callbacks. Queue acceptance is independent of pipe progress.

use super::*;

type Address = (U, w::Scope);

// An engine cell can close after the reader takes its Reply and before
// answer reaches the cell. Keep the last address per lane on the producer.
pub(super) struct Governor<'a> {
    desk: &'a Desk,
    plan: Option<Address>,
    foreground: Option<Address>,
    spare: Option<Address>,
}

impl<'a> Governor<'a> {
    pub fn new(desk: &'a Desk) -> Self {
        Self {
            desk,
            plan: None,
            foreground: None,
            spare: None,
        }
    }
}

fn missing() -> e::HostError {
    e::HostError("missing stage ownership".into())
}

impl e::Governor for Governor<'_> {
    type Binding = convert::Binding;
    fn plan(
        &mut self,
        p: &e::Plan,
        reply: e::Reply<e::Grant<Self::Binding>>,
    ) -> Result<(), e::HostError> {
        let d = self.desk;
        #[cfg(test)]
        (d.probe)(Point::Quoting);
        let (scope, command, dict) = {
            let mut b = d.lock();
            let a = b.candidate.as_mut().ok_or_else(missing)?;
            (a.scope, a.command, a.dictionary.take().ok_or_else(missing)?)
        };
        let request = U(reply.id().get());
        let quote = dict.planned(scope, command, request, p).map_err(|v| {
            d.stop(Ending::Protocol(v));
            e::HostError(format!("{v:?}"))
        })?;
        let pending = quote.binding_quote();
        {
            let mut b = d.lock();
            b.questions.insert(request, Question::Plan(pending, reply));
        }
        self.plan = Some((request, scope));
        d.send(quote)
    }

    fn picture(&mut self, demand: e::PictureDemand, reply: e::PictureReply) {
        let pixels = self
            .desk
            .lock()
            .attempts()
            .find(|a| a.handle.id == demand.session)
            .and_then(|a| a.capture.get(&U(demand.key)))
            .map(|(_, bytes)| bytes.clone())
            .ok_or_else(|| "missing stage picture".to_owned());
        let _ = reply.answer(pixels);
    }

    fn capacity(
        &mut self,
        q: &e::CapacityDemand,
        reply: e::Reply<e::CapacityDecision>,
    ) -> Result<(), e::HostError> {
        let request = U(q.id.get());
        let scope = {
            let mut b = self.desk.lock();
            let scope = b.active.as_ref().ok_or_else(missing)?.scope;
            b.questions.insert(request, Question::Capacity(reply));
            scope
        };
        let lane = if q.spare {
            &mut self.spare
        } else {
            &mut self.foreground
        };
        *lane = Some((request, scope));
        self.desk.send(w::Capacity {
            scope,
            request,
            plan: U(q.plan.get()),
            spare: q.spare,
            slots: convert::slots(&q.slots),
        })
    }

    fn withdrawn(&mut self, id: e::AdmissionId) {
        #[cfg(test)]
        (self.desk.probe)(Point::Withdrawing);
        let request = U(id.get());
        self.desk.lock().questions.remove(&request);
        let Some((_, scope)) = [self.plan, self.foreground, self.spare]
            .into_iter()
            .flatten()
            .find(|(n, _)| *n == request)
        else {
            return self.desk.stop(Ending::Protocol(w::Violation::Answer));
        };
        let kind = if self.plan == Some((request, scope)) {
            w::Question::Plan
        } else {
            w::Question::Capacity
        };
        let _ = self.desk.send(w::Withdrawn {
            scope,
            request,
            kind,
        });
    }

    fn retired(&mut self, ids: &[e::CreditId]) {
        // Transfer occurs in the old finalizer. The candidate can retire
        // inherited credits before Ready only after the old Ended.
        let scope = {
            let b = self.desk.lock();
            b.active.as_ref().or(b.candidate.as_ref()).map(|a| a.scope)
        };
        let Some(scope) = scope else {
            return self.desk.stop(Ending::Protocol(w::Violation::Credits));
        };
        let _ = self.desk.send(w::Retired {
            scope,
            credits: ids.iter().map(|i| U(i.get())).collect(),
            fixed_reservations: vec![],
        });
    }
}

pub(super) struct Reports<'a> {
    desk: &'a Desk,
    last: Option<u64>,
    sequence: u64,
}

impl<'a> Reports<'a> {
    pub fn new(desk: &'a Desk) -> Self {
        Self {
            desk,
            last: None,
            sequence: 0,
        }
    }
    fn broken(&self) {
        self.desk.stop(Ending::Protocol(w::Violation::Graph))
    }
}

impl e::Reports for Reports<'_> {
    fn ready(&mut self, r: e::ReadyInfo) {
        #[cfg(test)]
        (self.desk.probe)(Point::Ready);
        self.last = None;
        self.sequence = 0;
        let ready = {
            let mut b = self.desk.lock();
            b.active = b.candidate.take();
            b.active
                .as_ref()
                .filter(|a| a.handle.id == r.session)
                .and_then(|a| {
                    let g = a.grant.as_ref()?;
                    Some(w::Ready {
                        scope: a.scope,
                        command: a.command,
                        plan: g.plan,
                        output_set: U(r.set.get()),
                        output_count: g.count,
                        decoder_threads: g.threads,
                        delivery: self.desk.config.delivery,
                    })
                })
        };
        let Some(ready) = ready else {
            return self.broken();
        };
        let _ = self.desk.send(ready);
    }

    fn source_failed(&mut self, session: e::SessionId, failure: &e::SourceFailure) -> bool {
        if failure.decode_path != e::DecodePath::D3d11va {
            return false;
        }
        let scope = self
            .desk
            .lock()
            .active
            .as_ref()
            .filter(|a| a.handle.id == session && !a.stopping)
            .map(|a| a.scope);
        let (Some(scope), Ok(source)) = (scope, convert::source_failure(failure)) else {
            return false;
        };
        self.desk.send(w::SourceFailed { scope, source }).is_ok()
    }

    fn progress(&mut self, r: &e::SessionReport) {
        let now = self.desk.clock.now_us();
        if self
            .last
            .is_some_and(|t| now.saturating_sub(t) < self.desk.config.progress_us)
        {
            return;
        }
        let Some(sequence) = self.sequence.checked_add(1) else {
            return self.broken();
        };
        let active = self
            .desk
            .lock()
            .active
            .as_ref()
            .filter(|a| a.handle.id == r.session)
            .map(|a| (a.scope, a.latest.clone(), a.published));
        let Some((scope, last_observation, last_publication)) = active else {
            return self.broken();
        };
        self.sequence = sequence;
        self.last = Some(now);
        let _ = self.desk.send(w::Progress {
            scope,
            report_sequence: U(sequence),
            at_us: U(now),
            counters: convert::counters(&r.counters),
            last_observation,
            last_publication,
        });
    }

    fn refused(&mut self, r: &e::StageRefusal) {
        #[cfg(test)]
        (self.desk.probe)(Point::Refusing);
        let address = {
            let b = self.desk.lock();
            b.candidate
                .as_ref()
                .filter(|a| a.handle.id == r.session)
                .map(|a| {
                    (
                        a.command,
                        a.scope,
                        b.usable(),
                        a.grant.as_ref().and_then(|g| g.invalid.clone()),
                    )
                })
        };
        let Some((command, scope, previous_scene_usable, invalid)) = address else {
            return self.broken();
        };
        let _ = match &r.reason {
            e::EndReason::InvalidStage(err) => self.desk.send(w::Invalid {
                command,
                scope,
                previous_scene_usable,
                error: invalid
                    .map(w::Invalidity::Host)
                    .unwrap_or_else(|| w::Invalidity::Engine(convert::stage_error(*err))),
            }),
            other => match convert::reason(other) {
                Ok(reason) => self.desk.send(w::Refused {
                    command,
                    scope,
                    previous_scene_usable,
                    reason,
                }),
                Err(v) => return self.desk.stop(Ending::Protocol(v)),
            },
        };
    }

    fn ended(&mut self, r: &e::FinalReport) {
        let attempt = {
            let mut b = self.desk.lock();
            if b.active.as_ref().is_some_and(|a| a.handle.id == r.session) {
                b.active.take()
            } else {
                b.candidate.take()
            }
        };
        let Some(a) = attempt.filter(|a| a.handle.id == r.session) else {
            return self.broken();
        };
        if let Some(g) = a.grant.filter(|g| g.fixed.0 != 0) {
            let _ = self.desk.send(w::Retired {
                scope: a.scope,
                credits: vec![],
                fixed_reservations: vec![g.fixed],
            });
        }
        match convert::ended(r, a.scope, a.command, a.latest, a.origin) {
            Ok(end) => {
                let _ = self.desk.send(end);
            }
            Err(v) => self.desk.stop(Ending::Protocol(v)),
        }
    }
}
