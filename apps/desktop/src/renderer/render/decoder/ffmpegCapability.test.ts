import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  pickInitialLane,
  markHwUnusable,
  markFfmpegUnusable,
  isFfmpegUnusable,
  resetFfmpegCapabilitySession,
} from "./ffmpegCapability";

beforeEach(() => resetFfmpegCapabilitySession());

describe("pickInitialLane", () => {
  it('preserves a failed hardware probe instead of silently erasing its cause', async () => {
    const diagnostic = { kind: 'failed' as const, reason: 'timeout' };
    const result = await pickInitialLane({ mediaId: 'm', codec: 'h264', pixFmt: 'yuv420p', componentAvailable: true },
      async () => ({ ok: false, reason: 'timeout', diagnostic }), '/fixture.mp4');
    expect(result).toMatchObject({ lane: 'software', diagnostic });
  });
  it("resolves software for an ineligible codec without probing", async () => {
    const probe = vi.fn();
    const res = await pickInitialLane({ mediaId: "m", codec: "mpeg2video", pixFmt: "yuv420p", componentAvailable: true }, probe);
    expect(res).toEqual({ lane: "software", hwLane: null, device: null,
      diagnostic: { kind: 'unavailable', reason: 'format is outside the hardware lane eligibility list' } });
    expect(probe).not.toHaveBeenCalled();
  });
  it("resolves hardware when an eligible codec's probe passes", async () => {
    const probe = vi.fn(async () => ({ ok: true }));
    expect(await pickInitialLane({ mediaId: "m", codec: "h264", pixFmt: "yuv420p", componentAvailable: true }, probe, "C:/x.mp4"))
      .toEqual({ lane: "hardware", hwLane: null, device: null });
  });
  // NVDEC is the Linux copy-back lane; VideoToolbox the macOS one (issue #10).
  it.each(["nvdec", "videotoolbox"] as const)("surfaces the resolved %s copy-back lane from the probe verdict", async (lane) => {
    const probe = vi.fn(async () => ({ ok: true, lane, device: null }));
    expect(await pickInitialLane({ mediaId: "m", codec: "h264", pixFmt: "yuv420p", componentAvailable: true }, probe, "/tmp/x.mp4"))
      .toEqual({ lane: "hardware", hwLane: lane, device: null });
  });
  it("surfaces the resolved VAAPI lane and its DRM render node from the probe verdict", async () => {
    const probe = vi.fn(async () => ({ ok: true, lane: "vaapi", device: "/dev/dri/renderD128" }));
    expect(await pickInitialLane({ mediaId: "m", codec: "h264", pixFmt: "yuv420p", componentAvailable: true }, probe, "/tmp/x.mp4"))
      .toEqual({ lane: "hardware", hwLane: "vaapi", device: "/dev/dri/renderD128" });
  });
  it("resolves software after markHwUnusable, even for an eligible codec", async () => {
    markHwUnusable("m", "device-lost");
    const probe = vi.fn(async () => ({ ok: true }));
    expect(await pickInitialLane({ mediaId: "m", codec: "h264", pixFmt: "yuv420p", componentAvailable: true }, probe, "C:/x.mp4"))
      .toEqual({ lane: "software", hwLane: null, device: null, diagnostic: { kind: 'failed', reason: 'device-lost' } });
  });
  it("resolves software when the component is unavailable", async () => {
    const probe = vi.fn(async () => ({ ok: true }));
    expect(await pickInitialLane({ mediaId: "m", codec: "h264", pixFmt: "yuv420p", componentAvailable: false }, probe, "C:/x.mp4"))
      .toEqual({ lane: "software", hwLane: null, device: null, diagnostic: { kind: 'failed', reason: 'native decode component unavailable' } });
    expect(probe).not.toHaveBeenCalled();
  });
  it("resolves software when the probe declines (ok:false)", async () => {
    const probe = vi.fn(async () => ({ ok: false }));
    expect(await pickInitialLane({ mediaId: "m", codec: "h264", pixFmt: "yuv420p", componentAvailable: true }, probe, "C:/x.mp4"))
      .toEqual({ lane: "software", hwLane: null, device: null, diagnostic: { kind: 'failed', reason: 'hardware probe declined without a diagnostic' } });
  });
});

describe("markFfmpegUnusable / isFfmpegUnusable", () => {
  it("is false initially, true after marking, false again after a session reset", () => {
    expect(isFfmpegUnusable("m")).toBe(false);
    markFfmpegUnusable("m", "boom");
    expect(isFfmpegUnusable("m")).toBe(true);
    resetFfmpegCapabilitySession();
    expect(isFfmpegUnusable("m")).toBe(false);
  });
});
