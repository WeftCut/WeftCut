//! At-or-before selection over a presentation-ordered decoder.

#[cfg(test)]
mod tests;

use crate::{
    Cancel, ContentId, Decode, DecodeWork, Decoded, FrameSource, Input, Pixels, SourceError,
    SourceFailureKind, SourcePhase,
};
use std::sync::Arc;

/// Outcome of an unsuccessful decoder operation.
#[derive(Debug)]
pub enum StorageError {
    /// The supplied token was cancelled. An interrupted seek always loses position.
    Interrupted {
        /// True requires releasing held frames and seeking before further use.
        /// False preserves the operation for resumption.
        needs_seek: bool,
    },
    /// The original failure, including one concurrent with cancellation.
    Failed(SourceError),
}

/// One owner-local decoded frame. The handle must survive one more receive.
pub struct Picture<F> {
    /// Presentation time relative to stream start, including negative preroll.
    pub pts_us: i64,
    /// Positive display duration when known.
    pub duration_us: Option<i64>,
    /// Decoder keyframe flag for estimating the cost of a seek.
    pub key: bool,
    /// Retained until superseded, repositioned or dropped.
    pub handle: F,
}

/// Verified start of a presentation-order walk.
pub enum Landing<F> {
    /// A decoded frame at or before the requested time.
    Frame(Picture<F>),
    /// Only a walk from the first packet may establish this. The first
    /// picture, if any, remains available from the next receive.
    BeforeFirst,
}

/// Owner-thread decoder for one immutable input. Operations share the
/// request's monotone predicate. Report real errors even during cancellation.
/// An interruption with position intact must preserve the pending operation.
pub trait Storage {
    /// Opaque decoder reference, never sent to the renderer.
    type Frame;

    /// Reposition with no frames held. An interrupted seek loses position.
    fn seek_at_or_before(
        &mut self,
        target_us: i64,
        cancel: &Cancel,
    ) -> Result<Landing<Self::Frame>, StorageError>;

    /// Receive in nondecreasing presentation order with at most one frame
    /// held. Only clean decoder end yields None.
    fn next_frame(&mut self, cancel: &Cancel)
        -> Result<Option<Picture<Self::Frame>>, StorageError>;

    /// Publish only the selected frame. The future candidate may still be
    /// held. Shared storage stays valid until the next materialisation.
    fn materialise(&mut self, frame: &Self::Frame, cancel: &Cancel)
        -> Result<Pixels, StorageError>;

    /// True only for index proof of no key in (frontier_us, target_us].
    /// Unknown or incomplete coverage returns false. Never reposition here.
    fn no_key_ahead(&mut self, frontier_us: i64, target_us: i64) -> bool;

    /// Drain all attempts and successful receives, including retries and
    /// interrupted work. Called once on construction to exclude priming.
    /// Leave seek_vetoes zero. The cursor owns the veto decision.
    fn take_work(&mut self) -> DecodeWork;
}

/// Forward seek cost in microseconds. Defaults follow the measured GOP
/// policy in the desktop decoder. The default seed is one second, the
/// bounds are 250 ms and three seconds, and history has weight three.
/// Only a gap strictly above the threshold can trigger a forward seek,
/// subject to the index veto.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SeekPolicy {
    seed_us: u64,
    min_us: u64,
    max_us: u64,
    history_weight: u32,
}

impl Default for SeekPolicy {
    fn default() -> Self {
        Self {
            // Desktop media::gop seeds at SEEK_FORWARD_THRESHOLD_US, clamps
            // with MIN_RESYNC_US and MAX_RESYNC_US and folds keys 3:1.
            seed_us: 1_000_000,
            min_us: 250_000,
            max_us: 3_000_000,
            history_weight: 3,
        }
    }
}

impl SeekPolicy {
    /// Start at seed_us. Weight each new key interval as one part against
    /// history_weight parts of history, then bound the decision threshold
    /// to min_us..=max_us. Inverted bounds return None.
    pub fn new(seed_us: u64, min_us: u64, max_us: u64, history_weight: u32) -> Option<Self> {
        (min_us <= max_us).then_some(Self {
            seed_us,
            min_us,
            max_us,
            history_weight,
        })
    }
}

struct Estimate {
    policy: SeekPolicy,
    interval: u128,
    last_key: Option<i64>,
}

impl Estimate {
    fn observe<F>(&mut self, frame: &Picture<F>) {
        if !frame.key {
            return;
        }
        if let Some(last) = self.last_key.replace(frame.pts_us) {
            if frame.pts_us > last {
                let weight = u128::from(self.policy.history_weight);
                let sum = self.interval * weight + u128::from(frame.pts_us.abs_diff(last));
                self.interval = sum / (weight + 1);
            }
        }
    }

    fn threshold(&self) -> u128 {
        self.interval
            .clamp(self.policy.min_us.into(), self.policy.max_us.into())
    }
}

enum State<F> {
    Unpositioned,
    Beginning { target: i64 },
    Positioned(Selection<F>),
    Failed(SourceError),
}

struct Selection<F> {
    picture: Picture<F>,
    first: bool,
    next: Frontier<F>,
}

enum Frontier<F> {
    // A resumed walk must not seek back to the landing it already paid for.
    NeedNext {
        through: i64,
    },
    Known {
        // Only a clean decoder end establishes a missing candidate.
        candidate: Option<Picture<F>>,
        cached: Option<(ContentId, Pixels)>,
    },
}

impl<F> Selection<F> {
    fn cached(&self, t: i64) -> Option<Decoded> {
        let Frontier::Known {
            candidate,
            cached: Some((id, pixels)),
        } = &self.next
        else {
            return None;
        };
        if (t < self.picture.pts_us && !self.first)
            || candidate.as_ref().is_some_and(|f| f.pts_us <= t)
        {
            return None;
        }
        Some(Self::decoded(&self.picture, *id, pixels))
    }

    fn decoded(picture: &Picture<F>, content: ContentId, pixels: &Pixels) -> Decoded {
        Decoded {
            pts_us: picture.pts_us,
            duration_us: picture.duration_us,
            content,
            pixels: match pixels {
                Pixels::Planes(data) => Pixels::Planes(Arc::clone(data)),
                #[cfg(windows)]
                Pixels::Shared => Pixels::Shared,
            },
        }
    }
}

/// A [FrameSource] over any decoder implementing [Storage]. Keeps
/// one selection and one lookahead on the owner thread. A failure retires
/// the decoder permanently. Only an interruption permits resumption.
pub struct Cursor<S: Storage> {
    state: State<S::Frame>,
    storage: S,
    input: Input,
    estimate: Estimate,
    serial: u64,
}

impl<S: Storage> Cursor<S> {
    /// Take ownership after open. The first request seeks to a verified
    /// landing. Open-time work is excluded from selection counters.
    /// Supply the immutable input matching the pixels storage publishes.
    pub fn new(mut storage: S, input: Input, policy: SeekPolicy) -> Self {
        storage.take_work();
        Self {
            state: State::Unpositioned,
            storage,
            input,
            estimate: Estimate {
                interval: policy.seed_us.into(),
                policy,
                last_key: None,
            },
            serial: 0,
        }
    }

    fn walk(
        &mut self,
        t: i64,
        cancel: &Cancel,
        work: &mut DecodeWork,
    ) -> Result<Decoded, StorageError> {
        let selection = loop {
            match &mut self.state {
                State::Failed(e) => return Err(StorageError::Failed(e.clone())),
                State::Beginning { target } => {
                    checkpoint(cancel)?;
                    let Some(first) = self.storage.next_frame(cancel)? else {
                        return Err(invalid(SourcePhase::Seek, "no timed picture in stream"));
                    };
                    if first.pts_us <= *target {
                        return Err(invalid(
                            SourcePhase::Seek,
                            "opening contradicts verified beginning",
                        ));
                    }
                    self.estimate.observe(&first);
                    // Beginning only ruled out pictures through the old target.
                    // Price a new jump from the actual first timestamp.
                    let through = first.pts_us;
                    self.state = State::Positioned(Selection {
                        picture: first,
                        first: true,
                        next: Frontier::NeedNext { through },
                    });
                    continue;
                }
                State::Positioned(s) => {
                    if !should_seek(s, t, &self.estimate, &mut self.storage, work) {
                        break s;
                    }
                }
                State::Unpositioned => (),
            }
            checkpoint(cancel)?;
            self.state = State::Unpositioned;
            // Only adjacent keys measure a GOP. A seek can skip whole groups.
            self.estimate.last_key = None;
            self.state = match self.storage.seek_at_or_before(t, cancel)? {
                Landing::Frame(f) if f.pts_us <= t => {
                    self.estimate.observe(&f);
                    State::Positioned(Selection {
                        picture: f,
                        first: false,
                        next: Frontier::NeedNext { through: t },
                    })
                }
                Landing::Frame(_) => {
                    return Err(invalid(SourcePhase::Seek, "landing after target"))
                }
                Landing::BeforeFirst => State::Beginning { target: t },
            };
        };
        loop {
            match &mut selection.next {
                Frontier::NeedNext { through } => {
                    checkpoint(cancel)?;
                    *through = t;
                    let candidate = self.storage.next_frame(cancel)?;
                    if let Some(f) = &candidate {
                        if f.pts_us < selection.picture.pts_us {
                            return Err(invalid(
                                SourcePhase::Receive,
                                "presentation time regressed",
                            ));
                        }
                        self.estimate.observe(f);
                    }
                    selection.next = Frontier::Known {
                        candidate,
                        cached: None,
                    };
                }
                Frontier::Known { candidate, cached } => {
                    if let Some(f) = candidate.take_if(|f| f.pts_us <= t) {
                        *selection = Selection {
                            picture: f,
                            first: false,
                            next: Frontier::NeedNext { through: t },
                        };
                        continue;
                    }
                    checkpoint(cancel)?;
                    let Some(id) = self
                        .serial
                        .checked_add(1)
                        .and_then(|n| ContentId::new(n).ok())
                    else {
                        return Err(StorageError::Failed(SourceError {
                            phase: SourcePhase::Convert,
                            kind: SourceFailureKind::Descriptor,
                            message: "content identity exhausted".into(),
                        }));
                    };
                    let pixels = self
                        .storage
                        .materialise(&selection.picture.handle, cancel)?;
                    self.serial = id.get();
                    let frame = Selection::decoded(&selection.picture, id, &pixels);
                    *cached = Some((id, pixels));
                    return Ok(frame);
                }
            }
        }
    }
}

fn should_seek<S: Storage>(
    s: &Selection<S::Frame>,
    t: i64,
    estimate: &Estimate,
    storage: &mut S,
    work: &mut DecodeWork,
) -> bool {
    if t < s.picture.pts_us {
        return !s.first;
    }
    let frontier = match &s.next {
        Frontier::Known {
            candidate: None, ..
        } => return false,
        Frontier::Known {
            candidate: Some(f), ..
        } => f.pts_us,
        Frontier::NeedNext { through } if t <= *through => return false,
        Frontier::NeedNext { .. } => s.picture.pts_us,
    };
    if t <= frontier || u128::from(t.abs_diff(frontier)) <= estimate.threshold() {
        return false;
    }
    if storage.no_key_ahead(frontier, t) {
        work.seek_vetoes = 1;
        return false;
    }
    true
}

fn answer(frame: Decoded, t: i64) -> Decode {
    if frame.pts_us > t {
        Decode::Opening(frame)
    } else {
        Decode::Frame(frame)
    }
}

impl<S: Storage> FrameSource for Cursor<S> {
    fn input(&self) -> &Input {
        &self.input
    }

    fn frame_at_or_before(
        &mut self,
        t: i64,
        cancel: &Cancel,
        work: &mut DecodeWork,
    ) -> Result<Decode, SourceError> {
        if cancel.is_cancelled() && !matches!(self.state, State::Failed(_)) {
            return Ok(Decode::Cancelled);
        }
        if let State::Positioned(s) = &self.state {
            if let Some(frame) = s.cached(t) {
                return Ok(answer(frame, t));
            }
        }
        let result = self.walk(t, cancel, work);
        let spent = self.storage.take_work();
        work.seek_attempts = spent.seek_attempts;
        work.frames_decoded = spent.frames_decoded;
        let failure = match result {
            Ok(frame) if !cancel.is_cancelled() => return Ok(answer(frame, t)),
            Ok(_) => return Ok(Decode::Cancelled),
            Err(StorageError::Interrupted { needs_seek }) if cancel.is_cancelled() => {
                if needs_seek {
                    self.state = State::Unpositioned;
                }
                return Ok(Decode::Cancelled);
            }
            Err(StorageError::Interrupted { .. }) => SourceError {
                phase: SourcePhase::Receive,
                kind: SourceFailureKind::Decode,
                message: "interruption with a live token".into(),
            },
            Err(StorageError::Failed(e)) => e,
        };
        self.state = State::Failed(failure.clone());
        Err(failure)
    }
}

fn checkpoint(cancel: &Cancel) -> Result<(), StorageError> {
    if cancel.is_cancelled() {
        Err(StorageError::Interrupted { needs_seek: false })
    } else {
        Ok(())
    }
}

fn invalid(phase: SourcePhase, message: &str) -> StorageError {
    StorageError::Failed(SourceError {
        phase,
        kind: SourceFailureKind::Decode,
        message: message.into(),
    })
}
