//! Desktop playback records. Start with the message table on [Kind].
//! [Message] owns the JSON schema and [Conversation] owns ordering.

macro_rules! table {
    ($emit:ident) => {
        $emit! {
            1 Main Hello "First. major,minor:u16 offered version, mode:Mode, deliveries:Delivery[] in preference order, features:string[] mandatory names, limits:Limits are launch policy."
                { major: u16, minor: u16, mode: Mode, deliveries: Vec<Delivery>, features: Vec<String>, limits: Limits };
            3 Main Stage "Parked or serving without a pending graph change. command:U host intent, view,revision:U host scope, project:object and paths:string map feed project::describe and its resolver. Stage supplies pictures:LayerPicture[], sequences:LayerSequence[], renderDivisor:nonzero u16, delivery:Delivery, output:Format, requireHardware:bool (AdapterPolicy), policy:Policy."
                { command: U, view: U, revision: U, render_divisor: std::num::NonZeroU16, pictures: Vec<LayerPicture>, sequences: Vec<LayerSequence>, project: serde_json::Map<String, serde_json::Value>, paths: std::collections::BTreeMap<String, String>, delivery: Delivery, output: Format, require_hardware: bool, policy: Policy };
            4 Main Grant "Once per live Planned. scope:S, command:U and request:U echo Planned. Grant supplies plan:U, decoderThreads,softwareThreads,maxActiveDecoders:u32, allowSpare:bool, retainedCredits:U[] (retained), outputs:Outputs (binding). D3D11 outputs require the non-null adapterLuid from Planned. fixedReservation:U is the host charge ID."
                { scope: Scope, command: U, request: U, plan: U, decoder_threads: u32, software_threads: u32, max_active_decoders: u32, allow_spare: bool, retained_credits: Vec<U>, fixed_reservation: U, outputs: Outputs };
            5 Main DenyPlan "Instead of Grant. scope:S, command,plan,request:U echo Planned. reason:Denial for Reply::deny, detail:string from main."
                { scope: Scope, command: U, request: U, plan: U, reason: Denial, detail: String };
            6 Main CapacityAnswer "Once per Capacity. scope:S, request:U echo the question. decision:Decision supplies CapacityDecision::credits in slot order or Denial with host detail."
                { scope: Scope, request: U, decision: Decision };
            7 Main Observe "Known live or opening scope:S. epoch,sequence:U, audibleUs:I, playing:bool feed playback::Observation. pageObservedUs,mainSendUs:U? are sender readings only."
                { scope: Scope, epoch: U, sequence: U, audible_us: I, playing: bool, page_observed_us: Option<U>, main_send_us: Option<U> };
            8 Main Release "After publication. scope:S, epoch,outputSet,ticket:U, output:u16 identify PublicationSummary and the host's Release capability."
                { scope: Scope, epoch: U, output_set: U, output: u16, ticket: U };
            9 Main Park "For a live attempt or crossing retirement. Retries share one receipt. command:U host receipt key, target:ParkTarget selects SessionControl by scope or pending Stage command."
                { command: U, target: ParkTarget };
            10 Main Fault "Any negotiated state. scope:S? selects SessionControl or Control, origin:Origin, kind:FaultKind and message:string describe the host fault."
                { scope: Option<Scope>, origin: Origin, kind: FaultKind, message: String };
            11 Main Shutdown "Any negotiated state. command:U and reason:string from main accompany Control::shutdown."
                { command: U, reason: String };

            12 Main PictureAnswer "Once per request. Null reason carries packed straight sRGB RGBA8 at width,height. A refusal carries no payload."
                { request: U, width: u32, height: u32, reason: Option<String> };
            118 Worker PictureRequest "After grant. Address by the globally increasing governor request ID. Key fixes the extent and pixels."
                { scope: Scope, request: U, key: U, width: u32, height: u32 };
            119 Worker PictureReceived "Receipt for an answer, including a crossing answer. Releases the single upload slot for a payload."
                { request: U };
            120 Worker PictureOwner "The initial waiter left a shared request. The remaining scope owns withdrawal and retirement."
                { request: U, scope: Scope };
            101 Worker HelloAck "Only after Hello. major,minor:u16, mode:Mode, delivery:Delivery, features:string[], limits:Limits are negotiation results."
                { major: u16, minor: u16, mode: Mode, delivery: Delivery, features: Vec<String>, limits: Limits };
            103 Worker Planned "One quote per Stage. sequences:SequencePlan? reports stored bindings and their window. scope:S, command:U from Stage, request:U from Reply::id. Plan supplies plan:U (id), width,height:u32 (size), output:Format, slots:Slot[], retained:Retained[], sceneBytes,targetBytes,candidatePeakBytes,outputBytes,readbackBytes,spareBytes,codedPixels:U, preparationPossible:bool. Plan also supplies rate:Rate and durationUs:I (grid), clips:Clip[], adapterLuid:string? (eight lowercase hex digits per half, high:low, null if unavailable). delivery:Delivery and requireHardware:bool echo Stage."
                { sequences: Option<SequencePlan>, scope: Scope, command: U, request: U, plan: U, width: u32, height: u32, rate: Rate, duration_us: I, adapter_luid: Option<String>, output: Format, delivery: Delivery, slots: Vec<Slot>, clips: Vec<Clip>, retained: Vec<Retained>, scene_bytes: U, target_bytes: U, candidate_peak_bytes: U, output_bytes: U, readback_bytes: U, spare_bytes: U, coded_pixels: U, preparation_possible: bool, require_hardware: bool };
            104 Worker Capacity "While serving. scope:S, request:U (CapacityDemand::id), plan:U, spare:bool and slots:Slot[] from CapacityDemand."
                { scope: Scope, request: U, plan: U, spare: bool, slots: Vec<Slot> };
            105 Worker Withdrawn "Before settlement, even after acknowledging the answer. Voids any provisional grant. scope:S, request:U from Governor::withdrawn, kind:Question from the reply owner."
                { scope: Scope, request: U, kind: Question };
            106 Worker Retired "After destruction. scope:S, credits:U[] from Governor::retired, fixedReservations:U[] from binding retirement. One retirement per credit by its final holder."
                { scope: Scope, credits: Vec<U>, fixed_reservations: Vec<U> };
            107 Worker Ready "After grant, bind and previous retirement. scope:S and outputSet:U from ReadyInfo. command,plan:U, outputCount:u16, decoderThreads:u32 and delivery:Delivery from stage and grant."
                { scope: Scope, command: U, plan: U, output_set: U, output_count: u16, decoder_threads: u32, delivery: Delivery };
            108 Worker Picture "Serving viewer only. inputs:PictureInputs? reports supplied textures. scope:S, publication:Publication and selections:Selection[] from PublicationInfo. timing:Timing from sink clock, observation:Sample? from ingress, delivery:Delivery from binding. Bytes carries exactly one admitted straight RGBA8 buffer. Shared carries no bytes."
                { scope: Scope, publication: Publication, selections: Vec<Selection>, timing: Timing, observation: Option<Sample>, inputs: Option<PictureInputs>, delivery: Delivery };
            109 Worker Inspection "Serving inspection only. scope:S, publication:Publication and selections:Selection[] from PublicationInfo, timing:Timing from sink clock, observation:Sample? from ingress."
                { scope: Scope, publication: Publication, selections: Vec<Selection>, timing: Timing, observation: Option<Sample> };
            110 Worker Progress "While serving. scope:S and counters:Counters from SessionReport. reportSequence,atUs:U from reporter and engine clock, lastObservation:Sample? from ingress, lastPublication:Publication? from sink."
                { scope: Scope, report_sequence: U, at_us: U, counters: Counters, last_observation: Option<Sample>, last_publication: Option<Publication> };
            111 Worker Refused "Candidate rejected. scope:S, command:U from Stage, reason:Reason from StageRefusal or project refusal, previousSceneUsable:bool from host."
                { scope: Scope, command: U, reason: Reason, previous_scene_usable: bool };
            112 Worker Invalid "Malformed candidate or binding. scope:S, command:U from Stage, error:Invalidity from project or StageError, previousSceneUsable:bool from host."
                { scope: Scope, command: U, error: Invalidity, previous_scene_usable: bool };
            113 Worker Ended "Once per engine attempt. The worker transport appends all due Parked receipts regardless of end reason. scope:S, command:U identify Stage even before Planned. origin:Origin from host. FinalReport supplies reason:Reason, secondary:Reason[], terminalUs,endedUs:U, finalCounters:Counters (counters), lastObservation:Sample?, lastRequest,lastCompletion:Request?, lastPublication:Publication?, outstanding:Leases."
                { scope: Scope, command: U, origin: Origin, reason: Reason, secondary: Vec<Reason>, terminal_us: U, ended_us: U, final_counters: Counters, last_observation: Option<Sample>, last_request: Option<Request>, last_completion: Option<Request>, last_publication: Option<Publication>, outstanding: Leases };
            114 Worker Parked "Produced by the worker transport once per distinct Park command at retirement or on a crossing Park. command:U echoes Park, scope:S comes from Ended or session-zero rejection, retiredOutputSet:U? from the retired binding."
                { command: U, scope: Scope, retired_output_set: Option<U> };
            115 Either ProtocolError "One terminal diagnosis by the detecting endpoint after negotiation. offendingSerial:U?, kind:Violation, message:string and scope:S? from protocol diagnostics."
                { offending_serial: Option<U>, kind: Violation, message: String, scope: Option<Scope> };
            117 Worker SourceFailed "Serving scope:S suspended for replacement or park. source:SourceFailure identifies the failed input."
                { scope: Scope, source: SourceFailure };
            116 Worker Bye "After shutdown, retirement and automatic Parked receipts. command:U, reason:string echo Shutdown. lastSession:U?, fatal:Reason?, reportingFailed:bool from LoopExit."
                { command: U, reason: String, last_session: Option<U>, fatal: Option<Reason>, reporting_failed: bool };
        }
    };
}

macro_rules! endpoint {
    (Either) => {
        None
    };
    ($from:ident) => {
        Some(Endpoint::$from)
    };
}

macro_rules! kinds {
    ($($number:literal $from:ident $kind:ident $doc:literal $fields:tt;)*) => {
        /// Protocol 11.0 message table. Numbers 2 and 102 are unassigned.
        /// Either permits Main (application) or Worker. PictureAnswer and Picture can carry bytes.
        /// Header members are required, including nullable (?) members. U and I
        /// denote unsigned and signed 64-bit decimal strings. S means Scope.
        /// Every header includes worker:U from launch. After the handshake it also
        /// includes serial:U, independently from one in each direction, and
        /// seen:U, the greatest peer serial applied at queue acceptance
        /// (zero initially). An acknowledgement never decreases.
        /// The JSON is a flat object of common and message-specific fields.
        /// Scope, publication, timing and other named records are nested.
        /// See [Record] for framing, [Message] for union tags, and
        /// [Conversation] for ordering, crossings and terminal outcomes.
        ///
        /// A possible Observe header follows. The prefix carries kind 7.
        ///
        /// ```json
        /// {"worker":"1","serial":"3","seen":"2","scope":{"view":"1","revision":"4","session":"7"},
        ///  "epoch":"1","sequence":"9","audibleUs":"250000","playing":true,
        ///  "pageObservedUs":null,"mainSendUs":"803040"}
        /// ```
        ///
        /// |Kind|From|Message|When allowed, fields and origin|
        /// |---|---|---|---|
        $(#[doc = concat!("|", stringify!($number), "|", stringify!($from), "|", stringify!($kind), "|", $doc, "|")])*
        #[derive(Debug, Clone, Copy, Eq, PartialEq)]
        #[repr(u16)]
        pub enum Kind {
            $(#[doc = $doc] $kind = $number,)*
        }
        impl TryFrom<u16> for Kind {
            type Error = Violation;
            fn try_from(n:u16) -> Result<Self,Violation> {
                match n { $($number => Ok(Self::$kind),)* _ => Err(Violation::Kind) }
            }
        }
        impl Kind {
            /// Required sender. None permits either endpoint for ProtocolError.
            pub fn sender(self) -> Option<Endpoint> {
                match self { $(Self::$kind => endpoint!($from),)* }
            }
            /// Little-endian prefix code.
            pub fn code(self) -> u16 {
                match self { $(Self::$kind => $number,)* }
            }
        }
    }
}

table!(kinds);

/// Endpoint that originates a record.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Endpoint {
    /// Desktop controller.
    Main,
    /// Playback process.
    Worker,
}

impl Endpoint {
    pub(crate) fn peer(self) -> Self {
        match self {
            Self::Main => Self::Worker,
            Self::Worker => Self::Main,
        }
    }
}

mod conversation;
pub(crate) use conversation::BindingQuote;
pub use conversation::{Conversation, Outcome, Stale};
#[cfg(test)]
pub(crate) mod conversation_tests;
mod framing;
mod json;
mod schema;
pub use schema::*;
pub(crate) mod record;
pub use record::{Record, WriteError};
#[cfg(test)]
pub(crate) mod tests;
use framing::Prefix;
pub use framing::{Limits, ReadError, Version};
pub use json::{I, U};
use serde::{Deserialize, Serialize};

#[cfg(test)]
mod framing_tests;

/// Fatal protocol diagnosis, independent of pipe or engine failures.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Violation {
    /// Missing WCVP signature.
    Magic,
    /// Incompatible or inconsistent version.
    Version,
    /// No schema for this kind.
    Kind,
    /// Unknown prefix flags.
    Flags,
    /// A length exceeds the applicable ceiling or address space.
    Limit,
    /// No matching admitted picture or incorrect payload length.
    Payload,
    /// Header is not exactly one object of the required schema.
    Json,
    /// Out-of-order record or exhausted serial space.
    Serial,
    /// Missing, regressing or impossible peer acknowledgement.
    Seen,
    /// Required extension missing.
    Feature,
    /// Different sink modes.
    Mode,
    /// Incompatible routes.
    Delivery,
    /// Unexpected or incorrect handshake.
    Handshake,
    /// Wrong process identity.
    Worker,
    /// Kind arrived from the wrong endpoint.
    Direction,
    /// Invalid graph command or result order.
    Graph,
    /// Unknown, duplicate or mismatched admission address.
    Answer,
    /// Invalid reservation batch.
    Credits,
    /// Grant, binding or publication mismatch.
    Binding,
    /// Cooperative shutdown is complete.
    Closed,
}

#[derive(Debug, Clone, Default)]
struct Serial(u64);

impl Serial {
    fn accept(&mut self, serial: U) -> Result<(), Violation> {
        if self.0.checked_add(1) != Some(serial.0) {
            return Err(Violation::Serial);
        }
        self.0 = serial.0;
        Ok(())
    }
}

/// Choose the first main preference supported by the worker. Main's
/// features are mandatory, the worker lists all supported names. For
/// unextended 11.0 both lists are empty. Version and limits use minima.
pub fn negotiate(main: &Hello, worker: &Hello) -> Result<HelloAck, Violation> {
    if main.major != worker.major || main.major != Version::CURRENT.major {
        return Err(Violation::Version);
    }
    if main.mode != worker.mode {
        return Err(Violation::Mode);
    }
    if main.features.iter().any(|f| !worker.features.contains(f)) {
        return Err(Violation::Feature);
    }
    let delivery = main
        .deliveries
        .iter()
        .find(|t| worker.deliveries.contains(t))
        .copied()
        .ok_or(Violation::Delivery)?;
    Ok(HelloAck {
        major: main.major,
        minor: main.minor.min(worker.minor),
        mode: main.mode.clone(),
        delivery,
        features: main.features.clone(),
        limits: Limits {
            max_header_bytes: main
                .limits
                .max_header_bytes
                .min(worker.limits.max_header_bytes),
            max_payload_bytes: main
                .limits
                .max_payload_bytes
                .min(worker.limits.max_payload_bytes),
        },
    })
}
