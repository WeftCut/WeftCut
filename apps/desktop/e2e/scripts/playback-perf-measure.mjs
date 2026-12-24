import { PNG } from "pngjs";
// Node strips TypeScript types here, so resource-policy.ts must stay import-free.
import { RESOURCE_MEMORY_RANGE } from "../../src/shared/resource-policy.ts";

const percentile = (values, q) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];
};

function sourceFrameAt(sourceUs, sourceRate) {
  if (!Number.isFinite(sourceUs)) return null;
  return Math.round(sourceUs * sourceRate.num / (1_000_000 * sourceRate.den));
}

export function measureVisibleFrames(samples, { compositionRate, sourceRate }) {
  const byFrame = new Map();
  const layerIds = [...new Set(samples.flatMap((sample) => sample.visible.map((row) => row.layerId)))];
  const pictures = new Map(layerIds.map((layerId) => [layerId, new Set()]));
  for (const sample of samples) {
    const rows = byFrame.get(sample.playheadFrame) ?? [];
    rows.push(sample);
    byFrame.set(sample.playheadFrame, rows);
    for (const row of sample.visible) {
      const frame = sourceFrameAt(row.sourceUs, sourceRate);
      if (frame !== null) pictures.get(row.layerId)?.add(frame);
    }
  }

  const firstFrame = Math.min(...byFrame.keys());
  const lastFrame = Math.max(...byFrame.keys());
  const frames = [];
  for (let frame = firstFrame; frame <= lastFrame; frame++) {
    const rows = byFrame.get(frame);
    // No tick asked for this frame: the page's thread ran none while the
    // clock was on it, and both renderers present only from a tick.
    if (!rows) {
      frames.push({ frame, kind: "skipped", expectedSourceFrame: null, latenessMs: null });
      continue;
    }
    const expectedSourceFrame = Math.floor(
      frame * sourceRate.num * compositionRate.den
        / (sourceRate.den * compositionRate.num),
    );
    const matches = (sample) => {
      const visible = new Map(sample.visible.map((row) => [row.layerId, sourceFrameAt(row.sourceUs, sourceRate)]));
      return layerIds.every((layerId) => visible.get(layerId) === expectedSourceFrame);
    };
    const firstAtMs = rows[0].atMs;
    const shownAtMs = rows.find(matches)?.atMs;
    const movedOn = samples.some((sample) => sample.playheadFrame > frame);
    const kind = shownAtMs !== undefined ? "shown" : movedOn ? "stale" : "pending";
    frames.push({
      frame,
      kind,
      expectedSourceFrame,
      latenessMs: shownAtMs === undefined ? null : Math.max(0, shownAtMs - firstAtMs),
    });
  }

  const durationS = samples.length > 1 ? (samples.at(-1).atMs - samples[0].atMs) / 1000 : 0;
  const lateness = frames.filter((frame) => frame.kind === "shown").map((frame) => frame.latenessMs);
  const staleFrames = frames.filter((frame) => frame.kind === "stale").length;
  const skippedFrames = frames.filter((frame) => frame.kind === "skipped").length;
  const pendingFrames = frames.filter((frame) => frame.kind === "pending").length;
  const totalFrames = frames.length - pendingFrames;
  const perClip = layerIds.map((layerId) => ({
    layerId,
    distinctPictures: pictures.get(layerId).size,
    distinctPicturesPerSecond: durationS > 0 ? pictures.get(layerId).size / durationS : null,
  }));

  return {
    frames,
    totalFrames,
    shownFrames: frames.filter((frame) => frame.kind === "shown").length,
    staleFrames,
    skippedFrames,
    pendingFrames,
    staleShare: totalFrames ? staleFrames / totalFrames : null,
    skippedShare: totalFrames ? skippedFrames / totalFrames : null,
    missedShare: totalFrames ? (staleFrames + skippedFrames) / totalFrames : null,
    latenessP50Ms: percentile(lateness, 0.5),
    latenessP95Ms: percentile(lateness, 0.95),
    latenessMaxMs: lateness.length ? Math.max(...lateness) : null,
    distinctPicturesPerSecond: percentile(perClip.map((clip) => clip.distinctPicturesPerSecond).filter(Number.isFinite), 0.5),
    perClip,
  };
}

export function windowError(capture, measurement, fps) {
  const { samples, startMs, endMs, startRes, endRes } = capture;
  if (!measurement.totalFrames) return "no completed frame in the window";
  const frameMs = 1000 / fps;
  const periodMs = percentile(samples.slice(1).map((s, i) => s.atMs - samples[i].atMs), 0.5) ?? 0;
  const first = samples[0], last = samples.at(-1);
  const edgeSlackMs = frameMs + periodMs;
  if (first.atMs - startMs > edgeSlackMs) return "frame samples started late";
  if (endMs - last.atMs > edgeSlackMs) return "frame samples stopped early";

  // The live transport can advance even if no tick completes.
  const transportMs = Math.round((endRes?.positionUs - startRes?.positionUs) * fps / 1_000_000) * frameMs;
  const wallMs = endMs - startMs;
  if (!(transportMs > 0) || wallMs > transportMs + frameMs)
    return `transport advanced ${transportMs} ms in ${wallMs} ms`;
  const playheadMs = (last.playheadFrame - first.playheadFrame) * frameMs;
  const slackMs = frameMs + Math.min(frameMs, periodMs);
  if (!(playheadMs > 0) || last.atMs - first.atMs > playheadMs + slackMs)
    return `sampled playhead advanced ${playheadMs} ms in ${last.atMs - first.atMs} ms`;
  return null;
}

// A source swap opens the new source while the old one still holds its
// session, and a refused layer is promoted once the old one closes. Until
// then the lane a layer reads is not the lane it will play on.
export function routeUnsettled(pre, sessionsHeld, spec) {
  const swapping = pre.find((clip) => clip.swapTargetKey);
  if (swapping) return `${swapping.layerId} is still swapping its source`;
  // Only the shared-texture lane takes sessions from the preview GPU budget.
  // Other hardware lanes read `native-gpu` while it holds none.
  if (spec.hwLane !== "d3d11va" || sessionsHeld == null) return null;
  const reading = pre.filter((clip) => clip.sourceKind === "native-gpu").length;
  return reading === sessionsHeld ? null
    : `${reading} layers read native-gpu, the admission budget holds ${sessionsHeld} sessions`;
}

export function checkRoute(pre, spec) {
  const routeDrift = [];
  const admissionSpills = [];
  let unavailable = false;
  for (const clip of pre) {
    const { layerId, sourceKind, hwLane, hwDiagnostic, hwFallbackCount } = clip;
    // The product keeps a budget refusal on record after it promotes the layer back.
    const refused = hwDiagnostic?.kind === "failed" && hwDiagnostic.reason.includes("hw-budget-exceeded");
    if (spec.hwLane && hwLane !== spec.hwLane && hwDiagnostic?.kind !== "failed") {
      unavailable = true;
    } else if (spec.hwLane && sourceKind === "sw" && hwLane === spec.hwLane && hwFallbackCount > 0 && refused) {
      admissionSpills.push(layerId);
    } else if (sourceKind !== spec.sourceKind || (spec.hwLane && hwDiagnostic?.kind === "failed" && !refused)) {
      const why = hwDiagnostic ? ` (${hwDiagnostic.reason})` : "";
      routeDrift.push(`${layerId}: expected ${spec.sourceKind}, found ${sourceKind}${why}`);
    }
  }
  return { routeDrift, admissionSpills, unavailable: unavailable || admissionSpills.length === pre.length };
}

export async function capturePreview(page) {
  try {
    const clip = await page.evaluate(() => {
      const box = document.querySelector("canvas.pixi-preview-canvas")?.getBoundingClientRect();
      if (!box?.width || !box.height) return null;
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    });
    if (!clip) return { error: "no visible preview canvas" };
    return { png: await page.screenshot({ clip }) };
  } catch (e) {
    return { error: `capture failed: ${e.message}` };
  }
}

// testsrc2 numbers its bars 1..6 with red, green and blue in successive bits.
// A vertical median sees through the thin gradient and the clock hands.
function samplePreview(capture, width, height) {
  if (capture.error) return { observed: capture };
  let image;
  try {
    image = PNG.sync.read(capture.png);
  } catch (e) {
    return { observed: { error: `unreadable screenshot: ${e.message}` } };
  }
  const pixel = (x, y) => 4 * (Math.floor(y * image.height) * image.width + Math.floor(x * image.width));
  const bars = [];
  for (let i = 1; i <= 6; i++) {
    const column = [];
    for (let y = 0; y < image.height / 2; y++)
      column.push(pixel((i - 0.5) / 6, (y + 0.5) / image.height));
    bars.push([0, 1, 2, 3].map((c) => percentile(column.map((p) => image.data[p + c]), 0.5)));
  }
  const observed = { width: image.width, height: image.height, bars };
  if (!bars.every((bar, index) => {
    const high = [], low = [];
    for (let c = 0; c < 3; c++) ((index + 1) & (1 << c) ? high : low).push(bar[c]);
    return bar[3] && Math.min(...high) > Math.max(...low);
  })) {
    observed.error = `unexpected RGBA bars ${JSON.stringify(bars)}`;
    return { observed };
  }

  // In the magenta bar the green mask has a dark background. Sample each
  // complete 16-pixel checker tile and its reflection in the plain upper half.
  const checker = [], plain = [];
  const tile = 16;
  for (let y = Math.round(5 * height / 8); y + tile <= Math.round(7 * height / 8); y += tile) {
    for (let x = Math.round(5 * width / 8); x + tile <= 5 * width / 6; x += tile) {
      if (x < 4 * width / 6) continue;
      const u = (x + tile / 2) / width, v = (y + tile / 2) / height;
      checker.push(image.data[pixel(u, v) + 1]);
      plain.push(image.data[pixel(u, 1 - v) + 1]);
    }
  }
  // Only alternate tiles carry noise. The upper quartile is the median
  // of the brighter half, and for differences, of the more changed half.
  observed.checkerGreen = percentile(checker, 0.75);
  observed.plainGreen = percentile(plain, 0.75);
  if (observed.checkerGreen <= observed.plainGreen)
    observed.error = `missing checker (green ${observed.checkerGreen} vs ${observed.plainGreen} plain)`;
  return { observed, checker, plain };
}

export function measureScreen(before, after, width, height) {
  const a = samplePreview(before, width, height);
  const b = samplePreview(after, width, height);
  const screen = { before: a.observed, after: b.observed };
  const failures = [];
  if (a.observed.error) failures.push(`before: ${a.observed.error}`);
  if (b.observed.error) failures.push(`after: ${b.observed.error}`);
  if (failures.length) return { ...screen, error: failures.join("; ") };
  const change = (first, last) => percentile(first.map((g, i) => Math.abs(g - last[i])), 0.75);
  screen.checkerChange = change(a.checker, b.checker);
  screen.plainChange = change(a.plain, b.plain);
  if (screen.checkerChange <= screen.plainChange)
    screen.error = `no motion (green change ${screen.checkerChange} vs ${screen.plainChange} plain)`;
  return screen;
}

export function cellValidity(routeDrift, error, screen) {
  if (routeDrift.length) error = `route drift: ${routeDrift.join("; ")}`;
  if (screen?.error) error = `no picture on screen: ${screen.error}` + (error ? `; ${error}` : "");
  return error ? { kind: "invalid", error, routeDrift } : { kind: "ok", routeDrift };
}

export function reportExitCode(report) {
  return report.legs.some((leg) => leg.cells.some((cell) => cell.kind === "ok")) ? 0 : 2;
}

export function cpuPoll(metrics, ceiling) {
  if (!metrics?.length || metrics.some((p) => !Number.isFinite(p?.cpu?.percentCPUUsage))) return "failed";
  return metrics.reduce((sum, p) => sum + p.cpu.percentCPUUsage, 0) < ceiling ? "quiet" : "busy";
}

export function barrierCosts(perClip, wallS) {
  // The handoff ring exposes rolling percentiles. Only forced spins have a cumulative duration.
  const fenceSpinShare = perClip.reduce(
    (s, p) => s + (p.fenceForcedWaitMs !== null ? p.fenceForcedWaitMs / 1000 / wallS : 0),
    0,
  );
  return { barrierWallShare: null, fenceSpinShare };
}

// Main uses extensionless TypeScript imports. Vite resolves them but sets
// NODE_ENV to development by default, which would leak into the app launch.
async function desktopPolicy() {
  const { runnerImport } = await import("vite");
  const before = process.env.NODE_ENV;
  try {
    return (await runnerImport(new URL("../../src/main/playback/desktop/policy.ts", import.meta.url).href)).module;
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  }
}

export async function threadTargets(argv, engineOnly) {
  const requested = {}, env = {};
  let policy;
  for (const [key, flag] of [["softwareThreads", "--software-threads"], ["decoderThreads", "--decoder-threads"]]) {
    const index = argv.indexOf(flag);
    if (index < 0) continue;
    const raw = argv[index + 1] ?? "";
    if (!engineOnly) throw Error(`${flag} requires engine routes only.`);
    policy ??= await desktopPolicy();
    const { variable, max } = policy.threadLimits[key];
    requested[key] = policy.threadCount(flag, raw, max);
    env[variable] = String(requested[key]);
  }
  return { requested, env };
}

export function engineRoute(route, platform, lead, forcedLane, threads) {
  const copy = route === "engine-copy";
  const shared = platform === "win32" ? "shared-d3d11" : platform === "darwin" ? "shared-iosurface" : undefined;
  const mode = !copy && shared ? "viewer" : "copy";
  return {
    label: "engine-" + mode, setting: "auto", nativeMode: mode,
    delivery: mode === "viewer" ? shared : "bytes",
    forcedLane: copy || forcedLane === "software" ? "sw" : forcedLane,
    env: { WEFTCUT_NATIVE_VIDEO: mode, ...(copy && { WEFTCUT_FORCE_HW_LANE: "software" }), ...threads?.env, ...(lead !== undefined && { WEFTCUT_E2E_VIDEO_LEAD: lead }) },
  };
}

export function enginePinError(plan, spec) {
  if (plan.delivery !== spec.delivery) return `expected ${spec.delivery}, found ${plan.delivery}`;
  const matches = ({ lane, layerId }) => lane === spec.forcedLane ||
    (spec.forcedLane === "d3d11va" && lane === "sw" && plan.degrade?.layerIds.includes(layerId));
  if (spec.forcedLane && !plan.clips.every(matches))
    return `${spec.forcedLane} unavailable for this fixture (planned ${plan.clips.map(c => c.lane).join(", ")})`;
  return null;
}

export function playbackDivisor(resolution) {
  const divisor = new Map([["full", 1], ["half", 2], ["quarter", 4]]).get(resolution);
  if (!divisor) throw Error("--playback-resolution must be full, half or quarter.");
  return divisor;
}

// Both fixture axes divide exactly at every setting. Check the submitted
// picture independently of the setting stored by the app.
export function pinViewer(journal, plan, threads, spec, picture, width, height, divisor) {
  const pin = pinEngine(journal, plan, threads);
  const routeProof = { ...pin.routeProof, width: picture.width, height: picture.height };
  if (picture.width * divisor !== width || picture.height * divisor !== height)
    return { kind: "unavailable", routeProof,
      error: `expected ${width / divisor}x${height / divisor}, submitted ${picture.width}x${picture.height}` };
  const error = enginePinError(plan, spec);
  return error ? { kind: "unavailable", error, routeProof } : { ...pin, routeProof };
}

export function memoryTarget(raw) {
  if (raw === undefined) return null;
  const { min, max } = RESOURCE_MEMORY_RANGE;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max)
    throw Error(`--memory-mib must be an integer from ${min} to ${max}.`);
  return Number(raw);
}

export function memoryPinError({ requestedMiB, effective }) {
  if (!Number.isInteger(effective?.memory_mib) || !Number.isInteger(effective.work_mib))
    return "app did not report its memory and work allocation";
  if (requestedMiB !== null && effective.memory_mib !== requestedMiB)
    return `memory target requested ${requestedMiB} MiB, app reports ${effective.memory_mib} MiB`;
  return null;
}

export function pinEngine({ events, leadFrames }, plan, requested) {
  const spawn = events.find((e) => e.kind === "spawned" && e.worker === plan.worker);
  const softwareThreads = spawn?.softwareThreads ?? null;
  const { slots, decoderThreads } = plan;
  const routeProof = { ...plan, leadFrames, pid: spawn?.pid ?? null, softwareThreads, decoderThreads: decoderThreads ?? null };
  const errors = [];
  if (requested.softwareThreads !== undefined && softwareThreads !== requested.softwareThreads)
    errors.push(`software threads requested ${requested.softwareThreads}, worker launched with ${softwareThreads ?? "unknown"}`);
  if (requested.decoderThreads !== undefined) {
    if (!Number.isInteger(slots) || slots < 0)
      errors.push(`decoder threads requested ${requested.decoderThreads}, plan granted ${decoderThreads ?? "unknown"} without a slot count`);
    else {
      const expected = Math.min(slots, requested.decoderThreads);
      if (decoderThreads !== expected)
        errors.push(`decoder threads requested ${requested.decoderThreads} (${slots} slots, expected ${expected}), plan granted ${decoderThreads ?? "unknown"}`);
    }
  }
  return { routeProof, ...cellValidity(errors) };
}

export function workerReport({ pid, worker }, reading) {
  if (pid === null) return { worker: null, workerError: `no PID recorded for serving worker ${worker}` };
  return reading ? { worker: reading } : { worker: null, workerError: "worker unavailable or incomplete resource samples" };
}

// Read cumulative process time so a busy warm-up cannot inflate the window.
export function workerSample(platform, raw, pid, { ticksPerSecond, pageBytes } = {}) {
  let cpuMs, bytes;
  if (platform === "linux") {
    // /proc/PID/stat field 2 can itself contain spaces and closing parentheses.
    if (!raw.startsWith(pid + " (") || !raw.includes(")")) return null;
    const fields = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
    cpuMs = (Number(fields[11]) + Number(fields[12])) * 1000 / ticksPerSecond;
    bytes = Number(fields[21]) * pageBytes;
  } else {
    const [id, time, rss, extra] = raw.trim().split(/\s+/);
    if (id !== String(pid) || extra || !/^\d+$/.test(rss)) return null;
    if (platform === "darwin") {
      const match = /^(\d+):([0-5]\d)\.(\d\d)$/.exec(time);
      if (!match) return null;
      cpuMs = Number(match[1]) * 60000 + Number(match[2]) * 1000 + Number(match[3]) * 10;
      bytes = Number(rss) * 1024;
    } else if (platform === "win32" && /^\d+$/.test(time)) {
      cpuMs = Number(time) / 10000;
      bytes = Number(rss);
    } else return null;
  }
  if (!Number.isFinite(cpuMs) || cpuMs < 0 || !Number.isFinite(bytes) || bytes <= 0) return null;
  return { cpuMs, memMb: bytes / 1024 ** 2 };
}

// The closing read proves the process survived the last polling interval.
// Exclude that out-of-window reading from both averages.
export function workerMetrics(samples, closing) {
  if (samples.length < 2 || !closing || samples.includes(null)) return null;
  const first = samples[0], last = samples.at(-1);
  if (closing.cpuMs < last.cpuMs) return null;
  let peak = 0;
  for (let i = 1; i < samples.length; i++) {
    const elapsed = samples[i].atMs - samples[i - 1].atMs;
    const cpu = samples[i].cpuMs - samples[i - 1].cpuMs;
    if (elapsed <= 0 || cpu < 0) return null;
    peak = Math.max(peak, 100 * cpu / elapsed);
  }
  const memory = samples.map((s) => s.memMb);
  return {
    samples: samples.length,
    cpu: { mean: 100 * (last.cpuMs - first.cpuMs) / (last.atMs - first.atMs), max: peak },
    memMb: { mean: memory.reduce((a, b) => a + b) / memory.length, max: Math.max(...memory) },
  };
}

export function engineOpeningError(screen) {
  if (screen?.owner !== "engine") return `owner ${screen?.owner ?? "absent"} (${screen?.reason ?? "unknown"})`;
  const { tick, submitted } = screen;
  if (screen.waitingForClear || !submitted || submitted.id !== screen.picture?.id ||
      submitted.id !== tick?.picture?.id || submitted.epoch !== tick.epoch ||
      !["exact", "late"].includes(tick.outcome)) return "no current submitted engine picture";
  return null;
}

const sameRevision = (a, b) => a.view === b.view && a.revision === b.revision;
const sameScope = (a, b) => sameRevision(a, b) && a.session === b.session;

export function enginePlan(events, picture, layerIds, atMs = Infinity) {
  const serving = events.findLast((e) => e.kind === "serving" && e.atMs <= atMs);
  if (!serving || !sameRevision(serving.scope, picture)) return null;
  const plan = events.findLast((e) => e.kind === "Planned" && e.atMs <= serving.atMs && sameScope(e.scope, serving.scope));
  if (!plan || plan.delivery !== picture.delivery || plan.clips.length !== layerIds.length ||
      !layerIds.every((id) => plan.clips.some((c) => c.layerId === id))) return null;
  return serving.degrade ? { ...plan, degrade: serving.degrade } : plan;
}

const terminal = (e) => ["parked", "denied", "refused", "failed", "Ended", "Refused", "Invalid",
  "Failure", "Exit", "Settled"].includes(e.kind);
const diagnosis = (e) => `${e.kind} ${JSON.stringify(e.reason ?? e.cause ?? e.exit)}`;

export function engineUnavailable(events, screen) {
  const last = events.findLast((e) => terminal(e) && (e.reason || e.cause)) ?? events.findLast(terminal);
  if (!last) return engineOpeningError(screen) ?? "no serving plan for the placed layers";
  const admission = last.reason?.admissionDenied;
  let denial = last.planDenial ?? last.cause?.planDenial;
  if (admission && !denial) {
    // A granted plan can still lose decoder capacity, so match the last denial to the ending worker session.
    const end = events.findLast((e) => e.kind === "Ended" && e.reason?.admissionDenied === admission &&
      sameRevision(e.scope, last.scope ?? last));
    if (end) denial = events.findLast((e) => e.kind === "capacityDenied" && e.worker === end.worker &&
      sameScope(e.scope, end.scope) && e.denial.reason === admission)?.denial;
  }
  const reason = denial?.reason ?? admission ?? last.cause?.message;
  const label = reason ? `${last.kind} ${reason}` : diagnosis(last);
  return (label + (denial?.detail ? ` — ${denial.detail}` : "")).replace(/\s+/g, " ").slice(0, 240);
}

export function settleFailure(journal, inspection, screen, fromMs) {
  const { preview, buffers, reservedMiB, holders, availability } = inspection;
  const events = journal.events.slice(-512).filter((e) => e.atMs >= fromMs &&
    (terminal(e) || ["staged", "yielded", "capacityDenied", "wake", "offerSkipped", "resumed"].includes(e.kind)));
  // Each Stage is an attempt. Retries can share a revision and one refusal
  // can produce both a worker event and a document denial.
  const attempts = events.filter((e) => e.kind === "staged").length;
  const yields = events.filter((e) => e.kind === "yielded").length;
  const lastStage = events.findLastIndex((e) => e.kind === "staged");
  const reason = engineUnavailable(events.slice(lastStage + 1), screen);
  return {
    kind: "unavailable",
    error: `${reason} (${attempts} attempt${attempts === 1 ? "" : "s"}, ${yields} yield${yields === 1 ? "" : "s"})`,
    settle: { events, attempts, yields, budgets: { preview, buffers, reservedMiB, holders },
      screen: screen ?? null, availability: availability ?? null },
  };
}

function screenDrift(before, screen) {
  if (screen?.owner !== "engine") return engineOpeningError(screen);
  for (const key of ["renderFailures", "waits", "clearTimeouts", "yields", "ownerCompositeCount"]) {
    if (screen[key] !== before[key]) return `${key} ${before[key]} → ${screen[key]}`;
  }
  for (const reason of Object.keys({ ...before.giveBacks, ...screen.giveBacks })) {
    if (screen.giveBacks[reason] !== before.giveBacks[reason]) return `giveBacks ${reason}`;
  }
  const picture = screen.submitted;
  if (!picture || !sameRevision(before.submitted, picture) || before.submitted.delivery !== picture.delivery)
    return "submitted engine picture changed route or vanished";
  return null;
}

export function engineDrift(capture, events, plan) {
  const { startScreen, endScreen, samples, startMs, endMs, timeOrigin } = capture;
  const opening = engineOpeningError(startScreen);
  if (opening) return opening;
  if (!plan) return "missing serving plan for the submitted picture";
  const event = events.find((e) => terminal(e) && e.atMs >= timeOrigin + startMs && e.atMs <= timeOrigin + endMs &&
    (e.worker === undefined || e.worker === plan.worker) && (e.scope?.view ?? e.view ?? plan.scope.view) === plan.scope.view);
  for (const { atMs, screen } of [...samples, { atMs: endMs, screen: endScreen }]) {
    if (event && event.atMs <= timeOrigin + atMs) return diagnosis(event);
    const why = screenDrift(startScreen, screen);
    if (why) return `${why} at +${Math.round(atMs - startMs)} ms`;
  }
  return null;
}

// Delivery IDs are page-facing. The shared grid address within the serving
// attempt is (epoch, positionUs). Never round an epoch through Number.
export function joinEnginePictures(samples, pictures, plan, layerIds) {
  const layers = new Map(plan.clips.map((c) => [c.clipIndex, c.layerId]));
  const address = (p) => `${p.epoch}/${p.positionUs}`;
  const lookup = new Map();
  for (const row of pictures) {
    if (row.worker !== plan.worker || !sameScope(row.scope, plan.scope)) continue;
    const key = address(row.publication);
    lookup.set(key, lookup.has(key) ? null : row.selections);
  }
  let error = null;
  const joined = samples.map(({ atMs, playheadFrame, screen }) => {
    const picture = screen?.submitted;
    const selections = picture && sameRevision(picture, plan.scope) && lookup.get(address(picture));
    if (!selections) error ??= `missing or ambiguous publication for picture ${picture?.id}`;
    const pts = new Map((selections || []).map((s) => [layers.get(s.clipIndex), Number(s.ptsUs)]));
    const visible = layerIds.map((layerId) => ({ layerId, sourceUs: pts.get(layerId) ?? null }));
    return { atMs, playheadFrame, picture, visible };
  });
  return { samples: joined, error };
}

// Main assigns IDs across all launches and views. Recover worker and session
// there, then check the identity carried through both structured clones.
export function joinPictureStages(capture, pictures, stages, plan) {
  const first = capture.startScreen.submitted, last = capture.endScreen.submitted;
  const elapsed = (start, end) => start == null || end == null ? null : end - start;
  const index = ({ rows }) => new Map(rows.map((row) => [row.picture.id, row]));
  const preload = index(stages.preload), page = index(stages.page);
  const records = [];
  for (const { worker, scope, publication, id, payloadBytes, pipeMs, atMs, sending, sent, acknowledged } of pictures) {
    if (!id || worker !== plan.worker || !sameScope(scope, plan.scope) ||
        BigInt(id) < BigInt(first.id) || BigInt(id) > BigInt(last.id)) continue;
    const { epoch } = publication;
    if (BigInt(epoch) < BigInt(first.epoch) || BigInt(epoch) > BigInt(last.epoch)) continue;
    const match = (row) => row && sameRevision(row.picture, scope) && row.picture.epoch === epoch ? row : {};
    const { received, dequeued, converting, converted, posted } = match(preload.get(id));
    const { arrived, tick, drawing, drawn, updated, rendering, rendered } = match(page.get(id));
    const input = elapsed(dequeued, converting);
    const bytes = plan.delivery === "bytes";
    records.push({ worker, scope, epoch, id, payloadBytes, shown: Number.isFinite(rendered), ms: {
      pipe: pipeMs ?? null,
      main: elapsed(atMs, sent), send: elapsed(sending, sent), transit: elapsed(sent, received),
      queue: elapsed(received, dequeued), imageData: bytes ? input : null, getVideoFrame: bytes ? null : input,
      bitmap: elapsed(converting, converted), release: elapsed(converted, posted), handoff: elapsed(posted, arrived),
      tickWait: elapsed(arrived, tick), beforeDraw: elapsed(tick, drawing), canvas: elapsed(drawing, drawn), source: elapsed(drawn, updated),
      beforeRender: elapsed(updated, rendering), render: elapsed(rendering, rendered), return: elapsed(received, acknowledged),
    } });
  }
  return records;
}

export function pathTimes(stages, timingUs) {
  const copy = timingUs?.copy;
  const readback = copy?.p50 == null ? null : { count: timingUs.count,
    p50: copy.p50 / 1000, p95: copy.p95 / 1000, max: copy.max / 1000 };
  const byStage = { readback, pipe: null, ...stages };
  let pathP50Ms = 0;
  for (const [name, cost] of Object.entries(byStage)) {
    if (cost && name !== "send" && name !== "return" && name !== "tickWait") pathP50Ms += cost.p50;
  }
  return { byStage, pathP50Ms, slackP50Ms: byStage.tickWait?.p50 ?? null };
}

export function copyPathStages(capture, journal, stages, plan, timingUs) {
  if (!stages) return null;
  const records = joinPictureStages(capture, journal.pictures, stages, plan);
  if (!records.length) return null;
  const shown = records.filter((r) => r.shown).length;
  const byStage = {};
  for (const name of Object.keys(records[0].ms)) {
    const values = records.map((r) => r.ms[name]).filter(Number.isFinite);
    byStage[name] = values.length ? { count: values.length, p50: percentile(values, 0.5),
      p95: percentile(values, 0.95), max: Math.max(...values) } : null;
  }
  const overwritten = { main: journal.overwritten, preload: stages.preload.overwritten, page: stages.page.overwritten };
  // The serving output set fixes the payload size for the whole cell.
  const payloadMiB = records[0].payloadBytes / 1024 ** 2;
  return { shown, notShown: records.length - shown, payloadMiB, frameMs: 1000 / capture.fps,
    ...pathTimes(byStage, timingUs), overwritten };
}

export function engineCounters(before, after) {
  if (!before || !after) return null;
  const delta = (a, b, key) => Number(BigInt(b[key]) - BigInt(a[key]));
  const changes = (a, b, names) => Object.fromEntries(names.map((key) => [key, delta(a, b, key)]));
  const scheduling = changes(before.scheduling, after.scheduling, ["published", "lateAtCompletion",
    "lateWaitingForOutput", "lateDuringCopy", "skippedGridFrames", "recoveryEntries", "discontinuities", "predictionExpiries"]);
  const decoder = changes(before.decoder, after.decoder, ["opens", "closes", "seekAttempts", "seekVetoes", "framesDecoded"]);
  const published = delta(before, after, "published");
  const costs = {
    ...changes(before.decoder, after.decoder, ["decodeWaitTotalUs", "mutexWaitTotalUs", "drawRecordSubmitTotalUs", "readbackWaitTotalUs"]),
    ...changes(before, after, ["publicationWaitTotalUs", "outputStarvedUs"]),
  };
  const perPictureUs = Object.fromEntries(Object.entries(costs).map(([key, value]) =>
    [key.replace(/(Total)?Us$/, ""), published ? value / published : null]));
  return { published, scheduling, decoder, perPictureUs };
}

export function engineWindow(capture, journal, layerIds, settled) {
  const { startScreen, endScreen, timeOrigin } = capture;
  const start = timeOrigin + capture.startMs, end = timeOrigin + capture.endMs;
  const plan = startScreen?.submitted && enginePlan(journal.events, startScreen.submitted, layerIds, start);
  const drift = engineDrift(capture, journal.events, plan);
  if (drift) return { error: drift, plan };
  if (plan.worker !== settled.worker || !sameScope(plan.scope, settled.scope))
    return { error: "serving worker or session changed after route pin", plan };
  const current = (row) => row.worker === plan.worker && sameScope(row.scope, plan.scope);
  const progress = journal.progress.filter(current);
  const before = progress.findLast((p) => p.atMs <= start);
  const after = progress.findLast((p) => p.atMs <= end);
  const counters = engineCounters(before?.counters, after !== before ? after?.counters : null);
  const timing = journal.pictures.filter((row) => current(row) && row.atMs >= start && row.atMs <= end);
  const interval = (a, b) => {
    const values = timing.map(({ timing: t }) => Number(BigInt(t[b]) - BigInt(t[a])));
    return { p50: percentile(values, 0.5), p95: percentile(values, 0.95), max: percentile(values, 1) };
  };
  const ticks = Object.fromEntries(Object.entries(endScreen.ticks).map(([k, n]) => [k, n - startScreen.ticks[k]]));
  const lagFrames = capture.lagFrames.toSorted((a, b) => a - b);
  const n = lagFrames.length;
  const medianFrames = n ? (lagFrames[Math.floor(n / 2)] + lagFrames[Math.floor((n - 1) / 2)]) / 2 : 0;
  const stats = {
    ticks, medianFrames, maxFrames: lagFrames.at(-1) ?? 0, ...counters,
    timingUs: { count: timing.length, copy: interval("copyStartedUs", "copyCompletedUs"),
      publication: interval("copyCompletedUs", "publishedUs") },
  };
  return { plan, stats, ...joinEnginePictures(capture.samples, journal.pictures, plan, layerIds) };
}

// Snapshot both processes after pause so the stall and CPU probes cannot
// charge playback for serializing a window of timestamps.
export async function collectEngineWindow(page, inspect, capture, layerIds, settled) {
  const journal = await inspect();
  const result = engineWindow(capture, journal, layerIds, settled);
  if (!result.error) {
    const stages = await page.evaluate(() => window.__weftcutTest.nativeVideoStages?.());
    result.stats.copyPath = copyPathStages(capture, journal, stages, result.plan, result.stats.timingUs);
  }
  return result;
}

// Both callbacks run in the page so the window and its samples share one clock.
export function startVisibleFrameSampler({ pre, fps, nativeOnly }) {
  const hook = window.__weftcutTest;
  const drift = new Set();
  const probe = (a) => {
    let b;
    try { b = hook.activeClipProbe(a.layerId); } catch { b = null; }
    if (!b) { drift.add(`${a.layerId}: probe vanished`); return null; }
    if (a.sourceKind !== b.sourceKind) drift.add(`${a.layerId}: ${a.sourceKind}→${b.sourceKind}`);
    if (a.hwLane !== b.hwLane) drift.add(`${a.layerId}: hwLane ${a.hwLane}→${b.hwLane}`);
    if (a.builtFromKey !== b.builtFromKey) drift.add(`${a.layerId}: key changed`);
    if (a.hwFallbackCount !== b.hwFallbackCount)
      drift.add(`${a.layerId}: hardware fallback ${b.hwDiagnostic?.reason ?? "during window"}`);
    return b;
  };
  const startPerf = hook.compositorPerfSnapshot();
  const startRes = hook.previewResourceProbe();
  const startScreen = nativeOnly && hook.nativeVideoScreen();
  const lagFrames = [];
  const capacity = 20_000;
  const stop = nativeOnly && hook.nativeVideoTicks((tick) => {
    if (tick.outcome === "late") {
      if (lagFrames.length >= capacity) return drift.add("engine tick capacity exceeded");
      const frame = (us) => Math.round(Number(us) * fps / 1_000_000);
      lagFrames.push(frame(tick.tickUs) - frame(tick.picture.positionUs));
    }
  });
  const startMs = performance.now();
  const samples = [];
  let handle;
  const sample = () => {
    const resource = hook.previewResourceProbe();
    const tickPositionUs = resource?.tickPositionUs;
    if (nativeOnly && (!Number.isFinite(tickPositionUs) || samples.length >= capacity)) {
      drift.add("engine sampler lost the playhead or exceeded capacity");
    } else if (Number.isFinite(tickPositionUs)) {
      const atMs = performance.now();
      const playheadFrame = Math.round(tickPositionUs * fps / 1_000_000);
      if (nativeOnly) samples.push({ atMs, playheadFrame, screen: hook.nativeVideoScreen() });
      else samples.push({ atMs, playheadFrame, visible: pre.map((clip) =>
        ({ layerId: clip.layerId, sourceUs: probe(clip)?.boundFramePtsUs ?? null })) });
    }
    handle = requestAnimationFrame(sample);
  };
  window.__pbperfVisibleFrames = () => {
    cancelAnimationFrame(handle);
    const endRes = hook.previewResourceProbe();
    const endMs = performance.now();
    if (nativeOnly) stop();
    const endPerf = hook.compositorPerfSnapshot();
    const post = nativeOnly ? [] : pre.map(probe);
    return { samples, startMs, endMs, startRes, endRes, endPerf, post, routeDrift: [...drift],
      ...(nativeOnly && { fps, startScreen, endScreen: hook.nativeVideoScreen(), timeOrigin: performance.timeOrigin, lagFrames }) };
  };
  handle = requestAnimationFrame(sample);
  return { startRes, startPerf, startScreen };
}
