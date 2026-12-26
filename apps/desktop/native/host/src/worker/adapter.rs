//! Stage preparation on the adapter thread leaves the reader free to serve
//! the current scope during document work.

use super::*;
use serde_json::Value;
use weftcut_project::Error;
use weftcut_video::{
    description::{LayerInput, MediaSource},
    PictureError, PlanError,
};

enum Rejection {
    Invalid(w::Invalidity),
    Refused(w::Reason),
}

impl From<Error> for Rejection {
    fn from(e: Error) -> Self {
        match e {
            Error::MissingPictures(ids) => {
                Self::Refused(w::Reason::Refused(w::Refusal::MissingPictures(ids)))
            }
            Error::Invalid(detail) => Self::Invalid(w::Invalidity::Project(detail)),
            Error::Refused(detail) => Self::Refused(w::Reason::Refused(w::Refusal::Other(detail))),
        }
    }
}

impl From<PlanError> for Rejection {
    fn from(e: PlanError) -> Self {
        let refusal = match e {
            PlanError::Picture(key, PictureError::Conflict) => w::Refusal::PictureExtent(U(key)),
            PlanError::Invalid(detail) => return Error::Invalid(detail).into(),
            other => w::Refusal::Other(other.to_string()),
        };
        Self::Refused(w::Reason::Refused(refusal))
    }
}

fn invalid(why: &str) -> Rejection {
    Rejection::Invalid(w::Invalidity::Host(why.into()))
}

fn compile(s: w::Stage, mode: &w::Mode) -> Result<(e::Stage, convert::Dictionary), Rejection> {
    if s.delivery == w::Delivery::SharedIosurface && !s.require_hardware {
        return Err(invalid("IOSurface output requires hardware"));
    }
    let mut bindings = weftcut_project::Pictures {
        snap_at_rest: true,
        ..Default::default()
    };
    let mut sources = pictures::Sources::new();
    for layer in s.pictures {
        let picture = layer
            .picture
            .map(|p| weftcut_video::description::PictureSource {
                sequence: None,
                key: p.key.0,
                extent: (p.width, p.height),
                frame: p.frame.map(pictures::frame),
            });
        if let Some(p) = picture {
            sources.insert(
                p.key,
                pictures::Source {
                    layer: layer.layer_id.clone(),
                    stored: None,
                },
            );
        }
        if bindings
            .layers
            .insert(layer.layer_id.clone(), picture)
            .is_some()
        {
            return Err(invalid(&format!(
                "duplicate picture binding on {}",
                layer.layer_id
            )));
        }
    }
    for layer in s.sequences {
        let id = layer.layer_id;
        if bindings.layers.contains_key(&id) || bindings.sequences.contains_key(&id) {
            return Err(invalid(&format!("duplicate binding on {id}")));
        }
        let picture = if let Some(seq) = layer.sequence {
            use weftcut_video::description::{Exact, PictureSequence, PictureSource};
            let bad = || invalid(&format!("invalid sequence on {id}"));
            let extent = (seq.width, seq.height);
            weftcut_motif_frame::byte_len(extent).map_err(|_| bad())?;
            if seq.directory.is_empty() || seq.directory.contains('\0') {
                return Err(bad());
            }
            let rate = Exact::new(
                seq.rate.num.0.try_into().map_err(|_| bad())?,
                seq.rate.den.0.try_into().map_err(|_| bad())?,
            )
            .map_err(|_| bad())?;
            let start_us = Exact::new(
                seq.start_us.num.0,
                seq.start_us.den.0.try_into().map_err(|_| bad())?,
            )
            .map_err(|_| bad())?;
            let key = seq.key.0;
            let stored = Some(Arc::new(pictures::Stored {
                directory: seq.directory.into(),
                extent,
            }));
            if let Some(other) = sources.get_mut(&key) {
                if other.stored != stored {
                    return Err(Error::Refused(format!(
                        "conflicting picture key {key} on {} and {id}",
                        other.layer
                    ))
                    .into());
                }
                other.layer.push_str(", ");
                other.layer.push_str(&id);
            } else {
                sources.insert(
                    key,
                    pictures::Source {
                        layer: id.clone(),
                        stored,
                    },
                );
            }
            Some(PictureSource {
                key,
                extent,
                frame: None,
                sequence: Some(PictureSequence {
                    frames: seq.frames,
                    grid: (seq.grid.num, seq.grid.den),
                    start_us,
                    rate,
                    divisor: match s.render_divisor.get() {
                        2 | 4 => s.render_divisor,
                        _ => std::num::NonZeroU16::MIN,
                    },
                }),
            })
        } else {
            None
        };
        bindings.sequences.insert(id, picture);
    }
    let project = Value::Object(s.project);
    let resolve = |id: &str| {
        s.paths
            .get(id)
            .map(Into::into)
            .ok_or_else(|| format!("unresolved media {id}"))
    };
    let scene = match mode {
        w::Mode::Viewer => {
            weftcut_project::describe_with_explicit_paths(&project, &bindings, resolve)
        }
        w::Mode::Inspection => weftcut_project::describe(&project, &bindings, resolve),
    }?;
    for (id, source) in &scene.media {
        if let MediaSource::Video(v) = source {
            if v.decode_path == e::DecodePath::D3d11va && s.delivery != w::Delivery::SharedD3d11 {
                return Err(Rejection::Refused(w::Reason::Refused(
                    w::Refusal::Transport,
                )));
            }
            if matches!(&v.decode_path,e::DecodePath::Vaapi{device} if device.contains('\0')) {
                return Err(invalid("NUL in device"));
            }
        }
        if s.paths
            .get(id)
            .is_some_and(|p| p.is_empty() || p.contains('\0'))
        {
            return Err(invalid("empty media path or embedded NUL"));
        }
    }
    let media = scene
        .compositions
        .values()
        .flat_map(|c| &c.tracks)
        .flat_map(|t| &t.layers)
        .filter_map(|l| match &l.input {
            LayerInput::VideoClip { media, .. } => Some((l.id.clone(), media.clone())),
            _ => None,
        })
        .collect();
    let output = match s.output {
        w::Format::Working if *mode == w::Mode::Viewer => {
            return Err(invalid("viewer requires rgba8"))
        }
        w::Format::Working => e::OutputFormat::Working,
        w::Format::Rgba8 => e::OutputFormat::Rgba8,
    };
    let stage = e::Stage {
        policy: convert::policy(&s.policy).map_err(Rejection::Invalid)?,
        output,
        adapter: if s.require_hardware {
            e::AdapterPolicy::RequireHardware
        } else {
            e::AdapterPolicy::AllowSoftware
        },
        snapshot: e::Snapshot::scaled(&scene, s.render_divisor)?,
    };
    let sequences = scene
        .compositions
        .values()
        .flat_map(|c| &c.tracks)
        .flat_map(|t| &t.layers)
        .filter_map(|l| {
            let LayerInput::Picture { picture, .. } = &l.input else {
                return None;
            };
            Some(w::SequenceLayer {
                layer_id: l.id.clone(),
                key: U(picture.key),
                frames: picture.sequence?.frames,
                width: picture.extent.0,
                height: picture.extent.1,
            })
        })
        .collect();
    let dictionary = convert::Dictionary {
        sequences,
        sources,
        media,
        require_hardware: s.require_hardware,
        delivery: s.delivery,
    };
    Ok((stage, dictionary))
}

impl Desk {
    pub(super) fn adapt(&self) {
        loop {
            let packet = {
                let mut b = self.lock();
                loop {
                    if b.ending.is_some() {
                        return;
                    }
                    if let Some(s) = b.packet.take() {
                        break s;
                    }
                    if b.shutdown.is_some() {
                        return;
                    }
                    b = recover(self.changed.wait(b));
                }
            };
            let command = packet.command;
            #[cfg(test)]
            (self.probe)(Point::Adapting(command));
            let scope = w::Scope {
                view: packet.view,
                revision: packet.revision,
                session: U(0),
            };
            let result = compile(*packet, &self.config.mode)
                .and_then(|(stage, dictionary)| self.submit(command, scope, stage, dictionary));
            if let Err(why) = result {
                let previous_scene_usable = self.lock().usable();
                let _ = match why {
                    Rejection::Invalid(error) => self.send(w::Invalid {
                        command,
                        scope,
                        error,
                        previous_scene_usable,
                    }),
                    Rejection::Refused(reason) => self.send(w::Refused {
                        command,
                        scope,
                        reason,
                        previous_scene_usable,
                    }),
                };
                #[cfg(test)]
                (self.probe)(Point::Rejected);
                // Main may submit the next packet as soon as this rejection
                // is queued. Never clear that new command's pending park.
                let mut b = self.lock();
                if b.adapting.is_some_and(|(id, _)| id == command) {
                    b.adapting = None
                }
                self.changed.notify_all();
            }
        }
    }

    fn submit(
        &self,
        command: U,
        mut scope: w::Scope,
        stage: e::Stage,
        mut dictionary: convert::Dictionary,
    ) -> Result<(), Rejection> {
        {
            // Picture answers may enqueue a receipt under the store lock.
            // Take the book second here too.
            let store = recover(self.pictures.lock());
            let b = self.lock();
            for (&key, source) in &dictionary.sources {
                if b.active
                    .as_ref()
                    .and_then(|a| a.sources.get(&key))
                    .is_some_and(|old| old.stored != source.stored)
                    || store.conflicts(key, source)
                {
                    return Err(Error::Refused(format!(
                        "conflicting picture key {key} on {}",
                        source.layer
                    ))
                    .into());
                }
            }
        }
        self.check_sequences(&stage.snapshot, &dictionary.sources)
            .map_err(|missing| {
                Rejection::Refused(w::Reason::Refused(w::Refusal::Absent(missing)))
            })?;
        let mut b = self.lock();
        let handle = match self.control.stage(stage) {
            Ok(handle) => handle,
            Err(e::SubmitError::Busy(_)) => {
                let fault = e::HostFault("worker submitted overlapping candidates".into());
                self.control.fault(fault.clone());
                return Err(Rejection::Refused(w::Reason::Host(fault.0)));
            }
            Err(e::SubmitError::IdentityExhausted(_)) => {
                return Err(Rejection::Refused(w::Reason::IdentityExhausted))
            }
            Err(e::SubmitError::Closed(_)) => {
                return Err(Rejection::Refused(w::Reason::Host(
                    "producer closed".into(),
                )))
            }
        };
        scope.session = U(handle.id.get());
        let stopping = b.adapting.take().is_some_and(|(_, park)| park);
        if stopping {
            let _ = handle.control.park();
        }
        b.candidate = Some(Attempt {
            command,
            scope,
            handle,
            sources: std::mem::take(&mut dictionary.sources),
            dictionary: Some(dictionary),
            grant: None,
            latest: None,
            published: None,
            origin: None,
            stopping,
        });
        self.changed.notify_all();
        Ok(())
    }
}

#[test]
fn stage_passes_the_required_adapter_class_to_the_engine() {
    for (required, expected) in [
        (true, e::AdapterPolicy::RequireHardware),
        (false, e::AdapterPolicy::AllowSoftware),
    ] {
        let mut packet = super::tests::support::stage(1, 1);
        packet.require_hardware = required;
        let (stage, _) = compile(packet, &w::Mode::Inspection).ok().unwrap();
        assert_eq!(stage.adapter, expected);
    }
}

#[test]
fn suspension_requires_a_live_attempt_and_a_sent_notification() {
    use super::tests::support;
    use e::Reports as _;

    let config = support::launch(w::Mode::Viewer);
    let (_reader, writer) = transport::connect(
        io::sink(),
        w::Endpoint::Worker,
        w::conversation_tests::serving(),
        config.allowance,
    )
    .unwrap();
    let (_producer, control, clock) =
        e::create(Arc::new(crate::DecoderFactory::new(1).unwrap())).unwrap();
    let desk = Desk {
        config,
        control,
        clock,
        sender: writer.sender(),
        probe: Arc::new(|_| {}),
        book: Mutex::default(),
        pictures: Default::default(),
        changed: Condvar::new(),
    };
    let (stage, dictionary) = compile(support::stage(1, 1), &desk.config.mode)
        .ok()
        .unwrap();
    let scope = w::tests::S;
    desk.submit(U(2), scope, stage, dictionary).ok().unwrap();
    let session = {
        let mut book = desk.lock();
        let mut attempt = book.candidate.take().unwrap();
        attempt.scope = scope;
        attempt.stopping = true;
        let session = attempt.handle.id;
        book.active = Some(attempt);
        session
    };
    let failure = e::SourceFailure {
        path: "clip".into(),
        version: None,
        decode_path: e::DecodePath::D3d11va,
        phase: e::SourcePhase::Open,
        kind: e::SourceFailureKind::Decode,
        message: "open failed".into(),
    };
    let mut reports = callbacks::Reports::new(&desk);
    assert!(!reports.source_failed(session, &failure));
    desk.lock().active.as_mut().unwrap().stopping = false;
    assert!(reports.source_failed(session, &failure));
    desk.stop(Ending::Transport);
    assert!(!reports.source_failed(session, &failure));
}

#[test]
fn viewer_stage_keeps_the_ordered_layer_effects() {
    use weftcut_video::description::EffectKind::*;
    let mut packet = super::tests::support::stage(1, 1);
    packet.project["compositions"]["timeline"]["tracks"][0]["layers"][0]["effects"] = serde_json::json!([
        {"kind":"saturation","enabled":true,"params":{"amount":{"mode":"Static","value":-75}}},
        {"kind":"sharpen","enabled":true,"params":{"amount":{"mode":"Static","value":42}}},
        {"kind":"blur","enabled":true,"params":{"strength":{"mode":"Static","value":5.25}}},
        {"kind":"chromakey","enabled":true,"params":{"shrink":{"mode":"Static","value":-2.5}}},
        {"kind":"brightness","enabled":true,"params":{"amount":{"mode":"Static","value":20}}}
    ]);
    let (stage, _) = compile(packet, &w::Mode::Viewer).ok().unwrap();
    assert_eq!(
        stage.snapshot.passes(0)[0].draws[0]
            .effects()
            .map(|(k, p)| (k, p.collect::<Vec<_>>()))
            .collect::<Vec<_>>(),
        [
            (Saturation, vec![-75.]),
            (Sharpen, vec![42.]),
            (Blur, vec![5.25]),
            (ChromaKey, vec![0., 1., 0., 0.5, 0., 1., 1., 0., -2.5, 0.]),
            (Brightness, vec![20.])
        ]
    );
}
