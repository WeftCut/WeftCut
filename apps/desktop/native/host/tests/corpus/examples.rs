use super::{coverage::*, *};
use serde_json::json;

pub(super) const LIMITS: Limits = Limits {
    max_header_bytes: 65536,
    max_payload_bytes: U(4096),
};
pub(super) const PIXELS: [u8; 8] = [0, 10, 128, 255, 87, 67, 86, 80];
const MAX: U = U(u64::MAX);
const CREDITS: [U; 2] = [U(31), U(32)];
const ADAPTER: &str = "0123abcd:89abcdef";

pub(super) fn offer() -> Hello {
    Hello {
        major: Version::CURRENT.major,
        minor: Version::CURRENT.minor,
        mode: Mode::Viewer,
        deliveries: vec![Delivery::Bytes],
        features: vec![],
        limits: LIMITS,
    }
}

pub(super) fn fresh() -> Conversation {
    Conversation::new(U(29), LIMITS, offer())
}

pub(super) fn stage(n: u64) -> Stage {
    let project = json!({
        "compositions": {"timeline": {
            "width": 2, "height": 1,
            "layers": [
                {"media": "a", "opacity": 0.12345678901235099},
                {"media": "b", "scale": 1.0000000000000002, "label": "星\n\"cut\""}
            ]
        }}
    });
    Stage {
        pictures: vec![],
        sequences: vec![],
        render_divisor: std::num::NonZeroU16::MIN,
        command: U(n),
        view: U(7),
        revision: U(10 + n),
        project: project.as_object().unwrap().clone(),
        paths: [("a".into(), "a.webm".into()), ("b".into(), "b.webm".into())].into(),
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
            gpu_timeout_ms: 10000,
        },
    }
}

pub(super) fn planned(s: &Stage, request: U) -> Planned {
    let mut slots = vec![];
    let mut clips = vec![];
    for (media_id, path) in &s.paths {
        let slot = u32::try_from(slots.len()).unwrap();
        slots.push(Slot {
            source_kind: SourceKind::Planes,
            slot,
            width: 2,
            height: 2,
            coded_pixels: U(4),
            input_bytes: U(6),
        });
        clips.push(Clip {
            clip_index: slot,
            layer_id: format!("layer{slot}"),
            slot,
            media_id: media_id.clone(),
            path: path.clone(),
            version: (slot == 0).then(|| "v1".into()),
            decode_path: DecodePath::Sw,
            start_us: I(0),
            end_us: I(1_000_000),
        });
    }
    Planned {
        sequences: None,
        scope: Scope {
            view: s.view,
            revision: s.revision,
            session: s.command,
        },
        command: s.command,
        request,
        plan: U(20 + s.command.0),
        width: 2,
        height: 1,
        rate: Rate { num: 25, den: 1 },
        duration_us: I(1_000_000),
        output: s.output.clone(),
        delivery: s.delivery,
        coded_pixels: U(slots.iter().map(|s| s.coded_pixels.0).sum()),
        slots,
        clips,
        retained: vec![],
        scene_bytes: U(12),
        target_bytes: U(8),
        candidate_peak_bytes: U(512),
        output_bytes: U(PIXELS.len() as u64),
        readback_bytes: U(256),
        spare_bytes: U(0),
        preparation_possible: false,
        require_hardware: s.require_hardware,
        adapter_luid: matches!(s.delivery, Delivery::SharedD3d11).then(|| ADAPTER.into()),
    }
}

pub(super) fn grant(p: &Planned, outputs: Outputs) -> Grant {
    let slots = u32::try_from(p.slots.len()).unwrap();
    Grant {
        scope: p.scope,
        command: p.command,
        request: p.request,
        plan: p.plan,
        decoder_threads: slots,
        software_threads: 4,
        max_active_decoders: slots,
        allow_spare: false,
        retained_credits: p.retained.iter().map(|r| r.credit).collect(),
        fixed_reservation: U(40 + p.command.0),
        outputs,
    }
}

pub(super) fn bytes(p: &Planned, reservation_ids: Vec<U>) -> Outputs {
    Outputs::Bytes {
        output_set: U(90 + p.command.0),
        width: p.width,
        height: p.height,
        format: Rgba::Rgba8,
        alpha: Straight::Straight,
        count: u16::try_from(reservation_ids.len()).unwrap(),
        bytes_per_output: p.output_bytes,
        reservation_ids,
    }
}

pub(super) fn ready(p: &Planned, g: &Grant) -> Ready {
    let Outputs::Bytes { count, .. } = g.outputs else {
        unreachable!()
    };
    Ready {
        scope: p.scope,
        command: p.command,
        plan: p.plan,
        output_set: U(50 + p.command.0),
        output_count: count,
        decoder_threads: g.decoder_threads,
        delivery: p.delivery,
    }
}

pub(super) fn capacity(p: &Planned) -> Capacity {
    Capacity {
        scope: p.scope,
        request: U(p.request.0 + 1),
        plan: p.plan,
        spare: false,
        slots: p.slots.clone(),
    }
}

pub(super) fn answer(q: &Capacity) -> CapacityAnswer {
    CapacityAnswer {
        scope: q.scope,
        request: q.request,
        decision: Decision::Granted(CREDITS.to_vec()),
    }
}

pub(super) fn retire_credits(scope: Scope) -> Retired {
    Retired {
        scope,
        credits: CREDITS.to_vec(),
        fixed_reservations: vec![],
    }
}

pub(super) fn observe(scope: Scope, sequence: u64) -> Observe {
    Observe {
        scope,
        epoch: U(1),
        sequence: U(sequence),
        audible_us: I((sequence as i64 - 1) * 40000),
        playing: true,
        page_observed_us: Some(U(10 * sequence)),
        main_send_us: Some(U(10 * sequence + 1)),
    }
}

pub(super) fn picture(r: &Ready, o: &Observe) -> Picture {
    let index = o.sequence.0 - 1;
    let at = index * 40000;
    Picture {
        inputs: None,
        scope: r.scope,
        publication: Publication {
            epoch: o.epoch,
            index: U(index),
            position_us: o.audible_us,
            output_set: r.output_set,
            output: 0,
            ticket: o.sequence,
        },
        selections: (0..2)
            .map(|slot| Selection {
                clip_index: slot,
                slot,
                owner: U(1 + u64::from(slot)),
                requested_source_us: o.audible_us,
                pts_us: o.audible_us,
                duration_us: (slot == 0).then_some(I(40000)),
            })
            .collect(),
        timing: Timing {
            copy_started_us: U(at + 4),
            copy_completed_us: U(at + 5),
            published_us: U(at + 6),
        },
        observation: Some(Sample {
            epoch: o.epoch,
            sequence: o.sequence,
            page_observed_us: o.page_observed_us,
            main_send_us: o.main_send_us,
            observed_us: U(at + 1),
            audible_us: o.audible_us,
            playing: o.playing,
        }),
        delivery: Delivery::Bytes,
    }
}

pub(super) fn release(p: &Picture) -> Release {
    let t = p.publication;
    Release {
        scope: p.scope,
        epoch: t.epoch,
        output_set: t.output_set,
        output: t.output,
        ticket: t.ticket,
    }
}

pub(super) fn ended(p: &Planned, reason: Reason, last: Option<&Picture>) -> Ended {
    let publication = last.map(|pic| pic.publication);
    let request = publication.map(|t| Request {
        epoch: t.epoch,
        index: t.index,
        position_us: t.position_us,
    });
    Ended {
        scope: p.scope,
        command: p.command,
        origin: Origin::Worker,
        reason,
        secondary: vec![],
        terminal_us: U(50000 * p.command.0),
        ended_us: U(50000 * p.command.0 + 1),
        final_counters: Counters::default(),
        last_observation: last.and_then(|pic| pic.observation.clone()),
        last_request: request.clone(),
        last_completion: request,
        last_publication: publication,
        outstanding: Leases {
            leased: U(0),
            abandoned: U(0),
        },
    }
}

pub(super) fn shutdown() -> Shutdown {
    Shutdown {
        command: U(81),
        reason: "complete".into(),
    }
}

pub(super) fn bye(last_session: Option<U>) -> Bye {
    let s = shutdown();
    Bye {
        command: s.command,
        reason: s.reason,
        last_session,
        fatal: None,
        reporting_failed: false,
    }
}

#[derive(Default)]
struct Records(Vec<Example>);

impl Records {
    fn add(&mut self, name: impl Into<String>, message: impl Into<Message>) {
        let message = message.into();
        let from = message.kind().sender().unwrap_or(Endpoint::Worker);
        self.0.push(Example {
            name: name.into(),
            from,
            record: record(&fresh(), from, message),
        });
    }
}

pub(super) fn records() -> Vec<Example> {
    let mut rows = Records::default();
    let s = stage(1);
    let p = planned(&s, U(1));
    let g = grant(&p, bytes(&p, vec![U(61), U(62)]));
    let r = ready(&p, &g);
    let scope = p.scope;

    let empty = Hello {
        deliveries: vec![],
        ..offer()
    };
    let full = Hello {
        mode: Mode::Inspection,
        deliveries: vec![Delivery::SharedD3d11, Delivery::Bytes],
        features: vec!["trace".into(), "stats".into()],
        ..offer()
    };
    let ios = Hello {
        deliveries: vec![Delivery::SharedIosurface],
        ..offer()
    };
    rows.add("hello.iosurface", ios.clone());
    rows.add("helloAck.iosurface", negotiate(&ios, &ios).unwrap());
    rows.add("hello.empty", empty);
    rows.add("hello.full", full.clone());
    rows.add("helloAck.empty", negotiate(&offer(), &offer()).unwrap());
    rows.add("helloAck.full", negotiate(&full, &full).unwrap());

    rows.add(
        "pictureRequest",
        PictureRequest {
            scope,
            request: MAX,
            key: MAX,
            width: 2,
            height: 1,
        },
    );
    rows.add(
        "pictureOwner",
        PictureOwner {
            scope,
            request: MAX,
        },
    );
    rows.add("pictureReceived", PictureReceived { request: MAX });
    rows.add(
        "pictureAnswer",
        PictureAnswer {
            request: MAX,
            width: 2,
            height: 1,
            reason: None,
        },
    );
    rows.add(
        "pictureDenied",
        PictureAnswer {
            request: MAX,
            width: 2,
            height: 1,
            reason: Some("timeout".into()),
        },
    );
    let frame = AnchorFrame {
        x: (-3).into(),
        y: serde_json::Number::from_f64(0.25).unwrap(),
        width: 7.into(),
        height: 1.into(),
    };
    rows.add(
        "stage.pictures",
        Stage {
            sequences: vec![
                LayerSequence {
                    layer_id: "card".into(),
                    sequence: Some(Sequence {
                        key: U(73),
                        directory: "cache/card".into(),
                        width: 17,
                        height: 9,
                        frames: 49,
                        grid: Rate {
                            num: 24000,
                            den: 1001,
                        },
                        start_us: Offset {
                            num: I(-2001),
                            den: U(4),
                        },
                        rate: Speed {
                            num: U(3),
                            den: U(2),
                        },
                    }),
                },
                LayerSequence {
                    layer_id: "skip".into(),
                    sequence: None,
                },
            ],
            pictures: vec![
                LayerPicture {
                    layer_id: "title".into(),
                    picture: Some(Placement {
                        width: 2,
                        height: 1,
                        key: MAX,
                        frame: Some(frame),
                    }),
                },
                LayerPicture {
                    layer_id: "blank".into(),
                    picture: None,
                },
            ],
            ..s.clone()
        },
    );
    rows.add(
        "stage.unframed",
        Stage {
            pictures: vec![LayerPicture {
                layer_id: "tile".into(),
                picture: Some(Placement {
                    width: 2,
                    height: 1,
                    key: U(1),
                    frame: None,
                }),
            }],
            ..s.clone()
        },
    );
    let blank = Stage {
        paths: Default::default(),
        project: Default::default(),
        output: Format::Working,
        ..s.clone()
    };
    let shared = Stage {
        render_divisor: 2.try_into().unwrap(),
        delivery: Delivery::SharedD3d11,
        ..s
    };
    let mac = Stage {
        render_divisor: 4.try_into().unwrap(),
        delivery: Delivery::SharedIosurface,
        require_hardware: true,
        ..shared.clone()
    };
    let mac_plan = planned(&mac, U(1));
    rows.add("stage.iosurface", mac);
    rows.add("planned.iosurface", mac_plan.clone());
    rows.add("stage.empty", blank.clone());
    rows.add("stage.nested", shared.clone());
    rows.add("planned.empty", planned(&blank, U(1)));
    let mut full = planned(&shared, U(1));
    full.slots[0].source_kind = SourceKind::D3d11;
    full.clips[0].decode_path = DecodePath::D3d11va;
    full.retained = CREDITS
        .into_iter()
        .enumerate()
        .map(|(i, credit)| Retained {
            slot: i as u32,
            owner: U(i as u64 + 1),
            credit,
        })
        .collect();
    rows.add("planned.full", full.clone());
    full.sequences = Some(SequencePlan {
        layers: vec![SequenceLayer {
            layer_id: "card".into(),
            key: U(73),
            frames: 24,
            width: 2,
            height: 1,
        }],
        picture_bytes: U(96),
        picture_lead: 2,
        picture_behind: 0,
    });
    rows.add("planned.sequences", full.clone());

    rows.add("grant.bytes.empty", grant(&p, bytes(&p, vec![])));
    rows.add("grant.bytes.full", g);
    for (label, handles, reservation_ids) in [
        ("empty", vec![], vec![]),
        ("full", vec![U(73), MAX], vec![U(71), U(72)]),
    ] {
        rows.add(
            format!("grant.iosurface.{label}"),
            grant(
                &mac_plan,
                Outputs::SharedIosurface {
                    output_set: U(92),
                    width: mac_plan.width,
                    height: mac_plan.height,
                    format: Rgba::Rgba8,
                    alpha: Premultiplied::Premultiplied,
                    reservation_ids: reservation_ids.clone(),
                },
            ),
        );
        let outputs = Outputs::SharedD3d11 {
            output_set: U(92),
            width: full.width,
            height: full.height,
            format: Rgba::Rgba8,
            alpha: Premultiplied::Premultiplied,
            adapter_luid: ADAPTER.into(),
            owner_pid: u32::MAX,
            handles,
            reservation_ids,
        };
        rows.add(format!("grant.shared.{label}"), grant(&full, outputs));
    }
    rows.add(
        "grant.inspection",
        grant(
            &p,
            Outputs::Inspection {
                output_set: U(93),
                count: 1,
            },
        ),
    );
    rows.add("ready.bytes", r.clone());
    for reason in DENIALS {
        rows.add(
            format!("denyPlan.{}", reason.variant()),
            DenyPlan {
                scope,
                command: p.command,
                request: p.request,
                plan: p.plan,
                reason: reason.clone(),
                detail: "budget".into(),
            },
        );
    }
    let q = capacity(&p);
    rows.add(
        "capacity.empty",
        Capacity {
            slots: vec![],
            ..q.clone()
        },
    );
    rows.add("capacity.full", q.clone());
    rows.add(
        "capacityAnswer.empty",
        CapacityAnswer {
            decision: Decision::Granted(vec![]),
            ..answer(&q)
        },
    );
    rows.add("capacityAnswer.granted", answer(&q));
    rows.add(
        "capacityAnswer.denied",
        CapacityAnswer {
            decision: Decision::Denied(Denied {
                reason: Denial::Area,
                detail: "canvas".into(),
            }),
            ..answer(&q)
        },
    );
    for kind in QUESTIONS {
        rows.add(
            format!("withdrawn.{}", kind.variant()),
            Withdrawn {
                scope,
                request: if *kind == Question::Plan {
                    p.request
                } else {
                    q.request
                },
                kind: kind.clone(),
            },
        );
    }
    rows.add("retired.credits", retire_credits(scope));
    rows.add(
        "retired.fixed",
        Retired {
            scope,
            credits: vec![],
            fixed_reservations: vec![U(41), U(42)],
        },
    );
    publications(&mut rows, &r);
    diagnoses(&mut rows, &p);
    rows.add(
        "park.scope",
        Park {
            command: U(1),
            target: ParkTarget::Scope(scope),
        },
    );
    rows.add(
        "park.stage",
        Park {
            command: U(2),
            target: ParkTarget::StageCommand(p.command),
        },
    );
    rows.add(
        "parked.bound",
        Parked {
            command: U(1),
            scope,
            retired_output_set: Some(r.output_set),
        },
    );
    rows.add(
        "parked.unbound",
        Parked {
            command: U(2),
            scope,
            retired_output_set: None,
        },
    );
    rows.add("shutdown.complete", shutdown());
    rows.add("bye.empty", bye(None));
    rows.add(
        "bye.fatal",
        Bye {
            fatal: Some(Reason::Internal(InternalFailure::Panic)),
            reporting_failed: true,
            ..bye(Some(scope.session))
        },
    );
    rows.0
}

fn publications(rows: &mut Records, r: &Ready) {
    let scope = r.scope;
    let low = Observe {
        audible_us: I(i64::MIN),
        page_observed_us: None,
        main_send_us: None,
        ..observe(scope, 1)
    };
    let high = Observe {
        audible_us: I(i64::MAX),
        page_observed_us: Some(U(0)),
        main_send_us: Some(MAX),
        ..observe(scope, 2)
    };
    rows.add("observe.min", low.clone());
    rows.add("observe.max", high.clone());
    let packed = picture(r, &high);
    let shared = Picture {
        selections: vec![],
        observation: None,
        delivery: Delivery::SharedD3d11,
        ..packed.clone()
    };
    rows.add("picture.bytes", packed.clone());
    rows.add(
        "picture.iosurface",
        Picture {
            delivery: Delivery::SharedIosurface,
            ..shared.clone()
        },
    );
    let mut shared = shared;
    let mut arrivals = std::array::from_fn(|_| None);
    arrivals[0] = Some(Arrival {
        key: U(73),
        frame: 1,
        first_use: U(25),
        margin: I(-1),
        total_us: U(9),
        upload_us: U(2),
        file: Some(FileTime {
            wait_us: U(1),
            read_us: U(4),
        }),
    });
    shared.inputs = Some(PictureInputs {
        drawn: 1,
        hits: 0,
        peak: 3,
        overflow: false,
        arrivals,
    });
    rows.add("picture.shared", shared);
    rows.add("release.ticket", release(&packed));
    let inspection = Inspection {
        scope,
        publication: packed.publication,
        timing: packed.timing,
        selections: packed.selections,
        observation: picture(r, &low).observation,
    };
    rows.add(
        "inspection.empty",
        Inspection {
            selections: vec![],
            observation: None,
            ..inspection.clone()
        },
    );
    rows.add("inspection.full", inspection);
    let progress = Progress {
        scope,
        report_sequence: MAX,
        at_us: MAX,
        counters: Counters::default(),
        last_observation: None,
        last_publication: None,
    };
    rows.add("progress.empty", progress.clone());
    rows.add(
        "progress.full",
        Progress {
            counters: Counters {
                scheduling: Scheduling {
                    first_observation_us: Some(U(0)),
                    first_dispatch_us: Some(U(2)),
                    first_completion_us: Some(U(3)),
                    first_publication_us: Some(U(6)),
                    recovery_start_observed_us: Some(U(7)),
                    recovery_publication_us: Some(MAX),
                    observations_accepted: MAX,
                    overflow: true,
                    identity_exhausted: true,
                    ..Default::default()
                },
                decoder: DecoderCounters {
                    frames_decoded: MAX,
                    overflow: true,
                    ..Default::default()
                },
                published: MAX,
                overflow: true,
                ..Default::default()
            },
            last_observation: packed.observation,
            last_publication: Some(packed.publication),
            ..progress
        },
    );
}

fn diagnoses(rows: &mut Records, p: &Planned) {
    let scope = p.scope;
    let command = p.command;
    for (i, origin) in ORIGINS.iter().enumerate() {
        let kind = &FAULTS[i % FAULTS.len()];
        rows.add(
            format!("fault.{}.{}", origin.variant(), kind.variant()),
            Fault {
                scope: (i != 0).then_some(scope),
                origin: origin.clone(),
                kind: kind.clone(),
                message: "lost".into(),
            },
        );
    }
    for &kind in VIOLATIONS {
        let scoped = kind != Violation::Magic;
        rows.add(
            format!("protocolError.{}", kind.variant()),
            ProtocolError {
                offending_serial: scoped.then_some(MAX),
                kind,
                message: "invalid input".into(),
                scope: scoped.then_some(scope),
            },
        );
    }
    let mut invalid = |label: &str, error| {
        rows.add(
            format!("invalid.{label}"),
            Invalid {
                scope,
                command,
                error,
                previous_scene_usable: false,
            },
        );
    };
    invalid("project", Invalidity::Project("missing layer".into()));
    invalid("host", Invalidity::Host("unknown output".into()));
    for error in STAGE_ERRORS {
        invalid(error.variant(), Invalidity::Engine(error.clone()));
    }

    let mut refused = |label: &str, refusal| {
        rows.add(
            format!("refused.{label}"),
            Refused {
                scope,
                command,
                reason: Reason::Refused(refusal),
                previous_scene_usable: true,
            },
        );
    };
    for r in [
        Refusal::Transport,
        Refusal::Descriptor,
        Refusal::Adapter,
        Refusal::MissingPictures(vec!["title".into(), "cue".into()]),
        Refusal::Picture(PictureFailure {
            key: MAX,
            reason: "timeout".into(),
        }),
        Refusal::Absent(AbsentFrames {
            key: MAX,
            layer: "dial".into(),
            ranges: vec![
                FrameRange { start: 0, end: 21 },
                FrameRange {
                    start: u32::MAX - 1,
                    end: u32::MAX,
                },
            ],
        }),
        Refusal::PictureExtent(MAX),
        Refusal::Other("unsupported".into()),
    ] {
        refused(r.variant(), r);
    }
    for reason in [
        StillError::Io("NotFound".into()),
        StillError::Decode,
        StillError::Format,
        StillError::Extent,
        StillError::Colour,
        StillError::Precision,
    ] {
        refused(
            &format!("still.{}", reason.variant()),
            Refusal::Still(StillFailure {
                path: "tile.png".into(),
                reason,
            }),
        );
    }

    for reason in [
        Reason::Parked,
        Reason::Replaced,
        Reason::Shutdown,
        Reason::HostGone,
        Reason::Refused(Refusal::Transport),
        Reason::InvalidStage(StageError::Grant),
        Reason::AdmissionDenied(Denial::Threads),
        Reason::DeviceLost("gone".into()),
        Reason::Render("draw".into()),
        Reason::Host("disconnected".into()),
        Reason::Protocol("bad message".into()),
        Reason::DecoderOwnerLost(MAX),
        Reason::IdentityExhausted,
    ] {
        rows.add(
            format!("ended.{}", reason.variant()),
            ended(p, reason, None),
        );
    }
    for error in [
        SinkError::Cancelled,
        SinkError::Failed("full".into()),
        SinkError::DeviceLost("reset".into()),
    ] {
        rows.add(
            format!("ended.output.{}", error.variant()),
            ended(p, Reason::Output(error), None),
        );
    }
    for failure in INTERNAL {
        rows.add(
            format!("ended.internal.{}", failure.variant()),
            ended(p, Reason::Internal(failure.clone()), None),
        );
    }
    let lanes = [
        DecodePath::Sw,
        DecodePath::D3d11va,
        DecodePath::Nvdec,
        DecodePath::Vaapi {
            device: "card".into(),
        },
        DecodePath::Videotoolbox,
    ];
    for (i, phase) in PHASES.iter().enumerate() {
        let source = SourceFailure {
            path: "a.webm".into(),
            version: (i != 0).then(|| "v1".into()),
            decode_path: lanes[i % lanes.len()].clone(),
            phase: phase.clone(),
            kind: FAILURES[i % FAILURES.len()].clone(),
            message: "provider detail".into(),
        };
        if i == 1 {
            rows.add(
                "sourceFailed",
                SourceFailed {
                    scope,
                    source: source.clone(),
                },
            );
        }
        rows.add(
            format!("ended.source.{}", phase.variant()),
            ended(p, Reason::Source(source), None),
        );
    }
    let ready = ready(p, &grant(p, bytes(p, vec![U(61)])));
    let last = picture(&ready, &observe(scope, 1));
    let mut full = ended(p, Reason::Shutdown, Some(&last));
    full.secondary = vec![Reason::HostGone, Reason::Output(SinkError::Cancelled)];
    rows.add("ended.full", full);
}
