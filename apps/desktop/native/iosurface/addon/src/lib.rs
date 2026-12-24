#![cfg(target_os = "macos")]

use napi::{
    bindgen_prelude::{BigInt, Buffer},
    Error, Result,
};
use napi_derive::napi;
use weftcut_iosurface::{Inbox, Pool, Right};

#[napi]
pub struct Channel {
    inbox: Option<Inbox>,
    worker: Option<Right>,
}

#[napi]
impl Channel {
    #[napi(constructor)]
    pub fn new(name: String) -> Result<Self> {
        Ok(Self {
            inbox: Some(Inbox::register(&name).map_err(Error::from_reason)?),
            worker: None,
        })
    }

    #[napi]
    pub fn accept(&mut self, pid: u32) -> Result<()> {
        let inbox = self
            .inbox
            .take()
            .ok_or_else(|| Error::from_reason("closed inbox"))?;
        self.worker = Some(inbox.receive(pid, 0).map_err(Error::from_reason)?);
        Ok(())
    }

    #[napi]
    pub fn close(&mut self) {
        self.inbox = None;
        self.worker = None;
    }
}

#[napi]
pub struct Surfaces(Option<Pool>);

#[napi]
impl Surfaces {
    #[napi(constructor)]
    pub fn new(width: u32, height: u32, count: u16) -> Result<Self> {
        Ok(Self(Some(
            Pool::allocate(width, height, count).map_err(Error::from_reason)?,
        )))
    }

    fn pool(&self) -> Result<&Pool> {
        self.0
            .as_ref()
            .ok_or_else(|| Error::from_reason("closed pool"))
    }

    #[napi]
    pub fn handles(&self) -> Result<Vec<Buffer>> {
        Ok(self
            .pool()?
            .handles()
            .into_iter()
            .map(|bytes| Buffer::from(bytes.to_vec()))
            .collect())
    }

    #[napi]
    pub fn send(&self, channel: &Channel, ids: Vec<BigInt>) -> Result<()> {
        let worker = channel
            .worker
            .as_ref()
            .ok_or_else(|| Error::from_reason("missing worker"))?;
        let reservations = ids
            .iter()
            .map(|id| match id.get_u64() {
                (false, value, true) => Ok(value),
                _ => Err(Error::from_reason("invalid reservation")),
            })
            .collect::<Result<Vec<_>>>()?;
        self.pool()?
            .send(worker, &reservations)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn close(&mut self) {
        self.0 = None;
    }
}
