import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EXTRAPOLATE_MODES, extrapolateClass, extrapolateLabelKey, interpGlyphClass,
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
  it("sits the mark clear of the sub-lane diamond inside a collapsed row", () => {
    const { extrapGlyphGap, sublaneHeight } = UI_METRICS.timeline.keyframe;
    // The glyph's side is the stylesheet's `--kf-diamond-size`, in `--ui-px`
    // like the gap; take the largest any sub-lane variant sets.
    const css = readFileSync(new URL("../styles/editor.css", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    const sides = [...css.matchAll(/\.kf-sublane-diamond\b[^{]*\{[^}]*--kf-diamond-size:\s*calc\(([\d.]+) \* var\(--ui-px\)\)/g)]
      .map(([, n]) => Number(n));
    expect(sides.length).toBeGreaterThan(0);
    // A 45°-rotated square reaches half its diagonal from its centre.
    expect(extrapGlyphGap).toBeGreaterThan((Math.max(...sides) * Math.SQRT2) / 2);
    expect(extrapGlyphGap).toBeLessThanOrEqual(sublaneHeight / 2);
  });
});
