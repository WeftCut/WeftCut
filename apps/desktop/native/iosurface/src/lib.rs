//! Launch-local Mach rights and main-owned RGBA IOSurfaces.
#![cfg(target_os = "macos")]

mod mach;
pub use mach::{Inbox, Parent, Right, MAX_OUTPUTS};
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString};
use objc2_io_surface::{
    kIOSurfaceBytesPerElement, kIOSurfaceHeight, kIOSurfacePixelFormat, kIOSurfaceWidth,
    IOSurfaceRef,
};

pub struct Pool(Vec<CFRetained<IOSurfaceRef>>);

impl Pool {
    pub fn allocate(width: u32, height: u32, count: u16) -> Result<Self, String> {
        if width == 0 || height == 0 || count == 0 {
            return Err("empty IOSurface pool".into());
        }
        if count > MAX_OUTPUTS {
            return Err(format!(
                "Mach grant limit exceeded (maximum {MAX_OUTPUTS} outputs)"
            ));
        }
        let values = [
            CFNumber::new_i64(width.into()),
            CFNumber::new_i64(height.into()),
            CFNumber::new_i32(4),
            CFNumber::new_i32(i32::from_be_bytes(*b"RGBA")),
        ];
        // SAFETY: All four IOSurface keys accept CFNumbers retained by the dictionary.
        let keys = unsafe {
            [
                kIOSurfaceWidth,
                kIOSurfaceHeight,
                kIOSurfaceBytesPerElement,
                kIOSurfacePixelFormat,
            ]
        };
        let dict = CFDictionary::<CFString, CFNumber>::from_slices(
            &keys,
            &values.each_ref().map(|v| &**v),
        );
        (0..count)
            .map(|_| {
                // SAFETY: The dictionary describes one packed plane with no external storage.
                unsafe { IOSurfaceRef::new(dict.as_ref()) }
                    .ok_or_else(|| "IOSurface allocation failed".into())
            })
            .collect::<Result<_, _>>()
            .map(Self)
    }

    pub fn handles(&self) -> Vec<[u8; size_of::<usize>()]> {
        self.0
            .iter()
            .map(|s| (CFRetained::as_ptr(s).as_ptr() as usize).to_ne_bytes())
            .collect()
    }

    pub fn send(&self, worker: &Right, reservations: &[u64]) -> Result<(), String> {
        if reservations.len() != self.0.len() {
            return Err("reservation count mismatch".into());
        }
        if reservations.contains(&0) {
            return Err("zero IOSurface reservation".into());
        }
        for (surface, id) in self.0.iter().zip(reservations) {
            worker.send_surface(surface, *id)?;
        }
        Ok(())
    }

    pub fn surface(&self, index: usize) -> &IOSurfaceRef {
        &self.0[index]
    }
}
