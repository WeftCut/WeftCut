// Preview-playback performance matrix. LOCAL-ONLY, beside decode-bench.mjs and
// the memory ratchet, and opt-in for the same reason: it drives the real app for
// minutes per cell and profiles a GPU, so it must never enter the per-PR CI
// matrix.
//
// What it answers, and why decode-bench cannot: decode-bench measures ONE clip
// at the `DecodeSession` seam. This measures the WHOLE preview loop with N
// clips on N tracks — tick → anchor → composite → present — so it can say which
// STAGE is the wall and at what track count the wall is hit. The per-stage
// numbers come from `render/perf/stageTimers.ts`, which brackets the two costs
// `compositeMsLast` structurally cannot see (`setAnchorTime` and the Pixi
// present) plus the per-layer sub-stages inside the composite. The "Frame fate"
// table reports the other half — where each decoded frame WENT — from
// `FrameRing`'s `fate` (see `FrameRingFate`).
//
// Prove Pixi routes from live clips and engine routes from submitted pictures
// and the worker's serving plan. Both use the same frame grid and screen gate.
// The hardware route's read completion is verified too: a clip whose frames
// fell back from the slot fence to the one-pixel proof invalidates the cell.
//
// Each composition matches its source fixture. A per-media override
// pins Original and the engine route checks the submitted picture size.
//
// Run:
//   1. npm run napi:build && npm run napi:build:decode   (close the dev app — it locks the .node)
//   2. npm run build:e2e                                 (the __weftcutTest hook)
//      the engine route also needs the worker: docs/playback-perf.md § Running it
//   3. npm run bench:decode:fixtures                     (from e2e/, generates the fixtures)
//   4. npm run bench:playback                            (from e2e/)
//
// Run on a QUIET machine: the typeperf GPU-engine counters are machine-wide.
//
// Exit codes: 0 at least one cell was measured, 2 none could be (no build, no hook,
// no fixture). Never non-zero because playback was slow — this is an
// instrument, not a gate.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { spawn, execFile, execFileSync, execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { benchFixturePath } from "./gen-decode-bench-fixtures.mjs";
import {
  barrierCosts, capturePreview, cellValidity, checkRoute, cpuPoll, measureScreen, measureVisibleFrames, reportExitCode, routeUnsettled,
  smoothTrackCeiling, pictureTargets, pixiMotifProof, sequenceError, pausedMotifSeeks, seekCosts,
  beforeWindowFailure, collectEngineWindow, engineOpeningError, enginePlan, engineRoute, startVisibleFrameSampler, windowError,
  memoryPinError, memoryTarget, pathTimes, pinViewer, playbackDivisor, settleFailure, threadTargets, workerMetrics, workerReport, workerSample,
} from "./playback-perf-measure.mjs";
import { bakeMotif, motifOptions, motifScreen, motifCell } from "./playback-perf-motif.mjs";
import { electronBinPath } from "../lib/electron-bin.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, "../..");
const MAIN = path.join(DESKTOP, "out", "main", "index.js");
const RESULTS_DIR = path.join(DESKTOP, "e2e", "bench-results");
const ELECTRON_EXE = electronBinPath();

const log = (m) => console.log(`[playback-perf] ${m}`);

/// The run could not measure what it exists to measure (exit 2), as opposed to
/// measuring it and finding slow playback (which is a RESULT, never a failure).
/// Thrown, never `process.exit`ed — exiting inside a try skips the `finally` and
/// leaks the Electron process plus the temp dirs.
class InvalidRun extends Error {}
// Chromium switches for a machine with no GPU, as the E2E driver takes them
// (`GL_SWITCHES` in electron/helpers/driver.ts). Unset on a machine being
// measured: its own GPU stack is what the numbers are about.
const GL_SWITCHES = (process.env.WEFTCUT_E2E_GL ?? "").split(/\s+/).filter(Boolean);

// ── CLI ─────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const CODECS = arg("codec", "h264").split(",");
const RESOLUTIONS = arg("resolution", "1080,2160").split(",");
const ROUTES = arg("route", "hw,sw,webcodecs").split(",");
const LEAD = argv.includes("--lead") ? arg("lead", "") : undefined;
const isEngine = (route) => route === "engine" || route === "engine-copy";
const MAX_TRACKS = Number(arg("max-tracks", "8"));
const EXPLICIT_TRACKS = arg("tracks", "") ? arg("tracks", "").split(",").map(Number) : null;
const WINDOW_S = Number(arg("window-s", "20"));
const WARMUP_S = Number(arg("warmup-s", "5"));
/// The quiet gate's ceiling on the app's summed CPU percent. A machine that
/// renders in software never idles under the default, so a plumbing check
/// there raises it; a cell measured with another value is not a comparison row.
const QUIET_CPU = Number(arg("quiet-cpu", "20"));
// Optional heavy-cell replay: warm the decoder/texture path, seek back to a
// stable early position, re-prove clock progress AND consecutive live ring
// coverage, then reset counters. Off by default, so the ordinary benchmark
// shape is unchanged.
const REPLAY_AFTER_WARMUP = argv.includes("--replay-after-warmup");
const PLAYBACK_RESOLUTION = argv.includes("--playback-resolution") ? arg("playback-resolution", "") : "full";
/// Attribution instruments, both opt-in because both perturb the cell they
/// measure — a traced or probed cell is a DIAGNOSTIC, never a comparison row.
///   --trace       records a Chromium trace (renderer main thread, its IO
///                 thread, the GPU process) for the first `--trace-s` seconds of
///                 the measured window via `contentTracing`, so a main-thread
///                 stall that LoAF/longtask cannot attribute can be read off the
///                 task that spans it. Analyse with `trace-gaps.mjs` beside this
///                 file.
///   --ui-probe    measures what the user actually feels: the round-trip of a
///                 REAL input event (Playwright `mouse.move` → CDP → renderer
///                 input ack) every 100 ms, and the interval between successive
///                 timeline-playhead DOM moves. Both live on the same main thread
///                 as the preview loop, so a blocked thread shows in both.
const TRACE = argv.includes("--trace");
const TRACE_S = Number(arg("trace-s", "8"));
const UI_PROBE = argv.includes("--ui-probe");
/// Consecutive FAIL cells that end a leg's sweep. Two, not one: a single cell
/// can fail on a transient (a background job that outlived the quiet gate), and
/// stopping on it would under-report the ceiling.
const FAIL_STREAK_STOP = 2;
/// Fraction of a comp-frame budget of dropped frames a cell may show and still
/// count as smooth.
const DROP_BUDGET = 0.01;
/// Presented-fps floor as a fraction of the leg's own 1-track baseline.
const PRESENT_FLOOR = 0.9;
let COMP_FPS;

/// Which lane each route must resolve to, and the env that pins it. `sourceKind`
/// is the discriminator `activeClipProbe` and `getPerfSnapshot` share, so the
/// assertion cannot disagree with what the HUD would show.
const ROUTE_SPEC = {
  hw: {
    label: "ffmpeg-hw",
    setting: "ffmpeg",
    sourceKind: "native-gpu",
    keyPrefix: "ffmpeg:original:",
  },
  // Main keeps `software` beside the forced lane, so naming it leaves no
  // hardware candidate: `resolveHwLane` answers before any probe and before
  // any `decode_capability.json` write.
  sw: {
    label: "ffmpeg-sw",
    setting: "ffmpeg",
    env: { WEFTCUT_FORCE_HW_LANE: "software" },
    sourceKind: "sw",
    keyPrefix: "ffmpeg:original:",
  },
  webcodecs: {
    label: "webcodecs",
    setting: "webcodecs",
    env: {},
    sourceKind: "webcodecs",
    keyPrefix: "webcodecs:original:",
  },
};

/// The hardware lane this machine's OS offers. Linux has two; the NVIDIA one
/// is taken when its device node exists.
function hardwareLane() {
  if (process.platform === "win32") return "d3d11va";
  if (process.platform === "darwin") return "videotoolbox";
  return fs.existsSync("/dev/nvidia0") ? "nvdec" : "vaapi";
}

function routeSpec(route) {
  const spec = ROUTE_SPEC[route];
  if (route === "hw") {
    const lane = hardwareLane();
    return { ...spec, env: { WEFTCUT_FORCE_HW_LANE: lane }, hwLane: lane };
  }
  if (isEngine(route)) return engineRoute(route, process.platform, LEAD, process.env.WEFTCUT_FORCE_HW_LANE, overrides);
  return spec;
}

function sourceFrameRate(file) {
  const value = execFileSync(process.env.FFPROBE || "ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate",
    "-of", "default=noprint_wrappers=1:nokey=1", file,
  ], { encoding: "utf8" }).trim();
  const [num, den] = value.split("/").map(Number);
  if (![num, den].every((part) => Number.isSafeInteger(part) && part > 0))
    throw new InvalidRun(`ffprobe reported no usable frame rate for the fixture: ${value}`);
  return { num, den };
}

const RES_DIMS = { 1080: [1920, 1080], 2160: [3840, 2160] };

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const max = (a) => (a.length ? Math.max(...a) : NaN);
const median = (a) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s[(s.length - 1) >> 1];
};

// Re-render the tables from a report already on disk, without re-running
// anything. The JSON is rewritten after every cell, so an interrupted sweep
// still holds every completed cell — this is how you read one back.
const REPORT_ONLY = arg("report", "");
if (REPORT_ONLY) {
  printTables(JSON.parse(fs.readFileSync(REPORT_ONLY, "utf8")));
  process.exit(0);
}

// ── Preconditions ───────────────────────────────────────────────────────────
let memoryMiB, overrides, divisor, motifs;
try {
  motifs = motifOptions(argv, EXPLICIT_TRACKS);
  COMP_FPS = motifs.fps;
  divisor = playbackDivisor(PLAYBACK_RESOLUTION);
  memoryMiB = memoryTarget(argv.includes("--memory-mib") ? arg("memory-mib", "") : undefined);
  const engineOnly = ROUTES.every(isEngine);
  const threads = await threadTargets(argv, engineOnly);
  const pictures = await pictureTargets(argv, engineOnly);
  if (Object.keys(pictures.requested).length && motifs.layers.includes(0))
    throw Error("picture distances require Motif cells");
  overrides = { env: { ...threads.env, ...pictures.env }, requested: { ...threads.requested, ...pictures.requested } };
} catch (error) {
  console.error(`[playback-perf] ${error.message}`);
  process.exit(2);
}
if (LEAD !== undefined && !/^[012]$/.test(LEAD)) {
  console.error("[playback-perf] --lead must be 0, 1 or 2.");
  process.exit(2);
}
if (REPLAY_AFTER_WARMUP && ROUTES.some(isEngine)) {
  console.error("[playback-perf] --replay-after-warmup requires Pixi clip rings and cannot run with the engine route.");
  process.exit(2);
}
if (!fs.existsSync(MAIN)) {
  console.error("[playback-perf] no built app at apps/desktop/out — run `npm run build:e2e` first.");
  process.exit(2);
}

const legs = [];
for (const codec of CODECS) {
  for (const res of RESOLUTIONS) {
    const video = !EXPLICIT_TRACKS || EXPLICIT_TRACKS.some(n => n > 0);
    const fixture = video ? `${codec}-${res}` : `motif-${res}`;
    let file, sourceRate = { num: COMP_FPS, den: 1 };
    if (!RES_DIMS[res]) preflightFailed(Error("unknown resolution " + res));
    if (video) {
      try {
        file = benchFixturePath(fixture);
      } catch {
        console.error(`[playback-perf] unknown fixture ${fixture} — add it to BENCH_MATRIX.`);
        process.exit(2);
      }
      if (!fs.existsSync(file)) {
        console.error(`[playback-perf] missing fixture ${fixture} at ${file} — run \`npm run bench:decode:fixtures\`.`);
        process.exit(2);
      }
      try {
        sourceRate = sourceFrameRate(file);
      } catch (error) {
        console.error(`[playback-perf] ffprobe failed for ${fixture}: ${error.message}`);
        process.exit(2);
      }
    }
    for (const route of ROUTES) {
      if (!isEngine(route) && !ROUTE_SPEC[route]) {
        console.error(`[playback-perf] unknown route ${route} (hw|sw|webcodecs|engine|engine-copy)`);
        process.exit(2);
      }
      for (const count of motifs.layers) legs.push({ codec, res: Number(res), route, fixture, file, sourceRate, count });
    }
  }
}

function preflightFailed(error) {
  console.error(`[playback-perf] cannot start experiment: ${error.message}`);
  process.exit(2);
}

const { _electron: electron } = await import("@playwright/test").catch(preflightFailed);

// ── GPU engine sampler (Windows typeperf; MACHINE-WIDE, not per process) ─────
// Lifted from decode-bench.mjs. `engtype_3D` is where the composite/present and
// every `createImageBitmap` conversion land; `engtype_VideoDecode` is the
// hardware decoder.
function startGpuSampler() {
  if (process.platform !== "win32") return { stop: () => ({ videoDecode: [], gpu3d: [] }) };
  const counters = [
    "\\GPU Engine(*engtype_VideoDecode)\\Utilization Percentage",
    "\\GPU Engine(*engtype_3D)\\Utilization Percentage",
  ];
  const child = spawn("typeperf", [...counters, "-si", "1"], { windowsHide: true });
  child.on("error", () => {});
  let header = null;
  const videoDecode = [];
  const gpu3d = [];
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString();
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('"')) continue;
      const cells = line.split('","').map((c) => c.replaceAll('"', ""));
      if (header === null) { header = cells; continue; }
      let vd = 0, d3 = 0;
      for (let i = 1; i < cells.length; i++) {
        const v = Number(cells[i]);
        if (Number.isNaN(v)) continue;
        if (header[i]?.includes("engtype_VideoDecode")) vd += v;
        else if (header[i]?.includes("engtype_3D")) d3 += v;
      }
      videoDecode.push(Math.min(100, vd));
      gpu3d.push(Math.min(100, d3));
    }
  });
  return { stop: () => { child.kill(); return { videoDecode, gpu3d }; } };
}

// Electron excludes the standalone video host. Pin its PID once before
// warm-up and keep all resource reads out of the app.
async function startWorkerSampler(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const samples = [];
  let child, units, read;
  let pending;
  async function sample() {
    const raw = await read().catch(() => "");
    return workerSample(process.platform, raw, pid, units);
  }
  if (process.platform === "win32") {
    // Starting a new PowerShell on each poll would compete with playback.
    child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference = 'Stop'
      $p = [Diagnostics.Process]::GetProcessById(${pid})
      while ($null -ne [Console]::ReadLine()) {
        $p.Refresh()
        if ($p.HasExited) { break }
        [Console]::WriteLine("$($p.Id) $($p.TotalProcessorTime.Ticks) $($p.WorkingSet64)")
      }`], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    read = async () => {
      child.stdin.write("\n");
      return (await lines.next()).value ?? "";
    };
  } else if (process.platform === "darwin") {
    read = async () => (await promisify(execFile)("/bin/ps", ["-p", String(pid), "-o", "pid=", "-o", "time=", "-o", "rss="],
      { env: { ...process.env, LC_ALL: "C" }, timeout: 1000 })).stdout;
  } else if (process.platform === "linux") {
    const unit = async (key) => Number((await promisify(execFile)("getconf", [key])).stdout);
    try { units = { ticksPerSecond: await unit("CLK_TCK"), pageBytes: await unit("PAGESIZE") }; }
    catch { return null; }
    read = () => fs.promises.readFile(`/proc/${pid}/stat`, "utf8");
  } else return null;
  const close = () => child?.kill();
  return {
    poll() {
      if (pending || samples.length >= 512) return;
      pending = sample().then((row) => {
        samples.push(row && { ...row, atMs: performance.now() });
        pending = null;
      });
    },
    async finish() {
      const timeout = setTimeout(close, 1000);
      try {
        await pending;
        return workerMetrics(samples, await sample());
      } finally {
        clearTimeout(timeout);
        close();
      }
    },
    close,
  };
}

/// Aggregate `app.getAppMetrics()` samples per process type. Attribution is the
/// whole point: native ffmpeg decode lands in `Browser` (the napi addon in
/// main), WebCodecs decode + paint in `Tab`, and GPU-process work in `GPU`.
function aggregateMetrics(samples) {
  const cpu = {};
  const memMb = {};
  for (const procs of samples) {
    const perType = {};
    const memPerType = {};
    for (const p of procs ?? []) {
      const t = p.type ?? "unknown";
      perType[t] = (perType[t] ?? 0) + (p.cpu?.percentCPUUsage ?? 0);
      const bytes = p.memory?.privateBytes ?? p.memory?.workingSetSize ?? 0;
      // Electron reports workingSetSize in KB; privateBytes is null off Windows.
      memPerType[t] = (memPerType[t] ?? 0) + bytes;
    }
    for (const [t, v] of Object.entries(perType)) (cpu[t] ??= []).push(v);
    for (const [t, v] of Object.entries(memPerType)) (memMb[t] ??= []).push(v / 1024);
  }
  const out = { cpu: {}, memMb: {} };
  for (const [t, v] of Object.entries(cpu)) out.cpu[t] = { mean: mean(v), max: max(v) };
  for (const [t, v] of Object.entries(memMb)) out.memMb[t] = { mean: mean(v), max: max(v) };
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/// Per-window deltas of a clip's cumulative `FrameRing` fate counters.
///
/// Deltas, not absolutes: warm-up legitimately churns (the first seek flushes,
/// the decoder walks a GOP prefix to reach the play position), so absolutes
/// would fold cold-start cost into a steady-state measurement. The same reason
/// `stageProfilingReset()` runs after the warm-up sleep.
///
/// `before` missing means the clip was not in the opening snapshot, which for
/// this harness would itself be a finding — the route gate waits for every layer
/// to resolve AND fill a ring before the window opens. Treated as 0 so the row
/// still prints rather than vanishing.
function fateDelta(before, after) {
  if (!after) return null;
  const out = {};
  for (const k of Object.keys(after)) out[k] = after[k] - (before?.[k] ?? 0);
  return out;
}

/// Window delta of one cumulative per-session counter, for the same reason
/// `fateDelta` exists — an absolute bills the measured window for work paid
/// during warm-up. Null when the counter is absent, so a build or a transport
/// that never reports it reads as "not measured" rather than as zero cost.
///
/// Clamped at 0 because a session re-opened mid-window restarts its counter, and
/// a negative term would silently DISCOUNT the cost the counter exists to
/// expose.
function counterDelta(before, after) {
  if (after === undefined || after === null) return null;
  return Math.max(0, after - (before ?? 0));
}

// ── Stall probes ────────────────────────────────────────────────────────────
// Two instruments for a `tickInterval` gap that no stage timer explains, run
// together because the pair is what attributes it.
//
// 1. `long-animation-frame` / `longtask`. Both fire only above 50 ms, and every
//    gap of interest here is 50–170 ms. A long *frame* carries the internal
//    split — `startTime` → `renderStart` (everything before the rendering steps,
//    which is where the rAF callbacks live) → `styleAndLayoutStart` → end — plus
//    per-script attribution for any script over the API's own 5 ms floor. So a
//    stall inside our JS names itself, and a stall with zero scripts and zero
//    long tasks says the time went somewhere that is not script at all.
//
// 2. A plain `setInterval` on the same main thread. This is what separates a
//    BLOCKED thread from one Chromium simply did not give a rendering
//    opportunity to: a timer cannot fire while the thread is blocked, and fires
//    right through a withheld `BeginMainFrame`. The period is coarse enough to
//    see a 50 ms+ stall and the callback is a single timestamp push, so it does
//    not become the thing being measured.
//
// Installed from the harness rather than from `stageTimers.ts` on purpose: a
// PerformanceObserver allocates per entry and a timer is a task, and that module
// is allocation-free while recording and has no business scheduling work.
const TIMER_PROBE_MS = 8;

async function installStallProbes(page, periodMs) {
  return page.evaluate((period) => {
    const w = window;
    const st = { supported: [], frames: [], tasks: [], nFrames: 0, nTasks: 0, error: null };
    w.__pbperfLongFrames = st;
    w.__pbperfObservers = [];
    const tc = { periodMs: period, samples: [], last: 0 };
    w.__pbperfTimer = tc;
    tc.handle = setInterval(() => {
      const now = performance.now();
      if (tc.last !== 0 && tc.samples.length < 20_000) {
        tc.samples.push([now, now - tc.last]);
      }
      tc.last = now;
    }, period);
    st.supported = PerformanceObserver.supportedEntryTypes.filter(
      (t) => t === "long-animation-frame" || t === "longtask",
    );
    const CAP = 400;
    for (const type of st.supported) {
      try {
        const po = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (e.entryType === "long-animation-frame") {
              st.nFrames += 1;
              if (st.frames.length >= CAP) continue;
              st.frames.push({
                startTime: e.startTime,
                duration: e.duration,
                // `renderStart` 0 means the frame never reached rendering.
                renderStart: e.renderStart,
                styleAndLayoutStart: e.styleAndLayoutStart,
                blockingDuration: e.blockingDuration,
                scripts: (e.scripts ?? []).map((s) => ({
                  name: s.name,
                  invoker: s.invoker,
                  invokerType: s.invokerType,
                  sourceURL: s.sourceURL,
                  sourceFunctionName: s.sourceFunctionName,
                  startTime: s.startTime,
                  duration: s.duration,
                  forcedStyleAndLayoutDuration: s.forcedStyleAndLayoutDuration,
                  pauseDuration: s.pauseDuration,
                })),
              });
            } else {
              st.nTasks += 1;
              if (st.tasks.length >= CAP) continue;
              st.tasks.push({
                name: e.name,
                startTime: e.startTime,
                duration: e.duration,
                attribution: (e.attribution ?? []).map((a) => ({
                  containerType: a.containerType,
                  containerName: a.containerName,
                  containerSrc: a.containerSrc,
                })),
              });
            }
          }
        });
        po.observe({ type });
        w.__pbperfObservers.push(po);
      } catch (e) {
        st.error = `${type}: ${String(e)}`;
      }
    }
    return { supported: st.supported, error: st.error, timerPeriodMs: period };
  }, periodMs);
}

async function drainStallProbes(page) {
  return page.evaluate(() => {
    const w = window;
    for (const po of w.__pbperfObservers ?? []) {
      try { po.disconnect(); } catch { /* already gone */ }
    }
    w.__pbperfObservers = [];
    const tc = w.__pbperfTimer ?? null;
    let timer = null;
    if (tc) {
      clearInterval(tc.handle);
      const gaps = tc.samples.map((s) => s[1]).sort((a, b) => a - b);
      const at = (q) =>
        gaps.length === 0
          ? 0
          : gaps[Math.min(gaps.length - 1, Math.max(0, Math.ceil(q * gaps.length) - 1))];
      timer = {
        periodMs: tc.periodMs,
        n: gaps.length,
        p50Ms: at(0.5),
        p95Ms: at(0.95),
        p99Ms: at(0.99),
        maxMs: gaps.length ? gaps[gaps.length - 1] : 0,
        nOver33: gaps.filter((g) => g > 33.3).length,
        nOver50: gaps.filter((g) => g > 50).length,
        // Kept with their timestamps so a timer stall can be lined up against a
        // long animation frame's `startTime`.
        worst: tc.samples
          .slice()
          .sort((a, b) => b[1] - a[1])
          .slice(0, 20)
          .map(([t, g]) => ({ atMs: t, gapMs: g })),
      };
    }
    return { longFrames: w.__pbperfLongFrames ?? null, timer };
  });
}

// ── Attribution instruments (--trace / --ui-probe) ──────────────────────────
/// What the trace records. `toplevel` + `sequence_manager` name every task the
/// renderer main thread runs and its source; `disabled-by-default-toplevel.ipc`
/// adds the mojo interface behind an IPC-dispatched task; `gpu`/`viz`/`cc` cover
/// the GPU process and the compositor so a main-thread wait can be lined up
/// against what the GPU process was doing at that instant; `v8`/`blink` name our
/// own JS and any GC pause. Everything else is excluded to keep 8 s well under
/// the buffer.
const TRACE_CONFIG = {
  recording_mode: "record-until-full",
  trace_buffer_size_in_kb: 1_000_000,
  included_categories: [
    "toplevel", "toplevel.flow", "sequence_manager", "scheduler", "renderer.scheduler",
    "mojom", "ipc", "gpu", "viz", "cc", "media", "blink", "blink.user_timing", "v8", "v8.execute",
    "base", "disabled-by-default-toplevel.ipc", "disabled-by-default-ipc.flow",
    "disabled-by-default-v8.gc",
  ],
  excluded_categories: ["*"],
};

/// In-page half of --ui-probe: one rAF loop that watches the timeline playhead's
/// `style.left` and records every change with its timestamp. The interval
/// between changes is the playhead's visible cadence — 33.3 ms at a 30 fps
/// composition on any display — and its tail is the stutter the user sees.
async function installUiProbes(page) {
  return page.evaluate(() => {
    const w = window;
    const el = document.querySelector('[data-testid="timeline-playhead"]');
    const st = { hasEl: el !== null, rafTs: [], changeTs: [], lastLeft: null, handle: 0 };
    w.__pbperfUi = st;
    const loop = (t) => {
      if (st.rafTs.length < 20_000) st.rafTs.push(t);
      const left = el ? el.style.left : null;
      if (left !== st.lastLeft) {
        st.lastLeft = left;
        if (st.changeTs.length < 20_000) st.changeTs.push(t);
      }
      st.handle = requestAnimationFrame(loop);
    };
    st.handle = requestAnimationFrame(loop);
    return { hasEl: st.hasEl };
  });
}

function percentileSummary(vals) {
  const s = vals.slice().sort((a, b) => a - b);
  const at = (q) => (s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]);
  return { n: s.length, p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), maxMs: s.length ? s[s.length - 1] : 0,
    nOver50: s.filter((g) => g > 50).length, nOver100: s.filter((g) => g > 100).length };
}

async function drainUiProbes(page) {
  const raw = await page.evaluate(() => {
    const st = window.__pbperfUi;
    if (!st) return null;
    cancelAnimationFrame(st.handle);
    return { hasEl: st.hasEl, rafTs: st.rafTs, changeTs: st.changeTs };
  });
  if (!raw) return null;
  const gaps = (ts) => ts.slice(1).map((t, i) => t - ts[i]);
  const rafGaps = gaps(raw.rafTs);
  const moveGaps = gaps(raw.changeTs);
  const spanS = raw.rafTs.length > 1 ? (raw.rafTs[raw.rafTs.length - 1] - raw.rafTs[0]) / 1000 : 0;
  return {
    hasEl: raw.hasEl,
    uiRaf: percentileSummary(rafGaps),
    playheadMove: { ...percentileSummary(moveGaps), movesPerS: spanS > 0 ? raw.changeTs.length / spanS : 0,
      // Kept with timestamps so a stall can be lined up against the trace.
      worst: raw.changeTs.slice(1).map((t, i) => ({ atMs: t, gapMs: t - raw.changeTs[i] }))
        .sort((a, b) => b.gapMs - a.gapMs).slice(0, 20) },
  };
}

/// Harness half of --ui-probe: a real pointer move through CDP every 100 ms,
/// timed from dispatch to the renderer's input ack. The target is the static
/// ruler corner so hovering changes nothing on screen. Idle baseline on this
/// path is a few ms; a blocked main thread shows as the full block length.
function startInputLatencyProbe(page) {
  const samples = [];
  let stop = false;
  const run = async () => {
    const box = await page.locator('[data-testid="timeline-ruler-corner"]').boundingBox().catch(() => null);
    let i = 0;
    while (!stop) {
      const x = (box ? box.x : 2) + 2 + (i % 3);
      const y = (box ? box.y : 2) + 2;
      const t = performance.now();
      try {
        await page.mouse.move(x, y);
        samples.push([t, performance.now() - t]);
      } catch { /* window mid-teardown */ }
      i++;
      await sleep(100);
    }
  };
  const done = run();
  return {
    async stop() {
      stop = true;
      await done;
      return { ...percentileSummary(samples.map((s) => s[1])),
        worst: samples.slice().sort((a, b) => b[1] - a[1]).slice(0, 20).map(([t, g]) => ({ atMs: t, gapMs: g })) };
    },
  };
}

/// Sum every fate counter across a cell's clips. The per-clip spread matters too
/// (see `wastePerClip`), but the cell-level total is what compares two cells.
function fateSum(perClip) {
  const fates = perClip.map((p) => p.ringFate).filter(Boolean);
  if (fates.length === 0) return null;
  const out = {};
  for (const f of fates) for (const [k, v] of Object.entries(f)) out[k] = (out[k] ?? 0) + v;
  return out;
}

/// Frames decoded and then discarded without ever being painted. Three distinct
/// mechanisms, deliberately summed: whichever one dominates, the meaning is the
/// same — decode work paid for and binned. `decodeFps` cannot see any of it.
function wasteOf(f) {
  return f.staleDropped + f.evictedUnserved + f.flushedUnserved;
}

// ── Environment block ───────────────────────────────────────────────────────
async function envBlock() {
  const app = await electron.launch({
    executablePath: fs.existsSync(ELECTRON_EXE) ? ELECTRON_EXE : undefined,
    args: [...GL_SWITCHES, MAIN],
    env: { ...process.env, WEFTCUT_SUPPRESS_ELEVATION_NOTICE: "1" },
  });
  try {
    const w = await app.firstWindow({ timeout: 60_000 });
    await w.waitForLoadState("domcontentloaded").catch(() => {});
    const versions = await app.evaluate(() => process.versions);
    const gpu = await app.evaluate(({ app: a }) => a.getGPUInfo("basic"));
    // Which renderer backend actually served the preview decides how to read the
    // present column — the preview Application asks for WebGPU and falls back.
    const backend = await w
      .evaluate(() => {
        const c = document.querySelector("canvas");
        return c ? (c.getContext("webgpu") ? "webgpu-capable" : "gl") : "no-canvas";
      })
      .catch(() => "unknown");
    let ffmpeg = "unknown";
    try { ffmpeg = execSync("ffmpeg -version", { encoding: "utf8" }).split("\n")[0]; } catch {}
    let sha = "unknown";
    try { sha = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim(); } catch {}
    return {
      electron: versions.electron,
      chrome: versions.chrome,
      gpu: gpu?.gpuDevice?.map((d) => `${d.vendorId?.toString(16)}:${d.deviceId?.toString(16)}`) ?? [],
      gpuNames: gpu?.auxAttributes?.glRenderer ?? null,
      canvasBackendProbe: backend,
      ffmpeg,
      gitSha: sha,
      cpus: `${os.cpus()[0]?.model ?? "?"} ×${os.cpus().length}`,
      totalMemGb: Math.round(os.totalmem() / 2 ** 30),
      platform: `${process.platform} ${process.arch}`,
      date: new Date().toISOString(),
    };
  } finally {
    await app.close().catch(() => {});
  }
}

// ── One cell ────────────────────────────────────────────────────────────────
/// Launch, build an N-track project on one shared media, pin the route, wait for
/// the machine to go quiet, play for the measured window, and return everything
/// sampled. One launch per cell: a HW failure or a total-ffmpeg failure marks a
/// source software-only / webcodecs-only for the REST OF THE SESSION and never
/// re-promotes, so a reused app would let one bad cell poison every later one.
async function runCell(leg, tracks, memory, motif) {
  const spec = routeSpec(leg.route);
  const nativeOnly = isEngine(leg.route);
  const [width, height] = RES_DIMS[leg.res];
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "weftcut-pbperf-"));
  const projectParent = fs.mkdtempSync(path.join(os.tmpdir(), "weftcut-pbperf-proj-"));
  const app = await electron.launch({
    executablePath: fs.existsSync(ELECTRON_EXE) ? ELECTRON_EXE : undefined,
    args: [...GL_SWITCHES, `--user-data-dir=${userData}`, MAIN],
    env: {
      ...process.env, WEFTCUT_SUPPRESS_ELEVATION_NOTICE: "1", ...spec.env,
    },
  });
  const consoleErrors = [];
  let gpuSampler = null;
  let metricsTimer = null;
  let workerSampler;
  let replayGate = { used: false };
  try {
    const page = await app.firstWindow({ timeout: 60_000 });
    await page.waitForLoadState("domcontentloaded");
    // The WebCodecs lane can downgrade prefer-hardware → prefer-software
    // internally with no observable state change; its only trace is this line.
    // `decode lane:` is the Standard engine's transition row (ffmpegLaneTrail)
    // and carries the DOWNGRADE REASON — without it a DRIFT cell names the
    // fact but not the cause, which is the difference between "the lane fell"
    // and "AcquireSync timed out under 3×4K".
    page.on("console", (m) => {
      const t = m.text();
      if (/decoder .* error:/i.test(t) || /hw-budget-exceeded/i.test(t) || /decode lane:/i.test(t)) consoleErrors.push(t);
    });

    try {
      await page.waitForFunction(
        () =>
          typeof window.__weftcutTest?.newProjectAndEnter === "function" &&
          typeof window.__weftcutTest?.transportPlay === "function" &&
          typeof window.__weftcutTest?.stageProfilingSnapshot === "function",
        undefined,
        { timeout: 30_000 },
      );
    } catch {
      throw new InvalidRun("__weftcutTest playback-bench hooks absent — rebuild with `npm run build:e2e`.");
    }

    // Settings BEFORE any layer exists: `ensureClip` reads `decode_engine` live,
    // so a late flip would resolve the first clip on the wrong engine.
    const settings = await page.evaluate(
      (patch) => window.api.backend.invoke("app_settings_set", { patch }),
      { ...(motif && { prebake_motifs: false }), decode_engine: spec.setting, playback_resolution: PLAYBACK_RESOLUTION, preview_effects_enabled: true,
        resource_policy: { memory_mib: memory.requestedMiB } },
    );
    memory.effective = settings.resource_allocation ?? null;
    const pinError = memoryPinError(memory);
    if (pinError) throw new InvalidRun(pinError);

    await page.evaluate(
      (o) => window.__weftcutTest.newProjectAndEnter(o),
      { parentFolder: projectParent, name: `pbperf-${leg.fixture}-${leg.route}-${tracks}t`,
        canvas: { width, height, fpsNum: COMP_FPS, fpsDen: 1 } },
    );
    await page.waitForSelector('[data-testid="timeline-ruler"]', { timeout: 60_000 });
    // The editor mounts BEHIND the splash; nothing coordinate-addressed works
    // until it detaches (~2.5 s).
    await page.waitForSelector(".splash-screen", { state: "detached", timeout: 60_000 });

    // Proxies off BEFORE the first clip resolves. The raw
    // `update_project_settings` command does not reach the renderer store the
    // decode resolver reads — the hook does both halves.
    await page.evaluate(() => window.__weftcutTest.setPreferProxies(false));

    // Every clip starts at source zero and plays at 1×: `measureVisibleFrames`
    // maps a composition frame to a source frame on that assumption.
    // Admission can fail while the import and layer edits are still in flight.
    const settleStart = performance.timeOrigin + performance.now();
    const placed = await page.evaluate(
      async ({ file, n }) => {
        try {
          if (!n) return { ok: true, layerIds: [] };
          const first = await window.__weftcutTest.importAndPlaceMedia({ mediaAbsPath: file, tStartUs: 0 });
          await window.__weftcutTest.setProxyOverride(first.mediaId, false);
          const layerIds = [first.layerId];
          for (let i = 1; i < n; i++) {
            const r = await window.__weftcutTest.placeMediaLayer({ mediaId: first.mediaId, tStartUs: 0 });
            layerIds.push(r.layerId);
          }
          return { ok: true, mediaId: first.mediaId, layerIds };
        } catch (e) {
          return { ok: false, error: String(e) };
        }
      },
      { file: leg.file, n: tracks },
    );
    if (!placed.ok) throw new InvalidRun(`timeline build failed: ${placed.error}`);
    if (placed.layerIds.length !== tracks)
      throw new InvalidRun(`asked ${tracks} tracks, placed ${placed.layerIds.length}`);

    const playUs = motif ? 2_000_000 + Math.round(motif.start * 1e6 / motif.fps) : 2_000_000;
    let readerBaseline;
    if (motif) {
      try { await bakeMotif(page, projectParent, motif); }
      catch (error) { throw new InvalidRun(error.message); }
      if (!nativeOnly) readerBaseline = await page.evaluate(() => {
        window.__weftcutMotifPerf = { renders: 0 };
        return window.__weftcutTest.motifReaderStats();
      });
      await page.evaluate(at => window.__weftcutTest.transportSeekUs(at), playUs);
    }

    // Confirm the two proxy switches really read false, rather than trusting the
    // default. This is the experiment's "proxies explicitly off" requirement.
    const proxyState = await page.evaluate(
      () => window.api.backend.invoke("project_summary", {}).then((s) => ({
        preferProxies: s?.settings?.prefer_proxies ?? null,
        overrides: s?.settings?.proxy_overrides ?? null,
      })),
    ).catch(() => null);

    const probeAll = () =>
      page.evaluate(
        (ids) => ids.map((id) => {
          try { return window.__weftcutTest.activeClipProbe(id); } catch { return null; }
        }),
        placed.layerIds,
      );

    // ── Route verification (pre) ───────────────────────────────────────────
    // Poll until every layer has resolved AND filled a ring: resolution is
    // async (the WebCodecs-original probe, the HW capability probe) and an
    // unresolved clip reads as `null`, not as the wrong lane.
    const deadline = Date.now() + 120_000;
    let pre = null;
    const inspect = async () => JSON.parse(await app.evaluate(({ app }) => app.nativeVideoInspection("playback")));
    let settled;
    if (nativeOnly) {
      for (;;) {
        const screen = await page.evaluate(() => window.__weftcutTest.nativeVideoScreen?.());
        const expired = Date.now() >= deadline;
        const current = !engineOpeningError(screen);
        if (expired || current) {
          const journal = await inspect();
          const plan = current && enginePlan(journal.events, screen.submitted, placed.layerIds);
          if (plan && (!motif || !sequenceError(plan, motif, {}))) {
            const pin = pinViewer(journal, plan, overrides.requested, spec, screen.submitted, width, height, divisor);
            if (pin.kind !== "ok") return { ...pin, tracks, routePure: false };
            if (motif) {
              const error = sequenceError(plan, motif, overrides.requested);
              if (error) return { ...cellValidity([error]), tracks, routeProof: pin.routeProof };
            }
            settled = pin.routeProof;
            break;
          }
          if (expired) {
            const inspection = JSON.parse(await app.evaluate(({ app }) => app.nativeVideoInspection()));
            return { tracks, routeProof: { leadFrames: journal.leadFrames }, ...settleFailure(journal, inspection, screen, settleStart),
              ...(motif && { kind: "invalid" }) };
          }
        }
        await sleep(250);
      }
      pre = settled.clips;
    } else {
      for (let unsettled = null; ;) {
        pre = await probeAll();
        const ready = pre.every((p) => p && p.builtFromKey && p.ringSize > 0);
        if (ready) {
          const held = spec.sourceKind === "native-gpu"
            ? (await page.evaluate(() => window.api.previewGpu.budget()).catch(() => null))?.sessions?.used ?? null
            : null;
          unsettled = routeUnsettled(pre, held, spec);
          if (!unsettled) break;
        }
        if (Date.now() > deadline) {
          throw new InvalidRun(unsettled
            ? `route never settled within 120 s: ${unsettled}`
            : `clips never resolved+filled within 120 s: ${JSON.stringify(pre.map((p) => p && { k: p.builtFromKey, r: p.ringSize }))}`);
        }
        await sleep(250);
      }
      for (const p of pre) {
        if (!p.builtFromKey.startsWith(spec.keyPrefix))
          throw new InvalidRun(`layer ${p.layerId} built from ${p.builtFromKey}, expected ${spec.keyPrefix}*`);
        if (p.builtFromKey.includes(":proxy:"))
          throw new InvalidRun(`layer ${p.layerId} is decoding a PROXY (${p.builtFromKey}) — proxies were meant to be off`);
      }
    }
    const laneMixPre = {};
    for (const p of pre) {
      const lane = nativeOnly ? p.lane : p.sourceKind;
      laneMixPre[lane] = (laneMixPre[lane] ?? 0) + 1;
    }
    const { routeDrift, admissionSpills, unavailable } = nativeOnly
      ? { routeDrift: [], admissionSpills: [], unavailable: false } : checkRoute(pre, spec);
    const routePure = nativeOnly ? Object.keys(laneMixPre).length <= 1 : pre.every((p) => p.sourceKind === spec.sourceKind);
    // A refused cell keeps what refused it: the probe rows and the lane's console lines.
    let routeProof = nativeOnly ? settled
      : pre.map((p) => ({ layerId: p.layerId, sourceKind: p.sourceKind, hwLane: p.hwLane ?? null,
        builtFromKey: p.builtFromKey, hwDiagnostic: p.hwDiagnostic, hwFallbackCount: p.hwFallbackCount }));
    if (routeDrift.length || unavailable) {
      const hwBudget = await page.evaluate(async () => ({
        sessions: await window.api.previewGpu.budget(),
        buffers: (await window.api.performanceResources.info()).gpu_buffers,
      })).catch(() => null);
      const refused = { tracks, laneMix: laneMixPre, admissionSpills, routeProof, consoleErrors, hwBudget };
      if (routeDrift.length) return { ...cellValidity(routeDrift), ...refused, routePure: false };
      return { kind: "unavailable", ...refused,
        error: `${spec.hwLane} unavailable for this fixture (resolved ${pre.map((p) => p.sourceKind).join(", ")})` };
    }

    const beforeWindow = async error => settled
      ? beforeWindowFailure(error, (await inspect()).events, settled)
      : error;
    if (motif) log(`  ${motifLine(motif, settled)}`);
    if (nativeOnly) workerSampler = await startWorkerSampler(settled.pid);

    // ── Quiet gate ─────────────────────────────────────────────────────────
    // Import kicks background work that would otherwise land inside the
    // measured window: the quick-proxy encode (every fixture here is long-GOP
    // or >1080p, so none is `Bypass`), the decodability sweep, and the
    // timeline's filmstrip/waveform tiles. Wait for the whole app to go quiet
    // rather than for any one job, so decorations are covered too.
    const readMetrics = () => app.evaluate(({ app: a }) => a.getAppMetrics());
    const quietStart = Date.now();
    let quietRuns = 0;
    let quietReached = false;
    let quietPolls = 0;
    let quietCpuBusyPolls = 0;
    let quietCpuFailedPolls = 0;
    let quietDerivativeBusyPolls = 0;
    while (Date.now() - quietStart < 300_000) {
      const [m, derivativeJobsPending] = await Promise.all([
        readMetrics().catch(() => null),
        page.evaluate(() => window.__weftcutTest.derivativeJobCount() > 0),
      ]);
      const cpu = cpuPoll(m, QUIET_CPU);
      quietPolls++;
      if (cpu === "failed") quietCpuFailedPolls++;
      else if (cpu === "busy") quietCpuBusyPolls++;
      if (derivativeJobsPending) quietDerivativeBusyPolls++;
      // CPU can dip between ffmpeg jobs while the derivative queue is still
      // active. The bar's derivative count is driven directly by job
      // started/complete/error events, so both signals must stay quiet for the
      // full consecutive window.
      quietRuns = cpu === "quiet" && !derivativeJobsPending ? quietRuns + 1 : 0;
      if (quietRuns >= 4) { quietReached = true; break; }
      await sleep(500);
    }
    const quietWaitS = (Date.now() - quietStart) / 1000;
    if (!quietReached) {
      throw new InvalidRun(await beforeWindow(
        `quiet gate never reached within 300s (polls=${quietPolls}, cpuBusy=${quietCpuBusyPolls}, cpuFailed=${quietCpuFailedPolls}, derivativeBusy=${quietDerivativeBusyPolls})`,
      ));
    }

    // ── Play ───────────────────────────────────────────────────────────────
    // Start 2 s in so the window never straddles the clip head, and end well
    // inside the 60 s fixture so the auto-pause at end-of-material can't stop
    // the clock mid-measurement.
    await page.evaluate(at => window.__weftcutTest.transportSeekUs(at), playUs);
    await page.evaluate(() => window.__weftcutTest.stageProfilingSet(true));
    await page.evaluate(() => window.__weftcutTest.transportPlay());

    // `playing` is INTENT — it flips before the warm-up gate releases the clock.
    // An advancing `positionUs` is the only proof playback actually started.
    const probeRes = () => page.evaluate(() => window.__weftcutTest.previewResourceProbe());
    let last = (await probeRes())?.positionUs ?? 0;
    const playDeadline = Date.now() + 30_000;
    for (;;) {
      await sleep(200);
      const p = await probeRes();
      if (p && p.positionUs > last) break;
      last = p?.positionUs ?? last;
      if (Date.now() > playDeadline) throw new InvalidRun(await beforeWindow("clock never advanced after transportPlay"));
    }

    await sleep(WARMUP_S * 1000);

    if (REPLAY_AFTER_WARMUP) {
      await page.evaluate(() => window.__weftcutTest.transportPause());
      await page.evaluate(at => window.__weftcutTest.transportSeekUs(at), playUs);
      await page.evaluate(() => window.__weftcutTest.transportPlay());

      let replayLast = (await probeRes())?.positionUs ?? 0;
      const replayDeadline = Date.now() + 30_000;
      for (;;) {
        await sleep(200);
        const p = await probeRes();
        if (p && p.positionUs > replayLast) break;
        replayLast = p?.positionUs ?? replayLast;
        if (Date.now() > replayDeadline)
          throw new InvalidRun("clock never advanced after replay-after-warmup");
      }

      // A single advancing clock sample proves transport intent, not decoder
      // recovery. A backward replay flushes rings and re-seeks every source; if
      // the measurement opens immediately, that bounded first-frame refill can
      // be mislabeled as steady-state load. Require every ring to bracket the
      // LIVE play position for four consecutive polls. This is state-based (and
      // reported), not a fixed sleep that could hide a decoder which never
      // catches up.
      const gateStart = Date.now();
      const stablePollsRequired = 4;
      let stablePolls = 0;
      let polls = 0;
      let lastCoverage = null;
      while (Date.now() - gateStart < 30_000) {
        const [resource, clips] = await Promise.all([probeRes(), probeAll()]);
        const positionUs = resource?.positionUs ?? null;
        lastCoverage = clips.map((p) => ({
          layerId: p?.layerId ?? null,
          ringSize: p?.ringSize ?? 0,
          ringFirstPtsUs: p?.ringFirstPtsUs ?? null,
          ringLastPtsUs: p?.ringLastPtsUs ?? null,
          boundFramePtsUs: p?.boundFramePtsUs ?? null,
        }));
        const covered = positionUs !== null && clips.every(
          (p) =>
            p &&
            p.ringSize > 0 &&
            p.ringFirstPtsUs !== null &&
            p.ringLastPtsUs !== null &&
            p.ringFirstPtsUs <= positionUs &&
            p.ringLastPtsUs >= positionUs,
        );
        polls++;
        stablePolls = covered ? stablePolls + 1 : 0;
        if (stablePolls >= stablePollsRequired) {
          replayGate = {
            used: true,
            waitS: (Date.now() - gateStart) / 1000,
            polls,
            stablePollsRequired,
            positionUs,
            coverage: lastCoverage,
          };
          break;
        }
        await sleep(250);
      }
      if (!replayGate.used) {
        throw new InvalidRun(
          `replay rings never covered the live position for ${stablePollsRequired} consecutive polls: ${JSON.stringify(lastCoverage)}`,
        );
      }
    }

    const screenBefore = await capturePreview(page);
    // Reset AFTER the warm-up so cold-start decoder init and the first-frame
    // texture allocations stay out of the distribution.
    await page.evaluate(() => window.__weftcutTest.stageProfilingReset());
    const stallProbeSupport = await installStallProbes(page, TIMER_PROBE_MS);
    const { startRes, startPerf, startScreen } = await page.evaluate(startVisibleFrameSampler, {
      pre, fps: COMP_FPS, nativeOnly, motifDivisor: motif && !nativeOnly ? divisor : null,
    });
    if (nativeOnly) {
      const error = engineOpeningError(startScreen);
      if (error) return { ...cellValidity([await beforeWindow(`engine at window open: ${error}`)]), tracks, routeProof, routePure: false };
    }

    gpuSampler = startGpuSampler();
    const metricSamples = [];
    workerSampler?.poll();
    metricsTimer = setInterval(() => {
      workerSampler?.poll();
      void readMetrics().then((m) => metricSamples.push(m)).catch(() => {});
    }, 500);

    // ── Attribution instruments (opt-in) ──────────────────────────────────
    // The trace covers the FIRST `TRACE_S` seconds of the window and stops while
    // playback still runs, so the stop's cross-process flush never lands in a
    // teardown. The UI probes span the whole window.
    let tracePath = null;
    let uiProbe = null;
    const uiProbeInstall = UI_PROBE ? await installUiProbes(page) : null;
    const inputProbe = UI_PROBE ? startInputLatencyProbe(page) : null;
    if (TRACE) {
      const tag = arg("tag", "") ? `-${arg("tag", "")}` : "";
      tracePath = path.join(
        RESULTS_DIR,
        `trace-${leg.fixture}-${leg.route}-${tracks}t${tag}-${Date.now()}.json`,
      );
      await app.evaluate(({ contentTracing }, cfg) => contentTracing.startRecording(cfg), TRACE_CONFIG);
      const traceMs = Math.min(TRACE_S, WINDOW_S) * 1000;
      await sleep(traceMs);
      const tStop = Date.now();
      await app.evaluate(({ contentTracing }, p) => contentTracing.stopRecording(p), tracePath);
      log(`  trace → ${path.basename(tracePath)} (${((Date.now() - tStop) / 1000).toFixed(1)} s to flush)`);
      await sleep(Math.max(0, WINDOW_S * 1000 - traceMs));
    } else {
      await sleep(WINDOW_S * 1000);
    }
    const visibleCapture = await page.evaluate(() => {
      const capture = window.__pbperfVisibleFrames?.();
      delete window.__pbperfVisibleFrames;
      return capture;
    });
    const sampler = workerSampler;
    workerSampler = null;
    const workerDone = sampler?.finish();
    if (!visibleCapture) throw new InvalidRun("frame sampler missing at window close");
    const { endRes, endPerf, post, routeDrift: drift } = visibleCapture;
    const wallS = (visibleCapture.endMs - visibleCapture.startMs) / 1000;
    const measure = () => measureVisibleFrames(visibleCapture.samples, {
      compositionRate: { num: COMP_FPS, den: 1 },
      sourceRate: leg.sourceRate,
    });
    if (motif && !nativeOnly) routeProof = { clips: routeProof,
      ...pixiMotifProof(visibleCapture, motif, readerBaseline, divisor) };
    let visibleMeasure = nativeOnly ? null : measure();
    if (UI_PROBE) {
      const input = await inputProbe.stop();
      const playhead = await drainUiProbes(page);
      uiProbe = { install: uiProbeInstall, input, ...playhead };
    }

    clearInterval(metricsTimer);
    metricsTimer = null;
    const gpu = gpuSampler.stop();
    gpuSampler = null;
    // Pool-VRAM sample (the A′ instrument): live Σ w×h×4×slots across the OPEN
    // hardware sessions, from main's admission surface. Must be taken here —
    // while the sessions still exist — not after pause/teardown below.
    const hwBudgetAtEnd = await page
      .evaluate(() => window.api.previewGpu.budget())
      .catch(() => null);
    const stages = await page.evaluate(() => window.__weftcutTest.stageProfilingSnapshot());
    const { longFrames, timer: timerCadence } = await drainStallProbes(page);
    const screenAfter = await capturePreview(page);
    const marker = motif && await motifScreen(screenBefore, screenAfter, async () => {
      await sleep(2000 / COMP_FPS);
      return capturePreview(page);
    });
    await page.evaluate(() => window.__weftcutTest.transportPause());
    await page.evaluate(() => window.__weftcutTest.stageProfilingSet(false));

    // ── Derived ────────────────────────────────────────────────────────────
    const screen = marker ?? measureScreen(screenBefore, screenAfter, width, height);
    if (motif?.content === "sparse" && tracks) {
      screen.video = measureScreen(screenBefore, screenAfter, width, height);
      screen.error ??= screen.video.error;
    }
    let engineStats = null;
    if (nativeOnly) {
      const result = await collectEngineWindow(page, inspect, visibleCapture, placed.layerIds, settled, motif);
      Object.assign(routeProof, { startScreen, endScreen: visibleCapture.endScreen });
      if (result.error) drift.push(result.error);
      if (drift.length) return { ...cellValidity(drift, null, screen), tracks, screen, routeProof, routePure: false };
      engineStats = result.stats;
      if (motif) {
        try {
          const seeks = await page.evaluate(pausedMotifSeeks, motif);
          const costs = seekCosts(seeks, (await inspect()).pictures, settled);
          if (costs.error) drift.push(costs.error);
          engineStats.motif.seekMs = costs;
        } catch (error) { drift.push(error.message); }
      }
      visibleCapture.samples = result.samples;
      visibleMeasure = measure();
    }
    const contentS = ((endRes?.positionUs ?? 0) - (startRes?.positionUs ?? 0)) / 1e6;
    const presented = (endRes?.presentedCompositeCount ?? 0) - (startRes?.presentedCompositeCount ?? 0);
    const compFrames = Math.max(1, contentS * COMP_FPS);
    const dropped = (endPerf?.underrun?.droppedFrames ?? 0) - (startPerf?.underrun?.droppedFrames ?? 0);
    const startByLayer = new Map((startPerf?.clips ?? []).map((c) => [c.layerId, c]));
    const perClip = nativeOnly ? [] : (endPerf?.clips ?? []).map((c) => {
      const s = startByLayer.get(c.layerId);
      return {
        layerId: c.layerId,
        sourceKind: c.sourceKind,
        downgraded: c.downgraded,
        decodeFps: ((c.decodedFrameCount ?? 0) - (s?.decodedFrameCount ?? 0)) / wallS,
        ringSize: c.ringSize,
        lookaheadFull: c.lookaheadFull,
        decodeQueueSize: c.decodeQueueSize,
        // Frames whose read completion fell back from the slot fence to the
        // one-pixel proof. Null until a slot is read, and on every transport
        // that reads no slot. Checked below.
        proofFallbacks: c.handoff?.proofFallbacks ?? null,
        barrierN: c.handoff?.n ?? null,
        barrierP50: c.handoff?.barrierP50 ?? null,
        barrierP95: c.handoff?.barrierP95 ?? null,
        barrierMax: c.handoff?.barrierMax ?? null,
        // The barrier split into the work it forces and the wait it imposes.
        // Null on any route or build that does not instrument it — the same
        // absent-means-no-column treatment the fields above get.
        barrierDrawP50: c.handoff?.barrierDrawP50 ?? null,
        barrierReadP50: c.handoff?.barrierReadP50 ?? null,
        // The fence's wait, deferred rather than removed. `fenceWaitP50`
        // rides its own sample ring — only some frames carry a wait — so it is
        // NOT aligned with the frame window the percentiles above cover and the
        // two cannot be added. `fencePendingQueuePeak` nearing the pool size
        // means the deferral has starved the producer of slots; it is a
        // high-water mark over the session, so it is read absolute like
        // `conversionPeak` below and never diffed.
        fenceWaitP50: c.handoff?.fenceWaitP50 ?? null,
        slotTurnover: c.handoff?.slotTurnover ?? null,
        fencePendingQueuePeak: c.handoff?.fencePendingQueuePeak ?? null,
        // Both forced-spin counters are CUMULATIVE over the session —
        // `HandoffTimings` keeps them as maxima so they survive ring eviction —
        // so both are diffed against the window open, like `decodeFps` and
        // `ringFate`. Read absolute they would bill this window for spins paid
        // while the first frames primed the ring, before the window existed.
        fenceForcedWaits: counterDelta(s?.handoff?.fenceForcedWaits, c.handoff?.fenceForcedWaits),
        fenceForcedWaitMs: counterDelta(s?.handoff?.fenceForcedWaitMsTotal, c.handoff?.fenceForcedWaitMsTotal),
        cibP50: c.handoff?.cibP50 ?? null,
        residentP50: c.handoff?.residentP50 ?? null,
        // Where this clip's frames went during the window. `decodeFps` above is
        // a `decodedFrameCount` diff, and BOTH engines bump that counter before
        // calling `ring.push` — so a clip whose frames all arrive too late to
        // keep reports full-rate delivery with an empty ring. These counters are
        // what tell the two apart.
        ringFate: fateDelta(s?.ringFate, c.ringFate),
        // WebCodecs only: outputs waiting on `createImageBitmap`, each holding
        // an open VideoFrame and therefore a hardware decode-pool slot (ADR
        // 0004). The peak is a lifetime max, so it is read absolute, not diffed.
        conversionInFlight: c.conversionBacklog?.inFlight ?? null,
        conversionPeak: c.conversionBacklog?.peak ?? null,
      };
    });
    const visibleFrameCount = visibleMeasure.totalFrames;
    const visibleStaleFrames = visibleMeasure.staleFrames;
    // ── Read-completion verification ───────────────────────────────────────
    // Held to the same standard as the route pin, and invalid on the same
    // terms: with no device to take a fence on, the slot fence degrades to the
    // one-pixel proof — deliberately, correctly, and silently — so a hardware
    // cell can measure a read completion the product does not ship.
    const proofDrift = perClip
      .filter((p) => p.proofFallbacks)
      .map((p) => `${p.layerId}: ${p.proofFallbacks} frame(s)`);
    const error = proofDrift.length > 0
      ? `read completion fell back to the one-pixel proof — ${proofDrift.join("; ")}`
      : windowError(visibleCapture, visibleMeasure, COMP_FPS);
    const metrics = aggregateMetrics(metricSamples);
    if (nativeOnly) Object.assign(metrics, workerReport(routeProof, await workerDone));

    return {
      ...cellValidity(drift, error, screen),
      screen,
      tracks,
      wallS,
      contentS,
      realtimeRatio: contentS / wallS,
      nativeMode: spec.nativeMode ?? null,
      hardwareLane: spec.hwLane ?? null,
      routeProof,
      // Pixi's counters: it does not composite while the Viewer holds the picture.
      presentedFps: nativeOnly ? null : presented / wallS,
      dropped: nativeOnly ? null : dropped,
      compFrames,
      dropRatio: nativeOnly ? null : dropped / compFrames,
      routePure: routePure && drift.length === 0,
      laneMix: laneMixPre,
      admissionSpills,
      // Ring bounds against the playhead at window close. A clip whose decoder
      // reports full-rate delivery while its ring reads empty has produced
      // frames and LOST them — these PTS bounds are what separates "never
      // decoded" from "decoded and evicted".
      ringAtEnd: post.map((p) => p && ({
        layerId: p.layerId,
        ringSize: p.ringSize,
        ringFirstPtsUs: p.ringFirstPtsUs,
        ringLastPtsUs: p.ringLastPtsUs,
        boundFramePtsUs: p.boundFramePtsUs,
        sourceDisposed: p.sourceDisposed,
        spriteBound: p.spriteBound,
      })),
      positionUsAtEnd: endRes?.positionUs ?? null,
      consoleErrors,
      quietReached,
      quietWaitS,
      quietGate: {
        polls: quietPolls,
        cpuBusyPolls: quietCpuBusyPolls,
        cpuFailedPolls: quietCpuFailedPolls,
        derivativeBusyPolls: quietDerivativeBusyPolls,
      },
      replayGate,
      proxyState,
      compositeMsLast: endPerf?.compositeMsLast ?? null,
      sync: endPerf?.sync ?? null,
      motifs: endPerf?.motifs ?? [],
      motifReader: endPerf?.motifReader ?? null,
      compositeMsMax: endPerf?.compositeMsMax ?? null,
      swapsInFlight: endPerf?.swapsInFlight ?? null,
      stages: nativeOnly ? null : stages,
      visibleSamples: visibleCapture.samples,
      visiblePerClip: visibleMeasure.perClip,
      visibleCompositionFrames: visibleFrameCount,
      visibleStaleFrames,
      staleShare: visibleFrameCount ? visibleStaleFrames / visibleFrameCount : null,
      distinctPicturesPerSecond: visibleMeasure.distinctPicturesPerSecond,
      skippedShare: visibleMeasure.skippedShare,
      missedShare: visibleMeasure.missedShare,
      shownFrames: visibleMeasure.shownFrames,
      engineStats,
      skippedFrames: visibleMeasure.skippedFrames,
      pendingFrames: visibleMeasure.pendingFrames,
      latenessP50Ms: visibleMeasure.latenessP50Ms,
      latenessP95Ms: visibleMeasure.latenessP95Ms,
      latenessMaxMs: visibleMeasure.latenessMaxMs,
      stallProbeSupport,
      longFrames,
      timerCadence,
      // Diagnostic-only fields; null unless --trace / --ui-probe were passed.
      trace: tracePath,
      uiProbe,
      perClip,
      ...barrierCosts(perClip, wallS),
      ...(nativeOnly && { fenceSpinShare: null }),
      hwBudgetAtEnd,
      metrics,
      gpu: {
        videoDecodeMean: mean(gpu.videoDecode),
        videoDecodeMax: max(gpu.videoDecode),
        gpu3dMean: mean(gpu.gpu3d),
        gpu3dMax: max(gpu.gpu3d),
        samples: gpu.videoDecode.length,
      },
    };
  } finally {
    if (metricsTimer) clearInterval(metricsTimer);
    workerSampler?.close();
    if (gpuSampler) gpuSampler.stop();
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(projectParent, { recursive: true, force: true });
  }
}

// ── Verdict ─────────────────────────────────────────────────────────────────
/// Four independent failure modes, one criterion each:
///   picture not shown → frames the playhead named and the screen never held
///                       (`measureVisibleFrames`); the only one read the same
///                       way from Pixi and from the engine
///   decode starvation → the product's own dropped-frame counter
///   paint collapse    → presented frames per wall-second falling against this
///                       leg's own 1-track baseline
///   judder            → the tick-interval tail crossing a whole comp-frame
///                       budget, i.e. a tick arriving so late that a
///                       composition frame boundary went unserved
///
/// The judder criterion is NOT redundant with the dropped-frame counter. The
/// product's dropped-frame counter judges whether the ring HAD a fresh frame to
/// select, so a loop that is stalled by a synchronous GPU drain — presenting
/// late but never selecting a stale frame — reads as zero drops while looking
/// visibly jerky. On this codebase that is the documented blind spot of the
/// `lag`/dropped-frame indicator, so the sweep would over-report the ceiling
/// without it. Judged absolutely against the comp-frame budget rather than
/// against a baseline: "a tick was later than one whole frame" is machine- and
/// resolution-independent.
function verdict(cell, baseline) {
  if (cell.kind !== "ok") return { pass: false, reasons: [cell.error] };
  const budgetMs = 1000 / COMP_FPS;
  const reasons = [];
  if (cell.dropRatio !== null && cell.dropRatio > DROP_BUDGET)
    reasons.push(`drops ${(cell.dropRatio * 100).toFixed(2)}% > ${(DROP_BUDGET * 100).toFixed(0)}%`);
  if (baseline && cell.presentedFps !== null && cell.presentedFps < PRESENT_FLOOR * baseline.presentedFps)
    reasons.push(`presented ${cell.presentedFps.toFixed(1)}fps < ${(PRESENT_FLOOR * 100).toFixed(0)}% of baseline ${baseline.presentedFps.toFixed(1)}fps`);
  const tickP99 = cell.stages?.byStage?.tickInterval?.p99Ms ?? 0;
  if (tickP99 > budgetMs)
    reasons.push(`tick p99 ${tickP99.toFixed(1)}ms > ${budgetMs.toFixed(1)}ms comp-frame budget`);
  if (cell.missedShare === null || cell.missedShare > DROP_BUDGET)
    reasons.push(`missed ${(cell.missedShare === null ? "n/a" : `${(cell.missedShare * 100).toFixed(2)}%`)} > ${(DROP_BUDGET * 100).toFixed(0)}%`);
  return { pass: reasons.length === 0, reasons };
}

// ── Main ────────────────────────────────────────────────────────────────────
const env = await envBlock().catch(preflightFailed);
log(`env: Electron ${env.electron} / Chromium ${env.chrome} · ${env.gpuNames ?? env.gpu.join(",")} · ${env.cpus}`);
log(`legs: ${legs.map((l) => `${l.fixture}/${l.route}`).join(", ")} · window ${WINDOW_S}s warmup ${WARMUP_S}s`);
if (REPLAY_AFTER_WARMUP)
  log("replay-after-warmup: enabled (seek 2s, re-prove clock + four consecutive ring-coverage polls, then reset counters)");

fs.mkdirSync(RESULTS_DIR, { recursive: true });
const report = {
  env,
  config: { memoryMiB, ...overrides.requested, windowS: WINDOW_S, warmupS: WARMUP_S, maxTracks: MAX_TRACKS, compFps: COMP_FPS,
    dropBudget: DROP_BUDGET, presentFloor: PRESENT_FLOOR, tracks: EXPLICIT_TRACKS,
    playbackResolution: PLAYBACK_RESOLUTION, quietCpu: QUIET_CPU, glSwitches: GL_SWITCHES,
    replayUsed: REPLAY_AFTER_WARMUP, trace: TRACE, traceS: TRACE_S, uiProbe: UI_PROBE },
  legs: [],
};
// `--tag` keeps chunked runs (one invocation per codec, say) from overwriting
// each other's report — the file is rewritten after every cell, so two
// concurrent-or-sequential runs sharing a name would clobber.
const TAG = arg("tag", "") ? `-${arg("tag", "")}` : "";
const outFile = path.join(RESULTS_DIR, `playback-perf-${env.date.slice(0, 10)}-${env.gitSha}${TAG}.json`);

for (const leg of legs) {
  const spec = routeSpec(leg.route);
  const entry = { fixture: leg.fixture, codec: leg.codec, res: leg.res, sourceRate: leg.sourceRate, route: leg.route,
    label: `${leg.fixture} · ${spec.label}` + (leg.count ? ` · ${leg.count}× ${motifs.content} ${COMP_FPS}fps` : ""), cells: [] };
  report.legs.push(entry);
  let baseline = null;
  let failStreak = 0;
  const plan = EXPLICIT_TRACKS ?? Array.from({ length: MAX_TRACKS }, (_, i) => i + 1);
  for (const tracks of plan) {
    log(`${entry.label} · ${tracks} track(s) …`);
    const memory = { requestedMiB: memoryMiB, effective: null };
    const [width, height] = RES_DIMS[leg.res];
    const motif = motifCell({ count: leg.count, content: motifs.content, fps: COMP_FPS, width, height,
      playbackResolution: PLAYBACK_RESOLUTION }, WARMUP_S + WINDOW_S, overrides.requested.pictureLead);
    let cell;
    try {
      cell = await runCell(leg, tracks, memory, motif);
    } catch (e) {
      cell = { kind: e instanceof InvalidRun ? "invalid" : "error", tracks, error: String(e?.message ?? e) };
    }
    if (motif) cell.motif = motif;
    cell.memory = memory;
    if (cell.kind === "ok" && tracks === 1) baseline = cell;
    const v = verdict(cell, baseline);
    cell.verdict = v;
    entry.cells.push(cell);
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
    if (cell.kind === "ok") {
      if (motif) log("  " + motifDetails(cell));
      const fs_ = fateSum(cell.perClip ?? []);
      const waste = fs_ ? ` · waste ${wasteOf(fs_)}/${fs_.pushed + fs_.staleDropped} frames` : "";
      const pixi = cell.dropRatio === null ? ""
        : ` · drops ${(cell.dropRatio * 100).toFixed(2)}% · presented ${cell.presentedFps.toFixed(1)}fps`;
      log(`  → ${v.pass ? "SMOOTH" : "STUTTER"} · missed ${cell.missedShare === null ? "n/a" : `${(cell.missedShare * 100).toFixed(2)}%`} · ${cell.distinctPicturesPerSecond?.toFixed(1) ?? "n/a"} pictures/s${pixi}${waste} · lanes ${JSON.stringify(cell.laneMix)}`);
    } else {
      log(`  → ${cell.kind.toUpperCase()}: ${cell.error}`);
    }
    failStreak = v.pass ? 0 : failStreak + 1;
    if (!EXPLICIT_TRACKS && failStreak >= FAIL_STREAK_STOP) {
      log(`  stopping this leg: ${FAIL_STREAK_STOP} consecutive non-smooth cells`);
      break;
    }
    if (cell.kind === "invalid") {
      log("  stopping this leg: the run could not be measured");
      break;
    }
    if (cell.kind === "unavailable") {
      log("  stopping this leg: the pinned route is unavailable");
      break;
    }
  }
  entry.maxSmoothTracks = smoothTrackCeiling(entry.cells);
  log(`${entry.label} → max smooth tracks: ${entry.maxSmoothTracks}`);
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
}

log(`report → ${outFile}`);

printTables(report);
process.exit(reportExitCode(report));

// ── Markdown ────────────────────────────────────────────────────────────────
/// Declared (not assigned) so `--report` can call it before this point.
function printTables(report) {
  const f = (n, d = 1) => (Number.isFinite(n) ? n.toFixed(d) : "—");
  const pctOf = (part, whole) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "—");

  const target = report.config?.memoryMiB;
  if (target !== undefined) console.log(`\nMemory target ${target === null ? "automatic" : "pinned at " + target + " MiB"}`);
  console.log("\n### Track sweep\n");
  console.log("| leg | tracks | verdict | memory MiB | drop% | presented fps | decode fps/clip | tick p50 | tick p99 | composite p50 | present p50 | present p95 | anchor p50 | barrier p50 | barrier p95 | barrier max | fence forced waits | barrier draw p50 | barrier read p50 | fence wait p50 | fence queue peak | barrier n | barrier thread-s/s | spin thread-s/s | CPU main % machine | CPU rend % machine | CPU gpu % machine | host CPU % of one core | GPU vdec% | GPU 3d% | lanes | missed% | stale% | skipped% | distinct pictures/s/clip | lateness p50 ms | p95 ms | max ms | published | late completion / output / copy | skipped grid | hardware lane | native mode | picture | delivery | planned lanes | lead | software threads | decoder threads | error |");
  console.log("|" + "---|".repeat(50));
  for (const leg of report.legs) {
    for (const c of leg.cells) {
      const effectiveMiB = c.memory?.effective?.memory_mib ?? "—";
      const proof = c.routeProof;
      const picture = proof?.width ? `${proof.width}x${proof.height}` : "—";
      const delivery = `${picture} | ${proof?.delivery ?? "—"} | ${proof?.clips?.map((p) => p.lane).join(", ") ?? "—"} | ${proof?.leadFrames ?? "—"} | ` +
        `${proof?.softwareThreads ?? "—"} | ${proof?.decoderThreads ?? "—"}`;
      if (c.kind !== "ok") {
        console.log(`| ${leg.label} | ${c.tracks} | ${c.kind} | ${effectiveMiB} |${" |".repeat(39)} ${delivery} | ${(c.error ?? "").replaceAll("|", "¦")} |`);
        continue;
      }
      const s = c.stages?.byStage ?? {};
      const dec = median(c.perClip.map((p) => p.decodeFps));
      const bar = median(c.perClip.map((p) => p.barrierP50).filter((x) => x !== null));
      const barP95 = median(c.perClip.map((p) => p.barrierP95).filter(Number.isFinite));
      const barMax = max(c.perClip.map((p) => p.barrierMax).filter(Number.isFinite));
      const barDraw = median(c.perClip.map((p) => p.barrierDrawP50).filter((x) => x !== null));
      const barRead = median(c.perClip.map((p) => p.barrierReadP50).filter((x) => x !== null));
      const fenceWait = median(c.perClip.map((p) => p.fenceWaitP50).filter((x) => x !== null));
      // Both aggregated as the WORST clip, not the median one, and for the same
      // reason the frame-fate table reports `conversionPeak` with `max`: these
      // are the columns that reject the variant, and one session spinning every
      // frame or sitting at the pool ceiling IS the rejection — a median across
      // sessions would dilute exactly the clip that carries the finding.
      const fenceQPeak = max(c.perClip.map((p) => p.fencePendingQueuePeak).filter((x) => x !== null));
      const fenceForced = max(c.perClip.map((p) => p.fenceForcedWaits).filter((x) => x !== null));
      const barN = median(c.perClip.map((p) => p.barrierN).filter((x) => x !== null));
      console.log(
        `| ${leg.label} | ${c.tracks} | ${c.verdict.pass ? "smooth" : "STUTTER"} | ${effectiveMiB} | ${f(c.dropRatio === null ? NaN : c.dropRatio * 100, 2)} | ${f(c.presentedFps)} | ${f(dec)} | ` +
        `${f(s.tickInterval?.p50Ms, 2)} | ${f(s.tickInterval?.p99Ms, 2)} | ${f(s.composite?.p50Ms, 2)} | ${f(s.present?.p50Ms, 2)} | ${f(s.present?.p95Ms, 2)} | ${f(s.anchor?.p50Ms, 2)} | ${f(bar, 2)} | ${f(barP95, 2)} | ${f(barMax, 2)} | ${f(fenceForced, 0)} | ${f(barDraw, 2)} | ${f(barRead, 2)} | ${f(fenceWait, 2)} | ${f(fenceQPeak, 0)} | ${f(barN, 0)} | not measured | ${f(c.fenceSpinShare, 2)} | ` +
        `${f(c.metrics.cpu.Browser?.mean)} | ${f(c.metrics.cpu.Tab?.mean)} | ${f(c.metrics.cpu.GPU?.mean)} | ${f(c.metrics.worker?.cpu.mean)} | ${f(c.gpu.videoDecodeMean)} | ${f(c.gpu.gpu3dMean)} | ${JSON.stringify(c.laneMix)} | ` +
        `${f(c.missedShare === null ? NaN : c.missedShare * 100, 2)} | ${f(c.staleShare === null ? NaN : c.staleShare * 100, 2)} | ${f(c.skippedShare === null ? NaN : c.skippedShare * 100, 2)} | ${f(c.distinctPicturesPerSecond)} | ${f(c.latenessP50Ms, 2)} | ${f(c.latenessP95Ms, 2)} | ${f(c.latenessMaxMs, 2)} | ` +
        `${f(c.engineStats?.published, 0)} | ${["lateAtCompletion", "lateWaitingForOutput", "lateDuringCopy"].map((k) => f(c.engineStats?.scheduling?.[k], 0)).join(" / ")} | ${f(c.engineStats?.scheduling?.skippedGridFrames, 0)} | ` +
        `${c.hardwareLane ?? "—"} | ${c.nativeMode ?? "—"} | ${delivery} | |`,
      );
    }
  }

  const baked = report.legs.flatMap(leg => leg.cells.filter(c => c.motif).map(c => ({ leg, c })));
  if (baked.length) {
    console.log("\n### Baked Motifs\n");
    for (const { leg, c } of baked) {
      console.log(`- ${leg.label} · ${c.tracks} tracks · ${motifLine(c.motif, c.routeProof)}`);
      if (c.kind === "ok") console.log("  " + motifDetails(c));
    }
  }

  const engines = report.legs.filter((leg) => isEngine(leg.route));
  const costs = engines.flatMap((leg) => leg.cells.filter((c) => c.engineStats?.copyPath)
    .map((cell) => {
      const { copyPath, timingUs } = cell.engineStats;
      // Saved reports can predate the pipe probe.
      const cost = copyPath.pathP50Ms === undefined ? { ...copyPath, ...pathTimes(copyPath.byStage, timingUs) } : copyPath;
      return { leg, cell, cost };
    }));
  if (costs.length) {
    const names = Object.keys(costs[0].cost.byStage);
    console.log("\n### Copy path stages\n");
    console.log("Stage times in ms (p50 / p95 / max). tickWait is slack. Send is part of main. Return overlaps conversion.\n");
    console.log(`| leg | tracks | delivery | MiB/picture | shown | not shown | path p50 ms | slack p50 ms | frame ms | ${names.join(" | ")} |`);
    console.log("|" + "---|".repeat(9 + names.length));
    for (const { leg, cell, cost } of costs) {
      const times = names.map((name) => {
        const s = cost.byStage[name];
        return s ? [s.p50, s.p95, s.max].map((n) => f(n, 2)).join(" / ") : "";
      });
      console.log(`| ${leg.label} | ${cell.tracks} | ${cell.routeProof.delivery} | ${f(cost.payloadMiB, 2)} | ${cost.shown} | ${cost.notShown} | ` +
        `${f(cost.pathP50Ms, 2)} | ${f(cost.slackP50Ms, 2)} | ${f(cost.frameMs, 2)} | ${times.join(" | ")} |`);
    }
  }
  if (engines.length) {
    console.log("\n### weftcut-video-host resources\n");
    console.log("| leg | tracks | PID | samples | CPU mean % of one core | CPU max % of one core | resident mean MiB | resident max MiB | error |");
    console.log("|" + "---|".repeat(9));
    for (const leg of engines) {
      for (const c of leg.cells) {
        if (c.kind !== "ok") continue;
        const w = c.metrics.worker;
        console.log(`| ${leg.label} | ${c.tracks} | ${c.routeProof?.pid ?? "—"} | ${w?.samples ?? "—"} | ${f(w?.cpu.mean)} | ${f(w?.cpu.max)} | ${f(w?.memMb.mean)} | ${f(w?.memMb.max)} | ${c.metrics.workerError ?? ""} |`);
      }
    }
  }

  // Pool VRAM per cell — the measured side of the A′ ×2.67-bytes question.
  // `slot MB` is main's live Σ w×h×4×slots at window close; `expected MB` is
  // the same arithmetic from the leg's track count, so a mismatch flags a
  // session that failed admission (or leaked) rather than a wrong constant.
  console.log("\n### Pool VRAM (RGBA8 shared slots, sampled at window close)\n");
  console.log("| leg | tracks | hw sessions | slot MB | coded-area used/max |");
  console.log("|---|---|---|---|---|");
  for (const leg of report.legs) {
    for (const c of leg.cells) {
      if (c.kind !== "ok" || !c.hwBudgetAtEnd) continue;
      const b = c.hwBudgetAtEnd;
      console.log(
        `| ${leg.label} | ${c.tracks} | ${b.sessions.used}/${b.sessions.max} | ` +
        `${f((b.slotVram?.usedBytes ?? 0) / (1024 * 1024), 1)} | ` +
        `${b.codedPixelArea.used}/${b.codedPixelArea.max} |`,
      );
    }
  }

  console.log("\n### Stage hotspots (ms per frame, and share of the tick)\n");
  const HOT = ["tickTotal", "tickInterval", "rafInterval", "rafLag", "clockTick", "anchor",
    "composite", "audio", "sceneRebuild",
    "layerSweep", "ringLookup", "bitmapUpload", "blitDrawImage", "nv12Ingest", "tenBitIngest",
    "effects", "transitions", "present"];
  /// Cadence measures, not per-frame costs — a share of `tickTotal` is
  /// meaningless for them and reads as a wildly dominant stage.
  const CADENCE = new Set(["tickInterval", "rafInterval", "rafLag"]);
  console.log("| leg | tracks | stage | p50 | p95 | p99 | max | mean | calls/frame | share of tickTotal | ms per wall-sec |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const leg of report.legs) {
    // The 1-track cell (the clean per-clip cost) and the last measured one
    // (where the wall was hit) — the two rows a reader actually compares.
    const ok = leg.cells.filter((c) => c.kind === "ok");
    const picks = [ok[0], ok[ok.length - 1]].filter((c, i, a) => c && a.indexOf(c) === i);
    for (const c of picks) {
      const s = c.stages?.byStage ?? {};
      const tickTotal = s.tickTotal?.totalMs ?? 0;
      for (const name of HOT) {
        const st = s[name];
        if (!st || st.frames === 0) continue;
        console.log(
          `| ${leg.label} | ${c.tracks} | ${name} | ${f(st.p50Ms, 2)} | ${f(st.p95Ms, 2)} | ${f(st.p99Ms, 2)} | ${f(st.maxMs, 2)} | ${f(st.meanMs, 2)} | ${f(st.callsPerFrame)} | ` +
          `${CADENCE.has(name) ? "—" : pctOf(st.totalMs, tickTotal)} | ${f(st.totalMs / c.wallS, 1)} |`,
        );
      }
    }
  }

  // Where the frames went. This table answers a question the sweep table
  // structurally cannot: `decode fps/clip` reads full-rate whether a frame was
  // painted or binned, because both engines count a frame as decoded on the line
  // before `ring.push`. Read it as a flow — `pushed` in, `stale`/`evict✗`/
  // `flush✗` out, `hit`/`clamp` painted — and the collapsing cells show
  // themselves: delivery high, waste high, ring empty.
  console.log("\n### Frame fate (deltas over the measured window, summed across clips)\n");
  console.log("| leg | tracks | pushed | stale | evicted | evict✗ | flushes | flush✗ | wasted% | hit | clamp | repeat | miss empty | miss gap | conv peak | waste per clip |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const leg of report.legs) {
    if (isEngine(leg.route)) continue;
    for (const c of leg.cells) {
      if (c.kind !== "ok") continue;
      const sum = fateSum(c.perClip ?? []);
      if (!sum) {
        console.log(`| ${leg.label} | ${c.tracks} | — | | | | | | | | | | | | | ring fate absent (pre-instrumentation report) |`);
        continue;
      }
      // Per-clip, because the measured signature of the collapse is UNEVEN: one
      // clip keeps its ring while the others read empty. A cell-level sum hides
      // exactly that.
      const perClipWaste = (c.perClip ?? [])
        .map((p) => (p.ringFate ? wasteOf(p.ringFate) : "—"))
        .join(" / ");
      const convPeak = max((c.perClip ?? []).map((p) => p.conversionPeak).filter((x) => x !== null));
      console.log(
        `| ${leg.label} | ${c.tracks} | ${sum.pushed} | ${sum.staleDropped} | ${sum.evicted} | ${sum.evictedUnserved} | ${sum.flushes} | ${sum.flushedUnserved} | ` +
        `${pctOf(wasteOf(sum), sum.pushed + sum.staleDropped)} | ${sum.serveHit} | ${sum.serveClamp} | ${sum.serveRepeat} | ${sum.serveMissEmpty} | ${sum.serveMissGap} | ` +
        `${f(convPeak, 0)} | ${perClipWaste} |`,
      );
    }
  }

  // Where a `tickInterval` gap the stage timers cannot explain actually went.
  // Read the columns as a decision tree:
  //   `frames >50ms` 0 with a large tick p99 → the gap never reached this thread
  //     at all; look at `rafInterval` and then outside the renderer.
  //   `script (top)` non-empty → it is our JS, outside the tick bracket.
  //   long frames with no script, and `timer max` ALSO blown out → the main
  //     thread was blocked in something that is not script (V8, a sync wait).
  //   long frames with no script and `timer max` near its period → the thread
  //     was alive and running tasks the whole time; what it did not get was a
  //     rendering opportunity, which is a compositor/GPU-side decision.
  // `pre-render share` is the fraction of the long frame spent BEFORE the
  // rendering steps began — i.e. before any rAF callback, which is where
  // `PlaybackEngine.tick` lives.
  const withLong = report.legs.flatMap((leg) =>
    leg.cells.filter((c) => c.kind === "ok" && c.longFrames).map((c) => ({ leg, c })),
  );
  if (withLong.length > 0) {
    console.log("\n### Where the tick gap went (measured window)\n");
    console.log("| leg | tracks | frames >50ms | tasks >50ms | frame dur p50 | frame dur max | pre-render share | blocking total ms | timer p50 | timer p99 | timer max | timer gaps >50ms | script (top) |");
    console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const { leg, c } of withLong) {
      const lf = c.longFrames;
      const tm = c.timerCadence;
      const durs = lf.frames.map((x) => x.duration);
      const blocking = lf.frames.reduce((s, x) => s + (x.blockingDuration ?? 0), 0);
      const preRender = lf.frames.length
        ? median(lf.frames.map((x) => ((x.renderStart || x.startTime) - x.startTime) / x.duration))
        : NaN;
      // Which script the browser blames, summed by function. An empty cell with
      // a non-zero frame count is itself informative: the long frame contained
      // no script over the API's reporting floor, so the time went to
      // style/layout, to V8, or to renderer-internal work.
      const byScript = new Map();
      for (const fr of lf.frames) {
        for (const s of fr.scripts ?? []) {
          const key = `${s.invoker ?? s.name ?? "?"} ${s.sourceFunctionName ?? ""}`.trim();
          byScript.set(key, (byScript.get(key) ?? 0) + (s.duration ?? 0));
        }
      }
      const top = [...byScript.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([k, v]) => `${k} ${f(v, 0)}ms`)
        .join("<br>") || (lf.frames.length > 0 ? "*no script over the floor*" : "—");
      console.log(
        `| ${leg.label} | ${c.tracks} | ${lf.nFrames} | ${lf.nTasks} | ${f(median(durs), 1)} | ${f(max(durs), 1)} | ` +
        `${Number.isFinite(preRender) ? `${(preRender * 100).toFixed(0)}%` : "—"} | ${f(blocking, 0)} | ` +
        `${f(tm?.p50Ms, 1)} | ${f(tm?.p99Ms, 1)} | ${f(tm?.maxMs, 1)} | ${tm ? tm.nOver50 : "—"} | ${top} |`,
      );
    }
  }

  // `decoderFallback.ts` downgrades to `prefer-software` on a zero-output
  // first-frame error without logging it, and the caller only `console.error`s
  // the underlying decoder error; no state anywhere else records the downgrade,
  // so these lines are the ONLY trace that a cell labelled hardware silently
  // finished on software.
  const withLines = report.legs.flatMap((leg) =>
    leg.cells
      .filter((c) => c.kind === "ok" && (c.consoleErrors?.length ?? 0) > 0)
      .map((c) => ({ leg, c })),
  );
  if (withLines.length > 0) {
    console.log("\n### Renderer decoder/budget console lines\n");
    console.log("| leg | tracks | n | lines (deduped) |");
    console.log("|---|---|---|---|");
    for (const { leg, c } of withLines) {
      const counts = new Map();
      for (const line of c.consoleErrors) counts.set(line, (counts.get(line) ?? 0) + 1);
      const rendered = [...counts.entries()]
        .map(([line, n]) => `${n}× ${line.replace(/\|/g, "¦")}`)
        .join("<br>");
      console.log(`| ${leg.label} | ${c.tracks} | ${c.consoleErrors.length} | ${rendered} |`);
    }
  }

  console.log("\n### Max smooth tracks\n");
  console.log("| leg | max smooth tracks | limited by |");
  console.log("|---|---|---|");
  for (const leg of report.legs) {
    const firstFail = leg.cells.find((c) => c.kind !== "ok" || !c.verdict.pass);
    console.log(`| ${leg.label} | ${leg.maxSmoothTracks} | ${firstFail ? (firstFail.error ?? firstFail.verdict.reasons.join("; ")).replaceAll("|", "¦") : "not reached within the sweep"} |`);
  }
}

function motifLine(m, proof) {
  const p = proof?.sequences;
  const window = p ? ` · picture lead/behind ${p.pictureLead}/${p.pictureBehind}` : "";
  return `${m.count}× ${m.content} ${m.width}x${m.height} ${m.fps}fps ${m.playbackResolution} · ${m.frameCount ?? "—"} frames · ${m.bytes ?? "—"} bytes on disk${window}`;
}

function motifDetails(c) {
  const m = c.engineStats?.motif;
  if (!m) return `Pixi reader ${c.routeProof.reads} reads including warm-up / ${c.shownFrames} pictures shown in window` +
    " · compare per-frame reader stage times only · frame cache reuse prevents comparing verdicts and read counts" +
    ` · ${JSON.stringify(c.motifReader)} · layers ${JSON.stringify(c.motifs)}`;
  const triple = s => [s.p50, s.p99, s.max].map(n => n ?? "—").join("/");
  const pair = s => [s.median, s.max].map(n => n.toFixed(2)).join("/");
  return `${m.uploads} uploads · ${m.reads} reads · µs p50/p99/max request→resident ${triple(m.totalUs)}` +
    ` wait ${triple(m.waitUs)} read+decode ${triple(m.readUs)} upload ${triple(m.uploadUs)}` +
    ` · margin p1/p50 ${m.margin.p1 ?? "—"}/${m.margin.p50 ?? "—"} · ${m.margin.late} late` +
    ` · ${m.pictureBytes} quoted bytes · ${m.peak} resident peak` +
    ` · paused ms median/max cold ${pair(m.seekMs.cold)} resident ${pair(m.seekMs.resident)}`;
}
