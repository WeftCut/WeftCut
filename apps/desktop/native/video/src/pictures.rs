//! Root frame ranges for supplied images and the peak of their residency windows.
use crate::{
    description::PictureSource, scene::Size, timing::Clock, PlanError, Snapshot, RGBA16_BYTES,
    RGBA8_BYTES, WORKING_BYTES,
};
use std::{collections::BTreeMap, ops::Range};
use weftcut_color::ColorDesc;
use weftcut_playback::Grid;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PictureFormat {
    Rgba8,
    Wide,
}

impl PictureFormat {
    pub(crate) fn from_source(color: ColorDesc) -> Self {
        match color.bits {
            Some(..=8) => Self::Rgba8,
            _ => Self::Wide,
        }
    }

    pub(crate) fn select<T>(self, rgba8: T, wide: T) -> T {
        match self {
            Self::Rgba8 => rgba8,
            Self::Wide => wide,
        }
    }

    pub(crate) fn packed(self) -> u64 {
        self.select(RGBA8_BYTES, RGBA16_BYTES)
    }

    fn resident(self) -> u64 {
        self.select(RGBA8_BYTES, WORKING_BYTES)
    }
}

#[test]
fn source_depth_selects_both_packed_and_resident_precision() {
    for bits in [Some(7), Some(8), Some(9), Some(10), Some(16), None] {
        let format = PictureFormat::from_source(ColorDesc {
            bits,
            ..ColorDesc::SRGB_STRAIGHT
        });
        let expected = match bits {
            Some(7 | 8) => (PictureFormat::Rgba8, RGBA8_BYTES, RGBA8_BYTES),
            _ => (PictureFormat::Wide, RGBA16_BYTES, WORKING_BYTES),
        };
        assert_eq!((format, format.packed(), format.resident()), expected);
    }
}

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
    // Both kinds of host binding currently supply straight sRGB bytes.
    pub(crate) fn format(self) -> PictureFormat {
        PictureFormat::from_source(ColorDesc::SRGB_STRAIGHT)
    }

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

/// Upload sources per scene. A full batch retires before the next allocation.
pub const MAX_PICTURE_UPLOADS: usize = 1;

/// Maximum number of distinct sampled runs across all placements. Bounds
/// planning storage even for a sparse sequence on a very long timeline.
pub const MAX_PICTURE_RUNS: usize = 1 << 20;

/// All placements of a host sequence, including the one-frame case.
pub struct PicturePlan {
    /// Packed dimensions at the requested divisor.
    pub extent: Size,
    pub logical: Size,
    pub(crate) format: PictureFormat,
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
            format: source.format(),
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

    fn area(&self) -> u64 {
        u64::from(self.extent.0) * u64::from(self.extent.1)
    }

    fn upload_bytes(&self) -> u64 {
        self.area() * self.format.packed()
    }

    /// Check a host answer against the quoted packed size.
    pub fn validate(&self, length: usize) -> Result<(), crate::PictureError> {
        if length as u64 != self.upload_bytes() {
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
        let mut upload = 0;
        for plan in self.pictures.values().filter(|p| !p.runs.is_empty()) {
            upload = upload.max(plan.upload_bytes());
            let bytes = (plan.area() * plan.format.resident()) as i64;
            let mut ends = std::collections::HashMap::new();
            for run in &plan.runs {
                let span = window.expand(&run.draw);
                let end = ends.entry(run.frame).or_insert(0);
                events.push((span.start.max(*end), bytes));
                events.push((span.end, -bytes));
                *end = span.end;
            }
        }
        let peak = crate::schedule::peak(events) + upload * MAX_PICTURE_UPLOADS as u64;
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
