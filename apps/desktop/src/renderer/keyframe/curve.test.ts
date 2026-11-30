import { describe, expect, it } from "vitest";
import {
  EXTRAPOLATE_MODES, extrapolateClass, extrapolateLabelKey, handleToCoeff,
  interpGlyphClass, interpToCoeffs,
} from "./curve";
import en from "../i18n/locales/en-US";
import { UI_METRICS } from "../settings/uiMetrics";

describe("interpGlyphClass", () => {
  it("codes the segment class the NLE way: square = Hold, bare diamond = Linear, circle = every eased class", () => {
    expect(interpGlyphClass("Hold")).toBe("kf-interp-hold");
    expect(interpGlyphClass("Linear")).toBe("");
    expect(interpGlyphClass("Spline")).toBe("kf-interp-eased");
    expect(interpGlyphClass("Elastic")).toBe("kf-interp-eased");
    expect(interpGlyphClass("Bounce")).toBe("kf-interp-eased");
  });
});

describe("extrapolation marks", () => {
  it("spells a mode one way in the class and the i18n key, and every key resolves", () => {
    for (const mode of EXTRAPOLATE_MODES) {
      const cls = extrapolateClass(mode);
      expect(cls.startsWith("kf-extrap kf-extrap-")).toBe(true);
      const id = cls.slice("kf-extrap kf-extrap-".length);
      expect(extrapolateLabelKey(mode)).toBe(`keyframe.extrapolate_${id}`);
      expect(typeof (en.keyframe as Record<string, unknown>)[`extrapolate_${id}`]).toBe("string");
    }
    expect(extrapolateClass("PingPong")).toBe("kf-extrap kf-extrap-ping_pong");
  });
  it("sits the mark clear of the 9px sub-lane diamond inside a collapsed row", () => {
    const { extrapGlyphGap, sublaneHeight } = UI_METRICS.timeline.keyframe;
    // A 45°-rotated square reaches half its diagonal from its centre.
    expect(extrapGlyphGap).toBeGreaterThan((9 * Math.SQRT2) / 2);
    expect(extrapGlyphGap).toBeLessThanOrEqual(sublaneHeight / 2);
  });
});

describe("interpToCoeffs (spline-only)", () => {
  it("maps Linear and Hold to the identity diagonal", () => {
    expect(interpToCoeffs({ kind: "Linear" })).toEqual([0, 0, 1, 1]);
    expect(interpToCoeffs({ kind: "Hold" })).toEqual([0, 0, 1, 1]);
  });
});

describe("handle↔coeff (unit square, y inverted, px box of size 100)", () => {
  it("clamps handle x into [0,1] but leaves y free", () => {
    // a handle dragged past the right edge clamps x=1; above the top → y>1
    expect(handleToCoeff(150, -20, 100)).toEqual([1, 1.2]);
    expect(handleToCoeff(-30, 50, 100)).toEqual([0, 0.5]);
  });
});
