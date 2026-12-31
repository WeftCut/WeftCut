// How large a still image layer is decoded: a power-of-two fraction of its
// natural size that still covers the largest size the layer is drawn at.
import type { ImageOverlayView } from "../ipc";
import { IMAGE_DECODE_SCALE_MIN, IMAGE_DECODE_SCALE_SAMPLES } from "../../shared/tuning";
import { resolveImageOverlayView } from "./resolveView";

/// The fraction of its natural size `view` decodes at, for a layer
/// `durationUs` long. Layer scale is authored against the source size, so the
/// largest |scale| the layer reaches is the texture resolution it needs; the
/// answer rounds that up to a power of two (at most 1, at least
/// `IMAGE_DECODE_SCALE_MIN`), so a scale edit within the same octave keeps the
/// decoded bitmap and an eased overshoot between samples stays covered.
export function imageDecodeScale(view: ImageOverlayView, durationUs: number): number {
  const peak = peakScale(view, durationUs);
  if (!Number.isFinite(peak)) return 1;
  if (peak >= 1) return 1;
  const level = 2 ** Math.ceil(Math.log2(Math.max(peak, IMAGE_DECODE_SCALE_MIN)));
  return Math.min(1, Math.max(IMAGE_DECODE_SCALE_MIN, level));
}

/// Largest |scale_x| or |scale_y| over the layer: at every keyframe and at
/// `IMAGE_DECODE_SCALE_SAMPLES` even steps between its start and end.
function peakScale(view: ImageOverlayView, durationUs: number): number {
  if (view.scale_x.mode === "Static" && view.scale_y.mode === "Static") {
    return Math.max(Math.abs(view.scale_x.value), Math.abs(view.scale_y.value));
  }
  const times = new Set<number>();
  const span = Math.max(0, durationUs);
  for (let i = 0; i <= IMAGE_DECODE_SCALE_SAMPLES; i++) times.add((span * i) / IMAGE_DECODE_SCALE_SAMPLES);
  for (const track of [view.scale_x, view.scale_y]) {
    if (track.mode === "Keyframed") for (const k of track.value) if (k.t_us >= 0 && k.t_us <= span) times.add(k.t_us);
  }
  let peak = 0;
  for (const t of times) {
    const r = resolveImageOverlayView(view, t);
    peak = Math.max(peak, Math.abs(r.scale_x), Math.abs(r.scale_y));
  }
  return peak;
}
