use super::*;
use support::shared::config;
use weftcut_d3d::test_support::Pool;

fn scene(command: u64) -> Stage {
    Stage {
        delivery: Delivery::SharedD3d11,
        require_hardware: true,
        ..stage(command, 0)
    }
}

impl App {
    pub fn shared_picture(&mut self) -> Box<Picture> {
        Self::picture_record(self.next(Kind::Picture))
    }
}

fn viewer(probes: Vec<Probe>) -> (App, mpsc::Receiver<Ending>) {
    controlled(config(Mode::Viewer), probes)
}

fn park(app: &mut App, scope: Scope, command: u64) -> Ended {
    app.send(Park {
        command: U(command),
        target: ParkTarget::Scope(scope),
    });
    let end = app.ended(command);
    assert_eq!(end.reason, Reason::Parked);
    app.next(Kind::Parked);
    end
}

#[test]
fn paused_texture_is_the_fenced_premultiplied_target() {
    let (written, events) = mpsc::channel();
    let (mut app, rx) = viewer(vec![Arc::new(move |point| {
        if point == Point::Written {
            let _ = written.send(());
        }
    })]);
    let s = scene(1);
    let Some(p) = app.shared_plan(s.clone()) else {
        return done(app, rx);
    };
    let expected = reference(&s);
    assert!(expected
        .as_chunks::<4>()
        .0
        .iter()
        .any(|c| c[3] > 0 && c[3] < 255));
    let (g, pool) = app.shared_grant(&p, 1);
    app.send(g);
    let ready = app.shared_ready(&p);
    app.send(observe(ready.scope, 1));
    let pic = app.shared_picture();
    events
        .try_recv()
        .expect("notification before the publication fence");
    let actual = pool.read(pic.publication.output);
    assert_eq!(actual.len(), expected.len());
    assert_eq!(actual.iter().zip(&expected).position(|(a, b)| a != b), None);
    app.send(release(p.scope, pic.publication));
    park(&mut app, p.scope, 1);
    done(app, rx)
}

#[test]
fn failed_shared_write_never_announces_a_picture() {
    let (mut app, rx) = viewer(vec![]);
    let mut s = scene(1);
    s.policy.gpu_timeout_ms = 1000;
    let Some(p) = app.shared_plan(s) else {
        return done(app, rx);
    };
    let (g, pool) = app.shared_grant(&p, 1);
    app.send(g);
    app.shared_ready(&p);
    pool.with_key(0, || {
        app.send(observe(p.scope, 1));
        let end = app.ended(1);
        let Reason::Output(SinkError::Failed(message)) = end.reason else {
            panic!("write failure expected, got {:?}", end.reason)
        };
        assert!(message.contains("timed out"), "{message}");
        assert_eq!(end.last_publication, None);
        assert_eq!(end.final_counters.published, U(0));
    });
    done(app, rx)
}

#[test]
fn shared_slots_wait_for_their_own_release() {
    for first in [true, false] {
        let (mut app, rx) = viewer(vec![]);
        let Some(p) = app.shared_plan(scene(1)) else {
            return done(app, rx);
        };
        let (g, pool) = app.shared_grant(&p, 2);
        app.send(g);
        assert_eq!(app.shared_ready(&p).output_count, 2);
        app.send(observe(p.scope, 1));
        let a = app.shared_picture().publication;
        let old = pool.read(a.output);
        let mut next = observe(p.scope, 2);
        next.audible_us = I(600_000);
        app.send(next);
        let b = app.shared_picture().publication;
        assert_ne!(a.output, b.output);
        assert!(pool.read(b.output).iter().all(|v| *v == 0));
        app.send(observe(p.scope, 3));
        loop {
            let Message::Progress(r) = app.next(Kind::Progress).message else {
                unreachable!()
            };
            if r.counters.scheduling.completed >= U(3) {
                assert_eq!((r.counters.published, r.counters.released), (U(2), U(0)));
                break;
            }
        }
        assert!(pool.read(a.output) == old);
        let (free, held) = if first { (a, b) } else { (b, a) };
        app.send(release(p.scope, free));
        let c = app.shared_picture().publication;
        assert_eq!((c.output, c.epoch), (free.output, U(3)));
        assert!(pool.read(c.output) == old);
        app.send(release(p.scope, held));
        app.send(observe(p.scope, 4));
        assert_eq!(app.shared_picture().publication.output, held.output);
        assert_eq!(park(&mut app, p.scope, 1).final_counters.released, U(2));
        done(app, rx)
    }
}

fn resources() -> (mpsc::Receiver<Point>, Probe) {
    let (tx, rx) = mpsc::channel();
    (
        rx,
        Arc::new(move |p| {
            if matches!(p, Point::Duplicate(..) | Point::ImportsDropped(_)) {
                let _ = tx.send(p);
            }
        }),
    )
}

fn closed(events: &mpsc::Receiver<Point>, pool: &Pool, count: u16) {
    for i in 0..count {
        let Point::Duplicate(value) = events.try_recv().unwrap() else {
            panic!("expected a duplicate")
        };
        assert!(
            !pool.names(i, value),
            "worker still has the duplicate for output {i}"
        );
    }
    assert!(events.try_recv().is_err());
}

#[test]
fn ready_releases_duplicates_and_ended_releases_imports() {
    let (events, probe) = resources();
    let (mut app, rx) = viewer(vec![probe]);
    let Some(p) = app.shared_plan(scene(1)) else {
        return done(app, rx);
    };
    let (g, pool) = app.shared_grant(&p, 2);
    app.send(g);
    app.shared_ready(&p);
    closed(&events, &pool, 2);
    app.send(observe(p.scope, 1));
    assert!(pool
        .read(app.shared_picture().publication.output)
        .iter()
        .any(|v| *v != 0));
    park(&mut app, p.scope, 1);
    assert_eq!(events.try_recv(), Ok(Point::ImportsDropped(true)));
    done(app, rx)
}

#[test]
fn invalid_shared_handles_preserve_the_serving_pool() {
    let (events, probe) = resources();
    let (mut app, rx) = viewer(vec![probe]);
    let Some(live) = app.shared_plan(scene(1)) else {
        return done(app, rx);
    };
    let (g, pool) = app.shared_grant(&live, 1);
    app.send(g);
    app.shared_ready(&live);
    closed(&events, &pool, 1);
    for (command, category) in [
        (2, "adapter"),
        (3, "owner"),
        (4, "handle"),
        (5, "duplicate"),
        (6, "zero"),
    ] {
        let p = app.shared_plan(scene(command)).unwrap();
        let (mut g, rejected) = app.shared_grant(&p, 2);
        let Outputs::SharedD3d11 {
            adapter_luid,
            owner_pid,
            handles,
            ..
        } = &mut g.outputs
        else {
            unreachable!()
        };
        match category {
            "adapter" => {
                *adapter_luid = if adapter_luid == "00000000:00000001" {
                    "00000000:00000002"
                } else {
                    "00000000:00000001"
                }
                .into()
            }
            "owner" => *owner_pid = owner_pid.wrapping_add(1),
            "handle" => handles[1] = U(0x7fff_fffc),
            "zero" => handles[1] = U(0),
            "duplicate" => handles[1] = handles[0],
            _ => unreachable!(),
        }
        app.send(g);
        let Message::Invalid(invalid) = app.next(Kind::Invalid).message else {
            unreachable!()
        };
        assert_eq!(invalid.scope, p.scope);
        assert!(invalid.previous_scene_usable);
        assert!(
            matches!(&invalid.error,Invalidity::Host(m) if m.contains(category)),
            "{:?}",
            invalid.error
        );
        let end = app.ended(command);
        assert_eq!(end.reason, Reason::InvalidStage(StageError::Grant));
        assert_eq!(end.last_publication, None);
        closed(&events, &rejected, u16::from(category == "handle"));
        app.send(observe(live.scope, command));
        let pic = app.shared_picture();
        assert_eq!(pic.scope, live.scope);
        assert!(pool.read(pic.publication.output).iter().any(|v| *v != 0));
        app.send(release(pic.scope, pic.publication));
    }
    park(&mut app, live.scope, 1);
    done(app, rx)
}

#[test]
fn bad_middle_texture_ends_after_replacement_and_releases_the_whole_grant() {
    let (events, probe) = resources();
    let (mut app, rx) = viewer(vec![probe]);
    let Some(live) = app.shared_plan(scene(1)) else {
        return done(app, rx);
    };
    let (g, pool) = app.shared_grant(&live, 1);
    app.send(g);
    app.shared_ready(&live);
    closed(&events, &pool, 1);

    let next = app.shared_plan(scene(2)).unwrap();
    let (mut g, good) = app.shared_grant(&next, 3);
    let Outputs::SharedD3d11 {
        adapter_luid,
        handles,
        ..
    } = &mut g.outputs
    else {
        unreachable!()
    };
    let wrong = Pool::new(adapter_luid, (next.width + 1, next.height), 1);
    handles[1] = U(wrong.value(0));
    app.send(g);
    assert_eq!(app.ended(1).reason, Reason::Replaced);
    let end = app.ended(2);
    let Reason::Output(SinkError::Failed(detail)) = end.reason else {
        panic!("expected output failure, got {:?}", end.reason)
    };
    assert!(
        detail.contains("output 1") && detail.contains("RGBA8"),
        "{detail}"
    );
    assert_eq!(end.last_publication, None);
    assert_eq!(end.final_counters.published, U(0));

    for (i, original) in [(0, &good), (0, &wrong), (2, &good)] {
        let Point::Duplicate(value) = events.try_recv().unwrap() else {
            panic!("missing duplicate")
        };
        assert!(!original.names(i, value), "duplicate survived failed bind");
    }
    // The old generation unbound, then the failed bind released its prefix.
    assert_eq!(events.try_recv(), Ok(Point::ImportsDropped(true)));
    assert_eq!(events.try_recv(), Ok(Point::ImportsDropped(true)));
    assert!(events.try_recv().is_err());
    done(app, rx)
}

#[test]
fn shared_inspection_accepts_planes_without_a_pool() {
    let (mut app, rx) = controlled(config(Mode::Inspection), vec![]);
    let mut software = stage(2, 1);
    software.delivery = Delivery::SharedD3d11;
    software.require_hardware = true;
    let Some(p) = app.shared_plan(software) else {
        return done(app, rx);
    };
    assert_eq!(p.slots[0].source_kind, SourceKind::Planes);
    app.send(app.grant(&p));
    app.shared_ready(&p);
    app.send(observe(p.scope, 1));
    let r = app.next(Kind::Inspection);
    assert!(r.payload.is_empty());
    assert_eq!(park(&mut app, p.scope, 2).final_counters.released, U(1));
    done(app, rx)
}

#[test]
fn withdrawal_crossing_a_shared_answer_discards_the_duplicates() {
    let (events, probe) = resources();
    let (withdrawal, w) = Gate::at(Point::Withdrawing);
    let (answer, a) = Gate::at(Point::Answering(Kind::Grant));
    let (handled, h) = applied(Kind::Grant);
    let (mut app, rx) = viewer(vec![probe, w, a, h]);
    let Some(p) = app.shared_plan(scene(1)) else {
        return done(app, rx);
    };
    let (g, pool) = app.shared_grant(&p, 1);
    app.send(Park {
        command: U(1),
        target: ParkTarget::Scope(p.scope),
    });
    // The engine has closed the reply cell. The reader can still take
    // the pending question until the governor removes it.
    withdrawal.wait();
    app.send(g);
    answer.wait();
    let Ok(Point::Duplicate(value)) = events.try_recv() else {
        panic!("the crossing answer must own its duplicate")
    };
    assert!(pool.names(0, value));
    withdrawal.open();
    let Message::Withdrawn(t) = app.next(Kind::Withdrawn).message else {
        unreachable!()
    };
    assert_eq!(t.request, p.request);
    assert_eq!(app.ended(1).reason, Reason::Parked);
    app.next(Kind::Parked);
    answer.open();
    handled.recv_timeout(WATCH).unwrap();
    assert!(
        !pool.names(0, value),
        "unaccepted reply retained a duplicate"
    );
    assert!(events.try_recv().is_err());
    done(app, rx)
}

#[test]
fn planes_reach_the_shared_pool_with_the_same_pixels_as_byte_delivery() {
    let (mut app, rx) = viewer(vec![]);
    let mut video = support::shared::video(1);
    video.project.get_mut("media_pool").unwrap()["item0"]["decode_path"]["lane"] = "sw".into();
    let Some(p) = app.shared_plan(video.clone()) else {
        return done(app, rx);
    };
    assert_eq!(p.slots[0].source_kind, SourceKind::Planes);
    let (g, pool) = app.shared_grant(&p, 1);
    app.send(g);
    app.shared_ready(&p);
    app.send(observe(p.scope, 1));
    let pic = app.shared_picture();
    let actual = pool.read(pic.publication.output);
    app.send(release(p.scope, pic.publication));
    park(&mut app, p.scope, 1);
    done(app, rx);

    let (mut bytes, rx) = real(Mode::Viewer);
    video.delivery = Delivery::Bytes;
    let scope = bytes.ready(video);
    bytes.send(observe(scope, 1));
    let record = bytes.next(Kind::Picture);
    assert!(actual == record.payload);
    park(&mut bytes, scope, 1);
    done(bytes, rx);
}

#[test]
fn retry_transfers_the_healthy_cursor_and_asks_only_for_planes() {
    let (mut app, rx) = start(
        config(Mode::Viewer),
        Arc::new(LateFailure(DecoderFactory::new(1).unwrap())),
    );
    let mut video = Stage {
        delivery: Delivery::SharedD3d11,
        require_hardware: true,
        ..stage(1, 2)
    };
    let media = video.project.get_mut("media_pool").unwrap();
    media["item0"]["version"] = "healthy".into();
    for id in ["item0", "item1"] {
        media[id]["decode_path"]["lane"] = "d3d11va".into();
    }
    let Some(p) = app.shared_plan(video.clone()) else {
        return done(app, rx);
    };
    assert!(p.slots.iter().all(|s| s.source_kind == SourceKind::D3d11));
    let (mut g, _first_pool) = app.shared_grant(&p, 1);
    g.decoder_threads = 1;
    app.send(g);
    app.shared_ready(&p);
    app.send(observe(p.scope, 1));
    let Some(pic) = app.decoded_picture() else {
        return done(app, rx);
    };
    let healthy = pic
        .selections
        .iter()
        .find(|s| p.clips[s.clip_index as usize].media_id == "item0")
        .unwrap();
    app.send(release(p.scope, pic.publication));
    app.send(Observe {
        audible_us: I(100_000),
        ..observe(p.scope, 2)
    });
    let Message::SourceFailed(f) = app.next(Kind::SourceFailed).message else {
        unreachable!()
    };
    assert_eq!(f.scope, p.scope);
    assert_eq!(f.source.version.as_deref(), Some("revision"));
    video.command = U(2);
    video.project.get_mut("media_pool").unwrap()["item1"]["decode_path"]["lane"] = "sw".into();
    let next = app.shared_plan(video).unwrap();
    assert_eq!(next.retained.len(), 1);
    assert_eq!(next.retained[0].owner, healthy.owner);
    let (grant, _second_pool) = app.shared_grant(&next, 1);
    app.send(grant);
    let end = app.ended(1);
    assert_eq!(end.reason, Reason::Replaced);
    assert_eq!(end.final_counters.credits_transferred, U(1));
    assert_eq!(end.final_counters.decoder.closes, U(1));
    app.shared_ready(&next);
    app.send(observe(next.scope, 1));
    let Message::Capacity(q) = app.next(Kind::Capacity).message else {
        unreachable!()
    };
    assert_eq!(q.slots.len(), 1);
    assert_eq!(q.slots[0].source_kind, SourceKind::Planes);
    let answer = app.batch(&q);
    app.send(answer);
    let after = app.shared_picture();
    assert_eq!(after.selections.len(), 2);
    assert!(after.selections.iter().any(|s| s.owner == healthy.owner));
    app.send(release(next.scope, after.publication));
    let end = park(&mut app, next.scope, 2);
    assert_eq!(end.final_counters.credits_retained, U(1));
    done(app, rx);
}

#[test]
fn d3d11va_reaches_the_shared_pool_with_the_software_selection_and_sdr_codes() {
    let (mut app, rx) = viewer(vec![]);
    let video = support::shared::video(1);
    let Some(p) = app.shared_plan(video.clone()) else {
        return done(app, rx);
    };
    assert_eq!(p.clips[0].decode_path, DecodePath::D3d11va);
    let (g, pool) = app.shared_grant(&p, 1);
    app.send(g);
    app.shared_ready(&p);
    let mut software = video.clone();
    software.delivery = Delivery::Bytes;
    software.project.get_mut("media_pool").unwrap()["item0"]["decode_path"]["lane"] = "sw".into();
    let mut last = None;
    for (epoch, time) in [(1, 0), (2, 40_000)] {
        let mut sample = observe(p.scope, epoch);
        sample.audible_us = I(time);
        app.send(sample);
        let Some(pic) = app.decoded_picture() else {
            return done(app, rx);
        };
        let actual = pool.read(pic.publication.output);
        let (expected, pts) = render(&software, time);
        assert_eq!(pic.selections.len(), 1);
        assert_eq!(Some(pic.selections[0].pts_us.0), pts);
        assert_eq!(actual.len(), expected.len());
        assert!(actual
            .as_chunks::<4>()
            .0
            .iter()
            .chain(expected.as_chunks::<4>().0)
            .all(|px| px[3] == 255));
        // Shared input rounds before composition. At the half-float boundary
        // the planes route can export the adjacent code.
        assert!(actual.iter().zip(expected).all(|(a, b)| a.abs_diff(b) <= 1));
        let (exact, _) = render(&video, time);
        assert_eq!(actual.len(), exact.len());
        assert_eq!(actual.iter().zip(exact).position(|(a, b)| *a != b), None);
        assert!(last.as_ref() != Some(&actual));
        last = Some(actual);
        app.send(release(p.scope, pic.publication));
    }
    let end = park(&mut app, p.scope, 1);
    assert!(end.final_counters.decoder.frames_decoded.0 > 0);
    assert_eq!(end.final_counters.decoder.readback_wait_total_us, U(0));
    done(app, rx)
}

#[test]
fn replacement_retires_the_old_pool_before_publishing_into_the_new_one() {
    let (mut app, rx) = viewer(vec![]);
    let Some(old) = app.shared_plan(scene(1)) else {
        return done(app, rx);
    };
    let (g, first) = app.shared_grant(&old, 1);
    app.send(g);
    let before = app.shared_ready(&old);
    app.send(observe(old.scope, 1));
    let held = app.shared_picture();
    let pixels = first.read(held.publication.output);
    let mut change = scene(2);
    change.project.get_mut("compositions").unwrap()["timeline"]["tracks"][0]["layers"][0]
        ["params"]["color"]["value"]["r"] = 22.into();
    let next = app.shared_plan(change.clone()).unwrap();
    let (g, second) = app.shared_grant(&next, 1);
    assert!(first.read(held.publication.output) == pixels);
    app.send(g);
    let end = app.ended(1);
    assert_eq!(end.reason, Reason::Replaced);
    assert_eq!(end.last_publication, Some(held.publication));
    assert_eq!(end.outstanding.abandoned, U(1));
    assert!(first.read(held.publication.output) == pixels);
    drop(first);
    let after = app.shared_ready(&next);
    assert_ne!(before.output_set, after.output_set);
    app.send(observe(next.scope, 1));
    let pic = app.shared_picture();
    assert_eq!(pic.publication.output_set, after.output_set);
    let new = second.read(pic.publication.output);
    assert!(new != pixels);
    assert!(new == reference(&change));
    app.send(release(next.scope, pic.publication));
    park(&mut app, next.scope, 2);
    done(app, rx)
}

struct WrongAdapter(DecoderFactory);
impl e::FrameSourceFactory for WrongAdapter {
    fn supports(&self, s: &e::Source) -> Result<e::InputRequirements, e::Refusal> {
        self.0.supports(s)
    }
    fn open(
        &self,
        s: &e::Source,
        context: &e::OpenContext,
        cancel: &e::Cancel,
    ) -> Result<Box<dyn e::FrameSource>, e::OpenError> {
        let e::InputRequirements::Shared { size, color } = self.supports(s).unwrap() else {
            return self.0.open(s, context, cancel);
        };
        // The LUID must fail before import touches the handle.
        Ok(Box::new(Unbound(
            e::Input::Shared {
                size,
                color,
                adapter_luid: "wrong".into(),
                handle: std::fs::File::open("NUL").unwrap().into(),
            },
            thread::current().id(),
        )))
    }
}
struct Unbound(e::Input, thread::ThreadId);
impl e::FrameSource for Unbound {
    fn input(&self) -> &e::Input {
        &self.0
    }
    fn frame_at_or_before(
        &mut self,
        _: i64,
        _: &e::Cancel,
        _: &mut e::DecodeWork,
    ) -> Result<e::Decode, e::SourceError> {
        unreachable!("binding must fail before decoding")
    }
}
impl Drop for Unbound {
    fn drop(&mut self) {
        assert_eq!(thread::current().id(), self.1);
    }
}

#[test]
fn inspection_suspends_and_closes_a_failed_bind_on_the_retained_thread() {
    let (mut app, rx) = start(
        config(Mode::Inspection),
        Arc::new(WrongAdapter(DecoderFactory::new(1).unwrap())),
    );
    let mut video = Stage {
        delivery: Delivery::SharedD3d11,
        require_hardware: true,
        ..stage(1, 2)
    };
    let media = video.project.get_mut("media_pool").unwrap();
    media["item0"]["version"] = "healthy".into();
    media["item1"]["decode_path"]["lane"] = "d3d11va".into();
    let Some(p) = app.shared_plan(video.clone()) else {
        return done(app, rx);
    };
    let mut g = app.grant(&p);
    g.decoder_threads = 1;
    app.send(g);
    app.shared_ready(&p);
    app.send(observe(p.scope, 1));
    let Message::SourceFailed(f) = app.next(Kind::SourceFailed).message else {
        unreachable!()
    };
    assert_eq!(f.scope, p.scope);
    assert_eq!(f.source.kind, SourceFailureKind::Descriptor);
    assert_eq!(f.source.message, "shared adapter mismatch");

    video.command = U(2);
    video.project.get_mut("media_pool").unwrap()["item1"]["decode_path"]["lane"] = "sw".into();
    let next = app.shared_plan(video).unwrap();
    assert_eq!(next.retained.len(), 1);
    app.send(app.grant(&next));
    let end = app.ended(1);
    assert_eq!(end.final_counters.credits_transferred, U(1));
    assert_eq!(end.final_counters.decoder.closes, U(1));
    app.shared_ready(&next);
    app.send(observe(next.scope, 1));
    app.next(Kind::Inspection);
    park(&mut app, next.scope, 2);
    done(app, rx);
}

#[test]
fn render_divisor_places_the_d3d11va_clip_in_the_quoted_shared_texture() {
    let (mut app, rx) = viewer(vec![]);
    let mut video = support::shared::video(1);
    let root = &mut video.project.get_mut("compositions").unwrap()["timeline"];
    root["width"] = 240.into();
    root["height"] = 180.into();
    let pos = &mut root["tracks"][0]["layers"][0]["params"]["transform"]["position"];
    pos["x"]["value"] = 16.into();
    pos["y"]["value"] = 12.into();
    let mut full = vec![];
    for d in [1usize, 2, 4] {
        video.command = U(d as u64);
        video.revision = video.command;
        video.render_divisor = (d as u16).try_into().unwrap();
        let Some(p) = app.shared_plan(video.clone()) else {
            return done(app, rx);
        };
        assert_eq!(p.slots[0].source_kind, SourceKind::D3d11);
        assert_eq!((p.slots[0].width, p.slots[0].height), (192, 144));
        assert_eq!((p.width as usize, p.height as usize), (240 / d, 180 / d));
        let (g, pool) = app.shared_grant(&p, 1);
        app.send(g);
        app.shared_ready(&p);
        app.send(observe(p.scope, 1));
        let Some(pic) = app.decoded_picture() else {
            return done(app, rx);
        };
        let pixels = pool.read(pic.publication.output);
        assert_eq!(pixels.len() as u64, p.output_bytes.0);
        for (i, px) in pixels.as_chunks::<4>().0.iter().enumerate() {
            let x = i % (240 / d) * d;
            let y = i / (240 / d) * d;
            let inside = (16..208).contains(&x) && (12..156).contains(&y);
            assert_eq!(px[3], if inside { 255 } else { 0 });
            if d == 1 || !inside {
                continue;
            }
            let centre = 4 * ((y + d / 2 - 1) * 240 + x + d / 2 - 1);
            for (c, &value) in px.iter().enumerate() {
                let sum: u16 = [0, 4, 960, 964]
                    .into_iter()
                    .map(|offset| u16::from(full[centre + offset + c]))
                    .sum();
                assert!(
                    value.abs_diff(((sum + 2) / 4) as u8) <= 1,
                    "1/{d} at {x},{y}"
                );
            }
        }
        if d == 1 {
            full = pixels;
        }
        app.send(release(p.scope, pic.publication));
        park(&mut app, p.scope, video.command.0);
    }
    done(app, rx);
}
