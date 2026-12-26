//! JSON objects and closed vocabularies shared by both endpoints.
use super::*;

macro_rules! object {
    ($name:ident, $doc:literal, {$($field:ident:$ty:ty),* $(,)?} $(,$derive:ident)*) => {
        #[doc=$doc]
        #[derive(Clone,Debug,Eq,PartialEq,Serialize,Deserialize $(,$derive)*)]
        #[serde(rename_all="camelCase",deny_unknown_fields)]
        pub struct $name {
            $(#[doc=concat!("See [",stringify!($name),"] for the source of this member.")]
            pub $field:$ty,)*
        }
    };
}

macro_rules! messages {
    ($($number:literal $from:ident $kind:ident $doc:literal $fields:tt;)*) => {
        $(object!($kind,$doc,$fields);
          impl From<$kind> for Message {
              fn from(value:$kind)->Self {Self::$kind(Box::new(value))}
          })*

        /// One typed header body. Use From to wrap a message. The prefix
        /// carries the discriminator. Object names and enum names use lower
        /// camel case except delivery (bytes, shared-d3d11 or shared-iosurface). Unit variants
        /// are strings, for example `"parked"`. Data variants are single-key
        /// objects, for example `{"admissionDenied":"sessions"}`, containing the
        /// argument. Outputs uses `kind` (bytes, shared-d3d11, shared-iosurface, inspection) and
        /// DecodePath uses `lane` (sw, nvdec, vaapi, videotoolbox, d3d11va).
        /// The project document retains its own spelling and numeric rules.
        #[derive(Clone, Debug, Eq, PartialEq)]
        pub enum Message {
            $(#[doc=$doc] $kind(Box<$kind>),)*
        }
        impl Message {
            /// Prefix discriminator.
            pub fn kind(&self)->Kind {
                match self {$(Self::$kind(_)=>Kind::$kind,)*}
            }

            pub(super) fn encode(&self)->Result<serde_json::Value,Violation>{
                match self {$(Self::$kind(body)=>serde_json::to_value(body),)*}.map_err(|_|Violation::Json)
            }

            pub(super) fn decode(kind:Kind, value:serde_json::Value)->Result<Self,Violation>{
                match kind {$(Kind::$kind=>json::decode::<$kind>(value).map(Into::into),)*}
            }
        }
    }
}
table!(messages);

object!(SequencePlan,"Stored placements in the scene, and the plan's peak supplied-picture charge.",{
    layers:Vec<SequenceLayer>,picture_bytes:U,picture_lead:u32,picture_behind:u32
});
object!(SequenceLayer,"One stored placement, without the directory path.",{
    layer_id:String,key:U,frames:u32,width:u32,height:u32
});
object!(PictureInputs,"Draw requirements, prior hits, peak textures and bounded arrivals since the previous publication.",{
    drawn:u32,hits:u32,peak:u32,overflow:bool,arrivals:[Option<Arrival>;weftcut_engine::ARRIVAL_LIMIT]
});
object!(Arrival,"One stored frame upload. A packed cache hit has no reader interval.",{
    key:U,frame:u32,first_use:U,margin:I,total_us:U,upload_us:U,file:Option<FileTime>
});
object!(FileTime,"Demand to reader start, then file open through decoded rows.",{wait_us:U,read_us:U});

macro_rules! vocabulary {
    ($name:ident, $doc:literal, $($variant:ident $(($ty:ty))?),+ $(,)?) => {
        #[doc=$doc]
        #[derive(Clone,Debug,PartialEq,Eq,Serialize,Deserialize)]
        #[serde(rename_all="camelCase",deny_unknown_fields)]
        pub enum $name {
            $(#[doc=concat!(stringify!($name)," case `",stringify!($variant),"`.")]
            $variant $(($ty))?,)+
        }
    };
}

vocabulary!(
    Mode,
    "One sink for the lifetime of the process.",
    Viewer,
    Inspection
);
vocabulary!(
    Format,
    "Stage::output and Plan::output. Viewer requires rgba8.",
    Rgba8,
    Working
);
vocabulary!(Rgba, "Viewer pixel layout in both grants.", Rgba8);
vocabulary!(
    Straight,
    "Byte output alpha after conversion for the page.",
    Straight
);
vocabulary!(
    Premultiplied,
    "Shared texture alpha from the compositor.",
    Premultiplied
);
vocabulary!(
    SourceKind,
    "Input storage of one decoder slot.",
    Planes,
    D3d11
);
vocabulary!(
    Question,
    "Governor callback owning the withdrawn Reply.",
    Plan,
    Capacity,
    Picture
);
vocabulary!(
    Denial,
    "Engine Denial passed to Reply::deny.",
    Sessions,
    Area,
    Bytes,
    Resource,
    Threads,
    Refused
);
vocabulary!(
    Decision,
    "Granted wraps CapacityDecision::credits. Denied wraps a host diagnosis.",
    Granted(Vec<U>),
    Denied(Denied)
);
vocabulary!(
    ParkTarget,
    "StageCommand selects the pending intent. Scope selects the engine attempt.",
    Scope(Scope),
    StageCommand(U)
);
vocabulary!(
    SourcePhase,
    "SourceFailure::phase.",
    Open,
    Seek,
    Receive,
    Transfer,
    Convert,
    Ahead,
    Prepare
);
vocabulary!(
    SourceFailureKind,
    "SourceFailure::kind.",
    Io,
    Decode,
    Negotiation,
    Surface,
    Descriptor
);
vocabulary!(
    StageError,
    "Engine StageError.",
    Overflow,
    Extent,
    Allocation,
    Grant
);
vocabulary!(Invalidity,"Project and host validation carry the adapter or validator's detail. Engine carries StageError.",Project(String),Host(String),Engine(StageError));
vocabulary!(
    StillError,
    "StillFailure::reason. Io preserves the open-ended Rust ErrorKind variant name.",
    Io(String),
    Decode,
    Format,
    Extent,
    Colour,
    Precision
);
vocabulary!(
    Refusal,
    "Engine Refusal. Project adapter refusals use Other with the complete adapter message.",
    Transport,
    Descriptor,
    Still(StillFailure),
    MissingPictures(Vec<String>),
    Picture(PictureFailure),
    Absent(AbsentFrames),
    PictureExtent(U),
    Adapter,
    Other(String)
);
vocabulary!(
    SinkError,
    "Engine SinkError, including device evidence.",
    Cancelled,
    Failed(String),
    DeviceLost(String)
);
vocabulary!(
    InternalFailure,
    "Engine InternalFailure.",
    Panic,
    State,
    Wait
);
vocabulary!(Reason,"One-to-one EndReason variants. String payloads carry the corresponding failure newtype's inner text. DecoderOwnerLost carries OwnerId.",
    Parked,Replaced,Shutdown,HostGone,Refused(Refusal),InvalidStage(StageError),Source(SourceFailure),
    AdmissionDenied(Denial),DeviceLost(String),Render(String),Output(SinkError),Host(String),Protocol(String),
    DecoderOwnerLost(U),IdentityExhausted,Internal(InternalFailure));
vocabulary!(
    Origin,
    "Authority that observed a cause. Preserve the original origin across cleanup.",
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
    Benchmark
);
vocabulary!(
    FaultKind,
    "Desktop failures supplied to the worker. Keep origin and detail alongside HostFault.",
    Transport,
    Protocol,
    DeviceLost,
    Import,
    Delivery,
    Presentation,
    Host
);

/// Picture delivery. Shared support requires a platform-specific launch.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Delivery {
    /// Packed straight RGBA8.
    #[serde(rename = "bytes")]
    Bytes,
    /// Keyed Direct3D textures.
    #[serde(rename = "shared-d3d11")]
    SharedD3d11,
    /// Metal textures backed by consumer-owned IOSurfaces.
    #[serde(rename = "shared-iosurface")]
    SharedIosurface,
}

/// DecodePath with a lane tag. Device is present only for vaapi.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "lane", rename_all = "lowercase", deny_unknown_fields)]
pub enum DecodePath {
    /// Software.
    Sw,
    /// Direct3D 11.
    D3d11va,
    /// NVIDIA.
    Nvdec,
    /// VA-API.
    Vaapi {
        /// Selected device.
        device: String,
    },
    /// VideoToolbox.
    Videotoolbox,
}

/// Inline kind tag. outputSet is proposed by main. Ready supplies the
/// engine's actual generation. Match by command and plan, never by coincidence
/// of the two numbers. Reservation lists are in output index order.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Outputs {
    /// Tightly packed, four bytes per pixel.
    Bytes {
        /// Main generation.
        output_set: U,
        /// Canvas width.
        width: u32,
        /// Canvas height.
        height: u32,
        /// Fixed pixel layout.
        format: Rgba,
        /// Page representation.
        alpha: Straight,
        /// OutputBinding count.
        count: u16,
        /// Plan::output_bytes per reservation.
        bytes_per_output: U,
        /// Host storage IDs.
        reservation_ids: Vec<U>,
    },
    /// One premultiplied texture per distinct owner handle.
    #[serde(rename = "shared-d3d11")]
    SharedD3d11 {
        /// Main generation.
        output_set: U,
        /// Canvas width.
        width: u32,
        /// Canvas height.
        height: u32,
        /// Fixed pixel layout.
        format: Rgba,
        /// Compositor representation.
        alpha: Premultiplied,
        /// High and low halves as eight lowercase hex digits each separated by a colon.
        adapter_luid: String,
        /// PID of the pinned handle owner, normally the worker's launch parent.
        owner_pid: u32,
        /// Owner NT handle values as unsigned decimal strings.
        handles: Vec<U>,
        /// Host storage IDs.
        reservation_ids: Vec<U>,
    },
    /// One Mach send right per reservation in output order.
    #[serde(rename = "shared-iosurface")]
    SharedIosurface {
        /// Main generation.
        output_set: U,
        /// Canvas width.
        width: u32,
        /// Canvas height.
        height: u32,
        /// Fixed pixel layout.
        format: Rgba,
        /// Compositor representation.
        alpha: Premultiplied,
        /// Launch-local tags on the Mach messages.
        reservation_ids: Vec<U>,
    },
    /// Diagnostic consumption.
    Inspection {
        /// Main generation.
        output_set: U,
        /// Exactly one synchronous destination.
        count: u16,
    },
}

object!(Scope,"Host view and revision plus StageHandle::id. Session zero is reserved for a host rejection before engine submission.",{view:U,revision:U,session:U},Copy,PartialOrd,Ord);
object!(Policy,"Timing::new takes leadFrames and observationExpiryUs. Policy::new takes Timing, cutLookaheadUs, decodeAhead, prepareNext and gpuTimeoutMs.",{
    picture_lead:u32,picture_behind:u32,lead_frames:u32, observation_expiry_us:U,cut_lookahead_us:U,decode_ahead:bool,prepare_next:bool,gpu_timeout_ms:u32
});
object!(Denied,"Reply::deny argument and main's detail.",{reason:Denial,detail:String});
object!(Rate,"Grid::rate numerator and denominator.",{num:u32,den:u32});
object!(Slot,"SlotDemand fields. Pixel and storage maxima are independent.",{slot:u32,source_kind:SourceKind,width:u32,height:u32,coded_pixels:U,input_bytes:U});
object!(Retained,"RetainedCredit fields in proposal priority order.",{slot:u32,owner:U,credit:U});
object!(Clip,"Snapshot::clips index, Clip::id, aligned slot, host media ID by layer, Source fields and Clip::interval endpoints.",{
    clip_index:u32,layer_id:String,slot:u32,media_id:String,path:String,version:Option<String>,decode_path:DecodePath,start_us:I,end_us:I
});
object!(SourceFailure,"Exact engine SourceFailure fields. Path is the selected UTF-8 file. Preserve provider detail verbatim.",{
    path:String,version:Option<String>,decode_path:DecodePath,phase:SourcePhase,kind:SourceFailureKind,message:String
});
object!(StillFailure,"StillFailure path and typed reason.",{path:String,reason:StillError});
object!(Selection,"PublicationInfo::selections in paint order. All fields from Selection, including signed preroll.",{
    clip_index:u32,slot:u32,owner:U,requested_source_us:I,pts_us:I,duration_us:Option<I>
});
object!(Publication,"PublicationSummary within the enclosing scope. Frame supplies index and positionUs. OutputId supplies outputSet and output (index).",{
    epoch:U,index:U,position_us:I,output_set:U,output:u16,ticket:U
},Copy);
object!(Timing,"Engine-clock readings around Sink::copy and on entry to Sink::publish.",{
    copy_started_us:U,copy_completed_us:U,published_us:U
});
object!(Sample,"Accepted playback::Observation with page and main echoes. observedUs is engine-clock arrival. For pictures report the latest accepted sample in the published epoch if known. It need not have triggered dispatch.",{
    epoch:U,sequence:U,page_observed_us:Option<U>,main_send_us:Option<U>,observed_us:U,audible_us:I,playing:bool
});
object!(Request,"RequestInfo::epoch and Frame index and position.",{epoch:U,index:U,position_us:I});
object!(Leases,"LeaseSummary gauges at retirement.",{leased:U,abandoned:U});
object!(Scheduling,"playback::Counters fields. Published counts validated commits. Missing event times are null.",{
    observations_accepted:U, observations_rejected:U, observations_coalesced:U, prediction_expiries:U,
    prediction_resumptions:U, discontinuities:U, dispatched:U, completed:U, cancelled:U,
    obsolete_completions:U, late_at_completion:U, late_waiting_for_output:U, late_during_copy:U,
    skipped_grid_frames:U, recovery_entries:U, recovery_exits:U, published:U,
    first_observation_us:Option<U>,first_dispatch_us:Option<U>,first_completion_us:Option<U>,
    first_publication_us:Option<U>,recovery_start_observed_us:Option<U>,recovery_publication_us:Option<U>,
    overflow:bool,identity_exhausted:bool
},Default);
object!(DecoderCounters,"Engine DecoderCounters fields including still reuse and CPU draw submission time.",{
    stills_decoded:U,stills_reused:U,opens:U,closes:U,active_owners:U,peak_owners:U,
    seek_attempts:U,seek_vetoes:U,frames_decoded:U,ahead_issued:U,ahead_matched:U,ahead_cancelled:U,ahead_failed:U,
    prepare_requested:U,prepare_denied:U,prepare_opened:U,prepare_promoted:U,prepare_cancelled:U,prepare_failed:U,
    decode_wait_total_us:U,mutex_wait_total_us:U,draw_record_submit_total_us:U,readback_wait_total_us:U,overflow:bool
},Default);
object!(Counters,"Engine Counters fields. Published counts successful sink handoffs.",{
    scheduling:Scheduling,decoder:DecoderCounters,capacity_requests:U,capacity_denials:U,
    credits_retained:U,credits_transferred:U,credits_granted:U,credits_retired:U,output_copies:U,
    published:U,released:U,outstanding_leases:U,peak_outstanding_leases:U,abandoned_leases:U,
    output_starved_us:U,publication_wait_total_us:U,overflow:bool
},Default);

object!(FrameRange,"Half-open range of content indices.",{start:u32,end:u32});
object!(AbsentFrames,"Sorted, disjoint missing runs for one key.",{key:U,layer:String,ranges:Vec<FrameRange>});
object!(PictureFailure,"Engine picture refusal with the original provider detail.",{key:U,reason:String});
object!(LayerSequence, "Stored frames by layer ID. Null skips the layer.", {layer_id:String,sequence:Option<Sequence>});
object!(Sequence, "Original frame size, count, grid and resolved layer clock.", {
    key:U,directory:String,width:u32,height:u32,frames:u32,grid:Rate,start_us:Offset,rate:Speed
});
object!(Offset, "Exact content start in microseconds.", {num:I,den:U});
object!(Speed, "Positive rational layer speed.", {num:U,den:U});
object!(LayerPicture, "One layer binding. Null picture skips the layer.", {layer_id:String,picture:Option<Placement>});
object!(Placement, "Natural raster extent and optional anchor reference rectangle.", {key:U,width:u32,height:u32,frame:Option<AnchorFrame>});
object!(AnchorFrame, "Anchor rectangle in fractional raster pixels.", {
    x:serde_json::Number,y:serde_json::Number,width:serde_json::Number,height:serde_json::Number
});
