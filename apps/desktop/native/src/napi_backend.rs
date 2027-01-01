//! `Backend` — the napi entry point. Holds the managed stores (cache, workspace,
//! log, cloud keys) + the job queue, exposes a single `invoke` dispatcher and an
//! `init` that warms up ffmpeg. The TS state actor is the sole project writer and
//! owner; this boundary holds NO project state — every compute call takes the
//! state slice it needs as an argument (stateless-compute-service).

use std::path::PathBuf;
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::ThreadsafeFunction;
use napi_derive::napi;
use serde::Serialize;

use crate::cache::CacheLayout;
use crate::events::{EventSink, TsfnEventSink};
use crate::logs::{self, LogBusSlot};
use crate::workspace::WorkspaceSlot;

#[napi]
pub struct Backend {
    pub(crate) events: Arc<dyn EventSink>,
    pub(crate) cache: CacheLayout,
    #[cfg(feature = "jobs")]
    pub(crate) import_queue: crate::jobs::import::ImportQueue,
    #[cfg(feature = "jobs")]
    pub(crate) audio_meter: crate::commands::media::AudioMeterState,
    #[cfg(feature = "export")]
    pub(crate) export_cancel: crate::export::cancellation::ExportCancellation,
    #[cfg(feature = "export")]
    pub(crate) video_sink: crate::export::videosink::VideoSinkState,
    #[cfg(feature = "export")]
    pub(crate) encoder_registry: crate::export::EncoderRegistry,
    pub(crate) workspace: WorkspaceSlot,
    pub(crate) log_slot: LogBusSlot,
    /// Clip-compute jobs started with a host-injected `job_id`, so the host can
    /// cancel one by id (`cancel_compute_job`).
    pub(crate) compute_jobs: crate::compute_jobs::ComputeJobs,
}

/// Build the config-dir-rooted stores + cache layout + log slot, install the
/// tracing→LogBus bridge once, and assemble a `Backend`. Shared by the napi
/// `new` constructor and the `new_for_test` helper so both run identical setup.
fn build_backend(events: Arc<dyn EventSink>, config_dir: String, cache_dir: String) -> Backend {
    let cache = CacheLayout::new(PathBuf::from(&cache_dir));
    if let Err(e) = cache.ensure_dirs() {
        tracing::warn!("cache dir setup failed: {e:#}");
    }
    let log_slot = LogBusSlot::new();
    // Admission diagnostics are written by the process-wide resource authority,
    // which has no backend handle of its own. First backend wins, like tracing.
    crate::resources::install_diagnostics(log_slot.clone());
    #[cfg(feature = "jobs")]
    let import_queue = crate::jobs::import::ImportQueue::new(events.clone(), log_slot.clone());
    // Forward our crate's `tracing` events into whichever LogBus is current.
    // `try_init` (vs `init`) so constructing multiple Backends — e.g. in the
    // test suite — never panics on a double global-subscriber install.
    use tracing_subscriber::{prelude::*, EnvFilter};
    let _ = tracing_subscriber::registry()
        .with(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("info,weftcut=debug,weftcut_lib=debug")),
        )
        .with(tracing_subscriber::fmt::layer())
        .with(logs::LogBusLayer::new(log_slot.clone()))
        .try_init();
    // config_dir is passed through from the caller (app userData dir) to keep
    // the `new` constructor signature stable; not stored (config stores are TS-owned).
    let _ = config_dir;

    Backend {
        events,
        cache,
        #[cfg(feature = "jobs")]
        import_queue,
        #[cfg(feature = "jobs")]
        audio_meter: crate::commands::media::AudioMeterState::default(),
        #[cfg(feature = "export")]
        export_cancel: crate::export::cancellation::ExportCancellation::default(),
        #[cfg(feature = "export")]
        video_sink: crate::export::videosink::VideoSinkState::default(),
        #[cfg(feature = "export")]
        encoder_registry: crate::export::EncoderRegistry::default(),
        workspace: WorkspaceSlot::new(),
        log_slot,
        compute_jobs: crate::compute_jobs::ComputeJobs::default(),
    }
}

/// Wire args for the `analyze_shots` compute — the auto_split_by_shot subset of
/// `AnalyzeClipsArgs` (no clips; the caller names the source). All
/// optional so `{}` is valid (every field falls back to the analyze_clips
/// default, which is what keeps the two on the same VSHOT cache key).
#[cfg(feature = "jobs")]
#[derive(serde::Deserialize)]
struct AnalyzeShotsOpts {
    sensitivity: Option<f32>,
    min_shot_us: Option<i64>,
    passes: Option<Vec<String>>,
}

/// The wire shape of `Backend::shot_default_opts`. An `f32` field on purpose:
/// serde formats it as the literal it was declared as (`0.4`), where a widening
/// to `f64` would print the binary expansion.
#[cfg(feature = "jobs")]
#[derive(serde::Serialize)]
struct ShotDefaultOpts {
    sensitivity: f32,
    min_shot_us: i64,
}

/// Parse + validate the `analyze_shots` opts JSON into a `ShotOpts`, applying
/// the EXACT defaults the `analyze_clips` tool uses (`jobs::shot`'s
/// `DEFAULT_SENSITIVITY` / `DEFAULT_MIN_SHOT_US`, all passes on) so the two
/// share one VSHOT entry per (source, params). Pure + total (no I/O), so it is unit-tested directly.
/// Errors are plain strings (the napi method maps them to `Error::from_reason`).
#[cfg(feature = "jobs")]
fn parse_shot_opts(opts_json: &str) -> std::result::Result<crate::jobs::shot::ShotOpts, String> {
    let raw: AnalyzeShotsOpts =
        serde_json::from_str(opts_json).map_err(|e| format!("parse shot opts: {e}"))?;
    let sensitivity = raw
        .sensitivity
        .unwrap_or(crate::jobs::shot::DEFAULT_SENSITIVITY);
    if !(0.0..=1.0).contains(&sensitivity) {
        return Err(format!("sensitivity {sensitivity} must be in [0.0, 1.0]"));
    }
    let min_shot_us = raw
        .min_shot_us
        .unwrap_or(crate::jobs::shot::DEFAULT_MIN_SHOT_US);
    if min_shot_us <= 0 {
        return Err(format!("min_shot_us {min_shot_us} must be positive"));
    }
    // Passes: default all. "shots" is the always-on base; "stats"/"events" gate
    // per-shot frame sampling. Unknown tags reject so a typo never silently
    // drops a pass. Mirrors analyze_clips (tools.rs) verbatim.
    let (mut stats, mut events) = (true, true);
    if let Some(passes) = &raw.passes {
        stats = passes.iter().any(|p| p == "stats");
        events = passes.iter().any(|p| p == "events");
        for p in passes {
            if !matches!(p.as_str(), "shots" | "stats" | "events") {
                return Err(format!(
                    "unknown pass {p:?}; expected \"shots\", \"stats\", or \"events\""
                ));
            }
        }
    }
    Ok(crate::jobs::shot::ShotOpts {
        sensitivity,
        min_shot_us,
        stats,
        events,
    })
}

/// One span the on-demand stats pass is asked about, as the renderer sends it.
#[cfg(feature = "jobs")]
#[derive(serde::Deserialize)]
struct SpanRequest {
    t_start_us: i64,
    t_end_us: i64,
}

/// Parse + validate the `attach_shot_stats` spans JSON into the `(start, end)`
/// pairs `jobs::shot::stats` takes. Pure + total, so it is unit-tested directly;
/// errors are plain strings (the napi method maps them to `Error::from_reason`).
///
/// `duration_us` is the source's probed duration when one is known. A span past
/// the end of the file is refused rather than clamped: the pass would extract
/// whatever ffmpeg's fast seek lands on, and a measurement of the last frame
/// reported as a measurement of a span that does not exist is worse than a
/// refusal. An UNKNOWN duration skips that check alone — a source ffprobe never
/// measured has no end to compare against, and `analyze_shots_floor` already
/// refuses to scan one.
#[cfg(feature = "jobs")]
fn parse_span_requests(
    spans_json: &str,
    duration_us: Option<i64>,
) -> std::result::Result<Vec<(i64, i64)>, String> {
    let raw: Vec<SpanRequest> =
        serde_json::from_str(spans_json).map_err(|e| format!("parse spans: {e}"))?;
    let mut spans = Vec::with_capacity(raw.len());
    for (i, span) in raw.iter().enumerate() {
        if span.t_start_us < 0 {
            return Err(format!(
                "spans[{i}].t_start_us {} must not be negative",
                span.t_start_us
            ));
        }
        if span.t_end_us <= span.t_start_us {
            return Err(format!(
                "spans[{i}].t_end_us {} must be greater than t_start_us {}",
                span.t_end_us, span.t_start_us
            ));
        }
        if let Some(duration_us) = duration_us {
            if span.t_end_us > duration_us {
                return Err(format!(
                    "spans[{i}].t_end_us {} is past the source's {duration_us} µs duration",
                    span.t_end_us
                ));
            }
        }
        spans.push((span.t_start_us, span.t_end_us));
    }
    Ok(spans)
}

#[napi]
impl Backend {
    #[napi(constructor)]
    pub fn new(
        app_config_dir: String,
        app_cache_dir: String,
        on_event: ThreadsafeFunction<String>,
    ) -> Self {
        let events: Arc<dyn EventSink> = Arc::new(TsfnEventSink::new(on_event));
        build_backend(events, app_config_dir, app_cache_dir)
    }

    /// Warm up ffmpeg sidecar off the critical path. Must be awaited once before
    /// any `invoke`. Runs inside napi's tokio runtime so `tokio::spawn` has a runtime.
    #[napi]
    pub async fn init(&self) -> napi::Result<()> {
        // Resolve / auto-download the ffmpeg binary here so the first media job
        // doesn't pay the download.
        #[cfg(any(feature = "jobs", feature = "export"))]
        tokio::spawn(async {
            match crate::ffmpeg::bootstrap().await {
                Ok(crate::ffmpeg::BootstrapStatus::Ready(v)) => tracing::info!("ffmpeg ready: {v}"),
                Ok(crate::ffmpeg::BootstrapStatus::Unavailable(m)) => {
                    tracing::warn!("ffmpeg unavailable: {m}")
                }
                Err(e) => tracing::warn!("ffmpeg bootstrap error: {e:#}"),
            }
        });

        Ok(())
    }

    #[napi]
    pub async fn invoke(&self, cmd: String, args_json: String) -> napi::Result<String> {
        self.dispatch(&cmd, &args_json)
            .await
            .map_err(Error::from_reason)
    }

    /// Re-point cache + workspace and rotate the per-workspace LogBus — the
    /// pre-broadcast workspace bundle shared by open / save-as / new-workspace
    /// (cache.set_workspace → workspace.set → log_slot.install). The TS persistence
    /// orchestrator calls this BEFORE `replace_state` so any `project:changed`
    /// consumer sees the new workspace first.
    ///
    /// Async: `LogBus::spawn` starts background tasks via `tokio::spawn`, which
    /// needs napi's tokio runtime — a sync `#[napi]` runs on the JS thread with
    /// no runtime and would panic.
    #[napi]
    pub async fn commit_workspace(&self, path: String) -> napi::Result<u32> {
        let path = std::path::PathBuf::from(path);
        self.cache
            .set_workspace(&path)
            .map_err(|e| Error::from_reason(format!("cache set_workspace: {e:#}")))?;
        #[cfg(feature = "jobs")]
        self.import_queue.cancel_all();
        self.workspace.set(path.clone());
        self.log_slot.install(crate::logs::LogBus::spawn(
            &path,
            self.cache.scoped_events(self.events.clone()),
        ));
        Ok(self.cache.generation())
    }

    #[napi]
    pub async fn end_workspace(&self) -> napi::Result<u32> {
        #[cfg(feature = "jobs")]
        self.import_queue.cancel_all();
        self.workspace.clear();
        Ok(self.cache.end_session())
    }

    /// Re-fan-out background derivative jobs for a media list (open-time
    /// regeneration of proxies / thumbnails / waveforms), orchestrated by the
    /// TS host after it loads a project. `media_items_json` is a JSON array of
    /// serialized `MediaItem` (the TS actor's pool values).
    #[napi]
    #[cfg(feature = "jobs")]
    pub async fn enqueue_jobs_for_media(
        &self,
        media_items_json: String,
        expected_generation: Option<u32>,
    ) -> napi::Result<()> {
        let cache = self
            .cache
            .snapshot_expected(expected_generation)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let events = cache.scoped_events(self.events.clone());
        let items: Vec<crate::state::MediaItem> = serde_json::from_str(&media_items_json)
            .map_err(|e| Error::from_reason(format!("parse media list: {e}")))?;
        for item in items {
            cache
                .check_active()
                .map_err(|e| Error::from_reason(e.to_string()))?;
            crate::jobs::enqueue_for_media(
                events.clone(),
                self.log_slot.clone(),
                cache.clone(),
                item,
            );
        }
        Ok(())
    }

    /// The derivatives already cached for each item of `items_json` (a JSON
    /// array of serialized `MediaItem`), as a JSON object `{ <media id>: patch }`
    /// in the `media:derivatives` patch shape; an item with nothing cached is
    /// left out. The open path folds these in before the project is shown, so
    /// cached proxies, waveforms and thumbnails need no job. Reads the cache
    /// only (`jobs::cached_patch`): no job starts and no event is emitted.
    #[napi]
    #[cfg(feature = "jobs")]
    pub async fn hydrate_derivatives(
        &self,
        items_json: String,
        expected_generation: u32,
    ) -> napi::Result<String> {
        let cache = self
            .cache
            .snapshot_expected(Some(expected_generation))
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let items: Vec<crate::state::MediaItem> = serde_json::from_str(&items_json)
            .map_err(|e| Error::from_reason(format!("parse media list: {e}")))?;
        let worker_cache = cache.clone();
        let patches = tokio::task::spawn_blocking(move || {
            let mut patches = serde_json::Map::new();
            for item in &items {
                worker_cache.check_active()?;
                let patch = serde_json::to_value(crate::jobs::cached_patch(&worker_cache, item))?;
                if patch.as_object().is_some_and(|fields| !fields.is_empty()) {
                    patches.insert(item.id.to_string(), patch);
                }
            }
            anyhow::Ok(serde_json::Value::Object(patches))
        })
        .await
        .map_err(|e| Error::from_reason(format!("hydrate join: {e}")))?
        .map_err(|e| Error::from_reason(format!("{e:#}")))?;
        cache
            .check_active()
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(patches.to_string())
    }

    /// Probe + hash a source file into a serialized `MediaItem` — the compute
    /// half of the `import_media` hybrid (body: `commands::media::probe_media_item`).
    /// NO actor write: the TS host applies the insert
    /// (`actor.dispatch('add_media_item', { media })`). A subtitle document is
    /// pooled like any other file, as a `Subtitle` item.
    #[napi]
    #[cfg(feature = "jobs")]
    pub async fn probe_media(
        &self,
        path: String,
        expected_generation: Option<u32>,
        import_id: Option<String>,
    ) -> napi::Result<String> {
        let cache = self
            .cache
            .snapshot_expected(expected_generation)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let buf = std::path::PathBuf::from(&path);
        let mut timer = crate::jobs::diagnostics::StageTimer::new(
            cache.scoped_events(self.events.clone()),
            "probe",
            import_id,
            None,
        );
        let metadata_json = crate::jobs::singleflight::source(&cache, &buf, "probe", async {
            let _permit = tokio::select! {
                permit = crate::resources::import_preparation() => permit?,
                _ = cache.cancelled() => anyhow::bail!("workspace cancelled"),
            };
            timer.start();
            let metadata = crate::io::probe::probe_metadata_scoped(&buf, &cache).await?;
            Ok(serde_json::to_string(&metadata)?)
        })
        .await;
        timer.finish(&metadata_json);
        let metadata_json = metadata_json.map_err(|e| Error::from_reason(format!("{e:#}")))?;
        let metadata = serde_json::from_str(&metadata_json)
            .map_err(|e| Error::from_reason(format!("{e:#}")))?;
        cache
            .check_active()
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let item = crate::commands::media::media_item_from_metadata(buf, metadata)
            .map_err(Error::from_reason)?;
        serde_json::to_string(&item).map_err(|e| Error::from_reason(e.to_string()))
    }

    /// Standalone BLAKE3 hash of a source file — the "lightweight hash step" of
    /// the hash-first import. The probe is stat-only
    /// (instant timeline appearance) and the item carries a provisional hash; the
    /// TS host runs this pass next, sets the real hash, THEN enqueues derivatives,
    /// so jobs bake the final cache key and never touch a pending alias. Pure
    /// compute (path → hex); reuses io::probe::hash_and_stat. spawn_blocking — the
    /// full read is blocking I/O.
    #[napi]
    #[cfg(feature = "jobs")]
    pub async fn hash_media_source(
        &self,
        path: String,
        expected_generation: Option<u32>,
        import_id: Option<String>,
    ) -> napi::Result<String> {
        let cache = self
            .cache
            .snapshot_expected(expected_generation)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let buf = std::path::PathBuf::from(&path);
        let mut timer = crate::jobs::diagnostics::StageTimer::new(
            cache.scoped_events(self.events.clone()),
            "hash",
            import_id,
            None,
        );
        let hash = crate::jobs::singleflight::source(&cache, &buf, "hash", async {
            let permit = tokio::select! {
                permit = crate::resources::import_preparation() => permit?,
                _ = cache.cancelled() => anyhow::bail!("workspace cancelled"),
            };
            timer.start();
            let worker_cache = cache.clone();
            let worker_path = buf.clone();
            let facts = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                crate::io::probe::hash_and_stat_scoped(&worker_path, Some(&worker_cache))
            })
            .await??;
            cache.check_active()?;
            Ok(facts.blake3_hex)
        })
        .await;
        timer.finish(&hash);
        let hash = hash.map_err(|e| Error::from_reason(format!("{e:#}")))?;
        cache
            .check_active()
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(hash)
    }

    /// auto_split_by_shot hybrid compute: the WHOLE-source shot report for
    /// `media` under `opts_json` detection settings, from the VSHOT cache
    /// (`jobs::shot::cached_source_report` — computed + written through on a
    /// miss). Returns `ShotReport` JSON `{ shots, cut_scores }` in
    /// SOURCE-ABSOLUTE time; the TS host clips it to the layer's
    /// `[src_in_us, src_out_us]` window and maps the interior shot boundaries to
    /// timeline time before it splits (and drops markers). This is the SAME
    /// content-addressed cache + params the `analyze_clips` tool uses (`opts_json`
    /// defaults per `parse_shot_opts`) — an agent's prior `analyze_clips` at the
    /// same params is a cache HIT here, and vice-versa. NO actor write: the
    /// split / marker writes are the TS actor's.
    #[napi]
    #[cfg(feature = "jobs")]
    pub async fn analyze_shots(
        &self,
        media_json: String,
        opts_json: String,
    ) -> napi::Result<String> {
        let media: crate::state::MediaItem = serde_json::from_str(&media_json)
            .map_err(|e| Error::from_reason(format!("parse media: {e}")))?;
        let opts = parse_shot_opts(&opts_json).map_err(Error::from_reason)?;
        let report = crate::jobs::shot::cached_source_report(&self.cache.snapshot(), &media, &opts)
            .await
            .map_err(|e| Error::from_reason(format!("shot analysis: {e:#}")))?;
        serde_json::to_string(&report).map_err(|e| Error::from_reason(e.to_string()))
    }

    /// One labelled contact sheet of source frames, for the MCP host's
    /// `analyze_composition_shots { sheet: true }`: `cells_json` is
    /// `[{ media: MediaItem, src_us, label }]` (1..=24), answered as
    /// `{ jpeg (base64), width, height, columns }`. The same composer and frame
    /// cache as `analyze_clips { sheet: true }`.
    #[napi]
    #[cfg(feature = "jobs")]
    pub async fn compose_frame_sheet(&self, cells_json: String) -> napi::Result<String> {
        #[derive(serde::Deserialize)]
        struct CellArg {
            media: crate::state::MediaItem,
            src_us: i64,
            label: String,
        }
        let args: Vec<CellArg> = serde_json::from_str(&cells_json)
            .map_err(|e| Error::from_reason(format!("parse cells: {e}")))?;
        let cells: Vec<crate::jobs::frame_sheet::Cell> = args
            .iter()
            .map(|c| crate::jobs::frame_sheet::Cell {
                media: &c.media,
                src_us: c.src_us,
                label: c.label.clone(),
            })
            .collect();
        let sheet = crate::jobs::frame_sheet::compose(&self.cache.snapshot(), &cells)
            .await
            .map_err(|e| Error::from_reason(format!("frame sheet: {e:#}")))?;
        use base64::Engine;
        Ok(serde_json::json!({
            "jpeg": base64::engine::general_purpose::STANDARD.encode(&sheet.jpeg),
            "width": sheet.width,
            "height": sheet.height,
            "columns": sheet.columns,
        })
        .to_string())
    }

    /// The threshold the floor scan runs at (`jobs::shot::FLOOR_SENSITIVITY`).
    /// Exposed so the threshold control's lower bound comes from the scan that
    /// produced the candidates instead of a TS-side literal, which would be a
    /// second source of truth free to drift from the cached reports.
    #[napi]
    #[cfg(feature = "jobs")]
    pub fn shot_floor_sensitivity(&self) -> f64 {
        crate::jobs::shot::FLOOR_SENSITIVITY as f64
    }

    /// The detection defaults as JSON `{ sensitivity, min_shot_us }` — what any
    /// caller that leaves either parameter out gets, on every path
    /// (`jobs::shot::DEFAULT_SENSITIVITY` / `DEFAULT_MIN_SHOT_US`). Exposed for
    /// the same reason as `shot_floor_sensitivity`: the TS side needs the
    /// numbers (a split's `drop_short_us` falls back to the spacing default),
    /// and a literal there would be a twin of these two constants.
    #[napi]
    #[cfg(feature = "jobs")]
    pub fn shot_default_opts(&self) -> String {
        serde_json::to_string(&ShotDefaultOpts {
            sensitivity: crate::jobs::shot::DEFAULT_SENSITIVITY,
            min_shot_us: crate::jobs::shot::DEFAULT_MIN_SHOT_US,
        })
        .expect("two numbers serialize")
    }

    /// The WHOLE-source floor scan for `media`, from the VSHOT cache
    /// (`jobs::shot::cached_source_report` at `jobs::shot::floor_opts` —
    /// computed + written through on a miss). Returns `ShotReport` JSON
    /// `{ shots, cut_scores }` in SOURCE-ABSOLUTE time. The shot-review Panel's
    /// Analyze action and the canonical cut-list producer both call this once per
    /// source, then narrow the result with `reduce_shot_report`; one decode
    /// serves every threshold at or above the floor. NO actor write.
    #[napi]
    #[cfg(feature = "jobs")]
    pub async fn analyze_shots_floor(&self, media_json: String) -> napi::Result<String> {
        let media: crate::state::MediaItem = serde_json::from_str(&media_json)
            .map_err(|e| Error::from_reason(format!("parse media: {e}")))?;
        let report = crate::jobs::shot::cached_source_report(
            &self.cache.snapshot(),
            &media,
            &crate::jobs::shot::floor_opts(),
        )
        .await
        .map_err(|e| Error::from_reason(format!("shot analysis: {e:#}")))?;
        serde_json::to_string(&report).map_err(|e| Error::from_reason(e.to_string()))
    }

    /// Whether `media`'s floor scan is already on disk
    /// (`jobs::shot::is_report_cached`). A probe, never a scan — the Panel calls
    /// it on every selection change to decide between rendering rows and offering
    /// an Analyze action, and a whole-source decode must not be startable by
    /// selecting a clip.
    #[napi]
    #[cfg(feature = "jobs")]
    pub async fn shot_floor_report_cached(&self, media_json: String) -> napi::Result<bool> {
        let media: crate::state::MediaItem = serde_json::from_str(&media_json)
            .map_err(|e| Error::from_reason(format!("parse media: {e}")))?;
        Ok(crate::jobs::shot::is_report_cached(
            &self.cache.snapshot(),
            &media,
            &crate::jobs::shot::floor_opts(),
        ))
    }

    /// Measure the spans in `spans_json` (`[{ t_start_us, t_end_us }]`) for
    /// `media` and answer with a `SpanStats` array in request order
    /// (`jobs::shot::stats::attach_span_stats`). The on-demand half of the
    /// floor-scan split: the scan is timing-only, so brightness / motion /
    /// sharpness and the black / freeze / fade flags come from here, over the
    /// spans a reviewer actually kept rather than over every candidate a low
    /// threshold admits.
    ///
    /// EXPENSIVE per span the sidecar has not seen — three ffmpeg extracts each —
    /// and free per span it has, which is why only a deliberate press reaches
    /// it. NO actor write.
    ///
    /// Ranges are validated at this boundary like `reduce_shot_report`'s, so a
    /// malformed span is named by index and nothing is measured.
    #[napi]
    #[cfg(feature = "jobs")]
    pub async fn attach_shot_stats(
        &self,
        media_json: String,
        spans_json: String,
    ) -> napi::Result<String> {
        let media: crate::state::MediaItem = serde_json::from_str(&media_json)
            .map_err(|e| Error::from_reason(format!("parse media: {e}")))?;
        let spans = parse_span_requests(&spans_json, media.metadata.duration_us)
            .map_err(Error::from_reason)?;
        let stats =
            crate::jobs::shot::stats::attach_span_stats(&self.cache.snapshot(), &media, &spans)
                .await
                .map_err(|e| Error::from_reason(format!("shot span stats: {e:#}")))?;
        serde_json::to_string(&stats).map_err(|e| Error::from_reason(e.to_string()))
    }

    /// Re-derive a shot list from an already-scanned `ShotReport` JSON at
    /// `sensitivity` / `min_shot_us`, viewed through `[in_us, out_us]`
    /// (`jobs::shot::reduce`). The cheap half of the floor-scan / reduce split,
    /// and the single producer of the canonical cut list both apply verbs
    /// consume — which is what keeps markers on exactly the frames splits land
    /// on. Synchronous because it is pure: no I/O, no frame sampling. Range
    /// validation mirrors `parse_shot_opts`, so the same bad threshold is
    /// rejected the same way on both paths.
    #[napi]
    #[cfg(feature = "jobs")]
    pub fn reduce_shot_report(
        &self,
        report_json: String,
        sensitivity: f64,
        min_shot_us: i64,
        in_us: i64,
        out_us: i64,
    ) -> napi::Result<String> {
        if !(0.0..=1.0).contains(&sensitivity) {
            return Err(Error::from_reason(format!(
                "sensitivity {sensitivity} must be in [0.0, 1.0]"
            )));
        }
        if min_shot_us <= 0 {
            return Err(Error::from_reason(format!(
                "min_shot_us {min_shot_us} must be positive"
            )));
        }
        let report: crate::jobs::shot::ShotReport = serde_json::from_str(&report_json)
            .map_err(|e| Error::from_reason(format!("parse shot report: {e}")))?;
        let reduced =
            crate::jobs::shot::reduce(&report, sensitivity as f32, min_shot_us, in_us, out_us);
        serde_json::to_string(&reduced).map_err(|e| Error::from_reason(e.to_string()))
    }

    /// Pure parse half of the `apply_subtitles` hybrid: the TS host reads the
    /// `Subtitle` pool item's file and hands its body here. Validates the body,
    /// sniffs/applies the format, runs the parser, and returns a JSON string
    /// `{ cues: Cue[], simplified: boolean }`. NO actor write — the TS host
    /// shifts the cues and applies the caption-track write via
    /// `actor.dispatch('add_caption_track', …)`. `format` is one of
    /// "srt"/"ass"/"vtt" (case-insensitive) or null to auto-sniff.
    #[napi]
    pub async fn parse_subtitles(
        &self,
        body: String,
        format: Option<String>,
    ) -> napi::Result<String> {
        let fmt = format
            .map(|f| f.parse::<crate::subtitles::SubFormat>())
            .transpose()
            .map_err(Error::from_reason)?;
        let (cues, simplified) =
            crate::subtitles::parse_subtitle_cues(&body, fmt).map_err(Error::from_reason)?;
        serde_json::to_string(&serde_json::json!({ "cues": cues, "simplified": simplified }))
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    /// Queue the background workspace-copy job for an already-inserted media item
    /// (the write half of the `import_media` hybrid is the COPY's path/hash result,
    /// re-routed through the `media:workspace_paths` seam in `import.rs`). Reads the
    /// workspace internally; no-op when none is set (the item keeps referencing the
    /// original source). The copy job's write-back is seam-routed (the TS host
    /// applies it), so no actor handle is threaded through. Answers the
    /// project path `Media/<name>` (`/` on every OS) the copy is reserved to land at, so
    /// `import_media` can say where the pooled file will be before the copy
    /// ran; `null` when nothing was queued.
    #[napi]
    #[cfg(feature = "jobs")]
    pub async fn enqueue_workspace_copy(
        &self,
        media_id: String,
        source_path: String,
        expected_generation: Option<u32>,
    ) -> napi::Result<Option<String>> {
        let cache = self
            .cache
            .snapshot_expected(expected_generation)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let id = uuid::Uuid::parse_str(&media_id)
            .map_err(|e| Error::from_reason(format!("media_id: {e}")))?;
        if self.workspace.current().is_none() {
            return Ok(None);
        }
        let ws = cache
            .current_root()
            .parent()
            .expect("workspace cache has a parent")
            .to_path_buf();
        Ok(self
            .import_queue
            .enqueue_scoped(id, std::path::PathBuf::from(source_path), ws, cache)
            .map(|rel| rel.as_str().to_owned()))
    }

    /// Cancel the clip-compute job the host started with this `job_id`
    /// (`transcribe_clip` / `describe_clip`). True when a live job was found:
    /// its `mcp_call_tool` then resolves with error code `cancelled`, and the
    /// ffmpeg / model children it owned are killed as its future drops. False
    /// for an unknown or already finished id.
    #[napi]
    pub fn cancel_compute_job(&self, job_id: String) -> bool {
        self.compute_jobs.cancel(&job_id)
    }
}

#[cfg(feature = "export")]
#[napi]
impl Backend {
    /// Stream one raw (packed rawvideo) frame to the active video sink over
    /// native IPC. Binary in, no JSON — bypasses the `invoke` dispatcher.
    /// See docs/export-ipc-transport.md.
    #[napi]
    pub async fn export_video_sink_write(
        &self,
        bytes: napi::bindgen_prelude::Buffer,
    ) -> napi::Result<()> {
        // Time the per-frame copy (deferred-opt signal — see docs/export-ipc-transport.md).
        let t = std::time::Instant::now();
        let data = bytes.to_vec();
        let copy_ns = t.elapsed().as_nanos() as u64;
        crate::export::videosink::video_sink_write(&self.video_sink, data, copy_ns)
            .await
            .map_err(napi::Error::from_reason)
    }
}

// A feature-gated `#[napi] impl` must be a WHOLE block: a method-level `#[cfg]`
// still emits the generated `_c_callback`, which then fails to resolve (E0425).
#[cfg(feature = "speech")]
#[napi]
impl Backend {
    /// synthesize_speech hybrid compute: validate text → pick
    /// synthesizer → content-addressed cache key → synthesize+write if not cached
    /// → spawn_blocking probe → build `MediaItem`. Returns JSON
    /// `{ media_item: MediaItem, duration_us: i64, cached: boolean }`.
    /// NO actor write — the TS host applies the add_media_item + add Audio layer
    /// (Voiceover role) writes via the authoritative actor.
    #[napi]
    pub async fn synthesize_speech_compute(&self, args_json: String) -> napi::Result<String> {
        let args: crate::mcp::SynthesizeSpeechArgs =
            serde_json::from_str(&args_json).map_err(|e| Error::from_reason(e.to_string()))?;
        let (media_item, cached) = crate::mcp::synthesize_speech_audio(self, &args)
            .await
            .map_err(|e| Error::from_reason(e.message))?;
        let duration_us = media_item.metadata.duration_us.unwrap_or(0);
        serde_json::to_string(&serde_json::json!({
            "media_item": media_item,
            "duration_us": duration_us,
            "cached": cached,
        }))
        .map_err(|e| Error::from_reason(e.to_string()))
    }

    /// The Voiceover dialog's read of the selected provider: the same args
    /// (`{ speech_config, voiceover_backend, voiceover_model }`) and JSON as the
    /// `list_voices` tool — `{ provider, model, max_chars, format, voices: [{
    /// id, name, labels, preview_url }] }`.
    #[napi]
    pub async fn list_voices_compute(&self, args_json: String) -> napi::Result<String> {
        let args: crate::mcp::ListVoicesArgs =
            serde_json::from_str(&args_json).map_err(|e| Error::from_reason(e.to_string()))?;
        let list = crate::mcp::list_voices_of(&args)
            .await
            .map_err(|e| Error::from_reason(e.message))?;
        serde_json::to_string(&list).map_err(|e| Error::from_reason(e.to_string()))
    }
}

#[cfg(feature = "mcp")]
#[napi]
impl Backend {
    #[napi]
    pub async fn mcp_catalog(&self) -> napi::Result<String> {
        Ok(serde_json::to_string(&crate::mcp::catalog()).unwrap())
    }

    #[napi]
    pub async fn mcp_call_tool(&self, name: String, args_json: String) -> napi::Result<String> {
        Ok(crate::mcp::reply(
            crate::mcp::dispatch_tool(self, &name, &args_json).await,
        ))
    }

    #[napi]
    pub async fn mcp_read_resource(
        &self,
        uri: String,
        state_json: Option<String>,
    ) -> napi::Result<String> {
        // The TS MCP host injects the { project } / { media } slice the Rust
        // compute resources need; empty for stateless reads (meter).
        let state = state_json.as_deref().unwrap_or("{}");
        Ok(crate::mcp::reply(
            crate::mcp::read_resource(self, &uri, state).await,
        ))
    }

    #[napi]
    pub async fn mcp_list_prompts(&self) -> napi::Result<String> {
        Ok(serde_json::to_string(&crate::mcp::list_prompts()).unwrap())
    }

    #[napi]
    pub async fn mcp_get_prompt(&self, name: String, args_json: String) -> napi::Result<String> {
        let args: serde_json::Value =
            serde_json::from_str(&args_json).unwrap_or(serde_json::json!({}));
        Ok(crate::mcp::reply(crate::mcp::get_prompt(
            &name,
            args.as_object(),
        )))
    }
}

// NOTE: `napi::bindgen_prelude::*` re-exports a `Result` alias whose error type
// is `napi::Error`. The plain-Rust dispatch surface below speaks
// `std::result::Result<_, String>`, so spell it out fully to dodge that alias.
impl Backend {
    /// Convenience variant that takes a typed `Arc<VecEventSink>` and upcasts it
    /// for `new_for_test`, so a test can keep its own handle on the sink to
    /// assert on emitted events.
    #[cfg(test)]
    pub fn new_for_test_with_sink(sink: Arc<crate::events::VecEventSink>) -> Self {
        Self::new_for_test(sink as Arc<dyn EventSink>)
    }

    /// Plain (non-napi) constructor for tests: roots config + cache in an
    /// instance-unique temp dir and runs the identical store/tracing setup as
    /// the napi `new`. No `ThreadsafeFunction` / napi env required.
    ///
    /// Each call appends a process-wide monotonic counter to the temp-dir name
    /// (`weftcut-test-<pid>-<n>`) so two backends in one test binary — e.g. a
    /// save-in-A / open-in-B round-trip — never share a config + cache root.
    #[cfg(test)]
    pub fn new_for_test(events: Arc<dyn EventSink>) -> Self {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let base = std::env::temp_dir().join(format!("weftcut-test-{}-{}", std::process::id(), n));
        let config_dir = base.join("config").to_string_lossy().to_string();
        let cache_dir = base.join("cache").to_string_lossy().to_string();
        build_backend(events, config_dir, cache_dir)
    }

    pub async fn dispatch(&self, cmd: &str, args: &str) -> std::result::Result<String, String> {
        // Only native / persistence-store / slice-injected-read channels reach
        // here. Every project mutation, history op, project-summary read, and
        // project_open/save persistence op routes to the TS state actor (the sole
        // writer) in Electron main; their Rust fallback arms were deleted with the
        // actor. The kept set covers the router's 'rust' allowlist (PURE_NATIVE ∪
        // PERSISTENCE ∪ SLICE_INJECTED_READS — the latter take their state slice as
        // a call argument) PLUS the channels Electron main forwards straight to
        // `invoke` without consulting the router: SINGLE_MEDIA_CHANNELS
        // (state/single-media-forward.ts) and the model-verification arms
        // main/model-feature.ts invokes. The hybrid compute halves are dispatched
        // via dedicated napi methods (probe_media / parse_subtitles /
        // synthesize_speech_compute / …), not this match.
        match cmd {
            "ping" => Ok(serde_json::to_string(crate::commands::prefs::ping()).unwrap()),
            // ---- prefs / settings / logs ----
            "workspace_dir" => ser(crate::commands::prefs::workspace_dir(self).await),
            "log_list" => ser(crate::commands::prefs::log_list(self).await),
            "log_clear" => ser(crate::commands::prefs::log_clear(self).await),
            "log_emit" => {
                let a: crate::commands::prefs::LogEmitArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                if let Some(generation) = a.expected_generation {
                    let slot = self.log_slot.snapshot();
                    if self.cache.snapshot_expected(Some(generation)).is_ok() {
                        slot.emit(a.input);
                    }
                    return Ok("null".into());
                }
                ser(crate::commands::prefs::log_emit(self, a.input).await)
            }
            "log_dir_path" => ser(crate::commands::prefs::log_dir_path(self).await),
            // App-managed content (ADR 0039): stateless tar extraction
            // (bzip2 or gzip) for the main-process downloader. Main-only —
            // router.ts never classifies it, so the renderer cannot reach it.
            "content_extract_archive" => {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct ExtractArchiveArgs {
                    archive_path: String,
                    dest_dir: String,
                }
                let a: ExtractArchiveArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::content::extract_tar(a.archive_path, a.dest_dir).await)
            }
            // Packed projects (ADR 0178). Main-only like content extraction:
            // main picks the files and the allowed top-level names. A run is
            // a compute job under `jobId`, so `cancel_compute_job` stops it.
            "project_pack" | "project_unpack" => {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct PackArgs {
                    job_id: String,
                    /// Pack: the project folder. Unpack: the new folder.
                    folder: String,
                    archive: String,
                    #[serde(default)]
                    files: Vec<crate::state::project_path::ProjectRelPath>,
                    #[serde(default)]
                    allowed_top: Vec<String>,
                    #[serde(default)]
                    app_version: String,
                    #[serde(default)]
                    schema_version: u32,
                }
                let a: PackArgs = serde_json::from_str(args).map_err(|e| e.to_string())?;
                let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                let flag = cancel.clone();
                let events = self.events.clone();
                let job_id = a.job_id.clone();
                let packing = cmd == "project_pack";
                let work = async move {
                    let _cancel_on_drop = crate::commands::project_pack::CancelOnDrop(flag);
                    tokio::task::spawn_blocking(move || {
                        use crate::commands::project_pack as pp;
                        let step = std::sync::atomic::AtomicU64::new(0);
                        let progress = |p: pp::PackProgress| {
                            // About 200 events a run, plus the last.
                            let bucket = p.done.saturating_mul(200).checked_div(p.total).unwrap_or(0);
                            if p.done == p.total || bucket > step.swap(bucket, std::sync::atomic::Ordering::Relaxed) {
                                events.emit("project_pack:progress", serde_json::json!({ "jobId": a.job_id, "done": p.done, "total": p.total }));
                            }
                        };
                        let run = pp::Run { cancel: &cancel, progress: &progress };
                        let folder = std::path::Path::new(&a.folder);
                        let archive = std::path::Path::new(&a.archive);
                        if packing {
                            pp::pack(folder, archive, &a.files, &a.app_version, a.schema_version, &run)
                                .map(|m| serde_json::json!({ "files": m.files.len() }))
                        } else {
                            pp::unpack(archive, folder, &a.allowed_top, &run).map(|n| serde_json::json!({ "files": n }))
                        }
                    })
                    .await
                };
                match self.compute_jobs.run(Some(&job_id), work).await {
                    Ok(Ok(Ok(value))) => Ok(value.to_string()),
                    Ok(Ok(Err(e))) => Err(e.to_string()),
                    Ok(Err(join)) => Err(join.to_string()),
                    Err(_) => Err("cancelled".into()),
                }
            }
            "project_pack_inspect" => {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct InspectArgs {
                    archive: String,
                    allowed_top: Vec<String>,
                }
                let a: InspectArgs = serde_json::from_str(args).map_err(|e| e.to_string())?;
                let seen = tokio::task::spawn_blocking(move || {
                    crate::commands::project_pack::inspect(
                        std::path::Path::new(&a.archive),
                        &a.allowed_top,
                    )
                })
                .await
                .map_err(|e| e.to_string())?;
                ser(seen.map_err(|e| e.to_string()))
            }
            #[cfg(feature = "jobs")]
            "import_cancel" => {
                let a: crate::commands::MediaIdArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::media::import_cancel(self, a.media_id).await)
            }
            #[cfg(feature = "jobs")]
            "import_queue_list" => ser(crate::commands::media::import_queue_list(self).await),
            #[cfg(feature = "jobs")]
            "get_media_thumbnail" => {
                let a: crate::commands::MediaItemArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                let cache = self.cache.snapshot();
                let result = crate::commands::media::get_media_thumbnail(a.item.clone()).await;
                ser(crate::commands::media::recover_derivative_read(
                    self, cache, a.item, true, result,
                ))
            }
            #[cfg(feature = "jobs")]
            "get_waveform_peaks" => {
                let a: crate::commands::MediaItemArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                let cache = self.cache.snapshot();
                let result = crate::commands::media::get_waveform_peaks(a.item.clone()).await;
                ser(crate::commands::media::recover_derivative_read(
                    self, cache, a.item, false, result,
                ))
            }
            #[cfg(feature = "jobs")]
            "get_waveform_levels" => {
                let a: crate::commands::media::WaveformLevelsArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                let item = a.item.clone();
                let processed = a.waveform_path.is_some();
                let cache = self.cache.snapshot();
                let result = crate::commands::media::get_waveform_levels(a).await;
                if processed {
                    ser(result)
                } else {
                    ser(crate::commands::media::recover_derivative_read(
                        self, cache, item, false, result,
                    ))
                }
            }
            #[cfg(feature = "jobs")]
            "get_waveform_tile" => {
                let a: crate::commands::media::WaveformTileArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                let item = a.item.clone();
                let processed = a.waveform_path.is_some();
                let cache = self.cache.snapshot();
                let result = crate::commands::media::get_waveform_tile(a).await;
                if processed {
                    ser(result)
                } else {
                    ser(crate::commands::media::recover_derivative_read(
                        self, cache, item, false, result,
                    ))
                }
            }
            #[cfg(feature = "jobs")]
            "get_filmstrip_tile" => {
                let a: crate::commands::media::FilmstripTileArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::media::get_filmstrip_tile(self, a).await)
            }
            #[cfg(feature = "jobs")]
            "ensure_full_proxy" => {
                let a: crate::commands::MediaItemArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::media::ensure_full_proxy(self, a.item).await)
            }
            #[cfg(feature = "jobs")]
            "generate_quick_proxy" => {
                let a: crate::commands::MediaItemArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::media::generate_quick_proxy(self, a.item).await)
            }
            #[cfg(feature = "jobs")]
            "ensure_conform" => {
                let a: crate::commands::MediaItemArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::media::ensure_conform(self, a.item).await)
            }
            // Audio-effect bake primitives (ADR 0063). Explicit paths + a
            // finished ffmpeg graph in, artifact paths out — no state slice.
            #[cfg(feature = "jobs")]
            "measure_conform_rms" => {
                let a: crate::commands::media::MeasureConformRmsArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::media::measure_conform_rms(a).await)
            }
            #[cfg(feature = "jobs")]
            "prepare_retimed_audio" => {
                #[derive(serde::Deserialize)]
                struct A {
                    project: crate::state::Project,
                    composition_id: uuid::Uuid,
                    #[serde(default)]
                    layer_audio_sources: std::collections::HashMap<uuid::Uuid, std::path::PathBuf>,
                }
                let a: A = serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::audio::retime::prepare(
                    &a.project,
                    a.composition_id,
                    &a.layer_audio_sources,
                )
                .await
                .map_err(|e| format!("{e:#}")))
            }
            #[cfg(feature = "jobs")]
            "bake_audio_fx" => {
                let a: crate::commands::media::BakeAudioFxArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::media::bake_audio_fx(self, a).await)
            }
            #[cfg(feature = "jobs")]
            "cancel_audio_fx" => {
                let a: crate::commands::media::CancelAudioFxArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::media::cancel_audio_fx(a).await)
            }
            #[cfg(feature = "jobs")]
            "build_peaks_for_vconf" => {
                let a: crate::commands::media::BuildPeaksForVconfArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::media::build_peaks_for_vconf(self, a).await)
            }
            #[cfg(feature = "jobs")]
            "report_audio_meter" => {
                #[derive(serde::Deserialize)]
                struct A {
                    report: crate::commands::media::AudioMeterReport,
                }
                let a: A = serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::media::report_audio_meter(self, a.report).await)
            }
            #[cfg(feature = "export")]
            "export_project_audio_only" => {
                let _stage = self.export_cancel.stage()?;
                let a: crate::commands::ExportAudioOnlyArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::export::export_project_audio_only(
                    self,
                    a.project,
                    a.output_path,
                    a.audio,
                    a.start_us,
                    a.end_us,
                    a.layer_audio_sources,
                    a.finalization_id,
                )
                .await)
            }
            #[cfg(feature = "export")]
            "mux_export" => {
                let _stage = self.export_cancel.stage()?;
                let a: crate::commands::MuxExportArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::export::mux_export(
                    self,
                    a.video_path,
                    a.audio_path,
                    a.output_path,
                    a.finalization_id,
                    a.audio_required,
                    a.staging_output,
                )
                .await)
            }
            #[cfg(feature = "export")]
            "ensure_export_audio_conform" => {
                let a: crate::commands::ExportConformArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::export::ensure_export_audio_conform(
                    self, a.project, a.start_us, a.end_us,
                )
                .await)
            }
            #[cfg(feature = "export")]
            "export_video_sink_start" => {
                let _stage = self.export_cancel.stage()?;
                #[derive(serde::Deserialize)]
                struct A {
                    args: crate::export::videosink::VideoSinkStartArgs,
                }
                let a: A = serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(
                    crate::export::videosink::export_video_sink_start_cancellable(
                        &self.video_sink,
                        &self.encoder_registry,
                        &self.log_slot,
                        a.args,
                        &self.export_cancel,
                    )
                    .await,
                )
            }
            #[cfg(feature = "export")]
            "export_video_encoder" => {
                let _stage = self.export_cancel.stage()?;
                #[derive(serde::Deserialize)]
                struct A {
                    args: crate::export::videosink::VideoSinkStartArgs,
                }
                let a: A = serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(
                    crate::export::videosink::export_video_encoder(
                        &self.encoder_registry,
                        a.args,
                        &self.export_cancel,
                    )
                    .await,
                )
            }
            #[cfg(feature = "export")]
            "export_video_sink_finish" => {
                let _stage = self.export_cancel.stage()?;
                ser(crate::export::videosink::export_video_sink_finish(&self.video_sink).await)
            }
            #[cfg(feature = "export")]
            "export_begin" => ser(self.export_cancel.begin()),
            #[cfg(feature = "export")]
            "export_cancel" => {
                self.export_cancel.cancel();
                crate::export::videosink::export_video_sink_cancel(&self.video_sink).await?;
                self.export_cancel.drained().await;
                // A start admitted before cancellation may have finished spawning.
                ser(crate::export::videosink::export_video_sink_cancel(&self.video_sink).await)
            }
            #[cfg(feature = "export")]
            "export_prepare_output" => {
                #[derive(serde::Deserialize)]
                struct A {
                    output: std::path::PathBuf,
                }
                let a: A = serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::export::publication::prepare(&a.output).map_err(|e| format!("{e:#}")))
            }
            #[cfg(feature = "export")]
            "export_publish_output" => {
                self.export_cancel.check().map_err(|e| e.to_string())?;
                let a = serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::export::publication::publish(a).map_err(|e| format!("{e:#}")))
            }
            #[cfg(feature = "export")]
            "export_video_sink_cancel" => {
                ser(crate::export::videosink::export_video_sink_cancel(&self.video_sink).await)
            }
            #[cfg(feature = "speech")]
            "settings_verify_model" => {
                let a = serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::model_verify::verify_model_job(a).await)
            }
            #[cfg(feature = "speech")]
            "settings_cancel_model_verification" => {
                let a: crate::commands::model_verify::CancelVerificationArgs =
                    serde_json::from_str(args).map_err(|e| e.to_string())?;
                ser(crate::commands::model_verify::cancel_verification(
                    &a.request_id,
                ))
            }
            other => Err(format!("unknown command: '{other}'")),
        }
    }
}

/// Serialize a typed command result into the dispatcher's JSON-string contract.
pub(crate) fn ser<T: Serialize>(
    r: std::result::Result<T, String>,
) -> std::result::Result<String, String> {
    r.and_then(|v| serde_json::to_string(&v).map_err(|e| e.to_string()))
}

#[cfg(test)]
mod tests {
    use chrono::Utc;

    use super::*;
    use crate::events::VecEventSink;

    /// Poll `sink.names()` until `name` appears or `timeout_ms` elapses.
    /// Returns `true` as soon as the event is seen, `false` on timeout.
    async fn wait_for_event(sink: &VecEventSink, name: &str, timeout_ms: u64) -> bool {
        let start = std::time::Instant::now();
        while start.elapsed() < std::time::Duration::from_millis(timeout_ms) {
            if sink.names().iter().any(|n| n == name) {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        sink.names().iter().any(|n| n == name)
    }

    /// `parse_shot_opts` applies the analyze_clips defaults and validates ranges.
    /// `{}` → sensitivity 0.4 / min_shot_us 500000 / stats+events on (the exact
    /// key analyze_clips' default computes, so the two share one VSHOT entry);
    /// `passes` selects the per-shot passes; bad ranges / unknown tags reject.
    #[cfg(feature = "jobs")]
    #[tokio::test]
    async fn parse_shot_opts_defaults_and_validation() {
        let d = parse_shot_opts("{}").unwrap();
        assert_eq!(d.sensitivity, crate::jobs::shot::DEFAULT_SENSITIVITY);
        assert_eq!(d.min_shot_us, crate::jobs::shot::DEFAULT_MIN_SHOT_US);
        // What TS receives when it asks for the defaults is exactly what an
        // omitted parameter resolves to here — the one place the two agree.
        let b = Backend::new_for_test(Arc::new(VecEventSink::new()));
        let raw = b.shot_default_opts();
        let wire: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            wire["sensitivity"].as_f64().map(|s| s as f32),
            Some(d.sensitivity)
        );
        assert_eq!(wire["min_shot_us"], d.min_shot_us);
        // The f32 as declared (`0.4`), not its f64 widening.
        assert_eq!(
            wire["sensitivity"].to_string(),
            d.sensitivity.to_string(),
            "{raw}"
        );
        assert!(d.stats && d.events, "default = all passes on");

        // Explicit fields override; passes narrows the per-shot sampling.
        let o = parse_shot_opts(r#"{"sensitivity":0.2,"min_shot_us":250000,"passes":["shots"]}"#)
            .unwrap();
        assert_eq!(o.sensitivity, 0.2);
        assert_eq!(o.min_shot_us, 250_000);
        assert!(!o.stats && !o.events, "only \"shots\" requested");
        let se = parse_shot_opts(r#"{"passes":["stats"]}"#).unwrap();
        assert!(se.stats && !se.events);

        // Validation: out-of-range sensitivity, non-positive min, unknown pass.
        assert!(parse_shot_opts(r#"{"sensitivity":1.5}"#).is_err());
        assert!(parse_shot_opts(r#"{"min_shot_us":0}"#).is_err());
        assert!(parse_shot_opts(r#"{"passes":["bogus"]}"#).is_err());
        assert!(parse_shot_opts("not json").is_err());
    }

    /// The span boundary takes a JSON array of spans and refuses a malformed one
    /// whole, by index — nothing is measured, so a typo cannot spend three
    /// ffmpeg extracts on a span that does not exist.
    #[cfg(feature = "jobs")]
    #[test]
    fn parse_span_requests_validates_every_span() {
        let ok = parse_span_requests(
            r#"[{"t_start_us":0,"t_end_us":2000000},{"t_start_us":2000000,"t_end_us":6000000}]"#,
            Some(6_000_000),
        )
        .unwrap();
        assert_eq!(ok, vec![(0, 2_000_000), (2_000_000, 6_000_000)]);
        // An empty request is legal and asks for nothing.
        assert!(parse_span_requests("[]", Some(6_000_000))
            .unwrap()
            .is_empty());

        assert!(parse_span_requests("{}", Some(6_000_000)).is_err()); // not an array
        assert!(parse_span_requests("not json", None).is_err());
        assert!(parse_span_requests(r#"[{"t_start_us":-1,"t_end_us":10}]"#, None).is_err());
        // Zero-length and inverted: neither is a span with frames in it.
        assert!(parse_span_requests(r#"[{"t_start_us":10,"t_end_us":10}]"#, None).is_err());
        assert!(parse_span_requests(r#"[{"t_start_us":10,"t_end_us":5}]"#, None).is_err());
        // Past the end of a source whose duration IS known …
        let past = parse_span_requests(r#"[{"t_start_us":0,"t_end_us":7000000}]"#, Some(6_000_000))
            .unwrap_err();
        assert!(
            past.contains("spans[0]") && past.contains("duration"),
            "got: {past}"
        );
        // … and accepted where there is no measured end to compare against.
        assert!(parse_span_requests(r#"[{"t_start_us":0,"t_end_us":7000000}]"#, None).is_ok());
    }

    /// The reduce boundary reports the floor the scan runs at, re-derives a shot
    /// list from report JSON alone, and rejects the same out-of-range params
    /// `parse_shot_opts` does.
    #[cfg(feature = "jobs")]
    #[test]
    fn reduce_shot_report_narrows_a_report_and_validates_params() {
        let sink = std::sync::Arc::new(crate::events::VecEventSink::new());
        let b = Backend::new_for_test(sink as std::sync::Arc<dyn crate::events::EventSink>);
        assert_eq!(
            b.shot_floor_sensitivity(),
            crate::jobs::shot::FLOOR_SENSITIVITY as f64
        );

        // Two candidates straddling 0.5 → one boundary, so two shots in [0,6s].
        let report = r#"{"shots":[],"cut_scores":[{"t_us":2000000,"score":0.9},{"t_us":4000000,"score":0.1}]}"#;
        let out = b
            .reduce_shot_report(report.to_string(), 0.5, 500_000, 0, 6_000_000)
            .unwrap();
        let reduced: crate::jobs::shot::ShotReport = serde_json::from_str(&out).unwrap();
        assert_eq!(
            reduced
                .shots
                .iter()
                .map(|s| (s.t_start_us, s.t_end_us))
                .collect::<Vec<_>>(),
            vec![(0, 2_000_000), (2_000_000, 6_000_000)]
        );
        assert_eq!(reduced.cut_scores.len(), 1);

        assert!(b
            .reduce_shot_report(report.to_string(), 1.5, 500_000, 0, 6_000_000)
            .is_err());
        assert!(b
            .reduce_shot_report(report.to_string(), 0.5, 0, 0, 6_000_000)
            .is_err());
        assert!(b
            .reduce_shot_report("not json".to_string(), 0.5, 500_000, 0, 6_000_000)
            .is_err());
    }

    #[cfg(feature = "jobs")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn get_waveform_peaks_rejects_malformed_args() {
        let sink = std::sync::Arc::new(crate::events::VecEventSink::new());
        let b = Backend::new_for_test(sink as std::sync::Arc<dyn crate::events::EventSink>);
        b.init().await.unwrap();
        // No `item` field → serde deserialize fails.
        let err = b.dispatch("get_waveform_peaks", "{}").await.unwrap_err();
        assert!(
            err.contains("item") || err.contains("missing"),
            "expected a parse error, got: {err}"
        );
    }

    #[cfg(feature = "jobs")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn get_waveform_levels_not_ready_without_path() {
        let sink = std::sync::Arc::new(crate::events::VecEventSink::new());
        let b = Backend::new_for_test(sink as std::sync::Arc<dyn crate::events::EventSink>);
        b.init().await.unwrap();
        let id = uuid::Uuid::now_v7();
        let item = crate::state::MediaItem {
            id,
            label: None,
            path_abs: std::path::PathBuf::from("/nonexistent"),
            path_rel: None,
            kind: crate::state::MediaKind::Video,
            metadata: crate::state::MediaMetadata::default(),
            decode_route: crate::state::DecodeRoute::Bypass,
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            file_hash_blake3: format!("test-{id}"),
            file_size: 0,
            file_mtime: 0,
            imported_at: Utc::now(),
        };
        let args = serde_json::json!({ "item": item }).to_string();
        let err = b.dispatch("get_waveform_levels", &args).await.unwrap_err();
        assert_eq!(err, "not_ready");
    }

    /// The audio-fx channels' wire shapes. Every field name here is part of
    /// the contract the baker calls with, and a rename would surface as a
    /// generic parse failure at runtime rather than a build error — so the
    /// arms are dispatched exactly as TS spells them.
    #[cfg(feature = "jobs")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn audio_fx_channels_take_their_pinned_wire_shapes() {
        let sink = std::sync::Arc::new(crate::events::VecEventSink::new());
        let b = Backend::new_for_test(sink as std::sync::Arc<dyn crate::events::EventSink>);
        b.init().await.unwrap();

        let tmp = tempfile::TempDir::new().unwrap();
        let conform = tmp.path().join("a.conform");
        // 0.25 s mono at a constant 0.5 ⇒ −6.02 dBFS.
        crate::audio::conform_reader::write_vconf(&conform, 1, &vec![0.5f32; 12_000]);

        let out = b
            .dispatch(
                "measure_conform_rms",
                &serde_json::json!({
                    "conform_path": conform, "in_us": 0, "out_us": 250_000,
                })
                .to_string(),
            )
            .await
            .expect("measure_conform_rms");
        let report: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(report["frames"], 12_000);
        assert!((report["rms_dbfs"].as_f64().unwrap() + 6.0206).abs() < 0.01);

        // A silent range answers with a null level, not an error.
        crate::audio::conform_reader::write_vconf(&tmp.path().join("s.conform"), 1, &[0f32; 4_800]);
        let out = b
            .dispatch(
                "measure_conform_rms",
                &serde_json::json!({
                    "conform_path": tmp.path().join("s.conform"), "in_us": 0, "out_us": 100_000,
                })
                .to_string(),
            )
            .await
            .expect("measure_conform_rms on silence");
        assert_eq!(out, r#"{"rms_dbfs":null,"frames":4800}"#);

        // Nothing live under the key ⇒ `false`, not a failure.
        let out = b
            .dispatch("cancel_audio_fx", r#"{"job_key":"audio-fx/not-live"}"#)
            .await
            .expect("cancel_audio_fx");
        assert_eq!(out, r#"{"cancelled":false}"#);

        // Both bake channels reject an unreadable input by naming the file —
        // proof the args parsed and the failure is the file's, not serde's.
        let err = b
            .dispatch(
                "bake_audio_fx",
                &serde_json::json!({
                    "conform_path": tmp.path().join("missing.conform"),
                    "filter_complex": "[0:a]anull[out]",
                    "dest_path": tmp.path().join("missing.fx-0000000000000000.conform"),
                    "media_id": uuid::Uuid::now_v7().to_string(),
                    "job_key": "audio-fx/parse-probe",
                })
                .to_string(),
            )
            .await
            .expect_err("a missing conform cannot bake");
        assert!(err.contains("missing.conform"), "unexpected error: {err}");

        let err = b
            .dispatch(
                "build_peaks_for_vconf",
                &serde_json::json!({
                    "vconf_path": tmp.path().join("missing.conform"),
                    "dest_path": tmp.path().join("missing.fx-0000000000000000.v4.peaks"),
                })
                .to_string(),
            )
            .await
            .expect_err("a missing vconf has no peaks");
        assert!(err.contains("missing.conform"), "unexpected error: {err}");
    }

    #[cfg(all(feature = "jobs", feature = "mcp"))]
    #[tokio::test]
    async fn report_audio_meter_stores_snapshot() {
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let args = r#"{"report":{"rmsDb":-12.0,"peakDb":-3.0}}"#;
        let out = b.dispatch("report_audio_meter", args).await.unwrap();
        assert_eq!(out, "null", "report_audio_meter returns unit/null");
        // The snapshot is what an agent then reads as the live meter.
        let reply: serde_json::Value = serde_json::from_str(
            &b.mcp_read_resource("composition://meter".into(), None)
                .await
                .unwrap(),
        )
        .unwrap();
        let text = reply["result"]["contents"][0]["text"]
            .as_str()
            .unwrap_or_else(|| panic!("{reply}"));
        let meter: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(
            meter,
            serde_json::json!({ "live": true, "rms_db": -12.0, "peak_db": -3.0 })
        );
    }

    /// Blank project has no audio layers, so the export-audio gate returns an
    /// empty waiting list with no ffmpeg involvement — proves the arm reads the
    /// project from the request, not a mirror.
    #[cfg(feature = "export")]
    #[tokio::test]
    async fn ensure_export_audio_conform_blank_is_empty() {
        let b = Backend::new_for_test(Arc::new(VecEventSink::new()));
        b.init().await.unwrap();
        let p = crate::state::Project::new_blank("test");
        let args =
            serde_json::json!({ "project": p, "startUs": 0, "endUs": 1_000_000 }).to_string();
        let out = b
            .dispatch("ensure_export_audio_conform", &args)
            .await
            .unwrap();
        assert_eq!(out, "[]", "blank project has no audio layers to conform");
    }

    /// IPC-only sink (empty outputPath = no ffmpeg / byte-count only): start
    /// returns null (unit), then cancel clears the active sink.
    #[cfg(feature = "export")]
    #[tokio::test]
    async fn video_sink_ipc_start_then_cancel() {
        let b = Backend::new_for_test(Arc::new(VecEventSink::new()));
        b.init().await.unwrap();
        let start_args = serde_json::json!({
            "args": {
                "width": 64, "height": 64,
                "fpsNum": 30, "fpsDen": 1, "codec": "hevc",
                "bitrate": 0, "cbr": false, "gop": 30,
                "software": false, "outputPath": "", "finalizationId": 0
            }
        })
        .to_string();
        let reply = b
            .dispatch("export_video_sink_start", &start_args)
            .await
            .unwrap();
        assert_eq!(reply, "null", "IPC start returns unit/null, got {reply}");
        let active = || b.video_sink.0.lock().unwrap().is_some();
        assert!(active(), "start installs the sink");
        let cancel = b.dispatch("export_video_sink_cancel", "{}").await.unwrap();
        assert_eq!(cancel, "null", "cancel returns unit/null");
        assert!(!active(), "cancel clears the active sink");
    }

    #[cfg(feature = "mcp")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mcp_catalog_lists_native_tools_but_no_ts_tools() {
        // Rust catalog is native/compute/hybrid only.
        // `add_track` and `apply_subtitles` are TS-defined and must NOT appear here.
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let cat = b.mcp_catalog().await.unwrap();
        assert!(cat.contains("\"analyze_audio\""));
        assert!(!cat.contains("\"apply_subtitles\""));
        assert!(
            !cat.contains("\"add_track\""),
            "add_track must not be in the Rust-native catalog"
        );
        // every tool advertises an object inputSchema
        let v: serde_json::Value = serde_json::from_str(&cat).unwrap();
        for t in v["tools"].as_array().unwrap() {
            assert!(
                t["inputSchema"].is_object(),
                "tool {} has no inputSchema",
                t["name"]
            );
        }
    }

    #[cfg(feature = "mcp")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mcp_catalog_property_schemas_are_objects() {
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let cat: serde_json::Value = serde_json::from_str(&b.mcp_catalog().await.unwrap()).unwrap();
        // Every value under any `properties` map must be an object (the MCP SDK
        // rejects boolean property schemas, e.g. schemars' `true` for serde Value).
        fn check(v: &serde_json::Value, tool: &str) {
            if let Some(obj) = v.as_object() {
                if let Some(props) = obj.get("properties").and_then(|p| p.as_object()) {
                    for (k, sub) in props {
                        assert!(sub.is_object(), "tool '{tool}': property '{k}' schema is {sub}, not an object — MCP SDK rejects boolean schemas");
                    }
                }
                for sub in obj.values() {
                    check(sub, tool);
                }
            }
        }
        for t in cat["tools"].as_array().unwrap() {
            check(&t["inputSchema"], t["name"].as_str().unwrap_or("?"));
        }
    }

    #[cfg(feature = "mcp")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mcp_call_tool_unknown_is_not_found() {
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let reply: serde_json::Value = serde_json::from_str(
            &b.mcp_call_tool("no_such_tool".into(), "{}".into())
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["error"]["code"], "not_found");
    }

    /// A `log_emit` dispatch after a workspace is installed (via `commit_workspace`,
    /// the TS-host persistence seam) must reach the EventSink as a `log:entry`
    /// event. The LogBus bridge is async (broadcast → sink), so we poll.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn logged_action_after_workspace_emits_log_entry() {
        let sink = VecEventSink::new();
        let b = Backend::new_for_test(Arc::new(sink.clone()));
        b.init().await.unwrap();
        // Install a workspace so the LogBus slot is live, then emit a log.
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("p.vproj");
        std::fs::create_dir_all(&proj).unwrap();
        b.commit_workspace(proj.to_string_lossy().to_string())
            .await
            .unwrap();
        // LogCategory::System serializes as {"kind":"System"} (adjacently-tagged, unit variant).
        // LogSource::User serializes as {"kind":"User"} (internally-tagged, unit variant).
        // LogLevel::Info serializes as "info" (rename_all = "lowercase").
        let entry = serde_json::json!({
            "input": {
                "level": "info",
                "category": { "kind": "System" },
                "source": { "kind": "User" },
                "message": "hi"
            }
        })
        .to_string();
        b.dispatch("log_emit", &entry).await.unwrap();
        // poll-until-timeout (broadcast bridge is async)
        assert!(
            wait_for_event(&sink, crate::logs::EVENT_LOG_ENTRY, 2000).await,
            "log:entry must reach the sink; saw {:?}",
            sink.names()
        );
    }

    #[tokio::test]
    async fn import_timing_log_cannot_land_in_a_reopened_workspace() {
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("timing.vproj");
        std::fs::create_dir_all(&path).unwrap();
        let old = b
            .commit_workspace(path.to_string_lossy().into_owned())
            .await
            .unwrap();
        let current = b
            .commit_workspace(path.to_string_lossy().into_owned())
            .await
            .unwrap();
        let row = |generation| {
            serde_json::json!({
                "expectedGeneration": generation,
                "input": { "level": "info", "category": { "kind": "Import" },
                    "source": { "kind": "System" }, "message": "Import timing: hash" }
            })
            .to_string()
        };
        b.dispatch("log_emit", &row(old)).await.unwrap();
        let timing_rows = || {
            b.log_slot
                .current()
                .unwrap()
                .list()
                .into_iter()
                .filter(|entry| entry.message == "Import timing: hash")
                .count()
        };
        assert_eq!(timing_rows(), 0);
        b.dispatch("log_emit", &row(current)).await.unwrap();
        assert_eq!(timing_rows(), 1);
    }

    /// An Audio layer and the audio media it plays, as the TS host injects
    /// them into a compute tool's arguments. The media's hash is unique, so
    /// no cached derivative answers for it.
    #[cfg(all(feature = "mcp", any(feature = "jobs", feature = "speech")))]
    fn injected_audio() -> (serde_json::Value, crate::state::MediaId) {
        use crate::state::{
            new_id, AudioParams, AudioStreamMeta, DecodeRoute, Layer, LayerParams, MediaItem,
            MediaKind, MediaMetadata,
        };
        let id = new_id();
        let media = MediaItem {
            id,
            label: None,
            path_abs: std::path::PathBuf::from("/nonexistent/source.wav"),
            path_rel: None,
            kind: MediaKind::Audio,
            metadata: MediaMetadata {
                duration_us: Some(2_000_000),
                audio: Some(AudioStreamMeta {
                    sample_rate: 44_100,
                    channels: 1,
                    codec: "pcm_s16le".into(),
                    start_pts_us: None,
                }),
                ..Default::default()
            },
            decode_route: DecodeRoute::Bypass,
            waveform_path: None,
            conform_path: None,
            thumbnails_dir: None,
            file_hash_blake3: format!("test-{id}"),
            file_size: 0,
            file_mtime: 0,
            imported_at: Utc::now(),
        };
        let layer = Layer {
            id: new_id(),
            label: None,
            t_start_us: 0,
            t_end_us: 2_000_000,
            enabled: true,
            locked: false,
            metadata: Default::default(),
            params: LayerParams::Audio(AudioParams {
                timing: Default::default(),
                media: id,
                src_in_us: 0,
                src_out_us: 2_000_000,
                gain_db: Default::default(),
                pan: Default::default(),
                fade_in_us: 0,
                fade_out_us: 0,
                mute: false,
                role: Default::default(),
            }),
            effects: Vec::new(),
        };
        let args = serde_json::json!({
            "layer_id": layer.id.to_string(), "layer": layer, "media": media,
        });
        (args, id)
    }

    /// The tool's refusal message, after checking the call was refused.
    #[cfg(all(feature = "mcp", any(feature = "jobs", feature = "speech")))]
    async fn refusal(b: &Backend, tool: &str, args: serde_json::Value) -> String {
        let reply: serde_json::Value = serde_json::from_str(
            &b.mcp_call_tool(tool.into(), args.to_string())
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(reply["ok"], false, "{reply}");
        reply["error"]["message"].as_str().unwrap_or("").to_string()
    }

    #[cfg(all(feature = "speech", feature = "mcp"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn transcribe_clip_without_an_injected_layer_is_not_found() {
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let id = "00000000-0000-0000-0000-000000000000";
        let msg = refusal(&b, "transcribe_clip", serde_json::json!({ "layer_id": id })).await;
        assert_eq!(msg, format!("layer {id} not found"));
    }

    /// With the layer injected the call gets past resolution, to the engine:
    /// a named backend without its key is refused naming the key.
    #[cfg(all(feature = "speech", feature = "mcp"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn transcribe_clip_with_an_injected_layer_and_no_key_names_the_key() {
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let (mut args, _) = injected_audio();
        args["backend"] = serde_json::json!("openai");
        let msg = refusal(&b, "transcribe_clip", args).await;
        let missing = crate::speech::SpeechError::MissingKey {
            provider: crate::speech::SpeechBackend::OpenAi,
        };
        assert_eq!(msg, missing.to_string());
    }

    /// `detect_pauses` resolves the layer the host injects: without one it is
    /// not found; with one the call reaches the media's waveform, absent here.
    #[cfg(all(feature = "jobs", feature = "mcp"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn detect_pauses_resolves_injected_layer_not_mirror() {
        let b = Backend::new_for_test(std::sync::Arc::new(crate::events::VecEventSink::new()));
        b.init().await.unwrap();
        let id = "00000000-0000-0000-0000-000000000000";
        let msg = refusal(&b, "detect_pauses", serde_json::json!({ "layer_id": id })).await;
        assert_eq!(msg, format!("layer {id} not found"));

        let (args, media_id) = injected_audio();
        let msg = refusal(&b, "detect_pauses", args).await;
        assert!(
            msg.starts_with(&format!("waveform not generated yet for media {media_id}")),
            "{msg}"
        );
    }

    /// hash_media_source returns the BLAKE3 hex of the file's bytes — the
    /// standalone hash pass the import hybrid runs before enqueuing
    /// derivatives. Asserts against blake3's known hash of the content so the
    /// value, not just non-emptiness, is pinned.
    #[cfg(feature = "jobs")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn hash_media_source_returns_blake3_of_file() {
        let sink = std::sync::Arc::new(crate::events::VecEventSink::new());
        let b = Backend::new_for_test(sink as std::sync::Arc<dyn crate::events::EventSink>);
        let dir = std::env::temp_dir().join(format!("weftcut-hashsrc-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("clip.bin");
        std::fs::write(&f, b"hello weftcut").unwrap();

        let got = b
            .hash_media_source(f.to_string_lossy().to_string(), None, None)
            .await
            .unwrap();
        let want = blake3::hash(b"hello weftcut").to_hex().to_string();
        assert_eq!(
            got, want,
            "hash_media_source must return the blake3 hex of the file bytes"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Open-time hydration answers the cached derivatives per media id in the
    /// `media:derivatives` patch shape, starts nothing, and refuses a call
    /// made for a workspace that has since been replaced.
    #[cfg(feature = "jobs")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn hydrate_derivatives_answers_cached_patches_and_starts_no_job() {
        let sink = std::sync::Arc::new(crate::events::VecEventSink::new());
        let b = Backend::new_for_test_with_sink(sink.clone());
        let ws = tempfile::TempDir::new().unwrap();
        let generation = b
            .commit_workspace(ws.path().to_string_lossy().into_owned())
            .await
            .unwrap();
        let item = |hash: &str| {
            serde_json::json!({
                "id": uuid::Uuid::now_v7(), "label": null, "path_abs": "/nonexistent/a.mp4",
                "path_rel": "Media/a.mp4", "kind": "Video",
                "metadata": crate::state::MediaMetadata::default(),
                "decode_route": { "route": "proxied" },
                "waveform_path": null, "conform_path": null, "thumbnails_dir": null,
                "file_hash_blake3": hash, "file_size": 0, "file_mtime": 0,
                "imported_at": chrono::Utc::now(),
            })
        };
        let (cached, cold) = (item("cached-hash"), item("cold-hash"));
        for path in [
            b.cache
                .quick_proxy("cached-hash", crate::state::ProxyRecipe::Ycbcr),
            b.cache
                .proxy("cached-hash", crate::state::ProxyRecipe::Ycbcr),
        ] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, include_bytes!("../../fixtures/media/tiny.mp4")).unwrap();
        }
        let items = serde_json::json!([cached, cold]).to_string();

        let answer: serde_json::Value = serde_json::from_str(
            &b.hydrate_derivatives(items.clone(), generation)
                .await
                .unwrap(),
        )
        .unwrap();
        let patches = answer.as_object().unwrap();
        let cached_id = cached["id"].as_str().unwrap();
        assert_eq!(
            patches.keys().collect::<Vec<_>>(),
            [cached_id],
            "only an item with something cached gets a patch"
        );
        let patch = &patches[cached_id];
        assert_eq!(
            patch["quick_proxy_landed"],
            serde_json::json!(b
                .cache
                .quick_proxy("cached-hash", crate::state::ProxyRecipe::Ycbcr))
        );
        assert_eq!(
            patch["full_proxy_landed"],
            serde_json::json!(b
                .cache
                .proxy("cached-hash", crate::state::ProxyRecipe::Ycbcr))
        );
        assert!(patch.get("set_route").is_none());
        let job_events = [
            "media:job_started",
            "media:derivatives",
            "import:diagnostic",
        ];
        assert!(
            !sink
                .names()
                .iter()
                .any(|n| job_events.contains(&n.as_str())),
            "hydration must not start or report a job: {:?}",
            sink.names()
        );

        assert!(b
            .hydrate_derivatives(items, generation.wrapping_add(1))
            .await
            .is_err());
    }

    /// `commit_workspace` re-points cache + workspace slot — both are observable
    /// via kept dispatch arms (`workspace_dir`, `cache.set_workspace`).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn commit_workspace_sets_workspace_and_cache() {
        use std::sync::Arc;
        let backend = Backend::new_for_test(Arc::new(crate::events::VecEventSink::new()));
        let dir = std::env::temp_dir().join(format!("weftcut-3cb-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.to_string_lossy().to_string();

        backend.commit_workspace(path.clone()).await.unwrap();

        // workspace slot now reports the committed path.
        let ws_json = backend.dispatch("workspace_dir", "{}").await.unwrap();
        let ws_str: Option<String> = serde_json::from_str(&ws_json)
            .expect("workspace_dir must deserialize to Option<String>");
        let ws_path = std::path::PathBuf::from(
            ws_str.expect("workspace must be Some after commit_workspace"),
        );
        assert_eq!(
            ws_path.canonicalize().unwrap_or(ws_path.clone()),
            dir.canonicalize().unwrap_or(dir.clone()),
            "workspace slot must point at the committed dir"
        );

        // cache.set_workspace creates <dir>/Cache synchronously.
        assert!(
            dir.join("Cache").exists(),
            "cache dir not created by commit_workspace"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Durable guard for the stateless-compute boundary: the read/compute handlers
    /// take their state slice at the call boundary and the jobs path bakes the
    /// real hash at enqueue, so no file reads a resident mirror or a resident
    /// Rust actor (`.project()?.snapshot()`). `ensure_full_proxy`
    /// must route its derivative write through the `commit_media_derivatives` seam.
    /// A MECHANICAL source-scan — no Backend / tokio runtime.
    #[test]
    fn compute_paths_take_slices_not_the_mirror_or_stale_actor() {
        let root = env!("CARGO_MANIFEST_DIR");
        let media = std::fs::read_to_string(format!("{root}/src/commands/media.rs"))
            .expect("commands/media.rs must be readable");
        let export = std::fs::read_to_string(format!("{root}/src/commands/export.rs"))
            .expect("commands/export.rs must be readable");
        let tools = std::fs::read_to_string(format!("{root}/src/mcp/tools.rs"))
            .expect("mcp/tools.rs must be readable");
        let resources = std::fs::read_to_string(format!("{root}/src/mcp/resources.rs"))
            .expect("mcp/resources.rs must be readable");
        let jobs_mod = std::fs::read_to_string(format!("{root}/src/jobs/mod.rs"))
            .expect("jobs/mod.rs must be readable");
        let jobs_import = std::fs::read_to_string(format!("{root}/src/jobs/import.rs"))
            .expect("jobs/import.rs must be readable");

        // No file may contain the deleted stale-actor snapshot read.
        for (name, src) in [
            ("commands/media.rs", &media),
            ("commands/export.rs", &export),
            ("mcp/tools.rs", &tools),
            ("mcp/resources.rs", &resources),
        ] {
            assert!(
                !src.contains(".project()?.snapshot()"),
                "{name}: stale-actor snapshot read `.project()?.snapshot()` is present — \
                 the Rust actor (and the read-mirror) were deleted; take the state \
                 slice as a call argument instead"
            );
        }

        // Export-audio channels never read a mirror — the TS host passes the
        // full project in the request (ADR 0024).
        assert!(
            !export.contains("snapshot_for_read"),
            "commands/export.rs: export channels must NOT read the mirror — they take a `project` arg"
        );
        for name in ["export_project_audio_only", "ensure_export_audio_conform"] {
            let start = export
                .find(&format!("fn {name}"))
                .unwrap_or_else(|| panic!("{name} must exist in commands/export.rs"));
            let body = &export[start..(start + 600).min(export.len())];
            assert!(
                !body.contains("snapshot_for_read"),
                "{name}: must NOT read the mirror — it takes a `project` arg"
            );
        }

        // detect_pauses / transcribe_clip never read a mirror — the TS MCP
        // host passes the { layer, media } slice resolve_clip_audio_source
        // needs.
        assert!(
            !tools.contains("snapshot_for_read"),
            "mcp/tools.rs: clip-audio compute tools must NOT read the mirror — they take an injected slice"
        );

        // MCP resource reads never touch a mirror — the TS host serves the
        // project:// state views directly and injects the project / MediaItem
        // the Rust compute resources need (project://compiled, media://*).
        // composition://meter reads live Rust state.
        assert!(
            !resources.contains("snapshot_for_read"),
            "mcp/resources.rs: resource reads must NOT read the mirror — TS serves state views + injects compute slices"
        );

        // The import / derivative-jobs path is mirror-free — the hash-first
        // import bakes the real content hash into the enqueued MediaItem, so
        // no job re-reads state (no fresh_media_item) and the workspace copy
        // never migrates a pending alias. No read-mirror exists anywhere (no
        // read_mirror / set_project_mirror / snapshot_for_read / ReadMirror).
        for (name, src) in [
            ("commands/media.rs", &media),
            ("commands/export.rs", &export),
            ("jobs/mod.rs", &jobs_mod),
            ("jobs/import.rs", &jobs_import),
        ] {
            assert!(
                !src.contains("read_mirror_handle") && !src.contains("fresh_media_item"),
                "{name}: the jobs/enqueue path must be mirror-free (no read_mirror_handle / fresh_media_item) — hash-first import"
            );
        }
        assert!(
            !jobs_import.contains("migrate_hash_artifacts")
                && !jobs_import.contains("pending_hash_for"),
            "jobs/import.rs: the pending-hash / migrate machinery must not exist"
        );

        // Single-media channels never read a mirror — the TS host passes the
        // resolved MediaItem.
        for name in [
            "get_media_thumbnail",
            "get_waveform_peaks",
            "ensure_full_proxy",
            "ensure_conform",
            "get_filmstrip_tile",
            "generate_quick_proxy",
        ] {
            let start = media
                .find(&format!("fn {name}"))
                .unwrap_or_else(|| panic!("{name} must exist in commands/media.rs"));
            let body: String = media[start..].chars().take(600).collect();
            assert!(
                !body.contains("snapshot_for_read"),
                "{name}: must NOT read the mirror — it takes a MediaItem arg"
            );
        }

        // `ensure_full_proxy` routes its derivative write through the seam.
        let efp_start = media
            .find("fn ensure_full_proxy")
            .expect("ensure_full_proxy must exist in commands/media.rs");
        let efp_tail = &media[efp_start..];
        let efp_body = match efp_tail.find("\npub async fn ") {
            Some(next) => &efp_tail[..next],
            None => efp_tail,
        };
        assert!(
            efp_body.contains("commit_media_derivatives"),
            "ensure_full_proxy must call `commit_media_derivatives` (the TS-write seam)"
        );
    }

    // ── ensure_conform answers every ask ────────────────────────────────────
    // The audio-fx baker learns how its `ensure_conform` ask ended ONLY from a
    // `media:job_complete` / `media:job_error` of kind `conform`
    // (main/index.ts → `conformJobEnded`): the command resolves once a job is
    // queued. So every ask ends in exactly one such outcome for its media,
    // including asks that need no new work.

    /// The conform outcomes (`media:job_complete` / `media:job_error` of kind
    /// `conform`) the sink holds for `media_id`.
    fn conform_outcomes(sink: &VecEventSink, media_id: &str) -> Vec<(String, serde_json::Value)> {
        sink.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, payload)| {
                (name == crate::jobs::EVENT_COMPLETE || name == crate::jobs::EVENT_ERROR)
                    && payload["kind"] == "conform"
                    && payload["media_id"] == media_id
            })
            .cloned()
            .collect()
    }

    /// Every conform outcome for `media_id` once the first has arrived. The
    /// deadline is a liveness bound ("no outcome ever came"), not a timing:
    /// both asks below finish without running ffmpeg.
    async fn await_conform_outcome(
        sink: &VecEventSink,
        media_id: &str,
    ) -> Vec<(String, serde_json::Value)> {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while std::time::Instant::now() < deadline {
            if !conform_outcomes(sink, media_id).is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        conform_outcomes(sink, media_id)
    }

    async fn conform_backend() -> (Arc<VecEventSink>, Backend, tempfile::TempDir) {
        let sink = Arc::new(VecEventSink::new());
        let b = Backend::new_for_test_with_sink(sink.clone());
        let ws = tempfile::TempDir::new().unwrap();
        b.commit_workspace(ws.path().to_string_lossy().into_owned())
            .await
            .unwrap();
        (sink, b, ws)
    }

    fn conform_media(
        audio: Option<crate::state::AudioStreamMeta>,
        hash: &str,
    ) -> crate::state::MediaItem {
        let metadata = crate::state::MediaMetadata {
            duration_us: Some(1_000_000),
            audio,
            ..Default::default()
        };
        serde_json::from_value(serde_json::json!({
            "id": uuid::Uuid::now_v7(), "label": null, "path_abs": "/nonexistent/a.m4a",
            "path_rel": null, "kind": "Audio",
            "metadata": metadata,
            "decode_route": { "route": "bypass" },
            "waveform_path": null, "conform_path": null, "thumbnails_dir": null,
            "file_hash_blake3": hash, "file_size": 0, "file_mtime": 0,
            "imported_at": Utc::now(),
        }))
        .unwrap()
    }

    /// An Audio item whose probe found no audio stream: `detect_kind` falls
    /// back to the extension, so a `.m4a` holding only a timed-text track is
    /// Audio without one. Its ask ends in a failure the baker shows.
    #[cfg(feature = "jobs")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ensure_conform_without_audio_stream_reports_a_failure() {
        let (sink, b, _ws) = conform_backend().await;
        let item = conform_media(None, "no-audio-hash");
        let media_id = item.id.to_string();

        crate::commands::media::ensure_conform(&b, item)
            .await
            .unwrap();

        let outcomes = await_conform_outcome(&sink, &media_id).await;
        assert_eq!(
            outcomes.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(),
            [crate::jobs::EVENT_ERROR],
            "an ask for media without an audio stream ends in exactly one conform failure; \
             events: {:?}",
            sink.names()
        );
    }

    /// The conform is already in the cache. The baker only asks when ITS item
    /// names no usable conform, so a cache hit means the two disagree: the ask
    /// ends complete, naming the cached file.
    #[cfg(feature = "jobs")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ensure_conform_with_cached_conform_reports_it_complete() {
        use crate::jobs::conform::{
            cached_path, CONFORM_FORMAT_VERSION, CONFORM_SAMPLE_RATE, MAGIC,
        };
        let (sink, b, _ws) = conform_backend().await;
        let audio = crate::state::AudioStreamMeta {
            sample_rate: CONFORM_SAMPLE_RATE,
            channels: 1,
            codec: "pcm_f32le".into(),
            start_pts_us: None,
        };
        let item = conform_media(Some(audio), "cached-conform-hash");
        let media_id = item.id.to_string();
        // A valid one-frame mono conform where the cache looks for it.
        let dest = b.cache.audio_conform("cached-conform-hash");
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        let mut bytes = MAGIC.to_vec();
        bytes.extend_from_slice(&CONFORM_FORMAT_VERSION.to_le_bytes());
        bytes.extend_from_slice(&CONFORM_SAMPLE_RATE.to_le_bytes());
        bytes.extend_from_slice(&1u32.to_le_bytes());
        bytes.extend_from_slice(&1u64.to_le_bytes());
        bytes.extend_from_slice(&0f32.to_le_bytes());
        std::fs::write(&dest, bytes).unwrap();
        assert!(
            cached_path(&b.cache, &item).is_some(),
            "fixture: the cache must hold a usable conform"
        );

        crate::commands::media::ensure_conform(&b, item)
            .await
            .unwrap();

        let outcomes = await_conform_outcome(&sink, &media_id).await;
        assert_eq!(
            outcomes.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(),
            [crate::jobs::EVENT_COMPLETE],
            "an ask answered from the cache ends in exactly one conform completion; \
             events: {:?}",
            sink.names()
        );
        assert_eq!(
            outcomes[0].1["path"],
            serde_json::json!(dest),
            "the completion names the cached conform"
        );
    }
}
