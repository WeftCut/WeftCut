import { describe, expect, it } from "vitest";
import { RecordingGrid, type SlotRange } from "./recordingGrid";

/// Every slot a grid hands out, in the order it hands them out.
function record(grid: RecordingGrid, events: Array<["arrive" | "settle", number]>) {
  const slots: number[] = [];
  const pictures: number[] = [];
  const push = (range: SlotRange | null) => {
    if (!range) return;
    for (let s = range[0]; s <= range[1]; s++) slots.push(s);
  };
  for (const [kind, t] of events) {
    if (kind === "settle") {
      push(grid.settle(t));
      continue;
    }
    const { repeat, slot } = grid.arrive(t);
    push(repeat);
    if (slot !== null) {
      slots.push(slot);
      pictures.push(slot);
    }
  }
  return { slots, pictures };
}

// Deterministic pseudo-random arrival times.
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("RecordingGrid", () => {
  it("hands out every slot once, in order, whatever the arrival times", () => {
    for (const [num, den] of [[30, 1], [60, 1], [30000, 1001]] as const) {
      const rand = lcg(num);
      const grid = new RecordingGrid(num, den);
      const events: Array<["arrive" | "settle", number]> = [];
      let t = 5;
      for (let i = 0; i < 2000; i++) {
        // Bursts, on-grid runs and multi-second silences.
        const r = rand();
        t += r < 0.1 ? rand() * 3000 : r < 0.3 ? rand() * 2 : rand() * 40;
        events.push([rand() < 0.5 ? "arrive" : "settle", t]);
      }
      const { slots } = record(grid, events);
      expect(slots).toEqual(Array.from({ length: slots.length }, (_, i) => i));
      expect(grid.slots).toBe(slots.length);
    }
  });

  it("gives each frame its own slot when frames arrive within half a period of the grid", () => {
    const grid = new RecordingGrid(30, 1);
    const period = 1000 / 30;
    const rand = lcg(7);
    const events: Array<["arrive", number]> = [["arrive", 100]];
    for (let i = 1; i < 300; i++) events.push(["arrive", 100 + i * period + (rand() - 0.5) * period * 0.9]);
    const { slots, pictures } = record(grid, events);
    expect(pictures).toEqual(slots);
    expect(pictures).toHaveLength(300);
  });

  it("repeats the previous frame across a silence, then places the next frame on its own slot", () => {
    const grid = new RecordingGrid(30, 1);
    expect(grid.arrive(0)).toEqual({ repeat: null, slot: 0 });
    expect(grid.arrive(1000)).toEqual({ repeat: [1, 29], slot: 30 });
  });

  it("drops the second of two frames that fall in one slot", () => {
    const grid = new RecordingGrid(30, 1);
    grid.arrive(0);
    expect(grid.arrive(34).slot).toBe(1);
    expect(grid.arrive(36)).toEqual({ repeat: null, slot: null });
  });

  it("never settles a slot that a frame arriving later would take", () => {
    const rand = lcg(11);
    const period = 1000 / 60;
    for (let i = 0; i < 500; i++) {
      const grid = new RecordingGrid(60, 1);
      grid.arrive(0);
      const tick = rand() * 2000;
      grid.settle(tick);
      const settled = grid.slots;
      const late = grid.arrive(tick + rand() * period * 3);
      expect(late.slot, `frame after a tick at ${tick} ms keeps its slot`).not.toBeNull();
      expect(late.slot!).toBeGreaterThanOrEqual(settled);
    }
  });

  it("settles nothing before the first frame", () => {
    const grid = new RecordingGrid(30, 1);
    expect(grid.settle(5000)).toBeNull();
    expect(grid.slots).toBe(0);
  });

  it("holds as many slots as the elapsed time has periods, to within one", () => {
    const grid = new RecordingGrid(30000, 1001);
    const period = 1001 / 30;
    grid.arrive(0);
    for (const t of [10, 999, 60_000, 400_000]) {
      grid.settle(t);
      expect(Math.abs(grid.slots - t / period)).toBeLessThanOrEqual(1);
    }
  });

  it("leaves the paused time out: slots stay consecutive and none is claimed while paused", () => {
    const period = 1000 / 30;
    const grid = new RecordingGrid(30, 1);
    const before = record(grid, [["arrive", 0], ["arrive", period], ["settle", 10 * period]]);
    const atPause = grid.slots;
    grid.pause(10 * period);
    // A minute of pictures and timer ticks while paused.
    const during = record(grid, [["arrive", 20_000], ["settle", 40_000], ["arrive", 60_000]]);
    expect(during.slots).toEqual([]);
    expect(grid.slots).toBe(atPause);
    grid.resume(60_000 + 10 * period);
    const after = record(grid, [["settle", 60_000 + 12 * period], ["arrive", 60_000 + 20 * period]]);
    // The first slot after the pause follows the last one before it.
    expect([...before.slots, ...after.slots]).toEqual(Array.from({ length: grid.slots }, (_, i) => i));
    // 20 periods were recorded on either side of the pause, however long it lasted.
    expect(Math.abs(grid.slots - 20)).toBeLessThanOrEqual(1);
  });

  it("ends without new slots when stopped while paused", () => {
    const grid = new RecordingGrid(30, 1);
    record(grid, [["arrive", 0], ["settle", 500]]);
    const atPause = grid.slots;
    grid.pause(500);
    expect(grid.settle(90_000)).toBeNull();
    expect(grid.slots).toBe(atPause);
  });
});
