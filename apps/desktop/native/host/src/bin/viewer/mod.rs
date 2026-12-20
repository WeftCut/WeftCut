//! Translate the private Viewer pipe into engine events and callbacks.

mod output;

use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};
use weftcut_engine::serve::{
    self, Clock, Event, EventSender, Governor, Plan, Policy, SessionEvent, SessionReports, Stage,
};
use weftcut_engine::video::SourceFailure;
use weftcut_host::{configured_backend, PlanError};
use weftcut_video::description::SceneDescription;
use weftcut_video::DecodePath;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn send(value: Value) -> Result<()> {
    let mut output = io::stdout().lock();
    writeln!(output, "{value}")?;
    Ok(output.flush()?)
}

fn failed_event(failure: &SourceFailure) -> Value {
    let mut decode_path = json!({"lane": failure.decode_path.wire_name()});
    if let DecodePath::Vaapi { device } = &failure.decode_path {
        decode_path["device"] = json!(device);
    }
    json!({"type":"failed", "path":failure.path, "version":failure.version,
        "decodePath":decode_path, "message":failure.message})
}

struct GrantState {
    packet: Value,
    size: Option<(u32, u32)>,
}

struct HostGovernor {
    permits: mpsc::Receiver<bool>,
    grant: Arc<Mutex<GrantState>>,
}

impl Governor for HostGovernor {
    fn plan(&mut self, plan: &Plan) -> Result<()> {
        self.grant.lock().unwrap().size = Some(plan.size);
        send(json!({
            "type":"plan",
            "width":plan.size.0,
            "height":plan.size.1,
            "sceneBytes":plan.scene_bytes,
            "inputs":plan.inputs,
            "retained":plan.retained
        }))
    }

    fn capacity(&mut self, slots: &[usize]) -> Result<bool> {
        self.ask(slots, false)
    }

    fn spare(&mut self, slot: usize) -> Result<bool> {
        self.ask(&[slot], true)
    }

    fn retired(&mut self, slots: &[usize]) -> Result<()> {
        send(json!({"type":"retired","slots":slots}))
    }

    fn spare_retired(&mut self) -> Result<()> {
        send(json!({"type":"retired","spare":true}))
    }
}

impl HostGovernor {
    fn ask(&self, slots: &[usize], spare: bool) -> Result<bool> {
        send(json!({"type":"capacity","slots":slots,"spare":spare}))?;
        Ok(self.permits.recv_timeout(Duration::from_secs(3))?)
    }
}

struct HostReports;

impl SessionReports for HostReports {
    fn report(&mut self, event: SessionEvent) -> Result<()> {
        let value = match event {
            SessionEvent::Unsupported(reason) => {
                eprintln!("[native-video] unsupported stage: {reason}");
                json!({"type":"unsupported", "reason":reason})
            }
            SessionEvent::Ready => json!({"type":"ready"}),
            SessionEvent::Parked => json!({"type":"parked"}),
            SessionEvent::Stats(stats) => json!({
                "type":"stats",
                "published":stats.published,
                "replaced":stats.replaced,
                "cancelled":stats.cancelled,
                "skipped":stats.skipped,
                "late":stats.late,
                "recoveryUs":stats.recovery_us
            }),
        };
        send(value)
    }
}

fn scene(packet: &Value) -> std::result::Result<SceneDescription, PlanError> {
    weftcut_project::describe(&packet["project"], |id| {
        packet["paths"][id]
            .as_str()
            .map(Into::into)
            .ok_or_else(|| "unresolved media".into())
    })
    .map_err(PlanError::Project)
}

fn input(
    events: EventSender,
    clock: Clock,
    grant: Arc<Mutex<GrantState>>,
    permit_tx: mpsc::SyncSender<bool>,
) {
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            let Ok(packet) = serde_json::from_str::<Value>(&line) else {
                break;
            };
            let received = clock.now();
            let event = match packet["cmd"].as_str() {
                Some("capacity") => {
                    if permit_tx.send(packet["granted"] == true).is_err() {
                        break;
                    }
                    continue;
                }
                Some("grant") => {
                    let Some(workers) = packet["workers"].as_u64() else {
                        if events
                            .send(Event::Fault("invalid viewer command".into()))
                            .is_err()
                        {
                            break;
                        }
                        continue;
                    };
                    grant.lock().unwrap().packet = packet;
                    Event::Grant {
                        workers: workers as usize,
                    }
                }
                Some("sample") => {
                    let Some(epoch) = packet["epoch"].as_u64() else {
                        if events.send(Event::Fault("missing epoch".into())).is_err() {
                            break;
                        }
                        continue;
                    };
                    let Some(audible_us) = packet["audibleUs"].as_i64() else {
                        if events
                            .send(Event::Fault("missing position".into()))
                            .is_err()
                        {
                            break;
                        }
                        continue;
                    };
                    Event::Observation {
                        sample: weftcut_playback::Observation {
                            epoch,
                            observed_us: received,
                            audible_us,
                            playing: packet["playing"] == true,
                        },
                        lead: packet["leadUs"].as_i64().unwrap_or(0),
                    }
                }
                Some("release") => {
                    let Some(ticket) = packet["ticket"].as_u64() else {
                        continue;
                    };
                    Event::Release(ticket)
                }
                Some("park") => Event::Park,
                Some("stage") => match scene(&packet) {
                    Ok(description) => {
                        let Some(workers) = packet["workers"].as_u64() else {
                            if events
                                .send(Event::Fault("missing worker count".into()))
                                .is_err()
                            {
                                break;
                            }
                            continue;
                        };
                        Event::Stage(Ok(Stage {
                            description,
                            workers: workers as usize,
                        }))
                    }
                    Err(error) => {
                        eprintln!("[native-video] unsupported project: {error}");
                        Event::Stage(Err(error.to_string()))
                    }
                },
                _ => Event::Fault("invalid viewer command".into()),
            };
            if events.send(event).is_err() {
                break;
            }
        }
    });
}

pub(super) fn run() -> Result<()> {
    let backend = configured_backend()?;
    let grant = Arc::new(Mutex::new(GrantState {
        packet: Value::Null,
        size: None,
    }));
    let (permit_tx, permits) = mpsc::sync_channel(1);
    let (events, clock, mut loop_value) = serve::new(Policy::default())?;
    input(events, clock, grant.clone(), permit_tx);
    let mut governor = HostGovernor {
        permits,
        grant: grant.clone(),
    };
    let mut sink = output::OutputSink::new(grant);
    let mut reports = HostReports;
    match loop_value.run(backend, &mut governor, &mut sink, &mut reports) {
        Err(error) => {
            if let Some(failure) = error.downcast_ref::<SourceFailure>() {
                send(failed_event(failure))?;
            }
            Err(error)
        }
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn failed_event_keeps_the_source_identity_and_wire_lane() {
        let failure = SourceFailure {
            path: PathBuf::from("clip.mov"),
            version: Some("v1".into()),
            decode_path: DecodePath::Vaapi {
                device: "render-node-test".into(),
            },
            message: "decode failed".into(),
        };
        assert_eq!(
            failed_event(&failure),
            json!({"type":"failed", "path":"clip.mov", "version":"v1",
            "decodePath":{"lane":"vaapi", "device":"render-node-test"}, "message":"decode failed"})
        );
    }
}
