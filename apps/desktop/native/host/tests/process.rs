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
            "--transport",
            match config.transport {
                Transport::Planes => "planes",
                Transport::SharedD3d11 => "shared-d3d11",
            }
            .into(),
        ),
        ("--max-header-bytes", l.max_header_bytes.to_string()),
        ("--max-payload-bytes", l.max_payload_bytes.0.to_string()),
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
    config.transport = Transport::SharedD3d11;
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
