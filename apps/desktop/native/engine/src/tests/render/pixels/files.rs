use super::*;
use std::path::Path;
use weftcut_video::compositor::{StillError, StillFailure};

fn refusal(path: &Path, reason: StillError) -> EndReason {
    EndReason::Refused(Refusal::Still(StillFailure {
        path: path.into(),
        reason,
    }))
}

// Insert after IHDR so the image payload stays identical across declarations.
fn tagged(png: &[u8], kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut chunk = Vec::from(*kind);
    chunk.extend(data);
    let mut crc = !0u32;
    for &byte in &chunk {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = if crc & 1 == 0 {
                crc >> 1
            } else {
                (crc >> 1) ^ 0xedb88320
            };
        }
    }
    [
        &png[..33],
        &u32::try_from(data.len()).unwrap().to_be_bytes(),
        &chunk,
        &(!crc).to_be_bytes(),
        &png[33..],
    ]
    .concat()
}

#[test]
fn still_declarations_are_checked_before_drawing_supported_pixels() {
    use image::ImageEncoder;
    let files = Stills::new();
    let mut s = tile(&files);
    let path = files.0.join("tile.png");
    let png = std::fs::read(&path).unwrap();
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
        .write_image(&[255; 192], 8, 8, image::ExtendedColorType::Rgb8)
        .unwrap();
    let sof = jpeg.windows(2).position(|w| w == [255, 0xc0]).unwrap();
    let frame = |marker, precision, components| {
        let mut data = jpeg.clone();
        data[sof + 1] = marker;
        data[sof + 4] = precision;
        data[sof + 9] = components;
        data
    };
    assert_eq!(&jpeg[2..4], &[255, 0xe0]);
    let rest = 4 + usize::from(u16::from_be_bytes([jpeg[4], jpeg[5]]));
    let adobe = [
        &jpeg[..2],
        b"\xff\xee\0\x0eAdobe\0d\0\0\0\0\x01",
        &jpeg[rest..],
    ]
    .concat();
    let xy: Vec<u8> = [31270u32, 32900, 64000, 33000, 30000, 60000, 15000, 6000]
        .into_iter()
        .flat_map(u32::to_be_bytes)
        .collect();
    let gamma = tagged(&png, b"gAMA", &45455u32.to_be_bytes());
    let run = Run::new();
    let stage = |s: &SceneDescription| Stage {
        snapshot: Snapshot::new(s).unwrap(),
        ..layers(&[80])
    };
    for (name, bytes) in [
        ("sRGB", tagged(&png, b"sRGB", &[3])),
        ("gAMA and cHRM", tagged(&gamma, b"cHRM", &xy)),
        ("cICP", tagged(&png, b"cICP", &[1, 13, 0, 1])),
        ("APP0", jpeg.clone()),
        ("APP14", adobe),
    ] {
        std::fs::write(&path, bytes).unwrap();
        let mut h = run.c.stage(stage(&s)).ok().unwrap();
        let _ = h.observations.observe(sample(1));
        let picture = recv(&run.events);
        assert!(
            picture.is_ok_and(|p| p.bytes.len() == 64 && p.bytes.iter().all(|v| *v >= 254)),
            "{name}"
        );
        h.control.park().unwrap();
        assert_eq!(run.end().counters.decoder.stills_decoded, 1);
    }
    files.add(&mut s, "other", RgbaImage::new(4, 4));
    s.compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .insert(0, track(still("other", 0., 1.)));
    let mut broken = png.clone();
    let idat = broken.windows(4).position(|w| w == b"IDAT").unwrap();
    broken[idat + 4] ^= 255;
    use StillError::*;
    for (name, bytes, reason) in [
        (
            "acTL",
            tagged(&png, b"acTL", &[0, 0, 0, 2, 0, 0, 0, 0]),
            Format,
        ),
        ("eXIf", tagged(&png, b"eXIf", &[0; 8]), Colour),
        ("mDCV", tagged(&png, b"mDCV", &[0; 24]), Colour),
        ("cLLI", tagged(&png, b"cLLI", &[0; 8]), Colour),
        (
            "gAMA",
            tagged(&png, b"gAMA", &100000u32.to_be_bytes()),
            Colour,
        ),
        ("cHRM", tagged(&png, b"cHRM", &[0; 32]), Colour),
        ("cICP", tagged(&png, b"cICP", &[9, 16, 0, 1]), Colour),
        ("precision", frame(0xc0, 12, 3), Precision),
        ("components", frame(0xc0, 8, 4), Colour),
        ("arithmetic frame", frame(0xc9, 12, 3), Precision),
        ("corrupt pixels", broken, Decode),
        ("truncated", png[..40].to_vec(), Decode),
        (
            "extent",
            std::fs::read(files.0.join("other.png")).unwrap(),
            Extent,
        ),
    ] {
        std::fs::write(&path, bytes).unwrap();
        let mut h = run.c.stage(stage(&s)).ok().unwrap();
        let _ = h.observations.observe(sample(1));
        assert_eq!(
            recv(&run.events).err().map(|e| e.reason),
            Some(refusal(&path, reason)),
            "{name}"
        );
    }
    run.stop();
}

#[test]
fn cancellation_after_a_match_prevents_the_next_metadata_read() {
    use weftcut_video::compositor::StillEvent;
    let files = Stills::new();
    let mut scene = tile(&files);
    let mut first = surface_for(&candidate(tile(&files), OutputFormat::Rgba8));
    scene.media.insert(
        "absent".into(),
        MediaSource::Still(StillSource {
            path: files.0.join("absent.png"),
            extent: SIZE,
        }),
    );
    scene
        .compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .push(track(still("absent", 0., 1.)));
    let flag = std::cell::Cell::new(false);
    let result = first.graphics.configure_scene(
        &candidate(scene, OutputFormat::Rgba8),
        Clock::manual().0,
        first.gpu.take_stills(LIMIT).unwrap(),
        || flag.get(),
        |event| flag.set(event == StillEvent::Reused),
    );
    assert!(flag.get());
    assert!(matches!(result, Ok(None)));
}

#[test]
fn cancellation_at_the_last_decode_precedes_pipeline_setup() {
    use weftcut_video::compositor::{Compositor, StillEvent};
    let files = Stills::new();
    let stage = candidate(tile(&files), OutputFormat::Working);
    let surface = surface_for(&layers(&[80]));
    let gpu = &surface.gpu;
    let flag = std::cell::Cell::new(false);
    // This RGBA8 pipeline would be refused if setup crossed the gate.
    let result = Compositor::new(
        (gpu.device(), gpu.queue()),
        stage.output,
        Some(gpu.pipeline()),
        &stage.snapshot,
        Default::default(),
        || flag.get(),
        |event| flag.set(event == StillEvent::Decoded),
    );
    assert!(flag.get());
    assert!(matches!(result, Ok(None)));
}

#[test]
fn cancellation_at_the_first_upload_stops_the_next_conversion() {
    use std::sync::atomic::AtomicBool;
    let files = Stills::new();
    let mut scene = tile(&files);
    files.add(&mut scene, "second", RgbaImage::new(4, 4));
    scene
        .compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .push(track(still("second", 0., 1.)));
    let surface = surface_for(&layers(&[80]));
    let gpu = &surface.gpu;
    gpu.device()
        .poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(LIMIT),
        })
        .unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let flag = cancelled.clone();
    // With the queue drained, the first upload's submit dispatches the callback.
    gpu.queue()
        .on_submitted_work_done(move || flag.store(true, Ordering::Release));
    let result = surface.graphics.configure_scene(
        &candidate(scene, OutputFormat::Rgba8),
        Clock::manual().0,
        Default::default(),
        || cancelled.load(Ordering::Acquire),
        |_| {},
    );
    assert!(cancelled.load(Ordering::Acquire));
    assert!(matches!(result, Ok(None)));
}

#[test]
fn cancelled_configuration_closes_inherited_cursors_without_starting_owners() {
    let files = Stills::new();
    let run = Run::new();
    let (owners, life) = mpsc::channel();
    run.bell.owner_life.set(owners).unwrap();
    let _old = run.start(layers(&[80]));
    run.picture();
    assert!(recv(&life).1);
    run.calls.try_iter().for_each(drop);
    let mut next = description(nv12(), &[(80, 0, PERIOD), (90, 0, PERIOD)]);
    files.add(&mut next, "tile", RgbaImage::new(4, 4));
    next.compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .push(track(still("tile", 0., 1.)));
    let (tx, rx) = mpsc::channel();
    run.bell.still_decoded.set(tx).unwrap();
    let h = run
        .c
        .stage(candidate(next, OutputFormat::Rgba8))
        .ok()
        .unwrap();
    let go = recv(&rx);
    h.control.park().unwrap();
    go.send(()).unwrap();
    assert_eq!(run.end().counters.credits_transferred, 1);
    let end = run.end();
    assert_eq!(end.reason, EndReason::Parked);
    assert!(end.secondary.is_empty(), "{:?}", end.secondary);
    assert_eq!(
        (end.counters.credits_retained, end.counters.credits_retired),
        (1, 1)
    );
    assert_eq!(
        (end.counters.decoder.opens, end.counters.decoder.closes),
        (0, 1)
    );
    assert_eq!(
        life.try_iter()
            .map(|(_, started)| started)
            .collect::<Vec<_>>(),
        [false]
    );
    assert_eq!(
        run.calls.try_iter().map(|(c, _, _)| c).collect::<Vec<_>>(),
        [Call::Drop]
    );
    run.stop();
}
