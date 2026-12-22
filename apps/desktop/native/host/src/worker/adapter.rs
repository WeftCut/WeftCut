//! Stage preparation on the adapter thread leaves the reader free to serve
//! the current scope during document work.

use super::*;
use serde_json::Value;
use weftcut_project::Error;
use weftcut_video::{
    description::{LayerInput, MediaSource},
    PlanError,
};

enum Rejection {
    Invalid(w::Invalidity),
    Refused(w::Reason),
}

impl From<Error> for Rejection {
    fn from(e: Error) -> Self {
        match e {
            Error::Invalid(detail) => Self::Invalid(w::Invalidity::Project(detail)),
            Error::Refused(detail) => Self::Refused(w::Reason::Refused(w::Refusal::Other(detail))),
        }
    }
}

impl From<PlanError> for Rejection {
    fn from(e: PlanError) -> Self {
        match e {
            PlanError::Invalid(detail) => Error::Invalid(detail),
            other => Error::Refused(other.to_string()),
        }
        .into()
    }
}

fn invalid(why: &str) -> Rejection {
    Rejection::Invalid(w::Invalidity::Host(why.into()))
}

fn compile(s: w::Stage, mode: &w::Mode) -> Result<(e::Stage, convert::Dictionary), Rejection> {
    let project = Value::Object(s.project);
    let resolve = |id: &str| {
        s.paths
            .get(id)
            .map(Into::into)
            .ok_or_else(|| format!("unresolved media {id}"))
    };
    let scene = match mode {
        w::Mode::Viewer => weftcut_project::describe_with_explicit_paths(&project, resolve),
        w::Mode::Inspection => weftcut_project::describe(&project, resolve),
    }?;
    for (id, source) in &scene.media {
        if let MediaSource::Video(v) = source {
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
    let transport = match s.transport {
        w::Transport::Planes => e::Transport::Planes,
        #[cfg(windows)]
        w::Transport::SharedD3d11 => e::Transport::SharedD3d11,
        #[cfg(not(windows))]
        w::Transport::SharedD3d11 => {
            return Err(Rejection::Refused(w::Reason::Refused(
                w::Refusal::Transport,
            )))
        }
    };
    let stage = e::Stage {
        policy: convert::policy(&s.policy).map_err(Rejection::Invalid)?,
        transport,
        output,
        adapter: if s.require_hardware {
            e::AdapterPolicy::RequireHardware
        } else {
            e::AdapterPolicy::AllowSoftware
        },
        snapshot: e::Snapshot::new(&scene)?,
    };
    let dictionary = convert::Dictionary {
        media,
        require_hardware: s.require_hardware,
        transport: s.transport,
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
        dictionary: convert::Dictionary,
    ) -> Result<(), Rejection> {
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
