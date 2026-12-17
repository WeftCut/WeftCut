use super::{cursor::Cursor, interop::Input, Cancel, Result};
use crate::preview_gpu::decoder::{StreamFrame, VideoStream};
use std::collections::HashMap;
use std::os::windows::io::{BorrowedHandle, OwnedHandle};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use weftcut_video::Clip;

type Reply<T> = std::result::Result<T, String>;
type Work = Box<dyn FnOnce(&mut HashMap<usize, Decoder>) + Send>;

// FFmpeg surfaces and immediate contexts stay on the owner thread.
struct Decoder {
    cursor: Cursor,
    stream: VideoStream,
    input: Input,
    next: Option<StreamFrame>,
    pts: Option<i64>,
}

impl Decoder {
    fn advance(&mut self, us: i64, cancelled: Cancel) -> Result<Option<i64>> {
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

struct Lane {
    tx: Option<mpsc::SyncSender<Work>>,
    thread: Option<JoinHandle<()>>,
}

impl Lane {
    fn new() -> Result<Self> {
        // A lane accepts only the current frame. Each result has its own
        // mailbox so one slow decoder cannot block another worker's reply.
        let (tx, rx) = mpsc::sync_channel::<Work>(1);
        let thread = thread::Builder::new().spawn(move || {
            let mut decoders = HashMap::new();
            for job in rx {
                job(&mut decoders);
            }
        })?;
        Ok(Self {
            tx: Some(tx),
            thread: Some(thread),
        })
    }
}

impl Drop for Lane {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

pub(super) struct Pool {
    lanes: Vec<Lane>,
}

pub(super) struct Surface {
    pub handle: OwnedHandle,
    pub luid: String,
}

pub(super) type Opening = mpsc::Receiver<Reply<Surface>>;

pub(super) struct Pending(mpsc::Receiver<Reply<Option<i64>>>);

impl Pending {
    pub fn finish(self) -> Result<Option<i64>> {
        self.0.recv()?.map_err(Into::into)
    }
}

impl Pool {
    pub(super) fn width(&self) -> usize {
        self.lanes.len()
    }
    pub(super) fn new(width: usize) -> Result<Self> {
        if width == 0 {
            return Err("missing decode capacity".into());
        }
        let lanes = (0..width)
            .map(|_| Lane::new())
            .collect::<Result<Vec<_>>>()?;
        Ok(Self { lanes })
    }

    fn dispatch<T: Send + 'static>(
        &self,
        lane: usize,
        job: impl FnOnce(&mut HashMap<usize, Decoder>) -> Result<T> + Send + 'static,
    ) -> Result<mpsc::Receiver<Reply<T>>> {
        let (tx, rx) = mpsc::sync_channel(1);
        self.lanes[lane]
            .tx
            .as_ref()
            .unwrap()
            .send(Box::new(move |decoders| {
                let _ = tx.send(job(decoders).map_err(|err| err.to_string()));
            }))
            .map_err(|_| "decoder owner stopped")?;
        Ok(rx)
    }

    pub fn retire(&self, slot: usize) -> Result<()> {
        self.dispatch(slot % self.width(), move |decoders| {
            decoders.remove(&slot);
            Ok(())
        })?
        .recv()?
        .map_err(Into::into)
    }

    pub fn resize(&mut self, width: usize) -> Result<()> {
        if width == 0 {
            return Err("missing decode capacity".into());
        }
        self.lanes.truncate(width);
        while self.width() < width {
            self.lanes.push(Lane::new()?);
        }
        Ok(())
    }

    pub fn open(&self, clip: &Clip) -> Result<Surface> {
        self.start(clip, None)?.recv()?.map_err(Into::into)
    }

    pub fn start(&self, clip: &Clip, prepare: Option<(i64, Cancel)>) -> Result<Opening> {
        let slot = clip.slot;
        let source = clip.source.clone();
        self.dispatch(slot % self.width(), move |decoders| {
            drop(decoders.remove(&slot));
            if prepare.as_ref().is_some_and(|(_, cancel)| cancel()) {
                return Err("preparation cancelled".into());
            }
            let stream = VideoStream::open(source.path.to_str().ok_or("non-UTF8 path")?)?;
            let input = Input::new(&stream, &source)?;
            // SAFETY: Input owns the shared texture until duplication completes.
            let handle = unsafe { BorrowedHandle::borrow_raw(input.slot.handle().0) }
                .try_clone_to_owned()?;
            let surface = Surface {
                handle,
                luid: input.luid.clone(),
            };
            let mut decoder = Decoder {
                cursor: Cursor::new(),
                stream,
                input,
                next: None,
                pts: None,
            };
            if let Some((us, cancel)) = prepare {
                decoder
                    .advance(us, cancel)?
                    .ok_or("preparation cancelled")?;
            }
            decoders.insert(slot, decoder);
            Ok(surface)
        })
    }

    // Keep each live FFmpeg and D3D context on its original thread.
    pub fn exchange(&mut self, slot: usize, spare: &mut Self) {
        std::mem::swap(&mut self.lanes[slot], &mut spare.lanes[0]);
    }

    pub fn stop(&mut self) {
        for lane in &mut self.lanes {
            lane.tx.take();
        }
    }

    pub fn stopped(&self) -> bool {
        self.lanes
            .iter()
            .all(|lane| lane.thread.as_ref().is_none_or(JoinHandle::is_finished))
    }

    pub fn request(&self, slot: usize, us: i64, cancel: Cancel) -> Result<Pending> {
        self.dispatch(slot % self.width(), move |decoders| {
            decoders
                .get_mut(&slot)
                .ok_or("missing decoder")?
                .advance(us, cancel)
        })
        .map(Pending)
    }
}
