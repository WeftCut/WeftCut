//! Decoder admission for a live timeline. The host owns shared resource
//! credits. Release follows the join of the displaced FFmpeg owner.

use super::{Governor, Result};
use crate::video::{Budget, Preparation, Renderer};
use std::collections::BTreeSet;
use weftcut_playback::Request;
use weftcut_video::{Snapshot, RGBA8_BYTES};

#[derive(Default)]
pub(super) struct Admission {
    held: BTreeSet<usize>,
    prepared: Option<Preparation>,
    attempted: Option<usize>,
}

impl Admission {
    pub fn reset(&mut self, slots: &[usize]) {
        self.held = slots.iter().copied().collect();
        self.attempted = None;
    }

    pub fn discontinuity(&mut self, governor: &mut impl Governor) -> Result<()> {
        self.attempted = None;
        if self.prepared.take().is_some() {
            governor.spare_retired()?;
        }
        Ok(())
    }

    fn retire(
        &mut self,
        governor: &mut impl Governor,
        gpu: &mut Renderer<'_>,
        slots: &[usize],
    ) -> Result<()> {
        if slots.is_empty() {
            return Ok(());
        }
        for &slot in slots {
            gpu.retire(slot)?;
            self.held.remove(&slot);
        }
        governor.retired(slots)
    }

    pub fn foreground(
        &mut self,
        governor: &mut impl Governor,
        gpu: &mut Renderer<'_>,
        request: &Request<Snapshot>,
        lookahead_us: i64,
    ) -> Result<()> {
        let at = request.position_us;
        let active: BTreeSet<_> = request
            .snapshot
            .active(at)
            .map(|(_, clip, _)| clip.slot)
            .collect();
        let inactive: Vec<_> = self.held.difference(&active).copied().collect();
        let missing: Vec<_> = active.difference(&self.held).copied().collect();
        if !missing.is_empty() {
            // Reclaim retained cursors before cancelling a cut loan. Only
            // repeat admission after an owner actually gave up capacity.
            let mut granted = governor.capacity(&missing)?;
            if !granted && !inactive.is_empty() {
                self.retire(governor, gpu, &inactive)?;
                granted = governor.capacity(&missing)?;
            }
            if !granted && self.prepared.is_some() {
                self.discontinuity(governor)?;
                granted = governor.capacity(&missing)?;
            }
            if !granted {
                return Err("foreground decoder denied".into());
            }
            self.held.extend(missing);
        }
        let clips = request.snapshot.clips();
        let cold: Vec<_> = inactive
            .into_iter()
            .filter(|slot| {
                self.held.contains(slot)
                    && !clips.iter().any(|c| {
                        c.slot == *slot && (1..=lookahead_us).contains(&(c.interval.start - at))
                    })
            })
            .collect();
        self.retire(governor, gpu, &cold)?;
        if let Some(job) = self.prepared.as_mut() {
            let cut = &clips[job.index()];
            if cut.interval.contains(&at) {
                // An unsuccessful speculative decode leaves the regular
                // cursor available for the foreground request.
                let _ = gpu.promote(request, job);
            }
            if job.retired() || at >= cut.interval.end {
                self.discontinuity(governor)?;
            }
        }
        Ok(())
    }

    pub fn prepare(
        &mut self,
        governor: &mut impl Governor,
        gpu: &Renderer<'_>,
        snapshot: &Snapshot,
        at: i64,
        lookahead_us: i64,
    ) -> Result<()> {
        if self.prepared.is_some() {
            return Ok(());
        }
        let Some(index) = gpu.upcoming(at, lookahead_us) else {
            return Ok(());
        };
        if self.attempted == Some(index) {
            return Ok(());
        }
        self.attempted = Some(index);
        let slot = snapshot.clips()[index].slot;
        if !governor.spare(slot)? {
            return Ok(());
        }
        let (w, h) = snapshot.demand().decoder_sizes[slot];
        let pixels = u64::from(w) * u64::from(h);
        let grant = Budget {
            workers: 1,
            decoders: 1,
            pixels,
            texture_bytes: pixels * RGBA8_BYTES,
        };
        self.prepared = gpu.prepare_cut(index, grant).unwrap_or(None);
        if self.prepared.is_none() {
            governor.spare_retired()?
        }
        Ok(())
    }
}
