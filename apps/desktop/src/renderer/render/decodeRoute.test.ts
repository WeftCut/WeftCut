import { describe, expect, it } from "vitest";
import golden from "./decodeRouteWireGolden.fixture.json";
import type { DecodeRoute } from "./decodeRoute";
import { resolveDecode } from "./decodeRoute";

const M = (kind: string, decode_route: DecodeRoute, path = "orig.mp4") =>
  ({ kind, path, decode_route } as const);

describe("resolveDecode — full route × readiness matrix", () => {
  it.each([
    ["bypass", M("Video", { route: "bypass" }), "orig.mp4", "orig.mp4"],
    ["direct-export, quick pending", M("Video", { route: "direct-export", quick_proxy: null }), null, "orig.mp4"],
    ["direct-export, quick ready", M("Video", { route: "direct-export", quick_proxy: "q.mp4" }), "q.mp4", "orig.mp4"],
    ["proxied, nothing ready", M("Video", { route: "proxied", quick_proxy: null, full_proxy: null }), null, null],
    ["proxied, quick ready", M("Video", { route: "proxied", quick_proxy: "q.mp4", full_proxy: null }), "q.mp4", null],
    ["proxied, both ready", M("Video", { route: "proxied", quick_proxy: "q.mp4", full_proxy: "f.mp4" }), "q.mp4", "f.mp4"],
    // Quick proxy gone but full master present (e.g. an older import whose quick
    // was cleaned up): preview must fall back to the full proxy, not go blank.
    ["proxied, quick gone, full ready", M("Video", { route: "proxied", quick_proxy: null, full_proxy: "f.mp4" }), "f.mp4", "f.mp4"],
    // native-sw carries proxy paths like proxied and resolves identically:
    // original-vs-proxy is the engine resolver's call at decode time, never
    // resolveDecode's.
    ["native-sw, quick ready", M("Video", { route: "native-sw", quick_proxy: "q.mp4", full_proxy: null }), "q.mp4", null],
    ["native-sw, both ready", M("Video", { route: "native-sw", quick_proxy: "q.mp4", full_proxy: "f.mp4" }), "q.mp4", "f.mp4"],
    ["image is bypass-like", M("Image", { route: "bypass" }), "orig.mp4", "orig.mp4"],
  ])("%s", (_name, media, previewPath, exportPath) => {
    const r = resolveDecode(media);
    expect(r.previewPath).toBe(previewPath);
    expect(r.exportPath).toBe(exportPath);
  });
});

describe("DecodeRoute wire shape", () => {
  it("resolves every cross-language golden tag to its own route", () => {
    const samples = golden.samples as Record<string, DecodeRoute>;
    for (const tag of golden.tags) {
      const r = resolveDecode({ kind: "Video", path: "orig.mp4", decode_route: samples[tag]! });
      expect(r?.route, tag).toBe(tag);
    }
  });
  it("type literals construct each sample", () => {
    const bypass: DecodeRoute = { route: "bypass" };
    const de: DecodeRoute = { route: "direct-export", quick_proxy: null };
    const px: DecodeRoute = {
      route: "proxied", quick_proxy: null, full_proxy: null,
    };
    const nsw: DecodeRoute = {
      route: "native-sw", quick_proxy: null, full_proxy: null,
    };
    expect(bypass).toEqual(golden.samples.bypass);
    expect(de).toEqual(golden.samples["direct-export"]);
    expect(px).toEqual(golden.samples.proxied);
    expect(nsw).toEqual(golden.samples["native-sw"]);
  });
});
