use super::*;

pub(super) trait Vocabulary {
    const VARIANTS: &'static [&'static str];
    fn variant(&self) -> &'static str;
}

// The same arms that identify observed variants must exhaust the public enum.
macro_rules! vocabulary {
    ($ty:ident: $($case:ident),+ $(,)?) => {
        impl Vocabulary for $ty {
            const VARIANTS: &'static [&'static str] = &[$(stringify!($case)),+];
            fn variant(&self) -> &'static str {
                match self { $(Self::$case { .. } => stringify!($case)),+ }
            }
        }
    };
    ($list:ident, $ty:ident: $($case:ident),+ $(,)?) => {
        vocabulary!($ty: $($case),+);
        pub(super) const $list: &[$ty] = &[$($ty::$case),+];
    };
}

vocabulary!(Mode: Viewer, Inspection);
vocabulary!(Delivery: Bytes, SharedIosurface, SharedD3d11);
vocabulary!(Format: Rgba8, Working);
vocabulary!(Rgba: Rgba8);
vocabulary!(Straight: Straight);
vocabulary!(Premultiplied: Premultiplied);
vocabulary!(SourceKind: Planes, D3d11);
vocabulary!(QUESTIONS, Question: Plan, Capacity);
vocabulary!(DENIALS, Denial: Sessions, Area, Bytes, Resource, Threads, Refused);
vocabulary!(Decision: Granted, Denied);
vocabulary!(ParkTarget: Scope, StageCommand);
vocabulary!(PHASES, SourcePhase: Open, Seek, Receive, Transfer, Convert, Ahead, Prepare);
vocabulary!(FAILURES, SourceFailureKind: Io, Decode, Negotiation, Surface, Descriptor);
vocabulary!(STAGE_ERRORS, StageError: Overflow, Extent, Allocation, Grant);
vocabulary!(Invalidity: Project, Host, Engine);
vocabulary!(StillError: Io, Decode, Format, Extent, Colour, Precision);
vocabulary!(Refusal: Transport, Descriptor, Still, MissingPictures, MissingKeys, PictureExtent, Adapter, Other);
vocabulary!(SUPPLY_ERRORS, SupplyError: Empty, Extent, Bytes, Length, Conflict, Full);
vocabulary!(SinkError: Cancelled, Failed, DeviceLost);
vocabulary!(INTERNAL, InternalFailure: Panic, State, Wait);
vocabulary!(Reason: Parked, Replaced, Shutdown, HostGone, Refused, InvalidStage, Source,
    AdmissionDenied, DeviceLost, Render, Output, Host, Protocol, DecoderOwnerLost,
    IdentityExhausted, Internal);
vocabulary!(ORIGINS, Origin: Resolver, Admission, Worker, Decoder, Renderer, Output, Transport,
    Main, Preload, Page, DisplayDevice, Benchmark);
vocabulary!(FAULTS, FaultKind: Transport, Protocol, DeviceLost, Import, Delivery, Presentation, Host);
vocabulary!(DecodePath: Sw, D3d11va, Nvdec, Vaapi, Videotoolbox);
vocabulary!(Outputs: Bytes, SharedIosurface, SharedD3d11, Inspection);
vocabulary!(VIOLATIONS, Violation: Magic, Version, Kind, Flags, Limit, Payload, Json, Serial,
    Seen, Feature, Mode, Delivery, Handshake, Worker, Direction, Graph, Answer, Credits,
    Binding, Closed);

fn covers<'a, T: Vocabulary + 'a>(values: impl Iterator<Item = &'a T>) {
    let mut missing = BTreeSet::from_iter(T::VARIANTS.iter().copied());
    for value in values {
        missing.remove(value.variant());
    }
    assert!(
        missing.is_empty(),
        "{} missing {missing:?}",
        std::any::type_name::<T>()
    );
}

// Probe the typed body so a nullable member fixed at either value is visible
// even when every example serialized it the same way.
fn members<'a, T>(values: impl Iterator<Item = &'a T>)
where
    T: Serialize + serde::de::DeserializeOwned + 'a,
{
    let rows: Vec<_> = values.map(|v| serde_json::to_value(v).unwrap()).collect();
    let ty = std::any::type_name::<T>();
    let first = rows.first().unwrap_or_else(|| panic!("missing {ty}"));
    for (key, value) in first.as_object().unwrap() {
        if value.is_array() {
            for len in [0, 2] {
                assert!(
                    rows.iter().any(|r| r[key].as_array().unwrap().len() == len),
                    "{ty}.{key} needs a list of length {len}"
                );
            }
        }
        let mut probe = first.clone();
        probe[key] = serde_json::Value::Null;
        if serde_json::from_value::<T>(probe).is_ok() {
            assert!(
                rows.iter().any(|r| r[key].is_null() != value.is_null()),
                "{ty}.{key} needs both null and a value"
            );
        }
    }
}

#[test]
fn every_kind_variant_and_member_shape_has_an_example() {
    let examples = examples::records();
    let kinds: BTreeSet<_> = examples
        .iter()
        .map(|e| e.record.message.kind().code())
        .collect();
    for kind in (0..=u16::MAX).filter_map(|code| Kind::try_from(code).ok()) {
        assert!(kinds.contains(&kind.code()), "missing {kind:?}");
    }

    macro_rules! bodies {
        ($kind:ident) => {
            examples.iter().filter_map(|e| match &e.record.message {
                Message::$kind(body) => Some(body.as_ref()),
                _ => None,
            })
        };
    }

    members(bodies!(Supply));
    members(bodies!(Supplied));
    members(bodies!(Retain));
    members(bodies!(Stage));
    members(bodies!(Stage).flat_map(|s| &s.pictures));
    members(
        bodies!(Stage)
            .flat_map(|s| &s.pictures)
            .filter_map(|b| b.picture.as_ref()),
    );
    covers(bodies!(Supplied).filter_map(|s| s.error.as_ref()));
    members(bodies!(Hello));
    members(bodies!(HelloAck));
    members(bodies!(Planned));
    members(bodies!(Planned).flat_map(|p| &p.clips));
    members(bodies!(Grant));
    members(bodies!(Capacity));
    members(bodies!(CapacityAnswer).filter_map(|a| match &a.decision {
        Decision::Granted(_) => Some(&a.decision),
        Decision::Denied(_) => None,
    }));
    members(bodies!(Retired));
    members(bodies!(Observe));
    members(bodies!(Picture));
    members(bodies!(Picture).flat_map(|p| &p.selections));
    members(bodies!(Inspection));
    members(
        bodies!(Picture)
            .filter_map(|p| p.observation.as_ref())
            .chain(bodies!(Inspection).filter_map(|p| p.observation.as_ref())),
    );
    members(bodies!(Progress));
    members(bodies!(Progress).map(|p| &p.counters.scheduling));
    members(bodies!(Ended));
    members(bodies!(Parked));
    members(bodies!(Fault));
    members(bodies!(ProtocolError));
    members(bodies!(Bye));

    covers(bodies!(Hello).map(|h| &h.mode));
    covers(bodies!(Hello).flat_map(|h| &h.deliveries));
    covers(
        bodies!(Planned)
            .flat_map(|p| &p.slots)
            .map(|s| &s.source_kind),
    );
    covers(bodies!(Planned).map(|p| &p.output));
    covers(bodies!(Picture).map(|p| &p.delivery));
    covers(bodies!(Withdrawn).map(|w| &w.kind));
    covers(bodies!(DenyPlan).map(|d| &d.reason));
    covers(bodies!(CapacityAnswer).map(|a| &a.decision));
    covers(bodies!(Park).map(|p| &p.target));
    covers(bodies!(Fault).map(|f| &f.origin));
    covers(bodies!(Fault).map(|f| &f.kind));
    covers(bodies!(ProtocolError).map(|p| &p.kind));
    covers(bodies!(Invalid).map(|i| &i.error));
    covers(bodies!(Invalid).filter_map(|i| match &i.error {
        Invalidity::Engine(e) => Some(e),
        _ => None,
    }));

    let outputs = || bodies!(Grant).map(|g| &g.outputs);
    members(outputs().filter(|o| matches!(o, Outputs::Bytes { .. })));
    members(outputs().filter(|o| matches!(o, Outputs::SharedD3d11 { .. })));
    members(outputs().filter(|o| matches!(o, Outputs::SharedIosurface { .. })));
    covers(outputs());
    covers(outputs().filter_map(|o| match o {
        Outputs::Bytes { format, .. }
        | Outputs::SharedD3d11 { format, .. }
        | Outputs::SharedIosurface { format, .. } => Some(format),
        Outputs::Inspection { .. } => None,
    }));
    covers(outputs().filter_map(|o| match o {
        Outputs::Bytes { alpha, .. } => Some(alpha),
        _ => None,
    }));
    covers(outputs().filter_map(|o| match o {
        Outputs::SharedD3d11 { alpha, .. } => Some(alpha),
        _ => None,
    }));

    let reasons = || bodies!(Ended).map(|e| &e.reason);
    covers(reasons());
    covers(reasons().filter_map(|r| match r {
        Reason::Output(e) => Some(e),
        _ => None,
    }));
    covers(reasons().filter_map(|r| match r {
        Reason::Internal(e) => Some(e),
        _ => None,
    }));
    let sources = || {
        reasons().filter_map(|r| match r {
            Reason::Source(s) => Some(s),
            _ => None,
        })
    };
    members(sources());
    covers(sources().map(|s| &s.phase));
    covers(sources().map(|s| &s.kind));
    covers(sources().map(|s| &s.decode_path));

    let refusals = || {
        bodies!(Refused).filter_map(|f| match &f.reason {
            Reason::Refused(r) => Some(r),
            _ => None,
        })
    };
    covers(refusals());
    covers(refusals().filter_map(|r| match r {
        Refusal::Still(s) => Some(&s.reason),
        _ => None,
    }));
}
