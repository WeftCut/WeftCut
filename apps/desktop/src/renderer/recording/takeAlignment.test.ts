import { describe, expect, it } from "vitest";
import { alignTake, type TakeTiming } from "./takeAlignment";

const timing = (overrides: Partial<TakeTiming>): TakeTiming => ({
  destinationUs: 10_000_000, clockStartMs: 5_000, crossingMs: 5_000, outputLatencyMs: 0, inputLatencyMs: 0,
  fpsNum: 25, fpsDen: 1, ...overrides,
});

describe("where a take recorded against the playing timeline starts", () => {
  it("is the destination when playback crossed it as the clock started, with no latency", () => {
    expect(alignTake(timing({}))).toEqual({ tStartUs: 10_000_000, srcInUs: 0 });
  });

  it("is the destination when playback never reached it", () => {
    expect(alignTake(timing({ crossingMs: null, outputLatencyMs: 40, inputLatencyMs: 20 }))).toEqual({ tStartUs: 10_000_000, srcInUs: 0 });
  });

  it("moves by the clock's lead on the crossing: earlier when playback reached the destination late, later when early", () => {
    expect(alignTake(timing({ crossingMs: 5_200 }))).toEqual({ tStartUs: 9_800_000, srcInUs: 0 });
    expect(alignTake(timing({ crossingMs: 4_800 }))).toEqual({ tStartUs: 10_200_000, srcInUs: 0 });
  });

  it("moves earlier by the output and the input latency together", () => {
    expect(alignTake(timing({ outputLatencyMs: 120, inputLatencyMs: 40 }))).toEqual({ tStartUs: 9_840_000, srcInUs: 0 });
  });

  it("starts on the next frame and trims the part of a frame it passed, so the sound keeps its exact place", () => {
    // 10 s − 25 ms: between the 25 fps frames at 9.96 s and 10 s.
    const placed = alignTake(timing({ outputLatencyMs: 25 }));
    expect(placed).toEqual({ tStartUs: 10_000_000, srcInUs: 25_000 });
    expect(placed.tStartUs - placed.srcInUs, "the take's first sample stays at the aligned moment").toBe(9_975_000);
  });

  it("trims the head instead of starting before 0", () => {
    expect(alignTake(timing({ destinationUs: 0, crossingMs: 5_300, outputLatencyMs: 20 }))).toEqual({ tStartUs: 0, srcInUs: 320_000 });
  });

  it("starts at 0 untrimmed when the aligned start is exactly 0", () => {
    expect(alignTake(timing({ destinationUs: 100_000, outputLatencyMs: 100 }))).toEqual({ tStartUs: 0, srcInUs: 0 });
  });
});
