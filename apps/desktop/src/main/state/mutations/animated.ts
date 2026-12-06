import { compareTime } from '../../../renderer/timeMapping'
import { keyTimeExact } from '../../../renderer/layerTiming'
import { CommandFailure } from '../errors'
import type { Animated, Keyframe, LayerParams, Rgba } from '../model'
import type { Transform } from '../model'
import { visitPositionTracks } from '../../../shared/position'

/** Every Animated<f64> track stored on the params (opacity + the 7 transform
 *  tracks for visual kinds; gain_db + pan for Audio). Operates on params ONLY:
 *  split and trim walk a layer's effects themselves. */
export function forEachAnimatedF64(p: LayerParams, fn: (a: Animated<number>) => void): void {
  switch (p.kind) {
    case 'Color': break
    case 'Text': forEachTransformF64(p.transform, fn); fn(p.opacity); break
    case 'VideoClip': forEachTransformF64(p.transform, fn); fn(p.opacity); break
    case 'ImageOverlay': forEachTransformF64(p.transform, fn); fn(p.opacity); break
    case 'Motif': forEachTransformF64(p.transform, fn); fn(p.opacity); break
    case 'CompositionRef': forEachTransformF64(p.transform, fn); fn(p.opacity); break
    case 'Audio': fn(p.gain_db); fn(p.pan); break
  }
}
/** The anchor pair is in this walk, not just in the param-key resolvers: trim and
 *  split rebase keyframe TIMES through here, so leaving it out would strand an
 *  animated pivot at the pre-trim times while every other track moved. */
function forEachTransformF64(t: Transform, fn: (a: Animated<number>) => void): void {
  visitPositionTracks(t.position, fn); fn(t.scale_x); fn(t.scale_y); fn(t.rotation_deg); fn(t.anchor_x); fn(t.anchor_y)
}

/** Mirror native/src/state/layer.rs:for_each_animated_rgba — the color track on
 *  Color and Text. (Animated<Rgba> is stored but never interpolated in v1.) */
export function forEachAnimatedRgba(p: LayerParams, fn: (a: Animated<Rgba>) => void): void {
  switch (p.kind) {
    case 'Color': fn(p.color); break
    case 'Text': fn(p.color); break
    case 'VideoClip': case 'ImageOverlay': case 'Motif': case 'Audio': case 'CompositionRef': break
  }
}

export function shiftKeyframes<T>(a: Animated<T>, deltaUs: number): void {
  if (a.mode === 'Keyframed') for (const k of a.value as Keyframe<T>[]) k.t_us += deltaUs
}
/** Canonicalize a Keyframed track: snap each t_us, stable-sort by t_us, dedupe same-snapped-time KEEPING
 *  THE LAST (JS Array.sort is stable on Node 22; the write path appends the
 *  edited key last → last-write-wins on a collision). Tangents, continuity,
 *  segment and `extrapolate` ride along untouched — solving Auto sides is
 *  `applyUpdateLayerParamTrack`'s next step (shared/tangents.ts), not this one.
 *  Returns false for an EMPTY Keyframed track (→ EmptyKeyframeTrack); Static is
 *  unchanged and always true. */
export function normalizeKeyframes<T>(a: Animated<T>, snap: (t: number) => number): boolean {
  if (a.mode !== 'Keyframed') return true
  const kfs = a.value as Keyframe<T>[]
  if (kfs.length === 0) return false
  const snapped = kfs.map((k) => ({ ...k, t_us: k.time_fraction ? k.t_us : snap(k.t_us) }))
  snapped.sort((x, y) => compareTime(keyTimeExact(x), keyTimeExact(y)))
  const out: Keyframe<T>[] = []
  for (const k of snapped) {
    const last = out[out.length - 1]
    if (last && compareTime(keyTimeExact(last), keyTimeExact(k)) === 0) {
      if (last.time_fraction || k.time_fraction) throw new CommandFailure({ error: 'InvalidArgument', field: 'keyframes', detail: 'Two keys cannot occupy the same exact time' });
      out[out.length - 1] = k
    }
    else out.push(k)
  }
  a.value = out
  return true
}
