use super::*;
use crate::wire::tests::{grant, observe, offer, planned, stage, S};
use weftcut_engine::OutputBinding;

#[test]
fn policy_checks_both_time_domains_before_submission() {
    let mut p = stage().policy;
    p.decode_ahead = true;
    p.cut_lookahead_us = U(71);
    let valid = policy(&p).unwrap();
    assert_eq!(valid.cut_lookahead_us(), 71);
    assert!(valid.decode_ahead());
    for bad in [
        w::Policy {
            observation_expiry_us: U(0),
            ..p.clone()
        },
        w::Policy {
            prepare_next: true,
            cut_lookahead_us: U(0),
            ..p.clone()
        },
        w::Policy {
            cut_lookahead_us: U(u64::MAX),
            ..p.clone()
        },
        w::Policy {
            gpu_timeout_ms: u32::MAX,
            ..p
        },
    ] {
        assert!(matches!(policy(&bad), Err(w::Invalidity::Host(_))));
    }
}

#[test]
fn observations_use_arrival_and_echo_both_sender_stamps() {
    let (clock, time) = e::Clock::manual();
    time.advance_to(52).unwrap();
    let input = w::Observe {
        page_observed_us: Some(U(u64::MAX)),
        main_send_us: Some(U(91)),
        ..observe()
    };
    let (o, echo) = observation(&input, clock.now_us());
    assert_eq!(o.observed_us, 52);
    assert_eq!(echo.observed_us, U(o.observed_us));
    assert_eq!(echo.page_observed_us, input.page_observed_us);
    assert_eq!(echo.main_send_us, input.main_send_us);
    assert_eq!(
        (o.epoch, o.sequence, o.audible_us, o.playing),
        (
            input.epoch.0,
            input.sequence.0,
            input.audible_us.0,
            input.playing
        )
    );
}

#[test]
fn only_the_admitted_grant_has_output_storage() {
    let quote = planned().binding_quote();
    let ack = w::negotiate(&offer(), &offer()).unwrap();
    let mut g = grant();
    if let w::Outputs::Bytes {
        count,
        reservation_ids,
        ..
    } = &mut g.outputs
    {
        *count = 2;
        reservation_ids.push(U(44));
    }
    let decision = permission(&g, &quote, &ack).unwrap();
    assert_eq!(decision.plan.get(), g.plan.0);
    assert_eq!(decision.outputs.count(), 2);
    assert_eq!(decision.outputs.bytes(), 2 * quote.output_bytes.0);
    g.outputs = w::Outputs::Inspection {
        count: 1,
        output_set: U(1),
    };
    assert_eq!(permission(&g, &quote, &ack).unwrap().outputs.count(), 0);
    g.plan = U(0);
    assert!(matches!(
        permission(&g, &quote, &ack),
        Err(w::Violation::Answer)
    ));
    assert_eq!(
        credits(&[U(8), U(4)])
            .unwrap()
            .iter()
            .map(|id| id.get())
            .collect::<Vec<_>>(),
        [8, 4]
    );
    assert_eq!(credits(&[U(0)]), Err(w::Violation::Credits));
}

#[test]
fn denials_round_trip_and_keep_their_category() {
    for (wire, engine) in [
        (w::Denial::Sessions, e::Denial::Sessions),
        (w::Denial::Area, e::Denial::Area),
        (w::Denial::Bytes, e::Denial::Bytes),
        (w::Denial::Resource, e::Denial::Resource),
        (w::Denial::Threads, e::Denial::Threads),
        (w::Denial::Refused, e::Denial::Refused),
    ] {
        assert_eq!(denial(&wire), engine);
        assert_eq!(
            reason(&e::EndReason::AdmissionDenied(engine), &Sources::new()),
            Ok(w::Reason::AdmissionDenied(wire))
        );
    }
}

#[test]
fn final_report_keeps_the_first_cause_and_frozen_evidence() {
    let frame = e::Frame {
        index: u64::MAX,
        position_us: i64::MAX,
    };
    let request = e::RequestInfo { epoch: 12, frame };
    let session = e::SessionId::new(S.session.0).unwrap();
    let publication = e::PublicationSummary {
        session,
        epoch: request.epoch,
        frame,
        output: e::OutputId {
            set: e::OutputSetId::new(11).unwrap(),
            index: 0,
        },
        ticket: e::Ticket::new(13).unwrap(),
    };
    let (o, echo) = observation(&observe(), 41);
    let mut report = e::FinalReport {
        session,
        reason: e::EndReason::Source(e::SourceFailure {
            path: "input".into(),
            version: Some("edited".into()),
            decode_path: e::DecodePath::Vaapi {
                device: "card".into(),
            },
            phase: e::SourcePhase::Prepare,
            kind: e::SourceFailureKind::Surface,
            message: "surface unavailable".into(),
        }),
        secondary: vec![
            e::EndReason::Output(e::SinkError::Failed("delivery".into())),
            e::EndReason::Shutdown,
            e::EndReason::Refused(e::Refusal::Absent(e::PictureId::from(74))),
        ],
        terminal_us: 62,
        ended_us: 70,
        counters: e::Counters::default(),
        last_observation: Some(o),
        last_request: Some(request),
        last_completion: None,
        last_publication: Some(publication),
        outstanding: e::LeaseSummary {
            leased: 2,
            abandoned: 1,
        },
    };
    report.counters.scheduling.observations_rejected = u64::MAX;
    report.counters.decoder.frames_decoded = 43;
    report.counters.credits_transferred = 9;
    assert_eq!(
        ended(&report, &Sources::new(), S, U(2), None, None).unwrap_err(),
        Violation::Graph
    );
    let end = ended(
        &report,
        &picture_sources(),
        S,
        U(2),
        Some(echo.clone()),
        None,
    )
    .unwrap();
    assert_eq!(end.origin, w::Origin::Decoder);
    assert_eq!(
        end.reason,
        w::Reason::Source(w::SourceFailure {
            path: "input".into(),
            version: Some("edited".into()),
            decode_path: w::DecodePath::Vaapi {
                device: "card".into()
            },
            phase: w::SourcePhase::Prepare,
            kind: w::SourceFailureKind::Surface,
            message: "surface unavailable".into(),
        })
    );
    assert_eq!(
        end.secondary,
        [
            w::Reason::Output(w::SinkError::Failed("delivery".into())),
            w::Reason::Shutdown,
            w::Reason::Refused(w::Refusal::Absent(w::AbsentFrames {
                key: U(74),
                layer: "banner".into(),
                ranges: vec![w::FrameRange { start: 0, end: 1 }],
            })),
        ]
    );
    assert_eq!((end.terminal_us, end.ended_us), (U(62), U(70)));
    assert_eq!(end.last_observation, Some(echo));
    assert_eq!(end.last_request.unwrap().index, U(u64::MAX));
    assert_eq!(end.last_completion, None);
    assert_eq!(end.last_publication, Some(w::tests::picture().publication));
    assert_eq!(
        end.outstanding,
        w::Leases {
            leased: U(2),
            abandoned: U(1)
        }
    );
    assert_eq!(end.final_counters.credits_transferred, U(9));
    assert_eq!(end.final_counters.decoder.frames_decoded, U(43));
    assert_eq!(
        end.final_counters.scheduling.observations_rejected,
        U(u64::MAX)
    );
}

#[test]
fn counters_preserve_every_field_and_independent_overflow_flags() {
    let mut input = e::Counters::default();
    let mut expected = w::Counters::default();
    let mut values = (1u64..).map(|n| u64::MAX - n);
    macro_rules! numbers {
        ($($($field:ident).+),+ $(,)?) => {$(
            input.$($field).+ = values.next().unwrap();
            expected.$($field).+ = U(input.$($field).+);
        )+};
    }
    numbers!(
        scheduling.observations_accepted,
        scheduling.observations_rejected,
        scheduling.observations_coalesced,
        scheduling.prediction_expiries,
        scheduling.prediction_resumptions,
        scheduling.discontinuities,
        scheduling.dispatched,
        scheduling.completed,
        scheduling.cancelled,
        scheduling.obsolete_completions,
        scheduling.late_at_completion,
        scheduling.late_waiting_for_output,
        scheduling.late_during_copy,
        scheduling.skipped_grid_frames,
        scheduling.recovery_entries,
        scheduling.recovery_exits,
        scheduling.published,
        decoder.stills_decoded,
        decoder.stills_reused,
        decoder.opens,
        decoder.closes,
        decoder.active_owners,
        decoder.peak_owners,
        decoder.seek_attempts,
        decoder.seek_vetoes,
        decoder.frames_decoded,
        decoder.ahead_issued,
        decoder.ahead_matched,
        decoder.ahead_cancelled,
        decoder.ahead_failed,
        decoder.prepare_requested,
        decoder.prepare_denied,
        decoder.prepare_opened,
        decoder.prepare_promoted,
        decoder.prepare_cancelled,
        decoder.prepare_failed,
        decoder.decode_wait_total_us,
        decoder.mutex_wait_total_us,
        decoder.draw_record_submit_total_us,
        decoder.readback_wait_total_us,
        capacity_requests,
        capacity_denials,
        credits_retained,
        credits_transferred,
        credits_granted,
        credits_retired,
        output_copies,
        published,
        released,
        outstanding_leases,
        peak_outstanding_leases,
        abandoned_leases,
        output_starved_us,
        publication_wait_total_us
    );
    assert_eq!(counters(&input), expected);
    macro_rules! times {
        ($($field:ident),+) => {$(
            input.scheduling.$field = values.next();
            expected.scheduling.$field = input.scheduling.$field.map(U);
        )+};
    }
    times!(
        first_observation_us,
        first_dispatch_us,
        first_completion_us,
        first_publication_us,
        recovery_start_observed_us,
        recovery_publication_us
    );
    for bits in [1, 2, 4, 8] {
        input.scheduling.overflow = bits == 1;
        input.scheduling.identity_exhausted = bits == 2;
        input.decoder.overflow = bits == 4;
        input.overflow = bits == 8;
        expected.scheduling.overflow = input.scheduling.overflow;
        expected.scheduling.identity_exhausted = input.scheduling.identity_exhausted;
        expected.decoder.overflow = input.decoder.overflow;
        expected.overflow = input.overflow;
        assert_eq!(counters(&input), expected);
    }
}

fn cases() -> Vec<(e::EndReason, w::Reason, w::Origin)> {
    use e::EndReason as E;
    use w::{Origin as O, Reason as W};
    let mut rows = vec![
        (E::Parked, W::Parked, O::Main),
        (E::Replaced, W::Replaced, O::Main),
        (E::Shutdown, W::Shutdown, O::Main),
        (E::HostGone, W::HostGone, O::Transport),
        (
            E::AdmissionDenied(e::Denial::Area),
            W::AdmissionDenied(w::Denial::Area),
            O::Admission,
        ),
        (
            E::DeviceLost(e::DeviceFailure("device".into())),
            W::DeviceLost("device".into()),
            O::Renderer,
        ),
        (
            E::Render(e::RenderFailure("draw".into())),
            W::Render("draw".into()),
            O::Renderer,
        ),
        (
            E::Output(e::SinkError::Failed("copy".into())),
            W::Output(w::SinkError::Failed("copy".into())),
            O::Output,
        ),
        (
            E::Output(e::SinkError::Cancelled),
            W::Output(w::SinkError::Cancelled),
            O::Output,
        ),
        (
            E::Output(e::SinkError::DeviceLost(e::DeviceFailure("lost".into()))),
            W::Output(w::SinkError::DeviceLost("lost".into())),
            O::Output,
        ),
        (
            E::Host(e::HostFault("host".into())),
            W::Host("host".into()),
            O::Worker,
        ),
        (
            E::Protocol(e::ProtocolFailure("answer".into())),
            W::Protocol("answer".into()),
            O::Worker,
        ),
        (
            E::DecoderOwnerLost(e::OwnerId::new(13).unwrap()),
            W::DecoderOwnerLost(U(13)),
            O::Decoder,
        ),
        (E::IdentityExhausted, W::IdentityExhausted, O::Worker),
        (
            E::Source(e::SourceFailure {
                path: "clip".into(),
                version: None,
                decode_path: e::DecodePath::Nvdec,
                phase: e::SourcePhase::Seek,
                kind: e::SourceFailureKind::Negotiation,
                message: "seek".into(),
            }),
            W::Source(w::SourceFailure {
                path: "clip".into(),
                version: None,
                decode_path: w::DecodePath::Nvdec,
                phase: w::SourcePhase::Seek,
                kind: w::SourceFailureKind::Negotiation,
                message: "seek".into(),
            }),
            O::Decoder,
        ),
    ];
    for (a, b, o) in [
        (e::Refusal::Transport, w::Refusal::Transport, O::Admission),
        (e::Refusal::Descriptor, w::Refusal::Descriptor, O::Admission),
        (e::Refusal::Adapter, w::Refusal::Adapter, O::Renderer),
        (
            e::Refusal::Absent(e::PictureId {
                key: 74,
                frame: 12,
                divisor: 4,
            }),
            w::Refusal::Absent(w::AbsentFrames {
                key: U(74),
                layer: "banner".into(),
                ranges: vec![w::FrameRange { start: 12, end: 13 }],
            }),
            O::Renderer,
        ),
        (
            e::Refusal::Picture {
                key: 97,
                reason: "lost".into(),
            },
            w::Refusal::Picture(w::PictureFailure {
                key: U(97),
                reason: "lost".into(),
            }),
            O::Renderer,
        ),
        (
            e::Refusal::Other("detail".into()),
            w::Refusal::Other("detail".into()),
            O::Admission,
        ),
        (
            still(StillError::Decode),
            w::Refusal::Still(w::StillFailure {
                path: "still".into(),
                reason: w::StillError::Decode,
            }),
            O::Renderer,
        ),
    ] {
        rows.push((E::Refused(a), W::Refused(b), o));
    }
    for (a, b, o) in [
        (e::StageError::Grant, w::StageError::Grant, O::Admission),
        (e::StageError::Overflow, w::StageError::Overflow, O::Worker),
        (e::StageError::Extent, w::StageError::Extent, O::Worker),
        (
            e::StageError::Allocation,
            w::StageError::Allocation,
            O::Worker,
        ),
    ] {
        rows.push((E::InvalidStage(a), W::InvalidStage(b), o));
    }
    for (a, b) in [
        (e::InternalFailure::Panic, w::InternalFailure::Panic),
        (e::InternalFailure::Wait, w::InternalFailure::Wait),
        (e::InternalFailure::State, w::InternalFailure::State),
    ] {
        rows.push((E::Internal(a), W::Internal(b), O::Worker));
    }
    rows
}

fn picture_sources() -> Sources {
    let source = |layer: &str| super::super::pictures::Source {
        layer: layer.into(),
        stored: None,
    };
    Sources::from([(1, source("caption")), (74, source("banner"))])
}

#[test]
fn every_end_reason_preserves_its_category_and_detail() {
    let sources = picture_sources();
    for (cause, expected, _) in cases() {
        assert_eq!(reason(&cause, &sources), Ok(expected), "{cause:?}");
    }
}

#[test]
fn an_absence_requires_the_requested_key_in_the_attempt() {
    let id = e::PictureId::from(75);
    assert_eq!(
        refusal(&e::Refusal::Absent(id), &picture_sources()),
        Err(Violation::Graph)
    );
}

#[test]
fn every_end_reason_identifies_its_origin() {
    use w::Origin::*;
    for (cause, _, expected) in cases() {
        assert_eq!(origin(&cause, None), expected, "{cause:?}");
        for source in [
            Resolver,
            Admission,
            Worker,
            Decoder,
            Renderer,
            Output,
            Transport,
            Main,
            Preload,
            Page,
            DisplayDevice,
            Benchmark,
        ] {
            let actual = origin(&cause, Some(source.clone()));
            if matches!(cause, e::EndReason::Host(_)) {
                assert_eq!(actual, source)
            } else {
                assert_eq!(actual, expected)
            }
        }
    }
}

fn still(reason: StillError) -> e::Refusal {
    e::Refusal::Still(weftcut_video::compositor::StillFailure {
        path: "still".into(),
        reason,
    })
}

#[test]
fn every_still_error_keeps_the_path_and_typed_diagnosis() {
    use w::StillError as W;
    for (error, expected) in [
        (
            StillError::Io(std::io::ErrorKind::PermissionDenied),
            W::Io("PermissionDenied".into()),
        ),
        (StillError::Decode, W::Decode),
        (StillError::Format, W::Format),
        (StillError::Extent, W::Extent),
        (StillError::Colour, W::Colour),
        (StillError::Precision, W::Precision),
    ] {
        assert_eq!(
            refusal(&still(error), &Sources::new()),
            Ok(w::Refusal::Still(w::StillFailure {
                path: "still".into(),
                reason: expected
            }))
        );
    }
}
