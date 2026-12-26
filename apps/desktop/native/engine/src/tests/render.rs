//! Real owner, admission and pixel witnesses.
use super::*;
use std::{
    collections::VecDeque,
    sync::{
        atomic::Ordering,
        mpsc::{self, Receiver, Sender},
    },
    thread::ThreadId,
    time::Duration,
};
use weftcut_color::{Alpha, ColorChain, Encoding, Transfer};
use weftcut_video::{compositor::wgpu, description::*};

mod color;
mod pixels;
mod readback;
mod revision;
mod speculation;
pub(crate) use speculation::with_decoded_cut;

const SIZE: (u32, u32) = (4, 4);
const PERIOD: i64 = 100_000;
const LIMIT: Duration = Duration::from_secs(30);
const QUIET: Duration = Duration::from_millis(30);

fn recv<T>(rx: &Receiver<T>) -> T {
    rx.recv_timeout(LIMIT).expect("missing engine event")
}
fn transform() -> Transform {
    let zero = Animated::Constant(0.);
    let one = Animated::Constant(1.);
    Transform {
        position: Position::Axes {
            x: zero.clone(),
            y: zero.clone(),
        },
        anchor: [zero.clone(), zero.clone()],
        scale: [one.clone(), one.clone()],
        rotation_degrees: zero,
        opacity: one,
        flipped: [false; 2],
        fade_us: [0.; 2],
        crop: [0., 0., 1., 1.],
    }
}
fn desc(bits: u8, matrix: Matrix, primaries: Primaries, full_range: bool) -> FrameDesc {
    FrameDesc {
        size: SIZE,
        layout: if bits == 8 {
            PlaneLayout::Nv12
        } else {
            PlaneLayout::I420p10
        },
        color: ColorDesc {
            primaries,
            transfer: Transfer::Bt1886,
            encoding: Encoding::YCbCr(matrix),
            full_range,
            bits: Some(bits),
            alpha: Alpha::Opaque,
        },
    }
}
fn nv12() -> FrameDesc {
    desc(8, Matrix::Bt709, Primaries::Bt709, false)
}
fn description(d: FrameDesc, clips: &[(u8, i64, i64)]) -> SceneDescription {
    let mut media = std::collections::BTreeMap::new();
    let mut tracks = Vec::new();
    for (index, &(code, start, end)) in clips.iter().enumerate() {
        let name = code.to_string();
        let Encoding::YCbCr(matrix) = d.color.encoding else {
            panic!()
        };
        media.insert(
            name.clone(),
            MediaSource::Video(VideoSource {
                size: d.size,
                extent: SIZE,
                path: name.clone().into(),
                version: Some(format!("take-{code}")),
                color: SourceColor {
                    format: YuvFormat {
                        depth: if d.layout == PlaneLayout::Nv12 {
                            BitDepth::Eight
                        } else {
                            BitDepth::Ten
                        },
                        chroma: Chroma::Yuv420,
                    },
                    matrix,
                    primaries: d.color.primaries,
                    transfer: d.color.transfer,
                    full_range: d.color.full_range,
                },
                decode_path: DecodePath::Nvdec,
            }),
        );
        tracks.push(Track {
            layers: vec![Layer {
                effects: vec![],
                id: format!("layer-{index}"),
                interval: start..end,
                input: LayerInput::VideoClip {
                    media: name,
                    time: ContentTime {
                        source_in: Exact::new(17, 1).unwrap(),
                        source_out: Exact::new(end - start + 17, 1).unwrap(),
                        rate: Exact::ONE,
                    },
                    transform: transform(),
                },
            }],
        });
    }
    SceneDescription {
        root: "root".into(),
        compositions: [(
            "root".into(),
            Composition {
                size: SIZE,
                frame_rate: (10, 1),
                duration_us: 10 * PERIOD,
                tracks,
                transitions: vec![],
            },
        )]
        .into(),
        media,
    }
}
fn candidate(scene: SceneDescription, output: OutputFormat) -> Stage {
    Stage {
        snapshot: Snapshot::new(&scene).unwrap(),
        output,
        adapter: AdapterPolicy::AllowSoftware,

        policy: Policy::new(Timing::new(0, 1_000_000).unwrap(), 0, false, false, 10_000).unwrap(),
    }
}
fn missing_still_reason(path: std::path::PathBuf) -> EndReason {
    EndReason::Refused(Refusal::Still(weftcut_video::compositor::StillFailure {
        path,
        reason: weftcut_video::compositor::StillError::Io(std::io::ErrorKind::NotFound),
    }))
}
fn missing_still(scene: &mut SceneDescription, index: usize) -> std::path::PathBuf {
    let path = pixels::Stills::new().0.join("missing.png");
    scene.media.insert(
        "missing".into(),
        MediaSource::Still(StillSource {
            path: path.clone(),
            extent: SIZE,
        }),
    );
    scene.compositions.get_mut("root").unwrap().tracks[index].layers[0].input =
        LayerInput::StillImage {
            media: "missing".into(),
            transform: transform(),
        };
    path
}
fn layers(codes: &[u8]) -> Stage {
    let clips: Vec<_> = codes.iter().map(|&n| (n, 0, 10 * PERIOD)).collect();
    candidate(description(nv12(), &clips), OutputFormat::Rgba8)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Call {
    Open,
    Input,
    Decode(i64),
    Drop,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    Fail,
    Cancel,
    Panic,
    Layout,
    Short,
    Long,
    HighBits,
    NewContent,
    SameContent,
    Stripe,
    Gradient,
    Future,
    Opening(i64),
    Duration,
    Changed,
    Odd,
}
struct Action {
    call: Call,
    gate: Option<Receiver<()>>,
    fault: Option<Fault>,
}
#[derive(Clone)]
struct Synthetic {
    desc: FrameDesc,
    script: Arc<Mutex<VecDeque<Action>>>,
    events: Sender<(Call, ThreadId, Cancel)>,
}
impl Synthetic {
    fn call(&self, call: Call, c: &Cancel) -> Option<Fault> {
        let action = {
            let mut script = lock(&self.script);
            let action = match script.front() {
                Some(a) if a.call == call => script.pop_front(),
                _ => None,
            };
            // A witness can dispatch another call on a different owner.
            // Claim this call's gate and fault before publishing the event.
            self.events
                .send((call, thread::current().id(), c.clone()))
                .ok();
            action
        }?;
        if let Some(rx) = action.gate {
            recv(&rx);
        }
        assert_ne!(action.fault, Some(Fault::Panic), "owner panic");
        action.fault
    }
}
fn failure(phase: SourcePhase) -> SourceError {
    SourceError {
        phase,
        kind: SourceFailureKind::Io,
        message: "broken input".into(),
    }
}
impl FrameSourceFactory for Synthetic {
    fn supports(&self, _: &Source) -> Result<InputRequirements, Refusal> {
        Ok(InputRequirements::Planes(self.desc))
    }
    fn open(
        &self,
        s: &Source,
        _: &OpenContext,
        c: &Cancel,
    ) -> Result<Box<dyn FrameSource>, OpenError> {
        let mut d = self.desc;
        match self.call(Call::Open, c) {
            Some(Fault::Fail) => return Err(OpenError::Failed(failure(SourcePhase::Open))),
            Some(Fault::Cancel) => return Err(OpenError::Cancelled),
            Some(Fault::Layout) => d.color.bits = Some(10),
            Some(Fault::Changed) => d = desc(10, Matrix::Bt709, Primaries::Bt709, false),
            Some(Fault::Odd) => d.size.0 -= 1,
            _ => {}
        }
        Ok(Box::new(Cursor {
            factory: self.clone(),
            input: Input::Planes(d),
            cancel: c.clone(),
            code: s.path.to_str().unwrap().parse().unwrap(),
            serial: 0,
        }))
    }
}
struct Cursor {
    factory: Synthetic,
    cancel: Cancel,
    code: u8,
    serial: u64,
    input: Input,
}
impl Drop for Cursor {
    fn drop(&mut self) {
        self.factory.call(Call::Drop, &self.cancel);
    }
}
fn codes(code: u8, pts: i64, d: FrameDesc) -> [u16; 3] {
    let values = [
        u16::from(code) + u16::try_from(pts / PERIOD).unwrap() * 10,
        109,
        148,
    ];
    if d.layout == PlaneLayout::Nv12 {
        values
    } else {
        values.map(|v| v * 4 + 3)
    }
}
fn planes([y, u, v]: [u16; 3], d: FrameDesc) -> Vec<u8> {
    let pixels = usize::try_from(d.size.0 * d.size.1).unwrap();
    match d.layout {
        PlaneLayout::Nv12 => {
            [vec![y as u8; pixels], [u as u8, v as u8].repeat(pixels / 4)].concat()
        }
        PlaneLayout::I420p10 => [vec![y; pixels], vec![u; pixels / 4], vec![v; pixels / 4]]
            .concat()
            .into_iter()
            .flat_map(u16::to_le_bytes)
            .collect(),
    }
}
impl FrameSource for Cursor {
    fn input(&self) -> &Input {
        self.factory.call(Call::Input, &self.cancel);
        &self.input
    }
    fn frame_at_or_before(
        &mut self,
        t: i64,
        c: &Cancel,
        work: &mut DecodeWork,
    ) -> Result<Decode, SourceError> {
        *work = DecodeWork {
            seek_attempts: 2,
            seek_vetoes: 1,
            frames_decoded: 3,
        };
        self.cancel = c.clone();
        let mut pts = t - 17;
        let mut duration = PERIOD;
        let d = self.factory.desc;
        let mut data = planes(codes(self.code, pts, d), d);
        let mut answer: fn(Decoded) -> Decode = Decode::Frame;
        match self.factory.call(Call::Decode(t), c) {
            Some(Fault::Fail) => return Err(failure(SourcePhase::Receive)),
            Some(Fault::Cancel) => return Ok(Decode::Cancelled),
            Some(Fault::Opening(offset)) => {
                pts = t + offset;
                answer = Decode::Opening;
            }
            Some(Fault::Future) => pts = t + 1,
            Some(Fault::Duration) => duration = 0,
            Some(Fault::Short) => {
                data.pop();
            }
            Some(Fault::Long) => data.push(0),
            Some(Fault::NewContent) => data = planes(codes(self.code + 40, pts, d), d),
            Some(Fault::SameContent) => self.serial = 0,
            Some(Fault::Gradient) => {
                data = planes([0, 512, 512], d);
                for (i, y) in data[..32].as_chunks_mut::<2>().0.iter_mut().enumerate() {
                    *y = (512 + i as u16).to_le_bytes();
                }
            }
            Some(Fault::Stripe) => {
                data = planes([16, 90, 240], d);
                for row in data[..16].as_chunks_mut::<4>().0 {
                    row[1..].fill(235);
                }
            }
            Some(Fault::HighBits) => data[1] = 255,
            _ => {}
        }
        self.serial += 1;
        Ok(answer(Decoded {
            pts_us: pts,
            duration_us: Some(duration),
            content: ContentId::new(self.serial).unwrap(),
            pixels: Pixels::Planes(Arc::new(data)),
        }))
    }
}

struct Captured {
    instance: wgpu::Instance,
    pipeline: weftcut_video::compositor::Pipeline,
    summary: PublicationSummary,
    selections: Vec<Selection>,
    picture_peak: usize,
    arrivals: Vec<PictureArrival>,
    overflow: bool,
    color: ColorDesc,
    format: OutputFormat,
    bytes: Vec<u8>,
    halves: Vec<u16>,
    device: wgpu::Device,
    producer: ThreadId,
}
type Event = Result<Captured, Box<FinalReport>>;
struct Capture {
    binding_size: (u32, u32),
    fail_bind: bool,
    pictures: Sender<Event>,
    pending: Option<Captured>,
    device: Option<wgpu::Device>,
}
impl Sink for Capture {
    type Binding = MemoryBinding;
    fn bind(&mut self, t: &Target<'_>, _: OutputSetId, _: MemoryBinding) -> Result<(), SinkError> {
        if self.fail_bind {
            return Err(SinkError::Failed("bind".into()));
        }
        self.binding_size = t.size();
        self.device = Some(t.device().unwrap().clone());
        Ok(())
    }
    fn copy(&mut self, id: OutputId, p: Picture<'_>, _: &Cancel) -> Result<(), SinkError> {
        assert_eq!(p.size(), self.binding_size);
        assert_eq!(p.format(), p.target.format());
        let (bytes, halves) = match p.format() {
            OutputFormat::Rgba8 => (p.read_rgba().unwrap(), vec![]),
            OutputFormat::Working => {
                assert_eq!(p.read_rgba(), Err(ReadError::Format));
                (vec![], p.read_working().unwrap())
            }
        };
        self.pending = Some(Captured {
            instance: p.target.surface().unwrap().graphics.instance.clone(),
            pipeline: p.target.surface().unwrap().gpu.pipeline(),
            summary: PublicationSummary {
                frame: p.frame(),
                output: id,
                epoch: 0,
                session: SessionId::new(1).unwrap(),
                ticket: Ticket::new(1).unwrap(),
            },
            selections: p.selections().to_vec(),
            picture_peak: 0,
            arrivals: vec![],
            overflow: false,
            color: p.color(),
            format: p.format(),
            bytes,
            halves,
            device: self.device.clone().unwrap(),
            producer: thread::current().id(),
        });
        Ok(())
    }
    fn publish(&mut self, p: PublicationInfo<'_>, lease: Release) -> Result<(), SinkError> {
        let mut capture = self.pending.take().unwrap();
        assert_eq!(capture.summary.output, p.summary.output);
        assert_eq!(capture.summary.frame, p.summary.frame);
        capture.summary = p.summary;
        capture.picture_peak = p.pictures.peak;
        capture.arrivals = p.pictures.arrivals.clone();
        capture.overflow = p.pictures.overflow;
        self.pictures.send(Ok(capture)).unwrap();
        lease.release();
        Ok(())
    }
    fn unbind(&mut self, _: OutputSetId) {
        self.device = None;
    }
}
struct Events(Sender<ReadyInfo>, Sender<Event>);
impl Reports for Events {
    fn ready(&mut self, r: ReadyInfo) {
        self.0.send(r).ok();
    }
    fn ended(&mut self, r: &FinalReport) {
        self.1.send(Err(Box::new(r.clone()))).ok();
    }
}
type Rasters = Arc<Mutex<std::collections::BTreeMap<weftcut_video::PictureId, Arc<Vec<u8>>>>>;

struct TestGovernor(MemoryGovernor, Rasters);
impl Governor for TestGovernor {
    type Binding = MemoryBinding;
    fn plan(&mut self, p: &Plan, r: Reply<Grant<MemoryBinding>>) -> Result<(), HostError> {
        self.0.plan(p, r)
    }
    fn capacity(
        &mut self,
        d: &CapacityDemand,
        r: Reply<CapacityDecision>,
    ) -> Result<(), HostError> {
        self.0.capacity(d, r)
    }
    fn withdrawn(&mut self, id: AdmissionId) {
        self.0.withdrawn(id)
    }
    fn retired(&mut self, ids: &[CreditId]) {
        self.0.retired(ids)
    }
    fn picture(&mut self, d: PictureDemand, reply: PictureReply) {
        reply
            .answer(
                lock(&self.1)
                    .remove(&d.id)
                    .ok_or_else(|| "unexpected request".into()),
            )
            .unwrap();
    }
}

struct Run {
    rasters: Rasters,
    time: ManualTime,
    c: Control,
    bell: Arc<Bell>,
    calls: Receiver<(Call, ThreadId, Cancel)>,
    idle: Receiver<usize>,
    events: Receiver<Event>,
    ready: Receiver<ReadyInfo>,
    done: Receiver<LoopExit>,
    thread: thread::JoinHandle<()>,
}
impl Run {
    fn new() -> Self {
        Self::with(nv12(), vec![])
    }
    fn with(d: FrameDesc, script: Vec<Action>) -> Self {
        let (events, calls) = mpsc::channel();
        let factory = Synthetic {
            desc: d,
            script: Arc::new(Mutex::new(script.into())),
            events,
        };
        Self::spawn(Arc::new(factory), u32::MAX, calls)
    }
    fn spawn(
        factory: Arc<dyn FrameSourceFactory>,
        limit: u32,
        calls: Receiver<(Call, ThreadId, Cancel)>,
    ) -> Self {
        let (clock, time) = Clock::manual();
        let (p, c, _) = build(factory, clock).unwrap();
        let bell = p.ingress.bell.clone();
        let (sleep, idle) = mpsc::channel();
        bell.parked.set(sleep).unwrap();
        let (send, events) = mpsc::channel();
        let (opened, ready) = mpsc::channel();
        let (finish, done) = mpsc::channel();
        let rasters = Rasters::default();
        let inputs = rasters.clone();
        let thread = thread::spawn(move || {
            let mut sink = Capture {
                binding_size: SIZE,
                fail_bind: false,
                pictures: send.clone(),
                pending: None,
                device: None,
            };
            let mut g = TestGovernor(MemoryGovernor::new(u64::MAX, limit).unwrap(), inputs);
            let exit = p.run(&mut g, &mut sink, &mut Events(opened, send));
            finish.send(exit).ok();
        });
        Self {
            rasters,
            c,
            bell,
            time,
            calls,
            idle,
            events,
            ready,
            done,
            thread,
        }
    }
    // Only for scenes that need an observation before they can publish or fail.
    // Submit preflight and configuration failures through Control::stage alone.
    fn start(&self, stage: Stage) -> StageHandle {
        let mut h = self.c.stage(stage).ok().unwrap();
        h.observations.observe(sample(1)).unwrap();
        h
    }
    fn picture(&self) -> Captured {
        loop {
            match recv(&self.events) {
                Ok(p) => return p,
                Err(e) if e.reason == EndReason::Replaced => continue,
                Err(e) => panic!("expected picture, got {:?}", e.reason),
            }
        }
    }
    fn end(&self) -> FinalReport {
        match recv(&self.events) {
            Err(e) => *e,
            Ok(p) => panic!("expected terminal report, published {:?}", p.summary),
        }
    }
    fn seek(&self, h: &mut StageHandle, epoch: u64, pos: i64) -> Captured {
        h.observations
            .observe(Observation {
                audible_us: pos,
                ..sample(epoch)
            })
            .unwrap();
        let got = self.picture();
        assert_eq!(got.summary.epoch, epoch);
        got
    }
    fn until(&self, call: Call) -> Cancel {
        loop {
            let (event, _, token) = recv(&self.calls);
            if event == call {
                return token;
            }
        }
    }
    fn quiet(&self) {
        let current = self.bell.iterations.load(Ordering::Acquire);
        let mut witnessed = recv(&self.idle);
        while witnessed < current {
            witnessed = recv(&self.idle);
        }
        assert_eq!(
            self.idle.recv_timeout(QUIET),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        assert_eq!(self.bell.iterations.load(Ordering::Acquire), witnessed);
    }
    fn stop(self) {
        self.c.shutdown();
        assert!(recv(&self.done).fatal.is_none());
        self.thread.join().unwrap();
    }
}
fn block(call: Call, fault: Option<Fault>) -> (Action, Sender<()>) {
    let (tx, rx) = mpsc::channel();
    (
        Action {
            call,
            gate: Some(rx),
            fault,
        },
        tx,
    )
}
fn expected(code: u8, time: i64, d: FrameDesc) -> [f64; 4] {
    let [y, u, v] = codes(code, time, d).map(f64::from);
    ColorChain::new(d.color, ColorDesc::WORKING)
        .unwrap()
        .evaluate([y, u, v, 1.])
}
fn assert_picture(frame: &Captured, code: u8, time: i64, d: FrameDesc) {
    let reference = expected(code, time, d);
    // A half has ten fraction bits. One ULP below one covers directed rounding
    // to the working texture. Quantization can then cross one eight-bit boundary.
    match frame.format {
        OutputFormat::Rgba8 => {
            assert_eq!(frame.color, ColorDesc::RGBA8_PREMULTIPLIED);
            let rgba = ColorChain::new(ColorDesc::WORKING, frame.color)
                .unwrap()
                .evaluate(reference);
            assert_eq!(frame.bytes.len(), 64);
            for pixel in frame.bytes.as_chunks::<4>().0 {
                for (&got, want) in pixel.iter().zip(rgba) {
                    assert!(
                        (f64::from(got) - want * 255.).abs() <= 1.,
                        "{pixel:?} vs {rgba:?}"
                    );
                }
            }
        }
        OutputFormat::Working => {
            assert_eq!(frame.color, ColorDesc::WORKING);
            assert_eq!(frame.halves.len(), 64);
            for (&bits, want) in frame.halves.iter().zip(reference.into_iter().cycle()) {
                let exponent = i32::from(bits >> 10);
                let got = (f64::from(bits & 1023) + if exponent > 0 { 1024. } else { 0. })
                    * 2f64.powi(exponent.max(1) - 25);
                assert!(
                    (got - want).abs() <= 2f64.powi(-11) + 0.01 / 255.,
                    "{got} vs {want}"
                );
            }
        }
    }
}

#[test]
fn adjacent_ten_bit_codes_stay_ordered_in_the_working_picture() {
    let d = desc(10, Matrix::Bt709, Primaries::Bt709, true);
    let run = Run::with(
        d,
        vec![Action {
            call: Call::Decode(17),
            gate: None,
            fault: Some(Fault::Gradient),
        }],
    );
    let _h = run.start(candidate(
        description(d, &[(96, 0, PERIOD)]),
        OutputFormat::Working,
    ));
    let picture = run.picture();
    // Positive half floats sort in bit order.
    let rgb = picture.halves.as_chunks::<4>().0;
    assert_eq!(rgb.len(), (SIZE.0 * SIZE.1) as usize);
    assert!(rgb.windows(2).all(|p| (0..3).all(|i| p[0][i] < p[1][i])));
    run.stop();
}

#[test]
fn staged_planes_match_cpu_color_and_output_contract() {
    for d in color::descriptors() {
        let run = Run::with(d, vec![]);
        let mut device = None;
        for output in [OutputFormat::Working, OutputFormat::Rgba8] {
            let _h = run.start(candidate(description(d, &[(96, 0, PERIOD)]), output));
            let picture = run.picture();
            assert_eq!(picture.format, output);
            assert_eq!(
                &picture.device,
                device.get_or_insert(picture.device.clone())
            );
            assert_picture(&picture, 96, 0, d);
        }
        run.stop();
    }
}
#[test]
fn visual_revisions_grow_shrink_regrow_on_one_device() {
    let run = Run::new();
    let mut device = None;
    let mut owners = std::collections::HashMap::new();
    for codes in [&[45][..], &[45, 90, 130], &[60], &[60, 150]] {
        let h = run.start(layers(codes));
        let p = run.picture();
        assert_eq!(p.summary.session, h.id);
        assert_eq!(&p.device, device.get_or_insert(p.device.clone()));
        assert_eq!(p.selections.len(), codes.len());
        for (&code, s) in codes.iter().zip(&p.selections) {
            assert_eq!(*owners.entry(code).or_insert(s.owner), s.owner);
            assert!(owners
                .iter()
                .all(|(&other, &id)| other == code || id != s.owner));
        }
        assert_picture(&p, *codes.last().unwrap(), 0, nv12());
    }
    run.stop();
}
#[test]
fn failed_destructive_configuration_closes_old_scene_and_allows_fresh_stage() {
    let run = Run::new();
    let mut old = run.start(layers(&[50]));
    run.picture();
    let mut bad = description(nv12(), &[(80, 0, PERIOD)]);
    let path = missing_still(&mut bad, 0);
    let _bad = run
        .c
        .stage(candidate(bad, OutputFormat::Rgba8))
        .ok()
        .unwrap();
    assert_eq!(run.end().reason, EndReason::Replaced);
    assert_eq!(run.end().reason, missing_still_reason(path));
    assert_eq!(old.observations.observe(sample(2)), Err(Rejected::Closed));
    let fresh = run.start(layers(&[100]));
    assert_eq!(run.picture().summary.session, fresh.id);
    run.stop();
}
#[test]
fn warm_software_never_satisfies_hardware_and_refusal_keeps_scene() {
    let run = Run::new();
    let mut h = run.start(layers(&[80]));
    let first = run.picture();
    assert_eq!(recv(&run.ready).session, first.summary.session);
    let mut next = layers(&[90]);
    next.adapter = AdapterPolicy::RequireHardware;
    let software = matches!(
        first.device.adapter_info().device_type,
        wgpu::DeviceType::Cpu | wgpu::DeviceType::Other
    );
    if software {
        let second = run.c.stage(next).ok().unwrap();
        let end = run.end();
        assert_eq!(end.session, second.id);
        assert_eq!(end.reason, EndReason::Refused(Refusal::Adapter));
        assert_eq!(run.seek(&mut h, 2, PERIOD).device, first.device);
    } else {
        let _second = run.start(next);
        assert_eq!(run.picture().device, first.device);
    }
    run.stop();
}

#[test]
fn producer_parks_during_open_decode_and_idle_and_wakes_on_results() {
    let (open, opened) = block(Call::Open, None);
    let (frame, decoded) = block(Call::Decode(17), None);
    let run = Run::with(nv12(), vec![open, frame]);
    let mut h = run.start(layers(&[80]));
    run.until(Call::Open);
    run.quiet();
    opened.send(()).unwrap();
    run.until(Call::Decode(17));
    run.quiet();
    run.time.advance_to(1234).unwrap();
    decoded.send(()).unwrap();
    run.picture();
    run.quiet();
    assert_picture(&run.seek(&mut h, 2, PERIOD), 80, PERIOD, nv12());
    h.control.park().unwrap();
    assert_eq!(run.end().counters.decoder.decode_wait_total_us, 1234);
    run.stop();
}

#[test]
fn owner_opens_uses_and_destroys_sources_and_reports_each_calls_work() {
    let run = Run::new();
    let mut h = run.start(layers(&[80]));
    let first = run.picture();
    assert_eq!(recv(&run.ready).session, first.summary.session);
    let second = run.seek(&mut h, 2, PERIOD);
    let s = second.selections[0];
    assert_eq!(
        (
            s.clip_index,
            s.slot,
            s.requested_source_us,
            s.pts_us,
            s.duration_us
        ),
        (0, 0, PERIOD + 17, PERIOD, Some(PERIOD))
    );
    assert_eq!(s.owner, first.selections[0].owner);
    h.control.park().unwrap();
    let report = run.end();
    let d = report.counters.decoder;
    assert_eq!(
        (d.active_owners, d.peak_owners, d.opens, d.closes),
        (0, 1, 1, 1)
    );
    assert_eq!(
        (d.frames_decoded, d.seek_attempts, d.seek_vetoes),
        (6, 4, 2)
    );
    let calls: Vec<_> = run.calls.try_iter().collect();
    let owner = calls[0].1;
    assert_ne!(owner, first.producer);
    assert!(calls.iter().all(|(_, thread, _)| *thread == owner));
    assert_eq!(
        calls
            .iter()
            .filter_map(|(c, _, _)| (*c != Call::Input).then_some(*c))
            .collect::<Vec<_>>(),
        [
            Call::Open,
            Call::Decode(17),
            Call::Decode(PERIOD + 17),
            Call::Drop
        ]
    );
    assert!(calls.last().unwrap().2.is_cancelled());
    run.stop();
}
#[test]
fn one_owner_serves_a_batch_and_rebinds_only_after_destruction() {
    let (events, calls) = mpsc::channel();
    let factory = Synthetic {
        desc: nv12(),
        script: Default::default(),
        events,
    };
    let (p, c, _) = build(Arc::new(factory), Clock::manual().0).unwrap();
    let stage = candidate(
        description(
            nv12(),
            &[
                (40, 0, PERIOD * 3),
                (90, 0, PERIOD),
                (140, PERIOD, PERIOD * 3),
            ],
        ),
        OutputFormat::Rgba8,
    );
    let mut h = c.stage(stage).ok().unwrap();
    h.observations.observe(sample(1)).unwrap();
    let (tx, rx) = mpsc::channel();
    let (finished, done) = mpsc::channel();
    let (ask, requests) = mpsc::channel();
    let worker = thread::spawn(move || {
        struct S(Sender<(Vec<Selection>, Vec<u8>)>);
        impl Sink for S {
            type Binding = Binding;
            fn bind(
                &mut self,
                _: &Target<'_>,
                _: OutputSetId,
                _: Binding,
            ) -> Result<(), SinkError> {
                Ok(())
            }
            fn copy(&mut self, _: OutputId, p: Picture<'_>, _: &Cancel) -> Result<(), SinkError> {
                self.0
                    .send((p.selections().to_vec(), p.read_rgba().unwrap()))
                    .unwrap();
                Ok(())
            }
            fn publish(&mut self, _: PublicationInfo<'_>, r: Release) -> Result<(), SinkError> {
                r.release();
                Ok(())
            }
            fn unbind(&mut self, _: OutputSetId) {}
        }
        let mut g = Gov {
            count: 1,
            forward: Some(ask),
            ..Default::default()
        };
        let exit = p.run(&mut g, &mut S(tx), &mut ());
        finished.send((exit, g.retired)).ok();
    });
    let reply = recv(&requests);
    assert!(calls.try_recv().is_err());
    reply.answer(credits(&[1, 2])).unwrap();
    let (first, a) = recv(&rx);
    assert_ne!(first[0].owner, first[1].owner);
    h.observations
        .observe(Observation {
            audible_us: PERIOD,
            ..sample(2)
        })
        .unwrap();
    let (second, b) = recv(&rx);
    assert_eq!(first[0].owner, second[0].owner);
    assert_ne!(first[1].owner, second[1].owner);
    assert_eq!(second[1].clip_index, 2);
    assert_ne!(a, b);
    c.shutdown();
    let (exit, returned) = recv(&done);
    worker.join().unwrap();
    assert_eq!(returned, credits(&[1, 2]).credits);
    assert_eq!(exit.last.unwrap().counters.capacity_requests, 1);
    let log: Vec<_> = calls.try_iter().collect();
    assert!(log.iter().all(|e| e.1 == log[0].1));
    let order: Vec<_> = log
        .iter()
        .map(|e| e.0)
        .filter(|c| matches!(c, Call::Open | Call::Drop))
        .collect();
    assert_eq!(
        order,
        [
            Call::Open,
            Call::Open,
            Call::Drop,
            Call::Open,
            Call::Drop,
            Call::Drop
        ]
    );
}
#[test]
fn a_superseded_open_or_decode_drains_before_reuse() {
    for call in [Call::Open, Call::Decode(17)] {
        for outcome in [None, Some(Fault::Cancel)] {
            let (action, go) = block(call, outcome);
            let run = Run::with(nv12(), vec![action]);
            let mut h = run.start(layers(&[80]));
            let token = run.until(call);
            run.quiet();
            h.observations
                .observe(Observation {
                    audible_us: PERIOD,
                    ..sample(2)
                })
                .unwrap();
            assert!(token.is_cancelled());
            run.quiet();
            assert!(run.calls.try_recv().is_err());
            go.send(()).unwrap();
            let picture = run.picture();
            assert_eq!(picture.summary.epoch, 2);
            assert_picture(&picture, 80, PERIOD, nv12());
            h.control.park().unwrap();
            let report = run.end();
            assert_eq!(
                report.counters.credits_granted,
                report.counters.credits_retired
            );
            assert_eq!(
                report.counters.decoder.opens,
                report.counters.decoder.closes
            );
            run.stop();
        }
    }
}
#[test]
fn failures_racing_park_or_seek_keep_the_original_source_and_work() {
    for (call, phase) in [
        (Call::Open, SourcePhase::Open),
        (Call::Decode(17), SourcePhase::Receive),
    ] {
        for park in [false, true] {
            let (action, go) = block(call, Some(Fault::Fail));
            let run = Run::with(nv12(), vec![action]);
            let scene = layers(&[80]);
            let failure = EndReason::Source(SourceFailure::from_source(
                &scene.snapshot.clips()[0].source,
                failure(phase),
            ));
            let mut h = run.start(scene);
            let token = run.until(call);
            run.quiet();
            if park {
                h.control.park().unwrap();
            } else {
                h.observations.observe(sample(2)).unwrap();
            }
            assert!(token.is_cancelled());
            go.send(()).unwrap();
            let report = run.end();
            if park {
                assert_eq!(report.reason, EndReason::Parked);
                assert_eq!(report.secondary, [failure]);
            } else {
                assert_eq!(report.reason, failure);
            }
            if phase == SourcePhase::Receive {
                assert_eq!(report.counters.decoder.frames_decoded, 3);
            }
            assert!(run.events.try_recv().is_err());
            run.stop();
        }
    }
}
#[test]
fn live_cancellation_is_a_protocol_error_and_owner_panics_are_addressed() {
    for call in [Call::Open, Call::Decode(17), Call::Drop] {
        for fault in [Fault::Panic, Fault::Cancel] {
            if call == Call::Drop && fault == Fault::Cancel {
                continue;
            }
            let run = Run::with(
                nv12(),
                vec![Action {
                    call,
                    gate: None,
                    fault: Some(fault),
                }],
            );
            let h = run.start(layers(&[80]));
            if call == Call::Drop {
                let owner = run.picture().selections[0].owner;
                h.control.park().unwrap();
                assert_eq!(run.end().secondary, [EndReason::DecoderOwnerLost(owner)]);
            } else {
                let report = run.end();
                if fault == Fault::Panic {
                    assert!(matches!(report.reason, EndReason::DecoderOwnerLost(_)));
                } else {
                    assert!(matches!(report.reason, EndReason::Protocol(_)));
                }
                assert_eq!(report.counters.decoder.active_owners, 0);
            }
            run.stop();
        }
    }
}
#[test]
fn idle_owner_blocks_and_a_panic_answers_every_queued_slot() {
    let (action, crash) = block(Call::Open, Some(Fault::Panic));
    let (events, calls) = mpsc::channel();
    let (p, c, _) = build(
        Arc::new(Synthetic {
            desc: nv12(),
            script: Arc::new(Mutex::new([action].into())),
            events,
        }),
        Clock::manual().0,
    )
    .unwrap();
    let bell = p.ingress.bell.clone();
    let (wait, waiting) = mpsc::channel();
    bell.owner_wait.set(wait).unwrap();
    let (idle, parked) = mpsc::channel();
    bell.parked.set(idle).unwrap();
    let mut h = c.stage(layers(&[40, 90])).ok().unwrap();
    h.observations.observe(sample(1)).unwrap();
    let (ask, requests) = mpsc::channel();
    let (end, ended) = mpsc::channel();
    let worker = thread::spawn(move || {
        let mut g = Gov {
            count: 1,
            forward: Some(ask),
            ..Default::default()
        };
        let mut reports = Events(mpsc::channel().0, end);
        p.run(&mut g, &mut Out::default(), &mut reports);
        g.retired
    });
    let reply = recv(&requests);
    recv(&waiting);
    assert_eq!(
        waiting.recv_timeout(QUIET),
        Err(mpsc::RecvTimeoutError::Timeout)
    );
    reply.answer(credits(&[1, 2])).unwrap();
    assert_eq!(recv(&calls).0, Call::Open);
    // The producer has dispatched both opens before it parks again.
    let iteration = bell.iterations.load(Ordering::Acquire);
    while recv(&parked) < iteration {}
    crash.send(()).unwrap();
    let report = recv(&ended).err().unwrap();
    let EndReason::DecoderOwnerLost(first) = report.reason else {
        panic!("unexpected reason {:?}", report.reason);
    };
    let [EndReason::DecoderOwnerLost(second)] = report.secondary.as_slice() else {
        panic!("missing queued loss {:?}", report.secondary);
    };
    assert_ne!(first, *second);
    assert!(calls.try_recv().is_err());
    c.shutdown();
    assert_eq!(worker.join().unwrap(), credits(&[1, 2]).credits);
}

#[test]
fn binding_and_each_decoded_frame_must_match_the_admitted_description() {
    for fault in [
        Fault::Layout,
        Fault::Changed,
        Fault::Short,
        Fault::Long,
        Fault::HighBits,
        Fault::Future,
        Fault::Duration,
    ] {
        let d = if fault == Fault::HighBits {
            desc(10, Matrix::Bt709, Primaries::Bt709, false)
        } else {
            nv12()
        };
        let opening = matches!(fault, Fault::Layout | Fault::Changed);
        let call = if opening {
            Call::Open
        } else {
            Call::Decode(PERIOD + 17)
        };
        let run = Run::with(
            d,
            vec![Action {
                call,
                gate: None,
                fault: Some(fault),
            }],
        );
        let mut h = run.start(candidate(
            description(d, &[(80, 0, 10 * PERIOD)]),
            OutputFormat::Rgba8,
        ));
        if !opening {
            run.picture();
            h.observations
                .observe(Observation {
                    audible_us: PERIOD,
                    ..sample(2)
                })
                .unwrap();
        }
        let report = run.end();
        if opening {
            assert!(!run
                .calls
                .try_iter()
                .any(|(call, _, _)| matches!(call, Call::Decode(_))))
        }
        let EndReason::Source(error) = report.reason else {
            panic!("{fault:?}: {:?}", report.reason)
        };
        assert_eq!(error.path, std::path::PathBuf::from("80"));
        assert_eq!(
            error.phase,
            if opening {
                SourcePhase::Open
            } else {
                SourcePhase::Receive
            }
        );
        assert_eq!(error.kind, SourceFailureKind::Descriptor);
        assert!(run.events.try_recv().is_err());
        run.stop();
    }
}

#[test]
fn denied_foreground_never_opens_a_partial_batch() {
    let (events, calls) = mpsc::channel();
    let run = Run::spawn(
        Arc::new(Synthetic {
            desc: nv12(),
            script: Default::default(),
            events,
        }),
        1,
        calls,
    );
    let _h = run.start(layers(&[50, 70]));
    let end = run.end();
    assert_eq!(end.reason, EndReason::AdmissionDenied(Denial::Sessions));
    assert!(run.calls.try_recv().is_err());
    run.stop();
}

#[test]
fn texture_copy_is_independent_and_rejects_incompatible_storage() {
    #[derive(Default)]
    struct Textures {
        saved: Option<wgpu::Texture>,
        first: Vec<u8>,
    }
    impl Sink for Textures {
        type Binding = MemoryBinding;
        fn bind(
            &mut self,
            t: &Target<'_>,
            _: OutputSetId,
            _: MemoryBinding,
        ) -> Result<(), SinkError> {
            self.saved = Some(t.allocate().unwrap());
            assert_eq!(t.size(), SIZE);
            assert_eq!(t.format(), OutputFormat::Rgba8);
            assert_eq!(t.color(), ColorDesc::RGBA8_PREMULTIPLIED);
            Ok(())
        }
        fn copy(&mut self, _: OutputId, p: Picture<'_>, _: &Cancel) -> Result<(), SinkError> {
            let saved = self.saved.as_ref().unwrap();
            if self.first.is_empty() {
                p.copy_to(saved).unwrap();
                self.first = p.read_rgba().unwrap();
            } else {
                let changed = p.read_rgba().unwrap();
                assert_ne!(self.first, changed);
                let device = p.target.device().unwrap();
                let buffer = device.create_buffer(&wgpu::BufferDescriptor {
                    size: 1024,
                    label: None,
                    usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                let mut cmd = device.create_command_encoder(&Default::default());
                cmd.copy_texture_to_buffer(
                    saved.as_image_copy(),
                    wgpu::TexelCopyBufferInfo {
                        buffer: &buffer,
                        layout: wgpu::TexelCopyBufferLayout {
                            bytes_per_row: Some(256),
                            ..Default::default()
                        },
                    },
                    saved.size(),
                );
                let submission_index = device.queue().submit([cmd.finish()]);
                buffer.map_async(wgpu::MapMode::Read, .., |r| r.unwrap());
                device
                    .poll(wgpu::PollType::Wait {
                        submission_index,
                        timeout: Some(LIMIT),
                    })
                    .unwrap();
                assert_eq!(buffer.get_mapped_range(..16).unwrap()[..], self.first[..16]);
                let bad = device.create_texture(&wgpu::TextureDescriptor {
                    label: None,
                    size: saved.size(),
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: wgpu::TextureFormat::Rgba16Float,
                    usage: wgpu::TextureUsages::COPY_DST,
                    view_formats: &[],
                    texture_binding_view_dimension: None,
                });
                assert_eq!(p.copy_to(&bad), Err(CopyError::Incompatible));
                saved.destroy();
                assert!(p.copy_to(saved).is_err());
            }
            Ok(())
        }
        fn publish(&mut self, _: PublicationInfo<'_>, r: Release) -> Result<(), SinkError> {
            r.release();
            Ok(())
        }
        fn unbind(&mut self, _: OutputSetId) {}
    }
    let (p, c, _) = create(Arc::new(Synthetic {
        desc: nv12(),
        script: Default::default(),
        events: mpsc::channel().0,
    }))
    .unwrap();
    let mut h = c.stage(layers(&[90])).ok().unwrap();
    h.observations.observe(sample(1)).unwrap();
    struct Advance(StageHandle, Control);
    impl Reports for Advance {
        fn progress(&mut self, r: &SessionReport) {
            if r.counters.published == 1 && r.counters.scheduling.dispatched == 1 {
                let _ = self.0.observations.observe(Observation {
                    audible_us: PERIOD,
                    ..sample(2)
                });
            } else if r.counters.published == 2 {
                self.1.shutdown();
            }
        }
        fn ended(&mut self, _: &FinalReport) {
            self.1.shutdown();
        }
    }
    let (tx, rx) = mpsc::channel();
    let worker = thread::spawn(move || {
        let mut g = MemoryGovernor::new(u64::MAX, 1).unwrap();
        tx.send(p.run(&mut g, &mut Textures::default(), &mut Advance(h, c)))
            .unwrap();
    });
    let report = recv(&rx).last.unwrap();
    assert_eq!(report.counters.published, 2, "{:?}", report.reason);
    worker.join().unwrap();
}

#[test]
fn sink_failure_interrupts_an_owner_before_join() {
    struct Overlap(Video, Sender<bool>);
    impl Renderer for Overlap {
        fn preflight(&mut self, s: &Stage, p: &Plan, b: &Arc<Bell>) -> Result<(), EndReason> {
            self.0.preflight(s, p, b)
        }
        fn configure(&mut self, s: Setup<'_>) -> Result<(), EndReason> {
            self.0.configure(s)
        }
        fn target(&self) -> Target<'_> {
            self.0.target()
        }
        fn poll(&mut self, cx: &mut Context<'_>) -> Result<Step, EndReason> {
            self.0.poll(cx)
        }
        fn drain(
            &mut self,
            c: &Cancel,
            d: &mut DecoderCounters,
            revision: Option<Revision<'_>>,
        ) -> (Handover, Vec<EndReason>) {
            self.1.send(c.is_cancelled()).unwrap();
            self.0.drain(c, d, revision)
        }
    }
    let (events, calls) = mpsc::channel();
    let (hold, go) = block(Call::Decode(PERIOD + 17), Some(Fault::Cancel));
    let script = vec![hold];
    let (p, c, _) = create(Arc::new(Synthetic {
        desc: nv12(),
        script: Arc::new(Mutex::new(script.into())),
        events,
    }))
    .unwrap();
    let mut stage = layers(&[70]);
    stage.policy.decode_ahead = true;
    let mut h = c.stage(stage).ok().unwrap();
    h.observations.observe(sample(1)).unwrap();
    let (witness, rx) = mpsc::channel();
    let (drain, draining) = mpsc::channel();
    let (finish, done) = mpsc::channel();
    let worker = thread::spawn(move || {
        let mut g = MemoryGovernor::new(u64::MAX, 1).unwrap();
        let mut sink = Consume::new(
            |_, _| {
                loop {
                    let (call, _, cancel) = recv(&calls);
                    if call == Call::Decode(PERIOD + 17) {
                        witness.send(cancel).unwrap();
                        break;
                    }
                }
                Err(SinkError::Failed("sink".into()))
            },
            |_, _: ()| Ok(()),
        )
        .unwrap();
        let (end, ended) = mpsc::channel();
        let mut reports = Events(mpsc::channel().0, end);
        let result = p.run_with(
            move || Overlap(Video::default(), drain.clone()),
            &mut g,
            &mut sink,
            &mut reports,
        );
        finish.send((result, recv(&ended).err().unwrap())).ok();
    });
    let token = recv(&rx);
    let closed = recv(&draining);
    let interrupted = token.is_cancelled();
    go.send(()).unwrap();
    c.shutdown();
    let (_, report) = recv(&done);
    assert_eq!(
        report.reason,
        EndReason::Output(SinkError::Failed("sink".into()))
    );
    assert_eq!(report.counters.decoder.closes, 1);
    assert_eq!(report.counters.decoder.ahead_cancelled, 1);
    assert!(
        closed && interrupted,
        "scope and in-flight job must both be cancelled before drain"
    );
    worker.join().unwrap();
}

#[cfg(windows)]
#[test]
fn mixed_inputs_keep_distinct_reservations_across_cuts_and_require_a_hardware_bridge() {
    use crate::video::preflight_inputs;
    use wgpu::DeviceType::{Cpu, DiscreteGpu};

    struct Mixed;
    impl FrameSourceFactory for Mixed {
        fn supports(&self, s: &Source) -> Result<InputRequirements, Refusal> {
            if s.path == std::path::Path::new("80") {
                return Ok(InputRequirements::Planes(nv12()));
            }
            Ok(InputRequirements::Shared {
                size: SIZE,
                color: ColorDesc {
                    alpha: Alpha::Opaque,
                    ..ColorDesc::RGBA8_PREMULTIPLIED
                },
            })
        }
        fn open(
            &self,
            _: &Source,
            _: &OpenContext,
            _: &Cancel,
        ) -> Result<Box<dyn FrameSource>, OpenError> {
            unreachable!()
        }
    }

    let scene = description(
        nv12(),
        &[
            (80, 0, PERIOD),
            (90, PERIOD, 2 * PERIOD),
            (80, 2 * PERIOD, 3 * PERIOD),
        ],
    );
    let mut stage = candidate(scene, OutputFormat::Rgba8);
    let id = PlanId::new(1).unwrap();
    let quote = plan::quote(&mut stage, None, &Mixed, id, 0).unwrap();
    assert_eq!(
        quote
            .slots
            .iter()
            .map(|s| s.source_kind)
            .collect::<Vec<_>>(),
        [SourceKind::Planes, SourceKind::D3d11]
    );
    assert_eq!(quote.clips[0].slot, quote.clips[2].slot);
    assert_ne!(quote.clips[0].slot, quote.clips[1].slot);
    let refused = Err(EndReason::Refused(Refusal::Transport));
    assert_eq!(
        preflight_inputs(&quote.slots[..1], Cpu, || panic!()),
        Ok(())
    );
    assert_eq!(preflight_inputs(&quote.slots, Cpu, || panic!()), refused);
    assert_eq!(
        preflight_inputs(&quote.slots, DiscreteGpu, || Err("no bridge".into())),
        refused
    );
    let mut opened = false;
    preflight_inputs(&quote.slots, DiscreteGpu, || {
        opened = true;
        Ok(())
    })
    .unwrap();
    assert!(opened);
}

#[cfg(windows)]
pub(crate) fn shared_stage() -> Stage {
    shared_clips(&[(80, 0, PERIOD * 10)])
}

#[cfg(windows)]
pub(crate) fn shared_clips(clips: &[(u8, i64, i64)]) -> Stage {
    let mut scene = description(nv12(), clips);
    for medium in scene.media.values_mut() {
        let MediaSource::Video(media) = medium else {
            panic!()
        };
        media.decode_path = DecodePath::D3d11va;
    }
    let mut s = candidate(scene, OutputFormat::Rgba8);
    s.policy.decode_ahead = true;
    s.adapter = AdapterPolicy::RequireHardware;
    s
}

#[test]
fn distinct_content_at_equal_pts_replaces_the_previous_import() {
    let call = Call::Decode(17);
    let run = Run::with(
        nv12(),
        vec![
            Action {
                call,
                gate: None,
                fault: None,
            },
            Action {
                call,
                gate: None,
                fault: Some(Fault::NewContent),
            },
        ],
    );
    let mut h = run.start(layers(&[80]));
    let first = run.picture();
    let second = run.seek(&mut h, 2, 0);
    assert_eq!(first.selections[0].pts_us, second.selections[0].pts_us);
    assert_picture(&second, 120, 0, nv12());
    run.stop();
}

#[test]
fn park_collects_failures_from_all_busy_owners() {
    let (first, go) = block(Call::Decode(17), Some(Fault::Fail));
    let (second, again) = block(Call::Decode(17), Some(Fault::Fail));
    let run = Run::with(nv12(), vec![first, second]);
    let h = run.start(layers(&[60, 80]));
    let a = run.until(Call::Decode(17));
    let b = run.until(Call::Decode(17));
    h.control.park().unwrap();
    assert!(a.is_cancelled() && b.is_cancelled());
    go.send(()).unwrap();
    again.send(()).unwrap();
    let report = run.end();
    let mut paths: Vec<_> = report
        .secondary
        .into_iter()
        .map(|e| {
            let EndReason::Source(s) = e else {
                panic!("{e:?}")
            };
            s.path
        })
        .collect();
    paths.sort();
    assert_eq!(
        paths,
        [
            std::path::PathBuf::from("60"),
            std::path::PathBuf::from("80")
        ]
    );
    assert_eq!(report.counters.decoder.peak_owners, 2);
    assert_eq!(report.counters.decoder.closes, 2);
    run.stop();
}

#[test]
fn oversized_revision_is_refused_before_replacing_live_targets() {
    let run = Run::new();
    let mut h = run.start(layers(&[70]));
    let device = run.picture().device;
    let mut scene = description(nv12(), &[(80, 0, PERIOD)]);
    scene.compositions.get_mut("root").unwrap().size.0 =
        device.limits().max_texture_dimension_2d + 1;
    let large = run
        .c
        .stage(candidate(scene, OutputFormat::Working))
        .ok()
        .unwrap();
    let report = run.end();
    assert_eq!(report.session, large.id);
    assert_eq!(report.reason, EndReason::InvalidStage(StageError::Extent));
    assert_picture(&run.seek(&mut h, 2, PERIOD), 70, PERIOD, nv12());
    run.stop();
}

fn solid(red: u8) -> SceneDescription {
    let mut scene = description(nv12(), &[(80, 0, PERIOD)]);
    scene.compositions.get_mut("root").unwrap().tracks[0].layers[0].input =
        LayerInput::SolidColor {
            size: SIZE,
            color: Animated::Constant(Rgba8 {
                r: red,
                g: 112,
                b: 173,
                a: 255,
            }),
        };
    scene
}

#[test]
fn a_graphics_only_edit_repaints_without_starting_decoder_threads() {
    let run = Run::new();
    for red in [27, 195] {
        let _h = run.start(candidate(solid(red), OutputFormat::Rgba8));
        let picture = run.picture();
        assert_eq!(picture.bytes, [red, 112, 173, 255].repeat(16));
        assert!(picture.selections.is_empty());
    }
    run.c.shutdown();
    let report = run.end();
    assert_eq!(report.counters.decoder.peak_owners, 0);
    assert_eq!(report.counters.capacity_requests, 0);
    run.stop();
}

#[test]
fn cancelled_retirement_finishes_destruction_before_another_open() {
    let (action, finish) = block(Call::Drop, None);
    let run = Run::with(nv12(), vec![action]);
    let mut h = run.start(candidate(
        description(nv12(), &[(65, 0, PERIOD), (95, PERIOD, 2 * PERIOD)]),
        OutputFormat::Rgba8,
    ));
    let owner = run.picture().selections[0].owner;
    h.observations
        .observe(Observation {
            audible_us: PERIOD,
            ..sample(2)
        })
        .unwrap();
    run.until(Call::Drop);
    run.quiet();
    h.observations.observe(sample(3)).unwrap();
    run.quiet();
    assert!(run.calls.try_recv().is_err());
    finish.send(()).unwrap();
    let p = run.picture();
    assert_eq!(p.summary.epoch, 3);
    assert_ne!(owner, p.selections[0].owner);
    assert_picture(&p, 65, 0, nv12());
    h.control.park().unwrap();
    let end = run.end();
    assert_eq!(end.counters.credits_granted, end.counters.credits_retired);
    run.stop();
}

#[test]
fn asynchronous_device_errors_wake_idle_production_and_only_loss_is_fatal() {
    for lost in [false, true] {
        let run = Run::new();
        let _h = run.start(layers(&[80]));
        let device = run.picture().device;
        run.quiet();
        if lost {
            device.destroy();
            let _ = device.poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: Some(LIMIT),
            });
        } else {
            let _ = device.create_buffer(&wgpu::BufferDescriptor {
                label: None,
                size: 4,
                usage: wgpu::BufferUsages::empty(),
                mapped_at_creation: false,
            });
        }
        let report = run.end();
        if lost {
            assert!(matches!(report.reason, EndReason::DeviceLost(_)));
            assert_eq!(recv(&run.done).fatal, Some(report.reason));
            run.thread.join().unwrap();
        } else {
            assert!(matches!(report.reason, EndReason::Render(_)));
            run.stop();
        }
    }
}

#[test]
fn odd_planes_are_refused_before_any_grant_or_open() {
    for size in [(321, 240), (320, 241)] {
        let d = FrameDesc { size, ..nv12() };
        let (events, calls) = mpsc::channel();
        let (producer, control, _) = build(
            Arc::new(Synthetic {
                desc: d,
                script: Default::default(),
                events,
            }),
            Clock::manual().0,
        )
        .unwrap();
        let mut driver = Driver::new(producer, Video::default);
        let mut governor = Gov {
            deny: true,
            ..Default::default()
        };
        let mut log = Log::default();
        let mut h = control
            .stage(candidate(
                description(d, &[(80, 0, PERIOD)]),
                OutputFormat::Rgba8,
            ))
            .ok()
            .unwrap();
        h.observations.observe(sample(1)).unwrap();
        while matches!(
            driver.tick(&mut governor, &mut Out::default(), &mut log),
            Next::Again
        ) {}
        assert!(governor.id.is_none(), "grant requested");
        assert_eq!(calls.try_iter().filter(|e| e.0 == Call::Open).count(), 0);
        assert_eq!(log.ended[0].reason, EndReason::Refused(Refusal::Descriptor));
    }
}

#[test]
fn total_decoder_area_overflow_precedes_input_quotation() {
    let d = FrameDesc {
        size: (1 << 31, 1 << 31),
        ..nv12()
    };
    let mut stage = candidate(description(d, &[(80, 0, PERIOD); 4]), OutputFormat::Rgba8);
    assert_eq!(
        plan::quote(&mut stage, None, &Factory(true), PlanId::new(1).unwrap(), 0).err(),
        Some(EndReason::InvalidStage(StageError::Overflow))
    );
}

#[test]
fn only_a_strictly_later_opening_is_drawn_at_its_true_time() {
    for offset in [1, 0, -1] {
        let run = Run::with(
            nv12(),
            vec![Action {
                call: Call::Decode(17),
                gate: None,
                fault: Some(Fault::Opening(offset)),
            }],
        );
        let _h = run.start(layers(&[80]));
        if offset > 0 {
            let picture = run.picture();
            let selected = &picture.selections[0];
            assert_eq!(selected.pts_us, selected.requested_source_us + offset);
            assert_picture(&picture, 80, 0, nv12());
        } else {
            assert!(matches!(
                run.end().reason,
                EndReason::Source(SourceFailure {
                    phase: SourcePhase::Receive,
                    kind: SourceFailureKind::Descriptor,
                    ..
                })
            ));
        }
        run.stop();
    }
}
