// The product's tuning values that a test or a second module needs to read:
// retry counts, caps, durations and thresholds the code enforces. A value is
// added here, and imported from here by its owner, as soon as anything besides
// its owner reads it, so a test compares against the product's bound instead of
// a copied literal (docs/agents/testing.md § Assert the intent, not a
// measurement; ADR 0189). The Motif frame path keeps its own table in
// `shared/motifs/tuning.ts`. A leaf: imports nothing, so main, preload,
// renderer and workers can all read it.

// EXT_MIME is the one table here that is not a number: main and the renderer
// must agree on it, and neither process can import the other's module.

// ─── Content downloads and diagnostics (main) ───────────────────────────────

/** Fetches a content download makes before its transfer failure is reported. */
export const MAX_ATTEMPTS = 3

/** A diagnostics session's events log rotates to `events.previous.jsonl` past
 *  this size, and the export bundle skips a larger file. */
export const MAX_LOG_BYTES = 512 * 1024
/** Diagnostic records held between flushes; past this, records are dropped
 *  until the next flush, so a log storm never blocks or grows without bound. */
export const MAX_PENDING_BYTES = 32 * 1024
/** Diagnostics session folders kept, the running one included; older inactive
 *  ones are pruned at startup. */
export const KEEP_SESSIONS = 8

/** How old a hardware inventory may be before a read samples it again (ms). */
export const HARDWARE_INVENTORY_MAX_AGE_MS = 10_000

// ─── Activity log ───────────────────────────────────────────────────────────

/** The activity log's one line for "the user is waiting" (ms): an operation
 *  that settles inside it is one row, one still running at it gets a `Started`
 *  row and later its outcome under the same `op_id`. Commands
 *  (`runCommandWithLogging` in `renderer/shortcuts/useShortcuts.ts`, which
 *  carries the rationale), MCP requests (`main/mcp/withLog.ts`) and export
 *  runs (`renderer/app/exportLog.ts`) all log by it. */
export const SLOW_OP_MS = 250

/** The most bytes an agent activity's `details` carries across IPC; a larger
 *  payload becomes a truncated preview. */
export const ACTIVITY_DETAILS_MAX_BYTES = 4096

// ─── Project store (main) ───────────────────────────────────────────────────

/** Entries the recent-projects list keeps, newest first. */
export const MAX_RECENTS = 10

/** Autosave snapshot cadence: a copy to Backups/ once either threshold trips. */
export const SNAPSHOT_EVERY_COMMITS = 50
export const SNAPSHOT_EVERY_MS = 5 * 60 * 1000
/** Backups/ beyond this many newest files are gc'd after each snapshot. */
export const RETAIN_SNAPSHOTS = 20

/** How much of a Text layer's `content` an envelope carries: enough to tell
 *  one title from another, not the paragraph. */
export const ENVELOPE_TEXT_CHARS = 80

/** Past this a publication difference is no cheaper to send than the
 *  projection. */
export const MAX_PATCHES = 2048

// ─── Export (main) ──────────────────────────────────────────────────────────

/** How long a confirmed quit waits for an export's cancel to settle before it
 *  abandons the job (ms), and again for its intermediates to be removed
 *  (`ExportJobs.drainForQuit`). A cancel every stage honours settles long before
 *  it; it runs out on a stage that never returns. */
export const QUIT_EXPORT_DRAIN_MS = 10_000

// ─── Media ──────────────────────────────────────────────────────────────────

/** Map a bare file extension (no dot) to its canonical image MIME type: the
 *  renderer's fallback when a response carries no usable type
 *  (`imageMimeFor` in `renderer/render/sprite/animatedImageCache.ts`). Twin of
 *  the image cases in `main/mediaMime.ts`, which its test checks against this. */
export const EXT_MIME: Readonly<Record<string, string>> = {
  gif: "image/gif",
  webp: "image/webp",
  png: "image/png",
  apng: "image/apng", // Rare; APNG's standard path is .png-named files → image/png
  avif: "image/avif",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
}

/** Timeline span of a placed media item with no probed duration (µs). The pool
 *  drag sizes its ghost from these placement spans, so they must be the spans
 *  `add_media_layer` places (`main/state/commands.ts`). */
export const FALLBACK_MEDIA_DURATION_US = 2_000_000

/** Timeline span of a placed still image (µs): long enough to see and grab. */
export const DEFAULT_IMAGE_DURATION_US = 3_000_000

/** Shortest probed image duration a placement keeps as the span (µs); below it
 *  the image is placed as a still. LANDMINE: `add_media_layer` also keeps a
 *  shorter duration when the image has more than one frame, which the
 *  renderer's `MediaSummary` does not carry, so the drag ghost of such an
 *  image is longer than the clip its drop places. */
export const MIN_IMAGE_DURATION_US = 500_000

// ─── Decode and playback (renderer) ─────────────────────────────────────────

/** Shared Viewer outputs the page may be reading at once. LANDMINE: writing
 *  into the texture the page read last queues the worker's copy behind
 *  Chromium's GPU work on it, so each output rests for two pictures before it
 *  is written again. */
export const NATIVE_VIEWER_OUTPUTS = 3

/** How long a capacity refusal holds a source before a frame request retries
 *  its open (ms). */
export const CAPACITY_RETRY_MS = 1_000

/** Frames ahead of the anchor a `FrameRing`'s byte budget may NEVER pause the
 *  pump below. The window is what degrades under memory pressure, but not to
 *  the point of thrash: the floor keeps ~150 ms of ring past the play position
 *  (10 frames at 60 fps content). No consumer gates on that figure —
 *  `PlaybackEngine`'s only warm-up reason is `"audio-ready"` — so it is a
 *  thrash floor, not a contract. This floor OVERRIDES the budget — see
 *  `renderer/render/decoder/frameRingBudget.ts`. */
export const MIN_LOOKAHEAD_FRAMES = 10

/** SW decoders hold a reorder/pipelining tail internally and the chunked
 *  export model never mid-flushes, so feed a bounded lead-in past the stop key
 *  to push the tail out; H.264's max DPB is 16. Applies to EVERY lane:
 *  Chromium's macOS prefer-software H.264 decoder withholds the last 2 frames
 *  of a fed window (4 with B-frames) until more input or a flush arrives —
 *  wedging each short-GOP chunk's final frame against `waitForPts` (the macOS
 *  Lite-export freeze: 61 packets fed, 59 emitted, queue 0, no error). */
export const REORDER_MARGIN = 16

/** How far ahead of the playhead the preview starts loading an image (µs). Its
 *  first visit holds the scene until the load lands; this lead is what keeps
 *  that hold from showing in playback. A large still is read, decoded at full
 *  size and uploaded in one go. */
export const IMAGE_PREWARM_LEAD_US = 2_000_000
/** Longest the preview keeps its last picture for an image still loading on
 *  the playhead (ms), the bound a Motif's first frame gets too
 *  (`MOTIF_DEADLINES.previewHoldMs`). A load settles on its own, as a bitmap or
 *  a failure; the bound covers only a read that never answers. */
export const IMAGE_LOAD_HOLD_MS = 5_000

/** How far from the playhead a still image stays loaded in the preview (µs):
 *  one whose layer lies farther away on either side is released, and loads
 *  again on its way back (`IMAGE_PREWARM_LEAD_US` ahead, or held for on a
 *  jump). Must exceed `IMAGE_PREWARM_LEAD_US`, or a prewarmed image would be
 *  released before the playhead reaches it. */
export const IMAGE_RELEASE_DISTANCE_US = 10_000_000
/** Smallest fraction of its natural size a still image layer decodes at, so a
 *  layer scaled to nothing still has a texture. */
export const IMAGE_DECODE_SCALE_MIN = 1 / 64
/** Even steps over a keyframed image layer at which its scale is evaluated to
 *  find the largest size it is drawn at, besides every keyframe. */
export const IMAGE_DECODE_SCALE_SAMPLES = 256

/** Sources the WebCodecs decodability probe opens at once; a probe past it
 *  answers `unknown`, never `unsupported`. */
export const MAX_PROBES = 2
/** Preview-capability probes in flight at once. */
export const PREVIEW_PROBE_CONCURRENCY = 2
/** How long a preview-capability probe that answered `unknown` waits before
 *  it is probed again (ms). */
export const PREVIEW_PROBE_RETRY_MS = 1000

/** Freshness window when the source reported no per-frame duration
 *  (WebCodecs may emit `duration: null`). Same scale as the ring's
 *  `CLAMP_TO_FIRST_GAP_US`: generous enough for any real media frame
 *  interval (24 fps ≈ 42 ms), small enough that a visible freeze
 *  still trips it. */
export const FALLBACK_FRESH_GAP_US = 100_000
/** How long the underrun indicator keeps an episode's counts after the last
 *  observed problem before it clears them (ms); never shorter than its hold. */
export const INDICATOR_QUIET_MS = 3_000

// ─── Timeline, editors and startup (renderer) ───────────────────────────────

/** Max CSS width of one render tile canvas on a timeline strip (waveform,
 *  filmstrip, colour lane). Fixed + small so no single canvas approaches the
 *  browser's element-size limit; offscreen tiles are cheap and (with
 *  content-visibility) skip rasterization. */
export const RENDER_TILE_PX = 2048

/** Windowed timeline rows subscribe to whole blocks so small scrolls cost no React work. */
export const TIMELINE_SCROLL_QUANTUM_PX = 200

/** The quantized left edge can lag by nearly one block. Cover at least that
 *  much extra on the right, with room for new clips to mount before entry. */
export const TIMELINE_OVERSCAN_PX = 400

/** The ruler switches from second ticks to frame ticks at this many px per
 *  nominal frame. */
export const FRAME_MODE_THRESHOLD_PX = 12

/** Waveform level tables (one per waveform key) the tile producer keeps; the
 *  oldest are dropped past it. */
export const MAX_LEVEL_TABLES = 256

/** Ceiling on one extrapolated keyframe tail's samples: an Offset tail over a
 *  long clip is many periods, and past this the polyline is denser than the
 *  pixels it fills. */
export const EXTRAPOLATION_SAMPLES_MAX = 512
/** Floor on one extrapolated tail's samples: the two ends of its line. */
export const EXTRAPOLATION_SAMPLES_MIN = 2

/** Below this |width − height| the Quick Actions strip leaves its axis alone.
 *  Resizing through square would otherwise flip the strip back and forth every
 *  frame. */
export const ORIENTATION_DEADBAND = 24

/** The splash's intro motion, and its exit once launch is ready (ms).
 *  LANDMINE: twins of the `2500ms` and `200ms` animations in
 *  `renderer/styles/startup.css`; change both. */
export const SPLASH_INTRO_DURATION_MS = 2500
export const SPLASH_EXIT_DURATION_MS = 200

/** Project-open overlay pacing (ms): wait before showing so fast opens do not
 *  flash, hold briefly once shown so borderline opens do not flicker, then fade
 *  out. LANDMINE: exit duration is the twin of `.project-open-overlay` in
 *  `renderer/styles/startup.css`; change both. */
export const PROJECT_OPEN_OVERLAY_DELAY_MS = 140
export const PROJECT_OPEN_OVERLAY_MIN_VISIBLE_MS = 240
export const PROJECT_OPEN_OVERLAY_EXIT_DURATION_MS = 160

// ─── Screen recording (renderer) ────────────────────────────────────────────

/** How far a recording's sound mix may wait behind the slot clock for an input
 *  that has stopped delivering (ms). Longer than a capture packet and its
 *  jitter, so a working input is never cut; past it, the others are written
 *  without the stalled one. */
export const RECORDING_AUDIO_MAX_LAG_MS = 500
