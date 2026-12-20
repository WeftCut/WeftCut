use super::*;
use crate::video::frame_source::{OpenedFrameSource, SourceResult};
use std::sync::{Arc, Condvar, Mutex};
use weftcut_color::{Alpha, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_playback::Session;
use weftcut_video::{FrameDesc, PlaneLayout, Source};

struct Factory(Arc<Calls>);
struct SourceFrames(Arc<Calls>);

#[derive(Default)]
struct Calls {
    positions: Mutex<Vec<i64>>,
    changed: Condvar,
    gate: Mutex<Option<(i64, bool)>>,
}

impl Calls {
    fn record(&self, position: i64) {
        self.positions.lock().unwrap().push(position);
        self.changed.notify_all();
    }

    fn wait_for(&self, position: i64) {
        let calls = self.positions.lock().unwrap();
        let (calls, result) = self
            .changed
            .wait_timeout_while(calls, std::time::Duration::from_secs(20), |calls| {
                !calls.contains(&position)
            })
            .unwrap();
        assert!(!result.timed_out() || calls.contains(&position));
    }

    fn snapshot(&self) -> Vec<i64> {
        self.positions.lock().unwrap().clone()
    }

    fn block(&self, position: i64) {
        *self.gate.lock().unwrap() = Some((position, true));
    }

    fn release_gate(&self, position: i64) {
        let mut gate = self.gate.lock().unwrap();
        if let Some((at, blocked)) = gate.as_mut() {
            if *at == position {
                *blocked = false;
            }
        }
        self.changed.notify_all();
    }
}

impl FrameSourceFactory for Factory {
    fn transport(&self) -> FrameTransport {
        FrameTransport::Planes
    }

    fn can_carry(&self, _source: &Source) -> std::result::Result<(), String> {
        Ok(())
    }

    fn open(&self, _source: &Source) -> SourceResult<OpenedFrameSource> {
        Ok(OpenedFrameSource {
            source: Box::new(SourceFrames(self.0.clone())),
            description: FrameSourceDesc::Planes(FrameDesc {
                size: (320, 240),
                layout: PlaneLayout::Nv12,
                color: ColorDesc {
                    primaries: Primaries::Bt709,
                    transfer: Transfer::Bt1886,
                    encoding: Encoding::YCbCr(Matrix::Bt709),
                    full_range: false,
                    bits: Some(8),
                    alpha: Alpha::Opaque,
                },
            }),
        })
    }
}

impl FrameSource for SourceFrames {
    fn frame_at_or_before(
        &mut self,
        source_us: i64,
        cancelled: &dyn Fn() -> bool,
    ) -> SourceResult<Option<SourceFrame>> {
        self.0.record(source_us);
        let gate = self.0.gate.lock().unwrap();
        if matches!(*gate, Some((at, true)) if at == source_us) {
            drop(
                self.0
                    .changed
                    .wait_while(
                        gate,
                        |gate| matches!(*gate, Some((at, true)) if at == source_us),
                    )
                    .unwrap(),
            );
        }
        if cancelled() {
            return Ok(None);
        }
        let pts_us = source_us.div_euclid(33_333) * 33_333;
        let y = if pts_us == 0 { 60 } else { 180 };
        let mut data = vec![y; 320 * 240];
        data.extend(std::iter::repeat_n(128, 320 * 240 / 2));
        Ok(Some(SourceFrame {
            pts_us,
            data: FrameData::Planes(Arc::new(data)),
        }))
    }
}

fn test_backend() -> Backend {
    test_backend_with_calls(Arc::new(Calls::default()))
}

fn test_backend_with_calls(calls: Arc<Calls>) -> Backend {
    Backend::new(Arc::new(Factory(calls)), crate::test_require_hw())
}

fn request(
    snapshot: Arc<Snapshot>,
    position_us: i64,
    next_position_us: Option<i64>,
) -> Request<Snapshot> {
    Request {
        snapshot,
        position_us,
        next_position_us,
    }
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn playing_render_uses_its_matching_ahead_frame_and_rejects_another_position() {
    let project = serde_json::from_str(include_str!("../../../video/tests/snapshot.json")).unwrap();
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mp4");
    let snapshot = Arc::new(crate::test_snapshot(&project, |_| Ok(file.into())));
    let calls = Arc::new(Calls::default());
    let backend = test_backend_with_calls(calls.clone());
    let mut budget = Budget::quote(&snapshot, &backend, 1).unwrap();
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        backend,
        OutputFormat::Rgba8,
    )
    .unwrap();

    let first = renderer
        .render(&request(snapshot.clone(), 0, Some(33_333)), || false)
        .unwrap()
        .unwrap();
    drop(first);
    calls.wait_for(33_333);
    assert_eq!(calls.snapshot(), vec![0, 33_333]);

    let next = renderer
        .render(&request(snapshot.clone(), 33_333, None), || false)
        .unwrap()
        .unwrap();
    assert_eq!(calls.snapshot(), vec![0, 33_333]);
    assert_eq!(next.selections[0].pts_us, 33_333);
    drop(next);
    drop(renderer);

    let other_calls = Arc::new(Calls::default());
    let other_backend = test_backend_with_calls(other_calls.clone());
    let mut other_budget = Budget::quote(&snapshot, &other_backend, 1).unwrap();
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut other_budget,
        None,
        other_backend,
        OutputFormat::Rgba8,
    )
    .unwrap();
    let before_different = renderer
        .render(&request(snapshot.clone(), 0, Some(33_333)), || false)
        .unwrap()
        .unwrap();
    drop(before_different);
    other_calls.wait_for(33_333);
    let different = renderer
        .render(&request(snapshot.clone(), 66_667, None), || false)
        .unwrap()
        .unwrap();
    assert_eq!(different.selections[0].pts_us, 66_666);
    assert_eq!(other_calls.snapshot(), vec![0, 33_333, 66_667]);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_request_without_a_next_position_does_not_decode_ahead() {
    let project = serde_json::from_str(include_str!("../../../video/tests/snapshot.json")).unwrap();
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mp4");
    let snapshot = Arc::new(crate::test_snapshot(&project, |_| Ok(file.into())));
    let calls = Arc::new(Calls::default());
    let backend = test_backend_with_calls(calls.clone());
    let mut budget = Budget::quote(&snapshot, &backend, 1).unwrap();
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        backend,
        OutputFormat::Rgba8,
    )
    .unwrap();
    let picture = renderer
        .render(&request(snapshot, 0, None), || false)
        .unwrap()
        .unwrap();
    drop(picture);
    renderer.retire(0).unwrap();
    assert_eq!(calls.snapshot(), vec![0]);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_retired_decoder_takes_its_ahead_frame_with_it() {
    let project = serde_json::from_str(include_str!("../../../video/tests/snapshot.json")).unwrap();
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mp4");
    let snapshot = Arc::new(crate::test_snapshot(&project, |_| Ok(file.into())));
    let calls = Arc::new(Calls::default());
    let backend = test_backend_with_calls(calls.clone());
    let mut budget = Budget::quote(&snapshot, &backend, 1).unwrap();
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        backend,
        OutputFormat::Rgba8,
    )
    .unwrap();
    let picture = renderer
        .render(&request(snapshot.clone(), 0, Some(33_333)), || false)
        .unwrap()
        .unwrap();
    drop(picture);
    calls.wait_for(33_333);
    renderer.retire(0).unwrap();
    assert!(renderer.ahead[0].is_none());

    // The decoder now in the slot is asked for the frame itself.
    let picture = renderer
        .render(&request(snapshot, 33_333, None), || false)
        .unwrap()
        .unwrap();
    assert_eq!(picture.selections[0].pts_us, 33_333);
    assert_eq!(calls.snapshot(), vec![0, 33_333, 33_333]);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_tripped_ahead_predicate_does_not_cancel_the_following_render() {
    let project = serde_json::from_str(include_str!("../../../video/tests/snapshot.json")).unwrap();
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mp4");
    let snapshot = Arc::new(crate::test_snapshot(&project, |_| Ok(file.into())));
    let calls = Arc::new(Calls::default());
    calls.block(33_333);
    let backend = test_backend_with_calls(calls.clone());
    let mut budget = Budget::quote(&snapshot, &backend, 1).unwrap();
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        backend,
        OutputFormat::Rgba8,
    )
    .unwrap();
    let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
    renderer
        .render(&request(snapshot.clone(), 0, Some(33_333)), {
            let cancelled = cancelled.clone();
            move || cancelled.load(std::sync::atomic::Ordering::Acquire)
        })
        .unwrap()
        .unwrap();
    calls.wait_for(33_333);
    cancelled.store(true, std::sync::atomic::Ordering::Release);
    calls.release_gate(33_333);

    let picture = renderer
        .render(&request(snapshot, 33_333, None), || false)
        .unwrap()
        .unwrap();
    assert_eq!(picture.selections[0].pts_us, 33_333);
    assert_eq!(calls.snapshot(), vec![0, 33_333, 33_333]);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn promoting_a_prepared_cut_finishes_old_slot_ahead_work_before_binding_the_new_clip() {
    let mut project: serde_json::Value =
        serde_json::from_str(include_str!("../../../video/tests/snapshot.json")).unwrap();
    let layers = project["compositions"]["timeline"]["tracks"][0]["layers"]
        .as_array_mut()
        .unwrap();
    let mut second = layers[0].clone();
    second["id"] = "middle".into();
    second["t_start_us"] = 500_000.into();
    second["t_end_us"] = 1_000_000.into();
    second["params"]["media"] = "middle".into();
    second["params"]["src_out_us"] = 500_000.into();
    layers.push(second);
    project["media_pool"]["middle"] = project["media_pool"]["bars"].clone();
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mp4");
    let snapshot = Arc::new(crate::test_snapshot(&project, |_| Ok(file.into())));
    let calls = Arc::new(Calls::default());
    let backend = test_backend_with_calls(calls.clone());
    let mut budget = Budget::quote(&snapshot, &backend, 2).unwrap();
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        backend,
        OutputFormat::Rgba8,
    )
    .unwrap();

    let before_cut = renderer
        .render(&request(snapshot.clone(), 433_333, Some(466_667)), || false)
        .unwrap()
        .unwrap();
    drop(before_cut);
    calls.wait_for(466_667);
    let cut_index = snapshot
        .clips()
        .iter()
        .position(|clip| clip.id == "middle")
        .unwrap();
    let mut preparation = renderer
        .prepare_cut(
            cut_index,
            Budget {
                workers: 1,
                decoders: 1,
                pixels: 320 * 240,
                texture_bytes: 320 * 240 * RGBA8_BYTES,
            },
        )
        .unwrap()
        .unwrap();
    let cut = request(snapshot.clone(), 500_000, None);
    assert!(renderer.promote(&cut, &mut preparation).unwrap());
    assert!(renderer.ahead[0].is_none());

    let picture = renderer.render(&cut, || false).unwrap().unwrap();
    assert_eq!(picture.selections[0].id, "middle");
    assert_eq!(picture.selections[0].pts_us, 0);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_repeated_picture_is_neither_uploaded_nor_converted_again() {
    let project = serde_json::from_str(include_str!("../../../video/tests/snapshot.json")).unwrap();
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mp4");
    let snapshot = Arc::new(crate::test_snapshot(&project, |_| Ok(file.into())));
    let backend = test_backend();
    let mut budget = Budget::quote(&snapshot, &backend, 1).unwrap();
    let output = OutputFormat::Rgba8;
    let mut renderer =
        Renderer::open(snapshot.clone(), &mut budget, None, backend, output).unwrap();
    let session = Session::new(snapshot.clone(), snapshot.grid());
    let pixels = |renderer: &mut Renderer<'_>, us| {
        let picture = renderer.render(&session.inspect(us), || false);
        picture.unwrap().unwrap().read_rgba().unwrap()
    };
    let first = pixels(&mut renderer, 0);

    // Anything that converts the picture again would paint over this.
    let planes = vec![0; first.len() / 4 * 3 / 2];
    match &renderer.bindings[0].as_ref().unwrap().upload {
        Upload::Copy(input) => renderer.gpu.upload(input, &planes).unwrap(),
        #[cfg(windows)]
        Upload::Shared(_) => unreachable!(),
    }
    let marked = pixels(&mut renderer, 0);
    assert!(marked != first);
    assert!(pixels(&mut renderer, 33_333) != marked);
    assert!(pixels(&mut renderer, 0) == first);
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn a_picture_describes_what_its_texture_and_readback_hold() {
    let project = serde_json::from_str(include_str!("../../../video/tests/snapshot.json")).unwrap();
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/media/tiny.mp4");
    let snapshot = Arc::new(crate::test_snapshot(&project, |_| Ok(file.into())));
    let session = Session::new(snapshot.clone(), snapshot.grid());

    for (output, color, texture) in [
        (
            OutputFormat::Rgba8,
            ColorDesc::RGBA8_PREMULTIPLIED,
            wgpu::TextureFormat::Rgba8Unorm,
        ),
        (
            OutputFormat::Working,
            ColorDesc::WORKING,
            wgpu::TextureFormat::Rgba16Float,
        ),
    ] {
        let backend = test_backend();
        let mut budget = Budget::quote(&snapshot, &backend, 1).unwrap();
        let mut renderer =
            Renderer::open(snapshot.clone(), &mut budget, None, backend, output).unwrap();
        let picture = renderer
            .render(&session.inspect(0), || false)
            .unwrap()
            .unwrap();
        let (w, h) = picture.size();
        assert_eq!((w, h), snapshot.size());
        assert_eq!(picture.format(), output);
        assert_eq!(picture.color(), color);
        assert_eq!(picture.texture().format(), texture);
        assert_eq!(
            (picture.texture().width(), picture.texture().height()),
            (w, h)
        );
        let samples = match output {
            OutputFormat::Rgba8 => picture.read_rgba().unwrap().len(),
            OutputFormat::Working => picture.read_working().unwrap().len(),
        };
        assert_eq!(samples, w as usize * h as usize * 4);
    }
}
