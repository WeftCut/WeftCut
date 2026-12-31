// An image's first visit in the preview: its file starts loading before the
// playhead reaches it, and a cut onto one still loading keeps the previous
// picture instead of drawing black.
import { Container, Sprite, Texture, type Application } from "pixi.js";
import { afterEach, expect, it, vi } from "vitest";

import type { CompositionSummary, LayerSummary } from "../ipc";
import { IMAGE_LOAD_HOLD_MS, IMAGE_PREWARM_LEAD_US } from "../../shared/tuning";
import { compositionFixture, summaryFixture } from "../testing/summaryFixture";
import { Compositor } from "./Compositor";
import { FrameRing } from "./decoder/FrameRing";
import { resolveSourceColor } from "./decoder/ffprobeColorSpace";
import type { DecoderPool } from "./decoder/session";
import { ImageOverlaySprite } from "./sprite/ImageOverlaySprite";
import { VideoClipSprite } from "./sprite/VideoClipSprite";

afterEach(() => { vi.restoreAllMocks(); });

const fixed = (value: number) => ({ mode: "Static" as const, value });
const CUT_US = 1_000_000;
const END_US = 2_000_000;
const transform = {
  x: fixed(0), y: fixed(0), scale_x: fixed(1), scale_y: fixed(1), scale_linked: true,
  rotation_deg: fixed(0), anchor_x: fixed(0.5), anchor_y: fixed(0.5), opacity: fixed(1),
};

function video(id: string, start: number, end: number): LayerSummary {
  return {
    id, label: id, kind: "VideoClip", t_start_us: start, t_end_us: end, color_hint: "#000000",
    enabled: true, locked: false, effects: [],
    params: { kind: "VideoClip", media_id: "clip", media_label: "Clip", ...transform, fade_in_us: 0, fade_out_us: 0,
      src_in_us: 0, src_out_us: end - start, speed: 1, flip_h: false, flip_v: false },
  };
}

function image(id: string, start: number, end: number): LayerSummary {
  return {
    id, label: id, kind: "ImageOverlay", t_start_us: start, t_end_us: end, color_hint: "#000000",
    enabled: true, locked: false, effects: [],
    params: { kind: "ImageOverlay", media_id: `media-${id}`, media_label: id, ...transform,
      fade_in_us: 0, fade_out_us: 0, graphic_role: null },
  };
}

function group(id: string, compositionId: string, start: number, end: number): LayerSummary {
  return {
    id, label: id, kind: "CompositionRef", t_start_us: start, t_end_us: end, color_hint: "#000000",
    enabled: true, locked: false, effects: [],
    params: { kind: "CompositionRef", composition_id: compositionId, composition_label: null, ...transform,
      src_in_us: 0, src_out_us: end - start },
  };
}

const track = (layers: LayerSummary[]) => ({
  id: "track", kind: "Video" as const, label: null, enabled: true, locked: false, muted: false, solo: false,
  role: "a-roll" as const, transient: false, layers,
});

/// A preview Compositor whose image loads wait for `finish(layerId)`, a
/// record of the layers whose load began, and each image layer's sprite.
function harness(layers: LayerSummary[], groups: CompositionSummary[] = []) {
  const started: string[] = [];
  const pending = new Map<string, () => void>();
  const imageSprites = new Map<string, Sprite>();
  vi.spyOn(ImageOverlaySprite.prototype, "loadFromAsset").mockImplementation(function (this: ImageOverlaySprite) {
    started.push(this.layerId);
    imageSprites.set(this.layerId, this.sprite);
    return new Promise<void>((resolve) => {
      pending.set(this.layerId, () => { this.sprite.texture = Texture.WHITE; resolve(); });
    });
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
    originalAssetUrl: (mediaId) => `/home/u/${mediaId}.jpg`,
    sourceColor: () => resolveSourceColor({ width: 1920, height: 1080 }), mediaById: () => undefined,
  });
  vi.spyOn(compositor, "scheduleRepaint").mockImplementation(() => {});
  compositor.setProject(summaryFixture({ root: { duration_us: END_US, tracks: [track(layers)] }, groups }));
  ring.push({ width: 1, height: 1, close() {} } as unknown as ImageBitmap, 0, END_US);
  const staged = () => {
    const sprites: Sprite[] = [];
    const visit = (c: Container) => { if (c instanceof Sprite) sprites.push(c); c.children.forEach(visit); };
    visit(stage);
    return sprites;
  };
  const finish = async (layerId: string) => {
    pending.get(layerId)!();
    await Promise.resolve();
    await Promise.resolve();
  };
  return { compositor, started, staged, finish, imageSprites };
}

it("starts loading an image within the lead before the playhead reaches it", () => {
  const { compositor, started } = harness([video("v", 0, CUT_US), image("still", CUT_US, END_US)]);
  try {
    compositor.setAnchorTime(CUT_US - IMAGE_PREWARM_LEAD_US - 100_000);
    expect(started, "an image beyond the lead is left alone").toEqual([]);
    compositor.setAnchorTime(CUT_US - IMAGE_PREWARM_LEAD_US + 100_000);
    expect(started, "an image within the lead starts loading").toEqual(["still"]);
  } finally {
    compositor.dispose();
  }
});

it("starts loading an image inside a Group before the Group reaches it", () => {
  const child = compositionFixture({ id: "child", duration_us: END_US, tracks: [track([image("inner", 0, END_US)])] });
  const { compositor, started } = harness([video("v", 0, CUT_US), group("g", "child", CUT_US, END_US)], [child]);
  try {
    compositor.setAnchorTime(CUT_US - 100_000);
    expect(started).toEqual(["inner"]);
  } finally {
    compositor.dispose();
  }
});

it("keeps the previous picture while an image on the playhead loads, then draws it", async () => {
  const { compositor, staged, finish, imageSprites } = harness([video("v", 0, CUT_US), image("still", CUT_US, END_US)]);
  try {
    compositor.compositeFrame(CUT_US - 100_000);
    const before = staged();
    expect(before).toHaveLength(1);

    compositor.compositeFrame(CUT_US);
    expect(staged(), "the video's picture stays up while the image loads").toEqual(before);

    await finish("still");
    compositor.compositeFrame(CUT_US + 33_333);
    expect(staged(), "the loaded image replaces it").toEqual([imageSprites.get("still")]);
  } finally {
    compositor.dispose();
  }
});

it("stops holding for a load that never answers after the product's bound", () => {
  const { compositor, staged } = harness([video("v", 0, CUT_US), image("still", CUT_US, END_US)]);
  let now = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    compositor.compositeFrame(CUT_US - 100_000);
    compositor.compositeFrame(CUT_US);
    expect(staged()).toHaveLength(1);

    now += IMAGE_LOAD_HOLD_MS - 1;
    compositor.compositeFrame(CUT_US + 33_333);
    expect(staged(), "still within the bound").toHaveLength(1);

    now += 2;
    compositor.compositeFrame(CUT_US + 66_666);
    expect(staged(), "past the bound the cut presents without the image").toEqual([]);
  } finally {
    compositor.dispose();
  }
});
