use super::{factory, gpu, reference};
use std::sync::Arc;
use weftcut_engine::*;
use weftcut_playback::Observation;
use weftcut_video::description::*;

const PERIOD: i64 = 40_000;
const END: i64 = 2 * PERIOD;

fn scene(s: &Source) -> Snapshot {
    let zero = Animated::Constant(0.);
    let one = Animated::Constant(1.);
    let size = (s.width, s.height);
    let layer = Layer {
        effects: vec![],
        id: "clip".into(),
        interval: 0..END,
        input: LayerInput::VideoClip {
            media: "video".into(),
            time: ContentTime {
                source_in: Exact::ZERO,
                source_out: Exact::new(END, 1).unwrap(),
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
        size,
        frame_rate: (25, 1),
        duration_us: END,
        transitions: vec![],
        tracks: vec![Track {
            layers: vec![layer],
        }],
    };
    let video = MediaSource::Video(VideoSource {
        path: s.path.clone(),
        version: None,
        decode_path: s.decode_path.clone(),
        size,
        extent: size,
        color: SourceColor {
            format: s.format,
            matrix: s.matrix,
            primaries: s.primaries,
            transfer: s.transfer,
            full_range: s.full_range,
        },
    });
    Snapshot::new(&SceneDescription {
        root: "root".into(),
        compositions: [("root".into(), root)].into(),
        media: [("video".into(), video)].into(),
    })
    .unwrap()
}

struct Stop(Control);
impl Reports for Stop {
    fn ended(&mut self, _: &FinalReport) {
        self.0.shutdown()
    }
}

fn published(s: &Source) -> Vec<(i64, Vec<u8>)> {
    let (producer, control, clock) = create(Arc::new(factory())).unwrap();
    let mut governor = MemoryGovernor::new(u64::MAX, 1).unwrap();
    let mut handle = control
        .stage(Stage {
            snapshot: scene(s),
            policy: Policy::new(Timing::new(0, 1_000_000).unwrap(), 0, false, false, 10_000)
                .unwrap(),
            adapter: AdapterPolicy::RequireHardware,
            output: OutputFormat::Rgba8,
        })
        .ok()
        .unwrap();
    let sample = |epoch, audible_us| Observation {
        epoch,
        sequence: 1,
        observed_us: clock.now_us(),
        audible_us,
        playing: false,
    };
    handle.observations.observe(sample(1, 0)).unwrap();
    let mut pictures = Vec::new();
    let mut sink = Consume::new(
        |p, _| Ok(p.read_rgba()?),
        |info, bytes| {
            let [selected] = info.selections else {
                panic!("expected one selected clip")
            };
            pictures.push((selected.pts_us, bytes));
            let next = info.summary.frame.position_us + PERIOD;
            if next < END {
                handle
                    .observations
                    .observe(sample(info.summary.epoch + 1, next))
                    .unwrap();
            } else {
                handle.control.park().unwrap();
            }
            Ok(())
        },
    )
    .unwrap();
    let exit = producer.run(&mut governor, &mut sink, &mut Stop(control));
    assert_eq!(exit.last.unwrap().reason, EndReason::Parked);
    pictures
}

#[test]
fn shared_and_planes_publish_the_same_opaque_sdr_pictures() {
    if gpu().is_none() {
        return;
    }
    let (mut s, frames) = reference(weftcut_media::software::TS_25);
    for matrix in [
        Matrix::Bt709,
        Matrix::Smpte170m,
        Matrix::Bt470bg,
        Matrix::Bt2020Ncl,
    ] {
        for primaries in [
            Primaries::Bt709,
            Primaries::Smpte170m,
            Primaries::Bt470bg,
            Primaries::Bt2020,
        ] {
            for full in [false, true] {
                (s.matrix, s.primaries, s.full_range) = (matrix, primaries, full);
                s.decode_path = DecodePath::Software;
                let planes = published(&s);
                s.decode_path = DecodePath::D3d11va;
                let shared = published(&s);
                assert_eq!((planes.len(), shared.len()), (2, 2));
                assert!(planes[0].1 != planes[1].1);
                let mut worst = 0;
                for ((a, left), (b, right)) in planes.iter().zip(&shared) {
                    assert_eq!(a, b);
                    assert!(frames.iter().any(|frame| frame.pts_us == *a));
                    assert_eq!(left.len(), (s.width * s.height * 4) as usize);
                    assert_eq!(left.len(), right.len());
                    for (p, q) in left.as_chunks::<4>().0.iter().zip(right.as_chunks::<4>().0) {
                        assert_eq!((p[3], q[3]), (255, 255));
                        for (x, y) in p.iter().zip(q) {
                            worst = worst.max(x.abs_diff(*y));
                        }
                    }
                }
                // Identity geometry and opaque coverage leave only rounding.
                // Shared rounds once before composition. Half precision
                // preserves that byte on export. Planes can land on the
                // adjacent code at a rounding boundary.
                eprintln!("{matrix:?} {primaries:?} full={full} max={worst}");
                assert!(worst <= 1, "{matrix:?} {primaries:?} full={full}: {worst}");
            }
        }
    }
}
