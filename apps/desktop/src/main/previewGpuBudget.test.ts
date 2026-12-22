import { describe, expect, it, vi } from "vitest";
import { createPreviewGpuBudget } from "./previewGpuBudget";
import { PERFORMANCE_DEFAULTS, previewGpuReferenceFps } from "../shared/performance-settings";
import { DEFAULT_PERFORMANCE_POLICY, resolvePerformancePolicy } from "../shared/performance-policy";

const size4k = { width: 3840, height: 2160 };
const area4k = size4k.width * size4k.height;
/** Room for `fourKs` 4K pictures and `sessions` decoders, with buffer bytes to spare. */
const limits = (fourKs: number, sessions = PERFORMANCE_DEFAULTS.preview_gpu_sessions) =>
  () => ({ ...PERFORMANCE_DEFAULTS, preview_gpu_pixel_area: fourKs * area4k, preview_gpu_sessions: sessions, gpu_buffer_mib: 4096 });

describe("preview GPU budget", () => {
  it("reports a throwing listener and continues delivery without interrupting decoder cleanup", () => {
    const budget = createPreviewGpuBudget(limits(1));
    const before = budget.snapshot();
    const lease = budget.reserve("preview", size4k, 1);
    const failure = Error("listener failed");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const next = vi.fn();
    budget.onRelease(() => { throw failure; });
    budget.onRelease(next);
    expect(() => budget.release(lease)).not.toThrow();
    expect(next).toHaveBeenCalledExactlyOnceWith(lease);
    expect(warn).toHaveBeenCalledWith(expect.any(String), failure);
    expect(budget.snapshot()).toEqual(before);
  });

  it("reports both requested dimensions when the coded area is invalid", () => {
    const budget = createPreviewGpuBudget(limits(1));
    const { used, max } = budget.snapshot().codedPixelArea;
    for (const size of [{ width: 0, height: 240 }, { width: 320, height: 1.5 }]) {
      expect(budget.reserveDetailed("invalid", size, 1)).toEqual({
        reason: "area", asked: `${size.width}x${size.height}`, held: used, limit: max,
      });
    }
  });

  it("admits twelve 4K decoders with an explicit policy and charges all six buffers per video", () => {
    const { performance } = resolvePerformancePolicy({ ...DEFAULT_PERFORMANCE_POLICY,
      gpu_buffer_mib: 4096, decoder_limit: 12, buffer_frames: 6 });
    const budget = createPreviewGpuBudget(() => performance);
    for (let i = 0; i < 12; i++) {
      const lease = budget.reserve(`manual-${i}`, { width: 3840, height: 2160 });
      expect(lease?.bufferLease.bytes).toBe(3840 * 2160 * 4 * 6);
    }
    expect(budget.reserve("overflow", { width: 1, height: 1 })).toBeNull();
    expect(budget.snapshot().sessions).toEqual({ used: 12, max: 12 });
    const single8k = resolvePerformancePolicy({ ...DEFAULT_PERFORMANCE_POLICY,
      gpu_buffer_mib: 1024, decoder_limit: 1 }).performance;
    expect(createPreviewGpuBudget(() => single8k).reserve("8k", { width: 7680, height: 4320 })).not.toBeNull();
  });
  it("changes admission live without revoking leases, then admits again after release or an increase", () => {
    let settings = { ...PERFORMANCE_DEFAULTS, preview_gpu_sessions: 2, preview_gpu_pixel_area: 100 };
    const budget = createPreviewGpuBudget(() => settings);
    const first = budget.reserve("first", { width: 5, height: 10 })!;
    const second = budget.reserve("second", { width: 5, height: 10 })!;
    settings = { ...settings, preview_gpu_sessions: 1, preview_gpu_pixel_area: 50 };
    expect(budget.snapshot().sessions).toEqual({ used: 2, max: 1 });
    expect(budget.reserve("third", { width: 1, height: 1 })).toBeNull();
    budget.release(first);
    expect(budget.reserve("third", { width: 1, height: 1 })).toBeNull();
    budget.release(second);
    expect(budget.reserve("third", { width: 5, height: 10 })).not.toBeNull();
    settings = { ...settings, preview_gpu_sessions: 3 };
    expect(budget.reserve("fourth", { width: 1, height: 1 })).toBeNull(); // area still full
    settings = { ...settings, preview_gpu_pixel_area: 100 };
    expect(budget.reserve("fourth", { width: 1, height: 1 })).not.toBeNull();
    settings = { ...settings, preview_gpu_sessions: 0 };
    expect(budget.reserve("disabled", { width: 1, height: 1 })).toBeNull();
    expect(budget.snapshot().sessions.used).toBe(2);
  });

  it("admits at most the default session count even when their coded area is tiny", () => {
    const budget = createPreviewGpuBudget();
    const { preview_gpu_sessions: sessions, preview_gpu_pixel_area: area } = PERFORMANCE_DEFAULTS;
    expect(sessions).toBeLessThan(area);

    for (let i = 0; i < sessions; i++) {
      expect(budget.reserve(`s${i}`, { width: 1, height: 1 })).not.toBeNull();
    }
    expect(budget.reserve("over", { width: 1, height: 1 })).toBeNull();
    expect(budget.snapshot()).toEqual({
      currency: "coded-pixel-area",
      sessions: { used: sessions, max: sessions },
      codedPixelArea: {
        used: sessions,
        max: area,
        calibratedFps: previewGpuReferenceFps(),
      },
    });
  });

  it("admits as many 4K sessions as the coded pixel area holds and refuses the next", () => {
    const fourKs = 4;
    const budget = createPreviewGpuBudget(limits(fourKs, fourKs + 2));

    for (let i = 0; i < fourKs; i++) expect(budget.reserve(`s${i}`, size4k)).not.toBeNull();
    expect(budget.reserve("over", size4k)).toBeNull();
    expect(budget.snapshot().codedPixelArea.used).toBe(fourKs * area4k);
    expect(budget.snapshot().sessions.used).toBe(fourKs);
  });

  it("fails closed without consuming budget for invalid coded dimensions", () => {
    const budget = createPreviewGpuBudget();
    const invalid = [
      { width: 0, height: 1080 },
      { width: -1920, height: 1080 },
      { width: 1920.5, height: 1080 },
      { width: Number.NaN, height: 1080 },
      { width: Number.POSITIVE_INFINITY, height: 1080 },
      { width: Number.MAX_SAFE_INTEGER, height: 2 },
    ];

    invalid.forEach((size, i) => {
      expect(budget.reserve(`invalid-${i}`, size)).toBeNull();
    });
    expect(budget.snapshot().sessions.used).toBe(0);
    expect(budget.snapshot().codedPixelArea.used).toBe(0);
  });

  it("rolls a reservation back so a later session can use the released area", () => {
    const budget = createPreviewGpuBudget(limits(3));
    const first = budget.reserve("first", size4k)!;
    const second = budget.reserve("second", size4k)!;
    expect(budget.reserve("third", size4k)).not.toBeNull();
    expect(budget.reserve("blocked", size4k)).toBeNull();

    budget.release(second);

    expect(budget.reserve("replacement", size4k)).not.toBeNull();
    expect(budget.snapshot().sessions.used).toBe(3);
    expect(budget.snapshot().codedPixelArea.used).toBe(3 * area4k);
    expect(first).not.toBeNull();
  });

  it("fails duplicate ids closed and makes release identity-safe and idempotent", () => {
    const budget = createPreviewGpuBudget();
    const first = budget.reserve("same", { width: 1920, height: 1080 })!;

    expect(budget.reserve("same", { width: 1, height: 1 })).toBeNull();
    expect(budget.snapshot().sessions.used).toBe(1);
    expect(budget.snapshot().codedPixelArea.used).toBe(1920 * 1080);

    budget.release(first);
    budget.release(first);
    expect(budget.snapshot().sessions.used).toBe(0);

    const replacement = budget.reserve("same", { width: 1280, height: 720 })!;
    budget.release(first);
    expect(budget.snapshot().sessions.used).toBe(1);
    expect(budget.snapshot().codedPixelArea.used).toBe(1280 * 720);

    budget.release(replacement);
    expect(budget.snapshot().sessions.used).toBe(0);
    expect(budget.snapshot().codedPixelArea.used).toBe(0);
  });

  it("reuses coded-area capacity after a dynamic mixed-resolution delete", () => {
    const budget = createPreviewGpuBudget(limits(3, 5));
    const size1080 = { width: 1920, height: 1080 };
    expect(budget.reserve("4k-a", size4k)).not.toBeNull();
    expect(budget.reserve("1080-a", size1080)).not.toBeNull();
    const removable = budget.reserve("4k-b", size4k)!;
    expect(budget.reserve("1080-b", size1080)).not.toBeNull();
    expect(budget.reserve("4k-blocked", size4k)).toBeNull();

    budget.release(removable);

    expect(budget.reserve("4k-replacement", size4k)).not.toBeNull();
    expect(budget.reserve("1080-c", size1080)).not.toBeNull();
    expect(budget.snapshot().sessions.used).toBe(5);
    expect(budget.snapshot().codedPixelArea.used).toBe(2 * area4k + 3 * 1920 * 1080);
  });
});
