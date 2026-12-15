import { describe, expect, it } from "vitest";
import { TIMELINE_OVERSCAN_PX, TIMELINE_SCROLL_QUANTUM_PX } from "../../shared/tuning";
import { indexSpans } from "./spanIndex";
import { paintedWindowPx, scrollBlockPx, timeWindow } from "./timelineWindow";

describe("timeline paint window", () => {
  it("includes a spanning clip but excludes neighbours that only touch its boundaries", () => {
    const left = TIMELINE_OVERSCAN_PX * 2;
    const width = 800;
    const { x0, x1 } = paintedWindowPx(left, width);
    const view = timeWindow(left, width, 100, []);
    const start = x0 * 10_000;
    const end = x1 * 10_000;
    const query = indexSpans([
      { id: "before", startUs: 0, endUs: start },
      { id: "left", startUs: 0, endUs: start + 1 },
      { id: "spanning", startUs: 0, endUs: end + 1 },
      { id: "right", startUs: end - 1, endUs: end + 1 },
      { id: "after", startUs: end, endUs: end + 1 },
    ]);
    expect(query(view)).toEqual([1, 2, 3]);
  });

  it("covers both visible edges at fractional zoom until the next scroll block", () => {
    const width = 813.5;
    const zoom = 73.25;
    for (const block of [0, 1, 100]) {
      const left = block * TIMELINE_SCROLL_QUANTUM_PX;
      const last = left + TIMELINE_SCROLL_QUANTUM_PX - 0.1;
      expect(scrollBlockPx(last)).toBe(left);
      const view = timeWindow(left, width, zoom, []);
      for (const px of [left, last + width]) {
        const t = Math.floor(px * 1_000_000 / zoom);
        expect(view.startUs).toBeLessThan(t + 1);
        expect(view.endUs).toBeGreaterThan(t);
      }
    }
  });
});
