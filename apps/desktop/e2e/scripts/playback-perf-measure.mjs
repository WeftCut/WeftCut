import { PNG } from "pngjs";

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
  if (spec.sourceKind !== "native-gpu" || sessionsHeld == null) return null;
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
  const startMs = performance.now();
  const samples = [];
  let firstEngineStats = null, latestEngineStats = null;
  let handle;
  const sample = () => {
    const resource = hook.previewResourceProbe();
    if (resource?.engineStats) {
      firstEngineStats ??= resource.engineStats;
      latestEngineStats = resource.engineStats;
    }
    const tickPositionUs = resource?.tickPositionUs;
    if (Number.isFinite(tickPositionUs)) {
      samples.push({
        atMs: performance.now(),
        playheadFrame: Math.round(tickPositionUs * fps / 1_000_000),
        visible: pre.map((clip) => {
          const { layerId } = clip;
          if (!nativeOnly) return { layerId, sourceUs: probe(clip)?.boundFramePtsUs ?? null };
          return { layerId, sourceUs: Number.isFinite(resource.nativePositionUs) ? hook.visibleSourceTimeUs(layerId) : null };
        }),
      });
    }
    handle = requestAnimationFrame(sample);
  };
  window.__pbperfVisibleFrames = () => {
    cancelAnimationFrame(handle);
    const endRes = hook.previewResourceProbe();
    const endMs = performance.now();
    const endPerf = hook.compositorPerfSnapshot();
    const post = nativeOnly ? pre : pre.map(probe);
    return { samples, startMs, endMs, startRes, endRes, endPerf, post, routeDrift: [...drift],
      engineStatsStart: firstEngineStats, engineStats: latestEngineStats };
  };
  handle = requestAnimationFrame(sample);
  return { startRes, startPerf };
}
