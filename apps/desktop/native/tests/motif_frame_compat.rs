//! The addon's codec is private. Compile its actual sources as one test crate.
#![allow(dead_code)]
#[path = "../src/motif_alpha.rs"]
mod motif_alpha;
#[path = "../src/motif_error.rs"]
mod motif_error;
#[path = "../src/motif_frame.rs"]
mod motif_frame;
#[path = "../src/motif_limits.rs"]
mod motif_limits;
#[path = "../src/motif_runtime.rs"]
mod motif_runtime;

#[test]
fn both_writers_match_both_readers_at_every_scale() {
    use weftcut_motif_frame as codec;
    assert_eq!(codec::MAX_DIMENSION, motif_limits::MAX_DIMENSION);
    assert_eq!(
        codec::MAX_FRAME_BYTES,
        motif_limits::MAX_FRAME_BYTES as usize
    );
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("0.wfrm");
    for (w, h) in [
        (1, 1),
        (3, 5),
        (11, 9),
        (17, 32),
        (19, 33),
        (21, 63),
        (5, 101),
    ] {
        let pixels: Vec<_> = (0..w * h)
            .flat_map(|i: u32| {
                let [r, g, b, a] = i.wrapping_mul(2654435761).to_le_bytes();
                [r, g, b, if i % 7 == 0 { 0 } else { a }]
            })
            .collect();
        let shipped = motif_frame::encode(w, h, &pixels).unwrap();
        let new = codec::encode((w, h), &pixels).unwrap();
        for div in [1, 2, 4] {
            std::fs::write(&path, &shipped).unwrap();
            let (width, height, expected, _) =
                motif_frame::read_scaled(path.to_str().unwrap(), div).unwrap();
            assert_eq!(
                codec::read_scaled(&shipped[..], (w, h), div, || false).unwrap(),
                expected
            );
            std::fs::write(&path, &new).unwrap();
            let (x, y, actual, _) = motif_frame::read_scaled(path.to_str().unwrap(), div).unwrap();
            assert_eq!((x, y, actual), (width, height, expected));
        }
    }
}
