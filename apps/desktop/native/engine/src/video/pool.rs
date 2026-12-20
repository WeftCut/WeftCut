use super::{Backend, Cancel, FrameSource, FrameSourceDesc, Result, SourceFrame};
use std::collections::HashMap;
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use weftcut_video::{Clip, FrameDesc, Source};

#[derive(Debug)]
enum PoolError {
    Source(String),
    Other(String),
}

impl std::fmt::Display for PoolError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Source(message) | Self::Other(message) => formatter.write_str(message),
        }
    }
}
impl std::error::Error for PoolError {}

impl From<String> for PoolError {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}
impl From<&str> for PoolError {
    fn from(message: &str) -> Self {
        Self::Other(message.into())
    }
}
impl From<Box<dyn std::error::Error>> for PoolError {
    fn from(error: Box<dyn std::error::Error>) -> Self {
        Self::Other(error.to_string())
    }
}

type Reply<T> = std::result::Result<T, PoolError>;
type Work = Box<dyn FnOnce(&mut HashMap<usize, Decoder>) + Send>;

type Decoder = Box<dyn FrameSource>;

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
    pub backend: Backend,
}

pub(super) enum Surface {
    Planes(FrameDesc),
    #[cfg(windows)]
    Shared {
        handle: std::os::windows::io::OwnedHandle,
        luid: String,
        size: (u32, u32),
    },
}

pub(super) struct Opening(mpsc::Receiver<Reply<Surface>>);

impl Opening {
    pub fn finish(self, source: &Source) -> Result<Surface> {
        renderer_result(source, self.0.recv()?)
    }
}

pub(super) struct Pending(mpsc::Receiver<Reply<Option<SourceFrame>>>);

impl Pending {
    pub fn finish(self, source: &Source) -> Result<Option<SourceFrame>> {
        renderer_result(source, self.0.recv()?)
    }

    /// The frame when the request produced one, for callers that ask again
    /// after a failure or a cancel.
    pub fn frame(self) -> Option<SourceFrame> {
        self.0.recv().ok()?.ok().flatten()
    }
}

fn renderer_result<T>(source: &Source, result: Reply<T>) -> Result<T> {
    match result {
        Ok(value) => Ok(value),
        Err(PoolError::Source(message)) => Err(Box::new(super::SourceFailure {
            path: source.path.clone(),
            version: source.version.clone(),
            decode_path: source.decode_path.clone(),
            message,
        })),
        Err(PoolError::Other(message)) => Err(message.into()),
    }
}

impl Pool {
    pub(super) fn width(&self) -> usize {
        self.lanes.len()
    }
    pub(super) fn new(width: usize, backend: Backend) -> Result<Self> {
        let lanes = (0..width)
            .map(|_| Lane::new())
            .collect::<Result<Vec<_>>>()?;
        Ok(Self { lanes, backend })
    }

    fn dispatch<T: Send + 'static>(
        &self,
        lane: usize,
        job: impl FnOnce(&mut HashMap<usize, Decoder>) -> std::result::Result<T, PoolError>
            + Send
            + 'static,
    ) -> Result<mpsc::Receiver<Reply<T>>> {
        let (tx, rx) = mpsc::sync_channel(1);
        self.lanes[lane]
            .tx
            .as_ref()
            .unwrap()
            .send(Box::new(move |decoders| {
                let _ = tx.send(job(decoders));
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
        self.lanes.truncate(width);
        while self.width() < width {
            self.lanes.push(Lane::new()?);
        }
        Ok(())
    }

    pub fn open(&self, clip: &Clip) -> Result<Surface> {
        self.start(clip, None)?.finish(&clip.source)
    }

    pub fn start(&self, clip: &Clip, prepare: Option<(i64, Cancel)>) -> Result<Opening> {
        let slot = clip.slot;
        let source = clip.source.clone();
        let backend = self.backend.clone();
        self.dispatch(slot % self.width(), move |decoders| {
            drop(decoders.remove(&slot));
            if prepare.as_ref().is_some_and(|(_, cancel)| cancel()) {
                return Err("preparation cancelled".into());
            }
            let opened = backend
                .factory
                .open(&source)
                .map_err(|err| PoolError::Source(err.to_string()))?;
            let mut decoder = opened.source;
            let size = match &opened.description {
                FrameSourceDesc::Planes(desc) => desc.size,
                #[cfg(windows)]
                FrameSourceDesc::SharedTexture { size, .. } => *size,
            };
            if size != (source.width, source.height) {
                return Err("decoder size differs from admission".into());
            }
            let surface = match (backend.transport, opened.description) {
                (super::FrameTransport::Planes, FrameSourceDesc::Planes(desc)) => {
                    Surface::Planes(desc)
                }
                #[cfg(windows)]
                (
                    super::FrameTransport::SharedTexture,
                    FrameSourceDesc::SharedTexture {
                        size,
                        handle,
                        adapter_luid,
                    },
                ) => Surface::Shared {
                    handle,
                    luid: adapter_luid,
                    size,
                },
                #[cfg(windows)]
                _ => return Err("frame source transport changed after admission".into()),
            };
            if let Some((us, cancel)) = prepare {
                decoder
                    .frame_at_or_before(us, &*cancel)
                    .map_err(|err| PoolError::Source(err.to_string()))?
                    .ok_or("preparation cancelled")?;
            }
            decoders.insert(slot, decoder);
            Ok(surface)
        })
        .map(Opening)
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
            let frame = decoders
                .get_mut(&slot)
                .ok_or("missing decoder")?
                .frame_at_or_before(us, &*cancel)
                .map_err(|err| PoolError::Source(err.to_string()))?;
            Ok(frame)
        })
        .map(Pending)
    }
}
