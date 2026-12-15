import type { LayerSummary } from "../ipc";
import { indexSpans, type PaintWindow } from "./spanIndex";
import { TIMELINE_OVERSCAN_PX, TIMELINE_SCROLL_QUANTUM_PX } from "../../shared/tuning";

export function scrollBlockPx(px: number): number {
  return Math.floor(Math.max(0, px) / TIMELINE_SCROLL_QUANTUM_PX) * TIMELINE_SCROLL_QUANTUM_PX;
}

export function paintedWindowPx(
  scrollLeftPx: number,
  viewportWidthPx: number,
  overscanPx = TIMELINE_OVERSCAN_PX,
): { x0: number; x1: number } {
  const x0 = Math.max(0, scrollLeftPx - overscanPx);
  return {
    x0,
    x1: Math.max(
      x0,
      scrollLeftPx + Math.max(0, viewportWidthPx) + overscanPx,
    ),
  };
}

export function timeWindow(
  scrollLeftPx: number, viewportWidthPx: number, pxPerSec: number, retained: readonly string[],
): PaintWindow {
  const { x0, x1 } = paintedWindowPx(scrollLeftPx, viewportWidthPx);
  return { startUs: x0 * 1_000_000 / pxPerSec, endUs: x1 * 1_000_000 / pxPerSec, retained };
}

// Clip blocks and expanded keyframes share placements until a drag projects
// the blocks onto another span. Zoom and scrolling keep the same index.
const indices = new WeakMap<readonly LayerSummary[], ReturnType<typeof indexSpans>>();

export function layerPositions(layers: readonly LayerSummary[], view: PaintWindow): number[] {
  let query = indices.get(layers);
  if (!query) {
    query = indexSpans(layers.map(l => ({ id: l.id, startUs: l.t_start_us, endUs: l.t_end_us })));
    indices.set(layers, query);
  }
  return query(view);
}
