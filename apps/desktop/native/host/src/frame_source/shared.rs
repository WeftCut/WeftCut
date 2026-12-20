use super::*;
use std::collections::VecDeque;
use std::os::windows::io::BorrowedHandle;
use weftcut_color::Conversion;
use weftcut_d3d::{luid_string, KeyedMutexGuard, SharedTexture};
use weftcut_engine::video::FrameSourceDesc;
use weftcut_media::gop::{
    fold_key_interval, resync_threshold_us, MIN_RESYNC_US, SEEK_FORWARD_THRESHOLD_US,
};
use weftcut_media::{
    d3d11::{StreamFrame, VideoStream},
    d3d11_convert::ConvertPass,
};
use windows::{
    core::Interface,
    Win32::Graphics::{
        Direct3D11::*,
        Dxgi::{
            Common::{DXGI_FORMAT_NV12, DXGI_FORMAT_R8G8B8A8_UNORM},
            IDXGIDevice,
        },
    },
};

pub struct SharedFrameSourceFactory;

impl FrameSourceFactory for SharedFrameSourceFactory {
    fn transport(&self) -> FrameTransport {
        FrameTransport::SharedTexture
    }

    fn can_carry(&self, source: &Source) -> Result<(), String> {
        if super::shared_texture_carries(&source.decode_path) {
            Ok(())
        } else {
            Err(format!(
                "shared-texture transport does not carry {}",
                source.decode_path.wire_name()
            ))
        }
    }

    fn open(&self, source: &Source) -> SourceResult<OpenedFrameSource> {
        self.can_carry(source).map_err(std::io::Error::other)?;
        let stream = VideoStream::open(source.path.to_str().ok_or("non-UTF8 path")?)?;
        let input = Input::new(&stream, source)?;
        // SAFETY: Input owns the shared texture until duplication completes.
        let handle =
            unsafe { BorrowedHandle::borrow_raw(input.slot.handle().0) }.try_clone_to_owned()?;
        let description = FrameSourceDesc::SharedTexture {
            size: (stream.width, stream.height),
            handle,
            adapter_luid: input.luid.clone(),
        };
        Ok(OpenedFrameSource {
            source: Box::new(SharedFrameSource {
                cursor: Cursor::new(),
                stream,
                input,
                next: None,
                pts: None,
            }),
            description,
        })
    }
}

struct Input {
    slot: SharedTexture,
    luid: String,
    convert: ConvertPass,
}

impl Input {
    fn new(stream: &VideoStream, source: &Source) -> SourceResult<Self> {
        if (source.width, source.height) != (stream.width, stream.height) {
            return Err("decoder size differs from admission".into());
        }
        let conversion = Conversion::new(source.matrix, source.full_range, source.primaries);
        let (w, h) = (stream.width, stream.height);
        // SAFETY: The decoder owns all borrowed COM pointers until the next
        // decode. Its context lock covers all immediate-context operations.
        unsafe {
            let device =
                ID3D11Device::from_raw_borrowed(&stream.device).ok_or("no decoder device")?;
            let luid = luid_string(
                device
                    .cast::<IDXGIDevice>()?
                    .GetAdapter()?
                    .GetDesc()?
                    .AdapterLuid,
            );
            let slot = SharedTexture::create(device, w, h, DXGI_FORMAT_R8G8B8A8_UNORM)?;
            let convert = ConvertPass::new(
                device,
                w,
                h,
                &conversion,
                std::slice::from_ref(slot.texture()),
            )?;
            Ok(Self {
                slot,
                luid,
                convert,
            })
        }
    }

    fn upload(&mut self, stream: &VideoStream, frame: StreamFrame) -> SourceResult<()> {
        // SAFETY: The stream still owns this surface. Its lock serializes
        // commands issued on the decoder's immediate context.
        unsafe {
            let context = ID3D11DeviceContext::from_raw_borrowed(&stream.device_context)
                .ok_or("no decoder context")?;
            let texture = ID3D11Texture2D::from_raw_borrowed(&frame.src_texture)
                .ok_or("no decoder texture")?;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            texture.GetDesc(&mut desc);
            if desc.Format != DXGI_FORMAT_NV12
                || desc.Width < stream.width
                || desc.Height < stream.height
            {
                return Err("expected an NV12 decoder surface at source size".into());
            }
            let held = KeyedMutexGuard::acquire(self.slot.mutex(), 0, 2000)?;
            if let Some(lock) = stream.lock {
                lock(stream.lock_ctx);
            }
            let result = self
                .convert
                .convert_into_slot(context, texture, frame.src_index, 0);
            context.Flush();
            if let Some(unlock) = stream.unlock {
                unlock(stream.lock_ctx);
            }
            result?;
            held.release()?;
            Ok(())
        }
    }
}

struct Cursor {
    recent_keys: VecDeque<i64>,
    last_key: Option<i64>,
    interval: i64,
}

impl Cursor {
    fn new() -> Self {
        Self {
            recent_keys: VecDeque::new(),
            last_key: None,
            interval: SEEK_FORWARD_THRESHOLD_US,
        }
    }
    fn reset(&mut self) {
        self.last_key = None;
    }
    fn key(&mut self, pts: i64) {
        // A gap across a seek says nothing about consecutive keyframes.
        if let Some(prev) = self.last_key {
            self.interval = fold_key_interval(self.interval, prev, pts);
        }
        self.last_key = Some(pts);
        if !self.recent_keys.contains(&pts) {
            if self.recent_keys.len() == 16 {
                self.recent_keys.pop_front();
            }
            self.recent_keys.push_back(pts);
        }
    }
    /// `vetoed`: the container's index rules out a key packet between the
    /// decoded frontier and the target, so a seek would land at or behind the
    /// frontier.
    fn seek(&self, selected: i64, next: Option<i64>, target: i64, vetoed: bool) -> bool {
        super::shared_source_seeks(
            selected,
            next,
            target,
            vetoed,
            resync_threshold_us(self.interval),
            MIN_RESYNC_US,
            self.recent_keys.iter().copied(),
        )
    }
}

// FFmpeg surfaces and immediate contexts stay on the owner thread.
struct SharedFrameSource {
    cursor: Cursor,
    stream: VideoStream,
    input: Input,
    next: Option<StreamFrame>,
    pts: Option<i64>,
}

impl SharedFrameSource {
    fn advance(
        &mut self,
        us: i64,
        cancelled: &dyn Fn() -> bool,
    ) -> SourceResult<Option<SourceFrame>> {
        if cancelled() {
            return Ok(None);
        }
        // The held frame is the selection after an interrupted walk; upload it
        // with its PTS when a later request completes the selection.
        let previous = self.pts.take();
        let frontier = self.next.as_ref().map(|frame| frame.pts_us);
        let vetoed = frontier.is_some_and(|pts| self.stream.no_key_ahead(pts, us));
        let reset = previous.is_none_or(|pts| self.cursor.seek(pts, frontier, us, vetoed));
        if reset {
            self.cursor.reset();
            self.next = None;
            self.stream.seek_at_or_before(us, cancelled)?;
            if cancelled() {
                return Ok(None);
            }
            self.next = self.stream.next_frame()?;
        }
        let mut selected = if reset { None } else { previous };
        while self.next.as_ref().is_some_and(|f| f.pts_us <= us) {
            if cancelled() {
                self.pts = selected;
                return Ok(None);
            }
            let frame = self.next.take().unwrap();
            selected = Some(frame.pts_us);
            if frame.key {
                self.cursor.key(frame.pts_us);
            }
            self.stream.hold(frame);
            self.next = self.stream.next_frame()?;
        }
        if let Some(frame) = self.stream.take_held() {
            let pts = frame.pts_us;
            let upload = self.input.upload(&self.stream, frame);
            self.stream.release_held();
            upload?;
            self.pts = Some(pts);
        } else {
            self.pts = selected;
        }
        self.pts
            .map(|pts_us| {
                Some(SourceFrame {
                    pts_us,
                    data: FrameData::SharedTexture,
                })
            })
            .ok_or_else(|| "no frame at or before source time".into())
    }
}

impl FrameSource for SharedFrameSource {
    fn frame_at_or_before(
        &mut self,
        source_us: i64,
        cancelled: &dyn Fn() -> bool,
    ) -> SourceResult<Option<SourceFrame>> {
        self.advance(source_us, cancelled)
    }
}

#[cfg(test)]
mod tests {
    use super::Cursor;
    #[test]
    fn seek_cost_depends_on_the_source_and_decode_frontier() {
        let mut cursor = Cursor::new();
        assert!(cursor.seek(20, Some(40), 19, false));
        assert!(!cursor.seek(20, Some(40), 25, false));
        assert!(!cursor.seek(20, None, 2_000_000, false));
        assert!(!cursor.seek(20, Some(40), 800_000, false));
        cursor.key(700_000);
        cursor.reset();
        assert!(cursor.seek(20, Some(40), 800_000, false));
        assert!(!cursor.seek(20, Some(40), 600_000, false));
        cursor.key(9_000_000);
        assert!(cursor.seek(20, Some(40), 1_100_000 + 9_000_000, false));
        assert!(cursor.seek(9_000_000, Some(9_000_040), 10_100_000, false));
        cursor.key(12_000_000);
        assert!(!cursor.seek(12_000_000, Some(12_000_040), 13_100_000, false));
    }

    #[test]
    fn an_index_veto_walks_a_gap_the_estimate_would_seek() {
        let cursor = Cursor::new();
        let frontier = 20;
        let far = frontier + 10_000_000;
        assert!(cursor.seek(frontier, Some(frontier), far, false));
        assert!(!cursor.seek(frontier, Some(frontier), far, true));
        // A veto is about forward jumps: a backward target still seeks.
        assert!(cursor.seek(frontier, Some(frontier + 40), 0, true));
    }
}
