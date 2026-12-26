//! Graph transitions, session dispatch and finalization.
mod pictures;
use super::*;
use crate::{renderer::*, wake::Bell};
use playback::{Action, Publication, PublicationDecision, Session};
use std::{
    panic::{catch_unwind, AssertUnwindSafe},
    task::Poll,
};

/// Single-use producer. Move it to the host's chosen thread before running.
pub struct Producer {
    pub(crate) ingress: Arc<Ingress>,
    pub(crate) factory: Arc<dyn FrameSourceFactory>,
}
impl Drop for Producer {
    fn drop(&mut self) {
        self.ingress.stop(EndReason::Shutdown)
    }
}
impl Producer {
    /// Run callbacks on this thread until shutdown, host loss or a fatal failure.
    pub fn run<B: OutputBinding>(
        self,
        governor: &mut impl Governor<Binding = B>,
        sink: &mut impl Sink<Binding = B>,
        reports: &mut impl Reports,
    ) -> LoopExit {
        self.run_with(Video::factory(), governor, sink, reports)
    }
    pub(crate) fn run_with<R: Renderer, B: OutputBinding>(
        self,
        make: impl Fn() -> R + 'static,
        governor: &mut impl Governor<Binding = B>,
        sink: &mut impl Sink<Binding = B>,
        reports: &mut impl Reports,
    ) -> LoopExit {
        let mut driver = Driver::new(self, make);
        loop {
            #[cfg(test)]
            driver
                .bell()
                .iterations
                .fetch_add(1, std::sync::atomic::Ordering::Release);
            match driver.tick(governor, sink, reports) {
                Next::Again => {}
                Next::Exit => return driver.exit,
                Next::Wait(t) => {
                    if let Err(e) = driver.bell().wait(&driver.p.ingress.clock, t) {
                        driver.p.ingress.stop(EndReason::Internal(e))
                    }
                }
            }
        }
    }
}

pub(crate) enum Next {
    Again,
    Wait(Option<MonoUs>),
    Exit,
}
#[derive(Default)]
struct Serial {
    admissions: u64,
    sets: u64,
    tickets: u64,
}
impl Serial {
    fn admission(&mut self) -> Result<AdmissionId, EndReason> {
        AdmissionId::new(next(&mut self.admissions)?).map_err(|_| EndReason::IdentityExhausted)
    }
}
pub(crate) struct Driver<R, B> {
    pub(crate) p: Producer,
    make: Box<dyn Fn() -> R>,
    current: Option<Scene<R, B>>,
    candidate: Option<Scene<R, B>>,
    serial: Serial,
    pub(crate) exit: LoopExit,
}

#[derive(PartialEq, Eq)]
enum Phase {
    Planning,
    Awaiting,
    Granted,
    Opening,
    Serving,
}

struct Scene<R, B> {
    scope: Arc<Scope>,
    stage: Stage,
    session: Session<Completed>,
    phase: Phase,
    suspended: Option<SourceFailure>,
    plan: Option<Plan>,
    question: Cell<Grant<B>>,
    grant: Option<Grant<B>>,
    renderer: Option<R>,
    handover: Handover,
    outputs: Option<Outputs>,
    bound: bool,
    footprint: u64,
    pictures: pictures::Pictures,
    capacity: Cell<CapacityDecision>,
    demand: Option<CapacityDemand>,
    reclaiming: Option<Denial>,
    limit: u32,
    spare_allowed: bool,
    spare: Cell<CapacityDecision>,
    preparation: Option<Cancel>,
    loan: Option<CreditId>,
    credits: Vec<CreditId>,
    rendering: Option<Cancel>,
    starved: Option<u64>,
    counters: Counters,
    last_request: Option<RequestInfo>,
    last_completion: Option<RequestInfo>,
    last_publication: Option<PublicationSummary>,
}

fn protocol(message: &str) -> EndReason {
    EndReason::Protocol(ProtocolFailure(message.into()))
}

const INVALID: EndReason = EndReason::Internal(InternalFailure::State);
fn guarded<T>(f: impl FnOnce() -> T) -> Result<T, EndReason> {
    catch_unwind(AssertUnwindSafe(f)).map_err(|_| EndReason::Internal(InternalFailure::Panic))
}

impl<R: Renderer, B: OutputBinding> Driver<R, B> {
    pub fn new(p: Producer, make: impl Fn() -> R + 'static) -> Self {
        Self {
            p,
            make: Box::new(make),
            current: None,
            candidate: None,
            serial: Serial::default(),
            exit: LoopExit::default(),
        }
    }
    #[cfg(test)]
    pub fn exhaust_tickets(&mut self) {
        self.serial.tickets = u64::MAX
    }
    pub fn bell(&self) -> &Arc<Bell> {
        &self.p.ingress.bell
    }
    pub fn tick(
        &mut self,
        g: &mut impl Governor<Binding = B>,
        s: &mut impl Sink<Binding = B>,
        h: &mut impl Reports,
    ) -> Next {
        self.bell().begin();
        let ingress = &self.p.ingress;
        let (pending, stop) = {
            let mut gate = lock(&ingress.gate);
            (gate.pending.take(), gate.stop.clone())
        };
        if let Some(command) = pending {
            self.candidate = Some(Scene::new(command))
        }
        for candidate in [false, true] {
            let scene = if candidate {
                &self.candidate
            } else {
                &self.current
            };
            if scene.as_ref().is_some_and(|a| a.scope.stopped()) {
                self.finish(candidate, None, g, s, h);
                return Next::Again;
            }
        }
        if let Some(reason) = stop {
            if reason != EndReason::Shutdown {
                self.exit.fatal = Some(reason)
            }
            return Next::Exit;
        }

        if let Some(a) = &mut self.candidate {
            let replacing = a.phase == Phase::Granted && self.current.is_some();
            let result = guarded(|| match a.phase {
                Phase::Planning => a.plan(
                    &self.p,
                    self.current.as_ref(),
                    &mut self.serial,
                    g,
                    &self.make,
                ),
                Phase::Awaiting => a.accept(&mut self.serial),
                Phase::Granted => match &self.current {
                    Some(old) => {
                        if a.prepare_replacement(old, &mut self.serial, &ingress.bell, g)? {
                            return Ok(Next::Again);
                        }
                        Ok(Next::Wait(None))
                    }
                    None => a.open(&self.p),
                },
                Phase::Opening => a.start(s),
                Phase::Serving => Err(INVALID),
            })
            .and_then(|v| v);
            match result {
                Err(e) => {
                    self.finish(true, Some(e), g, s, h);
                    return Next::Again;
                }
                Ok(Next::Again) if replacing => {
                    self.finish(false, Some(EndReason::Replaced), g, s, h);
                    return Next::Again;
                }
                Ok(_) if a.phase == Phase::Serving => {
                    let ready = a.outputs.as_ref().map(|out| ReadyInfo {
                        session: a.scope.id,
                        set: out.set,
                    });
                    {
                        let mut gate = lock(&ingress.gate);
                        gate.active = gate.candidate.take();
                    }
                    self.current = self.candidate.take();
                    if let Some(info) = ready {
                        if let Err(e) = guarded(|| h.ready(info)) {
                            self.exit.reporting_failed = true;
                            self.finish(false, Some(e), g, s, h);
                        }
                    }
                    return Next::Again;
                }
                Ok(Next::Wait(_)) => {}
                Ok(other) => return other,
            }
        }
        if let Some(a) = &mut self.current {
            if a.suspended.is_some() {
                return Next::Wait(None);
            }
            let result = guarded(|| a.serve(ingress, &mut self.serial, g, s)).and_then(|v| v);
            match result {
                Err(EndReason::Source(failure)) if a.credits.len() > 1 => {
                    match guarded(|| h.source_failed(a.scope.id, &failure)) {
                        Ok(true) => a.suspended = Some(failure),
                        result => {
                            self.exit.reporting_failed |= result.is_err();
                            self.finish(false, Some(EndReason::Source(failure)), g, s, h);
                        }
                    }
                }
                Err(e) => self.finish(false, Some(e), g, s, h),
                Ok(next) => {
                    let report = SessionReport {
                        session: a.scope.id,
                        counters: a.snapshot(),
                    };
                    if let Err(e) = guarded(|| h.progress(&report)) {
                        self.exit.reporting_failed = true;
                        self.finish(false, Some(e), g, s, h);
                    } else {
                        return next;
                    }
                }
            }
            return Next::Again;
        }
        Next::Wait(None)
    }

    fn finish(
        &mut self,
        candidate: bool,
        error: Option<EndReason>,
        g: &mut impl Governor<Binding = B>,
        s: &mut impl Sink<Binding = B>,
        h: &mut impl Reports,
    ) {
        let scene = if candidate {
            self.candidate.take()
        } else {
            self.current.take()
        };
        let Some(a) = scene else { return };
        let (reason, terminal_us) = a.scope.close(error.clone().unwrap_or(INVALID));
        let mut secondary = Vec::new();
        if let Some(e) = error.filter(|e| *e != reason) {
            secondary.push(e)
        }
        if matches!(
            reason,
            EndReason::IdentityExhausted
                | EndReason::DeviceLost(_)
                | EndReason::Internal(_)
                | EndReason::HostGone
        ) {
            self.p.ingress.stop(reason.clone());
        }
        let destination = self
            .candidate
            .as_mut()
            .filter(|_| reason == EndReason::Replaced);
        let report = a.finalize(reason, terminal_us, secondary, g, s, destination);
        if report.counters.scheduling.identity_exhausted {
            self.p.ingress.stop(EndReason::IdentityExhausted)
        }
        {
            let mut gate = lock(&self.p.ingress.gate);
            if candidate {
                gate.candidate = None
            } else {
                gate.active = None
            }
        }
        if candidate
            && matches!(
                report.reason,
                EndReason::Refused(_) | EndReason::InvalidStage(_) | EndReason::AdmissionDenied(_)
            )
        {
            let refusal = StageRefusal {
                session: report.session,
                reason: report.reason.clone(),
            };
            self.exit.reporting_failed |= guarded(|| h.refused(&refusal)).is_err();
        }
        self.exit.reporting_failed |= guarded(|| h.ended(&report)).is_err();
        if report.reason == EndReason::Parked {
            self.exit.reporting_failed |= guarded(|| h.parked(ParkId(report.session.0))).is_err();
        }
        self.exit.last = Some(report);
    }
}

impl<R: Renderer, B: OutputBinding> Scene<R, B> {
    fn new(command: Command) -> Self {
        Self {
            pictures: pictures::Pictures::new(&command.stage.snapshot),
            scope: command.scope,
            stage: command.stage,
            session: Session::new(command.input),
            phase: Phase::Planning,
            suspended: None,
            plan: None,
            question: Cell::default(),
            grant: None,
            renderer: None,
            handover: Handover::default(),
            outputs: None,
            bound: false,
            footprint: 0,
            capacity: Cell::default(),
            demand: None,
            reclaiming: None,
            limit: 0,
            spare_allowed: false,
            spare: Cell::default(),
            preparation: None,
            loan: None,
            credits: Vec::new(),
            rendering: None,
            starved: None,
            counters: Counters::default(),
            last_request: None,
            last_completion: None,
            last_publication: None,
        }
    }
    fn snapshot(&self) -> Counters {
        let scheduling = self.session.counters();
        Counters {
            scheduling,
            overflow: self.counters.overflow
                || scheduling.overflow
                || self.counters.decoder.overflow,
            ..self.counters
        }
    }
    fn plan(
        &mut self,
        p: &Producer,
        current: Option<&Self>,
        serial: &mut Serial,
        g: &mut impl Governor<Binding = B>,
        make: &dyn Fn() -> R,
    ) -> Result<Next, EndReason> {
        let address = serial.admission()?;
        let mut quote = plan::quote(
            &mut self.stage,
            current.map(|a| &a.stage.snapshot),
            &*p.factory,
            PlanId(address.0),
            current.map_or(0, |a| a.footprint),
        )?;
        let mut renderer = make();
        renderer.preflight(&self.stage, &quote, &p.ingress.bell)?;
        quote.adapter_luid = renderer.adapter_luid().map(str::to_owned);
        if let Some(old) = current {
            // Planning can beat the first candidate observation. An edit alone
            // does not move the playhead away from the current scene's sample.
            let position = self
                .scope
                .signals
                .latest()
                .or_else(|| old.scope.signals.latest())
                .map_or(0, |o| o.audible_us);
            renderer.propose(
                old.renderer.as_ref().ok_or(INVALID)?,
                &self.stage,
                position,
                &mut quote,
            )?;
        }
        self.renderer = Some(renderer);
        if self.scope.stopped() {
            return Ok(Next::Again);
        }
        let reply = self.question.issue(address, p.ingress.bell.clone());
        g.plan(&quote, reply)?;
        self.plan = Some(quote);
        self.phase = Phase::Awaiting;
        Ok(Next::Again)
    }
    fn accept(&mut self, serial: &mut Serial) -> Result<Next, EndReason> {
        let Poll::Ready(result) = self.question.take() else {
            return Ok(Next::Wait(None));
        };
        let grant = result?;
        let plan = self.plan.as_ref().ok_or(INVALID)?;
        let (count, footprint) = grant.validate(plan)?;
        let set = OutputSetId::new(next(&mut serial.sets)?).map_err(|_| INVALID)?;
        self.outputs = Some(Outputs::new(set, count)?);
        self.footprint = footprint;
        self.limit = grant.max_active_decoders;
        self.spare_allowed = grant.allow_spare;
        let max = usize::try_from(self.limit).map_err(|_| StageError::Overflow)?;
        self.credits
            .try_reserve_exact(max)
            .map_err(|_| StageError::Allocation)?;
        self.grant = Some(grant);
        self.phase = Phase::Granted;
        Ok(Next::Again)
    }
    fn open(&mut self, p: &Producer) -> Result<Next, EndReason> {
        let grant = self.grant.as_ref().ok_or(INVALID)?;
        let renderer = self.renderer.as_mut().ok_or(INVALID)?;
        self.phase = Phase::Opening;
        renderer.configure(Setup {
            counters: &mut self.counters.decoder,
            handover: std::mem::take(&mut self.handover),
            stage: &self.stage,
            plan: self.plan.as_ref().ok_or(INVALID)?,
            factory: &p.factory,
            cancel: &Cancel::new(&self.scope, None),
            bell: &p.ingress.bell,
            decoder_threads: grant.decoder_threads,
            software_threads: grant.software_threads,
            max_active_decoders: self.limit,
            allow_spare: self.spare_allowed,
        })?;
        Ok(Next::Again)
    }
    fn start(&mut self, s: &mut impl Sink<Binding = B>) -> Result<Next, EndReason> {
        let renderer = self.renderer.as_mut().ok_or(INVALID)?;
        match renderer.poll(&mut Context {
            work: Work::Opening,
            stage: &self.stage,
            counters: &mut self.counters.decoder,
            decision: None,
            spare: None,
        })? {
            Step::Pending => return Ok(Next::Wait(None)),
            Step::Opened => {}
            _ => return Err(INVALID),
        }
        if self.scope.stopped() {
            return Ok(Next::Again);
        }
        let outputs = self.grant.take().ok_or(INVALID)?.outputs;
        s.bind(
            &renderer.target(),
            self.outputs.as_ref().ok_or(INVALID)?.set,
            outputs,
        )?;
        self.bound = true;
        if !self.scope.stopped() {
            self.phase = Phase::Serving
        }
        Ok(Next::Again)
    }

    fn stop_starvation(&mut self, now: u64) {
        if let Some(start) = self.starved.take() {
            add(
                &mut self.counters.output_starved_us,
                now.saturating_sub(start),
                &mut self.counters.overflow,
            )
        }
    }

    fn serve(
        &mut self,
        i: &Ingress,
        serial: &mut Serial,
        g: &mut impl Governor<Binding = B>,
        s: &mut impl Sink<Binding = B>,
    ) -> Result<Next, EndReason> {
        let out = self.outputs.as_mut().ok_or(INVALID)?;
        out.collect(&mut self.counters);
        let available = out.available();
        if self.preparation.as_ref().is_some_and(Cancel::is_cancelled) {
            self.withdraw_spare(g);
        }
        let action = self.session.poll(available);
        if !available && self.session.ready().is_some() {
            self.starved.get_or_insert(i.clock.now_us());
        } else {
            self.stop_starvation(i.clock.now_us())
        }
        if self.scope.stopped() {
            return Ok(Next::Again);
        }
        if self.rendering.as_ref().is_some_and(Cancel::is_cancelled) {
            self.withdraw_capacity(g);
            if let Some(req) = self.rendering.take().and_then(|c| c.request) {
                self.session.cancelled(req)
            }
            if matches!(action, Action::Wait { .. }) {
                return Ok(Next::Again);
            }
        }
        match action {
            Action::Ended(e) => Err(match e {
                playback::EndReason::IdentityExhausted => EndReason::IdentityExhausted,
                _ => INVALID,
            }),
            Action::Render(request) => {
                self.move_pictures(&request, serial, &i.bell, g)?;
                self.last_request = Some(RequestInfo {
                    epoch: request.epoch,
                    frame: request.frame,
                });
                self.rendering = Some(Cancel::new(&self.scope, Some(request)));
                Ok(Next::Again)
            }
            Action::Publish => self.publish(i, serial, s),
            Action::Wait { until_us } => self.service(i, serial, g, until_us),
        }
    }

    fn publish(
        &mut self,
        i: &Ingress,
        serial: &mut Serial,
        s: &mut impl Sink<Binding = B>,
    ) -> Result<Next, EndReason> {
        let out = self.outputs.as_mut().ok_or(INVALID)?;
        // Prove that a commit is representable before entering the sink.
        let ticket = Ticket::new(
            serial
                .tickets
                .checked_add(1)
                .ok_or(EndReason::IdentityExhausted)?,
        )
        .map_err(|_| INVALID)?;
        let output = out.reserve()?;
        let ready = self.session.ready().ok_or(INVALID)?;
        let epoch = *ready.epoch;
        let frame = *ready.frame;
        let selections = ready.picture.selections.clone();
        let cancel = &ready.picture.cancel;
        let picture = self.renderer.as_ref().ok_or(INVALID)?.picture(ready);
        let c = &mut self.counters;
        add(&mut c.output_copies, 1, &mut c.overflow);
        let start = i.clock.now_us();
        let result = s.copy(output, picture, cancel);
        add(
            &mut c.publication_wait_total_us,
            i.clock.now_us().saturating_sub(start),
            &mut c.overflow,
        );
        let outcome = match result {
            Ok(()) => Publication::Published,
            Err(SinkError::Cancelled) if cancel.is_cancelled() => Publication::Cancelled,
            Err(SinkError::Cancelled) => return Err(protocol("copy cancelled with a live token")),
            Err(e) => {
                let _ = self.session.finish_publication(Publication::Failed);
                return Err(e.into());
            }
        };
        if self.session.finish_publication(outcome) == PublicationDecision::Discarded {
            out.discard(output)?;
            return Ok(Next::Again);
        }
        serial.tickets = ticket.get();
        let release = out.lease(output, ticket, &i.bell, c)?;
        let summary = PublicationSummary {
            session: self.scope.id,
            epoch,
            frame,
            output,
            ticket,
        };
        s.publish(
            PublicationInfo {
                summary,
                selections: &selections,
                pictures: &self.pictures.stats,
            },
            release,
        )?;
        self.pictures.stats.arrivals.clear();
        self.pictures.stats.overflow = false;
        self.pictures.stats.peak = 0;
        self.last_publication = Some(summary);
        add(&mut c.published, 1, &mut c.overflow);
        Ok(Next::Again)
    }
    fn service(
        &mut self,
        i: &Ingress,
        serial: &mut Serial,
        g: &mut impl Governor<Binding = B>,
        until: Option<u64>,
    ) -> Result<Next, EndReason> {
        let pictures_ready = self.upload_pictures(g)?;
        if let Some(denial) = self.reclaiming {
            let spare = self.spare_decision(g)?;
            let cancel = self.rendering.as_ref().ok_or(INVALID)?;
            let reclaimed = match self
                .renderer
                .as_mut()
                .ok_or(INVALID)?
                .reclaim(&mut Context {
                    work: Work::Admitting(cancel),
                    stage: &self.stage,
                    counters: &mut self.counters.decoder,
                    decision: None,
                    spare,
                })? {
                Reclaim::Pending => return Ok(Next::Wait(until)),
                Reclaim::WithdrawSpare => {
                    return self.apply(Step::WithdrawSpare, i, serial, g, until)
                }
                Reclaim::Retired(ids) => ids,
            };
            if reclaimed.is_empty() {
                return Err(EndReason::AdmissionDenied(denial));
            }
            self.retire(g, &reclaimed)?;
            self.reclaiming = None;
            return self.ask(i, serial, g);
        }
        let mut decision = None;
        if let Some(demand) = &self.demand {
            match self.capacity.take() {
                Poll::Pending => {}
                Poll::Ready(Err(EndReason::AdmissionDenied(denial))) => {
                    add(
                        &mut self.counters.capacity_denials,
                        1,
                        &mut self.counters.overflow,
                    );
                    self.reclaiming = Some(denial);
                    return Ok(Next::Again);
                }
                Poll::Ready(Err(e)) => return Err(e),
                Poll::Ready(Ok(batch)) => {
                    let ids = &batch.credits;
                    if ids.len() != demand.slots.len()
                        || ids.iter().any(|id| {
                            self.holds(id) || ids.iter().filter(|other| *other == id).count() != 1
                        })
                    {
                        self.rollback(g, batch.credits);
                        return Err(protocol("invalid credit batch"));
                    }
                    self.credits.extend_from_slice(ids);
                    add(
                        &mut self.counters.credits_granted,
                        u64::try_from(ids.len()).map_err(|_| INVALID)?,
                        &mut self.counters.overflow,
                    );
                    decision = Some(batch);
                    self.demand = None;
                }
            }
        }
        let spare_decision = self.spare_decision(g)?;
        let work = match &self.rendering {
            Some(_) if !pictures_ready => Work::Idle,
            Some(cancel) if self.demand.is_some() => Work::Admitting(cancel),
            Some(cancel) => Work::Render(cancel),
            None => Work::Idle,
        };
        let step = self.renderer.as_mut().ok_or(INVALID)?.poll(&mut Context {
            work,
            stage: &self.stage,
            counters: &mut self.counters.decoder,
            decision: decision.as_ref().map(|d| d.credits.as_slice()),
            spare: spare_decision,
        })?;
        self.apply(step, i, serial, g, until)
    }

    fn holds(&self, id: &CreditId) -> bool {
        self.loan == Some(*id) || self.credits.contains(id)
    }

    fn spare_decision(
        &mut self,
        g: &mut impl Governor<Binding = B>,
    ) -> Result<Option<Result<CreditId, Denial>>, EndReason> {
        let Some(cancel) = &self.preparation else {
            return Ok(None);
        };
        let Poll::Ready(reply) = self.spare.take() else {
            return Ok(None);
        };
        let interrupted = cancel.is_cancelled();
        self.preparation = None;
        if interrupted {
            self.settle_answer(g, reply);
            return Ok(None);
        }
        match reply {
            Err(EndReason::AdmissionDenied(denial)) => {
                add(
                    &mut self.counters.capacity_denials,
                    1,
                    &mut self.counters.overflow,
                );
                Ok(Some(Err(denial)))
            }
            Err(e) => Err(e),
            Ok(batch) => match batch.credits.as_slice() {
                [id] if !self.holds(id) => {
                    self.loan = Some(*id);
                    add(
                        &mut self.counters.credits_granted,
                        1,
                        &mut self.counters.overflow,
                    );
                    Ok(Some(Ok(*id)))
                }
                _ => {
                    self.rollback(g, batch.credits);
                    Err(protocol("invalid spare batch"))
                }
            },
        }
    }

    fn apply(
        &mut self,
        step: Step,
        i: &Ingress,
        serial: &mut Serial,
        g: &mut impl Governor<Binding = B>,
        until: Option<u64>,
    ) -> Result<Next, EndReason> {
        match step {
            Step::Pending => Ok(Next::Wait(until)),
            Step::Opened => Err(INVALID),
            Step::Cancelled => {
                if !self.rendering.as_ref().is_some_and(Cancel::is_cancelled) {
                    return Err(protocol("renderer cancelled with a live token"));
                }
                self.withdraw_capacity(g);
                let request = self
                    .rendering
                    .take()
                    .and_then(|c| c.request)
                    .ok_or(INVALID)?;
                self.session.cancelled(request);
                Ok(Next::Again)
            }
            Step::Complete(selections) => {
                if self.demand.is_some() {
                    return Err(INVALID);
                }
                let cancel = self.rendering.take().ok_or(INVALID)?;
                let request = cancel.request.clone().ok_or(INVALID)?;
                self.last_completion = self.last_request;
                self.session
                    .complete(request, Completed { cancel, selections });
                Ok(Next::Again)
            }
            Step::Promoted {
                incoming,
                displaced,
            } => {
                if self.rendering.is_none() || self.demand.is_some() || self.loan != Some(incoming)
                {
                    return Err(INVALID);
                }
                let old = self
                    .credits
                    .iter_mut()
                    .find(|id| **id == displaced)
                    .ok_or(INVALID)?;
                // The loan stays occupied until the displaced owner acknowledges
                // destruction. Admission always counts the new foreground cursor.
                *old = incoming;
                self.loan = Some(displaced);
                Ok(Next::Again)
            }
            Step::Retired(ids) => {
                if ids.is_empty() {
                    return Err(protocol("empty retirement"));
                }
                self.retire(g, &ids)?;
                Ok(Next::Again)
            }
            Step::Prepare { slot, cancel } => {
                if !self.spare_allowed
                    || self.preparation.is_some()
                    || self.loan.is_some()
                    || !cancel.belongs_to(&self.scope)
                {
                    return Err(INVALID);
                }
                if cancel.is_cancelled() {
                    return Ok(Next::Wait(until));
                }
                let plan = self.plan.as_ref().ok_or(INVALID)?;
                let slot = *plan
                    .slots
                    .get(usize::try_from(slot).map_err(|_| INVALID)?)
                    .ok_or(INVALID)?;
                let demand = CapacityDemand {
                    id: serial.admission()?,
                    plan: plan.id,
                    slots: vec![slot],
                    spare: true,
                };
                self.preparation = Some(cancel);
                let reply = self.spare.issue(demand.id, i.bell.clone());
                add(
                    &mut self.counters.capacity_requests,
                    1,
                    &mut self.counters.overflow,
                );
                g.capacity(&demand, reply)?;
                Ok(Next::Again)
            }
            Step::WithdrawSpare => {
                if self.preparation.is_none() {
                    return Err(INVALID);
                }
                self.withdraw_spare(g);
                Ok(Next::Again)
            }
            Step::Need { slots } => {
                if self.rendering.is_none() || self.demand.is_some() || slots.is_empty() {
                    return Err(INVALID);
                }
                let plan = self.plan.as_ref().ok_or(INVALID)?;
                let mut batch = Vec::new();
                batch
                    .try_reserve_exact(slots.len())
                    .map_err(|_| StageError::Allocation)?;
                for slot in slots {
                    let demand = *plan
                        .slots
                        .get(usize::try_from(slot).map_err(|_| INVALID)?)
                        .ok_or(INVALID)?;
                    if batch.contains(&demand) {
                        return Err(INVALID);
                    }
                    batch.push(demand);
                }
                self.demand = Some(CapacityDemand {
                    id: AdmissionId(plan.id.0),
                    plan: plan.id,
                    slots: batch,
                    spare: false,
                });
                self.ask(i, serial, g)
            }
        }
    }

    fn ask(
        &mut self,
        i: &Ingress,
        serial: &mut Serial,
        g: &mut impl Governor<Binding = B>,
    ) -> Result<Next, EndReason> {
        let demand = self.demand.as_mut().ok_or(INVALID)?;
        demand.id = serial.admission()?;
        let reply = self.capacity.issue(demand.id, i.bell.clone());
        add(
            &mut self.counters.capacity_requests,
            1,
            &mut self.counters.overflow,
        );
        let max = u64::from(self.limit);
        if self
            .credits
            .len()
            .checked_add(demand.slots.len())
            .and_then(|n| u64::try_from(n).ok())
            .is_none_or(|n| n > max)
        {
            let _ = reply.deny(Denial::Sessions);
        } else {
            g.capacity(demand, reply)?
        }
        Ok(Next::Again)
    }

    fn retired(&mut self, g: &mut impl Governor<Binding = B>, ids: &[CreditId]) {
        add(
            &mut self.counters.credits_retired,
            u64::try_from(ids.len()).unwrap_or(u64::MAX),
            &mut self.counters.overflow,
        );
        g.retired(ids);
    }
    fn retire(
        &mut self,
        g: &mut impl Governor<Binding = B>,
        ids: &[CreditId],
    ) -> Result<(), EndReason> {
        if ids
            .iter()
            .any(|id| !self.holds(id) || ids.iter().filter(|item| *item == id).count() != 1)
        {
            return Err(INVALID);
        }
        for id in ids {
            if self.loan == Some(*id) {
                self.loan = None;
                continue;
            }
            let pos = self
                .credits
                .iter()
                .position(|held| held == id)
                .ok_or(INVALID)?;
            self.credits.swap_remove(pos);
        }
        self.retired(g, ids);
        Ok(())
    }
    fn rollback(&mut self, g: &mut impl Governor<Binding = B>, mut ids: Vec<CreditId>) {
        ids.sort_unstable();
        ids.dedup();
        ids.retain(|id| !self.holds(id));
        if !ids.is_empty() {
            add(
                &mut self.counters.credits_granted,
                u64::try_from(ids.len()).unwrap_or(u64::MAX),
                &mut self.counters.overflow,
            );
            self.retired(g, &ids)
        }
    }
    fn withdraw_spare(&mut self, g: &mut impl Governor<Binding = B>) {
        self.preparation = None;
        let pending = self.spare.withdraw();
        self.settle(g, pending)
    }
    fn withdraw_capacity(&mut self, g: &mut impl Governor<Binding = B>) {
        self.demand = None;
        self.reclaiming = None;
        let pending = self.capacity.withdraw();
        self.settle(g, pending)
    }
    fn settle(
        &mut self,
        g: &mut impl Governor<Binding = B>,
        pending: Option<(AdmissionId, Option<Result<CapacityDecision, EndReason>>)>,
    ) {
        if let Some((id, response)) = pending {
            match response {
                Some(answer) => self.settle_answer(g, answer),
                None => g.withdrawn(id),
            }
        }
    }

    fn settle_answer(
        &mut self,
        g: &mut impl Governor<Binding = B>,
        answer: Result<CapacityDecision, EndReason>,
    ) {
        if let Ok(batch) = answer {
            self.rollback(g, batch.credits);
        }
    }

    fn finalize(
        mut self,
        reason: EndReason,
        terminal_us: u64,
        mut secondary: Vec<EndReason>,
        g: &mut impl Governor<Binding = B>,
        s: &mut impl Sink<Binding = B>,
        destination: Option<&mut Self>,
    ) -> FinalReport {
        if let Some(failure) = self.suspended.take() {
            secondary.push(EndReason::Source(failure));
        }
        let mut record = |result: Result<(), EndReason>| {
            if let Err(e) = result {
                secondary.push(e)
            }
        };
        self.stop_starvation(terminal_us);
        record(guarded(|| {
            if let Some((id, None)) = self.question.withdraw() {
                g.withdrawn(id)
            }
            drop(self.grant.take());
        }));
        record(guarded(|| self.pictures.withdraw(g, |_| false)));
        record(guarded(|| self.withdraw_capacity(g)));
        record(guarded(|| self.withdraw_spare(g)));
        let cancel = Cancel::new(&self.scope, None);
        // Control can retire a granted candidate before configure takes ownership.
        for e in std::mem::take(&mut self.handover).stop(&mut self.counters.decoder) {
            record(Err(e));
        }
        if let Some(r) = self
            .renderer
            .as_mut()
            .filter(|_| matches!(self.phase, Phase::Opening | Phase::Serving))
        {
            let revision = destination.as_ref().and_then(|next| {
                let g = next.grant.as_ref()?;
                Some(Revision {
                    proposed: &next.plan.as_ref()?.retained,
                    accepted: &g.retained,
                    limit: g.max_active_decoders,
                    threads: g.decoder_threads,
                })
            });
            match guarded(|| r.drain(&cancel, &mut self.counters.decoder, revision)) {
                Ok((mut handover, failures)) => {
                    if let Some(next) = destination {
                        for credit in handover.credits() {
                            self.credits.retain(|id| *id != credit);
                            next.credits.push(credit);
                            add(
                                &mut self.counters.credits_transferred,
                                1,
                                &mut self.counters.overflow,
                            );
                            add(
                                &mut next.counters.credits_retained,
                                1,
                                &mut next.counters.overflow,
                            );
                        }
                        next.retain_pictures(&mut handover.stills);
                        next.handover = handover;
                    }
                    for e in failures {
                        record(Err(e))
                    }
                }
                Err(e) => {
                    record(Err(e));
                    // The owner's unwind guard must join before reservations return.
                    record(guarded(|| drop(self.renderer.take())));
                }
            }
        }
        if let Some(loan) = self.loan.take() {
            record(guarded(|| self.retired(g, &[loan])))
        }
        if !self.credits.is_empty() {
            let ids = std::mem::take(&mut self.credits);
            record(guarded(|| self.retired(g, &ids)));
        }
        if let Some(out) = &mut self.outputs {
            if self.bound {
                record(guarded(|| s.unbind(out.set)))
            }
            out.collect(&mut self.counters);
        }
        record(guarded(|| drop(self.renderer.take())));
        let mut counters = self.counters;
        counters.scheduling = self.session.end();
        counters.overflow |= counters.scheduling.overflow || counters.decoder.overflow;
        FinalReport {
            session: self.scope.id,
            reason,
            terminal_us,
            secondary,
            counters,
            last_observation: self.scope.signals.latest(),
            last_request: self.last_request,
            last_completion: self.last_completion,
            last_publication: self.last_publication,
            outstanding: LeaseSummary {
                leased: counters.outstanding_leases,
                abandoned: counters.abandoned_leases,
            },
            ended_us: cancel.clock().now_us(),
        }
    }
}

#[test]
fn spare_decision_rechecks_interruption_before_delivery() {
    let id = CreditId::new(8).unwrap();
    let (mut driver, mut governor, mut h) = crate::tests::answered_spare(id);
    let scene = driver.current.as_mut().unwrap();
    // Model a seek between the check in serve and consumption of the answer.
    assert!(!scene.preparation.as_ref().unwrap().is_cancelled());
    h.observations.observe(crate::tests::sample(2)).unwrap();
    assert_eq!(scene.spare_decision(&mut governor), Ok(None));
    assert!(scene.preparation.is_none());
    assert_eq!(scene.spare_decision(&mut governor), Ok(None));
    assert_eq!(governor.retired, [id]);
}
