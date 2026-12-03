import { describe, expect, it } from "vitest";

import {
  CTRL_WHEEL_MAX_STEP_RATIO,
  ctrlWheelZoomRatio,
  PINCH_DELTA_PER_LN_SCALE,
} from "./ctrlWheelZoom";

describe("ctrlWheelZoomRatio", () => {
  // Pinch frames: a few pixels of travel each, well inside the cap.
  it.each([-12, -3, -0.5, 0, 0.5, 3, 12])(
    "inverts Chromium's pinch encoding for a frame of %s px",
    (deltaPx) => {
      expect(ctrlWheelZoomRatio(deltaPx)).toBe(Math.exp(-deltaPx / PINCH_DELTA_PER_LN_SCALE));
    },
  );

  it("holds a mouse notch to the step cap, in and out", () => {
    expect(ctrlWheelZoomRatio(-100)).toBe(CTRL_WHEEL_MAX_STEP_RATIO);
    expect(ctrlWheelZoomRatio(100)).toBe(1 / CTRL_WHEEL_MAX_STEP_RATIO);
    // A driver that batches a whole sweep into one delta gets no further.
    expect(ctrlWheelZoomRatio(-4000)).toBe(CTRL_WHEEL_MAX_STEP_RATIO);
    expect(ctrlWheelZoomRatio(4000)).toBe(1 / CTRL_WHEEL_MAX_STEP_RATIO);
  });

  it("reaches the cap at the travel the two constants set", () => {
    const capPx = PINCH_DELTA_PER_LN_SCALE * Math.log(CTRL_WHEEL_MAX_STEP_RATIO);
    expect(ctrlWheelZoomRatio(-(capPx - 1))).toBeLessThan(CTRL_WHEEL_MAX_STEP_RATIO);
    expect(ctrlWheelZoomRatio(-(capPx + 1))).toBe(CTRL_WHEEL_MAX_STEP_RATIO);
  });
});
