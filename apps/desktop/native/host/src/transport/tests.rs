use super::*;
use crate::wire::{conversation_tests::*, tests::*};
use std::{
    io::{self, Read, Write},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const WATCH: Duration = Duration::from_secs(30);
const SPACE: Allowance = Allowance {
    lifecycle: 2,
    progress: 1,
    pictures: 1,
    picture_bytes: 8,
};

// The peer can read each complete record. Its writer keeps the slot until
// the test permits that flush to return. Dropping the sender lets it drain.
pub(crate) fn stepped_output(pipe: io::PipeWriter) -> (impl Write, mpsc::Sender<()>) {
    struct Stepped(io::PipeWriter, mpsc::Receiver<()>);
    impl Write for Stepped {
        fn write(&mut self, b: &[u8]) -> io::Result<usize> {
            self.0.write(b)
        }
        fn flush(&mut self) -> io::Result<()> {
            self.0.flush()?;
            if let Err(mpsc::RecvTimeoutError::Timeout) = self.1.recv_timeout(WATCH) {
                panic!("flush was never released")
            }
            Ok(())
        }
    }
    let (step, wait) = mpsc::channel();
    (Stepped(pipe, wait), step)
}

fn watched(f: impl FnOnce() + Send + 'static) {
    let (tx, rx) = mpsc::channel();
    let t = thread::spawn(move || {
        f();
        tx.send(()).unwrap();
    });
    assert!(rx.recv_timeout(WATCH).is_ok(), "operation did not return");
    t.join().unwrap();
}

#[test]
fn input_dispatch_is_ordered_unlocked_and_stops_at_first_fault() {
    watched(|| {
        let (mut input, mut parent) = io::pipe().unwrap();
        let (reader, writer) = connect(io::sink(), Endpoint::Worker, parked(), SPACE).unwrap();
        for r in [
            record(stage(), 1),
            record(observe(), 2),
            record(answer(), 3),
            record(answer(), 4),
            record(release(), 5),
        ] {
            parent.write_all(&bytes(&r)).unwrap();
        }
        let id = thread::current().id();
        let mut received = vec![];
        let end = reader.run(&mut input, |event| {
            assert_eq!(thread::current().id(), id);
            let Incoming::Message(r) = event else {
                panic!("unexpected stale")
            };
            received.push(r.message.kind());
            if r.message.kind() == Kind::Stage {
                writer.send(planned().into(), vec![]).unwrap();
            }
        });
        assert_eq!(end, Terminal::Protocol(Violation::Answer));
        assert_eq!(received, [Kind::Stage, Kind::Observe]);
        assert_eq!(
            Record::read(&mut input, &mut vec![], LIMITS, None).unwrap(),
            Some(record(answer(), 4))
        );
        assert_eq!(
            writer.send(ready().into(), vec![]),
            Err(SendError::Protocol(Violation::Answer))
        );
    });
}

struct Failed;
impl Read for Failed {
    fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
        Err(io::ErrorKind::ConnectionReset.into())
    }
}
#[test]
fn boundary_eof_truncation_io_and_schema_fault_are_distinct() {
    fn terminal(r: impl Read) -> Terminal {
        let (reader, _writer) = connect(io::sink(), Endpoint::Main, serving(), SPACE).unwrap();
        reader.run(r, |_| panic!("incomplete message delivered"))
    }
    assert_eq!(terminal(io::empty()), Terminal::Eof);
    assert_eq!(
        terminal(Failed),
        Terminal::Io(io::ErrorKind::ConnectionReset)
    );
    let mut frame = bytes(&record(picture(), 3));
    for cut in [1, 23, 24, frame.len() - 8, frame.len() - 1] {
        assert_eq!(terminal(&frame[..cut]), Terminal::Truncated);
    }
    frame[24] = 255;
    assert_eq!(terminal(&frame[..]), Terminal::Protocol(Violation::Json));
}

#[test]
fn reader_switches_limits_at_ack_and_reports_stale_without_dispatch() {
    watched(|| {
        let mut h = offer();
        h.limits.max_header_bytes = 1024;
        let (mut parent, output) = io::pipe().unwrap();
        let (reader, mut writer) = connect(
            output,
            Endpoint::Worker,
            fresh(),
            Allowance {
                lifecycle: 3,
                ..SPACE
            },
        )
        .unwrap();
        let mut data = bytes(&record(h.clone(), 0));
        data.extend(bytes(&record(stage(), 1)));
        data.extend(bytes(&record(
            Park {
                command: U(4),
                target: ParkTarget::StageCommand(U(2)),
            },
            2,
        )));
        let mut oversized = stage();
        oversized.paths.insert("id".into(), "p".repeat(1024));
        data.extend(&bytes(&record(oversized, 3))[..24]);
        let mut events = vec![];
        let end = reader.run(&data[..], |event| match event {
            Incoming::Message(r) if r.message.kind() == Kind::Stage => {
                writer
                    .send(
                        Invalid {
                            scope: Scope { session: U(0), ..S },
                            command: U(2),
                            error: Invalidity::Project("bad".into()),
                            previous_scene_usable: false,
                        }
                        .into(),
                        vec![],
                    )
                    .unwrap();
            }
            Incoming::Message(r) => {
                assert_eq!(r.message.kind(), Kind::Hello);
                writer
                    .send(negotiate(&h, &offer()).unwrap().into(), vec![])
                    .unwrap();
                events.push(None);
            }
            Incoming::Drained(_) => panic!("unexpected Supply"),
            Incoming::Stale(why, _) => events.push(Some(why)),
        });
        assert_eq!(events, [None, Some(Stale::ParkRetired)]);
        assert_eq!(end, Terminal::Protocol(Violation::Limit));
        assert_eq!(writer.finish(Instant::now() + WATCH), Finish::Drained);
        let mut next = || Record::read(&mut parent, &mut vec![], LIMITS, None).unwrap();
        assert_eq!(next().unwrap().message.kind(), Kind::HelloAck);
        assert_eq!(next().unwrap().message.kind(), Kind::Invalid);
        let mut receipt = record(
            Parked {
                command: U(4),
                scope: Scope { session: U(0), ..S },
                retired_output_set: None,
            },
            2,
        );
        receipt.seen = Some(U(2));
        assert_eq!(next(), Some(receipt));
        assert_eq!(next(), None);
    });
}

struct Gate {
    entered: Option<mpsc::Sender<()>>,
    proceed: mpsc::Receiver<()>,
    bytes: mpsc::Sender<u8>,
}
impl Write for Gate {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        let Some(first) = b.first() else { return Ok(0) };
        self.bytes.send(*first).unwrap();
        if let Some(tx) = self.entered.take() {
            tx.send(()).unwrap();
            self.proceed.recv_timeout(WATCH).unwrap();
        }
        Ok(1)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn blocked_partial_record_preserves_fifo_lifecycle_and_latest_snapshot() {
    watched(|| {
        let (entered, started) = mpsc::channel();
        let (resume, proceed) = mpsc::channel();
        let (sink, data) = mpsc::channel();
        let gate = Gate {
            entered: Some(entered),
            proceed,
            bytes: sink,
        };
        let (reader, mut w) = connect(gate, Endpoint::Worker, serving(), SPACE).unwrap();
        let retired = Retired {
            scope: S,
            credits: vec![],
            fixed_reservations: vec![U(5)],
        };
        w.send(retired.clone().into(), vec![]).unwrap();
        started.recv_timeout(WATCH).unwrap();
        w.send(progress(1).into(), vec![]).unwrap();
        w.send(capacity().into(), vec![]).unwrap();
        assert_eq!(
            w.send(retired.clone().into(), vec![]),
            Err(SendError::Full(Class::Lifecycle))
        );
        let pic = record(picture(), 6);
        w.send(pic.message.clone(), pic.payload.clone()).unwrap();
        assert_eq!(
            w.send(pic.message.clone(), pic.payload.clone()),
            Err(SendError::Full(Class::Picture))
        );
        let mut sample = record(observe(), 3);
        sample.seen = Some(U(2));
        assert_eq!(reader.run(bytes(&sample).as_slice(), |_| {}), Terminal::Eof);
        assert_eq!(w.send(progress(2).into(), vec![]), Ok(Queued::Replaced));
        resume.send(()).unwrap();
        assert_eq!(w.finish(Instant::now() + WATCH), Finish::Drained);
        let sent = |mut r: Record| {
            r.seen = Some(U(2));
            bytes(&r)
        };
        let mut expected = sent(record(retired, 3));
        expected.extend(sent(record(progress(2), 4)));
        expected.extend(sent(record(capacity(), 5)));
        expected.extend(sent(pic));
        assert_eq!(data.try_iter().collect::<Vec<_>>(), expected);
        assert_eq!(w.send(progress(3).into(), vec![]), Err(SendError::Closed));
    });
}

#[test]
fn pictures_need_admission_exact_storage_and_available_budget() {
    let p = record(picture(), 3);
    let (_, w) = connect(io::sink(), Endpoint::Worker, parked(), SPACE).unwrap();
    assert_eq!(
        w.send(p.message.clone(), p.payload.clone()),
        Err(SendError::Protocol(Violation::Payload))
    );
    let (_, w) = connect(
        io::sink(),
        Endpoint::Worker,
        serving(),
        Allowance {
            picture_bytes: 7,
            ..SPACE
        },
    )
    .unwrap();
    assert_eq!(
        w.send(p.message.clone(), p.payload),
        Err(SendError::Full(Class::Picture))
    );
    let (_, w) = connect(io::sink(), Endpoint::Worker, serving(), SPACE).unwrap();
    assert_eq!(
        w.send(p.message, vec![0; 7]),
        Err(SendError::Protocol(Violation::Payload))
    );
    let (_, w) = connect(io::sink(), Endpoint::Worker, serving(), SPACE).unwrap();
    let mut p = picture();
    p.publication.output = 1;
    assert_eq!(
        w.send(p.into(), vec![0; 8]),
        Err(SendError::Protocol(Violation::Binding))
    );
}

fn picture_pool(delivery: Delivery) -> Conversation {
    let h = Hello {
        deliveries: vec![delivery],
        ..offer()
    };
    let mut c = Conversation::new(U(1), LIMITS, h.clone());
    deliver(&mut c, h.clone());
    deliver(&mut c, negotiate(&h, &h).unwrap());
    deliver(
        &mut c,
        Stage {
            delivery,
            ..stage()
        },
    );
    let luid = "00000000:00000001";
    deliver(
        &mut c,
        Planned {
            delivery,
            adapter_luid: Some(luid.into()),
            ..planned()
        },
    );
    let mut g = grant();
    let ids = vec![U(7), U(8), U(9)];
    if delivery == Delivery::SharedD3d11 {
        g.outputs = Outputs::SharedD3d11 {
            output_set: U(6),
            width: 2,
            height: 1,
            format: Rgba::Rgba8,
            alpha: Premultiplied::Premultiplied,
            adapter_luid: luid.into(),
            owner_pid: 1,
            handles: vec![U(12), U(16), U(20)],
            reservation_ids: ids,
        };
    } else if let Outputs::Bytes {
        count,
        reservation_ids,
        ..
    } = &mut g.outputs
    {
        *count = 3;
        *reservation_ids = ids;
    }
    deliver(&mut c, g);
    deliver(
        &mut c,
        Ready {
            delivery,
            output_count: 3,
            ..ready()
        },
    );
    c
}

fn picture_in_flush(
    delivery: Delivery,
    allowance: Allowance,
    check: impl FnOnce(Reader, &Writer, &Record),
) {
    let c = picture_pool(delivery);
    let size = c.admitted();
    let (mut parent, pipe) = io::pipe().unwrap();
    let (sink, step) = stepped_output(pipe);
    let (reader, mut w) = connect(sink, Endpoint::Worker, c, allowance).unwrap();
    let mut p = picture();
    if delivery == Delivery::SharedD3d11 {
        p.delivery = Delivery::SharedD3d11;
    }
    let first = record(p, 3);
    w.send(first.message, first.payload).unwrap();
    let received = Record::read(&mut parent, &mut vec![], LIMITS, size)
        .unwrap()
        .unwrap();
    check(reader, &w, &received);
    drop(step);
    assert_eq!(w.finish(Instant::now() + WATCH), Finish::Drained);
}

fn next_picture(first: &Record, output: u16, ticket: u64) -> Message {
    let Message::Picture(mut p) = first.message.clone() else {
        unreachable!()
    };
    p.publication.output = output;
    p.publication.ticket = U(ticket);
    Message::Picture(p)
}

#[test]
fn release_during_flush_frees_the_output_count_and_bytes_before_dispatch() {
    watched(|| {
        for (delivery, pictures, picture_bytes) in [
            (Delivery::Bytes, 2, 16),
            (Delivery::Bytes, 1, 16),
            (Delivery::Bytes, 2, 8),
            (Delivery::Bytes, 1, 8),
            (Delivery::SharedD3d11, 1, 0),
        ] {
            let allowance = Allowance {
                pictures,
                picture_bytes,
                ..SPACE
            };
            picture_in_flush(delivery, allowance, |reader, w, first| {
                let mut accepted = None;
                let end = reader.run(input(release(), 3, 3).as_slice(), |event| {
                    assert!(matches!(event, Incoming::Message(_)));
                    accepted = Some(w.send(next_picture(first, 0, 14), first.payload.clone()));
                });
                assert_eq!(end, Terminal::Eof);
                assert_eq!(
                    accepted,
                    Some(Ok(Queued::Appended)),
                    "{delivery:?} {allowance:?}"
                );
            });
        }
    });
}

#[test]
fn stale_release_cannot_free_picture_count_or_bytes_during_flush() {
    watched(|| {
        for (pictures, picture_bytes) in [(1, 16), (2, 8)] {
            let allowance = Allowance {
                pictures,
                picture_bytes,
                ..SPACE
            };
            picture_in_flush(Delivery::Bytes, allowance, |reader, w, first| {
                let other = || w.send(next_picture(first, 1, 14), first.payload.clone());
                assert_eq!(other(), Err(SendError::Full(Class::Picture)));
                let data = [
                    input(
                        Release {
                            ticket: U(99),
                            ..release()
                        },
                        3,
                        3,
                    ),
                    input(
                        Release {
                            epoch: U(99),
                            ..release()
                        },
                        4,
                        3,
                    ),
                ]
                .concat();
                let mut stale = 0;
                let end = reader.run(data.as_slice(), |event| {
                    assert!(matches!(event, Incoming::Stale(Stale::Release, _)));
                    assert_eq!(other(), Err(SendError::Full(Class::Picture)));
                    stale += 1;
                });
                assert_eq!(end, Terminal::Eof);
                assert_eq!(stale, 2);
            });
        }
    });
}

#[test]
fn a_live_lease_during_flush_still_forbids_a_second_publication() {
    watched(|| {
        let allowance = Allowance {
            pictures: 2,
            picture_bytes: 16,
            ..SPACE
        };
        picture_in_flush(Delivery::Bytes, allowance, |_, w, first| {
            assert_eq!(
                w.send(next_picture(first, 0, 14), first.payload.clone()),
                Err(SendError::Protocol(Violation::Binding))
            );
        });
    });
}

#[test]
fn release_during_flush_leaves_other_queued_pictures_charged() {
    watched(|| {
        let allowance = Allowance {
            pictures: 2,
            picture_bytes: 16,
            ..SPACE
        };
        picture_in_flush(Delivery::Bytes, allowance, |reader, w, first| {
            let send =
                |output, ticket| w.send(next_picture(first, output, ticket), first.payload.clone());
            assert_eq!(send(1, 14), Ok(Queued::Appended));
            let data = [input(release(), 3, 3), input(release(), 4, 3)].concat();
            let mut attempts = vec![];
            let end = reader.run(data.as_slice(), |event| match event {
                Incoming::Message(_) => attempts.push(send(0, 15)),
                Incoming::Stale(Stale::Release, _) => attempts.push(send(2, 16)),
                other => panic!("unexpected {other:?}"),
            });
            assert_eq!(end, Terminal::Eof);
            assert_eq!(
                attempts,
                [Ok(Queued::Appended), Err(SendError::Full(Class::Picture))]
            );
        });
    });
}

#[test]
fn vanished_parent_closes_sender() {
    watched(|| {
        let (input, output) = io::pipe().unwrap();
        drop(input);
        let (_, mut writer) = connect(output, Endpoint::Worker, serving(), SPACE).unwrap();
        writer.send(progress(1).into(), vec![]).unwrap();
        assert!(matches!(
            writer.finish(Instant::now() + WATCH),
            Finish::Failed(_)
        ));
        assert_eq!(
            writer.send(progress(2).into(), vec![]),
            Err(SendError::Closed)
        );
    });
}

#[test]
fn failed_stream_cannot_advance_the_conversation_before_finish() {
    let (input, output) = io::pipe().unwrap();
    drop(input);
    let (reader, mut writer) = connect(output, Endpoint::Worker, serving(), SPACE).unwrap();
    let sender = writer.sender();
    sender.send(progress(1).into(), vec![]).unwrap();
    assert!(matches!(
        writer.done.get_mut().unwrap().recv_timeout(WATCH),
        Ok(Finish::Failed(_))
    ));
    assert_eq!(sender.send(ended().into(), vec![]), Err(SendError::Closed));
    let mut sample = record(observe(), 3);
    sample.seen = Some(U(4));
    assert_eq!(
        reader.run(bytes(&sample).as_slice(), |_| panic!(
            "acknowledged a refused send"
        )),
        Terminal::Protocol(Violation::Seen)
    );
}

struct PipeWitness {
    output: io::PipeWriter,
    entered: Option<mpsc::Sender<()>>,
}
impl Write for PipeWitness {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        if b.len() == LARGE {
            if let Some(tx) = self.entered.take() {
                tx.send(()).unwrap();
            }
        }
        self.output.write(b)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.output.flush()
    }
}
const LARGE: usize = 16 * 1024 * 1024;

#[test]
fn undrained_pipe_never_strands_send_or_deadline() {
    let (parent, output) = io::pipe().unwrap();
    watched(move || {
        let mut offer = offer();
        offer.limits.max_payload_bytes = U(LARGE as u64);
        let mut c = Conversation::new(U(1), LIMITS, offer.clone());
        deliver(&mut c, offer.clone());
        deliver(&mut c, negotiate(&offer, &offer).unwrap());
        deliver(&mut c, stage());
        let mut plan = planned();
        plan.width = 2048;
        plan.height = 2048;
        plan.output_bytes = U(LARGE as u64);
        deliver(&mut c, plan);
        let mut g = grant();
        if let Outputs::Bytes {
            width,
            height,
            bytes_per_output,
            ..
        } = &mut g.outputs
        {
            *width = 2048;
            *height = 2048;
            *bytes_per_output = U(LARGE as u64);
        }
        deliver(&mut c, g);
        deliver(&mut c, ready());
        let (tx, rx) = mpsc::channel();
        let (_, mut w) = connect(
            PipeWitness {
                output,
                entered: Some(tx),
            },
            Endpoint::Worker,
            c,
            Allowance {
                picture_bytes: LARGE as u64,
                ..SPACE
            },
        )
        .unwrap();
        w.send(picture().into(), vec![0; LARGE]).unwrap();
        rx.recv_timeout(WATCH).unwrap();
        w.send(progress(1).into(), vec![]).unwrap();
        w.send(ended().into(), vec![]).unwrap();
        assert_eq!(w.finish(Instant::now()), Finish::Deadline);
        assert_eq!(w.send(progress(2).into(), vec![]), Err(SendError::Closed));
    });
    drop(parent);
}

#[test]
fn replacing_a_snapshot_cannot_revive_an_ended_scope() {
    watched(|| {
        let (entered, started) = mpsc::channel();
        let (resume, proceed) = mpsc::channel();
        let (sink, _data) = mpsc::channel();
        let gate = Gate {
            entered: Some(entered),
            proceed,
            bytes: sink,
        };
        let (_, mut w) = connect(gate, Endpoint::Worker, serving(), SPACE).unwrap();
        w.send(
            Retired {
                scope: S,
                credits: vec![],
                fixed_reservations: vec![],
            }
            .into(),
            vec![],
        )
        .unwrap();
        started.recv_timeout(WATCH).unwrap();
        w.send(progress(1).into(), vec![]).unwrap();
        w.send(ended().into(), vec![]).unwrap();
        assert_eq!(
            w.send(progress(2).into(), vec![]),
            Err(SendError::Protocol(Violation::Graph))
        );
        resume.send(()).unwrap();
        assert_eq!(w.finish(Instant::now() + WATCH), Finish::Drained);
    });
}

fn error(kind: Violation) -> Message {
    ProtocolError {
        offending_serial: Some(U(3)),
        kind,
        message: "bad record".into(),
        scope: Some(S),
    }
    .into()
}

#[test]
fn negotiated_fault_allows_one_last_diagnosis() {
    watched(|| {
        for malformed in [false, true] {
            let (mut parent, output) = io::pipe().unwrap();
            let (reader, mut writer) = connect(output, Endpoint::Worker, serving(), SPACE).unwrap();
            let mut duplicate = record(grant(), 3);
            duplicate.seen = Some(U(2));
            let mut input = bytes(&duplicate);
            let why = if malformed {
                input[0] = 0;
                Violation::Magic
            } else {
                Violation::Answer
            };
            assert_eq!(
                reader.run(&input[..], |_| panic!("fault delivered")),
                Terminal::Protocol(why)
            );
            assert_eq!(
                writer.send(progress(1).into(), vec![]),
                Err(SendError::Protocol(why))
            );
            assert_eq!(writer.send(error(why), vec![]), Ok(Queued::Appended));
            assert_eq!(
                writer.send(error(why), vec![]),
                Err(SendError::Protocol(why))
            );
            assert_eq!(writer.finish(Instant::now() + WATCH), Finish::Drained);
            let r = Record::read(&mut parent, &mut vec![], LIMITS, None)
                .unwrap()
                .unwrap();
            assert_eq!(r.message, error(why));
            assert_eq!(r.seen, Some(U(2)));
            assert_eq!(r.serial, Some(U(3)));
            assert_eq!(
                Record::read(&mut parent, &mut vec![], LIMITS, None).unwrap(),
                None
            );
            let (reader, writer) = connect(io::sink(), Endpoint::Main, serving(), SPACE).unwrap();
            assert_eq!(
                reader.run(bytes(&r).as_slice(), |_| {}),
                Terminal::Protocol(why)
            );
            assert_eq!(
                writer.send(error(why), vec![]),
                Err(SendError::Protocol(why))
            );
        }
    });
}

#[test]
fn concurrent_senders_share_acceptance_order_with_reader() {
    watched(|| {
        use std::sync::Barrier;
        const ROUNDS: u64 = 128;
        let (mut parent, output) = io::pipe().unwrap();
        let (reader, mut w) = connect(
            output,
            Endpoint::Worker,
            serving(),
            Allowance {
                lifecycle: 2 * ROUNDS as usize,
                ..SPACE
            },
        )
        .unwrap();
        let barrier = Barrier::new(3);
        let input: Vec<_> = (0..ROUNDS)
            .flat_map(|n| {
                let mut r = record(observe(), n + 3);
                r.seen = Some(U(2));
                bytes(&r)
            })
            .collect();
        let drain = thread::spawn(move || {
            let mut bytes = vec![];
            parent.read_to_end(&mut bytes).unwrap();
            bytes
        });
        let sends = thread::scope(|scope| {
            let b = &barrier;
            let writer = &w;
            let lanes = [0, 1].map(|lane| {
                scope.spawn(move || {
                    (0..ROUNDS)
                        .map(|n| {
                            b.wait();
                            let r = Retired {
                                scope: S,
                                credits: vec![],
                                fixed_reservations: vec![U(lane), U(n)],
                            };
                            writer.send(r.into(), vec![])
                        })
                        .collect::<Vec<_>>()
                })
            });
            let mut received = 0;
            let end = reader.run(&input[..], |_| {
                b.wait();
                received += 1;
            });
            // Release both senders on an early terminal event so their
            // exact results remain observable.
            for _ in received..ROUNDS {
                b.wait();
            }
            (lanes.map(|t| t.join().unwrap()), end)
        });
        for result in sends.0.into_iter().flatten() {
            assert_eq!(result, Ok(Queued::Appended));
        }
        assert_eq!(sends.1, Terminal::Eof);
        let sender = w.sender();
        assert_eq!(w.finish(Instant::now() + WATCH), Finish::Drained);
        assert_eq!(
            sender.send(progress(1).into(), vec![]),
            Err(SendError::Closed)
        );
        let output = drain.join().unwrap();
        let mut stream = output.as_slice();
        let mut last = U(2);
        let mut next = [0, 0];
        for n in 0..ROUNDS * 2 {
            let r = Record::read(&mut stream, &mut vec![], LIMITS, None)
                .unwrap()
                .unwrap();
            assert_eq!(r.serial, Some(U(n + 3)));
            let Message::Retired(msg) = r.message else {
                panic!()
            };
            let [lane, seq] = msg.fixed_reservations.as_slice() else {
                panic!()
            };
            let position = next.get_mut(usize::try_from(lane.0).unwrap()).unwrap();
            assert_eq!(seq.0, *position);
            *position += 1;
            let seen = r.seen.unwrap();
            assert!(seen >= last && seen.0 >= seq.0 + 3 && seen.0 <= ROUNDS + 2);
            last = seen;
        }
        assert_eq!(next, [ROUNDS; 2]);
        assert!(stream.is_empty());
    });
}

fn input(message: impl Into<Message>, serial: u64, seen: u64) -> Vec<u8> {
    let mut r = record(message, serial);
    r.seen = Some(U(seen));
    bytes(&r)
}

fn output(mut parent: io::PipeReader) -> thread::JoinHandle<Vec<Record>> {
    thread::spawn(move || {
        let mut sent = vec![];
        while let Some(record) = Record::read(&mut parent, &mut vec![], LIMITS, None).unwrap() {
            sent.push(record);
        }
        sent
    })
}

#[test]
fn withdrawal_wins_on_both_sides_of_handler_dispatch() {
    watched(|| {
        for answer_first in [false, true] {
            let mut c = serving();
            deliver(&mut c, capacity());
            let (parent, pipe) = io::pipe().unwrap();
            let sent = output(parent);
            let (reader, mut w) = connect(pipe, Endpoint::Worker, c, SPACE).unwrap();
            let (start, go) = mpsc::channel();
            let (applied, wait) = mpsc::channel();
            let (resume, paused) = mpsc::channel();
            let t = thread::spawn(move || {
                go.recv_timeout(WATCH).unwrap();
                reader.run(input(answer(), 3, 3).as_slice(), |event| {
                    applied.send(matches!(event, Incoming::Message(_))).unwrap();
                    paused.recv_timeout(WATCH).unwrap();
                })
            });
            if answer_first {
                start.send(()).unwrap();
                assert!(wait.recv_timeout(WATCH).unwrap());
            }
            let withdrawal = Withdrawn {
                scope: S,
                request: U(14),
                kind: Question::Capacity,
            };
            assert_eq!(
                w.send(withdrawal.clone().into(), vec![]),
                Ok(Queued::Appended)
            );
            if !answer_first {
                start.send(()).unwrap();
                assert!(!wait.recv_timeout(WATCH).unwrap());
            }
            assert_eq!(w.send(ended().into(), vec![]), Ok(Queued::Appended));
            resume.send(()).unwrap();
            assert_eq!(t.join().unwrap(), Terminal::Eof);
            assert_eq!(w.finish(Instant::now() + WATCH), Finish::Drained);
            let mut first = record(withdrawal, 4);
            first.seen = Some(U(if answer_first { 3 } else { 2 }));
            let mut last = record(ended(), 5);
            last.seen = Some(U(3));
            assert_eq!(sent.join().unwrap(), [first, last]);
        }
    });
}

fn park(n: u64) -> Park {
    Park {
        command: U(n),
        target: ParkTarget::Scope(S),
    }
}
fn receipt(n: u64) -> Parked {
    Parked {
        command: U(n),
        scope: S,
        retired_output_set: Some(U(11)),
    }
}
fn failed_attempt() -> Ended {
    Ended {
        reason: Reason::Render("lost".into()),
        ..ended()
    }
}
fn stopping() -> Conversation {
    let mut c = serving();
    deliver(
        &mut c,
        Shutdown {
            command: U(12),
            reason: "done".into(),
        },
    );
    c
}
fn bye() -> Bye {
    Bye {
        command: U(12),
        reason: "done".into(),
        last_session: Some(S.session),
        fatal: None,
        reporting_failed: false,
    }
}

fn read_across_bye(data: &[u8]) -> Terminal {
    struct Waiting(io::PipeReader, mpsc::Sender<()>);
    impl Read for Waiting {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let _ = self.1.send(());
            self.0.read(buf)
        }
    }

    let mut c = stopping();
    deliver(&mut c, picture());
    deliver(&mut c, ended());
    let (parent, pipe) = io::pipe().unwrap();
    let sent = output(parent);
    let (reader, mut writer) = connect(pipe, Endpoint::Worker, c, SPACE).unwrap();
    let (stream, mut main) = io::pipe().unwrap();
    let (entered, waiting) = mpsc::channel();
    let t = thread::spawn(move || {
        reader.run(Waiting(stream, entered), |_| panic!("dispatched after Bye"))
    });
    waiting.recv_timeout(WATCH).unwrap();
    assert_eq!(writer.send(bye().into(), vec![]), Ok(Queued::Appended));
    main.write_all(data).unwrap();
    drop(main);
    let terminal = t.join().unwrap();
    assert_eq!(
        writer.send(progress(1).into(), vec![]),
        Err(SendError::Protocol(Violation::Closed))
    );
    assert_eq!(writer.finish(Instant::now() + WATCH), Finish::Drained);
    let mut last = record(bye(), 5);
    last.seen = Some(U(3));
    assert_eq!(sent.join().unwrap(), [last]);
    terminal
}

#[test]
fn main_records_crossing_bye_end_the_blocked_reader_without_a_receipt() {
    watched(|| {
        // Main has read Picture (3), but neither Ended (4) nor Bye (5).
        for data in [
            input(release(), 4, 3),
            [input(park(60), 4, 3), input(release(), 5, 3)].concat(),
        ] {
            assert_eq!(read_across_bye(&data), Terminal::Bye);
        }
    });
}

#[test]
fn malformed_and_partial_input_crossing_bye_cannot_reopen_the_conversation() {
    watched(|| {
        let mut damaged = input(release(), 4, 3);
        damaged[0] = 0;
        assert_eq!(read_across_bye(&damaged), Terminal::Bye);
        assert_eq!(read_across_bye(b"W"), Terminal::Bye);
    });
}

#[test]
fn retirement_and_crossing_receipts_precede_bye_even_inside_dispatch() {
    watched(|| {
        for crossing in [false, true] {
            let (parent, pipe) = io::pipe().unwrap();
            let sent = output(parent);
            let (reader, mut w) = connect(
                pipe,
                Endpoint::Worker,
                stopping(),
                Allowance {
                    lifecycle: 4,
                    ..SPACE
                },
            )
            .unwrap();
            if crossing {
                w.send(failed_attempt().into(), vec![]).unwrap();
            }
            let (notify, events) = mpsc::channel();
            let (resume, paused) = mpsc::channel();
            let t = thread::spawn(move || {
                let stream = [
                    input(park(60), 4, 2),
                    input(park(60), 5, 2),
                    input(park(61), 6, 2),
                ]
                .concat();
                let mut seen = 0;
                reader.run(stream.as_slice(), |event| {
                    let reason = match event {
                        Incoming::Message(_) => None,
                        Incoming::Stale(s, _) => Some(s),
                        Incoming::Drained(_) => panic!("unexpected Supply"),
                    };
                    notify.send(reason).unwrap();
                    seen += 1;
                    if seen == 3 {
                        paused.recv_timeout(WATCH).unwrap();
                    }
                })
            });
            let expected = if crossing {
                [
                    Some(Stale::ParkRetired),
                    Some(Stale::AlreadyParked),
                    Some(Stale::ParkRetired),
                ]
            } else {
                [None, Some(Stale::ParkPending), Some(Stale::ParkPending)]
            };
            for reason in expected {
                assert_eq!(events.recv_timeout(WATCH).unwrap(), reason);
            }
            if !crossing {
                assert_eq!(
                    w.send(failed_attempt().into(), vec![]),
                    Ok(Queued::Appended)
                );
            }
            assert_eq!(w.send(bye().into(), vec![]), Ok(Queued::Appended));
            resume.send(()).unwrap();
            assert_eq!(t.join().unwrap(), Terminal::Bye);
            assert_eq!(w.finish(Instant::now() + WATCH), Finish::Drained);
            let mut expected = [
                record(failed_attempt(), 3),
                record(receipt(60), 4),
                record(receipt(61), 5),
                record(bye(), 6),
            ];
            let acks = if crossing { [3, 4, 6, 6] } else { [6; 4] };
            for (r, n) in expected.iter_mut().zip(acks) {
                r.seen = Some(U(n));
            }
            assert_eq!(sent.join().unwrap(), expected);
        }
    });
}

#[test]
fn retirement_reserves_the_whole_batch_or_changes_nothing() {
    watched(|| {
        let mut c = serving();
        deliver(&mut c, park(60));
        let (parent, pipe) = io::pipe().unwrap();
        let sent = output(parent);
        let (_, mut w) = connect(
            pipe,
            Endpoint::Worker,
            c,
            Allowance {
                lifecycle: 1,
                ..SPACE
            },
        )
        .unwrap();
        assert_eq!(
            w.send(ended().into(), vec![]),
            Err(SendError::Full(Class::Lifecycle))
        );
        assert_eq!(w.send(progress(1).into(), vec![]), Ok(Queued::Appended));
        assert_eq!(w.finish(Instant::now() + WATCH), Finish::Drained);
        let mut p = record(progress(1), 3);
        p.seen = Some(U(3));
        assert_eq!(sent.join().unwrap(), [p]);
    });
}

#[test]
fn crossing_receipt_overflow_closes_admission() {
    let mut c = serving();
    deliver(&mut c, ended());
    let (reader, w) = connect(
        io::sink(),
        Endpoint::Worker,
        c,
        Allowance {
            lifecycle: 0,
            ..SPACE
        },
    )
    .unwrap();
    let mut events = 0;
    assert_eq!(
        reader.run(input(park(60), 3, 2).as_slice(), |_| events += 1),
        Terminal::LifecycleFull
    );
    assert_eq!(events, 0);
    assert_eq!(w.send(bye().into(), vec![]), Err(SendError::Closed));
    let mut c = serving();
    deliver(&mut c, ended());
    let (reader, writer) = connect(io::sink(), Endpoint::Worker, c, SPACE).unwrap();
    drop(writer);
    assert_eq!(
        reader.run(input(park(60), 3, 2).as_slice(), |_| panic!(
            "missing mandatory receipt"
        )),
        Terminal::OutputClosed
    );
}

#[test]
fn caller_cannot_supply_a_park_receipt() {
    let (_, w) = connect(io::sink(), Endpoint::Worker, serving(), SPACE).unwrap();
    assert_eq!(
        w.send(receipt(60).into(), vec![]),
        Err(SendError::Protocol(Violation::Direction))
    );
    assert_eq!(
        w.send(progress(1).into(), vec![]),
        Err(SendError::Protocol(Violation::Direction))
    );
}

#[test]
fn refused_local_record_leaves_its_serial_for_the_diagnosis() {
    watched(|| {
        for kind in [Violation::Graph, Violation::Payload, Violation::Direction] {
            let (parent, pipe) = io::pipe().unwrap();
            let sent = output(parent);
            let (_, mut w) = connect(pipe, Endpoint::Worker, serving(), SPACE).unwrap();
            let bad = match kind {
                Violation::Graph => {
                    let mut bad = progress(1);
                    bad.scope.session = U(99);
                    bad.into()
                }
                Violation::Payload => picture().into(),
                _ => grant().into(),
            };
            assert_eq!(w.send(bad, vec![]), Err(SendError::Protocol(kind)));
            assert_eq!(
                w.send(progress(2).into(), vec![]),
                Err(SendError::Protocol(kind))
            );
            assert_eq!(w.send(error(kind), vec![]), Ok(Queued::Appended));
            assert_eq!(w.send(error(kind), vec![]), Err(SendError::Protocol(kind)));
            assert_eq!(w.finish(Instant::now() + WATCH), Finish::Drained);
            let mut diagnostic = record(error(kind), 3);
            diagnostic.seen = Some(U(2));
            assert_eq!(sent.join().unwrap(), [diagnostic]);
        }
    });
}

#[test]
fn adapter_retirement_settles_pending_park_before_next_stage() {
    watched(|| {
        let scope = Scope { session: U(0), ..S };
        for rejection in [
            Message::from(Refused {
                scope,
                command: U(2),
                reason: Reason::Refused(Refusal::Transport),
                previous_scene_usable: false,
            }),
            Invalid {
                scope,
                command: U(2),
                error: Invalidity::Project("bad".into()),
                previous_scene_usable: false,
            }
            .into(),
        ] {
            let mut c = parked();
            deliver(&mut c, stage());
            deliver(
                &mut c,
                Park {
                    command: U(60),
                    target: ParkTarget::StageCommand(U(2)),
                },
            );
            let (parent, pipe) = io::pipe().unwrap();
            let sent = output(parent);
            let (reader, mut w) = connect(pipe, Endpoint::Worker, c, SPACE).unwrap();
            assert_eq!(w.send(rejection.clone(), vec![]), Ok(Queued::Appended));
            let next = Stage {
                command: U(3),
                ..stage()
            };
            let mut handled = false;
            assert_eq!(
                reader.run(input(next, 3, 2).as_slice(), |event| {
                    handled = matches!(event, Incoming::Message(_));
                }),
                Terminal::Eof
            );
            assert!(handled);
            assert_eq!(w.finish(Instant::now() + WATCH), Finish::Drained);
            let mut rejected = record(rejection, 1);
            rejected.seen = Some(U(2));
            let mut parked = record(
                Parked {
                    command: U(60),
                    scope,
                    retired_output_set: None,
                },
                2,
            );
            parked.seen = Some(U(2));
            assert_eq!(sent.join().unwrap(), [rejected, parked]);
        }
    });
}

#[test]
fn output_failure_interrupts_an_idle_owner_before_finish() {
    let (input, output) = io::pipe().unwrap();
    drop(input);
    let (send, receive) = mpsc::channel();
    let (_, mut writer) =
        connect_notifying(output, Endpoint::Worker, serving(), SPACE, move |result| {
            send.send(result).unwrap()
        })
        .unwrap();
    writer.send(progress(1).into(), vec![]).unwrap();
    let result = receive
        .recv_timeout(WATCH)
        .expect("no failure notification");
    assert!(matches!(result, Finish::Failed(_)));
    assert_eq!(writer.send(ended().into(), vec![]), Err(SendError::Closed));
    assert!(matches!(
        writer.finish(Instant::now() + WATCH),
        Finish::Failed(_)
    ));
}
