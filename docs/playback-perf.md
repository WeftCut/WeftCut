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
reports `unavailable`. From a bootstrapped `apps/desktop`, close the dev app
and build the addons and the E2E bundle. For engine cells also build the
release worker with the platform's bundled FFmpeg and libclang as in
[Build the worker](../apps/desktop/native/video/README.md#build-the-worker-and-inspect-the-live-editor).
Set the platform variables there before running the worker build below.

```bash
npm run napi:build && npm run napi:build:decode   # close the dev app first; it locks the .node
npm run build:e2e                                  # the __weftcutTest hook; plain build tree-shakes it away
cargo build --locked --release --manifest-path native/Cargo.toml -p weftcut-host --bin weftcut-video-host
cd e2e && npm run bench:decode:fixtures            # shared fixture matrix (~2.5 GB, gitignored)
npm run bench:playback                             # from e2e/
```

For a first cell, generate just H.264 at 1080p and run one track from
`apps/desktop/e2e`. Windows and macOS can compare both deliveries in one sweep.

```sh
npm run bench:decode:fixtures -- --only h264-1080
npm run bench:playback -- --resolution 1080 --tracks 1 --route engine --tag first
# Windows and macOS
npm run bench:playback -- --resolution 1080 --tracks 1 --route engine,engine-copy --tag both
npm run bench:playback -- --resolution 2160 --tracks 1 --route engine,engine-copy --playback-resolution half --tag half
```

The bench drives the built bundle in `out/`, not the dev server: rebuild
`build:e2e` after every main or renderer change you want measured. `npm run e2e --
--playback-perf` runs it after Playwright.

| flag | default | notes |
|---|---|---|
| `--codec h264,hevc,prores,hi10p,hdr10` | `h264` | fixture is `<codec>-<resolution>` from `BENCH_MATRIX`. Use `--resolution 2160` for `hdr10` |
| `--resolution 1080,2160` | both | composition is created at this size |
| `--route hw,sw,webcodecs,engine,engine-copy` | `hw,sw,webcodecs` | see route pinning |
| `--memory-mib N` | automatic | Pin the cooperative memory target for every route to an integer from 1024 through 262144 MiB. Keep pinned and automatic comparisons separate. |
| `--lead N` | viewer policy | Engine cells only. Accepts 0, 1 or 2 frames. Run separate tags for each lead. Read the actual `routeProof.leadFrames` in the cell. |
| `--software-threads N` | `task_threads` | Pin the grant for each new software decoder from 1 through 16. Hardware decoders ignore it. |
| `--decoder-threads N` | `max(2, task_threads)` | Pin the foreground decoder owner ceiling per scene from 1 through 32. By default each plan uses the current machine allocation and processing effort. The governor grants at most one owner per decoder slot. |
| `--max-tracks N` | 8 | sweeps 1..N, stops after 2 consecutive non-smooth cells |
| `--tracks 1,3,5` | — | Explicit video counts disable early stop. Zero requires at least one Motif. |
| `--motifs 0,1,2` | 0 | Concurrent Motif layers, crossed with the video counts |
| `--motif-content sparse` or `dense` | sparse | One project package per cell |
| `--fps 30` or `60` | 30 | Composition rate and Motif grid. Video keeps its own source rate. |
| `--picture-lead N` / `--picture-behind N` | viewer policy | Use only engine routes (`engine`, `engine-copy`) and positive Motif counts. Including any Pixi route rejects the entire sweep before launch. Use unsigned root frame counts, including zero, and one tag per setting. |
| `--window-s` / `--warmup-s` | 20 / 5 | measured window and warm-up |
| `--replay-after-warmup` | off | pause, seek to 2 s, replay; counters reset only after every ring brackets the playhead for four 250 ms polls (30 s miss = invalid). Use for heavy spill cells. A sweep including either engine route is refused before launch because the Viewer removes the Pixi rings |
| `--playback-resolution full,half,quarter` | `full` | choose one playback resolution for the sweep |
| `--trace` / `--ui-probe` | off | Chromium trace (read with `trace-gaps.mjs`) / input-latency probe; perturb the cell, diagnostic only |
| `--quiet-cpu N` | 20 | the quiet gate's CPU ceiling; a cell run with another value is not a comparison row |
| `--tag NAME` | — | suffixes the report file |
| `--report PATH` | — | re-render tables from a saved report |

Each cell is its own app launch over a throwaway `--user-data-dir` (a sticky
per-source downgrade cannot leak), ~60–100 s per cell. Reports go to
`apps/desktop/e2e/bench-results/playback-perf-<date>-<sha>[-<tag>].json`,
rewritten after every cell.

The two thread flags set measurement conditions for an E2E Viewer launch.
They leave user settings unchanged. Use only `engine` and `engine-copy`
in the sweep. A Pixi route or an invalid count exits with code 2 before
launch. For example, to measure four codec threads per software decoder
and up to three owners per scene, run

```sh
npm run bench:playback -- --route engine-copy --software-threads 4 --decoder-threads 3 --tag four-by-three
```

The report keeps requested counts in `config`. The columns beside the lead
show `routeProof.softwareThreads` and `routeProof.decoderThreads` from the
serving plan's grant, even when the counts are unpinned. With
`--software-threads`, the grant must match the requested count exactly.
A decoder retained from an earlier plan keeps its original count.
With `--decoder-threads`, the grant must equal the smaller of
the requested ceiling and `routeProof.slots`. For example,
a one-slot plan gets one owner even with a ceiling of three. The engine
may start fewer threads than granted. Missing or mismatched evidence for
a requested count invalidates the cell.

Run a separate software engine cell with `WEFTCUT_FORCE_HW_LANE=software`
and its own tag. Unset that variable for automatic hardware resolution.
A forced lane must match every planned clip, with one exception for
`WEFTCUT_FORCE_HW_LANE=d3d11va`. When the serving decision records
[excess shared demand](../apps/desktop/src/main/playback/governor/README.md#shared-decoder-limits),
the cell accepts software only for the layers listed in
`routeProof.degrade.layerIds`. Check `bounds`, `asked` and `limits` there
for the comparisons in sessions and coded pixels. This fixture repeats
one file across tracks. Each simultaneous layer gets its own slot, so
the proof can show both hardware and software lanes for that file.
An unproved substitution still makes the cell unavailable.
Compare rows by delivery and planned lanes. On Windows and macOS, use `--route engine`
with `WEFTCUT_FORCE_HW_LANE=software` and compare with `--route engine-copy`
to measure shared textures against bytes with the same software lanes.
The copy route always forces software. For macOS `engine` cells install
the [IOSurface addon](../apps/desktop/native/iosurface/README.md). A viewer
that falls back to bytes still plays, but its cell is `unavailable`.
The proof keeps the observed delivery and the error names the requested one.

### Ten-bit SDR

From `apps/desktop/e2e`, generate HEVC Main 10 (`hi10p`, 4:2:0) and
ProRes 422 (`prores`, 4:2:2). Run each lane with its own tag.

```sh
npm run bench:decode:fixtures -- --only hi10p-1080,hi10p-2160,prores-1080,prores-2160
WEFTCUT_FORCE_HW_LANE=software npm run bench:playback -- --codec hi10p,prores --resolution 1080,2160 --route engine,engine-copy --tracks 1 --tag ten-sw
WEFTCUT_FORCE_HW_LANE=videotoolbox npm run bench:playback -- --codec hi10p,prores --resolution 1080,2160 --route engine --tracks 1 --tag ten-vt
```

In PowerShell set `$env:WEFTCUT_FORCE_HW_LANE = 'software'` before the
command. The [desktop eligibility list](../apps/desktop/src/shared/hwLaneEligibility.ts)
excludes these rows on D3D11VA, NVDEC and VAAPI. Forcing those lanes
cannot override eligibility. Check `routeProof.clips` for the planned
lane. A forced hardware cell without that lane is unavailable. On macOS
the VideoToolbox probe also needs to succeed for the selected file.

The serving plan's `routeProof.slotQuotes` preserves the worker's slot
demands. Both fixtures use `sourceKind: planes` on all lanes, including
when the Viewer receives shared output. With desktop decode-ahead,
`inputBytes` includes three bytes per coded pixel for the upload, eight
for the working picture and three for a waiting successor. That is
29,030,400 bytes per 1080p slot and 116,121,600 per 2160p slot at any
playback resolution. The governor rounds the reservation up to whole
RGBA8 frames.

### HDR input cost

From `apps/desktop/e2e`, pair the 2160p HEVC Main 10 rows. Both encode
the same limited-range test pattern with the same GOP, profile, bitrate
and sampling. `hdr10-2160` declares BT.2020 non-constant luminance and PQ
to exercise the [input tone map](../apps/desktop/native/color/README.md#hdr-sources).

```sh
npm run bench:decode:fixtures -- --force --only hi10p-2160,hdr10-2160
WEFTCUT_FORCE_HW_LANE=software npm run bench:playback -- --codec hi10p,hdr10 --resolution 2160 --tracks 1 --route engine,engine-copy --tag hdr-sw
WEFTCUT_FORCE_HW_LANE=videotoolbox npm run bench:playback -- --codec hi10p,hdr10 --resolution 2160 --tracks 1 --route engine --tag hdr-vt
```

Use the last command on macOS. Compare on-time frames, lateness and GPU
load within a single lane and delivery. Verify matching plane slot quotes.
The difference includes the transfer, gain and primaries steps. These
end-to-end measurements also include decode and presentation.

## What a cell is

A cell selects a codec, resolution, route, video track count and optional
Motif count. Video tracks share one source. The project matches the selected
resolution. Each Motif count has its own sweep and one-video baseline.

**Route pinning.** All routes use one fixture, so comparisons are never
codec-confounded:

| route | `decode_engine` | env | proved by |
|---|---|---|---|
| ffmpeg hardware | `ffmpeg` | `WEFTCUT_FORCE_HW_LANE=<lane>` | `sourceKind` `native-gpu` and `hwLane` is the lane |
| ffmpeg software | `ffmpeg` | `WEFTCUT_FORCE_HW_LANE=software` | `sourceKind` `sw` |
| WebCodecs | `webcodecs` | — | `sourceKind` `webcodecs` |
| engine | `auto` | `WEFTCUT_NATIVE_VIDEO=viewer` on Windows and macOS, `copy` on Linux | submitted picture, serving plan and ownership checks below |
| engine-copy | `auto` | `WEFTCUT_NATIVE_VIDEO=copy` and `WEFTCUT_FORCE_HW_LANE=software` | byte delivery and every lane `sw` |

The hardware lane is `d3d11va` on Windows, `videotoolbox` on macOS, and on
Linux `nvdec` when an NVIDIA device exists, else `vaapi`. Main keeps `software`
beside a forced lane, so forcing `software` resolves before any probe or
`decode_capability.json` write. The engine worker uses the path main names for
each staged source. The engine waits up to 120 s for ownership with a
current, submitted picture and a serving plan covering every placed layer.
Failure to settle is `unavailable`. The sweep shows the last attempt's
reason and denial detail, or the observed screen when the attempt has
no terminal event. `routeProof` records the worker, scope, `delivery`
(`shared-d3d11`, `shared-iosurface` or `bytes`), and each planned clip's layer, media ID, index and lane
(`sw`, `d3d11va`, `videotoolbox`, `nvdec` or `vaapi`). A plan describes
the worker's choice even if a decoder never opens.

On both engine routes `routeProof.width` and `routeProof.height` come
from the submitted picture. The sweep table shows this size. Either
axis disagreeing with the requested scale makes the cell `unavailable`,
including a Full picture at half or quarter. The 3840 × 2160 fixture
should submit 1920 × 1080 at half and 960 × 540 at quarter. All matrix
dimensions divide evenly. The engine scales targets and outputs while
keeping the same source dimensions. Compare separate tagged sweeps with
the same fixture, route and track count.

**Settle evidence.** On timeout the benchmark reads the playback history
and the current inspection budgets once. `settle.events` keeps timed stages,
denials, refusals, invalid plans, failures, terminal events, yields, wakes, skipped offers and
park/resume edges in journal order, starting just before fixture import.
The playback journal retains the last 512 lifecycle events. If older events
fell out, the counts cover only the retained history. `settle.attempts`
counts sent stages, including retries of the same revision.
`settle.yields` counts `yielded` rows.

A denied plan can carry `planDenial` on the worker's `Refused` and the
document's `denied` rows. After a plan grant, a decoder capacity request
can still fail. Each denied answer creates a `capacityDenied` row with the
worker, scope, time, governor's `denial` (reason and detail) and a budget
snapshot. The subsequent `Ended` and `denied` rows carry the admission
category. For the final attempt, the sweep matches the last capacity
denial to the ending worker, view, revision, session and category.

`settle.budgets` holds `preview`, `buffers`, `reservedMiB` and `holders` at
timeout. Capacity denials and yields each carry their own earlier snapshot.
A `wake` row records the cause (`preview`, `buffers` or `ledger`) and
budgets just before a release starts a retry. An `offerSkipped` row gives
the denial reason, whether a prior yield blocked the offer, the editor's
share and the request, usage and limit when the governor supplied them.
`settle.screen` is the last page observation, including owner, reason and
counters. The journal exposes park/resume events but no separate current
availability value, so `settle.availability` is null when unavailable.

At window open the engine must still own a current submitted picture
(exact or late, no pending clear). Every sample and the close must have
the same engine route. A change in Pixi owner composites, give-backs,
yields, waits, clear timeouts or render failures invalidates the cell, even
if the engine recovered between samples. A park, denial, failure, refusal
or terminal event for the view or its worker also invalidates it.
`routeDrift` names the first observed cause. The benchmark compares main
receipt times with page window edges using each process's performance
time origin plus its monotonic timestamp. A give-back before the window
includes the journal reason for the pinned route. During the window a
page symptom can precede the journal entry. In that case the line keeps
the symptom and adds the journal cause. A park takes its reason from the
document event, since the worker acknowledges every park the same way.

For Pixi, `activeClipProbe` gives each layer's live `sourceKind`, hardware
plan (`hwLane`) and source key (`builtFromKey` carrying `:original:`). A plan
can survive a switch to software. A mixed hardware cell needs at least one
live hardware layer. Each software layer must already have the requested
hardware plan, a positive `hwFallbackCount` and a diagnostic containing
`hw-budget-exceeded` at the initial probe. The report lists those layers in
`admissionSpills` and sets `routePure` to false. An unresolved hardware lane
or a cell entirely on admission spills is `unavailable`.

Pixi routes are judged once they have settled. A new source can open
while the old one still holds its hardware session. The pool promotes
refused layers once the old sources close. The opening probe waits
until no layer has a swap pending and, on the shared-texture lane, the
admission budget holds one session per layer reading `native-gpu`. A layer
that reads `native-gpu` with a budget refusal on record is on route. A
Pixi route that does not settle in 120 s is `invalid`. A refused cell (drift or
`unavailable`) keeps its probe rows, console lines and a budget snapshot.

Each sample and the closing probe check the initial lane, plan, source key
and fallback count. A changed count catches a fallback followed by recovery
between samples. Drift or a vanished clip makes the cell `invalid`, with
`routeDrift` in the report and the reason in the sweep table.

**Pinned conditions.** The sweep sets `playback_resolution` to the selected
value (default Full) and disables `prefer_proxies` via the test hook.
A per-media override forces Original. The cell records both proxy choices.

**Memory target.** Before creating the project, each scratch profile saves
`resource_policy.memory_mib` through `app_settings_set`. The cooperative
target affects admission of decoders, caches and jobs. The header and
`config.memoryMiB` identify the choice. Each cell keeps `memory.requestedMiB`
(null for automatic) and the app's returned `memory.effective` allocation,
including `memory_mib` and `work_mib`. The sweep prints effective MiB even
for unavailable cells. Missing allocation evidence or a different target
from the requested value makes the cell `invalid`. A pinned cell is not
comparable with an automatic cell, even if both happen to report the same
target.

**Quiet gate.** Before measuring, total Electron CPU must stay under 20 % *and*
the derivative-job pill must be absent for four consecutive polls. A failed
or incomplete CPU read breaks the streak (`quietGate.cpuFailedPolls`). Low CPU
alone passes in the gaps between ffmpeg jobs. A 300 s miss makes the cell
`InvalidRun`. Playback starts 2 s into the 60 s fixture; the window opens only
once `positionUs` is observed advancing, and counters reset after warm-up.

## Baked Motifs

After the builds above, these cells need no media fixtures or ffprobe.
Run from `apps/desktop/e2e` on Windows or macOS.

```sh
npm run bench:playback -- --tracks 0 --motifs 1 --motif-content sparse --fps 30 --resolution 1080,2160 --route engine,sw --tag sparse30
npm run bench:playback -- --tracks 0 --motifs 1 --motif-content dense --fps 60 --resolution 1080,2160 --route engine,sw --tag dense60
npm run bench:playback -- --tracks 0 --motifs 1 --motif-content dense --fps 60 --resolution 2160 --route engine --picture-lead 4 --picture-behind 1 --playback-resolution half --tag dense60-l4-b1-half
```

Use `--tracks 0,1,3 --motifs 1,2` with the video fixtures to add mixed
cells. With zero video tracks the Pixi route names all exercise the same
Motif reader. The engine routes still choose different output transports.
Keep viewer `--lead` separate from the supplied picture window.

**Workload.** The app creates a project Motif with a canvas the size of
the composition. Sparse draws integer bitmap text, shapes and a frame
counter over transparency. Dense changes every pixel of an opaque
seeded pattern. Both regenerate any frame independently. Each track
contains adjacent placements of the same 39 frames, 1.3 s at 30 fps or
0.65 s at 60 fps. Start offsets stagger simultaneous tracks in multiples
of three frames so placement times are integral microseconds. There
are 13 distinct phases. Overlapping windows share identical frames.

The benchmark disables automatic baking and asks for one explicit
full-content bake. Before baking it requires free space on the project
volume for 125% of the raw RGBA plus 256 MiB. This is about 642 MiB at
1080p and 1.76 GiB at 2160p, even at reduced playback resolution. The
pre-window line totals the actual numbered `.wfrm` file sizes after the
inventory is ready. Projects are temporary. The quiet gate and warm-up
follow the bake. Playback starts two seconds into the placements.

**Proof and outcome.** The on-screen counter must advance. An extra
capture outside the window distinguishes coincident loop phases from
a held counter. Sparse over video also keeps the bars and checker test.
Dense covers the video, whose selections still count in the verdict.

- The engine must keep serving the pinned plan. `routeProof.sequences`
  matches every placement, its logical size and frame count, one shared
  key and both picture distances. The submitted extent proves playback
  resolution. An engine draw requires every supplied texture, so its
  submitted root position identifies the Motif picture even across a seam.
- Pixi starts with the content evicted from L0. From then through window
  close the saved reader must complete reads with no new misses or live
  captures. This includes warm-up because a short loop can then fit in L0.
  The sampled divisor must match playback resolution. Each lane needs
  active perf rows. A sample matches only when the active placement's
  shown and bound content frames agree with the playhead. The report
  prints the closing `motifReader` and `motifs` snapshots.

Missing route evidence invalidates the cell. A held or absent picture
during playback counts under the ordinary missed-frame rule, even when
the video PTS can repeat. A zero-video sweep has no one-video baseline.

**Comparing readers.** The Pixi line prints reader completions since L0
eviction (including warm-up) against composition pictures shown during
the measured window. For example, 39 reads can serve 600 pictures when
the frame cache holds a whole loop. The engine can reread each frame
on every pass as the window moves. Cache reuse makes the verdict and
read count unsuitable for comparing reader speed. The verdict still
describes playback of this loop on that route.

Compare per-frame reader stage times. Pixi reports rolling medians in
milliseconds for the stages its lane measures. The engine reports
microseconds and combines file access, decoding and scaling in one
interval. Read the stage boundaries alongside the numbers. Adding
separate stage medians does not give a combined median.

**Reading engine results.** `engineStats.motif` uses the same in-window
publication receipts as the worker copy times. A batch describes uploads
since the prior publication, so a batch can straddle a window edge. See
[worker timings](../apps/desktop/native/host/README.md#stored-picture-evidence).
Read p50/p99/max in microseconds. Both total and reader wait start when
the engine issues the demand. Compare reader wait and service time to
the frame budget and the signed p1/p50 arrival margins.

Margin counts root frames from the predicted page clock at installation
to the frame's first use. The engine draws ahead of that clock, so its
own lead contributes to the margin. With `--lead 2` and `--picture-lead 3`,
a prompt upload can arrive five frames early. A negative margin means
the page clock has already passed first use.

Packed cache hits contribute uploads without reads. Fully resident loops
can have no uploads.
Empty distributions print a dash. Tail percentiles cannot be added.
The quoted bytes include the peak of the window's distinct premultiplied
textures at the packed resolution plus one largest upload texture for
the scene. The observed peak counts simultaneous resident textures. Neither measures
driver allocations.

After pause the benchmark seeks to the empty lead-in, then to an interior
position, then one period forward to the same content. It repeats at
three offsets. Cold requires zero pre-existing GPU hits and resident
requires every drawn texture to hit. The packed store and OS file cache
may be warm. Each interval starts at the page seek and ends at the page
render stamp of the exact paused submission, joined by worker, scope,
epoch, picture ID and root index. An unproved pair invalidates the cell.
The median and maximum milliseconds include the entire composition,
including any video seek. They are separate from playback statistics.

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
  callback reads the last tick's position. Pixi supplies each clip's
  bound PTS through `activeClipProbe`. The engine sampler reads
  `nativeVideoScreen().submitted`, updated only after a successful render.
  This establishes submission, without waiting for GPU completion. After
  the window the benchmark joins that identity to the worker publication
  by view, revision, epoch and grid position within the serving worker
  session. The worker's `Planned` clips map selection indices to layers.
  Each layer gets its selected `ptsUs`, or null if absent. A missing or
  ambiguous publication invalidates the measurement. The E2E playback
  journal, read with `app.nativeVideoInspection("playback")`, retains
  4,096 publications without pixels, 512 progress reports
  and 512 other events separately. The page sampler caps samples and
  late-tick distances at 20,000 each. These cover 20 s at 120 Hz.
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
- **Engine output** (`engineStats`). Page `ticks` are window deltas by
  outcome. `medianFrames` and `maxFrames` measure how many frames the
  selected picture trailed the tick on late ticks, zero with none. These
  are selection lag, distinct from the configured prediction lead.

  Main receives cumulative `Progress` while serving, at most once every
  100 ms. Reports can coalesce or be skipped. Subtract the last reports
  received by the opening and closing edges of the same attempt. Without
  two reports the worker deltas stay empty. These edges can differ from
  frame samples by several pictures. `Ended` also carries final counters
  and invalidates the cell if received during the window.

  `scheduling` counts publications and pictures late at completion, while
  waiting for an output or during copy, plus skipped grid frames, recovery
  entries, discontinuities and prediction expiries. The outer `published`
  counts actual worker handoffs. Divide window totals for decode wait,
  mutex wait, draw recording and submission, readback wait, publication
  wait and output starvation by those handoffs for `perPictureUs`. A
  window with no handoffs has no per-picture cost. `timingUs` gives
  p50/p95/max microseconds from copy start to completion and from completion
  to publication, over all publications received during the window.
  `decoder` counts opens, closes, seek attempts, seek vetoes and decoded
  frames. Only the screen samples determine what was shown.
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
- **Resources.** The app rows (`metrics.cpu`, `metrics.memMb`) sample
  `app.getAppMetrics()` at 2 Hz. They exclude `weftcut-video-host`, a
  separate child of main. Electron reports CPU as a percentage of the
  machine (see [main metrics](../apps/desktop/src/main/metrics.ts)).
  Windows `typeperf` samples machine-wide `VideoDecode` and `3D` counters
  at 1 Hz. Those columns stay empty elsewhere.

  For engine cells the benchmark matches the serving plan's worker ID to
  its E2E `spawned` event and pins that PID (`routeProof.pid`). If the
  association is missing, the row stays empty and `metrics.workerError`
  explains why. The benchmark reads the OS from
  outside the app at window open and on the same 500 ms timer as the app
  rows, keeping up to 512 readings. A replacement invalidates the window.
  The host row (`metrics.worker`) gives sample count, mean and peak CPU,
  and mean and peak resident memory in MiB. The sweep includes host mean
  CPU. **100% host CPU means one busy core** across all worker threads.
  Divide by the logical processor count before adding it to Electron's
  percentages. Mean CPU uses the change in process CPU time divided by
  elapsed wall time between the first and last reads. Peak CPU uses the
  busiest interval. A final OS read after the window verifies that the
  process survived the last interval and is excluded from the averages.
  A failed read, fewer than two readings or a counter reset leaves the
  row empty. A worker exit inside the window invalidates the cell.

  | OS | Cumulative CPU | Resident memory |
  |---|---|---|
  | Windows | One PowerShell process per cell reads `TotalProcessorTime` via .NET | `WorkingSet64` in bytes, including shared pages |
  | macOS | `/bin/ps` reports `time` in minutes, seconds and hundredths | `rss` in KiB |
  | Linux | `/proc/<pid>/stat` user and system ticks at `getconf CLK_TCK` | RSS pages at `getconf PAGESIZE`, subject to kernel RSS accounting accuracy |

- **Motif reads**: per-Motif rows and the `perf.motifReader` snapshot (lane
  reads, misses, fallbacks, `scaleDiv`, median stage times). Motif frames are
  read at Playback Resolution
  ([ADR 0154](adr/0154-motif-frames-are-read-at-preview-scale-through-one-reader.md)).

### Copy path stages

An E2E Viewer cell reads main's playback journal and
`__weftcutTest.nativeVideoStages()` after the window. The table compares
byte and shared delivery. `engineStats.copyPath.byStage` gives sample
count and nearest-rank p50, p95 and maximum in milliseconds. A blank
column (`null` in JSON) has no complete interval. A measured zero counts.
These diagnostics have no thresholds and do not affect the verdict.

Readback uses `timingUs.copy` for pictures main received during the window.
For the other stages the opening and closing screens' submitted delivery
IDs bound the window, inclusive. Main numbers deliveries monotonically
across launches. Join the serving worker, view, revision and session to
its journal rows, then match the view, revision, epoch and ID that travel
with each picture.
Keep decimal IDs and epochs exact. This includes a picture already in
flight at open if it falls between those IDs. It excludes later predictions
even if main read them before close. A picture counts as shown once, when
the engine-owned Pixi render first returns successfully. A superseded
picture keeps every completed interval. These counts describe deliveries.
The verdict still scores composition frames from sampled source times.

The worker's [sink](../apps/desktop/native/host/src/worker/sink.rs) stamps
`publishedUs` before enqueue. The desk uses a [clock](../apps/desktop/native/playback/src/clock.rs)
whose origin is a private Rust `Instant` created with the engine. Neither
launch nor the handshake shares that origin with main. An observation
pairs main's send time with the worker's receipt time across an unknown
one-way delay. Subtracting those readings cannot recover the offset.
The table therefore leaves out enqueue and transport before the first
chunk reaches main. It also leaves out validation between copy and
publication, reported separately in `timingUs.publication`.

`MiB/picture` (`payloadMiB`) counts the payload of one fixed-size output,
excluding framing. Shared textures carry zero pixel bytes on this pipe.
A saved report without the reader probe still supplies readback, with
pipe time and payload size unavailable.

| Stage | Interval |
|---|---|
| readback | Worker `Sink::copy` from start to completion, converted from microseconds. Includes straight-alpha conversion on byte delivery or the slot write on shared delivery. |
| pipe | Planes only. Entry to [Reader.push](../apps/desktop/src/main/playback/wire/reader.ts) for the chunk containing the first prefix byte through the final write into the loan. Includes framing, any intervening callbacks and waits between chunks. |
| main | Main receives the complete worker publication through return from WebContents.send. Includes the document checks and any wait for an IPC place. |
| send | Synchronous part of main spent in page.send, including structured cloning. |
| transit | Send return to entry in the preload receiver. |
| queue | Receipt to the start of input preparation. Previous conversions and the wait for a page port receipt can hold up this queue. |
| imageData / getVideoFrame | Form the clamped view and ImageData on byte delivery, or obtain the temporary VideoFrame on shared delivery. |
| bitmap | Call createImageBitmap through resolution, including the continuation delay. |
| release | Conversion completion to the port send, including sending the byte acknowledgement or closing the frame and releasing the import. |
| handoff | Port postMessage to page arrival, before selection. |
| tickWait | Page arrival to the start of the tick that picks the picture for display. Includes waiting for a predicted picture to become due. |
| beforeDraw | Tick start through selection, ownership checks and any canvas setup to drawImage. |
| canvas | The replacement drawImage into the reusable canvas. |
| source | Pixi source update, or source construction on a new canvas. |
| beforeRender | Source ready to low-priority render, including the rest of the tick. |
| render | Synchronous app.render, including upload submission and overlays. GPU completion and scanout are outside this interval. |
| return | Preload byte receipt to main accepting the matching acknowledgement, just before releasing the loan. Shared imports return independently. |

Read `pathP50Ms` beside the composition interval `frameMs`. It adds the
available stage medians once each, excluding `send` inside `main`,
`return` overlapping conversion and the wait for the tick. Medians can
come from different pictures, and successive pictures can overlap.
`slackP50Ms` is the median `tickWait`. A small slack means the path used
up the lead.

Cross-process timestamps use `performance.timeOrigin + performance.now()`. The
[web clock resolution](https://developer.mozilla.org/en-US/docs/Web/API/Performance/now#security_requirements)
is nominally 0.1 ms without cross-origin isolation and 0.005 ms with it.
Use the coarser endpoint and allow for process clock skew. A time below
that resolution, including a small negative cross-process difference,
is not evidence of cost or ordering.

Only the E2E build with `viewer` or `copy` collects these times. Main
extends the existing journal row. The renderer keeps separate bounded
rings in preload and the page because their JavaScript worlds are isolated.
Each retains the newest 4096 identities with a lifetime overwrite count
(`overwritten` in JSON). Check for truncation on long runs. The page
preallocates slots and indexes them by picture. Preload adds one record
per delivery. The probes retain no pixel buffers, change no picture or
receipt messages and do no logging. The reader uses main's local
`performance.now()` once on entry to each chunk that starts in framing
or extends past a payload, and once per completed loan. Chunks wholly
inside the payload need no arrival reading. The remaining probes on a
shown copy add three reads in main, five in preload and six on the page.
The journal receipt and tick start reuse existing readings. Snapshots,
joins, sorting and report formatting happen outside the window.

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
- For engine admission compare the denial and budget snapshots with the
  [governor's decoder credits by source kind](../apps/desktop/src/main/playback/governor/README.md#decoder-credits).
  For Pixi shared textures read `window.api.previewGpu.budget()`.
  Main's reservation stays authoritative.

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
