// Transient, NON-recorded layer colours for an open colour picker. Same idiom
// as `transformOverrides.ts`: read after the tracks resolve, never in React
// state or undo, and always empty in the export Worker's realm. A Motif's
// colour props preview through `motifs/previewOverlay.ts` instead.

import type { Rgba } from "../ipc";

/// `color` is a Text layer's glyphs or a Color layer's fill.
export type ColorChannel = "color" | "outline";

const overrides = new Map<string, Partial<Record<ColorChannel, Rgba>>>();

const listeners = new Set<() => void>();
export function hasColorOverrides(): boolean { return overrides.size > 0; }
export function subscribeColorOverrides(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/// Show `color` on every named layer, or drop the override with null.
///
/// Absolute rather than a delta: a keyed colour holds the picked value for as
/// long as the picker is open.
export function setColorOverride(
  layerIds: readonly string[],
  channel: ColorChannel,
  color: Rgba | null,
): void {
  for (const id of layerIds) {
    const next = { ...overrides.get(id) };
    if (color) next[channel] = color;
    else delete next[channel];
    if (Object.keys(next).length === 0) overrides.delete(id);
    else overrides.set(id, next);
  }
  // The listener set is empty unless a native viewer is installed. It
  // must yield to Pixi as soon as the picker starts previewing a colour.
  for (const notify of listeners) notify();
}

/// Returns the view untouched when nothing is being picked for the layer. An
/// outline colour never adds an outline to a layer that has none.
export function withColorOverride<T extends { color: Rgba; outline?: { color: Rgba } | null }>(
  layerId: string,
  view: T,
): T {
  const o = overrides.get(layerId);
  if (!o) return view;
  return {
    ...view,
    ...(o.color ? { color: o.color } : {}),
    ...(o.outline && view.outline ? { outline: { ...view.outline, color: o.outline } } : {}),
  };
}
