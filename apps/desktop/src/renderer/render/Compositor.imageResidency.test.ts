// Which still images the preview keeps loaded: those near the playhead, each
// decoded for the largest size its layer is drawn at.
import { Container, Texture, type Application } from "pixi.js";
import { afterEach, expect, it, vi } from "vitest";

import type { CompositionSummary, LayerSummary, ProjectSummary } from "../ipc";
import { IMAGE_RELEASE_DISTANCE_US } from "../../shared/tuning";
import { compositionFixture, summaryFixture } from "../testing/summaryFixture";
import { Compositor } from "./Compositor";
import { FrameRing } from "./decoder/FrameRing";
import { resolveSourceColor } from "./decoder/ffprobeColorSpace";
import type { DecoderPool } from "./decoder/session";
import { ImageOverlaySprite } from "./sprite/ImageOverlaySprite";

afterEach(() => { vi.restoreAllMocks(); });

const fixed = (value: number) => ({ mode: "Static" as const, value });
const transform = (scale = 1) => ({
  x: fixed(0), y: fixed(0), scale_x: fixed(scale), scale_y: fixed(scale), scale_linked: true,
  rotation_deg: fixed(0), anchor_x: fixed(0.5), anchor_y: fixed(0.5), opacity: fixed(1),
});

function image(id: string, start: number, end: number, scale = 1): LayerSummary {
  return {
    id, label: id, kind: "ImageOverlay", t_start_us: start, t_end_us: end, color_hint: "#000000",
    enabled: true, locked: false, effects: [],
    params: { kind: "ImageOverlay", media_id: `media-${id}`, media_label: id, ...transform(scale),
      fade_in_us: 0, fade_out_us: 0, graphic_role: null },
  };
}

function group(id: string, compositionId: string, start: number, end: number): LayerSummary {
  return {
    id, label: id, kind: "CompositionRef", t_start_us: start, t_end_us: end, color_hint: "#000000",
    enabled: true, locked: false, effects: [],
    params: { kind: "CompositionRef", composition_id: compositionId, composition_label: null, ...transform(),
      src_in_us: 0, src_out_us: end - start },
  };
}

const track = (id: string, layers: LayerSummary[]) => ({
  id, kind: "Video" as const, label: null, enabled: true, locked: false, muted: false, solo: false,
  role: "a-roll" as const, transient: false, layers,
});

function project(layers: LayerSummary[], groups: CompositionSummary[] = [], durationUs = 60_000_000): ProjectSummary {
  return summaryFixture({ root: { duration_us: durationUs, tracks: layers.map((l, i) => track(`t${i}`, [l])) }, groups });
}

/// A preview Compositor whose image loads land at once, and the record of
/// which image layers loaded (with their decode scale) and which were released.
function harness(summary: ProjectSummary) {
  const loaded: { layerId: string; decodeScale: number }[] = [];
  const released: string[] = [];
  vi.spyOn(ImageOverlaySprite.prototype, "loadFromAsset").mockImplementation(async function (this: ImageOverlaySprite) {
    loaded.push({ layerId: this.layerId, decodeScale: this.decodeScale });
    this.sprite.texture = Texture.WHITE;
  });
  const dispose = ImageOverlaySprite.prototype.dispose;
  vi.spyOn(ImageOverlaySprite.prototype, "dispose").mockImplementation(function (this: ImageOverlaySprite) {
    released.push(this.layerId);
    dispose.call(this);
  });
  const ring = new FrameRing();
  const pool: DecoderPool = {
    acquire: (init) => ({
      mediaId: init.mediaId, ring, disposed: false, ensureReady: async () => {},
      requestFrameAt: async () => {}, onFirstFrame() {}, dispose() {},
    }),
    release() {}, dispose() { ring.dispose(); },
  };
  const compositor = new Compositor({
    app: { stage: new Container() } as unknown as Application, width: 1920, height: 1080, mode: "preview", pool,
    resolveSource: () => ({ engine: "ffmpeg", source: "original", status: "ok", target: "/home/u/a.mp4", key: "a" }),
    originalAssetUrl: (mediaId) => `/home/u/${mediaId}.jpg`,
    sourceColor: () => resolveSourceColor({ width: 1920, height: 1080 }), mediaById: () => undefined,
  });
  vi.spyOn(compositor, "scheduleRepaint").mockImplementation(() => {});
  compositor.setProject(summary);
  return { compositor, loaded, released };
}

it("releases an image once the playhead is farther than the release distance, and loads it again near", () => {
  const { compositor, loaded, released } = harness(project([image("a", 0, 1_000_000), image("b", 30_000_000, 31_000_000)]));
  try {
    compositor.compositeFrame(500_000);
    compositor.setAnchorTime(500_000);
    expect(loaded.map(l => l.layerId)).toEqual(["a"]);
    expect(released).toEqual([]);

    compositor.setAnchorTime(1_000_000 + IMAGE_RELEASE_DISTANCE_US - 100_000);
    expect(released, "still within the distance of its end").toEqual([]);
    compositor.setAnchorTime(1_000_000 + IMAGE_RELEASE_DISTANCE_US + 100_000);
    expect(released, "past the distance").toEqual(["a"]);

    compositor.setAnchorTime(500_000);
    compositor.compositeFrame(500_000);
    expect(loaded.map(l => l.layerId), "back near it, it loads again").toEqual(["a", "a"]);
  } finally {
    compositor.dispose();
  }
});

it("releases an image inside a Group by the Group's placement", () => {
  const child = compositionFixture({ id: "child", duration_us: 1_000_000, tracks: [track("ct", [image("inner", 0, 1_000_000)])] });
  const { compositor, loaded, released } = harness(project([group("g", "child", 0, 1_000_000)], [child]));
  try {
    compositor.compositeFrame(500_000);
    expect(loaded.map(l => l.layerId)).toEqual(["inner"]);
    compositor.setAnchorTime(1_000_000 + IMAGE_RELEASE_DISTANCE_US + 100_000);
    expect(released).toEqual(["inner"]);
  } finally {
    compositor.dispose();
  }
});

it("decodes an image for its layer's scale and rebuilds it only when an edit changes that", () => {
  const before = project([image("a", 0, 1_000_000, 0.3)]);
  const { compositor, loaded, released } = harness(before);
  try {
    compositor.compositeFrame(500_000);
    expect(loaded).toEqual([{ layerId: "a", decodeScale: 0.5 }]);

    compositor.setProject(project([image("a", 0, 1_000_000, 0.4)]));
    compositor.compositeFrame(500_000);
    expect(released, "a scale in the same octave keeps the bitmap").toEqual([]);

    compositor.setProject(project([image("a", 0, 1_000_000, 0.8)]));
    compositor.compositeFrame(500_000);
    expect(released).toEqual(["a"]);
    expect(loaded.at(-1), "a larger scale decodes larger").toEqual({ layerId: "a", decodeScale: 1 });
  } finally {
    compositor.dispose();
  }
});
