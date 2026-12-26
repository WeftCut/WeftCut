//! Picture requests belong to the scene. The compositor alone owns resident textures.
use super::*;
use std::{collections::BTreeMap, time::Instant};

// A demand can survive several window moves before the texture arrives.
struct Pending {
    issued: Instant,
    first_use: u64,
    input: Input,
}

enum Input {
    Waiting(Cell<PictureResponse>),
    // A candidate can validate its opening frame before it has a device target.
    Received(Arc<Vec<u8>>, Option<PictureRead>),
}

#[derive(Default)]
pub(super) struct Pictures {
    pending: BTreeMap<PictureId, Pending>,
    pub(super) stats: PictureStats,
    opening: Option<u64>,
    position: Option<playback::Request>,
}

impl Pictures {
    pub(super) fn new(snapshot: &Snapshot) -> Self {
        let mut inputs = Self::default();
        if !snapshot.pictures().is_empty() {
            inputs.stats.arrivals.reserve_exact(ARRIVAL_LIMIT);
        }
        inputs
    }

    pub(super) fn withdraw(
        &mut self,
        governor: &mut impl Governor,
        keep: impl Fn(PictureId) -> bool,
    ) {
        self.pending.retain(|&key, pending| {
            if keep(key) {
                return true;
            }
            if let Input::Waiting(cell) = &mut pending.input {
                if let Some((id, None)) = cell.withdraw() {
                    governor.withdrawn(id);
                }
            }
            false
        });
    }

    fn receive(&mut self, snapshot: &Snapshot) -> Result<(), EndReason> {
        for (&key, Pending { input, .. }) in &mut self.pending {
            let Input::Waiting(cell) = input else {
                continue;
            };
            let Poll::Ready(answer) = cell.take() else {
                continue;
            };
            let failure = |reason| {
                EndReason::Refused(Refusal::Picture {
                    key: key.key,
                    reason,
                })
            };
            let (pixels, read) = match answer? {
                PictureResponse::Answer(result, read) => (result.map_err(failure)?, read),
                PictureResponse::Absent => return Err(EndReason::Refused(Refusal::Absent(key))),
            };
            snapshot.pictures()[&key.key]
                .validate(pixels.len())
                .map_err(|e| failure(format!("{e:?}")))?;
            *input = Input::Received(pixels, read);
        }
        Ok(())
    }
}

impl<R: Renderer, B: OutputBinding> Scene<R, B> {
    fn request_pictures(
        &mut self,
        index: u64,
        previous: Option<&Self>,
        serial: &mut Serial,
        bell: &Arc<Bell>,
        governor: &mut impl Governor,
    ) -> Result<(), EndReason> {
        let plans = self.stage.snapshot.pictures();
        let window = if previous.is_some() {
            PictureWindow::default()
        } else {
            self.stage.policy.pictures
        };
        let needs = self.stage.snapshot.picture_needs(index, window.lead);
        let resident = if let Some(old) = previous {
            let target = old.renderer.as_ref().ok_or(INVALID)?.target();
            target
                .surface()
                .map_err(|_| INVALID)?
                .gpu
                .stills()
                .pictures()
        } else {
            let surface = self
                .renderer
                .as_mut()
                .and_then(Renderer::surface)
                .ok_or(INVALID)?;
            let wanted = self.stage.snapshot.resident_pictures(index, window);
            surface.graphics.render(
                surface
                    .gpu
                    .retain_pictures(|id| wanted.contains(&id), surface.gpu_timeout()),
            )?;
            surface.gpu.stills().pictures()
        };
        let needed = |id: PictureId| {
            !resident.get(&id).is_some_and(|s| {
                let t = s.texture();
                (t.width(), t.height()) == plans[&id.key].extent
            })
        };
        let stats = &mut self.pictures.stats;
        stats.drawn = 0;
        stats.hits = 0;
        stats.peak = stats.peak.max(resident.len());
        for (&id, &first) in &needs {
            if first == index {
                stats.drawn += 1;
                stats.hits += usize::from(!needed(id));
            }
        }
        self.pictures
            .withdraw(governor, |id| needs.contains_key(&id) && needed(id));
        let mut missing: Vec<_> = needs
            .into_iter()
            .filter(|&(id, _)| needed(id) && !self.pictures.pending.contains_key(&id))
            .collect();
        missing.sort_by_key(|&(_, first)| first);
        for (id, first_use) in missing {
            let plan = &plans[&id.key];
            let mut cell = Cell::default();
            let issued = Instant::now();
            let reply = cell.issue(serial.admission()?, bell.clone());
            self.pictures.pending.insert(
                id,
                Pending {
                    issued,
                    first_use,
                    input: Input::Waiting(cell),
                },
            );
            governor.picture(
                PictureDemand {
                    session: self.scope.id,
                    first_use,
                    id,
                    logical: plan.logical,
                    extent: plan.extent,
                },
                PictureReply(reply),
            );
        }
        Ok(())
    }

    // A failed opening draw must not displace a usable renderer. Recheck
    // transfers on every wake because the old scene can still play or seek.
    pub(super) fn prepare_replacement(
        &mut self,
        old: &Self,
        serial: &mut Serial,
        bell: &Arc<Bell>,
        governor: &mut impl Governor,
    ) -> Result<bool, EndReason> {
        if self.stage.snapshot.pictures().is_empty() {
            return Ok(true);
        }
        let position = self
            .scope
            .signals
            .latest()
            .map(|o| o.audible_us)
            .or_else(|| old.last_request.map(|r| r.frame.position_us))
            .unwrap_or_default();
        let index = self.stage.snapshot.grid().nearest(position).index;
        self.pictures.opening = Some(index);
        self.request_pictures(index, Some(old), serial, bell, governor)?;
        self.pictures.receive(&self.stage.snapshot)?;
        Ok(self
            .pictures
            .pending
            .values()
            .all(|v| matches!(v.input, Input::Received(..))))
    }

    pub(super) fn retain_pictures(&self, stills: &mut weftcut_video::compositor::Stills) {
        let plans = self.stage.snapshot.pictures();
        let index = self.pictures.opening.unwrap_or_default();
        let wanted = self
            .stage
            .snapshot
            .resident_pictures(index, self.stage.policy.pictures);
        stills
            .retain_pictures(|id, extent| wanted.contains(&id) && plans[&id.key].extent == extent);
    }

    pub(super) fn move_pictures(
        &mut self,
        request: &playback::Request,
        serial: &mut Serial,
        bell: &Arc<Bell>,
        governor: &mut impl Governor,
    ) -> Result<(), EndReason> {
        let plans = self.stage.snapshot.pictures();
        if plans.is_empty() {
            return Ok(());
        }
        self.pictures.position = Some(request.clone());
        self.request_pictures(request.frame.index, None, serial, bell, governor)
    }

    pub(super) fn upload_pictures(
        &mut self,
        governor: &mut impl Governor,
    ) -> Result<bool, EndReason> {
        if self.pictures.pending.is_empty() {
            return Ok(true);
        }
        if self
            .pictures
            .position
            .as_ref()
            .is_some_and(playback::Request::interrupted)
        {
            self.pictures.withdraw(governor, |_| false);
            return Ok(false);
        }
        let index = self
            .pictures
            .position
            .as_ref()
            .map(|r| r.frame.index)
            .or(self.pictures.opening)
            .ok_or(INVALID)?;
        let snapshot = &self.stage.snapshot;
        self.pictures.receive(snapshot)?;
        let surface = self
            .renderer
            .as_mut()
            .and_then(Renderer::surface)
            .ok_or(INVALID)?;
        for (key, pending) in self
            .pictures
            .pending
            .extract_if(.., |_, v| matches!(v.input, Input::Received(..)))
        {
            let Input::Received(pixels, read) = pending.input else {
                unreachable!()
            };
            let plan = &snapshot.pictures()[&key.key];
            let start = Instant::now();
            surface.graphics.render(surface.gpu.upload_picture(
                key,
                plan,
                &pixels,
                surface.gpu_timeout(),
            ))?;
            #[cfg(test)]
            assert_picture_quote(
                snapshot,
                surface.gpu.stills().pictures().iter(),
                surface.gpu.picture_uploads(),
            );
            let stats = &mut self.pictures.stats;
            stats.peak = stats.peak.max(surface.gpu.stills().pictures().len());
            if let Some(read) = read {
                let end = Instant::now();
                // The dispatched index can stay frozen throughout a blocking read.
                let now = self.session.predicted_us().unwrap_or_default();
                let current = snapshot
                    .grid()
                    .nearest(i64::try_from(now).unwrap_or(i64::MAX))
                    .index;
                let us = |a: Instant, b: Instant| b.duration_since(a).as_micros() as u64;
                if stats.arrivals.len() == ARRIVAL_LIMIT {
                    stats.overflow = true;
                } else {
                    stats.arrivals.push(PictureArrival {
                        id: key,
                        first_use: pending.first_use,
                        margin: pending.first_use as i64 - current as i64,
                        total_us: us(pending.issued, end),
                        file_us: read.file.map(|(a, b)| (us(pending.issued, a), us(a, b))),
                        upload_us: us(start, end),
                    });
                }
            }
        }
        let ready = self.pictures.pending.keys().all(|key| {
            !snapshot.pictures()[&key.key]
                .resident(index, PictureWindow::default())
                .any(|id| id == *key)
        });
        Ok(ready)
    }
}

#[cfg(test)]
fn assert_picture_quote<'a>(
    snapshot: &Snapshot,
    held: impl Iterator<Item = (&'a PictureId, &'a weftcut_video::compositor::Sample)>,
    uploads: &[u64],
) {
    assert!(uploads.len() <= weftcut_video::MAX_PICTURE_UPLOADS);
    let mut bytes: u64 = uploads.iter().sum();
    for (key, sample) in held {
        let t = sample.texture();
        assert_eq!(
            (t.width(), t.height()),
            snapshot.pictures()[&key.key].extent
        );
        bytes += u64::from(t.width())
            * u64::from(t.height())
            * u64::from(t.format().block_copy_size(None).unwrap());
    }
    assert!(bytes <= snapshot.demand().picture_bytes);
}

#[cfg(test)]
impl Driver<Video, MemoryBinding> {
    pub(crate) fn resident_pictures(&self) -> Vec<u64> {
        self.resident_ids().iter().map(|id| id.key).collect()
    }
    pub(crate) fn resident_ids(&self) -> Vec<PictureId> {
        let mut keys = vec![];
        for scene in self.current.iter().chain(&self.candidate) {
            let live = scene
                .renderer
                .as_ref()
                .and_then(|r| r.target().surface().ok());
            let held = scene
                .handover
                .stills
                .pictures()
                .iter()
                .chain(live.into_iter().flat_map(|s| s.gpu.stills().pictures()));
            let uploads = live.map_or(&[][..], |s| s.gpu.picture_uploads());
            assert_picture_quote(&scene.stage.snapshot, held.clone(), uploads);
            keys.extend(held.map(|(&key, _)| key));
        }
        keys.sort_unstable();
        keys
    }
}
