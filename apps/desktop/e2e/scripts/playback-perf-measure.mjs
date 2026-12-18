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
    const reached = (sample) => {
      const visible = new Map(sample.visible.map((row) => [row.layerId, sourceFrameAt(row.sourceUs, sourceRate)]));
      return layerIds.every((layerId) => (visible.get(layerId) ?? -Infinity) >= expectedSourceFrame);
    };
    const firstAtMs = rows[0].atMs;
    const shownAtMs = rows.find(reached)?.atMs;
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
  const totalFrames = frames.length;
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
    pendingFrames: frames.filter((frame) => frame.kind === "pending").length,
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
