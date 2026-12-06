import { describe, expect, it } from "vitest";
import type { AnimTrack, Interpolation, Keyframe } from "../ipc";
import { resolveAnimated } from "../render/animated";
import { applySegmentEasing } from "../../shared/easing";
import { HOLD_EXTRAPOLATION, inIdentity, outIdentity } from "../../shared/keyframe";
import {
  computeValueRange, valueAxis, valueToY, visibleCurve, yToValue, timeToXPx, xPxToTimeUs,
  type CurveGeom,
} from "./curveGraph";

/// A two-key segment carrying easing `e`: the left key's class + leaving side,
/// the right key's arriving side — exactly what a preset writes.
function pair(e: Interpolation, aVal = 0, bVal = 1): [Keyframe<number>, Keyframe<number>] {
  const base = (id: string, t_us: number, value: number): Keyframe<number> => ({
    id, t_us, value, in: inIdentity(), out: outIdentity(), continuity: "Broken", segment: { kind: "Linear" },
  });
  const [a, b] = applySegmentEasing(base("a", 0, aVal), base("b", 1_000_000, bVal), e);
  return [a, b!];
}

const G: CurveGeom = { pxPerSec: 100, layerTStartUs: 0, height: 80, vmin: 0, vmax: 1 };

describe("value/time mappings", () => {
  it("timeToXPx maps absolute time at pxPerSec, layer-local offset added", () => {
    expect(timeToXPx(0, G)).toBe(0);
    expect(timeToXPx(1_000_000, G)).toBe(100); // 1s @100px/s
    expect(timeToXPx(0, { ...G, layerTStartUs: 2_000_000 })).toBe(200);
  });
  it("xPxToTimeUs inverts timeToXPx", () => {
    expect(xPxToTimeUs(100, G)).toBeCloseTo(1_000_000, 3);
    const G3 = { ...G, layerTStartUs: 2_000_000 };
    expect(xPxToTimeUs(timeToXPx(500_000, G3), G3)).toBeCloseTo(500_000, 3);
  });
  it("valueToY is y-down (vmax at top=0, vmin at bottom=height) and round-trips", () => {
    expect(valueToY(1, G)).toBeCloseTo(0, 6);
    expect(valueToY(0, G)).toBeCloseTo(80, 6);
    expect(yToValue(valueToY(0.3, G), G)).toBeCloseTo(0.3, 6);
  });
  it("degenerate zero span returns mid-lane / vmin without NaN", () => {
    const flat = { ...G, vmin: 5, vmax: 5 };
    expect(valueToY(5, flat)).toBe(40);
    expect(yToValue(40, flat)).toBe(5);
  });
});

describe("computeValueRange", () => {
  it("pads min/max of keyframe values", () => {
    const r = computeValueRange([
      { t_us: 0, value: 0, in: { x: 2 / 3, y: 2 / 3, mode: "Free" }, out: { x: 1 / 3, y: 1 / 3, mode: "Free" }, segment: { kind: "Linear" } },
      { t_us: 1_000_000, value: 10, in: { x: 2 / 3, y: 2 / 3, mode: "Free" }, out: { x: 1 / 3, y: 1 / 3, mode: "Free" }, segment: { kind: "Linear" } },
    ]);
    expect(r.vmin).toBeCloseTo(-1, 6); // 0 - 10*0.1
    expect(r.vmax).toBeCloseTo(11, 6); // 10 + 10*0.1
  });
  it("includes overshoot from a curved segment (y>1)", () => {
    // p2 y = 1.5 overshoots past the end value → range must exceed [0,1]
    const r = computeValueRange(pair({ kind: "Bezier", p1: [0.3, 0], p2: [0.7, 1.5] }), 0);
    expect(r.vmax).toBeGreaterThan(1);
  });
  it("all-equal values yield a nominal band, not a zero span", () => {
    const r = computeValueRange([
      { t_us: 0, value: 3, in: { x: 2 / 3, y: 2 / 3, mode: "Free" }, out: { x: 1 / 3, y: 1 / 3, mode: "Free" }, segment: { kind: "Linear" } },
      { t_us: 1_000_000, value: 3, in: { x: 2 / 3, y: 2 / 3, mode: "Free" }, out: { x: 1 / 3, y: 1 / 3, mode: "Free" }, segment: { kind: "Linear" } },
    ]);
    expect(r.vmax).toBeGreaterThan(r.vmin);
  });
  it("includes procedural (Elastic) overshoot sampled through the engine", () => {
    const r = computeValueRange(pair({ kind: "Elastic", dir: "Out", amplitude: 1, period: 0.3 }), 0);
    expect(r.vmax).toBeGreaterThan(1); // elastic ring rises past the end value
  });
});

import { segmentPolyline, segmentHandles, type Seg } from "./curveGraph";

const SEG: Seg = { aTUs: 0, aVal: 0, bTUs: 1_000_000, bVal: 1 }; // 0→1 over 1s
const G2: CurveGeom = { pxPerSec: 100, layerTStartUs: 0, height: 100, vmin: 0, vmax: 1 };

describe("segmentPolyline", () => {
  it("Linear → two points corner to corner", () => {
    expect(segmentPolyline(SEG, ...pair({ kind: "Linear" }), G2)).toEqual([
      { x: 0, y: 100 }, // t0 v0 → bottom-left
      { x: 100, y: 0 }, // t1 v1 → top-right
    ]);
  });
  it("Hold → flat then vertical step", () => {
    expect(segmentPolyline(SEG, ...pair({ kind: "Hold" }), G2)).toEqual([
      { x: 0, y: 100 },   // start
      { x: 100, y: 100 }, // flat at start value
      { x: 100, y: 0 },   // step up at next key
    ]);
  });
  it("Spline → sampled, endpoints anchored at the keyframes", () => {
    const pts = segmentPolyline(SEG, ...pair({ kind: "Bezier", p1: [0.42, 0], p2: [0.58, 1] }), G2, 10);
    expect(pts.length).toBe(11);
    expect(pts[0]).toEqual({ x: 0, y: 100 });
    expect(pts[10]).toEqual({ x: 100, y: 0 });
    // midpoint x is the time midpoint; y is between the endpoints
    expect(pts[5]!.x).toBeCloseTo(50, 6);
    expect(pts[5]!.y).toBeGreaterThan(0);
    expect(pts[5]!.y).toBeLessThan(100);
  });
  it("flat-value Spline (Δv==0) renders a horizontal line, no NaN", () => {
    const flat: Seg = { aTUs: 0, aVal: 5, bTUs: 1_000_000, bVal: 5 };
    const gFlat: CurveGeom = { pxPerSec: 100, layerTStartUs: 0, height: 100, vmin: 4, vmax: 6 };
    const pts = segmentPolyline(flat, ...pair({ kind: "Bezier", p1: [0.3, 0], p2: [0.7, 1] }, 5, 5), gFlat, 8);
    expect(pts.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    const y0 = pts[0]!.y;
    expect(pts.every((p) => Math.abs(p.y - y0) < 1e-9)).toBe(true);
  });
  it("samples exactly what the wasm eval computes (no JS curve twin)", () => {
    const [a, b] = pair({ kind: "Bezier", p1: [0.42, 0], p2: [0.58, 1] });
    const pts = segmentPolyline(SEG, a, b, G2, 10);
    for (let s = 0; s <= 10; s++) {
      const t = (SEG.bTUs - SEG.aTUs) * (s / 10);
      const v = resolveAnimated(
        { mode: "Keyframed", value: [a, b], extrapolate: HOLD_EXTRAPOLATION },
        t, SEG.aVal,
      );
      expect(pts[s]!.y).toBeCloseTo(valueToY(v, G2), 9);
    }
  });
  it("Elastic → sampled curve shows the engine's overshoot; endpoints anchored", () => {
    const pts = segmentPolyline(
      SEG, ...pair({ kind: "Elastic", dir: "Out", amplitude: 1, period: 0.3 }), G2, 10,
    );
    expect(pts[0]).toEqual({ x: 0, y: 100 });
    expect(pts[10]).toEqual({ x: 100, y: 0 });
    // u=0.1 → elastic_out = 1.25 (pinned closed form) → 25px ABOVE the lane top.
    expect(pts[1]!.y).toBeCloseTo(-25, 4);
  });
});

describe("segmentHandles", () => {
  it("returns null for Hold and Linear (no editable handles)", () => {
    expect(segmentHandles(SEG, ...pair({ kind: "Hold" }), G2)).toBeNull();
    expect(segmentHandles(SEG, ...pair({ kind: "Linear" }), G2)).toBeNull();
  });
  it("returns null for procedural kinds (read-only sampled curve)", () => {
    expect(segmentHandles(SEG, ...pair({ kind: "Elastic", dir: "Out", amplitude: 1, period: 0.3 }), G2)).toBeNull();
    expect(segmentHandles(SEG, ...pair({ kind: "Bounce", dir: "InOut" }), G2)).toBeNull();
  });
  it("ignores the tangents unless the left key's class is Spline", () => {
    const [a, b] = pair({ kind: "Bezier", p1: [0.25, 0.1], p2: [0.75, 0.9] });
    expect(segmentHandles(SEG, { ...a, segment: { kind: "Linear" } }, b, G2)).toBeNull();
  });
  it("places out (the left key's leaving side) and in (the right key's arriving side, un-mirrored) in time/value px space", () => {
    const h = segmentHandles(SEG, ...pair({ kind: "Bezier", p1: [0.25, 0.1], p2: [0.75, 0.9] }), G2)!;
    expect(h.out.x).toBeCloseTo(25, 6);  // 0.25 of 100px width
    expect(h.out.y).toBeCloseTo(90, 6);  // value 0.1 → y = (1-0.1)*100
    expect(h.in.x).toBeCloseTo(75, 6);
    expect(h.in.y).toBeCloseTo(10, 6);  // value 0.9 → y = (1-0.9)*100
  });
  it("carries each side's mode so an Auto side can be drawn greyed", () => {
    const [a, b] = pair({ kind: "Bezier", p1: [0.25, 0.1], p2: [0.75, 0.9] });
    const h = segmentHandles(SEG, { ...a, out: { ...a.out, mode: "Auto" } }, b, G2)!;
    expect(h.out.mode).toBe("Auto");
    expect(h.in.mode).toBe("Free");
  });
});

import {
  extrapolationSampleCount, sampleExtrapolation, samplesToPolyline, SEGMENT_SAMPLES,
} from "./curveGraph";
import { EXTRAPOLATION_SAMPLES_MAX, EXTRAPOLATION_SAMPLES_MIN } from "../../shared/tuning";

describe("extrapolation sampling", () => {
  const ramp: AnimTrack<number> = {
    mode: "Keyframed",
    value: pair({ kind: "Linear" }, 0, 10),
    extrapolate: { before: "Hold", after: "Loop" },
  };

  it("samples the real track through the engine, so the tail is the engine's extrapolation", () => {
    // 0 → 10 over 1 s, Loop after: at 1.5 s the cycle is halfway → 5; at exactly
    // 2 s it returns to the first value → 0 (the documented jump).
    const s = sampleExtrapolation(ramp, 1_000_000, 3_000_000, 0, 4);
    expect(s.map((p) => p.tUs)).toEqual([1_000_000, 1_500_000, 2_000_000, 2_500_000, 3_000_000]);
    expect(s.map((p) => p.v)).toEqual([10, 5, 0, 5, 0]);
  });
  it("meets the end key exactly and is empty over a non-positive span", () => {
    expect(sampleExtrapolation(ramp, 1_000_000, 3_000_000, 0, 2)[0]).toEqual({ tUs: 1_000_000, v: 10 });
    expect(sampleExtrapolation(ramp, 1_000_000, 1_000_000, 0, 8)).toEqual([]);
    expect(sampleExtrapolation(ramp, 2_000_000, 1_000_000, 0, 8)).toEqual([]);
  });
  it("carries the per-segment density over the tail's span, clamped", () => {
    // One 1 s segment; a 2 s tail is two segments' worth of samples.
    expect(extrapolationSampleCount(2_000_000, 1_000_000, 1)).toBe(2 * SEGMENT_SAMPLES);
    // Three keys over 2 s → 1 s per segment; a 500 ms tail is half a segment.
    expect(extrapolationSampleCount(500_000, 2_000_000, 2)).toBe(SEGMENT_SAMPLES / 2);
    expect(extrapolationSampleCount(1, 1_000_000, 1)).toBe(EXTRAPOLATION_SAMPLES_MIN);
    // One 1 s segment: a tail of k seconds asks for k · SEGMENT_SAMPLES.
    const secondsForSamples = (n: number) => Math.ceil(n / SEGMENT_SAMPLES) * 1_000_000;
    const reachesCap = secondsForSamples(EXTRAPOLATION_SAMPLES_MAX);
    expect(extrapolationSampleCount(reachesCap - 1_000_000, 1_000_000, 1)).toBeLessThan(EXTRAPOLATION_SAMPLES_MAX);
    expect(extrapolationSampleCount(reachesCap, 1_000_000, 1)).toBe(EXTRAPOLATION_SAMPLES_MAX);
    expect(extrapolationSampleCount(reachesCap * 1000, 1_000_000, 1)).toBe(EXTRAPOLATION_SAMPLES_MAX);
    expect(extrapolationSampleCount(1_000_000, 0, 1)).toBe(EXTRAPOLATION_SAMPLES_MIN);
  });
  it("maps samples into the same px space as the segments", () => {
    const pts = samplesToPolyline([{ tUs: 1_000_000, v: 10 }, { tUs: 2_000_000, v: 0 }], { ...G2, vmin: 0, vmax: 10 });
    expect(pts).toEqual([{ x: 100, y: 0 }, { x: 200, y: 100 }]);
  });
});

describe("computeValueRange — with the tails", () => {
  it("widens the range to hold the extra values a tail reaches", () => {
    const keys = pair({ kind: "Linear" }, 0, 1);
    const r = computeValueRange(keys, 0.1, 32, [3, -0.5]);
    expect(r.vmax).toBeCloseTo(3 + 3.5 * 0.1, 9);
    expect(r.vmin).toBeCloseTo(-0.5 - 3.5 * 0.1, 9);
  });
  it("is unchanged by extra values already inside the key range", () => {
    const keys = pair({ kind: "Linear" }, 0, 1);
    expect(computeValueRange(keys, 0.1, 32, [0.25, 0.75])).toEqual(computeValueRange(keys));
  });
});

import { handleDragToCoeff } from "./curveGraph";

describe("handleDragToCoeff", () => {
  const seg: Seg = { aTUs: 0, aVal: 0, bTUs: 1_000_000, bVal: 1 };
  const g: CurveGeom = { pxPerSec: 100, layerTStartUs: 0, height: 100, vmin: 0, vmax: 1 };
  const cur: [number, number, number, number] = [0.42, 0, 0.58, 1];

  it("maps pointer px to p1 coeff (x in segment-progress, y in value)", () => {
    // pointer at x=25px (=0.25 of the 100px wide segment), y=80px (=value 0.2)
    const next = handleDragToCoeff("p1", 25, 80, seg, g, cur);
    expect(next[0]).toBeCloseTo(0.25, 6);
    expect(next[1]).toBeCloseTo(0.2, 6);
    expect([next[2], next[3]]).toEqual([0.58, 1]); // p2 untouched
  });
  it("clamps x into [0,1] (keeps time monotone) but leaves y free (overshoot)", () => {
    const next = handleDragToCoeff("p2", 150, -20, seg, g, cur); // x past end, y above top
    expect(next[2]).toBe(1);             // clamped
    expect(next[3]).toBeCloseTo(1.2, 6); // value 1.2 → overshoot allowed
  });
  it("flat segment (Δv==0) locks y to the current coeff, x still moves", () => {
    const flatSeg: Seg = { aTUs: 0, aVal: 5, bTUs: 1_000_000, bVal: 5 };
    const next = handleDragToCoeff("p1", 50, 10, flatSeg, { ...g, vmin: 4, vmax: 6 }, cur);
    expect(next[0]).toBeCloseTo(0.5, 6); // x moved
    expect(next[1]).toBe(cur[1]);        // y unchanged (0)
  });
});

describe("valueAxis — one per row", () => {
  const ramp = (from: number, to: number, after: "Hold" | "Continue" = "Hold") => ({
    mode: "Keyframed" as const,
    extrapolate: { before: "Hold" as const, after },
    value: [
      { id: "a", t_us: 0, value: from, in: inIdentity(), out: outIdentity(), continuity: "Broken" as const, segment: { kind: "Linear" as const } },
      { id: "b", t_us: 1_000_000, value: to, in: inIdentity(), out: outIdentity(), continuity: "Broken" as const, segment: { kind: "Linear" as const } },
    ],
  });

  it("keeps a declared range while every curve stays within it", () => {
    expect(valueAxis([0, 1], [visibleCurve(ramp(0.2, 0.8), 1_000_000)])).toEqual(computeValueRange([], 0.1, 32, [0, 1]));
  });

  it("grows a declared range only as far as a curve leaves it", () => {
    expect(valueAxis([0, 1], [visibleCurve(ramp(0.5, 3), 1_000_000)])).toEqual(computeValueRange([], 0.1, 32, [0, 3]));
  });

  it("fits the union of every curve's shown extent when nothing is declared", () => {
    const axis = valueAxis(null, [visibleCurve(ramp(0, 10), 1_000_000), visibleCurve(ramp(100, 110), 1_000_000)]);
    expect(axis).toEqual(computeValueRange([], 0.1, 32, [0, 110]));
  });

  it("holds a Continue tail the row draws instead of letting it run off the lane", () => {
    // 0 → 1 over 1 s, Continue for 2 more seconds → the tail reaches 3.
    const axis = valueAxis(null, [visibleCurve(ramp(0, 1, "Continue"), 3_000_000)]);
    expect(axis.vmax).toBeGreaterThanOrEqual(3);
    expect(axis.vmin).toBeLessThanOrEqual(0);
  });

  it("falls back to 0–1 for a row with nothing to show", () => {
    expect(valueAxis(null, [])).toEqual({ vmin: 0, vmax: 1 });
  });
});
