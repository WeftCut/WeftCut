//! Decoder admission for a live timeline. The host owns shared resource
//! credits. Release follows the join of the displaced FFmpeg owner.

use super::{send, Input, Result};
use serde_json::json;
use std::collections::BTreeSet;
use weftcut_engine::video::{Budget, Preparation, Renderer};
use weftcut_playback::Request;
use weftcut_video::{Snapshot, RGBA8_BYTES};

const LOOKAHEAD_US: i64 = 250_000;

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

    pub fn discontinuity(&mut self) -> Result<()> {
        self.attempted = None;
        if self.prepared.take().is_some() {
            send(json!({"type":"retired","spare":true}))?;
        }
        Ok(())
    }

    fn retire(&mut self, gpu: &mut Renderer<'_>, slots: &[usize]) -> Result<()> {
        if slots.is_empty() {
            return Ok(());
        }
        for &slot in slots {
            gpu.retire(slot)?;
            self.held.remove(&slot);
        }
        send(json!({"type":"retired","slots":slots}))
    }

    pub fn foreground(
        &mut self,
        input: &Input,
        gpu: &mut Renderer<'_>,
        request: &Request<Snapshot>,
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
            let mut granted = input.capacity(&missing, false)?;
            if !granted && !inactive.is_empty() {
                self.retire(gpu, &inactive)?;
                granted = input.capacity(&missing, false)?;
            }
            if !granted && self.prepared.is_some() {
                self.discontinuity()?;
                granted = input.capacity(&missing, false)?;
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
                        c.slot == *slot && (1..=LOOKAHEAD_US).contains(&(c.interval.start - at))
                    })
            })
            .collect();
        self.retire(gpu, &cold)?;
        if let Some(job) = self.prepared.as_mut() {
            let cut = &clips[job.index()];
            if cut.interval.contains(&at) {
                // An unsuccessful speculative decode leaves the regular
                // cursor available for the foreground request.
                let _ = gpu.promote(request, job);
            }
            if job.retired() || at >= cut.interval.end {
                self.discontinuity()?;
            }
        }
        Ok(())
    }

    pub fn prepare(
        &mut self,
        input: &Input,
        gpu: &Renderer<'_>,
        snapshot: &Snapshot,
        at: i64,
    ) -> Result<()> {
        if self.prepared.is_some() {
            return Ok(());
        }
        let Some(index) = gpu.upcoming(at, LOOKAHEAD_US) else {
            return Ok(());
        };
        if self.attempted == Some(index) {
            return Ok(());
        }
        self.attempted = Some(index);
        let slot = snapshot.clips()[index].slot;
        if !input.capacity(&[slot], true)? {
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
            send(json!({"type":"retired","spare":true}))?
        }
        Ok(())
    }
}
