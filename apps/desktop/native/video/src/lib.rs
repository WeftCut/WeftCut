//! Immutable video inputs and per-timestamp source selection. The host
//! resolves media identity and owns transport, decode admission and display.

use std::{ops::Range, path::PathBuf, sync::Arc};
use weftcut_playback::Grid;

mod animation;
/// Types a host supplies to the scene planner.
pub mod description;
mod pictures;
pub use pictures::{PictureId, PicturePlan, PictureWindow, MAX_PICTURE_RUNS, MAX_PICTURE_UPLOADS};
mod plan;
mod scene;
mod schedule;
mod timing;

pub use plan::{validate_picture, PictureError, PlanError, MAX_PICTURE_BYTES, MAX_PICTURE_SIDE};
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

impl PlaneLayout {
    pub fn bits(self) -> u8 {
        match self {
            Self::Nv12 => 8,
            Self::I420p10 => 10,
        }
    }
}

/// How a source's frames are decoded. The host names it; the engine uses it
/// as named or refuses the source, and never substitutes another.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DecodePath {
    /// Host software decoder.
    Software,
    /// Direct3D 11 hardware decoding.
    D3d11va,
    /// NVIDIA hardware decoding.
    Nvdec,
    /// VA-API decoding on the named device.
    Vaapi { device: String },
    /// VideoToolbox hardware decoding.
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
/// Complete packed 4:2:0 declaration for a decoded frame.
pub struct FrameDesc {
    /// Coded width and height in pixels.
    pub size: (u32, u32),
    /// Plane order and bit depth.
    pub layout: PlaneLayout,
    /// Colour and alpha of the stored samples.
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
    /// Tight storage for a validated even-sized picture.
    pub fn packed_bytes(self) -> Option<u64> {
        let (w, h) = self.size;
        let triple = (u64::from(w) * u64::from(h)).checked_mul(3)?;
        Some(match self.layout {
            PlaneLayout::Nv12 => triple / 2,
            PlaneLayout::I420p10 => triple,
        })
    }

    /// Validate the complete plane declaration before allocating its resources.
    pub fn validate(self) -> Result<(), InvalidPlanes> {
        use weftcut_color::{ColorChain, ColorDesc, Encoding};
        let (w, h) = self.size;
        if w.min(h) == 0 || !w.is_multiple_of(2) || !h.is_multiple_of(2) {
            return Err(InvalidPlanes::Extent);
        }
        if self.color.bits != Some(self.layout.bits())
            || !matches!(self.color.encoding, Encoding::YCbCr(_))
            || ColorChain::new(self.color, ColorDesc::WORKING).is_err()
        {
            return Err(InvalidPlanes::Colour);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
/// Resolved input identity shared by placements of a video.
pub struct Source {
    /// File to open on the decoder owner thread.
    pub path: PathBuf,
    /// Host revision of the content, when known.
    pub version: Option<String>,
    /// Requested decoder, without fallback.
    pub decode_path: DecodePath,
    /// Coded width in pixels.
    pub width: u32,
    /// Coded height in pixels.
    pub height: u32,
    pub format: description::YuvFormat,
    /// YCbCr conversion matrix.
    pub matrix: weftcut_color::Matrix,
    /// Primaries used for conversion.
    pub primaries: weftcut_color::Primaries,
    pub transfer: weftcut_color::Transfer,
    /// True for full-range code values.
    pub full_range: bool,
}

impl Source {
    /// The keyed RGBA input has already passed through the SDR-only NV12 shader.
    #[cfg(windows)]
    pub fn supports_shared_input(&self) -> bool {
        self.format.layout() == PlaneLayout::Nv12
            && self.transfer == weftcut_color::Transfer::Bt1886
    }

    /// The samples presented to the colour chain, after packing.
    pub fn planes(&self) -> FrameDesc {
        use weftcut_color::{Alpha, ColorDesc, Encoding};
        let layout = self.format.layout();
        FrameDesc {
            size: (self.width, self.height),
            layout,
            color: ColorDesc {
                encoding: Encoding::YCbCr(self.matrix),
                primaries: self.primaries,
                full_range: self.full_range,
                alpha: Alpha::Opaque,
                bits: Some(layout.bits()),
                transfer: self.transfer,
            },
        }
    }
}

/// Compiled placement of a video on the root timeline.
pub struct Clip {
    /// Authored layer identity in its composition.
    pub id: Arc<str>,
    /// Immutable source shared by placements.
    pub source: Arc<Source>,
    /// Half-open root microsecond interval, tested after grid selection.
    pub interval: Range<i64>,
    /// Decoder slot shared by nonoverlapping clips.
    pub slot: usize,
    grid: Grid,
    clock: timing::Clock,
    placements: Vec<Arc<str>>,
}

impl Clip {
    /// Floor the exact source instant at the nearest root frame. Outside
    /// the root duration or this clip's visible frames there is no sample.
    pub fn source_us(&self, position_us: i64) -> Option<i64> {
        self.at_frame(timing::sample(self.grid, position_us)?)
    }
    fn at_frame(&self, t: i64) -> Option<i64> {
        self.interval.contains(&t).then_some(())?;
        self.clock.pts(t)
    }
}

/// Bytes per pixel of straight RGBA in four 16-bit integer channels.
pub const RGBA16_BYTES: u64 = 8;
/// Bytes per pixel of packed RGBA8 rows, resident RGBA8 textures and delivery.
pub const RGBA8_BYTES: u64 = 4;
/// Bytes per pixel of a half-float working texture.
pub const WORKING_BYTES: u64 = 8;

const WORD_BYTES: u64 = size_of::<u32>() as u64;
/// A single-parameter effect occupies one opcode and one f32.
pub const EFFECT_BYTES: u64 = 2 * WORD_BYTES;

/// Peak simultaneous cursors, and the bytes of the pictures composition itself
/// allocates. What a cursor's input costs depends on how it is decoded, so the
/// engine adds that.
#[derive(Debug)]
pub struct Demand {
    /// Largest coded extent by area per decoder slot.
    pub decoder_sizes: Vec<(u32, u32)>,
    /// Scene plus working and RGBA8 delivery canvases.
    pub texture_bytes: u64,
    /// Peak for supplied pictures alone, included in both totals.
    pub picture_bytes: u64,
    /// Peak parameter buffer size. The quote also reserves its upload.
    pub effect_bytes: u64,
    /// Scene resources excluding canvases and decoder inputs.
    pub scene_bytes: u64,
}

/// Validated scene with a root frame grid and a decoder schedule.
pub struct Snapshot {
    grid: Grid,
    size: (u32, u32),
    clips: Vec<Clip>,
    first: Option<usize>,
    scene: Arc<scene::Scene>,
    resources: Vec<scene::Resource>,
    scratch: Option<[usize; 2]>,
    pictures: std::collections::BTreeMap<u64, PicturePlan>,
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
        let free = (0..sizes.len()).filter(|&i| !occupied[i]);
        for (entry, slot) in order.iter_mut().filter(|v| v.is_none()).zip(free) {
            *entry = Some(slot);
        }
        let before = sizes.clone();
        let order: Vec<_> = order.into_iter().flatten().collect();
        for (i, &slot) in order.iter().enumerate() {
            sizes[slot] = before[i];
        }
        for clip in &mut self.clips {
            clip.slot = order[clip.slot];
        }
    }

    /// Image and offscreen resources indexed by the draw passes.
    pub fn resources(&self) -> &[Resource] {
        &self.resources
    }

    /// Shared working targets used serially within draws that sample neighbours.
    pub fn filter_targets(&self) -> Option<[usize; 2]> {
        self.scratch
    }

    /// Draws for the nearest root frame, empty outside the root duration.
    pub fn passes(&self, position_us: i64) -> Vec<Pass> {
        let mut plan = scene::FramePlan::new(self);
        plan.render(self, position_us);
        plan.into_passes()
    }

    /// Root presentation grid.
    pub fn grid(&self) -> Grid {
        self.grid
    }

    /// Root picture width and height in output pixels.
    pub fn size(&self) -> (u32, u32) {
        self.size
    }

    /// Resource costs known before transport selection.
    pub fn demand(&self) -> &Demand {
        &self.demand
    }

    /// Index of the earliest scheduled video, if any.
    pub fn first_clip(&self) -> Option<usize> {
        self.first
    }

    /// Video placements in paint order.
    pub fn clips(&self) -> &[Clip] {
        &self.clips
    }

    /// Select the nearest root frame and yield active cursors in paint order, including independent
    /// reads of the same source when it appears on more than one track.
    pub fn active(&self, position_us: i64) -> impl Iterator<Item = (usize, &Clip, i64)> {
        let frame = timing::sample(self.grid, position_us);
        self.clips
            .iter()
            .enumerate()
            .filter_map(move |(i, clip)| Some((i, clip, clip.at_frame(frame?)?)))
    }
}

#[cfg(test)]
#[path = "../tests/internal/sharing.rs"]
mod sharing;
