//! A decoder owner keeps its selected frame until a later request supersedes it.
use super::{pool::Decoded, Cancel, Result};
use std::sync::Arc;
use weftcut_color::Conversion;
use weftcut_media::{
    gop::SEEK_FORWARD_THRESHOLD_US,
    software::{DecodeAccel, OutScale, PlaneColor, SwFrame, SwOutFormat, SwVideoStream},
};
use weftcut_video::Source;

pub(super) struct CopyDecoder {
    stream: SwVideoStream,
    conversion: Conversion,
    next: Option<SwFrame>,
    selected: Option<(i64, Arc<Vec<u8>>)>,
}

impl CopyDecoder {
    pub fn open(source: &Source, accel: DecodeAccel) -> Result<Self> {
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
            conversion: Conversion::parse(&source.matrix, source.full_range, &source.primaries)?,
            next: None,
            selected: None,
        })
    }

    pub fn advance(&mut self, us: i64, cancelled: Cancel) -> Result<Option<Decoded>> {
        if cancelled() {
            return Ok(None);
        }
        let reset = self.selected.as_ref().is_none_or(|(pts, _)| us < *pts)
            || self
                .next
                .as_ref()
                .is_some_and(|f| us.saturating_sub(f.pts_us) > SEEK_FORWARD_THRESHOLD_US);
        if reset {
            self.selected = None;
            self.next = self.stream.seek_at_or_before(us, || cancelled())?;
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
            let width = frame.width as usize;
            let (y, uv) = frame.data.split_at(width * frame.height as usize);
            let mut pixels = Vec::with_capacity(y.len() * 4);
            for (row, luma) in y.chunks_exact(width).enumerate() {
                if cancelled() {
                    return Ok(None);
                }
                let chroma = &uv[row / 2 * width..];
                for (pair, samples) in luma.as_chunks::<2>().0.iter().enumerate() {
                    let cb = chroma[pair * 2];
                    let cr = chroma[pair * 2 + 1];
                    for &v in samples {
                        let rgb = self.conversion.reference([v, cb, cr]);
                        pixels.extend(rgb.map(|c| (c * 255.).round() as u8));
                        pixels.push(255);
                    }
                }
            }
            self.selected = Some((frame.pts_us, Arc::new(pixels)));
        }
        let (pts, bytes) = self
            .selected
            .as_ref()
            .ok_or("no frame at or before source time")?;
        Ok(Some(Decoded {
            pts: *pts,
            rgba: Some(bytes.clone()),
        }))
    }
}
