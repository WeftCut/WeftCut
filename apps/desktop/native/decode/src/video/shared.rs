use super::{cursor::Cursor, interop::Input, pool::Surface, Cancel, Result};
use crate::preview_gpu::decoder::{StreamFrame, VideoStream};
use std::os::windows::io::BorrowedHandle;
use weftcut_video::Source;

// FFmpeg surfaces and immediate contexts stay on the owner thread.
pub(super) struct SharedDecoder {
    cursor: Cursor,
    stream: VideoStream,
    input: Input,
    next: Option<StreamFrame>,
    pts: Option<i64>,
}

impl SharedDecoder {
    pub(super) fn advance(&mut self, us: i64, cancelled: Cancel) -> Result<Option<i64>> {
        if cancelled() {
            return Ok(None);
        }
        // After an interrupted walk the held surface and frontier may have
        // advanced independently. Only a complete selection restores the cursor.
        let previous = self.pts.take();
        let reset = previous.is_none_or(|pts| {
            self.cursor
                .seek(pts, self.next.as_ref().map(|f| f.pts_us), us)
        });
        if reset {
            self.cursor.reset();
            self.next = None;
            self.stream.seek_at_or_before(us, || cancelled())?;
            if cancelled() {
                return Ok(None);
            }
            self.next = self.stream.next_frame()?;
        }
        while self.next.as_ref().is_some_and(|f| f.pts_us <= us) {
            if cancelled() {
                return Ok(None);
            }
            let frame = self.next.take().unwrap();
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
        } else if !reset {
            self.pts = previous;
        }
        self.pts
            .map(Some)
            .ok_or_else(|| "no frame at or before source time".into())
    }
}

impl SharedDecoder {
    pub(super) fn open(source: &Source) -> Result<(Self, Surface)> {
        let stream = VideoStream::open(source.path.to_str().ok_or("non-UTF8 path")?)?;
        let input = Input::new(&stream, source)?;
        // SAFETY: Input owns the shared texture until duplication completes.
        let handle =
            unsafe { BorrowedHandle::borrow_raw(input.slot.handle().0) }.try_clone_to_owned()?;
        let surface = Surface::Shared {
            handle,
            luid: input.luid.clone(),
        };
        let decoder = Self {
            cursor: Cursor::new(),
            stream,
            input,
            next: None,
            pts: None,
        };
        Ok((decoder, surface))
    }
}
