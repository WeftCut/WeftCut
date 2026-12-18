// A fade ramps a picture layer's opacity, whichever kind the layer is.
import { Container, Sprite, Texture, type Application } from "pixi.js";
import { afterEach, expect, it, vi } from "vitest";

import type { LayerSummary } from "../ipc";
import { summaryFixture } from "../testing/summaryFixture";
import { Compositor } from "./Compositor";
import { FrameRing } from "./decoder/FrameRing";
import { resolveSourceColor } from "./decoder/ffprobeColorSpace";
import type { DecoderPool } from "./decoder/session";
import { ImageOverlaySprite } from "./sprite/ImageOverlaySprite";
import { VideoClipSprite } from "./sprite/VideoClipSprite";

afterEach(() => { vi.restoreAllMocks(); });

const fixed = (value: number) => ({ mode: "Static" as const, value });
const START_US = 2_000_000;

function layer(kind: "VideoClip" | "ImageOverlay"): LayerSummary {
  const shared = {
    media_id: "media", media_label: "Media", x: fixed(0), y: fixed(0), scale_x: fixed(1), scale_y: fixed(1),
    scale_linked: true, rotation_deg: fixed(0), anchor_x: fixed(0.5), anchor_y: fixed(0.5), opacity: fixed(0.8),
    fade_in_us: 200_000, fade_out_us: 400_000,
  };
  return {
    id: "layer", label: "Layer", kind, t_start_us: START_US, t_end_us: START_US + 1_000_000, color_hint: "#000000",
    enabled: true, locked: false, effects: [],
    params: kind === "VideoClip"
      ? { kind, ...shared, src_in_us: 0, src_out_us: 1_000_000, speed: 1, flip_h: false, flip_v: false }
      : { kind, ...shared, graphic_role: null },
  };
}

it.each(["VideoClip", "ImageOverlay"] as const)("%s opacity follows the layer's fades", (kind) => {
  vi.spyOn(ImageOverlaySprite.prototype, "loadFromAsset").mockImplementation(async function (this: ImageOverlaySprite) {
    this.sprite.texture = Texture.WHITE;
  });
  vi.spyOn(VideoClipSprite.prototype, "updateFrame").mockImplementation(function (this: VideoClipSprite) {
    this.bindExternalTexture(Texture.WHITE);
  });
  const ring = new FrameRing();
  const pool: DecoderPool = {
    acquire: (init) => ({
      mediaId: init.mediaId, ring, disposed: false, ensureReady: async () => {},
      requestFrameAt: async () => {}, onFirstFrame() {}, dispose() {},
    }),
    release() {}, dispose() { ring.dispose(); },
  };
  const stage = new Container();
  const compositor = new Compositor({
    app: { stage } as unknown as Application, width: 1920, height: 1080, mode: "preview", pool,
    resolveSource: () => ({ engine: "ffmpeg", source: "original", status: "ok", target: "/home/u/a.mp4", key: "a" }),
    originalAssetUrl: () => "/a.png",
    sourceColor: () => resolveSourceColor({ width: 1920, height: 1080 }), mediaById: () => undefined,
  });
  try {
    vi.spyOn(compositor, "scheduleRepaint").mockImplementation(() => {});
    compositor.setProject(summaryFixture({ root: { duration_us: 4_000_000, tracks: [{
      id: "track", kind: "Video", label: null, enabled: true, locked: false, muted: false, solo: false,
      role: "a-roll", transient: false, layers: [layer(kind)],
    }] } }));
    ring.push({ width: 1, height: 1, close() {} } as unknown as ImageBitmap, 0, 1_000_000);
    const alphaAt = (tUs: number) => {
      compositor.compositeFrame(START_US + tUs);
      const sprites: Sprite[] = [];
      const visit = (c: Container) => { if (c instanceof Sprite) sprites.push(c); c.children.forEach(visit); };
      visit(stage);
      expect(sprites).toHaveLength(1);
      return sprites[0]!.alpha;
    };
    expect(alphaAt(0)).toBe(0);
    expect(alphaAt(100_000)).toBeCloseTo(0.8 / 2);
    expect(alphaAt(500_000)).toBeCloseTo(0.8);
    expect(alphaAt(900_000)).toBeCloseTo(0.8 / 4);
  } finally {
    compositor.dispose();
  }
});
