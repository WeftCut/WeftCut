//! Electron consumes one completed picture per acknowledged ticket.

use super::Result;
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    sync::{Arc, Mutex},
};
use weftcut_color::Alpha;
use weftcut_engine::{
    serve::Sink,
    video::{Picture, Renderer},
};

pub(super) enum Output {
    Rgba,
    #[cfg(windows)]
    Shared(Vec<weftcut_engine::video::SharedOutput>),
}

impl Output {
    pub(super) fn new(_renderer: &Renderer<'_>, _grant: &Value) -> Result<Self> {
        #[cfg(windows)]
        if let Some(viewer) = _grant.get("viewer") {
            use std::os::windows::io::AsHandle;
            use weftcut_engine::video::SharedOutput;
            let handles = viewer["handles"]
                .as_array()
                .ok_or("missing viewer handles")?;
            return Ok(Self::Shared(
                handles
                    .iter()
                    .map(|handle_value| {
                        let handle = viewer_handle(viewer, handle_value)?;
                        Ok(SharedOutput::bind(_renderer, handle.as_handle())?)
                    })
                    .collect::<Result<Vec<_>>>()?,
            ));
        }
        Ok(Self::Rgba)
    }

    pub(super) fn send(
        &self,
        picture: &Picture<'_>,
        epoch: u64,
        ticket: u64,
        _slot: usize,
    ) -> Result<()> {
        let mut header = json!({"type":"picture","epoch":epoch,"ticket":ticket,"positionUs":picture.position_us});
        #[cfg(windows)]
        if let Self::Shared(slots) = self {
            slots
                .get(_slot)
                .ok_or("missing viewer output")?
                .write(picture)?;
            header["slot"] = json!(_slot);
            return super::send(header);
        }
        let mut pixels = picture.read_rgba()?;
        if picture.color().alpha == Alpha::Premultiplied {
            straighten(&mut pixels);
        }
        header["bytes"] = json!(pixels.len());
        let mut output = io::stdout().lock();
        writeln!(output, "{header}")?;
        output.write_all(&pixels)?;
        Ok(output.flush()?)
    }
}

pub(super) struct OutputSink {
    grant: Arc<Mutex<super::GrantState>>,
    size: Option<(u32, u32)>,
    output: Option<Output>,
}

impl OutputSink {
    pub(super) fn new(grant: Arc<Mutex<super::GrantState>>) -> Self {
        Self {
            grant,
            size: None,
            output: None,
        }
    }
}

impl Sink for OutputSink {
    fn opened(&mut self, renderer: &Renderer<'_>) -> Result<()> {
        let grant = self.grant.lock().unwrap();
        let size = grant.size.ok_or("missing output size")?;
        if self.output.is_none() || self.size != Some(size) || grant.packet.get("viewer").is_some()
        {
            self.output = Some(Output::new(renderer, &grant.packet)?);
            self.size = Some(size);
        }
        Ok(())
    }

    fn outputs(&self) -> usize {
        match self.output.as_ref() {
            #[cfg(windows)]
            Some(Output::Shared(slots)) => slots.len(),
            _ => 1,
        }
    }

    fn picture(
        &mut self,
        picture: &Picture<'_>,
        epoch: u64,
        ticket: u64,
        output: usize,
    ) -> Result<()> {
        self.output
            .as_ref()
            .ok_or("renderer was not opened")?
            .send(picture, epoch, ticket, output)
    }
}

// ImageData consumes straight RGBA. Shared textures keep the GPU's premultiplication.
fn straighten(pixels: &mut [u8]) {
    for pixel in pixels.as_chunks_mut::<4>().0 {
        let a = u32::from(pixel[3]);
        if a != 255 && a != 0 {
            for channel in &mut pixel[..3] {
                *channel = ((u32::from(*channel) * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
}

#[cfg(windows)]
fn viewer_handle(
    viewer: &serde_json::Value,
    handle: &serde_json::Value,
) -> Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows::Win32::{
        Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE},
        System::Threading::{GetCurrentProcess, OpenProcess, PROCESS_DUP_HANDLE},
    };
    let pid = serde_json::from_value(viewer["pid"].clone())?;
    let raw: usize = handle.as_str().ok_or("missing handle")?.parse()?;
    // SAFETY: Main holds the texture through worker exit. Both newly opened
    // handles are owned locally. The source handle stays with the sender.
    unsafe {
        let parent = OwnedHandle::from_raw_handle(OpenProcess(PROCESS_DUP_HANDLE, false, pid)?.0);
        let mut local = HANDLE::default();
        DuplicateHandle(
            HANDLE(parent.as_raw_handle()),
            HANDLE(raw as _),
            GetCurrentProcess(),
            &mut local,
            0,
            false,
            DUPLICATE_SAME_ACCESS,
        )?;
        Ok(OwnedHandle::from_raw_handle(local.0))
    }
}

#[test]
fn only_the_image_data_copy_needs_straight_alpha() {
    let mut pixels = [32, 64, 128, 128, 0, 0, 0, 0, 32, 64, 128, 255];
    straighten(&mut pixels);
    assert_eq!(pixels, [64, 128, 255, 128, 0, 0, 0, 0, 32, 64, 128, 255]);
}
