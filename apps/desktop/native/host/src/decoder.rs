//! Decoder preflight and owner-thread storage for the selection cursor.

use std::sync::{Arc, Mutex};
use weftcut_color::{Alpha, ColorDesc, Encoding, Transfer};
use weftcut_engine::{
    cursor::{Cursor, Landing, Picture, SeekPolicy, Storage, StorageError},
    Cancel, DecodePath, DecodeWork, FrameDesc, FrameSource, FrameSourceFactory, Input,
    InputRequirements, OpenContext, OpenError, Pixels, PlaneLayout, Refusal, Source, SourceError,
    SourceFailureKind, SourcePhase, Transport,
};
use weftcut_media::{
    software::{DecodeAccel, PlaneColor, SwFrame, SwOutFormat},
    stream::{self, Error, Frame, Kind, Operation, Stream},
};

#[cfg(test)]
mod tests;

/// Opens the named decoder on its owner thread. Software and copy-back
/// paths supply packed NV12. On Windows D3D11VA requires SharedD3d11 and
/// the compositor's adapter LUID. Shared open rejects non-NV12 surfaces.
/// Preflight uses only the source declaration.
#[derive(Clone, Copy, Debug)]
pub struct DecoderFactory {
    software_threads: u32,
    seek: SeekPolicy,
}

impl DecoderFactory {
    /// Use the default seek policy. Software threads must be in
    /// 1..=weftcut_media::stream::MAX_SOFTWARE_THREADS per decoder.
    /// Hardware ignores the validated count.
    pub fn new(software_threads: u32) -> Option<Self> {
        (1..=stream::MAX_SOFTWARE_THREADS)
            .contains(&software_threads)
            .then_some(Self {
                software_threads,
                seek: SeekPolicy::default(),
            })
    }

    /// Set the forward seek policy. Each opened cursor measures its own intervals.
    #[must_use]
    pub fn with_seek_policy(self, seek: SeekPolicy) -> Self {
        Self { seek, ..self }
    }
}

// FFmpeg can poll from another thread. Hold the lock only to access the
// current token, never across a decoder operation.
struct Bridge {
    current: Arc<Mutex<Option<Cancel>>>,
    poll: stream::Cancel,
}

impl Bridge {
    fn new() -> Self {
        let current = Arc::new(Mutex::new(None::<Cancel>));
        let token = current.clone();
        let poll = Arc::new(move || active(&token).as_ref().is_none_or(Cancel::is_cancelled));
        Self { current, poll }
    }

    fn run<T>(&mut self, cancel: &Cancel, call: impl FnOnce(&stream::Cancel) -> T) -> T {
        *active(&self.current) = Some(cancel.clone());
        let result = call(&self.poll);
        *active(&self.current) = None;
        result
    }
}

fn active(slot: &Mutex<Option<Cancel>>) -> std::sync::MutexGuard<'_, Option<Cancel>> {
    slot.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn accelerator(path: &DecodePath) -> Option<DecodeAccel> {
    Some(match path {
        DecodePath::Software => DecodeAccel::Software,
        DecodePath::Nvdec => DecodeAccel::Nvdec,
        DecodePath::Vaapi { device } => DecodeAccel::Vaapi {
            device: device.clone(),
        },
        DecodePath::VideoToolbox => DecodeAccel::VideoToolbox,
        DecodePath::D3d11va => return None,
    })
}

// FFmpeg's tight image buffer size and copy length are signed ints.
fn nv12_len((w, h): (u32, u32)) -> Option<usize> {
    let len = (u64::from(w) * u64::from(h)).checked_mul(3)? / 2;
    usize::try_from(i32::try_from(len).ok()?).ok()
}

fn declaration(s: &Source) -> Result<FrameDesc, Refusal> {
    let desc = FrameDesc {
        size: (s.width, s.height),
        layout: PlaneLayout::Nv12,
        color: ColorDesc {
            encoding: Encoding::YCbCr(s.matrix),
            primaries: s.primaries,
            full_range: s.full_range,
            alpha: Alpha::Opaque,
            bits: Some(8),
            transfer: Transfer::Bt1886,
        },
    };
    desc.validate().map_err(|_| Refusal::Descriptor)?;
    nv12_len(desc.size).ok_or(Refusal::Descriptor)?;
    Ok(desc)
}

fn failed(kind: SourceFailureKind, detail: &str) -> OpenError {
    OpenError::Failed(SourceError {
        phase: SourcePhase::Open,
        kind,
        message: detail.into(),
    })
}

impl FrameSourceFactory for DecoderFactory {
    fn supports(&self, s: &Source, transport: Transport) -> Result<InputRequirements, Refusal> {
        match transport {
            Transport::Planes if accelerator(&s.decode_path).is_some() => {
                declaration(s).map(InputRequirements::Planes)
            }
            #[cfg(windows)]
            Transport::SharedD3d11 if s.decode_path == DecodePath::D3d11va => {
                declaration(s).map(|d| InputRequirements::Shared {
                    size: d.size,
                    color: SHARED_COLOR,
                })
            }
            _ => Err(Refusal::Transport),
        }
    }

    fn open(
        &self,
        s: &Source,
        context: &OpenContext,
        cancel: &Cancel,
    ) -> Result<Box<dyn FrameSource>, OpenError> {
        #[cfg(not(windows))]
        let _ = context;
        #[cfg(windows)]
        if s.decode_path == DecodePath::D3d11va {
            let (shared, input) = shared_decoder(s, context, cancel)?;
            return Ok(Box::new(Cursor::new(shared, input, self.seek)));
        }
        Ok(Box::new(self.decoder(s, cancel)?.into_cursor(self.seek)))
    }
}

impl DecoderFactory {
    fn decoder(&self, s: &Source, cancel: &Cancel) -> Result<Planes, OpenError> {
        let accel = accelerator(&s.decode_path).ok_or_else(|| {
            failed(
                SourceFailureKind::Negotiation,
                "decoder requires shared transport",
            )
        })?;
        let (desc, path, color) = opening(s)?;
        let mut bridge = Bridge::new();
        let stream = bridge
            .run(cancel, |poll| {
                Stream::open(
                    path,
                    accel,
                    SwOutFormat::Nv12,
                    color,
                    self.software_threads,
                    poll,
                )
            })
            .map_err(open_error)?;
        Planes::checked(stream, desc, bridge)
    }
}

fn opening(s: &Source) -> Result<(FrameDesc, &str, PlaneColor), OpenError> {
    let desc = declaration(s)
        .map_err(|_| failed(SourceFailureKind::Descriptor, "invalid NV12 declaration"))?;
    let path = s
        .path
        .to_str()
        .ok_or_else(|| failed(SourceFailureKind::Io, "media path is not UTF-8"))?;
    Ok((desc, path, PlaneColor::new(s.matrix, s.full_range)))
}

fn open_error(e: Error) -> OpenError {
    match storage_error(e) {
        StorageError::Interrupted { .. } => OpenError::Cancelled,
        StorageError::Failed(e) => OpenError::Failed(e),
    }
}

struct Decoder<D> {
    stream: Stream,
    desc: D,
    bridge: Bridge,
}

trait Materialise {
    fn publish(&mut self, frame: &Frame, cancel: &Cancel) -> Result<Pixels, Error>;
}

type Planes = Decoder<FrameDesc>;

impl Materialise for Planes {
    fn publish(&mut self, frame: &Frame, cancel: &Cancel) -> Result<Pixels, Error> {
        self.bridge
            .run(cancel, |poll| self.stream.materialise(frame, poll))
            .and_then(|f| self.pixels(f))
    }
}

#[cfg(windows)]
const SHARED_COLOR: ColorDesc = ColorDesc {
    alpha: Alpha::Opaque,
    ..ColorDesc::RGBA8_PREMULTIPLIED
};

#[cfg(windows)]
struct Shared;

#[cfg(windows)]
fn shared_decoder(
    s: &Source,
    context: &OpenContext,
    cancel: &Cancel,
) -> Result<(Decoder<Shared>, Input), OpenError> {
    let luid = context.adapter_luid.as_deref().ok_or_else(|| {
        failed(
            SourceFailureKind::Negotiation,
            "missing compositor adapter LUID",
        )
    })?;
    let (desc, path, color) = opening(s)?;
    let mut bridge = Bridge::new();
    let mut stream = bridge
        .run(cancel, |poll| {
            Stream::open_d3d11(path, luid, SwOutFormat::Nv12, color, poll)
        })
        .map_err(open_error)?;
    if (stream.info().width, stream.info().height) != desc.size {
        return Err(failed(
            SourceFailureKind::Descriptor,
            "opened texture extent differs from declaration",
        ));
    }
    let conversion = weftcut_color::Conversion::new(s.matrix, s.full_range, s.primaries);
    let handle = bridge
        .run(cancel, |poll| stream.enable_shared(conversion, poll))
        .map_err(open_error)?;
    let input = Input::Shared {
        size: desc.size,
        color: SHARED_COLOR,
        adapter_luid: luid.to_owned(),
        handle,
    };
    Ok((
        Decoder {
            stream,
            desc: Shared,
            bridge,
        },
        input,
    ))
}

#[cfg(windows)]
impl Materialise for Decoder<Shared> {
    fn publish(&mut self, frame: &Frame, cancel: &Cancel) -> Result<Pixels, Error> {
        self.bridge
            .run(cancel, |poll| self.stream.materialise_shared(frame, poll))?;
        Ok(Pixels::Shared)
    }
}

impl Planes {
    fn into_cursor(self, seek: SeekPolicy) -> Cursor<Self> {
        let input = Input::Planes(self.desc);
        Cursor::new(self, input, seek)
    }

    fn checked(stream: Stream, desc: FrameDesc, bridge: Bridge) -> Result<Self, OpenError> {
        let info = stream.info();
        if (info.width, info.height) != desc.size || stream.output_format() != SwOutFormat::Nv12 {
            return Err(failed(
                SourceFailureKind::Descriptor,
                "opened planes differ from declaration",
            ));
        }
        Ok(Self {
            stream,
            desc,
            bridge,
        })
    }

    fn pixels(&self, f: SwFrame) -> Result<Pixels, Error> {
        if (f.width, f.height) != self.desc.size
            || f.format != SwOutFormat::Nv12
            || Some(f.data.len()) != nv12_len(self.desc.size)
        {
            return Err(Error::Failed {
                operation: Operation::Convert,
                kind: Kind::Descriptor,
                detail: "packed picture differs from declaration".into(),
            });
        }
        Ok(Pixels::Planes(Arc::new(f.data)))
    }
}

fn picture(handle: Frame) -> Picture<Frame> {
    Picture {
        pts_us: handle.pts_us(),
        duration_us: handle.duration_us(),
        key: handle.is_key(),
        handle,
    }
}

impl<D> Storage for Decoder<D>
where
    Self: Materialise,
{
    type Frame = Frame;

    fn seek_at_or_before(
        &mut self,
        t: i64,
        cancel: &Cancel,
    ) -> Result<Landing<Frame>, StorageError> {
        let landing = self
            .bridge
            .run(cancel, |poll| self.stream.seek_at_or_before(t, poll))
            .map_err(storage_error)?;
        Ok(match landing {
            stream::Landing::Frame(f) => Landing::Frame(picture(f)),
            stream::Landing::BeforeFirst => Landing::BeforeFirst,
        })
    }

    fn next_frame(&mut self, cancel: &Cancel) -> Result<Option<Picture<Frame>>, StorageError> {
        self.bridge
            .run(cancel, |poll| self.stream.next_frame(poll))
            .map(|f| f.map(picture))
            .map_err(storage_error)
    }

    fn materialise(&mut self, frame: &Frame, cancel: &Cancel) -> Result<Pixels, StorageError> {
        self.publish(frame, cancel).map_err(storage_error)
    }

    fn no_key_ahead(&mut self, frontier_us: i64, target_us: i64) -> bool {
        self.stream.no_key_ahead(frontier_us, target_us)
    }

    fn take_work(&mut self) -> DecodeWork {
        let work = self.stream.take_work();
        DecodeWork {
            seek_attempts: work.seek_attempts,
            frames_decoded: work.frames_decoded,
            ..Default::default()
        }
    }
}

fn storage_error(e: Error) -> StorageError {
    let (operation, kind, detail) = match e {
        Error::Interrupted { needs_seek } => return StorageError::Interrupted { needs_seek },
        Error::Failed {
            operation,
            kind,
            detail,
        } => (operation, kind, detail),
    };
    StorageError::Failed(SourceError {
        phase: match operation {
            Operation::Open | Operation::Probe => SourcePhase::Open,
            Operation::Seek => SourcePhase::Seek,
            Operation::Read | Operation::Decode => SourcePhase::Receive,
            Operation::Transfer => SourcePhase::Transfer,
            Operation::Convert => SourcePhase::Convert,
        },
        kind: match kind {
            Kind::Io | Kind::InvalidPath => SourceFailureKind::Io,
            Kind::Decode | Kind::UnorderedPresentationTime | Kind::UnverifiedLanding => {
                SourceFailureKind::Decode
            }
            Kind::InvalidDevice | Kind::Negotiation => SourceFailureKind::Negotiation,
            Kind::Surface => SourceFailureKind::Surface,
            Kind::Descriptor | Kind::NeedsSeek => SourceFailureKind::Descriptor,
        },
        message: if kind == Kind::NeedsSeek {
            format!("stream used unpositioned: {detail}")
        } else {
            detail
        },
    })
}
