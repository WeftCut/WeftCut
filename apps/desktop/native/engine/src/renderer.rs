//! Producer-only boundary to decoder owners and the compositor.
//!
//! A renderer instance belongs to one attempt from preflight to
//! retirement. The loop owns the quote, admission ledger, scheduler and outputs.
//! Only the renderer owns slots, their unresolved jobs, imports and graphics state.
//! Use addressed completion cells and the supplied bell for owner results.
//! Never receive synchronously from an owner in poll. Drain a superseded job
//! before reusing its resources and surface real errors even after cancellation.
//!
//! Pending means a wake or the scheduler's deadline is needed. The loop also
//! polls idle renderers to catch speculative failures while no picture is due.
use super::*;
use std::task::Poll;
mod foreground;
mod owner;
pub(crate) use foreground::{Handover, Video};

pub(crate) struct Revision<'a> {
    pub proposed: &'a [RetainedCredit],
    pub accepted: &'a [CreditId],
    pub threads: u32,
    pub limit: u32,
}

pub(crate) struct Completed {
    pub cancel: Cancel,
    pub selections: Arc<Vec<Selection>>,
}

#[allow(dead_code)]
pub(crate) struct Setup<'a> {
    pub counters: &'a mut DecoderCounters,
    pub handover: Handover,
    pub stage: &'a Stage,
    pub plan: &'a Plan,
    pub factory: &'a Arc<dyn FrameSourceFactory>,
    pub cancel: &'a Cancel,
    pub bell: &'a Arc<wake::Bell>,
    pub decoder_threads: u32,
    pub software_threads: u32,
    pub max_active_decoders: u32,
    pub allow_spare: bool,
}

pub(crate) enum Work<'a> {
    Opening,
    Idle,
    Admitting(&'a Cancel),
    Render(&'a Cancel),
}
pub(crate) struct Context<'a> {
    pub work: Work<'a>,
    pub stage: &'a Stage,
    pub counters: &'a mut DecoderCounters,
    pub decision: Option<&'a [CreditId]>,
    pub spare: Option<Result<CreditId, Denial>>,
}
pub(crate) enum Step {
    Pending,
    Opened,
    Need {
        slots: Vec<u32>,
    },
    Prepare {
        slot: u32,
        cancel: Cancel,
    },
    WithdrawSpare,
    /// Exchange credit roles before returning the displaced credit via Retired.
    Promoted {
        incoming: CreditId,
        displaced: CreditId,
    },
    Retired(Vec<CreditId>),
    Complete(Arc<Vec<Selection>>),
    Cancelled,
}

pub(crate) enum Reclaim {
    Pending,
    WithdrawSpare,
    Retired(Vec<CreditId>),
}

pub(crate) trait Renderer {
    fn adapter_luid(&self) -> Option<&str> {
        None
    }
    /// Check adapter and format limits and build the candidate schedule.
    /// Only producer-wide graphics resources can be initialized here.
    /// A refusal leaves the installed renderer and its work untouched.
    fn preflight(
        &mut self,
        _stage: &Stage,
        _plan: &Plan,
        _bell: &Arc<wake::Bell>,
    ) -> Result<(), EndReason>
    where
        Self: Sized,
    {
        Ok(())
    }
    /// Quote live cursor incarnations without disturbing ongoing work.
    fn propose(
        &self,
        _previous: &Self,
        _stage: &Stage,
        _position: i64,
        _plan: &mut Plan,
    ) -> Result<(), EndReason> {
        Ok(())
    }
    /// Destructive, once after grant. May block on provider device setup.
    /// Start owners with the scene token. Await their acknowledgements in poll.
    /// Leave partial resources drainable on error or cancellation.
    fn configure(&mut self, setup: Setup<'_>) -> Result<(), EndReason>;
    /// Producer access for picture uploads and eviction.
    fn surface(&mut self) -> Option<&mut video::Surface> {
        None
    }
    /// Nonblocking borrow after Opened, for one bind callback.
    fn target(&self) -> Target<'_>;
    /// Nonblocking borrow of the sole completed target, only for a scheduled copy.
    fn picture<'a>(&'a self, ready: playback::Ready<'a, Completed>) -> Picture<'a> {
        Picture::new(self.target(), *ready.frame, &ready.picture.selections)
    }
    /// Opening returns Opened after startup. Idle drains speculative results.
    /// Render may block only on secured GPU operations. Check the token again
    /// afterwards. Return Cancelled only if the render token is cancelled, or Complete with
    /// reusable selection storage. Admitting drains independent completions and
    /// failures during a foreground wait. Need suspends that render until its
    /// entire batch is granted, reclaimed or interrupted.
    ///
    /// Prepare may originate in Render, Admitting or Idle. Supply the request
    /// token that justified the cut, including when idle after publication.
    /// Keep polling foreground work. One independent spare question survives
    /// completions until a decision, token interruption, retirement or WithdrawSpare.
    /// The next poll receives its answer once in Context::spare, independently
    /// of the foreground decision. A denial is a preparation miss. Do not request
    /// the same denied cut again without a new reason. Return a granted credit
    /// through Retired after owner destruction, including obsolete preparation.
    fn poll(&mut self, cx: &mut Context<'_>) -> Result<Step, EndReason>;
    /// On foreground denial, cancel eligible inactive work. Return Pending until
    /// owner destruction wakes the loop. Empty means no retry is justified.
    /// An independent spare answer is delivered once here or in poll, whichever
    /// comes first. On interruption the next poll or drain collects late retirements.
    fn reclaim(&mut self, _cx: &mut Context<'_>) -> Result<Reclaim, EndReason> {
        Ok(Reclaim::Retired(Vec::new()))
    }
    /// Once after cancellation, including partial opening. May block for cooperative
    /// owner return and GPU fences. Only a replacement can take live cursors
    /// with their threads and credits. Join all remaining workers before
    /// returning. Drop must also be unwind safe.
    fn drain(
        &mut self,
        cancel: &Cancel,
        counters: &mut DecoderCounters,
        revision: Option<Revision<'_>>,
    ) -> (Handover, Vec<EndReason>);
}

const INVALID: EndReason = EndReason::Internal(InternalFailure::State);
