//! A labelled contact sheet of source frames: every shot's frames in one
//! image, for `analyze_clips { sheet: true }` (up to 12 sources) and
//! `analyze_composition_shots { sheet: true }` (the sources a composition
//! shows). Cells are read through the per-frame cache
//! `media://{id}/frame/{src_us}` uses, so a sheet and a later single-frame
//! read cost one extract.
//! The layout matches the other contact sheets (`render_frames`,
//! `preview_motif`): at most four columns, the label in a strip above each
//! picture, never over it.

use anyhow::{Context, Result};
use image::{imageops, Rgb, RgbImage};

use crate::cache::CacheLayout;
use crate::state::MediaItem;

/// Cells on one sheet. Past this an agent pages with `sheet_from`; at four
/// columns of 320 px the sheet stays under the size image-reading models
/// downscale.
pub const SHEET_MAX_CELLS: usize = 24;
pub const SHEET_MAX_COLUMNS: u32 = 4;
const CELL_WIDTH: u32 = 320;
const LABEL_PX: u32 = 26;
const BACKGROUND: Rgb<u8> = Rgb([30, 30, 30]);

/// One cell: the source frame to show and the text above it.
pub struct Cell<'a> {
    pub media: &'a MediaItem,
    pub src_us: i64,
    pub label: String,
}

pub struct Sheet {
    pub jpeg: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub columns: u32,
}

/// Extract (or reuse) each cell's frame and lay them out as one JPEG.
pub async fn compose(cache: &CacheLayout, cells: &[Cell<'_>]) -> Result<Sheet> {
    anyhow::ensure!(!cells.is_empty(), "a sheet needs at least one cell");
    anyhow::ensure!(
        cells.len() <= SHEET_MAX_CELLS,
        "a sheet holds at most {SHEET_MAX_CELLS} cells, not {}",
        cells.len()
    );
    let mut frames = Vec::with_capacity(cells.len());
    for cell in cells {
        let path = super::extract_frame(cache, cell.media, cell.src_us).await?;
        let bytes = tokio::fs::read(&path)
            .await
            .with_context(|| format!("read frame {}", path.display()))?;
        let frame = image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg)
            .with_context(|| format!("decode frame {}", path.display()))?
            .to_rgb8();
        frames.push((frame, cell.label.as_str()));
    }
    let sheet = assemble(&frames);
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 85)
        .encode_image(&sheet)
        .context("encode sheet")?;
    Ok(Sheet {
        jpeg,
        width: sheet.width(),
        height: sheet.height(),
        columns: columns(frames.len()),
    })
}

fn columns(count: usize) -> u32 {
    (count as u32).clamp(1, SHEET_MAX_COLUMNS)
}

/// Lay frames out in rows of up to four under their label strips. The cell
/// takes the first frame's aspect at the cell width; a frame of another aspect
/// is fitted inside it, centred, never stretched.
fn assemble(frames: &[(RgbImage, &str)]) -> RgbImage {
    let (fw, fh) = frames[0].0.dimensions();
    let cell_h = ((u64::from(fh) * u64::from(CELL_WIDTH)) / u64::from(fw.max(1))).max(1) as u32;
    let cols = columns(frames.len());
    let rows = (frames.len() as u32).div_ceil(cols);
    let mut sheet = RgbImage::from_pixel(cols * CELL_WIDTH, rows * (cell_h + LABEL_PX), BACKGROUND);
    for (i, (frame, label)) in frames.iter().enumerate() {
        let x = (i as u32 % cols) * CELL_WIDTH;
        let y = (i as u32 / cols) * (cell_h + LABEL_PX);
        draw_label(&mut sheet, label, x + 8, y + 6, x + CELL_WIDTH);
        let (w, h) = fit(frame.dimensions(), (CELL_WIDTH, cell_h));
        let scaled = imageops::resize(frame, w, h, imageops::FilterType::Triangle);
        let (ox, oy) = ((CELL_WIDTH - w) / 2, (cell_h - h) / 2);
        imageops::replace(
            &mut sheet,
            &scaled,
            i64::from(x + ox),
            i64::from(y + LABEL_PX + oy),
        );
    }
    sheet
}

/// The largest size of `frame`'s aspect inside `cell`.
fn fit((fw, fh): (u32, u32), (cw, ch): (u32, u32)) -> (u32, u32) {
    let (fw, fh) = (u64::from(fw.max(1)), u64::from(fh.max(1)));
    let (cw, ch) = (u64::from(cw), u64::from(ch));
    if fw * ch >= fh * cw {
        (cw as u32, ((fh * cw) / fw).clamp(1, ch) as u32)
    } else {
        (((fw * ch) / fh).clamp(1, cw) as u32, ch as u32)
    }
}

/// A 5×7 face, the same as `preview_motif`'s sheet (`main/mcp/motifSheet.ts`),
/// plus the marks a shot label needs.
fn glyph(ch: char) -> [u8; 7] {
    match ch {
        '0' => [14, 17, 19, 21, 25, 17, 14],
        '1' => [4, 12, 4, 4, 4, 4, 14],
        '2' => [14, 17, 1, 2, 4, 8, 31],
        '3' => [30, 1, 1, 14, 1, 1, 30],
        '4' => [2, 6, 10, 18, 31, 2, 2],
        '5' => [31, 16, 30, 1, 1, 17, 14],
        '6' => [6, 8, 16, 30, 17, 17, 14],
        '7' => [31, 1, 2, 4, 8, 8, 8],
        '8' => [14, 17, 17, 14, 17, 17, 14],
        '9' => [14, 17, 17, 15, 1, 2, 12],
        '.' => [0, 0, 0, 0, 0, 12, 12],
        's' => [0, 0, 15, 16, 14, 1, 30],
        '-' => [0, 0, 0, 31, 0, 0, 0],
        '+' => [0, 4, 4, 31, 4, 4, 0],
        '#' => [10, 10, 31, 10, 31, 10, 10],
        _ => [0; 7],
    }
}
const GLYPH_SCALE: u32 = 2;

fn draw_label(sheet: &mut RgbImage, text: &str, x0: u32, y0: u32, x_max: u32) {
    let white = Rgb([255, 255, 255]);
    for (n, ch) in text.chars().enumerate() {
        let gx = x0 + n as u32 * 6 * GLYPH_SCALE;
        for (ry, bits) in glyph(ch).iter().enumerate() {
            for rx in 0..5u32 {
                if bits & (16 >> rx) == 0 {
                    continue;
                }
                for dy in 0..GLYPH_SCALE {
                    for dx in 0..GLYPH_SCALE {
                        let (px, py) = (
                            gx + rx * GLYPH_SCALE + dx,
                            y0 + ry as u32 * GLYPH_SCALE + dy,
                        );
                        if px < x_max && px < sheet.width() && py < sheet.height() {
                            sheet.put_pixel(px, py, white);
                        }
                    }
                }
            }
        }
    }
}

/// The span of a shot one cell stands for. A longer shot gets a cell per span
/// (up to [`MAX_CELLS_PER_SHOT`]), so what changes inside it — a dissolve the
/// cut detector cannot see, a camera move — shows on the sheet instead of
/// sending a reader through it one frame read at a time.
/// Twin: `CELL_SPAN_US` in `main/mcp/compositionShots.ts`.
pub const CELL_SPAN_US: i64 = 4_000_000;
pub const MAX_CELLS_PER_SHOT: usize = 6;

/// The times a shot's cells show: the cover frame for a short shot, else the
/// middles of equal parts of `[start, end)`, one per started [`CELL_SPAN_US`].
pub fn shot_cell_times(start_us: i64, end_us: i64, cover_us: i64) -> Vec<i64> {
    let dur = (end_us - start_us).max(0);
    let n = (((dur + CELL_SPAN_US - 1) / CELL_SPAN_US) as usize).clamp(1, MAX_CELLS_PER_SHOT);
    if n == 1 {
        return vec![cover_us];
    }
    (0..n as i64)
        .map(|i| start_us + dur * (2 * i + 1) / (2 * n as i64))
        .collect()
}

/// How many shots, from the first, one sheet holds: whole shots up to
/// [`SHEET_MAX_CELLS`] cells, and always the first.
pub fn page_len(cells_per_shot: impl IntoIterator<Item = usize>) -> usize {
    let (mut shots, mut cells) = (0, 0);
    for n in cells_per_shot {
        if shots > 0 && cells + n > SHEET_MAX_CELLS {
            break;
        }
        shots += 1;
        cells += n;
    }
    shots
}

/// The label of a shot's later cells: its clip's position, its index and the
/// cell's time, e.g. `1#3 16.40s`.
pub fn inner_label(clip: usize, index: usize, t_us: i64) -> String {
    format!("{clip}#{index} {:.2}s", t_us as f64 / 1e6)
}

/// A shot's label: its clip's position in the call, its index, where it
/// starts in the source and how long it lasts, e.g. `1#3 12.40s +2.70s`.
pub fn shot_label(clip: usize, index: usize, src_start_us: i64, duration_us: i64) -> String {
    format!(
        "{clip}#{index} {:.2}s +{:.2}s",
        src_start_us as f64 / 1e6,
        duration_us as f64 / 1e6
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(w: u32, h: u32, v: u8) -> RgbImage {
        RgbImage::from_pixel(w, h, Rgb([v, v, v]))
    }

    #[test]
    fn cells_fill_rows_of_four_under_their_label_strip() {
        let frames: Vec<(RgbImage, &str)> = (0..6u8)
            .map(|i| (solid(640, 360, 40 * i + 20), "#0"))
            .collect();
        let sheet = assemble(&frames);
        assert_eq!(sheet.dimensions(), (4 * CELL_WIDTH, 2 * (180 + LABEL_PX)));
        // Cell 5 (second row, second column) shows frame 5's picture below
        // its strip; the rest of that row is background.
        let (x, y) = (CELL_WIDTH + CELL_WIDTH / 2, 180 + LABEL_PX + LABEL_PX + 90);
        assert_eq!(sheet.get_pixel(x, y), &Rgb([220, 220, 220]));
        assert_eq!(sheet.get_pixel(3 * CELL_WIDTH + 10, y), &BACKGROUND);
    }

    #[test]
    fn a_label_is_drawn_in_its_strip_and_never_over_the_picture() {
        let black = (solid(640, 360, 0), "#12 3599.40s +2.70s");
        let sheet = assemble(&[black]);
        let strip_has_ink = (0..LABEL_PX)
            .any(|y| (0..CELL_WIDTH).any(|x| sheet.get_pixel(x, y) == &Rgb([255, 255, 255])));
        assert!(strip_has_ink, "the label is drawn");
        let picture_has_ink = (LABEL_PX..sheet.height())
            .any(|y| (0..CELL_WIDTH).any(|x| sheet.get_pixel(x, y) == &Rgb([255, 255, 255])));
        assert!(!picture_has_ink, "the label stays out of the picture");
    }

    #[test]
    fn a_frame_of_another_aspect_is_fitted_into_its_cell_not_stretched() {
        let wide = (solid(640, 360, 200), "#0");
        let tall = (solid(360, 640, 200), "#1");
        let sheet = assemble(&[wide, tall]);
        let picture_row = LABEL_PX + 90;
        // The portrait frame is 180 px tall in a 180 px cell, so about 101 px
        // wide, centred: background either side, picture in the middle.
        assert_eq!(sheet.get_pixel(CELL_WIDTH + 10, picture_row), &BACKGROUND);
        assert_eq!(
            sheet.get_pixel(CELL_WIDTH + CELL_WIDTH / 2, picture_row),
            &Rgb([200, 200, 200])
        );
        assert_eq!(
            sheet.get_pixel(2 * CELL_WIDTH - 10, picture_row),
            &BACKGROUND
        );
        assert_eq!(fit((360, 640), (320, 180)), (101, 180));
        assert_eq!(fit((640, 360), (320, 180)), (320, 180));
        assert_eq!(fit((1000, 100), (320, 180)), (320, 32));
    }

    #[test]
    fn a_long_label_is_cut_at_its_cell_edge() {
        let long = "#999 99999.99s +99999.99s 99999";
        let frames = vec![(solid(640, 360, 0), long), (solid(640, 360, 0), "")];
        let sheet = assemble(&frames);
        let second_strip_has_ink = (0..LABEL_PX).any(|y| {
            (CELL_WIDTH..2 * CELL_WIDTH).any(|x| sheet.get_pixel(x, y) == &Rgb([255, 255, 255]))
        });
        assert!(
            !second_strip_has_ink,
            "the first label does not spill into the next cell"
        );
    }

    #[tokio::test]
    async fn a_sheet_is_one_jpeg_of_cached_source_frames() {
        use crate::state::{new_id, DecodeRoute, MediaKind, MediaMetadata};
        if !crate::ffmpeg::ffmpeg_is_installed() {
            eprintln!("ffmpeg not installed — skipping sheet smoke");
            return;
        }
        let tmp = tempfile::TempDir::new().unwrap();
        let cache = CacheLayout::new(tmp.path().join("cache"));
        cache.ensure_dirs().unwrap();
        let video = tmp.path().join("source.mp4");
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=2:size=640x360:rate=30",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(&video)
            .status()
            .unwrap();
        assert!(status.success());
        let media = MediaItem {
            id: new_id(),
            label: None,
            path_abs: video,
            path_rel: None,
            kind: MediaKind::Video,
            metadata: MediaMetadata {
                duration_us: Some(2_000_000),
                ..Default::default()
            },
            decode_route: DecodeRoute::Bypass,
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            file_hash_blake3: "sheet-test".into(),
            file_size: 0,
            file_mtime: 0,
            imported_at: chrono::Utc::now(),
        };
        let cells: Vec<Cell> = [200_000, 700_000, 1_200_000, 1_700_000, 1_900_000]
            .iter()
            .enumerate()
            .map(|(i, &src_us)| Cell {
                media: &media,
                src_us,
                label: shot_label(0, i, src_us, 500_000),
            })
            .collect();
        let sheet = compose(&cache, &cells).await.expect("sheet");
        assert_eq!(
            (sheet.columns, sheet.width, sheet.height),
            (4, 4 * CELL_WIDTH, 2 * (180 + LABEL_PX))
        );
        let decoded =
            image::load_from_memory_with_format(&sheet.jpeg, image::ImageFormat::Jpeg).unwrap();
        assert_eq!(
            (decoded.width(), decoded.height()),
            (sheet.width, sheet.height)
        );
        // The cells came through the per-frame cache a single-frame read uses.
        assert!(crate::cache::cached_ok(
            &cache.frame(&media.file_hash_blake3, 700_000)
        ));
    }

    #[test]
    fn a_long_shot_gets_a_cell_per_span_and_a_sheet_holds_whole_shots() {
        assert_eq!(
            shot_cell_times(0, 3_000_000, 1_234_000),
            vec![1_234_000],
            "a short shot shows its cover frame"
        );
        assert_eq!(shot_cell_times(0, 4_000_000, 2_000_000), vec![2_000_000]);
        assert_eq!(
            shot_cell_times(0, 12_000_000, 6_000_000),
            vec![2_000_000, 6_000_000, 10_000_000]
        );
        assert_eq!(shot_cell_times(0, 60_000_000, 0).len(), MAX_CELLS_PER_SHOT);
        assert_eq!(
            page_len([6, 6, 6, 6, 1]),
            4,
            "a shot never splits across sheets"
        );
        assert_eq!(page_len([1; 30]), SHEET_MAX_CELLS);
        assert_eq!(page_len([]), 0);
        assert_eq!(inner_label(1, 3, 16_400_000), "1#3 16.40s");
    }

    #[test]
    fn a_shot_label_names_index_start_and_length() {
        assert_eq!(shot_label(1, 3, 12_400_000, 2_700_000), "1#3 12.40s +2.70s");
        assert!(shot_label(1, 3, 12_400_000, 2_700_000)
            .chars()
            .all(|c| glyph(c) != [0; 7] || c == ' '));
    }
}
