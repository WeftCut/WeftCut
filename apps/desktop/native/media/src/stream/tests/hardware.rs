use super::*;
use crate::software::TINY_H264_640;

// ffmpeg -f lavfi -i testsrc2=size=192x144:rate=25:duration=2 -c:v libx264
// -pix_fmt yuv420p -g 12 -bf 3 -x264-params open-gop=1:scenecut=0:b-adapt=0
// -f mpegts tiny_h264_open_gop.ts
const OPEN_GOP: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/tiny_h264_open_gop.ts"
);

// Drop whole transport packets through the second GOP's random access point.
// dd if=tiny_h264_25.ts of=tiny_h264_cut.ts bs=188 skip=110
const CUT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/tiny_h264_cut.ts"
);

// Remove the IDR slices from one closed GOP, retaining SPS, PPS and dependent pictures.
// ffmpeg -i tiny_h264_25.ts -map 0:v -c copy -frames:v 12
// -bsf:v filter_units=remove_types=5 -f mpegts tiny_h264_no_key.ts
const NO_KEY: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/tiny_h264_no_key.ts"
);

pub(super) const CLIPS: &[&str] = &[
    TS_25,
    OPEN_GOP,
    CUT,
    PS_H264_25,
    TS_30_LATE_START,
    TINY_H264,
    TINY_H264_640,
    concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mp4"),
    concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mkv"),
    TINY_HEVC_OPEN_GOP,
    TINY_HEVC10,
    TINY_MPEG2,
    PS_25,
];

#[derive(Debug)]
pub(super) enum Hardware {
    #[cfg(windows)]
    D3d11(String),
    Codec(DecodeAccel),
}

impl Hardware {
    fn open(&self, path: &str, format: SwOutFormat, token: &Cancel) -> Result<Stream, Error> {
        let color = PlaneColor::BT709_LIMITED;
        match self {
            #[cfg(windows)]
            Self::D3d11(id) => Stream::open_d3d11(path, id, format, color, token),
            Self::Codec(accel) => Stream::open(path, accel.clone(), format, color, 1, token),
        }
    }

    pub(super) fn clip(&self, path: &str, format: SwOutFormat) -> Option<Stream> {
        let session = self.supported(path, format);
        // Both layouts use the same decoder. Once NV12 opens, the other
        // packing choice cannot turn that support into a refusal.
        if session.is_none() {
            assert!(
                format == SwOutFormat::Nv12 && !matches!(path, TS_25 | OPEN_GOP | CUT),
                "{self:?} must open {path} for {format:?}"
            );
        }
        session
    }

    fn supported(&self, path: &str, format: SwOutFormat) -> Option<Stream> {
        let s = match self.open(path, format, &live()) {
            Ok(s) => s,
            Err(Error::Failed {
                operation: Operation::Open,
                kind: Kind::Negotiation,
                detail,
            }) => {
                eprintln!("{self:?} declined {path}: {detail}");
                return None;
            }
            Err(e) => panic!("{self:?} {path}: {e:?}"),
        };
        let pixel = match self {
            #[cfg(windows)]
            Self::D3d11(_) => Pixel::D3D11,
            Self::Codec(accel) => accel.hw_pix_fmt().unwrap(),
        };
        assert_eq!(s.info().pixel_format, Some(pixel));
        Some(s)
    }
}

fn devices() -> Vec<Hardware> {
    let mut devices = Vec::new();
    #[cfg(windows)]
    {
        if let Some(id) = d3d11::gpu() {
            devices.push(Hardware::D3d11(id));
        }
        let nv = Hardware::Codec(DecodeAccel::Nvdec);
        if nv.supported(TS_25, SwOutFormat::Nv12).is_some() {
            devices.push(nv);
        } else {
            eprintln!("skipping NVDEC: cannot open H.264 transport stream");
        }
    }
    #[cfg(target_os = "macos")]
    {
        let vt = Hardware::Codec(DecodeAccel::VideoToolbox);
        if vt.supported(TS_25, SwOutFormat::Nv12).is_some() {
            devices.push(vt);
        } else {
            assert!(
                !std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|v| v == "1"),
                "VideoToolbox required"
            );
            eprintln!("skipping VideoToolbox: cannot open H.264 transport stream");
        }
    }
    devices
}

fn compare(path: &str, cpu: &mut Stream, reference: &Frame, hw: &mut Stream, selected: &Frame) {
    let stamp = |f: &Frame| (f.pts_us(), f.duration_us(), f.is_key());
    assert_eq!(stamp(selected), stamp(reference), "{path}");
    let expected = cpu.materialise(reference, &live()).unwrap();
    let got = hw.materialise(selected, &live()).unwrap();
    assert_eq!(got.format, cpu.output_format());
    assert_eq!(got.format, expected.format);
    assert_eq!((got.width, got.height), (expected.width, expected.height));
    assert_eq!((got.pts_us, got.dur_us), (expected.pts_us, expected.dur_us));
    assert_eq!(got.data.len(), expected.data.len());
    // MPEG-2 permits different inverse DCT rounding.
    if !matches!(path, PS_25 | TINY_MPEG2) {
        assert!(
            got.data == expected.data,
            "{path} {:?} at {}",
            got.format,
            got.pts_us
        );
    }
}

fn walk(path: &str, cpu: &mut Stream, hw: &mut Stream) -> Vec<i64> {
    let mut times = Vec::new();
    let mut next = hw.next_frame(&live()).unwrap();
    while let Some(reference) = cpu.next_frame(&live()).unwrap() {
        let selected = next.take().expect("early hardware EOF");
        next = hw.next_frame(&live()).unwrap();
        compare(path, cpu, &reference, hw, &selected);
        times.push(reference.pts_us());
    }
    assert!(next.is_none());
    assert!(cpu.next_frame(&live()).unwrap().is_none());
    assert!(hw.next_frame(&live()).unwrap().is_none());
    if path == CUT {
        // All output pictures here are stamped. Skipped packets are not receives.
        assert_eq!(hw.take_work().frames_decoded, times.len() as u64);
    }
    times
}

pub(super) fn targets(times: &[i64]) -> impl Iterator<Item = i64> {
    let step = times
        .windows(2)
        .map(|w| w[1] - w[0])
        .filter(|&t| t > 0)
        .min()
        .unwrap()
        / 2;
    let end = times.last().unwrap() + step;
    (times[0] - step..=end).step_by(step as usize)
}

fn landings(path: &str, cpu: &mut Stream, hw: &mut Stream, times: &[i64]) {
    for t in targets(times) {
        let expected = cpu.seek_at_or_before(t, &live()).unwrap();
        let got = hw
            .seek_at_or_before(t, &live())
            .unwrap_or_else(|e| panic!("{path} at {t}: {e:?}"));
        match (expected, got) {
            (Landing::BeforeFirst, Landing::BeforeFirst) => (),
            (Landing::Frame(reference), Landing::Frame(selected)) => {
                assert!(selected.pts_us() <= t);
                compare(path, cpu, &reference, hw, &selected);
            }
            _ => panic!("different landing for {path} at {t}"),
        }
    }
}

#[test]
fn walks_end_and_landings_match_software() {
    for device in devices() {
        for &path in CLIPS {
            for format in [SwOutFormat::Nv12, SwOutFormat::I420p10] {
                let Some(mut hw) = device.clip(path, format) else {
                    break;
                };
                eprintln!("comparing {device:?} {path} {format:?}");
                let mut cpu = Stream::open(
                    path,
                    DecodeAccel::Software,
                    format,
                    PlaneColor::BT709_LIMITED,
                    1,
                    &live(),
                )
                .unwrap();
                let times = walk(path, &mut cpu, &mut hw);
                if format == SwOutFormat::Nv12 || path == TINY_HEVC10 {
                    landings(path, &mut cpu, &mut hw, &times);
                }
            }
        }
    }
}

#[test]
fn no_random_access_point_is_one_interruptible_pass_and_a_refusal() {
    let path = CString::new(NO_KEY).unwrap();
    let mut input = Demux::open(&path, &live()).unwrap();
    assert_eq!(
        input.video().unwrap().parameters().id(),
        ffmpeg_next::codec::Id::H264
    );
    let mut packets = 0;
    loop {
        let mut packet = Packet::empty();
        if !input.read(&mut packet, &live()).unwrap() {
            break;
        }
        assert!(!packet.is_key());
        packets += 1;
    }
    assert!(packets > 0);
    for device in devices() {
        calls();
        fails(
            device.open(NO_KEY, SwOutFormat::Nv12, &live()),
            Operation::Open,
            Kind::Negotiation,
        );
        let log = calls();
        assert!(!log.contains(&Call::Send));
        let count = |event| log.iter().filter(|&&c| c == event).count();
        assert_eq!(count(Call::Io(Operation::Open)), 1);
        assert_eq!(count(Call::Io(Operation::Read)), packets + 1);
        for at in 1..=packets + 1 {
            let stop = Arc::new(AtomicBool::new(false));
            let flag = stop.clone();
            let token: Cancel = Arc::new(move || flag.load(Ordering::Acquire));
            let mut reads = 0;
            HOOK.replace(Some(Box::new(move |call, cb| {
                if call == Call::Io(Operation::Read) {
                    reads += 1;
                    if reads == at {
                        stop.store(true, Ordering::Release);
                        assert!(poll(cb.unwrap()));
                        return Some(AvError::Exit);
                    }
                }
                None
            })));
            interrupted(device.open(NO_KEY, SwOutFormat::Nv12, &token), false);
            HOOK.replace(None);
        }
    }
}

#[test]
fn open_reports_the_surface_layout_before_copy_back() {
    for device in devices() {
        for &path in CLIPS {
            assert_eq!(open(path).info().surface_format, None);
            calls();
            let Some(mut hw) = device.clip(path, SwOutFormat::Nv12) else {
                continue;
            };
            let layout = hw.info().surface_format.expect("missing storage format");
            assert!(!calls().contains(&Call::Transfer));
            let frame = hw.next_frame(&live()).unwrap().unwrap();
            assert_eq!(
                layout,
                pack::transfer(&frame.video).unwrap().format(),
                "{device:?} {path}"
            );
            #[cfg(windows)]
            if matches!(device, Hardware::D3d11(_)) {
                assert_eq!(
                    layout,
                    if path == TINY_HEVC10 {
                        Pixel::P010LE
                    } else {
                        Pixel::NV12
                    }
                );
            }
        }
    }
}
