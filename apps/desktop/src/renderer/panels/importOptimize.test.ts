import { describe, it, expect } from "vitest";
import {
  importOptimizeStatus,
  codecDisplayName,
  is10bit,
  optimizeReason,
  optimizeReasonText,
  isOptimizing,
  type OptimizeDeps,
} from "./importOptimize";
import i18n from "../i18n";

const vid = (over: Record<string, unknown>) => ({
  id: "m", label: "clip", kind: "Video", path: "/o.mov",
  duration_us: 1, width: 1920, height: 1080, size_bytes: 1, available: true,
  decode_route: { route: "bypass" },
  codec: "hevc", pix_fmt: "yuv420p",
  ...over,
} as unknown);

const deps = (over: Partial<OptimizeDeps> = {}): OptimizeDeps => ({
  memo: new Map(),
  proxyStateOf: () => undefined,
  routeCorrected: new Set(),
  ...over,
});

// ── importOptimizeStatus (frozen behavior, route-driven) ──
const depsT = (over: Partial<{ memo: Map<string, "ok" | "pending">; ps: any; rc: Set<string> }> = {}) => ({
  memo: over.memo ?? new Map(),
  proxyStateOf: () => over.ps,
  routeCorrected: over.rc ?? new Set<string>(),
});
const V = (decode_route: any, extra: any = {}) =>
  ({ id: "m1", kind: "Video", path: "o.mp4", decode_route, ...extra } as any);

describe("importOptimizeStatus (frozen behavior, route-driven)", () => {
  it("proxied + full ready ⇒ ready", () =>
    expect(importOptimizeStatus(V({ route: "proxied", quick_proxy: "q", full_proxy: "f" }), depsT())).toBe("ready"));
  // native-sw must settle like proxied — see importOptimize.ts.
  it("native-sw + full ready ⇒ ready (not a terminal checking)", () =>
    expect(importOptimizeStatus(V({ route: "native-sw", quick_proxy: "q", full_proxy: "f" }), depsT())).toBe("ready"));
  it("native-sw without its master keeps reporting work in flight", () =>
    expect(importOptimizeStatus(V({ route: "native-sw", quick_proxy: "q", full_proxy: null }), depsT({ ps: "pending" }))).toBe("transcoding"));
  it("bypass ⇒ direct", () =>
    expect(importOptimizeStatus(V({ route: "bypass" }), depsT())).toBe("direct"));
  it("direct-export + quick ready ⇒ direct", () =>
    expect(importOptimizeStatus(V({ route: "direct-export", quick_proxy: "q" }), depsT())).toBe("direct"));
  it("decodable this machine ⇒ bridged", () =>
    expect(importOptimizeStatus(V({ route: "proxied", quick_proxy: null, full_proxy: null }), depsT({ memo: new Map([["m1", "ok"]]) }))).toBe("bridged"));
  it("undecodable + proxy pending ⇒ transcoding", () =>
    expect(importOptimizeStatus(V({ route: "proxied", quick_proxy: null, full_proxy: null }), depsT({ ps: "pending" }))).toBe("transcoding"));
  it("proxy failed ⇒ failed", () =>
    expect(importOptimizeStatus(V({ route: "proxied", quick_proxy: null, full_proxy: null }), depsT({ ps: "failed" }))).toBe("failed"));

  it("settles a decodable DirectExport source once its route decision started no quick proxy", () => {
    const m = V({ route: "direct-export", quick_proxy: null });
    const ok = new Map([["m1", "ok" as const]]);
    // The decision's proxy_bypass events left ps "ready" and nothing started since.
    expect(importOptimizeStatus(m, depsT({ memo: ok, ps: "ready" }))).toBe("direct");
    // A quick proxy building (the import's own, Prefer Proxies, a per-clip override).
    expect(importOptimizeStatus(m, depsT({ memo: ok, ps: "pending" }))).toBe("bridged");
    // No decision reported yet this session.
    expect(importOptimizeStatus(m, depsT({ memo: ok }))).toBe("bridged");
    // Not proven decodable yet: still waits on the probe.
    expect(importOptimizeStatus(m, depsT({ memo: new Map([["m1", "pending"]]), ps: "ready" }))).toBe("checking");
    expect(importOptimizeStatus(m, depsT({ memo: ok, ps: "failed" }))).toBe("failed");
  });
  it("keeps a decodable full-proxy (10-bit) source bridged when only the quick proxy has landed", () =>
    // QuickThenFull: the quick proxy lands first, but the full master is the real
    // terminal. The DirectExport early-settle must NOT fire — stays bridged.
    expect(importOptimizeStatus(
      V({ route: "proxied", quick_proxy: "q", full_proxy: null }, { pix_fmt: "yuv420p10le" }),
      depsT({ memo: new Map([["m1", "ok"]]), ps: "pending" }),
    )).toBe("bridged"));
  it("checking in the pre-decision window (proxied, nothing ready, no memo/proxyState)", () =>
    expect(importOptimizeStatus(V({ route: "proxied", quick_proxy: null, full_proxy: null }), depsT())).toBe("checking"));
  it("direct for non-video media", () =>
    expect(importOptimizeStatus(V({ route: "bypass" }, { kind: "Audio" }), depsT())).toBe("direct"));
});

describe("codecDisplayName", () => {
  it("maps known codecs", () => {
    expect(codecDisplayName("hevc")).toBe("HEVC");
    expect(codecDisplayName("h264")).toBe("H.264");
    expect(codecDisplayName("av01")).toBe("AV1");
    expect(codecDisplayName("vp09")).toBe("VP9");
    expect(codecDisplayName("prores")).toBe("ProRes");
    expect(codecDisplayName("mpeg2video")).toBe("MPEG-2");
  });
  it("uppercases unknown codecs", () => {
    expect(codecDisplayName("cfhd")).toBe("CFHD");
  });
  // The tooltip as MediaPool builds it, so a codec word fixed outside the
  // locale shows up here.
  it("names a missing codec in the English tooltip in English", () => {
    const reason = optimizeReason(vid({ codec: null }) as any, deps());
    const tooltip = optimizeReasonText(reason, i18n.getFixedT("en-US"));
    expect(tooltip).not.toMatch(/[㐀-鿿]/);
    expect(tooltip).toBe(i18n.getFixedT("en-US")("import_proxy.reason_transcode", {
      codec: i18n.getFixedT("en-US")("import_proxy.codec_unknown"),
    }));
  });
});

describe("is10bit", () => {
  it("true for 10/12-bit pixfmts, false otherwise", () => {
    expect(is10bit("yuv420p10le")).toBe(true);
    expect(is10bit("yuv422p12le")).toBe(true);
    expect(is10bit("yuv420p")).toBe(false);
    expect(is10bit(null)).toBe(false);
  });
});

describe("optimizeReason", () => {
  it("gives a reassuring reason for a bridged clip", () => {
    expect(
      optimizeReason(vid({ decode_route: { route: "direct-export", quick_proxy: null } }) as any, {
        memo: new Map([["m", "ok"]]),
        proxyStateOf: () => "pending",
        routeCorrected: new Set(),
      }).key,
    ).toBe("reason_bridged");
  });
  it("undecodable for route-corrected ids", () => {
    const d = deps({ routeCorrected: new Set(["m"]) });
    expect(optimizeReason(vid({ codec: "hevc" }) as any, d)).toEqual({ key: "reason_undecodable", codec: "HEVC" });
  });
  it("10bit for static 10-bit sources", () => {
    expect(optimizeReason(vid({ codec: "hevc", pix_fmt: "yuv420p10le" }) as any, deps()))
      .toEqual({ key: "reason_10bit", codec: "HEVC" });
  });
  it("transcode for static 8-bit non-family sources", () => {
    expect(optimizeReason(vid({ codec: "prores", pix_fmt: "yuv422p" }) as any, deps()))
      .toEqual({ key: "reason_transcode", codec: "ProRes" });
  });
});

describe("isOptimizing", () => {
  it("covers every unsettled state so the pool dot spans probe + transcode", () => {
    expect(isOptimizing("bridged")).toBe(true);
    expect(isOptimizing("transcoding")).toBe(true);
    expect(isOptimizing("checking")).toBe(true);
  });

  it("is false for settled states — failed wears its own badge, not the dot", () => {
    expect(isOptimizing("failed")).toBe(false);
    expect(isOptimizing("ready")).toBe(false);
    expect(isOptimizing("direct")).toBe(false);
  });
});
