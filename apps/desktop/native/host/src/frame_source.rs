//! A decoder owner keeps its selected frame until a later request supersedes it.

use std::sync::Arc;
use weftcut_color::{Alpha, ColorDesc, Encoding, Transfer};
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
            primaries: source.primaries,
            transfer: Transfer::Bt1886,
            encoding: Encoding::YCbCr(source.matrix),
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
            PlaneColor::new(source.matrix, source.full_range),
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
        let frontier = self.next.as_ref().map(|f| f.pts_us);
        let vetoed = frontier.is_some_and(|pts| self.stream.no_key_ahead(pts, us));
        let reset = copy_decoder_seeks(
            self.selected.as_ref().map(|f| f.pts_us),
            frontier,
            us,
            vetoed,
        );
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

/// `vetoed`: the container's index rules out a key packet between the decoded
/// frontier and the target, so a seek would land at or behind the frontier.
fn copy_decoder_seeks(selected: Option<i64>, next: Option<i64>, target: i64, vetoed: bool) -> bool {
    if selected.is_none_or(|pts| target < pts) {
        return true;
    }
    next.is_some_and(|frontier| {
        !vetoed && target.saturating_sub(frontier) > weftcut_media::gop::SEEK_FORWARD_THRESHOLD_US
    })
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

#[cfg(test)]
mod tests {
    use super::{copy_decoder_seeks, CopyDecoder};
    use std::path::PathBuf;
    use weftcut_color::{Matrix, Primaries};
    use weftcut_media::gop::SEEK_FORWARD_THRESHOLD_US;
    use weftcut_media::software::{DecodeAccel, SwVideoStream};
    use weftcut_video::Source;

    #[test]
    fn an_index_veto_walks_a_gap_the_threshold_would_seek() {
        let frontier = 2_000_000;
        let far = frontier + SEEK_FORWARD_THRESHOLD_US * 4;
        assert!(copy_decoder_seeks(
            Some(frontier),
            Some(frontier),
            far,
            false
        ));
        assert!(!copy_decoder_seeks(
            Some(frontier),
            Some(frontier),
            far,
            true
        ));
        // A veto is about forward jumps: a backward target and a first request seek.
        assert!(copy_decoder_seeks(Some(frontier), Some(frontier), 0, true));
        assert!(copy_decoder_seeks(None, None, far, true));
    }

    #[test]
    fn copy_decoder_selects_the_target_frame_across_forward_jumps() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mp4");
        let mut reference = SwVideoStream::open(path).unwrap();
        let mut frames = Vec::new();
        while let Some(frame) = reference.next_frame().unwrap() {
            frames.push(frame.pts_us);
        }
        let source = Source {
            path: PathBuf::from(path),
            version: None,
            width: 320,
            height: 240,
            matrix: Matrix::Bt709,
            primaries: Primaries::Bt709,
            full_range: false,
        };
        let mut decoder = CopyDecoder::open(&source, DecodeAccel::Software).unwrap();
        let cancelled = || false;
        for target in [100_000, 400_000, 800_000] {
            let shown = decoder.advance(target, &cancelled).unwrap().unwrap();
            let expected = frames
                .iter()
                .copied()
                .take_while(|&pts| pts <= target)
                .last();
            assert_eq!(Some(shown.pts_us), expected, "target {target}");
        }
    }
}
