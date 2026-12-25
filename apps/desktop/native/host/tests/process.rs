use std::{
    io::{self, Read, Write},
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};
use weftcut_host::{
    transport,
    wire::{self, *},
    worker,
};
mod support;
use support::*;

fn arguments(config: &worker::Launch) -> Vec<String> {
    let a = config.allowance;
    let l = config.limits;
    let mut args = Vec::new();
    for (flag, value) in [
        ("--worker", config.worker.0.to_string()),
        (
            "--mode",
            match config.mode {
                Mode::Viewer => "viewer",
                Mode::Inspection => "inspection",
            }
            .into(),
        ),
        (
            "--delivery",
            match config.delivery {
                Delivery::Bytes => "bytes",
                Delivery::SharedIosurface => "shared-iosurface",
                Delivery::SharedD3d11 => "shared-d3d11",
            }
            .into(),
        ),
        ("--max-header-bytes", l.max_header_bytes.to_string()),
        ("--max-payload-bytes", l.max_payload_bytes.0.to_string()),
        ("--store-bytes", config.store_bytes.to_string()),
        ("--lifecycle", a.lifecycle.to_string()),
        ("--progress", a.progress.to_string()),
        ("--pictures", a.pictures.to_string()),
        ("--picture-bytes", a.picture_bytes.to_string()),
        ("--progress-us", config.progress_us.to_string()),
        ("--retirement-ms", config.retirement.as_millis().to_string()),
        ("--software-threads", "1".into()),
        ("--seek-seed-us", "1000000".into()),
        ("--seek-min-us", "250000".into()),
        ("--seek-max-us", "3000000".into()),
        ("--seek-history-weight", "3".into()),
    ] {
        args.extend([flag.to_string(), value]);
    }
    args
}

struct Process {
    child: Child,
    diagnostics: Option<mpsc::Receiver<Vec<u8>>>,
}
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Process {
    fn spawn(args: &[String]) -> Self {
        let child = Command::new(env!("CARGO_BIN_EXE_weftcut-video-host"))
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut owner = Self {
            child,
            diagnostics: None,
        };
        let mut stderr = owner.child.stderr.take().unwrap();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut log = Vec::new();
            stderr.read_to_end(&mut log).unwrap();
            let _ = tx.send(log);
        });
        owner.diagnostics = Some(rx);
        owner
    }
    fn connect(config: &worker::Launch) -> (Self, App) {
        let mut owner = Self::spawn(&arguments(config));
        let app = App::connect(
            owner.child.stdout.take().unwrap(),
            owner.child.stdin.take().unwrap(),
            config,
        );
        (owner, app)
    }
    fn exit(mut self, status: i32) -> Vec<u8> {
        let log = self
            .diagnostics
            .take()
            .unwrap()
            .recv_timeout(WATCH)
            .expect("worker failed to exit");
        let actual = self.child.wait().unwrap();
        assert_eq!(
            actual.code(),
            Some(status),
            "{}",
            String::from_utf8_lossy(&log)
        );
        log
    }
}

#[test]
fn launch_requires_every_argument_and_rejects_invalid_values_before_output() {
    let args = arguments(&launch(Mode::Viewer));
    let rejected = |args: &[String]| {
        let mut child = Process::spawn(args);
        drop(child.child.stdin.take());
        let mut reader = child.child.stdout.take().unwrap();
        let log = child.exit(2);
        assert!(!log.is_empty());
        let mut bytes = vec![];
        reader.read_to_end(&mut bytes).unwrap();
        assert!(bytes.is_empty());
    };
    for i in (0..args.len()).step_by(2) {
        let mut missing = args.clone();
        missing.drain(i..i + 2);
        rejected(&missing);
        let mut invalid = args.clone();
        invalid[i + 1] = match args[i].as_str() {
            "--worker"
            | "--max-header-bytes"
            | "--retirement-ms"
            | "--pictures"
            | "--picture-bytes"
            | "--max-payload-bytes" => "0",
            "--lifecycle" => "1",
            "--software-threads" => "17",
            "--seek-min-us" => "4000000",
            _ => "-1",
        }
        .into();
        rejected(&invalid)
    }
    let mut duplicate = args.clone();
    duplicate.extend(args[0..2].iter().cloned());
    rejected(&duplicate);
    rejected(&args[..args.len() - 1]);
    let mut unknown = args;
    unknown.extend(["--extra".into(), "1".into()]);
    rejected(&unknown)
}

#[test]
fn viewer_process_publishes_releases_and_parks_before_bye() {
    let (child, mut app) = Process::connect(&launch(Mode::Viewer));
    app.hello();
    let scope = app.ready(stage(1, 1));
    app.send(observe(scope, 1));
    let r = app.next(Kind::Picture);
    let Message::Picture(p) = r.message else {
        unreachable!()
    };
    assert!(!r.payload.is_empty());
    let t = p.publication;
    app.send(Release {
        scope,
        epoch: t.epoch,
        output_set: t.output_set,
        output: t.output,
        ticket: t.ticket,
    });
    app.send(Park {
        command: U(1),
        target: ParkTarget::Scope(scope),
    });
    let end = app.ended(1);
    assert_eq!(end.reason, Reason::Parked);
    assert_eq!(end.final_counters.released, U(1));
    app.next(Kind::Parked);
    app.send(shutdown());
    assert_eq!(app.bye().fatal, None);
    child.exit(0);
}

#[test]
fn inspection_process_revises_and_shuts_down() {
    let (child, mut app) = Process::connect(&launch(Mode::Inspection));
    app.hello();
    revisions(&mut app, false);
    app.send(shutdown());
    app.bye();
    child.exit(0);
}

#[test]
fn shutdown_accepts_a_half_closed_pipe() {
    let (child, mut app) = Process::connect(&launch(Mode::Inspection));
    app.hello();
    app.ready(stage(1, 1));
    app.send(shutdown());
    app.disconnect();
    assert_eq!(app.ended(1).reason, Reason::Shutdown);
    assert_eq!(app.bye().fatal, None);
    child.exit(0);
}

#[test]
fn process_loses_the_application_at_each_phase() {
    for phase in Loss::ALL {
        let (child, mut app) = Process::connect(&launch(Mode::Inspection));
        app.lose(phase);
        child.exit(3);
        app.terminal(transport::Terminal::Eof);
    }
}

#[test]
fn stalled_process_distinguishes_lost_input_from_an_expired_shutdown() {
    for (shutdown_sent, close) in [(false, true), (true, true), (true, false)] {
        let mut config = launch(Mode::Viewer);
        config.retirement = Duration::from_secs(3);
        let mut child = Process::spawn(&arguments(&config));
        let (stall, gate) = Stall::new(child.child.stdout.take().unwrap());
        let mut app = App::connect(stall, child.child.stdin.take().unwrap(), &config);
        app.stall(&gate);
        if shutdown_sent {
            app.send(shutdown())
        }
        if close {
            app.disconnect()
        }
        child.exit(if !shutdown_sent { 3 } else { 6 });
        drop(gate);
        app.terminal(transport::Terminal::Truncated);
    }
}

struct Damage {
    pipe: std::process::ChildStdin,
    flushes: usize,
    truncate: bool,
}

impl Write for Damage {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        if self.flushes == 1 && b.starts_with(b"WCVP") {
            self.flushes += 1;
            if self.truncate {
                self.pipe.write_all(&b[..1])?
            } else {
                self.pipe.write_all(b"XXXX")?;
                self.pipe.write_all(&b[4..])?
            }
            return Ok(b.len());
        }
        if self.truncate && self.flushes > 1 {
            return Ok(b.len());
        }
        self.pipe.write(b)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.flushes += 1;
        self.pipe.flush()
    }
}

#[test]
fn malformed_and_truncated_input_have_distinct_statuses() {
    let config = launch(Mode::Inspection);
    for truncate in [true, false] {
        let mut child = Process::spawn(&arguments(&config));
        let damage = Damage {
            pipe: child.child.stdin.take().unwrap(),
            flushes: 0,
            truncate,
        };
        let mut app = App::connect(child.child.stdout.take().unwrap(), damage, &config);
        app.hello();
        app.send(stage(1, 0));
        if truncate {
            app.disconnect();
            child.exit(5);
            app.terminal(transport::Terminal::Eof);
        } else {
            let Message::ProtocolError(p) = app.next(Kind::ProtocolError).message else {
                unreachable!()
            };
            assert_eq!(p.kind, Violation::Magic);
            app.terminal(transport::Terminal::Protocol(Violation::Magic));
            child.exit(4);
        }
    }
}

#[test]
fn impossible_shared_launch_fails_before_output() {
    let mut config = launch(Mode::Viewer);
    config.delivery = Delivery::SharedD3d11;
    // A Windows viewer still needs room for picture records even when the
    // payload budget is zero. Other platforms reject the route itself.
    #[cfg(windows)]
    {
        config.allowance.pictures = 0;
    }
    let mut child = Process::spawn(&arguments(&config));
    drop(child.child.stdin.take());
    let mut output = child.child.stdout.take().unwrap();
    let diagnostic = child.exit(2);
    assert!(!diagnostic.is_empty());
    assert_eq!(output.read(&mut [0; 1]).unwrap(), 0);
}

#[cfg(windows)]
#[test]
fn parent_reads_d3d11va_from_its_own_pool_and_releases_the_child() {
    let config = shared::config(Mode::Viewer);
    let (child, mut app) = Process::connect(&config);
    app.hello();
    if let Some(p) = app.shared_plan(shared::video(1)) {
        let (grant, pool) = app.shared_grant(&p, 1);
        app.send(grant);
        let ready = app.shared_ready(&p);
        app.send(observe(ready.scope, 1));
        if let Some(pic) = app.decoded_picture() {
            let t = pic.publication;
            assert_eq!(pic.scope, p.scope);
            assert_eq!(pic.selections.len(), 1);
            let bytes = pool.read(t.output);
            assert!(bytes.as_chunks::<4>().0.iter().all(|px| px[3] == 255));
            assert!(bytes
                .as_chunks::<4>()
                .0
                .windows(2)
                .any(|pair| pair[0] != pair[1]));
            app.send(Release {
                scope: p.scope,
                epoch: t.epoch,
                output_set: t.output_set,
                output: t.output,
                ticket: t.ticket,
            });
            app.send(Park {
                command: U(1),
                target: ParkTarget::Scope(p.scope),
            });
            let end = app.ended(1);
            assert_eq!(end.reason, Reason::Parked);
            assert_eq!(end.final_counters.released, U(1));
            assert!(end.final_counters.decoder.frames_decoded.0 > 0);
            app.next(Kind::Parked);
        }
    }
    app.send(shutdown());
    assert_eq!(app.bye().fatal, None);
    child.exit(0);
}

#[cfg(target_os = "macos")]
#[test]
fn announced_iosurfaces_match_consecutive_byte_pictures_at_publication() {
    for divisor in [1, 2, 4] {
        compare_iosurfaces(divisor);
    }
}

#[cfg(target_os = "macos")]
fn compare_iosurfaces(divisor: u16) {
    use objc2_io_surface::IOSurfaceLockOptions;
    use weftcut_iosurface::{Inbox, Parent, Pool};

    let name = format!("test.viewer.{}.{divisor}", std::process::id());
    let inbox = Inbox::register(&name).unwrap();
    // A valid introduction from a different process must leave the worker's
    // return port available and its own inbox empty.
    let impostor = Parent::connect(&name).unwrap();
    let delivery = Delivery::SharedIosurface;
    let mut config = launch(Mode::Viewer);
    config.delivery = delivery;
    config.limits.max_payload_bytes = U(0);
    config.allowance.picture_bytes = 0;
    let mut args = arguments(&config);
    args.extend(["--rendezvous".into(), name]);
    let mut worker = Process::spawn(&args);
    let mut app = App::connect(
        worker.child.stdout.take().unwrap(),
        worker.child.stdin.take().unwrap(),
        &config,
    );
    app.hello();
    let peer = inbox.receive(worker.child.id(), 0).unwrap();

    let mut scene = stage(1, 1);
    scene.render_divisor = divisor.try_into().unwrap();
    let root = &mut scene.project.get_mut("compositions").unwrap()["timeline"];
    root["fps"] = serde_json::json!({"num":25,"den":1});
    let (reference, mut bytes) = Process::connect(&launch(Mode::Viewer));
    bytes.hello();
    let scope = bytes.ready(scene.clone());
    app.send(Stage {
        delivery,
        require_hardware: true,
        ..scene
    });
    let Message::Planned(p) = app.next(Kind::Planned).message else {
        unreachable!()
    };
    assert_eq!(p.delivery, delivery);
    assert!(p.adapter_luid.is_none() && p.require_hardware);
    assert_eq!(
        (p.width, p.height),
        (320 / u32::from(divisor), 240 / u32::from(divisor))
    );
    assert_eq!(p.slots[0].source_kind, SourceKind::Planes);
    let tags = [31, 17, 9];
    let pool = Pool::allocate(p.width, p.height, tags.len() as u16).unwrap();
    pool.send(&peer, &tags).unwrap();
    app.send(Grant {
        outputs: Outputs::SharedIosurface {
            output_set: U(91),
            width: p.width,
            height: p.height,
            format: Rgba::Rgba8,
            alpha: Premultiplied::Premultiplied,
            reservation_ids: tags.map(U).to_vec(),
        },
        ..app.grant(&p)
    });
    let Message::Ready(ready) = app.next(Kind::Ready).message else {
        unreachable!()
    };
    assert_eq!(ready.delivery, delivery);
    assert_eq!(usize::from(ready.output_count), tags.len());
    assert!(impostor.receive(tags[0]).is_err());
    let mut previous = vec![vec![]; tags.len()];
    for frame in 0..tags.len() * 3 {
        let observation = Observe {
            audible_us: I(frame as i64 * 40000),
            ..observe(scope, frame as u64 + 1)
        };
        bytes.send(observation.clone());
        let expected = bytes.next(Kind::Picture);
        let Message::Picture(b) = expected.message else {
            unreachable!()
        };
        app.send(Observe {
            scope: p.scope,
            ..observation
        });
        let r = app.next(Kind::Picture);
        let Message::Picture(pic) = r.message else {
            unreachable!()
        };
        let slot = usize::from(pic.publication.output);
        let surface = pool.surface(slot);
        let mut actual = Vec::with_capacity(expected.payload.len());
        // SAFETY: The publication excludes writes until Release. Read only
        // the packed portion of each row during the read-only lock.
        unsafe {
            let flags = IOSurfaceLockOptions::ReadOnly;
            assert_eq!(surface.lock(flags, std::ptr::null_mut()), 0);
            let base = surface.base_address().as_ptr().cast::<u8>();
            for y in 0..surface.height() {
                actual.extend_from_slice(std::slice::from_raw_parts(
                    base.add(y * surface.bytes_per_row()),
                    surface.width() * 4,
                ));
            }
            assert_eq!(surface.unlock(flags, std::ptr::null_mut()), 0);
        }
        assert!(r.payload.is_empty());
        assert_eq!(pic.delivery, delivery);
        assert_eq!(slot, frame % tags.len());
        assert_eq!(pic.publication.position_us, b.publication.position_us);
        assert_eq!(actual.len(), expected.payload.len());
        assert!(
            actual != previous[slot],
            "stale output {slot} on frame {frame}"
        );
        for (rgba, straight) in actual
            .as_chunks::<4>()
            .0
            .iter()
            .zip(expected.payload.as_chunks::<4>().0)
        {
            let alpha = u32::from(straight[3]);
            assert_eq!(rgba[3], straight[3]);
            for c in 0..3 {
                assert_eq!(
                    u32::from(rgba[c]),
                    (u32::from(straight[c]) * alpha + 127) / 255
                );
            }
        }
        previous[slot] = actual;
        for (host, picture) in [(&app, pic), (&bytes, b)] {
            let t = picture.publication;
            host.send(Release {
                scope: picture.scope,
                epoch: t.epoch,
                output_set: t.output_set,
                output: t.output,
                ticket: t.ticket,
            });
        }
    }
    for (mut host, child) in [(app, worker), (bytes, reference)] {
        host.send(shutdown());
        host.ended(1);
        assert_eq!(host.bye().fatal, None);
        child.exit(0);
    }
}

#[cfg(target_os = "macos")]
#[test]
fn withdrawn_iosurface_answer_drains_before_the_replacement_grant() {
    use weftcut_iosurface::{Inbox, Pool, MAX_OUTPUTS};
    let name = format!("test.cross.{}", std::process::id());
    let inbox = Inbox::register(&name).unwrap();
    let delivery = Delivery::SharedIosurface;
    let mut config = launch(Mode::Viewer);
    config.delivery = delivery;
    let mut args = arguments(&config);
    args.extend(["--rendezvous".into(), name]);
    let mut worker = Process::spawn(&args);
    let mut input = worker.child.stdin.take().unwrap();
    let mut output = worker.child.stdout.take().unwrap();
    let limits = config.limits;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        while let Some(record) = Record::read(&mut output, &mut vec![], limits, None).unwrap() {
            if tx.send(record).is_err() {
                break;
            }
        }
    });
    // Serialize the first answer with its original acknowledgement so
    // delivery after Parked represents an unseen crossing withdrawal.
    let mut send = |serial, seen, message| {
        Record {
            version: Version::CURRENT,
            worker: config.worker,
            serial: (serial != 0).then_some(U(serial)),
            seen: (serial != 0).then_some(U(seen)),
            message,
            payload: vec![],
        }
        .write(&mut input, limits, None)
        .unwrap()
    };
    let next = |kind| loop {
        let r = rx.recv_timeout(WATCH).unwrap();
        if r.message.kind() == kind {
            break r;
        }
        assert!(
            matches!(
                r.message,
                Message::Progress(_) | Message::Retired(_) | Message::Ended(_)
            ),
            "unexpected {:?}",
            r.message
        );
    };
    send(
        0,
        0,
        Hello {
            deliveries: vec![delivery],
            ..config.offer()
        }
        .into(),
    );
    next(Kind::HelloAck);
    let peer = inbox.receive(worker.child.id(), 0).unwrap();
    let scene = |n| Stage {
        delivery,
        require_hardware: true,
        ..stage(n, 0)
    };
    send(1, 0, scene(1).into());
    let quote = next(Kind::Planned);
    let seen = quote.serial.unwrap().0;
    let Message::Planned(p) = quote.message else {
        unreachable!()
    };
    let Err(error) = Pool::allocate(p.width, p.height, MAX_OUTPUTS + 1) else {
        panic!("oversize pool")
    };
    assert!(error.contains("Mach grant limit"));
    let enqueue = |start| {
        let tags: Vec<_> = (start..start + 8).collect();
        let pool = Pool::allocate(p.width, p.height, tags.len() as u16).unwrap();
        pool.send(&peer, &tags).unwrap();
        (pool, tags.into_iter().map(U).collect::<Vec<_>>())
    };
    let grant = |p: &Planned, reservation_ids| Grant {
        command: p.command,
        request: p.request,
        scope: p.scope,
        plan: p.plan,
        decoder_threads: 0,
        max_active_decoders: 0,
        allow_spare: false,
        retained_credits: vec![],
        fixed_reservation: p.command,
        outputs: Outputs::SharedIosurface {
            output_set: p.command,
            width: p.width,
            height: p.height,
            format: Rgba::Rgba8,
            alpha: Premultiplied::Premultiplied,
            reservation_ids,
        },
    };
    let (_old, first) = enqueue(10u64);
    let (_new, second) = enqueue(20u64);
    send(
        2,
        seen,
        Park {
            command: U(1),
            target: ParkTarget::Scope(p.scope),
        }
        .into(),
    );
    next(Kind::Withdrawn);
    let parked = next(Kind::Parked);
    send(3, seen, grant(&p, first).into());
    send(4, parked.serial.unwrap().0, scene(2).into());
    let quote = next(Kind::Planned);
    let Message::Planned(p) = quote.message else {
        unreachable!()
    };
    let count = second.len();
    send(5, quote.serial.unwrap().0, grant(&p, second).into());
    let record = next(Kind::Ready);
    let Message::Ready(ready) = record.message else {
        unreachable!()
    };
    assert_eq!(usize::from(ready.output_count), count);
    assert_eq!(ready.scope, p.scope);
    send(6, record.serial.unwrap().0, shutdown().into());
    next(Kind::Bye);
    worker.exit(0);
}

#[test]
fn supplied_title_survives_denial_and_replacement_but_a_new_process_starts_empty() {
    let red = [255, 0, 0, 255, 0, 255, 0, 255];
    let blue = [0, 0, 255, 255, 255, 255, 0, 255];
    let mut config = launch(Mode::Viewer);
    config.store_bytes = red.len() as u64;
    for _ in 0..2 {
        config.worker.0 += 1;
        let (child, mut app) = Process::connect(&config);
        app.hello();
        app.send(title(1, 11));
        let Message::Refused(r) = app.next(Kind::Refused).message else {
            panic!()
        };
        assert_eq!(r.reason, Reason::Refused(Refusal::MissingKeys(vec![U(11)])));
        let mut previous = None;
        for (n, key, upload, expected) in [
            (2, 11, true, red),
            (3, 12, true, blue),
            (4, 12, false, blue),
            (5, 12, false, blue),
            (6, 11, true, red),
        ] {
            if upload {
                app.send(Retain { keys: vec![] });
                supply(&mut app, key, 2, 1, &expected, None);
            }
            app.send(title(n, key));
            let Message::Planned(p) = app.next(Kind::Planned).message else {
                panic!()
            };
            if n == 3 {
                app.send(DenyPlan {
                    scope: p.scope,
                    command: p.command,
                    request: p.request,
                    plan: p.plan,
                    reason: Denial::Bytes,
                    detail: "busy".into(),
                });
                app.next(Kind::Refused);
                assert_eq!(app.ended(n).reason, Reason::AdmissionDenied(Denial::Bytes));
                continue;
            }
            app.send(app.grant(&p));
            if let Some(old) = previous.replace(n) {
                let counters = app.ended(old).final_counters.decoder;
                assert_eq!(counters.stills_decoded, U(0));
                assert_eq!(counters.stills_reused, U(u64::from(old == 5)));
            }
            app.next(Kind::Ready);
            app.send(observe(p.scope, 1));
            let r = app.next(Kind::Picture);
            let Message::Picture(pic) = r.message else {
                panic!()
            };
            let mut canvas = vec![0; 8 * 6 * 4];
            let at = (3 * 8 + 3) * 4;
            canvas[at..at + expected.len()].copy_from_slice(&expected);
            assert_eq!(r.payload, canvas);
            let t = pic.publication;
            app.send(Release {
                scope: p.scope,
                epoch: t.epoch,
                output_set: t.output_set,
                output: t.output,
                ticket: t.ticket,
            });
        }
        app.send(shutdown());
        assert_eq!(app.ended(6).final_counters.decoder.stills_reused, U(0));
        assert_eq!(app.bye().fatal, None);
        child.exit(0);
    }
}

#[test]
fn supplied_rows_reach_a_process_with_no_picture_payload_allowance() {
    #[cfg(windows)]
    let config = shared::config(Mode::Viewer);
    #[cfg(target_os = "macos")]
    let config = worker::Launch {
        delivery: Delivery::SharedIosurface,
        ..launch(Mode::Viewer)
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let config = launch(Mode::Inspection);
    let mut config = config;
    config.limits.max_payload_bytes = U(0);
    config.allowance.picture_bytes = 0;
    config.store_bytes = 8;
    #[cfg(target_os = "macos")]
    let (child, mut app, peer) = {
        let name = format!("test.pictures.{}", std::process::id());
        let inbox = weftcut_iosurface::Inbox::register(&name).unwrap();
        let mut args = arguments(&config);
        args.extend(["--rendezvous".into(), name]);
        let mut child = Process::spawn(&args);
        let mut app = App::connect(
            child.child.stdout.take().unwrap(),
            child.child.stdin.take().unwrap(),
            &config,
        );
        app.hello();
        let peer = inbox.receive(child.child.id(), 0).unwrap();
        (child, app, peer)
    };
    #[cfg(not(target_os = "macos"))]
    let (child, mut app) = {
        let (child, mut app) = Process::connect(&config);
        app.hello();
        (child, app)
    };
    let scene = |n| Stage {
        delivery: config.delivery,
        require_hardware: config.mode == Mode::Viewer,
        ..title(n, 42)
    };
    app.send(scene(1));
    let Message::Refused(r) = app.next(Kind::Refused).message else {
        panic!()
    };
    assert_eq!(r.reason, Reason::Refused(Refusal::MissingKeys(vec![U(42)])));
    supply(&mut app, 42, 2, 1, &[255; 8], None);
    app.send(scene(2));
    let Message::Planned(p) = app.next(Kind::Planned).message else {
        panic!()
    };
    assert_eq!(p.delivery, config.delivery);
    #[cfg(windows)]
    let (grant, _pool) = app.shared_grant(&p, 1);
    #[cfg(target_os = "macos")]
    let (_pool, grant) = {
        let pool = weftcut_iosurface::Pool::allocate(p.width, p.height, 1).unwrap();
        pool.send(&peer, &[5]).unwrap();
        let grant = Grant {
            outputs: Outputs::SharedIosurface {
                output_set: U(1),
                width: p.width,
                height: p.height,
                format: Rgba::Rgba8,
                alpha: Premultiplied::Premultiplied,
                reservation_ids: vec![U(5)],
            },
            ..app.grant(&p)
        };
        (pool, grant)
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let grant = app.grant(&p);
    app.send(grant);
    app.next(Kind::Ready);
    app.send(observe(p.scope, 1));
    let r = app.next(if config.mode == Mode::Viewer {
        Kind::Picture
    } else {
        Kind::Inspection
    });
    assert!(r.payload.is_empty());
    app.send(shutdown());
    app.ended(2);
    assert_eq!(app.bye().fatal, None);
    child.exit(0);
}
