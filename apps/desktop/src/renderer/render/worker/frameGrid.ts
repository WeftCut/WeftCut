// The export's frame grid: which composition frame each output frame draws and
// how many output frames a range has. Both come from the `weftcut-eval` leaf
// (`renderer/frames.ts`), the grid the actor, the ruler and preview resolve.

import { frameIndexCeil, frameIndexFloor, timeUsAtFrame } from "../../frames";

export interface FrameRate { num: number; den: number }

/// Presentation time (µs) of frame `i` of a stream at this rate that starts at
/// `startUs`.
///
/// LANDMINE: the time comes from the frame index, never from `i` times a
/// rounded frame duration. At 30 fps `i * 33333` falls behind the grid until
/// it selects the previous frame.
export function frameTimeUs(
  startUs: number,
  i: number,
  fpsNum: number,
  fpsDen: number,
): number {
  return startUs + timeUsAtFrame(i, fpsNum, fpsDen);
}

export interface ExportGrid {
  /// Output frames in the range.
  count: number;
  /// The composition time output frame `i` draws: always a grid time.
  timeUs(i: number): number;
  /// Output frames that draw a composition time before `tUs`. Not capped at
  /// `count`.
  countBefore(tUs: number): number;
}

/// The grid of an export of `[startUs, endUs)`. Output frame `i` draws
/// composition frame `first + floor(i × compRate / outRate)`, where `first` is
/// the frame that holds `startUs`. A frame the range ends inside is drawn; the
/// frame it ends on is not.
///
/// LANDMINE: frames are chosen by index in exact integers, never by adding an
/// output time to `startUs`. Grid times are rounded to the microsecond, so
/// `startUs + timeUsAtFrame(i)` can land 1 µs before frame `first + i` and
/// select the frame before it: such a range repeats one frame and drops the
/// next, and counts one frame too many.
export function exportGrid(startUs: number, endUs: number, out: FrameRate, comp: FrameRate): ExportGrid {
  const first = frameIndexFloor(startUs, comp.num, comp.den);
  // Composition frames per output frame, stepNum / stepDen.
  const stepNum = BigInt(out.den) * BigInt(comp.num);
  const stepDen = BigInt(out.num) * BigInt(comp.den);
  const countBefore = (tUs: number): number => {
    const frames = frameIndexCeil(tUs, comp.num, comp.den) - first;
    return frames <= 0 ? 0 : Number((BigInt(frames) * stepDen + stepNum - 1n) / stepNum);
  };
  return {
    count: countBefore(endUs),
    timeUs: i => timeUsAtFrame(first + Number(BigInt(i) * stepNum / stepDen), comp.num, comp.den),
    countBefore,
  };
}
