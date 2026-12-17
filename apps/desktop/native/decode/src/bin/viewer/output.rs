//! Electron consumes one completed picture per acknowledged ticket.

use super::Result;
use serde_json::{json, Value};
use std::io::{self, Write};
use weftcut_native_decode::video::{Picture, Renderer};

pub(super) enum Output {
    Rgba,
    #[cfg(windows)]
    Shared(weftcut_native_decode::video::SharedOutput),
}

impl Output {
    pub(super) fn new(_renderer: &Renderer<'_>, _grant: &Value) -> Result<Self> {
        #[cfg(windows)]
        if let Some(slot) = _grant.get("viewer") {
            use std::os::windows::io::AsHandle;
            use weftcut_native_decode::video::SharedOutput;
            let handle = viewer_handle(slot)?;
            return Ok(Self::Shared(SharedOutput::bind(
                _renderer,
                handle.as_handle(),
            )?));
        }
        Ok(Self::Rgba)
    }

    pub(super) fn send(&self, picture: &Picture<'_>, epoch: u64, ticket: u64) -> Result<()> {
        let mut header = json!({"type":"picture","epoch":epoch,"ticket":ticket,"positionUs":picture.position_us});
        #[cfg(windows)]
        if let Self::Shared(slot) = self {
            slot.write(picture)?;
            return super::send(header);
        }
        let mut pixels = picture.read_rgba()?;
        straighten(&mut pixels);
        header["bytes"] = json!(pixels.len());
        let mut output = io::stdout().lock();
        writeln!(output, "{header}")?;
        output.write_all(&pixels)?;
        Ok(output.flush()?)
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
fn viewer_handle(slot: &serde_json::Value) -> Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows::Win32::{
        Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE},
        System::Threading::{GetCurrentProcess, OpenProcess, PROCESS_DUP_HANDLE},
    };
    let pid = serde_json::from_value(slot["pid"].clone())?;
    let raw: usize = slot["handle"].as_str().ok_or("missing handle")?.parse()?;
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
