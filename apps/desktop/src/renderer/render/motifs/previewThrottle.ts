import { clearMotifPreviewProps, setMotifPreviewProps } from "./previewOverlay";

/// Trailing coalesce window for previewed props: each new value is a fresh
/// capture, so a colour drag or a slider sweep must not outrun the capture
/// pipeline.
export const PREVIEW_THROTTLE_MS = 250;

export interface MotifPreviewThrottle {
  /// Show these props on the layer: at once when idle, otherwise merged into
  /// the next flush.
  preview(patch: Record<string, unknown>): void;
  /// Forget values still waiting for these keys. What already shows stays.
  unqueue(keys: readonly string[]): void;
  /// End the preview of these keys, or of the whole layer.
  clear(keys?: readonly string[]): void;
}

export function motifPreviewThrottle(layerId: string): MotifPreviewThrottle {
  /// Non-null means a window is open: the leading value already applied.
  let timer: ReturnType<typeof setTimeout> | null = null;
  let queued: Record<string, unknown> | null = null;

  function flush(): void {
    timer = null;
    if (queued === null) return;
    const patch = queued;
    queued = null;
    apply(patch);
  }
  function apply(patch: Record<string, unknown>): void {
    setMotifPreviewProps(layerId, patch);
    timer = setTimeout(flush, PREVIEW_THROTTLE_MS);
  }
  function unqueue(keys: readonly string[]): void {
    if (queued === null) return;
    for (const k of keys) delete queued[k];
    if (Object.keys(queued).length === 0) queued = null;
  }

  return {
    preview(patch) {
      if (timer === null) apply(patch);
      else queued = { ...queued, ...patch };
    },
    unqueue,
    clear(keys) {
      if (keys) unqueue(keys);
      else {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        queued = null;
      }
      clearMotifPreviewProps(layerId, keys);
    },
  };
}
