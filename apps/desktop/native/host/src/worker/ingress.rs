//! Addressed operations on the sole reader thread.

use super::*;
use transport::Incoming;
use w::Message as M;

impl Desk {
    pub(super) fn handle(&self, event: Incoming, store: &mut pictures::Store) {
        #[cfg(target_os = "macos")]
        if let Incoming::Stale(w::Stale::Withdrawn, ref record) = event {
            if let M::Grant(g) = &record.message {
                drop(self.surface_rights(&g.outputs));
            }
        }
        let r = match event {
            Incoming::Message(r) => r,
            Incoming::Drained(reply) => {
                let _ = self.send(reply);
                return;
            }
            Incoming::Stale(..) => return,
        };
        let arrival = self.clock.now_us();
        #[cfg(test)]
        let kind = r.message.kind();
        #[cfg(test)]
        (self.probe)(Point::Before(kind));
        if let Err(v) = self.dispatch(r.message, arrival, r.payload, store) {
            self.stop(Ending::Protocol(v))
        }
        #[cfg(test)]
        (self.probe)(Point::After(kind));
    }

    #[cfg(target_os = "macos")]
    fn surface_rights(
        &self,
        outputs: &w::Outputs,
    ) -> Result<Vec<weftcut_iosurface::Right>, String> {
        let w::Outputs::SharedIosurface {
            reservation_ids, ..
        } = outputs
        else {
            return Ok(vec![]);
        };
        let parent = self.config.parent.as_ref().ok_or("missing launch parent")?;
        reservation_ids
            .iter()
            .map(|id| parent.receive(id.0))
            .collect()
    }

    fn grant(&self, g: &w::Grant) -> Result<(), w::Violation> {
        #[cfg(target_os = "macos")]
        let received = self.surface_rights(&g.outputs);
        let (quote, reply, grant) = {
            let mut b = self.lock();
            let Some(Question::Plan(p, reply)) = b.questions.remove(&g.request) else {
                return Ok(());
            };
            let ack = b.agreement.as_ref().ok_or(w::Violation::Handshake)?;
            let grant = convert::permission(g, &p, ack)?;
            (p, reply, grant)
        };
        #[cfg(any(windows, target_os = "macos"))]
        let mut grant = grant;
        let invalid = match &g.outputs {
            _ if grant.outputs.count == 0 => quote.shared_error(&g.outputs).map(str::to_owned),
            #[cfg(target_os = "macos")]
            w::Outputs::SharedIosurface { .. } => match received {
                Ok(rights) => {
                    grant.outputs.handles = rights;
                    None
                }
                Err(detail) => {
                    grant.outputs.count = 0;
                    Some(detail)
                }
            },
            #[cfg(windows)]
            w::Outputs::SharedD3d11 {
                owner_pid, handles, ..
            } => match self.duplicates(*owner_pid, handles) {
                Ok(copies) => {
                    grant.outputs.handles = copies;
                    None
                }
                Err(detail) => {
                    grant.outputs.count = 0;
                    Some(detail)
                }
            },
            _ => None,
        };
        let info = GrantInfo {
            invalid,
            fixed: g.fixed_reservation,
            plan: g.plan,
            count: grant.outputs.count,
            threads: g.decoder_threads,
        };
        #[cfg(test)]
        (self.probe)(Point::Answering(w::Kind::Grant));
        // Withdrawal closes the reply cell before announcing Withdrawn.
        // A crossing answer gets its handles back unopened and drops them.
        let mut b = self.lock();
        if reply.answer(grant).is_ok() {
            let candidate = b.candidate.as_mut().ok_or(w::Violation::Graph)?;
            candidate.grant = Some(info);
        }
        Ok(())
    }

    fn dispatch(
        &self,
        m: M,
        arrival: u64,
        payload: Vec<u8>,
        store: &mut pictures::Store,
    ) -> Result<(), w::Violation> {
        match m {
            M::Hello(h) => {
                let ack = w::negotiate(&h, &self.config.offer())?;
                self.lock().agreement = Some(ack.clone());
                let _ = self.send(ack);
            }
            M::Supply(s) => {
                let error = store.supply(&s, payload, self.config.store_bytes).err();
                let _ = self.send(w::Supplied { key: s.key, error });
            }
            M::Retain(r) => store.retain(r.keys),
            M::Stage(s) => {
                let capture = store.capture();
                let mut b = self.lock();
                b.adapting = Some((s.command, false));
                b.packet = Some((s, capture));
                self.changed.notify_all();
            }
            M::Grant(g) => self.grant(&g)?,
            M::DenyPlan(d) => {
                if let Some(Question::Plan(_, reply)) = self.lock().questions.remove(&d.request) {
                    let _ = reply.deny(convert::denial(&d.reason));
                }
            }
            M::CapacityAnswer(a) => {
                if let Some(Question::Capacity(reply)) = self.lock().questions.remove(&a.request) {
                    match a.decision {
                        w::Decision::Granted(ids) => {
                            #[cfg(test)]
                            (self.probe)(Point::Answering(w::Kind::CapacityAnswer));
                            let _ = reply.answer(e::CapacityDecision {
                                credits: convert::credits(&ids)?,
                            });
                        }
                        w::Decision::Denied(d) => {
                            let _ = reply.deny(convert::denial(&d.reason));
                        }
                    }
                }
            }
            M::Observe(o) => {
                if let Some(a) = self.lock().attempts().find(|a| a.scope == o.scope) {
                    let (sample, echo) = convert::observation(&o, arrival);
                    if a.handle.observations.observe(sample).is_ok() {
                        a.latest = Some(echo)
                    }
                }
            }
            M::Release(r) => {
                // Conversation matched every field. Tickets are unique across generations.
                if let Some(release) = self.lock().leases.remove(&r.ticket) {
                    release.release()
                }
            }
            M::Park(p) => {
                let mut b = self.lock();
                if let w::ParkTarget::StageCommand(command) = p.target {
                    if let Some((id, park)) = &mut b.adapting {
                        if *id == command {
                            *park = true;
                            return Ok(());
                        }
                    }
                }
                for a in b.attempts() {
                    if match p.target {
                        w::ParkTarget::Scope(s) => a.scope == s,
                        w::ParkTarget::StageCommand(id) => a.command == id,
                    } {
                        a.stopping = true;
                        let _ = a.handle.control.park();
                    }
                }
            }
            M::Fault(f) => {
                let mut b = self.lock();
                let fault = e::HostFault(f.message);
                for a in b
                    .attempts()
                    .filter(|a| f.scope.is_none_or(|s| a.scope == s))
                {
                    a.origin.get_or_insert_with(|| f.origin.clone());
                    a.stopping = true;
                    if f.scope.is_some() {
                        a.handle.control.fault(fault.clone())
                    }
                }
                if f.scope.is_none() {
                    self.control.fault(fault)
                }
            }
            M::Shutdown(s) => {
                let mut b = self.lock();
                b.shutdown = Some(*s);
                self.deadline(&mut b);
                for a in b.attempts() {
                    a.stopping = true
                }
                self.control.shutdown();
            }
            M::ProtocolError(_) => {}
            _ => return Err(w::Violation::Direction),
        }
        Ok(())
    }

    #[cfg(windows)]
    fn duplicates(
        &self,
        owner_pid: u32,
        handles: &[U],
    ) -> Result<Vec<std::os::windows::io::OwnedHandle>, String> {
        let owner = self
            .config
            .owner
            .as_ref()
            .filter(|o| o.pid() == owner_pid)
            .ok_or("shared owner mismatch")?;
        handles
            .iter()
            .enumerate()
            .map(|(i, h)| {
                let copy = owner
                    .duplicate(h.0)
                    .map_err(|e| format!("shared handle {i}: {e}"))?;
                #[cfg(test)]
                (self.probe)(Point::Duplicate(weftcut_d3d::test_support::value(&copy)));
                Ok(copy)
            })
            .collect()
    }
}
