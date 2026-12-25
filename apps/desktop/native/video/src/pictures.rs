//! Root frame ranges for supplied images and the peak of their residency windows.
use crate::{scene::Size, PlanError, Snapshot, STILL_BYTES, WORKING_BYTES};
use std::{collections::BTreeMap, ops::Range};
use weftcut_playback::Grid;

/// Distances from the render frame on the root grid. Zero covers just the draw.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PictureWindow {
    /// Request this many frames before the first use.
    pub lead: u32,
    /// Retain this many frames after the last use.
    pub behind: u32,
}

impl PictureWindow {
    fn expand(self, draw: &Range<u64>) -> Range<u64> {
        draw.start.saturating_sub(self.lead.into())..draw.end + u64::from(self.behind)
    }
}

/// All placements of one immutable host raster.
pub struct PicturePlan {
    /// Natural pixel dimensions, independent of render scale.
    pub extent: Size,
    draws: Vec<Range<u64>>,
}

impl PicturePlan {
    pub(super) fn new(extent: Size) -> Self {
        Self {
            extent,
            draws: vec![],
        }
    }

    pub(super) fn place(&mut self, grid: Grid, interval: &Range<i64>) {
        let range = grid.lower_bound(interval.start)..grid.lower_bound(interval.end);
        if !range.is_empty() {
            self.draws.push(range);
        }
    }

    pub(super) fn merge(&mut self) {
        self.draws.sort_unstable_by_key(|r| r.start);
        self.draws.dedup_by(|next, current| {
            if next.start > current.end {
                return false;
            }
            current.end = current.end.max(next.end);
            true
        });
    }

    /// Disjoint half-open root frame index ranges, empty if no frame samples the key.
    pub fn draws(&self) -> &[Range<u64>] {
        &self.draws
    }

    /// Whether a draw lies within the window around this root frame.
    pub fn resident(&self, index: u64, window: PictureWindow) -> bool {
        let i = self
            .draws
            .partition_point(|r| window.expand(r).end <= index);
        self.draws
            .get(i)
            .is_some_and(|r| window.expand(r).start <= index)
    }
}

impl Snapshot {
    /// Keys with a nonempty projected layer interval, in ascending order.
    pub fn pictures(&self) -> &BTreeMap<u64, PicturePlan> {
        &self.pictures
    }

    /// Quote the same window that will be used at render time.
    pub fn set_picture_window(&mut self, window: PictureWindow) -> Result<(), PlanError> {
        // Each of at most MAX_SCHEDULED_WINDOWS placements costs at most
        // four packed RGBA8 ceilings. Signed event sums fit in i64.
        let mut events = Vec::new();
        for plan in self.pictures.values() {
            let (w, h) = plan.extent;
            let bytes = (u64::from(w) * u64::from(h) * (WORKING_BYTES + STILL_BYTES)) as i64;
            let mut end = 0;
            for draw in plan.draws() {
                let span = window.expand(draw);
                // Charge only the part not already covered by this key.
                events.push((span.start.max(end), bytes));
                events.push((span.end, -bytes));
                end = span.end;
            }
        }
        // At a common boundary the departing textures leave first.
        events.sort_unstable();
        let mut held = 0;
        let mut peak = 0;
        for (_, delta) in events {
            held += delta;
            peak = peak.max(held);
        }
        let peak = peak as u64;
        let d = &mut self.demand;
        let update = |bytes: u64| {
            (bytes - d.picture_bytes)
                .checked_add(peak)
                .ok_or_else(|| PlanError::Invalid("texture budget overflow".into()))
        };
        (d.scene_bytes, d.texture_bytes) = (update(d.scene_bytes)?, update(d.texture_bytes)?);
        d.picture_bytes = peak;
        Ok(())
    }
}
