//! Streaming decode → tightly-packed CPU frame bytes (8-bit NV12, or u16LE
//! I420P10 for the export 10-bit lane). Both lanes land here: software, and the
//! copy-back hardware lanes ([`DecodeAccel`]). Mirrors the D3D11 decoder's
//! `VideoStream` open/pump/seek shape, but never hands out a GPU texture — a
//! hardware surface is transferred back to a CPU frame first. libavcodec decodes
//! to a frame in its native pixel format (e.g. ProRes' `yuv422p10le`) and swscale
//! packs it to the stream's target format in one pass.
//!
//! The sessions consume `seek`, the stream's color tags (export's open info)
//! and the per-frame timestamps; they are defined here so the streaming surface
//! is complete in one place.
#![allow(dead_code)]

use ffmpeg_next::ffi as ffs;
use ffmpeg_next::format::{input, Pixel};
use ffmpeg_next::media::Type;
use ffmpeg_next::software::scaling::{context::Context as SwsContext, flag::Flags};
use ffmpeg_next::util::frame::video::Video as VideoFrame;
use std::ffi::CString;
use std::ptr;

use crate::gop::{index_entries, index_rules_out_key};
use crate::media_time::{
    frame_ends_by, source_us_to_ticks_floor, ticks_to_source_us, ticks_to_us, FrameClock,
};
use crate::seek_retry::SeekRetry;
use weftcut_color::Matrix;

/// The decoder libavcodec picks for `id`, when it decodes only through a
/// hardware accelerator. `None`: it decodes in software, or there is none.
fn device_only_decoder(id: ffmpeg_next::codec::Id) -> Option<String> {
    let codec = ffmpeg_next::codec::decoder::find(id)?;
    // SAFETY: libavcodec owns its registry entries for the life of the process.
    let capabilities = unsafe { (*codec.as_ptr()).capabilities } as u32;
    // LANDMINE: libavcodec's own `av1` is hwaccel hooks only yet carries no
    // AV_CODEC_CAP_HARDWARE: without a device it opens, then fails every frame
    // ("Failed to get pixel format"). It is the pick wherever the build has no
    // libdav1d.
    let device_only = capabilities & ffs::AV_CODEC_CAP_HARDWARE != 0 || codec.name() == "av1";
    device_only.then(|| codec.name().to_string())
}

// FF_THREAD_FRAME (1) / FF_THREAD_SLICE (2) from libavcodec/avcodec.h. Literals,
// not ffs:: symbols: ffmpeg-sys-next does not re-export these #define flags
// uniformly across versions, and the values are ABI-stable across ffmpeg majors.
const FF_THREAD_FRAME: i32 = 1;
const FF_THREAD_SLICE: i32 = 2;

/// Snapshot the shared processing policy when opening a session. Later changes
/// apply to new sessions without mutating running codecs.
fn decode_thread_count() -> i32 {
    SESSION_THREADS.with(|value| value.get().unwrap_or_else(configured_decode_threads)) as i32
}
thread_local! { static SESSION_THREADS: std::cell::Cell<Option<u32>> = const { std::cell::Cell::new(None) }; }
pub fn configured_decode_threads() -> u32 {
    DECODE_THREADS.load(std::sync::atomic::Ordering::Relaxed)
}
pub fn set_session_threads(threads: u32) {
    SESSION_THREADS.with(|value| value.set(Some(threads)));
}
static DECODE_THREADS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
pub fn configure_decode_threads(threads: u32) {
    DECODE_THREADS.store(threads.clamp(1, 16), std::sync::atomic::Ordering::Relaxed);
}
/// Metadata-only admission estimate. Codec-private surfaces cannot be measured
/// exactly here; allow sixteen full RGBA-equivalent frames plus context overhead.
pub fn decode_memory_mib(path: &str) -> Result<u32, String> {
    ffmpeg_next::init().ok();
    let context = input(path).map_err(|e| e.to_string())?;
    let stream = context
        .streams()
        .best(Type::Video)
        .ok_or_else(|| "No video stream".to_owned())?;
    let parameters = stream.parameters();
    let (width, height) = unsafe { ((*parameters.as_ptr()).width, (*parameters.as_ptr()).height) };
    if width <= 0 || height <= 0 {
        return Err("Invalid video dimensions".to_owned());
    }
    Ok((64
        + (width as u64)
            .saturating_mul(height as u64)
            .saturating_mul(64)
            .div_ceil(1024 * 1024))
    .min(u32::MAX as u64) as u32)
}

/// Threading mode per codec family. Frame-threading (FF_THREAD_FRAME) parallelises
/// across frames but adds a multi-frame output delay that re-primes after every
/// seek's avcodec_flush_buffers — measured ~600ms backward-far scrub on 4K ProRes
/// for no throughput gain on intra codecs (decode-bench). So intra
/// families (ProRes/DNxHD) use slice-threading only (parallel WITHIN a frame, no
/// output delay = snappy scrub); long-GOP families (MPEG-2/VC-1/WMV3), whose many
/// inter-frames frame-threading can actually parallelise, keep FRAME|SLICE.
fn thread_type_for(id: ffmpeg_next::codec::Id) -> i32 {
    use ffmpeg_next::codec::Id;
    match id {
        Id::PRORES | Id::DNXHD => FF_THREAD_SLICE,
        _ => FF_THREAD_FRAME | FF_THREAD_SLICE,
    }
}

/// Which decode acceleration a stream opens with (issue #5 Block C). Software is
/// the universal lane; the hardware lanes decode on the GPU and copy the surface
/// back to a CPU frame (`av_hwframe_transfer_data`) so the packed bytes feed the
/// SAME NV12 transport as software (ADR 0029 ship-bytes) — hardware-vs-software
/// stays private to the Standard engine, one transport, no new IPC. Mirrors the
/// Windows `preview_gpu` hwaccel setup but yields CPU bytes instead of a shared
/// D3D11 texture (copy-back, not zero-copy — the deferred zero-copy path awaits
/// decode-bench numbers).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DecodeAccel {
    /// libavcodec decodes to a CPU frame (every platform).
    Software,
    /// NVDEC via the CUDA hwcontext; decodes on the default NVIDIA GPU handle
    /// (no device string — one NVDEC decoder per machine in v1).
    Nvdec,
    /// VAAPI pinned to a specific DRM render node (e.g. `/dev/dri/renderD128`):
    /// libva's default device selection picks the wrong GPU on a multi-GPU
    /// machine, so the node is always explicit.
    ///
    /// Copy-back needs a bundled libva >= 2.21 — see [`vaapi_copyback_supported`],
    /// which pins it and declines the lane (software fallback) when it can't load.
    /// (NVDEC is unaffected: its implib'd `libcuda` comes from the current NVIDIA
    /// driver, which carries every symbol it needs.)
    Vaapi { device: String },
    /// VideoToolbox on macOS (issue #10): the OS media engine decodes and the
    /// CVPixelBuffer-backed surface is copied back to a CPU frame. No device
    /// string — VideoToolbox is a single OS service, not an enumerable device
    /// (Apple Silicon is the only supported Mac target).
    VideoToolbox,
}

pub fn parse_decode_accel(name: Option<&str>) -> Result<DecodeAccel, String> {
    match name {
        None | Some("software") => Ok(DecodeAccel::Software),
        #[cfg(target_os = "linux")]
        Some("nvdec") => Ok(DecodeAccel::Nvdec),
        #[cfg(target_os = "linux")]
        Some(device) if device.starts_with("/dev/dri/renderD") => Ok(DecodeAccel::Vaapi {
            device: device.into(),
        }),
        #[cfg(target_os = "macos")]
        Some("videotoolbox") => Ok(DecodeAccel::VideoToolbox),
        _ => Err("unsupported video decoder".into()),
    }
}

impl DecodeAccel {
    /// The libavutil hw device type, or `None` for software.
    fn hw_device_type(&self) -> Option<ffs::AVHWDeviceType> {
        match self {
            DecodeAccel::Software => None,
            DecodeAccel::Nvdec => Some(ffs::AVHWDeviceType::AV_HWDEVICE_TYPE_CUDA),
            DecodeAccel::Vaapi { .. } => Some(ffs::AVHWDeviceType::AV_HWDEVICE_TYPE_VAAPI),
            DecodeAccel::VideoToolbox => Some(ffs::AVHWDeviceType::AV_HWDEVICE_TYPE_VIDEOTOOLBOX),
        }
    }

    /// The hardware surface format the decoder yields for this lane — what
    /// `get_format` must select to keep frames on the GPU, and what the probe
    /// checks to prove hardware decode actually engaged. `None` for software.
    fn hw_pix_fmt(&self) -> Option<Pixel> {
        match self {
            DecodeAccel::Software => None,
            DecodeAccel::Nvdec => Some(Pixel::CUDA),
            DecodeAccel::Vaapi { .. } => Some(Pixel::VAAPI),
            DecodeAccel::VideoToolbox => Some(Pixel::VIDEOTOOLBOX),
        }
    }

    /// The device string passed to `av_hwdevice_ctx_create` (VAAPI: the DRM node;
    /// NVDEC/software: none = default).
    fn device_cstr(&self) -> Option<CString> {
        match self {
            DecodeAccel::Vaapi { device } => CString::new(device.as_str()).ok(),
            _ => None,
        }
    }
}

/// True for the GPU-surface pixel formats a hardware lane decodes to — the frame
/// must be transferred to system memory before it can be packed. (D3D11 is
/// included for symmetry with the Windows path, though this module's hw lanes are
/// CUDA/VAAPI/VideoToolbox.)
fn is_hw_pix_format(fmt: Pixel) -> bool {
    matches!(
        fmt,
        Pixel::CUDA | Pixel::VAAPI | Pixel::D3D11 | Pixel::VIDEOTOOLBOX
    )
}

/// Walk libavcodec's offered `pix_fmts` (NONE-terminated) and return `want` if
/// present, so hardware frames stay on the GPU; otherwise the first offered
/// (software) format — the same fall-through the Windows `get_format_d3d11` uses,
/// which is what makes a failed hw negotiation surface as a software-format frame
/// the probe can detect.
fn pick_hw_pix_format(
    pix_fmts: *const ffs::AVPixelFormat,
    want: ffs::AVPixelFormat,
) -> ffs::AVPixelFormat {
    let mut p = pix_fmts;
    while unsafe { *p } != ffs::AVPixelFormat::AV_PIX_FMT_NONE {
        if unsafe { *p } == want {
            return want;
        }
        p = unsafe { p.add(1) };
    }
    unsafe { *pix_fmts }
}

unsafe extern "C" fn get_format_cuda(
    _ctx: *mut ffs::AVCodecContext,
    pix_fmts: *const ffs::AVPixelFormat,
) -> ffs::AVPixelFormat {
    pick_hw_pix_format(pix_fmts, ffs::AVPixelFormat::AV_PIX_FMT_CUDA)
}

unsafe extern "C" fn get_format_vaapi(
    _ctx: *mut ffs::AVCodecContext,
    pix_fmts: *const ffs::AVPixelFormat,
) -> ffs::AVPixelFormat {
    pick_hw_pix_format(pix_fmts, ffs::AVPixelFormat::AV_PIX_FMT_VAAPI)
}

unsafe extern "C" fn get_format_videotoolbox(
    _ctx: *mut ffs::AVCodecContext,
    pix_fmts: *const ffs::AVPixelFormat,
) -> ffs::AVPixelFormat {
    pick_hw_pix_format(pix_fmts, ffs::AVPixelFormat::AV_PIX_FMT_VIDEOTOOLBOX)
}

/// Pin the BUNDLED libva (>= 2.21) and report whether it can copy back (issue #5
/// Block C). The BtbN LGPL ffmpeg calls `vaMapBuffer2` (a libva 2.21 symbol)
/// unconditionally during `av_hwframe_transfer_data`; against a libva without it
/// the implib-gen trampoline aborts the process UNCATCHABLY on the first mapped
/// frame. We ship a >= 2.21 `libva.so.2` beside the addon and MUST make the BtbN
/// implib resolve it instead of a stale system libva.
///
/// The mechanism is "same soname wins": `dlopen("libva.so.2")` from THIS addon
/// resolves the bundled copy via the .node's RUNPATH (`$ORIGIN`), and we keep it
/// resident (`RTLD_GLOBAL | RTLD_NODELETE`, never `dlclose`d). The implib lives
/// in `libavutil.so`, which carries no rpath of its own — RUNPATH does NOT climb
/// the loader chain, so ITS later lazy `dlopen("libva.so.2")` would otherwise hit
/// the system libva via `ld.so.cache`. Because we pinned ours first, that dlopen
/// returns the already-loaded bundled object, so `vaMapBuffer2` is present and
/// dispatches to the system driver's `vaMapBuffer` (libva falls back for drivers
/// that predate the symbol). Verified on real hardware (Intel iHD, system libva
/// 2.20): a real NV12 copy-back frame, no abort.
///
/// Returns false — declining VAAPI so the caller falls back to software, no crash
/// — when the bundled `.so` can't load (glibc older than its 2.17 floor) or when
/// a system libva was already resident and lacks `vaMapBuffer2`. Off Linux: false
/// (VAAPI is a Linux lane). Idempotent: repeated calls just re-`dlopen` the
/// already-resident handle.
#[cfg(target_os = "linux")]
pub fn vaapi_copyback_supported() -> bool {
    use std::ffi::CString;
    unsafe {
        let name = CString::new("libva.so.2").unwrap();
        // RTLD_NODELETE + no dlclose: pin bundled libva for the process lifetime
        // so the implib's dlopen finds it. RTLD_GLOBAL so the implib's symbol
        // resolution sees it uniformly.
        let handle = libc::dlopen(
            name.as_ptr(),
            libc::RTLD_LAZY | libc::RTLD_GLOBAL | libc::RTLD_NODELETE,
        );
        if handle.is_null() {
            return false;
        }
        let sym = CString::new("vaMapBuffer2").unwrap();
        !libc::dlsym(handle, sym.as_ptr()).is_null()
    }
}
#[cfg(not(target_os = "linux"))]
pub fn vaapi_copyback_supported() -> bool {
    false
}

/// Attach `accel`'s hw device context + `get_format` override to `codec_ctx`
/// (called BEFORE `avcodec_open2`). Returns the created `AVBufferRef` — the
/// caller owns it and must `av_buffer_unref` it (SwVideoStream does so on drop).
/// Errors if the device can't be created (GPU/driver absent → the resolver's
/// silent software fallback). Must not be called for `Software`. For VAAPI it
/// also errors BEFORE creating the device when the bundled libva can't copy back
/// (see [`vaapi_copyback_supported`], which also pins the bundled libva so the
/// implib resolves it) — turning the would-be uncatchable abort on the first
/// mapped frame into a graceful `Err` + software fallback.
unsafe fn attach_hw_device(
    codec_ctx: &mut ffmpeg_next::codec::context::Context,
    accel: &DecodeAccel,
) -> Result<*mut ffs::AVBufferRef, String> {
    let hw_type = accel
        .hw_device_type()
        .ok_or_else(|| "attach_hw_device called for software".to_string())?;
    // Decline VAAPI BEFORE creating the device — see `vaapi_copyback_supported`.
    if matches!(accel, DecodeAccel::Vaapi { .. }) && !vaapi_copyback_supported() {
        return Err(
            "bundled libva unavailable (no vaMapBuffer2); vaapi copy-back would abort".to_string(),
        );
    }
    // Keep the CString alive across the create call (dev_ptr borrows it).
    let device = accel.device_cstr();
    let dev_ptr = device.as_ref().map(|c| c.as_ptr()).unwrap_or(ptr::null());

    let mut hw_ctx: *mut ffs::AVBufferRef = ptr::null_mut();
    let ret =
        unsafe { ffs::av_hwdevice_ctx_create(&mut hw_ctx, hw_type, dev_ptr, ptr::null_mut(), 0) };
    if ret < 0 || hw_ctx.is_null() {
        return Err(format!(
            "av_hwdevice_ctx_create({accel:?}) failed (ret={ret})"
        ));
    }
    unsafe {
        let raw = codec_ctx.as_mut_ptr();
        (*raw).hw_device_ctx = ffs::av_buffer_ref(hw_ctx);
        (*raw).get_format = Some(match accel {
            DecodeAccel::Nvdec => get_format_cuda,
            DecodeAccel::Vaapi { .. } => get_format_vaapi,
            DecodeAccel::VideoToolbox => get_format_videotoolbox,
            DecodeAccel::Software => unreachable!("guarded above"),
        });
    }
    Ok(hw_ctx)
}

/// FFmpeg color metadata of a stream, read once at open, as canonical
/// FFmpeg string names (`bt709`, `bt470bg`, `smpte170m`, `tv`/`pc`, …) so they
/// match the ffprobe-sourced tags the rest of the app uses (single color model,
/// ADR 0014). `None` where the stream leaves the value unspecified.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SwColorTags {
    pub matrix: Option<String>,
    pub range: Option<String>,
    pub primaries: Option<String>,
    pub transfer: Option<String>,
}

/// Target pixel format a stream packs decoded frames into. Both lanes pick per
/// session: export via `export_sw::ExportOutFormat`, preview via
/// `previewDecodeOpen`'s `outFormat` (NV12 default; I420P10 for a 10-bit source
/// on the VideoToolbox lane — issue #10). JS sees it as the frame's
/// `PlaneFormat`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SwOutFormat {
    /// 8-bit: `Y` plane `w*h` bytes, then interleaved `UV` `w*h/2` bytes.
    Nv12,
    /// 10-bit (yuv420p10le semantics, samples 0–1023): tightly-packed u16LE
    /// planes `Y` (`w*h` samples, stride `w*2` bytes) then `U` then `V` at
    /// `(w>>1) × (h>>1)`. Byte-matches the renderer's `copyToTenBit` layout
    /// (`render/decoder/tenBitFrame.ts`) including its floor chroma rounding.
    I420p10,
}

/// The YCbCr colour of the planes a stream packs, handed in at open by the
/// renderer, which reads the planes back with the same value
/// (`nativePlaneColor` in `ffprobeColorSpace.ts`), so the pack and the ingest
/// cannot disagree. A YCbCr frame already carries it: the pack never changes a
/// YCbCr frame's matrix or levels. An RGB-coded frame (`gbrp`, `rgb24`,
/// `pal8`, ...) has no matrix of its own and is converted into it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PlaneColor {
    /// swscale's `SWS_CS_*` for the matrix.
    sws_colorspace: i32,
    full_range: bool,
}

impl PlaneColor {
    /// For a probe or a test, whose frames no ingest reads.
    pub const BT709_LIMITED: PlaneColor = PlaneColor {
        sws_colorspace: ffs::SWS_CS_ITU709,
        full_range: false,
    };

    /// `matrix` is the renderer's WebCodecs name. One that is not a YCbCr
    /// matrix the lanes implement (`weftcut_color::Matrix`; `rgb` among them)
    /// fails the open: the renderer never sends one, and a guess would be read
    /// back as something else.
    pub fn parse(matrix: &str, full_range: bool) -> Result<PlaneColor, String> {
        Matrix::parse(matrix)
            .map(|matrix| PlaneColor::new(matrix, full_range))
            .map_err(|_| format!("decoded planes cannot carry matrix {matrix:?}"))
    }

    pub fn new(matrix: Matrix, full_range: bool) -> PlaneColor {
        let sws_colorspace = match matrix {
            Matrix::Bt709 => ffs::SWS_CS_ITU709,
            Matrix::Smpte170m | Matrix::Bt470bg => ffs::SWS_CS_ITU601,
            Matrix::Bt2020Ncl => ffs::SWS_CS_BT2020,
        };
        PlaneColor {
            sws_colorspace,
            full_range,
        }
    }
}

/// Smallest long edge (px) a downscaled frame may ship at. Without it, ¼ of an
/// already-small source is a thumbnail the Compositor then blows back up over
/// the whole canvas.
const MIN_SCALED_LONG_EDGE: u32 = 320;

/// Largest divisor honored. The wire carries 1 | 2 | 4 (Premiere's Full/½/¼);
/// anything wilder is clamped rather than trusted.
const MAX_OUT_DIVISOR: u32 = 4;

/// The ship-stage output-size policy: an integer divisor applied to the source
/// dimensions before a frame is packed, so a 4K preview frame crosses IPC at ¼
/// or 1/16 of 12.44 MB (playback resolution). swscale converts and scales in one
/// traversal, so a smaller destination makes the existing pass CHEAPER on every
/// non-NV12 source — the downscale is negative cost before a single saved IPC
/// byte.
///
/// [`FULL`](Self::FULL) is the `Default` and the identity: the export lane never
/// sets a divisor, and MUST keep decoding at source resolution — an export
/// silently rendered at half res is data loss.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OutScale(u32);

impl Default for OutScale {
    fn default() -> Self {
        OutScale::FULL
    }
}

impl OutScale {
    /// No downscale: frames ship at source resolution, through the exact
    /// pre-scaling code path.
    pub const FULL: OutScale = OutScale(1);

    /// Clamped to `[1, MAX_OUT_DIVISOR]`, so a bogus wire value can neither
    /// divide by zero nor ask for a thumbnail.
    pub fn from_divisor(div: u32) -> Self {
        OutScale(div.clamp(1, MAX_OUT_DIVISOR))
    }

    pub fn divisor(self) -> u32 {
        self.0
    }

    /// The dimensions a `(src_w, src_h)` frame actually ships at. One place owns
    /// this math; everything downstream reports what it returns.
    ///
    /// Divisor 1 returns the source dims VERBATIM — no even-rounding, no
    /// swscale — because full resolution must stay byte-identical to the
    /// pre-scaling behavior, odd source dims included. A divisor that would push
    /// the long edge below [`MIN_SCALED_LONG_EDGE`] steps down to the largest one
    /// that clears it (and 1 always clears it).
    ///
    /// LANDMINE: both axes round DOWN to even. NV12 chroma is subsampled and
    /// [`extract_nv12_planes`] walks `h / 2` rows, so an odd dimension silently
    /// drops a row. Per-axis rounding can drift the aspect by <1%; harmless,
    /// because the Compositor derives scaleX/scaleY independently from
    /// `media.width / textureW`.
    pub fn dims_for(self, src_w: u32, src_h: u32) -> (u32, u32) {
        let mut div = self.0;
        while div > 1 {
            let (w, h) = ((src_w / div) & !1, (src_h / div) & !1);
            if w.max(h) >= MIN_SCALED_LONG_EDGE {
                return (w, h);
            }
            div -= 1;
        }
        (src_w, src_h)
    }
}

/// Preview-only producer cadence: decode every source frame (references stay
/// intact), but only pack and ship one out of every `divisor` frames. The phase
/// advances immediately after `receive_frame`, before hardware copy-back,
/// swscale, output packing, and IPC allocation. Export never sets this policy
/// and therefore retains the identity cadence.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OutputCadence {
    divisor: u32,
    phase: u32,
}

impl Default for OutputCadence {
    fn default() -> Self {
        Self::FULL
    }
}

impl OutputCadence {
    pub const FULL: OutputCadence = OutputCadence {
        divisor: 1,
        phase: 0,
    };

    /// The budget-spill policy currently requests 2 (~15fps from a 30fps
    /// source). Clamp the wire to the same defensive range as output scale.
    pub fn from_divisor(divisor: u32) -> Self {
        Self {
            divisor: divisor.clamp(1, MAX_OUT_DIVISOR),
            phase: 0,
        }
    }

    pub fn divisor(self) -> u32 {
        self.divisor
    }

    fn should_ship(&mut self) -> bool {
        let ship = self.phase == 0;
        self.phase = (self.phase + 1) % self.divisor;
        ship
    }

    fn reset(&mut self) {
        self.phase = 0;
    }
}

/// One software-decoded frame, tightly packed per `format` (layouts on
/// [`SwOutFormat`]) plus its source-normalized timing. No colour: that is the
/// stream's ([`SwVideoStream::color`]), and consumers resolve their own. Fully
/// owned (unlike the GPU path's borrowed texture handle), so it can outlive
/// the stream and cross threads freely.
#[derive(Debug)]
pub struct SwFrame {
    pub data: Vec<u8>,
    pub format: SwOutFormat,
    /// The SHIPPED dimensions (the stream's [`OutScale`] already applied), which
    /// `data`'s length always matches — never the source's when they differ.
    pub width: u32,
    pub height: u32,
    /// Presentation time, source-normalized microseconds (`ticks_to_source_us`).
    pub pts_us: i64,
    /// Frame duration in microseconds (a delta, not a timestamp).
    pub dur_us: i64,
}

impl SwFrame {
    /// See [`frame_ends_by`].
    pub fn ends_by(&self, t_us: i64) -> bool {
        frame_ends_by(self.pts_us, self.dur_us, t_us)
    }
}

/// What a session's walk toward a target owes it if the stream ends first:
/// the newest frame it passed ([`SwFrame::ends_by`]), until the walk sends any
/// frame. Past the last frame of the stream that frame is the one for the
/// target, because the frame for a time is the one with the greatest PTS at or
/// before it (the export's identity, `ExportFrameStore.selectFrame`). It was
/// decoded on the walk anyway, so sending it costs no decode. The preview and
/// export sessions both send it ahead of their `End`.
#[derive(Default)]
pub struct OwedFrame {
    passed: Option<SwFrame>,
    sent: bool,
}

impl OwedFrame {
    /// The walk passed `frame`; it is owed unless the walk already sent one.
    pub fn passed(&mut self, frame: SwFrame) {
        if !self.sent {
            self.passed = Some(frame);
        }
    }

    /// The walk sent a frame, so the end owes it nothing.
    pub fn sent(&mut self) {
        self.sent = true;
        self.passed = None;
    }

    /// The frame the end owes, if any. A sender that cannot send it yet hands
    /// it back with [`OwedFrame::keep`].
    pub fn take(&mut self) -> Option<SwFrame> {
        self.passed.take()
    }

    /// Keep a taken frame owed: the window was full, and the end must not go
    /// out ahead of it.
    pub fn keep(&mut self, frame: SwFrame) {
        self.passed = Some(frame);
    }

    pub fn is_owed(&self) -> bool {
        self.passed.is_some()
    }
}

/// An open decode session (software or a copy-back hardware lane) that yields
/// successive CPU frames. Mirrors `preview_gpu`'s `VideoStream` packet-pump
/// contract: each `self.ictx.packets().next()` reads the *next* packet because
/// the read position lives inside the `AVFormatContext`, so a fresh iterator per
/// call resumes where the previous one left off.
pub struct SwVideoStream {
    ictx: ffmpeg_next::format::context::Input,
    decoder: ffmpeg_next::decoder::Video,
    stream_index: usize,
    /// Reused frame buffer; `receive_frame` overwrites it each call.
    frame: VideoFrame,
    /// Reused swscale destination, reallocated only when the required
    /// `(format, width, height)` changes — see [`ensure_scratch`]. Stays untouched
    /// on the already-correct-format fast paths, which skip swscale entirely.
    out_scratch: VideoFrame,
    /// Set once `send_eof` has been issued, so we only drain afterwards.
    eof_sent: bool,
    /// Stamps each decoded frame; reset at every seek.
    clock: FrameClock,
    /// Source frame dimensions as libavcodec reports them — the swscale SOURCE,
    /// not necessarily what ships (see `out_width`/`out_height`).
    pub width: u32,
    pub height: u32,
    /// Dimensions every packed frame actually carries: the stream's [`OutScale`]
    /// applied to `(width, height)`, fixed at open. Equal to the source dims at
    /// `OutScale::FULL` — which is always the case on the export lane.
    pub out_width: u32,
    pub out_height: u32,
    /// Video stream's `(numerator, denominator)`, captured at `open`. Needed by
    /// `ticks_to_source_us` and by `seek`'s target-us -> stream-timestamp math.
    pub time_base: (i32, i32),
    /// Container's first-packet PTS in stream ticks (0 when unknown): the
    /// origin `ticks_to_source_us` measures every frame from, so source t=0 is
    /// the visible start rather than the container's internal PTS origin.
    pub start_ticks: i64,
    /// `start_ticks` truncated to microseconds, for `seek`'s target-us ->
    /// stream-timestamp math (see `source_us_to_ticks_floor`).
    pub start_pts_us: i64,
    /// Stream color metadata, read once at `open` (stable for the whole stream).
    pub color: SwColorTags,
    /// Threads libavcodec settled on after open (1 if the codec can't thread).
    pub thread_count: i32,
    /// Target format every decoded frame is packed into, fixed at open.
    out_format: SwOutFormat,
    /// The colour the packed planes carry, fixed at open.
    plane_color: PlaneColor,
    /// Producer-side preview cadence. Identity by default; when reduced, the
    /// skipped decoded frames never reach copy-back/swscale/packing.
    output_cadence: OutputCadence,
    /// The hw device context when this stream decodes on a hardware lane
    /// (`DecodeAccel::Nvdec`/`Vaapi`), else null. Owned here; unref'd on drop.
    /// Must outlive the decoder (which holds a ref via `hw_device_ctx`).
    hw_ctx: *mut ffs::AVBufferRef,
    /// Runtime evidence: a hardware-selected session must keep producing its
    /// requested surface. Software fallback belongs to the session owner.
    expected_hw_format: Option<Pixel>,
}

// The ffmpeg-next `Input`/`Video` wrappers hold raw pointers and are `!Send`.
// Mirror `preview_gpu::VideoStream`: the stream is only ever driven from a single
// owner (its session thread) and its pointers never cross threads, so it is
// sound to mark `Send`.
unsafe impl Send for SwVideoStream {}

impl Drop for SwVideoStream {
    fn drop(&mut self) {
        // Release our owning ref to the hw device context (the decoder's own ref
        // dropped when `decoder` did). Null on the software lane — no-op.
        unsafe {
            if !self.hw_ctx.is_null() {
                ffs::av_buffer_unref(&mut self.hw_ctx);
            }
        }
    }
}

impl SwVideoStream {
    /// Open `path` for pure-software decode into NV12 at full resolution (probes
    /// and tests; the preview session passes its own [`OutScale`]).
    pub fn open(path: &str) -> Result<SwVideoStream, String> {
        Self::open_with_accel(
            path,
            SwOutFormat::Nv12,
            DecodeAccel::Software,
            OutScale::FULL,
            PlaneColor::BT709_LIMITED,
        )
    }

    /// Open `path` for pure-software decode, packing every decoded frame into
    /// `out_format` (the export lane's 10-bit selector) carrying `plane_color`.
    /// Software only, and always at FULL resolution — export must never inherit
    /// a preview downscale.
    pub fn open_with_format(
        path: &str,
        out_format: SwOutFormat,
        plane_color: PlaneColor,
    ) -> Result<SwVideoStream, String> {
        Self::open_with_accel(
            path,
            out_format,
            DecodeAccel::Software,
            OutScale::FULL,
            plane_color,
        )
    }

    /// Open `path` on `accel` and prepare for streaming, packing every decoded
    /// frame into `out_format` at `out_scale`'s output size, its planes carrying
    /// `plane_color`. On a hardware lane a hw device context is attached
    /// (`get_format` keeps frames on the GPU) and each `next_frame` transfers
    /// the surface back to system memory before packing — the packed bytes are
    /// identical to the software lane's, so the same transport carries both (and the copy-back lanes get the downscale for
    /// free: the transfer lands a full-size CPU frame either way). On the software
    /// lane libavcodec decodes to CPU frames with parallel threads. A hw device
    /// that can't be created (GPU/driver absent) surfaces as an `Err` so the
    /// caller falls back to software.
    pub fn open_with_accel(
        path: &str,
        out_format: SwOutFormat,
        accel: DecodeAccel,
        out_scale: OutScale,
        plane_color: PlaneColor,
    ) -> Result<SwVideoStream, String> {
        ffmpeg_next::init().ok();
        let map = |e: ffmpeg_next::Error| e.to_string();

        let ictx = input(&path).map_err(map)?;
        let stream = ictx
            .streams()
            .best(Type::Video)
            .ok_or_else(|| "no video stream".to_string())?;
        let stream_index = stream.index();
        let time_base = (
            stream.time_base().numerator(),
            stream.time_base().denominator(),
        );
        // `start_time()` is the container's first-packet PTS in stream time_base
        // units (AV_NOPTS_VALUE if unknown). Fall back to 0.
        let start_ticks = match stream.start_time() {
            ffs::AV_NOPTS_VALUE => 0,
            ticks => ticks,
        };
        let start_pts_us = ticks_to_us(start_ticks, time_base);

        let mut codec_ctx =
            ffmpeg_next::codec::context::Context::from_parameters(stream.parameters())
                .map_err(map)?;
        // hw lane: attach the device + get_format BEFORE avcodec_open2. sw lane:
        // request parallel decode threads instead (per-codec-family thread_type —
        // slice-only for intra ProRes/DNxHD to keep scrub snappy, FRAME|SLICE for
        // long-GOP throughput; threaded decode is byte-identical, only faster). A
        // hardware decoder runs on the GPU, so CPU thread tuning does not apply.
        let mut hw_ctx: *mut ffs::AVBufferRef = ptr::null_mut();
        if accel.hw_device_type().is_some() {
            hw_ctx = unsafe { attach_hw_device(&mut codec_ctx, &accel)? };
        } else {
            if let Some(name) = device_only_decoder(stream.parameters().id()) {
                return Err(format!("no software decoder for {name}"));
            }
            let requested_threads = decode_thread_count();
            let thread_type = thread_type_for(stream.parameters().id());
            unsafe {
                let raw = codec_ctx.as_mut_ptr();
                (*raw).thread_count = requested_threads;
                (*raw).thread_type = thread_type;
            }
        }
        // If the decoder open fails after we created a hw context, release it so a
        // failed hw open never leaks the device.
        let mut decoder = match codec_ctx.decoder().video() {
            Ok(d) => d,
            Err(e) => {
                unsafe {
                    if !hw_ctx.is_null() {
                        ffs::av_buffer_unref(&mut hw_ctx);
                    }
                }
                return Err(map(e));
            }
        };
        // Count libavcodec actually settled on (clamped to 1 for a codec without
        // threading support). Read via the raw context (as_mut_ptr is already used
        // by `seek`).
        let thread_count = unsafe { (*decoder.as_mut_ptr()).thread_count };
        let width = decoder.width();
        let height = decoder.height();
        let (out_width, out_height) = out_scale.dims_for(width, height);

        // Reuse ffmpeg-next's canonical AVCOL->string mapping (`av_color_*_name`,
        // the same functions ffprobe uses), so these strings match the import
        // probe's `color_matrix/color_range/...`. `.name()` returns `None` for
        // unspecified values.
        let color = SwColorTags {
            matrix: decoder.color_space().name().map(|s| s.to_string()),
            range: decoder.color_range().name().map(|s| s.to_string()),
            primaries: decoder.color_primaries().name().map(|s| s.to_string()),
            transfer: decoder
                .color_transfer_characteristic()
                .name()
                .map(|s| s.to_string()),
        };

        Ok(SwVideoStream {
            ictx,
            decoder,
            stream_index,
            frame: VideoFrame::empty(),
            out_scratch: VideoFrame::empty(),
            eof_sent: false,
            clock: FrameClock::default(),
            width,
            height,
            out_width,
            out_height,
            time_base,
            start_ticks,
            start_pts_us,
            color,
            thread_count,
            out_format,
            plane_color,
            output_cadence: OutputCadence::FULL,
            hw_ctx,
            expected_hw_format: accel.hw_pix_fmt(),
        })
    }

    /// Preview sessions may reduce producer cadence after open. Every other
    /// caller keeps [`OutputCadence::FULL`], including export and probes.
    pub fn set_output_cadence(&mut self, output_cadence: OutputCadence) {
        self.output_cadence = output_cadence;
    }

    /// Read codec/pix_fmt identity off the already-open decoder context, without
    /// touching the packet/frame pump. `codec` is libavcodec's canonical short
    /// name (`AVCodec.name` via `self.decoder.codec()`, e.g. `"prores"`);
    /// `pix_fmt` is libavutil's canonical descriptor name (`av_pix_fmt_desc_get`
    /// via `Pixel::descriptor()`, e.g. `"yuv422p10le"`) — both match the strings
    /// ffprobe reports, so a probe-informed class key needs no
    /// caller-side guessing. Falls back to `"unknown"` in the (should-not-happen
    /// post-open) case either lookup comes back empty.
    pub fn probe_identity(&self) -> (String, String, u32, u32) {
        let codec = self
            .decoder
            .codec()
            .map(|c| c.name().to_string())
            .unwrap_or_else(|| "unknown".to_string());
        let pix_fmt = self
            .decoder
            .format()
            .descriptor()
            .map(|d| d.name().to_string())
            .unwrap_or_else(|| "unknown".to_string());
        (codec, pix_fmt, self.width, self.height)
    }

    /// Whether the container's index rules out a key packet after
    /// `frontier_us` and at or before `target_us`
    /// ([`index_rules_out_key`]). False when it cannot say.
    pub fn no_key_ahead(&mut self, frontier_us: i64, target_us: i64) -> bool {
        let target_ticks = source_us_to_ticks_floor(target_us, self.time_base, self.start_pts_us);
        // SAFETY: the format context is open and owns the stream at this index.
        let entries =
            unsafe { index_entries(self.ictx.as_mut_ptr(), self.stream_index, target_ticks) };
        let source_us = |ticks| ticks_to_source_us(ticks, self.time_base, self.start_ticks);
        entries.is_some_and(|(key, last)| {
            index_rules_out_key(frontier_us, target_us, source_us(key), source_us(last))
        })
    }

    /// Decode the next frame, packed as owned bytes in the stream's target
    /// format. Returns `Ok(None)` at end of stream.
    pub fn next_frame(&mut self) -> Result<Option<SwFrame>, String> {
        let map = |e: ffmpeg_next::Error| e.to_string();
        loop {
            // Drain any already-decoded frame first.
            if self.decoder.receive_frame(&mut self.frame).is_ok() {
                if let Some(expected) = self.expected_hw_format {
                    if self.frame.format() != expected {
                        return Err(format!(
                            "hardware surface lost: expected {expected:?}, received {:?}",
                            self.frame.format()
                        ));
                    }
                }
                let Some(pts) = self.clock.stamp(&self.frame) else {
                    continue;
                };
                let pts_us = ticks_to_source_us(pts, self.time_base, self.start_ticks);
                let dur_us =
                    ticks_to_us(unsafe { (*self.frame.as_ptr()).duration }, self.time_base);
                // Decode is never skipped — long-GOP reference state remains
                // correct — but an unselected frame stops HERE, before hardware
                // copy-back, swscale, output packing, and the IPC byte buffer.
                if !self.output_cadence.should_ship() {
                    continue;
                }
                // A hardware lane decodes to a GPU surface; copy it back to system
                // memory before packing so the bytes feed the same transport as
                // software. The software lane's frame is already in system memory
                // (`is_hw_pix_format` false) — no transfer, byte-identical output.
                let mut hw_scratch = VideoFrame::empty();
                let src: &VideoFrame = if is_hw_pix_format(self.frame.format()) {
                    unsafe {
                        let ret = ffs::av_hwframe_transfer_data(
                            hw_scratch.as_mut_ptr(),
                            self.frame.as_ptr(),
                            0,
                        );
                        if ret < 0 {
                            return Err(format!("av_hwframe_transfer_data failed (ret={ret})"));
                        }
                    }
                    &hw_scratch
                } else {
                    &self.frame
                };
                // Source dims in, SHIPPED dims out: at `OutScale::FULL` these are
                // the same pair and the pack takes the pre-scaling path.
                let (sw, sh) = (self.width, self.height);
                let (dw, dh) = (self.out_width, self.out_height);
                let (plane, scratch) = (self.plane_color, &mut self.out_scratch);
                let data = match self.out_format {
                    SwOutFormat::Nv12 => frame_to_nv12(src, sw, sh, dw, dh, plane, scratch),
                    SwOutFormat::I420p10 => frame_to_i420p10(src, sw, sh, dw, dh, plane, scratch),
                }
                .map_err(map)?;
                return Ok(Some(SwFrame {
                    data,
                    format: self.out_format,
                    width: self.out_width,
                    height: self.out_height,
                    pts_us,
                    dur_us,
                }));
            }

            if self.eof_sent {
                // Already flushing and the decoder gave nothing -> end of stream.
                return Ok(None);
            }

            // Feed one more video packet (a fresh PacketIter resumes the read
            // position, which lives in the AVFormatContext).
            match self.ictx.packets().next() {
                Some((s, p)) => {
                    if s.index() == self.stream_index {
                        self.decoder.send_packet(&p).map_err(map)?;
                    }
                    // Non-video packet: loop and try receive/next again.
                }
                None => {
                    self.decoder.send_eof().map_err(map)?;
                    self.eof_sent = true;
                    // Loop: drain the flushed frames.
                }
            }
        }
    }

    /// Seek toward the keyframe at or before target_us, flush the decoder, and
    /// arm forward decode. Only indexed containers land at or before the
    /// target every time; a walk that needs that goes through
    /// [`SwVideoStream::seek_at_or_before`].
    fn seek(&mut self, target_us: i64) -> Result<(), String> {
        let ts = source_us_to_ticks_floor(target_us, self.time_base, self.start_pts_us);
        unsafe {
            let ret = ffs::av_seek_frame(
                self.ictx.as_mut_ptr(),
                self.stream_index as i32,
                ts,
                ffs::AVSEEK_FLAG_BACKWARD,
            );
            if ret < 0 {
                return Err(format!("av_seek_frame failed (ret={ret})"));
            }
            // Flush decoder buffers so post-seek receive_frame doesn't return
            // pre-seek frames (avcodec_flush_buffers on the raw context).
            ffs::avcodec_flush_buffers(self.decoder.as_mut_ptr());
        }
        self.eof_sent = false;
        self.clock.reset();
        // A new seek anchor must always yield its first decoded candidate.
        // Besides deterministic scrub, `seek_at_or_before` judges the landing
        // by that candidate.
        self.output_cadence.reset();
        Ok(())
    }

    /// Seek so the walk to `target_us` starts at or before it ([`SeekRetry`])
    /// and return the first frame decoded there, the walk's first candidate.
    /// `None` when not even the stream's start yields a frame, or when
    /// `cancelled` turns true between two attempts (the caller tells them
    /// apart by its own flag).
    pub fn seek_at_or_before(
        &mut self,
        target_us: i64,
        cancelled: impl Fn() -> bool,
    ) -> Result<Option<SwFrame>, String> {
        let mut retry = SeekRetry::new(target_us);
        loop {
            if cancelled() {
                return Ok(None);
            }
            let at = retry.seek_us();
            self.seek(at)
                .map_err(|e| format!("seek to {at}us failed: {e}"))?;
            let landing = self.next_frame()?;
            if !retry.retry(landing.as_ref().map(|f| f.pts_us)) {
                return Ok(landing);
            }
        }
    }

    /// Decode one frame and return its RAW pixel format — the hardware surface
    /// format (`Pixel::CUDA`/`Pixel::VAAPI`) when a hw lane actually engaged, or
    /// the CPU format when the decoder fell back to software. No transfer, no
    /// packing. `Ok(None)` at immediate end of stream. Backs the hw probe.
    fn decode_one_raw_format(&mut self) -> Result<Option<Pixel>, String> {
        let map = |e: ffmpeg_next::Error| e.to_string();
        loop {
            if self.decoder.receive_frame(&mut self.frame).is_ok() {
                return Ok(Some(self.frame.format()));
            }
            match self.ictx.packets().next() {
                Some((s, p)) => {
                    if s.index() == self.stream_index {
                        self.decoder.send_packet(&p).map_err(map)?;
                    }
                }
                None => {
                    self.decoder.send_eof().map_err(map)?;
                    if self.decoder.receive_frame(&mut self.frame).is_ok() {
                        return Ok(Some(self.frame.format()));
                    }
                    return Ok(None);
                }
            }
        }
    }
}

/// One-frame hardware-decode probe (issue #5 Block C). Opens `path` on `accel`,
/// decodes a single frame, and confirms the decoder produced a HARDWARE surface
/// rather than silently falling back to software (`get_format` returns the SW
/// format when the GPU can't handle the codec/profile on this machine). A
/// throwaway stream — opened, decoded to the first frame, dropped. `Ok(())` means
/// the lane decodes this class here; `Err(reason)` means unavailable, and the
/// resolver caches the negative and falls back to the software lane. Never call
/// with `DecodeAccel::Software`.
pub fn probe_hw_first_frame(path: &str, accel: DecodeAccel) -> Result<(), String> {
    let want = accel
        .hw_pix_fmt()
        .ok_or_else(|| "software is not a hardware lane".to_string())?;
    let mut stream = SwVideoStream::open_with_accel(
        path,
        SwOutFormat::Nv12,
        accel.clone(),
        OutScale::FULL,
        PlaneColor::BT709_LIMITED,
    )?;
    match stream.decode_one_raw_format() {
        Ok(Some(fmt)) if fmt == want => Ok(()),
        Ok(Some(fmt)) => Err(format!(
            "decoder produced {fmt:?}, not the hw surface (hardware decode unavailable)"
        )),
        Ok(None) => Err("no frame decoded".to_string()),
        Err(hw_error) => {
            drop(stream);
            Err(first_hw_frame_failure(path, &accel, hw_error))
        }
    }
}

/// The reason for a hardware session that opened and then failed its first
/// frame. A hosted M2 Pro does this on every ProRes file (VT -19092, surfaced as
/// `AVERROR_UNKNOWN`), alone on the machine: the guest finds the host's decoder
/// and gets no image back. Decoding the same file in software separates that
/// from a bad file, so only a proven good file reads as an unavailable lane.
/// VideoToolbox only: on NVDEC/VAAPI the same failure on a GPU host is a broken
/// driver, which their conformance gates must keep failing on.
fn first_hw_frame_failure(path: &str, accel: &DecodeAccel, hw_error: String) -> String {
    let software_decodes = matches!(accel, DecodeAccel::VideoToolbox)
        && SwVideoStream::open_with_accel(
            path,
            SwOutFormat::Nv12,
            DecodeAccel::Software,
            OutScale::FULL,
            PlaneColor::BT709_LIMITED,
        )
        .and_then(|mut software| software.decode_one_raw_format())
        .is_ok_and(|frame| frame.is_some());
    if software_decodes {
        format!(
            "decoder failed the first hardware frame ({hw_error}) \
             but decoded it in software (hardware decode unavailable)"
        )
    } else {
        hw_error
    }
}

/// Point `scratch` at a buffer matching `(fmt, w, h)`, reallocating only when it
/// does not already — the swscale destination is otherwise reused frame after
/// frame. `sws.run` allocates any empty destination handed to it, so a fresh
/// output per frame costs a 12.44 MB allocation plus first-touch page faults at
/// 4K on EVERY decoded frame (measured −1.5 ms/frame for 8-bit `yuv420p`,
/// −3.6 ms for `yuv422p10le`).
///
/// LANDMINE: `sws.run` rejects the destination with `Error::OutputChanged` unless
/// it matches the context's output triple exactly, so this must be called with
/// the same `(fmt, w, h)` the context was built for.
fn ensure_scratch(scratch: &mut VideoFrame, fmt: Pixel, w: u32, h: u32) {
    if scratch.format() != fmt || scratch.width() != w || scratch.height() != h {
        *scratch = VideoFrame::new(fmt, w, h);
    }
}

/// Whether frames of `fmt` hold RGB (or palette) samples rather than YCbCr.
fn is_rgb_coded(fmt: Pixel) -> bool {
    // SAFETY: the descriptor table is static; a null entry is checked.
    unsafe {
        let desc = ffs::av_pix_fmt_desc_get(fmt.into());
        !desc.is_null()
            && (*desc).flags & (ffs::AV_PIX_FMT_FLAG_RGB | ffs::AV_PIX_FMT_FLAG_PAL) as u64 != 0
    }
}

/// A swscale context that converts format and size into planes carrying
/// `plane`: a YCbCr source's levels and matrix pass through untouched, an
/// RGB-coded source is converted into `plane`.
///
/// LANDMINE: swscale reads a full-range "J" source format (`yuvj420p`, what
/// libavcodec gives for full-range H.264 and MJPEG) as full range and squeezes
/// it into the limited range its destination format defaults to. The frame's
/// range travels separately, as the media's resolved colour the renderer's
/// ingest shader applies, so squeezed bytes under a full-range label read
/// washed out (red 255 shown as 238). The destination therefore takes a YCbCr
/// source's range, which makes the pass levels-neutral.
///
/// LANDMINE: left to itself swscale converts RGB with BT.601 at full range,
/// which the ingest reads with `plane`'s matrix and range (red 255 shown 29–40
/// off), so an RGB-coded source's matrix and range are set explicitly.
fn pack_sws(
    (src_fmt, src_w, src_h): (Pixel, u32, u32),
    (dst_fmt, dst_w, dst_h): (Pixel, u32, u32),
    plane: PlaneColor,
    flags: Flags,
) -> Result<SwsContext, ffmpeg_next::Error> {
    let mut sws = SwsContext::get(src_fmt, src_w, src_h, dst_fmt, dst_w, dst_h, flags)?;
    let (mut inv_table, mut table) = (ptr::null_mut(), ptr::null_mut());
    let (mut src_range, mut dst_range) = (0, 0);
    let (mut brightness, mut contrast, mut saturation) = (0, 0, 0);
    // SAFETY: `sws` is a live context; the out-pointers are valid for the call
    // and the tables it returns are owned by the context they go back into.
    // `sws_getCoefficients` returns a static table.
    unsafe {
        let ctx = sws.as_mut_ptr();
        // Fails only for a null context.
        if ffs::sws_getColorspaceDetails(
            ctx,
            &mut inv_table,
            &mut src_range,
            &mut table,
            &mut dst_range,
            &mut brightness,
            &mut contrast,
            &mut saturation,
        ) < 0
        {
            return Err(ffmpeg_next::Error::Bug);
        }
        if is_rgb_coded(src_fmt) {
            let table = ffs::sws_getCoefficients(plane.sws_colorspace);
            let dst_range = i32::from(plane.full_range);
            ffs::sws_setColorspaceDetails(
                ctx, inv_table, src_range, table, dst_range, brightness, contrast, saturation,
            );
        } else if src_range != dst_range {
            ffs::sws_setColorspaceDetails(
                ctx, inv_table, src_range, table, src_range, brightness, contrast, saturation,
            );
        }
    }
    Ok(sws)
}

/// Convert a decoded `VideoFrame` of `(src_w, src_h)` to tightly-packed NV12
/// bytes at `(dst_w, dst_h)` carrying `plane`. If it is already NV12 AND no
/// resize is asked for (e.g. a codec that decodes to NV12 directly, at full
/// playback resolution) pack it as-is; otherwise swscale it through the
/// caller's reused `scratch` frame first. No D3D11 hw-transfer branch — a SW frame is already in system memory.
///
/// The returned `Vec` is a fresh per-frame allocation by design — it is handed to
/// JS and outlives the stream, so only the swscale destination is pooled.
fn frame_to_nv12(
    frame: &VideoFrame,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    plane: PlaneColor,
    scratch: &mut VideoFrame,
) -> Result<Vec<u8>, ffmpeg_next::Error> {
    let resize = (dst_w, dst_h) != (src_w, src_h);
    if frame.format() == Pixel::NV12 && !resize {
        Ok(extract_nv12_planes(frame))
    } else {
        // AREA is both the faster and the quality-correct kernel for reduction
        // (measured at 4K yuv420p: ½ 2.66 vs 2.98 ms, ¼ 1.41 vs 2.40 ms against
        // BILINEAR); same-size conversion keeps BILINEAR, which is what full
        // resolution has always used.
        let flags = if resize { Flags::AREA } else { Flags::BILINEAR };
        let mut sws = pack_sws(
            (frame.format(), src_w, src_h),
            (Pixel::NV12, dst_w, dst_h),
            plane,
            flags,
        )?;
        ensure_scratch(scratch, Pixel::NV12, dst_w, dst_h);
        sws.run(frame, scratch)?;
        Ok(extract_nv12_planes(scratch))
    }
}

/// Pack an NV12 `VideoFrame` into a contiguous `Y then UV` buffer, dropping any
/// row padding (stride > width).
fn extract_nv12_planes(frame: &VideoFrame) -> Vec<u8> {
    let w = frame.width() as usize;
    let h = frame.height() as usize;
    let mut data = Vec::with_capacity(w * h + w * h / 2);

    let y = frame.data(0);
    let y_stride = frame.stride(0);
    for row in 0..h {
        let start = row * y_stride;
        data.extend_from_slice(&y[start..start + w]);
    }

    let uv = frame.data(1);
    let uv_stride = frame.stride(1);
    for row in 0..h / 2 {
        let start = row * uv_stride;
        data.extend_from_slice(&uv[start..start + w]);
    }

    data
}

/// Convert a decoded `VideoFrame` to tightly-packed I420P10 (u16LE yuv420p10le)
/// bytes. One swscale pass straight from the decoder's native pix_fmt — NEVER
/// through an 8-bit intermediate, which would quantize the samples this lane
/// exists to preserve. 4:2:2 sources lose half their chroma rows to 4:2:0 here
/// by design — a known ceiling of this transport format (ADR 0033).
fn frame_to_i420p10(
    frame: &VideoFrame,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    plane: PlaneColor,
    scratch: &mut VideoFrame,
) -> Result<Vec<u8>, ffmpeg_next::Error> {
    let resize = (dst_w, dst_h) != (src_w, src_h);
    if frame.format() == Pixel::YUV420P10LE && !resize {
        Ok(extract_i420p10_planes(frame))
    } else {
        let flags = if resize { Flags::AREA } else { Flags::BILINEAR };
        let mut sws = pack_sws(
            (frame.format(), src_w, src_h),
            (Pixel::YUV420P10LE, dst_w, dst_h),
            plane,
            flags,
        )?;
        ensure_scratch(scratch, Pixel::YUV420P10LE, dst_w, dst_h);
        sws.run(frame, scratch)?;
        Ok(extract_i420p10_planes(scratch))
    }
}

/// Pack a yuv420p10le `VideoFrame` into a contiguous `Y then U then V` u16LE
/// buffer, dropping any row padding (linesize > packed stride). Chroma dims
/// round down (`>> 1`), matching the renderer's `copyToTenBit`.
fn extract_i420p10_planes(frame: &VideoFrame) -> Vec<u8> {
    let w = frame.width() as usize;
    let h = frame.height() as usize;
    let (cw, ch) = (w >> 1, h >> 1);
    let mut data = Vec::with_capacity((w * h + 2 * cw * ch) * 2);

    let y = frame.data(0);
    let y_stride = frame.stride(0);
    for row in 0..h {
        let start = row * y_stride;
        data.extend_from_slice(&y[start..start + w * 2]);
    }

    for plane in 1..=2usize {
        let p = frame.data(plane);
        let stride = frame.stride(plane);
        for row in 0..ch {
            let start = row * stride;
            data.extend_from_slice(&p[start..start + cw * 2]);
        }
    }

    data
}

/// Perf bench for the ship-stage pack/scale cost — NOT a correctness gate, so
/// every fn here is `#[ignore]`d and runs only on demand:
///
/// ```text
/// cargo test -p weftcut-media --manifest-path native/Cargo.toml \
///   scale_bench -- --ignored --nocapture
/// ```
///
/// It measures what backs the [`OutScale`] policy: the cost of swscaling a 4K
/// frame DOWN on the decode thread, versus shipping it full size over IPC
/// (~12.44 MB, ~12 ms at the measured ~1 GB/s ceiling).
///
/// Synthetic frames, deliberately: swscale's cost is per-pixel and
/// content-independent, so a real decode would only add noise and a fixture
/// dependency. What matters is (src pix_fmt × src size × dst size × flags).
/// Fixtures without an index, where a seek can land after its target or at
/// EOF, 25 fps with GOP 12 and two B-frames: H.264 in MPEG-TS and MPEG-2 in
/// MPEG-PS, made from `ffmpeg -f lavfi -i testsrc2=size=192x144:rate=25:duration=2`
/// with `-c:v libx264 -pix_fmt yuv420p -g 12 -bf 2 -x264-params scenecut=0
/// -f mpegts` and `-c:v mpeg2video -q:v 4 -g 12 -bf 2 -f mpeg`. Both start at
/// a whole microsecond, where a seek to the start lands inside the first GOP.
#[cfg(any(test, feature = "test-support"))]
pub const TS_25: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/tiny_h264_25.ts"
);
#[cfg(any(test, feature = "test-support"))]
pub const PS_25: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/tiny_mpeg2_25.mpg"
);
/// H.264 in MPEG-PS, as some CCTV exports carry it: `ffmpeg -f lavfi -i
/// testsrc2=size=192x144:rate=25:duration=2 -c:v libx264 -pix_fmt yuv420p
/// -g 12 -bf 2 -x264-params scenecut=0 -f mpeg`. About a fifth of its frames,
/// one key frame among them, decode with no PTS, no packet DTS and no
/// best-effort timestamp.
#[cfg(any(test, feature = "test-support"))]
pub const PS_H264_25: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/tiny_h264_25.mpg"
);

/// 30 fps H.264 in MPEG-TS whose 90 kHz start, 126007 ticks, sits 7/9 of the
/// way into a microsecond: `ffmpeg -f lavfi -i
/// testsrc2=size=64x48:rate=30:duration=1 -c:v libx264 -pix_fmt yuv420p -g 30
/// -bf 0 -output_ts_offset 0.0000778 -f mpegts`.
#[cfg(any(test, feature = "test-support"))]
pub const TS_30_LATE_START: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/tiny_h264_30_90k.ts"
);

/// Every frame of `path` as `(pts, dur)`, read from the open with no seek: the
/// stream as its first packet starts it.
#[cfg(any(test, feature = "test-support"))]
pub fn read_through(path: &str) -> Vec<(i64, i64)> {
    let mut s = SwVideoStream::open(path).expect("open");
    let mut frames = Vec::new();
    while let Some(f) = s.next_frame().expect("decode") {
        frames.push((f.pts_us, f.dur_us));
    }
    assert!(!frames.is_empty(), "{path} has no frame");
    frames
}

/// AV1 in MP4, ten frames: `testsrc2=size=192x144:rate=25:duration=0.4` with
/// `-c:v libaom-av1 -cpu-used 8 -crf 45 -pix_fmt yuv420p -g 5`.
#[cfg(any(test, feature = "test-support"))]
pub const TINY_AV1: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tiny_av1.mp4");
#[cfg(any(test, feature = "test-support"))]
pub const TINY_H264: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tiny_h264.mp4");
#[cfg(any(test, feature = "test-support"))]
pub const TINY_H264_640: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/tiny_h264_640.mp4"
);
#[cfg(any(test, feature = "test-support"))]
pub const TINY_HEVC10: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/tiny_hevc10.mp4"
);
#[cfg(any(test, feature = "test-support"))]
pub const TINY_HEVC_OPEN_GOP: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/tiny_hevc_open_gop.mp4"
);
#[cfg(any(test, feature = "test-support"))]
pub const TINY_MPEG2: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tiny_mpeg2.mpg");
#[cfg(any(test, feature = "test-support"))]
pub const TINY_PRORES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/tiny_prores.mov"
);

#[cfg(test)]
mod scale_bench {
    use super::{extract_nv12_planes, Flags, OutScale, Pixel, SwsContext, VideoFrame};
    use std::hint::black_box;
    use std::time::{Duration, Instant};

    const W: u32 = 3840;
    const H: u32 = 2160;
    const WARMUP: usize = 3;
    const ITERS: usize = 20;

    /// A frame of `fmt` at WxH filled with a deterministic ramp (a constant fill
    /// would let a memory subsystem cheat; the ramp keeps every byte distinct).
    fn synth(fmt: Pixel, w: u32, h: u32) -> VideoFrame {
        let mut f = VideoFrame::new(fmt, w, h);
        for p in 0..f.planes() {
            let plane = f.data_mut(p);
            for (i, b) in plane.iter_mut().enumerate() {
                *b = (i % 251) as u8;
            }
        }
        f
    }

    /// Median of `ITERS` timed runs after `WARMUP` untimed ones. Median, not mean:
    /// one OS scheduling hiccup should not move the number we make a decision on.
    fn median_ms(mut run: impl FnMut()) -> f64 {
        for _ in 0..WARMUP {
            run();
        }
        let mut samples: Vec<Duration> = Vec::with_capacity(ITERS);
        for _ in 0..ITERS {
            let t = Instant::now();
            run();
            samples.push(t.elapsed());
        }
        samples.sort();
        samples[ITERS / 2].as_secs_f64() * 1000.0
    }

    /// The production output-size policy, so the bench measures the dims the
    /// ship stage actually produces.
    fn scaled_dims(w: u32, h: u32, div: u32) -> (u32, u32) {
        OutScale::from_divisor(div).dims_for(w, h)
    }

    #[test]
    #[ignore]
    fn bench_pack_and_scale_cost() {
        println!(
            "\n=== ship-stage pack/scale bench — {W}x{H}, {} logical cores, median of {ITERS} ===",
            std::thread::available_parallelism().map_or(0, |n| n.get())
        );

        // Yardstick: one full-size NV12 memcpy on this machine. The IPC crossing
        // costs at least this much, and measured ~1 GB/s says it costs far more.
        let bytes = (W * H + W * H / 2) as usize;
        let src_buf = vec![7u8; bytes];
        let memcpy_ms = median_ms(|| {
            black_box(src_buf.clone());
        });
        println!(
            "\n  yardstick: {:.2} MB memcpy            {memcpy_ms:>7.2} ms   (IPC ships this, then Nv12Ingest uploads it again)",
            bytes as f64 / 1e6
        );

        for (label, fmt) in [
            ("yuv420p     (H.264/MPEG-2/VC-1/DNxHD)", Pixel::YUV420P),
            ("yuv422p10le (ProRes 422)             ", Pixel::YUV422P10LE),
            ("nv12        (Linux NVDEC/VAAPI copy-back)", Pixel::NV12),
        ] {
            println!("\n  src {label}");
            let src = synth(fmt, W, H);

            // The NV12 fast path `frame_to_nv12` takes when the decoder already
            // emits NV12 (its early return) — no swscale at all.
            if fmt == Pixel::NV12 {
                let ms = median_ms(|| {
                    black_box(extract_nv12_planes(&src));
                });
                println!("    div 1  pack only, no sws (TODAY)      {ms:>7.2} ms");
            }

            for div in [1u32, 2, 4] {
                let (dw, dh) = scaled_dims(W, H, div);
                let out_mb = (dw * dh + dw * dh / 2) as f64 / 1e6;

                // Fresh context + fresh output per frame (`Context::get` is
                // `sws_getContext`, not the cached variant) + scale + pack.
                // Production builds the context per frame like this, but pools
                // the destination (`ensure_scratch`).
                let ms_fresh = median_ms(|| {
                    let mut sws =
                        SwsContext::get(fmt, W, H, Pixel::NV12, dw, dh, Flags::BILINEAR).unwrap();
                    let mut out = VideoFrame::empty();
                    sws.run(&src, &mut out).unwrap();
                    black_box(extract_nv12_planes(&out));
                });

                // Attribution: cached context but a FRESH output frame, so the
                // fresh-vs-cached delta can be split between `sws_getContext`
                // and the per-frame output allocation.
                let mut sws_o =
                    SwsContext::get(fmt, W, H, Pixel::NV12, dw, dh, Flags::BILINEAR).unwrap();
                let ms_ctxonly = median_ms(|| {
                    let mut out = VideoFrame::empty();
                    sws_o.run(&src, &mut out).unwrap();
                    black_box(extract_nv12_planes(&out));
                });

                // Cached context + reused output frame.
                let mut sws_c =
                    SwsContext::get(fmt, W, H, Pixel::NV12, dw, dh, Flags::BILINEAR).unwrap();
                let mut out_c = VideoFrame::new(Pixel::NV12, dw, dh);
                let ms_cached = median_ms(|| {
                    sws_c.run(&src, &mut out_c).unwrap();
                    black_box(extract_nv12_planes(&out_c));
                });

                println!(
                    "    div {div}  -> {dw}x{dh} ({out_mb:.2} MB)   fresh-ctx {ms_fresh:>7.2} ms   +cached-ctx {ms_ctxonly:>7.2} ms   +reused-out {ms_cached:>7.2} ms"
                );

                // AREA is the quality-correct downscale kernel; is it affordable?
                if div > 1 {
                    let mut sws_a =
                        SwsContext::get(fmt, W, H, Pixel::NV12, dw, dh, Flags::AREA).unwrap();
                    let mut out_a = VideoFrame::new(Pixel::NV12, dw, dh);
                    let ms_area = median_ms(|| {
                        sws_a.run(&src, &mut out_a).unwrap();
                        black_box(extract_nv12_planes(&out_a));
                    });
                    println!("           (AREA kernel instead of BILINEAR)  cached-ctx {ms_area:>7.2} ms");
                }
            }
        }
        println!();
    }
}

#[cfg(test)]
mod tests {
    use super::{OutScale, OutputCadence, PlaneColor, SwOutFormat, SwVideoStream};

    #[test]
    fn output_cadence_clamps_ships_first_and_every_other_frame_then_resets() {
        assert_eq!(OutputCadence::from_divisor(0), OutputCadence::FULL);
        assert_eq!(
            OutputCadence::from_divisor(99).divisor(),
            4,
            "wire values above the supported bound must clamp"
        );

        let mut cadence = OutputCadence::from_divisor(2);
        assert_eq!(
            [
                cadence.should_ship(),
                cadence.should_ship(),
                cadence.should_ship(),
                cadence.should_ship(),
                cadence.should_ship(),
            ],
            [true, false, true, false, true]
        );
        cadence.reset();
        assert!(
            cadence.should_ship(),
            "the first decoded frame after seek must ship"
        );
        assert!(!cadence.should_ship());
    }

    #[test]
    fn out_scale_divisor_one_is_the_identity() {
        assert_eq!(OutScale::default(), OutScale::FULL);
        assert_eq!(OutScale::FULL.divisor(), 1);
        assert_eq!(OutScale::FULL.dims_for(3840, 2160), (3840, 2160));
        // An ODD source ships odd at full res: even-rounding here would change
        // the bytes full resolution has always produced.
        assert_eq!(OutScale::FULL.dims_for(1921, 1081), (1921, 1081));
        // A garbage divisor clamps into range rather than dividing by zero.
        assert_eq!(OutScale::from_divisor(0), OutScale::FULL);
        assert_eq!(OutScale::from_divisor(99).divisor(), 4);
    }

    #[test]
    fn out_scale_rounds_down_to_even_on_both_axes() {
        assert_eq!(OutScale::from_divisor(2).dims_for(3840, 2160), (1920, 1080));
        assert_eq!(OutScale::from_divisor(4).dims_for(3840, 2160), (960, 540));
        // 1922/2 = 961 and 1082/2 = 541 — both odd, both must round DOWN, or the
        // NV12 packer's `h / 2` chroma walk silently drops a row.
        assert_eq!(OutScale::from_divisor(2).dims_for(1922, 1082), (960, 540));
        for (w, h) in [
            OutScale::from_divisor(2).dims_for(1922, 1082),
            OutScale::from_divisor(4).dims_for(3841, 2161),
            OutScale::from_divisor(2).dims_for(1279, 719),
        ] {
            assert_eq!((w % 2, h % 2), (0, 0), "{w}x{h} is not even on both axes");
        }
    }

    #[test]
    fn out_scale_floors_the_long_edge_by_stepping_the_divisor_down() {
        // 720p at ¼ lands exactly ON the floor — allowed.
        assert_eq!(OutScale::from_divisor(4).dims_for(1280, 720), (320, 180));
        // 640x360 at ¼ would be 160x90; step down to the largest divisor whose
        // long edge still clears 320 (here ½).
        assert_eq!(OutScale::from_divisor(4).dims_for(640, 360), (320, 180));
        // 960x540 at ¼ is 240x134 (short); /3 gives 320x180, which clears.
        assert_eq!(OutScale::from_divisor(4).dims_for(960, 540), (320, 180));
        // A source at/under the floor can only ever ship full size.
        assert_eq!(OutScale::from_divisor(4).dims_for(320, 240), (320, 240));
        assert_eq!(OutScale::from_divisor(2).dims_for(320, 240), (320, 240));
    }

    #[test]
    fn out_scale_handles_non_16_9_sources() {
        // Vertical phone video: the floor reads the LONG edge, so ¼ is fine even
        // though the short edge lands well below it.
        assert_eq!(OutScale::from_divisor(4).dims_for(1080, 1920), (270, 480));
        // 4:3 SD at ½ — 486/2 = 243 rounds down to 242.
        assert_eq!(OutScale::from_divisor(2).dims_for(720, 486), (360, 242));
        // Ultra-wide 2.39:1 at ¼.
        assert_eq!(OutScale::from_divisor(4).dims_for(4096, 1716), (1024, 428));
    }

    #[test]
    fn full_resolution_nv12_keeps_the_no_swscale_fast_path() {
        // The safety property the whole knob rests on: at divisor 1 an
        // already-NV12 frame is packed as-is, swscale never runs, and the reused
        // scratch is never even allocated.
        use ffmpeg_next::format::Pixel;
        use ffmpeg_next::util::frame::video::Video as VideoFrame;
        const W: u32 = 64;
        const H: u32 = 48;
        let mut src = VideoFrame::new(Pixel::NV12, W, H);
        for p in 0..src.planes() {
            for (i, b) in src.data_mut(p).iter_mut().enumerate() {
                *b = (i % 251) as u8;
            }
        }
        let mut scratch = VideoFrame::empty();
        let packed =
            super::frame_to_nv12(&src, W, H, W, H, PlaneColor::BT709_LIMITED, &mut scratch)
                .unwrap();
        assert_eq!(packed, super::extract_nv12_planes(&src));
        assert_eq!(
            scratch.width(),
            0,
            "the swscale destination was allocated — the fast path did not fire"
        );
    }

    #[test]
    fn a_full_range_source_keeps_its_levels_through_the_pack() {
        // libavcodec hands full-range H.264 and MJPEG over as a "J" format.
        // The pack converts format and size only: black stays at 0 and white
        // at the top of the range, because the range is applied later from the
        // media's resolved colour. A range-converting pack gives 16 and 235.
        use ffmpeg_next::format::Pixel;
        use ffmpeg_next::util::frame::video::Video as VideoFrame;
        const W: u32 = 64;
        const H: u32 = 48;
        let mut src = VideoFrame::new(Pixel::YUVJ420P, W, H);
        let stride = src.stride(0);
        for (i, b) in src.data_mut(0).iter_mut().enumerate() {
            *b = if i % stride < (W / 2) as usize {
                0
            } else {
                255
            };
        }
        for p in 1..3 {
            src.data_mut(p).fill(128);
        }
        for (dw, dh) in [(W, H), (W / 2, H / 2)] {
            let last = dw as usize - 2;
            let mut scratch = VideoFrame::empty();
            let nv12 =
                super::frame_to_nv12(&src, W, H, dw, dh, PlaneColor::BT709_LIMITED, &mut scratch)
                    .unwrap();
            assert_eq!(nv12[1], 0, "black was lifted at {dw}x{dh}");
            assert_eq!(nv12[last], 255, "white was lowered at {dw}x{dh}");
            let mut scratch = VideoFrame::empty();
            let p10 = super::frame_to_i420p10(
                &src,
                W,
                H,
                dw,
                dh,
                PlaneColor::BT709_LIMITED,
                &mut scratch,
            )
            .unwrap();
            let y = |x: usize| u16::from_le_bytes([p10[2 * x], p10[2 * x + 1]]);
            assert_eq!(y(1), 0, "10-bit black was lifted at {dw}x{dh}");
            // 8-bit 255 widened to 10 bits is 1020 or 1023 by the scaler's
            // rounding; a limited-range white is 940.
            assert!(
                y(last) >= 1020,
                "10-bit white was lowered at {dw}x{dh}: {}",
                y(last)
            );
        }
    }

    /// A `w`×`h` RGB-coded frame of one colour, packed (`rgb24`) or planar
    /// (`gbrp`, whose planes are G, B, R).
    fn solid_rgb(
        fmt: ffmpeg_next::format::Pixel,
        w: u32,
        h: u32,
        rgb: [u8; 3],
    ) -> super::VideoFrame {
        use ffmpeg_next::format::Pixel;
        let mut f = super::VideoFrame::new(fmt, w, h);
        match fmt {
            Pixel::RGB24 => {
                let stride = f.stride(0);
                for (i, b) in f.data_mut(0).iter_mut().enumerate() {
                    let x = i % stride;
                    if x < (w * 3) as usize {
                        *b = rgb[x % 3];
                    }
                }
            }
            Pixel::GBRP => {
                for (plane, value) in [(0, rgb[1]), (1, rgb[2]), (2, rgb[0])] {
                    f.data_mut(plane).fill(value);
                }
            }
            other => panic!("no solid fill for {other:?}"),
        }
        f
    }

    #[test]
    fn an_rgb_coded_frame_packs_into_the_plane_colour_it_is_given() {
        // An RGB-coded frame has no matrix of its own: its planes must carry
        // exactly the matrix and range the renderer reads them back with,
        // whichever that is. The expected codes follow from each matrix's Kr/Kb.
        use ffmpeg_next::format::Pixel;
        use ffmpeg_next::util::frame::video::Video as VideoFrame;
        const W: u32 = 64;
        const H: u32 = 48;
        let ycbcr = |kr: f64, kb: f64, rgb: [u8; 3]| {
            let [r, g, b] = rgb.map(|v| f64::from(v) / 255.0);
            let y = kr * r + (1.0 - kr - kb) * g + kb * b;
            (
                y,
                (b - y) / (2.0 * (1.0 - kb)),
                (r - y) / (2.0 * (1.0 - kr)),
            )
        };
        for fmt in [Pixel::RGB24, Pixel::GBRP] {
            for rgb in [[255, 0, 0], [0, 255, 0], [0, 0, 255], [200, 150, 120]] {
                let src = solid_rgb(fmt, W, H, rgb);
                for matrix in ["bt709", "smpte170m", "bt2020-ncl"] {
                    let coef = weftcut_color::Matrix::parse(matrix).unwrap().coef();
                    let (y, cb, cr) = ycbcr(coef.kr, coef.kb, rgb);
                    for full in [false, true] {
                        // 8-bit code values; the 10-bit ones are four times these.
                        let (y_off, y_scale, c_scale) = if full {
                            (0.0, 255.0, 255.0)
                        } else {
                            (16.0, 219.0, 224.0)
                        };
                        let want = [
                            y_off + y_scale * y,
                            128.0 + c_scale * cb,
                            128.0 + c_scale * cr,
                        ];
                        let plane = PlaneColor::parse(matrix, full).unwrap();
                        for (dw, dh) in [(W, H), (W / 2, H / 2)] {
                            let label = format!("{fmt:?} {rgb:?} {matrix} full={full} {dw}x{dh}");
                            let mut scratch = VideoFrame::empty();
                            let nv12 =
                                super::frame_to_nv12(&src, W, H, dw, dh, plane, &mut scratch)
                                    .unwrap();
                            let luma = (dw * dh) as usize;
                            let got =
                                [nv12[luma / 2 + dw as usize / 2], nv12[luma], nv12[luma + 1]];
                            for (g, w) in got.iter().zip(want) {
                                assert!(
                                    (f64::from(*g) - w).abs() <= 2.0,
                                    "{label}: NV12 {got:?}, want {want:?}"
                                );
                            }
                            let mut scratch = VideoFrame::empty();
                            let p10 =
                                super::frame_to_i420p10(&src, W, H, dw, dh, plane, &mut scratch)
                                    .unwrap();
                            let at = |i: usize| {
                                f64::from(u16::from_le_bytes([p10[2 * i], p10[2 * i + 1]]))
                            };
                            let chroma = luma / 4;
                            let got = [at(luma / 2 + dw as usize / 2), at(luma), at(luma + chroma)];
                            for (g, w) in got.iter().zip(want) {
                                assert!(
                                    (g - 4.0 * w).abs() <= 8.0,
                                    "{label}: I420P10 {got:?}, want 4x{want:?}"
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn planes_never_carry_a_matrix_they_cannot_be_read_back_with() {
        assert!(PlaneColor::parse("rgb", true).is_err());
        assert!(PlaneColor::parse("bt2020-cl", false).is_err());
        assert!(PlaneColor::parse("", false).is_err());
        for matrix in ["bt709", "smpte170m", "bt470bg", "bt2020-ncl"] {
            assert!(PlaneColor::parse(matrix, false).is_ok(), "{matrix}");
        }
    }

    #[test]
    fn scaled_pack_ships_the_target_dims_worth_of_bytes() {
        // A downscale must be honest end-to-end: the packed length follows the
        // TARGET dims, not the source's (a mismatch is what `nv12FrameFromBytes`
        // rejects in the renderer).
        use ffmpeg_next::format::Pixel;
        use ffmpeg_next::util::frame::video::Video as VideoFrame;
        const W: u32 = 1280;
        const H: u32 = 720;
        let mut src = VideoFrame::new(Pixel::YUV420P, W, H);
        for p in 0..src.planes() {
            for (i, b) in src.data_mut(p).iter_mut().enumerate() {
                *b = (i % 251) as u8;
            }
        }
        let (dw, dh) = OutScale::from_divisor(2).dims_for(W, H);
        assert_eq!((dw, dh), (640, 360));
        let mut scratch = VideoFrame::empty();
        let scaled =
            super::frame_to_nv12(&src, W, H, dw, dh, PlaneColor::BT709_LIMITED, &mut scratch)
                .unwrap();
        assert_eq!(scaled.len(), (dw * dh + dw * dh / 2) as usize);
        // …and a quarter of the full-size pack's bytes, which is the whole point.
        let full = super::frame_to_nv12(
            &src,
            W,
            H,
            W,
            H,
            PlaneColor::BT709_LIMITED,
            &mut VideoFrame::empty(),
        )
        .unwrap();
        assert_eq!(full.len(), scaled.len() * 4);
    }

    #[test]
    fn scaled_i420p10_pack_ships_the_target_dims_worth_of_bytes() {
        // The playback-resolution downscale must apply to p10 frames too
        // (issue #10) — I420P10 doubles IPC bandwidth vs NV12 (~24.9 MB
        // per 4K frame), so the divisor is what keeps 4K bounded. A downscaled
        // p10 frame must still satisfy the renderer adapter's layout contract
        // (`tenBitFrameFromBytes` computes w*h*2 + 2*(w>>1)*(h>>1)*2 and THROWS
        // on any mismatch): the packed length follows the TARGET dims exactly.
        use ffmpeg_next::format::Pixel;
        use ffmpeg_next::util::frame::video::Video as VideoFrame;
        const W: u32 = 1280;
        const H: u32 = 720;
        // 4:2:2 10-bit source — ProRes 422's decode format — so the pass also
        // covers the 422→420 chroma fold alongside the resize.
        let mut src = VideoFrame::new(Pixel::YUV422P10LE, W, H);
        for p in 0..src.planes() {
            for (i, b) in src.data_mut(p).iter_mut().enumerate() {
                *b = (i % 251) as u8;
            }
        }
        let mut scratch = VideoFrame::empty();
        for div in [2u32, 4] {
            let (dw, dh) = OutScale::from_divisor(div).dims_for(W, H);
            assert_eq!((dw % 2, dh % 2), (0, 0), "downscale must stay even");
            let scaled = super::frame_to_i420p10(
                &src,
                W,
                H,
                dw,
                dh,
                PlaneColor::BT709_LIMITED,
                &mut scratch,
            )
            .unwrap();
            let expected = (dw * dh * 2 + 2 * ((dw >> 1) * (dh >> 1) * 2)) as usize; // = w*h*3, adapter layout
            assert_eq!(scaled.len(), expected, "div {div} packed length");
        }
        // Full resolution stays the pre-scaling shape.
        let full = super::frame_to_i420p10(
            &src,
            W,
            H,
            W,
            H,
            PlaneColor::BT709_LIMITED,
            &mut VideoFrame::empty(),
        )
        .unwrap();
        assert_eq!(full.len(), (W * H * 3) as usize);
    }

    /// Synthetic (ffmpeg `testsrc`, libx264, 4 frames): the one fixture whose
    /// long edge clears the scaling floor at divisor 2, so a downscale shows.
    const WIDE: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/tiny_h264_640.mp4"
    );

    #[test]
    fn open_defaults_to_full_output_size() {
        // Every non-preview caller (`open`, `open_with_format`, the hw probe)
        // takes this default; export depends on it.
        assert_ne!(
            OutScale::from_divisor(2).dims_for(640, 360),
            (640, 360),
            "the fixture is too small to show a downscale"
        );
        let s = SwVideoStream::open(WIDE).expect("open");
        assert_eq!((s.width, s.height), (640, 360));
        assert_eq!(
            (s.out_width, s.out_height),
            (s.width, s.height),
            "open scaled its output"
        );
        let s = SwVideoStream::open_with_format(WIDE, SwOutFormat::Nv12, PlaneColor::BT709_LIMITED)
            .expect("open_with_format");
        assert_eq!(
            (s.out_width, s.out_height),
            (s.width, s.height),
            "open_with_format scaled its output"
        );
    }

    #[test]
    fn decodes_first_prores_frame_to_i420p10() {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        let mut s =
            SwVideoStream::open_with_format(p, SwOutFormat::I420p10, PlaneColor::BT709_LIMITED)
                .expect("open");
        let f = s.next_frame().expect("decode").expect("some frame");
        assert_eq!(f.format, SwOutFormat::I420p10);
        // I420P10: u16LE Y (w*h) + U + V at (w/2)*(h/2) → 3 bytes/px, even dims.
        assert_eq!(f.data.len(), 320 * 240 * 3);
    }

    #[test]
    fn decodes_first_prores_frame_to_nv12() {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        let mut s = SwVideoStream::open(p).expect("open");
        let f = s.next_frame().expect("decode").expect("some frame");
        assert_eq!(f.width, 320);
        assert_eq!(f.height, 240);
        // NV12: Y (w*h) + interleaved UV (w*h/2)
        assert_eq!(f.data.len(), (320 * 240) + (320 * 240 / 2));
    }

    #[test]
    fn probe_identity_reports_prores_codec_and_pix_fmt_then_decodes() {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        let mut s = SwVideoStream::open(p).expect("open");
        let (codec, pix_fmt, width, height) = s.probe_identity();
        // The names ffprobe reports for this fixture.
        assert_eq!(codec, "prores");
        assert_eq!(pix_fmt, "yuv422p10le");
        assert_eq!(width, 320);
        assert_eq!(height, 240);
        // The probe reads identity without disturbing the packet pump: a
        // subsequent next_frame() still decodes normally.
        let f = s.next_frame().expect("decode").expect("some frame");
        assert_eq!(f.width, 320);
        assert_eq!(f.height, 240);
    }

    #[test]
    fn reused_scratch_packs_the_same_bytes_as_a_fresh_output_frame() {
        // The hazard of pooling the swscale destination is a previous frame's
        // content bleeding into the next one's packed bytes. Convert two
        // deliberately different sources through ONE scratch and compare against
        // the pre-pooling shape (a fresh `VideoFrame::empty()` per call).
        use ffmpeg_next::format::Pixel;
        use ffmpeg_next::util::frame::video::Video as VideoFrame;
        const W: u32 = 64;
        const H: u32 = 48;
        let synth = |seed: u8| {
            let mut f = VideoFrame::new(Pixel::YUV420P, W, H);
            for p in 0..f.planes() {
                for (i, b) in f.data_mut(p).iter_mut().enumerate() {
                    *b = (i as u8).wrapping_mul(3).wrapping_add(seed);
                }
            }
            f
        };
        let (a, b) = (synth(0), synth(199));

        let mut scratch = VideoFrame::empty();
        let reused_a =
            super::frame_to_nv12(&a, W, H, W, H, PlaneColor::BT709_LIMITED, &mut scratch).unwrap();
        let reused_b =
            super::frame_to_nv12(&b, W, H, W, H, PlaneColor::BT709_LIMITED, &mut scratch).unwrap();
        let fresh_a = super::frame_to_nv12(
            &a,
            W,
            H,
            W,
            H,
            PlaneColor::BT709_LIMITED,
            &mut VideoFrame::empty(),
        )
        .unwrap();
        let fresh_b = super::frame_to_nv12(
            &b,
            W,
            H,
            W,
            H,
            PlaneColor::BT709_LIMITED,
            &mut VideoFrame::empty(),
        )
        .unwrap();

        assert_ne!(
            fresh_a, fresh_b,
            "sources must differ for this to prove anything"
        );
        assert_eq!(reused_a, fresh_a);
        assert_eq!(
            reused_b, fresh_b,
            "second frame through a reused scratch drifted"
        );

        // Same for the 10-bit lane, and through the SAME scratch the 8-bit lane
        // just used — the format change must force a reallocation.
        let ten_a =
            super::frame_to_i420p10(&a, W, H, W, H, PlaneColor::BT709_LIMITED, &mut scratch)
                .unwrap();
        let ten_b =
            super::frame_to_i420p10(&b, W, H, W, H, PlaneColor::BT709_LIMITED, &mut scratch)
                .unwrap();
        assert_eq!(
            ten_a,
            super::frame_to_i420p10(
                &a,
                W,
                H,
                W,
                H,
                PlaneColor::BT709_LIMITED,
                &mut VideoFrame::empty()
            )
            .unwrap()
        );
        assert_eq!(
            ten_b,
            super::frame_to_i420p10(
                &b,
                W,
                H,
                W,
                H,
                PlaneColor::BT709_LIMITED,
                &mut VideoFrame::empty()
            )
            .unwrap()
        );
    }

    #[test]
    fn decode_thread_count_is_positive_and_capped() {
        // The policy is process-wide and other tests open decoders meanwhile:
        // read both clamped values, restore the default, then assert.
        let before = super::configured_decode_threads();
        super::configure_decode_threads(0);
        let low = super::configured_decode_threads();
        super::configure_decode_threads(99);
        let high = super::configured_decode_threads();
        super::configure_decode_threads(before);
        assert_eq!(low, 1, "0 threads clamps up to 1");
        assert_eq!(high, 16, "99 threads clamps down to 16");
    }

    #[test]
    fn threaded_decode_still_yields_correct_first_frame() {
        // Threading must not change decode output: the same first frame with
        // several threads as with one. The session policy is per thread, so it
        // reaches only this test's opens.
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        super::set_session_threads(4);
        let mut threaded = SwVideoStream::open(p).expect("open");
        assert!(
            threaded.thread_count > 1,
            "4 threads requested, the decoder runs {}",
            threaded.thread_count
        );
        let f = threaded.next_frame().expect("decode").expect("some frame");
        super::set_session_threads(1);
        let mut single = SwVideoStream::open(p).expect("open");
        assert_eq!(single.thread_count, 1);
        let want = single.next_frame().expect("decode").expect("some frame");
        assert_eq!(
            (f.width, f.height, f.pts_us),
            (want.width, want.height, want.pts_us)
        );
        assert!(
            f.data == want.data,
            "threaded decode changed the frame bytes"
        );
    }

    #[test]
    fn thread_type_is_slice_for_intra_frame_slice_for_long_gop() {
        use ffmpeg_next::codec::Id;
        assert_eq!(super::thread_type_for(Id::PRORES), super::FF_THREAD_SLICE);
        assert_eq!(super::thread_type_for(Id::DNXHD), super::FF_THREAD_SLICE);
        for id in [Id::MPEG2VIDEO, Id::VC1, Id::WMV3] {
            assert_eq!(
                super::thread_type_for(id),
                super::FF_THREAD_FRAME | super::FF_THREAD_SLICE
            );
        }
    }

    #[test]
    fn is_hw_pix_format_flags_gpu_surfaces_only() {
        use super::is_hw_pix_format;
        use ffmpeg_next::format::Pixel;
        assert!(is_hw_pix_format(Pixel::CUDA));
        assert!(is_hw_pix_format(Pixel::VAAPI));
        assert!(is_hw_pix_format(Pixel::D3D11));
        assert!(is_hw_pix_format(Pixel::VIDEOTOOLBOX));
        // CPU formats must NOT be treated as hw surfaces (they skip the transfer).
        for f in [
            Pixel::NV12,
            Pixel::YUV420P,
            Pixel::YUV422P10LE,
            Pixel::YUV420P10LE,
        ] {
            assert!(!is_hw_pix_format(f), "{f:?} wrongly flagged hw");
        }
    }

    #[test]
    fn hardware_session_rejects_software_frames() {
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tiny_h264.mp4");
        let mut stream = SwVideoStream::open(p).expect("software fixture opens");
        assert!(stream.next_frame().expect("initial frame").is_some());
        // Simulate a driver delivering a CPU frame after hardware selection.
        // Real decoding exercises the production receive/pack path, no GPU needed.
        stream.expected_hw_format = Some(ffmpeg_next::format::Pixel::VIDEOTOOLBOX);
        match stream.next_frame() {
            Err(reason) => assert!(reason.contains("hardware surface lost"), "{reason}"),
            Ok(_) => panic!("software frame was silently accepted on a hardware session"),
        }
    }

    #[test]
    fn probe_rejects_software_accel() {
        // The hw probe is meaningless for the software lane — it must error
        // rather than "succeed" (there is no hw surface to confirm).
        use super::{probe_hw_first_frame, DecodeAccel};
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        assert!(probe_hw_first_frame(p, DecodeAccel::Software).is_err());
    }

    #[test]
    fn probe_rejects_absent_vaapi_device() {
        // A non-existent DRM render node must surface as a graceful Err (device
        // create fails), never a panic/abort — this is the resolver's silent
        // software-fallback path. (Real-hardware NVDEC/VAAPI correctness is
        // verified at the conformance seam, not here — crate tests stay
        // hardware-independent.)
        use super::{probe_hw_first_frame, DecodeAccel};
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        let r = probe_hw_first_frame(
            p,
            DecodeAccel::Vaapi {
                device: "/dev/dri/renderD999".into(),
            },
        );
        assert!(r.is_err(), "absent vaapi node should Err, got {r:?}");
    }

    // Software-only, so every OS holds what a hosted M2 Pro does live: the
    // hardware session fails its first frame on a file that is fine.
    #[test]
    fn videotoolbox_first_frame_failure_on_a_good_file_is_unavailable() {
        use super::{first_hw_frame_failure, DecodeAccel};
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        assert_eq!(
            first_hw_frame_failure(
                p,
                &DecodeAccel::VideoToolbox,
                "Unknown error occurred".into()
            ),
            "decoder failed the first hardware frame (Unknown error occurred) \
             but decoded it in software (hardware decode unavailable)"
        );
    }

    // Which branch runs follows the build: libdav1d decodes AV1 in software,
    // libavcodec's own decoder only through a device.
    #[test]
    fn a_software_open_of_av1_decodes_or_refuses() {
        match SwVideoStream::open(super::TINY_AV1) {
            Ok(mut stream) => assert!(
                stream.next_frame().unwrap().is_some(),
                "the stream opened and has no frame"
            ),
            Err(reason) => assert_eq!(reason, "no software decoder for av1"),
        }
    }

    #[test]
    fn first_frame_failure_keeps_the_error_when_software_cannot_decode_either() {
        use super::{first_hw_frame_failure, DecodeAccel};
        let missing = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/absent.mov");
        assert_eq!(
            first_hw_frame_failure(missing, &DecodeAccel::VideoToolbox, "hw error".into()),
            "hw error"
        );
    }

    // A driver failing the first frame on a GPU host stays a failure on the
    // lanes whose gates read it as one.
    #[test]
    fn first_frame_failure_stays_an_error_on_other_lanes() {
        use super::{first_hw_frame_failure, DecodeAccel};
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        assert_eq!(
            first_hw_frame_failure(p, &DecodeAccel::Nvdec, "hw error".into()),
            "hw error"
        );
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn probe_rejects_videotoolbox_off_macos() {
        // Off macOS the VideoToolbox hw device type isn't compiled into ffmpeg,
        // so device create must surface as a graceful Err (the resolver's silent
        // software-fallback path), never a panic/abort.
        use super::{probe_hw_first_frame, DecodeAccel};
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        let r = probe_hw_first_frame(p, DecodeAccel::VideoToolbox);
        assert!(r.is_err(), "videotoolbox off macOS should Err, got {r:?}");
    }

    // Unlike NVDEC/VAAPI, VideoToolbox is an OS framework present on every
    // supported Mac (Apple Silicon only), so these real-hardware assertions are
    // deterministic on any macOS host — no conformance-seam deferral needed.
    // Fixture: tiny_h264.mp4 — 192x144 8-bit H.264, 12 frames, generated with
    // the pinned sidecar:
    //   ffmpeg -f lavfi -i testsrc2=size=192x144:rate=12:duration=1 \
    //     -c:v h264_videotoolbox -pix_fmt nv12 -b:v 150k tiny_h264.mp4
    #[cfg(target_os = "macos")]
    #[test]
    fn videotoolbox_probe_confirms_hw_decode_for_h264() {
        use super::{probe_hw_first_frame, DecodeAccel};
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tiny_h264.mp4");
        probe_hw_first_frame(p, DecodeAccel::VideoToolbox)
            .expect("VideoToolbox H.264 probe must confirm a hw surface");
    }

    // The ProRes probe verdict is HOST-CLASS dependent (issue #10) —
    // ffmpeg's videotoolbox hwaccel creates the VT session with
    // `kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder`
    // for every codec but HEVC (release/8.x), and the ProRes HARDWARE decoder
    // only exists on Apple Silicon with ProRes engines (M1 Pro/Max, M2+). On a
    // base M1 `VTIsHardwareDecodeSupported(prores) == false`, so session
    // create returns kVTCouldNotFindVideoDecoderErr and the decoder falls back
    // to its software format — which the probe must report as a CLEAN decline
    // (the resolver's silent software fallback), never a panic/abort. On a
    // ProRes-engine Mac the same probe can confirm the hw surface. A hosted
    // M2 Pro creates the session and fails the first frame (VT -19092), which
    // `first_hw_frame_failure` reports as unavailable. Either decline ends in
    // the suffix main's classifier accepts as an environmental skip.
    #[cfg(target_os = "macos")]
    #[test]
    fn videotoolbox_prores_probe_confirms_hw_or_declines_cleanly() {
        use super::{probe_hw_first_frame, DecodeAccel};
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        match probe_hw_first_frame(p, DecodeAccel::VideoToolbox) {
            Ok(()) => println!("ProRes VT probe: hw surface confirmed (ProRes-engine host)"),
            Err(reason) => {
                println!("ProRes VT probe declined cleanly: {reason}");
                assert!(
                    reason.ends_with("(hardware decode unavailable)"),
                    "a good file must read as an unavailable lane, got: {reason}"
                );
            }
        }
    }

    // 10-bit HEVC (Main10) IS hardware-decoded by VideoToolbox on
    // every supported Mac (the HEVC engine is in every Apple Silicon media
    // block, and ffmpeg's HEVC hwaccel uses Enable, not Require) — so this is
    // the DETERMINISTIC 10-bit hw-surface proof on any macOS host, ProRes
    // engine or not. Fixture: tiny_hevc10.mp4 — 192x144 HEVC Main 10
    // yuv420p10le, 12 frames, generated with:
    //   ffmpeg -f lavfi -i testsrc2=size=192x144:rate=12:duration=1 \
    //     -an -c:v libx265 -profile:v main10 -pix_fmt yuv420p10le -crf 28 \
    //     -tag:v hvc1 tiny_hevc10.mp4
    #[cfg(target_os = "macos")]
    #[test]
    fn videotoolbox_probe_confirms_hw_decode_for_hevc_main10() {
        use super::{probe_hw_first_frame, DecodeAccel};
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_hevc10.mp4"
        );
        probe_hw_first_frame(p, DecodeAccel::VideoToolbox)
            .expect("VideoToolbox HEVC Main10 probe must confirm a hw surface");
    }

    // A 10-bit source decoded ON the VideoToolbox lane ships the
    // I420P10 transport shape — `av_hwframe_transfer_data` lands a 10-bit CPU
    // frame (P010 for Main10 surfaces) and ONE swscale pass packs it (never
    // through an 8-bit intermediate), byte-matching the renderer's
    // `tenBitFrameFromBytes` layout: u16LE Y (w*h) then U, V at
    // (w>>1)×(h>>1) → 3 bytes/px. HEVC Main10 so the hw path truly engages on
    // this host (see the probe test above).
    #[cfg(target_os = "macos")]
    #[test]
    fn videotoolbox_copyback_ships_i420p10_transport_shape() {
        use super::DecodeAccel;
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_hevc10.mp4"
        );
        let mut s = SwVideoStream::open_with_accel(
            p,
            SwOutFormat::I420p10,
            DecodeAccel::VideoToolbox,
            OutScale::FULL,
            PlaneColor::BT709_LIMITED,
        )
        .expect("open HEVC Main10 on videotoolbox");
        let mut frames = 0u32;
        let mut luma_varies = false;
        while let Some(f) = s.next_frame().expect("decode") {
            assert_eq!(f.format, SwOutFormat::I420p10);
            assert_eq!(f.width, 192);
            assert_eq!(f.height, 144);
            assert_eq!(f.data.len(), 192 * 144 * 3);
            // u16LE samples are 10-bit (0..=1023): the high byte of every pair
            // must stay under 4, or the pack is not the 10-bit layout at all.
            let y = &f.data[..192 * 144 * 2];
            assert!(
                y.as_chunks::<2>().0.iter().all(|px| px[1] < 4),
                "a luma sample exceeds 10 bits — not I420P10 packing"
            );
            if y.as_chunks::<2>().0.iter().any(|px| *px != [y[0], y[1]]) {
                luma_varies = true;
            }
            frames += 1;
        }
        assert_eq!(frames, 12, "fixture carries 12 frames (12 fps x 1 s)");
        assert!(
            luma_varies,
            "decoded luma is uniform — black/garbage frames"
        );
    }

    // Exercise the production probe-before-open contract: an unavailable VT
    // lane selects a fresh software decoder, rather than assuming libavcodec
    // can recover inside a failed hardware session. Both paths must deliver
    // the entire ProRes fixture in the same 10-bit transport shape.
    #[cfg(target_os = "macos")]
    #[test]
    fn videotoolbox_prores_session_ships_i420p10_transport_shape() {
        use super::{probe_hw_first_frame, DecodeAccel};
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        let accel = match probe_hw_first_frame(p, DecodeAccel::VideoToolbox) {
            Ok(()) => DecodeAccel::VideoToolbox,
            Err(reason) => {
                println!("ProRes VT unavailable; verifying software fallback: {reason}");
                DecodeAccel::Software
            }
        };
        let mut s = SwVideoStream::open_with_accel(
            p,
            SwOutFormat::I420p10,
            accel,
            OutScale::FULL,
            PlaneColor::BT709_LIMITED,
        )
        .expect("open ProRes on the probed lane");
        let mut frames = 0u32;
        while let Some(f) = s.next_frame().expect("decode") {
            assert_eq!(f.format, SwOutFormat::I420p10);
            assert_eq!((f.width, f.height), (320, 240));
            assert_eq!(f.data.len(), 320 * 240 * 3);
            assert!(f.data.as_chunks::<2>().0.iter().all(|px| px[1] < 4));
            frames += 1;
        }
        assert_eq!(frames, 8, "fixture carries 8 frames (8 fps x 1 s)");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn videotoolbox_copyback_ships_nv12_transport_shape() {
        // The copy-back lane must ship the exact NV12 byte shape the software
        // lane does — same transport, no new IPC (ADR 0029).
        use super::DecodeAccel;
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tiny_h264.mp4");
        let mut s = SwVideoStream::open_with_accel(
            p,
            SwOutFormat::Nv12,
            DecodeAccel::VideoToolbox,
            OutScale::FULL,
            PlaneColor::BT709_LIMITED,
        )
        .expect("open on videotoolbox");
        let mut frames = 0u32;
        let mut luma_varies = false;
        while let Some(f) = s.next_frame().expect("decode") {
            assert_eq!(f.width, 192);
            assert_eq!(f.height, 144);
            assert_eq!(f.data.len(), (192 * 144) + (192 * 144 / 2));
            let y = &f.data[..192 * 144];
            if y.iter().any(|&b| b != y[0]) {
                luma_varies = true;
            }
            frames += 1;
        }
        assert_eq!(frames, 12, "fixture carries 12 frames (12 fps x 1 s)");
        assert!(
            luma_varies,
            "decoded luma is uniform — black/garbage frames"
        );
    }

    const MPEG2: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tiny_mpeg2.mpg");

    fn shared_fixture(name: &str) -> String {
        format!("{}/../../fixtures/media/{name}", env!("CARGO_MANIFEST_DIR"))
    }

    /// How far a packet's presentation time can be after its decode time.
    fn reorder_window_us(path: &str) -> i64 {
        let mut input = ffmpeg_next::format::input(path).unwrap();
        let stream = input
            .streams()
            .best(ffmpeg_next::media::Type::Video)
            .unwrap();
        let index = stream.index();
        let base = stream.time_base();
        let base = (base.numerator(), base.denominator());
        let mut window = 0;
        for (stream, packet) in input.packets() {
            if stream.index() == index {
                if let (Some(pts), Some(dts)) = (packet.pts(), packet.dts()) {
                    window = window.max(crate::media_time::ticks_to_us(pts - dts, base));
                }
            }
        }
        window
    }

    /// Every frame and mid-frame time as a target, every earlier frame as the
    /// frontier, twice over so the second pass meets the index the first left.
    /// Hands each vetoed pair to `vetoed` with the real seek's landing.
    fn each_veto(path: &str, mut vetoed: impl FnMut(i64, i64, i64)) {
        let frames = super::read_through(path);
        let mut stream = SwVideoStream::open(path).unwrap();
        for _ in 0..2 {
            for (i, &(pts, dur)) in frames.iter().enumerate() {
                for target in [pts, pts + dur / 2] {
                    let frontiers: Vec<i64> = frames[..=i]
                        .iter()
                        .map(|frame| frame.0)
                        .filter(|&frontier| stream.no_key_ahead(frontier, target))
                        .collect();
                    let Some(landing) = stream.seek_at_or_before(target, || false).unwrap() else {
                        continue;
                    };
                    for frontier in frontiers {
                        vetoed(frontier, target, landing.pts_us);
                    }
                }
            }
        }
    }

    #[test]
    fn a_vetoed_seek_would_land_no_further_ahead_than_the_reorder_window() {
        for path in [
            shared_fixture("tiny.mp4"),
            shared_fixture("tiny.mkv"),
            super::TINY_HEVC_OPEN_GOP.to_string(),
            super::TINY_H264.to_string(),
            super::TINY_HEVC10.to_string(),
            super::TINY_PRORES.to_string(),
        ] {
            let window = reorder_window_us(&path);
            let mut vetoes = 0;
            each_veto(&path, |frontier, target, landing| {
                vetoes += 1;
                assert!(
                    landing - frontier <= window,
                    "{path}: frontier {frontier}, target {target}, the seek lands at {landing}"
                );
            });
            assert!(vetoes > 0, "{path}: its index vetoes some seek");
        }
    }

    #[test]
    fn a_jump_inside_one_gop_is_vetoed_and_one_over_a_keyframe_is_not() {
        // Keyframes every 0.5 s.
        let mut stream = SwVideoStream::open(&shared_fixture("tiny.mp4")).unwrap();
        assert!(stream.no_key_ahead(100_000, 400_000));
        assert!(!stream.no_key_ahead(100_000, 800_000));
        assert!(!stream.no_key_ahead(400_000, 100_000));
    }

    #[test]
    fn a_demuxer_without_a_keyframe_index_never_vetoes() {
        for path in [
            super::TS_25.to_string(),
            super::PS_25.to_string(),
            MPEG2.to_string(),
            super::PS_H264_25.to_string(),
            super::TS_30_LATE_START.to_string(),
        ] {
            each_veto(&path, |frontier, target, _| {
                panic!("{path}: vetoed frontier {frontier}, target {target}");
            });
        }
    }

    #[test]
    fn a_seek_to_the_start_lands_on_the_first_frame() {
        for path in [super::TS_25, super::PS_25, MPEG2] {
            let first = super::read_through(path)[0];
            let mut s = SwVideoStream::open(path).unwrap();
            let landing = s.seek_at_or_before(0, || false).unwrap().expect("a frame");
            assert_eq!((landing.pts_us, landing.dur_us), first, "{path}");
        }
    }

    #[test]
    fn a_target_before_the_start_lands_on_the_first_frame() {
        // The seek goes before the start of every container, indexed or not.
        let prores = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tiny_prores.mov"
        );
        let h264 = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tiny_h264.mp4");
        for path in [super::TS_25, prores, h264] {
            let first = super::read_through(path)[0];
            let mut s = SwVideoStream::open(path).unwrap();
            let landing = s
                .seek_at_or_before(-40_000, || false)
                .unwrap()
                .expect("a frame");
            assert_eq!(landing.pts_us, first.0, "{path}");
        }
    }

    #[test]
    fn every_frame_without_a_timestamp_follows_the_frame_before_it() {
        // Read straight through, each frame starts where the previous one
        // ends, whether or not the container stamped it.
        let frames = super::read_through(super::PS_H264_25);
        for w in frames.windows(2) {
            assert_eq!(w[1].0, w[0].0 + w[0].1, "frames: {frames:?}");
        }
    }

    #[test]
    fn a_walk_from_a_seek_carries_the_times_of_a_read_from_the_start() {
        // A frame with no timestamp takes its time from the frame decoded
        // before it; from a seek it must get the time a read from the start
        // gives it.
        let path = super::PS_H264_25;
        let frames = super::read_through(path);
        let mut s = SwVideoStream::open(path).unwrap();
        for &(p, d) in &frames {
            let t = p + d / 2;
            let landing = s.seek_at_or_before(t, || false).unwrap().expect("a frame");
            let mut walk = vec![(landing.pts_us, landing.dur_us)];
            while walk.last().is_some_and(|&(q, _)| q < t) {
                match s.next_frame().unwrap() {
                    Some(f) => walk.push((f.pts_us, f.dur_us)),
                    None => break,
                }
            }
            let at = frames.iter().position(|&f| f == walk[0]);
            assert!(
                at.is_some_and(|i| frames[i..].starts_with(&walk)),
                "the walk to {t}: {walk:?}"
            );
        }
    }

    #[test]
    fn a_90khz_stream_starting_late_in_its_microsecond_shows_each_frame_at_its_own_grid_time() {
        let path = super::TS_30_LATE_START;
        let s = SwVideoStream::open(path).unwrap();
        assert_eq!(s.time_base, (1, 90_000));
        assert!(
            s.start_ticks % 9 >= 6,
            "the fixture's start, {} ticks, must sit 2/3 or more into its microsecond",
            s.start_ticks
        );
        let frames = super::read_through(path);
        assert_eq!(frames.len(), 30);
        // Each lane shows the last frame at or before the time it is asked for.
        for k in 0..frames.len() {
            let t_us = crate::media_time::grid_us(k as i64, (30, 1));
            let shown = frames.iter().rposition(|&(p, _)| p <= t_us);
            assert_eq!(shown, Some(k), "grid {t_us} µs; frames: {frames:?}");
        }
    }

    #[test]
    fn a_seek_into_an_index_less_stream_lands_at_or_before_every_target() {
        // Inside every frame, at the end of the last one, and past it.
        for path in [super::TS_25, super::PS_25, super::PS_H264_25, MPEG2] {
            let frames = super::read_through(path);
            let &(last, last_dur) = frames.last().unwrap();
            let mut targets: Vec<i64> = frames.iter().map(|&(p, d)| p + d / 2).collect();
            targets.extend([last + last_dur, last + 500_000, last + 5_000_000]);
            let mut s = SwVideoStream::open(path).unwrap();
            for t in targets {
                let landing = s.seek_at_or_before(t, || false).unwrap().map(|f| f.pts_us);
                assert!(
                    landing.is_some_and(|p| p <= t),
                    "{path}: the seek to {t} landed at {landing:?}"
                );
            }
        }
    }
}
