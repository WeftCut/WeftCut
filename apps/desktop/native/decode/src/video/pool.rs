use super::{copy::CopyDecoder, Backend, Cancel, Result};
use std::collections::HashMap;
use std::sync::mpsc;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use weftcut_video::Clip;

type Reply<T> = std::result::Result<T, String>;
type Work = Box<dyn FnOnce(&mut HashMap<usize, Decoder>) + Send>;

pub(super) struct Decoded {
    pub pts: i64,
    pub rgba: Option<Arc<Vec<u8>>>,
}

enum Decoder {
    Copy(Box<CopyDecoder>),
    #[cfg(windows)]
    Shared(Box<super::shared::SharedDecoder>),
}

impl Decoder {
    fn advance(&mut self, us: i64, cancelled: Cancel) -> Result<Option<Decoded>> {
        match self {
            Self::Copy(decoder) => decoder.advance(us, cancelled),
            #[cfg(windows)]
            Self::Shared(decoder) => Ok(decoder
                .advance(us, cancelled)?
                .map(|pts| Decoded { pts, rgba: None })),
        }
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
    pub backend: Backend,
}

pub(super) enum Surface {
    Copy,
    #[cfg(windows)]
    Shared {
        handle: std::os::windows::io::OwnedHandle,
        luid: String,
    },
}

pub(super) type Opening = mpsc::Receiver<Reply<Surface>>;

pub(super) struct Pending(mpsc::Receiver<Reply<Option<Decoded>>>);

impl Pending {
    pub fn finish(self) -> Result<Option<Decoded>> {
        self.0.recv()?.map_err(Into::into)
    }
}

impl Pool {
    pub(super) fn width(&self) -> usize {
        self.lanes.len()
    }
    pub(super) fn new(width: usize, backend: Backend) -> Result<Self> {
        if width == 0 {
            return Err("missing decode capacity".into());
        }
        let lanes = (0..width)
            .map(|_| Lane::new())
            .collect::<Result<Vec<_>>>()?;
        Ok(Self { lanes, backend })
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
        let backend = self.backend.clone();
        self.dispatch(slot % self.width(), move |decoders| {
            drop(decoders.remove(&slot));
            if prepare.as_ref().is_some_and(|(_, cancel)| cancel()) {
                return Err("preparation cancelled".into());
            }
            let (mut decoder, surface) = match backend {
                Backend::Copy(accel) => (
                    Decoder::Copy(Box::new(CopyDecoder::open(&source, accel)?)),
                    Surface::Copy,
                ),
                #[cfg(windows)]
                Backend::Shared => {
                    let (decoder, surface) = super::shared::SharedDecoder::open(&source)?;
                    (Decoder::Shared(Box::new(decoder)), surface)
                }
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
