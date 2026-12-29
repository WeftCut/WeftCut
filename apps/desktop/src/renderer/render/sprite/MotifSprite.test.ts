// Frame-selection and capture/cache lifecycle tests with real Pixi objects.
// GPU uploads are covered by Electron e2e; texture ownership can run in Node.

import { afterEach, beforeEach, describe, expect, test, it, vi } from "vitest";

// `getMotif` is controlled per-test so an edit (content_hash change) can
// be simulated between `update()` calls.
const getMotifMock = vi.fn();
vi.mock("../motifs/catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../motifs/catalog")>();
  return { ...actual, getMotif: (id: string) => getMotifMock(id) };
});

// Observe the (cacheKey, frame, divisor) the sprite peeks at in the committed
// lane, and the leases it takes and releases. Overlay frames go through the
// real lane. The lease of `acquireMotifFrame` is controlled per test through
// `acquireLease`.
const getFrameMock = vi.fn(
  (_cacheKey: string, _frame: number, _div?: number): ImageBitmap | null => null,
);
const retainMock = vi.fn((_b: unknown) => {});
const releaseMock = vi.fn((_b: unknown) => {});
const acquireLease = vi.fn(
  (_d: MotifFrameDescriptor, _request: MotifFrameRequest): Promise<MotifFrameLease> => new Promise(() => {}),
);
vi.mock("../motifs/motifFrameSource", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../motifs/motifFrameSource")>();
  return {
    ...actual,
    peekMotifFrame: (d: MotifFrameDescriptor, div: MotifReaderDiv, frame = d.contentFrame) => {
      if (d.overlayActive) return actual.peekMotifFrame(d, div, frame);
      const bitmap = getFrameMock(d.cacheKey, frame, div);
      if (!bitmap) return null;
      retainMock(bitmap);
      return { bitmap, frame, release: () => releaseMock(bitmap) };
    },
    acquireMotifFrame: (d: MotifFrameDescriptor, request: MotifFrameRequest) => ({ lease: acquireLease(d, request), setPriority: () => {} }),
  };
});
vi.mock("../motifs/frameTransport", async (importOriginal) => ({
  ...await importOriginal<typeof import("../motifs/frameTransport")>(), captureMotif: vi.fn(),
}));

/// An acquired frame. Its pin is the source's; the test sees its release.
function leaseOf(bitmap: ImageBitmap, frame = 0): MotifFrameLease {
  return { bitmap, frame, release: () => releaseMock(bitmap) };
}
/// What the sprite draws once presented, as the next composite would.
const bound = (sprite: MotifSprite) => { sprite.present(); return sprite.sprite.texture.source?.resource; };

import {
  frameTimeSec,
  motifContentFrame,
  motifDurationFrames,
  motifFrameCacheKey,
} from "../motifs/motifFrames";
import type { MotifManifest, Motif } from "../motifs/catalog";
import type { ResolvedMotifView } from "../resolveView";
import { MotifSprite } from "./MotifSprite";
import {
  bindMotifFrameWorkspace, sharedMotifFrameCache, sharedMotifOverlayCache, type MotifFrameLease, type MotifFrameRequest,
} from "../motifs/motifFrameSource";
import type { MotifFrameDescriptor } from "../motifs/motifFrameDescriptor";
import type { MotifReaderDiv } from "../../../shared/motifs/readerProtocol";
import { resetMotifPreview, setMotifPreviewProps } from "../motifs/previewOverlay";
import { captureMotif, MotifTransportError } from "../motifs/frameTransport";
import { MotifError } from "../../../shared/motifs/errors";
import { MOTIF_DEADLINES } from "../../../shared/motifs/tuning";
import { setProjectMotifs } from "../motifs/catalog";

describe("MotifSprite export frames", () => {
  it("renders baked user Motifs without a runtime catalog in the Worker", () => {
    getMotifMock.mockReset().mockReturnValue(null);
    acquireLease.mockClear();
    const frames = [
      { width: 480, height: 480 },
      { width: 480, height: 480 },
    ] as ImageBitmap[];
    const view: ResolvedMotifView = {
      motif_id: "user-animation", x: 0, y: 0, scale_x: 1, scale_y: 1,
      rotation_deg: 0, anchor_x: 0.5, anchor_y: 0.5,
      opacity: 1, src_in_us: 0, props: {},
    };
    const sprite = new MotifSprite({
      layerId: "export-layer", motifId: view.motif_id, fpsNum: 30, fpsDen: 1,
    });
    try {
      sprite.update(view, 0, 1_000_000, frames);
      expect(sprite.stageReady).toBe(true);
      expect(bound(sprite)).toBe(frames[0]);
      sprite.update({ ...view, opacity: 0.5 }, 33_333, 1_000_000, frames);
      expect(bound(sprite)).toBe(frames[1]);
      expect(sprite.sprite.alpha).toBe(0.5);
      expect(acquireLease).not.toHaveBeenCalled();
    } finally {
      sprite.dispose();
    }
  });

  // The export renders the frame this call binds, so the anchor must already
  // sit at the bitmap's own centre: the first frame has no later tick.
  it.each([
    ["a streamed bitmap", (bitmap: ImageBitmap) => ({ frame: 0, bitmap })],
    ["an indexed array", (bitmap: ImageBitmap) => [bitmap]],
  ])("pivots the first frame of %s on the bitmap it binds", (_, inject) => {
    getMotifMock.mockReset().mockReturnValue(null);
    const view: ResolvedMotifView = {
      motif_id: "user-animation", x: 300, y: 200, scale_x: 1, scale_y: 1,
      rotation_deg: 0, anchor_x: 0.5, anchor_y: 0.5,
      opacity: 1, src_in_us: 0, props: {},
    };
    const sprite = new MotifSprite({
      layerId: "export-layer", motifId: view.motif_id, fpsNum: 30, fpsDen: 1,
    });
    try {
      sprite.update(view, 0, 1_000_000, inject({ width: 960, height: 540 } as ImageBitmap));
      expect(sprite.stageReady).toBe(true);
      const { pivot, position } = sprite.sprite;
      expect([pivot.x, pivot.y, position.x, position.y]).toEqual([480, 270, 300, 200]);
    } finally {
      sprite.dispose();
    }
  });
});

describe("motifDurationFrames", () => {
  test("exact-rational frame count over the duration (30fps)", () => {
    // 5 s @ 30 fps = 150 frames.
    expect(motifDurationFrames(5_000_000, 30, 1)).toBe(150);
    // 10 s @ 30 fps = 300 frames.
    expect(motifDurationFrames(10_000_000, 30, 1)).toBe(300);
  });

  test("clamps to at least 1 frame for sub-frame / zero durations", () => {
    expect(motifDurationFrames(0, 30, 1)).toBe(1);
    expect(motifDurationFrames(1, 30, 1)).toBe(1);
    // ~16.6ms is under one 30fps frame → still 1.
    expect(motifDurationFrames(16_000, 30, 1)).toBe(1);
  });

  test("degenerate fps falls back to 1", () => {
    expect(motifDurationFrames(5_000_000, 0, 1)).toBe(1);
    expect(motifDurationFrames(5_000_000, 30, 0)).toBe(1);
  });

  test("honors a non-1 fps denominator (29.97)", () => {
    // 1 s @ 30000/1001 ≈ 29.97 → round(1e6 * 30000 / (1e6 * 1001)) ≈ 30.
    expect(motifDurationFrames(1_000_000, 30000, 1001)).toBe(30);
  });
});

describe("frameTimeSec", () => {
  test("exact seconds at a frame start (30fps)", () => {
    expect(frameTimeSec(0, 30, 1)).toBe(0);
    expect(frameTimeSec(75, 30, 1)).toBe(2.5);
    expect(frameTimeSec(30, 30, 1)).toBe(1);
  });

  test("respects the fps denominator", () => {
    // frame 30 @ 60fps = 0.5 s.
    expect(frameTimeSec(30, 60, 1)).toBe(0.5);
  });

  test("degenerate fpsNum returns 0", () => {
    expect(frameTimeSec(10, 0, 1)).toBe(0);
  });
});

describe("motifFrameCacheKey", () => {
  const base = {
    motifId: "countdown",
    version: 1,
    canonicalProps: { from: 5 },
    renderW: 1920,
    renderH: 1080,
    fpsNum: 30,
    fpsDen: 1,
    durationFrames: 150,
  };

  test("is deterministic for identical input", () => {
    expect(motifFrameCacheKey(base)).toBe(motifFrameCacheKey({ ...base }));
  });

  test("does not reuse frames baked before the initial surface fence", () => {
    const legacyKey = 'countdown|1||1920|1080|30|1|150|{"from":5}';
    expect(motifFrameCacheKey(base)).not.toBe(legacyKey);
  });

  test("does NOT embed the frame index (cache appends #<frame>)", () => {
    expect(motifFrameCacheKey(base)).not.toMatch(/#\d+$/);
  });

  test("changes with each keyed dimension", () => {
    const k = motifFrameCacheKey(base);
    expect(motifFrameCacheKey({ ...base, version: 2 })).not.toBe(k);
    expect(motifFrameCacheKey({ ...base, durationFrames: 300 })).not.toBe(k);
    expect(motifFrameCacheKey({ ...base, fpsNum: 60 })).not.toBe(k);
    expect(motifFrameCacheKey({ ...base, renderW: 1280 })).not.toBe(k);
    expect(motifFrameCacheKey({ ...base, canonicalProps: { from: 9 } })).not.toBe(k);
  });
});

describe("motifContentFrame", () => {
  // 6s content @30fps = 180 frames (0..179).
  test("window [0,5s] into 6s content shows content frames 0..149 (6 down to 2)", () => {
    const at0 = motifContentFrame(0, 0, 6_000_000, 30, 1);
    expect(at0.contentDurationFrames).toBe(180);
    expect(at0.frame).toBe(0); // content t=0 -> "6"
    const atEnd = motifContentFrame(5_000_000 - 1, 0, 6_000_000, 30, 1);
    expect(atEnd.frame).toBe(149); // ~content t=5s -> "2"
  });
  test("src_in scrubs into content: window [1s,..] starts at content frame 30 (=5)", () => {
    const at0 = motifContentFrame(0, 1_000_000, 6_000_000, 30, 1);
    expect(at0.frame).toBe(30);
  });
  test("clamps to the last content frame", () => {
    const past = motifContentFrame(10_000_000, 0, 6_000_000, 30, 1);
    expect(past.frame).toBe(179);
  });
});

describe("MotifSprite preview", () => {
  // A minimal Motif whose only varying field is `content_hash` — which the
  // descriptor folds into the frame cache key (motifFrameDescriptor), so a
  // project Motif edit (new content_hash) MUST produce a different requested key.
  function motifWith(contentHash: string): Motif {
    const manifest: MotifManifest = {
      id: "d1",
      name: "Draft 1",
      version: 1,
      size: [480, 480],
      default_duration_s: 5,
      props_schema: {},
      content_hash: contentHash,
    };
    return { manifest, hasParamsUi: false };
  }

  const view: ResolvedMotifView = {
    motif_id: "d1",
    x: 0,
    y: 0,
    scale_x: 1,
    scale_y: 1,
    rotation_deg: 0,
    anchor_x: 0.5, anchor_y: 0.5,
    opacity: 1,
    src_in_us: 0,
    props: {},
  };

  function lastRequestedCacheKey(): string {
    const calls = getFrameMock.mock.calls;
    return calls[calls.length - 1]![0];
  }

  describe("refreshMotif", () => {
    it("refreshMotif re-fetches the motif so the next update re-evaluates the key", () => {
      getFrameMock.mockClear();
      // getMotif: construction (#1) sees "A"; refreshMotif() re-fetch (#2) sees "B".
      getMotifMock.mockReset();
      getMotifMock.mockReturnValueOnce(motifWith("A")).mockReturnValueOnce(motifWith("B"));

      const sprite = new MotifSprite({ layerId: "L1", motifId: "d1", fpsNum: 30, fpsDen: 1 });
      sprite.update(view, 0, 5_000_000);
      expect(getFrameMock).toHaveBeenCalledTimes(1);
      const firstKey = lastRequestedCacheKey();

      // Same-time updates can discover prewarm progress without changing identity.
      sprite.update(view, 0, 5_000_000);
      expect(lastRequestedCacheKey()).toBe(firstKey);

      // After refreshMotif the next same-time update must NOT no-op: it
      // re-evaluates the key against the freshly-fetched motif ("B").
      sprite.refreshMotif();
      sprite.update(view, 0, 5_000_000);
      const secondKey = lastRequestedCacheKey();

      // content_hash A→B is part of the cache key → the key changed.
      expect(secondKey).not.toBe(firstKey);
    });

    it("refreshMotif is a no-op once the sprite is disposed", () => {
      getMotifMock.mockReset();
      getMotifMock.mockReturnValue(motifWith("A"));
      getFrameMock.mockClear();
      acquireLease.mockClear();
      const sprite = new MotifSprite({ layerId: "L1", motifId: "d1", fpsNum: 30, fpsDen: 1 });
      sprite.dispose();
      getMotifMock.mockClear();
      sprite.refreshMotif();
      sprite.update(view, 0, 5_000_000);
      expect(getMotifMock).not.toHaveBeenCalled();
      expect(getFrameMock).not.toHaveBeenCalled();
      expect(acquireLease).not.toHaveBeenCalled();
    });
  });

  it("pivots on the Motif's logical size in the tick that binds its first cached frame", () => {
    getMotifMock.mockReset();
    getMotifMock.mockReturnValue(motifWith("A"));
    getFrameMock.mockReset();
    getFrameMock.mockReturnValueOnce({ width: 240, height: 240 } as unknown as ImageBitmap);
    const sprite = new MotifSprite({ layerId: "L1", motifId: "d1", fpsNum: 30, fpsDen: 1 });
    try {
      sprite.update({ ...view, x: 300, y: 200 }, 0, 5_000_000);
      expect(sprite.stageReady).toBe(true);
      const { pivot, position } = sprite.sprite;
      expect([pivot.x, pivot.y, position.x, position.y]).toEqual([240, 240, 300, 200]);
    } finally {
      sprite.dispose();
      getFrameMock.mockReset();
      getFrameMock.mockImplementation(() => null);
    }
  });

  describe("frame pins", () => {
    it("holds the cache's bitmap for exactly as long as it is bound", () => {
      // The shared cache may evict a bound frame at any time; the sprite's
      // retain is what keeps it from being closed while Pixi can still re-upload
      // it. The previous pin is released only after the source has been updated.
      getMotifMock.mockReset();
      getMotifMock.mockReturnValue(motifWith("A"));
      const frame0 = { width: 480, height: 480 } as unknown as ImageBitmap;
      const frame1 = { width: 480, height: 480 } as unknown as ImageBitmap;
      getFrameMock.mockReset();
      getFrameMock.mockReturnValueOnce(frame0).mockReturnValueOnce(frame1);
      retainMock.mockClear();
      releaseMock.mockClear();

      const sprite = new MotifSprite({ layerId: "L1", motifId: "d1", fpsNum: 30, fpsDen: 1 });
      sprite.update(view, 0, 5_000_000);
      expect(retainMock.mock.calls).toEqual([[frame0]]);
      expect(releaseMock).not.toHaveBeenCalled();

      sprite.update(view, 1_000_000, 5_000_000); // a later frame, also cached
      expect(retainMock.mock.calls).toEqual([[frame0], [frame1]]);
      expect(releaseMock.mock.calls).toEqual([[frame0]]);

      sprite.dispose();
      expect(releaseMock.mock.calls).toEqual([[frame0], [frame1]]);
      getFrameMock.mockReset();
      getFrameMock.mockImplementation(() => null);
    });

    it("releases the previous frame even when uploading the next one throws", () => {
      getMotifMock.mockReset();
      getMotifMock.mockReturnValue(motifWith("A"));
      const frame0 = { width: 480, height: 480 } as unknown as ImageBitmap;
      const frame1 = { width: 480, height: 480 } as unknown as ImageBitmap;
      getFrameMock.mockReset();
      getFrameMock.mockReturnValueOnce(frame0).mockReturnValueOnce(frame1);
      releaseMock.mockClear();

      const sprite = new MotifSprite({ layerId: "L1", motifId: "d1", fpsNum: 30, fpsDen: 1 });
      sprite.update(view, 0, 5_000_000);
      vi.spyOn(sprite.sprite.texture.source, "update").mockImplementationOnce(() => { throw new Error("upload failed"); });
      expect(() => sprite.update(view, 1_000_000, 5_000_000)).toThrow("upload failed");
      expect(releaseMock.mock.calls).toEqual([[frame0]]);

      sprite.dispose();
      expect(releaseMock.mock.calls).toEqual([[frame0], [frame1]]);
      getFrameMock.mockReset();
      getFrameMock.mockImplementation(() => null);
    });
  });

  describe("capture recovery", () => {
    let sprite: MotifSprite;
    const bitmap = () => ({ width: 480, height: 480, close: vi.fn() }) as unknown as ImageBitmap;
    const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["performance"] });
      vi.spyOn(console, "error").mockImplementation(() => {});
      getMotifMock.mockReturnValue(motifWith("A"));
      getFrameMock.mockReset().mockReturnValue(null);
      retainMock.mockClear();
      releaseMock.mockClear();
      acquireLease.mockReset();
      sprite = new MotifSprite({ layerId: "recovery", motifId: "d1", fpsNum: 30, fpsDen: 1 });
    });
    afterEach(() => {
      sprite.dispose();
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    describe("scene hold", () => {
      const frameUs = (n: number) => n * 33_334;
      const now = () => performance.now();

      it("holds while it has nothing of its own to show, for at most previewHoldMs", () => {
        acquireLease.mockReturnValue(new Promise(() => {}));
        sprite.demand(view, 0, 5_000_000, true);
        const until = sprite.holdDeadline();
        expect(until).toBe(now() + MOTIF_DEADLINES.previewHoldMs);
        vi.advanceTimersByTime(MOTIF_DEADLINES.previewHoldMs - 1);
        sprite.update(view, frameUs(1), 5_000_000, undefined, true);
        expect(sprite.holdDeadline()).toBe(until); // one hold while playback moves the target
        vi.advanceTimersByTime(1);
        expect(sprite.holdDeadline()).toBeNull();
      });

      it("a hold starts again after a seek or a stay off the playhead", () => {
        acquireLease.mockReturnValue(new Promise(() => {}));
        const fresh = () => expect(sprite.holdDeadline()).toBe(now() + MOTIF_DEADLINES.previewHoldMs);
        sprite.demand(view, 0, 5_000_000);
        fresh();
        // Left before its frame landed, back at the same target much later.
        sprite.leave();
        vi.advanceTimersByTime(MOTIF_DEADLINES.previewHoldMs + 1_000);
        sprite.demand(view, 0, 5_000_000);
        fresh();
        // A seek within the layer.
        vi.advanceTimersByTime(MOTIF_DEADLINES.previewHoldMs - 1);
        sprite.demand(view, frameUs(2), 5_000_000);
        fresh();
      });

      it("presents its target or an earlier frame of it; a jump back or new content holds again", async () => {
        const first = bitmap();
        acquireLease.mockResolvedValueOnce(leaseOf(first)).mockReturnValue(new Promise(() => {}));
        sprite.update(view, 0, 5_000_000);
        expect(sprite.holdDeadline()).not.toBeNull();
        await flush();
        expect(sprite.holdDeadline()).toBeNull();
        // Playing ahead of its captures: a frame behind still presents.
        getFrameMock.mockImplementation((_key, frame) => frame === 3 ? bitmap() : null);
        sprite.update(view, frameUs(5), 5_000_000, undefined, true);
        expect(sprite.playbackSnapshot().shownFrame).toBe(3);
        expect(sprite.holdDeadline()).toBeNull();
        // Paused back before what it shows: holds until that frame binds.
        sprite.update(view, frameUs(1), 5_000_000);
        expect(sprite.holdDeadline()).not.toBeNull();
        getFrameMock.mockImplementation((_key, frame) => frame === 1 ? bitmap() : null);
        sprite.update(view, frameUs(1), 5_000_000);
        expect(sprite.holdDeadline()).toBeNull();
        // New content: its previous picture is another content's.
        getFrameMock.mockReturnValue(null);
        getMotifMock.mockReturnValue(motifWith("B"));
        sprite.refreshMotif();
        sprite.update(view, frameUs(1), 5_000_000);
        expect(sprite.holdDeadline()).not.toBeNull();
      });

      it("leaves the presented picture alone while it holds; a presentation binds the chosen frame", async () => {
        const shown = bitmap(), late = bitmap(), cached = bitmap();
        let finish!: (value: ImageBitmap) => void;
        acquireLease.mockResolvedValueOnce(leaseOf(shown))
          .mockReturnValueOnce(new Promise(resolve => { finish = b => resolve(leaseOf(b, 1)); }));
        sprite.update(view, 0, 5_000_000); await flush();
        sprite.update(view, 0, 5_000_000);
        const resource = () => sprite.sprite.texture.source?.resource;
        expect(resource()).toBe(shown);
        // An async completion and a cache hit, both while the scene holds.
        sprite.demand(view, frameUs(1), 5_000_000);
        finish(late); await flush();
        getFrameMock.mockImplementation((_key, frame) => frame === 2 ? cached : null);
        sprite.demand(view, frameUs(2), 5_000_000);
        expect(resource()).toBe(shown);
        expect(releaseMock.mock.calls).toEqual([[late]]); // replaced unseen
        sprite.update(view, frameUs(2), 5_000_000);
        expect(resource()).toBe(cached);
        expect(releaseMock.mock.calls).toEqual([[late], [shown]]);
      });

      it("holds through a failure retrying can fix and asks for a repaint when the retry is due", async () => {
        vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
        const onLoaded = vi.fn();
        const held = new MotifSprite({ layerId: "held", motifId: "d1", fpsNum: 30, fpsDen: 1, onLoaded });
        for (const code of ["capacity", "transient", "timeout", "device", "transport", "closed", "miss", "disk"] as const) {
          acquireLease.mockRejectedValueOnce(new MotifError(code, "refused"));
          held.invalidatePlayback();
          held.demand(view, 0, 5_000_000);
          await flush();
          expect(held.holdDeadline(), code).not.toBeNull();
        }
        acquireLease.mockRejectedValueOnce(new Error("untyped"));
        held.invalidatePlayback();
        held.demand(view, 0, 5_000_000);
        await flush();
        expect(held.holdDeadline()).not.toBeNull();
        expect(onLoaded).not.toHaveBeenCalled();
        vi.advanceTimersByTime(MOTIF_DEADLINES.previewRetryMs[0]! + 1);
        expect(onLoaded).toHaveBeenCalledTimes(1);
        held.dispose();
      });

      it("a failure retrying cannot fix, or a Motif the catalog lacks, holds nothing", async () => {
        acquireLease.mockRejectedValueOnce(new MotifError("content", "script threw"));
        sprite.update(view, 0, 5_000_000);
        await flush();
        expect(sprite.holdDeadline()).toBeNull();
        acquireLease.mockRejectedValueOnce(new MotifError("oversize", "frame too large"));
        sprite.invalidatePlayback();
        sprite.update(view, 0, 5_000_000);
        await flush();
        expect(sprite.holdDeadline()).toBeNull();
        getMotifMock.mockReturnValue(null);
        const unknown = new MotifSprite({ layerId: "unknown", motifId: "gone", fpsNum: 30, fpsDen: 1 });
        unknown.update(view, 0, 5_000_000);
        expect(unknown.holdDeadline()).toBeNull();
        unknown.dispose();
      });
    });

    it("adopts a warmed frame after capture failure without moving the playhead", async () => {
      acquireLease.mockRejectedValueOnce(new Error("capture unavailable"));
      sprite.update(view, 0, 5_000_000);
      await flush();
      const recovered = bitmap();
      getFrameMock.mockReturnValue(recovered);
      sprite.update(view, 0, 5_000_000);
      expect(retainMock).toHaveBeenCalledWith(recovered);
      expect(acquireLease).toHaveBeenCalledTimes(1);
    });

    it("retries a failed capture after a delay and stops requesting once bound", async () => {
      const recovered = bitmap();
      acquireLease.mockRejectedValueOnce(new Error("capture unavailable"))
        .mockResolvedValueOnce(leaseOf(recovered));
      sprite.update(view, 0, 5_000_000);
      await flush();
      vi.advanceTimersByTime(MOTIF_DEADLINES.previewRetryMs[0]! - 1);
      for (let tick = 0; tick < 120; tick++) sprite.update(view, 0, 5_000_000);
      expect(acquireLease).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      sprite.update(view, 0, 5_000_000);
      await flush();
      expect(bound(sprite)).toBe(recovered);
      for (let tick = 0; tick < 120; tick++) sprite.update(view, 0, 5_000_000);
      expect(acquireLease).toHaveBeenCalledTimes(2);
    });

    it("backs off repeated failures without abandoning recovery after a prolonged outage", async () => {
      acquireLease.mockRejectedValue(new Error("capture unavailable"));
      sprite.update(view, 0, 5_000_000);
      await flush();
      let attempts = 1;
      // Each listed delay, then the last one again: it caps the backoff.
      const retries = MOTIF_DEADLINES.previewRetryMs;
      const cap = retries[retries.length - 1]!;
      for (const delay of [...retries, cap]) {
        vi.advanceTimersByTime(delay - 1);
        for (let tick = 0; tick < 120; tick++) sprite.update(view, 0, 5_000_000);
        expect(acquireLease).toHaveBeenCalledTimes(attempts);
        vi.advanceTimersByTime(1);
        sprite.update(view, 0, 5_000_000);
        await flush();
        expect(acquireLease).toHaveBeenCalledTimes(++attempts);
      }
      const recovered = bitmap();
      acquireLease.mockResolvedValueOnce(leaseOf(recovered));
      vi.advanceTimersByTime(cap);
      sprite.update(view, 0, 5_000_000);
      await flush();
      expect(bound(sprite)).toBe(recovered);
    });

    it("does not duplicate an in-flight request", async () => {
      let finish!: (value: ImageBitmap) => void;
      acquireLease.mockReturnValue(new Promise((resolve) => { finish = b => resolve(leaseOf(b)); }));
      for (let tick = 0; tick < 120; tick++) sprite.update(view, 0, 5_000_000);
      expect(acquireLease).toHaveBeenCalledTimes(1);
      const recovered = bitmap();
      finish(recovered);
      await flush();
      expect(bound(sprite)).toBe(recovered);
    });

    it("keeps a useful late frame while continuous playback advances its target", async () => {
      let finish!: (value: ImageBitmap) => void;
      acquireLease.mockReturnValueOnce(new Promise(resolve => { finish = b => resolve(leaseOf(b)); }))
        .mockReturnValue(new Promise(() => {}));
      sprite.update(view, 0, 5_000_000, undefined, true);
      sprite.update(view, 33_333, 5_000_000, undefined, true);
      sprite.update(view, 66_667, 5_000_000, undefined, true);
      // Moving demand coalesces behind the one admitted request instead of
      // cancelling it each display tick and starving the visible bitmap.
      expect(acquireLease).toHaveBeenCalledTimes(1);
      const ready = bitmap();
      finish(ready);
      await flush();
      expect(bound(sprite)).toBe(ready);
      expect(acquireLease).toHaveBeenCalledTimes(2);
      expect(acquireLease.mock.calls[1]![0].contentFrame).toBe(2);
    });

    it("never rolls back a newer warmed bitmap when an older playback request finishes", async () => {
      let finish!: (value: ImageBitmap) => void;
      acquireLease.mockReturnValueOnce(new Promise(resolve => { finish = b => resolve(leaseOf(b)); }));
      sprite.update(view, 0, 5_000_000, undefined, true);
      const newer = bitmap();
      getFrameMock.mockReturnValue(newer);
      sprite.update(view, 66_667, 5_000_000, undefined, true);
      const late = bitmap();
      finish(late);
      await flush();
      expect(bound(sprite)).toBe(newer);
      expect(releaseMock.mock.calls).toEqual([[late]]);
      expect(sprite.playbackSnapshot().boundFrame).toBe(2);
    });

    it("uses a newer recent cached frame while waiting for the exact playback target", () => {
      const recent = bitmap();
      acquireLease.mockReturnValue(new Promise(() => {}));
      getFrameMock.mockImplementation((_key, frame) => frame === 2 ? recent : null);
      sprite.update(view, 100_000, 5_000_000, undefined, true);
      expect(retainMock).toHaveBeenCalledWith(recent);
      expect(sprite.playbackSnapshot().boundFrame).toBe(2);
      expect(sprite.playbackSnapshot().lagFrames).toBe(1);
      expect(acquireLease).toHaveBeenCalledTimes(1);
    });

    it("keeps reporting the shown frame after a play reset until the new session binds", () => {
      const paused = bitmap();
      getFrameMock.mockImplementation((_key, frame) => frame === 0 ? paused : null);
      acquireLease.mockReturnValue(new Promise(() => {}));
      sprite.update(view, 0, 5_000_000, undefined, false);
      expect(sprite.playbackSnapshot()).toMatchObject({ boundFrame: 0, shownFrame: 0 });
      // Playback starts past the recent-frame window, so nothing new binds yet.
      sprite.update(view, 300_000, 5_000_000, undefined, true);
      expect(retainMock.mock.calls).toEqual([[paused]]);
      expect(sprite.playbackSnapshot()).toMatchObject({ targetFrame: 9, boundFrame: null, shownFrame: 0 });
    });

    it("does not substitute a recent cached frame for an exact paused target", () => {
      getFrameMock.mockImplementation((_key, frame) => frame === 2 ? bitmap() : null);
      acquireLease.mockReturnValue(new Promise(() => {}));
      sprite.update(view, 100_000, 5_000_000, undefined, false);
      expect(retainMock).not.toHaveBeenCalled();
      expect(sprite.playbackSnapshot().boundFrame).toBeNull();
      expect(acquireLease.mock.calls[0]![0].contentFrame).toBe(3);
    });

    it("counts an outdated hold: the frames behind its target and the time since it bound", async () => {
      const first = bitmap();
      acquireLease.mockResolvedValueOnce(leaseOf(first)).mockReturnValue(new Promise(() => {}));
      sprite.update(view, 0, 5_000_000, undefined, true);
      await flush();
      expect(sprite.playbackSnapshot()).toMatchObject({ boundFrame: 0, lagFrames: 0, heldMs: 0 });
      vi.advanceTimersByTime(1_000);
      sprite.update(view, 1_000_000, 5_000_000, undefined, true);
      expect(sprite.playbackSnapshot()).toMatchObject({ targetFrame: 30, boundFrame: 0, lagFrames: 30, heldMs: 1_000 });
    });

    it("does not count time holding the correct capped content frame", async () => {
      const capped = motifWith('capped');
      capped.manifest.content_duration_s = 5;
      getMotifMock.mockReturnValue(capped);
      sprite.refreshMotif();
      const frame = bitmap();
      acquireLease.mockResolvedValue(leaseOf(frame));
      sprite.update(view, 10_000_000, 12_000_000, undefined, true);
      await flush();
      const bound = sprite.playbackSnapshot().boundFrame;
      vi.advanceTimersByTime(1_000);
      sprite.update(view, 11_000_000, 12_000_000, undefined, true);
      expect(sprite.playbackSnapshot()).toMatchObject({ boundFrame: bound, lagFrames: 0, heldMs: 0 });
      expect(acquireLease).toHaveBeenCalledTimes(1);
    });

    it("rejects an in-flight frame across an explicit same-target seek", async () => {
      let finish!: (value: ImageBitmap) => void;
      acquireLease.mockReturnValueOnce(new Promise(resolve => { finish = b => resolve(leaseOf(b)); }))
        .mockReturnValue(new Promise(() => {}));
      sprite.update(view, 0, 5_000_000, undefined, true);
      sprite.invalidatePlayback();
      expect(acquireLease.mock.calls[0]![1].signal.aborted).toBe(true);
      sprite.update(view, 0, 5_000_000, undefined, true);
      const stale = bitmap(); finish(stale);
      await flush();
      expect(bound(sprite)).not.toBe(stale);
      expect(releaseMock.mock.calls).toEqual([[stale]]);
    });

    it("converges to the exact paused target instead of binding the earlier playback result", async () => {
      const finishes: ((value: ImageBitmap) => void)[] = [];
      acquireLease.mockImplementation(() => new Promise(resolve => finishes.push(b => resolve(leaseOf(b)))));
      sprite.update(view, 0, 5_000_000, undefined, true);
      sprite.update(view, 66_667, 5_000_000, undefined, false);
      const old = bitmap(), exact = bitmap();
      finishes[0]!(old); finishes[1]!(exact); await flush();
      expect(bound(sprite)).toBe(exact);
      expect(releaseMock.mock.calls).toEqual([[old]]);
      expect(sprite.playbackSnapshot().lagFrames).toBe(0);
    });

    it("keeps identical layer ids in different Group instances on independent request subscriptions", () => {
      acquireLease.mockReturnValue(new Promise(() => {}));
      const sibling = new MotifSprite({ layerId: "recovery", motifId: "d1", fpsNum: 30, fpsDen: 1 });
      try {
        sprite.update(view, 0, 5_000_000, undefined, true);
        sibling.update(view, 1_000_000, 5_000_000, undefined, true);
        const owners = acquireLease.mock.calls.map(([, request]) => request.owner);
        expect(owners[0]).toBeDefined();
        expect(owners[0]).not.toBe(owners[1]);
      } finally { sibling.dispose(); }
    });

    it("ignores an old failure after another frame has bound", async () => {
      let fail!: (error: Error) => void;
      acquireLease.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
      sprite.update(view, 0, 5_000_000);
      const next = bitmap();
      getFrameMock.mockReturnValue(next);
      sprite.update(view, 1_000_000, 5_000_000);
      fail(new Error("obsolete capture"));
      await flush();
      getFrameMock.mockReturnValue(null);
      vi.advanceTimersByTime(10_000);
      sprite.update(view, 1_000_000, 5_000_000);
      expect(acquireLease).toHaveBeenCalledTimes(1);
      expect(retainMock.mock.calls).toEqual([[next]]);
    });

    it("does not back off forward playback when a cache hit has overtaken a failing request", async () => {
      let fail!: (error: Error) => void;
      acquireLease.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }))
        .mockReturnValue(new Promise(() => {}));
      sprite.update(view, 0, 5_000_000, undefined, true);
      getFrameMock.mockReturnValue(bitmap());
      sprite.update(view, 66_667, 5_000_000, undefined, true);
      fail(new Error('old read failed')); await flush();
      getFrameMock.mockReturnValue(null);
      sprite.update(view, 100_000, 5_000_000, undefined, true);
      expect(acquireLease).toHaveBeenCalledTimes(2);
    });

    it("does not bind a stale capture when seeking away and back", async () => {
      let finish!: (value: ImageBitmap) => void;
      acquireLease.mockReturnValueOnce(new Promise((resolve) => { finish = b => resolve(leaseOf(b)); }))
        .mockReturnValue(new Promise(() => {}));
      sprite.update(view, 0, 5_000_000);
      sprite.update(view, 1_000_000, 5_000_000);
      sprite.update(view, 0, 5_000_000);
      const stale = bitmap();
      finish(stale);
      await flush();
      expect(bound(sprite)).not.toBe(stale);
      expect(releaseMock.mock.calls).toEqual([[stale]]);
    });

    it("reads at the preview divisor and refills on a change, keeping the bound frame meanwhile", async () => {
      let div: 1 | 2 = 2;
      const scaled = new MotifSprite({ layerId: "scaled", motifId: "d1", fpsNum: 30, fpsDen: 1, scaleDiv: () => div });
      try {
        const half = bitmap();
        acquireLease.mockResolvedValueOnce(leaseOf(half))
          .mockReturnValue(new Promise(() => {}));
        scaled.update(view, 0, 5_000_000);
        expect(getFrameMock).toHaveBeenLastCalledWith(expect.any(String), 0, 2);
        await flush();
        expect(bound(scaled)).toBe(half);
        div = 1;
        scaled.update(view, 0, 5_000_000);
        expect(getFrameMock).toHaveBeenLastCalledWith(expect.any(String), 0, 1);
        expect(acquireLease.mock.calls.map(([, request]) => request.scaleDiv)).toEqual([2, 1]);
        expect(releaseMock).not.toHaveBeenCalledWith(half); // still on screen
      } finally { scaled.dispose(); }
    });

    it("keeps the bound frame on a transport error and retries after the backoff", async () => {
      const shown = bitmap();
      acquireLease.mockResolvedValueOnce(leaseOf(shown))
        .mockRejectedValueOnce(new MotifTransportError("utility", "closed"))
        .mockReturnValue(new Promise(() => {}));
      sprite.update(view, 0, 5_000_000); await flush();
      sprite.update(view, 1_000_000, 5_000_000); await flush();
      expect(bound(sprite)).toBe(shown);
      expect(releaseMock).not.toHaveBeenCalled();
      sprite.update(view, 1_000_000, 5_000_000);
      expect(acquireLease).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(MOTIF_DEADLINES.previewRetryMs[0]!);
      sprite.update(view, 1_000_000, 5_000_000);
      expect(acquireLease).toHaveBeenCalledTimes(3);
    });

    it("does not bind a capture completed after disposal", async () => {
      let finish!: (value: ImageBitmap) => void;
      acquireLease.mockReturnValueOnce(new Promise((resolve) => { finish = b => resolve(leaseOf(b)); }));
      sprite.update(view, 0, 5_000_000);
      sprite.dispose();
      const late = bitmap();
      finish(late);
      await flush();
      expect(releaseMock.mock.calls).toEqual([[late]]);
    });
  });
});

describe("MotifSprite overlay gesture lane", () => {
  // Frames a params-page gesture produces (pending patch folded into the
  // descriptor) must NOT enter the committed-content LRU: every drag tick
  // mints a fresh cacheKey, and the churn would evict frames other layers
  // depend on. The sprite routes them to the small sharedMotifOverlayCache
  // instead — the REAL instance here (the module mock spreads the actual
  // module), since a MotifFrameCache runs fine in Node.
  function motifWith(contentHash: string): Motif {
    const manifest: MotifManifest = {
      id: "d1",
      name: "Draft 1",
      version: 1,
      size: [480, 480],
      default_duration_s: 5,
      // A real prop so the pending patch canonicalizes INTO the cache key
      // (a schema-less motif would canonicalize it away, key unchanged).
      props_schema: { seconds: { type: "number", default: 5 } },
      content_hash: contentHash,
    };
    return { manifest, hasParamsUi: false };
  }

  const overlayView: ResolvedMotifView = {
    motif_id: "d1",
    x: 0, y: 0, scale_x: 1, scale_y: 1, rotation_deg: 0,
    anchor_x: 0.5, anchor_y: 0.5, opacity: 1, src_in_us: 0, props: {},
  };

  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const frame = () => ({ width: 480, height: 480, close: vi.fn() }) as unknown as ImageBitmap;

  let sprite: MotifSprite | null = null;
  beforeEach(async () => {
    bindMotifFrameWorkspace(1);
    getMotifMock.mockReset();
    getMotifMock.mockReturnValue(motifWith("A"));
    getFrameMock.mockReset().mockReturnValue(null);
    sharedMotifOverlayCache.clearAll();
    // The real acquire, with the capture host answering at once. Lane entries
    // need dims + close(): the real cache accounts width × height × 4 per
    // frame and retires via close().
    const actual = await vi.importActual<typeof import("../motifs/motifFrameSource")>("../motifs/motifFrameSource");
    acquireLease.mockReset().mockImplementation((d, request) => actual.acquireMotifFrame(d, request).lease);
    vi.mocked(captureMotif).mockReset().mockImplementation(() => ({
      reply: Promise.resolve({ kind: "pixels", bitmap: frame(), persisted: false }), setPriority: vi.fn(), cancel: vi.fn(),
    }));
  });
  afterEach(() => {
    sprite?.dispose();
    bindMotifFrameWorkspace(null);
    resetMotifPreview();
    sharedMotifOverlayCache.clearAll();
    sharedMotifFrameCache.clearAll();
  });

  it("routes gesture frames to the overlay lane, leaving the committed LRU untouched", async () => {
    setMotifPreviewProps("L1", { seconds: 9 });
    sprite = new MotifSprite({ layerId: "L1", motifId: "d1", fpsNum: 30, fpsDen: 1 });
    sprite.update(overlayView, 0, 5_000_000);
    expect(getFrameMock).not.toHaveBeenCalled(); // no shared-LRU read
    await settle();
    expect(sharedMotifFrameCache.size()).toBe(0); // no shared-LRU write
    expect(sharedMotifOverlayCache.size()).toBe(1); // the frame lives in the lane
    expect(bound(sprite)).toBe(sharedMotifOverlayCache.getFrame(acquireLease.mock.calls[0]![0].cacheKey, 0, 1));
  });

  it("uses the shared LRU exactly as before when no patch is pending", async () => {
    sprite = new MotifSprite({ layerId: "L1", motifId: "d1", fpsNum: 30, fpsDen: 1 });
    sprite.update(overlayView, 0, 5_000_000);
    expect(getFrameMock).toHaveBeenCalledTimes(1);
    expect(acquireLease.mock.calls[0]![0].overlayActive).toBe(false);
    await settle();
    expect(sharedMotifOverlayCache.size()).toBe(0);
    expect(sharedMotifFrameCache.size()).toBe(1); // the captured frame is committed content
  });

  it("wipes the lane when the gesture ends, keeping the bound frame alive via its pin", async () => {
    setMotifPreviewProps("L1", { seconds: 9 });
    sprite = new MotifSprite({ layerId: "L1", motifId: "d1", fpsNum: 30, fpsDen: 1 });
    sprite.update(overlayView, 0, 5_000_000);
    await settle();
    expect(sharedMotifOverlayCache.size()).toBe(1);
    const shown = bound(sprite) as ImageBitmap;

    // Commit/cancel clears the pending patch → the lane's frames are garbage.
    resetMotifPreview();
    expect(sharedMotifOverlayCache.size()).toBe(0);
    // …and the sprite's still-bound lane frame was parked, not closed under
    // its texture (same retire path as LRU eviction) — dispose releases it.
    expect(shown.close).not.toHaveBeenCalled();
    sprite.dispose();
    expect(shown.close).toHaveBeenCalledOnce();
  });

  it("a lane-cached gesture frame binds from the lane on a later visit", async () => {
    setMotifPreviewProps("L1", { seconds: 9 });
    sprite = new MotifSprite({ layerId: "L1", motifId: "d1", fpsNum: 30, fpsDen: 1 });
    sprite.update(overlayView, 0, 5_000_000);
    await settle();
    expect(acquireLease).toHaveBeenCalledTimes(1);

    // A second sprite at the same gesture state hits the LANE — no recapture,
    // no committed-LRU read.
    const sibling = new MotifSprite({ layerId: "L2", motifId: "d1", fpsNum: 30, fpsDen: 1 });
    setMotifPreviewProps("L2", { seconds: 9 });
    sibling.update(overlayView, 0, 5_000_000);
    expect(getFrameMock).not.toHaveBeenCalled();
    expect(acquireLease).toHaveBeenCalledTimes(1);
    expect(captureMotif).toHaveBeenCalledOnce();
    expect(bound(sibling)).toBe(bound(sprite));
    sibling.dispose();
  });
});

describe("MotifSprite error placeholder", () => {
  // A 2D context that draws nothing: the placeholder's pixels are not the
  // point, which picture the sprite binds is.
  const context = new Proxy({}, { get: () => () => {}, set: () => true });
  const view: ResolvedMotifView = {
    motif_id: "gone", x: 0, y: 0, scale_x: 1, scale_y: 1, rotation_deg: 0,
    anchor_x: 0.5, anchor_y: 0.5, opacity: 1, src_in_us: 0, props: {},
  };
  beforeEach(() => {
    vi.stubGlobal("document", { createElement: () => ({ width: 0, height: 0, getContext: () => context }) });
    getMotifMock.mockReset().mockReturnValue(null);
    setProjectMotifs([], [{ motif_id: "gone", status: "missing", diagnostic: "" }]);
  });
  afterEach(() => { vi.unstubAllGlobals(); setProjectMotifs(); });

  it("draws an error placeholder over the canvas where the project records a Motif it cannot render", () => {
    const canvas = { width: 1080, height: 1920 };
    const sprite = new MotifSprite({ layerId: "L", motifId: "gone", fpsNum: 30, fpsDen: 1, canvasSize: () => canvas });
    try {
      sprite.update(view, 0, 5_000_000);
      expect(sprite.showsUnavailable).toBe(true);
      expect(sprite.stageReady).toBe(true);
      // It covers the canvas the layer draws into, whatever its shape...
      expect(sprite.sprite.texture.orig).toMatchObject(canvas);
      // ...from a bitmap of the same shape, never larger than it.
      const bitmap = sprite.sprite.texture.source!.resource as { width: number; height: number };
      expect(bitmap.width / bitmap.height).toBeCloseTo(canvas.width / canvas.height, 2);
      expect(bitmap.height).toBeLessThanOrEqual(canvas.height);
    } finally { sprite.dispose(); }
  });

  it("follows the canvas when it is resized under the placeholder", () => {
    let canvas = { width: 1920, height: 1080 };
    const sprite = new MotifSprite({ layerId: "L", motifId: "gone", fpsNum: 30, fpsDen: 1, canvasSize: () => canvas });
    try {
      sprite.update(view, 0, 5_000_000);
      expect(sprite.sprite.texture.orig).toMatchObject({ width: 1920, height: 1080 });
      canvas = { width: 1280, height: 1280 };
      sprite.update(view, 0, 5_000_000);
      expect(sprite.showsUnavailable).toBe(true);
      expect(sprite.sprite.texture.orig).toMatchObject({ width: 1280, height: 1280 });
    } finally { sprite.dispose(); }
  });

  it("draws nothing for an id the catalog has not heard of yet: a sync in flight is not a broken Motif", () => {
    const sprite = new MotifSprite({ layerId: "L", motifId: "pending", fpsNum: 30, fpsDen: 1 });
    try {
      sprite.update({ ...view, motif_id: "pending" }, 0, 5_000_000);
      expect(sprite.showsUnavailable).toBe(false);
      expect(sprite.stageReady).toBe(false);
    } finally { sprite.dispose(); }
  });

  it("gives the placeholder up as soon as the Motif renders again", () => {
    const sprite = new MotifSprite({ layerId: "L", motifId: "gone", fpsNum: 30, fpsDen: 1 });
    try {
      sprite.update(view, 0, 5_000_000);
      expect(sprite.showsUnavailable).toBe(true);
      getMotifMock.mockReturnValue({ manifest: { id: "gone", name: "Back", version: 1, size: [480, 480], default_duration_s: 5, props_schema: {}, content_hash: "r" }, hasParamsUi: false });
      sprite.refreshMotif();
      expect(sprite.showsUnavailable).toBe(false);
    } finally { sprite.dispose(); }
  });
});
