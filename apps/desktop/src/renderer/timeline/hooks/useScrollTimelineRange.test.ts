import { describe, expect, it } from "vitest";
import { scrollRangeCssPx } from "./useScrollTimelineRange";

describe("scrollRangeCssPx", () => {
  it("is a whole number of device pixels at any ratio", () => {
    for (const dpr of [1, 1.25, 1.5, 1.75, 2, 3]) {
      const range = scrollRangeCssPx(1734.237, 618.811, dpr);
      expect(range * dpr).toBeCloseTo(Math.round(range * dpr), 9);
    }
  });

  it("snaps each width on its own, not their difference", () => {
    // 1000.3 − 600.6 is 399.7 CSS px, but at 1.25x the widths snap to 1250
    // and 751 device px: 399.2.
    expect(scrollRangeCssPx(1000.7, 600, 1.5)).toBeCloseTo((1501 - 900) / 1.5, 9);
    expect(scrollRangeCssPx(1000.3, 600.6, 1.25)).toBeCloseTo((1250 - 751) / 1.25, 9);
  });

  it("rounds a width of exactly half a device pixel up, though its float reads just under", () => {
    // Layout holds 773.5 device px; at 1.25x the box reports it as a float
    // a hair under 618.8 CSS px.
    const viewport = Math.fround(773.5 / 1.25);
    expect(viewport * 1.25).toBeLessThan(773.5);
    expect(scrollRangeCssPx(1734.24, viewport, 1.25)).toBeCloseTo((2168 - 774) / 1.25, 9);
  });

  it("is zero when the content fits the viewport", () => {
    expect(scrollRangeCssPx(500, 600.4, 1)).toBe(0);
    expect(scrollRangeCssPx(600.2, 600.2, 2)).toBe(0);
  });
});
