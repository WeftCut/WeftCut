// @vitest-environment jsdom
//
// `SourceDecoderPool.acquire()` branches on `engine: 'ffmpeg'` to build a
// `FfmpegSource` (native hardware/software decode, chosen by
// `resolveDecodeEngine`), falling through to the default WebCodecs
// `SourceHandle` otherwise. `FfmpegSource` owns lane selection internally.
import { describe, expect, it, onTestFinished, vi } from "vitest";

vi.mock("./transports/GpuTransport", () => ({
  GpuTransport: class {},
}));
vi.mock("../../ipc", () => ({
  logEmit: vi.fn(async () => {}),
}));

import { SourceDecoderPool } from "./SourceDecoderPool";
import { FfmpegSource, type FfmpegSourceInit } from "./FfmpegSource";
import { HW_BUDGET_EXCEEDED } from "../../../shared/ipc";
import type { DecodeTransport } from "./transports/DecodeTransport";
import { resetFfmpegLaneTrail } from './ffmpegLaneTrail';
import { resolveSourceColor } from "./ffprobeColorSpace";

const HD = resolveSourceColor({ width: 1920, height: 1080 });

function fakeTransport(opts?: { openRejects?: string; disposeWaits?: Promise<void> }) {
  return {
    open: opts?.openRejects
      ? vi.fn(async () => { throw new Error(opts.openRejects); })
      : vi.fn(async () => {}),
    requestFrameAt: vi.fn(),
    onFrame: vi.fn(),
    onError: vi.fn(),
    onEof: vi.fn(),
    dispose: vi.fn(() => opts?.disposeWaits),
  } as DecodeTransport;
}

function ffmpegInit(layerId: string): FfmpegSourceInit {
  return {
    layerId,
    mediaId: layerId,
    sourcePath: `C:/${layerId}.mp4`,
    sourceColor: HD,
    codec: "h264",
    pixFmt: "yuv420p",
    width: 3840,
    height: 2160,
    componentAvailable: true,
  };
}

describe("SourceDecoderPool hardware evidence across swap slots", () => {
  it('keeps a fallback visible when a clip moves to a synthetic overlap-swap slot', async () => {
    resetFfmpegLaneTrail();
    const pool = new SourceDecoderPool({ makeFfmpegSource: init => new FfmpegSource(init, {
      makeGpu: () => fakeTransport(init.layerId === 'audit' ? { openRejects: HW_BUDGET_EXCEEDED } : undefined),
      makeSw: () => fakeTransport(),
      pickLane: async () => ({ lane: 'hardware', hwLane: 'd3d11va', device: null }),
    }) });
    try {
      const first = pool.acquire({ ...ffmpegInit('audit'), engine: 'ffmpeg', proxyAssetUrl: '' }) as FfmpegSource;
      await first.ensureReady();
      expect(first.hardwareEvidence().fallbackCount).toBe(1);
      const swap = pool.acquire({ ...ffmpegInit('audit#swap'), engine: 'ffmpeg', proxyAssetUrl: '',
        hardwareEvidenceIdentity: { layerId: 'audit', mediaId: 'audit' },
      } as never) as FfmpegSource;
      await swap.ensureReady();
      expect(swap.currentLane()).toBe('hardware');
      expect(swap.hardwareEvidence().fallbackCount).toBe(1);
    } finally { pool.dispose(); resetFfmpegLaneTrail(); }
  });
});

describe("SourceDecoderPool.acquire engine routing", () => {
  it("acquire(engine:'ffmpeg') builds an FfmpegSource", () => {
    const pool = new SourceDecoderPool();
    const h = pool.acquire({
      layerId: "L",
      mediaId: "m",
      proxyAssetUrl: "",
      sourceColor: HD,
      engine: "ffmpeg",
      sourcePath: "C:/x.mp4",
      codec: "h264",
      pixFmt: "yuv420p",
      componentAvailable: true,
    } as never);

    expect(h.constructor.name).toBe("FfmpegSource");

    pool.dispose();
  });

  it("acquire(engine:'ffmpeg') opens its decode transport on sourcePath", async () => {
    const sw = fakeTransport();
    const pool = new SourceDecoderPool({
      makeFfmpegSource: (init: FfmpegSourceInit) => new FfmpegSource(init, {
        makeGpu: () => fakeTransport(),
        makeSw: () => sw,
        pickLane: async () => ({ lane: "software" as const, hwLane: null, device: null }),
      }),
    });
    try {
      const h = pool.acquire({ ...ffmpegInit("L"), sourcePath: "C:/x.mp4", engine: "ffmpeg", proxyAssetUrl: "" });
      expect(h).toBeInstanceOf(FfmpegSource);
      await (h as FfmpegSource).ensureReady();
      expect(sw.open).toHaveBeenCalledWith(expect.objectContaining({ path: "C:/x.mp4" }));
    } finally { pool.dispose(); }
  });

  it("acquire(engine:'webcodecs') builds the WebCodecs SourceHandle via SourceMedia", () => {
    const pool = new SourceDecoderPool();
    const h = pool.acquire({
      layerId: "L2",
      mediaId: "m2",
      proxyAssetUrl: "weftcut-media://p.mp4",
      sourceColor: HD,
      engine: "webcodecs",
    } as never);

    expect(h.constructor.name).toBe("SourceHandle");

    pool.dispose();
  });
});

describe("SourceDecoderPool media refcounts across engines", () => {
  it("releasing an ffmpeg handle must not decrement a WebCodecs handle's media refcount", () => {
    const pool = new SourceDecoderPool({
      makeFfmpegSource: (init: FfmpegSourceInit) => new FfmpegSource(init, {
        makeGpu: () => fakeTransport(),
        makeSw: () => fakeTransport(),
        pickLane: async () => ({ lane: "software" as const, hwLane: null, device: null }),
      }),
    });
    // Two clips over ONE media, resolved to DIFFERENT engines (an engine flip
    // between the two acquires: component load settling, a capability probe,
    // or markFfmpegUnusable firing in the gap). The ffmpeg branch of acquire
    // never takes a `medias` refcount — so its release must not put one back,
    // or the count the WebCodecs handle paid for hits 0 and its SourceMedia
    // (Input + packetSink the pump captured eagerly) is disposed under it.
    const web = pool.acquire({
      layerId: "L-web",
      mediaId: "shared",
      proxyAssetUrl: "weftcut-media://p.mp4",
      sourceColor: HD,
      engine: "webcodecs",
    } as never) as { media: { disposed: boolean } };
    pool.acquire({ ...ffmpegInit("L-ff"), mediaId: "shared", engine: "ffmpeg", proxyAssetUrl: "" });

    pool.release("L-ff");
    expect(web.media.disposed).toBe(false);

    pool.release("L-web"); // the real owner's release still frees it
    expect(web.media.disposed).toBe(true);
    pool.dispose();
  });
});

describe("SourceDecoderPool hardware priority", () => {
  it("waits for a retained hardware lease to close before retrying an upcoming clip", async () => {
    let finishRetainedClose!: () => void;
    const retainedClose = new Promise<void>((resolve) => {
      finishRetainedClose = resolve;
    });
    const activeGpu = fakeTransport();
    const retainedGpu = fakeTransport({ disposeWaits: retainedClose });
    const blockedGpu = fakeTransport({ openRejects: HW_BUDGET_EXCEEDED });
    const admittedGpu = fakeTransport();
    const upcomingSw = fakeTransport();
    const upcomingAttempts = [blockedGpu, admittedGpu];
    const pool = new SourceDecoderPool({
      makeFfmpegSource: (
        init: FfmpegSourceInit,
        reclaimRetainedCapacity: () => boolean | Promise<boolean>,
      ) => new FfmpegSource(init, {
        makeGpu: () => init.layerId === "active"
          ? activeGpu
          : init.layerId === "retained"
            ? retainedGpu
            : upcomingAttempts.shift()!,
        makeSw: () => upcomingSw,
        pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }),
        reclaimRetainedCapacity,
      }),
    });

    void pool.setPriorityKeys(["active"]);
    const active = pool.acquire({ ...ffmpegInit("active"), engine: "ffmpeg", proxyAssetUrl: "" });
    await active.ensureReady();
    const retained = pool.acquire({ ...ffmpegInit("retained"), engine: "ffmpeg", proxyAssetUrl: "" });
    await retained.ensureReady();

    void pool.setPriorityKeys(["active", "upcoming"]);
    const upcoming = pool.acquire({ ...ffmpegInit("upcoming"), engine: "ffmpeg", proxyAssetUrl: "" });
    const ready = upcoming.ensureReady();
    await vi.waitFor(() => {
      expect(retainedGpu.dispose).toHaveBeenCalledOnce();
    });
    expect(admittedGpu.open).not.toHaveBeenCalled();

    finishRetainedClose();
    await ready;

    expect(retained.disposed).toBe(true);
    expect(active.disposed).toBe(false);
    expect(activeGpu.dispose).not.toHaveBeenCalled();
    expect(admittedGpu.open).toHaveBeenCalledOnce();
    expect(upcomingSw.open).not.toHaveBeenCalled();
    expect((upcoming as FfmpegSource).currentLane()).toBe("hardware");
    pool.dispose();
  });

  it("keeps the prewarmed ring while upgrading a spill after capacity shifts", async () => {
    const currentGpu = fakeTransport();
    const blockedGpu = fakeTransport({ openRejects: HW_BUDGET_EXCEEDED });
    const admittedGpu = fakeTransport();
    let finishAdmission!: () => void;
    admittedGpu.open = vi.fn(() => new Promise<void>(resolve => { finishAdmission = resolve; }));
    const spillSw = fakeTransport();
    let upcomingGeneration = 0;
    const pool = new SourceDecoderPool({
      makeFfmpegSource: (
        init: FfmpegSourceInit,
        reclaimRetainedCapacity: () => boolean | Promise<boolean>,
      ) => {
        return new FfmpegSource(init, {
          makeGpu: () => init.layerId === "current"
            ? currentGpu
            : upcomingGeneration++ === 0
              ? blockedGpu
              : admittedGpu,
          makeSw: () => spillSw,
          pickLane: async () => ({ lane: "hardware" as const, hwLane: null, device: null }),
          reclaimRetainedCapacity,
        });
      },
    });

    void pool.setPriorityKeys(["current", "upcoming"]);
    const current = pool.acquire({ ...ffmpegInit("current"), engine: "ffmpeg", proxyAssetUrl: "" });
    await current.ensureReady();
    const prewarmed = pool.acquire({ ...ffmpegInit("upcoming"), engine: "ffmpeg", proxyAssetUrl: "" });
    await prewarmed.ensureReady();
    expect((prewarmed as FfmpegSource).currentLane()).toBe("software");
    expect((prewarmed as FfmpegSource).isBudgetSpill()).toBe(true);
    const frame = {width: 16, height: 16, close: vi.fn()} as unknown as ImageBitmap;
    prewarmed.ring.push(frame, 0, 33_333);

    const rebalancing = pool.setPriorityKeys(["upcoming"]);
    await vi.waitFor(() => expect(admittedGpu.open).toHaveBeenCalledOnce());
    expect(prewarmed.ring.frameAt(0)).toBe(frame);
    expect(frame.close).not.toHaveBeenCalled();
    finishAdmission();
    await rebalancing;
    const active = pool.acquire({ ...ffmpegInit("upcoming"), engine: "ffmpeg", proxyAssetUrl: "" });
    await active.ensureReady();

    expect(current.disposed).toBe(true);
    expect(prewarmed.disposed).toBe(false);
    expect(active).toBe(prewarmed);
    expect(active.ring.frameAt(0)).toBe(frame);
    expect(frame.close).not.toHaveBeenCalled();
    expect((active as FfmpegSource).currentLane()).toBe("hardware");
    expect(admittedGpu.open).toHaveBeenCalledOnce();
    pool.dispose();
  });
});

function gate() {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  return { pending, finish };
}

function priorityPool(keys: string[], copyBackKey?: string) {
  const attempts = new Map<string, DecodeTransport[]>();
  const pool = new SourceDecoderPool({
    makeFfmpegSource: (init, reclaimRetainedCapacity) => new FfmpegSource(init, {
      pickLane: async () => ({
        lane: "hardware", hwLane: init.layerId === copyBackKey ? "vaapi" : "d3d11va", device: null,
      }),
      makeGpu: () => attempts.get(init.layerId)!.shift()!,
      makeSw: () => fakeTransport(),
      reclaimRetainedCapacity,
    }),
  });
  onTestFinished(() => pool.dispose());
  void pool.setPriorityKeys(keys);
  const open = async (key: string, ...gpu: DecodeTransport[]) => {
    attempts.set(key, gpu.length ? gpu : [fakeTransport()]);
    const source = pool.acquire({ ...ffmpegInit(key), engine: "ffmpeg", proxyAssetUrl: "" }) as FfmpegSource;
    await source.ensureReady();
    return source;
  };
  const spill = async (key: string, retry = fakeTransport()) => {
    const source = await open(key, fakeTransport({ openRejects: HW_BUDGET_EXCEEDED }), retry);
    expect(source.isBudgetSpill()).toBe(true);
    return source;
  };
  return { pool, open, spill };
}

describe("SourceDecoderPool lease release", () => {
  it("promotes the copied source in place only after main closes the outgoing swap session", async () => {
    const close = gate();
    const { pool, open, spill } = priorityPool(["clip", "clip#swap"]);
    const outgoing = await open("clip", fakeTransport({ disposeWaits: close.pending }));
    const incoming = await spill("clip#swap");
    expect(outgoing.holdsHwSessionLease()).toBe(true);
    const frame = { width: 16, height: 16, close: vi.fn() } as unknown as ImageBitmap;
    incoming.ring.push(frame, 0, 33_333);

    pool.release("clip");
    expect(outgoing.disposed).toBe(true);
    expect(incoming.isBudgetSpill()).toBe(true);
    close.finish();
    await outgoing.disposeAndWait();
    await incoming.ensureReady();
    expect(incoming.holdsHwSessionLease()).toBe(true);
    expect(incoming.ring.frameAt(0)).toBe(frame);
  });

  it("spends one reclaimed lease on the first spill in priority order regardless of acquisition order", async () => {
    const { pool, open, spill } = priorityPool(["old", "a", "z"]);
    await open("old");
    const later = await spill("a");
    const first = await spill("z");
    await pool.setPriorityKeys(["z", "a"]);
    expect(first.holdsHwSessionLease()).toBe(true);
    expect(later.isBudgetSpill()).toBe(true);
  });

  it("uses a second release for the next spill while the first promotion is opening", async () => {
    const { pool, open, spill } = priorityPool(["old", "other", "first", "next"]);
    const old = await open("old");
    const other = await open("other");
    const admission = gate();
    const retry = fakeTransport();
    vi.mocked(retry.open).mockReturnValue(admission.pending);
    const first = await spill("first", retry);
    const next = await spill("next");
    const promote = vi.spyOn(first, "retryHardwareAfterReclaim");

    pool.release("old");
    await old.disposeAndWait();
    await vi.waitFor(() => expect(retry.open).toHaveBeenCalled());
    pool.release("other");
    await other.disposeAndWait();
    admission.finish();
    await Promise.all([first.ensureReady(), next.ensureReady()]);
    expect(promote).toHaveBeenCalledOnce();
    expect(first.holdsHwSessionLease()).toBe(true);
    expect(next.holdsHwSessionLease()).toBe(true);
  });

  it("does not promote on release of a copy-back handle without a shared-texture lease", async () => {
    const { pool, open, spill } = priorityPool(["copy-back", "waiting"], "copy-back");
    const copy = await open("copy-back");
    const waiting = await spill("waiting");
    expect(copy.currentLane()).toBe("hardware");
    pool.release("copy-back");
    await copy.disposeAndWait();
    expect(waiting.isBudgetSpill()).toBe(true);
  });

  it.each([true, false])("counts a pending open as a freed lease only if main admitted it (admitted=%s)", async admitted => {
    const { pool, open, spill } = priorityPool(["pending", "waiting"]);
    const waiting = await spill("waiting");
    const answer = gate();
    const gpu = fakeTransport();
    vi.mocked(gpu.open).mockImplementation(async () => {
      await answer.pending;
      if (!admitted) throw new Error(HW_BUDGET_EXCEEDED);
    });
    const opening = open("pending", gpu);
    await vi.waitFor(() => expect(gpu.open).toHaveBeenCalled());
    pool.release("pending");
    answer.finish();
    const pending = await opening;
    await pending.disposeAndWait();
    await waiting.ensureReady();
    expect(waiting.holdsHwSessionLease()).toBe(admitted);
  });

  it("skips a capability fallback and promotes the next budget spill", async () => {
    const { pool, open, spill } = priorityPool(["old", "failed", "waiting"]);
    const old = await open("old");
    const failed = await open("failed", fakeTransport({ openRejects: "device lost" }));
    const promote = vi.spyOn(failed, "retryHardwareAfterReclaim");
    const waiting = await spill("waiting");
    pool.release("old");
    await old.disposeAndWait();
    await waiting.ensureReady();
    expect(promote).not.toHaveBeenCalled();
    expect(waiting.holdsHwSessionLease()).toBe(true);
  });

  it("skips released and demoted spills when main finishes closing the old session", async () => {
    const close = gate();
    const { pool, open, spill } = priorityPool(["old", "gone", "retained", "active"]);
    const old = await open("old", fakeTransport({ disposeWaits: close.pending }));
    const gone = await spill("gone");
    const promote = vi.spyOn(gone, "retryHardwareAfterReclaim");
    const retained = await spill("retained");
    const active = await spill("active");

    pool.release("old");
    pool.release("gone");
    await pool.setPriorityKeys(["gone", "active"]);
    close.finish();
    await old.disposeAndWait();
    await active.ensureReady();
    expect(promote).not.toHaveBeenCalled();
    expect(retained.isBudgetSpill()).toBe(true);
    expect(active.holdsHwSessionLease()).toBe(true);
  });

  it("does not spend a retained lease twice when a refused first open already retries on it", async () => {
    const { open, spill } = priorityPool(["waiting", "requester"]);
    const waiting = await spill("waiting");
    await open("retained");
    const requester = await open("requester", fakeTransport({ openRejects: HW_BUDGET_EXCEEDED }), fakeTransport());
    expect(requester.holdsHwSessionLease()).toBe(true);
    expect(waiting.isBudgetSpill()).toBe(true);
  });
});
