// How a still image loads: read from disk once (the animated decode that
// declines it hands its bytes on), decoded at its layer's decode scale, drawn
// at its natural size, and its bitmaps closed.
import { afterEach, expect, it, vi } from "vitest";

import { ImageOverlaySprite } from "./ImageOverlaySprite";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("draws a single-frame image from the bytes the animated decode already read", async () => {
  const reads: string[] = [];
  const bytes = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" });
  vi.stubGlobal("fetch", async (url: string) => {
    reads.push(url);
    return new Response(bytes);
  });
  vi.stubGlobal("ImageDecoder", class {
    tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 1 } };
    close() {}
  });
  const decoded: Blob[] = [];
  vi.stubGlobal("createImageBitmap", async (blob: Blob) => {
    decoded.push(blob);
    return { width: 4, height: 4, close() {} } as unknown as ImageBitmap;
  });

  const sprite = new ImageOverlaySprite({ layerId: "still", mediaId: "media-still", maxWidth: 1920, maxHeight: 1080 });
  try {
    await sprite.loadFromAsset("weftcut-media://localhost/home/u/still.jpg");
    expect(reads, "the file is read once").toEqual(["weftcut-media://localhost/home/u/still.jpg"]);
    expect(decoded).toHaveLength(1);
    expect(await decoded[0]!.arrayBuffer()).toEqual(await bytes.arrayBuffer());
    expect(sprite.loadFailure).toBeNull();
    expect(sprite.stageReady).toBe(true);
  } finally {
    sprite.dispose();
  }
});

it("decodes a still at its decode scale, draws it at its natural size, and closes its bitmaps", async () => {
  vi.stubGlobal("fetch", async () => new Response(new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" })));
  vi.stubGlobal("ImageDecoder", class {
    tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 1 } };
    close() {}
  });
  const closed: string[] = [];
  const bitmap = (name: string, width: number, height: number) => {
    const b = { width, height, close() { closed.push(name); b.width = 0; b.height = 0; } };
    return b as unknown as ImageBitmap;
  };
  vi.stubGlobal("createImageBitmap", async (_source: unknown, opts?: ImageBitmapOptions) =>
    opts?.resizeWidth ? bitmap("scaled", opts.resizeWidth, opts.resizeHeight!) : bitmap("full", 6048, 4024));

  const sprite = new ImageOverlaySprite({ layerId: "still", mediaId: "media-still", maxWidth: 1920, maxHeight: 1080, decodeScale: 0.5 });
  await sprite.loadFromAsset("weftcut-media://localhost/home/u/still.jpg");
  expect(sprite.sprite.texture.width, "the bitmap is decoded at half size").toBe(3024);
  expect(closed, "the full-size decode is closed once scaled").toEqual(["full"]);

  sprite.update({
    media_id: "media-still", media_label: "still", x: 0, y: 0, scale_x: 0.3, scale_y: 0.3, scale_linked: true,
    rotation_deg: 0, opacity: 1, anchor_x: 0.5, anchor_y: 0.5, fade_in_us: 0, fade_out_us: 0,
  } as never, 0, 3_000_000);
  expect(sprite.sprite.texture.width * sprite.sprite.scale.x, "drawn at 0.3 of the natural width").toBeCloseTo(6048 * 0.3);
  expect(sprite.sprite.texture.height * sprite.sprite.scale.y).toBeCloseTo(4024 * 0.3);

  sprite.dispose();
  expect(closed, "dispose closes the bitmap it decoded").toEqual(["full", "scaled"]);
});
