import { describe, it, expect, onTestFinished, vi } from "vitest";
import {
  chooseLevel,
  tileRangeForWindow,
  TILE_PEAKS,
  PX_PER_PEAK_TARGET,
  WAVEFORM_KIND,
  registerWaveformProducer,
  ensureWaveformWindow,
  getWaveformChannelCount,
} from "./WaveformTileProducer";
import { ERROR_RETRY_COOLDOWN_MS, TileEngine } from "./TileEngine";
import { audioFxReverify, getWaveformLevels, getWaveformTile } from "../../ipc";
import { MAX_LEVEL_TABLES } from "../../../shared/tuning";

vi.mock("@/bridge/events", () => ({ listen: vi.fn(async () => () => {}) }));
// `parseFxWaveformKey` comes through REAL: it is the key-shape parser the
// producer branches on, so a stubbed one would decide what these tests are
// meant to be measuring.
vi.mock("../../ipc", async () => {
  const { parseFxWaveformKey } = await import(
    "../../../shared/audioEffects/status"
  );
  return {
    MEDIA_JOB_EVENTS: {
      started: "media:job_started",
      complete: "media:job_complete",
      error: "media:job_error",
    },
    getWaveformLevels: vi.fn(),
    getWaveformTile: vi.fn(),
    parseFxWaveformKey,
    audioFxReverify: vi.fn(async () => {}),
  };
});

describe("chooseLevel", () => {
  const levels = [
    { level: 0, peaksPerSecond: 1000, peakCount: 60000 },
    { level: 1, peaksPerSecond: 500, peakCount: 30000 },
    { level: 2, peaksPerSecond: 250, peakCount: 15000 },
    { level: 3, peaksPerSecond: 125, peakCount: 7500 },
  ];
  it("picks the coarsest level still >= desired density", () => {
    // pxPerSec 80 -> desired ≈ 80/1.5 ≈ 53 pps -> coarsest >= 53 is 125 (idx 3)
    expect(chooseLevel(levels, 80)).toBe(3);
  });
  it("picks a finer level as zoom increases", () => {
    // pxPerSec 800 -> desired ≈ 533 pps -> coarsest >= 533 is 1000 (idx 0)
    expect(chooseLevel(levels, 800)).toBe(0);
    // pxPerSec 400 -> desired ≈ 266 -> coarsest >= 266 is 500 (idx 1)
    expect(chooseLevel(levels, 400)).toBe(1);
  });
  it("clamps to finest when desired exceeds all levels", () => {
    expect(chooseLevel(levels, 100000)).toBe(0);
  });

  it("uses the fractional effective density at an LOD boundary", () => {
    const exactLevels = [
      { level: 0, peaksPerSecond: 22_050 / 22, peakCount: 125_285 },
      { level: 1, peaksPerSecond: 22_050 / 44, peakCount: 62_643 },
      { level: 2, peaksPerSecond: 22_050 / 88, peakCount: 31_322 },
      { level: 3, peaksPerSecond: 22_050 / 176, peakCount: 15_661 },
      { level: 4, peaksPerSecond: 22_050 / 352, peakCount: 7_831 },
    ];

    // desired = 62.5 peaks/s. The exact level-4 density is 62.642045... and
    // is sufficient. Treating it as the old rounded value 62 would select
    // the unnecessarily fine level 3 instead.
    expect(chooseLevel(exactLevels, 62.5 * PX_PER_PEAK_TARGET)).toBe(4);
  });
});

describe("tileRangeForWindow", () => {
  it("maps a src window to peak indices and tile indices", () => {
    // 1000 pps, window [1.0s, 3.0s) -> peaks [1000, 3000)
    const r = tileRangeForWindow(1000, 1_000_000, 3_000_000);
    expect(r.startPeak).toBe(1000);
    expect(r.endPeak).toBe(3000);
    expect(r.firstTile).toBe(Math.floor(1000 / TILE_PEAKS)); // 0
    expect(r.lastTile).toBe(Math.floor((3000 - 1) / TILE_PEAKS)); // 1
  });

  it("preserves the exact 22050/352 timebase across a long source window", () => {
    const exactPps = 22_050 / (22 * 16);
    const durationUs = 124_928_000; // voice.mp4-equivalent source duration
    const r = tileRangeForWindow(exactPps, 100_000_000, durationUs);

    // floor(100 s × 62.642…) and ceil(124.928 s × 62.642…); a density rounded
    // to 62 would answer 6200 and 7746.
    expect(r.startPeak).toBe(6264);
    expect(r.endPeak).toBe(7826);
    expect(r.firstTile).toBe(3);
    expect(r.lastTile).toBe(3);
  });
});

// Register-once guard: share one engine, key the tests apart by mediaId.
describe("waveform tile producer (shared engine)", () => {
  const engine = new TileEngine(1024 * 1024);
  registerWaveformProducer(engine);

  it("prunes headers on project removal while preserving live media reuse", async () => {
    vi.mocked(getWaveformLevels).mockResolvedValue({ channels: 1, levels: [] });
    const calls = () => vi.mocked(getWaveformLevels).mock.calls.length;
    const initial = calls();
    await getWaveformChannelCount("retained-source");
    await getWaveformChannelCount("removed-source");
    engine.retainMedia(new Set(["retained-source"]));
    await getWaveformChannelCount("retained-source");
    expect(calls()).toBe(initial + 2);
    await getWaveformChannelCount("removed-source");
    expect(calls()).toBe(initial + 3);
    vi.mocked(getWaveformLevels).mockClear();
  });

  it("bounds metadata during repeated effect edits and re-reads evicted headers", async () => {
    vi.mocked(getWaveformLevels).mockResolvedValue({ channels: 1, levels: [] });
    // Each debounced effect edit mints a fresh fx key for the same media: one
    // more than the cache holds.
    const edit = (index: number) => ({
      mediaId: "bounded-media",
      waveformKey: `fx:b0b0.fx-${index.toString(16).padStart(16, "0")}`,
    });
    for (let index = 0; index <= MAX_LEVEL_TABLES; index++) await getWaveformChannelCount(edit(index));
    vi.mocked(getWaveformLevels).mockClear();
    await getWaveformChannelCount(edit(MAX_LEVEL_TABLES));
    expect(getWaveformLevels).not.toHaveBeenCalled();
    await getWaveformChannelCount(edit(0));
    expect(getWaveformLevels).toHaveBeenCalledTimes(1);
    vi.mocked(getWaveformLevels).mockClear();
  });

  it("cannot repopulate tiles from a header read after project removal", async () => {
    let resolve!: (value: { channels: number; levels: { level: number; peaksPerSecond: number; peakCount: number }[] }) => void;
    vi.mocked(getWaveformLevels).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    vi.mocked(getWaveformTile).mockClear();
    const window = ensureWaveformWindow("departed", 0, 0, 1000, 100, engine);
    engine.retainMedia(new Set());
    resolve({ channels: 1, levels: [{ level: 0, peaksPerSecond: 1000, peakCount: 1000 }] });
    expect(await window).toBe("pending");
    expect(getWaveformTile).not.toHaveBeenCalled();
    vi.mocked(getWaveformLevels).mockClear();
  });

  it("re-fetches the level table after invalidateMedia (regenerated waveform)", async () => {
    vi.mocked(getWaveformLevels).mockResolvedValue({
      channels: 2,
      levels: [{ level: 0, peaksPerSecond: 1000, peakCount: 10_000 }],
    });
    vi.mocked(getWaveformTile).mockResolvedValue({ peaksPerSecond: 1000, min: [], max: [], rms: [] });
    vi.mocked(getWaveformLevels).mockClear();

    await ensureWaveformWindow("m1", 0, 0, 1_000_000, 100, engine);
    expect(vi.mocked(getWaveformLevels)).toHaveBeenCalledTimes(1);

    // Waveform regenerated (media:job_complete) -> tile slots are dropped; the
    // level table must be re-fetched too, not served from the pinned cache.
    engine.invalidateMedia("m1", WAVEFORM_KIND);
    await ensureWaveformWindow("m1", 0, 0, 1_000_000, 100, engine);
    expect(vi.mocked(getWaveformLevels)).toHaveBeenCalledTimes(2);
  });

  it("assembles the rms slice for [startPeak, endPeak) from the covering tile", async () => {
    vi.mocked(getWaveformLevels).mockResolvedValue({
      channels: 1,
      levels: [{ level: 0, peaksPerSecond: 1000, peakCount: 100_000 }],
    });
    // 0.5 and 0.25 are exactly representable in float32, so the assembled
    // Float32Array round-trips without precision drift against the literals
    // in the assertion below.
    const rms = new Array(TILE_PEAKS).fill(0);
    rms[1500] = 0.5;
    rms[1501] = 0.25;
    vi.mocked(getWaveformTile).mockResolvedValue({
      peaksPerSecond: 1000,
      min: new Array(TILE_PEAKS).fill(-1),
      max: new Array(TILE_PEAKS).fill(1),
      rms,
    });

    const mediaId = "m-rms";
    // 1000 pps, window [1.5s, 1.502s) -> peaks [1500, 1502): a nonzero
    // startPeak so the slice math (globalPeak - firstTile*TILE_PEAKS) is
    // actually exercised, not just the degenerate startPeak === 0 case.
    const first = await ensureWaveformWindow(mediaId, 0, 1_500_000, 1_502_000, 800, engine);
    expect(first).toBe("pending");

    // Flush the mocked async fetch chain (fetch's internal await plus the
    // engine's own `.then`) past a macrotask boundary so the tile lands.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const second = await ensureWaveformWindow(mediaId, 0, 1_500_000, 1_502_000, 800, engine);
    if (second === "pending" || second === "not_ready") {
      throw new Error(`expected a ready window, got ${second}`);
    }
    expect(second.startPeak).toBe(1500);
    expect(Array.from(second.rms)).toEqual([0.5, 0.25]);
  });

  it("assembles a long-time window using fractional LOD density", async () => {
    const peaksPerSecond = 22_050 / (22 * 16);
    vi.mocked(getWaveformLevels).mockResolvedValue({
      channels: 1,
      levels: [{ level: 4, peaksPerSecond, peakCount: 8_000 }],
    });
    vi.mocked(getWaveformTile).mockImplementation(async (_mediaId, _level, _channel, startPeak, count) => ({
      peaksPerSecond,
      min: new Array(count).fill(-0.25),
      max: new Array(count).fill(0.25),
      rms: Array.from({ length: count }, (_, i) => startPeak + i),
    }));

    const mediaId = "m-fractional-timebase";
    const first = await ensureWaveformWindow(
      mediaId, 0, 100_000_000, 124_928_000, 80, engine,
    );
    expect(first).toBe("pending");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const second = await ensureWaveformWindow(
      mediaId, 0, 100_000_000, 124_928_000, 80, engine,
    );
    if (second === "pending" || second === "not_ready") {
      throw new Error(`expected a ready window, got ${second}`);
    }
    expect(second.peaksPerSecond).toBe(peaksPerSecond);
    expect(second.startPeak).toBe(6264);
    expect(second.rms).toHaveLength(1562);
    expect(second.rms[0]).toBe(6264);
    expect(second.rms.at(-1)).toBe(7825);
    expect(vi.mocked(getWaveformTile)).toHaveBeenCalledWith(
      mediaId, 0, 0, 3 * TILE_PEAKS, TILE_PEAKS, undefined,
    );
  });

  // A baked effect-chain sibling is a SECOND peaks artifact of one media
  // (ADR 0063). It is immutable per signature, so a new bake is simply a new
  // key and new tiles — but the two artifacts must never share a slot or a
  // level table, or the strip draws processed peaks for the raw audio.
  describe("baked effect-chain siblings", () => {
    const FX_KEY = "fx:deadbeef.fx-0123456789abcdef";

    function levelsFor(peaksPerSecond: number) {
      return {
        channels: 1,
        levels: [{ level: 0, peaksPerSecond, peakCount: 10_000 }],
      };
    }

    it("keys levels and tiles per waveform key, never crossing raw with fx", async () => {
      vi.mocked(getWaveformLevels).mockImplementation(async () =>
        levelsFor(1000),
      );
      // The tile's rms marks WHICH artifact answered, so an assembled window
      // proves its own provenance.
      vi.mocked(getWaveformTile).mockImplementation(
        async (_mediaId, _level, _channel, _startPeak, count, waveformKey) => ({
          peaksPerSecond: 1000,
          min: new Array(count).fill(-1),
          max: new Array(count).fill(1),
          rms: new Array(count).fill(waveformKey === undefined ? 0.25 : 0.5),
        }),
      );
      const mediaId = "m-fx-keys";
      const source = { mediaId, waveformKey: FX_KEY, layerId: "layer-1" };

      expect(await ensureWaveformWindow(mediaId, 0, 0, 1_000, 100, engine)).toBe(
        "pending",
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      const rawWindow = await ensureWaveformWindow(mediaId, 0, 0, 1_000, 100, engine);
      if (typeof rawWindow === "string") throw new Error(rawWindow);
      expect(rawWindow.rms[0]).toBe(0.25);

      // A fresh "pending" is the assertion: the raw tile is ready in the same
      // engine, so a shared slot would have answered from it immediately.
      expect(await ensureWaveformWindow(source, 0, 0, 1_000, 100, engine)).toBe(
        "pending",
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      const fxWindow = await ensureWaveformWindow(source, 0, 0, 1_000, 100, engine);
      if (typeof fxWindow === "string") throw new Error(fxWindow);
      expect(fxWindow.rms[0]).toBe(0.5);

      expect(vi.mocked(getWaveformTile)).toHaveBeenCalledWith(
        mediaId, 0, 0, 0, TILE_PEAKS, FX_KEY,
      );
      expect(vi.mocked(getWaveformLevels)).toHaveBeenCalledWith(mediaId, FX_KEY);
      expect(vi.mocked(getWaveformLevels)).toHaveBeenCalledWith(mediaId, undefined);
    });

    it("falls back to the raw waveform and re-verifies once per cooldown when the sibling is gone", async () => {
      // Date only: the cooldown reads `Date.now()`, the fetch chain below
      // still needs real timers to settle.
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => { vi.useRealTimers(); });
      const goneKey = "fx:deadbeef.fx-fedcba9876543210";
      vi.mocked(audioFxReverify).mockClear();
      vi.mocked(getWaveformLevels).mockImplementation(
        async (_mediaId, waveformKey) => {
          if (waveformKey !== undefined) throw new Error("not_ready");
          return levelsFor(1000);
        },
      );
      vi.mocked(getWaveformTile).mockImplementation(async (_m, _l, _c, _s, count) => ({
        peaksPerSecond: 1000,
        min: new Array(count).fill(-1),
        max: new Array(count).fill(1),
        rms: new Array(count).fill(0.25),
      }));
      const mediaId = "m-fx-gone";
      const source = { mediaId, waveformKey: goneKey, layerId: "layer-2" };

      // Two passes inside the cooldown: the fan-out a real strip produces.
      expect(await ensureWaveformWindow(source, 0, 0, 1_000, 100, engine)).toBe(
        "pending",
      );
      expect(await getWaveformChannelCount(source)).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 0));

      // The raw tiles the fallback requested are what the strip now draws.
      const win = await ensureWaveformWindow(source, 0, 0, 1_000, 100, engine);
      if (typeof win === "string") throw new Error(win);
      expect(win.rms[0]).toBe(0.25);
      expect(vi.mocked(audioFxReverify)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(audioFxReverify)).toHaveBeenCalledWith("layer-2");

      // Once the cooldown has run out, the next pass asks again.
      vi.setSystemTime(Date.now() + ERROR_RETRY_COOLDOWN_MS);
      expect(await getWaveformChannelCount(source)).toBe(1);
      expect(vi.mocked(audioFxReverify)).toHaveBeenCalledTimes(2);
    });

    // One media accumulates a baked key per settled param edit, and
    // invalidation only ever names the MEDIA. Both per-key caches therefore
    // have to be reachable from the media id, or a regenerated waveform serves
    // a stale baked level table and the reverify stamps never expire.
    it("sweeps every baked key of the invalidated media, and only that media's", async () => {
      const mediaId = "m-fx-sweep";
      const other = "m-fx-sweep-other";
      const keyA = "fx:cafe01.fx-1111111111111111";
      const keyB = "fx:cafe01.fx-2222222222222222";
      const keyC = "fx:cafe02.fx-3333333333333333";
      vi.mocked(getWaveformLevels).mockImplementation(async () => levelsFor(1000));
      vi.mocked(getWaveformLevels).mockClear();
      const levelCallsFor = (key: string): number =>
        vi.mocked(getWaveformLevels).mock.calls.filter((c) => c[1] === key).length;

      const a = { mediaId, waveformKey: keyA, layerId: "sweep-a" };
      const b = { mediaId, waveformKey: keyB, layerId: "sweep-b" };
      const c = { mediaId: other, waveformKey: keyC, layerId: "sweep-c" };
      for (const source of [a, b, c]) {
        expect(await getWaveformChannelCount(source)).toBe(1);
        expect(await getWaveformChannelCount(source)).toBe(1);
      }
      expect([levelCallsFor(keyA), levelCallsFor(keyB), levelCallsFor(keyC)]).toEqual([1, 1, 1]);

      engine.invalidateMedia(mediaId, WAVEFORM_KIND);
      for (const source of [a, b, c]) {
        expect(await getWaveformChannelCount(source)).toBe(1);
      }
      expect([levelCallsFor(keyA), levelCallsFor(keyB), levelCallsFor(keyC)]).toEqual([2, 2, 1]);
    });

    it("drops the reverify stamps of the invalidated media, so a missing sibling is re-checked at once", async () => {
      // A frozen clock keeps every stamp inside its cooldown, so only the
      // invalidation can let a/b ask again.
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => { vi.useRealTimers(); });
      const mediaId = "m-fx-stamps";
      const other = "m-fx-stamps-other";
      const gone = (hash: string, tag: string): string => `fx:${hash}.fx-${tag}`;
      // Every baked key reads as evicted; the raw conform answers, which is the
      // fallback these calls return.
      vi.mocked(getWaveformLevels).mockImplementation(
        async (_mediaId, waveformKey) => {
          if (waveformKey !== undefined) throw new Error("not_ready");
          return levelsFor(1000);
        },
      );
      vi.mocked(audioFxReverify).mockClear();
      const reverifiesOf = (layerId: string): number =>
        vi.mocked(audioFxReverify).mock.calls.filter((c) => c[0] === layerId).length;

      const a = { mediaId, waveformKey: gone("cafe03", "4444444444444444"), layerId: "stamp-a" };
      const b = { mediaId, waveformKey: gone("cafe03", "5555555555555555"), layerId: "stamp-b" };
      const c = { mediaId: other, waveformKey: gone("cafe04", "6666666666666666"), layerId: "stamp-c" };
      for (const source of [a, b, c]) {
        expect(await getWaveformChannelCount(source)).toBe(1);
        // Inside the cooldown: the fan-out a real strip produces asks once.
        expect(await getWaveformChannelCount(source)).toBe(1);
      }
      expect([reverifiesOf("stamp-a"), reverifiesOf("stamp-b"), reverifiesOf("stamp-c")]).toEqual([1, 1, 1]);

      engine.invalidateMedia(mediaId, WAVEFORM_KIND);
      for (const source of [a, b, c]) {
        expect(await getWaveformChannelCount(source)).toBe(1);
      }
      expect([reverifiesOf("stamp-a"), reverifiesOf("stamp-b"), reverifiesOf("stamp-c")]).toEqual([2, 2, 1]);
    });
  });
});

describe("getWaveformChannelCount", () => {
  it("resolves the channel count from the levels response, served from the shared cache", async () => {
    vi.mocked(getWaveformLevels).mockResolvedValue({
      channels: 3,
      levels: [{ level: 0, peaksPerSecond: 1000, peakCount: 1000 }],
    });
    // The mock's call history is cumulative across this whole test file (no
    // global mock-reset config), so clear it to isolate this test's own count.
    vi.mocked(getWaveformLevels).mockClear();

    const mediaId = "m-channels";
    const [a, b] = await Promise.all([
      getWaveformChannelCount(mediaId),
      getWaveformChannelCount(mediaId),
    ]);
    expect(a).toBe(3);
    expect(b).toBe(3);
    expect(vi.mocked(getWaveformLevels)).toHaveBeenCalledTimes(1);
  });
});
