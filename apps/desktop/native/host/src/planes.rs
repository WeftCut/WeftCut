//! Full-resolution NV12 sources for the planes transport.

use std::sync::{Arc, Mutex};
use weftcut_color::{Alpha, ColorDesc, Encoding, Transfer};
use weftcut_engine::{
    cursor::{Cursor, Landing, Picture, SeekPolicy, Storage, StorageError},
    Cancel, DecodePath, DecodeWork, FrameDesc, FrameSource, FrameSourceFactory, Input,
    InputRequirements, OpenError, Pixels, PlaneLayout, Refusal, Source, SourceError,
    SourceFailureKind, SourcePhase, Transport,
};
use weftcut_media::{
    software::{DecodeAccel, PlaneColor, SwFrame, SwOutFormat},
    stream::{self, Error, Frame, Kind, Operation, Stream},
};

#[cfg(test)]
mod tests;

/// Opens exactly the named software or copy-back decoder on the owner
/// thread. Preflight declares packed NV12 without touching files or devices.
#[derive(Clone, Copy, Debug)]
pub struct PlanesFactory {
    software_threads: u32,
    seek: SeekPolicy,
}

impl PlanesFactory {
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

impl FrameSourceFactory for PlanesFactory {
    fn supports(&self, s: &Source, transport: Transport) -> Result<InputRequirements, Refusal> {
        if transport != Transport::Planes || accelerator(&s.decode_path).is_none() {
            return Err(Refusal::Transport);
        }
        declaration(s).map(InputRequirements::Planes)
    }

    fn open(&self, s: &Source, cancel: &Cancel) -> Result<Box<dyn FrameSource>, OpenError> {
        Ok(Box::new(self.decoder(s, cancel)?.into_cursor(self.seek)))
    }
}

impl PlanesFactory {
    fn decoder(&self, s: &Source, cancel: &Cancel) -> Result<Planes, OpenError> {
        let accel = accelerator(&s.decode_path).ok_or_else(|| {
            failed(
                SourceFailureKind::Negotiation,
                "decoder requires shared transport",
            )
        })?;
        let desc = declaration(s)
            .map_err(|_| failed(SourceFailureKind::Descriptor, "invalid NV12 declaration"))?;
        let path = s
            .path
            .to_str()
            .ok_or_else(|| failed(SourceFailureKind::Io, "media path is not UTF-8"))?;
        let mut bridge = Bridge::new();
        let stream = bridge
            .run(cancel, |poll| {
                Stream::open(
                    path,
                    accel,
                    SwOutFormat::Nv12,
                    PlaneColor::new(s.matrix, s.full_range),
                    self.software_threads,
                    poll,
                )
            })
            .map_err(|e| match storage_error(e) {
                StorageError::Interrupted { .. } => OpenError::Cancelled,
                StorageError::Failed(e) => OpenError::Failed(e),
            })?;
        Planes::checked(stream, desc, bridge)
    }
}

struct Planes {
    stream: Stream,
    desc: FrameDesc,
    bridge: Bridge,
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

impl Storage for Planes {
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
        self.bridge
            .run(cancel, |poll| self.stream.materialise(frame, poll))
            .and_then(|f| self.pixels(f))
            .map_err(storage_error)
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
