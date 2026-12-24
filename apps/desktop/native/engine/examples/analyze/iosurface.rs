use super::*;
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString};
use objc2_io_surface::{
    kIOSurfaceBytesPerElement, kIOSurfaceHeight, kIOSurfacePixelFormat, kIOSurfaceWidth,
    IOSurfaceLockOptions, IOSurfaceRef,
};

pub struct Analysis<F> {
    storage: CFRetained<IOSurfaceRef>,
    slot: Option<SharedOutput>,
    consume: F,
}

impl<F> Analysis<F> {
    pub fn new(consume: F) -> Result<Self, String> {
        let values = [
            CFNumber::new_i64(SIZE.0.into()),
            CFNumber::new_i64(SIZE.1.into()),
            CFNumber::new_i32(4),
            CFNumber::new_i32(i32::from_be_bytes(*b"RGBA")),
        ];
        // SAFETY: All four properties take CFNumbers.
        let storage = unsafe {
            let keys = [
                kIOSurfaceWidth,
                kIOSurfaceHeight,
                kIOSurfaceBytesPerElement,
                kIOSurfacePixelFormat,
            ];
            let dict = CFDictionary::<CFString, CFNumber>::from_slices(
                &keys,
                &values.each_ref().map(|v| &**v),
            );
            IOSurfaceRef::new(dict.as_ref()).ok_or("IOSurface allocation failed")?
        };
        Ok(Self {
            storage,
            slot: None,
            consume,
        })
    }
}

impl<F: FnMut(PublicationInfo<'_>, u64) -> Result<(), SinkError>> Sink for Analysis<F> {
    type Binding = MemoryBinding;
    fn bind(
        &mut self,
        target: &Target<'_>,
        _: OutputSetId,
        _: MemoryBinding,
    ) -> Result<(), SinkError> {
        self.slot = Some(SharedOutput::bind(target, self.storage.clone())?);
        Ok(())
    }
    fn copy(&mut self, _: OutputId, picture: Picture<'_>, _: &Cancel) -> Result<(), SinkError> {
        self.slot.as_ref().unwrap().write(&picture)?;
        Ok(())
    }
    fn publish(&mut self, info: PublicationInfo<'_>, release: Release) -> Result<(), SinkError> {
        let mut sum = 0u64;
        let s = &self.storage;
        // SAFETY: The lease excludes writes until the reader unlocks and releases.
        unsafe {
            let flags = IOSurfaceLockOptions::ReadOnly;
            assert_eq!(s.lock(flags, std::ptr::null_mut()), 0);
            for row in 0..s.height() {
                let start = s
                    .base_address()
                    .as_ptr()
                    .cast::<u8>()
                    .add(row * s.bytes_per_row());
                sum += std::slice::from_raw_parts(start, s.width() * 4)
                    .iter()
                    .copied()
                    .map(u64::from)
                    .sum::<u64>();
            }
            assert_eq!(s.unlock(flags, std::ptr::null_mut()), 0);
        }
        release.release();
        (self.consume)(info, sum)
    }
    fn unbind(&mut self, _: OutputSetId) {
        self.slot = None;
    }
}
