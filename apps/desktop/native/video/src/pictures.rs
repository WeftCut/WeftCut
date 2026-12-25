//! Root frame ranges for supplied images and the peak of their residency windows.
use crate::{
    description::PictureSource, scene::Size, timing::Clock, PlanError, Snapshot, STILL_BYTES,
    WORKING_BYTES,
};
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

/// Immutable texture identity. A key can have multiple frames live at once.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PictureId {
    pub key: u64,
    pub frame: u32,
    pub divisor: u16,
}

impl From<u64> for PictureId {
    fn from(key: u64) -> Self {
        Self {
            key,
            frame: 0,
            divisor: 1,
        }
    }
}

pub(crate) struct Placement {
    first: PictureId,
    logical: Size,
    sequence: Option<Sequence>,
}

struct Sequence {
    clock: Clock,
    offset: i64,
    grid: (u32, u32),
    last: u32,
}

impl Placement {
    pub fn new(source: PictureSource, local: &Clock) -> Self {
        Self {
            first: source.first(),
            logical: source.extent,
            sequence: source.sequence.map(|s| Sequence {
                clock: local.sequence(s.start_us, s.rate),
                offset: s.start_us.floor(),
                grid: s.grid,
                last: s.frames - 1,
            }),
        }
    }
    pub fn at(&self, root_us: i64) -> PictureId {
        let Some(s) = &self.sequence else {
            return self.first;
        };
        let us = s
            .clock
            .whole(root_us)
            .saturating_add_signed(i128::from(s.offset));
        let index = Grid::index_before(s.grid.0, s.grid.1, us + 1).expect("validated picture grid");
        PictureId {
            frame: index.min(u64::from(s.last)) as u32,
            ..self.first
        }
    }
}

impl PictureSource {
    fn first(self) -> PictureId {
        PictureId {
            key: self.key,
            frame: 0,
            divisor: self.sequence.map_or(1, |s| s.divisor.get()),
        }
    }
}

struct Run {
    frame: u32,
    draw: Range<u64>,
    through: u64,
}

/// Maximum number of distinct sampled runs across all placements. Bounds
/// planning storage even for a sparse sequence on a very long timeline.
pub const MAX_PICTURE_RUNS: usize = 1 << 20;

/// All placements of a host sequence, including the one-frame case.
pub struct PicturePlan {
    /// Packed dimensions at the requested divisor.
    pub extent: Size,
    pub logical: Size,
    first: PictureId,
    runs: Vec<Run>,
}

impl PicturePlan {
    pub(super) fn new(source: crate::description::PictureSource) -> Self {
        let first = source.first();
        let d = u32::from(first.divisor);
        let (w, h) = source.extent;
        Self {
            extent: (w.div_ceil(d), h.div_ceil(d)),
            logical: source.extent,
            first,
            runs: vec![],
        }
    }

    pub(super) fn place(
        &mut self,
        placement: &Placement,
        grid: Grid,
        interval: &Range<i64>,
        total: &mut usize,
        layer: &str,
    ) -> Result<(), PlanError> {
        if self.logical != placement.logical || self.first != placement.first {
            return Err(PlanError::Picture(
                placement.first.key,
                crate::PictureError::Conflict,
            ));
        }
        let mut start = grid.lower_bound(interval.start);
        let end = grid.lower_bound(interval.end);
        let sample = |i| placement.at(grid.frame(i).unwrap().position_us).frame;
        let last = placement.sequence.as_ref().map_or(0, |s| s.last);
        while start < end {
            if *total == MAX_PICTURE_RUNS {
                return Err(PlanError::Representation(format!(
                    "picture schedule too large on {layer}"
                )));
            }
            *total += 1;
            let frame = sample(start);
            // Most runs end at the next tick. Jump over holds and binary
            // search only if a slow clock repeats a nonterminal frame.
            let mut next = start + 1;
            if frame == last {
                next = end;
            } else if next < end && sample(next) == frame {
                let mut high = end;
                while next < high {
                    let mid = next.midpoint(high);
                    if sample(mid) == frame {
                        next = mid + 1;
                    } else {
                        high = mid;
                    }
                }
            }
            self.runs.push(Run {
                frame,
                draw: start..next,
                through: next,
            });
            start = next;
        }
        Ok(())
    }

    pub(super) fn merge(&mut self) {
        self.runs.sort_unstable_by_key(|r| (r.frame, r.draw.start));
        self.runs.dedup_by(|next, current| {
            if next.frame != current.frame || next.draw.start > current.draw.end {
                return false;
            }
            current.draw.end = current.draw.end.max(next.draw.end);
            true
        });
        self.runs.sort_unstable_by_key(|r| r.draw.start);
        // Prefix maxima allow a binary search past every expired run,
        // including overlapping placements with different local clocks.
        let mut end = 0;
        for r in &mut self.runs {
            end = end.max(r.draw.end);
            r.through = end;
        }
    }

    /// Check a host answer against the quoted packed size.
    pub fn validate(&self, length: usize) -> Result<(), crate::PictureError> {
        let (w, h) = self.extent;
        if length != (w * h * 4) as usize {
            return Err(crate::PictureError::Length);
        }
        Ok(())
    }

    #[cfg(feature = "wgpu")]
    pub(crate) fn matches(&self, id: PictureId, extent: Size) -> bool {
        self.extent == extent && PictureId { frame: 0, ..id } == self.first
    }

    /// One content index per sampled run. Repeated placements can share an index.
    pub fn drawn_frames(&self) -> impl Iterator<Item = u32> + '_ {
        self.runs.iter().map(|r| r.frame)
    }

    /// Disjoint root ranges for the named content frame.
    pub fn draws(&self, frame: u32) -> impl Iterator<Item = &Range<u64>> {
        self.runs
            .iter()
            .filter(move |r| r.frame == frame)
            .map(|r| &r.draw)
    }

    fn within(
        &self,
        index: u64,
        window: PictureWindow,
    ) -> impl Iterator<Item = (u64, PictureId)> + '_ {
        let i = self
            .runs
            .partition_point(|r| r.through + u64::from(window.behind) <= index);
        self.runs[i..]
            .iter()
            .take_while(move |r| window.expand(&r.draw).start <= index)
            .filter(move |r| index < window.expand(&r.draw).end)
            .map(move |r| {
                (
                    r.draw.start.max(index),
                    PictureId {
                        frame: r.frame,
                        ..self.first
                    },
                )
            })
    }

    /// One entry per sampled run intersecting the inclusive window.
    pub fn resident(
        &self,
        index: u64,
        window: PictureWindow,
    ) -> impl Iterator<Item = PictureId> + '_ {
        self.within(index, window).map(|(_, id)| id)
    }
}

impl Snapshot {
    /// Earliest upcoming draw of each texture from the current frame through the lead.
    pub fn picture_needs(&self, index: u64, lead: u32) -> BTreeMap<PictureId, u64> {
        let mut needs = BTreeMap::new();
        for plan in self.pictures.values() {
            for (first, id) in plan.within(index, PictureWindow { lead, behind: 0 }) {
                needs.entry(id).or_insert(first);
            }
        }
        needs
    }

    /// Keys with a nonempty projected layer interval, in ascending order.
    pub fn pictures(&self) -> &BTreeMap<u64, PicturePlan> {
        &self.pictures
    }

    /// Unique immutable textures required at one render position.
    pub fn resident_pictures(
        &self,
        index: u64,
        window: PictureWindow,
    ) -> std::collections::BTreeSet<PictureId> {
        self.pictures
            .values()
            .flat_map(|plan| plan.resident(index, window))
            .collect()
    }

    /// Quote the same window that will be used at render time.
    pub fn set_picture_window(&mut self, window: PictureWindow) -> Result<(), PlanError> {
        let mut events = Vec::new();
        for plan in self.pictures.values() {
            let (w, h) = plan.extent;
            let bytes = (u64::from(w) * u64::from(h) * (WORKING_BYTES + STILL_BYTES)) as i64;
            let mut ends = std::collections::HashMap::new();
            for run in &plan.runs {
                let span = window.expand(&run.draw);
                let end = ends.entry(run.frame).or_insert(0);
                events.push((span.start.max(*end), bytes));
                events.push((span.end, -bytes));
                *end = span.end;
            }
        }
        let peak = crate::schedule::peak(events);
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
