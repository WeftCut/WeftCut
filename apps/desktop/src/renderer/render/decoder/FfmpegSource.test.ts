import { beforeEach, describe, expect, it, vi } from "vitest";

// The lane trail is the only thing in this graph that reaches the LogBus, and
// it does so through `../../ipc`'s `window.api` bridge — absent in the node env.
const bus = vi.hoisted(() => ({ rows: [] as { message: string }[] }));
vi.mock("../../ipc", () => ({
  logEmit: async (input: { message: string }) => { bus.rows.push(input); },
}));
// Every spec injects its transport adapter. Mock the production WebGPU
// adapter so this module-level test does not load renderer-fence machinery.
vi.mock("./transports/GpuTransport", () => ({
  GpuTransport: class {},
}));

import { FfmpegSource } from "./FfmpegSource";
import { FrameRing } from "./FrameRing";
import { pickInitialLane, resetFfmpegCapabilitySession } from "./ffmpegCapability";
import { resetFfmpegLaneTrail } from "./ffmpegLaneTrail";
import { RESOURCE_CAPACITY_EXCEEDED } from '../../../shared/resource-policy';
import { CAPACITY_RETRY_MS } from "../../../shared/tuning";
import {
  HW_BUDGET_EXCEEDED,
  HW_BUDGET_RESERVATION_MISMATCH,
} from "../../../shared/ipc";
import type { DecodeTransport } from "./transports/DecodeTransport";
import { resolveSourceColor } from "./ffprobeColorSpace";

const HD = resolveSourceColor({ width: 1920, height: 1080 });

/// `errorDuringOpen`: the transport also calls `onError` before its open settles
/// (a GPU port error racing the open). A failed open must still be handled once.
function fakeTransport(opts?: { openRejects?: string; disposeRejects?: string; errorDuringOpen?: boolean }) {
  let frameCb: ((b: ImageBitmap, p: number, d: number) => void) | null = null;
  let errorCb: ((r: string) => void) | null = null;
  let eofCb: (() => void) | null = null;
  let streamEndCb: ((lastPtsUs: number) => void) | null = null;
  return {
    t: {
      open: opts?.openRejects
        ? vi.fn(async () => {
          if (opts.errorDuringOpen) errorCb?.(opts.openRejects!);
          throw new Error(opts.openRejects);
        })
        : vi.fn(async () => {}),
      requestFrameAt: vi.fn(),
      onFrame: (cb) => { frameCb = cb; },
      onError: (cb) => { errorCb = cb; },
      onEof: (cb) => { eofCb = cb; },
      onStreamEnd: (cb) => { streamEndCb = cb; },
      dispose: opts?.disposeRejects
        ? vi.fn(async () => { throw new Error(opts.disposeRejects); })
        : vi.fn(),
    } as DecodeTransport,
    emitFrame: (p: number) => frameCb?.({ width: 16, height: 16, close() {} } as unknown as ImageBitmap, p, 33),
    fail: (r: string) => errorCb?.(r),
    finishEof: () => eofCb?.(),
    finishStream: (lastPtsUs: number) => streamEndCb?.(lastPtsUs),
  };
}

describe("FfmpegSource — internal HW→SW fallback", () => {
  it("refills from ring coverage rather than issuing an IPC request for every display tick", async () => {
    const gpu = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "refill", mediaId: "m", sourcePath: "clip.mp4", sourceColor: HD, componentAvailable: true, forceLane: "hardware" },
      { makeGpu: () => gpu.t },
    );
    let frontier = -1;
    gpu.t.requestFrameAt = vi.fn((t: number) => {
      // Native's existing 500 ms autonomous horizon. Only produce new frames.
      for (let f = Math.max(frontier + 1, Math.floor(t / 16_667)); f <= Math.floor((t + 500_000) / 16_667); f++) {
        src.ring.push({width: 16, height: 16, close() {}} as ImageBitmap, f * 16_667, 16_667);
        frontier = f;
      }
    });
    // A ring with the source ring's defaults, anchored at each tick, gives the
    // lookbehind window the source ring must have trimmed to on that tick.
    const reference = new FrameRing();
    const requestTicks: number[] = [];
    try {
      for (let f = 0; f < 180; f++) {
        const before = vi.mocked(gpu.t.requestFrameAt).mock.calls.length;
        await src.requestFrameAt(f * 16_667);
        if (vi.mocked(gpu.t.requestFrameAt).mock.calls.length > before) requestTicks.push(f);
        expect(src.ring.containsPts(f * 16_667)).toBe(true);
        // Skipping the IPC must not skip the anchor: eviction runs every tick.
        reference.setAnchor(f * 16_667);
        expect(reference.needsFrameAt(src.ring.firstPtsUs()! + 16_667)).toBe(true);
      }
      // Each refill leaves a 500 ms horizon in the ring, so the ticks after it
      // are served from coverage: no two adjacent ticks both go to the transport.
      expect(requestTicks.length).toBeGreaterThan(1);
      for (let i = 1; i < requestTicks.length; i++) {
        expect(requestTicks[i]! - requestTicks[i - 1]!).toBeGreaterThan(1);
      }
    } finally { src.dispose(); reference.dispose(); }
  });
  it("only dispatches the newest target when a cold open completes", async () => {
    const gpu = fakeTransport();
    let release!: () => void;
    gpu.t.open = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const src = new FfmpegSource(
      { layerId: "cold", mediaId: "m", sourcePath: "clip.mp4", sourceColor: HD, componentAvailable: true, forceLane: "hardware" },
      { makeGpu: () => gpu.t },
    );
    try {
      const requests = [0, 33_333, 66_667, 100_000].map(t => src.requestFrameAt(t));
      release();
      await Promise.all(requests);
      expect(gpu.t.requestFrameAt).toHaveBeenCalledTimes(1);
      expect(gpu.t.requestFrameAt).toHaveBeenCalledWith(100_000);
    } finally { src.dispose(); }
  });
  it("starts on hardware, and on HW error swaps to software in place keeping the ring", async () => {
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const onFatal = vi.fn();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => gpu.t, makeSw: () => sw.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }) },
    );
    src.onFatalError(onFatal);
    expect(src.currentDecodeDevice()).toBeNull();
    await src.ensureReady();
    expect(src.currentLane()).toBe("hardware");
    expect(src.currentDecodeDevice()).toEqual({ kind: 'hardware', backend: 'hardware', device: null });
    gpu.emitFrame(1000);
    expect(src.ring.size()).toBe(1);

    gpu.fail("gpu-device-lost");                // HW dies mid-playback
    await new Promise((r) => setTimeout(r, 0));  // allow the in-place swap
    expect(gpu.t.dispose).toHaveBeenCalled();
    expect(sw.t.open).toHaveBeenCalled();
    expect(src.currentLane()).toBe("software");
    expect(src.currentDecodeDevice()).toEqual({ kind: 'software', backend: 'ffmpeg', device: null });
    expect(src.isDowngraded()).toBe(true);
    expect(src.hardwareEvidence().diagnostic).toEqual({ kind: 'failed', reason: 'gpu-device-lost' });
    expect(src.hardwareEvidence().fallbackCount).toBeGreaterThan(0);
    expect(onFatal).not.toHaveBeenCalled();      // fully internal — no external signal
    sw.emitFrame(1033);
    expect(src.ring.size()).toBe(2);             // SAME ring kept its earlier frame
    gpu.emitFrame(10_000_000);                  // retired transport completes late
    gpu.finishEof();
    gpu.fail("late old error");
    expect(src.ring.lastPtsUs()).toBe(1033);
    await src.requestFrameAt(2_000);
    expect(sw.t.requestFrameAt).toHaveBeenCalledWith(2_000);
    expect(onFatal).not.toHaveBeenCalled();
    src.dispose();
    expect(src.currentDecodeDevice()).toBeNull();
  });

  it("fires onFatalError only when SW also fails (total failure)", async () => {
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const onFatal = vi.fn();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => gpu.t, makeSw: () => sw.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }) },
    );
    src.onFatalError(onFatal);
    await src.ensureReady();
    gpu.fail("gpu-error");
    await new Promise((r) => setTimeout(r, 0));
    sw.fail("sw-decode-error");                  // SW dies too
    await new Promise((r) => setTimeout(r, 0));
    expect(onFatal).toHaveBeenCalledWith(expect.stringContaining("sw-decode-error"));
    expect(src.currentDecodeDevice()).toBeNull();
  });

  it("stops nudging the transport once eof fires (mod B)", async () => {
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => gpu.t, makeSw: () => sw.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }) },
    );
    await src.ensureReady();

    await src.requestFrameAt(1000);
    expect(gpu.t.requestFrameAt).toHaveBeenCalledTimes(1);

    gpu.finishEof();                             // transport signals end-of-stream
    await src.requestFrameAt(2000);
    // No further IPC nudge past eof — FfmpegSource owns the gate.
    expect(gpu.t.requestFrameAt).toHaveBeenCalledTimes(1);
  });

  it("stops nudging while the ring's lookahead is full, and resumes as it drains", async () => {
    // The lane's brake — bounds what the decoder PRODUCES, not just what the
    // ring keeps.
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => gpu.t, makeSw: () => sw.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }) },
    );
    await src.ensureReady();

    gpu.emitFrame(0);
    gpu.emitFrame(1_500_000);          // a full second of lookahead past the anchor below
    await src.requestFrameAt(100_000); // target inside the ring, so no stranded-flush
    expect(src.isLookaheadFull()).toBe(true);
    expect(gpu.t.requestFrameAt).toHaveBeenCalledTimes(0);

    // Playhead advances; the same cached tail is no longer a full window ahead.
    await src.requestFrameAt(1_400_000);
    expect(gpu.t.requestFrameAt).toHaveBeenCalledWith(1_400_000);
  });

  it("keeps evicting via the ring anchor after eof, even though the transport is no longer nudged", async () => {
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => gpu.t, makeSw: () => sw.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }) },
    );
    await src.ensureReady();

    gpu.emitFrame(0);                            // low-pts frames, still inside the ring
    gpu.emitFrame(33_333);
    expect(src.ring.size()).toBe(2);

    gpu.finishEof();                             // transport signals end-of-stream
    // Default lookbehind is 500_000us; a target far past that should evict
    // the older frame via setAnchor, even though eof gates the IPC nudge.
    // The newest stays: past the end it is the frame for later times.
    await src.requestFrameAt(2_000_000);

    expect(gpu.t.requestFrameAt).toHaveBeenCalledTimes(0); // still gated post-eof
    expect(src.ring.fate.evicted).toBe(1);                 // but the anchor still advanced and evicted
    expect(src.ring.firstPtsUs()).toBe(33_333);
  });

  it("serves the last frame once the session reports the stream ends on it, and keeps requesting", async () => {
    // The session answers a target past the stream's last frame with that
    // frame, then its end. The ring must serve that frame from behind its
    // window; the end must not gate requests as an eof does.
    const sw = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeSw: () => sw.t, pickLane: async () => ({ lane: "software" as const, hwLane: null, device: null }) },
    );
    await src.ensureReady();
    await src.requestFrameAt(12_000_000);
    expect(sw.t.requestFrameAt).toHaveBeenLastCalledWith(12_000_000);
    sw.emitFrame(9_966_667); // the last frame, ending at 10 s
    sw.finishStream(9_966_667);
    expect(src.ring.selectFrame(12_000_000)?.ptsUs).toBe(9_966_667);
    await src.requestFrameAt(12_033_333);
    expect(sw.t.requestFrameAt).toHaveBeenLastCalledWith(12_033_333);
  });

  it("on the hardware lane, an end both stops requests and names the last frame: a seek deep into the tail shows it", async () => {
    // Paused in the picture's last half second: the session decodes to the
    // end, then a seek lands more than a lookbehind past the last frame.
    const gpu = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => gpu.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }) },
    );
    await src.ensureReady();
    await src.requestFrameAt(9_800_000);
    for (const p of [9_800_000, 9_833_333, 9_866_667, 9_900_000, 9_933_333, 9_966_667]) gpu.emitFrame(p);
    gpu.finishEof();
    gpu.finishStream(9_966_667);
    const asked = vi.mocked(gpu.t.requestFrameAt).mock.calls.length;
    // Composited before the anchor moves, and after.
    expect(src.ring.selectFrame(10_700_000)?.ptsUs).toBe(9_966_667);
    await src.requestFrameAt(10_700_000);
    expect(src.ring.selectFrame(10_700_000)?.ptsUs).toBe(9_966_667);
    expect(vi.mocked(gpu.t.requestFrameAt).mock.calls.length, "past the end, nothing more is asked").toBe(asked);
    src.dispose();
  });

  it("threads media width/height into pickInitialLane for classKey correctness (mod C)", async () => {
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const pickLane = vi.fn(async () => ({ lane: "hardware" as const, hwLane: null, device: null }));
    const src = new FfmpegSource(
      {
        layerId: "L",
        mediaId: "m",
        sourcePath: "C:/x.mp4", sourceColor: HD,
        codec: "h264",
        pixFmt: "yuv420p",
        width: 3840,
        height: 2160,
        componentAvailable: true,
      },
      { makeGpu: () => gpu.t, makeSw: () => sw.t, pickLane },
    );
    await src.ensureReady();
    expect(pickLane).toHaveBeenCalledWith(
      expect.objectContaining({ width: 3840, height: 2160 }),
      undefined,
      "C:/x.mp4",
    );
  });
});

describe("FfmpegSource — HW open failure fallback", () => {
  it("serves the software spill after a refused promotion without reclaiming or retrying again", async () => {
    const gpu = fakeTransport({ openRejects: HW_BUDGET_EXCEEDED });
    const original = fakeTransport();
    const resumed = fakeTransport();
    const reclaim = vi.fn(() => false);
    const src = new FfmpegSource(
      { layerId: "clip", mediaId: "clip", sourcePath: "clip.mp4", sourceColor: HD, componentAvailable: true },
      {
        pickLane: async () => ({ lane: "hardware", hwLane: "d3d11va", device: null }),
        makeGpu: () => gpu.t,
        makeSw: vi.fn(() => resumed.t).mockReturnValueOnce(original.t),
        reclaimRetainedCapacity: reclaim,
      },
    );
    await src.ensureReady();
    expect(src.isBudgetSpill()).toBe(true);
    reclaim.mockClear();
    vi.mocked(gpu.t.open).mockClear();
    await src.retryHardwareAfterReclaim();
    await src.requestFrameAt(42);
    expect(resumed.t.requestFrameAt).toHaveBeenCalledWith(42);
    expect(src.isBudgetSpill()).toBe(true);
    expect(gpu.t.open).toHaveBeenCalledOnce();
    expect(reclaim).not.toHaveBeenCalled();
    src.dispose();
  });

  it("retries hardware before spilling when the pool reclaims retained capacity", async () => {
    const blocked = fakeTransport({ openRejects: HW_BUDGET_EXCEEDED });
    const admitted = fakeTransport();
    const sw = fakeTransport();
    const reclaimRetainedCapacity = vi.fn(() => true);
    const gpuAttempts = [blocked, admitted];
    const src = new FfmpegSource(
      {
        layerId: "upcoming",
        mediaId: "m",
        sourcePath: "C:/x.mp4", sourceColor: HD,
        codec: "h264",
        pixFmt: "yuv420p",
        componentAvailable: true,
      },
      {
        makeGpu: () => gpuAttempts.shift()!.t,
        makeSw: () => sw.t,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }),
        reclaimRetainedCapacity,
      },
    );

    await src.ensureReady();

    expect(reclaimRetainedCapacity).toHaveBeenCalledOnce();
    expect(blocked.t.dispose).toHaveBeenCalledOnce();
    expect(admitted.t.open).toHaveBeenCalledOnce();
    expect(sw.t.open).not.toHaveBeenCalled();
    expect(src.currentLane()).toBe("hardware");
    expect(src.isDowngraded()).toBe(false);
  });

  it("waits for the retained session's lease release before retrying hardware", async () => {
    const blocked = fakeTransport({ openRejects: HW_BUDGET_EXCEEDED });
    const admitted = fakeTransport();
    const sw = fakeTransport();
    const gpuAttempts = [blocked, admitted];
    let finishLeaseRelease!: (released: boolean) => void;
    const leaseReleased = new Promise<boolean>((resolve) => {
      finishLeaseRelease = resolve;
    });
    const src = new FfmpegSource(
      {
        layerId: "upcoming",
        mediaId: "m",
        sourcePath: "C:/x.mp4", sourceColor: HD,
        codec: "h264",
        pixFmt: "yuv420p",
        componentAvailable: true,
      },
      {
        makeGpu: () => gpuAttempts.shift()!.t,
        makeSw: () => sw.t,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }),
        reclaimRetainedCapacity: () => leaseReleased,
      },
    );

    const ready = src.ensureReady();
    await vi.waitFor(() => {
      expect(blocked.t.dispose).toHaveBeenCalledOnce();
    });
    expect(admitted.t.open).not.toHaveBeenCalled();

    finishLeaseRelease(true);
    await ready;

    expect(admitted.t.open).toHaveBeenCalledOnce();
    expect(src.currentLane()).toBe("hardware");
  });

  it("still opens the software spill when rejected-HW cleanup and reclaim fail", async () => {
    const blocked = fakeTransport({
      openRejects: HW_BUDGET_EXCEEDED,
      disposeRejects: "close failed",
    });
    const sw = fakeTransport();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const src = new FfmpegSource(
      {
        layerId: "upcoming",
        mediaId: "m",
        sourcePath: "C:/x.mp4", sourceColor: HD,
        codec: "h264",
        pixFmt: "yuv420p",
        componentAvailable: true,
      },
      {
        makeGpu: () => blocked.t,
        makeSw: () => sw.t,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }),
        reclaimRetainedCapacity: async () => {
          throw new Error("reclaim failed");
        },
      },
    );

    await expect(src.ensureReady()).resolves.toBeUndefined();

    expect(src.currentLane()).toBe("software");
    expect(sw.t.open).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("transport close failed"),
      expect.any(Error),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("capacity reclaim failed"),
      expect.any(Error),
    );
  });

  it("falls back to SW in place when the HARDWARE open() rejects (budget/device-loss at open)", async () => {
    const gpu = fakeTransport({ openRejects: "hw-budget-exceeded" });
    const sw = fakeTransport();
    const onFatal = vi.fn();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => gpu.t, makeSw: () => sw.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }) },
    );
    src.onFatalError(onFatal);

    await expect(src.ensureReady()).resolves.toBeUndefined();

    expect(gpu.t.dispose).toHaveBeenCalled();
    expect(src.currentLane()).toBe("software");
    expect(src.isDowngraded()).toBe(true);
    expect(sw.t.open).toHaveBeenCalled();
    expect(onFatal).not.toHaveBeenCalled();

    sw.emitFrame(1000);
    expect(src.ring.size()).toBe(1);
  });

  it("surfaces total failure when both HARDWARE and SOFTWARE open() reject", async () => {
    const gpu = fakeTransport({ openRejects: "hw-budget-exceeded" });
    const sw = fakeTransport({ openRejects: "sw-open-failed" });
    const onFatal = vi.fn();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => gpu.t, makeSw: () => sw.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }) },
    );
    src.onFatalError(onFatal);

    await expect(src.ensureReady()).rejects.toThrow("sw-open-failed");

    expect(onFatal).toHaveBeenCalledWith(expect.stringContaining("sw-open-failed"));
  });

  it("does NOT fall back when the lane is forced (bench) and the forced HARDWARE open() rejects", async () => {
    const gpu = fakeTransport({ openRejects: "hw-budget-exceeded" });
    const sw = fakeTransport();
    const onFatal = vi.fn();
    const src = new FfmpegSource(
      {
        layerId: "L",
        mediaId: "m",
        sourcePath: "C:/x.mp4", sourceColor: HD,
        codec: "h264",
        pixFmt: "yuv420p",
        componentAvailable: true,
        forceLane: "hardware",
      },
      { makeGpu: () => gpu.t, makeSw: () => sw.t },
    );
    src.onFatalError(onFatal);

    await expect(src.ensureReady()).rejects.toThrow("hw-budget-exceeded");

    expect(onFatal).toHaveBeenCalledWith(expect.stringContaining("hw-budget-exceeded"));
    expect(sw.t.open).not.toHaveBeenCalled();
  });
});

describe("FfmpegSource — hardware transport routing by HW lane", () => {
  it("routes a resolved NVDEC copy-back lane through the SW transport (not the GPU one)", async () => {
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "/tmp/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      {
        makeGpu: () => gpu.t,
        makeSw: () => sw.t,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: "nvdec", device: null }),
      },
    );
    await src.ensureReady();
    // Copy-back: decode on the GPU, frames ship over the SAME byte transport.
    expect(src.currentLane()).toBe("hardware");
    expect(src.currentDecodeDevice()).toEqual({ kind: 'hardware', backend: 'nvdec', device: null });
    expect(sw.t.open).toHaveBeenCalled();
    expect(gpu.t.open).not.toHaveBeenCalled();
  });

  it("routes a resolved VAAPI copy-back lane through the SW transport", async () => {
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "/tmp/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      {
        makeGpu: () => gpu.t,
        makeSw: () => sw.t,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: "vaapi", device: "/dev/dri/renderD128" }),
      },
    );
    await src.ensureReady();
    expect(src.currentLane()).toBe("hardware");
    expect(src.currentDecodeDevice()).toEqual({ kind: 'hardware', backend: 'vaapi', device: '/dev/dri/renderD128' });
    expect(sw.t.open).toHaveBeenCalled();
    expect(gpu.t.open).not.toHaveBeenCalled();
  });

  it("routes a resolved VideoToolbox copy-back lane through the SW transport (macOS, issue #10)", async () => {
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "/tmp/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      {
        makeGpu: () => gpu.t,
        makeSw: () => sw.t,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: "videotoolbox", device: null }),
      },
    );
    await src.ensureReady();
    // Same posture as nvdec/vaapi: decode on the OS media engine, frames ship
    // NV12 over the SAME byte transport (ADR 0029).
    expect(src.currentLane()).toBe("hardware");
    expect(sw.t.open).toHaveBeenCalled();
    expect(gpu.t.open).not.toHaveBeenCalled();
  });

  it("routes the Windows shared-texture lane (d3d11va) through the GPU transport", async () => {
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      {
        makeGpu: () => gpu.t,
        makeSw: () => sw.t,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }),
      },
    );
    await src.ensureReady();
    expect(src.currentLane()).toBe("hardware");
    expect(gpu.t.open).toHaveBeenCalled();
    expect(sw.t.open).not.toHaveBeenCalled();
  });
});

// The transport FORMAT decision at the byte-shipping seam. A 10-bit source on
// the videotoolbox lane opens I420P10; every other combination stays NV12 (no
// `outFormat` key at all — the seam's exact-match payload IS the regression
// guard for "software behavior unchanged").
describe("FfmpegSource — I420P10 profile for a 10-bit source on the videotoolbox lane", () => {
  const proresInit = {
    layerId: "L", mediaId: "m", sourcePath: "/tmp/x.mov", sourceColor: HD,
    codec: "prores", pixFmt: "yuv422p10le", componentAvailable: true,
  };

  it("opens the videotoolbox transport with outFormat I420P10 for a 10-bit source", async () => {
    const makeSw = vi.fn(() => fakeTransport().t);
    const src = new FfmpegSource(proresInit, {
      makeSw,
      pickLane: async () => ({ lane: "hardware" as const, hwLane: "videotoolbox", device: null }),
    });
    await src.ensureReady();
    expect(makeSw).toHaveBeenCalledWith({
      accel: { lane: "videotoolbox", device: null },
      scaleDiv: 1,
      cadenceDiv: 1,
      outFormat: "I420P10",
    });
  });

  it("applies the playback-resolution divisor to the p10 profile (4K IPC stays bounded)", async () => {
    const makeSw = vi.fn(() => fakeTransport().t);
    const src = new FfmpegSource(
      { ...proresInit, width: 3840, height: 2160, playbackScaleDiv: 2 },
      {
        makeSw,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: "videotoolbox", device: null }),
      },
    );
    await src.ensureReady();
    // Same divisor path as NV12 — native downscales BEFORE packing, so a ½-res
    // p10 frame crosses IPC at a quarter of the bytes (and still satisfies the
    // adapter's layout contract; the Rust side owns the even-dim math).
    expect(makeSw).toHaveBeenCalledWith({
      accel: { lane: "videotoolbox", device: null },
      scaleDiv: 2,
      cadenceDiv: 1,
      outFormat: "I420P10",
    });
  });

  it("keeps an 8-bit source on the videotoolbox lane NV12 (no outFormat key)", async () => {
    const makeSw = vi.fn(() => fakeTransport().t);
    const src = new FfmpegSource(
      { ...proresInit, sourcePath: "/tmp/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p" },
      {
        makeSw,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: "videotoolbox", device: null }),
      },
    );
    await src.ensureReady();
    expect(makeSw).toHaveBeenCalledWith({
      accel: { lane: "videotoolbox", device: null },
      scaleDiv: 1,
      cadenceDiv: 1,
    });
  });

  it("keeps the software lane NV12 for the SAME 10-bit source (probe declined — fallback intact, output not widened)", async () => {
    const makeSw = vi.fn(() => fakeTransport().t);
    const src = new FfmpegSource(proresInit, {
      makeSw,
      // The VT probe failed on this host (e.g. no ProRes engine): software lane.
      pickLane: async () => ({ lane: "software" as const, hwLane: null, device: null }),
    });
    await src.ensureReady();
    expect(src.currentLane()).toBe("software");
    expect(makeSw).toHaveBeenCalledWith({ scaleDiv: 1, cadenceDiv: 1 });
  });

  it("the in-place HW→SW fallback re-opens NV12, not p10 (the software lane is never widened)", async () => {
    const opened: ReturnType<typeof fakeTransport>[] = [];
    const profiles: unknown[] = [];
    const makeSw = vi.fn((profile?: unknown) => {
      profiles.push(profile);
      const t = fakeTransport();
      opened.push(t);
      return t.t;
    });
    const src = new FfmpegSource(proresInit, {
      makeSw,
      pickLane: async () => ({ lane: "hardware" as const, hwLane: "videotoolbox", device: null }),
    });
    await src.ensureReady();
    expect(profiles[0]).toMatchObject({ outFormat: "I420P10" });
    // A runtime videotoolbox transport failure falls to software in place…
    opened[0]!.fail("vt session died");
    await vi.waitFor(() => expect(makeSw).toHaveBeenCalledTimes(2));
    expect(src.currentLane()).toBe("software");
    // …and the software re-open carries NO outFormat key: NV12, today's path.
    expect(profiles[1]).toEqual({ scaleDiv: 1, cadenceDiv: 1 });
  });
});

describe("FfmpegSource — HW open failure: capacity vs capability", () => {
  // Locks the capacity/capability split: only a CAPABILITY failure may reach
  // `markHwUnusable` — see the LANDMINE in FfmpegSource.ts for why.
  const openFails = (
    reason: string,
    options: { width?: number | null; height?: number | null; playbackScaleDiv?: number } = {},
  ) => {
    const gpu = fakeTransport({ openRejects: reason });
    const sw = fakeTransport();
    const makeSw = vi.fn(() => sw.t);
    const src = new FfmpegSource(
      {
        layerId: "L",
        mediaId: "m-cap",
        sourcePath: "C:/x.mp4", sourceColor: HD,
        codec: "h264",
        pixFmt: "yuv420p",
        componentAvailable: true,
        width: options.width ?? 3840,
        height: options.height ?? 2160,
        ...(options.playbackScaleDiv !== undefined
          ? { playbackScaleDiv: options.playbackScaleDiv }
          : {}),
      },
      {
        makeGpu: () => gpu.t,
        makeSw,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }),
      },
    );
    return { src, gpu, sw, makeSw };
  };

  /// Ask the REAL resolver what the next open for this media would pick, with a
  /// probe stub that always reports hardware available. A marked media short-
  /// circuits to software WITHOUT probing, so `probed` distinguishes the two
  /// states without needing the marker set exported.
  const nextOpenLane = async (mediaId: string) => {
    let probed = false;
    const res = await pickInitialLane(
      { mediaId, codec: "h264", pixFmt: "yuv420p", width: 3840, height: 2160, componentAvailable: true },
      async () => { probed = true; return { ok: true, lane: "d3d11va", device: null }; },
      "C:/x.mp4",
    );
    return { lane: res.lane, probed };
  };

  beforeEach(() => resetFfmpegCapabilitySession());

  it.each(['d3d11va', 'nvdec', 'vaapi', 'videotoolbox', 'software'] as const)(
    'recovers %s after global pressure without changing quality or poisoning capability', async lane => {
      const transport = fakeTransport({ openRejects: RESOURCE_CAPACITY_EXCEEDED });
      const time = vi.spyOn(performance, 'now').mockReturnValue(0);
      const fatal = vi.fn();
      const src = new FfmpegSource({ layerId: 'pressure', mediaId: 'm-cap', sourcePath: 'fixture', sourceColor: HD, componentAvailable: true }, {
        makeGpu: () => transport.t, makeSw: () => transport.t,
        pickLane: async () => lane === 'software' ? { lane: 'software', hwLane: null, device: null }
          : { lane: 'hardware', hwLane: lane, device: null },
      });
      src.onFatalError(fatal);
      try {
        await expect(src.ensureReady()).rejects.toThrow(RESOURCE_CAPACITY_EXCEEDED);
        expect(fatal).not.toHaveBeenCalled();
        expect(await nextOpenLane('m-cap')).toEqual({ lane: 'hardware', probed: true });
        vi.mocked(transport.t.open).mockResolvedValue(undefined);
        time.mockReturnValue(CAPACITY_RETRY_MS - 1);
        await expect(src.ensureReady()).rejects.toThrow(RESOURCE_CAPACITY_EXCEEDED);
        expect(transport.t.open).toHaveBeenCalledTimes(1);
        time.mockReturnValue(CAPACITY_RETRY_MS);
        await src.ensureReady();
        expect(transport.t.open).toHaveBeenCalledTimes(2);
        expect(src.currentLane()).toBe(lane === 'software' ? 'software' : 'hardware');
      } finally { await src.disposeAndWait(); time.mockRestore(); }
    },
  );

  it("falls back to software for a budget failure WITHOUT marking the media", async () => {
    const { src, sw, makeSw } = openFails(HW_BUDGET_EXCEEDED);
    await src.ensureReady();
    expect(src.currentLane()).toBe("software"); // this open degrades…
    expect(sw.t.open).toHaveBeenCalled();
    expect(makeSw).toHaveBeenCalledWith({
      scaleDiv: 4,
      cadenceDiv: 2,
    });
    // …but the media's verdict is untouched, so the NEXT open re-probes and takes
    // hardware again once a session frees up.
    expect(await nextOpenLane("m-cap")).toEqual({ lane: "hardware", probed: true });
  });

  it("treats native dimension drift as transient without applying the budget spill profile", async () => {
    const { src, makeSw } = openFails(
      `${HW_BUDGET_RESERVATION_MISMATCH}: reserved 3840x2160, native opened 1920x1080`,
      { playbackScaleDiv: 2 },
    );
    await src.ensureReady();

    expect(src.currentLane()).toBe("software");
    expect(makeSw).toHaveBeenCalledWith({
      scaleDiv: 2,
      cadenceDiv: 1,
    });
    expect(await nextOpenLane("m-cap")).toEqual({ lane: "hardware", probed: true });
  });

  it("still records a genuine capability failure (device lost at open)", async () => {
    const { src } = openFails("d3d11 device creation failed");
    await src.ensureReady();
    expect(src.currentLane()).toBe("software");
    // Sticky, as intended: the next open skips hardware without even probing.
    expect(await nextOpenLane("m-cap")).toEqual({ lane: "software", probed: false });
  });
});

describe("FfmpegSource — live playback-resolution change", () => {
  /// The streamId this transport was opened with. A fresh one per open is what
  /// stops late frames from a swapped-out transport landing in the ring.
  const streamIdOf = (t: ReturnType<typeof fakeTransport>): string =>
    vi.mocked(t.t.open).mock.calls[0]![0].streamId;

  /// A source on a lane that SHIPS BYTES (software here; the Linux copy-back
  /// lanes ride the same transport), with `makeSw` handing out a FRESH fake per
  /// open so the re-open is distinguishable from the original.
  const swSource = () => {
    const opened: ReturnType<typeof fakeTransport>[] = [];
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mov", sourceColor: HD, codec: "prores", pixFmt: "yuv422p10le", componentAvailable: true },
      {
        makeGpu: () => fakeTransport().t,
        makeSw: () => { const t = fakeTransport(); opened.push(t); return t.t; },
        pickLane: async () => ({ lane: "software" as const, hwLane: null, device: null }),
      },
    );
    return { src, opened };
  };

  it("does nothing when the divisor is unchanged", async () => {
    const { src, opened } = swSource();
    await src.ensureReady();
    expect(opened).toHaveLength(1);

    src.setPlaybackScaleDiv(1); // already 1 (the init default)
    await new Promise((r) => setTimeout(r, 0));

    expect(opened).toHaveLength(1);
    expect(opened[0]!.t.dispose).not.toHaveBeenCalled();
  });

  it("re-opens in place on the SAME lane with a fresh streamId, keeping the ring", async () => {
    const { src, opened } = swSource();
    await src.ensureReady();
    await src.requestFrameAt(1_000_000);
    opened[0]!.emitFrame(1_000_000);
    expect(src.ring.size()).toBe(1);

    src.setPlaybackScaleDiv(2);
    await new Promise((r) => setTimeout(r, 0));

    expect(opened).toHaveLength(2);
    expect(opened[0]!.t.dispose).toHaveBeenCalled();     // old transport torn down
    expect(src.currentLane()).toBe("software");          // NOT a lane change
    expect(streamIdOf(opened[1]!)).not.toBe(streamIdOf(opened[0]!));
    expect(src.ring.size()).toBe(1);                     // SAME ring — no black frame
    // The new transport resumes at the last target without the caller asking.
    expect(opened[1]!.t.requestFrameAt).toHaveBeenCalledWith(1_000_000);
    opened[1]!.emitFrame(1_033_333);
    expect(src.ring.size()).toBe(2);                     // frames land in that same ring
  });

  it("leaves the Windows shared-texture lane alone (no IPC pixels to shrink)", async () => {
    // d3d11va frames never cross IPC, so the divisor cannot help there — and a
    // pointless close+re-open would gamble a scarce HW session slot.
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      {
        makeGpu: () => gpu.t,
        makeSw: () => sw.t,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }),
      },
    );
    await src.ensureReady();

    src.setPlaybackScaleDiv(4);
    await new Promise((r) => setTimeout(r, 0));

    expect(gpu.t.dispose).not.toHaveBeenCalled();
    expect(gpu.t.open).toHaveBeenCalledTimes(1);
    expect(sw.t.open).not.toHaveBeenCalled();
  });

  it("carries a divisor set while on hardware into a later software fallback", async () => {
    // The value is recorded even when the current lane can't use it, so the
    // fallback transport opens at the user's setting rather than full res.
    const gpu = fakeTransport();
    const opened: ReturnType<typeof fakeTransport>[] = [];
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m-carry", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      {
        makeGpu: () => gpu.t,
        makeSw: () => { const t = fakeTransport(); opened.push(t); return t.t; },
        pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }),
      },
    );
    await src.ensureReady();
    src.setPlaybackScaleDiv(4);
    expect(opened).toHaveLength(0); // recorded only — no HW churn

    gpu.fail("gpu-device-lost");
    await new Promise((r) => setTimeout(r, 0));
    expect(src.currentLane()).toBe("software");
    expect(opened).toHaveLength(1); // opened by the fallback, reading the live divisor
  });
});

describe("FfmpegSource — lane transitions leave a trail", () => {
  // The lane is deliberately absent from the resolved decode key (ADR 0030), so
  // the resolution trail cannot see it move; `ffmpegLaneTrail` is the channel
  // that can. What matters here is the COUNT — once per transition, never per
  // open and never per frame.
  beforeEach(() => {
    bus.rows.length = 0;
    resetFfmpegLaneTrail();
    resetFfmpegCapabilitySession();
  });

  const hwSource = (
    layerId: string,
    mediaId: string,
    gpu: ReturnType<typeof fakeTransport>,
    sw: ReturnType<typeof fakeTransport>,
  ) =>
    new FfmpegSource(
      { layerId, mediaId, sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => gpu.t, makeSw: () => sw.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }) },
    );

  it("emits exactly one row, naming the reason, when the hardware open overflows the budget", async () => {
    // The hardware open THREW, so nothing ever recorded "hardware" — the row
    // exists only because the fallback tells the trail what it left.
    const src = hwSource("L-of", "m-of", fakeTransport({ openRejects: HW_BUDGET_EXCEEDED }), fakeTransport());
    await src.ensureReady();

    expect(src.currentLane()).toBe("software");
    expect(bus.rows).toHaveLength(1);
    expect(bus.rows[0]!.message).toContain("layer L-of");
    expect(bus.rows[0]!.message).toContain("media m-of");
    expect(bus.rows[0]!.message).toContain("hardware → software");
    expect(bus.rows[0]!.message).toContain(HW_BUDGET_EXCEEDED);
  });

  it("clears the failed diagnostic on promotion while preserving fallback history", async () => {
    const gpu = fakeTransport({ openRejects: HW_BUDGET_EXCEEDED });
    const src = hwSource("clip", "media", gpu, fakeTransport());
    await src.ensureReady();
    expect(src.hardwareEvidence()).toEqual({
      diagnostic: { kind: "failed", reason: HW_BUDGET_EXCEEDED }, fallbackCount: 1,
    });
    vi.mocked(gpu.t.open).mockResolvedValue(undefined);
    await src.retryHardwareAfterReclaim();
    expect(src.currentLane()).toBe("hardware");
    expect(src.hardwareEvidence()).toEqual({ diagnostic: null, fallbackCount: 1 });
    src.dispose();
  });

  it("emits a second row for the return trip once a hardware session frees up", async () => {
    // The budget is per-open and never sticky, so the same clip re-promotes on
    // its next open. Silence there would read as "still on software".
    const overflowed = hwSource("L-rt", "m-rt", fakeTransport({ openRejects: HW_BUDGET_EXCEEDED }), fakeTransport());
    await overflowed.ensureReady();
    overflowed.dispose();

    const promoted = hwSource("L-rt", "m-rt", fakeTransport(), fakeTransport());
    await promoted.ensureReady();

    expect(promoted.currentLane()).toBe("hardware");
    expect(bus.rows).toHaveLength(2);
    expect(bus.rows[1]!.message).toContain("software → hardware");
  });

  it("emits one row for the runtime HW→SW swap and nothing more as frames flow", async () => {
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const src = hwSource("L-loss", "m-loss", gpu, sw);
    await src.ensureReady();
    expect(bus.rows).toHaveLength(0); // the first open is not a transition

    gpu.fail("gpu-device-lost");
    await new Promise((r) => setTimeout(r, 0));
    expect(bus.rows).toHaveLength(1);
    expect(bus.rows[0]!.message).toContain("hardware → software (gpu-device-lost)");

    for (let i = 0; i < 30; i++) {
      await src.requestFrameAt(i * 33_333);
      sw.emitFrame(i * 33_333);
    }
    expect(bus.rows).toHaveLength(1); // per transition, not per frame
  });

  it("says nothing at all when no transition happens", async () => {
    const gpu = fakeTransport();
    const src = hwSource("L-quiet", "m-quiet", gpu, fakeTransport());
    await src.ensureReady();
    for (let i = 0; i < 30; i++) {
      await src.requestFrameAt(i * 33_333);
      gpu.emitFrame(i * 33_333);
    }
    expect(src.currentLane()).toBe("hardware");
    expect(bus.rows).toEqual([]);
  });

  it("says nothing on the same-lane playback-resolution re-open", async () => {
    // `setPlaybackScaleDiv` reuses the fallback's dispose-and-`openLane`
    // mechanism, so the trail — not the call site — is what keeps it quiet.
    const src = new FfmpegSource(
      { layerId: "L-scale", mediaId: "m-scale", sourcePath: "C:/x.mov", sourceColor: HD, codec: "prores", pixFmt: "yuv422p10le", componentAvailable: true },
      {
        makeGpu: () => fakeTransport().t,
        makeSw: () => fakeTransport().t,
        pickLane: async () => ({ lane: "software" as const, hwLane: null, device: null }),
      },
    );
    await src.ensureReady();
    src.setPlaybackScaleDiv(2);
    await new Promise((r) => setTimeout(r, 0));
    src.setPlaybackScaleDiv(4);
    await new Promise((r) => setTimeout(r, 0));

    expect(src.currentLane()).toBe("software");
    expect(bus.rows).toEqual([]);
  });
});

describe("FfmpegSource — backward seek", () => {
  const makeSrc = (t: ReturnType<typeof fakeTransport>) =>
    new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => t.t, makeSw: () => t.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }) },
    );

  it("drops a ring stranded ahead of the new target", async () => {
    // `ring.setAnchor` evicts from the FRONT only, so without this flush the ring
    // keeps every future-dated frame, `frameAt` returns null past the clamp gap,
    // and the painter holds a 12-second-stale frame until playback grinds back up
    // to the cached span. The WebCodecs lane flushes via `PacketPump.decideReset`;
    // this lane had no equivalent.
    const gpu = fakeTransport();
    const src = makeSrc(gpu);
    await src.ensureReady();
    for (const p of [11_700_000, 11_733_333, 11_766_666]) gpu.emitFrame(p);
    expect(src.ring.size()).toBe(3);

    await src.requestFrameAt(0);
    expect(src.ring.size()).toBe(0);
    // The decoder is still asked for the new target — flushing must not swallow it.
    expect(gpu.t.requestFrameAt).toHaveBeenLastCalledWith(0);
  });

  it("keeps the ring on a backward move the clamp can still serve", async () => {
    const gpu = fakeTransport();
    const src = makeSrc(gpu);
    await src.ensureReady();
    for (const p of [1_000_000, 1_033_333]) gpu.emitFrame(p);
    await src.requestFrameAt(990_000); // inside the clamp gap
    expect(src.ring.size()).toBe(2);
  });

  it("clears the eof latch so a post-eof backward seek still reaches the decoder", async () => {
    // EOF is not terminal for a backward seek — the native session re-arms decoding
    // on the seek its `on_request` performs. While the latch held, the early
    // `return` swallowed every later request for the transport's whole life, so a
    // session that ever hit eof could never produce another frame.
    const gpu = fakeTransport();
    const src = makeSrc(gpu);
    await src.ensureReady();
    for (const p of [11_700_000, 11_733_333]) gpu.emitFrame(p);
    gpu.finishEof();

    await src.requestFrameAt(11_733_333); // forward/at eof: still gated, as before
    expect(gpu.t.requestFrameAt).not.toHaveBeenCalledWith(11_733_333);

    await src.requestFrameAt(0); // backward past the ring: must re-arm
    expect(gpu.t.requestFrameAt).toHaveBeenLastCalledWith(0);
  });

  it("re-arms a post-eof source on a backward move its held last frame still serves", async () => {
    // Asked for a time past the last frame, the hardware session sends that
    // frame, then its end. A step back within the clamp's reach of that frame
    // does not strand the ring, so the stranded flush does not re-arm the
    // transport; without another escape from the latch, the session is never
    // asked again and the clip keeps that one frame for the rest of the session.
    const gpu = fakeTransport();
    const src = makeSrc(gpu);
    await src.ensureReady();
    await src.requestFrameAt(12_000_000);
    gpu.emitFrame(9_966_667);
    gpu.finishEof();
    gpu.finishStream(9_966_667);

    await src.requestFrameAt(12_033_333); // forward past eof: gated
    expect(gpu.t.requestFrameAt).toHaveBeenLastCalledWith(12_000_000);

    await src.requestFrameAt(9_900_000); // backward, not stranded: must still re-arm
    expect(src.ring.firstPtsUs(), "nothing was flushed").toBe(9_966_667);
    expect(gpu.t.requestFrameAt).toHaveBeenLastCalledWith(9_900_000);
  });

  it("resets the transport's same-target dedup whenever the eof latch re-arms", async () => {
    // The SW transport dedups on last-sent target and FfmpegSource latches eof,
    // with no shared reset point between them. Frame-grid snapping makes
    // exact-repeat targets routine, so a re-arm that does not clear the dedup
    // can have its very first request swallowed while the ring it should refill
    // sits empty.
    const gpu = fakeTransport();
    const reset = vi.fn();
    (gpu.t as DecodeTransport).resetRequestDedup = reset;
    const src = makeSrc(gpu);
    await src.ensureReady();
    for (const p of [11_700_000, 11_733_333]) gpu.emitFrame(p);

    await src.requestFrameAt(0); // stranded flush arm
    expect(reset).toHaveBeenCalledTimes(1);

    gpu.emitFrame(100_000);
    gpu.finishEof();
    await src.requestFrameAt(2_000_000); // move past lookbehind; the clamp still reaches 100 ms
    await src.requestFrameAt(1_000); // backward, not stranded: the eof arm
    expect(reset).toHaveBeenCalledTimes(2);
  });
});

describe("FfmpegSource — dispose racing the recovery path", () => {
  it("does not resurrect a software transport on a source disposed mid-fallback", async () => {
    // The HW→SW fallback awaits the failed transport's dispose before opening
    // software. An open past a `disposeAndWait` landing in that window would
    // start a native session on a disposed source that NOTHING can ever close
    // (the dispose latch is already spent). The recovery path must re-check
    // disposal after every await, this one included.
    let releaseDispose!: () => void;
    const disposeGate = new Promise<void>((r) => { releaseDispose = r; });
    const gpu = fakeTransport({ openRejects: HW_BUDGET_EXCEEDED });
    vi.mocked(gpu.t.dispose).mockImplementation(() => disposeGate);
    const sw = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => gpu.t, makeSw: () => sw.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }) },
    );
    const ready = src.ensureReady();
    // Let the rejected hardware open reach the fallback's dispose await.
    await new Promise((r) => setTimeout(r, 0));
    const disposed = src.disposeAndWait(); // waits for the transport being released
    releaseDispose();
    await ready;
    await disposed;
    expect(sw.t.open).not.toHaveBeenCalled();
  });

  it("swallows per-tick nudges after a total open failure instead of re-rejecting each one", async () => {
    // Locks the swallow-catch in `requestFrameAt` (see FfmpegSource.ts): the
    // cached rejection must not mint a fresh unhandled rejection per tick.
    const sw = fakeTransport({ openRejects: "sw-open-boom" });
    const onFatal = vi.fn();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => sw.t, makeSw: () => sw.t, pickLane: async () => ({ lane: "software" as const, hwLane: null, device: null }) },
    );
    src.onFatalError(onFatal);
    await expect(src.ensureReady()).rejects.toThrow("sw-open-boom");
    expect(onFatal).toHaveBeenCalledWith(expect.stringContaining("sw-open-boom"));
    await expect(src.requestFrameAt(500)).resolves.toBeUndefined();
  });

  it("reports a hardware lease only while a live shared-texture transport holds one", async () => {
    // The pool's reclaim victim predicate keys on this. `lane === "hardware"`
    // alone over-approximates: it is assigned before open settles and survives
    // the fallback nulling the transport — reclaiming such a source tears down
    // a live clip and frees no lease at all.
    let releaseDispose!: () => void;
    const disposeGate = new Promise<void>((r) => { releaseDispose = r; });
    const gpu = fakeTransport({ openRejects: HW_BUDGET_EXCEEDED });
    vi.mocked(gpu.t.dispose).mockImplementation(() => disposeGate);
    const sw = fakeTransport();
    const src = new FfmpegSource(
      { layerId: "L", mediaId: "m", sourcePath: "C:/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      { makeGpu: () => gpu.t, makeSw: () => sw.t, pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }) },
    );
    const ready = src.ensureReady();
    await new Promise((r) => setTimeout(r, 0));
    // Mid-fallback: lane still reads "hardware" but the transport is gone.
    expect(src.currentLane()).toBe("hardware");
    expect(src.holdsHwSessionLease()).toBe(false);
    releaseDispose();
    await ready;
    // Settled on the software spill: no lease either.
    expect(src.currentLane()).toBe("software");
    expect(src.holdsHwSessionLease()).toBe(false);
  });
});

describe("FfmpegSource — one transport switch at a time", () => {
  beforeEach(() => resetFfmpegCapabilitySession());

  const gate = () => {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => { open = resolve; });
    return { promise, open };
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const init = (mediaId: string) =>
    ({ layerId: "L", mediaId, sourcePath: "/tmp/x.mp4", sourceColor: HD, codec: "h264", pixFmt: "yuv420p", componentAvailable: true });
  const copyBack = async () => ({ lane: "hardware" as const, hwLane: "vaapi", device: "/dev/dri/renderD128" });
  const software = async () => ({ lane: "software" as const, hwLane: null, device: null });
  /// Whether the next open of `mediaId` would still probe hardware (an
  /// unmarked media) or skip straight to software (a sticky capability mark).
  const nextOpenProbes = async (mediaId: string) => {
    let probed = false;
    await pickInitialLane(
      { mediaId, codec: "h264", pixFmt: "yuv420p", componentAvailable: true },
      async () => { probed = true; return { ok: true, lane: "vaapi", device: "/dev/dri/renderD128" }; },
      "/tmp/x.mp4",
    );
    return probed;
  };

  it("handles a copy-back open failure the transport also reports as an error once: software, no fatal", async () => {
    const made = [fakeTransport({ openRejects: "vaapi init failed", errorDuringOpen: true }), fakeTransport()];
    const makeSw = vi.fn(() => made.shift()!.t);
    const src = new FfmpegSource(init("m-cb"), { makeSw, pickLane: copyBack });
    const fatal = vi.fn();
    src.onFatalError(fatal);

    await expect(src.ensureReady()).resolves.toBeUndefined();

    expect(fatal).not.toHaveBeenCalled();
    expect(makeSw).toHaveBeenCalledTimes(2);
    expect(src.currentDecodeDevice()).toEqual({ kind: "software", backend: "ffmpeg", device: null });
    expect(src.isDowngraded()).toBe(true);
  });

  it("leaves a copy-back source retryable and unmarked when its open is refused for capacity", async () => {
    const t = fakeTransport({ openRejects: RESOURCE_CAPACITY_EXCEEDED, errorDuringOpen: true });
    const src = new FfmpegSource(init("m-cb-cap"), { makeSw: () => t.t, pickLane: copyBack });
    const fatal = vi.fn();
    src.onFatalError(fatal);

    await expect(src.ensureReady()).rejects.toThrow(RESOURCE_CAPACITY_EXCEEDED);

    expect(fatal).not.toHaveBeenCalled();
    expect(t.t.open).toHaveBeenCalledOnce();
    expect(await nextOpenProbes("m-cb-cap")).toBe(true);
  });

  it("opens the software fallback only after the failed GPU transport has closed", async () => {
    const closed = gate();
    const gpu = fakeTransport();
    vi.mocked(gpu.t.dispose).mockImplementation(() => closed.promise);
    const sw = fakeTransport();
    const src = new FfmpegSource(init("m-rt"), {
      makeGpu: () => gpu.t, makeSw: () => sw.t,
      pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }),
    });
    await src.ensureReady();

    gpu.fail("device lost");
    await tick();
    expect(gpu.t.dispose).toHaveBeenCalledOnce();
    expect(sw.t.open).not.toHaveBeenCalled();

    closed.open();
    await vi.waitFor(() => expect(sw.t.open).toHaveBeenCalledOnce());
    expect(src.currentLane()).toBe("software");
  });

  it("re-opens at a new playback resolution only after the old transport has closed", async () => {
    const closed = gate();
    const opened: ReturnType<typeof fakeTransport>[] = [];
    const src = new FfmpegSource(init("m-rs"), {
      makeSw: () => { const t = fakeTransport(); opened.push(t); return t.t; },
      pickLane: software,
    });
    await src.ensureReady();
    vi.mocked(opened[0]!.t.dispose).mockImplementation(() => closed.promise);

    src.setPlaybackScaleDiv(2);
    await tick();
    expect(opened).toHaveLength(1);

    closed.open();
    await vi.waitFor(() => expect(opened).toHaveLength(2));
  });

  it("holds a re-open refused for capacity without a fatal, and retries it on a frame request after the backoff", async () => {
    const time = vi.spyOn(performance, "now").mockReturnValue(0);
    const plan = [fakeTransport(), fakeTransport({ openRejects: RESOURCE_CAPACITY_EXCEEDED }), fakeTransport()];
    const makeSw = vi.fn(() => plan.shift()!.t);
    const src = new FfmpegSource(init("m-rs-cap"), { makeSw, pickLane: software });
    const fatal = vi.fn();
    src.onFatalError(fatal);
    try {
      await src.ensureReady();
      src.setPlaybackScaleDiv(2);
      await vi.waitFor(() => expect(makeSw).toHaveBeenCalledTimes(2));
      await tick();
      expect(fatal).not.toHaveBeenCalled();
      expect(src.currentDecodeDevice()).toBeNull();
      expect(src.isCapacityBlocked()).toBe(true);

      time.mockReturnValue(CAPACITY_RETRY_MS - 1);
      await src.requestFrameAt(0);
      expect(makeSw).toHaveBeenCalledTimes(2); // still inside the backoff

      time.mockReturnValue(CAPACITY_RETRY_MS);
      await src.requestFrameAt(0);
      expect(makeSw).toHaveBeenCalledTimes(3);
      expect(src.isCapacityBlocked()).toBe(false);
      expect(makeSw).toHaveBeenLastCalledWith({ scaleDiv: 2, cadenceDiv: 1 });
      expect(src.currentDecodeDevice()).toEqual({ kind: "software", backend: "ffmpeg", device: null });
      expect(fatal).not.toHaveBeenCalled();
    } finally { await src.disposeAndWait(); time.mockRestore(); }
  });

  it("falls a copy-back source to software when its re-open fails, instead of a fatal", async () => {
    const plan = [fakeTransport(), fakeTransport({ openRejects: "vaapi reopen failed" }), fakeTransport()];
    const makeSw = vi.fn((_profile?: unknown) => plan.shift()!.t);
    const src = new FfmpegSource(init("m-cb-rs"), { makeSw, pickLane: copyBack });
    const fatal = vi.fn();
    src.onFatalError(fatal);
    await src.ensureReady();

    src.setPlaybackScaleDiv(2);
    await vi.waitFor(() => expect(makeSw).toHaveBeenCalledTimes(3));
    await tick();

    expect(fatal).not.toHaveBeenCalled();
    expect(makeSw.mock.calls[1]![0]).toMatchObject({ accel: { lane: "vaapi" }, scaleDiv: 2 });
    expect(makeSw.mock.calls[2]![0]).toEqual({ scaleDiv: 2, cadenceDiv: 1 });
    expect(src.currentDecodeDevice()).toEqual({ kind: "software", backend: "ffmpeg", device: null });
  });

  it("applies a playback resolution set while the first open is in flight once that open lands", async () => {
    const landed = gate();
    const opened: ReturnType<typeof fakeTransport>[] = [];
    const makeSw = vi.fn((_profile?: unknown) => {
      const t = fakeTransport();
      if (opened.length === 0) vi.mocked(t.t.open).mockImplementation(() => landed.promise);
      opened.push(t);
      return t.t;
    });
    const src = new FfmpegSource(init("m-early"), { makeSw, pickLane: software });
    const ready = src.ensureReady();
    await vi.waitFor(() => expect(opened).toHaveLength(1));

    src.setPlaybackScaleDiv(2);
    landed.open();
    await ready;

    await vi.waitFor(() => expect(opened).toHaveLength(2));
    expect(makeSw.mock.calls[1]![0]).toEqual({ scaleDiv: 2, cadenceDiv: 1 });
    expect(opened[0]!.t.dispose).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(src.currentDecodeDevice()).not.toBeNull());
  });

  it("resolves disposeAndWait only after a transport it was releasing has closed", async () => {
    const closed = gate();
    const gpu = fakeTransport({ openRejects: HW_BUDGET_EXCEEDED });
    vi.mocked(gpu.t.dispose).mockImplementation(() => closed.promise);
    const sw = fakeTransport();
    const src = new FfmpegSource(init("m-dw"), {
      makeGpu: () => gpu.t, makeSw: () => sw.t,
      pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }),
    });
    const ready = src.ensureReady();
    await vi.waitFor(() => expect(gpu.t.dispose).toHaveBeenCalled());

    let done = false;
    const disposed = src.disposeAndWait().then(() => { done = true; });
    await tick();
    expect(done).toBe(false);

    closed.open();
    await disposed;
    await ready;
    expect(sw.t.open).not.toHaveBeenCalled();
  });

  it("keeps a forced lane on it: a runtime failure is fatal, not a fallback", async () => {
    const gpu = fakeTransport();
    const sw = fakeTransport();
    const fatal = vi.fn();
    const src = new FfmpegSource({ ...init("m-forced"), forceLane: "hardware" }, { makeGpu: () => gpu.t, makeSw: () => sw.t });
    src.onFatalError(fatal);
    await src.ensureReady();

    gpu.fail("device lost");
    await vi.waitFor(() => expect(fatal).toHaveBeenCalledWith("device lost"));
    expect(sw.t.open).not.toHaveBeenCalled();
    expect(src.currentDecodeDevice()).toBeNull();
  });

  it("keeps moving the ring anchor while a switch waits for the old transport to close", async () => {
    const closed = gate();
    const gpu = fakeTransport();
    vi.mocked(gpu.t.dispose).mockImplementation(() => closed.promise);
    const sw = fakeTransport();
    const src = new FfmpegSource(init("m-anchor"), {
      makeGpu: () => gpu.t, makeSw: () => sw.t,
      pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }),
    });
    await src.ensureReady();
    gpu.emitFrame(0);
    gpu.emitFrame(33_333);
    gpu.fail("device lost");
    await tick();

    await src.requestFrameAt(2_000_000); // returns while the GPU close is pending
    expect(src.ring.fate.evicted).toBe(1); // lookbehind eviction still ran

    closed.open();
    await vi.waitFor(() => expect(sw.t.requestFrameAt).toHaveBeenCalledWith(2_000_000));
  });

  it("still reads as downgraded after a capacity hold and retry land it on software", async () => {
    const time = vi.spyOn(performance, "now").mockReturnValue(0);
    const gpu = fakeTransport();
    const plan = [fakeTransport({ openRejects: RESOURCE_CAPACITY_EXCEEDED }), fakeTransport()];
    let picks = 0;
    const src = new FfmpegSource(init("m-down"), {
      makeGpu: () => gpu.t, makeSw: () => plan.shift()!.t,
      pickLane: async () => (picks++ === 0
        ? { lane: "hardware" as const, hwLane: "d3d11va", device: null }
        : { lane: "software" as const, hwLane: null, device: null }),
    });
    try {
      await src.ensureReady();
      gpu.fail("device lost");
      await vi.waitFor(() => expect(plan).toHaveLength(1));
      await tick();
      time.mockReturnValue(CAPACITY_RETRY_MS);
      await src.ensureReady();
      expect(src.currentLane()).toBe("software");
      expect(src.isDowngraded()).toBe(true);
    } finally { await src.disposeAndWait(); time.mockRestore(); }
  });

  it("treats a GPU error that lands during its open as that open failing", async () => {
    const gpu = fakeTransport();
    vi.mocked(gpu.t.open).mockImplementation(async () => { gpu.fail("port error"); });
    const sw = fakeTransport();
    const fatal = vi.fn();
    const src = new FfmpegSource(init("m-race"), {
      makeGpu: () => gpu.t, makeSw: () => sw.t,
      pickLane: async () => ({ lane: "hardware" as const, hwLane: "d3d11va", device: null }),
    });
    src.onFatalError(fatal);

    await src.ensureReady();

    expect(sw.t.open).toHaveBeenCalledOnce();
    expect(gpu.t.dispose).toHaveBeenCalled();
    expect(src.currentDecodeDevice()).toEqual({ kind: "software", backend: "ffmpeg", device: null });
    expect(fatal).not.toHaveBeenCalled();
  });
});
