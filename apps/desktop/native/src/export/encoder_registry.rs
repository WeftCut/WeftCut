//! FFmpeg encoder registry and capability resolver.
//!
//! Callers describe export intent without naming an FFmpeg library. This
//! module owns the catalog of known encoder adapters, their platform order,
//! real one-frame capability probes, cached selection, and every output-side
//! encoder argument. Its single external seam is
//! `EncoderRegistry::resolve(EncoderIntent)`: success is a complete
//! `EncoderPlan`; failure is a structured `EncodeUnavailable`. Explicit hardware
//! diagnostics reuse those adapters/probes without publishing an export plan.

use std::collections::HashMap;
use std::ffi::OsString;
use std::fmt;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::time::timeout;
use tracing::{debug, info, warn};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum VideoCodec {
    H264,
    Hevc,
    Av1,
    Prores,
    Dnxhr,
}

impl VideoCodec {
    pub(crate) fn parse(value: &str) -> Result<Self, EncodeUnavailable> {
        match value {
            "h264" => Ok(Self::H264),
            "hevc" => Ok(Self::Hevc),
            "av1" => Ok(Self::Av1),
            "prores" => Ok(Self::Prores),
            "dnxhr" => Ok(Self::Dnxhr),
            _ => Err(EncodeUnavailable::invalid(
                "codec",
                value,
                "expected h264, hevc, av1, prores, or dnxhr",
            )),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::Hevc => "hevc",
            Self::Av1 => "av1",
            Self::Prores => "prores",
            Self::Dnxhr => "dnxhr",
        }
    }
}

impl fmt::Display for VideoCodec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum BitDepth {
    Eight,
    Ten,
}

impl BitDepth {
    pub(crate) fn from_raw_pixel_format(value: &str) -> Result<Self, EncodeUnavailable> {
        match value {
            "yuv420p" | "yuv422p" => Ok(Self::Eight),
            "yuv420p10le" | "yuv422p10le" => Ok(Self::Ten),
            _ => Err(EncodeUnavailable::invalid(
                "pixFmt",
                value,
                "expected yuv420p, yuv420p10le, yuv422p, or yuv422p10le",
            )),
        }
    }

    pub(crate) fn bits(self) -> u8 {
        match self {
            Self::Eight => 8,
            Self::Ten => 10,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Acceleration {
    Automatic,
    Software,
}

impl fmt::Display for Acceleration {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Automatic => "automatic",
            Self::Software => "software",
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BitrateMode {
    Variable,
    Constant,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProresProfile {
    Proxy,
    Lt,
    Standard,
    Hq,
}

impl ProresProfile {
    pub(crate) fn parse(value: Option<&str>) -> Result<Self, EncodeUnavailable> {
        match value.unwrap_or("422") {
            "proxy" => Ok(Self::Proxy),
            "lt" => Ok(Self::Lt),
            "422" => Ok(Self::Standard),
            "hq" => Ok(Self::Hq),
            value => Err(EncodeUnavailable::invalid(
                "profile",
                value,
                "expected proxy, lt, 422, or hq for ProRes",
            )),
        }
    }

    fn ffmpeg_value(self) -> &'static str {
        match self {
            Self::Proxy => "0",
            Self::Lt => "1",
            Self::Standard => "2",
            Self::Hq => "3",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DnxhrProfile {
    Lb,
    Sq,
    Hq,
}

impl DnxhrProfile {
    pub(crate) fn parse(value: Option<&str>) -> Result<Self, EncodeUnavailable> {
        match value.unwrap_or("sq") {
            "lb" => Ok(Self::Lb),
            "sq" => Ok(Self::Sq),
            "hq" => Ok(Self::Hq),
            value => Err(EncodeUnavailable::invalid(
                "profile",
                value,
                "expected lb, sq, or hq for DNxHR",
            )),
        }
    }

    fn ffmpeg_value(self) -> &'static str {
        match self {
            Self::Lb => "dnxhr_lb",
            Self::Sq => "dnxhr_sq",
            Self::Hq => "dnxhr_hq",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RateControl {
    /// A bitrate target, optionally constrained. `max_bps` is the VBV ceiling
    /// (`-maxrate`) and `buffer_bits` its averaging window (`-bufsize`); both
    /// `None` mean "unconstrained", which for `Variable` is plain ABR — no
    /// ceiling arg is emitted at all. `Constant` pins the ceiling to the
    /// target itself and ignores `max_bps`, because CBR has no peak distinct
    /// from its average; a stale peak carried over from VBR must not leak in.
    Bitrate {
        target_bps: u64,
        mode: BitrateMode,
        max_bps: Option<u64>,
        buffer_bits: Option<u64>,
    },
    ConstantQuality {
        quality: u32,
    },
    ProresProfile(ProresProfile),
    DnxhrProfile(DnxhrProfile),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum RateControlKind {
    /// A target bitrate with nothing holding it.
    Bitrate,
    /// A target bitrate under a peak. Its own capability, as constant bitrate
    /// is: SVT-AV1 takes a target but neither a peak nor a constant rate.
    BitratePeak,
    BitrateConstant,
    ConstantQuality,
    ProresProfile,
    DnxhrProfile,
}

impl RateControl {
    fn kind(self) -> RateControlKind {
        match self {
            Self::Bitrate {
                mode: BitrateMode::Constant,
                ..
            } => RateControlKind::BitrateConstant,
            Self::Bitrate {
                max_bps: Some(_), ..
            } => RateControlKind::BitratePeak,
            Self::Bitrate { .. } => RateControlKind::Bitrate,
            Self::ConstantQuality { .. } => RateControlKind::ConstantQuality,
            Self::ProresProfile(_) => RateControlKind::ProresProfile,
            Self::DnxhrProfile(_) => RateControlKind::DnxhrProfile,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Speed {
    Fast,
    Medium,
    Slow,
}

impl Speed {
    pub(crate) fn parse(value: Option<&str>) -> Result<Self, EncodeUnavailable> {
        match value.unwrap_or("medium") {
            "fast" => Ok(Self::Fast),
            "medium" => Ok(Self::Medium),
            "slow" => Ok(Self::Slow),
            value => Err(EncodeUnavailable::invalid(
                "preset",
                value,
                "expected fast, medium, or slow",
            )),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Fast => "fast",
            Self::Medium => "medium",
            Self::Slow => "slow",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OutputContainer {
    Mp4,
    Mov,
    Matroska,
}

impl OutputContainer {
    pub(crate) fn from_path(path: &Path) -> Result<Self, EncodeUnavailable> {
        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        match extension.as_str() {
            "mp4" => Ok(Self::Mp4),
            "mov" => Ok(Self::Mov),
            "mkv" => Ok(Self::Matroska),
            _ => Err(EncodeUnavailable::invalid(
                "outputPath",
                path.display().to_string(),
                "native video output must use .mp4, .mov, or .mkv",
            )),
        }
    }
}

/// Library-agnostic request presented at the registry seam.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct EncoderIntent {
    pub codec: VideoCodec,
    pub bit_depth: BitDepth,
    pub acceleration: Acceleration,
    pub rate_control: RateControl,
    pub speed: Speed,
    pub gop_frames: u64,
    pub container: OutputContainer,
    /// Encode with `AdapterId::low_memory_args`: the export was admitted on
    /// the rung that trades compression for memory (ADR 0206).
    pub low_memory: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SelectedAcceleration {
    Hardware,
    Software,
}

/// Everything the sink needs on the output side of its FFmpeg invocation.
/// The sink owns raw-frame input/process lifecycle only; it must not append or
/// reinterpret encoder arguments after this plan.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct EncoderPlan {
    pub codec: VideoCodec,
    pub bit_depth: BitDepth,
    pub encoder_name: &'static str,
    pub acceleration: SelectedAcceleration,
    pub ffmpeg_args: Vec<OsString>,
    /// The registry's cached choice this plan came from; `None` for a probe's
    /// own plan. An encode that fails with it withdraws it.
    pub selection: Option<Selection>,
    adapter: AdapterId,
    speed: Speed,
    /// The low-memory arguments are in `ffmpeg_args`. False for an adapter
    /// that has none, whatever the intent asked.
    pub low_memory: bool,
}

/// Tags the frames bt709/limited (raw frames carry no colour metadata) so every
/// encoder family writes the full colour 4-tuple.
const COLOR_TAG_FILTER: &str =
    "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv";

/// The render node hardware decode opens too (`jobs::hwaccel`).
const VAAPI_DEVICE: &str = "/dev/dri/renderD128";

#[cfg(test)]
impl EncoderPlan {
    /// A plan with hand-written arguments, for tests of what is built around
    /// one.
    pub(crate) fn for_test(
        encoder_name: &'static str,
        bit_depth: BitDepth,
        ffmpeg_args: Vec<OsString>,
    ) -> Self {
        let adapter = *tests::ALL_ADAPTERS
            .iter()
            .find(|adapter| adapter.name() == encoder_name)
            .unwrap();
        Self {
            codec: adapter.codec(),
            bit_depth,
            encoder_name,
            acceleration: if adapter.is_hardware() {
                SelectedAcceleration::Hardware
            } else {
                SelectedAcceleration::Software
            },
            ffmpeg_args,
            selection: None,
            adapter,
            speed: Speed::Medium,
            low_memory: false,
        }
    }
}

impl EncoderPlan {
    /// The encoder process's working memory for frames of this size, in MiB.
    pub(crate) fn memory_mib(&self, width: u32, height: u32) -> u64 {
        encoder_memory_mib(
            self.adapter,
            self.bit_depth,
            self.speed,
            self.low_memory,
            width,
            height,
        )
    }

    /// Global arguments that must come before the first `-i`.
    pub(crate) fn device_args(&self) -> &'static [&'static str] {
        if self.is_vaapi() {
            &["-vaapi_device", VAAPI_DEVICE]
        } else {
            &[]
        }
    }

    /// The `-vf` chain for software frames entering this plan's encoder. VAAPI
    /// encoders take only hardware surfaces: without the upload FFmpeg cannot
    /// negotiate a format and the probe rejects every VAAPI adapter.
    pub(crate) fn video_filter(&self) -> String {
        if !self.is_vaapi() {
            return COLOR_TAG_FILTER.to_owned();
        }
        let sw_format = match self.bit_depth {
            BitDepth::Eight => "nv12",
            BitDepth::Ten => "p010",
        };
        format!("{COLOR_TAG_FILTER},format={sw_format},hwupload")
    }

    fn is_vaapi(&self) -> bool {
        self.encoder_name.ends_with("_vaapi")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EncoderAttempt {
    pub adapter: String,
    pub reason: String,
}

/// A typed failure at the registry seam. `NoCapableEncoder` preserves every
/// adapter tried and why it failed; `InvalidIntent` reports a rejected
/// library-agnostic request before any process is spawned.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum EncodeUnavailable {
    InvalidIntent {
        field: String,
        value: String,
        reason: String,
    },
    NoCapableEncoder {
        codec: VideoCodec,
        bit_depth: BitDepth,
        acceleration: Acceleration,
        attempts: Vec<EncoderAttempt>,
    },
}

impl EncodeUnavailable {
    fn invalid(
        field: impl Into<String>,
        value: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        Self::InvalidIntent {
            field: field.into(),
            value: value.into(),
            reason: reason.into(),
        }
    }
}

impl fmt::Display for EncodeUnavailable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidIntent {
                field,
                value,
                reason,
            } => write!(f, "invalid encoder intent {field}={value:?}: {reason}"),
            Self::NoCapableEncoder {
                codec,
                bit_depth,
                acceleration,
                attempts,
            } => {
                write!(
                    f,
                    "no usable FFmpeg encoder for {codec} {}-bit ({acceleration})",
                    bit_depth.bits()
                )?;
                if !attempts.is_empty() {
                    f.write_str("; tried ")?;
                    for (index, attempt) in attempts.iter().enumerate() {
                        if index > 0 {
                            f.write_str(", ")?;
                        }
                        write!(f, "{} ({})", attempt.adapter, attempt.reason)?;
                    }
                }
                Ok(())
            }
        }
    }
}

impl std::error::Error for EncodeUnavailable {}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Platform {
    Windows,
    Macos,
    Linux,
}

impl Platform {
    fn current() -> Self {
        if cfg!(target_os = "windows") {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::Macos
        } else {
            Self::Linux
        }
    }

    fn hardware_families(self) -> &'static [HardwareFamily] {
        match self {
            Self::Windows => &[
                HardwareFamily::Nvenc,
                HardwareFamily::Qsv,
                HardwareFamily::Amf,
            ],
            Self::Macos => &[HardwareFamily::VideoToolbox],
            Self::Linux => &[HardwareFamily::Nvenc, HardwareFamily::Vaapi],
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HardwareFamily {
    Nvenc,
    Qsv,
    Amf,
    VideoToolbox,
    Vaapi,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum AdapterId {
    H264Nvenc,
    HevcNvenc,
    Av1Nvenc,
    H264Qsv,
    HevcQsv,
    Av1Qsv,
    H264Amf,
    HevcAmf,
    Av1Amf,
    H264VideoToolbox,
    HevcVideoToolbox,
    H264Vaapi,
    HevcVaapi,
    Av1Vaapi,
    Libx264,
    Libx265,
    LibsvtAv1,
    LibaomAv1,
    ProresKs,
    Dnxhd,
}

impl AdapterId {
    fn for_hardware(family: HardwareFamily, codec: VideoCodec) -> Option<Self> {
        match (family, codec) {
            (HardwareFamily::Nvenc, VideoCodec::H264) => Some(Self::H264Nvenc),
            (HardwareFamily::Nvenc, VideoCodec::Hevc) => Some(Self::HevcNvenc),
            (HardwareFamily::Nvenc, VideoCodec::Av1) => Some(Self::Av1Nvenc),
            (HardwareFamily::Qsv, VideoCodec::H264) => Some(Self::H264Qsv),
            (HardwareFamily::Qsv, VideoCodec::Hevc) => Some(Self::HevcQsv),
            (HardwareFamily::Qsv, VideoCodec::Av1) => Some(Self::Av1Qsv),
            (HardwareFamily::Amf, VideoCodec::H264) => Some(Self::H264Amf),
            (HardwareFamily::Amf, VideoCodec::Hevc) => Some(Self::HevcAmf),
            (HardwareFamily::Amf, VideoCodec::Av1) => Some(Self::Av1Amf),
            (HardwareFamily::VideoToolbox, VideoCodec::H264) => Some(Self::H264VideoToolbox),
            (HardwareFamily::VideoToolbox, VideoCodec::Hevc) => Some(Self::HevcVideoToolbox),
            (HardwareFamily::Vaapi, VideoCodec::H264) => Some(Self::H264Vaapi),
            (HardwareFamily::Vaapi, VideoCodec::Hevc) => Some(Self::HevcVaapi),
            (HardwareFamily::Vaapi, VideoCodec::Av1) => Some(Self::Av1Vaapi),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::H264Nvenc => "h264_nvenc",
            Self::HevcNvenc => "hevc_nvenc",
            Self::Av1Nvenc => "av1_nvenc",
            Self::H264Qsv => "h264_qsv",
            Self::HevcQsv => "hevc_qsv",
            Self::Av1Qsv => "av1_qsv",
            Self::H264Amf => "h264_amf",
            Self::HevcAmf => "hevc_amf",
            Self::Av1Amf => "av1_amf",
            Self::H264VideoToolbox => "h264_videotoolbox",
            Self::HevcVideoToolbox => "hevc_videotoolbox",
            Self::H264Vaapi => "h264_vaapi",
            Self::HevcVaapi => "hevc_vaapi",
            Self::Av1Vaapi => "av1_vaapi",
            Self::Libx264 => "libx264",
            Self::Libx265 => "libx265",
            Self::LibsvtAv1 => "libsvtav1",
            Self::LibaomAv1 => "libaom-av1",
            Self::ProresKs => "prores_ks",
            Self::Dnxhd => "dnxhd",
        }
    }

    fn codec(self) -> VideoCodec {
        match self {
            Self::H264Nvenc
            | Self::H264Qsv
            | Self::H264Amf
            | Self::H264VideoToolbox
            | Self::H264Vaapi
            | Self::Libx264 => VideoCodec::H264,
            Self::HevcNvenc
            | Self::HevcQsv
            | Self::HevcAmf
            | Self::HevcVideoToolbox
            | Self::HevcVaapi
            | Self::Libx265 => VideoCodec::Hevc,
            Self::Av1Nvenc
            | Self::Av1Qsv
            | Self::Av1Amf
            | Self::Av1Vaapi
            | Self::LibsvtAv1
            | Self::LibaomAv1 => VideoCodec::Av1,
            Self::ProresKs => VideoCodec::Prores,
            Self::Dnxhd => VideoCodec::Dnxhr,
        }
    }

    fn is_hardware(self) -> bool {
        !matches!(
            self,
            Self::Libx264
                | Self::Libx265
                | Self::LibsvtAv1
                | Self::LibaomAv1
                | Self::ProresKs
                | Self::Dnxhd
        )
    }

    fn supports_bit_depth(self, bit_depth: BitDepth) -> bool {
        match self.codec() {
            VideoCodec::H264 | VideoCodec::Dnxhr => bit_depth == BitDepth::Eight,
            VideoCodec::Prores => bit_depth == BitDepth::Ten,
            VideoCodec::Hevc | VideoCodec::Av1 => true,
        }
    }

    /// Arguments that make the encoder hold the fewest frames: no look-ahead
    /// and no B-frames, so each frame leaves before the next is taken. The
    /// file is larger at the same quality, or lower in quality at the same
    /// bitrate. Empty for an encoder outside `low_memory_adapters`.
    fn low_memory_args(self) -> &'static [&'static str] {
        match self {
            Self::Libx264 | Self::Libx265 => &["-tune", "zerolatency"],
            Self::LibaomAv1 => &["-lag-in-frames", "0"],
            _ => &[],
        }
    }
}

const H264_SOFTWARE: &[AdapterId] = &[AdapterId::Libx264];
const HEVC_SOFTWARE: &[AdapterId] = &[AdapterId::Libx265];
// The pinned Windows Essentials build has libaom but not libsvtav1; Linux's
// BtbN GPL build has libsvtav1. Both are catalog entries and both are probed.
const AV1_SOFTWARE: &[AdapterId] = &[AdapterId::LibsvtAv1, AdapterId::LibaomAv1];

fn software_adapters(codec: VideoCodec) -> &'static [AdapterId] {
    match codec {
        VideoCodec::H264 => H264_SOFTWARE,
        VideoCodec::Hevc => HEVC_SOFTWARE,
        VideoCodec::Av1 => AV1_SOFTWARE,
        VideoCodec::Prores => &[AdapterId::ProresKs],
        VideoCodec::Dnxhr => &[AdapterId::Dnxhd],
    }
}

/// Working memory of the sink's encoder process, in MiB: what it holds apart
/// from the frames, plus a number of bytes per pixel of the picture that
/// stands for the frames it keeps (look-ahead, B-frames, references, one per
/// thread). The figures are the measured peaks of the bundled builds at four
/// threads, the most a task is given, plus a tenth
/// (docs/notes/export-encoder-memory-2027-01.md). An adapter never measured
/// takes the figure of the nearest one that was: the other hardware families
/// take NVENC's, the largest hardware one.
fn encoder_memory_mib(
    adapter: AdapterId,
    bit_depth: BitDepth,
    speed: Speed,
    low_memory: bool,
    width: u32,
    height: u32,
) -> u64 {
    use AdapterId::*;
    let ten = bit_depth == BitDepth::Ten;
    let by_speed = |fast: u64, medium: u64, slow: u64| match speed {
        Speed::Fast => fast,
        Speed::Medium => medium,
        Speed::Slow => slow,
    };
    let (base, per_pixel): (u64, u64) = match adapter {
        Libx264 if low_memory => (24, 76),
        Libx264 => (68, by_speed(221, 258, 294)),
        Libx265 if low_memory && ten => (180, 239),
        Libx265 if low_memory => (163, 150),
        Libx265 if ten => (359, by_speed(390, 448, 477)),
        Libx265 => (306, by_speed(234, 271, 289)),
        LibaomAv1 if low_memory && ten => (33, 168),
        LibaomAv1 if low_memory => (33, 86),
        LibaomAv1 if ten => (59, by_speed(422, 422, 468)),
        LibaomAv1 if speed == Speed::Slow => (151, 239),
        LibaomAv1 => (59, 226),
        LibsvtAv1 if ten => (213, by_speed(503, 503, 887)),
        LibsvtAv1 => (188, by_speed(334, 343, 605)),
        ProresKs => (110, 131),
        Dnxhd => (96, 211),
        H264VideoToolbox | HevcVideoToolbox if ten => (58, 56),
        H264VideoToolbox | HevcVideoToolbox => (58, 24),
        H264Nvenc | H264Qsv | H264Amf | H264Vaapi => (273, 73),
        HevcNvenc | HevcQsv | HevcAmf | HevcVaapi | Av1Nvenc | Av1Qsv | Av1Amf | Av1Vaapi => {
            (218, if ten { 147 } else { 92 })
        }
    };
    let pixels = u64::from(width) * u64::from(height);
    base + (pixels * per_pixel).div_ceil(1024 * 1024)
}

/// The encoders of the low-memory rung: software ones that can run holding
/// a frame or two (`AdapterId::low_memory_args`). AV1's is libaom: SVT-AV1
/// gives up its frames only in its low-delay structure, which refuses VBR.
/// The intra codecs hold no frames between pictures and have none.
fn low_memory_adapters(codec: VideoCodec) -> &'static [AdapterId] {
    match codec {
        VideoCodec::H264 => &[AdapterId::Libx264],
        VideoCodec::Hevc => &[AdapterId::Libx265],
        VideoCodec::Av1 => &[AdapterId::LibaomAv1],
        VideoCodec::Prores | VideoCodec::Dnxhr => &[],
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct CapabilityKey {
    codec: VideoCodec,
    bit_depth: BitDepth,
    acceleration: Acceleration,
    rate_control: RateControlKind,
    /// The low-memory encode has its own candidates (`low_memory_adapters`).
    low_memory: bool,
}

impl From<EncoderIntent> for CapabilityKey {
    fn from(intent: EncoderIntent) -> Self {
        Self {
            codec: intent.codec,
            bit_depth: intent.bit_depth,
            acceleration: intent.acceleration,
            rate_control: intent.rate_control.kind(),
            low_memory: intent.low_memory,
        }
    }
}

type Selections = Arc<Mutex<HashMap<CapabilityKey, AdapterId>>>;

/// One cached adapter choice, held by the sink that encodes with it. An encode
/// that fails withdraws it, so the next export probes again rather than reusing
/// a choice that just failed. Withdrawing never demotes the adapter: the next
/// probe decides, in the same preference order.
#[derive(Clone)]
pub(crate) struct Selection {
    selections: Selections,
    key: CapabilityKey,
    adapter: AdapterId,
}

impl Selection {
    pub(crate) fn withdraw(&self) {
        let mut selections = self.selections.lock().unwrap();
        if selections.get(&self.key) == Some(&self.adapter) {
            selections.remove(&self.key);
            info!(
                codec = %self.key.codec,
                bit_depth = self.key.bit_depth.bits(),
                encoder = self.adapter.name(),
                "FFmpeg encoder choice withdrawn after a failed encode"
            );
        }
    }
}

impl PartialEq for Selection {
    fn eq(&self, other: &Self) -> bool {
        self.key == other.key && self.adapter == other.adapter
    }
}

impl Eq for Selection {}

impl fmt::Debug for Selection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Selection")
            .field("key", &self.key)
            .field("adapter", &self.adapter)
            .finish()
    }
}

/// Why one adapter's probe failed. A timeout says the machine was too busy to
/// answer, not that the adapter is unusable.
#[derive(Debug)]
struct ProbeFailure {
    reason: String,
    timed_out: bool,
}

impl From<String> for ProbeFailure {
    fn from(reason: String) -> Self {
        Self {
            reason,
            timed_out: false,
        }
    }
}

impl From<&str> for ProbeFailure {
    fn from(reason: &str) -> Self {
        reason.to_string().into()
    }
}

#[async_trait::async_trait]
trait CapabilityProbe: Send + Sync {
    async fn probe(
        &self,
        adapter: AdapterId,
        capability: CapabilityKey,
    ) -> Result<(), ProbeFailure>;
}

/// How long one encoder probe may take before it is called unavailable.
///
/// The probe only encodes a single 640x360 black frame, so probes that resolve
/// at all resolve fast — but the wall clock also covers spawning ffmpeg and,
/// for the hardware adapters, driver/runtime enumeration. A timeout must mean
/// "this encoder is unusable", never "this machine was busy": a saturated CI
/// box (two suite workers exporting at once) was measured pushing every spawn
/// past 15s, so the budget is generous. Candidates probe concurrently, so a
/// resolution pays this budget once. A busy machine can still outlast it, so
/// no resolution a timeout decided is cached (`EncoderRegistry`).
const PROBE_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Default)]
struct FfmpegCapabilityProbe;

#[async_trait::async_trait]
impl CapabilityProbe for FfmpegCapabilityProbe {
    async fn probe(
        &self,
        adapter: AdapterId,
        capability: CapabilityKey,
    ) -> Result<(), ProbeFailure> {
        let intent = probe_intent(adapter, capability);
        let plan = build_plan(intent, adapter).map_err(|error| error.to_string())?;
        let source = match capability.bit_depth {
            BitDepth::Eight => "color=c=black:s=640x360:d=0.1:r=30",
            BitDepth::Ten => "color=c=black:s=640x360:d=0.1:r=30,format=yuv420p10le",
        };

        let mut cmd = crate::ffmpeg::command(crate::ffmpeg::Bound::Timeout(PROBE_TIMEOUT));
        cmd.args(probe_cmd_args(&plan, source));
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let child = cmd
            .spawn()
            .map_err(|error| format!("spawn failed: {error}"))?;
        let output = child.output().await.map_err(|error| match error.kind() {
            std::io::ErrorKind::TimedOut => ProbeFailure {
                reason: format!("probe timed out after {}s", PROBE_TIMEOUT.as_secs()),
                timed_out: true,
            },
            _ => format!("wait failed: {error}").into(),
        })?;
        if output.status.success() {
            return Ok(());
        }

        let stderr = String::from_utf8_lossy(&output.stderr);
        let summary = stderr
            .lines()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("no stderr")
            .chars()
            .take(240)
            .collect::<String>();
        Err(format!("exit {}: {summary}", output.status).into())
    }
}

/// Process-lifetime capability resolver. It caches only a choice it can stand
/// behind: an adapter that passed its probe while no preferred adapter timed
/// out. A resolution that found no adapter, a choice made around a timeout, and
/// a choice whose encode failed (`Selection::withdraw`) are probed again by the
/// next export, so one busy moment or one failed encode does not decide the
/// rest of the session.
pub(crate) struct EncoderRegistry {
    platform: Platform,
    probe: Arc<dyn CapabilityProbe>,
    selections: Selections,
    /// An uncached choice `resolve_ahead` answered, kept for the encode it was
    /// asked for.
    ahead: Mutex<Option<(CapabilityKey, AdapterId)>>,
}

impl Default for EncoderRegistry {
    fn default() -> Self {
        Self {
            platform: Platform::current(),
            probe: Arc::new(FfmpegCapabilityProbe),
            selections: Selections::default(),
            ahead: Mutex::default(),
        }
    }
}

impl EncoderRegistry {
    /// Explicit Settings diagnostics use the export owner's adapters and real
    /// probes, but neither publish a selection nor cache diagnostic timeouts.
    pub(crate) async fn hardware_diagnostics(&self) -> Vec<HardwareEncoderDiagnostic> {
        let mut results = Vec::new();
        for (codec, bit_depth) in [
            (VideoCodec::H264, BitDepth::Eight),
            (VideoCodec::Hevc, BitDepth::Eight),
            (VideoCodec::Hevc, BitDepth::Ten),
        ] {
            let key = CapabilityKey {
                codec,
                bit_depth,
                acceleration: Acceleration::Automatic,
                rate_control: RateControlKind::Bitrate,
                low_memory: false,
            };
            for adapter in candidate_adapters(self.platform, key)
                .into_iter()
                .filter(|a| a.is_hardware())
            {
                let result = timeout(Duration::from_secs(8), self.probe.probe(adapter, key)).await;
                let (ok, reason) = match result {
                    Ok(Ok(())) => (true, None),
                    Ok(Err(failure)) => (false, Some(failure.reason)),
                    Err(_) => (false, Some("diagnostic timeout".to_string())),
                };
                results.push(HardwareEncoderDiagnostic {
                    codec: codec.as_str(),
                    bit_depth: bit_depth.bits(),
                    backend: adapter.name(),
                    ok,
                    reason,
                });
            }
        }
        results
    }
    /// Resolve one intent to a fully mapped plan. No encoder name leaves this
    /// module unless its adapter passed a real one-frame probe.
    pub(crate) async fn resolve(
        &self,
        intent: EncoderIntent,
    ) -> Result<EncoderPlan, EncodeUnavailable> {
        validate_intent(intent)?;
        let key = CapabilityKey::from(intent);

        let ahead = {
            let mut ahead = self.ahead.lock().unwrap();
            ahead
                .take_if(|(asked, _)| *asked == key)
                .map(|(_, adapter)| adapter)
        };
        let cached = self.selections.lock().unwrap().get(&key).copied();
        let adapter = match ahead.or(cached) {
            Some(adapter) => adapter,
            None => match self.select(key).await {
                Selected::Cacheable(adapter) => *self
                    .selections
                    .lock()
                    .unwrap()
                    .entry(key)
                    .or_insert(adapter),
                Selected::Uncached(adapter) => adapter,
                Selected::None(attempts) => {
                    return Err(EncodeUnavailable::NoCapableEncoder {
                        codec: intent.codec,
                        bit_depth: intent.bit_depth,
                        acceleration: intent.acceleration,
                        attempts,
                    })
                }
            },
        };
        let mut plan = build_plan(intent, adapter)?;
        plan.selection = Some(Selection {
            selections: Arc::clone(&self.selections),
            key,
            adapter,
        });
        Ok(plan)
    }

    /// `resolve`, asked before the export's memory is admitted so the plan can
    /// be sized for the encoder that will run. The encode's own `resolve`
    /// then answers the same adapter: a choice too uncertain to cache (a
    /// preferred adapter's probe timed out) is kept for that one call, not
    /// probed a second time with a possibly different answer.
    pub(crate) async fn resolve_ahead(
        &self,
        intent: EncoderIntent,
    ) -> Result<EncoderPlan, EncodeUnavailable> {
        self.ahead.lock().unwrap().take();
        let plan = self.resolve(intent).await?;
        let key = CapabilityKey::from(intent);
        if self.selections.lock().unwrap().get(&key) != Some(&plan.adapter) {
            *self.ahead.lock().unwrap() = Some((key, plan.adapter));
        }
        Ok(plan)
    }

    async fn select(&self, key: CapabilityKey) -> Selected {
        let candidates = candidate_adapters(self.platform, key);
        // Concurrent: sequential probing multiplies the timeout by the
        // candidate count on a machine where probes run slow (GPU-less CI),
        // and the wait itself keeps the box saturated. Preference order still
        // decides — results are consumed in candidate order below.
        let handles: Vec<_> = candidates
            .iter()
            .map(|&adapter| {
                let probe = Arc::clone(&self.probe);
                tokio::spawn(async move { probe.probe(adapter, key).await })
            })
            .collect();
        let mut results = Vec::with_capacity(handles.len());
        for handle in handles {
            results.push(
                handle
                    .await
                    .unwrap_or_else(|e| Err(format!("probe task failed: {e}").into())),
            );
        }
        let mut attempts = Vec::with_capacity(candidates.len());
        let mut preferred_timed_out = false;
        for (&adapter, result) in candidates.iter().zip(results) {
            match result {
                Ok(()) => {
                    info!(
                        codec = %key.codec,
                        bit_depth = key.bit_depth.bits(),
                        acceleration = %key.acceleration,
                        encoder = adapter.name(),
                        "FFmpeg encoder adapter selected"
                    );
                    return if preferred_timed_out {
                        Selected::Uncached(adapter)
                    } else {
                        Selected::Cacheable(adapter)
                    };
                }
                Err(ProbeFailure { reason, timed_out }) => {
                    debug!(
                        codec = %key.codec,
                        bit_depth = key.bit_depth.bits(),
                        encoder = adapter.name(),
                        %reason,
                        "FFmpeg encoder adapter unavailable"
                    );
                    preferred_timed_out |= timed_out;
                    attempts.push(EncoderAttempt {
                        adapter: adapter.name().to_string(),
                        reason,
                    });
                }
            }
        }
        warn!(
            codec = %key.codec,
            bit_depth = key.bit_depth.bits(),
            acceleration = %key.acceleration,
            "no FFmpeg encoder adapter passed its capability probe"
        );
        Selected::None(attempts)
    }

    #[cfg(test)]
    fn with_probe(platform: Platform, probe: Arc<dyn CapabilityProbe>) -> Self {
        Self {
            platform,
            probe,
            selections: Selections::default(),
            ahead: Mutex::default(),
        }
    }

    /// A Linux registry whose probes pass only for `adapters`: stands in for
    /// encoders this machine lacks, such as a hardware one on a runner
    /// without a GPU. The plans it answers run the real FFmpeg arguments.
    #[cfg(test)]
    pub(crate) fn passing(adapters: &[&'static str]) -> Self {
        Self::with_probe(Platform::Linux, Arc::new(tests::FakeProbe::new(adapters)))
    }

    /// The adapter cached for `intent`'s capability, if any.
    #[cfg(test)]
    pub(crate) fn cached(&self, intent: EncoderIntent) -> Option<&'static str> {
        let key = CapabilityKey::from(intent);
        self.selections
            .lock()
            .unwrap()
            .get(&key)
            .map(|adapter| adapter.name())
    }
}

/// What one resolution's probes found.
enum Selected {
    /// The first adapter that passed, with no preferred adapter timed out.
    Cacheable(AdapterId),
    /// The first adapter that passed while a preferred one timed out: used for
    /// this export only.
    Uncached(AdapterId),
    /// No adapter passed; each attempt says why.
    None(Vec<EncoderAttempt>),
}

#[derive(Serialize)]
pub(crate) struct HardwareEncoderDiagnostic {
    codec: &'static str,
    bit_depth: u8,
    backend: &'static str,
    ok: bool,
    reason: Option<String>,
}

#[napi_derive::napi]
#[cfg_attr(test, allow(dead_code))] // Called by the diagnostic utility host, not Rust tests.
pub async fn hardware_encoder_diagnostics() -> napi::Result<String> {
    serde_json::to_string(&EncoderRegistry::default().hardware_diagnostics().await)
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

fn candidate_adapters(platform: Platform, key: CapabilityKey) -> Vec<AdapterId> {
    if key.low_memory {
        return low_memory_adapters(key.codec)
            .iter()
            .copied()
            .filter(|adapter| adapter.supports_bit_depth(key.bit_depth))
            .collect();
    }
    let mut candidates = Vec::new();
    let may_use_hardware = key.acceleration == Acceleration::Automatic
        && matches!(
            key.rate_control,
            RateControlKind::Bitrate
                | RateControlKind::BitratePeak
                | RateControlKind::BitrateConstant
        )
        && matches!(
            key.codec,
            VideoCodec::H264 | VideoCodec::Hevc | VideoCodec::Av1
        );
    if may_use_hardware {
        for family in platform.hardware_families() {
            if let Some(adapter) = AdapterId::for_hardware(*family, key.codec) {
                if adapter.supports_bit_depth(key.bit_depth) {
                    candidates.push(adapter);
                }
            }
        }
    }
    candidates.extend(
        software_adapters(key.codec)
            .iter()
            .copied()
            .filter(|adapter| adapter.supports_bit_depth(key.bit_depth)),
    );
    candidates
}

fn validate_intent(intent: EncoderIntent) -> Result<(), EncodeUnavailable> {
    let valid_depth = match intent.codec {
        VideoCodec::H264 | VideoCodec::Dnxhr => intent.bit_depth == BitDepth::Eight,
        VideoCodec::Prores => intent.bit_depth == BitDepth::Ten,
        VideoCodec::Hevc | VideoCodec::Av1 => true,
    };
    if !valid_depth {
        return Err(EncodeUnavailable::invalid(
            "bitDepth",
            intent.bit_depth.bits().to_string(),
            format!("{} does not support this export bit depth", intent.codec),
        ));
    }

    let valid_rate_control = matches!(
        (intent.codec, intent.rate_control),
        (
            VideoCodec::H264 | VideoCodec::Hevc | VideoCodec::Av1,
            RateControl::Bitrate { .. } | RateControl::ConstantQuality { .. }
        ) | (VideoCodec::Prores, RateControl::ProresProfile(_))
            | (VideoCodec::Dnxhr, RateControl::DnxhrProfile(_))
    );
    if !valid_rate_control {
        return Err(EncodeUnavailable::invalid(
            "rateControl",
            format!("{:?}", intent.rate_control),
            format!("rate-control mode does not match {}", intent.codec),
        ));
    }

    if let RateControl::Bitrate { target_bps: 0, .. } = intent.rate_control {
        return Err(EncodeUnavailable::invalid(
            "bitrate",
            "0",
            "bitrate must be greater than zero",
        ));
    }
    if let RateControl::Bitrate {
        target_bps,
        max_bps,
        buffer_bits,
        ..
    } = intent.rate_control
    {
        // A ceiling under the average is not a weaker constraint — the encoder
        // cannot satisfy both, so it silently abandons the average and the file
        // comes out at the ceiling. Reject rather than pick a winner.
        if let Some(max) = max_bps {
            if max == 0 {
                return Err(EncodeUnavailable::invalid(
                    "maxBitrate",
                    "0",
                    "peak bitrate must be greater than zero",
                ));
            }
            if max < target_bps {
                return Err(EncodeUnavailable::invalid(
                    "maxBitrate",
                    max.to_string(),
                    format!("peak bitrate must be at least the target bitrate ({target_bps})"),
                ));
            }
        }
        if buffer_bits == Some(0) {
            return Err(EncodeUnavailable::invalid(
                "bufferSize",
                "0",
                "buffer size must be greater than zero",
            ));
        }
    }
    if let RateControl::ConstantQuality { quality } = intent.rate_control {
        if quality > 51 {
            return Err(EncodeUnavailable::invalid(
                "quality",
                quality.to_string(),
                "constant-quality value must be in 0..=51",
            ));
        }
    }
    if matches!(
        intent.codec,
        VideoCodec::H264 | VideoCodec::Hevc | VideoCodec::Av1
    ) && intent.gop_frames == 0
    {
        return Err(EncodeUnavailable::invalid(
            "gop",
            "0",
            "GOP length must be greater than zero",
        ));
    }

    match (intent.codec, intent.container) {
        (VideoCodec::Av1, OutputContainer::Mov) => Err(EncodeUnavailable::invalid(
            "container",
            "mov",
            "AV1 is supported in MP4 or MKV, not MOV",
        )),
        (VideoCodec::Prores | VideoCodec::Dnxhr, container)
            if container != OutputContainer::Mov =>
        {
            Err(EncodeUnavailable::invalid(
                "container",
                format!("{container:?}"),
                "ProRes and DNxHR exports require MOV",
            ))
        }
        _ => Ok(()),
    }
}

fn build_plan(intent: EncoderIntent, adapter: AdapterId) -> Result<EncoderPlan, EncodeUnavailable> {
    validate_intent(intent)?;
    if adapter.codec() != intent.codec || !adapter.supports_bit_depth(intent.bit_depth) {
        return Err(EncodeUnavailable::invalid(
            "adapter",
            adapter.name(),
            "adapter does not satisfy the requested codec and bit depth",
        ));
    }

    let mut args: Vec<OsString> = vec!["-c:v".into(), adapter.name().into()];
    match intent.rate_control {
        RateControl::ProresProfile(profile) => {
            args.extend::<Vec<OsString>>(vec![
                "-profile:v".into(),
                profile.ffmpeg_value().into(),
                "-vendor".into(),
                "apl0".into(),
                "-pix_fmt".into(),
                "yuv422p10le".into(),
            ]);
        }
        RateControl::DnxhrProfile(profile) => {
            args.extend::<Vec<OsString>>(vec![
                "-profile:v".into(),
                profile.ffmpeg_value().into(),
                "-pix_fmt".into(),
                "yuv422p".into(),
            ]);
        }
        RateControl::Bitrate {
            target_bps,
            mode,
            max_bps,
            buffer_bits,
        } => {
            args.extend::<Vec<OsString>>(vec!["-b:v".into(), target_bps.to_string().into()]);
            let ceiling = match mode {
                BitrateMode::Constant => Some(target_bps),
                BitrateMode::Variable => max_bps,
            };
            if let Some(ceiling) = ceiling {
                args.extend::<Vec<OsString>>(vec!["-maxrate".into(), ceiling.to_string().into()]);
                if mode == BitrateMode::Constant {
                    args.extend::<Vec<OsString>>(vec![
                        "-minrate".into(),
                        target_bps.to_string().into(),
                    ]);
                }
                // Derivation lives here, not in the renderer: `bufsize` is an
                // encoder-side concept and one default is easier to keep honest
                // than two. 2× the ceiling is the shipped value.
                let buffer = buffer_bits.unwrap_or_else(|| ceiling.saturating_mul(2));
                args.extend::<Vec<OsString>>(vec!["-bufsize".into(), buffer.to_string().into()]);
            }
            append_delivery_args(&mut args, intent, adapter);
        }
        RateControl::ConstantQuality { quality } => {
            args.extend::<Vec<OsString>>(vec!["-crf".into(), quality.to_string().into()]);
            if adapter == AdapterId::LibaomAv1 {
                // libaom's default bitrate constrains `-crf`; zero makes this
                // true constant quality.
                args.extend::<Vec<OsString>>(vec!["-b:v".into(), "0".into()]);
            }
            append_delivery_args(&mut args, intent, adapter);
        }
    }

    args.extend::<Vec<OsString>>(vec![
        "-colorspace".into(),
        "bt709".into(),
        "-color_primaries".into(),
        "bt709".into(),
        "-color_trc".into(),
        "bt709".into(),
        "-color_range".into(),
        "tv".into(),
    ]);
    if intent.codec == VideoCodec::Hevc
        && matches!(
            intent.container,
            OutputContainer::Mp4 | OutputContainer::Mov
        )
    {
        args.extend::<Vec<OsString>>(vec!["-tag:v".into(), "hvc1".into()]);
    }

    Ok(EncoderPlan {
        codec: intent.codec,
        bit_depth: intent.bit_depth,
        encoder_name: adapter.name(),
        acceleration: if adapter.is_hardware() {
            SelectedAcceleration::Hardware
        } else {
            SelectedAcceleration::Software
        },
        ffmpeg_args: args,
        selection: None,
        adapter,
        speed: intent.speed,
        low_memory: intent.low_memory && !adapter.low_memory_args().is_empty(),
    })
}

fn append_delivery_args(args: &mut Vec<OsString>, intent: EncoderIntent, adapter: AdapterId) {
    let gop = intent.gop_frames.to_string();
    args.extend::<Vec<OsString>>(vec![
        "-g".into(),
        gop.clone().into(),
        "-keyint_min".into(),
        gop.into(),
    ]);

    match adapter {
        AdapterId::LibsvtAv1 => {
            let value = match intent.speed {
                Speed::Fast => "10",
                Speed::Medium => "8",
                Speed::Slow => "6",
            };
            args.extend::<Vec<OsString>>(vec!["-preset".into(), value.into()]);
        }
        AdapterId::LibaomAv1 => {
            let value = match intent.speed {
                Speed::Fast => "8",
                Speed::Medium => "6",
                Speed::Slow => "4",
            };
            args.extend::<Vec<OsString>>(vec![
                "-cpu-used".into(),
                value.into(),
                "-row-mt".into(),
                "1".into(),
            ]);
        }
        AdapterId::Libx264 | AdapterId::Libx265 => {
            args.extend::<Vec<OsString>>(vec![
                "-preset".into(),
                intent.speed.as_str().into(),
                "-sc_threshold".into(),
                "0".into(),
            ]);
        }
        _ => {}
    }
    if intent.low_memory {
        args.extend(adapter.low_memory_args().iter().map(OsString::from));
    }

    match (intent.bit_depth, adapter) {
        (BitDepth::Eight, _) => {
            args.extend::<Vec<OsString>>(vec!["-pix_fmt".into(), "yuv420p".into()]);
        }
        (BitDepth::Ten, AdapterId::HevcNvenc | AdapterId::HevcQsv | AdapterId::HevcAmf) => {
            args.extend::<Vec<OsString>>(vec![
                "-pix_fmt".into(),
                "p010le".into(),
                "-profile:v".into(),
                "main10".into(),
            ]);
        }
        (BitDepth::Ten, AdapterId::Libx265) => {
            args.extend::<Vec<OsString>>(vec![
                "-pix_fmt".into(),
                "yuv420p10le".into(),
                "-profile:v".into(),
                "main10".into(),
            ]);
        }
        (BitDepth::Ten, _) => {
            args.extend::<Vec<OsString>>(vec!["-pix_fmt".into(), "yuv420p10le".into()]);
        }
    }
}

/// One frame of `source` through `plan`, discarded: the probe's FFmpeg argv
/// (minus program name). Shares the device and filter chain with the sink.
fn probe_cmd_args(plan: &EncoderPlan, source: &str) -> Vec<OsString> {
    let mut args: Vec<OsString> = plan.device_args().iter().map(OsString::from).collect();
    args.extend(
        [
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-threads",
            "1",
            "-filter_threads",
            "1",
            "-f",
            "lavfi",
            "-i",
            source,
            "-vf",
        ]
        .map(OsString::from),
    );
    args.push(plan.video_filter().into());
    args.extend(plan.ffmpeg_args.iter().cloned());
    args.extend(["-threads", "1", "-frames:v", "1", "-f", "null", "-"].map(OsString::from));
    args
}

fn probe_intent(adapter: AdapterId, capability: CapabilityKey) -> EncoderIntent {
    let rate_control = match capability.rate_control {
        RateControlKind::ProresProfile => RateControl::ProresProfile(ProresProfile::Standard),
        RateControlKind::DnxhrProfile => RateControl::DnxhrProfile(DnxhrProfile::Sq),
        RateControlKind::ConstantQuality => RateControl::ConstantQuality {
            quality: match adapter.codec() {
                VideoCodec::H264 => 18,
                VideoCodec::Hevc => 22,
                VideoCodec::Av1 => 30,
                VideoCodec::Prores | VideoCodec::Dnxhr => {
                    unreachable!("intermediate codecs use profile rate control")
                }
            },
        },
        // The probe runs the shape its capability names: an encoder that
        // takes a target bitrate may still refuse a peak or a constant rate.
        RateControlKind::Bitrate => RateControl::Bitrate {
            target_bps: 1_000_000,
            mode: BitrateMode::Variable,
            max_bps: None,
            buffer_bits: None,
        },
        RateControlKind::BitratePeak => RateControl::Bitrate {
            target_bps: 1_000_000,
            mode: BitrateMode::Variable,
            max_bps: Some(2_000_000),
            buffer_bits: None,
        },
        RateControlKind::BitrateConstant => RateControl::Bitrate {
            target_bps: 1_000_000,
            mode: BitrateMode::Constant,
            max_bps: None,
            buffer_bits: None,
        },
    };
    EncoderIntent {
        codec: adapter.codec(),
        bit_depth: capability.bit_depth,
        acceleration: if adapter.is_hardware() {
            Acceleration::Automatic
        } else {
            Acceleration::Software
        },
        rate_control,
        speed: Speed::Medium,
        gop_frames: 30,
        container: if matches!(adapter.codec(), VideoCodec::Prores | VideoCodec::Dnxhr) {
            OutputContainer::Mov
        } else {
            OutputContainer::Matroska
        },
        low_memory: capability.low_memory,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::sync::Mutex as StdMutex;

    use super::*;

    #[tokio::test]
    async fn diagnostic_probes_only_the_real_hardware_candidates_for_each_bit_depth() {
        let probe = Arc::new(FakeProbe::new(&["h264_nvenc", "hevc_nvenc"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let rows = registry.hardware_diagnostics().await;
        assert_eq!(rows.len(), 6);
        assert!(rows
            .iter()
            .all(|row| row.backend.ends_with("_nvenc") || row.backend.ends_with("_vaapi")));
        assert!(rows.iter().any(|row| row.codec == "hevc"
            && row.bit_depth == 10
            && row.backend == "hevc_nvenc"
            && row.ok));
        assert!(rows
            .iter()
            .any(|row| row.backend == "h264_vaapi" && !row.ok && row.reason.is_some()));
        assert!(!probe.calls().contains(&"libx264"));
    }

    pub(super) struct FakeProbe {
        supported: StdMutex<HashSet<&'static str>>,
        refused: StdMutex<HashSet<(&'static str, RateControlKind)>>,
        timing_out: StdMutex<HashSet<&'static str>>,
        calls: StdMutex<Vec<&'static str>>,
    }

    impl FakeProbe {
        pub(super) fn new(supported: &[&'static str]) -> Self {
            Self {
                supported: StdMutex::new(supported.iter().copied().collect()),
                refused: StdMutex::new(HashSet::new()),
                timing_out: StdMutex::new(HashSet::new()),
                calls: StdMutex::new(Vec::new()),
            }
        }

        /// An installed adapter that cannot run one kind of rate control.
        fn refusing(self, adapter: &'static str, kinds: &[RateControlKind]) -> Self {
            self.refused
                .lock()
                .unwrap()
                .extend(kinds.iter().map(|kind| (adapter, *kind)));
            self
        }

        fn timing_out(self, adapters: &[&'static str]) -> Self {
            self.timing_out.lock().unwrap().extend(adapters);
            self
        }

        fn answer_in_time(&self, adapter: &'static str) {
            self.timing_out.lock().unwrap().remove(adapter);
        }

        fn support(&self, adapter: &'static str) {
            self.supported.lock().unwrap().insert(adapter);
        }

        fn withdraw_support(&self, adapter: &'static str) {
            self.supported.lock().unwrap().remove(adapter);
        }

        fn calls(&self) -> Vec<&'static str> {
            self.calls.lock().unwrap().clone()
        }
    }

    #[async_trait::async_trait]
    impl CapabilityProbe for FakeProbe {
        async fn probe(
            &self,
            adapter: AdapterId,
            capability: CapabilityKey,
        ) -> Result<(), ProbeFailure> {
            self.calls.lock().unwrap().push(adapter.name());
            if self
                .refused
                .lock()
                .unwrap()
                .contains(&(adapter.name(), capability.rate_control))
            {
                return Err("rate control not supported".into());
            }
            if self.timing_out.lock().unwrap().contains(adapter.name()) {
                Err(ProbeFailure {
                    reason: "probe timed out".into(),
                    timed_out: true,
                })
            } else if self.supported.lock().unwrap().contains(adapter.name()) {
                Ok(())
            } else {
                Err("not installed or unusable".into())
            }
        }
    }

    fn delivery_intent(
        codec: VideoCodec,
        bit_depth: BitDepth,
        acceleration: Acceleration,
    ) -> EncoderIntent {
        EncoderIntent {
            codec,
            bit_depth,
            acceleration,
            rate_control: RateControl::Bitrate {
                target_bps: 8_000_000,
                mode: BitrateMode::Variable,
                max_bps: None,
                buffer_bits: None,
            },
            speed: Speed::Medium,
            gop_frames: 30,
            container: OutputContainer::Mp4,
            low_memory: false,
        }
    }

    fn strings(args: &[OsString]) -> Vec<String> {
        args.iter()
            .map(|value| value.to_string_lossy().into_owned())
            .collect()
    }

    fn has_pair(args: &[String], flag: &str, value: &str) -> bool {
        args.windows(2)
            .any(|window| window[0] == flag && window[1] == value)
    }

    fn probe_args_for(adapter: AdapterId, bit_depth: BitDepth) -> Vec<String> {
        let intent = delivery_intent(adapter.codec(), bit_depth, Acceleration::Automatic);
        let plan = build_plan(intent, adapter).unwrap();
        strings(&probe_cmd_args(&plan, "color=c=black:s=640x360:d=0.1:r=30"))
    }

    // A VAAPI encoder rejects software frames, so the probe must open the device
    // before the input and upload last in the chain, or every VAAPI adapter
    // fails its probe and export silently falls back to software.
    #[test]
    fn vaapi_probes_open_the_device_and_upload_frames() {
        for (adapter, bit_depth, sw_format) in [
            (AdapterId::H264Vaapi, BitDepth::Eight, "nv12"),
            (AdapterId::HevcVaapi, BitDepth::Ten, "p010"),
        ] {
            let args = probe_args_for(adapter, bit_depth);
            let device = args.iter().position(|a| a == "-vaapi_device").unwrap();
            let input = args.iter().position(|a| a == "-i").unwrap();
            assert!(device < input, "{adapter:?}: device after input: {args:?}");
            assert_eq!(args[device + 1], VAAPI_DEVICE);
            let chain = &args[args.iter().position(|a| a == "-vf").unwrap() + 1];
            assert!(chain.starts_with(COLOR_TAG_FILTER), "{chain}");
            assert!(
                chain.ends_with(&format!(",format={sw_format},hwupload")),
                "{adapter:?}: {chain}"
            );
        }
    }

    // A probe's answer is cached for the rate control it ran, so it runs the
    // shape that capability names: a peak as a peak, a constant rate as one.
    #[test]
    fn a_probe_runs_the_rate_control_its_capability_names() {
        let args = |rate_control| {
            let key = CapabilityKey {
                codec: VideoCodec::Av1,
                bit_depth: BitDepth::Eight,
                acceleration: Acceleration::Software,
                rate_control,
                low_memory: false,
            };
            let intent = probe_intent(AdapterId::LibsvtAv1, key);
            assert_eq!(intent.rate_control.kind(), rate_control);
            strings(
                &build_plan(intent, AdapterId::LibsvtAv1)
                    .unwrap()
                    .ffmpeg_args,
            )
        };
        let has = |args: &[String], flag: &str| args.iter().any(|a| a == flag);
        let plain = args(RateControlKind::Bitrate);
        assert!(
            !has(&plain, "-maxrate") && !has(&plain, "-minrate"),
            "{plain:?}"
        );
        let peak = args(RateControlKind::BitratePeak);
        assert!(
            has(&peak, "-maxrate") && !has(&peak, "-minrate"),
            "{peak:?}"
        );
        let constant = args(RateControlKind::BitrateConstant);
        assert!(
            has(&constant, "-maxrate") && has(&constant, "-minrate"),
            "{constant:?}"
        );
    }

    // SVT-AV1 takes a target bitrate but neither a peak nor a constant rate.
    // Such a request goes to the next encoder that can hold it, and leaves
    // the choice for a plain target as it was.
    #[tokio::test]
    async fn av1_with_a_peak_or_a_constant_rate_takes_the_encoder_that_can_hold_it() {
        let probe = Arc::new(FakeProbe::new(&["libsvtav1", "libaom-av1"]).refusing(
            "libsvtav1",
            &[
                RateControlKind::BitratePeak,
                RateControlKind::BitrateConstant,
            ],
        ));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let chosen = |mode, max_bps| {
            let registry = &registry;
            async move {
                let intent = EncoderIntent {
                    rate_control: RateControl::Bitrate {
                        target_bps: 8_000_000,
                        mode,
                        max_bps,
                        buffer_bits: None,
                    },
                    ..delivery_intent(VideoCodec::Av1, BitDepth::Eight, Acceleration::Software)
                };
                registry.resolve(intent).await.unwrap().encoder_name
            }
        };
        assert_eq!(chosen(BitrateMode::Variable, None).await, "libsvtav1");
        assert_eq!(
            chosen(BitrateMode::Variable, Some(12_000_000)).await,
            "libaom-av1"
        );
        assert_eq!(chosen(BitrateMode::Constant, None).await, "libaom-av1");
        assert_eq!(chosen(BitrateMode::Variable, None).await, "libsvtav1");
    }

    #[test]
    fn other_probes_keep_software_frames() {
        for adapter in [AdapterId::H264Nvenc, AdapterId::Libx264] {
            let args = probe_args_for(adapter, BitDepth::Eight);
            assert!(!args.iter().any(|a| a == "-vaapi_device"), "{args:?}");
            assert!(has_pair(&args, "-vf", COLOR_TAG_FILTER), "{args:?}");
        }
    }

    #[tokio::test]
    async fn automatic_prefers_the_first_working_platform_adapter() {
        let probe = Arc::new(FakeProbe::new(&["h264_qsv", "libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Windows, probe.clone());
        let plan = registry
            .resolve(delivery_intent(
                VideoCodec::H264,
                BitDepth::Eight,
                Acceleration::Automatic,
            ))
            .await
            .unwrap();

        assert_eq!(plan.encoder_name, "h264_qsv");
        assert_eq!(plan.acceleration, SelectedAcceleration::Hardware);
        // Candidates probe concurrently, so every adapter is asked — but the
        // preference order still decides: qsv wins even though libx264 also
        // passed its probe.
        assert_eq!(
            probe.calls(),
            vec!["h264_nvenc", "h264_qsv", "h264_amf", "libx264"]
        );
    }

    #[tokio::test]
    async fn software_av1_uses_a_probed_fallback_instead_of_an_assumed_name() {
        let probe = Arc::new(FakeProbe::new(&["libaom-av1"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let plan = registry
            .resolve(delivery_intent(
                VideoCodec::Av1,
                BitDepth::Ten,
                Acceleration::Software,
            ))
            .await
            .unwrap();

        assert_eq!(plan.encoder_name, "libaom-av1");
        assert_eq!(probe.calls(), vec!["libsvtav1", "libaom-av1"]);
    }

    #[tokio::test]
    async fn all_missing_candidates_return_structured_attempts() {
        let probe = Arc::new(FakeProbe::new(&[]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let intent = delivery_intent(VideoCodec::Av1, BitDepth::Eight, Acceleration::Software);

        let EncodeUnavailable::NoCapableEncoder { attempts, .. } =
            registry.resolve(intent).await.unwrap_err()
        else {
            panic!("expected a capability failure")
        };
        assert_eq!(
            attempts
                .iter()
                .map(|attempt| attempt.adapter.as_str())
                .collect::<Vec<_>>(),
            vec!["libsvtav1", "libaom-av1"]
        );
    }

    // A resolution that found nothing is not the session's answer: the next
    // export probes again and uses the encoder that now passes.
    #[tokio::test]
    async fn a_resolution_that_found_no_encoder_is_probed_again_by_the_next_export() {
        let probe = Arc::new(FakeProbe::new(&[]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let intent = delivery_intent(VideoCodec::Av1, BitDepth::Eight, Acceleration::Software);

        registry.resolve(intent).await.unwrap_err();
        probe.support("libsvtav1");
        let plan = registry.resolve(intent).await.unwrap();
        assert_eq!(plan.encoder_name, "libsvtav1");
    }

    // A preferred adapter that timed out may only have met a busy machine, so
    // the adapter chosen around it serves this export and is not cached.
    #[tokio::test]
    async fn a_choice_made_while_a_preferred_adapter_timed_out_is_not_cached() {
        let probe = Arc::new(FakeProbe::new(&["libx264"]).timing_out(&["h264_nvenc"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let intent = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Automatic);

        assert_eq!(
            registry.resolve(intent).await.unwrap().encoder_name,
            "libx264"
        );
        assert_eq!(registry.cached(intent), None);
        probe.answer_in_time("h264_nvenc");
        probe.support("h264_nvenc");
        assert_eq!(
            registry.resolve(intent).await.unwrap().encoder_name,
            "h264_nvenc"
        );
        assert_eq!(registry.cached(intent), Some("h264_nvenc"));
    }

    // The plan is sized for the encoder `resolve_ahead` names, so the encode
    // that follows must get the same one: an uncached choice is answered once
    // more without a second probe, then forgotten.
    #[tokio::test]
    async fn a_choice_asked_ahead_is_the_one_the_encode_gets_even_uncached() {
        let probe = Arc::new(FakeProbe::new(&["libx264"]).timing_out(&["h264_nvenc"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let intent = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Automatic);

        let ahead = registry.resolve_ahead(intent).await.unwrap();
        assert_eq!(ahead.encoder_name, "libx264");
        assert_eq!(registry.cached(intent), None);
        let probes = probe.calls().len();
        // The hardware adapter answers now; the encode still gets what its
        // plan was sized for.
        probe.answer_in_time("h264_nvenc");
        probe.support("h264_nvenc");
        assert_eq!(
            registry.resolve(intent).await.unwrap().encoder_name,
            "libx264"
        );
        assert_eq!(probe.calls().len(), probes, "no second probe");
        assert_eq!(
            registry.resolve(intent).await.unwrap().encoder_name,
            "h264_nvenc",
            "kept for one encode only"
        );
    }

    #[tokio::test]
    async fn a_choice_asked_ahead_and_never_used_does_not_outlive_the_next_question() {
        let probe = Arc::new(FakeProbe::new(&["libx264"]).timing_out(&["h264_nvenc"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let intent = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Automatic);
        let other = delivery_intent(VideoCodec::Hevc, BitDepth::Eight, Acceleration::Automatic);

        assert_eq!(
            registry.resolve_ahead(intent).await.unwrap().encoder_name,
            "libx264"
        );
        // The export was cancelled before its encode; another asks.
        probe.answer_in_time("h264_nvenc");
        probe.support("h264_nvenc");
        probe.support("libx265");
        registry.resolve_ahead(other).await.unwrap();
        assert_eq!(
            registry.resolve(intent).await.unwrap().encoder_name,
            "h264_nvenc"
        );
    }

    #[tokio::test]
    async fn a_cached_choice_asked_ahead_keeps_nothing_aside() {
        let probe = Arc::new(FakeProbe::new(&["h264_nvenc", "libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let intent = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Automatic);

        let plan = registry.resolve_ahead(intent).await.unwrap();
        assert_eq!(registry.cached(intent), Some("h264_nvenc"));
        // Withdrawn by a failed encode: the next resolve probes again.
        plan.selection.as_ref().unwrap().withdraw();
        probe.withdraw_support("h264_nvenc");
        assert_eq!(
            registry.resolve(intent).await.unwrap().encoder_name,
            "libx264"
        );
    }

    #[test]
    fn low_memory_arguments_apply_only_to_adapters_that_hold_frames() {
        let low = |adapter: AdapterId, bit_depth| {
            let mut intent = delivery_intent(adapter.codec(), bit_depth, Acceleration::Automatic);
            intent.low_memory = true;
            build_plan(intent, adapter).unwrap()
        };
        let x264 = low(AdapterId::Libx264, BitDepth::Eight);
        assert!(x264.low_memory);
        assert!(has_pair(
            &strings(&x264.ffmpeg_args),
            "-tune",
            "zerolatency"
        ));
        let x265 = low(AdapterId::Libx265, BitDepth::Ten);
        assert!(has_pair(
            &strings(&x265.ffmpeg_args),
            "-tune",
            "zerolatency"
        ));
        let aom = low(AdapterId::LibaomAv1, BitDepth::Eight);
        assert!(has_pair(&strings(&aom.ffmpeg_args), "-lag-in-frames", "0"));
        // Asked of an encoder with nothing to give up, the plan is the usual
        // one and says so.
        let nvenc = low(AdapterId::H264Nvenc, BitDepth::Eight);
        let usual = build_plan(
            delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Automatic),
            AdapterId::H264Nvenc,
        )
        .unwrap();
        assert!(!nvenc.low_memory);
        assert_eq!(nvenc.ffmpeg_args, usual.ffmpeg_args);
        // Unasked, no adapter gets them.
        let plain = build_plan(
            delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Software),
            AdapterId::Libx264,
        )
        .unwrap();
        assert!(!plain.low_memory);
        assert!(!strings(&plain.ffmpeg_args).iter().any(|a| a == "-tune"));
    }

    pub(super) const ALL_ADAPTERS: &[AdapterId] = &[
        AdapterId::H264Nvenc,
        AdapterId::HevcNvenc,
        AdapterId::Av1Nvenc,
        AdapterId::H264Qsv,
        AdapterId::HevcQsv,
        AdapterId::Av1Qsv,
        AdapterId::H264Amf,
        AdapterId::HevcAmf,
        AdapterId::Av1Amf,
        AdapterId::H264VideoToolbox,
        AdapterId::HevcVideoToolbox,
        AdapterId::H264Vaapi,
        AdapterId::HevcVaapi,
        AdapterId::Av1Vaapi,
        AdapterId::Libx264,
        AdapterId::Libx265,
        AdapterId::LibsvtAv1,
        AdapterId::LibaomAv1,
        AdapterId::ProresKs,
        AdapterId::Dnxhd,
    ];

    // What the estimate must keep true whatever its figures are: more pixels,
    // more bits or a slower preset never need less, and the low-memory form
    // of an encoder that has one needs less than its usual form.
    #[test]
    fn encoder_memory_orders_by_size_depth_speed_and_form() {
        let sizes = [(1280, 720), (1920, 1080), (2560, 1440), (3840, 2160)];
        for &adapter in ALL_ADAPTERS {
            for depth in [BitDepth::Eight, BitDepth::Ten] {
                if !adapter.supports_bit_depth(depth) {
                    continue;
                }
                for speed in [Speed::Fast, Speed::Medium, Speed::Slow] {
                    let of = |low, (w, h)| encoder_memory_mib(adapter, depth, speed, low, w, h);
                    for pair in sizes.windows(2) {
                        assert!(
                            of(false, pair[0]) < of(false, pair[1]),
                            "{} grows with the frame",
                            adapter.name()
                        );
                    }
                    for &size in &sizes {
                        if !adapter.low_memory_args().is_empty() {
                            assert!(
                                of(true, size) < of(false, size),
                                "{} low-memory form is smaller",
                                adapter.name()
                            );
                        }
                        if depth == BitDepth::Ten && adapter.supports_bit_depth(BitDepth::Eight) {
                            assert!(
                                encoder_memory_mib(
                                    adapter,
                                    BitDepth::Eight,
                                    speed,
                                    false,
                                    size.0,
                                    size.1
                                ) <= of(false, size),
                                "{} ten-bit needs no less",
                                adapter.name()
                            );
                        }
                    }
                }
                for &(w, h) in &sizes {
                    let of = |speed| encoder_memory_mib(adapter, depth, speed, false, w, h);
                    assert!(of(Speed::Fast) <= of(Speed::Medium));
                    assert!(of(Speed::Medium) <= of(Speed::Slow));
                }
            }
        }
    }

    // A hardware encoder keeps its frames on the device: the process holds
    // less than the software encoder of the same codec.
    #[test]
    fn a_hardware_encoder_process_needs_less_than_the_software_one() {
        for (hardware, software) in [
            (AdapterId::H264Nvenc, AdapterId::Libx264),
            (AdapterId::HevcNvenc, AdapterId::Libx265),
            (AdapterId::H264VideoToolbox, AdapterId::Libx264),
            (AdapterId::Av1Vaapi, AdapterId::LibsvtAv1),
        ] {
            let of = |adapter| {
                encoder_memory_mib(adapter, BitDepth::Eight, Speed::Medium, false, 3840, 2160)
            };
            assert!(of(hardware) < of(software));
        }
    }

    // A failed encode withdraws the choice it used; the next export probes
    // again in the same preference order, so the adapter is re-chosen when it
    // passes and never demoted for having failed once.
    #[tokio::test]
    async fn a_withdrawn_choice_is_probed_again_and_not_demoted() {
        let probe = Arc::new(FakeProbe::new(&["h264_nvenc", "libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let intent = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Automatic);

        let plan = registry.resolve(intent).await.unwrap();
        assert_eq!(registry.cached(intent), Some("h264_nvenc"));
        plan.selection.as_ref().unwrap().withdraw();
        assert_eq!(registry.cached(intent), None);

        let probes_before = probe.calls().len();
        let again = registry.resolve(intent).await.unwrap();
        assert!(
            probe.calls().len() > probes_before,
            "the next export probes again"
        );
        assert_eq!(again.encoder_name, "h264_nvenc");
    }

    // A withdrawal from a superseded choice leaves the current one alone.
    #[tokio::test]
    async fn withdrawing_a_superseded_choice_keeps_the_current_one() {
        let probe = Arc::new(FakeProbe::new(&["h264_nvenc", "libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let intent = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Automatic);

        let old = registry.resolve(intent).await.unwrap();
        old.selection.as_ref().unwrap().withdraw();
        probe.withdraw_support("h264_nvenc");
        registry.resolve(intent).await.unwrap();
        assert_eq!(registry.cached(intent), Some("libx264"));
        old.selection.as_ref().unwrap().withdraw();
        assert_eq!(registry.cached(intent), Some("libx264"));
    }

    // The software retry of a failed hardware export (ADR 0192 §4) resolves
    // its own key: neither the hardware choice nor its withdrawal reaches it.
    #[tokio::test]
    async fn a_hardware_choice_never_serves_or_clears_a_software_request() {
        let probe = Arc::new(FakeProbe::new(&["h264_nvenc", "libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let auto = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Automatic);
        let software = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Software);

        let hardware = registry.resolve(auto).await.unwrap();
        assert_eq!(hardware.encoder_name, "h264_nvenc");
        assert_eq!(
            registry.cached(software),
            None,
            "the hardware choice is not the software key's"
        );
        assert_eq!(
            registry.resolve(software).await.unwrap().encoder_name,
            "libx264"
        );
        hardware.selection.as_ref().unwrap().withdraw();
        assert_eq!(registry.cached(auto), None);
        assert_eq!(
            registry.cached(software),
            Some("libx264"),
            "withdrawing the hardware choice keeps the software one"
        );
    }

    #[tokio::test]
    async fn constant_quality_automatic_intent_uses_a_software_adapter() {
        let probe = Arc::new(FakeProbe::new(&["h264_nvenc", "libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Windows, probe.clone());
        let mut intent =
            delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Automatic);
        intent.rate_control = RateControl::ConstantQuality { quality: 18 };
        intent.speed = Speed::Slow;

        let plan = registry.resolve(intent).await.unwrap();
        let args = strings(&plan.ffmpeg_args);
        assert_eq!(plan.encoder_name, "libx264");
        assert_eq!(probe.calls(), vec!["libx264"]);
        assert!(has_pair(&args, "-crf", "18"));
        assert!(has_pair(&args, "-preset", "slow"));
        assert!(!args.iter().any(|value| value == "-b:v"));
    }

    // VBR with no user peak stays plain ABR: a bare `-b:v`, no ceiling and no
    // buffer. This is the shipped default for every existing project, so an
    // accidental derived ceiling here would silently re-rate all of them.
    #[tokio::test]
    async fn uncapped_vbr_emits_no_ceiling_or_buffer() {
        let probe = Arc::new(FakeProbe::new(&["libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let plan = registry
            .resolve(delivery_intent(
                VideoCodec::H264,
                BitDepth::Eight,
                Acceleration::Software,
            ))
            .await
            .unwrap();
        let args = strings(&plan.ffmpeg_args);
        assert!(has_pair(&args, "-b:v", "8000000"));
        assert!(!args.iter().any(|value| value == "-maxrate"));
        assert!(!args.iter().any(|value| value == "-minrate"));
        assert!(!args.iter().any(|value| value == "-bufsize"));
    }

    // A VBR peak caps the stream without flooring it: `-maxrate` + a derived
    // `-bufsize`, and NO `-minrate` (that would make it CBR).
    #[tokio::test]
    async fn vbr_peak_caps_without_flooring_and_derives_the_buffer() {
        let probe = Arc::new(FakeProbe::new(&["libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let mut intent = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Software);
        intent.rate_control = RateControl::Bitrate {
            target_bps: 8_000_000,
            mode: BitrateMode::Variable,
            max_bps: Some(12_000_000),
            buffer_bits: None,
        };

        let args = strings(&registry.resolve(intent).await.unwrap().ffmpeg_args);
        assert!(has_pair(&args, "-b:v", "8000000"));
        assert!(has_pair(&args, "-maxrate", "12000000"));
        assert!(has_pair(&args, "-bufsize", "24000000"));
        assert!(!args.iter().any(|value| value == "-minrate"));
    }

    // An explicit buffer wins over the 2×-ceiling derivation, under both modes.
    #[tokio::test]
    async fn explicit_buffer_overrides_the_derived_one() {
        let probe = Arc::new(FakeProbe::new(&["libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let mut vbr = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Software);
        vbr.rate_control = RateControl::Bitrate {
            target_bps: 8_000_000,
            mode: BitrateMode::Variable,
            max_bps: Some(12_000_000),
            buffer_bits: Some(6_000_000),
        };
        let mut cbr = vbr;
        cbr.rate_control = RateControl::Bitrate {
            target_bps: 8_000_000,
            mode: BitrateMode::Constant,
            max_bps: None,
            buffer_bits: Some(4_000_000),
        };

        let vbr_args = strings(&registry.resolve(vbr).await.unwrap().ffmpeg_args);
        let cbr_args = strings(&registry.resolve(cbr).await.unwrap().ffmpeg_args);
        assert!(has_pair(&vbr_args, "-bufsize", "6000000"));
        assert!(has_pair(&cbr_args, "-bufsize", "4000000"));
        // CBR still pins the ceiling to the target and floors the stream.
        assert!(has_pair(&cbr_args, "-maxrate", "8000000"));
        assert!(has_pair(&cbr_args, "-minrate", "8000000"));
    }

    // A stale VBR peak carried into CBR must not widen the ceiling: CBR's peak
    // IS its target, so `max_bps` is ignored rather than honored.
    #[tokio::test]
    async fn cbr_ignores_a_carried_over_peak() {
        let probe = Arc::new(FakeProbe::new(&["libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let mut intent = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Software);
        intent.rate_control = RateControl::Bitrate {
            target_bps: 8_000_000,
            mode: BitrateMode::Constant,
            max_bps: Some(20_000_000),
            buffer_bits: None,
        };

        let args = strings(&registry.resolve(intent).await.unwrap().ffmpeg_args);
        assert!(has_pair(&args, "-maxrate", "8000000"));
        assert!(has_pair(&args, "-minrate", "8000000"));
        assert!(has_pair(&args, "-bufsize", "16000000"));
    }

    // A ceiling below the average is unsatisfiable — the encoder would abandon
    // the average silently. Rejected before any probe runs.
    #[tokio::test]
    async fn a_peak_below_the_target_is_rejected() {
        let probe = Arc::new(FakeProbe::new(&["libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let mut intent = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Software);
        intent.rate_control = RateControl::Bitrate {
            target_bps: 8_000_000,
            mode: BitrateMode::Variable,
            max_bps: Some(4_000_000),
            buffer_bits: None,
        };

        let err = registry.resolve(intent).await.unwrap_err();
        let EncodeUnavailable::InvalidIntent { field, .. } = err else {
            panic!("expected an invalid-intent rejection")
        };
        assert_eq!(field, "maxBitrate");
    }

    // The peak/buffer belong to the Bitrate variant, so CRF mode cannot carry
    // one at all — and constant quality keeps emitting no rate args.
    #[tokio::test]
    async fn constant_quality_emits_no_rate_constraint_args() {
        let probe = Arc::new(FakeProbe::new(&["libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let mut intent = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Software);
        intent.rate_control = RateControl::ConstantQuality { quality: 20 };

        let args = strings(&registry.resolve(intent).await.unwrap().ffmpeg_args);
        assert!(has_pair(&args, "-crf", "20"));
        assert!(!args.iter().any(|value| value == "-maxrate"));
        assert!(!args.iter().any(|value| value == "-bufsize"));
    }

    #[tokio::test]
    async fn cached_selection_rebuilds_the_plan_for_each_intent() {
        let probe = Arc::new(FakeProbe::new(&["libx264"]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        // Two requests of one capability: the rate control's shape is part
        // of it, its numbers are not.
        let constant = |target_bps| RateControl::Bitrate {
            target_bps,
            mode: BitrateMode::Constant,
            max_bps: None,
            buffer_bits: None,
        };
        let mut first = delivery_intent(VideoCodec::H264, BitDepth::Eight, Acceleration::Software);
        first.speed = Speed::Fast;
        first.rate_control = constant(8_000_000);
        let mut second = first;
        second.speed = Speed::Slow;
        second.rate_control = constant(4_000_000);

        let first_plan = registry.resolve(first).await.unwrap();
        let second_plan = registry.resolve(second).await.unwrap();
        let first_args = strings(&first_plan.ffmpeg_args);
        let second_args = strings(&second_plan.ffmpeg_args);
        assert!(has_pair(&first_args, "-preset", "fast"));
        assert!(has_pair(&second_args, "-preset", "slow"));
        assert!(has_pair(&second_args, "-maxrate", "4000000"));
        assert_eq!(probe.calls(), vec!["libx264"]);
    }

    #[tokio::test]
    async fn intermediate_encoders_are_probed_and_profile_mapped() {
        let probe = Arc::new(FakeProbe::new(&["prores_ks"]));
        let registry = EncoderRegistry::with_probe(Platform::Macos, probe.clone());
        let intent = EncoderIntent {
            codec: VideoCodec::Prores,
            bit_depth: BitDepth::Ten,
            acceleration: Acceleration::Automatic,
            rate_control: RateControl::ProresProfile(ProresProfile::Hq),
            speed: Speed::Medium,
            gop_frames: 30,
            container: OutputContainer::Mov,
            low_memory: false,
        };

        let plan = registry.resolve(intent).await.unwrap();
        let args = strings(&plan.ffmpeg_args);
        assert_eq!(probe.calls(), vec!["prores_ks"]);
        assert!(has_pair(&args, "-profile:v", "3"));
        assert!(has_pair(&args, "-pix_fmt", "yuv422p10le"));
        assert!(!args.iter().any(|value| value == "-b:v" || value == "-g"));
    }

    #[tokio::test]
    async fn missing_intermediate_library_is_not_assumed() {
        let probe = Arc::new(FakeProbe::new(&[]));
        let registry = EncoderRegistry::with_probe(Platform::Macos, probe.clone());
        let intent = EncoderIntent {
            codec: VideoCodec::Dnxhr,
            bit_depth: BitDepth::Eight,
            acceleration: Acceleration::Automatic,
            rate_control: RateControl::DnxhrProfile(DnxhrProfile::Sq),
            speed: Speed::Medium,
            gop_frames: 30,
            container: OutputContainer::Mov,
            low_memory: false,
        };

        let error = registry.resolve(intent).await.unwrap_err();
        let EncodeUnavailable::NoCapableEncoder { attempts, .. } = error else {
            panic!("expected a capability failure")
        };
        assert_eq!(attempts.len(), 1);
        assert_eq!(attempts[0].adapter, "dnxhd");
        assert_eq!(probe.calls(), vec!["dnxhd"]);
    }

    #[tokio::test]
    async fn per_adapter_arguments_live_in_the_resolved_plan() {
        let mut x265 = delivery_intent(VideoCodec::Hevc, BitDepth::Ten, Acceleration::Software);
        x265.rate_control = RateControl::ConstantQuality { quality: 22 };
        let x265_registry =
            EncoderRegistry::with_probe(Platform::Linux, Arc::new(FakeProbe::new(&["libx265"])));
        let x265_args = strings(&x265_registry.resolve(x265).await.unwrap().ffmpeg_args);
        assert!(has_pair(&x265_args, "-pix_fmt", "yuv420p10le"));
        assert!(has_pair(&x265_args, "-profile:v", "main10"));
        assert!(has_pair(&x265_args, "-tag:v", "hvc1"));

        let mut aom = delivery_intent(VideoCodec::Av1, BitDepth::Ten, Acceleration::Software);
        aom.rate_control = RateControl::ConstantQuality { quality: 30 };
        let aom_registry = EncoderRegistry::with_probe(
            Platform::Windows,
            Arc::new(FakeProbe::new(&["libaom-av1"])),
        );
        let aom_args = strings(&aom_registry.resolve(aom).await.unwrap().ffmpeg_args);
        assert!(has_pair(&aom_args, "-b:v", "0"));
        assert!(has_pair(&aom_args, "-cpu-used", "6"));
        assert!(has_pair(&aom_args, "-row-mt", "1"));
        assert!(!aom_args.iter().any(|value| value == "-preset"));
    }

    #[tokio::test]
    async fn invalid_combinations_fail_before_adapter_selection() {
        let probe = Arc::new(FakeProbe::new(&[]));
        let registry = EncoderRegistry::with_probe(Platform::Linux, probe.clone());
        let h264_10 = delivery_intent(VideoCodec::H264, BitDepth::Ten, Acceleration::Software);
        assert!(matches!(
            registry.resolve(h264_10).await,
            Err(EncodeUnavailable::InvalidIntent { ref field, .. }) if field == "bitDepth"
        ));

        let mut av1_mov = delivery_intent(VideoCodec::Av1, BitDepth::Eight, Acceleration::Software);
        av1_mov.container = OutputContainer::Mov;
        assert!(matches!(
            registry.resolve(av1_mov).await,
            Err(EncodeUnavailable::InvalidIntent { ref field, .. }) if field == "container"
        ));
        assert!(probe.calls().is_empty());
    }

    /// The pack-time sidecar gate (`scripts/after-pack-encoders.mjs`) reads its
    /// requirement from `scripts/sidecar-encoders.json`; this rebuilds that file
    /// from the catalog so the two cannot drift. Each hardware adapter an OS can
    /// pick is its own group (a missing one silently falls back to software);
    /// each codec's software adapters form one any-of group (Windows ships
    /// libaom-av1 but not libsvtav1).
    #[test]
    fn sidecar_encoder_requirement_matches_the_registry() {
        // Exhaustive matches: a new variant fails to compile until it is listed.
        let codecs = [
            VideoCodec::H264,
            VideoCodec::Hevc,
            VideoCodec::Av1,
            VideoCodec::Prores,
            VideoCodec::Dnxhr,
        ];
        let _listed = |codec: VideoCodec| match codec {
            VideoCodec::H264
            | VideoCodec::Hevc
            | VideoCodec::Av1
            | VideoCodec::Prores
            | VideoCodec::Dnxhr => {}
        };
        let platform_key = |platform: Platform| match platform {
            Platform::Windows => "win32",
            Platform::Macos => "darwin",
            Platform::Linux => "linux",
        };
        let family_name = |family: HardwareFamily| match family {
            HardwareFamily::Nvenc => "nvenc",
            HardwareFamily::Qsv => "qsv",
            HardwareFamily::Amf => "amf",
            HardwareFamily::VideoToolbox => "videotoolbox",
            HardwareFamily::Vaapi => "vaapi",
        };
        let group =
            |need: String, any_of: Vec<&str>| serde_json::json!({ "need": need, "anyOf": any_of });
        // The two values `AudioEncodeSpec::codec` carries from the renderer.
        let audio = [("aac", "aac audio"), ("opus", "opus audio")].map(|(codec, need)| {
            let args = crate::export::audio_encode_args(codec, 128_000);
            group(need.to_string(), vec![args[1].to_str().unwrap()])
        });

        let mut expected = serde_json::Map::new();
        for platform in [Platform::Windows, Platform::Macos, Platform::Linux] {
            let mut groups = Vec::new();
            for codec in codecs {
                for family in platform.hardware_families() {
                    if let Some(adapter) = AdapterId::for_hardware(*family, codec) {
                        groups.push(group(
                            format!("{codec} ({})", family_name(*family)),
                            vec![adapter.name()],
                        ));
                    }
                }
                let software = software_adapters(codec).iter().map(|a| a.name()).collect();
                groups.push(group(format!("{codec} (software)"), software));
            }
            groups.extend(audio.iter().cloned());
            expected.insert(platform_key(platform).into(), groups.into());
        }
        let expected = serde_json::Value::Object(expected);

        let committed: serde_json::Value =
            serde_json::from_str(include_str!("../../../scripts/sidecar-encoders.json")).unwrap();
        assert!(
            committed == expected,
            "scripts/sidecar-encoders.json no longer matches the encoder catalog; replace it with:\n{}",
            serde_json::to_string_pretty(&expected).unwrap()
        );
    }
}
