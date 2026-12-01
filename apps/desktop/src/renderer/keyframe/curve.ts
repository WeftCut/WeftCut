// Pure helpers for the keyframe surfaces: which easings are splines, the
// per-segment glyph class, and the extrapolation marks' order, labels and
// classes. The preset gallery reads the canonical table (src/shared/easing.ts)
// directly — this module owns no preset data.
import type { Interpolation } from "../../shared/easing";
import type { Extrapolate, Segment } from "../../shared/keyframe";

/// The segment kinds whose curve IS a cubic spline — the only kinds with
/// draggable tangent handles. Procedural kinds (Elastic/Bounce) have no
/// coefficient representation; they render as a read-only sampled curve
/// (curveGraph.ts).
export type SplineInterpolation = Extract<Interpolation, { kind: "Hold" | "Linear" | "Bezier" }>;

export function isSplineInterp(i: Interpolation): i is SplineInterpolation {
  return i.kind === "Hold" || i.kind === "Linear" || i.kind === "Bezier";
}

/// Glyph modifier class for a keyframe's outgoing segment class — the NLE
/// convention (diamond = linear, square = hold, circle = eased) so the class
/// reads at a glance without opening the easing menu. "" keeps the base
/// .kf-diamond shape; shared by the collapsed in-clip row and the sub-lane
/// curve editor so both surfaces speak the same glyph language.
export function interpGlyphClass(kind: Segment["kind"]): "" | "kf-interp-hold" | "kf-interp-eased" {
  if (kind === "Hold") return "kf-interp-hold";
  if (kind === "Linear") return "";
  return "kf-interp-eased";
}

/// The read-only parameter-curve class: Elastic / Bounce have no tangent
/// representation, so the curve graph draws them sampled, tinted, without
/// handles.
export function isProceduralSegment(seg: Segment): boolean {
  return seg.kind === "Elastic" || seg.kind === "Bounce";
}

/// Menu order for the extrapolation modes — the record's own order, `Hold`
/// (the clamp) first.
export const EXTRAPOLATE_MODES: readonly Extrapolate[] = ["Hold", "Loop", "PingPong", "Offset", "Continue"];

/// One id per mode, shared by the i18n key (`keyframe.extrapolate_<id>`) and
/// the glyph class (`kf-extrap-<id>`) so the two never spell a mode two ways.
const EXTRAPOLATE_ID: Readonly<Record<Extrapolate, string>> = {
  Hold: "hold",
  Loop: "loop",
  PingPong: "ping_pong",
  Offset: "offset",
  Continue: "continue",
};

export function extrapolateLabelKey(mode: Extrapolate): string {
  return `keyframe.extrapolate_${EXTRAPOLATE_ID[mode]}`;
}

/// The mark drawn beside an end key whose side is not `Hold`: Loop cycles
/// back, PingPong swings both ways, Offset climbs on, Continue runs straight.
/// Hold draws nothing — the clamp is the default and needs no announcement.
const EXTRAPOLATE_GLYPH: Readonly<Record<Extrapolate, string>> = {
  Hold: "",
  Loop: "↻",
  PingPong: "↔",
  Offset: "⤴",
  Continue: "→",
};

export function extrapolateGlyph(mode: Extrapolate): string {
  return EXTRAPOLATE_GLYPH[mode];
}

/// Classes of the mark: the shared `.kf-extrap` plus the per-mode variant.
export function extrapolateClass(mode: Extrapolate): string {
  return `kf-extrap kf-extrap-${EXTRAPOLATE_ID[mode]}`;
}

/// The distance from an end key's centre to its extrapolation mark is
/// `UI_METRICS.timeline.keyframe.extrapGlyphGap`. No ghost diamonds are drawn
/// beyond the end key — the mark is the whole announcement.
