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
use weftcut_video::{DecodePath, FrameDesc, PlaneLayout, Source};

pub struct FfmpegFrameSourceFactory;

impl FrameSourceFactory for FfmpegFrameSourceFactory {
    fn transport(&self) -> FrameTransport {
        FrameTransport::Planes
    }

    fn can_carry(&self, source: &Source) -> Result<(), String> {
        copy_accel(&source.decode_path).map(|_| ())
    }

    fn open(&self, source: &Source) -> SourceResult<OpenedFrameSource> {
        let accel = copy_accel(&source.decode_path)?;
        let decoder = CopyDecoder::open(source, accel)?;
        let desc = frame_desc(source)?;
        Ok(OpenedFrameSource {
            source: Box::new(decoder),
            description: FrameSourceDesc::Planes(desc),
        })
    }
}

fn copy_accel(path: &DecodePath) -> Result<DecodeAccel, String> {
    match path {
        DecodePath::Software => Ok(DecodeAccel::Software),
        DecodePath::Nvdec if cfg!(target_os = "linux") => Ok(DecodeAccel::Nvdec),
        DecodePath::Vaapi { device } if cfg!(target_os = "linux") => Ok(DecodeAccel::Vaapi {
            device: device.clone(),
        }),
        DecodePath::VideoToolbox if cfg!(target_os = "macos") => Ok(DecodeAccel::VideoToolbox),
        DecodePath::D3d11va
        | DecodePath::Nvdec
        | DecodePath::Vaapi { .. }
        | DecodePath::VideoToolbox => Err(format!(
            "planes transport does not carry {}",
            path.wire_name()
        )),
    }
}

#[cfg(any(windows, test))]
fn shared_texture_carries(path: &DecodePath) -> bool {
    matches!(path, DecodePath::D3d11va)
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
        while self.next.as_ref().is_some_and(|f| f.pts_us <= us) {
            if cancelled() {
                return Ok(None);
            }
            // Each frame taken becomes the selection at once, so an
            // interrupted walk leaves the decoder where it stopped.
            let frame = self.next.take().unwrap();
            self.selected = Some(SelectedPlanes {
                pts_us: frame.pts_us,
                planes: Arc::new(frame.data),
            });
            self.next = self.stream.next_frame()?;
        }
        if cancelled() {
            return Ok(None);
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

#[cfg(any(windows, test))]
fn shared_source_seeks(
    selected: i64,
    next: Option<i64>,
    target: i64,
    vetoed: bool,
    resync_threshold: i64,
    min_resync: i64,
    mut recent_keys: impl Iterator<Item = i64>,
) -> bool {
    if target < selected {
        return true;
    }
    let Some(frontier) = next else {
        return false;
    };
    if vetoed {
        return false;
    }
    let gap = target.saturating_sub(frontier);
    gap > resync_threshold
        || (gap > min_resync && recent_keys.any(|pts| pts > frontier && pts <= target))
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
    use super::{copy_decoder_seeks, shared_source_seeks, shared_texture_carries, CopyDecoder};
    use weftcut_video::DecodePath;

    #[test]
    fn shared_texture_carries_only_d3d11va() {
        assert!(shared_texture_carries(&DecodePath::D3d11va));
        assert!(!shared_texture_carries(&DecodePath::Software));
    }
    use std::path::PathBuf;
    use weftcut_color::{Matrix, Primaries};
    use weftcut_media::gop::SEEK_FORWARD_THRESHOLD_US;
    use weftcut_media::software::{DecodeAccel, SwVideoStream};
    use weftcut_video::Source;

    #[test]
    fn factory_path_mapping_is_owned_by_the_worker_transport() {
        assert_eq!(
            super::copy_accel(&weftcut_video::DecodePath::Software),
            Ok(DecodeAccel::Software)
        );
        assert_eq!(
            super::copy_accel(&weftcut_video::DecodePath::D3d11va),
            Err("planes transport does not carry d3d11va".into())
        );
    }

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
    fn shared_source_keeps_walking_forward_from_an_interrupted_selection() {
        assert!(!shared_source_seeks(
            20,
            Some(40),
            25,
            false,
            i64::MAX,
            0,
            [].into_iter(),
        ));
        assert!(shared_source_seeks(
            20,
            Some(40),
            19,
            false,
            i64::MAX,
            0,
            [].into_iter(),
        ));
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
            decode_path: weftcut_video::DecodePath::Software,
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

    #[test]
    fn copy_decoder_resumes_each_interrupted_walk_at_its_selected_frame() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mp4");
        let source = Source {
            path: PathBuf::from(path),
            version: None,
            decode_path: weftcut_video::DecodePath::Software,
            width: 320,
            height: 240,
            matrix: Matrix::Bt709,
            primaries: Primaries::Bt709,
            full_range: false,
        };
        let mut reference = SwVideoStream::open(path).unwrap();
        let mut frames = Vec::new();
        while let Some(frame) = reference.next_frame().unwrap() {
            frames.push(frame.pts_us);
        }
        let expected = |target| {
            frames
                .iter()
                .copied()
                .take_while(|&pts| pts <= target)
                .last()
        };
        let target = 400_000;
        let mut probe = CopyDecoder::open(&source, DecodeAccel::Software).unwrap();
        probe.advance(100_000, &|| false).unwrap().unwrap();
        let checks = std::cell::Cell::new(0);
        let never = || {
            checks.set(checks.get() + 1);
            false
        };
        probe.advance(target, &never).unwrap().unwrap();
        let check_count = checks.get();

        for interrupt_at in 1..=check_count {
            let mut decoder = CopyDecoder::open(&source, DecodeAccel::Software).unwrap();
            decoder.advance(100_000, &|| false).unwrap().unwrap();
            let checks = std::cell::Cell::new(0);
            let interrupt = || {
                checks.set(checks.get() + 1);
                checks.get() >= interrupt_at
            };
            assert!(decoder.advance(target, &interrupt).unwrap().is_none());
            assert!(
                decoder.selected.is_some(),
                "the interrupted walk retains its selected frame at check {interrupt_at}"
            );
            let same = decoder.advance(target, &|| false).unwrap().unwrap();
            assert_eq!(Some(same.pts_us), expected(target), "check {interrupt_at}");
            let later_target = 800_000;
            let later = decoder.advance(later_target, &|| false).unwrap().unwrap();
            assert_eq!(
                Some(later.pts_us),
                expected(later_target),
                "later target after check {interrupt_at}"
            );
        }
    }

    #[test]
    fn copy_decoder_does_not_seek_forward_from_an_interrupted_selection() {
        assert!(!copy_decoder_seeks(
            Some(400_000),
            Some(416_667),
            450_000,
            false,
        ));
        assert!(copy_decoder_seeks(
            Some(400_000),
            Some(416_667),
            399_999,
            false,
        ));
    }
}
