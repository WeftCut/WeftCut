//! Optional preparation on a borrowed decoder. The host chooses the lookahead
//! timestamp and drops the job on discontinuity or after the old owner exits.

use super::{
    pool::{Opening, Pool},
    Budget, Renderer, Result,
};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use weftcut_playback::Request;
use weftcut_video::{Snapshot, RGBA8_BYTES};

pub struct Preparation {
    snapshot: Arc<Snapshot>,
    index: usize,
    cancel: Arc<AtomicBool>,
    opening: Option<Opening>,
    spare: Pool,
    _grant: Budget,
}

impl Preparation {
    pub fn index(&self) -> usize {
        self.index
    }

    /// Retiring the displaced decoder can overlap the next foreground draw.
    /// Dropping earlier joins the owner before the grant becomes reusable.
    pub fn retired(&self) -> bool {
        self.spare.stopped()
    }

    pub fn cancel(&mut self) {
        self.cancel.store(true, Ordering::Release);
        self.opening = None;
        self.spare.stop();
    }
}

impl Drop for Preparation {
    fn drop(&mut self) {
        self.cancel();
    }
}

impl Renderer<'_> {
    /// The first cut in a lane matters even when another track enters sooner.
    pub fn upcoming(&self, at: i64, horizon: i64) -> Option<usize> {
        if self.pool.width() != self.bindings.len() {
            return None;
        }
        let clips = self.snapshot.clips();
        clips
            .iter()
            .enumerate()
            .filter(|(_, clip)| {
                (1..=horizon).contains(&(clip.interval.start - at))
                    && self.bindings[clip.slot].as_ref().is_some_and(|b| {
                        let current = &clips[b.index];
                        current.interval.contains(&at) && current.source != clip.source
                    })
            })
            .min_by_key(|(_, clip)| clip.interval.start)
            .map(|(i, _)| i)
    }

    /// Prepare one changed source. A shared worker cannot be exchanged
    /// without displacing unrelated decoders.
    pub fn prepare(
        &self,
        future: &Request<Snapshot>,
        grant: Budget,
    ) -> Result<Option<Preparation>> {
        self.validate(future)?;
        if self.pool.width() != self.bindings.len() || grant.workers == 0 || grant.decoders == 0 {
            return Ok(None);
        }
        let Some((index, _, us)) = self
            .snapshot
            .active(future.position_us)
            .find(|(_, clip, _)| {
                self.bindings[clip.slot]
                    .as_ref()
                    .is_some_and(|b| self.snapshot.clips()[b.index].source != clip.source)
            })
        else {
            return Ok(None);
        };
        self.prepare_clip(index, us, grant)
    }

    pub fn prepare_cut(&self, index: usize, grant: Budget) -> Result<Option<Preparation>> {
        let clip = self.snapshot.clips().get(index).ok_or("missing cut")?;
        if self.pool.width() != self.bindings.len() || grant.workers == 0 || grant.decoders == 0 {
            return Ok(None);
        }
        self.prepare_clip(
            index,
            clip.source_us(clip.interval.start).ok_or("invalid cut")?,
            grant,
        )
    }

    fn prepare_clip(&self, index: usize, us: i64, grant: Budget) -> Result<Option<Preparation>> {
        let clip = &self.snapshot.clips()[index];
        // The loan must cover either side of the handoff until retirement.
        let (w, h) = self.snapshot.demand().decoder_sizes[clip.slot];
        let pixels = u64::from(w) * u64::from(h);
        if pixels > grant.pixels || pixels * RGBA8_BYTES > grant.texture_bytes {
            return Ok(None);
        }
        let spare = Pool::new(1, self.pool.backend.clone())?;
        let cancel = Arc::new(AtomicBool::new(false));
        let interrupted = cancel.clone();
        let opening = spare.start(
            clip,
            Some((us, Arc::new(move || interrupted.load(Ordering::Acquire)))),
        )?;
        Ok(Some(Preparation {
            snapshot: self.snapshot.clone(),
            index,
            cancel,
            opening: Some(opening),
            spare,
            _grant: grant,
        }))
    }

    /// At the cut, join the predecode if needed. A declined or cancelled
    /// promotion leaves the regular render path available.
    pub fn promote(&mut self, request: &Request<Snapshot>, job: &mut Preparation) -> Result<bool> {
        self.validate(request)?;
        if !Arc::ptr_eq(&self.snapshot, &job.snapshot) || self.pool.width() != self.bindings.len() {
            return Ok(false);
        }
        let clip = &self.snapshot.clips()[job.index];
        if !clip.interval.contains(&request.position_us) {
            return Ok(false);
        }
        let Some(opening) = job.opening.take() else {
            return Ok(false);
        };
        let surface = opening
            .recv()
            .map_err(|err| err.to_string())
            .and_then(|result| result)
            .inspect_err(|_| job.cancel())?;
        if !self.decoder_device.matches(&surface) {
            job.cancel();
            return Err("decoder adapter mismatch".into());
        }
        let slot = clip.slot;
        Renderer::finish_ahead(&mut self.ahead, slot);
        self.bindings[slot] = None;
        self.pool.exchange(slot, &mut job.spare);
        job.spare.stop();
        self.bind(job.index, surface)?;
        Ok(true)
    }
}
