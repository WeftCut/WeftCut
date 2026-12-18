//! A decoder owner keeps its selected frame until a later request supersedes it.

use std::sync::Arc;
use weftcut_color::{Alpha, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_engine::video::{
    FrameData, FrameSource, FrameSourceDesc, FrameSourceFactory, FrameTransport, OpenedFrameSource,
    SourceFrame, SourceResult,
};
use weftcut_media::software::{
    DecodeAccel, OutScale, PlaneColor, SwFrame, SwOutFormat, SwVideoStream,
};
use weftcut_video::{FrameDesc, PlaneLayout, Source};

pub struct FfmpegFrameSourceFactory {
    accel: DecodeAccel,
}

impl FfmpegFrameSourceFactory {
    pub fn new(accel: DecodeAccel) -> Self {
        Self { accel }
    }
}

impl FrameSourceFactory for FfmpegFrameSourceFactory {
    fn transport(&self) -> FrameTransport {
        FrameTransport::Planes
    }

    fn open(&self, source: &Source) -> SourceResult<OpenedFrameSource> {
        let decoder = CopyDecoder::open(source, self.accel.clone())?;
        let desc = frame_desc(source)?;
        Ok(OpenedFrameSource {
            source: Box::new(decoder),
            description: FrameSourceDesc::Planes(desc),
        })
    }
}

/// What `CopyDecoder` hands over for this source.
fn frame_desc(source: &Source) -> SourceResult<FrameDesc> {
    Ok(FrameDesc {
        size: (source.width, source.height),
        layout: PlaneLayout::Nv12,
        color: ColorDesc {
            primaries: Primaries::parse(&source.primaries)?,
            transfer: Transfer::Bt1886,
            encoding: Encoding::YCbCr(Matrix::parse(&source.matrix)?),
            full_range: source.full_range,
            bits: Some(8),
            alpha: Alpha::Opaque,
        },
    })
}

struct CopyDecoder {
    stream: SwVideoStream,
    next: Option<SwFrame>,
    selected: Option<SelectedPlanes>,
}

struct SelectedPlanes {
    pts_us: i64,
    planes: Arc<Vec<u8>>,
}

impl CopyDecoder {
    fn open(source: &Source, accel: DecodeAccel) -> SourceResult<Self> {
        let (w, h) = (source.width, source.height);
        if w % 2 != 0 || h % 2 != 0 {
            return Err("NV12 requires even dimensions".into());
        }
        let stream = SwVideoStream::open_with_accel(
            source.path.to_str().ok_or("non-UTF8 path")?,
            SwOutFormat::Nv12,
            accel,
            OutScale::FULL,
            PlaneColor::parse(&source.matrix, source.full_range)?,
        )?;
        if (stream.width, stream.height) != (w, h) {
            return Err("decoder size differs from admission".into());
        }
        Ok(Self {
            stream,
            next: None,
            selected: None,
        })
    }

    fn advance(
        &mut self,
        us: i64,
        cancelled: &dyn Fn() -> bool,
    ) -> SourceResult<Option<SourceFrame>> {
        if cancelled() {
            return Ok(None);
        }
        let reset = self.selected.as_ref().is_none_or(|f| us < f.pts_us)
            || self.next.as_ref().is_some_and(|f| {
                us.saturating_sub(f.pts_us) > weftcut_media::gop::SEEK_FORWARD_THRESHOLD_US
            });
        if reset {
            self.selected = None;
            self.next = self.stream.seek_at_or_before(us, cancelled)?;
        }
        let mut latest = None;
        while self.next.as_ref().is_some_and(|f| f.pts_us <= us) {
            // Cancellation during the walk must invalidate the old selection.
            self.selected = None;
            if cancelled() {
                return Ok(None);
            }
            latest = self.next.take();
            self.next = self.stream.next_frame()?;
        }
        if cancelled() {
            return Ok(None);
        }
        if let Some(frame) = latest {
            self.selected = Some(SelectedPlanes {
                pts_us: frame.pts_us,
                planes: Arc::new(frame.data),
            });
        }
        let frame = self
            .selected
            .as_ref()
            .ok_or("no frame at or before source time")?;
        Ok(Some(SourceFrame {
            pts_us: frame.pts_us,
            data: FrameData::Planes(frame.planes.clone()),
        }))
    }
}

impl FrameSource for CopyDecoder {
    fn frame_at_or_before(
        &mut self,
        source_us: i64,
        cancelled: &dyn Fn() -> bool,
    ) -> SourceResult<Option<SourceFrame>> {
        self.advance(source_us, cancelled)
    }
}

#[cfg(windows)]
mod shared;

#[cfg(windows)]
pub use shared::SharedFrameSourceFactory;
