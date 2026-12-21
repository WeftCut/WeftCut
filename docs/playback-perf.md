# playback-perf

A local-only benchmark of the **whole preview playback loop** under N
simultaneous video tracks: tick → anchor → composite → present. Where
[decode-bench](decode-bench.md) profiles one clip at the `DecodeSession` seam,
this names which *stage* is the wall and at what *track count*. It also reads
what the preview showed, the same way from Pixi and from the native engine, so
the two can be compared on one machine. Script:
`apps/desktop/e2e/scripts/playback-perf.mjs`. Results and lessons so far:
[playback-perf findings](notes/playback-perf-findings-2026-07.md).

Exit `0` means at least one cell was measured, even if it stuttered. Exit `2`
means none could be measured (for example, a missing build, hook, fixture or
ffprobe, or every leg failing its gate). Completed cells stay in the partial
report. GPU numbers off a headless runner are meaningless, so it never runs in CI.

## Running it

Every route runs on Windows, macOS and Linux; a route the machine cannot serve
reports `unavailable`. From `apps/desktop`:

```bash
npm run napi:build && npm run napi:build:decode   # close the dev app first; it locks the .node
npm run build:e2e                                  # the __weftcutTest hook; plain build tree-shakes it away
cargo build --locked --release --manifest-path native/Cargo.toml \
  -p weftcut-host --bin weftcut-video-host         # the engine route's worker
cd e2e && npm run bench:decode:fixtures            # shared fixture matrix (~2.5 GB, gitignored)
npm run bench:playback                             # from e2e/
```

The bench drives the built bundle in `out/`, not the dev server: rebuild
`build:e2e` after every renderer change you want measured. `npm run e2e --
--playback-perf` runs it after Playwright.

| flag | default | notes |
|---|---|---|
| `--codec h264,hevc,prores,hi10p` | `h264` | fixture is `<codec>-<resolution>` from `BENCH_MATRIX` |
| `--resolution 1080,2160` | both | composition is created at this size |
| `--route hw,sw,webcodecs,engine` | `hw,sw,webcodecs` | see route pinning |
| `--max-tracks N` | 8 | sweeps 1..N, stops after 2 consecutive non-smooth cells |
| `--tracks 1,3,5` | — | explicit list; disables the early stop |
| `--window-s` / `--warmup-s` | 20 / 5 | measured window and warm-up |
| `--replay-after-warmup` | off | pause, seek to 2 s, replay; counters reset only after every ring brackets the playhead for four 250 ms polls (30 s miss = invalid). Use for heavy spill cells. A sweep including `engine` is refused before launch because the Viewer removes the Pixi rings |
| `--playback-resolution` | `full` | diagnostic only, never a comparison axis |
| `--trace` / `--ui-probe` | off | Chromium trace (read with `trace-gaps.mjs`) / input-latency probe; perturb the cell, diagnostic only |
| `--quiet-cpu N` | 20 | the quiet gate's CPU ceiling; a cell run with another value is not a comparison row |
| `--tag NAME` | — | suffixes the report file |
| `--report PATH` | — | re-render tables from a saved report |

Each cell is its own app launch over a throwaway `--user-data-dir` (a sticky
per-source downgrade cannot leak), ~60–100 s per cell. Reports go to
`apps/desktop/e2e/bench-results/playback-perf-<date>-<sha>[-<tag>].json`,
rewritten after every cell.

The software engine cell runs with `WEFTCUT_FORCE_HW_LANE=software`. Each
fresh run profile pays one hardware probe while staging its source.

## What a cell is

`(codec, resolution, route, track count)`: a project whose composition matches
the fixture, N clips of one shared media on N tracks, played for a window.

**Route pinning.** All routes use one fixture, so comparisons are never
codec-confounded:

| route | `decode_engine` | env | proved by |
|---|---|---|---|
| ffmpeg hardware | `ffmpeg` | `WEFTCUT_FORCE_HW_LANE=<lane>` | `sourceKind` `native-gpu` and `hwLane` is the lane |
| ffmpeg software | `ffmpeg` | `WEFTCUT_FORCE_HW_LANE=software` | `sourceKind` `sw` |
| WebCodecs | `webcodecs` | — | `sourceKind` `webcodecs` |
| engine | `auto` | `WEFTCUT_NATIVE_VIDEO=viewer` on Windows, `copy` elsewhere | the native Viewer reports a position before and after the window and Pixi composited nothing between |

The hardware lane is `d3d11va` on Windows, `videotoolbox` on macOS, and on
Linux `nvdec` when an NVIDIA device exists, else `vaapi`. Main keeps `software`
beside a forced lane, so forcing `software` resolves before any probe or
`decode_capability.json` write. The engine worker uses the path main names for
each staged source. The report reads that path, and the reason the Viewer gave
if it stopped, from the Viewer probe.

For Pixi, `activeClipProbe` gives each layer's live `sourceKind`, hardware
plan (`hwLane`) and source key (`builtFromKey` carrying `:original:`). A plan
can survive a switch to software. A mixed hardware cell needs at least one
live hardware layer. Each software layer must already have the requested
hardware plan, a positive `hwFallbackCount` and a diagnostic containing
`hw-budget-exceeded` at the initial probe. The report lists those layers in
`admissionSpills` and sets `routePure` to false. An unresolved hardware lane
or a cell entirely on admission spills is `unavailable`.

The route is judged once it has settled. The bench pins the route after
import, so every layer swaps its source: the new source opens while the old
one still holds its hardware session, the budget refuses some of them, and
the pool promotes them once the old sources close. The opening probe waits
until no layer has a swap pending and, on the shared-texture lane, the
admission budget holds one session per layer reading `native-gpu`. A layer
that reads `native-gpu` with a budget refusal on record is on route. A
route that does not settle in 120 s is `invalid`. A refused cell (drift or
`unavailable`) keeps its probe rows, console lines and a budget snapshot.

Each sample and the closing probe check the initial lane, plan, source key
and fallback count. A changed count catches a fallback followed by recovery
between samples. Drift or a vanished clip makes the cell `invalid`, with
`routeDrift` in the report and the reason in the sweep table. An engine
cell whose Viewer hands the picture back to Pixi is also invalid.

**Pinned conditions.** `playback_resolution: full`; `prefer_proxies` false via
the test hook (the raw IPC command does not reach the renderer store); a
per-media override forces Original; both are read back into the cell.

**Quiet gate.** Before measuring, total Electron CPU must stay under 20 % *and*
the derivative-job pill must be absent for four consecutive polls. A failed
or incomplete CPU read breaks the streak (`quietGate.cpuFailedPolls`). Low CPU
alone passes in the gaps between ffmpeg jobs. A 300 s miss makes the cell
`InvalidRun`. Playback starts 2 s into the 60 s fixture; the window opens only
once `positionUs` is observed advancing, and counters reset after warm-up.

## What it measures

- **Picture on screen** (all routes). While playback runs, Playwright takes
  a screenshot immediately before the window probes start and another after
  they stop, before pause. Capture can stall playback, so neither runs inside
  the window. The canvas supplies only its CSS bounds. They exclude the
  panel's letterboxing. The PNG comes from Chromium's composited page surface
  and includes anything drawn over the canvas. It cannot verify later OS
  composition or physical display output.

  `gen-decode-bench-fixtures.mjs` uses FFmpeg's [`testsrc2`](https://ffmpeg.org/doxygen/trunk/vsrc__testsrc_8c_source.html#l00752).
  Read the middle column of each sixth of the PNG. The upper-half median
  rejects the narrow gradient and clock hands. For red, green, yellow, blue,
  magenta and cyan in that order, each expected high channel must outrank
  every low channel and the median alpha must be nonzero. These comparisons
  allow range compression and colour conversion without fixed RGB targets.

  The checker spans 5/8 to 7/8 on each axis. Alternate 16 × 16 source tiles
  carry a green mask seeded by the frame timestamp. Sample tile centres in
  the magenta bar, where green is normally low, and the same points reflected
  into the plain upper half. Map source fractions through each PNG's own
  dimensions so preview fit and display scale need no calibration. Since half
  the tiles carry the mask, compare the upper quartile (median of the brighter
  half) of green against the plain region. The checker must be brighter in
  both captures. Apply the same comparison to absolute changes at corresponding
  points. The checker must change more than the plain region, so a held frame
  with a uniform colour shift fails. The report's `screen` records both sets
  of bar colours, green levels, changes and any capture or classification error.
  Two captures can establish movement between the edges only.
- **What was shown** (`e2e/scripts/playback-perf-measure.mjs`). One animation
  callback reads the last tick's position and every clip's bound PTS
  (`activeClipProbe` for Pixi). For the engine, `visibleSourceTimeUs` still
  supplies the Viewer's composition position for every clip. This cannot
  establish which source pictures the engine decoded.
  For these source-zero, 1× clips, composition frame *n* expects source frame
  `floor(n × source fps / composition fps)`. Round each PTS to the nearest
  source index to absorb microsecond rounding. A frame is `shown` only if
  every layer matches that index in the same sample. `lateness` runs from
  the first request to the first match. A request with no match before the
  playhead moves on is `stale`. A frame between requests with no sample is
  `skipped`. The unresolved last request is `pending` and excluded from all
  frame-share denominators. `missed` = stale + skipped. `distinct pictures/s` counts the
  different source frames seen per clip. Engine cells leave the Pixi-only
  columns (drops, presented fps, stages, frame fate) empty.

  Pixi's `FrameRing` may clamp to its first available picture when its PTS
  lies up to `CLAMP_TO_FIRST_GAP_US` after the target, for example with an
  edit-list offset. A later source index leaves the request unmatched.
  It counts as missed once the playhead moves on without a match, because
  the requested picture never appeared. A faster source follows the same
  grid rule (60 fps at 30 fps expects frame `2n`).
- **Engine output** (engine cells): the engine session's own counters, as
  their change over the window. A frame's window is the stretch of the clock
  that selects it. `published`: pictures finished before the clock left their
  frame's window; the engine works ahead of the clock, so most finish before
  the window starts. `late`: pictures finished after their window ended; the
  engine discards them. `skipped`: frames the engine never started, because
  the clock passed them while an earlier picture was rendering. `replaced`:
  published pictures whose window ended before the engine could hand them out
  (all Viewer outputs were still in flight). `late` and `skipped` are
  frames the engine did not produce in time; `replaced`, and `published` minus
  the page's `shown`, are pictures it produced that did not reach the screen.
  The page learns the counters with each accepted observation (one every
  80 ms while playing), so a window's numbers are exact to a few frames, not
  to one. They restart with each engine session.
- **Stage timers** (`renderer/render/perf/stageTimers.ts`): `tickInterval`,
  `rafInterval`, `rafLag`, `tickTotal`, `clockTick`, `anchor`, `composite`,
  `audio`, `sceneRebuild`, `layerSweep` and its per-layer sub-stages
  (`ringLookup`, `bitmapUpload`, `blitDrawImage`, `nv12Ingest`, `tenBitIngest`,
  `effects`), `transitions`, `present`. Per-layer stages sum into one per-frame
  total; stages that did not fire record nothing. `tickInterval ≈ rafInterval +
  Δ rafLag`. `present` runs at `UPDATE_PRIORITY.LOW` and lands in the next
  frame's bucket. Profiling is off by default (`stageNow()` returns 0); the bench
  enables it via `__weftcutTest.stageProfilingSet`.
- **Where a tick gap went**: `long-animation-frame` + `longtask` observers and
  an 8 ms `setInterval`, installed by the harness (not `stageTimers.ts`, which
  must not allocate or post tasks). Decision tree: no long frames → the gap
  never reached this thread; script attribution → our JS outside the tick;
  long frames, no script, stalled timer → thread blocked outside script;
  long frames, no script, healthy timer → thread alive, lost a rendering
  opportunity.
- **Decode and delivery** per clip from `Compositor.getPerfSnapshot()`.
- **Frame fate** (`FrameRingFate`, diffed over the window): `pushed`, `stale`
  (behind the window on arrival; the ring keeps at most the newest),
  `evict✗`, `flush✗`, `hit`, `clamp`, `repeat`, `miss empty`/`miss gap`.
  `FfmpegSource` counts accepted frames, WebCodecs counts frames offered, so
  a stale frame reads as low fps on one and full-rate into a ring of at most
  one frame on the other; `stale` reads the same on both.
  `repeat` is judder the dropped-frame indicator cannot see; its healthy
  baseline is `presented fps ÷ comp fps` (~50 % at 30 fps on 60 Hz).
- **Conversion backlog** (WebCodecs): outputs awaiting `createImageBitmap`, each
  pinning a hardware decode-pool slot.
- **Hardware read completion** (the `barrier` columns). The page exposes a
  rolling p50/p95/max and bounded sample count per clip. The sweep prints
  the median p50, p95 and count across clips and the largest maximum. Total
  barrier thread-seconds per wall-second are **not measured**
  (`barrierWallShare: null`). The page exposes no cumulative barrier duration.
  Fence health includes deferred wait p50, queue peak, `fence forced
  waits` and spin cost (both structurally zero for the signal-only fence).
  A hardware clip whose frames fell back to the one-pixel proof
  (`proofFallbacks`) invalidates the cell: it measured a read completion the
  product does not run with a preview surface up.
- **Resources**: per-process CPU/memory from `app.getAppMetrics()` at 2 Hz;
  Windows `typeperf` `VideoDecode`/`3D` engine counters at 1 Hz (machine-wide,
  empty off Windows).
- **Motif reads**: per-Motif rows and the `perf.motifReader` snapshot (lane
  reads, misses, fallbacks, `scaleDiv`, median stage times). Motif frames are
  read at Playback Resolution
  ([ADR 0154](adr/0154-motif-frames-are-read-at-preview-scale-through-one-reader.md)).

## Verdict

Only a valid window gets a smoothness verdict. The page timestamps the
opening, samples and close on the same monotonic clock. Let *F* be one
composition frame (`1000 / comp fps` ms) and *P* the median interval between
samples. A window is `invalid` if any of the following holds.

- Either capture is missing or fails the fixture check, or the checker shows
  no motion (`no picture on screen` with the observed failure).
- No frame completed as shown, stale or skipped.
- The first or last sample is more than `F + P` from its window edge.
  An edge can fall anywhere in a callback interval, even when a busy page
  takes several frames between callbacks. Allow that full interval plus
  one composition frame. A larger gap leaves more than a frame unobserved
  beyond the expected callback.
- The live transport failed to advance or fell short of elapsed wall time by
  more than *F*. Each endpoint rounds to the nearest frame, so the two
  half-frame errors can add to one frame. This assumes the transport's audio
  clock and `performance.now()` agree within a frame over the window. A very
  long window can fail this check on clock drift alone.
- The sampled playhead failed to advance or fell short of the first-to-last
  sample interval by more than `F + min(F, P)`. The last completed tick can
  lag its callback by the sampling phase in addition to frame rounding.
  Cap that phase allowance at one frame so a sparse sampler cannot excuse
  a stalled playhead.
  Gaps inside an advancing window still count as skips.

| failure mode | smooth requires |
|---|---|
| picture not shown | missed frames ≤ 1 % of completed frames (shown + stale + skipped) |
| decode starvation | dropped frames ≤ 1 % of comp frames |
| paint collapse | presented fps ≥ 90 % of the leg's 1-track baseline |
| judder | `tickInterval` p99 ≤ one comp-frame budget |

The first row is the only one read from both renderers; the other three are
Pixi's own counters and do not apply to an engine cell. The judder criterion
catches a loop stalled by a synchronous wait, which presents late but never
selects a stale frame and so reads as zero drops.
**Max smooth tracks** is the largest monotone smooth prefix.

## Trusting a number

- **Quiet machine.** GPU counters are machine-wide; close anything that
  decodes or renders, including a second app instance.
- **Same session, shapes not milliseconds.** Absolute numbers drift 15–25 %
  over ~2 h of benching (tracks GPU state via the barrier). Run baseline and
  candidate back to back (`--tag base`, `--tag cand`, rebuilding `build:e2e`
  between) and compare ceilings and ratios.
- **WebCodecs magnitudes are one sample each**; read ceilings, and repeat before
  recording a changed ceiling.
- **Check validity columns first**: `lanes`/`routePure`, `routeDrift`,
  `quietReached`/`quietGate`, `replayGate`, barrier sample count. Errored cells
  report `{kind: "error" | "invalid" | "unavailable"}` and the batch continues.
- **A machine with no GPU** runs the bench only to check its plumbing: pass the
  E2E driver's `WEFTCUT_E2E_GL` switches and raise `--quiet-cpu`. The report
  records both, and its numbers describe the software rasteriser.
- For admission expectations read `window.api.previewGpu.budget()`
  (`sessions`, `codedPixelArea`); main's reservation stays authoritative.

Read the report in order: verdict and limiting reason → tick p50 vs p99 (p99
many times p50 = stalled, not overloaded) → `rafInterval` vs `rafLag` and the
tick-gap table → `ms per wall-sec` *before* share of `tickTotal` (the tick has
never exceeded ~1 ms of a 16.7 ms budget) → barrier, CPU split, ring depth.
Deeper fields (`ringAtEnd`, `perClip[].barrierN`, `longFrames.frames[]`,
`timerCadence.worst`) live in the JSON cell.

Traps that have produced wrong conclusions:

- A green gate may not have exercised the path; report what *ran* (the
  order spec checks that no frame fell back to the proof). A reorder from a
  slot released too early has a known shape: every Δ a multiple of
  `pool_size`.
- A scripted play that no-ops reads as a perfect cell; assert the playhead moved.
- Price minority-of-frames costs with a sum; any percentile hides them.
- Renderer counters cannot see producer-side waste inside libavcodec; probe
  natively (a `#[ignore]` test driving `SwVideoStream` A/Bs in seconds).
- Two similar magnitudes are not a shared cause; remove the suspect and re-measure.
- A replay clock tick is not decoder recovery; keep the ring-coverage gate.

## Extending

- **Fixture**: add a `<codec>-<resolution>` row to `BENCH_MATRIX` in
  `e2e/scripts/gen-decode-bench-fixtures.mjs`.
- **Stage**: add to `STAGE` and `STAGE_NAMES` in `stageTimers.ts`, bracket with
  `stageNow()`/`stageAdd()`, add to `HOT` in `playback-perf.mjs` to print it.
  Never call `performance.now()` directly in an instrumented hot path; probes that
  allocate or post tasks belong in the harness.
