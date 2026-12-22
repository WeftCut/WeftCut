//! Presentation-ordered video decode and selected picture materialisation.

#[cfg(test)]
mod fixture;
#[cfg(test)]
mod tests;

use crate::gop::{index_entries, index_rules_out_key};
use crate::media_time::{source_us_to_ticks_floor, ticks_to_source_us, ticks_to_us, FrameClock};
use crate::seek_retry::SeekRetry;
pub use crate::software::MAX_SOFTWARE_THREADS;
use crate::software::{
    attach_hw_device, thread_type_for, DecodeAccel, PlaneColor, SwColorTags, SwFrame, SwOutFormat,
};
use ffmpeg_next::{
    ffi as ffs, format::Pixel, frame::Video as VideoFrame, Error as AvError, Packet,
};
use std::{ffi::CString, rc::Rc, sync::Arc};

#[cfg(windows)]
mod d3d11va;
mod demux;
mod pack;
#[cfg(windows)]
mod shared;
#[cfg(all(windows, any(test, feature = "test-support")))]
pub mod test_support;
use demux::Demux;
use pack::Packer;

/// One operation's nonblocking, monotone predicate. Capture a clone of the
/// job token. FFmpeg may poll on another thread. A blocked OS or driver call
/// has to return before cancellation can take effect.
pub type Cancel = Arc<dyn Fn() -> bool + Send + Sync>;

/// Operation that failed, including inside an open or a seek.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Operation {
    /// Open the file or codec and negotiate the requested accelerator.
    Open,
    /// Discover streams and read their parameters.
    Probe,
    /// Reposition or verify an anchor.
    Seek,
    /// Read a packet.
    Read,
    /// Submit input, drain, receive or timestamp a frame.
    Decode,
    /// Transfer the selected hardware surface to system memory or a shared texture.
    Transfer,
    /// Convert or pack the selected planes.
    Convert,
}

/// Diagnosis independent of the operation and provider text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// File or transport failure.
    Io,
    /// Invalid data or codec/conversion failure.
    Decode,
    /// Unavailable codec, accelerator or pixel format.
    Negotiation,
    /// Missing or unreadable hardware surface after negotiation.
    Surface,
    /// Invalid thread count, layout, frame owner or number of held frames.
    Descriptor,
    /// Timestamp earlier than the preceding timestamp since the last seek.
    UnorderedPresentationTime,
    /// No trustworthy starting point. Never evidence of a missing frame.
    UnverifiedLanding,
    /// Caller tried to use an unpositioned cursor. Seek first.
    NeedsSeek,
    /// The path contains a NUL.
    InvalidPath,
    /// The device name contains a NUL.
    InvalidDevice,
}

/// Only interruption permits resuming. Retire the cursor on failure.
#[derive(Debug)]
pub enum Error {
    /// Cancellation observed at a checkpoint or inside FFmpeg.
    Interrupted {
        /// Discard held frames and seek again. False preserves walk progress
        /// (and also applies when open returned no stream).
        needs_seek: bool,
    },
    /// An error wins over concurrent cancellation unless the interrupt
    /// callback actually aborted this FFmpeg operation.
    Failed {
        /// Failing operation.
        operation: Operation,
        /// Machine-readable diagnosis.
        kind: Kind,
        /// Provider detail including the FFmpeg code when available.
        detail: String,
    },
}

impl Error {
    fn failed(operation: Operation, kind: Kind, detail: impl Into<String>) -> Self {
        Self::Failed {
            operation,
            kind,
            detail: detail.into(),
        }
    }

    fn av(operation: Operation, kind: Kind, error: AvError) -> Self {
        let code = i32::from(error);
        let mut message = [0; ffs::AV_ERROR_MAX_STRING_SIZE];
        // SAFETY: av_strerror writes a terminated message even on failure.
        // A local buffer avoids ffmpeg-next's global mutable error table.
        let text = unsafe {
            ffs::av_strerror(code, message.as_mut_ptr(), message.len());
            std::ffi::CStr::from_ptr(message.as_ptr()).to_string_lossy()
        };
        Self::failed(operation, kind, format!("{text} ({code})"))
    }

    fn decode(e: AvError) -> Self {
        Self::av(Operation::Decode, Kind::Decode, e)
    }
}

fn check(cancel: &Cancel) -> Result<(), Error> {
    if cancel() {
        Err(Error::Interrupted { needs_seek: false })
    } else {
        Ok(())
    }
}

/// Open-time video facts. Normalise ticks by subtracting start_ticks first.
pub struct Info {
    /// Thread count settled by libavcodec.
    pub thread_count: usize,
    /// Decoder width in pixels at open, before the first receive.
    pub width: u32,
    /// Decoder height in pixels at open, before the first receive.
    pub height: u32,
    /// Codec dimensions before cropping, when reported.
    pub coded_size: Option<(u32, u32)>,
    /// Actual first decoded format, including hardware surface formats.
    /// None when the decoder returned no picture.
    pub pixel_format: Option<Pixel>,
    /// Software pixel layout of the first hardware surface, as reported by
    /// its frame pool before copy-back. None for software decoding.
    pub surface_format: Option<Pixel>,
    /// FFmpeg colour tags, with missing tags left unspecified.
    pub color: SwColorTags,
    /// Seconds per tick as numerator and denominator.
    pub time_base: (i32, i32),
    /// Stream origin in ticks, zero when unspecified.
    pub start_ticks: i64,
}

/// Work since the previous take, including discarded and interrupted attempts.
#[derive(Debug, Default)]
pub struct Work {
    /// Repositions, including retries and restarts from the beginning.
    pub seek_attempts: u64,
    /// Successful receives, including unstamped pictures.
    pub frames_decoded: u64,
}

/// Owner-local reference to a decoded picture. Keep the selection and at most
/// one lookahead. Drop the old selection before advancing again.
pub struct Frame {
    video: VideoFrame,
    owner: Rc<()>,
    pts_us: i64,
    dur_us: i64,
}

impl Frame {
    /// Presentation start relative to the stream origin, including preroll.
    pub fn pts_us(&self) -> i64 {
        self.pts_us
    }
    /// Positive display duration if known.
    pub fn duration_us(&self) -> Option<i64> {
        (self.dur_us > 0).then_some(self.dur_us)
    }
    /// Decoder keyframe flag for measuring intervals during sequential reads.
    pub fn is_key(&self) -> bool {
        self.video.is_key()
    }
    /// Decoder output before any copy-back or conversion.
    pub fn pixel_format(&self) -> Pixel {
        self.video.format()
    }
}

/// Verified start of a walk. An unsuccessful search returns an error.
pub enum Landing {
    /// First timed frame at the landing, at or before the target.
    Frame(Frame),
    /// From the beginning there was no qualifying timed frame. Any future
    /// first frame remains available to next_frame.
    BeforeFirst,
}

// A selection survives one lookahead receive, including on fixed-pool decoders.
const HELD_FRAMES: i32 = 2;

// LANDMINE: libavcodec's H.264 hardware path can submit pictures the
// software decoder discards. D3D11VA and VideoToolbox can fail before
// the first key packet. VideoToolbox can also fail on an open GOP's
// leading pictures. Filter both at file start and after every flush.
enum PacketStart {
    All,
    AwaitKey,
    From(i64),
}

impl PacketStart {
    fn new(hardware: bool, codec: ffmpeg_next::codec::Id) -> Self {
        if hardware && codec == ffmpeg_next::codec::Id::H264 {
            Self::AwaitKey
        } else {
            Self::All
        }
    }

    fn accepts(&mut self, key: bool, pts: Option<i64>) -> bool {
        match *self {
            Self::All => true,
            Self::AwaitKey if !key => false,
            Self::AwaitKey => {
                *self = pts.map_or(Self::All, Self::From);
                true
            }
            Self::From(first) => pts.is_none_or(|t| t >= first),
        }
    }
}

/// Single-owner decoder for an immutable file. Open, advance, pack and drop
/// on the decoder thread. The caller owns selection and seek policy.
pub struct Stream {
    input: Demux,
    decoder: ffmpeg_next::decoder::Video,
    path: CString,
    index: usize,
    info: Info,
    expected: Option<Pixel>,
    owner: Rc<()>,
    pending: Option<Frame>,
    clock: FrameClock,
    previous: Option<i64>,
    draining: bool,
    packet_start: PacketStart,
    needs_seek: bool,
    work: Work,
    packer: Packer,
    #[cfg(windows)]
    shared: Option<Box<shared::Shared>>,
}

enum Backend<'a> {
    Decode(&'a DecodeAccel, u32),
    #[cfg(windows)]
    D3d11(&'a str),
}

impl Stream {
    /// Open and prime the decoder without packing. The first timed frame is
    /// retained for next_frame. Hardware must prove its format before success.
    /// Pass the resolved plane matrix and range. Materialisation requires
    /// even dimensions and always preserves resolution and cadence.
    /// Software accepts 1..=MAX_SOFTWARE_THREADS per open. Hardware ignores
    /// threads. The count in Info is the one the codec actually uses.
    pub fn open(
        path: &str,
        accel: DecodeAccel,
        format: SwOutFormat,
        color: PlaneColor,
        threads: u32,
        cancel: &Cancel,
    ) -> Result<Self, Error> {
        Self::open_with(
            path,
            Backend::Decode(&accel, threads),
            format,
            color,
            cancel,
        )
    }

    /// Open and prime D3D11VA on the adapter named by weftcut_d3d::luid_string.
    /// A missing or software adapter or an unavailable hardware decoder fails
    /// with Open / Negotiation. Success requires a decoded D3D11 surface.
    /// The stream creates a private device on that adapter for use on the
    /// decoder thread. Only the stream and its frames share it. Dropping the
    /// last of them releases it. Format and resolved plane colour apply only
    /// to materialise.
    #[cfg(windows)]
    pub fn open_d3d11(
        path: &str,
        adapter_luid: &str,
        format: SwOutFormat,
        color: PlaneColor,
        cancel: &Cancel,
    ) -> Result<Self, Error> {
        Self::open_with(path, Backend::D3d11(adapter_luid), format, color, cancel)
    }

    fn open_with(
        path: &str,
        backend: Backend<'_>,
        format: SwOutFormat,
        color: PlaneColor,
        cancel: &Cancel,
    ) -> Result<Self, Error> {
        let path = CString::new(path)
            .map_err(|e| Error::failed(Operation::Open, Kind::InvalidPath, e.to_string()))?;
        if let Backend::Decode(DecodeAccel::Vaapi { device }, _) = backend {
            CString::new(device.as_str())
                .map_err(|e| Error::failed(Operation::Open, Kind::InvalidDevice, e.to_string()))?;
        }
        let input = Demux::open(&path, cancel)?;
        let stream = input.video()?;
        let index = stream.index();
        let time_base = (
            stream.time_base().numerator(),
            stream.time_base().denominator(),
        );
        validate_time_base(time_base)?;
        let start_ticks = match stream.start_time() {
            ffs::AV_NOPTS_VALUE => 0,
            t => t,
        };
        #[cfg(test)]
        tests::intercept(tests::Call::Parameters, None);
        let mut context = ffmpeg_next::codec::Context::from_parameters(stream.parameters())
            .map_err(|e| Error::av(Operation::Probe, Kind::Decode, e))?;
        let (expected, threads) = match backend {
            Backend::Decode(accel, threads) => (accel.hw_pix_fmt(), threads),
            #[cfg(windows)]
            Backend::D3d11(_) => (Some(Pixel::D3D11), 0),
        };
        configure_resources(&mut context, expected.is_some(), threads)?;
        if expected.is_some() {
            check(cancel)?;
            match backend {
                #[cfg(windows)]
                Backend::D3d11(luid) => d3d11va::attach(&mut context, luid)?,
                Backend::Decode(accel, _) => {
                    // SAFETY: an unopened, exclusively owned codec and a validated hardware
                    // name. The codec owns its own reference. Release the creator's ref.
                    unsafe {
                        let mut device = attach_hw_device(&mut context, accel)
                            .map_err(|e| Error::failed(Operation::Open, Kind::Negotiation, e))?;
                        ffs::av_buffer_unref(&mut device);
                        let raw = context.as_mut_ptr();
                        if (*raw).hw_device_ctx.is_null() {
                            return Err(Error::failed(
                                Operation::Open,
                                Kind::Negotiation,
                                "could not reference hardware device",
                            ));
                        }
                    }
                }
            }
        }
        check(cancel)?;
        let open = || context.decoder().video();
        #[cfg(test)]
        let open = || tests::intercept(tests::Call::Codec, None).map_or_else(open, Err);
        let decoder = open().map_err(|e| {
            let kind = if expected.is_some() || e == AvError::DecoderNotFound {
                Kind::Negotiation
            } else {
                Kind::Decode
            };
            Error::av(Operation::Open, kind, e)
        })?;
        let info = Info {
            thread_count: decoder.threading().count,
            width: decoder.width(),
            height: decoder.height(),
            time_base,
            start_ticks,
            pixel_format: None,
            surface_format: None,
            coded_size: None,
            color: SwColorTags {
                matrix: decoder.color_space().name().map(str::to_owned),
                range: decoder.color_range().name().map(str::to_owned),
                primaries: decoder.color_primaries().name().map(str::to_owned),
                transfer: decoder
                    .color_transfer_characteristic()
                    .name()
                    .map(str::to_owned),
            },
        };
        let mut s = Self {
            input,
            packet_start: PacketStart::new(expected.is_some(), decoder.id()),
            decoder,
            index,
            path,
            info,
            expected,
            owner: Rc::new(()),
            pending: None,
            clock: FrameClock::default(),
            previous: None,
            draining: false,
            needs_seek: false,
            work: Work::default(),
            packer: Packer::new(format, color),
            #[cfg(windows)]
            shared: None,
        };
        s.prime(cancel).map_err(|e| match e {
            Error::Interrupted { .. } => Error::Interrupted { needs_seek: false },
            e => e,
        })?;
        // SAFETY: the primed decoder owns its live codec context.
        let (w, h) = unsafe {
            let ctx = s.decoder.as_ptr();
            ((*ctx).coded_width, (*ctx).coded_height)
        };
        if w > 0 && h > 0 {
            s.info.coded_size = Some((w as u32, h as u32))
        }
        check(cancel)?;
        Ok(s)
    }

    fn prime(&mut self, cancel: &Cancel) -> Result<(), Error> {
        self.pending = match self.advance(cancel) {
            Ok(None) if self.expected.is_some() && self.info.pixel_format.is_none() => {
                return Err(Error::failed(
                    Operation::Open,
                    Kind::Negotiation,
                    "no hardware frame",
                ))
            }
            Err(Error::Failed {
                operation: Operation::Decode,
                detail,
                ..
            }) if self.expected.is_some() => {
                return Err(Error::failed(Operation::Open, Kind::Negotiation, detail))
            }
            result => result?,
        };
        Ok(())
    }

    /// Immutable facts after probing and the first receive.
    pub fn info(&self) -> &Info {
        &self.info
    }

    /// Packed layout used by materialise, independent of the decoder pixel format.
    pub fn output_format(&self) -> SwOutFormat {
        self.packer.format
    }

    /// Drain after each operation, including errors. Take once after open to
    /// separate its priming work from the first selection.
    pub fn take_work(&mut self) -> Work {
        std::mem::take(&mut self.work)
    }

    /// Next timed frame in non-decreasing presentation order. Equal times
    /// remain distinct. Only clean decoder EOF returns Ok(None). A regression
    /// fails when observed. A lookahead cannot rule out a later regression.
    /// Hold at most one frame while advancing and two after receiving.
    /// Exceeding this limit fails with Decode / Descriptor.
    pub fn next_frame(&mut self, cancel: &Cancel) -> Result<Option<Frame>, Error> {
        if self.needs_seek {
            return Err(needs_seek());
        }
        if self.pending.is_some() {
            check(cancel)?;
            return Ok(self.pending.take());
        }
        let frame = self.advance(cancel)?;
        if cancel() {
            self.pending = frame;
            return Err(Error::Interrupted { needs_seek: false });
        }
        Ok(frame)
    }

    fn advance(&mut self, cancel: &Cancel) -> Result<Option<Frame>, Error> {
        if Rc::strong_count(&self.owner) > HELD_FRAMES as usize {
            return Err(Error::failed(
                Operation::Decode,
                Kind::Descriptor,
                "release a held frame before receiving",
            ));
        }
        let mut video = empty_frame(Operation::Decode)?;
        loop {
            check(cancel)?;
            match self.receive(&mut video) {
                Ok(()) => (),
                Err(AvError::Eof) => return Ok(None),
                Err(AvError::Other {
                    errno: ffmpeg_next::error::EAGAIN,
                }) if !self.draining => {
                    self.feed(cancel)?;
                    continue;
                }
                Err(e) => return Err(Error::decode(e)),
            }
            self.work.frames_decoded = self.work.frames_decoded.saturating_add(1);
            let pixel = video.format();
            if self.expected.is_some_and(|want| pixel != want) {
                return Err(Error::failed(
                    Operation::Decode,
                    Kind::Surface,
                    format!("expected {:?}, received {pixel:?}", self.expected),
                ));
            }
            if self.expected.is_some() && self.info.pixel_format.is_none() {
                self.info.surface_format = Some(surface_format(&video)?);
            }
            self.info.pixel_format.get_or_insert(pixel);
            let Some(ticks) = self.clock.stamp(&video) else {
                continue;
            };
            if self.previous.is_some_and(|last| ticks < last) {
                return Err(Error::failed(
                    Operation::Decode,
                    Kind::UnorderedPresentationTime,
                    format!("PTS {ticks} follows {:?} ticks", self.previous),
                ));
            }
            self.previous = Some(ticks);
            let pts_us = ticks_to_source_us(ticks, self.info.time_base, self.info.start_ticks);
            let dur_us = ticks_to_us(video.packet().duration, self.info.time_base);
            return Ok(Some(Frame {
                video,
                owner: self.owner.clone(),
                pts_us,
                dur_us,
            }));
        }
    }

    fn receive(&mut self, video: &mut VideoFrame) -> Result<(), AvError> {
        #[cfg(test)]
        if let Some(e) = tests::intercept(tests::Call::Receive(self.draining), None) {
            return Err(e);
        }
        self.decoder.receive_frame(video)?;
        #[cfg(test)]
        tests::received(video, &self.info);
        Ok(())
    }

    fn feed(&mut self, cancel: &Cancel) -> Result<(), Error> {
        let mut packet = Packet::empty();
        match self.input.read(&mut packet, cancel) {
            Ok(true) if packet.stream() != self.index => Ok(()),
            Ok(true) => {
                if !self.packet_start.accepts(packet.is_key(), packet.pts()) {
                    return Ok(());
                }
                let mut send = || self.decoder.send_packet(&packet);
                #[cfg(test)]
                let mut send =
                    || tests::intercept(tests::Call::Send, None).map_or_else(&mut send, Err);
                send().map_err(Error::decode)
            }
            Ok(false) => {
                self.decoder.send_eof().map_err(Error::decode)?;
                self.draining = true;
                Ok(())
            }
            Err(e) => {
                if matches!(e, Error::Interrupted { needs_seek: true }) {
                    self.needs_seek = true;
                }
                Err(e)
            }
        }
    }

    /// Drop previous frames before seeking. The same limit as next_frame
    /// applies during the search (one held while receiving, two afterwards).
    /// Exceeding this limit fails with Decode / Descriptor.
    /// A completed landing is returned even if cancellation has since arrived.
    /// Keep that progress and check cancellation before continuing the walk.
    /// An interrupted search requires a fresh seek. Only a last-resort restart
    /// from the first packet can establish BeforeFirst.
    pub fn seek_at_or_before(&mut self, target_us: i64, cancel: &Cancel) -> Result<Landing, Error> {
        self.needs_seek = true;
        self.pending = None;
        match self.land(target_us, cancel) {
            Err(Error::Interrupted { .. }) => Err(Error::Interrupted { needs_seek: true }),
            Ok(landing) => {
                self.needs_seek = false;
                Ok(landing)
            }
            Err(e) => Err(e),
        }
    }

    fn land(&mut self, target_us: i64, cancel: &Cancel) -> Result<Landing, Error> {
        let mut policy = SeekRetry::new(target_us);
        loop {
            check(cancel)?;
            self.work.seek_attempts = self.work.seek_attempts.saturating_add(1);
            let beginning = policy.seek_us() < 0;
            // Interrupted AVIO buffers need replacing. The replacement still
            // seeks to the requested group unless the search reached the start.
            if beginning || self.input.needs_reopen {
                let input = Demux::open(&self.path, cancel)?;
                let video = input.video()?;
                if video.index() != self.index
                    || video.parameters().id() != self.decoder.id()
                    || (
                        video.time_base().numerator(),
                        video.time_base().denominator(),
                    ) != self.info.time_base
                {
                    return Err(unverified());
                }
                self.input = input;
            }
            if !beginning {
                self.input
                    .seek(self.index, self.seek_ticks(policy.seek_us()), cancel)?;
            }
            self.decoder.flush();
            self.packet_start = PacketStart::new(self.expected.is_some(), self.decoder.id());
            self.clock.reset();
            self.previous = None;
            self.draining = false;
            let frame = self.advance(cancel)?;
            match frame {
                Some(f) if f.pts_us <= target_us => return Ok(Landing::Frame(f)),
                late if beginning => {
                    self.pending = late;
                    return Ok(Landing::BeforeFirst);
                }
                // Both EOF and a late frame require the full backoff, including
                // the final step to the beginning.
                _ if !policy.retry(None) => return Err(unverified()),
                _ => (),
            }
        }
    }

    fn seek_ticks(&self, us: i64) -> i64 {
        let base = self.info.time_base;
        source_us_to_ticks_floor(us, base, ticks_to_us(self.info.start_ticks, base))
    }

    /// Pure veto for a prospective forward seek. False includes unknown or
    /// incomplete coverage. This method never positions the decoder.
    pub fn no_key_ahead(&mut self, frontier_us: i64, target_us: i64) -> bool {
        if frontier_us >= target_us || self.needs_seek {
            return false;
        }
        #[cfg(test)]
        tests::intercept(tests::Call::Index, None);
        let ticks = self.seek_ticks(target_us);
        // SAFETY: this open input owns the selected stream at this index.
        let entries = unsafe { index_entries(self.input.context.as_mut_ptr(), self.index, ticks) };
        let us = |t| ticks_to_source_us(t, self.info.time_base, self.info.start_ticks);
        entries.is_some_and(|(key, last)| {
            index_rules_out_key(frontier_us, target_us, us(key), us(last))
        })
    }

    fn validate_selection(&self, frame: &Frame, cancel: &Cancel) -> Result<(), Error> {
        if self.needs_seek {
            return Err(needs_seek());
        }
        check(cancel)?;
        if !Rc::ptr_eq(&self.owner, &frame.owner)
            || (frame.video.width(), frame.video.height()) != (self.info.width, self.info.height)
        {
            return Err(Error::failed(
                Operation::Convert,
                Kind::Descriptor,
                "frame owner or dimensions changed",
            ));
        }
        Ok(())
    }

    /// Pack a held selection once into the requested full-size SwFrame.
    /// Move its data into the caller's shared buffer. Cancellation leaves the
    /// frame available for a later attempt. After an interrupted read or
    /// seek with needs_seek set, discard prior frames and reposition first.
    /// A frame differing from the open dimensions fails with Convert / Descriptor.
    pub fn materialise(&mut self, frame: &Frame, cancel: &Cancel) -> Result<SwFrame, Error> {
        self.validate_selection(frame, cancel)?;
        let transfer;
        let video = if self.expected.is_some() {
            transfer = pack::transfer(&frame.video)?;
            check(cancel)?;
            &transfer
        } else {
            &frame.video
        };
        let data = self.packer.pack(video)?;
        check(cancel)?;
        Ok(SwFrame {
            data,
            format: self.packer.format,
            width: video.width(),
            height: video.height(),
            pts_us: frame.pts_us,
            dur_us: frame.dur_us,
        })
    }
}

fn surface_format(frame: &VideoFrame) -> Result<Pixel, Error> {
    // SAFETY: the retained hardware frame owns its pool reference, whose
    // payload is an AVHWFramesContext. No plane pointer is dereferenced.
    unsafe {
        let raw = &*frame.as_ptr();
        if let Some(pool) = raw.hw_frames_ctx.as_ref() {
            if frame.format() != Pixel::D3D11 || !raw.data[0].is_null() {
                return Ok((*pool.data.cast::<ffs::AVHWFramesContext>())
                    .sw_format
                    .into());
            }
        }
    }
    Err(Error::failed(
        Operation::Decode,
        Kind::Surface,
        "missing hardware surface or frame pool",
    ))
}

fn empty_frame(operation: Operation) -> Result<VideoFrame, Error> {
    let frame = VideoFrame::empty();
    // SAFETY: ffmpeg-next wraps av_frame_alloc without checking its result.
    // Inspect only the pointer until allocation is known to have succeeded.
    if unsafe { frame.as_ptr() }.is_null() {
        return Err(Error::av(
            operation,
            Kind::Decode,
            AvError::Other {
                errno: ffmpeg_next::error::ENOMEM,
            },
        ));
    }
    Ok(frame)
}

fn needs_seek() -> Error {
    Error::failed(
        Operation::Seek,
        Kind::NeedsSeek,
        "seek before using the cursor",
    )
}

fn validate_time_base(base: (i32, i32)) -> Result<(), Error> {
    if base.0 <= 0 || base.1 <= 0 {
        return Err(Error::failed(
            Operation::Probe,
            Kind::Decode,
            "invalid time base",
        ));
    }
    Ok(())
}

fn configure_resources(
    context: &mut ffmpeg_next::codec::Context,
    hardware: bool,
    threads: u32,
) -> Result<(), Error> {
    if hardware {
        // SAFETY: the caller exclusively owns this context before codec open.
        unsafe { (*context.as_mut_ptr()).extra_hw_frames = HELD_FRAMES }
    } else {
        if !(1..=MAX_SOFTWARE_THREADS).contains(&threads) {
            return Err(Error::failed(
                Operation::Open,
                Kind::Descriptor,
                format!("software thread count outside 1..={MAX_SOFTWARE_THREADS}"),
            ));
        }
        let mode = thread_type_for(context.id());
        // SAFETY: these are pre-open fields on an exclusively owned context.
        // The validated count fits the signed FFmpeg field.
        unsafe {
            let raw = context.as_mut_ptr();
            (*raw).thread_type = mode;
            (*raw).thread_count = threads as i32;
        }
    }
    Ok(())
}

fn unverified() -> Error {
    Error::failed(
        Operation::Seek,
        Kind::UnverifiedLanding,
        "cannot verify the seek anchor",
    )
}
