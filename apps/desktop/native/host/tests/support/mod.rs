use super::{
    transport::{self, Allowance, Incoming, Terminal},
    wire::*,
    worker,
};
use serde_json::json;
use std::{
    io::{self, Read, Write},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use weftcut_media::software::TS_25;

pub const WATCH: Duration = Duration::from_secs(90);

pub fn launch(mode: Mode) -> worker::Launch {
    worker::Launch {
        worker: U(29),
        store_bytes: 64 << 20,
        #[cfg(windows)]
        owner: None,
        #[cfg(target_os = "macos")]
        parent: None,
        mode,
        delivery: Delivery::Bytes,
        limits: Limits {
            max_header_bytes: 1 << 20,
            max_payload_bytes: U(32 << 20),
        },
        allowance: Allowance {
            lifecycle: 64,
            progress: 2,
            pictures: 4,
            picture_bytes: 64 << 20,
        },
        progress_us: 0,
        retirement: Duration::from_secs(30),
        on_stuck: || panic!("producer did not retire"),
    }
}

pub fn stage(n: u64, videos: usize) -> Stage {
    let mut project: serde_json::Value =
        serde_json::from_str(include_str!("../../../video/tests/snapshot.json")).unwrap();
    let root = &mut project["compositions"]["timeline"];
    let mut track = root["tracks"][0].clone();
    track["layers"][0]["params"]["opacity"]["value"] = json!(0.5);
    root["tracks"] = json!([]);
    if videos == 0 {
        let mut solid = track.clone();
        solid["layers"][0]["params"] = json!({"kind":"Color","width":320,"height":240,"color":{"mode":"Static","value":{"r":181,"g":45,"b":105,"a":128}}});
        root["tracks"] = json!([solid]);
    }
    let mut paths = std::collections::BTreeMap::new();
    for i in 0..videos {
        let key = format!("item{i}");
        let mut t = track.clone();
        t["layers"][0]["id"] = json!(format!("layer{i}"));
        t["layers"][0]["params"]["media"] = json!(key);
        project["compositions"]["timeline"]["tracks"]
            .as_array_mut()
            .unwrap()
            .push(t);
        project["media_pool"][&key] = json!({"kind":"Video","version":"revision","decode_path":{"lane":"sw"},"metadata":{"video":{"width":192,"height":144,"pix_fmt":"yuv420p"}}});
        paths.insert(key, TS_25.to_string());
    }
    Stage {
        pictures: vec![],
        sequences: vec![],
        render_divisor: std::num::NonZeroU16::MIN,
        command: U(n),
        view: U(1),
        revision: U(n),
        project: project.as_object().unwrap().clone(),
        paths,
        delivery: Delivery::Bytes,
        output: Format::Rgba8,
        require_hardware: false,
        policy: Policy {
            picture_lead: 0,
            picture_behind: 0,
            lead_frames: 0,
            observation_expiry_us: U(1_000_000),
            cut_lookahead_us: U(0),
            decode_ahead: false,
            prepare_next: false,
            gpu_timeout_ms: 30_000,
        },
    }
}

pub fn title(n: u64, key: u64) -> Stage {
    let mut s = stage(n, 1);
    let root = &mut s.project["compositions"]["timeline"];
    root["width"] = json!(8);
    root["height"] = json!(6);
    let l = &mut root["tracks"][0]["layers"][0];
    l["params"] = json!({"kind":"Text","transform":l["params"]["transform"],"opacity":{"mode":"Static","value":1},
        "color":{"mode":"Static","value":{"r":100,"g":100,"b":100,"a":255}}});
    l["params"]["transform"]["position"]["x"]["value"] = json!(5);
    l["params"]["transform"]["position"]["y"]["value"] = json!(4);
    l["params"]["transform"]["anchor_x"]["value"] = json!(0.5);
    l["params"]["transform"]["anchor_y"]["value"] = json!(0.25);
    s.pictures.push(LayerPicture {
        layer_id: "layer0".into(),
        picture: Some(Placement {
            width: 2,
            height: 1,
            key: U(key),
            frame: Some(AnchorFrame {
                x: serde_json::Number::from_f64(-1.5).unwrap(),
                y: (-1).into(),
                width: 7.into(),
                height: 8.into(),
            }),
        }),
    });
    s
}

pub fn request(app: &mut App) -> PictureRequest {
    let Message::PictureRequest(q) = app.next(Kind::PictureRequest).message else {
        panic!()
    };
    *q
}

pub fn answer_picture(app: &App, q: &PictureRequest, pixels: &[u8]) {
    app.writer
        .send(
            PictureAnswer {
                request: q.request,
                width: q.width,
                height: q.height,
                reason: None,
            }
            .into(),
            pixels.to_vec(),
        )
        .unwrap();
}

pub fn observe(scope: Scope, epoch: u64) -> Observe {
    Observe {
        scope,
        epoch: U(epoch),
        sequence: U(1),
        audible_us: I(0),
        playing: false,
        page_observed_us: Some(U(u64::MAX)),
        main_send_us: Some(U(u64::MAX - 1)),
    }
}

pub fn shutdown() -> Shutdown {
    Shutdown {
        command: U(81),
        reason: "complete".into(),
    }
}

enum Event {
    Record(Record),
    End(Terminal),
}
pub struct App {
    pub writer: transport::Writer,
    events: mpsc::Receiver<Event>,
    pub offer: Hello,
    pub log: Vec<Message>,
    pub credits: u64,
}

impl App {
    pub fn connect(
        input: impl Read + Send + 'static,
        output: impl Write + Send + 'static,
        config: &worker::Launch,
    ) -> Self {
        let offer = Hello {
            deliveries: vec![config.delivery],
            ..config.offer()
        };
        let c = Conversation::new(config.worker, config.limits, offer.clone());
        let (reader, writer) = transport::connect(
            output,
            Endpoint::Main,
            c,
            launch(config.mode.clone()).allowance,
        )
        .unwrap();
        let (tx, events) = mpsc::channel();
        thread::spawn(move || {
            let terminal = reader.run(input, |incoming| {
                let record = match incoming {
                    Incoming::Message(r) | Incoming::Stale(Stale::Withdrawn, r) => r,

                    Incoming::Stale(why, r) => {
                        panic!("unexpected {why:?} for {:?}", r.message.kind())
                    }
                };
                let _ = tx.send(Event::Record(record));
            });
            let _ = tx.send(Event::End(terminal));
        });
        Self {
            writer,
            events,
            offer,
            log: Vec::new(),
            credits: 0,
        }
    }
    pub fn send(&self, m: impl Into<Message>) {
        self.writer.send(m.into(), vec![]).unwrap();
    }
    pub fn hello(&mut self) {
        self.send(self.offer.clone());
        let r = self.next(Kind::HelloAck);
        assert_eq!(
            r.message,
            negotiate(&self.offer, &self.offer).unwrap().into()
        );
    }
    pub fn grant(&self, p: &Planned) -> Grant {
        let slots = u32::try_from(p.slots.len()).unwrap();
        let output_set = U(p.command.0 + 100);
        let outputs = match self.offer.mode {
            Mode::Inspection => Outputs::Inspection {
                output_set,
                count: 1,
            },
            Mode::Viewer => Outputs::Bytes {
                output_set,
                width: p.width,
                height: p.height,
                format: Rgba::Rgba8,
                alpha: Straight::Straight,
                count: 1,
                bytes_per_output: p.output_bytes,
                reservation_ids: vec![U(1)],
            },
        };
        Grant {
            scope: p.scope,
            command: p.command,
            request: p.request,
            plan: p.plan,
            decoder_threads: slots,
            software_threads: 1,
            max_active_decoders: slots,
            allow_spare: false,
            retained_credits: p.retained.iter().map(|r| r.credit).collect(),
            fixed_reservation: p.command,
            outputs,
        }
    }
    pub fn batch(&mut self, q: &Capacity) -> CapacityAnswer {
        let credits = q
            .slots
            .iter()
            .map(|_| {
                self.credits += 1;
                U(self.credits)
            })
            .collect();
        CapacityAnswer {
            scope: q.scope,
            request: q.request,
            decision: Decision::Granted(credits),
        }
    }
    pub fn next(&mut self, wanted: Kind) -> Record {
        self.next_of(&[wanted])
    }
    pub fn next_of(&mut self, wanted: &[Kind]) -> Record {
        let until = Instant::now() + WATCH;
        loop {
            let r = match self
                .events
                .recv_timeout(until.saturating_duration_since(Instant::now()))
            {
                Ok(Event::Record(r)) => r,
                Ok(Event::End(t)) => panic!("waiting for {wanted:?}, got terminal {t:?}"),
                Err(e) => panic!("waiting for {wanted:?}: {e:?}"),
            };
            self.log.push(r.message.clone());
            if wanted.contains(&r.message.kind()) {
                return r;
            }
            match &r.message {
                Message::Planned(p) => self.send(self.grant(p)),
                Message::Capacity(q) => {
                    let a = self.batch(q);
                    self.send(a)
                }
                Message::Progress(_) | Message::Retired(_) | Message::PictureReceived(_) => {}
                m => panic!("waiting for {wanted:?}, got {m:?}"),
            }
        }
    }
    pub fn ready(&mut self, s: Stage) -> Scope {
        let command = s.command;
        self.send(s);
        let Message::Ready(r) = self.next(Kind::Ready).message else {
            unreachable!()
        };
        assert_eq!(r.command, command);
        r.scope
    }
    pub fn ended(&mut self, command: u64) -> Ended {
        let Message::Ended(r) = self.next(Kind::Ended).message else {
            unreachable!()
        };
        assert_eq!(r.command, U(command));
        *r
    }
    pub fn bye(&mut self) -> Bye {
        let Message::Bye(b) = self.next(Kind::Bye).message else {
            unreachable!()
        };
        assert_eq!(b.command, shutdown().command);
        assert_eq!(b.reason, shutdown().reason);
        assert!(!b.reporting_failed);
        self.terminal(Terminal::Bye);
        *b
    }
    pub fn terminal(&mut self, expected: Terminal) {
        loop {
            match self.events.recv_timeout(WATCH).unwrap() {
                Event::End(t) => {
                    assert_eq!(t, expected);
                    return;
                }
                Event::Record(r) => self.log.push(r.message),
            }
        }
    }
    pub fn disconnect(&mut self) {
        assert_eq!(
            self.writer.finish(Instant::now() + WATCH),
            transport::Finish::Drained
        );
    }
}

pub fn revisions(app: &mut App, deny: bool) {
    let mut serving = app.ready(stage(1, 0));
    let mut command = 1;
    let mut held = None;
    for (index, videos) in [1, 2, 1, 1].into_iter().enumerate() {
        let n = 2 + 2 * u64::try_from(index).unwrap();
        if deny {
            app.send(stage(n, videos));
            let Message::Planned(p) = app.next(Kind::Planned).message else {
                unreachable!()
            };
            app.send(DenyPlan {
                scope: p.scope,
                command: p.command,
                plan: p.plan,
                request: p.request,
                reason: Denial::Resource,
                detail: "reserved".into(),
            });
            let Message::Refused(f) = app.next(Kind::Refused).message else {
                unreachable!()
            };
            assert!(f.previous_scene_usable);
            assert_eq!(
                app.ended(n).reason,
                Reason::AdmissionDenied(Denial::Resource)
            );
        }
        app.send(stage(n + 1, videos));
        let Message::Planned(p) = app.next(Kind::Planned).message else {
            unreachable!()
        };
        assert_eq!(p.slots.len(), videos);
        assert_eq!(p.clips.len(), videos);
        for c in &p.clips {
            assert_eq!(c.media_id, c.layer_id.replace("layer", "item"));
        }
        if let Some(credit) = held {
            assert!(p.retained.iter().any(|r| r.credit == credit));
        }
        app.send(app.grant(&p));
        let old = app.ended(command);
        assert_eq!(old.scope, serving);
        assert_eq!(old.reason, Reason::Replaced);
        if held.is_some() {
            assert_eq!(old.final_counters.credits_transferred, U(1))
        }
        let Message::Ready(r) = app.next(Kind::Ready).message else {
            unreachable!()
        };
        assert_eq!(r.scope, p.scope);
        serving = r.scope;
        command = n + 1;
        let before = app.credits;
        app.send(observe(serving, 1));
        let Message::Inspection(pic) = app.next(Kind::Inspection).message else {
            unreachable!()
        };
        assert_eq!(pic.selections.len(), videos);
        assert_eq!(
            app.credits - before,
            u64::try_from(videos - usize::from(held.is_some())).unwrap()
        );
        let retained = *held.get_or_insert(U(app.credits));
        assert!(!app
            .log
            .iter()
            .any(|m| matches!(m,Message::Retired(t) if t.credits.contains(&retained))));
    }
    app.send(Park {
        command: U(1),
        target: ParkTarget::Scope(serving),
    });
    let end = app.ended(command);
    assert_eq!(end.final_counters.credits_retained, U(1));
    assert_eq!(end.reason, Reason::Parked);
    app.next(Kind::Parked);
    assert!(app.log.iter().any(
        |m| matches!(m,Message::Retired(t) if t.scope==serving && t.credits==[held.unwrap()])
    ));
}

#[derive(Debug, Clone, Copy)]
pub enum Loss {
    BeforeHello,
    Negotiating,
    Planning,
    Serving,
    Capacity,
    Retiring,
}
impl Loss {
    pub const ALL: [Self; 6] = [
        Self::BeforeHello,
        Self::Negotiating,
        Self::Planning,
        Self::Serving,
        Self::Capacity,
        Self::Retiring,
    ];
}
impl App {
    pub fn lose(&mut self, phase: Loss) {
        match phase {
            Loss::BeforeHello => {}
            Loss::Negotiating => self.send(self.offer.clone()),
            Loss::Planning => {
                self.hello();
                self.send(stage(1, 1));
                self.next(Kind::Planned);
            }
            Loss::Serving | Loss::Retiring | Loss::Capacity => {
                self.hello();
                let scope = self.ready(stage(1, 1));
                self.send(observe(scope, 1));
                if matches!(phase, Loss::Capacity) {
                    self.next(Kind::Capacity);
                } else {
                    self.next(Kind::Inspection);
                    if matches!(phase, Loss::Retiring) {
                        self.send(Park {
                            command: U(1),
                            target: ParkTarget::Scope(scope),
                        })
                    }
                }
            }
        }
        self.disconnect();
    }
}

const SIDE: usize = 2048;
const PAYLOAD: usize = 4 * SIDE * SIDE;
pub struct Stall<R> {
    stream: R,
    entered: Option<mpsc::Sender<()>>,
    resume: mpsc::Receiver<()>,
}
pub struct Stalled(mpsc::Receiver<()>, mpsc::Sender<()>);

impl<R> Stall<R> {
    pub fn new(stream: R) -> (Self, Stalled) {
        let (entered, at) = mpsc::channel();
        let (go, resume) = mpsc::channel();
        (
            Self {
                stream,
                entered: Some(entered),
                resume,
            },
            Stalled(at, go),
        )
    }
}
impl<R: Read> Read for Stall<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.len() == PAYLOAD {
            if let Some(tx) = self.entered.take() {
                let n = self.stream.read(&mut buf[..1])?;
                let _ = tx.send(());
                let _ = self.resume.recv();
                return Ok(n);
            }
        }
        self.stream.read(buf)
    }
}
impl Drop for Stalled {
    fn drop(&mut self) {
        let _ = self.1.send(());
    }
}
impl App {
    pub fn stall(&mut self, gate: &Stalled) {
        self.hello();
        let mut s = stage(1, 0);
        let root = &mut s.project.get_mut("compositions").unwrap()["timeline"];
        root["width"] = SIDE.into();
        root["height"] = SIDE.into();
        let scope = self.ready(s);
        self.send(observe(scope, 1));
        gate.0.recv_timeout(WATCH).expect("no picture payload");
        self.send(observe(scope, 2));
    }
}

#[cfg(windows)]
pub mod shared;
