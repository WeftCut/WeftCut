//! Lifetime of the input and its interrupt callback.

use super::*;
use ffmpeg_next::{format::context::Input, media::Type};
use std::{
    ffi::{c_void, CStr},
    ptr,
    sync::Mutex,
};

#[derive(Default)]
struct Interrupt {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    active: Option<Cancel>,
    interrupted: bool,
}

unsafe extern "C" fn poll(opaque: *mut c_void) -> i32 {
    // SAFETY: the callback's Arc allocation is held through close, including
    // open/probe failures. Only the mutex-protected state changes.
    let interrupt = unsafe { &*opaque.cast::<Interrupt>() };
    let Ok(mut state) = interrupt.state.lock() else {
        return 1;
    };
    let Some(active) = &state.active else {
        return 1;
    };
    let stop = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| active())).unwrap_or(true);
    state.interrupted |= stop;
    i32::from(state.interrupted)
}

impl Interrupt {
    fn run<T>(
        &self,
        op: Operation,
        cancel: &Cancel,
        call: impl FnOnce() -> Result<T, AvError>,
    ) -> Result<T, Error> {
        check(cancel)?;
        *self.state.lock().unwrap_or_else(|e| e.into_inner()) = State {
            active: Some(cancel.clone()),
            interrupted: false,
        };
        let result = call();
        let state = std::mem::take(&mut *self.state.lock().unwrap_or_else(|e| e.into_inner()));
        // A cut-short read can look like corrupt input, EPERM, EOF or even
        // success to a demuxer. Only the callback can attest to the abort.
        if state.interrupted {
            return Err(Error::Interrupted {
                needs_seek: matches!(op, Operation::Seek | Operation::Read),
            });
        }
        match result {
            Ok(value) => Ok(value),
            Err(e) => {
                let kind = match e {
                    AvError::InvalidData | AvError::Eof | AvError::StreamNotFound => Kind::Decode,
                    AvError::DecoderNotFound | AvError::DemuxerNotFound => Kind::Negotiation,
                    _ => Kind::Io,
                };
                Err(Error::av(op, kind, e))
            }
        }
    }
}

pub(super) struct Demux {
    // Field order closes the input before releasing the callback. Stream
    // parameters borrow the input's destructor and must never escape.
    pub(super) context: Input,
    interrupt: Arc<Interrupt>,
    pub(super) needs_reopen: bool,
}

impl Demux {
    pub(super) fn open(path: &CStr, cancel: &Cancel) -> Result<Self, Error> {
        let interrupt = Arc::new(Interrupt::default());
        let input = interrupt.run(Operation::Open, cancel, || {
            // SAFETY: FFmpeg frees the allocated context on failed open.
            // Success immediately transfers ownership to Input. The path and
            // interrupt state live through the call and the latter through close.
            unsafe {
                let mut ctx = ffs::avformat_alloc_context();
                if ctx.is_null() {
                    return Err(AvError::Other {
                        errno: ffmpeg_next::error::ENOMEM,
                    });
                }
                (*ctx).interrupt_callback = ffs::AVIOInterruptCB {
                    callback: Some(poll),
                    opaque: Arc::as_ptr(&interrupt).cast_mut().cast(),
                };
                #[cfg(test)]
                tests::intercept(
                    tests::Call::Io(Operation::Open),
                    Some((*ctx).interrupt_callback),
                );
                status(ffs::avformat_open_input(
                    &mut ctx,
                    path.as_ptr(),
                    ptr::null(),
                    ptr::null_mut(),
                ))?;
                Ok(Input::wrap(ctx))
            }
        })?;
        let mut demux = Self {
            context: input,
            interrupt,
            needs_reopen: false,
        };
        demux.io(Operation::Probe, cancel, |input| {
            // SAFETY: exclusive open input, no per-stream option dictionaries.
            status(unsafe { ffs::avformat_find_stream_info(input.as_mut_ptr(), ptr::null_mut()) })
        })?;
        Ok(demux)
    }

    pub(super) fn video(&self) -> Result<ffmpeg_next::Stream<'_>, Error> {
        self.context
            .streams()
            .best(Type::Video)
            .ok_or_else(|| Error::av(Operation::Probe, Kind::Decode, AvError::StreamNotFound))
    }

    fn io(
        &mut self,
        op: Operation,
        cancel: &Cancel,
        call: impl FnOnce(&mut Input) -> Result<(), AvError>,
    ) -> Result<bool, Error> {
        let input = &mut self.context;
        self.interrupt
            .run(op, cancel, || {
                #[cfg(test)]
                // SAFETY: copy the installed callback while its input is borrowed.
                let call = |input: &mut Input| {
                    tests::intercept(
                        tests::Call::Io(op),
                        Some(unsafe { (*input.as_ptr()).interrupt_callback }),
                    )
                    .map_or_else(|| call(input), Err)
                };
                let result = call(input);
                if result == Err(AvError::Eof) && op == Operation::Read {
                    // SAFETY: the open context owns its optional AVIOContext.
                    // A demuxer can report EOF for an underlying I/O error.
                    if let Some(io) = unsafe { (*input.as_ptr()).pb.as_ref() } {
                        if io.error < 0 && io.error != ffs::AVERROR_EOF {
                            return Err(AvError::from(io.error));
                        }
                    }
                    Ok(false)
                } else {
                    result.map(|()| true)
                }
            })
            .inspect_err(|e| {
                if matches!(e, Error::Interrupted { needs_seek: true }) {
                    self.needs_reopen = true;
                }
            })
    }

    pub(super) fn read(&mut self, packet: &mut Packet, cancel: &Cancel) -> Result<bool, Error> {
        self.io(Operation::Read, cancel, |input| {
            #[cfg(test)]
            if tests::FOREIGN_PACKET.take() {
                packet.set_stream(1);
                return Ok(());
            }
            packet.read(input)
        })
    }

    pub(super) fn seek(&mut self, index: usize, ticks: i64, cancel: &Cancel) -> Result<(), Error> {
        let index = i32::try_from(index).map_err(|_| unverified())?;
        self.io(Operation::Seek, cancel, |input| {
            #[cfg(test)]
            tests::intercept(tests::Call::SeekTicks(ticks), None);
            // SAFETY: exclusive open input and its selected stream index.
            status(unsafe {
                ffs::av_seek_frame(input.as_mut_ptr(), index, ticks, ffs::AVSEEK_FLAG_BACKWARD)
            })
        })?;
        Ok(())
    }
}

fn status(code: i32) -> Result<(), AvError> {
    if code < 0 {
        Err(AvError::from(code))
    } else {
        Ok(())
    }
}
