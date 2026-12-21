//! Immutable video inputs and per-timestamp source selection. The host
//! resolves media identity and owns transport, decode admission and display.

use std::{ops::Range, path::PathBuf};
use weftcut_playback::Grid;

mod animation;
pub mod description;
mod plan;
mod scene;
mod schedule;
mod timing;

pub use plan::PlanError;
pub use scene::{Draw, DrawParams, Pass, Resource, TextureSource};

#[cfg(feature = "wgpu")]
pub mod compositor;

/// How a decoded picture's 4:2:0 planes are packed, one after the other with no
/// row padding.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PlaneLayout {
    /// Eight bits: Y, then interleaved Cb and Cr.
    Nv12,
    /// Ten bits in little-endian u16: Y, Cb, Cr.
    I420p10,
}

/// How a source's frames are decoded. The host names it; the engine uses it
/// as named or refuses the source, and never substitutes another.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DecodePath {
    Software,
    D3d11va,
    Nvdec,
    Vaapi { device: String },
    VideoToolbox,
}

impl DecodePath {
    /// The name in the stage packet's `decode_path.lane`.
    pub fn wire_name(&self) -> &'static str {
        match self {
            Self::Software => "sw",
            Self::D3d11va => "d3d11va",
            Self::Nvdec => "nvdec",
            Self::Vaapi { .. } => "vaapi",
            Self::VideoToolbox => "videotoolbox",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameDesc {
    pub size: (u32, u32),
    pub layout: PlaneLayout,
    pub color: weftcut_color::ColorDesc,
}

/// The colour or extent cannot describe the supplied packed planes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvalidPlanes {
    /// An empty or odd-sized 4:2:0 picture.
    Extent,
    /// The descriptor conflicts with the layout or has no working-space chain.
    Colour,
}
impl std::fmt::Display for InvalidPlanes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Extent => "4:2:0 planes require even dimensions",
            Self::Colour => "incompatible 4:2:0 layout or colour",
        })
    }
}
impl std::error::Error for InvalidPlanes {}

impl FrameDesc {
    /// Validate the complete plane declaration before allocating its resources.
    pub fn validate(self) -> Result<(), InvalidPlanes> {
        use weftcut_color::{ColorChain, ColorDesc, Encoding};
        let bits = match self.layout {
            PlaneLayout::Nv12 => 8,
            PlaneLayout::I420p10 => 10,
        };
        let (w, h) = self.size;
        if w.min(h) == 0 || !w.is_multiple_of(2) || !h.is_multiple_of(2) {
            return Err(InvalidPlanes::Extent);
        }
        if self.color.bits != Some(bits)
            || !matches!(self.color.encoding, Encoding::YCbCr(_))
            || ColorChain::new(self.color, ColorDesc::WORKING).is_err()
        {
            return Err(InvalidPlanes::Colour);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Source {
    pub path: PathBuf,
    pub version: Option<String>,
    pub decode_path: DecodePath,
    pub width: u32,
    pub height: u32,
    pub matrix: weftcut_color::Matrix,
    pub primaries: weftcut_color::Primaries,
    pub full_range: bool,
}

pub struct Clip {
    pub id: String,
    pub source: Source,
    pub interval: Range<i64>,
    pub slot: usize,
    clock: timing::Clock,
    placements: Vec<String>,
}

impl Clip {
    pub fn source_us(&self, position_us: i64) -> Option<i64> {
        self.interval
            .contains(&position_us)
            .then(|| self.clock.pts(position_us))
    }
}

/// Bytes per pixel of the largest accepted still upload (RGBA16).
pub const STILL_BYTES: u64 = 8;
/// Bytes per pixel of an RGBA8 decoded picture or output.
pub const RGBA8_BYTES: u64 = 4;
/// Bytes per pixel of every picture composition writes to.
pub const WORKING_BYTES: u64 = 8;

/// Peak simultaneous cursors, and the bytes of the pictures composition itself
/// allocates. What a cursor's input costs depends on how it is decoded, so the
/// engine adds that.
#[derive(Debug)]
pub struct Demand {
    pub decoder_sizes: Vec<(u32, u32)>,
    pub texture_bytes: u64,
    pub scene_bytes: u64,
}

pub struct Snapshot {
    grid: Grid,
    size: (u32, u32),
    clips: Vec<Clip>,
    first: Option<usize>,
    scene: std::sync::Arc<scene::Scene>,
    resources: Vec<scene::Resource>,
    demand: Demand,
}

impl Snapshot {
    /// Keep surviving clip IDs on the same decoder when paint order
    /// changes. Only permute whole slots so non-overlap stays invariant.
    pub fn align_slots(&mut self, previous: &Self) {
        let old: std::collections::HashMap<_, _> = previous
            .clips
            .iter()
            .map(|c| ((&c.placements, &c.id), c))
            .collect();
        let sizes = &mut self.demand.decoder_sizes;
        let mut occupied = vec![false; sizes.len()];
        let mut order = vec![None; sizes.len()];
        for clip in &self.clips {
            let Some(prior) = old.get(&(&clip.placements, &clip.id)) else {
                continue;
            };
            if prior.slot < sizes.len()
                && !occupied[prior.slot]
                && order[clip.slot].is_none()
                && prior.source == clip.source
                && previous.demand.decoder_sizes[prior.slot] == sizes[clip.slot]
            {
                occupied[prior.slot] = true;
                order[clip.slot] = Some(prior.slot);
            }
        }
        let mut free = (0..sizes.len()).filter(|&i| !occupied[i]);
        let before = sizes.clone();
        let order: Vec<_> = order
            .into_iter()
            .map(|index| index.unwrap_or_else(|| free.next().unwrap()))
            .collect();
        for (i, &slot) in order.iter().enumerate() {
            sizes[slot] = before[i];
        }
        for clip in &mut self.clips {
            clip.slot = order[clip.slot];
        }
    }

    pub fn resources(&self) -> &[Resource] {
        &self.resources
    }

    pub fn passes(&self, position_us: i64) -> Vec<Pass> {
        let mut plan = scene::FramePlan::new(self);
        plan.render(self, position_us);
        plan.into_passes()
    }

    pub fn grid(&self) -> Grid {
        self.grid
    }

    pub fn size(&self) -> (u32, u32) {
        self.size
    }

    pub fn demand(&self) -> &Demand {
        &self.demand
    }

    pub fn first_clip(&self) -> Option<usize> {
        self.first
    }

    pub fn clips(&self) -> &[Clip] {
        &self.clips
    }

    /// Yields the active cursors in paint order, including independent
    /// reads of the same source when it appears on more than one track.
    pub fn active(&self, position_us: i64) -> impl Iterator<Item = (usize, &Clip, i64)> {
        self.clips
            .iter()
            .enumerate()
            .filter_map(move |(i, clip)| Some((i, clip, clip.source_us(position_us)?)))
    }
}
