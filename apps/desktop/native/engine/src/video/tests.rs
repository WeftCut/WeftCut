use super::*;
use crate::video::frame_source::{OpenedFrameSource, SourceResult};
use std::sync::Arc;
use weftcut_color::{Alpha, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_playback::Session;
use weftcut_video::{FrameDesc, PlaneLayout, Source};

struct Factory;
struct SourceFrames;

impl FrameSourceFactory for Factory {
    fn transport(&self) -> FrameTransport {
        FrameTransport::Planes
    }

    fn open(&self, _source: &Source) -> SourceResult<OpenedFrameSource> {
        Ok(OpenedFrameSource {
            source: Box::new(SourceFrames),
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
    Backend::new(Arc::new(Factory), crate::test_require_hw())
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
