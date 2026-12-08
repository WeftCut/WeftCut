// Locks down `FrameRing.frameAt` / `containsPts` semantics — in
// particular that lookup works even when the source frame's duration
// was 0 at push time (WebCodecs lets implementations leave
// `VideoFrame.duration` null on output, and the producer side passes
// `frame.duration ?? 0` into the ring along with the snapshotted
// `ImageBitmap`).

import { beforeEach, describe, expect, it } from "vitest";

import { FrameRing } from "./FrameRing";
import {
  frameRingByteBudget,
  liveFrameRingCount,
  resetFrameRingBudgetForTest,
} from "./frameRingBudget";
import { nv12FrameFromBytes } from "./nv12Frame";
import { MIN_LOOKAHEAD_FRAMES } from "../../../shared/tuning";

// Rings register themselves against a SHARED byte budget, so a ring left
// undisposed by an earlier test would shrink every later ring's share and make
// the byte arm of `isLookaheadFull` fire where the test never intended it to.
// Reset the divisor per test rather than disposing 18 rings by hand.
beforeEach(() => {
  resetFrameRingBudgetForTest();
});

it("replaces overlapping transport output without retaining duplicate frame storage", () => {
  const ring = new FrameRing();
  let closed = 0;
  const original = {...makeBitmap(0), close: () => { closed++; }} as ImageBitmap;
  ring.push(original, 0, 33_333);
  ring.push(makeBitmap(33_333), 33_333, 33_333);
  const replacement = makeBitmap(0);
  ring.push(replacement, 0, 33_333);
  expect(ring.size()).toBe(2);
  expect(closed).toBe(1);
  expect(ring.frameAt(0)).toBe(replacement);
  expect(ring.retainedBytes).toBe(2 * 1920 * 1080 * 4);
  expect(ring.fate.pushed).toBe(ring.size() + ring.fate.evicted + ring.fate.flushed);
  ring.dispose();
});

/// Stub `ImageBitmap` carrying only the fields `FrameRing` and its
/// consumers touch. We tag each stub with `ptsUs` so the assertions
/// below can verify which entry's bitmap came back from `frameAt`.
interface BitmapStub extends ImageBitmap {
  ptsUs: number;
}

function makeBitmap(ptsUs: number): BitmapStub {
  return {
    width: 1920,
    height: 1080,
    close: () => undefined,
    ptsUs,
  } as unknown as BitmapStub;
}

function pushFrames(
  ring: FrameRing,
  count: number,
  durationUs: number,
  fpsHz = 60,
): void {
  const frameDurUs = Math.round(1_000_000 / fpsHz);
  for (let i = 0; i < count; i++) {
    const ptsUs = i * frameDurUs;
    ring.push(makeBitmap(ptsUs), ptsUs, durationUs);
  }
}

function ptsOf(frame: unknown): number | null {
  if (!frame) return null;
  return (frame as BitmapStub).ptsUs;
}

describe("FrameRing.frameAt", () => {
  it("returns the selected frame together with its presentation identity", () => {
    const ring = new FrameRing();
    const first = makeBitmap(0);
    const second = makeBitmap(33_333);
    ring.push(first, 0, 33_333);
    ring.push(second, 33_333, 33_334);

    expect(ring.selectFrame(50_000)).toEqual({
      frame: second,
      ptsUs: 33_333,
      durationUs: 33_334,
      final: false,
    });
  });

  it("returns the right frame for a 60 fps stream with duration metadata", () => {
    const ring = new FrameRing();
    pushFrames(ring, 33, 16667);
    // frame N covers [N*16667, (N+1)*16667). Asking exactly at PTS
    // and inside the interval should both return that frame.
    expect(ptsOf(ring.frameAt(0))).toBe(0);
    expect(ptsOf(ring.frameAt(8000))).toBe(0);
    expect(ptsOf(ring.frameAt(16667))).toBe(16667);
    expect(ptsOf(ring.frameAt(150003))).toBe(150003);
    expect(ptsOf(ring.frameAt(150010))).toBe(150003);
  });

  it("returns the right frame when source duration was null", () => {
    // Regression: prior implementation used `duration ||
    // POSITIVE_INFINITY` in the search predicate, returning the
    // wrong frame deterministically when duration was absent.
    const ring = new FrameRing();
    pushFrames(ring, 33, 0); // duration null
    expect(ptsOf(ring.frameAt(150003))).toBe(150003);
    expect(ptsOf(ring.frameAt(133336))).toBe(133336);
    expect(ptsOf(ring.frameAt(8 * 16667))).toBe(8 * 16667);
    expect(ptsOf(ring.frameAt(9 * 16667))).toBe(9 * 16667);
    expect(ptsOf(ring.frameAt(20 * 16667))).toBe(20 * 16667);
    expect(ptsOf(ring.frameAt(32 * 16667))).toBe(32 * 16667);
  });

  it("clamps before the first entry when the gap is within CTS-offset range", () => {
    // Real-world sources commonly have a first-frame CTS offset
    // (B-frame reorder, edit-list `-ss`) of one frame or so. The
    // ring clamps to the first entry in this case so the painter
    // shows something at the start of the timeline.
    const r = new FrameRing();
    r.push(makeBitmap(33333), 33333, 16667);
    r.push(makeBitmap(50000), 50000, 16667);
    expect(ptsOf(r.frameAt(0))).toBe(33333);
    expect(ptsOf(r.frameAt(20000))).toBe(33333);
  });

  it("returns null when tUs is far before the first entry", () => {
    // After lookbehind eviction, the ring's first entry can be a
    // long way ahead of a backward-seek target. Clamping to it
    // would visibly flash the wrong region while the decoder
    // rebuilds — return null instead so the painter holds the
    // previous frame.
    const r = new FrameRing();
    r.push(makeBitmap(1_000_000), 1_000_000, 16667);
    r.push(makeBitmap(1_016_667), 1_016_667, 16667);
    expect(r.frameAt(0)).toBeNull();
    expect(r.frameAt(500_000)).toBeNull();
    // The clamp reaches exactly 100 ms before the first entry and no further:
    // a gap of 100 ms still clamps, one microsecond more returns null.
    expect(ptsOf(r.frameAt(900_000))).toBe(1_000_000);
    expect(r.frameAt(899_999)).toBeNull();
    // Inside the threshold: clamp to first.
    expect(ptsOf(r.frameAt(950_000))).toBe(1_000_000);
  });

  it("answers a time past the last entry with the last frame while the ring is anchored there", () => {
    // Decode latency during playback: the newest decoded frame is the best
    // picture until the next one lands.
    const ring = new FrameRing();
    pushFrames(ring, 10, 16667);
    // last entry is frame 9 at 150003; 300 ms is past its interval.
    ring.setAnchor(300_000);
    expect(ptsOf(ring.frameAt(300_000))).toBe(9 * 16667);
  });

  it("does not answer a time past its anchor with a frame that does not cover it", () => {
    // A seek is composited before the ring is anchored to it (the scrub
    // coalescer anchors later). The ring's newest frame then belongs to the
    // pre-seek position: binding it would show a picture from neither the old
    // nor the new position.
    const ring = new FrameRing();
    pushFrames(ring, 16, 33_333, 30); // 0 … 500 ms
    ring.setAnchor(0);
    expect(ring.selectFrame(12_000_000)).toBeNull();
    expect(ring.selectFrame(900_000)).toBeNull();
    expect(ring.fate.serveMissGap).toBe(2);
    // A frame that covers the time still answers.
    expect(ptsOf(ring.frameAt(250_000))).toBe(7 * 33_333);
    // Anchored there, the newest frame is the picture until the next lands.
    ring.setAnchor(900_000);
    expect(ptsOf(ring.frameAt(900_000))).toBe(15 * 33_333);
  });

  it("returns null on an empty ring", () => {
    const ring = new FrameRing();
    expect(ring.frameAt(0)).toBeNull();
  });
});

describe("FrameRing.push", () => {
  it("still sorts out-of-order pushes (B-frame / async-bitmap races)", () => {
    // Slow path: push frame 2 before frame 1 (mimics async
    // `createImageBitmap` resolves landing out of order). The
    // safety-net sort must still kick in so `frameAt` returns the
    // correct frame.
    const r = new FrameRing();
    r.push(makeBitmap(0), 0, 16667);
    r.push(makeBitmap(2 * 16667), 2 * 16667, 16667);
    r.push(makeBitmap(1 * 16667), 1 * 16667, 16667);
    expect(ptsOf(r.frameAt(0))).toBe(0);
    expect(ptsOf(r.frameAt(1 * 16667))).toBe(1 * 16667);
    expect(ptsOf(r.frameAt(2 * 16667))).toBe(2 * 16667);
  });

  it("carries NativeNv12Frames (native SW preview lane) through lookup and eviction", () => {
    // The ring must treat CPU-plane frames exactly like bitmaps via the
    // shared close() — the native SW preview rings these so they convert in
    // Nv12Ingest, never through createImageBitmap (nv12Frame.ts).
    const r = new FrameRing();
    const frames = [0, 1, 2].map((i) =>
      nv12FrameFromBytes({
        data: new Uint8Array(2 * 2 + 2),
        width: 2,
        height: 2,
        timestamp: i * 16667,
        duration: 16667,
        colorSpace: { matrix: "bt709" },
      }),
    );
    for (const f of frames) r.push(f, f.timestamp, 16667);
    expect(r.frameAt(16667)).toBe(frames[1]);
    // Evict what a far-forward anchor leaves behind; the no-op close must not throw.
    r.setAnchor(10_000_000);
    expect(r.fate.evicted).toBe(2);
    expect(r.frameAt(16667)).toBeNull();
  });
});

// The frame for a time t is the stream's frame with the greatest PTS at or
// before t; past the stream's last frame that is the last frame, however the
// playhead got there (docs/preview.md § Decode). Fixture: 30 fps, 300 frames,
// the last (299) at 9_966_667 and ending at 10 s.
describe("FrameRing past its newest frame", () => {
  const FRAME = 33_333;
  const at = (k: number): number => Math.round((k * 1_000_000) / 30);
  const LAST = 299;

  it("keeps its newest frame when the anchor walks more than the lookbehind past it, and only that frame", () => {
    const ring = new FrameRing();
    for (const k of [297, 298, LAST]) ring.push(makeBitmap(at(k)), at(k), FRAME);
    ring.setAnchor(10_730_000);
    expect(ring.size()).toBe(1);
    expect(ring.lastPtsUs()).toBe(at(LAST));
    expect(ring.fate.evicted).toBe(2);
  });

  it("serves a frame left behind the window once its producer reports the stream ends on it", () => {
    const ring = new FrameRing();
    for (const k of [297, 298, LAST]) ring.push(makeBitmap(at(k)), at(k), FRAME);
    ring.setAnchor(10_730_000);
    expect(ring.selectFrame(10_730_000)).toBeNull();
    ring.markStreamEnd(at(LAST));
    expect(ring.selectFrame(10_730_000)?.ptsUs).toBe(at(LAST));
    ring.setAnchor(12_000_000);
    expect(ring.selectFrame(12_000_000)?.ptsUs).toBe(at(LAST));
  });

  it("does not serve a frame a seek left behind the window: it belongs to the old position", () => {
    // Cold seek from 2 s to 12 s. Frame 75 (2.5 s) is the ring's newest; it
    // is neither the frame for 12 s nor the stream's last.
    const ring = new FrameRing();
    for (let k = 60; k <= 75; k++) ring.push(makeBitmap(at(k)), at(k), FRAME);
    ring.setAnchor(12_000_000);
    expect(ring.size()).toBe(1);
    expect(ring.selectFrame(12_000_000)).toBeNull();
    expect(ring.frameAt(12_000_000)).toBeNull();
    expect(ring.fate.serveMissGap).toBe(1);
  });

  it("holds the session's answer that arrives behind the window, and serves it once the stream's end is reported", () => {
    // A session asked for a target past the end answers with the last frame,
    // then reports the end.
    const ring = new FrameRing();
    for (let k = 60; k <= 75; k++) ring.push(makeBitmap(at(k)), at(k), FRAME);
    ring.setAnchor(12_000_000);
    ring.push(makeBitmap(at(LAST)), at(LAST), FRAME);
    expect(ring.size()).toBe(1);
    expect(ring.selectFrame(12_000_000)).toBeNull();
    ring.markStreamEnd(at(LAST));
    expect(ring.selectFrame(12_000_000)?.ptsUs).toBe(at(LAST));
  });

  it("serves the last frame on a ring that held nothing before it (a clip first composited past the end)", () => {
    const ring = new FrameRing();
    ring.setAnchor(12_000_000);
    ring.push(makeBitmap(at(LAST)), at(LAST), FRAME);
    ring.markStreamEnd(at(LAST));
    expect(ring.selectFrame(12_000_000)?.ptsUs).toBe(at(LAST));
  });

  it("serves the stream's last frame for a time past the anchor (a seek composited before the ring is anchored)", () => {
    // Paused in the picture's last half second: the ring holds the last frame
    // and the end was reported. The seek into the tail composites at once.
    const ring = new FrameRing();
    for (let k = 294; k <= LAST; k++) ring.push(makeBitmap(at(k)), at(k), FRAME);
    ring.setAnchor(at(294));
    ring.markStreamEnd(at(LAST));
    expect(ring.selectFrame(10_700_000)?.ptsUs).toBe(at(LAST));
  });

  it("redelivered at the same PTS, the last frame replaces the one held", () => {
    // A backward step inside the tail asks the session again; it re-sends the
    // frame the ring already holds behind the window, then the end.
    const ring = new FrameRing();
    for (const k of [298, LAST]) ring.push(makeBitmap(at(k)), at(k), FRAME);
    ring.setAnchor(10_600_000);
    const again = makeBitmap(at(LAST));
    ring.push(again, at(LAST), FRAME);
    ring.markStreamEnd(at(LAST));
    expect(ring.size()).toBe(1);
    expect(ring.frameAt(10_600_000)).toBe(again);
  });

  it("does not serve a frame still in flight from before a jump, though it is the newest", () => {
    // A forward jump of under a second keeps the session's request id, so
    // frames it sent for the old position still land after the anchor moved.
    const ring = new FrameRing();
    for (let k = 60; k <= 66; k++) ring.push(makeBitmap(at(k)), at(k), FRAME); // 2.0 … 2.2 s
    ring.setAnchor(2_900_000);
    ring.push(makeBitmap(at(67)), at(67), FRAME); // 2.23 s, behind 2.4 s
    expect(ring.lastPtsUs()).toBe(at(67));
    expect(ring.selectFrame(2_900_000)).toBeNull();
  });

  it("does not serve a frame decoded only as a reference on the way to the target", () => {
    // WebCodecs outputs the GOP prefix. Each prefix frame behind the window
    // is the ring's newest when it lands; serving it would roll the picture
    // through the prefix before the target arrives.
    const ring = new FrameRing();
    ring.setAnchor(9_000_000);
    for (let k = 240; k <= 253; k++) {
      ring.push(makeBitmap(at(k)), at(k), FRAME); // 8.0 … 8.43 s, behind 8.5 s
      expect(ring.selectFrame(9_000_000)).toBeNull();
    }
    ring.push(makeBitmap(at(255)), at(255), FRAME); // 8.5 s: inside the window
    expect(ring.selectFrame(9_000_000)?.ptsUs).toBe(at(255));
    expect(ring.size()).toBe(1);
  });

  it("a newer answer displaces a frame held behind the window, so a later answer is never shadowed", () => {
    // The first answered frame can start 1 µs after the target. The stale
    // frame held behind the window would otherwise be "the newest at or
    // before" the target.
    const ring = new FrameRing();
    for (let k = 60; k <= 75; k++) ring.push(makeBitmap(at(k)), at(k), FRAME);
    ring.setAnchor(5_000_000);
    ring.push(makeBitmap(5_000_001), 5_000_001, FRAME);
    expect(ring.size()).toBe(1);
    expect(ring.selectFrame(5_000_000)?.ptsUs).toBe(5_000_001);
  });

  it("refuses an output older than the frame it holds, as before", () => {
    const ring = new FrameRing();
    ring.setAnchor(12_000_000);
    ring.push(makeBitmap(at(LAST)), at(LAST), FRAME);
    ring.push(makeBitmap(at(298)), at(298), FRAME);
    expect(ring.size()).toBe(1);
    expect(ring.lastPtsUs()).toBe(at(LAST));
  });

  it("evicts as before during playback: behind frames go once a newer frame is held", () => {
    const ring = new FrameRing();
    for (let k = 0; k < 60; k++) ring.push(makeBitmap(at(k)), at(k), FRAME);
    ring.setAnchor(1_500_000);
    expect(ring.firstPtsUs()).toBe(at(30)); // the first frame ending after 1.0 s
  });

  it("is a ring like any other once the anchor returns: a backward seek past the held frame is stranded", () => {
    const ring = new FrameRing();
    for (const k of [297, 298, LAST]) ring.push(makeBitmap(at(k)), at(k), FRAME);
    ring.setAnchor(10_730_000);
    expect(ring.strandedAheadOf(9_766_667)).toBe(true);
  });
});

describe("FrameRing.containsPts", () => {
  it("returns true for PTS inside any entry's interval", () => {
    const ring = new FrameRing();
    pushFrames(ring, 10, 16667);
    expect(ring.containsPts(0)).toBe(true);
    expect(ring.containsPts(8000)).toBe(true);
    expect(ring.containsPts(16667)).toBe(true);
    expect(ring.containsPts(150003)).toBe(true);
  });

  it("works when VideoFrame.duration is null", () => {
    // Regression: prior implementation used `duration || 0` as the
    // upper-bound, so `tUs < pts + 0` was always false — meaning
    // `containsPts` returned false for every input when duration
    // was absent.
    const ring = new FrameRing();
    pushFrames(ring, 10, 0);
    expect(ring.containsPts(0)).toBe(true);
    expect(ring.containsPts(16667)).toBe(true);
    expect(ring.containsPts(150003)).toBe(true);
    // Mid-interval also covered via next-entry-PTS bound.
    expect(ring.containsPts(8000)).toBe(true);
  });

  it("returns false outside the ring", () => {
    const ring = new FrameRing();
    pushFrames(ring, 5, 16667);
    // Before the first entry.
    expect(ring.containsPts(-1)).toBe(false);
    // Well past the last entry's recorded interval.
    expect(ring.containsPts(10_000_000)).toBe(false);
  });

  it("returns false on an empty ring", () => {
    const ring = new FrameRing();
    expect(ring.containsPts(0)).toBe(false);
  });
});

// A producer asked for a time the ring does not cover starts at the frame
// covering it and passes every earlier frame (`noteRequest`), so its frames
// can follow a hole. A time in the hole must read as uncovered, or it is never
// requested and the frame before the hole stays on screen for it.
describe("FrameRing.containsPts across a requested target", () => {
  const FRAME_US = 33_333;
  const push = (ring: FrameRing, ptsUs: number, durationUs = FRAME_US) =>
    ring.push(makeBitmap(ptsUs), ptsUs, durationUs);

  it("does not cover the hole between the frames before a target and the frames its walk delivered", () => {
    const ring = new FrameRing();
    ring.setAnchor(1_000_000);
    for (let i = 0; i < 3; i++) push(ring, 1_000_000 + i * FRAME_US);
    const targetUs = 1_410_000;
    ring.noteRequest(targetUs);
    push(ring, 1_400_000); // the frame covering the target
    push(ring, 1_400_000 + FRAME_US);
    ring.setAnchor(1_300_000);
    expect(ring.containsPts(1_300_000), "a time in the hole").toBe(false);
    expect(ring.containsPts(1_000_000 + 2 * FRAME_US + 10), "inside the last frame before the hole").toBe(true);
    expect(ring.containsPts(targetUs), "the target").toBe(true);
    ring.dispose();
  });

  it("covers a target's neighbourhood when the walk delivered every frame up to it", () => {
    const ring = new FrameRing();
    for (let i = 0; i < 3; i++) push(ring, i * FRAME_US);
    ring.noteRequest(3 * FRAME_US + 10);
    for (let i = 3; i < 6; i++) push(ring, i * FRAME_US);
    for (let t = 0; t < 6 * FRAME_US; t += FRAME_US / 4) {
      expect(ring.containsPts(t), `time ${t}`).toBe(true);
    }
    ring.dispose();
  });

  it("bridges frames of one walk that last less than their spacing (a spill cadence ships every other frame)", () => {
    const ring = new FrameRing();
    for (let i = 0; i < 6; i += 2) push(ring, i * FRAME_US);
    expect(ring.containsPts(FRAME_US + 10)).toBe(true);
    expect(ring.containsPts(3 * FRAME_US + 10)).toBe(true);
    ring.dispose();
  });

  it("bridges an entry of unknown duration across a target: nothing tells a hole after it apart", () => {
    const ring = new FrameRing();
    for (let i = 0; i < 3; i++) push(ring, i * FRAME_US, 0);
    ring.noteRequest(400_000);
    push(ring, 400_000, 0);
    expect(ring.containsPts(300_000)).toBe(true);
    ring.dispose();
  });

  it("keeps a frame of the earlier walk that arrives after the request on the near side of the hole", () => {
    const ring = new FrameRing();
    for (let i = 0; i < 3; i++) push(ring, i * FRAME_US);
    ring.noteRequest(400_000);
    push(ring, 3 * FRAME_US); // still in flight when the request went out
    push(ring, 12 * FRAME_US); // covers 400 000
    expect(ring.containsPts(3 * FRAME_US + 10), "inside the late frame").toBe(true);
    expect(ring.containsPts(300_000), "a time in the hole").toBe(false);
    ring.dispose();
  });

  it("keeps each hole uncovered when a second target is requested before the first one's frames arrive", () => {
    const ring = new FrameRing();
    for (let i = 0; i < 3; i++) push(ring, i * FRAME_US);
    ring.noteRequest(400_000);
    ring.noteRequest(800_000);
    push(ring, 12 * FRAME_US); // the walk to 400 000
    push(ring, 13 * FRAME_US);
    push(ring, 24 * FRAME_US); // the walk to 800 000
    expect(ring.containsPts(300_000), "the hole before the first target").toBe(false);
    expect(ring.containsPts(600_000), "the hole before the second target").toBe(false);
    ring.dispose();
  });

  it("keeps the hole uncovered when the frame after it is redelivered at the same PTS", () => {
    const ring = new FrameRing();
    for (let i = 0; i < 3; i++) push(ring, i * FRAME_US);
    ring.noteRequest(400_000);
    push(ring, 12 * FRAME_US);
    push(ring, 12 * FRAME_US);
    expect(ring.containsPts(300_000)).toBe(false);
    ring.dispose();
  });

  it("forgets requested targets on flush: the frames after it are one walk", () => {
    const ring = new FrameRing();
    push(ring, 0);
    // Between the two cadence frames pushed below: kept, it would split them.
    ring.noteRequest(3 * FRAME_US + 20_000);
    ring.flush();
    for (let i = 0; i < 6; i += 2) push(ring, i * FRAME_US);
    expect(ring.containsPts(3 * FRAME_US + 10)).toBe(true);
    ring.dispose();
  });
});

describe("pushCount", () => {
  it("counts accepted pushes and ignores dropped-behind ones", () => {
    const ring = new FrameRing();
    ring.setAnchor(10_000_000);
    // Both end before anchor - lookbehind (10s - 0.5s): neither is decode
    // throughput, though the ring holds the newer one.
    ring.push(makeBitmap(0), 0, 33_333);
    ring.push(makeBitmap(1_000_000), 1_000_000, 33_333);
    expect(ring.pushCount).toBe(0);
    ring.push(makeBitmap(10_000_000), 10_000_000, 33_333);
    ring.push(makeBitmap(10_033_333), 10_033_333, 33_333);
    expect(ring.pushCount).toBe(2);
  });

  it("is not reset by eviction", () => {
    const ring = new FrameRing();
    ring.push(makeBitmap(0), 0, 33_333);
    ring.push(makeBitmap(33_333), 33_333, 33_333);
    ring.push(makeBitmap(66_667), 66_667, 33_333);
    ring.setAnchor(5_000_000); // evicts all but the newest
    expect(ring.fate.evicted).toBe(2);
    expect(ring.pushCount).toBe(3);
  });
});

describe("strandedAheadOf", () => {
  // The backward-seek hole `setAnchor` structurally cannot close: it evicts from
  // the FRONT only, so a jump back past everything cached leaves the whole ring
  // in place and `frameAt` returning null forever. Measured symptom on the ffmpeg
  // lane (which had no flush-on-backward-seek): 12 s of frozen picture while the
  // ring held frames from the old playhead position.
  const ringAt = (...pts: number[]) => {
    const ring = new FrameRing();
    for (const p of pts) ring.push(makeBitmap(p), p, 33_333);
    return ring;
  };

  it("is false for an empty ring (nothing to strand)", () => {
    expect(new FrameRing().strandedAheadOf(0)).toBe(false);
  });

  it("is false while the target is inside or behind the cached span", () => {
    const ring = ringAt(11_700_000, 11_733_333, 11_766_666);
    expect(ring.strandedAheadOf(11_733_333)).toBe(false);
    expect(ring.strandedAheadOf(11_800_000)).toBe(false); // ahead of the ring
  });

  it("is false within the clamp gap — a CTS / edit-list offset must not flush", () => {
    // A source whose first decoded frame carries a positive CTS offset asks for
    // t=0 against a ring starting at +50ms every tick. `frameAt` clamps to the
    // first entry there, so treating it as stranded would flush a perfectly good
    // ring on every tick and never let one accumulate.
    const ring = ringAt(50_000, 83_333);
    expect(ring.strandedAheadOf(0)).toBe(false);
  });

  it("is true once the target falls before the ring by more than the clamp gap", () => {
    const ring = ringAt(11_700_000, 11_733_333);
    expect(ring.strandedAheadOf(0)).toBe(true);
    expect(ring.strandedAheadOf(1_000_000)).toBe(true);
    // Exactly the boundary case the clamp still rescues vs. the first one past it.
    expect(ring.strandedAheadOf(11_600_000)).toBe(false); // 100ms gap → clamped
    expect(ring.strandedAheadOf(11_599_000)).toBe(true);
  });
});

// These lock the byte arm that bounds ring memory — and the floors that keep it
// from degrading into thrash. Why the budget exists: frameRingBudget.ts.
const BYTES_4K = 3840 * 2160 * 4;
const BYTES_1080P = 1920 * 1080 * 4;

describe("FrameRing byte budget", () => {
  function make4k(): ImageBitmap {
    return {
      width: 3840,
      height: 2160,
      close: () => undefined,
    } as unknown as ImageBitmap;
  }

  function make1080p(): ImageBitmap {
    return {
      width: 1920,
      height: 1080,
      close: () => undefined,
    } as unknown as ImageBitmap;
  }

  /// Push `count` 4K frames at 30 fps, continuing from what's already there.
  function push4k(ring: FrameRing, count: number): void {
    const from = ring.size();
    for (let i = from; i < from + count; i++) {
      const ptsUs = Math.round((i * 1_000_000) / 30);
      ring.push(make4k(), ptsUs, 33_333);
    }
  }

  it("tallies retained bytes by frame kind, not by what JS can reach", () => {
    const ring = new FrameRing();
    // An ImageBitmap is GPU-backed RGBA — width × height × 4 is the real cost.
    ring.push(make4k(), 0, 33_333);
    expect(ring.retainedBytes).toBe(BYTES_4K);
    // An NV12 CPU plane costs exactly its buffer.
    const nv12 = nv12FrameFromBytes({
      data: new Uint8Array(1920 * 1080 * 1.5),
      width: 1920,
      height: 1080,
      colorSpace: null,
      timestamp: 100_000,
      duration: 33_333,
    });
    ring.push(nv12, 100_000, 33_333);
    expect(ring.retainedBytes).toBe(BYTES_4K + 1920 * 1080 * 1.5);
  });

  it("pauses the pump on bytes before the time window is satisfied", () => {
    // TWO rings, because the budget is sized so a SINGLE 4K clip's whole 1 s
    // window fits under it — the byte arm is a ceiling for the multi-clip
    // pathology, not a clamp on the cases that already measure well.
    const rings = [new FrameRing(), new FrameRing()];
    const ring = rings[0]!;
    const perRing = frameRingByteBudget();
    const untilFull = Math.floor(perRing / BYTES_4K);

    push4k(ring, untilFull);
    expect(ring.retainedBytes).toBeLessThan(perRing);
    expect(ring.isLookaheadFull()).toBe(false);

    push4k(ring, 1);
    expect(ring.retainedBytes).toBeGreaterThan(perRing);
    // The gap this exists to close: bytes run out while the 1 s TIME window is
    // barely half satisfied, so without the byte arm the pump keeps filling.
    expect(ring.lastPtsUs()!).toBeLessThan(1_000_000);
    expect(ring.isLookaheadFull()).toBe(true);
  });

  it("never pauses below the lookahead floor, even far over budget", () => {
    // Four rings divide the 1 GiB budget, so each gets 256 MiB — about eight 4K
    // frames.
    const rings = [new FrameRing(), new FrameRing(), new FrameRing(), new FrameRing()];
    expect(liveFrameRingCount()).toBe(4);
    const ring = rings[0]!;
    push4k(ring, MIN_LOOKAHEAD_FRAMES - 1);
    // Way over its 256 MiB share, but starving the pump here would break the
    // warm-up gate, which needs ~150 ms of ring before it releases the clock.
    expect(ring.retainedBytes).toBeGreaterThan(frameRingByteBudget());
    expect(ring.isLookaheadFull()).toBe(false);
    push4k(ring, 1);
    expect(ring.isLookaheadFull()).toBe(true);
  });

  it("counts an entry exactly ON the anchor toward the lookahead floor", () => {
    // The floor's contract is frames at-or-AFTER the anchor, but the binary
    // search classes an anchor-exact entry as at-or-before — uncorrected, the
    // effective floor is MIN_LOOKAHEAD_FRAMES or one more depending on whether
    // the frame grid lands a PTS exactly on the anchor. One lookbehind entry keeps the whole-ring-
    // ahead early return out of play, and the tail stays inside the 1 s time
    // window so only the byte arm answers.
    const rings = [new FrameRing(), new FrameRing(), new FrameRing(), new FrameRing()];
    const ring = rings[0]!;
    ring.push(make4k(), 466_667, 33_333); // lookbehind, still inside 0.5 s
    for (let i = 0; i < MIN_LOOKAHEAD_FRAMES; i++) {
      ring.push(make4k(), 500_000 + i * 33_333, 33_333); // first sits AT the anchor
    }
    ring.setAnchor(500_000);
    // Byte arm active, time arm unsatisfied — the floor is the sole decider.
    expect(ring.retainedBytes).toBeGreaterThan(frameRingByteBudget());
    expect(ring.lastPtsUs()!).toBeLessThan(500_000 + 1_000_000);
    expect(ring.isLookaheadFull()).toBe(true);
  });

  it("stays below the floor one frame under it even when the first sits on the anchor", () => {
    const rings = [new FrameRing(), new FrameRing(), new FrameRing(), new FrameRing()];
    const ring = rings[0]!;
    ring.push(make4k(), 466_667, 33_333);
    for (let i = 0; i < MIN_LOOKAHEAD_FRAMES - 1; i++) {
      ring.push(make4k(), 500_000 + i * 33_333, 33_333);
    }
    ring.setAnchor(500_000);
    expect(ring.retainedBytes).toBeGreaterThan(frameRingByteBudget());
    expect(ring.isLookaheadFull()).toBe(false);
  });

  it("does NOT trim lookbehind on byte pressure — only its time window evicts", () => {
    // Guards the lookbehind LANDMINE in FrameRing.ts, which owns the measured
    // reason byte pressure must never trim lookbehind.
    const rings = [new FrameRing(), new FrameRing(), new FrameRing(), new FrameRing()];
    const ring = rings[0]!;
    push4k(ring, 30); // 1 s of 4K ≈ 995 MB against a 256 MiB share
    expect(ring.retainedBytes).toBeGreaterThan(frameRingByteBudget());

    // Anchor at the last frame. Lookbehind is 0.5 s, so the time window keeps
    // the trailing ~15 frames and byte pressure must not take them.
    ring.setAnchor(Math.round((29 * 1_000_000) / 30));
    expect(ring.size()).toBeGreaterThan(MIN_LOOKAHEAD_FRAMES);
    expect(ring.retainedBytes).toBeGreaterThan(frameRingByteBudget());
  });

  it("keeps a single 1080p clip's window intact — the case that measures well today", () => {
    // The budget must hold one 1080p clip's whole lookbehind + lookahead window
    // at 30 fps, or it trades a 4K fix for a 1080p regression. The window comes
    // from the ring's own defaults through `needsFrameAt`.
    const ring = new FrameRing();
    const anchorUs = 2_000_000;
    ring.setAnchor(anchorUs);
    let pushed = 0;
    for (let i = 0; ; i++) {
      const ptsUs = Math.round((i * 1_000_000) / 30);
      if (ptsUs > anchorUs && !ring.needsFrameAt(ptsUs)) break;
      if (!ring.needsFrameAt(ptsUs)) continue;
      // Only the time arm may pause the pump inside the window: the byte arm
      // firing here would stop a sole 1080p clip short of its window.
      expect(ring.isLookaheadFull()).toBe(false);
      ring.push(make1080p(), ptsUs, 33_333);
      pushed += 1;
    }
    expect(ring.size()).toBe(pushed);
    expect(ring.retainedBytes).toBe(pushed * BYTES_1080P);
    expect(ring.retainedBytes).toBeLessThan(frameRingByteBudget());
  });

  it("dispose is idempotent, so a double call can't shrink every other ring", () => {
    const soleShare = frameRingByteBudget(); // no rings live yet → the whole total
    const a = new FrameRing();
    const b = new FrameRing();
    expect(liveFrameRingCount()).toBe(2);
    expect(frameRingByteBudget()).toBe(soleShare / 2);
    a.dispose();
    a.dispose();
    expect(liveFrameRingCount()).toBe(1);
    // `b` is back to the whole budget, not a third of it.
    expect(frameRingByteBudget()).toBe(soleShare);
    b.dispose();
    expect(liveFrameRingCount()).toBe(0);
  });

  it("flush and eviction keep the tally honest", () => {
    const ring = new FrameRing();
    push4k(ring, 5);
    expect(ring.retainedBytes).toBe(5 * BYTES_4K);
    // Anchor past everything: all five fall outside the lookbehind window,
    // and only the newest stays.
    ring.setAnchor(10_000_000);
    expect(ring.size()).toBe(1);
    expect(ring.retainedBytes).toBe(BYTES_4K);
    push4k(ring, 3);
    ring.flush();
    expect(ring.retainedBytes).toBe(0);
  });
});

// The measured failure these exist for: at 3–4 concurrent 1080p clips the rings
// read EMPTY while every decoder reported full-rate delivery, so frames were
// produced and lost. `decodeFps` is a `pushCount` diff and both engines bump
// their own delivery counter BEFORE calling `push`, so nothing in the old
// instrumentation could distinguish "pushed and painted" from "pushed and
// binned" — or from "offered and refused at the door".
// What it turned out to be, and what the counters found: docs/playback-perf.md.
describe("FrameRing.fate", () => {
  it("starts at zero on every counter", () => {
    const ring = new FrameRing();
    for (const [, v] of Object.entries(ring.fate)) expect(v).toBe(0);
  });

  it("returns a copy, so a held snapshot cannot drift under the caller", () => {
    const ring = new FrameRing();
    const before = ring.fate;
    ring.push(makeBitmap(0), 0, 33_333);
    expect(before.pushed).toBe(0);
    expect(ring.fate.pushed).toBe(1);
  });

  it("counts a frame the ring refuses at the door as staleDropped, not pushed", () => {
    // THE hypothesis this instrumentation was built to test. A long-GOP source
    // re-seeking to serve the playhead re-decodes the whole GOP prefix; every
    // prefix frame older than `anchor - lookbehind` lands here. The producer
    // counts all of them as delivered, the ring holds none, and before this
    // counter existed the discard left no trace anywhere.
    // The ring holds the newest such frame (it may be the stream's last), but
    // it still counts as stale on arrival: the churn signature must not
    // depend on which prefix frame happened to land last.
    const ring = new FrameRing();
    ring.setAnchor(10_000_000);
    ring.push(makeBitmap(0), 0, 33_333);
    ring.push(makeBitmap(1_000_000), 1_000_000, 33_333);
    ring.push(makeBitmap(500_000), 500_000, 33_333); // older than the one held
    expect(ring.fate.staleDropped).toBe(3);
    expect(ring.fate.pushed).toBe(0);
    expect(ring.size()).toBe(1);
    // Displaced by a frame inside the window, the held one is not counted again.
    ring.push(makeBitmap(10_000_000), 10_000_000, 33_333);
    expect(ring.size()).toBe(1);
    expect(ring.fate.evicted).toBe(0);
    expect(ring.fate.pushed).toBe(ring.size() + ring.fate.evicted + ring.fate.flushed);
  });

  it("separates evicted frames that were painted from those that never were", () => {
    const ring = new FrameRing();
    pushFrames(ring, 4, 33_333, 30);
    // Paint the second frame only.
    expect(ring.selectFrame(33_333)).not.toBeNull();
    // Anchor past everything: the three older frames leave by the time
    // window, the newest once a newer frame is held.
    ring.setAnchor(10_000_000);
    ring.push(makeBitmap(10_000_000), 10_000_000, 33_333);
    expect(ring.fate.evicted).toBe(4);
    expect(ring.fate.evictedUnserved).toBe(3);
  });

  it("attributes flushed frames the same way, and counts the flushes themselves", () => {
    const ring = new FrameRing();
    pushFrames(ring, 3, 33_333, 30);
    expect(ring.selectFrame(0)).not.toBeNull();
    ring.flush();
    expect(ring.fate.flushes).toBe(1);
    expect(ring.fate.flushed).toBe(3);
    expect(ring.fate.flushedUnserved).toBe(2);
    // A flush with nothing in the ring is still a seek/resync event — the churn
    // signal is the CALL count, which must not depend on what happened to be held.
    ring.flush();
    expect(ring.fate.flushes).toBe(2);
    expect(ring.fate.flushed).toBe(3);
  });

  it("holds the conservation identity: pushed === size + evicted + flushed", () => {
    // The reason to assert this rather than each counter alone: it is what makes
    // a report readable as a flow. If it ever breaks, a frame is leaving the ring
    // by a path nothing accounts for.
    const ring = new FrameRing();
    pushFrames(ring, 20, 33_333, 30); // pts 0 … 633ms
    ring.setAnchor(900_000); // lookbehind 0.5 s → evicts everything ending ≤ 400ms
    ring.push(makeBitmap(700_000), 700_000, 33_333);
    ring.flush();
    ring.setAnchor(0); // the seek the flush was for
    pushFrames(ring, 5, 33_333, 30);
    const f = ring.fate;
    // Both removal paths must have fired, or the identity is vacuous on one arm.
    expect(f.evicted).toBeGreaterThan(0);
    expect(f.flushed).toBeGreaterThan(0);
    expect(f.pushed).toBe(ring.size() + f.evicted + f.flushed);
  });

  it("counts a hit, a clamp, and both kinds of miss apart", () => {
    const ring = new FrameRing();
    // Empty ring.
    expect(ring.selectFrame(0)).toBeNull();
    expect(ring.fate.serveMissEmpty).toBe(1);

    // First entry at +50ms: a CTS / edit-list offset. Asking for 0 clamps.
    ring.push(makeBitmap(50_000), 50_000, 33_333);
    ring.push(makeBitmap(83_333), 83_333, 33_333);
    expect(ring.selectFrame(0)).not.toBeNull();
    expect(ring.fate.serveClamp).toBe(1);
    expect(ring.fate.serveHit).toBe(0);

    // Inside the span: a plain hit.
    expect(ring.selectFrame(83_333)).not.toBeNull();
    expect(ring.fate.serveHit).toBe(1);

    // Further before the ring than the clamp can rescue — the backward-seek
    // shape, distinct from an empty ring because the frames exist, just not
    // these ones.
    expect(ring.selectFrame(-5_000_000)).toBeNull();
    expect(ring.fate.serveMissGap).toBe(1);
    expect(ring.fate.serveMissEmpty).toBe(1);
  });

  it("counts a re-selected frame as a repeat — the judder the drop counter can't see", () => {
    // `judgeFrameSelection` asks only whether the bound frame is STALE, so a
    // compositor painting the same frame twice reads as two successful
    // selections and zero drops. Measured shape: presented 26.7 fps against a
    // 29.97 grid with dropped=0 throughout.
    const ring = new FrameRing();
    ring.push(makeBitmap(0), 0, 33_333);
    ring.push(makeBitmap(33_333), 33_333, 33_333);
    ring.selectFrame(10_000);
    expect(ring.fate.serveRepeat).toBe(0);
    ring.selectFrame(20_000); // same entry again → held frame
    expect(ring.fate.serveRepeat).toBe(1);
    ring.selectFrame(40_000); // advances to the next entry
    expect(ring.fate.serveRepeat).toBe(1);
  });

  it("does not call a re-push after a flush a repeat", () => {
    // Re-decoding the same PTS after a seek and painting it again is a genuine
    // new selection; carrying the old PTS across the flush would report the
    // recovery from a seek as judder.
    const ring = new FrameRing();
    ring.push(makeBitmap(0), 0, 33_333);
    ring.selectFrame(0);
    ring.flush();
    ring.push(makeBitmap(0), 0, 33_333);
    ring.selectFrame(0);
    expect(ring.fate.serveRepeat).toBe(0);
  });

  it("does not count or mark-served the readiness probes", () => {
    // Both are polled per tick: by the Compositor's source-swap readiness
    // (`swapHoldsFrameFor`) and by the decoder's seek decision. Counting either would
    // inflate hits with selections nothing painted, and marking entries served
    // would erase the evidence of a frame that was decoded and never shown.
    const ring = new FrameRing();
    pushFrames(ring, 3, 33_333, 30);
    expect(ring.frameAt(33_333)).not.toBeNull();
    expect(ring.containsPts(33_333)).toBe(true);
    expect(ring.fate.serveHit).toBe(0);
    ring.setAnchor(10_000_000);
    ring.push(makeBitmap(10_000_000), 10_000_000, 33_333);
    expect(ring.fate.evictedUnserved).toBe(3);
  });
});
