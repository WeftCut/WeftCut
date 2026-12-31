// A still image is read from disk once: the animated decode that declines it
// hands its bytes to the static path.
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
