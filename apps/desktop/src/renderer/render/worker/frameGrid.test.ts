import { describe, expect, it } from "vitest";
import { frameIndexFloor, timeUsAtFrame } from "../../frames";
import { exportGrid, frameTimeUs } from "./frameGrid";

describe("frameTimeUs", () => {
  // Regression pin: frame 2 is the first point where the floored `i*33333`
  // approximation diverges from the exact composition grid. Whether that
  // numeric difference changes source identity depends on the decoder's own
  // quantization; the composition timestamp itself must remain exact-rational.
  it("places frame 2 at 66667us, not the drifted 66666us (30fps)", () => {
    // The drifted 2 * round(1e6 / 30) gives 66666.
    expect(frameTimeUs(0, 2, 30, 1)).toBe(66667);
  });

  it("honors startUs offset and other fps", () => {
    expect(frameTimeUs(500_000, 0, 60, 1)).toBe(500_000);
    expect(frameTimeUs(0, 60, 60, 1)).toBe(1_000_000);
  });
});

const drawn = (startUs: number, endUs: number, out: [number, number], comp: [number, number]): number[] => {
  const rate = (r: [number, number]) => ({ num: r[0], den: r[1] });
  const grid = exportGrid(startUs, endUs, rate(out), rate(comp));
  return Array.from({ length: grid.count }, (_, i) => {
    const tUs = grid.timeUs(i);
    const frame = frameIndexFloor(tUs, comp[0], comp[1]);
    expect(timeUsAtFrame(frame, comp[0], comp[1]), "a drawn time is a grid time").toBe(tUs);
    return frame;
  });
};

describe("exportGrid", () => {
  const rates: [number, number][] = [[30, 1], [60, 1], [24, 1], [25, 1], [30000, 1001], [24000, 1001], [60000, 1001]];

  // Grid times are rounded to the microsecond. A range that starts on a frame
  // whose time rounded down must still draw each of its frames once.
  it.each(rates)("draws every frame of a range once, wherever it starts (%i/%i)", (num, den) => {
    for (let first = 0; first < 40; first++) {
      for (const length of [1, 2, 7, 31]) {
        const at = (frame: number) => timeUsAtFrame(frame, num, den);
        expect(drawn(at(first), at(first + length), [num, den], [num, den]), `${length} frames from ${first}`)
          .toEqual(Array.from({ length }, (_, i) => first + i));
      }
    }
  });

  it("includes the frame a range ends inside and excludes the frame it ends on", () => {
    expect(drawn(0, 10_000_000, [30, 1], [30, 1])).toHaveLength(300);
    expect(drawn(0, 9_966_668, [30, 1], [30, 1])).toHaveLength(300);
    expect(drawn(0, 9_966_667, [30, 1], [30, 1])).toHaveLength(299);
  });

  it("starts on the frame that holds a start between two frames", () => {
    expect(drawn(3_001_000, 3_100_000, [60, 1], [60, 1])).toEqual([180, 181, 182, 183, 184, 185]);
  });

  it("draws nothing for an empty or inverted range", () => {
    expect(drawn(1_000_000, 1_000_000, [30, 1], [30, 1])).toEqual([]);
    expect(drawn(2_000_000, 1_000_000, [30, 1], [30, 1])).toEqual([]);
  });

  // A lower output rate keeps the frame each output instant falls in, from
  // the range's first frame; a higher one repeats frames.
  it("steps by the exact ratio of the two rates from the range's first frame", () => {
    const at = (frame: number) => timeUsAtFrame(frame, 30, 1);
    expect(drawn(at(1), at(11), [24, 1], [30, 1])).toEqual([1, 2, 3, 4, 6, 7, 8, 9]);
    const fast = (frame: number) => timeUsAtFrame(frame, 60, 1);
    expect(drawn(fast(2), fast(8), [30, 1], [60, 1])).toEqual([2, 4, 6]);
    expect(drawn(at(1), at(4), [60, 1], [30, 1])).toEqual([1, 1, 2, 2, 3, 3]);
    const ntsc = (frame: number) => timeUsAtFrame(frame, 30000, 1001);
    expect(drawn(ntsc(2), ntsc(12), [24, 1], [30000, 1001])).toEqual([2, 3, 4, 5, 6, 8, 9, 10, 11]);
  });

  it("counts the output frames drawn before a composition time", () => {
    const at = (frame: number) => timeUsAtFrame(frame, 30, 1);
    const same = exportGrid(at(1), at(31), { num: 30, den: 1 }, { num: 30, den: 1 });
    expect([at(0), at(1), at(2), at(2) + 1, at(31), at(90)].map(t => same.countBefore(t))).toEqual([0, 0, 1, 2, 30, 89]);
    const lower = exportGrid(at(1), at(31), { num: 24, den: 1 }, { num: 30, den: 1 });
    // Output frames 0..3 draw frames 1..4, output frame 4 draws frame 6.
    expect([at(5), at(6), at(7)].map(t => lower.countBefore(t))).toEqual([4, 4, 5]);
  });
});
