//! WeftCut domain core, exposed to Electron via napi-rs (`Backend`).
//! Architecture: see `docs/architecture.md` and `docs/mcp.md`.

// imbl's persistent collections have deep type chains (`Vector<T>` → internal
// RRB nodes → Arc<Chunk<Node<T>>>); proving `Send`/`Sync` for the nested
// project state (`state::Project` → `OrdMap<_, Composition>` → `Vector<Track>`
// → `Vector<Layer>`) blows the default trait-recursion limit.
#![recursion_limit = "512"]
// Under `test-noop` (see `[features]` in Cargo.toml) `napi-derive/noop` deletes
// every `#[napi]` wrapper, so everything reachable only through the addon
// surface reads as dead. That cascade is a property of the test link mode, not
// of the code, and it buries any real warning — so `dead_code` is allowed for
// that feature only; the production build keeps the lint live. Item-level
// `#[expect(dead_code)]` sites opt out of the same feature for the same reason:
// rustc reports only the outermost dead item, so a field's expectation goes
// unfulfilled once its parent is dead.
#![cfg_attr(feature = "test-noop", allow(dead_code))]

// `audio::{conform_reader, mix}` read the VCONF conform format produced by
// `jobs`, and the `export` mixer consumes `audio`. With both deferred features
// off there is no consumer, so gate the whole module to keep the base build lean.
#[cfg(any(feature = "jobs", feature = "export"))]
mod audio;
mod cache;
mod commands;
mod compute_jobs;
#[cfg(windows)]
mod d3d;
mod events;
#[cfg(windows)]
mod gpu_hardware;
mod guard;
#[cfg(target_os = "linux")]
mod linux_gpu_memory;
mod motif_alpha;
#[cfg(windows)]
mod motif_bake;
mod motif_error;
mod motif_frame;
#[cfg(windows)]
mod motif_gpu;
mod motif_limits;
mod motif_pixels;
mod motif_runtime;
mod napi_backend;
mod resources;
// Always compiled: `io::probe` spawns ffprobe even in the base build, so the
// console-window suppression trait can't live behind a feature gate.
mod process;

// What speech and vlm share, whichever engine serves them (the HTTP client and
// retry policy). Gated with them on `speech`.
#[cfg(feature = "speech")]
mod inference;
#[cfg(feature = "speech")]
mod inference_files;

#[cfg(all(test, feature = "speech"))]
mod inference_endpoints_live_tests;
#[cfg(all(test, feature = "speech"))]
mod inference_paths_live_tests;

#[cfg(feature = "speech")]
mod speech;
// Video-understanding sidecar (scene description). Twin of `speech/`; gated on
// the same `speech` feature — it reuses `jobs` ffmpeg (frame sampling) and the
// `inference::http` client, both of which `speech` already pulls in.
#[cfg(feature = "export")]
mod export;
#[cfg(feature = "speech")]
mod vlm;
// Public because the `media_conformance` bin spawns ffmpeg too and must
// resolve it through the same owner (issue #7 boundary #7) — see ffmpeg/mod.rs.
#[cfg(any(feature = "jobs", feature = "export"))]
pub mod ffmpeg;
mod io;
#[cfg(feature = "jobs")]
mod jobs;
#[cfg(feature = "mcp")]
mod mcp;

mod logs;
pub mod state;
pub mod subtitles;
#[cfg(windows)]
mod window_capture;
mod workspace;
