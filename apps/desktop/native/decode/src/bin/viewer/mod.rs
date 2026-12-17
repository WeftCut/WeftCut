//! One producer thread owns the GPU. Pipe input interrupts a decode on
//! discontinuities and wakes the producer for clock corrections and leases.

mod admission;
#[cfg(windows)]
mod timer;

use admission::Admission;
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc,
    },
    time::{Duration, Instant},
};
use weftcut_native_decode::video::{Backend, Budget, Renderer, WarmDevice};
use weftcut_playback::{Observation, Session, Step, Update};
use weftcut_video::Snapshot;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn send(value: Value) -> Result<()> {
    let mut output = io::stdout().lock();
    writeln!(output, "{value}")?;
    Ok(output.flush()?)
}

struct Message {
    packet: Value,
    received: i64,
    generation: u64,
}

struct Input {
    origin: Instant,
    #[cfg(windows)]
    timer: timer::Timer,
    commands: mpsc::Receiver<Message>,
    permits: mpsc::Receiver<bool>,
    latest: Arc<AtomicU64>,
}

impl Input {
    fn start() -> Result<Self> {
        #[cfg(windows)]
        let timer = timer::Timer::new()?;
        #[cfg(windows)]
        let signal = timer.signal.clone();
        let origin = Instant::now();
        let (tx, commands) = mpsc::sync_channel(128);
        let (grant, permits) = mpsc::sync_channel(1);
        let latest = Arc::new(AtomicU64::new(0));
        let version = latest.clone();
        std::thread::spawn(move || {
            let mut epoch = None;
            let mut generation = 0;
            for line in io::stdin().lines() {
                let Ok(packet) = line
                    .map_err(|_| ())
                    .and_then(|s| serde_json::from_str::<Value>(&s).map_err(|_| ()))
                else {
                    break;
                };
                let received = origin.elapsed().as_micros() as i64;
                match packet["cmd"].as_str() {
                    Some("capacity") => {
                        if grant.send(packet["granted"] == true).is_err() {
                            break;
                        }
                        continue;
                    }
                    Some("sample") if epoch == packet["epoch"].as_u64() => {}
                    Some("release" | "grant") => {}
                    _ => {
                        epoch = packet["epoch"].as_u64();
                        generation += 1;
                        version.store(generation, Ordering::Release);
                    }
                }
                if tx
                    .send(Message {
                        packet,
                        received,
                        generation,
                    })
                    .is_err()
                {
                    break;
                }
                #[cfg(windows)]
                timer::notify(&signal);
            }
            version.fetch_add(1, Ordering::Release);
            drop(tx);
            #[cfg(windows)]
            timer::notify(&signal);
        });
        Ok(Self {
            origin,
            #[cfg(windows)]
            timer,
            commands,
            permits,
            latest,
        })
    }

    fn now(&self) -> i64 {
        self.origin.elapsed().as_micros() as i64
    }

    fn capacity(&self, slots: &[usize], spare: bool) -> Result<bool> {
        send(json!({"type":"capacity","slots":slots,"spare":spare}))?;
        Ok(self.permits.recv_timeout(Duration::from_secs(3))?)
    }

    fn grant(&self) -> Result<Value> {
        let msg = self.commands.recv()?;
        if msg.packet["cmd"] != "grant" {
            return Err("missing host grant".into());
        }
        Ok(msg.packet)
    }
}

fn stage(
    packet: &Value,
    gpu: Option<&mut Renderer<'_>>,
) -> Result<Option<(Arc<Snapshot>, Vec<usize>)>> {
    let Ok(mut snapshot) = Snapshot::from_project(&packet["project"], |id| {
        packet["paths"][id]
            .as_str()
            .map(Into::into)
            .ok_or_else(|| "unresolved media".into())
    }) else {
        send(json!({"type":"unsupported"}))?;
        return Ok(None);
    };
    let (width, height) = snapshot.size();
    let workers = packet["workers"].as_u64().ok_or("missing worker count")? as usize;
    let retained = if let Some(renderer) = gpu {
        renderer.plan_revision(&mut snapshot, workers)?
    } else {
        vec![snapshot.clips()[snapshot.first_clip()].slot]
    };
    send(
        json!({"type":"plan","width":width,"height":height,"inputs":snapshot.demand().decoder_sizes,"retained":retained}),
    )?;
    Ok(Some((Arc::new(snapshot), retained)))
}

fn budget(snapshot: &Snapshot, grant: &Value) -> Result<Budget> {
    let demand = snapshot.demand();
    Ok(Budget {
        workers: serde_json::from_value(grant["workers"].clone())?,
        decoders: demand.decoder_sizes.len(),
        pixels: demand
            .decoder_sizes
            .iter()
            .map(|&(w, h)| u64::from(w) * u64::from(h))
            .sum(),
        texture_bytes: demand.texture_bytes,
    })
}

fn attach(_gpu: &mut Renderer<'_>, _grant: &Value) -> Result<()> {
    #[cfg(windows)]
    if let Some(slot) = _grant.get("viewer") {
        use std::os::windows::io::AsHandle;
        let handle = super::viewer_handle(slot)?;
        _gpu.attach_output(handle.as_handle())?;
    }
    send(json!({"type":"ready"}))
}

pub(super) fn run() -> Result<()> {
    let input = Input::start()?;
    let mut cache = None;
    while let Ok(msg) = input.commands.recv() {
        match msg.packet["cmd"].as_str() {
            Some("stage") => {
                let Some((snapshot, slots)) = stage(&msg.packet, None)? else {
                    continue;
                };
                let grant = input.grant()?;
                let mut limits = budget(&snapshot, &grant)?;
                let mut renderer = Renderer::resume_with(
                    snapshot.clone(),
                    &mut limits,
                    cache.take(),
                    Backend::configured()?,
                )?;
                attach(&mut renderer, &grant)?;
                cache = serve(&input, renderer, snapshot, slots)?;
                if cache.is_none() {
                    break;
                }
                send(json!({"type":"parked"}))?;
            }
            Some("park") => send(json!({"type":"parked"}))?,
            _ => {}
        }
    }
    Ok(())
}

fn serve(
    input: &Input,
    mut gpu: Renderer<'_>,
    mut snapshot: Arc<Snapshot>,
    slots: Vec<usize>,
) -> Result<Option<WarmDevice>> {
    let mut session = Session::new(snapshot.clone(), snapshot.grid());
    let mut admission = Admission::default();
    admission.reset(&slots);
    let mut generation = 0;
    let mut reading = None;
    let mut ticket = 0_u64;
    let mut epoch = 0;
    let mut lead = 0;
    let mut playing = false;
    let mut anchored = false;
    let mut expires = 0;
    loop {
        let message = if !anchored || (playing && input.now() > expires) {
            input.commands.recv().ok()
        } else {
            match input.commands.try_recv() {
                Ok(msg) => Some(msg),
                Err(mpsc::TryRecvError::Disconnected) => return Ok(None),
                Err(mpsc::TryRecvError::Empty) => {
                    let now = input.now() + lead;
                    if let Some(frame) = session.take(now) {
                        let pixels = gpu.publish()?;
                        ticket += 1;
                        reading = Some((ticket, frame));
                        let mut header = json!({"type":"picture","epoch":epoch,"ticket":ticket,"positionUs":frame.position_us()});
                        if let Some(mut pixels) = pixels {
                            // ImageData consumes straight RGBA. Preserve the compositor's
                            // premultiplied output for shared textures and inspection.
                            for pixel in pixels.as_chunks_mut::<4>().0 {
                                let a = u32::from(pixel[3]);
                                if a != 255 && a != 0 {
                                    for channel in &mut pixel[..3] {
                                        *channel = ((u32::from(*channel) * 255 + a / 2) / a)
                                            .min(255)
                                            as u8;
                                    }
                                }
                            }
                            header["bytes"] = json!(pixels.len());
                            let mut output = io::stdout().lock();
                            writeln!(output, "{header}")?;
                            output.write_all(&pixels)?;
                            output.flush()?;
                        } else {
                            send(header)?;
                        }
                        if playing {
                            admission.prepare(input, &gpu, &snapshot, frame.position_us())?
                        }
                        continue;
                    }
                    match session.poll(now) {
                        Step::Render { frame, request } => {
                            admission.foreground(input, &mut gpu, &request)?;
                            let latest = input.latest.clone();
                            let rendered = gpu
                                .render(&request, move || {
                                    latest.load(Ordering::Acquire) != generation
                                })?
                                .is_some();
                            if rendered {
                                session.finish(frame, input.now() + lead);
                            } else {
                                session.abandon(frame);
                                anchored = false;
                            }
                            continue;
                        }
                        Step::WakeAt(deadline) => {
                            let delay = deadline - lead - input.now();
                            if delay <= 0 {
                                continue;
                            }
                            #[cfg(windows)]
                            {
                                input.timer.wait(delay)?;
                                continue;
                            }
                            #[cfg(not(windows))]
                            match input
                                .commands
                                .recv_timeout(Duration::from_micros(delay as u64))
                            {
                                Ok(command) => Some(command),
                                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(None),
                            }
                        }
                        Step::Idle => input.commands.recv().ok(),
                    }
                }
            }
        };
        let Some(Message {
            packet,
            received,
            generation: version,
        }) = message
        else {
            return Ok(None);
        };
        match packet["cmd"].as_str() {
            Some("park") => {
                admission.discontinuity()?;
                return Ok(Some(gpu.park()));
            }
            Some("stage") => {
                anchored = false;
                admission.discontinuity()?;
                let Some((next, kept)) = stage(&packet, Some(&mut gpu))? else {
                    continue;
                };
                let grant = input.grant()?;
                gpu.replace(next.clone(), budget(&next, &grant)?)?;
                session.replace_snapshot(next.clone(), next.grid());
                snapshot = next;
                admission.reset(&kept);
                attach(&mut gpu, &grant)?;
            }
            Some("sample") => {
                let sample = Observation {
                    epoch: packet["epoch"].as_u64().ok_or("missing epoch")?,
                    observed_us: received,
                    audible_us: packet["audibleUs"].as_i64().ok_or("missing position")?,
                    playing: packet["playing"] == true,
                };
                match session.observe(sample, input.now()) {
                    Update::Rejected => continue,
                    Update::Discontinuity => admission.discontinuity()?,
                    Update::Correction { .. } => {}
                }
                generation = version;
                epoch = sample.epoch;
                playing = sample.playing;
                lead = if playing {
                    packet["leadUs"].as_i64().unwrap_or(0).clamp(0, 50_000)
                } else {
                    0
                };
                // A stalled or suspended display cannot let the prediction
                // run arbitrarily far ahead of the last audio observation.
                expires = received + 500_000;
                anchored = true;
                session.attach(received);
            }
            Some("release") => {
                if let Some((id, frame)) = reading {
                    if packet["ticket"] == id {
                        session.release(frame);
                        reading = None;
                    }
                }
            }
            _ => return Err("invalid viewer command".into()),
        }
    }
}
