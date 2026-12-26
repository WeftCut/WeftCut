//! Typed projections between engine callbacks and the private record schema.

use super::pictures::Sources;
use crate::wire::{self as w, Violation, I, U};
use std::{collections::BTreeMap, path::Path};
use weftcut_engine as e;
use weftcut_playback as playback;
use weftcut_video::compositor::StillError;

#[cfg(test)]
mod tests;

pub(super) fn policy(p: &w::Policy) -> Result<e::Policy, w::Invalidity> {
    let timing = e::Timing::new(p.lead_frames, p.observation_expiry_us.0)
        .map_err(|err| w::Invalidity::Host(err.to_string()))?;
    e::Policy::new(
        timing,
        p.cut_lookahead_us.0,
        p.decode_ahead,
        p.prepare_next,
        p.gpu_timeout_ms,
    )
    .map(|policy| {
        policy.with_picture_window(e::PictureWindow {
            lead: p.picture_lead,
            behind: p.picture_behind,
        })
    })
    .map_err(|err| w::Invalidity::Host(format!("{err:?}")))
}

pub(super) fn observation(o: &w::Observe, arrival: u64) -> (playback::Observation, w::Sample) {
    let sample = playback::Observation {
        epoch: o.epoch.0,
        sequence: o.sequence.0,
        observed_us: arrival,
        audible_us: o.audible_us.0,
        playing: o.playing,
    };
    let echo = w::Sample {
        epoch: o.epoch,
        sequence: o.sequence,
        observed_us: U(arrival),
        audible_us: o.audible_us,
        playing: o.playing,
        page_observed_us: o.page_observed_us,
        main_send_us: o.main_send_us,
    };
    (sample, echo)
}

macro_rules! paired {
    ($function:ident, $name:ident, $($case:ident),+) => {
        pub(super) fn $function(v:e::$name) -> w::$name {
            match v { $(e::$name::$case => w::$name::$case,)+ }
        }
    };
}

paired!(denied, Denial, Sessions, Area, Bytes, Resource, Threads, Refused);
paired!(
    phase,
    SourcePhase,
    Open,
    Seek,
    Receive,
    Transfer,
    Convert,
    Ahead,
    Prepare
);
paired!(
    failure_kind,
    SourceFailureKind,
    Io,
    Decode,
    Negotiation,
    Surface,
    Descriptor
);
paired!(stage_error, StageError, Overflow, Extent, Allocation, Grant);
paired!(internal, InternalFailure, Panic, State, Wait);

pub(super) fn denial(d: &w::Denial) -> e::Denial {
    match d {
        w::Denial::Sessions => e::Denial::Sessions,
        w::Denial::Area => e::Denial::Area,
        w::Denial::Bytes => e::Denial::Bytes,
        w::Denial::Resource => e::Denial::Resource,
        w::Denial::Threads => e::Denial::Threads,
        w::Denial::Refused => e::Denial::Refused,
    }
}

pub(super) fn credits(ids: &[U]) -> Result<Vec<e::CreditId>, Violation> {
    ids.iter()
        .map(|id| e::CreditId::new(id.0).map_err(|_| Violation::Credits))
        .collect()
}

pub(super) struct Binding {
    pub count: u16,
    #[cfg(windows)]
    pub handles: Vec<std::os::windows::io::OwnedHandle>,
    #[cfg(target_os = "macos")]
    pub handles: Vec<weftcut_iosurface::Right>,
    bytes: u64,
}

impl e::OutputBinding for Binding {
    fn count(&self) -> u32 {
        self.count.into()
    }
    fn bytes(&self) -> u64 {
        self.bytes
    }
}

pub(super) fn permission(
    g: &w::Grant,
    p: &w::BindingQuote,
    ack: &w::HelloAck,
) -> Result<e::Grant<Binding>, Violation> {
    // The engine rejects a zero-resource binding with InvalidStage(Grant)
    // before it can replace the serving scene. Reply::deny means policy denial.
    let binding = match g.binding_count(p, ack) {
        Some(count) => Binding {
            #[cfg(any(windows, target_os = "macos"))]
            handles: Vec::new(),
            count,
            bytes: p
                .output_bytes
                .0
                .checked_mul(u64::from(count))
                .ok_or(Violation::Limit)?,
        },
        None => Binding {
            count: 0,
            bytes: 0,
            #[cfg(any(windows, target_os = "macos"))]
            handles: Vec::new(),
        },
    };
    Ok(e::Grant {
        plan: e::PlanId::new(g.plan.0).map_err(|_| Violation::Answer)?,
        retained: credits(&g.retained_credits)?,
        decoder_threads: g.decoder_threads,
        software_threads: g.software_threads,
        max_active_decoders: g.max_active_decoders,
        allow_spare: g.allow_spare,
        outputs: binding,
    })
}

fn path(p: &Path) -> Result<String, Violation> {
    p.to_str().map(str::to_owned).ok_or(Violation::Json)
}

fn lane(d: &e::DecodePath) -> w::DecodePath {
    match d {
        e::DecodePath::Software => w::DecodePath::Sw,
        e::DecodePath::D3d11va => w::DecodePath::D3d11va,
        e::DecodePath::Nvdec => w::DecodePath::Nvdec,
        e::DecodePath::VideoToolbox => w::DecodePath::Videotoolbox,
        e::DecodePath::Vaapi { device } => w::DecodePath::Vaapi {
            device: device.clone(),
        },
    }
}

pub(super) fn slots(demands: &[e::SlotDemand]) -> Vec<w::Slot> {
    demands
        .iter()
        .map(|d| w::Slot {
            slot: d.slot,
            source_kind: match d.source_kind {
                e::SourceKind::Planes => w::SourceKind::Planes,
                #[cfg(windows)]
                e::SourceKind::D3d11 => w::SourceKind::D3d11,
            },
            width: d.width,
            height: d.height,
            coded_pixels: U(d.coded_pixels),
            input_bytes: U(d.input_bytes),
        })
        .collect()
}

pub(super) struct Dictionary {
    pub sequences: Vec<w::SequenceLayer>,
    pub sources: Sources,
    pub media: BTreeMap<String, String>,
    pub require_hardware: bool,
    pub delivery: w::Delivery,
}

impl Dictionary {
    pub fn planned(
        self,
        scope: w::Scope,
        command: U,
        request: U,
        p: &e::Plan,
    ) -> Result<w::Planned, Violation> {
        let (num, den) = p.grid.rate();
        let clips = p
            .clips
            .iter()
            .enumerate()
            .map(|(index, c)| {
                let media = self.media.get(c.layer.as_ref()).ok_or(Violation::Graph)?;
                Ok(w::Clip {
                    clip_index: u32::try_from(index).map_err(|_| Violation::Limit)?,
                    layer_id: c.layer.to_string(),
                    slot: c.slot,
                    media_id: media.clone(),
                    path: path(&c.source.path)?,
                    version: c.source.version.clone(),
                    decode_path: lane(&c.source.decode_path),
                    start_us: I(c.interval.start),
                    end_us: I(c.interval.end),
                })
            })
            .collect::<Result<_, Violation>>()?;
        Ok(w::Planned {
            sequences: (!self.sequences.is_empty()).then_some(w::SequencePlan {
                layers: self.sequences,
                picture_bytes: U(p.picture_bytes),
                picture_lead: p.picture_window.lead,
                picture_behind: p.picture_window.behind,
            }),
            scope,
            command,
            request,
            plan: U(p.id.get()),
            width: p.size.0,
            height: p.size.1,
            rate: w::Rate { num, den },
            adapter_luid: p.adapter_luid.clone(),
            duration_us: I(p.grid.duration_us()),
            output: match p.output {
                e::OutputFormat::Rgba8 => w::Format::Rgba8,
                e::OutputFormat::Working => w::Format::Working,
            },
            delivery: self.delivery,
            require_hardware: self.require_hardware,
            slots: slots(&p.slots),
            clips,
            retained: p
                .retained
                .iter()
                .map(|r| w::Retained {
                    slot: r.slot,
                    owner: U(r.owner.get()),
                    credit: U(r.credit.get()),
                })
                .collect(),
            scene_bytes: U(p.scene_bytes),
            target_bytes: U(p.target_bytes),
            candidate_peak_bytes: U(p.candidate_peak_bytes),
            output_bytes: U(p.output_bytes),
            readback_bytes: U(p.readback_bytes),
            spare_bytes: U(p.spare_bytes),
            coded_pixels: U(p.coded_pixels),
            preparation_possible: p.preparation_possible,
        })
    }
}

pub(super) fn selections(items: &[e::Selection]) -> Vec<w::Selection> {
    items
        .iter()
        .map(|s| w::Selection {
            clip_index: s.clip_index,
            slot: s.slot,
            owner: U(s.owner.get()),
            requested_source_us: I(s.requested_source_us),
            pts_us: I(s.pts_us),
            duration_us: s.duration_us.map(I),
        })
        .collect()
}

pub(super) fn publication(p: e::PublicationSummary) -> w::Publication {
    w::Publication {
        epoch: U(p.epoch),
        index: U(p.frame.index),
        position_us: I(p.frame.position_us),
        output_set: U(p.output.set.get()),
        output: p.output.index,
        ticket: U(p.ticket.get()),
    }
}

fn request(r: e::RequestInfo) -> w::Request {
    w::Request {
        epoch: U(r.epoch),
        index: U(r.frame.index),
        position_us: I(r.frame.position_us),
    }
}

fn refusal(r: &e::Refusal, sources: &Sources) -> Result<w::Refusal, Violation> {
    Ok(match r {
        e::Refusal::Transport => w::Refusal::Transport,
        e::Refusal::Descriptor => w::Refusal::Descriptor,
        e::Refusal::Adapter => w::Refusal::Adapter,
        e::Refusal::Other(s) => w::Refusal::Other(s.clone()),
        e::Refusal::Picture { key, reason } => w::Refusal::Picture(w::PictureFailure {
            key: U(*key),
            reason: reason.clone(),
        }),
        e::Refusal::Absent(id) => w::Refusal::Absent(
            sources
                .get(&id.key)
                .ok_or(Violation::Graph)?
                .absent(id.key, [id.frame]),
        ),
        e::Refusal::Still(f) => w::Refusal::Still(w::StillFailure {
            path: path(&f.path)?,
            reason: match f.reason {
                StillError::Io(kind) => w::StillError::Io(format!("{kind:?}")),
                StillError::Decode => w::StillError::Decode,
                StillError::Format => w::StillError::Format,
                StillError::Extent => w::StillError::Extent,
                StillError::Colour => w::StillError::Colour,
                StillError::Precision => w::StillError::Precision,
            },
        }),
    })
}

pub(super) fn source_failure(f: &e::SourceFailure) -> Result<w::SourceFailure, Violation> {
    Ok(w::SourceFailure {
        path: path(&f.path)?,
        version: f.version.clone(),
        decode_path: lane(&f.decode_path),
        phase: phase(f.phase),
        kind: failure_kind(f.kind),
        message: f.message.clone(),
    })
}

pub(super) fn reason(r: &e::EndReason, sources: &Sources) -> Result<w::Reason, Violation> {
    use e::EndReason as E;
    use w::Reason as W;
    Ok(match r {
        E::Parked => W::Parked,
        E::Replaced => W::Replaced,
        E::Shutdown => W::Shutdown,
        E::HostGone => W::HostGone,
        E::Refused(f) => W::Refused(refusal(f, sources)?),
        E::InvalidStage(s) => W::InvalidStage(stage_error(*s)),
        E::Source(f) => W::Source(source_failure(f)?),
        E::AdmissionDenied(d) => W::AdmissionDenied(denied(*d)),
        E::DeviceLost(d) => W::DeviceLost(d.0.clone()),
        E::Render(f) => W::Render(f.0.clone()),
        E::Output(s) => W::Output(match s {
            e::SinkError::Cancelled => w::SinkError::Cancelled,
            e::SinkError::Failed(s) => w::SinkError::Failed(s.clone()),
            e::SinkError::DeviceLost(d) => w::SinkError::DeviceLost(d.0.clone()),
        }),
        E::Host(f) => W::Host(f.0.clone()),
        E::Protocol(f) => W::Protocol(f.0.clone()),
        E::DecoderOwnerLost(id) => W::DecoderOwnerLost(U(id.get())),
        E::IdentityExhausted => W::IdentityExhausted,
        E::Internal(i) => W::Internal(internal(i.clone())),
    })
}

fn origin(r: &e::EndReason, host: Option<w::Origin>) -> w::Origin {
    use e::EndReason as E;
    use w::Origin as O;
    match r {
        E::Source(_) | E::DecoderOwnerLost(_) => O::Decoder,
        E::Refused(
            e::Refusal::Still(_)
            | e::Refusal::Picture { .. }
            | e::Refusal::Absent(_)
            | e::Refusal::Adapter,
        )
        | E::Render(_)
        | E::DeviceLost(_) => O::Renderer,
        E::Refused(_) | E::AdmissionDenied(_) | E::InvalidStage(e::StageError::Grant) => {
            O::Admission
        }
        E::Output(_) => O::Output,
        E::Host(_) => match host {
            Some(origin) => origin,
            None => O::Worker,
        },
        E::HostGone => O::Transport,
        E::Parked | E::Shutdown | E::Replaced => O::Main,
        E::Internal(_) | E::IdentityExhausted | E::Protocol(_) | E::InvalidStage(_) => O::Worker,
    }
}

pub(super) fn ended(
    r: &e::FinalReport,
    sources: &Sources,
    scope: w::Scope,
    command: U,
    last_observation: Option<w::Sample>,
    host: Option<w::Origin>,
) -> Result<w::Ended, Violation> {
    if r.last_observation
        .map(|o| (o.epoch, o.sequence, o.observed_us))
        != last_observation
            .as_ref()
            .map(|o| (o.epoch.0, o.sequence.0, o.observed_us.0))
    {
        return Err(Violation::Graph);
    }
    Ok(w::Ended {
        scope,
        command,
        origin: origin(&r.reason, host),
        reason: reason(&r.reason, sources)?,
        secondary: r
            .secondary
            .iter()
            .map(|r| reason(r, sources))
            .collect::<Result<_, _>>()?,
        terminal_us: U(r.terminal_us),
        ended_us: U(r.ended_us),
        final_counters: counters(&r.counters),
        last_observation,
        last_request: r.last_request.map(request),
        last_completion: r.last_completion.map(request),
        last_publication: r.last_publication.map(publication),
        outstanding: w::Leases {
            leased: U(r.outstanding.leased),
            abandoned: U(r.outstanding.abandoned),
        },
    })
}

pub(super) fn counters(c: &e::Counters) -> w::Counters {
    w::Counters {
        scheduling: w::Scheduling {
            observations_accepted: U(c.scheduling.observations_accepted),
            observations_rejected: U(c.scheduling.observations_rejected),
            observations_coalesced: U(c.scheduling.observations_coalesced),
            prediction_expiries: U(c.scheduling.prediction_expiries),
            prediction_resumptions: U(c.scheduling.prediction_resumptions),
            discontinuities: U(c.scheduling.discontinuities),
            dispatched: U(c.scheduling.dispatched),
            completed: U(c.scheduling.completed),
            cancelled: U(c.scheduling.cancelled),
            obsolete_completions: U(c.scheduling.obsolete_completions),
            late_at_completion: U(c.scheduling.late_at_completion),
            late_waiting_for_output: U(c.scheduling.late_waiting_for_output),
            late_during_copy: U(c.scheduling.late_during_copy),
            skipped_grid_frames: U(c.scheduling.skipped_grid_frames),
            recovery_entries: U(c.scheduling.recovery_entries),
            recovery_exits: U(c.scheduling.recovery_exits),
            published: U(c.scheduling.published),
            first_observation_us: c.scheduling.first_observation_us.map(U),
            first_dispatch_us: c.scheduling.first_dispatch_us.map(U),
            first_completion_us: c.scheduling.first_completion_us.map(U),
            first_publication_us: c.scheduling.first_publication_us.map(U),
            recovery_start_observed_us: c.scheduling.recovery_start_observed_us.map(U),
            recovery_publication_us: c.scheduling.recovery_publication_us.map(U),
            overflow: c.scheduling.overflow,
            identity_exhausted: c.scheduling.identity_exhausted,
        },
        decoder: w::DecoderCounters {
            stills_decoded: U(c.decoder.stills_decoded),
            stills_reused: U(c.decoder.stills_reused),
            opens: U(c.decoder.opens),
            closes: U(c.decoder.closes),
            active_owners: U(c.decoder.active_owners),
            peak_owners: U(c.decoder.peak_owners),
            seek_attempts: U(c.decoder.seek_attempts),
            seek_vetoes: U(c.decoder.seek_vetoes),
            frames_decoded: U(c.decoder.frames_decoded),
            ahead_issued: U(c.decoder.ahead_issued),
            ahead_matched: U(c.decoder.ahead_matched),
            ahead_cancelled: U(c.decoder.ahead_cancelled),
            ahead_failed: U(c.decoder.ahead_failed),
            prepare_requested: U(c.decoder.prepare_requested),
            prepare_denied: U(c.decoder.prepare_denied),
            prepare_opened: U(c.decoder.prepare_opened),
            prepare_promoted: U(c.decoder.prepare_promoted),
            prepare_cancelled: U(c.decoder.prepare_cancelled),
            prepare_failed: U(c.decoder.prepare_failed),
            decode_wait_total_us: U(c.decoder.decode_wait_total_us),
            mutex_wait_total_us: U(c.decoder.mutex_wait_total_us),
            draw_record_submit_total_us: U(c.decoder.draw_record_submit_total_us),
            readback_wait_total_us: U(c.decoder.readback_wait_total_us),
            overflow: c.decoder.overflow,
        },
        capacity_requests: U(c.capacity_requests),
        capacity_denials: U(c.capacity_denials),
        credits_retained: U(c.credits_retained),
        credits_transferred: U(c.credits_transferred),
        credits_granted: U(c.credits_granted),
        credits_retired: U(c.credits_retired),
        output_copies: U(c.output_copies),
        published: U(c.published),
        released: U(c.released),
        outstanding_leases: U(c.outstanding_leases),
        peak_outstanding_leases: U(c.peak_outstanding_leases),
        abandoned_leases: U(c.abandoned_leases),
        output_starved_us: U(c.output_starved_us),
        publication_wait_total_us: U(c.publication_wait_total_us),
        overflow: c.overflow,
    }
}
