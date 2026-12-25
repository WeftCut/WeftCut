//! WCMFRM03 straight-alpha RGBA8 frames (ADR 0078, ADR 0154).
use std::io::{self, Read};
use zstd::zstd_safe::{compress_bound, find_frame_compressed_size, CParameter};

pub const MAX_DIMENSION: u32 = 8192;
pub const MAX_FRAME_BYTES: usize = MAX_DIMENSION as usize * MAX_DIMENSION as usize * 4;
const MAGIC: &[u8; 8] = b"WCMFRM03";
const BANDS: u32 = 8;
type Size = (u32, u32);

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

pub fn byte_len((w, h): Size) -> io::Result<usize> {
    if w.min(h) == 0 || w.max(h) > MAX_DIMENSION {
        return Err(invalid());
    }
    Ok((w * h * 4) as usize)
}

// Each band starts on a complete box at either reduced resolution.
fn band_rows(h: u32) -> u32 {
    h.div_ceil(BANDS).next_multiple_of(4)
}

pub fn encode(size: Size, rgba: &[u8]) -> io::Result<Vec<u8>> {
    if byte_len(size)? != rgba.len() {
        return Err(invalid());
    }
    let (w, h) = size;
    let rows = band_rows(h);
    let count = h.div_ceil(rows);
    let mut bytes = MAGIC.to_vec();
    for n in [w, h, count] {
        bytes.extend(n.to_le_bytes());
    }
    bytes.resize(20 + 4 * count as usize, 0);
    let mut compressor = zstd::bulk::Compressor::new(1)?;
    compressor.set_parameter(CParameter::ChecksumFlag(true))?;
    for (i, band) in rgba.chunks((rows * w * 4) as usize).enumerate() {
        let compressed = compressor.compress(band)?;
        let at = 20 + i * 4;
        bytes[at..at + 4].copy_from_slice(&(compressed.len() as u32).to_le_bytes());
        bytes.extend(compressed);
    }
    Ok(bytes)
}

pub fn read(input: impl Read, size: Size) -> io::Result<Vec<u8>> {
    read_scaled(input, size, 1, || false)
}

/// Verify the original dimensions before allocating even when they round
/// to the same reduced size. Cancellation releases scratch between bands.
pub fn read_scaled(
    mut input: impl Read,
    size: Size,
    div: u32,
    cancelled: impl Fn() -> bool,
) -> io::Result<Vec<u8>> {
    byte_len(size)?;
    let (w, h) = size;
    let rows = band_rows(h);
    let count = h.div_ceil(rows) as usize;
    let mut header = [0; 20];
    input.read_exact(&mut header)?;
    if &header[..8] != MAGIC
        || header[8..12] != w.to_le_bytes()
        || header[12..16] != h.to_le_bytes()
        || header[16..] != (count as u32).to_le_bytes()
        || !matches!(div, 1 | 2 | 4)
    {
        return Err(invalid());
    }
    let mut lengths = [[0; 4]; BANDS as usize];
    for field in &mut lengths[..count] {
        input.read_exact(field)?;
    }
    let width = w.div_ceil(div);
    let mut output = vec![0; byte_len((width, h.div_ceil(div)))?];
    let mut encoded = Vec::new();
    let mut scratch = Vec::new();
    let mut decoder = zstd::bulk::Decompressor::new()?;
    for (i, dest) in output
        .chunks_mut((width * (rows / div) * 4) as usize)
        .enumerate()
    {
        if cancelled() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let lines = rows.min(h - i as u32 * rows);
        let len = (lines * w * 4) as usize;
        let n = u32::from_le_bytes(lengths[i]) as usize;
        if n > compress_bound(len) {
            return Err(invalid());
        }
        encoded.resize(n, 0);
        input.read_exact(&mut encoded)?;
        // RFC 8878 §3.1.1.1.1. A second frame would escape this flag check.
        if !matches!(encoded.as_slice(), [0x28,0xb5,0x2f,0xfd,flag,..] if flag & 4 != 0)
            || find_frame_compressed_size(&encoded) != Ok(n)
        {
            return Err(invalid());
        }
        let raw = if div == 1 {
            &mut *dest
        } else {
            scratch.resize(len, 0);
            &mut scratch[..]
        };
        if decoder.decompress_to_buffer(&encoded, raw)? != len {
            return Err(invalid());
        }
        if div != 1 {
            scale_into(&scratch, w, lines, div, dest);
        }
    }
    if input.read(&mut [0])? != 0 {
        return Err(invalid());
    }
    Ok(output)
}

fn scale_into(rgba: &[u8], w: u32, h: u32, div: u32, out: &mut [u8]) {
    let ow = w.div_ceil(div) as usize;
    let (w, h, d, stride) = (w as usize, h as usize, div as usize, w as usize * 4);
    for (y, row) in out.chunks_exact_mut(ow * 4).enumerate() {
        let lines = &rgba[y * d * stride..((y + 1) * d).min(h) * stride];
        let covered = lines.len() / stride;
        for (x, px) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let (x0, x1) = (x * d, ((x + 1) * d).min(w));
            let n = ((x1 - x0) * covered) as u32;
            let (mut a, mut r, mut g, mut b) = (0u32, 0u32, 0u32, 0u32);
            for line in lines.chunks_exact(stride) {
                for s in line[x0 * 4..x1 * 4].as_chunks::<4>().0 {
                    let alpha = u32::from(s[3]);
                    a += alpha;
                    r += u32::from(s[0]) * alpha;
                    g += u32::from(s[1]) * alpha;
                    b += u32::from(s[2]) * alpha;
                }
            }
            let colour = |c: u32| {
                if a == 0 {
                    0
                } else {
                    ((2 * c + a) / (2 * a)) as u8
                }
            };
            *px = [
                colour(r),
                colour(g),
                colour(b),
                ((2 * a + n) / (2 * n)) as u8,
            ];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn straight_alpha_rounds_half_up_and_partial_boxes_use_only_covered_pixels() {
        let pixels = [
            255, 0, 10, 255, 0, 255, 0, 0, 20, 30, 40, 51, 0, 0, 20, 255, 0, 0, 0, 0, 40, 50, 60,
            102,
        ];
        let bytes = encode((3, 2), &pixels).unwrap();
        assert_eq!(read(&bytes[..], (3, 2)).unwrap(), pixels);
        assert_eq!(
            read_scaled(&bytes[..], (3, 2), 2, || false).unwrap(),
            [128, 0, 15, 128, 33, 43, 53, 77]
        );
        assert_eq!(
            read_scaled(&bytes[..], (3, 2), 4, || false).unwrap(),
            [106, 10, 24, 111]
        );
        let empty = encode((1, 1), &[7, 8, 9, 0]).unwrap();
        assert_eq!(
            read_scaled(&empty[..], (1, 1), 2, || false).unwrap(),
            [0; 4]
        );
    }

    #[test]
    fn layout_and_checksums_cover_each_band() {
        for (w, h) in [(1, 1), (11, 7), (13, 29), (17, 35), (5, 1080)] {
            let size = (w, h);
            let pixels: Vec<_> = (0..w * h * 4).map(|i| (i * 31) as u8).collect();
            let file = encode(size, &pixels).unwrap();
            assert_eq!(&file[..8], b"WCMFRM03");
            assert_eq!(read(&file[..], size).unwrap(), pixels);
            let rows = h.div_ceil(32) * 4;
            let count = h.div_ceil(rows) as usize;
            assert_eq!(file[16] as usize, count);
            let mut end = 20 + 4 * count;
            for len in file[20..end].as_chunks::<4>().0 {
                assert_ne!(file[end + 4] & 4, 0);
                end += u32::from_le_bytes(*len) as usize;
                let mut bad = file.clone();
                bad[end - 1] ^= 1;
                assert!(read(&bad[..], size).is_err());
            }
            for at in [0, 8, 12, 16, 20] {
                let mut bad = file.clone();
                bad[at] ^= 1;
                assert!(read(&bad[..], size).is_err());
            }
            assert!(read(&file[..end - 1], size).is_err());
            let mut tail = file;
            tail.push(0);
            assert!(read(&tail[..], size).is_err());
        }
    }

    #[test]
    fn require_one_checked_frame_of_exact_length() {
        let file = encode((1, 1), &[1; 4]).unwrap();
        let checked = &file[24..];
        let unchecked = zstd::bulk::compress(&[1; 4], 1).unwrap();

        let empty = zstd::bulk::compress(&[], 1).unwrap();
        let mut compressor = zstd::bulk::Compressor::new(1).unwrap();
        compressor
            .set_parameter(CParameter::ChecksumFlag(true))
            .unwrap();
        for payload in [
            unchecked,
            [checked, &empty].concat(),
            compressor.compress(&[1; 3]).unwrap(),
            compressor.compress(&[1; 5]).unwrap(),
        ] {
            let mut bad = file[..20].to_vec();
            bad.extend((payload.len() as u32).to_le_bytes());
            bad.extend(payload);
            assert!(read(&bad[..], (1, 1)).is_err());
        }
    }

    #[test]
    fn oversized_band_is_rejected_before_reading_the_payload() {
        let mut file = encode((1, 1), &[1; 4]).unwrap();
        file[20..24].copy_from_slice(&((compress_bound(4) + 1) as u32).to_le_bytes());
        let mut input = &file[..];
        assert!(read(&mut input, (1, 1)).is_err());
        assert_eq!(input, &file[24..]);
    }

    #[test]
    fn limits_and_cancellation() {
        assert_eq!(
            byte_len((MAX_DIMENSION, MAX_DIMENSION)).unwrap(),
            MAX_FRAME_BYTES
        );
        for bad in [
            (0, 1),
            (1, 0),
            (MAX_DIMENSION + 1, 1),
            (1, MAX_DIMENSION + 1),
        ] {
            assert!(byte_len(bad).is_err());
        }
        assert!(encode((1, 1), &[1; 5]).is_err());
        let file = encode((3, 9), &[1; 108]).unwrap();
        for d in [0, 3, 8] {
            assert!(read_scaled(&file[..], (3, 9), d, || false).is_err());
        }
        let count = std::cell::Cell::new(0);
        let err = read_scaled(&file[..], (3, 9), 4, || {
            count.set(count.get() + 1);
            count.get() == 2
        })
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::Interrupted);
    }
}
