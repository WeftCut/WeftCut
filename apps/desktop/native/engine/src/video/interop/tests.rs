//! A real keyed producer and consumer on the selected DX12 adapter.
use crate::{
    tests::{
        render::{shared_clips, shared_stage},
        sample,
    },
    *,
};
use std::{
    os::windows::io::{BorrowedHandle, OwnedHandle},
    sync::mpsc,
    time::Duration,
};
use weftcut_d3d::{
    luid_string, test_support::skip_without_hardware, KeyedMutexGuard, SharedTexture,
};
use windows::Win32::{
    Foundation::HMODULE,
    Graphics::{
        Direct3D::D3D_DRIVER_TYPE_UNKNOWN,
        Direct3D11::*,
        Dxgi::{Common::DXGI_FORMAT_R8G8B8A8_UNORM, CreateDXGIFactory1, IDXGIFactory1},
    },
};

const COLOR: ColorDesc = ColorDesc {
    alpha: weftcut_color::Alpha::Opaque,
    ..ColorDesc::RGBA8_PREMULTIPLIED
};
const LIMIT: Duration = Duration::from_secs(30);

struct Texture(SharedTexture, ID3D11Device, ID3D11DeviceContext);
impl Texture {
    fn new(luid: &str, width: u32) -> Self {
        // SAFETY: DXGI returns live adapter references. The creating thread owns
        // this device, immediate context and shared texture for their entire use.
        unsafe {
            let dxgi: IDXGIFactory1 = CreateDXGIFactory1().unwrap();
            let adapter = (0..)
                .map(|i| dxgi.EnumAdapters1(i).unwrap())
                .find(|a| luid_string(a.GetDesc1().unwrap().AdapterLuid) == luid)
                .unwrap();
            let (mut device, mut context) = (None, None);
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .unwrap();
            let device = device.unwrap();
            let texture =
                SharedTexture::create(&device, width, 4, DXGI_FORMAT_R8G8B8A8_UNORM).unwrap();
            Self(texture, device, context.unwrap())
        }
    }
    fn handle(&self) -> BorrowedHandle<'_> {
        // SAFETY: SharedTexture owns its NT handle throughout this borrow.
        unsafe { BorrowedHandle::borrow_raw(self.0.handle().0) }
    }
    fn fill(&self, value: f32) {
        // SAFETY: The view belongs to this thread's device and the keyed guard
        // excludes the importer until submission of the clear.
        unsafe {
            let guard = KeyedMutexGuard::acquire(self.0.mutex(), 0, 2000).unwrap();
            let mut view = None;
            self.1
                .CreateRenderTargetView(self.0.texture(), None, Some(&mut view))
                .unwrap();
            self.2
                .ClearRenderTargetView(&view.unwrap(), &[value, 0., 0., 1.]);
            self.2.Flush();
            guard.release().unwrap();
        }
    }
}
#[derive(Clone, Copy, PartialEq)]
enum Case {
    RoundTrip,
    Revision,
    PreparedLuid,
    Ahead,
    Luid,
    Size,
}
struct Shared {
    luid: String,
    case: Case,
    output: Mutex<Option<OwnedHandle>>,
}
impl FrameSourceFactory for Shared {
    fn supports(&self, _: &Source, _: Transport) -> Result<InputRequirements, Refusal> {
        Ok(InputRequirements::Shared {
            size: (4, 4),
            color: COLOR,
        })
    }
    fn open(
        &self,
        source: &Source,
        context: &OpenContext,
        _: &Cancel,
    ) -> Result<Box<dyn FrameSource>, OpenError> {
        assert_eq!(context.adapter_luid.as_ref(), Some(&self.luid));
        let (texture, handle) = if let Some(handle) = lock(&self.output).take() {
            (None, handle)
        } else {
            let texture = Texture::new(&self.luid, if self.case == Case::Size { 8 } else { 4 });
            let handle = texture.handle().try_clone_to_owned().unwrap();
            (Some(texture), handle)
        };
        let adapter_luid = if self.case == Case::Luid
            || (self.case == Case::PreparedLuid && source.path == std::path::Path::new("130"))
        {
            "wrong".into()
        } else {
            self.luid.clone()
        };
        Ok(Box::new(Reader(
            texture,
            Input::Shared {
                size: (4, 4),
                color: COLOR,
                adapter_luid,
                handle,
            },
        )))
    }
}
struct Reader(Option<Texture>, Input);
impl FrameSource for Reader {
    fn input(&self) -> &Input {
        &self.1
    }
    fn frame_at_or_before(
        &mut self,
        t: i64,
        _: &Cancel,
        _: &mut DecodeWork,
    ) -> Result<Decode, SourceError> {
        if let Some(tex) = &self.0 {
            tex.fill(if t < 100_000 { 0.25 } else { 1. });
        }
        Ok(Decode::Frame(Decoded {
            pts_us: t,
            duration_us: None,
            content: ContentId::new(t.unsigned_abs() + 1).unwrap(),
            pixels: Pixels::Shared,
        }))
    }
}
struct Writer {
    factory: Arc<Shared>,
    bound: Option<(Texture, SharedOutput)>,
    tx: mpsc::Sender<Vec<u8>>,
    retired: mpsc::Sender<Box<dyn Fn() -> bool + Send>>,
}
impl Sink for Writer {
    type Binding = MemoryBinding;
    fn bind(&mut self, t: &Target<'_>, _: OutputSetId, _: MemoryBinding) -> Result<(), SinkError> {
        let tex = Texture::new(&self.factory.luid, 4);
        let out = SharedOutput::bind(t, tex.handle()).unwrap();
        let weak = Arc::downgrade(&out.0.frame.as_core().unwrap());
        self.retired
            .send(Box::new(move || weak.upgrade().is_none()))
            .unwrap();
        self.bound = Some((tex, out));
        Ok(())
    }
    fn copy(&mut self, _: OutputId, p: Picture<'_>, _: &Cancel) -> Result<(), SinkError> {
        self.bound.as_ref().unwrap().1.write(&p).unwrap();
        self.tx.send(p.read_rgba().unwrap()).unwrap();
        Ok(())
    }
    fn publish(&mut self, _: PublicationInfo<'_>, r: Release) -> Result<(), SinkError> {
        r.release();
        Ok(())
    }
    fn unbind(&mut self, _: OutputSetId) {
        let (texture, _) = self.bound.take().unwrap();
        *lock(&self.factory.output) = Some(texture.handle().try_clone_to_owned().unwrap());
    }
}
fn exercise(case: Case) {
    let Some(graphics) = hardware() else { return };
    let factory = Arc::new(Shared {
        luid: graphics.luid.clone(),
        case,
        output: Default::default(),
    });
    let (p, c, _) = build(factory.clone(), Clock::manual().0).unwrap();
    let (tx, pixels) = mpsc::channel();
    let (retired, released) = mpsc::channel();
    let (end, ended) = mpsc::channel();
    let (ack, parked) = mpsc::channel();
    struct Log(mpsc::Sender<FinalReport>, mpsc::Sender<()>);
    impl Reports for Log {
        fn ended(&mut self, r: &FinalReport) {
            self.0.send(r.clone()).unwrap();
        }
        fn parked(&mut self, _: ParkId) {
            self.1.send(()).unwrap();
        }
    }
    let stage = match case {
        Case::PreparedLuid => {
            let mut stage = shared_clips(&[(80, 0, 100_000), (130, 100_000, 200_000)]);
            stage.policy = Policy::new(stage.policy.timing, 100_000, false, true, 10_000).unwrap();
            stage
        }
        Case::Ahead => {
            let mut stage = shared_stage();
            stage.policy.timing = Timing::new(1, 1_000_000).unwrap();
            stage
        }
        _ => shared_stage(),
    };
    let mut h = c.stage(stage).ok().unwrap();
    h.observations
        .observe(weftcut_playback::Observation {
            playing: case == Case::Ahead,
            ..sample(1)
        })
        .unwrap();
    let worker = std::thread::spawn(move || {
        p.run(
            &mut MemoryGovernor::new(u64::MAX, 2).unwrap(),
            &mut Writer {
                factory,
                bound: None,
                tx,
                retired,
            },
            &mut Log(end, ack),
        )
    });
    if case == Case::Ahead {
        assert_eq!(pixels.recv_timeout(LIMIT).unwrap()[..4], [64, 0, 0, 255]);
        assert_eq!(pixels.recv_timeout(LIMIT).unwrap()[..4], [255, 0, 0, 255]);
        h.control.park().unwrap();
        assert_eq!(
            ended
                .recv_timeout(LIMIT)
                .unwrap()
                .counters
                .decoder
                .ahead_matched,
            1
        );
    } else if case == Case::Revision {
        assert_eq!(pixels.recv_timeout(LIMIT).unwrap()[..4], [64, 0, 0, 255]);
        let mut next = c.stage(shared_stage()).ok().unwrap();
        next.observations
            .observe(weftcut_playback::Observation {
                audible_us: 100_000,
                ..sample(1)
            })
            .unwrap();
        let old = ended.recv_timeout(LIMIT).unwrap();
        assert_eq!(old.counters.credits_transferred, 1);
        assert_eq!(old.counters.decoder.closes, 0);
        assert_eq!(pixels.recv_timeout(LIMIT).unwrap()[..4], [255, 0, 0, 255]);
        next.control.park().unwrap();
        let new = ended.recv_timeout(LIMIT).unwrap();
        assert_eq!(new.counters.credits_retained, 1);
        assert_eq!(
            (new.counters.decoder.opens, new.counters.decoder.closes),
            (0, 1)
        );
    } else if case == Case::RoundTrip {
        assert_eq!(pixels.recv_timeout(LIMIT).unwrap()[..4], [64, 0, 0, 255]);
        h.observations
            .observe(weftcut_playback::Observation {
                audible_us: 100_000,
                ..sample(2)
            })
            .unwrap();
        assert_eq!(pixels.recv_timeout(LIMIT).unwrap()[..4], [255, 0, 0, 255]);
        h.control.park().unwrap();
        parked.recv_timeout(LIMIT).unwrap();
        assert!(
            released.recv_timeout(LIMIT).unwrap()(),
            "renderer target retained after park"
        );
        let mut second = c.stage(shared_stage()).ok().unwrap();
        second.observations.observe(sample(1)).unwrap();
        assert_eq!(pixels.recv_timeout(LIMIT).unwrap()[..4], [255, 0, 0, 255]);
    } else {
        let report = ended.recv_timeout(LIMIT).unwrap();
        let EndReason::Source(failure) = report.reason else {
            panic!("expected binding error")
        };
        if case == Case::PreparedLuid {
            assert_eq!(report.counters.decoder.prepare_failed, 1);
            assert_eq!(failure.path, std::path::Path::new("130"));
            assert_eq!(failure.version.as_deref(), Some("take-130"));
            assert_eq!(failure.message, "shared adapter mismatch");
        }
        assert_eq!(failure.decode_path, DecodePath::D3d11va);
        assert_eq!(failure.phase, SourcePhase::Open);
        assert_eq!(failure.kind, SourceFailureKind::Descriptor);
    }
    c.shutdown();
    assert!(worker.join().unwrap().fatal.is_none());
}
#[test]
fn keyed_import_and_publication_round_trip_and_park_releases_worker_references() {
    exercise(Case::RoundTrip)
}
#[test]
fn wrong_luid_is_a_source_binding_failure() {
    exercise(Case::Luid)
}
#[test]
fn wrong_shared_extent_is_a_source_binding_failure() {
    exercise(Case::Size)
}

#[test]
fn shared_successor_preserves_the_import_and_supplies_the_next_frame() {
    exercise(Case::Ahead)
}
#[test]
fn wrong_prepared_luid_names_the_incoming_source() {
    exercise(Case::PreparedLuid)
}

fn hardware() -> Option<std::rc::Rc<crate::video::Graphics>> {
    let bell = Arc::new(crate::wake::Bell::new().unwrap());
    match crate::video::Graphics::new(AdapterPolicy::RequireHardware, &bell) {
        Ok(g) => Some(std::rc::Rc::new(g)),
        Err(EndReason::Refused(Refusal::Adapter)) => {
            skip_without_hardware("DX12 hardware adapter");
            None
        }
        Err(e) => panic!("{e:?}"),
    }
}

#[test]
fn shared_output_rejects_a_picture_from_another_target_on_the_same_device() {
    let Some(g) = hardware() else { return };
    let stage = shared_stage();
    let first = g.configure(&stage, Clock::new()).unwrap();
    let second = g.configure(&stage, Clock::new()).unwrap();
    let tex = Texture::new(&g.luid, 4);
    let out = SharedOutput::bind(&Target::new(Some(&first)), tex.handle()).unwrap();
    let frame = stage.snapshot.grid().frame(0).unwrap();
    let foreign = Picture::new(Target::new(Some(&second)), frame, &[]);
    assert_eq!(out.write(&foreign), Err(CopyError::Incompatible));
}

#[test]
fn shared_output_binding_requires_an_rgba8_stage() {
    let Some(g) = hardware() else { return };
    let mut stage = shared_stage();
    stage.output = OutputFormat::Working;
    let surface = g.configure(&stage, Clock::new()).unwrap();
    let tex = Texture::new(&g.luid, 4);
    assert!(matches!(
        SharedOutput::bind(&Target::new(Some(&surface)), tex.handle()),
        Err(BindError::Format)
    ));
}

#[test]
fn retained_shared_cursor_imports_into_the_new_scene_and_paints_its_time() {
    exercise(Case::Revision)
}

#[test]
fn quote_names_the_compositor_adapter_before_grant() {
    struct Check(String, bool);
    impl Governor for Check {
        type Binding = MemoryBinding;
        fn plan(&mut self, p: &Plan, r: Reply<Grant<MemoryBinding>>) -> Result<(), HostError> {
            self.1 = p.adapter_luid.as_ref() == Some(&self.0);
            r.deny(Denial::Resource).unwrap();
            Ok(())
        }
        fn capacity(
            &mut self,
            _: &CapacityDemand,
            _: Reply<CapacityDecision>,
        ) -> Result<(), HostError> {
            unreachable!()
        }
        fn withdrawn(&mut self, _: AdmissionId) {}
        fn retired(&mut self, _: &[CreditId]) {}
    }
    let Some(graphics) = hardware() else { return };
    let factory = Arc::new(Shared {
        luid: graphics.luid.clone(),
        case: Case::RoundTrip,
        output: Default::default(),
    });
    let (producer, control, _) = create(factory).unwrap();
    let _scene = control.stage(shared_stage()).ok().unwrap();
    let mut check = Check(graphics.luid.clone(), false);
    let mut sink = Consume::new(|_, _| Ok(()), |_, _| Ok(())).unwrap();
    struct Log(Control);
    impl Reports for Log {
        fn ended(&mut self, _: &FinalReport) {
            self.0.shutdown()
        }
    }
    producer.run(&mut check, &mut sink, &mut Log(control));
    assert!(check.1);
}
