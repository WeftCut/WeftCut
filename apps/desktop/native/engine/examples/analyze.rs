//! A synchronous analysis host with an in-memory NV12 source.
use std::sync::Arc;
use weftcut_color::{Alpha, Encoding, Transfer};
use weftcut_engine::*;
use weftcut_playback::Observation;
use weftcut_video::description::*;

const SIZE: (u32, u32) = (64, 36);
const PERIOD: i64 = 100_000;
const DURATION: i64 = 4 * PERIOD;
const INPUT: FrameDesc = FrameDesc {
    size: SIZE,
    layout: PlaneLayout::Nv12,
    color: ColorDesc {
        primaries: Primaries::Bt709,
        encoding: Encoding::YCbCr(Matrix::Bt709),
        transfer: Transfer::Bt1886,
        bits: Some(8),
        alpha: Alpha::Opaque,
        full_range: false,
    },
};

struct Ramp;
struct Cursor(Input);
impl FrameSourceFactory for Ramp {
    fn supports(&self, s: &Source) -> Result<InputRequirements, Refusal> {
        if s.decode_path != DecodePath::Software || s.path != std::path::Path::new("ramp") {
            return Err(Refusal::Transport);
        }
        Ok(InputRequirements::Planes(INPUT))
    }
    fn open(
        &self,
        _: &Source,
        _: &OpenContext,
        c: &Cancel,
    ) -> Result<Box<dyn FrameSource>, OpenError> {
        if c.is_cancelled() {
            return Err(OpenError::Cancelled);
        }
        Ok(Box::new(Cursor(Input::Planes(INPUT))))
    }
}
impl FrameSource for Cursor {
    fn input(&self) -> &Input {
        &self.0
    }
    fn frame_at_or_before(
        &mut self,
        t: i64,
        c: &Cancel,
        work: &mut DecodeWork,
    ) -> Result<Decode, SourceError> {
        if c.is_cancelled() {
            return Ok(Decode::Cancelled);
        }
        let index = t.div_euclid(PERIOD);
        let error = || SourceError {
            phase: SourcePhase::Receive,
            kind: SourceFailureKind::Decode,
            message: "outside ramp".into(),
        };
        let luma = match index {
            0 => 32,
            1 => 80,
            2 => 128,
            3 => 176,
            _ => return Err(error()),
        };
        let pixels = usize::try_from(SIZE.0 * SIZE.1).map_err(|_| error())?;
        let mut bytes = vec![luma; pixels];
        bytes.resize(pixels + pixels / 2, 128);
        work.frames_decoded = 1;
        Ok(Decode::Frame(Decoded {
            pts_us: index * PERIOD,
            duration_us: Some(PERIOD),
            content: ContentId::new(index.unsigned_abs() + 1).map_err(|_| error())?,
            pixels: Pixels::Planes(Arc::new(bytes)),
        }))
    }
}

fn snapshot() -> Result<Snapshot, String> {
    let zero = Animated::Constant(0.);
    let one = Animated::Constant(1.);
    let layer = Layer {
        effects: vec![],
        id: "foreground".into(),
        interval: 0..DURATION,
        input: LayerInput::VideoClip {
            media: "ramp".into(),
            time: ContentTime {
                source_in: Exact::ZERO,
                source_out: Exact::new(DURATION, 1).map_err(|e| format!("{e:?}"))?,
                rate: Exact::ONE,
            },
            transform: Transform {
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
            },
        },
    };
    let root = Composition {
        size: SIZE,
        frame_rate: (10, 1),
        duration_us: DURATION,
        transitions: vec![],
        tracks: vec![Track {
            layers: vec![layer],
        }],
    };
    let video = MediaSource::Video(VideoSource {
        path: "ramp".into(),
        version: None,
        decode_path: DecodePath::Software,
        size: SIZE,
        extent: SIZE,
        color: SourceColor {
            format: YuvFormat {
                depth: BitDepth::Eight,
                chroma: Chroma::Yuv420,
            },
            matrix: Matrix::Bt709,
            primaries: Primaries::Bt709,
            transfer: INPUT.color.transfer,
            full_range: false,
        },
    });
    Snapshot::new(&SceneDescription {
        root: "main".into(),
        compositions: [("main".into(), root)].into(),
        media: [("ramp".into(), video)].into(),
    })
    .map_err(|e| e.to_string())
}

struct Stop(Control);
impl Reports for Stop {
    fn ended(&mut self, _: &FinalReport) {
        self.0.shutdown()
    }
}

#[cfg(target_os = "macos")]
#[path = "analyze/iosurface.rs"]
mod iosurface;

fn main() -> Result<(), String> {
    let timing = Timing::new(0, 1_000_000).map_err(|e| e.to_string())?;
    let policy = Policy::new(timing, 0, false, false, 10_000).map_err(|e| format!("{e:?}"))?;
    let (producer, control, clock) = create(Arc::new(Ramp)).map_err(|e| format!("{e:?}"))?;
    let mut governor = MemoryGovernor::new(16 * 1024 * 1024, 1).map_err(|e| format!("{e:?}"))?;
    let shared = cfg!(target_os = "macos") && std::env::args().any(|a| a == "--iosurface");
    let mut handle = control
        .stage(Stage {
            snapshot: snapshot()?,
            policy,
            adapter: if shared {
                AdapterPolicy::RequireHardware
            } else {
                AdapterPolicy::AllowSoftware
            },
            output: OutputFormat::Rgba8,
        })
        .map_err(|_| "stage rejected")?;
    let sample = move |epoch, audible_us| Observation {
        epoch,
        sequence: 1,
        observed_us: clock.now_us(),
        audible_us,
        playing: false,
    };
    handle
        .observations
        .observe(sample(1, 0))
        .map_err(|e| e.to_string())?;
    let publish = move |info: PublicationInfo<'_>, sum: u64| {
        let frame = info.summary.frame;
        println!("frame {}  RGBA sum {sum}", frame.index);
        let next = frame.position_us + PERIOD;
        if next < DURATION {
            handle
                .observations
                .observe(sample(info.summary.epoch + 1, next))
                .map_err(|e| SinkError::Failed(e.to_string()))?;
        } else {
            handle
                .control
                .park()
                .map_err(|_| SinkError::Failed("session closed".into()))?;
        }
        Ok(())
    };
    #[cfg(target_os = "macos")]
    if shared {
        let mut sink = iosurface::Analysis::new(publish)?;
        return finish(producer.run(&mut governor, &mut sink, &mut Stop(control)));
    }
    let mut sink = Consume::new(
        |p, _| Ok(p.read_rgba()?.into_iter().map(u64::from).sum::<u64>()),
        publish,
    )
    .map_err(|e| format!("{e:?}"))?;
    finish(producer.run(&mut governor, &mut sink, &mut Stop(control)))
}

fn finish(exit: LoopExit) -> Result<(), String> {
    match exit.last {
        Some(report) if report.reason == EndReason::Parked => Ok(()),
        other => Err(format!("analysis stopped: {other:?}")),
    }
}
