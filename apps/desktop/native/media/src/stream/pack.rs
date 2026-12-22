//! Copy-back and full-resolution packing for a selected frame.

use super::*;
use crate::software::configured_sws;
use ffmpeg_next::software::scaling::{context::Context, flag::Flags};

pub(super) fn transfer(src: &VideoFrame) -> Result<VideoFrame, Error> {
    let mut dst = empty_frame(Operation::Transfer)?;
    // SAFETY: a retained decoder hardware frame and a clean, exclusive
    // destination. FFmpeg chooses and allocates the transfer format.
    let transfer = |dst: &mut VideoFrame| unsafe {
        ffs::av_hwframe_transfer_data(dst.as_mut_ptr(), src.as_ptr(), 0)
    };
    #[cfg(test)]
    let transfer = |dst: &mut VideoFrame| {
        if let Some(e) = tests::intercept(tests::Call::Transfer, None) {
            return i32::from(e);
        }
        if let Some(copy) = tests::COPY_BACK.take() {
            *dst = copy;
            return 0;
        }
        transfer(dst)
    };
    let result = transfer(&mut dst);
    if result < 0 {
        return Err(Error::av(
            Operation::Transfer,
            Kind::Surface,
            AvError::from(result),
        ));
    }
    if (dst.width(), dst.height()) != (src.width(), src.height()) {
        return Err(Error::failed(
            Operation::Transfer,
            Kind::Descriptor,
            "copy-back extent changed",
        ));
    }
    Ok(dst)
}

pub(super) struct Packer {
    pub(super) format: SwOutFormat,
    color: PlaneColor,
    conversion: Scaler,
    planar_10: Scaler,
}

#[derive(Default)]
struct Scaler {
    cache: Option<(Context, VideoFrame)>,
}

impl Packer {
    pub(super) fn new(format: SwOutFormat, color: PlaneColor) -> Self {
        Self {
            format,
            color,
            conversion: Scaler::default(),
            planar_10: Scaler::default(),
        }
    }

    pub(super) fn pack(&mut self, src: &VideoFrame) -> Result<Vec<u8>, Error> {
        let (w, h) = (src.width(), src.height());
        if w == 0 || h == 0 || w % 2 != 0 || h % 2 != 0 {
            return Err(Error::failed(
                Operation::Convert,
                Kind::Descriptor,
                "expected even, positive plane dimensions",
            ));
        }
        let dst = match self.format {
            SwOutFormat::Nv12 => Pixel::NV12,
            SwOutFormat::I420p10 => Pixel::YUV420P10LE,
        };
        if src.format() == dst {
            return packed(src);
        }
        // swscale rounds P010 directly to NV12 differently from planar
        // 10-bit input. Unpack losslessly before the software decoder's
        // depth reduction so both paths deliver the same samples.
        let src = if src.format() == Pixel::P010LE && dst == Pixel::NV12 {
            self.planar_10.scale(src, Pixel::YUV420P10LE, self.color)?
        } else {
            src
        };
        packed(self.conversion.scale(src, dst, self.color)?)
    }
}

impl Scaler {
    fn scale(
        &mut self,
        src: &VideoFrame,
        dst: Pixel,
        color: PlaneColor,
    ) -> Result<&VideoFrame, Error> {
        let (w, h) = (src.width(), src.height());
        let input = (src.format(), w, h);
        let reuse = self.cache.as_ref().is_some_and(|(s, _)| {
            (s.input().format, s.input().width, s.input().height) == input
                && s.output().format == dst
        });
        let (scaler, scratch) = match (reuse, &mut self.cache) {
            (true, Some(pair)) => pair,
            (_, slot) => {
                let create = || configured_sws(input, (dst, w, h), color, Flags::BILINEAR);
                #[cfg(test)]
                let create =
                    || tests::intercept(tests::Call::Scaler, None).map_or_else(create, Err);
                let (scaler, status) =
                    create().map_err(|e| Error::av(Operation::Convert, Kind::Negotiation, e))?;
                #[cfg(test)]
                let status = tests::intercept(tests::Call::Colour, None).map_or(status, i32::from);
                if status < 0 {
                    return Err(convert(AvError::from(status)));
                }
                let mut frame = empty_frame(Operation::Convert)?;
                frame.set_format(dst);
                frame.set_width(w);
                frame.set_height(h);
                // SAFETY: fresh destination with format and dimensions set.
                let result = unsafe { ffs::av_frame_get_buffer(frame.as_mut_ptr(), 0) };
                if result < 0 {
                    return Err(convert(AvError::from(result)));
                }
                slot.insert((scaler, frame))
            }
        };
        // SAFETY: the scaler matches both frames. The input owns a complete
        // slice and scratch is exclusively held across the write.
        let mut scale = || unsafe {
            let src = &*src.as_ptr();
            let out = &mut *scratch.as_mut_ptr();
            ffs::sws_scale(
                scaler.as_mut_ptr(),
                src.data.as_ptr().cast(),
                src.linesize.as_ptr(),
                0,
                src.height,
                out.data.as_ptr(),
                out.linesize.as_ptr(),
            )
        };
        #[cfg(test)]
        let mut scale =
            || tests::intercept(tests::Call::Scale, None).map_or_else(&mut scale, i32::from);
        let rows = scale();
        #[cfg(test)]
        let rows = tests::SCALE_ROWS.take().unwrap_or(rows);
        if rows < 0 {
            return Err(convert(AvError::from(rows)));
        }
        if u32::try_from(rows) != Ok(h) {
            return Err(Error::failed(
                Operation::Convert,
                Kind::Decode,
                "incomplete scaled picture",
            ));
        }
        Ok(scratch)
    }
}

fn convert(e: AvError) -> Error {
    Error::av(Operation::Convert, Kind::Decode, e)
}

fn packed(frame: &VideoFrame) -> Result<Vec<u8>, Error> {
    #[cfg(test)]
    tests::intercept(tests::Call::Pack, None);
    let format = frame.format().into();
    // SAFETY: the retained CPU frame supplies live planes with signed strides.
    // Alignment one computes and copies the same tight layout. Only bytes
    // reported written by FFmpeg are exposed to Rust.
    unsafe {
        let raw = &*frame.as_ptr();
        let size = ffs::av_image_get_buffer_size(format, raw.width, raw.height, 1);
        if size < 0 {
            return Err(convert(AvError::from(size)));
        }
        let mut data = Vec::with_capacity(size as usize);
        let written = ffs::av_image_copy_to_buffer(
            data.as_mut_ptr(),
            size,
            raw.data.as_ptr().cast(),
            raw.linesize.as_ptr(),
            format,
            raw.width,
            raw.height,
            1,
        );
        if written < 0 {
            return Err(convert(AvError::from(written)));
        }
        if written != size {
            return Err(Error::failed(
                Operation::Convert,
                Kind::Descriptor,
                "incomplete packed picture",
            ));
        }
        data.set_len(size as usize);
        Ok(data)
    }
}
