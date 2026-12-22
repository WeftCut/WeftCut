use super::*;

#[test]
fn shutdown_allows_immediate_input_close() {
    let (mut app, rx) = real(Mode::Inspection);
    app.ready(stage(1, 1));
    app.send(shutdown());
    app.disconnect();
    assert_eq!(app.ended(1).reason, Reason::Shutdown);
    assert_eq!(app.bye().fatal, None);
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
}

struct Listening<R>(R, mpsc::Sender<()>);
impl<R: io::Read> io::Read for Listening<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let _ = self.1.send(());
        self.0.read(buf)
    }
}

struct HoldFlush<W> {
    pipe: W,
    hold: Probe,
    handshake: bool,
    fail: bool,
}
impl<W: io::Write> io::Write for HoldFlush<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.pipe.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        if !std::mem::take(&mut self.handshake) {
            (self.hold)(Point::Flush);
            if self.fail {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
        }
        self.pipe.flush()
    }
}

// Keep the producer at retirement until the reader is inside the next read.
fn pending_final_flush<R, W>(
    input_stream: impl FnOnce(io::PipeReader) -> R,
    output_stream: impl FnOnce(io::PipeWriter) -> W,
    fail: bool,
) -> (App, mpsc::Receiver<Ending>, Gate, Gate)
where
    R: io::Read + Send + 'static,
    W: io::Write + Send + 'static,
{
    let config = launch(Mode::Inspection);
    let (mut app, input, pipe) = pipes(&config);
    let (flush, hold) = Gate::at(Point::Flush);
    let (end, seen) = Gate::at(Point::InputEnded);
    let (retired, r) = Gate::at(Point::Retired);
    let (reading, read) = mpsc::channel();
    let (after, shutdown_seen) = Gate::at(Point::After(Kind::Shutdown));
    let rx = with_streams(
        config,
        Listening(input_stream(input), reading),
        HoldFlush {
            pipe: output_stream(pipe),
            hold,
            handshake: true,
            fail,
        },
        vec![r, seen, shutdown_seen],
    );
    app.hello();
    app.send(shutdown());
    after.wait();
    retired.wait();
    read.try_iter().for_each(drop);
    after.open();
    read.recv_timeout(WATCH).unwrap();
    retired.open();
    flush.wait();
    (app, rx, end, flush)
}

#[test]
fn main_record_crossing_bye_during_the_final_flush_ends_cleanly() {
    // Keep Bye invisible to the application's Conversation until flush.
    let (mut app, rx, end, flush) =
        pending_final_flush(std::convert::identity, io::BufWriter::new, false);
    app.send(Fault {
        scope: None,
        kind: FaultKind::Delivery,
        origin: Origin::Main,
        message: "consumer closed".into(),
    });
    end.wait();
    end.open();
    flush.open();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Bye);
    assert_eq!(app.bye().fatal, None);
    assert!(matches!(app.log.last(), Some(Message::Bye(_))));
}

#[test]
fn close_after_reading_bye_leaves_the_final_flush_in_charge() {
    for fail in [false, true] {
        let (mut app, rx, end, flush) =
            pending_final_flush(std::convert::identity, std::convert::identity, fail);
        assert_eq!(app.bye().fatal, None);
        app.disconnect();
        end.wait();
        end.open();
        flush.open();
        assert_eq!(
            rx.recv_timeout(WATCH).unwrap(),
            if fail { Ending::Transport } else { Ending::Bye }
        );
    }
}

struct FailingEnd(io::PipeReader);
impl io::Read for FailingEnd {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self.0.read(buf) {
            Ok(0) => Err(io::ErrorKind::ConnectionReset.into()),
            read => read,
        }
    }
}

#[test]
fn a_read_failure_interrupts_the_wait_for_the_final_flush() {
    let (mut app, rx, end, flush) = pending_final_flush(FailingEnd, std::convert::identity, false);
    assert_eq!(app.bye().fatal, None);
    app.disconnect();
    end.wait();
    end.open();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Transport);
    flush.open();
}

#[test]
fn zero_retirement_rejects_launch_before_any_io() {
    let mut config = launch(Mode::Inspection);
    config.retirement = std::time::Duration::ZERO;
    let (mut app, input, output) = pipes(&config);
    app.disconnect();
    let result = worker::run(
        input,
        output,
        config,
        Arc::new(DecoderFactory::new(1).unwrap()),
    );
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidInput);
    app.terminal(transport::Terminal::Eof);
    assert!(app.log.is_empty());
}

#[test]
fn a_detected_protocol_fault_survives_later_input_loss() {
    let mut config = launch(Mode::Inspection);
    config.limits.max_header_bytes = 4096;
    let (mut app, input, output) = pipes(&config);
    let (reading, read) = mpsc::channel();
    let (unbind, u) = Gate::at(Point::Unbinding);
    let (after, a) = Gate::at(Point::After(Kind::Fault));
    let (retired, r) = Gate::at(Point::Retired);
    let (end, eof) = Gate::at(Point::InputEnded);
    let rx = with_streams(
        config,
        Listening(input, reading),
        output,
        vec![u, a, r, eof],
    );
    app.hello();
    let scope = app.ready(stage(1, 0));
    // Fault fits but Ended carrying the same cause and counters exceeds the ceiling.
    app.send(Fault {
        scope: Some(scope),
        kind: FaultKind::Delivery,
        origin: Origin::Main,
        message: "m".repeat(3500),
    });
    after.wait();
    unbind.wait();
    read.try_iter().for_each(drop);
    after.open();
    read.recv_timeout(WATCH).unwrap();
    unbind.open();
    retired.wait();
    app.disconnect();
    end.wait();
    end.open();
    retired.open();
    assert_eq!(
        rx.recv_timeout(WATCH).unwrap(),
        Ending::Protocol(Violation::Limit)
    );
    app.next(Kind::ProtocolError);
    app.terminal(transport::Terminal::Protocol(Violation::Limit));
}

#[test]
fn protocol_diagnosis_waits_for_its_flush() {
    struct Corrupt(io::PipeWriter, bool);
    impl io::Write for Corrupt {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if self.1 {
                self.1 = false;
                self.0.write_all(&[0])?;
                self.0.write_all(&buf[1..])?;
                Ok(buf.len())
            } else {
                self.0.write(buf)
            }
        }
        fn flush(&mut self) -> io::Result<()> {
            self.1 = true;
            self.0.flush()
        }
    }
    let config = launch(Mode::Inspection);
    let (input, parent) = io::pipe().unwrap();
    let (child, pipe) = io::pipe().unwrap();
    let mut app = App::connect(child, Corrupt(parent, false), &config);
    let (flush, hold) = Gate::at(Point::Flush);
    let (tx, rx) = mpsc::channel();
    let waiting = tx.clone();
    thread::spawn(move || {
        let end = worker::run_inner(
            input,
            HoldFlush {
                pipe,
                hold,
                handshake: true,
                fail: false,
            },
            config,
            Arc::new(DecoderFactory::new(1).unwrap()),
            Arc::new(move |point| {
                if point == Point::OutputPending {
                    let _ = waiting.send(None);
                }
            }),
        )
        .unwrap();
        tx.send(Some(end)).unwrap();
    });
    app.hello();
    app.send(stage(1, 0));
    flush.wait();
    app.next(Kind::ProtocolError);
    app.terminal(transport::Terminal::Protocol(Violation::Magic));
    assert_eq!(
        rx.recv_timeout(WATCH).unwrap(),
        None,
        "returned before the held flush"
    );
    flush.open();
    loop {
        if let Some(end) = rx.recv_timeout(WATCH).unwrap() {
            assert_eq!(end, Ending::Protocol(Violation::Magic));
            break;
        }
    }
}

#[test]
fn loss_closes_admission_to_final_reports() {
    let (ended, e) = Gate::at(Point::InputEnded);
    let (unbind, u) = Gate::at(Point::Unbinding);
    let (mut app, rx) = controlled(launch(Mode::Inspection), vec![e, u]);
    app.ready(stage(1, 0));
    app.disconnect();
    ended.wait();
    unbind.wait();
    ended.open();
    unbind.open();
    assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::ApplicationLost);
    app.terminal(transport::Terminal::Eof);
    assert!(!app
        .log
        .iter()
        .any(|m| matches!(m, Message::Ended(_) | Message::Retired(_))));
}

#[test]
fn a_decoder_ignoring_cancellation_triggers_the_retirement_watchdog() {
    struct Blocking(DecoderFactory, Probe);
    struct Blocked(Box<dyn e::FrameSource>, Probe);
    impl e::FrameSourceFactory for Blocking {
        fn supports(
            &self,
            s: &e::Source,
            t: e::Transport,
        ) -> Result<e::InputRequirements, e::Refusal> {
            self.0.supports(s, t)
        }
        fn open(
            &self,
            s: &e::Source,
            c: &e::OpenContext,
            cancel: &e::Cancel,
        ) -> Result<Box<dyn e::FrameSource>, e::OpenError> {
            Ok(Box::new(Blocked(
                self.0.open(s, c, cancel)?,
                self.1.clone(),
            )))
        }
    }
    impl e::FrameSource for Blocked {
        fn input(&self) -> &e::Input {
            self.0.input()
        }
        fn frame_at_or_before(
            &mut self,
            t: i64,
            c: &e::Cancel,
            work: &mut e::DecodeWork,
        ) -> Result<e::Decode, e::SourceError> {
            (self.1)(Point::Decode);
            self.0.frame_at_or_before(t, c, work)
        }
    }
    static FIRED: std::sync::OnceLock<mpsc::Sender<()>> = std::sync::OnceLock::new();
    let (signal, fired) = mpsc::channel();
    FIRED.set(signal).unwrap();
    let mut config = launch(Mode::Inspection);
    config.retirement = std::time::Duration::from_millis(100);
    config.on_stuck = || {
        let _ = FIRED.get().unwrap().send(());
        std::panic::resume_unwind(Box::new(()))
    };
    let (decode, hold) = Gate::at(Point::Decode);
    let (mut app, rx) = start(
        config,
        Arc::new(Blocking(DecoderFactory::new(1).unwrap(), hold)),
    );
    let scope = app.ready(stage(1, 1));
    app.send(observe(scope, 1));
    let Message::Capacity(q) = app.next(Kind::Capacity).message else {
        unreachable!()
    };
    let grant = app.batch(&q);
    app.send(grant);
    decode.wait();
    app.send(shutdown());
    fired.recv_timeout(WATCH).expect("watchdog did not fire");
    decode.open();
    app.ended(1);
    app.bye();
    rx.recv_timeout(WATCH).unwrap();
}

#[test]
fn damaged_input_is_transport_failure_even_after_shutdown() {
    struct Damaged(io::PipeReader, Option<bool>);
    impl io::Read for Damaged {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let n = self.0.read(buf)?;
            if n != 0 {
                return Ok(n);
            }
            match self.1.take() {
                Some(true) => Err(io::ErrorKind::BrokenPipe.into()),
                Some(false) => b"W".as_slice().read(buf),
                None => Ok(0),
            }
        }
    }
    for shutdown_sent in [false, true] {
        for io_error in [false, true] {
            let config = launch(Mode::Inspection);
            let (mut app, input, output) = pipes(&config);
            let (retired, r) = Gate::at(Point::Retired);
            let (stopped, s) = Gate::at(Point::InputEnded);
            let rx = with_streams(config, Damaged(input, Some(io_error)), output, vec![r, s]);
            app.hello();
            if shutdown_sent {
                app.send(shutdown())
            }
            app.disconnect();
            stopped.wait();
            stopped.open();
            retired.wait();
            retired.open();
            assert_eq!(rx.recv_timeout(WATCH).unwrap(), Ending::Transport);
            app.terminal(transport::Terminal::Eof);
        }
    }
}
