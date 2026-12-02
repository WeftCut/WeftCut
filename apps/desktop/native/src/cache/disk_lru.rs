//! Disk-cache LRU sweep + filename-keyed hygiene for the cheap-to-regenerate
//! derivative dirs: `filmstrip/`, `thumbnails/`, `waveforms/`, plus the
//! `.fx-*` and `retime-*` siblings inside `audio/`.
//! Design: `docs/timeline-content-preview.md`.
//!
//! The filesystem is the database: a cache read refreshes mtime
//! (`cache::touch_if_stale`), this sweep sorts units by mtime and deletes
//! oldest-first until under the low-water mark. A wrong eviction costs one
//! ~90 ms ffmpeg re-run — the renderer's fetch of a just-deleted tile 404s,
//! parks the slot as error, and the TileEngine retry cooldown re-extracts —
//! so there is no cross-process coordination and two overlapping sweeps are
//! harmless (all deletes are best-effort).
//!
//! Nothing else under `Cache/` is swept — the rule is cheap-to-regenerate
//! only. Every other dir is either expensive to rebuild (`proxies/`, the
//! canonical `audio/{hash}.conform` PCM, `shots/`, `shot-stats/`), re-pays an
//! API cost on eviction (`voiceover/`, `transcribe-audio/`, `descriptions/`),
//! or too small to be worth the risk (`frames/`, `inline-subs/`).
//!
//! `audio/` is the one dir swept in part: its `{hash}.fx-{sig}.conform`
//! siblings ARE cheap to regenerate (one ffmpeg filter pass over the already
//! decoded conform, ~300x realtime) while a 10-minute stereo bake costs
//! ~230 MB, and every debounced effect-param edit mints a new signature — so
//! without eviction they grow without bound. The canonical conform beside
//! them stays excluded: rebuilding it is a full decode.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use super::{CacheLayout, FilmstripSrc};

/// Eviction target once over budget (90% of it), so the next few writes
/// don't immediately re-trigger a sweep.
const LOW_WATER_NUM: u64 = 9;
const LOW_WATER_DEN: u64 = 10;
/// `.tmp` entries younger than this may be mid-write; older ones are
/// interrupted-job leftovers. No tile/peaks/thumbnail job runs anywhere
/// near an hour.
const TMP_MAX_AGE: Duration = Duration::from_secs(60 * 60);
/// Debounce window for write-triggered sweeps.
pub const SWEEP_DEBOUNCE: Duration = Duration::from_secs(60);

// Main owns the current Workspace session's referenced Motif directories.
// Hold this lock through deletion: a newly registered demand must not race a
// sweep that already enumerated its files. Retention is process-local, so a
// crash cannot leave immortal marker files in a project.
static RASTER_RETENTION: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
pub fn retain_raster_directories(paths: Vec<PathBuf>) {
    *RASTER_RETENTION.get_or_init(Mutex::default).lock().unwrap() = paths.into_iter().collect();
}

#[derive(Debug, Default)]
pub struct SweepReport {
    pub units_deleted: usize,
    pub bytes_deleted: u64,
}

/// Debounce latch for scheduled sweeps: `try_schedule` returns true only for
/// the caller that should spawn the sweep task; `finish` re-arms it. The
/// re-arm ordering is load-bearing — see `CacheLayout::schedule_sweep`.
#[derive(Debug, Default)]
pub struct SweepState {
    scheduled: AtomicBool,
}

impl SweepState {
    pub fn try_schedule(&self) -> bool {
        !self.scheduled.swap(true, Ordering::SeqCst)
    }

    pub fn finish(&self) {
        self.scheduled.store(false, Ordering::SeqCst);
    }
}

/// One evictable unit: a single file (peaks file, filmstrip tile, baked
/// conform) or a whole directory (a media's thumbnail set — the 10 posters
/// live and die together).
struct Unit {
    path: PathBuf,
    bytes: u64,
    mtime: SystemTime,
    is_dir: bool,
}

/// Full sweep: hygiene rules first (they delete regardless of budget), then
/// LRU eviction of the oldest units until under the low-water mark.
#[cfg(test)]
pub fn sweep(layout: &CacheLayout, budget_bytes: u64, now: SystemTime) -> SweepReport {
    sweep_all(std::slice::from_ref(layout), budget_bytes, now)
}
pub fn sweep_all(layouts: &[CacheLayout], budget_bytes: u64, now: SystemTime) -> SweepReport {
    let retained = RASTER_RETENTION.get_or_init(Mutex::default).lock().unwrap();
    let mut report = SweepReport::default();
    let mut units: Vec<Unit> = Vec::new();

    for layout in layouts {
        // A workspace can replace Cache itself with a link as well as any
        // category or nested directory. Only sweep the visited real root.
        if !fs::symlink_metadata(layout.current_root()).is_ok_and(|meta| meta.is_dir()) {
            continue;
        }
        collect_waveforms(&layout.waveforms_dir(), now, &mut report, &mut units);
        collect_audio_fx(&layout.audio_conform_dir(), now, &mut report, &mut units);
        collect_filmstrip(&layout.filmstrip_root(), now, &mut report, &mut units);
        collect_thumbnails(&layout.thumbnails_root(), now, &mut report, &mut units);
        collect_raster(
            &layout.current_root().join("raster"),
            now,
            &mut report,
            &mut units,
        );
    }

    let mut total: u64 = units.iter().map(|u| u.bytes).sum();
    if total > budget_bytes {
        let low_water = budget_bytes / LOW_WATER_DEN * LOW_WATER_NUM;
        units.sort_by_key(|u| u.mtime);
        for unit in &units {
            if total <= low_water {
                break;
            }
            if retained
                .iter()
                .any(|directory| unit.path.starts_with(directory))
            {
                continue;
            }
            let ok = if unit.is_dir {
                fs::remove_dir_all(&unit.path).is_ok()
            } else {
                fs::remove_file(&unit.path).is_ok()
            };
            if ok {
                total = total.saturating_sub(unit.bytes);
                report.units_deleted += 1;
                report.bytes_deleted += unit.bytes;
            }
        }
    }
    // Keep empty directories: a writer may have created its destination but
    // not opened the temp file yet. Pruning that directory races the writer.
    report
}

fn collect_raster(root: &Path, now: SystemTime, report: &mut SweepReport, units: &mut Vec<Unit>) {
    for directory in read_dir_entries(root) {
        // Never follow links outside an app-owned cache root.
        if !directory.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        for entry in read_dir_entries(&directory.path()) {
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            let path = entry.path();
            if path.extension().is_some_and(|ext| ext == "wfrm") {
                units.push(file_unit(path, &meta));
            } else if path.extension().is_some_and(|ext| ext == "tmp") {
                delete_if_aged_tmp(&path, &meta, now, report);
            }
        }
    }
}

/// Missing/unreadable dirs and links iterate as empty. Never traverse directory
/// links or account linked files, including links at a cache category's root.
fn read_dir_entries(dir: &Path) -> impl Iterator<Item = fs::DirEntry> {
    fs::symlink_metadata(dir)
        .ok()
        .filter(|meta| meta.is_dir())
        .and_then(|_| fs::read_dir(dir).ok())
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| !kind.is_symlink()))
}

/// `waveforms/`: `{hash}.v4.peaks` files are LRU units. Any other `.peaks`
/// version is an orphan from a format bump — the single-version reader
/// cannot open it — and is deleted unconditionally.
fn collect_waveforms(dir: &Path, now: SystemTime, report: &mut SweepReport, units: &mut Vec<Unit>) {
    for entry in read_dir_entries(dir) {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        if name.ends_with(".tmp") {
            delete_if_aged_tmp(&path, &meta, now, report);
        } else if name.ends_with(".v4.peaks") {
            units.push(file_unit(path, &meta));
        } else if name.ends_with(".peaks") && fs::remove_file(&path).is_ok() {
            report.units_deleted += 1;
            report.bytes_deleted += meta.len();
        }
    }
}

/// `{hash}.fx-{sig16}.conform` — a baked effect-chain sibling. The canonical
/// `{hash}.conform` must NEVER match: it is the whole-file decode every mixer
/// reads, and evicting it stalls playback and export behind a re-decode.
fn is_fx_conform(name: &str) -> bool {
    name.strip_suffix(".conform")
        .and_then(|stem| stem.rsplit_once(".fx-"))
        .is_some_and(|(hash, sig)| !hash.is_empty() && !sig.is_empty())
}

/// `retime-{digest}.vconf` — a stretched clip or mixed role stem baked for
/// retimed playback and export (`audio/retime.rs`). Regenerated from existing
/// conforms, while every timeline edit mints a fresh stem signature.
fn is_retime_vconf(name: &str) -> bool {
    name.strip_prefix("retime-")
        .and_then(|rest| rest.strip_suffix(".vconf"))
        .is_some_and(|key| !key.is_empty())
}

fn is_evictable_audio(name: &str) -> bool {
    is_fx_conform(name) || is_retime_vconf(name)
}

/// `audio/`: `.fx-*` conform siblings and `retime-*.vconf` stems are LRU units,
/// and only their `.tmp` leftovers are hygiene. Everything else in the dir —
/// the canonical conform and its own in-progress temp — is left exactly as found.
fn collect_audio_fx(dir: &Path, now: SystemTime, report: &mut SweepReport, units: &mut Vec<Unit>) {
    for entry in read_dir_entries(dir) {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        match name.strip_suffix(".tmp") {
            Some(promoted) => {
                if is_evictable_audio(promoted) {
                    delete_if_aged_tmp(&path, &meta, now, report);
                }
            }
            None => {
                if is_evictable_audio(&name) {
                    units.push(file_unit(path, &meta));
                }
            }
        }
    }
}

/// `filmstrip/{hash}/{tag}/{lod}/{index:06}.jpg`: tiles are per-file LRU
/// units. Anything under `{hash}/` that is not a known provenance tag dir is
/// the pre-provenance layout (or a stray file) — unreachable by the current
/// key scheme — and is deleted unconditionally.
fn collect_filmstrip(
    root: &Path,
    now: SystemTime,
    report: &mut SweepReport,
    units: &mut Vec<Unit>,
) {
    for hash_entry in read_dir_entries(root) {
        let hash_path = hash_entry.path();
        if !hash_path.is_dir() {
            if let Ok(meta) = hash_entry.metadata() {
                delete_if_aged_tmp(&hash_path, &meta, now, report);
            }
            continue;
        }
        for tag_entry in read_dir_entries(&hash_path) {
            let tag_path = tag_entry.path();
            let tag_name = tag_entry.file_name().to_string_lossy().into_owned();
            if !(tag_path.is_dir() && FilmstripSrc::DIR_NAMES.contains(&tag_name.as_str())) {
                let bytes = entry_size(&tag_path);
                let ok = if tag_path.is_dir() {
                    fs::remove_dir_all(&tag_path).is_ok()
                } else {
                    fs::remove_file(&tag_path).is_ok()
                };
                if ok {
                    report.units_deleted += 1;
                    report.bytes_deleted += bytes;
                }
                continue;
            }
            for lod_entry in read_dir_entries(&tag_path) {
                for tile_entry in read_dir_entries(&lod_entry.path()) {
                    let Ok(meta) = tile_entry.metadata() else {
                        continue;
                    };
                    if !meta.is_file() {
                        continue;
                    }
                    let name = tile_entry.file_name().to_string_lossy().into_owned();
                    let tile_path = tile_entry.path();
                    if name.ends_with(".tmp") {
                        delete_if_aged_tmp(&tile_path, &meta, now, report);
                    } else if name.ends_with(".jpg") {
                        units.push(file_unit(tile_path, &meta));
                    }
                }
            }
        }
    }
}

/// `thumbnails/{hash}/` is ONE unit (the 10-poster set), keyed on the max
/// file mtime inside — the poster read's touch refreshes the whole set.
/// `{hash}.tmp/` dirs from interrupted jobs follow the aged-.tmp rule.
fn collect_thumbnails(
    root: &Path,
    now: SystemTime,
    report: &mut SweepReport,
    units: &mut Vec<Unit>,
) {
    for entry in read_dir_entries(root) {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let (bytes, mtime) = dir_stats(&path);
        if name.ends_with(".tmp") {
            if age_of(mtime, now) > TMP_MAX_AGE && fs::remove_dir_all(&path).is_ok() {
                report.units_deleted += 1;
                report.bytes_deleted += bytes;
            }
            continue;
        }
        units.push(Unit {
            path,
            bytes,
            mtime,
            is_dir: true,
        });
    }
}

fn file_unit(path: PathBuf, meta: &fs::Metadata) -> Unit {
    Unit {
        path,
        bytes: meta.len(),
        mtime: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
        is_dir: false,
    }
}

/// A future mtime (clock skew) reads as age zero: never "aged", sorts last.
fn age_of(mtime: SystemTime, now: SystemTime) -> Duration {
    now.duration_since(mtime).unwrap_or(Duration::ZERO)
}

fn delete_if_aged_tmp(path: &Path, meta: &fs::Metadata, now: SystemTime, report: &mut SweepReport) {
    let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
    if age_of(mtime, now) > TMP_MAX_AGE && fs::remove_file(path).is_ok() {
        report.units_deleted += 1;
        report.bytes_deleted += meta.len();
    }
}

/// Include the directory timestamp: a newly created, still-empty temp
/// directory belongs to a writer and must not look like an ancient orphan.
fn dir_stats(dir: &Path) -> (u64, SystemTime) {
    let mut bytes = 0u64;
    let mut mtime = SystemTime::UNIX_EPOCH;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for entry in read_dir_entries(&d) {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(entry.path());
            } else {
                bytes += meta.len();
                if let Ok(m) = meta.modified() {
                    if m > mtime {
                        mtime = m;
                    }
                }
            }
        }
    }
    if mtime == SystemTime::UNIX_EPOCH {
        mtime = fs::metadata(dir)
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
    }
    (bytes, mtime)
}

fn entry_size(path: &Path) -> u64 {
    if path.is_dir() {
        dir_stats(path).0
    } else {
        fs::metadata(path).map(|m| m.len()).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::{temp_path, FilmstripSrc};
    use std::fs;
    use tempfile::TempDir;

    fn set_mtime(path: &Path, when: SystemTime) {
        let f = fs::File::options().write(true).open(path).unwrap();
        f.set_times(fs::FileTimes::new().set_modified(when))
            .unwrap();
    }

    fn hours_ago(now: SystemTime, h: u64) -> SystemTime {
        now - Duration::from_secs(h * 3600)
    }

    /// Write a filmstrip tile of `bytes` zeros and stamp its mtime.
    fn put_tile(
        layout: &CacheLayout,
        hash: &str,
        lod: u32,
        index: u32,
        bytes: usize,
        mtime: SystemTime,
    ) -> PathBuf {
        let p = layout.filmstrip_tile(hash, FilmstripSrc::Quick, lod, index);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, vec![0u8; bytes]).unwrap();
        set_mtime(&p, mtime);
        p
    }

    /// Dirs only, not `ensure_dirs`: that also registers the layout in the
    /// process-wide set every background `sweep_soon` walks, and a sweep from
    /// another test would then race this test's own files.
    fn layout() -> (TempDir, CacheLayout) {
        let tmp = TempDir::new().unwrap();
        let l = CacheLayout::new(tmp.path().to_path_buf());
        l.create_dirs().unwrap();
        (tmp, l)
    }

    fn older_than_the_tmp_floor(now: SystemTime) -> SystemTime {
        now - TMP_MAX_AGE - Duration::from_secs(1)
    }

    #[test]
    fn under_budget_deletes_nothing() {
        let (_tmp, l) = layout();
        let now = SystemTime::now();
        let t = put_tile(&l, "h", 0, 0, 400, hours_ago(now, 5));
        let report = sweep(&l, 1000, now);
        assert!(t.exists());
        assert_eq!(report.units_deleted, 0);
        assert_eq!(report.bytes_deleted, 0);
    }

    #[cfg(unix)]
    #[test]
    fn sweep_never_follows_directory_links_outside_the_cache() {
        use std::os::unix::fs::symlink;

        let (_tmp, l) = layout();
        let outside = TempDir::new().unwrap();
        let tile = outside.path().join("quick/0/000000.jpg");
        fs::create_dir_all(tile.parent().unwrap()).unwrap();
        fs::write(&tile, b"protected external file").unwrap();
        symlink(outside.path(), l.filmstrip_root().join("linked")).unwrap();

        let report = sweep(&l, 0, SystemTime::now());
        assert!(
            tile.exists(),
            "a linked hash directory must not expose external tiles to eviction"
        );
        assert_eq!(report.bytes_deleted, 0);

        // Category roots themselves can be replaced by symlinks as well.
        fs::remove_dir(l.waveforms_dir()).unwrap();
        let peaks = outside.path().join("source.v4.peaks");
        fs::write(&peaks, b"protected external peaks").unwrap();
        symlink(outside.path(), l.waveforms_dir()).unwrap();
        let report = sweep(&l, 0, SystemTime::now());
        assert!(
            peaks.exists(),
            "a linked cache category must not be traversed"
        );
        assert_eq!(report.bytes_deleted, 0);
    }

    #[cfg(unix)]
    #[test]
    fn directory_stats_ignore_links_and_cycles() {
        use std::os::unix::fs::symlink;

        let (_tmp, l) = layout();
        let outside = TempDir::new().unwrap();
        fs::write(outside.path().join("original"), [0u8; 400]).unwrap();
        let thumbnails = l.thumbnails("linked");
        fs::create_dir_all(&thumbnails).unwrap();
        fs::write(thumbnails.join("0.jpg"), [0u8; 20]).unwrap();
        symlink(outside.path(), thumbnails.join("external")).unwrap();
        assert_eq!(
            dir_stats(&thumbnails).0,
            20,
            "external bytes cannot charge the cache quota"
        );
        symlink(&thumbnails, thumbnails.join("cycle")).unwrap();
        assert_eq!(dir_stats(&thumbnails).0, 20, "a link cycle must terminate");
    }

    #[cfg(unix)]
    #[test]
    fn sweep_never_follows_a_linked_cache_root() {
        use std::os::unix::fs::symlink;

        let (_outside, external) = layout();
        let peaks = external.waveform("protected");
        fs::write(&peaks, b"protected external peaks").unwrap();
        let workspace = TempDir::new().unwrap();
        let linked_root = workspace.path().join("Cache");
        symlink(external.current_root(), &linked_root).unwrap();
        let linked = CacheLayout::new(linked_root);
        let report = sweep(&linked, 0, SystemTime::now());
        assert!(peaks.exists());
        assert_eq!(report.bytes_deleted, 0);
    }

    #[test]
    fn windows_and_projects_share_one_disposable_cache_budget() {
        let (_a, first) = layout();
        let (_b, second) = layout();
        let now = SystemTime::now();
        let old = put_tile(&first, "old", 0, 0, 600, hours_ago(now, 8));
        let recent = put_tile(&second, "recent", 0, 0, 600, hours_ago(now, 1));
        let report = sweep_all(&[first, second], 1000, now);
        assert_eq!(report.bytes_deleted, 600);
        assert!(!old.exists());
        assert!(recent.exists());
    }

    #[test]
    fn raster_frames_are_lru_units() {
        let (_dir, layout) = layout();
        let now = SystemTime::now();
        let raster = layout.current_root().join("raster").join("hash");
        fs::create_dir_all(&raster).unwrap();
        let frame = raster.join("0.wfrm");
        fs::write(&frame, [0u8; 600]).unwrap();
        let audio = layout.audio_conform_dir().join("original.conform");
        fs::write(&audio, [0u8; 600]).unwrap();
        let report = sweep(&layout, 500, now);
        assert!(!frame.exists());
        assert_eq!(report.units_deleted, 1, "the raster frame is one unit");
        assert!(audio.exists());
    }

    #[test]
    fn referenced_raster_survives_pressure_and_becomes_evictable_after_release() {
        let (_tmp, layout) = layout();
        let now = SystemTime::now();
        let raster = layout.current_root().join("raster").join("retained");
        fs::create_dir_all(&raster).unwrap();
        let frame = raster.join("0.wfrm");
        fs::write(&frame, vec![0; 1024]).unwrap();
        retain_raster_directories(vec![raster]);
        assert_eq!(sweep(&layout, 0, now).units_deleted, 0);
        assert!(frame.exists());
        retain_raster_directories(vec![]);
        assert_eq!(sweep(&layout, 0, now).units_deleted, 1);
        assert!(!frame.exists());
    }

    #[test]
    fn evicts_oldest_first_down_to_low_water() {
        let (_tmp, l) = layout();
        let now = SystemTime::now();
        // 4 x 400 B = 1600 B > 1000 B budget; low water 900 B.
        // Deleting the 4h tile leaves 1200 (> 900), the 3h tile leaves 800 (stop).
        let t4 = put_tile(&l, "h", 0, 0, 400, hours_ago(now, 4));
        let t3 = put_tile(&l, "h", 0, 1, 400, hours_ago(now, 3));
        let t2 = put_tile(&l, "h", 0, 2, 400, hours_ago(now, 2));
        let t1 = put_tile(&l, "h", 0, 3, 400, hours_ago(now, 1));
        let report = sweep(&l, 1000, now);
        assert!(!t4.exists() && !t3.exists());
        assert!(t2.exists() && t1.exists());
        assert_eq!(report.units_deleted, 2);
        assert_eq!(report.bytes_deleted, 800);
    }

    #[test]
    fn thumbnail_set_is_one_unit_keyed_on_max_file_mtime() {
        let (_tmp, l) = layout();
        let now = SystemTime::now();
        let dir = l.thumbnails("h");
        fs::create_dir_all(&dir).unwrap();
        for i in 0..2 {
            let p = l.thumbnail("h", i);
            fs::write(&p, vec![0u8; 200]).unwrap();
            set_mtime(&p, hours_ago(now, 5));
        }
        let tile = put_tile(&l, "h", 0, 0, 400, hours_ago(now, 1));
        // total 800 > 500 budget; low water 450. The 5h-old thumbnail SET
        // (one 400 B unit) goes first; 400 <= 450 stops before the tile.
        let report = sweep(&l, 500, now);
        assert!(!dir.exists(), "whole thumbnail dir evicted as one unit");
        assert!(tile.exists());
        assert_eq!(report.units_deleted, 1);
        assert_eq!(report.bytes_deleted, 400);
    }

    #[test]
    fn orphaned_peaks_versions_deleted_even_under_budget() {
        let (_tmp, l) = layout();
        let now = SystemTime::now();
        let v3 = l.waveforms_dir().join("aaa.v3.peaks");
        let v4 = l.waveform("aaa");
        fs::write(&v3, b"old").unwrap();
        fs::write(&v4, b"new").unwrap();
        let report = sweep(&l, u64::MAX, now);
        assert!(!v3.exists(), "unreadable old-version peaks are orphans");
        assert!(v4.exists());
        assert_eq!(report.units_deleted, 1);
    }

    /// The filename rule that keeps the canonical conform out of the sweep.
    #[test]
    fn only_signature_tagged_conforms_are_fx_siblings() {
        assert!(is_fx_conform("aaa.fx-0123456789abcdef.conform"));
        assert!(
            !is_fx_conform("aaa.conform"),
            "the canonical conform is never an fx sibling"
        );
        assert!(!is_fx_conform("aaa.fx-.conform"), "an empty signature");
        assert!(!is_fx_conform(".fx-0123456789abcdef.conform"), "no hash");
        assert!(!is_fx_conform("aaa.fx-0123456789abcdef.peaks"));
    }

    /// Both audio-effect bake artifacts are evictable — the baked conform
    /// regenerates from the conform beside it in one filter pass, and every
    /// param edit mints another signature — while the canonical conform is
    /// invisible to the sweep even when the budget is blown.
    #[test]
    fn fx_conforms_and_fx_peaks_are_lru_units_and_raw_conforms_are_not_swept() {
        let (_tmp, l) = layout();
        let now = SystemTime::now();
        let sig = "0123456789abcdef";
        let fx_peaks = l.waveform_fx("aaa", sig);
        let fx_conform = l.audio_fx_conform("aaa", sig);
        let raw_conform = l.audio_conform("aaa");
        for p in [&fx_peaks, &fx_conform, &raw_conform] {
            fs::write(p, vec![0u8; 400]).unwrap();
            set_mtime(p, hours_ago(now, 5));
        }

        let report = sweep(&l, u64::MAX, now);
        assert_eq!(report.units_deleted, 0, "under budget nothing is hygiene");
        assert!(
            fx_peaks.exists(),
            "an fx peaks file is not an orphan version"
        );
        assert!(fx_conform.exists());

        // 800 B of units (the two fx artifacts) against a 100 B budget: both
        // go, and the raw conform is not even counted toward the total.
        let report = sweep(&l, 100, now);
        assert!(!fx_peaks.exists(), "fx peaks evict like any peaks unit");
        assert!(!fx_conform.exists(), "fx conforms are units too");
        assert_eq!(report.units_deleted, 2);
        assert_eq!(report.bytes_deleted, 800);
        assert!(
            raw_conform.exists(),
            "the canonical conform is a full decode — never evicted"
        );
    }

    /// `.tmp` hygiene inside `audio/` follows the same age floor as the other
    /// collectors, and stops at the fx siblings: the conform job's own temp is
    /// not this sweep's to reap.
    #[test]
    fn aged_fx_conform_tmp_deleted_raw_conform_tmp_untouched() {
        let (_tmp, l) = layout();
        let now = SystemTime::now();
        let aged = temp_path(&l.audio_fx_conform("aaa", "0123456789abcdef"));
        let fresh = temp_path(&l.audio_fx_conform("bbb", "fedcba9876543210"));
        let raw = temp_path(&l.audio_conform("aaa"));
        fs::write(&aged, b"interrupted").unwrap();
        fs::write(&fresh, b"mid-write").unwrap();
        fs::write(&raw, b"conform job").unwrap();
        set_mtime(&aged, older_than_the_tmp_floor(now));
        set_mtime(&raw, older_than_the_tmp_floor(now));

        sweep(&l, u64::MAX, now);
        assert!(!aged.exists(), "interrupted-bake leftover");
        assert!(fresh.exists(), "a mid-write bake is protected by the floor");
        assert!(raw.exists(), "the conform job's temp is not swept here");
    }

    #[test]
    fn retime_vconf_matcher_accepts_only_retime_stems() {
        assert!(is_retime_vconf("retime-abcdef.vconf"));
        assert!(is_retime_vconf("retime-sig-comp-dialogue.vconf"));
        assert!(!is_retime_vconf("retime-.vconf"), "empty key");
        assert!(!is_retime_vconf("aaa.conform"), "canonical conform");
        assert!(!is_retime_vconf("retime-abcdef.conform"));
        assert!(!is_retime_vconf("other.vconf"));
    }

    #[test]
    fn retime_vconfs_are_lru_units_and_aged_tmps_are_hygiene() {
        let (_tmp, l) = layout();
        let now = SystemTime::now();
        let old_stem = l
            .audio_conform_dir()
            .join("retime-oldsig-comp-dialogue.vconf");
        let new_stem = l
            .audio_conform_dir()
            .join("retime-newsig-comp-dialogue.vconf");
        let aged_tmp = temp_path(&l.audio_conform_dir().join("retime-aborted.vconf"));
        let raw_conform = l.audio_conform("aaa");
        for p in [&old_stem, &new_stem, &raw_conform] {
            fs::write(p, vec![0u8; 400]).unwrap();
        }
        fs::write(&aged_tmp, b"aborted").unwrap();
        set_mtime(&old_stem, hours_ago(now, 5));
        set_mtime(&new_stem, now);
        set_mtime(&raw_conform, hours_ago(now, 10));
        set_mtime(&aged_tmp, older_than_the_tmp_floor(now));

        // Budget 500 B: aged tmp goes unconditionally, oldest retime stem (400 B)
        // evicts to fit <= 450 B low water, newest stem and raw conform remain.
        let report = sweep(&l, 500, now);
        assert!(!aged_tmp.exists(), "aged retime temp swept by hygiene");
        assert!(
            !old_stem.exists(),
            "oldest retime stem evicted under budget"
        );
        assert!(new_stem.exists(), "newest retime stem stays");
        assert!(raw_conform.exists(), "canonical conform never evicted");
        assert_eq!(report.units_deleted, 2);
    }

    #[test]
    fn aged_tmp_deleted_fresh_tmp_kept() {
        let (_tmp, l) = layout();
        let now = SystemTime::now();
        let aged = l.waveforms_dir().join("a.v4.peaks.tmp");
        fs::write(&aged, b"zzz").unwrap();
        set_mtime(&aged, older_than_the_tmp_floor(now));
        let fresh = put_tile(&l, "h", 0, 0, 10, now); // reuse tile helper dirs
        let fresh_tmp = fresh.with_extension("jpg.tmp");
        fs::write(&fresh_tmp, b"mid-write").unwrap();
        sweep(&l, u64::MAX, now);
        assert!(!aged.exists(), "interrupted-job leftover");
        assert!(
            fresh_tmp.exists(),
            "mid-write temp is protected by the age floor"
        );
    }

    #[test]
    fn pre_provenance_filmstrip_layout_deleted() {
        let (_tmp, l) = layout();
        let now = SystemTime::now();
        // Old layout: {hash}/{lod}/{index}.jpg — lod dir directly under hash.
        let old = l.filmstrip_root().join("h").join("3");
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("000001.jpg"), b"old-layout").unwrap();
        // An earlier tile recipe: its tag dir has no recipe number.
        let earlier = l.filmstrip_root().join("h").join("orig").join("3");
        fs::create_dir_all(&earlier).unwrap();
        fs::write(earlier.join("000001.jpg"), b"earlier-recipe").unwrap();
        let tagged = put_tile(&l, "h", 3, 1, 10, now);
        sweep(&l, u64::MAX, now);
        assert!(
            !old.exists(),
            "pre-provenance layout is unreachable by the key scheme"
        );
        assert!(
            !earlier.exists(),
            "tiles of an earlier recipe are unreachable by the key scheme"
        );
        assert!(tagged.exists());
    }

    #[test]
    fn eviction_preserves_directories_for_concurrent_writers() {
        let (_tmp, l) = layout();
        let now = SystemTime::now();
        let t = put_tile(&l, "gone", 0, 0, 400, hours_ago(now, 9));
        put_tile(&l, "kept", 0, 0, 100, now);
        sweep(&l, 200, now);
        assert!(!t.exists());
        assert!(
            t.parent().unwrap().exists(),
            "the emptied lod directory a writer opens its temp in remains"
        );
    }

    #[test]
    fn fresh_empty_thumbnail_temp_survives_a_global_sweep() {
        let (_tmp, layout) = layout();
        let temp = layout.thumbnails_root().join("writer.tmp");
        fs::create_dir_all(&temp).unwrap();
        sweep(&layout, 0, SystemTime::now());
        assert!(temp.exists(), "writer has not opened its first output yet");
    }

    #[test]
    fn sweep_state_coalesces_until_finished() {
        let s = SweepState::default();
        assert!(s.try_schedule(), "first caller schedules");
        assert!(!s.try_schedule(), "second caller coalesces");
        s.finish();
        assert!(s.try_schedule(), "re-armed after the window");
    }
}
