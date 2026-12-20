use crate::video::{
    Backend, Budget, FrameData, FrameSource, FrameSourceDesc, FrameSourceFactory, FrameTransport,
    OpenedFrameSource, OutputFormat, Renderer, SourceFrame, SourceResult,
};
use std::sync::Arc;
use weftcut_color::{Alpha, ColorChain, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_playback::Session;
use weftcut_video::{FrameDesc, PlaneLayout, Source};

struct MemoryFactory {
    description: FrameDesc,
    planes: Arc<Vec<u8>>,
}

struct MemorySource {
    planes: Arc<Vec<u8>>,
}

impl FrameSourceFactory for MemoryFactory {
    fn transport(&self) -> FrameTransport {
        FrameTransport::Planes
    }

    fn can_carry(&self, _source: &Source) -> Result<(), String> {
        Ok(())
    }

    fn open(&self, _source: &Source) -> SourceResult<OpenedFrameSource> {
        Ok(OpenedFrameSource {
            source: Box::new(MemorySource {
                planes: self.planes.clone(),
            }),
            description: FrameSourceDesc::Planes(self.description),
        })
    }
}

impl FrameSource for MemorySource {
    fn frame_at_or_before(
        &mut self,
        _source_us: i64,
        cancelled: &dyn Fn() -> bool,
    ) -> SourceResult<Option<SourceFrame>> {
        if cancelled() {
            return Ok(None);
        }
        Ok(Some(SourceFrame {
            pts_us: 0,
            data: FrameData::Planes(self.planes.clone()),
        }))
    }
}

fn half_to_f64(bits: u16) -> f64 {
    let sign = if bits >> 15 == 0 { 1. } else { -1. };
    let fraction = f64::from(bits & 0x3ff) / 1024.;
    match i32::from(bits >> 10 & 0x1f) {
        0 => sign * fraction * 2f64.powi(-14),
        exponent => sign * (1. + fraction) * 2f64.powi(exponent - 15),
    }
}

fn render(full_range: bool, planes: Arc<Vec<u8>>) -> Vec<u16> {
    let project = serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    let snapshot = Arc::new(crate::test_snapshot(&project, |_| {
        Ok("never-opened.mp4".into())
    }));
    let description = FrameDesc {
        size: snapshot.size(),
        layout: PlaneLayout::Nv12,
        color: ColorDesc {
            primaries: Primaries::Bt709,
            transfer: Transfer::Bt1886,
            encoding: Encoding::YCbCr(Matrix::Bt709),
            full_range,
            bits: Some(8),
            alpha: Alpha::Opaque,
        },
    };
    let factory = Arc::new(MemoryFactory {
        description,
        planes,
    });
    let backend = Backend::new(factory, crate::test_require_hw());
    let mut budget = Budget::quote(&snapshot, &backend, 1).unwrap();
    let mut renderer = Renderer::open(
        snapshot.clone(),
        &mut budget,
        None,
        backend,
        OutputFormat::Working,
    )
    .unwrap();
    let session = Session::new(snapshot.clone(), snapshot.grid());
    renderer
        .render(&session.inspect(0), || false)
        .unwrap()
        .unwrap()
        .read_working()
        .unwrap()
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn an_in_memory_source_supplies_its_own_frame_description() {
    const WIDTH: usize = 320;
    const HEIGHT: usize = 240;
    const Y: u8 = 50;
    const U: u8 = 90;
    const V: u8 = 170;
    let planes = Arc::new(
        std::iter::repeat_n(Y, WIDTH * HEIGHT)
            .chain(std::iter::repeat_n([U, V], WIDTH * HEIGHT / 4).flatten())
            .collect::<Vec<_>>(),
    );
    let limited = render(false, planes.clone());
    let full = render(true, planes.clone());
    assert_ne!(&limited[..4], &full[..4]);

    for (is_full, actual) in [(false, &limited), (true, &full)] {
        let desc = ColorDesc {
            primaries: Primaries::Bt709,
            transfer: Transfer::Bt1886,
            encoding: Encoding::YCbCr(Matrix::Bt709),
            full_range: is_full,
            bits: Some(8),
            alpha: Alpha::Opaque,
        };
        let expected = ColorChain::new(desc, ColorDesc::WORKING)
            .unwrap()
            .evaluate([f64::from(Y), f64::from(U), f64::from(V), 1.]);
        let (pixels, _) = actual.as_chunks::<4>();
        for pixel in pixels {
            for (got, want) in pixel.iter().zip(expected) {
                assert!((half_to_f64(*got) - want).abs() < 0.001);
            }
        }
        assert!(pixels.iter().all(|pixel| pixel[3] == 0x3c00));
    }
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn opening_a_source_with_a_different_size_is_refused() {
    let project = serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    let snapshot = Arc::new(crate::test_snapshot(&project, |_| {
        Ok("never-opened.mp4".into())
    }));
    let description = FrameDesc {
        size: (snapshot.size().0 - 2, snapshot.size().1),
        layout: PlaneLayout::Nv12,
        color: ColorDesc {
            primaries: Primaries::Bt709,
            transfer: Transfer::Bt1886,
            encoding: Encoding::YCbCr(Matrix::Bt709),
            full_range: false,
            bits: Some(8),
            alpha: Alpha::Opaque,
        },
    };
    let backend = Backend::new(
        Arc::new(MemoryFactory {
            description,
            planes: Arc::new(Vec::new()),
        }),
        crate::test_require_hw(),
    );
    let mut budget = Budget::quote(&snapshot, &backend, 1).unwrap();
    let error = Renderer::open(snapshot, &mut budget, None, backend, OutputFormat::Working)
        .err()
        .unwrap();
    assert_eq!(error.to_string(), "decoder size differs from admission");
}
