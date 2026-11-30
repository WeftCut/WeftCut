import { describe, expect, it } from "vitest";
import { exportFrameCount, frameTimeUs } from "./frameGrid";

describe("frameTimeUs", () => {
  // Regression pin: frame 2 is the first point where the floored `i*33333`
  // approximation diverges from the exact composition grid. Whether that
  // numeric difference changes source identity depends on the decoder's own
  // quantization; the composition timestamp itself must remain exact-rational.
  it("places frame 2 at 66667us, not the drifted 66666us (30fps)", () => {
    expect(frameTimeUs(0, 2, 30, 1)).toBe(66667);
    expect(2 * Math.round(1_000_000 / 30)).toBe(66666); // the old, wrong value
  });

  it("honors startUs offset and other fps", () => {
    expect(frameTimeUs(500_000, 0, 60, 1)).toBe(500_000);
    expect(frameTimeUs(0, 60, 60, 1)).toBe(1_000_000);
  });
});

describe("exportFrameCount", () => {
  // The core regression: a 300-frame 30fps clip is exactly 10_000_000us. The
  // old `ceil(10_000_000 / 33333)` returned 301 (the extra frame that forced a
  // duplicate); the predicate count returns 300.
  it("counts 300 frames for a 10s 30fps composition (not 301)", () => {
    expect(exportFrameCount(0, 10_000_000, 30, 1)).toBe(300);
    expect(Math.ceil(10_000_000 / Math.round(1_000_000 / 30))).toBe(301); // old, wrong
  });

  // Tail edge case: a non-frame-aligned trim range. `endUs`
  // strictly past frame 299's time (9_966_667) must INCLUDE frame 299; `endUs`
  // exactly at frame 299's time must EXCLUDE it (interval is half-open). A
  // round()-based count gets one of these wrong.
  it("handles non-frame-aligned trim ranges via the half-open predicate", () => {
    expect(frameTimeUs(0, 299, 30, 1)).toBe(9_966_667);
    expect(exportFrameCount(0, 9_966_668, 30, 1)).toBe(300); // 299's time < end → included
    expect(exportFrameCount(0, 9_966_667, 30, 1)).toBe(299); // 299's time == end → excluded
  });

  it("counts 0 for an empty or inverted range", () => {
    expect(exportFrameCount(1_000_000, 1_000_000, 30, 1)).toBe(0);
    expect(exportFrameCount(2_000_000, 1_000_000, 30, 1)).toBe(0);
  });
});
