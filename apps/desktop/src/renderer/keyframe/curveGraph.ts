// Pure value-graph geometry for the inline keyframe curve editor. Maps a
// segment's stored shape — the left key's class and leaving tangent, the right
// key's arriving tangent — into the (time, value) pixel space of a timeline
// sub-lane, and back, for rendering and in-place tangent-handle editing.
// Curved segments and the track's extrapolated tails are sampled through the
// SAME wasm eval the preview runs (`resolveAnimated`), so the display shows
// exactly what the engine computes — including the procedural kinds
// (Elastic/Bounce) and the five extrapolation modes, which have no JS math at
// all. Scalar-only: a colour has no value axis to draw. DOM-free — all
// geometry is explicit args so it unit-tests headless.
import type { Keyframe, LayerSummary, TangentMode } from "../ipc";
import { readLayerParamTrack } from "./channels";
import { isHiddenTwinAxis, type NumberParamDescriptor } from "./descriptors";
import { resolveAnimated, type AnimTrack } from "../render/animated";
import { HOLD_EXTRAPOLATION, inIdentity, keyTimeUs, outIdentity } from "../../shared/keyframe";
import { EXTRAPOLATION_SAMPLES_MAX, EXTRAPOLATION_SAMPLES_MIN } from "../../shared/tuning";

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/// What a segment reads from its LEFT key: the class and the leaving tangent.
export type SegmentLeft = Pick<Keyframe<number>, "segment" | "out">;
/// What a segment reads from its RIGHT key: the arriving tangent.
export type SegmentRight = Pick<Keyframe<number>, "in">;

/// Two-key throwaway track for sampling one segment through the wasm eval.
/// Fresh array per call ⇒ fresh resident-buffer handle (render/animated.ts
/// keys its cache by array reference), so build ONE track per segment and
/// evaluate all its samples against it. Ids never cross the ABI — dummies.
/// Hold/Hold extrapolation: the samples stay inside the segment.
function segmentTrack(
  aTUs: number, aVal: number, bTUs: number, bVal: number, left: SegmentLeft, right: SegmentRight,
): AnimTrack<number> {
  return {
    mode: "Keyframed",
    value: [
      { id: "seg-a", t_us: aTUs, value: aVal, in: inIdentity(), out: { ...left.out }, continuity: "Broken", segment: left.segment },
      { id: "seg-b", t_us: bTUs, value: bVal, in: { ...right.in }, out: outIdentity(), continuity: "Broken", segment: { kind: "Linear" } },
    ],
    extrapolate: HOLD_EXTRAPOLATION,
  };
}

/// Segment value at progress `u` via the wasm eval. Fractional µs truncate at
/// the ABI (≤1 µs ≪ one display pixel); u=0/u=1 clamp AT the keys, so segment
/// endpoints reproduce the key values exactly.
function sampleTrack(track: AnimTrack<number>, aTUs: number, aVal: number, bTUs: number, u: number): number {
  return resolveAnimated(track, aTUs + (bTUs - aTUs) * u, aVal);
}

export interface CurveGeom {
  /// zoom: timeline pixels per second.
  pxPerSec: number;
  /// layer start on the ruler (µs); keyframe t_us is layer-local.
  layerTStartUs: number;
  /// drawable lane height (px); curve fills [0, height], y-down.
  height: number;
  /// value-axis range mapped onto [0, height].
  vmin: number;
  vmax: number;
}

export interface Pt { x: number; y: number; }

/// Absolute ruler x (px) of a layer-local time. Same formula as
/// geometry.ts::keyframeAbsoluteX (inlined to keep this module DOM-free).
export function timeToXPx(tUsLocal: number, g: CurveGeom): number {
  return ((g.layerTStartUs + tUsLocal) / 1_000_000) * g.pxPerSec;
}

/// Inverse of timeToXPx → layer-local µs.
export function xPxToTimeUs(px: number, g: CurveGeom): number {
  return (px / g.pxPerSec) * 1_000_000 - g.layerTStartUs;
}

/// value → y px (higher value → smaller y).
export function valueToY(v: number, g: CurveGeom): number {
  const span = g.vmax - g.vmin;
  if (span <= 0) return g.height / 2;
  return ((g.vmax - v) / span) * g.height;
}

/// y px → value.
export function yToValue(py: number, g: CurveGeom): number {
  const span = g.vmax - g.vmin;
  if (span <= 0) return g.vmin;
  return g.vmax - (py / g.height) * span;
}

/// Min/max of the *rendered* value curve across all segments (samples eased
/// values so overshoot y∉[0,1] is included), padded so extremes aren't flush
/// to the lane edge. `also` widens the range with values drawn beside the keys
/// — the extrapolated tails, whose Offset / Continue modes leave the key range
/// and would otherwise run off the lane. Degenerate all-equal → a nominal ± band.
export function computeValueRange(
  keys: Pick<Keyframe<number>, "t_us" | "value" | "segment" | "out" | "in">[],
  padFrac = 0.1,
  samplesPerSeg = 32,
  also: readonly number[] = [],
): { vmin: number; vmax: number } {
  const extent = valueExtent(keys, samplesPerSeg, also);
  return extent ? padRange(extent, padFrac) : { vmin: 0, vmax: 1 };
}

export interface ValueExtent {
  lo: number;
  hi: number;
}

/// The unpadded min/max `computeValueRange` pads; null when nothing is drawn.
function valueExtent(
  keys: Pick<Keyframe<number>, "t_us" | "value" | "segment" | "out" | "in">[],
  samplesPerSeg: number,
  also: readonly number[],
): ValueExtent | null {
  let lo = Infinity;
  let hi = -Infinity;
  const note = (v: number) => {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  };
  for (let i = 0; i < keys.length; i++) {
    note(keys[i]!.value);
    if (i < keys.length - 1) {
      const a = keys[i]!;
      const b = keys[i + 1]!;
      const dv = b.value - a.value;
      const curved = a.segment.kind !== "Hold" && a.segment.kind !== "Linear";
      // Δv==0 skips: eased or not, the lerp of equal endpoints is flat.
      if (curved && dv !== 0) {
        const track = segmentTrack(a.t_us, a.value, b.t_us, b.value, a, b);
        for (let s = 1; s < samplesPerSeg; s++) {
          note(sampleTrack(track, a.t_us, a.value, b.t_us, s / samplesPerSeg));
        }
      }
    }
  }
  for (const v of also) note(v);
  return isFinite(lo) && isFinite(hi) ? { lo, hi } : null;
}

function padRange({ lo, hi }: ValueExtent, padFrac: number): { vmin: number; vmax: number } {
  if (hi === lo) {
    const half = Math.max(1, Math.abs(hi) * 0.1);
    return { vmin: lo - half, vmax: hi + half };
  }
  const pad = (hi - lo) * padFrac;
  return { vmin: lo - pad, vmax: hi + pad };
}

/// The one value axis every clip on a keyframe row draws on, so the curves of
/// neighbouring clips (the two halves of a cut above all) meet where their
/// values do. A property that declares its range (opacity, gain, an effect
/// parameter) keeps that range while every curve stays within it, and grows
/// only as far as an overshoot, a tail or a stored value leaves it, so nothing
/// draws over the neighbouring rows; any other fits the union of what each
/// clip shows of its curve. Both are padded as one curve's range is.
export function valueAxis(
  declared: readonly [number, number] | null,
  curves: readonly Pick<VisibleCurve, "extent">[],
): { vmin: number; vmax: number } {
  let union: ValueExtent | null = declared ? { lo: declared[0], hi: declared[1] } : null;
  for (const { extent } of curves) {
    if (!extent) continue;
    union = union ? { lo: Math.min(union.lo, extent.lo), hi: Math.max(union.hi, extent.hi) } : extent;
  }
  return union ? padRange(union, 0.1) : { vmin: 0, vmax: 1 };
}

/// `valueAxis` for one property's row on a track: what `KeyframeLane` draws
/// every clip on and the marquee reads every dot against. Built from the
/// committed tracks, so a gesture's preview draws on the axis it started on.
export function rowValueAxis(
  layers: readonly LayerSummary[],
  desc: NumberParamDescriptor,
): { vmin: number; vmax: number } {
  const declared = desc.min !== undefined && desc.max !== undefined ? [desc.min, desc.max] as const : null;
  const curves: VisibleCurve[] = [];
  for (const layer of layers) {
    if (isHiddenTwinAxis(desc.paramKey, layer.params)) continue;
    const track = readLayerParamTrack(layer, desc);
    if (track?.mode === "Keyframed") curves.push(visibleCurve(track, layer.t_end_us - layer.t_start_us));
  }
  return valueAxis(declared, curves);
}

export interface Seg {
  aTUs: number;
  aVal: number;
  bTUs: number;
  bVal: number;
}

/// Per-segment sample density of the drawn curve.
export const SEGMENT_SAMPLES = 24;

/// Pixel polyline for one segment's value curve. Hold → flat then vertical
/// step; Linear → straight; curved (Spline/Elastic/Bounce) → sampled through
/// the wasm eval.
export function segmentPolyline(
  seg: Seg,
  left: SegmentLeft,
  right: SegmentRight,
  g: CurveGeom,
  samples = SEGMENT_SAMPLES,
): Pt[] {
  return samplesToPolyline(segmentSamples(seg, left, right, seg.aTUs, seg.bTUs, samples), g);
}

/// One sample of a drawn curve: layer-local time and the engine's value there.
export interface TimeValue { tUs: number; v: number; }

/// A segment's values over `[fromUs, toUs]`, a stretch of it (the part a
/// layer's span shows), from the segment's own two keys. Hold draws flat, and
/// its step only where the stretch reaches the right key; Linear two points;
/// the curved kinds `samples` + 1.
function segmentSamples(
  seg: Seg,
  left: SegmentLeft,
  right: SegmentRight,
  fromUs: number,
  toUs: number,
  samples = SEGMENT_SAMPLES,
): TimeValue[] {
  if (left.segment.kind === "Hold") {
    const flat = [{ tUs: fromUs, v: seg.aVal }, { tUs: toUs, v: seg.aVal }];
    return toUs === seg.bTUs ? [...flat, { tUs: toUs, v: seg.bVal }] : flat;
  }
  const n = left.segment.kind === "Linear" ? 1 : samples;
  const track = segmentTrack(seg.aTUs, seg.aVal, seg.bTUs, seg.bVal, left, right);
  const out: TimeValue[] = [];
  for (let s = 0; s <= n; s++) {
    const tUs = fromUs + ((toUs - fromUs) * s) / n;
    out.push({ tUs, v: resolveAnimated(track, tUs, seg.aVal) });
  }
  return out;
}

/// Whether a key belongs to its layer's own span `[0, durationUs]`, ends
/// included. A key outside it (a trim or a split leaves keys there) still
/// shapes the segments crossing into the span, but the UI never draws,
/// selects, steps to or edits it (docs/features.md#keyframe-curves).
export function keyInSpan(key: Pick<Keyframe<unknown>, "t_us" | "time_fraction">, durationUs: number): boolean {
  const t = keyTimeUs(key);
  return t >= 0 && t <= durationUs;
}

/// What a layer's row draws of a number track: the keys in its span, every
/// segment's stretch inside the span (`whole` when both keys are in it), the
/// extrapolated tails, and the unpadded extent of all of that, which the row's
/// `valueAxis` takes in. One home for the curve graph and the marquee, which
/// must agree on what a clip shows.
export interface VisibleCurve {
  keys: Keyframe<number>[];
  segments: { left: Keyframe<number>; right: Keyframe<number>; samples: TimeValue[]; whole: boolean }[];
  tails: { before: TimeValue[]; after: TimeValue[] };
  extent: ValueExtent | null;
}

export function visibleCurve(track: Extract<AnimTrack<number>, { mode: "Keyframed" }>, durationUs: number): VisibleCurve {
  const all = track.value;
  const keys = all.filter((k) => keyInSpan(k, durationUs));
  const segments: VisibleCurve["segments"] = [];
  const crossing: number[] = [];
  for (let i = 0; i + 1 < all.length; i++) {
    const left = all[i]!, right = all[i + 1]!;
    const a = keyTimeUs(left), b = keyTimeUs(right);
    if (b <= 0 || a >= durationUs) continue;
    const whole = a >= 0 && b <= durationUs;
    const seg = { aTUs: left.t_us, aVal: left.value, bTUs: right.t_us, bVal: right.value };
    const samples = segmentSamples(seg, left, right, Math.max(seg.aTUs, 0), Math.min(seg.bTUs, durationUs));
    segments.push({ left, right, samples, whole });
    if (!whole) for (const s of samples) crossing.push(s.v);
  }
  const tails = extrapolatedTails(track, durationUs);
  const also = [...tails.before, ...tails.after].map((s) => s.v).concat(crossing);
  return { keys, segments, tails, extent: valueExtent(keys, 32, also) };
}

/// The track's extrapolated stretches inside the span: before its first key
/// and after its last, where that side is not Hold.
function extrapolatedTails(track: Extract<AnimTrack<number>, { mode: "Keyframed" }>, durationUs: number): VisibleCurve["tails"] {
  const keys = track.value;
  const first = keys[0], last = keys[keys.length - 1];
  if (!first || !last || keys.length < 2) return { before: [], after: [] };
  const ex = track.extrapolate;
  const period = last.t_us - first.t_us;
  const segments = keys.length - 1;
  const tail = (from: number, to: number, fallback: number) =>
    sampleExtrapolation(track, from, to, fallback, extrapolationSampleCount(to - from, period, segments));
  return {
    before: ex.before !== "Hold" && first.t_us > 0 ? tail(0, Math.min(first.t_us, durationUs), first.value) : [],
    after: ex.after !== "Hold" && last.t_us < durationUs ? tail(Math.max(last.t_us, 0), durationUs, last.value) : [],
  };
}

/// How many samples a tail of `spanUs` gets: the per-segment density carried
/// over, i.e. `SEGMENT_SAMPLES` per average segment length of the key range
/// (`periodUs / segments`), clamped to
/// `[EXTRAPOLATION_SAMPLES_MIN, EXTRAPOLATION_SAMPLES_MAX]`.
export function extrapolationSampleCount(spanUs: number, periodUs: number, segments: number): number {
  if (spanUs <= 0 || periodUs <= 0 || segments <= 0) return EXTRAPOLATION_SAMPLES_MIN;
  const perSeg = periodUs / segments;
  const n = Math.ceil((spanUs / perSeg) * SEGMENT_SAMPLES);
  return Math.max(EXTRAPOLATION_SAMPLES_MIN, Math.min(EXTRAPOLATION_SAMPLES_MAX, n));
}

/// The track's value over `[fromUs, toUs]` OUTSIDE its key range, sampled
/// through the same `resolveAnimated` the preview runs — the wasm eval owns
/// the extrapolation math, so Loop's jump, PingPong's mirror, Offset's climb
/// and Continue's line are drawn as the engine will play them. The track is
/// the real one (its own `extrapolate`), never a throwaway. Inclusive of both
/// ends, so the tail meets the end key exactly.
export function sampleExtrapolation(
  track: AnimTrack<number>,
  fromUs: number,
  toUs: number,
  fallback: number,
  samples: number,
): TimeValue[] {
  const out: TimeValue[] = [];
  if (toUs <= fromUs || samples < 1) return out;
  for (let s = 0; s <= samples; s++) {
    const tUs = fromUs + ((toUs - fromUs) * s) / samples;
    out.push({ tUs, v: resolveAnimated(track, tUs, fallback) });
  }
  return out;
}

export function samplesToPolyline(samples: readonly TimeValue[], g: CurveGeom): Pt[] {
  return samples.map(({ tUs, v }) => ({ x: timeToXPx(tUs, g), y: valueToY(v, g) }));
}

/// A tangent handle's pixel position plus the mode of the side it draws, so
/// the graph can grey an Auto side.
export interface HandlePt extends Pt { mode: TangentMode; }

/// Tangent-handle control points (px) for a Spline segment, else null:
/// Hold/Linear have nothing to edit, and procedural segments (Elastic/Bounce)
/// have no coefficient representation — they render sampled-only. `out` is the
/// left key's leaving side, `in` the right key's arriving side (un-mirrored,
/// as stored): `x = xa + (xb − xa)·side.x`, `y = valueToY(aVal + side.y·Δv)`.
export function segmentHandles(
  seg: Seg,
  left: SegmentLeft,
  right: SegmentRight,
  g: CurveGeom,
): { out: HandlePt; in: HandlePt } | null {
  if (left.segment.kind !== "Spline") return null;
  const xa = timeToXPx(seg.aTUs, g);
  const xb = timeToXPx(seg.bTUs, g);
  const dv = seg.bVal - seg.aVal;
  return {
    out: { x: xa + (xb - xa) * left.out.x, y: valueToY(seg.aVal + left.out.y * dv, g), mode: left.out.mode },
    in: { x: xa + (xb - xa) * right.in.x, y: valueToY(seg.aVal + right.in.y * dv, g), mode: right.in.mode },
  };
}

/// New full coeffs after dragging one control point to (pointerXPx, pointerYPx).
/// `p1` is the left key's `out`, `p2` the right key's `in`. `x` clamps to [0,1]
/// (time stays monotone → bezier solver single-valued); `y` is free (overshoot
/// allowed). On a flat segment (Δv==0) the y cannot be inferred from value, so
/// keep the dragged point's current y.
export function handleDragToCoeff(
  which: "p1" | "p2",
  pointerXPx: number,
  pointerYPx: number,
  seg: Seg,
  g: CurveGeom,
  current: [number, number, number, number],
): [number, number, number, number] {
  const dt = seg.bTUs - seg.aTUs;
  const dv = seg.bVal - seg.aVal;
  const tLocal = xPxToTimeUs(pointerXPx, g);
  const cx = dt === 0
    ? (which === "p1" ? current[0] : current[2])
    : clamp01((tLocal - seg.aTUs) / dt);
  const curY = which === "p1" ? current[1] : current[3];
  const cy = dv === 0 ? curY : (yToValue(pointerYPx, g) - seg.aVal) / dv;
  return which === "p1"
    ? [cx, cy, current[2], current[3]]
    : [current[0], current[1], cx, cy];
}
