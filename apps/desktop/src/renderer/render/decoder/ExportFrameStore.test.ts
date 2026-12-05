import { describe, expect, it, vi } from "vitest";
import { ExportFrameStore } from "./ExportDecoderPool";
import type { TenBitFrame } from "./tenBitFrame";
import { frameTimeUs } from "../worker/frameGrid";

// ExportFrameStore.push reads only `timestamp` + `duration` and calls `close()`
// on eviction, so a plain stub stands in for a real VideoFrame in node/vitest.
function fakeFrame(ptsUs: number, durationUs: number): VideoFrame {
  return {
    timestamp: ptsUs,
    duration: durationUs,
    close: () => {},
  } as unknown as VideoFrame;
}

/// CPU-plane stub shares the timestamp/duration/close contract.
function fakeTenBitFrame(ptsUs: number, durationUs: number, byteLength: number): TenBitFrame {
  return {
    kind: "p10",
    data: { byteLength },
    timestamp: ptsUs,
    duration: durationUs,
    close: () => {},
  } as unknown as TenBitFrame;
}

/// How a wait has settled so far, read without awaiting it: a wait that never
/// settles is a failed assertion, not a test timeout.
function settleState(wait: Promise<void>): { state: "pending" | "resolved" | "rejected"; reason?: string } {
  const outcome: { state: "pending" | "resolved" | "rejected"; reason?: string } = { state: "pending" };
  wait.then(
    () => { outcome.state = "resolved"; },
    (e: unknown) => {
      outcome.state = "rejected";
      outcome.reason = e instanceof Error ? e.message : String(e);
    },
  );
  return outcome;
}

/// Let queued promise reactions run: the store settles waits synchronously,
/// so their handlers are a microtask or two behind.
async function flushTasks(): Promise<void> {
  for (let i = 0; i < 3; i++) await Promise.resolve();
}

describe("ExportFrameStore.waitForPts", () => {
  it("returns the selected frame together with its presentation identity", () => {
    const store = new ExportFrameStore();
    const first = fakeFrame(0, 33_333);
    const second = fakeFrame(33_333, 33_334);
    store.push(first);
    store.push(second);

    expect(store.selectFrame(50_000)).toEqual({
      frame: second,
      ptsUs: 33_333,
      durationUs: 33_334,
    });
  });

  // Regression: the export wedged at frame 0 ("stuck at 0%") whenever a
  // DirectExport source's decoder PTS grid drifted off the integer output grid.
  //
  // Reproduction: a decoder emits frames at 0, 33333, 66666, 100000 … (an
  // occasional 33334 step), every frame stamped duration 33333. A quantized
  // target at 99999 lands in the gap [99999, 100000) between intervals.
  // Strict interval containment therefore never matches; eviction must also
  // retain the lower neighbour so readiness cannot turn into a future-frame
  // selection.
  //
  // With the fix, `waitForPts` resolves once a strictly-later frame is present
  // (the target frame is then final; `frameAt` selects greatest PTS <= target).
  it("resolves when the target falls in a PTS-grid gap after eviction (AV1 export-deadlock regression)", async () => {
    const store = new ExportFrameStore();
    store.push(fakeFrame(0, 33333));
    store.push(fakeFrame(33333, 33333));
    store.push(fakeFrame(66666, 33333));
    store.push(fakeFrame(100000, 33333));

    // Consumer evicts after compositing frame i=2 (cutoff = the next output
    // target, 99999). The immediate lower neighbour at 66666 MUST survive:
    // target 99999 is in a quantization gap, and frame identity is defined as
    // the greatest presentation PTS <= target.
    store.evictBefore(99999);
    expect(store.firstPtsUs()).toBe(66666);

    // i=3 target (3 × 33333) sits in the [99999, 100000) gap. Pre-fix this never
    // resolves → the test would time out. Once frame 100000 is present the
    // target is final, but frameAt must select its retained lower neighbour,
    // never the future frame.
    await expect(store.waitForPts(99999)).resolves.toBeUndefined();
    expect(store.frameAt(99999)?.timestamp).toBe(66666);
  });

  it("resolves a pending wait once a strictly-later frame arrives", async () => {
    const store = new ExportFrameStore();
    let resolved = false;
    const waited = store.waitForPts(50000).then(() => {
      resolved = true;
    });

    // pts 0 is before the target and doesn't cover it → still waiting.
    store.push(fakeFrame(0, 33333));
    await Promise.resolve();
    expect(resolved).toBe(false);

    // A frame past the target arrives → the frame for 50000 is now final.
    store.push(fakeFrame(66666, 33333));
    await waited;
    expect(resolved).toBe(true);
  });

  it("resolves without a later frame when the exact target PTS is already held", async () => {
    const store = new ExportFrameStore();
    store.push(fakeFrame(0, 33333));
    await expect(store.waitForPts(0)).resolves.toBeUndefined();
  });

  it("waits for a later PTS before finalizing a non-exact target despite overlapping duration", async () => {
    const store = new ExportFrameStore();
    let resolved = false;
    const waited = store.waitForPts(50_000).then(() => {
      resolved = true;
    });

    // Duration claims frame 0 covers the target, but a newer presentation PTS
    // at 33,333 can still arrive and become the correct identity.
    store.push(fakeFrame(0, 100_000));
    await Promise.resolve();
    expect(resolved).toBe(false);

    store.push(fakeFrame(33_333, 100_000));
    await Promise.resolve();
    expect(resolved).toBe(false);

    // A strictly later PTS proves no future presentation-ordered frame can be
    // a better match at or before 50,000.
    store.push(fakeFrame(66_666, 33_333));
    await waited;
    expect(store.frameAt(50_000)?.timestamp).toBe(33_333);
  });

  // Regression: long-GOP DirectExport DEADLOCK. When a chunk needs frames far
  // ahead of a keyframe, the decoder re-decodes a long run from the GOP key.
  // Those decoded-but-unconsumed frames pile into the ring while the consumer
  // is parked in `waitForPts(targetAhead)`, exhausting the WebCodecs VideoFrame
  // pool (~13 HW slots) so the decoder stalls — and the per-frame `evictBefore`
  // that frees the pool only runs AFTER the await resolves → circular deadlock
  // (observed: export frozen at frame 250 = the 2nd x264 GOP key).
  //
  // Fix: `push()` frees slots behind the lowest pending waiter (keeping the
  // immediate lower neighbour for the PTS-drift case above), so the producer
  // can always make forward progress while a consumer waits.
  it("frees pool slots behind a pending waiter during a long re-decode", async () => {
    const store = new ExportFrameStore();
    const closed: number[] = [];
    const frame = (pts: number) =>
      ({ timestamp: pts, duration: 33333, close: () => closed.push(pts) }) as unknown as VideoFrame;

    // Consumer parks waiting for a far-ahead source frame (≈ frame 250).
    let resolved = false;
    const target = 250 * 33333; // 8333250
    const waited = store.waitForPts(target).then(() => {
      resolved = true;
    });

    // Decoder re-decodes from the GOP key: push frames 0..200, all far below
    // the target. Without freeing-behind-the-waiter these all pile up (the real
    // decoder's pool then exhausts and stalls).
    for (let i = 0; i <= 200; i++) store.push(frame(i * 33333));
    await Promise.resolve();

    expect(resolved).toBe(false); // target not yet covered → still waiting
    // Ring stayed bounded: the passed frames behind the waiter were freed,
    // leaving only the immediate lower neighbour (+ at most one).
    expect(store.size()).toBeLessThanOrEqual(2);
    expect(closed.length).toBeGreaterThanOrEqual(199);

    // Decoder reaches a frame covering the target → the parked waiter resolves.
    store.push(frame(target));
    await waited;
    expect(resolved).toBe(true);
  });

  // The deadlock's real shape: frames pile up DURING a chunk's decodeRange
  // dispatch — BEFORE the encode loop parks on any waiter — so the pool is
  // already full (decoder stalled, no more `push` callbacks) by the time the
  // consumer calls `waitForPts`. Freeing only in `push` can't help then (push
  // isn't being called). `waitForPts` must free behind the new waiter itself to
  // KICK the stalled decoder; `push` then sustains the flow.
  it("frees already-piled frames when a consumer starts waiting (kick a stalled decoder)", async () => {
    const store = new ExportFrameStore();
    const closed: number[] = [];
    const frame = (pts: number) =>
      ({ timestamp: pts, duration: 33333, close: () => closed.push(pts) }) as unknown as VideoFrame;

    // Decoder piled frames 0..15 with NO waiter yet (mid-dispatch). Nothing is
    // freed because there's no pending waiter to free behind.
    for (let i = 0; i <= 15; i++) store.push(frame(i * 33333));
    expect(store.size()).toBe(16);

    // Consumer now parks waiting for a far-ahead frame. The piled frames are
    // behind it and the (real) decoder is stalled — they MUST be freed now.
    void store.waitForPts(250 * 33333);
    expect(store.size()).toBeLessThanOrEqual(2);
    expect(closed.length).toBeGreaterThanOrEqual(14);
  });
});

describe("ExportFrameStore frame identity", () => {
  it("finalizes a quantized target when its decode range is complete", async () => {
    const store = new ExportFrameStore();
    store.push(fakeFrame(1_966_666, 33_333));

    let settled = false;
    const waited = store.waitForPts(1_966_667).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    store.completeRange(0, 1_999_999);
    await waited;
    expect(store.frameAt(1_966_667)?.timestamp).toBe(1_966_666);
  });

  it("selects the greatest presentation PTS at or before the target even when durations overlap", () => {
    const store = new ExportFrameStore();
    store.push(fakeFrame(0, 100_000));
    store.push(fakeFrame(33_333, 33_333));

    expect(store.frameAt(50_000)?.timestamp).toBe(33_333);
  });

  it.each([
    [24, 1],
    [25, 1],
    [30, 1],
    [50, 1],
    [60, 1],
    [30_000, 1_001],
    [60_000, 1_001],
  ] as const)(
    "keeps 300 logical frames aligned at %i/%i fps across wait/select/evict",
    async (fpsNum, fpsDen) => {
      const store = new ExportFrameStore();
      const frameCount = 300;
      // `Math.trunc` (not the grid's half-up round) is deliberate: these are
      // synthesized DEMUXER PTS, and a real demuxer truncates. The test's point
      // is that the store still selects the right frame when the container PTS
      // sits below the composition-grid target `frameTimeUs` asks for.
      const durationUs = Math.trunc((1_000_000 * fpsDen) / fpsNum);
      const sourcePtsUs = (i: number): number =>
        Math.trunc((i * 1_000_000 * fpsDen) / fpsNum);

      for (let i = 0; i < frameCount; i++) {
        store.push(fakeFrame(sourcePtsUs(i), durationUs));
      }
      store.finishEosDrain();

      for (let i = 0; i < frameCount; i++) {
        const targetUs = frameTimeUs(0, i, fpsNum, fpsDen);
        await expect(store.waitForPts(targetUs)).resolves.toBeUndefined();
        expect(store.frameAt(targetUs)?.timestamp).toBe(sourcePtsUs(i));

        if (i + 1 < frameCount) {
          store.evictBefore(frameTimeUs(0, i + 1, fpsNum, fpsDen));
        }
      }

      store.dispose();
    },
  );

  it("a range between two frames settles on the frame before it, sent ahead of the range's Mark", async () => {
    // A native session answers a range inside the gap between two frames'
    // intervals with the frame before the gap (its PTS is below the range).
    // That frame alone does not settle the wait: a frame at or before the
    // target may still follow, until the range's Mark proves none does.
    const store = new ExportFrameStore();
    store.push(fakeFrame(33_333, 33_333));
    const outcome = settleState(store.waitForPts(66_666));
    await flushTasks();
    expect(outcome.state).toBe("pending");
    store.completeRange(66_666, 66_666);
    await flushTasks();
    expect(outcome.state).toBe("resolved");
    expect(store.selectFrame(66_666)?.ptsUs).toBe(33_333);
  });

  it("keeps order and frees each frame once when a range's first frame starts before it", async () => {
    // Two adjacent ranges as the native session answers them: the first opens
    // with the frame before its start, the second gets only its own frame
    // (the consumer still holds the first range's last). The consumer loop
    // is the export Worker's: wait, select, evict below the next target.
    const store = new ExportFrameStore();
    const closed: number[] = [];
    const frame = (pts: number) =>
      ({ timestamp: pts, duration: 33_333, close: () => closed.push(pts) }) as unknown as VideoFrame;
    const selected: number[] = [];
    const consume = async (targets: number[], cutoffAfter: number) => {
      for (const [i, t] of targets.entries()) {
        await store.waitForPts(t);
        selected.push(store.selectFrame(t)!.ptsUs);
        store.evictBefore(targets[i + 1] ?? cutoffAfter);
      }
    };

    for (const pts of [33_333, 66_667, 100_000]) store.push(frame(pts));
    store.completeRange(66_666, 100_000);
    await consume([66_666, 66_667, 100_000], 100_001);

    store.push(frame(133_333));
    store.completeRange(100_001, 133_333);
    await consume([100_001, 133_333], 133_334);

    expect(selected).toEqual([33_333, 66_667, 100_000, 100_000, 133_333]);
    expect(closed).toEqual([33_333, 66_667, 100_000]);
    expect(store.size()).toBe(1);
  });

  it("keeps the 30 fps tail quantization distinct from a whole-frame offset", async () => {
    const store = new ExportFrameStore();
    store.push(fakeFrame(9_966_666, 33_333)); // logical frame 299
    store.push(fakeFrame(10_000_000, 33_333)); // proof frame strictly after target

    const targetUs = frameTimeUs(0, 299, 30, 1);
    expect(targetUs).toBe(9_966_667);
    await expect(store.waitForPts(targetUs)).resolves.toBeUndefined();
    expect(store.frameAt(targetUs)?.timestamp).toBe(9_966_666);
  });
});

// EOS finalization — the ring-side half of the export tail-deadlock fix. Once
// the source hits end-of-stream the ring goes through two phases:
//
//   beginEosDrain()  — the EOS flush was ISSUED. Frames are still arriving, so
//                      the final clamp is not active. The universal eviction
//                      invariant already retains the greatest lower neighbour.
//   finishEosDrain() — the flush COMPLETED: no frame will EVER arrive again.
//                      Any wait target is now final — resolve with the same PTS
//                      identity rule instead of parking forever.
//
// The clamp must NOT activate at issue time: during the drain the real frame
// for a target may still be on its way, and clamping early would composite a
// stale frame (silent dup-frame corruption across the export tail).
describe("ExportFrameStore EOS finalization", () => {
  it("finishEosDrain resolves a parked tail waiter by clamping to the last held frame", async () => {
    const store = new ExportFrameStore();
    let resolved = false;
    const waited = store.waitForPts(212_166_667).then(() => {
      resolved = true;
    });

    // The true-last source frame arrives; it doesn't cover the target (the
    // composition grid overhangs the video track) → still parked.
    store.push(fakeFrame(212_046_000, 33_333));
    await Promise.resolve();
    expect(resolved).toBe(false);

    // Decoder reports fully drained → the target is final, clamp.
    store.finishEosDrain();
    await waited;
    expect(store.frameAt(212_166_667)).not.toBeNull();
  });

  it("resolves new tail waits immediately once ended while a frame is held", async () => {
    const store = new ExportFrameStore();
    store.push(fakeFrame(100_000, 33_333));
    store.finishEosDrain();
    await expect(store.waitForPts(999_999)).resolves.toBeUndefined();
    expect(store.frameAt(999_999)).not.toBeNull();
  });

  it("keeps the last entry during the EOS drain so the clamp target survives eviction", () => {
    const store = new ExportFrameStore();
    const closed: number[] = [];
    const frame = (pts: number) =>
      ({ timestamp: pts, duration: 33_333, close: () => closed.push(pts) }) as unknown as VideoFrame;
    store.push(frame(100_000));
    store.push(frame(133_333));
    store.beginEosDrain();
    // Per-frame evict with a cutoff past EVERYTHING (grid overhang): the last
    // entry must survive as the future clamp target.
    store.evictBefore(1_000_000);
    expect(store.size()).toBe(1);
    expect(closed).toEqual([100_000]);
  });

  it("clearEosDrain re-arms real waiting after a re-seek", async () => {
    const store = new ExportFrameStore();
    store.push(fakeFrame(0, 33_333));
    store.beginEosDrain();
    store.finishEosDrain();
    // A backward clip-reuse jump rebuilds the decoder: new frames CAN arrive
    // again, so finalized clamping must deactivate...
    store.clearEosDrain();
    let resolved = false;
    const waited = store.waitForPts(500_000).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    // ...and eviction keeps the immediate lower neighbour needed to resolve
    // the re-decoded target deterministically. It is replaced as newer lower
    // PTS frames arrive, instead of being discarded before the next wait.
    store.evictBefore(1_000_000);
    expect(store.size()).toBe(1);
    // The re-decoded later frame is what releases the parked wait.
    store.push(fakeFrame(533_333, 33_333));
    await waited;
    expect(resolved).toBe(true);
  });

  it("fails a wait issued after the source drained with no frame, instead of parking it", async () => {
    // The order the export meets it in: the range's End and Mark arrive, then
    // the consumer asks for its first frame.
    const store = new ExportFrameStore();
    store.completeRange(10_500_000, 11_000_000);
    store.finishEosDrain();
    const outcome = settleState(store.waitForPts(10_500_000));
    await flushTasks();
    expect(outcome.state).toBe("rejected");
    expect(outcome.reason).toMatch(/no decodable video frame/);
  });

  it("fails a parked wait when the source drains with no frame", async () => {
    const store = new ExportFrameStore();
    const outcome = settleState(store.waitForPts(10_500_000));
    await flushTasks();
    expect(outcome.state, "nothing has ended yet").toBe("pending");
    store.finishEosDrain();
    await flushTasks();
    expect(outcome.state).toBe("rejected");
    expect(outcome.reason).toMatch(/no decodable video frame/);
  });

  it("waits again after a re-seek: a drained empty source is not a lasting failure", async () => {
    const store = new ExportFrameStore();
    store.finishEosDrain();
    const failed = settleState(store.waitForPts(500_000));
    await flushTasks();
    expect(failed.state).toBe("rejected");
    // A backward clip-reuse jump re-seeks: frames can arrive again.
    store.clearEosDrain();
    const outcome = settleState(store.waitForPts(500_000));
    await flushTasks();
    expect(outcome.state).toBe("pending");
    store.push(fakeFrame(533_333, 33_333));
    await flushTasks();
    expect(outcome.state).toBe("resolved");
  });

  it("clearEosDrain invalidates range completion from the previous decode generation", async () => {
    const store = new ExportFrameStore();
    store.push(fakeFrame(0, 33_333));
    store.completeRange(0, 500_000);
    await expect(store.waitForPts(100_000)).resolves.toBeUndefined();

    store.clearEosDrain();
    let settled = false;
    void store.waitForPts(100_000).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
  });
});

// TenBitFrame integration — the ring only reads timestamp/duration/close, so a
// TenBitFrame-shaped object (CPU planes, no VideoFrame pool slot) integrates
// without any ring changes.
describe("ExportFrameStore TenBitFrame integration", () => {
  it("accepts a TenBitFrame: containsPts, waitForPts, and evictBefore all work", async () => {
    const closeFn = vi.fn();
    const tb: TenBitFrame = {
      kind: "p10",
      width: 1920,
      height: 1080,
      data: new Uint8Array(0),
      yOffset: 0,
      uOffset: 0,
      vOffset: 0,
      colorSpace: null,
      timestamp: 0,
      duration: 33333,
      close: closeFn,
    };

    const next = fakeTenBitFrame(33_333, 33_333, 0);
    const store = new ExportFrameStore();
    // push accepts the widened union (TenBitFrame carries timestamp/duration/close)
    store.push(tb);
    store.push(next);

    expect(store.containsPts(10)).toBe(true);
    await expect(store.waitForPts(10)).resolves.toBeUndefined();

    store.evictBefore(40000);
    expect(store.size()).toBe(1);
    expect(store.firstPtsUs()).toBe(33_333);
    expect(closeFn).toHaveBeenCalledTimes(1);
  });
});

describe("ExportFrameStore.fail", () => {
  it("rejects a parked waitForPts waiter immediately", async () => {
    const store = new ExportFrameStore();
    const waitP = store.waitForPts(50_000);
    store.fail("copyTo exploded");
    await expect(waitP).rejects.toThrow("copyTo exploded");
  });

  it("rejects future waitForPts calls without parking", async () => {
    const store = new ExportFrameStore();
    store.fail("copyTo exploded");
    await expect(store.waitForPts(0)).rejects.toThrow("copyTo exploded");
  });

  it("is idempotent — second fail does not change the failure reason", () => {
    const store = new ExportFrameStore();
    store.fail("first");
    store.fail("second");
    // The rejection carries the first reason.
    return expect(store.waitForPts(0)).rejects.toThrow("first");
  });

  it("rejects a parked consumer on disposal and closes held frames", async () => {
    const store = new ExportFrameStore();
    const close = vi.fn();
    store.push({ ...fakeFrame(0, 33_333), close });
    const pending = expect(store.waitForPts(100_000)).rejects.toThrow('disposed');
    store.dispose();
    await pending;
    expect(close).toHaveBeenCalledOnce();
    expect(store.residentFrames).toBe(0);
  });
});
