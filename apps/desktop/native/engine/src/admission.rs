//! Single-assignment replies and a synchronous in-memory resource authority.
use super::*;
use crate::wake::Bell;
use std::{task::Poll, time::Instant};

/// Reason a reservation was unavailable.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Denial {
    /// Active decoder ceiling.
    Sessions,
    /// Aggregate coded area.
    Area,
    /// Texture or output bytes.
    Bytes,
    /// External reservation failed.
    Resource,
    /// Owner concurrency.
    Threads,
    /// Host policy.
    Refused,
}

/// All requested bindings must be admitted together.
#[derive(Debug)]
pub struct CapacityDemand {
    /// Exact question.
    pub id: AdmissionId,
    /// Scene quotation.
    pub plan: PlanId,
    /// Batch in binding order.
    pub slots: Vec<SlotDemand>,
    /// Optional preparation loan.
    pub spare: bool,
}
/// One distinct reservation per requested binding in order.
#[derive(Debug)]
pub struct CapacityDecision {
    /// Host-owned identifiers returned on retirement.
    pub credits: Vec<CreditId>,
}

/// A single immutable raster needed by this attempt.
#[derive(Clone, Copy, Debug)]
pub struct PictureDemand {
    /// Attempt owning this request.
    pub session: SessionId,
    /// First root frame in the issuing window that needs these pixels.
    pub first_use: u64,
    /// Stable content identity including frame number and read divisor.
    pub id: PictureId,
    /// Logical dimensions before reduction.
    pub logical: (u32, u32),
    /// Packed dimensions to supply.
    pub extent: (u32, u32),
}

/// Tightly packed straight sRGB RGBA8 rows, or a host diagnostic.
pub type PictureAnswer = Result<Arc<Vec<u8>>, String>;

pub(crate) struct PictureRead {
    pub file: Option<(Instant, Instant)>,
}

pub(crate) enum PictureResponse {
    Answer(PictureAnswer, Option<PictureRead>),
    Absent,
}

/// Move to any thread. Dropping a live reply signals host loss.
pub struct PictureReply(pub(crate) Reply<PictureResponse>);
impl PictureReply {
    /// Address used in [Governor::withdrawn].
    pub fn id(&self) -> AdmissionId {
        self.0.id()
    }

    /// Consume the answer even if the request has already been withdrawn.
    pub fn answer(self, answer: PictureAnswer) -> Result<(), Closed> {
        self.0
            .answer(PictureResponse::Answer(answer, None))
            .map_err(|_| Closed)
    }

    /// Supply a stored frame and include its arrival in the next publication.
    /// The file interval spans open through decoding and is absent on a packed row hit.
    pub fn stored(
        self,
        answer: PictureAnswer,
        file: Option<(Instant, Instant)>,
    ) -> Result<(), Closed> {
        self.0
            .answer(PictureResponse::Answer(answer, Some(PictureRead { file })))
            .map_err(|_| Closed)
    }

    /// The provider has no picture for the requested identity.
    pub fn absent(self) -> Result<(), Closed> {
        self.0.answer(PictureResponse::Absent).map_err(|_| Closed)
    }
}

/// Resource authority. Callbacks run on the producer and must never wait for a decision.
pub trait Governor {
    /// Independent storage transferred with the grant.
    type Binding: OutputBinding;
    /// Begin deciding this exact quote.
    fn plan(&mut self, plan: &Plan, reply: Reply<Grant<Self::Binding>>) -> Result<(), HostError>;
    /// Supply pixels or an error once, immediately or from another thread.
    /// Hosts without a picture provider refuse any requested key.
    fn picture(&mut self, _demand: PictureDemand, reply: PictureReply) {
        let _ = reply.answer(Err("no picture provider".into()));
    }
    /// Reserve all missing bindings or deny the batch.
    fn capacity(
        &mut self,
        demand: &CapacityDemand,
        reply: Reply<CapacityDecision>,
    ) -> Result<(), HostError>;
    /// These reservations are safe to release. A transferred credit stays
    /// live until its eventual retirement in the receiving scene or a successor.
    fn retired(&mut self, credits: &[CreditId]);
    /// No later answer can be accepted.
    fn withdrawn(&mut self, request: AdmissionId);
}

/// Resources returned to the sender after withdrawal.
#[derive(Debug)]
pub struct Unaccepted<T>(pub T);

type Response<T> = Result<T, EndReason>;
struct Address<T> {
    id: AdmissionId,
    value: Option<Response<T>>,
}
type Shared<T> = Arc<Mutex<Option<Address<T>>>>;

/// Move-only capability. Dropping it without a decision signals host loss.
pub struct Reply<T> {
    address: Shared<T>,
    id: AdmissionId,
    bell: Arc<Bell>,
    sent: bool,
    owner: Option<OwnerId>,
}
impl<T> Reply<T> {
    /// Address used in withdrawal notifications.
    pub fn id(&self) -> AdmissionId {
        self.id
    }
    fn send(&mut self, v: Response<T>) -> Result<(), Response<T>> {
        self.sent = true;
        let mut guard = lock(&self.address);
        let Some(a) = guard
            .as_mut()
            .filter(|a| a.id == self.id && a.value.is_none())
        else {
            return Err(v);
        };
        a.value = Some(v);
        drop(guard);
        self.bell.signal();
        Ok(())
    }
    /// Transfer ownership once. A late answer returns its value.
    pub fn answer(mut self, value: T) -> Result<(), Unaccepted<T>> {
        match self.send(Ok(value)) {
            Err(Ok(v)) => Err(Unaccepted(v)),
            _ => Ok(()),
        }
    }
    /// Deny only this question.
    pub fn deny(mut self, reason: Denial) -> Result<(), Closed> {
        self.send(Err(EndReason::AdmissionDenied(reason)))
            .map_err(|_| Closed)
    }
}
impl<T> Drop for Reply<T> {
    fn drop(&mut self) {
        if !self.sent {
            let _ = self.send(Err(self
                .owner
                .map_or(EndReason::HostGone, EndReason::DecoderOwnerLost)));
        }
    }
}

pub(crate) struct Cell<T>(Shared<T>);
impl<T> Default for Cell<T> {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(None)))
    }
}
impl<T> Cell<T> {
    pub fn issue(&mut self, id: AdmissionId, bell: Arc<Bell>) -> Reply<T> {
        *lock(&self.0) = Some(Address { id, value: None });
        Reply {
            address: self.0.clone(),
            id,
            bell,
            sent: false,
            owner: None,
        }
    }
    // Each job has a dedicated cell. Its serial cannot alias a governor reply.
    pub fn job(&mut self, id: JobId, owner: OwnerId, bell: Arc<Bell>) -> Reply<T> {
        let mut reply = self.issue(AdmissionId(id.0), bell);
        reply.owner = Some(owner);
        reply
    }
    pub fn take(&mut self) -> Poll<Response<T>> {
        let mut guard = lock(&self.0);
        if guard.as_ref().is_some_and(|a| a.value.is_some()) {
            if let Some(value) = guard.take().and_then(|a| a.value) {
                return Poll::Ready(value);
            }
        }
        Poll::Pending
    }
    pub fn withdraw(&mut self) -> Option<(AdmissionId, Option<Response<T>>)> {
        lock(&self.0).take().map(|a| (a.id, a.value))
    }
}

/// Synchronous callback storage. The consumer finishes before returning.
#[derive(Debug)]
pub struct MemoryBinding(u64);
impl OutputBinding for MemoryBinding {
    fn count(&self) -> u32 {
        // Synchronous consumption needs only the output currently being copied.
        1
    }
    fn bytes(&self) -> u64 {
        self.0
    }
}

/// Single-producer governor. Charges quoted inputs, targets, readback scratch and one packed output.
/// Limits concurrent decoders separately. External decoder allocations are host costs.
pub struct MemoryGovernor {
    bytes: u64,
    decoders: u32,
    serial: u64,
    held: Vec<CreditId>,
}
impl MemoryGovernor {
    #[cfg(test)]
    pub(crate) fn exhaust_credits(&mut self) {
        self.serial = u64::MAX;
    }
    /// Positive storage ceiling. Zero decoders admits graphics-only scenes.
    pub fn new(bytes: u64, decoders: u32) -> Result<Self, ConfigError> {
        if bytes == 0 {
            return Err(ConfigError::Budget);
        }
        Ok(Self {
            bytes,
            decoders,
            serial: 0,
            held: Vec::new(),
        })
    }
}
impl Governor for MemoryGovernor {
    type Binding = MemoryBinding;
    fn plan(&mut self, p: &Plan, r: Reply<Grant<MemoryBinding>>) -> Result<(), HostError> {
        let limit = u32::try_from(p.slots.len())
            .unwrap_or(u32::MAX)
            .min(self.decoders);
        let total = plan::sum([p.candidate_peak_bytes, p.output_bytes, p.readback_bytes]).ok();
        if total.is_none_or(|n| n > self.bytes) {
            let _ = r.deny(Denial::Bytes);
        } else if limit == 0 && !p.slots.is_empty() {
            let _ = r.deny(Denial::Sessions);
        } else {
            let allow_spare = p.preparation_possible
                && limit < self.decoders
                && total
                    .and_then(|n| n.checked_add(p.spare_bytes))
                    .is_some_and(|n| n <= self.bytes);
            let _ = r.answer(Grant {
                plan: p.id,
                retained: p.retained.iter().map(|r| r.credit).collect(),
                decoder_threads: limit,
                software_threads: 1,
                max_active_decoders: limit,
                allow_spare,
                outputs: MemoryBinding(p.output_bytes),
            });
        }
        Ok(())
    }
    fn capacity(
        &mut self,
        d: &CapacityDemand,
        mut r: Reply<CapacityDecision>,
    ) -> Result<(), HostError> {
        let count = d.slots.len();
        if self
            .held
            .len()
            .checked_add(count)
            .and_then(|n| u32::try_from(n).ok())
            .is_none_or(|n| n > self.decoders)
        {
            let _ = r.deny(Denial::Sessions);
            return Ok(());
        }
        let mut credits = Vec::new();
        if credits.try_reserve_exact(count).is_err() || self.held.try_reserve(count).is_err() {
            let _ = r.deny(Denial::Resource);
            return Ok(());
        }
        for _ in &d.slots {
            let Some(id) = next(&mut self.serial)
                .ok()
                .and_then(|n| CreditId::new(n).ok())
            else {
                let _ = r.send(Err(EndReason::IdentityExhausted));
                return Ok(());
            };
            credits.push(id);
        }
        self.held.extend_from_slice(&credits);
        if let Err(Unaccepted(v)) = r.answer(CapacityDecision { credits }) {
            self.retired(&v.credits)
        }
        Ok(())
    }
    fn retired(&mut self, credits: &[CreditId]) {
        self.held.retain(|id| !credits.contains(id))
    }
    fn withdrawn(&mut self, _: AdmissionId) {}
}
