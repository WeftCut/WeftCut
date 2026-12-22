// The per-source Decode Route — persisted source of truth, hand-mirrored from
// the Rust enum (native/src/state/decode_route.rs). Variants fold in their
// readiness paths so route↔path contradictions are unrepresentable.
//
// Lives in src/shared/ because BOTH the Electron main process (MediaItem in
// state/model.ts) and the renderer (MediaSummary in ipc/index.ts, plus the
// resolvers in render/decodeRoute.ts) carry it; main must not reach across the
// process boundary into renderer code. One definition → no main↔renderer drift,
// the same way RecentEntry / AppSettings are shared. The renderer's
// render/decodeRoute.ts re-exports this and layers resolveDecode/previewPathLive
// on top. See docs/data-model.md#decode-route and CONTEXT.md.

export type DecodeRoute =
  | { route: "bypass" }
  | { route: "direct-export"; quick_proxy: string | null }
  | {
      route: "proxied";
      quick_proxy: string | null;
      full_proxy: string | null;
    }
  // Native software-decode preview (ProRes today): the original is
  // WebCodecs-blind but a native ffmpeg SW decoder can preview it. Carries the
  // same proxy paths as Proxied and resolves identically to it; the
  // original-vs-proxy choice is the decode-engine resolver's
  // (renderer/render/decoder/decodeEngine.ts, docs/adr/0030), NOT a
  // resolveDecode change. See docs/data-model.md#decode-route.
  | {
      route: "native-sw";
      quick_proxy: string | null;
      full_proxy: string | null;
    };

export function proxyPreference(id: string, overrides: Record<string, boolean>, prefer: boolean): boolean {
  return overrides[id] ?? prefer;
}

/** The quick proxy is independent of the full-resolution export master. */
export function quickProxyPath(media: { decode_route: DecodeRoute }): string | null {
  const route = media.decode_route;
  return route.route === "bypass" ? null : route.quick_proxy;
}

export function previewSource(media: { decode_route: DecodeRoute }, prefer: boolean) {
  const proxy = quickProxyPath(media);
  return prefer && proxy !== null ? { proxy, useProxySource: true } as const : { proxy, useProxySource: false } as const;
}
