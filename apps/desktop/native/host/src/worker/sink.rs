//! One secured copy can await validation. Only publication transfers ownership.

use super::*;
#[cfg(any(windows, target_os = "macos"))]
use std::rc::Rc;

static STRAIGHT: std::sync::LazyLock<[[u8; 256]; 256]> = std::sync::LazyLock::new(|| {
    std::array::from_fn(|a| {
        std::array::from_fn(|c| {
            (c * 255 + a / 2)
                .checked_div(a)
                .map_or(0, |s| u8::try_from(s).unwrap_or(u8::MAX))
        })
    })
});

fn convert_pixels(pixels: &mut [[u8; 4]]) {
    let lookup = &*STRAIGHT;
    for pixel in pixels {
        match pixel {
            [_, _, _, 255] => {}
            [_, _, _, 0] => *pixel = [0; 4],
            [r, g, b, a] => {
                let table = &lookup[usize::from(*a)];
                *r = table[usize::from(*r)];
                *g = table[usize::from(*g)];
                *b = table[usize::from(*b)];
            }
        }
    }
}

fn straight(bytes: &mut [u8]) {
    let (blocks, tail) = bytes.as_chunks_mut::<4>().0.as_chunks_mut::<16>();
    for block in blocks {
        let (all, any) = block
            .iter()
            .fold((255, 0), |(all, any), [_, _, _, a]| (all & a, any | a));
        if all == 255 {
            continue;
        }
        if any == 0 {
            block.fill([0; 4]);
        } else {
            convert_pixels(block)
        }
    }
    if !tail.is_empty() {
        convert_pixels(tail);
    }
}

struct Copy {
    output: e::OutputId,
    started: U,
    completed: U,
    bytes: Vec<u8>,
}

pub(super) struct Sink<'a> {
    desk: &'a Desk,
    generation: Option<(e::OutputSetId, u16)>,
    pending: Option<Copy>,
    #[cfg(any(windows, target_os = "macos"))]
    shared: Vec<Rc<e::SharedOutput>>,
}

impl<'a> Sink<'a> {
    pub fn new(desk: &'a Desk) -> Self {
        Self {
            desk,
            generation: None,
            pending: None,
            #[cfg(any(windows, target_os = "macos"))]
            shared: Vec::new(),
        }
    }

    #[cfg(any(windows, target_os = "macos"))]
    fn drop_imports(&mut self) {
        #[cfg(test)]
        let held: Vec<_> = self.shared.iter().map(Rc::downgrade).collect();
        self.shared.clear();
        #[cfg(test)]
        if !held.is_empty() {
            (self.desk.probe)(Point::ImportsDropped(
                held.iter().all(|w| w.upgrade().is_none()),
            ));
        }
    }
}

fn unbound() -> e::SinkError {
    e::SinkError::Failed("missing output binding".into())
}

impl e::Sink for Sink<'_> {
    type Binding = convert::Binding;
    fn bind(
        &mut self,
        target: &e::Target<'_>,
        set: e::OutputSetId,
        binding: Self::Binding,
    ) -> Result<(), e::SinkError> {
        if self.generation.is_some()
            || binding.count == 0
            || match self.desk.config.mode {
                w::Mode::Inspection => binding.count != 1,
                w::Mode::Viewer => target.format() != e::OutputFormat::Rgba8,
            }
        {
            return Err(unbound());
        }
        #[cfg(any(windows, target_os = "macos"))]
        if self.desk.config.delivery != w::Delivery::Bytes
            && self.desk.config.mode == w::Mode::Viewer
        {
            #[cfg(windows)]
            use std::os::windows::io::AsHandle;
            if binding.handles.len() != usize::from(binding.count) {
                return Err(unbound());
            }
            for (index, handle) in binding.handles.into_iter().enumerate() {
                #[cfg(windows)]
                let bound = e::SharedOutput::bind(target, handle.as_handle());
                #[cfg(target_os = "macos")]
                let bound = handle
                    .surface()
                    .ok_or(e::BindError::Incompatible)
                    .and_then(|storage| e::SharedOutput::bind(target, storage));
                match bound {
                    Ok(output) => self.shared.push(Rc::new(output)),
                    Err(error) => {
                        // The engine calls unbind only after a successful bind.
                        self.drop_imports();
                        return Err(match e::SinkError::from(error) {
                            e::SinkError::Failed(detail) => {
                                e::SinkError::Failed(format!("shared output {index}: {detail}"))
                            }
                            other => other,
                        });
                    }
                }
            }
        }
        self.generation = Some((set, binding.count));
        Ok(())
    }

    fn copy(
        &mut self,
        output: e::OutputId,
        picture: e::Picture<'_>,
        cancel: &e::Cancel,
    ) -> Result<(), e::SinkError> {
        self.pending = None;
        let started = U(self.desk.clock.now_us());
        if self
            .generation
            .is_none_or(|(set, count)| output.set != set || output.index >= count)
        {
            return Err(unbound());
        }
        if cancel.is_cancelled() {
            return Err(e::SinkError::Cancelled);
        }
        let bytes = match self.desk.config.mode {
            #[cfg(any(windows, target_os = "macos"))]
            w::Mode::Viewer if self.desk.config.delivery != w::Delivery::Bytes => {
                let slot = self
                    .shared
                    .get(usize::from(output.index))
                    .ok_or_else(unbound)?;
                slot.write(&picture)?;
                #[cfg(test)]
                (self.desk.probe)(Point::Written);
                vec![]
            }
            w::Mode::Viewer => {
                let mut bytes = picture.read_rgba()?;
                straight(&mut bytes);
                bytes
            }
            w::Mode::Inspection => vec![],
        };
        self.pending = Some(Copy {
            output,
            started,
            completed: U(self.desk.clock.now_us()),
            bytes,
        });
        Ok(())
    }

    fn publish(
        &mut self,
        p: e::PublicationInfo<'_>,
        release: e::Release,
    ) -> Result<(), e::SinkError> {
        let published_us = U(self.desk.clock.now_us());
        #[cfg(test)]
        (self.desk.probe)(Point::Publishing);
        let copy = self
            .pending
            .take()
            .filter(|c| c.output == p.summary.output)
            .ok_or_else(unbound)?;
        let (scope, observation) = {
            let b = self.desk.lock();
            let a = b
                .active
                .as_ref()
                .filter(|a| a.handle.id == p.summary.session)
                .ok_or_else(unbound)?;
            (
                a.scope,
                a.latest.clone().filter(|o| o.epoch.0 == p.summary.epoch),
            )
        };
        let timing = w::Timing {
            copy_started_us: copy.started,
            copy_completed_us: copy.completed,
            published_us,
        };
        let selections = convert::selections(p.selections);
        let publication = convert::publication(p.summary);
        let result = match self.desk.config.mode {
            w::Mode::Inspection => {
                let sent = self.desk.send(w::Inspection {
                    scope,
                    publication,
                    selections,
                    timing,
                    observation,
                });
                release.release();
                sent
            }
            w::Mode::Viewer => {
                // Main can read and release before send returns. Install the
                // capability first and roll back only a refused enqueue.
                self.desk.lock().leases.insert(publication.ticket, release);
                let sent = self.desk.enqueue(
                    w::Picture {
                        inputs: (p.pictures.peak > 0).then(|| w::PictureInputs {
                            drawn: p.pictures.drawn as u32,
                            hits: p.pictures.hits as u32,
                            peak: p.pictures.peak as u32,
                            overflow: p.pictures.overflow,
                            arrivals: std::array::from_fn(|i| {
                                p.pictures.arrivals.get(i).map(|a| w::Arrival {
                                    key: U(a.id.key),
                                    frame: a.id.frame,
                                    first_use: U(a.first_use),
                                    margin: w::I(a.margin),
                                    total_us: U(a.total_us),
                                    upload_us: U(a.upload_us),
                                    file: a.file_us.map(|(wait, read)| w::FileTime {
                                        wait_us: U(wait),
                                        read_us: U(read),
                                    }),
                                })
                            }),
                        }),
                        scope,
                        publication,
                        selections,
                        timing,
                        observation,
                        delivery: self.desk.config.delivery,
                    }
                    .into(),
                    copy.bytes,
                );
                if sent.is_err() {
                    if let Some(lease) = self.desk.lock().leases.remove(&publication.ticket) {
                        lease.release()
                    }
                }
                sent
            }
        };
        result.map_err(|err| e::SinkError::Failed(err.0))?;
        if let Some(a) = self.desk.lock().active.as_mut() {
            a.published = Some(publication)
        }
        Ok(())
    }

    fn unbind(&mut self, _: e::OutputSetId) {
        #[cfg(test)]
        (self.desk.probe)(Point::Unbinding);
        self.pending = None;
        self.generation = None;
        #[cfg(any(windows, target_os = "macos"))]
        self.drop_imports();
        let leases = std::mem::take(&mut self.desk.lock().leases);
        drop(leases);
    }
}

#[cfg(test)]
fn reference(c: u8, a: u8) -> u8 {
    if a == 0 {
        0
    } else {
        (f64::from(c) * 255. / f64::from(a)).round().min(255.) as u8
    }
}

#[test]
fn mixed_alpha_runs_and_short_tails_match_the_reference() {
    let opaque = [201, 88, 121, 255];
    let clear = [211, 51, 100, 0];
    let partial = [13, 4, 128, 127];
    for boundary in [1, 15, 16, 17, 31, 32, 33, 63, 64, 65] {
        for tail in 0..32 {
            let mut pixels = vec![opaque; boundary];
            pixels.push(partial);
            pixels.extend_from_slice(&[clear; 64]);
            pixels.extend_from_slice(&[partial, clear, opaque]);
            pixels.extend_from_slice(&[opaque; 64]);
            pixels.extend_from_slice(&[partial; 32][..tail]);
            let expected: Vec<_> = pixels
                .iter()
                .map(|&[r, g, b, a]| [reference(r, a), reference(g, a), reference(b, a), a])
                .collect();
            straight(pixels.as_flattened_mut());
            assert_eq!(pixels, expected);
        }
    }
}

#[test]
fn straight_alpha_rounds_half_up_and_preserves_every_premultiplied_byte() {
    for a in 0..=u8::MAX {
        for c in 0..=u8::MAX {
            let mut pixel = [c, c, c, a];
            straight(&mut pixel);
            let expected = reference(c, a);
            assert_eq!(pixel, [expected, expected, expected, a]);
            if c <= a {
                assert_eq!(
                    (u32::from(pixel[0]) * u32::from(a) + 127) / 255,
                    u32::from(c)
                )
            }
        }
    }
}
