use super::*;
use std::io::Cursor;

pub(crate) const LIMITS: Limits = Limits {
    max_header_bytes: 32768,
    max_payload_bytes: U(4096),
};
pub(crate) const S: Scope = Scope {
    view: U(8),
    revision: U(9),
    session: U(10),
};

pub(crate) fn offer() -> Hello {
    Hello {
        major: Version::CURRENT.major,
        minor: 0,
        mode: Mode::Viewer,
        deliveries: vec![Delivery::Bytes],
        features: vec![],
        limits: LIMITS,
    }
}

pub(crate) fn stage() -> Stage {
    Stage {
        pictures: vec![],
        sequences: vec![],
        render_divisor: std::num::NonZeroU16::MIN,
        command: U(2),
        view: S.view,
        revision: S.revision,
        project: serde_json::Map::new(),
        paths: Default::default(),
        delivery: Delivery::Bytes,
        output: Format::Rgba8,
        require_hardware: false,
        policy: Policy {
            picture_lead: 0,
            picture_behind: 0,
            lead_frames: u32::MAX,
            observation_expiry_us: U(u64::MAX),
            cut_lookahead_us: U(0),
            decode_ahead: false,
            prepare_next: false,
            gpu_timeout_ms: 1,
        },
    }
}

pub(crate) fn planned() -> Planned {
    Planned {
        sequences: None,
        scope: S,
        command: U(2),
        request: U(3),
        plan: U(4),
        width: 2,
        height: 1,
        rate: Rate { num: 30, den: 1 },
        duration_us: I(i64::MAX),
        adapter_luid: None,
        output: Format::Rgba8,
        delivery: Delivery::Bytes,
        slots: vec![Slot {
            source_kind: SourceKind::Planes,
            slot: 0,
            width: 2,
            height: 2,
            coded_pixels: U(4),
            input_bytes: U(6),
        }],
        clips: vec![Clip {
            clip_index: 0,
            layer_id: "layer".into(),
            slot: 0,
            media_id: "media".into(),
            path: "clip".into(),
            version: None,
            decode_path: DecodePath::Sw,
            start_us: I(0),
            end_us: I(1),
        }],
        retained: vec![],
        scene_bytes: U(0),
        target_bytes: U(8),
        candidate_peak_bytes: U(u64::MAX),
        output_bytes: U(8),
        readback_bytes: U(256),
        spare_bytes: U(6),
        coded_pixels: U(4),
        preparation_possible: true,
        require_hardware: false,
    }
}

pub(crate) fn grant() -> Grant {
    Grant {
        scope: S,
        command: U(2),
        request: U(3),
        plan: U(4),
        decoder_threads: 1,
        software_threads: 2,
        max_active_decoders: 1,
        allow_spare: true,
        retained_credits: vec![],
        fixed_reservation: U(5),
        outputs: Outputs::Bytes {
            output_set: U(6),
            width: 2,
            height: 1,
            format: Rgba::Rgba8,
            alpha: Straight::Straight,
            count: 1,
            bytes_per_output: U(8),
            reservation_ids: vec![U(7)],
        },
    }
}

pub(crate) fn ready() -> Ready {
    Ready {
        scope: S,
        command: U(2),
        plan: U(4),
        output_set: U(11),
        output_count: 1,
        decoder_threads: 1,
        delivery: Delivery::Bytes,
    }
}

pub(crate) fn picture() -> Picture {
    Picture {
        inputs: None,
        scope: S,
        publication: Publication {
            epoch: U(12),
            index: U(u64::MAX),
            position_us: I(i64::MAX),
            output_set: U(11),
            output: 0,
            ticket: U(13),
        },
        selections: vec![Selection {
            clip_index: 0,
            slot: 0,
            owner: U(u64::MAX),
            requested_source_us: I(1),
            pts_us: I(i64::MIN),
            duration_us: Some(I(i64::MAX)),
        }],
        timing: Timing {
            copy_started_us: U(1),
            copy_completed_us: U(2),
            published_us: U(3),
        },
        observation: Some(sample()),
        delivery: Delivery::Bytes,
    }
}
fn sample() -> Sample {
    Sample {
        epoch: U(12),
        sequence: U(1),
        page_observed_us: Some(U(u64::MAX)),
        main_send_us: None,
        observed_us: U(0),
        audible_us: I(0),
        playing: false,
    }
}

pub(crate) fn progress(sequence: u64) -> Progress {
    Progress {
        scope: S,
        report_sequence: U(sequence),
        at_us: U(sequence),
        counters: Counters::default(),
        last_observation: Some(sample()),
        last_publication: Some(picture().publication),
    }
}

pub(crate) fn ended() -> Ended {
    Ended {
        scope: S,
        command: U(2),
        origin: Origin::Worker,
        reason: Reason::Parked,
        secondary: vec![],
        terminal_us: U(3),
        ended_us: U(4),
        final_counters: Counters::default(),
        last_observation: Some(sample()),
        last_request: None,
        last_completion: Some(Request {
            epoch: U(12),
            index: U(u64::MAX),
            position_us: I(0),
        }),
        last_publication: Some(picture().publication),
        outstanding: Leases {
            leased: U(1),
            abandoned: U(0),
        },
    }
}

pub(crate) fn observe() -> Observe {
    Observe {
        scope: S,
        epoch: U(12),
        sequence: U(1),
        audible_us: I(0),
        playing: false,
        page_observed_us: None,
        main_send_us: Some(U(0)),
    }
}
pub(crate) fn release() -> Release {
    Release {
        scope: S,
        epoch: U(12),
        output_set: U(11),
        output: 0,
        ticket: U(13),
    }
}
pub(crate) fn capacity() -> Capacity {
    Capacity {
        scope: S,
        request: U(14),
        plan: U(4),
        spare: false,
        slots: planned().slots,
    }
}
pub(crate) fn answer() -> CapacityAnswer {
    CapacityAnswer {
        scope: S,
        request: U(14),
        decision: Decision::Granted(vec![U(15)]),
    }
}

pub(crate) fn record(message: impl Into<Message>, serial: u64) -> Record {
    let message = message.into();
    let payload = match &message {
        Message::Picture(p) if p.delivery == Delivery::Bytes => b"WCVP\n\0\xff\t".to_vec(),
        _ => vec![],
    };
    Record {
        version: Version::CURRENT,
        worker: U(1),
        serial: (serial != 0).then_some(U(serial)),
        seen: (serial != 0).then_some(U(0)),
        message,
        payload,
    }
}

pub(crate) fn bytes(record: &Record) -> Vec<u8> {
    let mut data = vec![];
    let size = (record.message.kind() == Kind::Picture).then_some(record.payload.len() as u64);
    record.write(&mut data, LIMITS, size).unwrap();
    data
}

fn roundtrip(m: impl Into<Message>) {
    let m = m.into();
    let serial = if matches!(m, Message::Hello(_) | Message::HelloAck(_)) {
        0
    } else {
        u64::MAX
    };
    let expected = record(m, serial);
    let data = bytes(&expected);
    let mut stream = Cursor::new(&data);
    let decoded = Record::read(
        &mut stream,
        &mut vec![],
        LIMITS,
        Some(expected.payload.len() as u64),
    )
    .unwrap()
    .unwrap();
    assert_eq!(decoded, expected);
    assert_eq!(stream.position(), data.len() as u64);
}

#[test]
fn every_kind_has_one_round_trip_schema() {
    roundtrip(offer());
    roundtrip(negotiate(&offer(), &offer()).unwrap());
    roundtrip(stage());
    roundtrip(planned());
    roundtrip(grant());
    let mut shared = grant();
    shared.outputs = Outputs::SharedD3d11 {
        output_set: U(3),
        width: 2,
        height: 1,
        format: Rgba::Rgba8,
        alpha: Premultiplied::Premultiplied,
        adapter_luid: "adapter".into(),
        owner_pid: u32::MAX,
        handles: vec![U(u64::MAX)],
        reservation_ids: vec![U(1)],
    };
    roundtrip(shared);
    roundtrip(DenyPlan {
        scope: S,
        command: U(2),
        request: U(3),
        plan: U(4),
        reason: Denial::Bytes,
        detail: "full".into(),
    });
    roundtrip(capacity());
    roundtrip(answer());
    roundtrip(Withdrawn {
        scope: S,
        request: U(14),
        kind: Question::Capacity,
    });
    roundtrip(Retired {
        scope: S,
        credits: vec![U(15)],
        fixed_reservations: vec![],
    });
    roundtrip(ready());
    roundtrip(observe());
    roundtrip(picture());
    let mut p = picture();
    p.delivery = Delivery::SharedD3d11;
    roundtrip(p.clone());
    roundtrip(Inspection {
        scope: S,
        publication: p.publication,
        selections: p.selections,
        timing: p.timing,
        observation: p.observation,
    });
    roundtrip(progress(u64::MAX));
    roundtrip(release());
    roundtrip(Park {
        command: U(4),
        target: ParkTarget::Scope(S),
    });
    roundtrip(Parked {
        command: U(4),
        scope: S,
        retired_output_set: Some(U(11)),
    });
    roundtrip(Fault {
        scope: None,
        origin: Origin::Main,
        kind: FaultKind::Transport,
        message: "closed".into(),
    });
    roundtrip(ProtocolError {
        offending_serial: Some(U(1)),
        kind: Violation::Flags,
        message: "flags".into(),
        scope: None,
    });
    roundtrip(Refused {
        scope: S,
        command: U(2),
        reason: Reason::Refused(Refusal::Transport),
        previous_scene_usable: true,
    });
    roundtrip(Invalid {
        scope: S,
        command: U(2),
        error: Invalidity::Project("field".into()),
        previous_scene_usable: false,
    });
    roundtrip(ended());
    roundtrip(Shutdown {
        command: U(3),
        reason: "done".into(),
    });
    roundtrip(Bye {
        command: U(3),
        reason: "done".into(),
        last_session: Some(S.session),
        fatal: None,
        reporting_failed: false,
    });
}

#[test]
fn first_source_failure_and_ordered_secondary_diagnoses_survive() {
    let mut end = ended();
    end.reason = Reason::Source(SourceFailure {
        path: "selected.webm".into(),
        version: Some("v2".into()),
        decode_path: DecodePath::Vaapi {
            device: "card".into(),
        },
        phase: SourcePhase::Prepare,
        kind: SourceFailureKind::Surface,
        message: "provider detail".into(),
    });
    end.secondary = vec![
        Reason::Refused(Refusal::Still(StillFailure {
            path: "still".into(),
            reason: StillError::Io("PermissionDenied".into()),
        })),
        Reason::AdmissionDenied(Denial::Area),
        Reason::InvalidStage(StageError::Grant),
        Reason::DeviceLost("gone".into()),
        Reason::Protocol("bad".into()),
        Reason::Output(SinkError::Cancelled),
        Reason::Internal(InternalFailure::Wait),
    ];
    end.final_counters.scheduling.observations_accepted = U(u64::MAX);
    end.final_counters.decoder.seek_attempts = U(u64::MAX);
    roundtrip(end);
}

#[test]
fn negotiation_intersects_offers_and_requires_all_features() {
    let mut a = offer();
    a.minor = 2;
    a.deliveries.insert(0, Delivery::SharedD3d11);
    a.limits.max_header_bytes -= 1;
    let mut b = offer();
    b.minor = 1;
    b.limits.max_payload_bytes = U(4);
    b.features.push("trace".into());
    let ack = negotiate(&a, &b).unwrap();
    assert_eq!(
        (
            ack.minor,
            ack.delivery,
            ack.limits.max_header_bytes,
            ack.limits.max_payload_bytes
        ),
        (1, Delivery::Bytes, a.limits.max_header_bytes, U(4))
    );
    assert!(ack.features.is_empty());
    a.features.push("unknown".into());
    assert_eq!(negotiate(&a, &b), Err(Violation::Feature));
    a.features = b.features.clone();
    assert_eq!(negotiate(&a, &b).unwrap().features, b.features);
    a.mode = Mode::Inspection;
    assert_eq!(negotiate(&a, &b), Err(Violation::Mode));
    a.mode = b.mode.clone();
    a.deliveries.remove(1);
    assert_eq!(negotiate(&a, &b), Err(Violation::Delivery));
    a.major += 1;
    assert_eq!(negotiate(&a, &b), Err(Violation::Version));
}

#[test]
fn shared_picture_cannot_carry_pixel_bytes() {
    for delivery in [Delivery::SharedD3d11, Delivery::SharedIosurface] {
        let mut r = record(
            Picture {
                delivery,
                ..picture()
            },
            1,
        );
        let mut frame = bytes(&r);
        frame[16..24].copy_from_slice(&8u64.to_le_bytes());
        frame.extend_from_slice(&[0; 8]);
        assert!(matches!(
            Record::read(&mut frame.as_slice(), &mut vec![], LIMITS, Some(8)),
            Err(ReadError::Protocol(Violation::Payload))
        ));
        r.payload = vec![0; 8];
        assert!(r.write(&mut vec![], LIMITS, Some(8)).is_err());
    }
}

#[test]
fn both_codecs_reject_wrong_payload_and_unrecognized_fields() {
    let mut r = record(picture(), 1);
    for size in [None, Some(0), Some(9)] {
        let mut out = vec![];
        assert!(r.write(&mut out, LIMITS, size).is_err());
        assert!(out.is_empty());
    }
    let mut malformed = bytes(&r);
    let at = malformed.windows(5).position(|w| w == b"bytes").unwrap();
    malformed[at..at + 5].copy_from_slice(b"bogus");
    assert!(matches!(
        Record::read(&mut malformed.as_slice(), &mut vec![], LIMITS, Some(8)),
        Err(ReadError::Protocol(Violation::Json))
    ));
    r.payload.clear();
    assert!(r.write(&mut vec![], LIMITS, Some(0)).is_err());
    let mut value = serde_json::to_value(stage()).unwrap();
    value["policy"]["extra"] = true.into();
    assert!(json::decode::<Stage>(value).is_err());
}

#[test]
fn typed_records_keep_boundaries_across_every_cut() {
    use std::io::Read;
    let records = [
        record(picture(), 1),
        record(progress(1), 2),
        record(picture(), 3),
    ];
    let data: Vec<_> = records.iter().flat_map(bytes).collect();
    for split in 0..=data.len() {
        let mut input = data[..split].chain(&data[split..]);
        let mut scratch = vec![];
        for expected in &records {
            let next = Record::read(&mut input, &mut scratch, LIMITS, Some(8)).unwrap();
            assert_eq!(next.as_ref(), Some(expected));
        }
        assert_eq!(
            Record::read(&mut input, &mut scratch, LIMITS, Some(8)).unwrap(),
            None
        );
    }
}

#[test]
fn oversized_announcement_cannot_grow_scratch() {
    use std::io::{self, Read};
    let mut frame = bytes(&record(stage(), 1));
    frame[12..16].copy_from_slice(&(LIMITS.max_header_bytes + 1).to_le_bytes());
    let mut stream = frame[..24].chain(io::repeat(0)).take(u64::MAX);
    let mut scratch = Vec::new();
    let result = Record::read(&mut stream, &mut scratch, LIMITS, None);
    assert_eq!(scratch.capacity(), 0);
    assert!(matches!(result, Err(ReadError::Protocol(Violation::Limit))));
    assert_eq!(u64::MAX - stream.limit(), 24);
}

#[test]
fn seen_is_required_only_on_numbered_records() {
    let mut r = record(stage(), 1);
    r.seen = Some(U(u64::MAX));
    assert_eq!(
        Record::read(&mut bytes(&r).as_slice(), &mut vec![], LIMITS, None).unwrap(),
        Some(r.clone())
    );
    r.seen = None;
    assert!(matches!(
        r.write(&mut vec![], LIMITS, None),
        Err(WriteError::Invalid(Violation::Seen))
    ));
    let mut r = record(offer(), 0);
    r.seen = Some(U(0));
    assert!(matches!(
        r.write(&mut vec![], LIMITS, None),
        Err(WriteError::Invalid(Violation::Seen))
    ));
}

#[test]
fn legacy_transport_fields_and_major_are_rejected() {
    for (message, obsolete) in [
        (Message::from(stage()), "transport"),
        (Message::from(offer()), "transports"),
    ] {
        let mut json = message.encode().unwrap();
        json[obsolete] = "planes".into();
        assert_eq!(Message::decode(message.kind(), json), Err(Violation::Json));
    }
    let old = Hello {
        major: 3,
        ..offer()
    };
    assert_eq!(negotiate(&old, &offer()), Err(Violation::Version));
    assert_eq!(negotiate(&offer(), &old), Err(Violation::Version));
}

#[test]
fn stage_input_keeps_the_applications_binary64_value() {
    // Rounding the significand before scaling changes this opacity by one ULP.
    let mut s = stage();
    s.project
        .insert("opacity".into(), 0.12345678901235099_f64.into());
    let mut object = serde_json::to_value(&s).unwrap();
    object["worker"] = "1".into();
    object["serial"] = "1".into();
    object["seen"] = "0".into();
    let header = serde_json::to_vec(&object).unwrap();
    let mut frame = vec![0; Prefix::LEN];
    Prefix::checked(Version::CURRENT, Kind::Stage, header.len(), 0, LIMITS, None)
        .unwrap()
        .encode(&mut frame)
        .unwrap();
    frame.extend_from_slice(&header);
    assert_eq!(
        Record::read(&mut frame.as_slice(), &mut vec![], LIMITS, None).unwrap(),
        Some(record(s, 1))
    );
}

#[test]
fn each_record_writes_one_header_then_the_original_payload() {
    #[derive(Default)]
    struct Writes(Vec<(usize, usize)>);
    impl std::io::Write for Writes {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.push((bytes.as_ptr().addr(), bytes.len()));
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    for r in [record(offer(), 0), record(picture(), 1)] {
        let size = (!r.payload.is_empty()).then_some(r.payload.len() as u64);
        let mut writer = Writes::default();
        r.write(&mut writer, LIMITS, size).unwrap();
        assert_eq!(writer.0.len(), 1 + usize::from(size.is_some()));
        assert_eq!(writer.0[0].1, bytes(&r).len() - r.payload.len());
        if size.is_some() {
            assert_eq!(writer.0[1], (r.payload.as_ptr().addr(), r.payload.len()));
        }
    }
}

#[test]
fn planned_requires_an_explicit_nullable_adapter_luid() {
    for id in [None, Some("000000ff:00000001".to_owned())] {
        let plan = Planned {
            adapter_luid: id.clone(),
            ..planned()
        };
        roundtrip(plan.clone());
        let mut json = Message::from(plan).encode().unwrap();
        assert_eq!(
            json.as_object_mut().unwrap().remove("adapterLuid"),
            Some(serde_json::json!(id))
        );
        assert_eq!(Message::decode(Kind::Planned, json), Err(Violation::Json));
    }
}

#[test]
fn render_divisor_is_a_required_positive_u16() {
    let message = Message::from(stage());
    let mut json = message.encode().unwrap();
    assert_eq!(json["renderDivisor"], 1);
    json.as_object_mut().unwrap().remove("renderDivisor");
    assert_eq!(
        Message::decode(Kind::Stage, json.clone()),
        Err(Violation::Json)
    );
    for invalid in [0, 65536] {
        json["renderDivisor"] = invalid.into();
        assert_eq!(
            Message::decode(Kind::Stage, json.clone()),
            Err(Violation::Json)
        );
    }
    json["renderDivisor"] = u16::MAX.into();
    assert!(Message::decode(Kind::Stage, json).is_ok());
}

#[test]
fn input_rows_have_their_own_ceiling_and_refusals_have_no_payload() {
    let a = PictureAnswer {
        request: U(42),
        width: 2,
        height: 1,
        reason: None,
    };
    let mut r = record(a.clone(), 1);
    r.payload = vec![1, 2, 3, 4, 5, 6, 7, 8];
    let limits = Limits {
        max_payload_bytes: U(0),
        ..LIMITS
    };
    let mut raw = vec![];
    r.write(&mut raw, limits, Some(0)).unwrap();
    assert_eq!(
        Record::read(&mut raw.as_slice(), &mut vec![], limits, None).unwrap(),
        Some(r.clone())
    );
    assert!(matches!(
        Record::read(&mut &raw[..raw.len() - 1], &mut vec![], limits, None),
        Err(ReadError::Truncated)
    ));
    let max = weftcut_video::MAX_PICTURE_BYTES;
    let prefix = |length| {
        Prefix::checked(
            Version::CURRENT,
            Kind::PictureAnswer,
            1,
            length,
            limits,
            None,
        )
    };
    assert!(prefix(max as usize).is_ok());
    assert!(matches!(prefix(max as usize + 1), Err(Violation::Limit)));
    raw[16..24].copy_from_slice(&(max + 1).to_le_bytes());
    assert!(matches!(
        Record::read(&mut raw.as_slice(), &mut vec![], limits, None),
        Err(ReadError::Protocol(Violation::Limit))
    ));
    let denied = PictureAnswer {
        reason: Some("offline".into()),
        ..a
    };
    let mut invalid = bytes(&record(denied.clone(), 1));
    invalid[16..24].copy_from_slice(&8u64.to_le_bytes());
    assert!(matches!(
        Record::read(&mut invalid.as_slice(), &mut vec![], limits, None),
        Err(ReadError::Protocol(Violation::Payload))
    ));
    r.message = denied.into();
    assert!(matches!(
        r.write(&mut vec![], limits, None),
        Err(WriteError::Invalid(Violation::Payload))
    ));
}

#[test]
fn sequence_stage_requires_the_list_and_unsigned_32_bit_counts_and_dimensions() {
    let mut value = Message::from(stage()).encode().unwrap();
    value.as_object_mut().unwrap().remove("sequences");
    assert_eq!(
        Message::decode(Kind::Stage, value.clone()),
        Err(Violation::Json)
    );
    value["sequences"] = serde_json::json!([{"layerId":"card","sequence":{
        "key":"73","directory":"frames","width":1,"height":1,"frames":u32::MAX,
        "grid":{"num":24000,"den":1001},"startUs":{"num":"1","den":"4"},"rate":{"num":"3","den":"2"}
    }},{"layerId":"empty","sequence":null}]);
    assert!(Message::decode(Kind::Stage, value.clone()).is_ok());
    for field in ["width", "height", "frames"] {
        for invalid in [
            serde_json::json!(-1),
            serde_json::json!(0.5),
            serde_json::json!(1u64 << 32),
        ] {
            let mut bad = value.clone();
            bad["sequences"][0]["sequence"][field] = invalid;
            assert_eq!(Message::decode(Kind::Stage, bad), Err(Violation::Json));
        }
    }
}
