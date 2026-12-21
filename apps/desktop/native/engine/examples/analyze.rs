//! Compile with cargo build -p weftcut-engine --example analyze.
use std::sync::Arc;
use weftcut_engine::*;
use weftcut_playback::Observation;
use weftcut_video::description::*;

struct NoVideo;
impl FrameSourceFactory for NoVideo {
    fn supports(&self, _: &Source, _: Transport) -> Result<InputRequirements, Refusal> {
        Err(Refusal::Transport)
    }
    fn open(&self, _: &Source, _: &Cancel) -> Result<Box<dyn FrameSource>, OpenError> {
        Err(OpenError::Failed(SourceError {
            phase: SourcePhase::Open,
            kind: SourceFailureKind::Negotiation,
            message: "no video decoder".into(),
        }))
    }
}

struct Stop(Control);
impl Reports for Stop {
    fn ended(&mut self, report: &FinalReport) {
        println!("{:?}", report.reason);
        self.0.shutdown()
    }
}

fn analyze(snapshot: Snapshot) -> Result<LoopExit, String> {
    let timing = Timing::new(0, 1_000_000).map_err(|e| e.to_string())?;
    let policy = Policy::new(timing, 0, false, false).map_err(|e| format!("{e:?}"))?;
    let (producer, control, clock) = create(Arc::new(NoVideo)).map_err(|e| format!("{e:?}"))?;
    let mut governor = MemoryGovernor::new(16 * 1024 * 1024, 0).map_err(|e| format!("{e:?}"))?;
    let mut handle = control
        .stage(Stage {
            snapshot,
            policy,
            adapter: AdapterPolicy::AllowSoftware,
            transport: Transport::Planes,
            output: OutputFormat::Working,
        })
        .map_err(|_| "stage rejected")?;
    let mut sink = Consume::new(
        |picture, _| Ok(picture.frame()),
        move |_, frame| {
            println!("Frame {}", frame.index);
            handle
                .control
                .park()
                .map_err(|_| SinkError::Failed("session closed".into()))?;
            Ok(())
        },
    )
    .map_err(|e| format!("{e:?}"))?;
    handle
        .observations
        .observe(Observation {
            epoch: 1,
            sequence: 1,
            observed_us: clock.now_us(),
            audible_us: 0,
            playing: false,
        })
        .map_err(|e| e.to_string())?;
    Ok(producer.run(&mut governor, &mut sink, &mut Stop(control)))
}

fn main() -> Result<(), String> {
    let size = (320, 180);
    let duration_us = 1_000_000;
    let input = LayerInput::SolidColor {
        size,
        color: Animated::Constant(Rgba8 {
            r: 12,
            g: 36,
            b: 48,
            a: 255,
        }),
    };
    let root = Composition {
        size,
        frame_rate: (24, 1),
        duration_us,
        transitions: vec![],
        tracks: vec![Track {
            layers: vec![Layer {
                id: "matte".into(),
                interval: 0..duration_us,
                input,
            }],
        }],
    };
    let scene = SceneDescription {
        root: "main".into(),
        compositions: [("main".into(), root)].into(),
        media: Default::default(),
    };
    let exit = analyze(Snapshot::new(&scene)?)?;
    if let Some(e) = exit.fatal {
        return Err(format!("{e:?}"));
    }
    Ok(())
}
